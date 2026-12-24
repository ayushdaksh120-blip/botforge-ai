# BotForge AI

Create, configure and host AI chatbots from a browser dashboard. Each bot can be:

- **Embedded on any website** through a public chat endpoint (`/c/:botId`).
- **Live on Telegram** through a webhook you connect with a BotFather token.
- **Generated with AI**: the system prompt and greeting can be drafted from a short brief, and avatars can be generated as images, both using Cloudflare Workers AI.

**Stack:** Cloudflare Workers (API + static dashboard), D1 (SQLite database), R2 (image storage), Workers AI (text and image models). No external AI keys are required.

---

## Project layout

```
botforge-ai/
├── migrations/0001_init.sql     # D1 schema (users, bots, messages, generations)
├── public/index.html            # Dashboard (vanilla JS, no build step)
├── src/
│   ├── index.ts                 # Router: API, public chat, Telegram webhook, media, static assets
│   ├── types.ts                 # Env bindings and shared types
│   ├── ai/index.ts              # Text + image generation (Workers AI)
│   ├── ai/chat.ts               # Turns a bot + history into a reply and saves it
│   ├── lib/crypto.ts            # PBKDF2 passwords, signed tokens, AES-GCM for secrets
│   ├── lib/http.ts              # JSON/CORS helpers, auth guard, error handling
│   ├── lib/bots.ts              # Bot lookup, history load/save
│   ├── lib/telegram.ts          # Telegram Bot API client
│   └── routes/
│       ├── auth.ts              # POST /api/auth/signup, /login; GET /me
│       ├── bots.ts              # CRUD, AI generate, Telegram connect
│       ├── public.ts            # /c/:botId (public chat widget API)
│       ├── telegram.ts          # /webhook/telegram/:botId
│       └── media.ts             # /media/* (generated images from R2)
├── wrangler.toml                # Bindings and config
├── .dev.vars.example            # Local secrets template
├── package.json
└── tsconfig.json
```

## API reference

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | `/api/auth/signup` | – | Create account `{email, password}` |
| POST | `/api/auth/login` | – | Get a token |
| GET | `/api/auth/me` | ✔ | Current user |
| GET | `/api/bots` | ✔ | List your bots |
| POST | `/api/bots` | ✔ | Create. Send `brief` (AI drafts prompt) or `system_prompt` |
| GET / PATCH / DELETE | `/api/bots/:id` | ✔ | Read, update, delete |
| POST | `/api/bots/:id/generate` | ✔ | `{kind:"text", brief}` drafts a persona; `{kind:"image", prompt}` makes an avatar |
| PUT / DELETE | `/api/bots/:id/telegram` | ✔ | Connect `{token}` / disconnect Telegram |
| GET | `/c/:botId` | public | Bot info for the widget |
| GET | `/c/:botId/history?session=` | public | Past messages for a session |
| POST | `/c/:botId/message` | public | `{session, message}` → `{reply}` |
| POST | `/webhook/telegram/:botId` | Telegram secret header | Telegram updates |
| GET | `/media/:key` | public (random keys) | Generated images (quarantine keys never served) |
| POST | `/api/automation/analyze` | ✔ | Idea check (small model): external API needed? Costs 1 credit |
| POST | `/api/automation/secrets` | ✔ | Store a user API key AES-GCM encrypted; never returned |
| POST | `/api/automation/uploads` | ✔ | Example image: magic-byte/type/size safety check → R2 quarantine |
| POST | `/api/automation/generate` | ✔ | Qwen Coder coding agent + generated-code safety scan |
| POST | `/api/automation/deploy` | ✔ | Deploy build to Telegram, fixed 7/30 days or 24/7 |
| GET | `/api/automation/credits` | ✔ | Balance, ledger, month budget, subscription |
| POST | `/api/automation/subscribe` | ✔ | Razorpay-ready subscription stub (no payment taken yet) |

Public bots only. Bots created with `is_public: false` return 404 on the public routes.

---

## Setup

### 1. Prerequisites

- Node.js 18.18 or newer
- A Cloudflare account (free plan works; Workers AI has a free daily allowance)
- Wrangler, installed through the project dependencies

```bash
cd botforge-ai
npm install
npx wrangler login
```

### 2. Create the D1 database

```bash
npx wrangler d1 create botforge-db
```

Copy the `database_id` it prints into `wrangler.toml`, replacing `REPLACE_WITH_YOUR_D1_DATABASE_ID`.

### 3. Create the R2 bucket

```bash
npx wrangler r2 bucket create botforge-media
```

### 4. Set the public URL

In `wrangler.toml`, set `PUBLIC_BASE_URL` to your deployed URL. Use the local URL for development, or update it after the first deploy. Telegram webhooks need a public HTTPS URL, so use the deployed one for Telegram testing.

### 5. Set secrets

Generate two random strings, then store them as secrets:

```bash
npx wrangler secret put JWT_SECRET        # paste a 32+ character random string
npx wrangler secret put ENCRYPTION_KEY    # paste a different 32+ character random string
```

On Linux or macOS you can generate values with `openssl rand -base64 32`.

### 6. Apply database migrations

```bash
npm run db:migrate:remote
```

### 7. Run locally

Create `.dev.vars` from the template and run the dev server:

```bash
cp .dev.vars.example .dev.vars
npm run db:migrate:local
npm run dev
```

Open `http://localhost:8787`. Local Workers AI calls use your Cloudflare account, so you need to be logged in with Wrangler.

### 8. Deploy

```bash
npm run deploy
```

Wrangler prints a `*.workers.dev` URL. Set `PUBLIC_BASE_URL` in `wrangler.toml` to that URL, then deploy again.

---

## Connecting a Telegram bot

1. In Telegram, message **@BotFather**, send `/newbot`, and copy the token it gives you.
2. Open the dashboard, select a bot, paste the token under **Telegram**, and click **Connect**.
3. BotForge validates the token with `getMe`, encrypts it with AES-GCM using `ENCRYPTION_KEY`, and registers `https://<your-url>/webhook/telegram/<botId>` with a per-bot secret token.
4. Message your bot on Telegram. It replies using its persona and remembers the conversation per chat.

Tokens are never returned by the API and are stored only in encrypted form. If a token is ever exposed, revoke it in BotFather with `/revoke`, then reconnect.

## Embedding the web chat

Use the public endpoint from any page. A minimal widget:

```html
<script>
  const BOT = "YOUR_BOT_ID";
  const BASE = "https://your-botforge-url.workers.dev";
  const session = localStorage.getItem("bf_visitor") || (crypto.randomUUID());
  localStorage.setItem("bf_visitor", session);

  async function send(text) {
    const r = await fetch(`${BASE}/c/${BOT}/message`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session, message: text }),
    });
    return (await r.json()).reply;
  }
</script>
```

CORS is open on `/c/*`, so the call works from any origin.

---

## Notes on AI models

- Text models run on Workers AI. The default chat model is `@cf/meta/llama-4-scout-17b-16e-instruct`; per bot you can pick Qwen2.5 Coder 32B or Mistral Small 3.1. Edit the list in `public/index.html` to add more.
- Image generation uses `@cf/black-forest-labs/flux-1-schnell`, set by `IMAGE_MODEL` in `wrangler.toml`.
- Costs are billed by Cloudflare through Workers AI neurons. Watch usage in the dashboard.

## Security checklist before going live

- [ ] `JWT_SECRET` and `ENCRYPTION_KEY` are set with `wrangler secret put` and are not committed.
- [ ] `PUBLIC_BASE_URL` points to your real HTTPS URL.
- [ ] Add rate limiting before opening public chat widgets widely (Cloudflare Rate Limiting rules on `/c/*`).
- [ ] Review `is_public` for any bot that should stay private.
- [ ] Rotate the Telegram token if it was ever shared outside BotFather.

## Troubleshooting

- **`database_id` error on deploy:** you didn't replace the placeholder in `wrangler.toml`.
- **Telegram "Bad webhook secret":** the webhook was re-registered by another deploy. Disconnect and reconnect the bot in the dashboard.
- **Empty model response:** the model may be unavailable in your region or over quota. Switch model in the bot settings.
- **Images not showing:** confirm the R2 bucket name matches `wrangler.toml`.


---

## Full-auto builder (automation)

Studio's new-bot wizard runs: idea + language choice (**Python** for Termux,
recommended; **Java** for Termux; **JavaScript** hosted on BotForge) +
optional **force-subscribe** (channel link asked only if enabled) → checker
model (`CHECKER_MODEL`, default Llama 4 Scout) decides if an external API
*key* is needed (free no-key APIs like quotes/jokes do not count) → if yes,
the user pastes the key into a secure form (AES-GCM encrypted in
`user_secrets`, never returned) → optional example image is safety-checked
(magic bytes, type match, SVG blocked, 5 MB max) and stored in R2
`quarantine/` until vision moderation (`VISION_MODEL`) or manual review
approves it → **Qwen2.5 Coder** coding agent (`CODER_MODEL`, default
`@cf/qwen/qwen2.5-coder-32b-instruct`, Mistral Small 3.1 fallback) generates
a professional multi-file project, which must pass a static safety scan
(per-language rules: no `os.system`/`subprocess`/`eval` in Python, no
`Runtime.exec`/`ProcessBuilder`/reflection in Java, no hardcoded bot token —
token and `FORCE_SUB_CHANNEL` always come from env/config).

Force-subscribe bots check membership with `getChatMember` before answering,
show Join Channel + "✅ Joined / Check again" buttons, and re-check on the
callback. The bot must be an admin in the channel.

Hosting is honest per language: JavaScript deploys on BotForge for 7/30 days
or 24/7 (hourly cron expires fixed-time bots and debits daily deploy
credits — fixed 2/day, 24/7 5/day; at zero credits bots pause, never
delete). Python/Java projects are downloaded as a ZIP (`bot.py` /
`src/main/java/Main.java`, `requirements.txt` / `pom.xml`, `.env.example`,
Termux `README.md`) and run by the user in Termux/VPS; the token is verified
via `getMe` if provided and no daily hosting credits are charged. Python
uses python-telegram-bot v21+ (async, polling, inline keyboards — simplest
professional stack for Termux).

Models are free-plan defaults, verified on a preview Worker. Qwen2.5 Coder
is $0.66/$1.00 per 1M in/out tokens, Llama 4 Scout $0.27/$0.85 and Mistral
Small 3.1 $0.351/$0.555, so one bot generation costs well under a cent and
the free 10,000 neurons/day covers many generations a day at $0.

Budget: model spend is tracked per month in `budget_usage` and free
generation hard-stops at `BUDGET_STOP_AT_USD` (default $4.50) so the
`MONTHLY_CAP_USD` ($5) cap cannot be crossed. Credits reuse the existing
`users.credits` balance; every change is written to `credit_ledger`.
Subscription plans (₹199/500 credits, ₹499/1500) are Razorpay-ready stubs —
set `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` and `RAZORPAY_WEBHOOK_SECRET`
secrets and wire checkout/webhook before taking payments.

Note: generated code is saved on the build (`bot_builds.generated_code` +
`generated_files_json`) for review/download; hosted JavaScript bots run on
the existing BotForge persona/config runtime (with force-subscribe enforced
in the webhook). Generated code is never eval'd inside this Worker.

Apply `migrations/0003_automation.sql` and
`migrations/0004_professional_bots.sql` before deploying
(`npm run db:migrate:remote`). The Worker also creates the same tables and
any missing columns at runtime, so it is safe on databases where those were
added manually. When deploying, update Worker vars too:
`DEFAULT_CHAT_MODEL=@cf/meta/llama-4-scout-17b-16e-instruct`,
`CODER_MODEL=@cf/qwen/qwen2.5-coder-32b-instruct`,
`CODER_FALLBACK_MODEL=@cf/mistralai/mistral-small-3.1-24b-instruct`.
