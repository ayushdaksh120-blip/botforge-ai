export interface Env {
  DB: D1Database;
  MEDIA: R2Bucket;
  AI: Ai;
  ASSETS: Fetcher;

  APP_NAME: string;
  PUBLIC_BASE_URL: string;
  DEFAULT_CHAT_MODEL: string;
  IMAGE_MODEL: string;

  // secrets (wrangler secret put / .dev.vars)
  JWT_SECRET: string;
  ENCRYPTION_KEY: string;
  GOOGLE_CLIENT_SECRET: string;
  GOOGLE_CLIENT_ID: string; // non-secret, set in wrangler.toml [vars]
}

export interface AuthUser {
  id: string;
  email: string;
}

export interface Bot {
  id: string;
  user_id: string;
  name: string;
  description: string | null;
  system_prompt: string;
  model: string;
  avatar_key: string | null;
  greeting: string | null;
  is_public: number;
  telegram_token_enc: string | null;
  telegram_username: string | null;
  webhook_secret: string | null;
  telegram_token_hash: string | null;
  created_at: number;
  updated_at: number;
}

/** Public-safe view of a bot (never exposes secrets). */
export function publicBot(b: Bot) {
  return {
    id: b.id,
    name: b.name,
    description: b.description,
    greeting: b.greeting,
    model: b.model,
    avatar_key: b.avatar_key,
    is_public: !!b.is_public,
    telegram_username: b.telegram_username,
    telegram_connected: !!b.telegram_token_enc,
    created_at: b.created_at,
    updated_at: b.updated_at,
  };
}
