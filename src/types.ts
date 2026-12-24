export interface Env {
  DB: D1Database;
  MEDIA: R2Bucket;
  AI: Ai;
  ASSETS: Fetcher;

  APP_NAME: string;
  PUBLIC_BASE_URL: string;
  DEFAULT_CHAT_MODEL: string;
  IMAGE_MODEL: string;
  // Automation (optional vars in wrangler.toml)
  CHECKER_MODEL?: string;
  CODER_MODEL?: string;
  CODER_FALLBACK_MODEL?: string;
  VISION_MODEL?: string;
  MONTHLY_CAP_USD?: string;
  BUDGET_STOP_AT_USD?: string;
  MAX_IMAGE_BYTES?: string;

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

export interface BotCommand {
  command: string; // e.g. "/help", "/plans"
  reply: string;
}

export interface BotButton {
  text: string;
  type: 'url' | 'callback';
  value: string; // URL or callback text/command
}

export interface BotConfig {
  mode: 'ai_chat' | 'strict_utility' | 'hybrid';
  start_message?: string;
  fallback_message?: string;
  commands?: BotCommand[];
  buttons?: BotButton[];
  force_subscribe?: { enabled: boolean; channel?: string | null; url?: string | null };
  knowledge_text?: string;
  reference_images?: string[]; // R2 keys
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
  config_json: string | null;
  tier?: string | null;
  external_api_key?: string | null;
  expires_at?: number | null;
  created_at: number;
  updated_at: number;
}

/** Public-safe view of a bot (never exposes secrets). */
export function publicBot(b: Bot) {
  let config: BotConfig = { mode: 'ai_chat' };
  if (b.config_json) {
    try {
      config = { mode: 'ai_chat', ...JSON.parse(b.config_json) };
    } catch {}
  }
  // Never leak owner-only config (uploaded knowledge / reference images)
  // or the system prompt through public endpoints.
  const { knowledge_text: _knowledge, reference_images: _refs, ...publicConfig } = config;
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
    config: publicConfig,
    tier: b.tier ?? 'chat',
    expires_at: b.expires_at ?? null,
    created_at: b.created_at,
    updated_at: b.updated_at,
  };
}

/** Owner view: public fields plus system prompt and full config. Auth-only. */
export function ownerBot(b: Bot) {
  let config: BotConfig = { mode: 'ai_chat' };
  if (b.config_json) {
    try {
      config = { mode: 'ai_chat', ...JSON.parse(b.config_json) };
    } catch {}
  }
  return { ...publicBot(b), system_prompt: b.system_prompt, config };
}
