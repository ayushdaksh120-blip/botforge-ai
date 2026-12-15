import type { Env, Bot } from '../types';
import { publicBot } from '../types';
import { json, readJson, HttpError, requireUser } from '../lib/http';
import { randomId, encryptSecret, decryptSecret, sha256Hex } from '../lib/crypto';
import { getOwnedBot } from '../lib/bots';
import { draftPersona, generateImage } from '../ai';
import { setTelegramWebhook, removeTelegramWebhook, getTelegramMe } from '../lib/telegram';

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

  // /api/bots/:id/telegram  -> connect / disconnect Telegram
  if (action === 'telegram') {
    if (req.method === 'PUT') return connectTelegram(req, env, user.id, botId);
    if (req.method === 'DELETE') return disconnectTelegram(env, user.id, botId);
    throw new HttpError(405, 'Method not allowed');
  }

  // /api/bots/:id
  if (!action) {
    if (req.method === 'GET') return json({ bot: publicBot(await getOwnedBot(env, user.id, botId)) });
    if (req.method === 'PATCH') return updateBot(req, env, user.id, botId);
    if (req.method === 'DELETE') {
      await getOwnedBot(env, user.id, botId);
      await env.DB.prepare('DELETE FROM bots WHERE id = ?').bind(botId).run();
      return json({ ok: true });
    }
  }
  throw new HttpError(404, 'Not found');
}

/**
 * POST /api/bots/quick  { token, brief? }
 * One-step creation: the user pastes a Telegram bot token. BotForge reads the bot's name from Telegram,
 * has the AI write its personality from the optional brief, saves it, and registers the webhook.
 */
async function quickCreate(req: Request, env: Env, userId: string): Promise<Response> {
  const body = await readJson<{ token?: string; brief?: string }>(req);
  const token = (body.token ?? '').trim();
  if (!/^\d+:[\w-]{20,}$/.test(token)) {
    throw new HttpError(400, 'That does not look like a Telegram bot token. It looks like 123456789:AAH...');
  }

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

  const id = randomId();
  const webhookSecret = randomId(24);
  const encrypted = await encryptSecret(token, env.ENCRYPTION_KEY);
  await env.DB.prepare(
    `INSERT INTO bots (id, user_id, name, description, system_prompt, model, greeting, is_public,
       telegram_token_enc, telegram_username, webhook_secret, telegram_token_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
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
    )
    .run();

  try {
    await setTelegramWebhook(token, `${env.PUBLIC_BASE_URL}/webhook/telegram/${id}`, webhookSecret);
  } catch {
    // Roll back so the user can retry with the same token.
    await env.DB.prepare('DELETE FROM bots WHERE id = ?').bind(id).run();
    throw new HttpError(502, 'Could not connect the bot to Telegram. Check that PUBLIC_BASE_URL is your live https URL.');
  }

  return json({ bot: publicBot(await getOwnedBot(env, userId, id)) }, 201);
}

async function listBots(env: Env, userId: string): Promise<Response> {
  const { results } = await env.DB.prepare('SELECT * FROM bots WHERE user_id = ? ORDER BY created_at DESC')
    .bind(userId)
    .all<Bot>();
  return json({ bots: (results ?? []).map(publicBot) });
}

async function createBot(req: Request, env: Env, userId: string): Promise<Response> {
  const body = await readJson<Partial<Omit<Bot, 'is_public'>> & { brief?: string; is_public?: boolean }>(req);
  if (!body.name?.trim()) throw new HttpError(400, 'Name is required');

  // If no system prompt is given but a brief is, have the AI draft one.
  let systemPrompt = body.system_prompt?.trim();
  let greeting = body.greeting?.trim();
  if (!systemPrompt && body.brief) {
    const draft = await draftPersona(env, body.brief);
    systemPrompt = draft.system_prompt;
    greeting ||= draft.greeting;
  }
  if (!systemPrompt) throw new HttpError(400, 'Provide a system_prompt or a brief');

  const id = randomId();
  await env.DB.prepare(
    `INSERT INTO bots (id, user_id, name, description, system_prompt, model, greeting, is_public)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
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
    )
    .run();

  return json({ bot: publicBot(await getOwnedBot(env, userId, id)) }, 201);
}

async function updateBot(req: Request, env: Env, userId: string, botId: string): Promise<Response> {
  await getOwnedBot(env, userId, botId);
  const body = await readJson<Partial<Bot>>(req);

  const allowed = ['name', 'description', 'system_prompt', 'model', 'greeting', 'is_public'] as const;
  const sets: string[] = [];
  const values: unknown[] = [];
  for (const key of allowed) {
    if (body[key] !== undefined) {
      sets.push(`${key} = ?`);
      values.push(key === 'is_public' ? (body[key] ? 1 : 0) : body[key]);
    }
  }
  if (sets.length === 0) throw new HttpError(400, 'Nothing to update');

  sets.push('updated_at = unixepoch()');
  await env.DB.prepare(`UPDATE bots SET ${sets.join(', ')} WHERE id = ?`)
    .bind(...values, botId)
    .run();
  return json({ bot: publicBot(await getOwnedBot(env, userId, botId)) });
}

/** POST /api/bots/:id/generate  { kind: "text", brief } | { kind: "image", prompt } */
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
    return json({ avatar_url: `/media/${key}`, bot: publicBot(await getOwnedBot(env, userId, botId)) });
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

/** PUT /api/bots/:id/telegram  { token } — validates the token, stores it encrypted, registers the webhook. */
async function connectTelegram(req: Request, env: Env, userId: string, botId: string): Promise<Response> {
  const bot = await getOwnedBot(env, userId, botId);
  const { token } = await readJson<{ token?: string }>(req);
  if (!token || !/^\d+:[\w-]{20,}$/.test(token)) throw new HttpError(400, 'Invalid Telegram bot token');

  const me = await getTelegramMe(token); // throws if the token is invalid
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
