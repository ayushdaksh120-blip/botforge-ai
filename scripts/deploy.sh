#!/usr/bin/env bash
# One-shot production deploy for BotForge AI.
# Run from your own machine (needs internet access to api.cloudflare.com):
#   bash scripts/deploy.sh
# Safe to re-run: existing D1/R2 resources and secrets are reused.
set -euo pipefail

cd "$(dirname "$0")/.."
DB_NAME="botforge-db"
BUCKET="botforge-media"
TOML="wrangler.toml"

say() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }

command -v node >/dev/null || { echo "Node.js 18.18+ is required"; exit 1; }

say "Installing dependencies"
npm install

say "Checking Cloudflare login"
if ! npx wrangler whoami >/dev/null 2>&1; then
  npx wrangler login
fi

say "Ensuring D1 database '$DB_NAME' exists"
if grep -q "REPLACE_WITH_YOUR_D1_DATABASE_ID" "$TOML"; then
  out=$(npx wrangler d1 create "$DB_NAME" 2>&1 || true)
  db_id=$(printf '%s' "$out" | grep -oE '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' | head -1)
  if [ -z "$db_id" ]; then
    # Already exists: look it up.
    db_id=$(npx wrangler d1 info "$DB_NAME" --json 2>/dev/null | grep -oE '"uuid": *"[^"]+"' | head -1 | grep -oE '[0-9a-f-]{36}')
  fi
  [ -n "$db_id" ] || { echo "Could not determine D1 database id. Output was:"; echo "$out"; exit 1; }
  sed -i.bak "s/REPLACE_WITH_YOUR_D1_DATABASE_ID/$db_id/" "$TOML" && rm -f "$TOML.bak"
  echo "D1 database_id set to $db_id"
fi

say "Ensuring R2 bucket '$BUCKET' exists"
npx wrangler r2 bucket create "$BUCKET" 2>&1 | grep -v -i "already exists" || true

say "Setting secrets (generated once, reused on re-runs)"
for name in JWT_SECRET ENCRYPTION_KEY; do
  if npx wrangler secret list 2>/dev/null | grep -q "\"$name\""; then
    echo "$name already set"
  else
    openssl rand -base64 48 | tr -d '\n' | npx wrangler secret put "$name" >/dev/null
    echo "$name set"
  fi
done

say "Applying database migrations"
npx wrangler d1 migrations apply "$DB_NAME" --remote

say "Deploying"
deploy_out=$(npx wrangler deploy 2>&1 | tee /dev/stderr)
url=$(printf '%s' "$deploy_out" | grep -oE 'https://[a-zA-Z0-9.-]+\.workers\.dev' | head -1)
[ -n "$url" ] || { echo "Deploy finished but no workers.dev URL was found above."; exit 1; }

if grep -q "YOUR_SUBDOMAIN" "$TOML"; then
  say "Setting PUBLIC_BASE_URL to $url and redeploying"
  sed -i.bak "s|https://botforge-ai.YOUR_SUBDOMAIN.workers.dev|$url|" "$TOML" && rm -f "$TOML.bak"
  npx wrangler deploy >/dev/null
fi

say "Live"
echo "Dashboard:   $url"
echo "Health check: $url/api/health"
echo "Next: sign up at the dashboard, create a bot, and check the health endpoint returns ok."
