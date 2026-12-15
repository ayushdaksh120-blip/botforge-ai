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
| GET | `/media/:key` | public (random keys) | Generated images |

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

- Text models run on Workers AI. The defaults are `@cf/meta/llama-3.1-8b-instruct`, and you can pick the larger `@cf/meta/llama-3.3-70b-instruct-fp8-fast` per bot. Check the Workers AI model catalog for current options. Edit the list in `public/index.html` to add more.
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
