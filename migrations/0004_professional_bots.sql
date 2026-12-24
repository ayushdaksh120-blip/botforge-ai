-- Professional Termux-style bots: language choice, force-subscribe config,
-- multi-file generated projects. Additive only; Worker also adds these
-- columns at runtime (ensureAutomationSchema) for existing databases.
ALTER TABLE bot_builds ADD COLUMN language TEXT NOT NULL DEFAULT 'python';
ALTER TABLE bot_builds ADD COLUMN build_config_json TEXT;
ALTER TABLE bot_builds ADD COLUMN generated_files_json TEXT;
