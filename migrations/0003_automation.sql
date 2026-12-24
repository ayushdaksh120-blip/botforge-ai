-- BotForge full-auto builder (additive only, safe to re-run).
--
-- Reconciliation note: the app already stores the credit balance in
-- users.credits and bot tier/expiry in bots.tier / bots.expires_at /
-- bots.config_json / bots.external_api_key, but no earlier migration created
-- those columns (they exist on the live DB). SQLite/D1 has no
-- "ADD COLUMN IF NOT EXISTS", so this file does not ALTER them; the Worker
-- adds any missing column at runtime (ensureAutomationSchema in
-- src/lib/automation.ts), which is a no-op where they already exist.
-- This migration only creates new tables with IF NOT EXISTS.

-- Tables the public showcase already queries but no migration created.
CREATE TABLE IF NOT EXISTS bot_likes (
  bot_id     TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (bot_id, user_id)
);

CREATE TABLE IF NOT EXISTS bot_comments (
  id         TEXT PRIMARY KEY,
  bot_id     TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_email TEXT NOT NULL,
  content    TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_bot_comments_bot ON bot_comments(bot_id, created_at);

-- Every credit change against users.credits, for audit/rebuild.
CREATE TABLE IF NOT EXISTS credit_ledger (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  delta      INTEGER NOT NULL, -- negative = spend, positive = top-up
  reason     TEXT NOT NULL,    -- analyze | generate | deploy_daily | subscription | refund
  ref_id     TEXT,             -- build id / subscription id
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_credit_ledger_user ON credit_ledger(user_id, created_at);

-- Razorpay-ready subscriptions. Bots pause (never delete) at zero credits.
CREATE TABLE IF NOT EXISTS subscriptions (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan_id           TEXT NOT NULL, -- starter | pro
  status            TEXT NOT NULL DEFAULT 'created', -- created | active | paused | cancelled | expired
  provider          TEXT NOT NULL DEFAULT 'razorpay',
  provider_sub_id   TEXT,
  credits_per_month INTEGER NOT NULL DEFAULT 0,
  current_period_end INTEGER,
  created_at        INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at        INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_subscriptions_user ON subscriptions(user_id, status);

-- Monthly USD spend for the hard $5 budget cap (stop free gen at $4.50).
CREATE TABLE IF NOT EXISTS budget_usage (
  month      TEXT PRIMARY KEY, -- 'YYYY-MM' UTC
  spend_usd  REAL NOT NULL DEFAULT 0,
  calls      INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

-- One row per automation build: idea -> analyze -> generate -> deploy.
CREATE TABLE IF NOT EXISTS bot_builds (
  id                   TEXT PRIMARY KEY,
  user_id              TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bot_id               TEXT REFERENCES bots(id) ON DELETE SET NULL,
  idea                 TEXT NOT NULL,
  analysis_json        TEXT,
  status               TEXT NOT NULL DEFAULT 'analyzing',
  -- analyzing | waiting_for_secret | ready_to_generate | generating |
  -- scan_failed | ready_to_deploy | deployed | paused | expired | failed
  model_used           TEXT,
  generated_code       TEXT,
  scan_json            TEXT,
  deploy_mode          TEXT, -- fixed | always_on
  deploy_days          INTEGER,
  expires_at           INTEGER,
  last_credit_charge_at INTEGER,
  credits_spent        INTEGER NOT NULL DEFAULT 0,
  cost_usd             REAL NOT NULL DEFAULT 0,
  created_at           INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at           INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_bot_builds_user ON bot_builds(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_bot_builds_expiry ON bot_builds(status, expires_at);

-- User API keys, AES-GCM encrypted with ENCRYPTION_KEY (lib/crypto format).
-- Plain values are never stored and never returned to the client.
CREATE TABLE IF NOT EXISTS user_secrets (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  build_id        TEXT REFERENCES bot_builds(id) ON DELETE SET NULL,
  label           TEXT NOT NULL,
  host            TEXT,
  encrypted_value TEXT NOT NULL,
  created_at      INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_user_secrets_user ON user_secrets(user_id);

-- Example images wait in R2 quarantine/ until safety checks pass.
-- Quarantine keys are never served by /media/*.
CREATE TABLE IF NOT EXISTS uploads_quarantine (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  build_id     TEXT REFERENCES bot_builds(id) ON DELETE SET NULL,
  r2_key       TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size_bytes   INTEGER NOT NULL,
  status       TEXT NOT NULL DEFAULT 'manual_review',
  -- manual_review | approved | rejected
  check_json   TEXT,
  summary      TEXT,
  created_at   INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at   INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_uploads_user ON uploads_quarantine(user_id, status);
