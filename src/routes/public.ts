import type { Env } from '../types';
import { publicBot } from '../types';
import { json, readJson, HttpError, requireUser } from '../lib/http';
import { randomId } from '../lib/crypto';
import { getBot, loadHistory } from '../lib/bots';
import { replyAsBot } from '../ai/chat';

/**
 * Public endpoints for the embeddable chat widget and community showcase.
 *   GET  /c/showcase                -> ranked public bots (ordered by likes DESC)
 *   GET  /c/:botId                  -> bot info (name, greeting, avatar)
 *   GET  /c/:botId/history?session= -> chat history
 *   POST /c/:botId/message          -> { session, message }
 *   POST /c/:botId/like             -> toggle like (auth required)
 *   GET  /c/:botId/comments         -> list comments
 *   POST /c/:botId/comments         -> add comment (auth required)
 */
export async function handlePublic(req: Request, env: Env, path: string): Promise<Response> {
  // 1. Community Showcase Leaderboard (ordered by most likes)
  if (path === '/c/showcase' && req.method === 'GET') {
    const { results } = await env.DB.prepare(`
      SELECT b.id, b.name, b.description, b.greeting, b.avatar_key, b.telegram_username, b.model,
             (SELECT COUNT(*) FROM bot_likes l WHERE l.bot_id = b.id) AS likes,
             (SELECT COUNT(*) FROM bot_comments c WHERE c.bot_id = b.id) AS comments_count
      FROM bots b
      WHERE b.is_public = 1
      ORDER BY likes DESC, b.created_at DESC
      LIMIT 30
    `).all();
    return json({ bots: results ?? [] });
  }

  const [, , botId, action] = path.split('/'); // ['', 'c', botId, action]
  if (!botId) throw new HttpError(404, 'Not found');

  const bot = await getBot(env, botId);
  if (!bot.is_public) throw new HttpError(404, 'Bot not found');

  // 2. Like Toggle (requires login)
  if (action === 'like' && req.method === 'POST') {
    const user = await requireUser(req, env);
    const existing = await env.DB.prepare('SELECT 1 FROM bot_likes WHERE bot_id = ? AND user_id = ?')
      .bind(bot.id, user.id)
      .first();
    if (existing) {
      await env.DB.prepare('DELETE FROM bot_likes WHERE bot_id = ? AND user_id = ?')
        .bind(bot.id, user.id)
        .run();
    } else {
      await env.DB.prepare('INSERT INTO bot_likes (bot_id, user_id) VALUES (?, ?)')
        .bind(bot.id, user.id)
        .run();
    }
    const row = await env.DB.prepare('SELECT COUNT(*) AS cnt FROM bot_likes WHERE bot_id = ?')
      .bind(bot.id)
      .first<{ cnt: number }>();
    return json({ liked: !existing, likes: row?.cnt ?? 0 });
  }

  // 3. Comments (list & post)
  if (action === 'comments') {
    if (req.method === 'GET') {
      const { results } = await env.DB.prepare(
        'SELECT id, user_email, content, created_at FROM bot_comments WHERE bot_id = ? ORDER BY created_at DESC LIMIT 30',
      )
        .bind(bot.id)
        .all();
      return json({ comments: results ?? [] });
    }
    if (req.method === 'POST') {
      const user = await requireUser(req, env);
      const body = await readJson<{ content?: string }>(req);
      const content = (body.content || '').trim().slice(0, 500);
      if (!content) throw new HttpError(400, 'Comment cannot be empty');
      const id = randomId();
      await env.DB.prepare(
        'INSERT INTO bot_comments (id, bot_id, user_id, user_email, content) VALUES (?, ?, ?, ?, ?)',
      )
        .bind(id, bot.id, user.id, user.email, content)
        .run();
      return json({ ok: true, id }, 201);
    }
  }

  // 4. Existing public bot info & chat endpoints
  if (!action && req.method === 'GET') {
    return json({ bot: publicBot(bot) });
  }

  if (action === 'history' && req.method === 'GET') {
    const session = new URL(req.url).searchParams.get('session') ?? '';
    if (!session || session.length > 128) throw new HttpError(400, 'Invalid session');
    const history = await loadHistory(env, bot.id, session, 50);
    return json({ messages: history });
  }

  if (action === 'message' && req.method === 'POST') {
    const body = await readJson<{ session?: string; message?: string }>(req);
    const session = body.session ?? '';
    const message = body.message?.trim() ?? '';
    if (!session || session.length > 128) throw new HttpError(400, 'Invalid session');
    if (!message) throw new HttpError(400, 'Message is required');
    if (message.length > 2000) throw new HttpError(413, 'Message is too long (2000 characters max)');

    const reply = await replyAsBot(env, bot, session, message);
    return json({ reply });
  }

  throw new HttpError(404, 'Not found');
}
