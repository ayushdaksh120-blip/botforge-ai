import type { Env, Bot, BotConfig } from '../types';
import { ownerBot } from '../types';
import { json, readJson, HttpError, requireUser } from '../lib/http';
import { randomId, encryptSecret, decryptSecret, sha256Hex } from '../lib/crypto';
import { getOwnedBot } from '../lib/bots';
import { draftPersona, generateImage, generateText } from '../ai';
import { setTelegramWebhook, removeTelegramWebhook, getTelegramMe } from '../lib/telegram';
import { checkAndDeductCredits } from './architect';
import { checkImageSafety } from '../lib/automation-core';

function parseConfig(raw: string | null | undefined): BotConfig {
  if (!raw) return { mode: 'ai_chat', commands: [], buttons: [], reference_images: [] };
  try {
    return { mode: 'ai_chat', commands: [], buttons: [], reference_images: [], ...JSON.parse(raw) };
  } catch {
    return { mode: 'ai_chat', commands: [], buttons: [], reference_images: [] };
  }
}

/** Routes under /api/bots (all require auth). */
export async function handleBots(req: Request, env: Env, path: string): Promise<Response> {
  const user = await requireUser(req, env);
  if (path === '/api/bots/quick' && req.method === 'POST') return quickCreate(req, env, user.id);
  const parts = path.split('/').filter(Boolean); // ['api','bots', id?, action?]
  const botId = parts[2];
  const action = parts[3];

  // /api/bots
  if (!botId) {
    if (req.method === 'GET') return listBots(env, user.id);
    if (req.method === 'POST') return createBot(req, env, user.id);
    throw new HttpError(405, 'Method not allowed');
  }

  // /api/bots/:id/generate  -> AI text (persona drafts) or image (avatar)
  if (action === 'generate' && req.method === 'POST') return generateForBot(req, env, user.id, botId);

  // /api/bots/:id/upload    -> Upload reference screenshot / text knowledge file to R2
  if (action === 'upload' && req.method === 'POST') return uploadForBot(req, env, user.id, botId);

  // /api/bots/:id/blueprint -> Coding AI generates structured mode, commands, buttons & messages
  if (action === 'blueprint' && req.method === 'POST') return generateBlueprint(req, env, user.id, botId);

  // /api/bots/:id/telegram  -> connect / disconnect Telegram
  if (action === 'telegram') {
    if (req.method === 'PUT') return connectTelegram(req, env, user.id, botId);
    if (req.method === 'DELETE') return disconnectTelegram(env, user.id, botId);
    throw new HttpError(405, 'Method not allowed');
  }

  // /api/bots/:id
  if (!action) {
    if (req.method === 'GET') return json({ bot: ownerBot(await getOwnedBot(env, user.id, botId)) });
    if (req.method === 'PATCH') return updateBot(req, env, user.id, botId);
    if (req.method === 'DELETE') {
      await getOwnedBot(env, user.id, botId);
      await env.DB.prepare('DELETE FROM bots WHERE id = ?').bind(botId).run();
      return json({ ok: true });
    }
  }
  throw new HttpError(404, 'Not found');
}

async function quickCreate(req: Request, env: Env, userId: string): Promise<Response> {
  const body = await readJson<{
    token?: string;
    brief?: string;
    mode?: BotConfig['mode'];
    tier?: 'chat' | 'image' | 'powerful';
    external_api_key?: string;
    duration_hours?: number | null; // null = 24/7 live
  }>(req);

  const token = (body.token ?? '').trim();
  if (!/^\d+:[\w-]{20,}$/.test(token)) {
    throw new HttpError(400, 'That does not look like a Telegram bot token. It looks like 123456789:AAH...');
  }

  const tier: 'chat' | 'image' | 'powerful' =
    body.tier === 'powerful' ? 'powerful' : body.tier === 'image' ? 'image' : 'chat';

  // Credit (30 total) & Bot Limit (2 chat/image + 1 powerful) check & deduct
  await checkAndDeductCredits(env, userId, tier);

  const tokenHash = await sha256Hex(token);
  const duplicate = await env.DB.prepare('SELECT id FROM bots WHERE telegram_token_hash = ?').bind(tokenHash).first();
  if (duplicate) throw new HttpError(409, 'This Telegram bot is already connected to a BotForge bot.');

  let me: { username?: string; first_name?: string };
  try {
    me = await getTelegramMe(token);
  } catch {
    throw new HttpError(400, 'Telegram did not accept this token. Copy it again from @BotFather.');
  }

  const brief = body.brief?.trim() || null;
  const name = (me.first_name || me.username || 'My bot').slice(0, 60);
  const persona = await draftPersona(
    env,
    `${brief || 'A helpful, friendly assistant that answers questions clearly.'} The bot is called "${name}"${
      me.username ? ` (Telegram: @${me.username})` : ''
    }.`,
  );

  const defaultConfig: BotConfig = {
    mode: body.mode || (tier === 'powerful' ? 'strict_utility' : 'hybrid'),
    start_message: persona.greeting,
    fallback_message: `Please tap /start or send a valid command/link to use ${name}.`,
    commands: [],
    buttons: [],
    reference_images: [],
  };

  const id = randomId();
  const webhookSecret = randomId(24);
  const encrypted = await encryptSecret(token, env.ENCRYPTION_KEY);
  const encryptedExtKey = body.external_api_key?.trim()
    ? await encryptSecret(body.external_api_key.trim(), env.ENCRYPTION_KEY)
    : null;
  const expiresAt =
    body.duration_hours && body.duration_hours > 0
      ? Math.floor(Date.now() / 1000) + Math.floor(body.duration_hours * 3600)
      : null;

  await env.DB.prepare(
    `INSERT INTO bots (id, user_id, name, description, system_prompt, model, greeting, is_public,
       telegram_token_enc, telegram_username, webhook_secret, telegram_token_hash, config_json,
       tier, external_api_key, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      userId,
      name,
      brief,
      persona.system_prompt,
      env.DEFAULT_CHAT_MODEL,
      persona.greeting,
      encrypted,
      me.username ?? null,
      webhookSecret,
      tokenHash,
      JSON.stringify(defaultConfig),
      tier,
      encryptedExtKey,
      expiresAt,
    )
    .run();

  try {
    await setTelegramWebhook(token, `${env.PUBLIC_BASE_URL}/webhook/telegram/${id}`, webhookSecret);
  } catch {
    await env.DB.prepare('DELETE FROM bots WHERE id = ?').bind(id).run();
    throw new HttpError(502, 'Could not connect the bot to Telegram. Check that PUBLIC_BASE_URL is your live https URL.');
  }

  return json({ bot: ownerBot(await getOwnedBot(env, userId, id)) }, 201);
}

async function listBots(env: Env, userId: string): Promise<Response> {
  const { results } = await env.DB.prepare('SELECT * FROM bots WHERE user_id = ? ORDER BY created_at DESC')
    .bind(userId)
    .all<Bot>();
  const userRow = await env.DB.prepare('SELECT credits FROM users WHERE id = ?')
    .bind(userId)
    .first<{ credits: number }>();
  return json({ bots: (results ?? []).map(ownerBot), credits: userRow?.credits ?? 30 });
}

async function createBot(req: Request, env: Env, userId: string): Promise<Response> {
  const body = await readJson<
    Partial<Omit<Bot, 'is_public'>> & {
      brief?: string;
      is_public?: boolean;
      config?: BotConfig;
      tier?: 'chat' | 'image' | 'powerful';
      external_api_key?: string;
      duration_hours?: number | null;
    }
  >(req);
  if (!body.name?.trim()) throw new HttpError(400, 'Name is required');

  const tier: 'chat' | 'image' | 'powerful' =
    body.tier === 'powerful' ? 'powerful' : body.tier === 'image' ? 'image' : 'chat';

  await checkAndDeductCredits(env, userId, tier);

  let systemPrompt = body.system_prompt?.trim();
  let greeting = body.greeting?.trim();
  if (!systemPrompt && body.brief) {
    const draft = await draftPersona(env, body.brief);
    systemPrompt = draft.system_prompt;
    greeting ||= draft.greeting;
  }
  if (!systemPrompt) throw new HttpError(400, 'Provide a system_prompt or a brief');

  const id = randomId();
  const configJson = body.config ? JSON.stringify(body.config) : JSON.stringify({ mode: 'ai_chat' });
  const encryptedExtKey = body.external_api_key?.trim()
    ? await encryptSecret(body.external_api_key.trim(), env.ENCRYPTION_KEY)
    : null;
  const expiresAt =
    body.duration_hours && body.duration_hours > 0
      ? Math.floor(Date.now() / 1000) + Math.floor(body.duration_hours * 3600)
      : null;

  await env.DB.prepare(
    `INSERT INTO bots (id, user_id, name, description, system_prompt, model, greeting, is_public, config_json,
       tier, external_api_key, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      userId,
      body.name.trim(),
      body.description ?? null,
      systemPrompt,
      body.model ?? env.DEFAULT_CHAT_MODEL,
      greeting ?? 'Hi! How can I help you today?',
      body.is_public === false ? 0 : 1,
      configJson,
      tier,
      encryptedExtKey,
      expiresAt,
    )
    .run();

  return json({ bot: ownerBot(await getOwnedBot(env, userId, id)) }, 201);
}

async function updateBot(req: Request, env: Env, userId: string, botId: string): Promise<Response> {
  await getOwnedBot(env, userId, botId);
  const body = await readJson<Partial<Bot> & { config?: BotConfig }>(req);

  const allowed = ['name', 'description', 'system_prompt', 'model', 'greeting', 'is_public'] as const;
  const sets: string[] = [];
  const values: unknown[] = [];
  for (const key of allowed) {
    if (body[key] !== undefined) {
      sets.push(`${key} = ?`);
      values.push(key === 'is_public' ? (body[key] ? 1 : 0) : body[key]);
    }
  }
  if (body.config !== undefined) {
    sets.push('config_json = ?');
    values.push(JSON.stringify(body.config));
  }
  if (sets.length === 0) throw new HttpError(400, 'Nothing to update');

  sets.push('updated_at = unixepoch()');
  await env.DB.prepare(`UPDATE bots SET ${sets.join(', ')} WHERE id = ?`)
    .bind(...values, botId)
    .run();
  return json({ bot: ownerBot(await getOwnedBot(env, userId, botId)) });
}

async function uploadForBot(req: Request, env: Env, userId: string, botId: string): Promise<Response> {
  const bot = await getOwnedBot(env, userId, botId);
  const form = await req.formData();
  const file = form.get('file') as unknown as File | null;
  if (!file || typeof (file as any).arrayBuffer !== 'function') throw new HttpError(400, 'No file uploaded');
  if (file.size > 5 * 1024 * 1024) throw new HttpError(400, 'File must be under 5 MB');

  const config = parseConfig(bot.config_json);
  const ext = (file.name.split('.').pop() || '').toLowerCase();

  if (file.type.startsWith('image/') || ['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg'].includes(ext)) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const check = checkImageSafety(bytes, file.type || '');
    if (!check.ok || !check.ext || !check.contentType) {
      throw new HttpError(400, `Image rejected (${check.reason || 'unsafe'}). Use a real PNG/JPG/WebP/GIF under 5 MB.`);
    }
    const key = `refs/${userId}/${botId}/${randomId(8)}.${check.ext}`;
    await env.MEDIA.put(key, bytes, {
      httpMetadata: { contentType: check.contentType },
    });
    config.reference_images = [...(config.reference_images || []), key].slice(-5);
    await env.DB.prepare('UPDATE bots SET config_json = ?, updated_at = unixepoch() WHERE id = ?')
      .bind(JSON.stringify(config), botId)
      .run();
    return json({ ok: true, kind: 'image', url: `/media/${key}`, bot: ownerBot(await getOwnedBot(env, userId, botId)) });
  }

  const text = (await file.text()).slice(0, 8000).trim();
  if (!text) throw new HttpError(400, 'Uploaded file is empty');
  config.knowledge_text = [config.knowledge_text || '', `--- ${file.name} ---\n${text}`]
    .filter(Boolean)
    .join('\n\n')
    .slice(0, 12000);

  await env.DB.prepare('UPDATE bots SET config_json = ?, updated_at = unixepoch() WHERE id = ?')
    .bind(JSON.stringify(config), botId)
    .run();
  return json({ ok: true, kind: 'text', length: text.length, bot: ownerBot(await getOwnedBot(env, userId, botId)) });
}

async function generateBlueprint(req: Request, env: Env, userId: string, botId: string): Promise<Response> {
  const bot = await getOwnedBot(env, userId, botId);
  const body = await readJson<{ prompt?: string }>(req);
  const prompt = body.prompt?.trim() || bot.description || bot.name;
  const config = parseConfig(bot.config_json);

  const systemInstruction = `You are a Senior Telegram Bot Architect & Coding AI.
Output ONLY a valid JSON object (no markdown fences, no extra text) with this exact schema:
{
  "mode": "strict_utility" | "hybrid" | "ai_chat",
  "start_message": "Welcome message shown on /start",
  "fallback_message": "Message shown when a user sends random text in strict_utility mode",
  "commands": [{ "command": "/help", "reply": "Clear reply text" }],
  "buttons": [{ "text": "Button Label", "type": "callback" | "url", "value": "callback text or https url" }]
}
Rules:
- Use "strict_utility" for downloader, menu, calculator, or tool bots (so random "hi" messages trigger fallback_message instead of casual AI chat).
- Use "hybrid" for bots that have structured commands/menus + AI Q&A.
- Use "ai_chat" for conversational tutors, friends, or open-ended assistants.
- Keep up to 5 commands and up to 4 buttons.`;

  const userPrompt = `Bot Name: ${bot.name}\nGoal/Prompt: ${prompt}\n${
    config.knowledge_text ? `Uploaded Knowledge:\n${config.knowledge_text.slice(0, 2000)}` : ''
  }`;

  const raw = await generateText(
    env,
    env.DEFAULT_CHAT_MODEL,
    [
      { role: 'system', content: systemInstruction },
      { role: 'user', content: userPrompt },
    ],
    700,
  );

  let parsed: Partial<BotConfig> = {};
  try {
    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    if (jsonMatch) parsed = JSON.parse(jsonMatch[0]);
  } catch {
    throw new HttpError(502, 'Coding AI returned invalid JSON. Please try again.');
  }

  const nextConfig: BotConfig = {
    ...config,
    mode: parsed.mode && ['strict_utility', 'hybrid', 'ai_chat'].includes(parsed.mode) ? parsed.mode : 'hybrid',
    start_message: parsed.start_message || bot.greeting || `Welcome to ${bot.name}!`,
    fallback_message: parsed.fallback_message || `Please send /start or use the menu buttons below.`,
    commands: Array.isArray(parsed.commands) ? parsed.commands.slice(0, 8) : config.commands || [],
    buttons: Array.isArray(parsed.buttons) ? parsed.buttons.slice(0, 6) : config.buttons || [],
  };

  await env.DB.prepare('UPDATE bots SET config_json = ?, greeting = ?, updated_at = unixepoch() WHERE id = ?')
    .bind(JSON.stringify(nextConfig), nextConfig.start_message, botId)
    .run();

  return json({ ok: true, config: nextConfig, bot: ownerBot(await getOwnedBot(env, userId, botId)) });
}

async function generateForBot(req: Request, env: Env, userId: string, botId: string): Promise<Response> {
  const bot = await getOwnedBot(env, userId, botId);
  const body = await readJson<{ kind?: 'text' | 'image'; brief?: string; prompt?: string }>(req);

  if (body.kind === 'image') {
    const prompt = body.prompt?.trim() || `Friendly avatar icon for a chatbot named ${bot.name}`;
    const key = await generateImage(env, userId, prompt);
    await env.DB.prepare('UPDATE bots SET avatar_key = ?, updated_at = unixepoch() WHERE id = ?')
      .bind(key, botId)
      .run();
    await env.DB.prepare('INSERT INTO generations (id, user_id, kind, prompt, output) VALUES (?, ?, ?, ?, ?)')
      .bind(randomId(), userId, 'image', prompt, key)
      .run();
    return json({ avatar_url: `/media/${key}`, bot: ownerBot(await getOwnedBot(env, userId, botId)) });
  }

  if (body.kind === 'text') {
    const brief = body.brief?.trim();
    if (!brief) throw new HttpError(400, 'brief is required');
    const draft = await draftPersona(env, brief);
    await env.DB.prepare('INSERT INTO generations (id, user_id, kind, prompt, output) VALUES (?, ?, ?, ?, ?)')
      .bind(randomId(), userId, 'text', brief, draft.system_prompt)
      .run();
    return json({ draft });
  }

  throw new HttpError(400, 'kind must be "text" or "image"');
}

async function connectTelegram(req: Request, env: Env, userId: string, botId: string): Promise<Response> {
  const bot = await getOwnedBot(env, userId, botId);
  const { token } = await readJson<{ token?: string }>(req);
  if (!token || !/^\d+:[\w-]{20,}$/.test(token)) throw new HttpError(400, 'Invalid Telegram bot token');

  const me = await getTelegramMe(token);
  const tokenHash = await sha256Hex(token);
  const duplicate = await env.DB.prepare('SELECT id FROM bots WHERE telegram_token_hash = ? AND id != ?')
    .bind(tokenHash, botId)
    .first();
  if (duplicate) throw new HttpError(409, 'This Telegram bot is already connected to another BotForge bot.');
  const webhookSecret = randomId(24);
  const webhookUrl = `${env.PUBLIC_BASE_URL}/webhook/telegram/${botId}`;
  await setTelegramWebhook(token, webhookUrl, webhookSecret);

  const encrypted = await encryptSecret(token, env.ENCRYPTION_KEY);
  await env.DB.prepare(
    `UPDATE bots SET telegram_token_enc = ?, telegram_username = ?, webhook_secret = ?, telegram_token_hash = ?,
     updated_at = unixepoch() WHERE id = ?`,
  )
    .bind(encrypted, me.username ?? null, webhookSecret, tokenHash, bot.id)
    .run();

  return json({ ok: true, telegram_username: me.username ?? null });
}

async function disconnectTelegram(env: Env, userId: string, botId: string): Promise<Response> {
  const bot = await getOwnedBot(env, userId, botId);
  if (bot.telegram_token_enc) {
    const token = await decryptSecret(bot.telegram_token_enc, env.ENCRYPTION_KEY);
    await removeTelegramWebhook(token).catch(() => undefined);
  }
  await env.DB.prepare(
    `UPDATE bots SET telegram_token_enc = NULL, telegram_username = NULL, webhook_secret = NULL,
     telegram_token_hash = NULL, updated_at = unixepoch() WHERE id = ?`,
  )
    .bind(botId)
    .run();
  return json({ ok: true });
}
