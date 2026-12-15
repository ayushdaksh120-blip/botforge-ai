import type { Env } from '../types';
import { HttpError } from '../lib/http';
import { getBot } from '../lib/bots';
import { decryptSecret } from '../lib/crypto';
import { replyAsBot } from '../ai/chat';
import { sendTelegramMessage, sendTelegramChatAction } from '../lib/telegram';

interface TgUpdate {
  message?: {
    chat: { id: number; type: string };
    text?: string;
    from?: { is_bot?: boolean };
  };
}

/**
 * POST /webhook/telegram/:botId
 * Telegram calls this for every message sent to the bot. We verify the secret token
 * header that we registered with setWebhook, then reply using the bot's persona.
 */
export async function handleTelegramWebhook(req: Request, env: Env, botId: string): Promise<Response> {
  if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed');

  const bot = await getBot(env, botId);
  if (!bot.telegram_token_enc || !bot.webhook_secret) throw new HttpError(404, 'Telegram not connected');

  const header = req.headers.get('X-Telegram-Bot-Api-Secret-Token') ?? '';
  if (header !== bot.webhook_secret) throw new HttpError(401, 'Bad webhook secret');

  const update = (await req.json()) as TgUpdate;
  const msg = update.message;
  // Ignore non-text, other bots, and empty messages.
  if (!msg?.text || msg.from?.is_bot) return new Response('ok');

  const token = await decryptSecret(bot.telegram_token_enc, env.ENCRYPTION_KEY);
  const chatId = msg.chat.id;

  // Acknowledge Telegram quickly; do the AI work in the background so the webhook never times out.
  const work = (async () => {
    try {
      await sendTelegramChatAction(token, chatId);
      if (msg.text === '/start') {
        await sendTelegramMessage(token, chatId, bot.greeting ?? 'Hi! How can I help you today?');
        return;
      }
      const reply = await replyAsBot(env, bot, `tg:${chatId}`, msg.text!.slice(0, 2000));
      await sendTelegramMessage(token, chatId, reply);
    } catch (err) {
      console.error('telegram reply failed', err);
      await sendTelegramMessage(token, chatId, 'Sorry, something went wrong. Please try again.').catch(() => undefined);
    }
  })();

  // ExecutionContext is available on the request via the Worker runtime's waitUntil in index.ts.
  (req as any).__waitUntil?.(work);
  return new Response('ok');
}
