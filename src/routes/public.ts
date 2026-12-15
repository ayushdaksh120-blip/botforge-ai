import type { Env } from '../types';
import { publicBot } from '../types';
import { json, readJson, HttpError } from '../lib/http';
import { getBot } from '../lib/bots';
import { replyAsBot } from '../ai/chat';
import { loadHistory } from '../lib/bots';

/**
 * Public, unauthenticated endpoints used by the embeddable web chat widget.
 *   GET  /c/:botId            -> bot info (name, greeting, avatar)
 *   GET  /c/:botId/history?session=...
 *   POST /c/:botId/message    { session, message }
 */
export async function handlePublic(req: Request, env: Env, path: string): Promise<Response> {
  const [, , botId, action] = path.split('/'); // ['', 'c', botId, action]
  const bot = await getBot(env, botId);
  if (!bot.is_public) throw new HttpError(404, 'Bot not found');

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
