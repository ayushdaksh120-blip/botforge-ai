import type { Env, Bot } from '../types';
import { HttpError } from './http';

export async function getOwnedBot(env: Env, userId: string, botId: string): Promise<Bot> {
  const bot = await env.DB.prepare('SELECT * FROM bots WHERE id = ? AND user_id = ?')
    .bind(botId, userId)
    .first<Bot>();
  if (!bot) throw new HttpError(404, 'Bot not found');
  return bot;
}

export async function getBot(env: Env, botId: string): Promise<Bot> {
  const bot = await env.DB.prepare('SELECT * FROM bots WHERE id = ?').bind(botId).first<Bot>();
  if (!bot) throw new HttpError(404, 'Bot not found');
  return bot;
}

/** Loads the most recent turns of a conversation, oldest first. */
export async function loadHistory(env: Env, botId: string, sessionId: string, limit = 20) {
  const { results } = await env.DB.prepare(
    `SELECT role, content FROM (
       SELECT id, role, content FROM messages WHERE bot_id = ? AND session_id = ?
       ORDER BY id DESC LIMIT ?
     ) ORDER BY id ASC`,
  )
    .bind(botId, sessionId, limit)
    .all<{ role: 'user' | 'assistant'; content: string }>();
  return results ?? [];
}

export async function saveTurn(env: Env, botId: string, sessionId: string, user: string, assistant: string) {
  await env.DB.batch([
    env.DB.prepare('INSERT INTO messages (bot_id, session_id, role, content) VALUES (?, ?, ?, ?)').bind(
      botId,
      sessionId,
      'user',
      user,
    ),
    env.DB.prepare('INSERT INTO messages (bot_id, session_id, role, content) VALUES (?, ?, ?, ?)').bind(
      botId,
      sessionId,
      'assistant',
      assistant,
    ),
  ]);
}
