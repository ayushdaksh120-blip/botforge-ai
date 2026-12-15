-- Google sign-in: accounts created through Google have no password (empty hash).
ALTER TABLE users ADD COLUMN google_id TEXT;
ALTER TABLE users ADD COLUMN name TEXT;
ALTER TABLE users ADD COLUMN picture TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google ON users(google_id);

-- One-step bot creation: a SHA-256 of the Telegram token lets us reject duplicates without storing the token.
ALTER TABLE bots ADD COLUMN telegram_token_hash TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_bots_tg_hash ON bots(telegram_token_hash);
