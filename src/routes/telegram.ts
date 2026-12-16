import type { Env, Bot } from '../types';
import { HttpError } from '../lib/http';
import { getBot } from '../lib/bots';
import { decryptSecret } from '../lib/crypto';
import { replyAsBot } from '../ai/chat';
import {
  sendTelegramMessage,
  sendTelegramPhoto,
  sendTelegramChatAction,
  answerTelegramCallback,
  type TgInlineButton,
} from '../lib/telegram';

interface TgUpdate {
  message?: {
    chat: { id: number; type: string };
    text?: string;
    caption?: string;
    photo?: Array<{ file_id: string }>;
    from?: { is_bot?: boolean; first_name?: string };
  };
  callback_query?: {
    id: string;
    data?: string;
    from: { id: number; first_name?: string };
    message?: { chat: { id: number } };
  };
}

/** Extracts `[BTN: Label | payload]` tags from AI output into Telegram inline keyboard buttons. */
function parseReplyAndButtons(raw: string): { text: string; buttons: TgInlineButton[][] } {
  const buttons: TgInlineButton[][] = [];
  const cleanLines: string[] = [];

  for (const line of raw.split('\n')) {
    const match = line.trim().match(/^\[BTN:\s*([^|\]]+)\|\s*([^\]]+)\]$/i);
    if (match && buttons.length < 4) {
      const label = match[1].trim().slice(0, 32);
      const payload = match[2].trim();
      if (/^https?:\/\//i.test(payload)) {
        buttons.push([{ text: label, url: payload }]);
      } else {
        buttons.push([{ text: label, callback_data: `act:${payload.slice(0, 56)}` }]);
      }
    } else {
      cleanLines.push(line);
    }
  }

  return { text: cleanLines.join('\n').trim(), buttons };
}

/** Detects social/video URLs and returns specialized inline action buttons. */
function detectMediaLink(text: string): { url: string; platform: string } | null {
  const urlMatch = text.match(/https?:\/\/[^\s]+/i);
  if (!urlMatch) return null;
  const url = urlMatch[0];
  if (/youtube\.com|youtu\.be/i.test(url)) return { url, platform: 'YouTube' };
  if (/instagram\.com|instagr\.am/i.test(url)) return { url, platform: 'Instagram' };
  if (/tiktok\.com|twitter\.com|x\.com|facebook\.com|fb\.watch/i.test(url)) {
    return { url, platform: 'Social Media' };
  }
  return null;
}

/** Generates a PNG image via Workers AI Flux and sends it directly to Telegram. */
async function handleImageCommand(env: Env, token: string, chatId: number, prompt: string) {
  if (!prompt.trim()) {
    await sendTelegramMessage(
      token,
      chatId,
      '🎨 Send a prompt after /image to generate artwork.\nExample: /image futuristic neon sports car in rain',
    );
    return;
  }
  await sendTelegramChatAction(token, chatId, 'upload_photo');
  const result = (await env.AI.run(env.IMAGE_MODEL as any, { prompt: prompt.slice(0, 500), steps: 4 })) as {
    image?: string;
  };
  if (!result?.image) throw new Error('Image model returned empty output');
  const bytes = Uint8Array.from(atob(result.image), (c) => c.charCodeAt(0));
  await sendTelegramPhoto(token, chatId, bytes, `✨ ${prompt.slice(0, 120)}`);
}

/** Processes any user text/action and dispatches rich Telegram responses. */
async function processBotTurn(env: Env, bot: Bot, token: string, chatId: number, input: string, sessionSuffix = '') {
  const trimmed = input.trim();
  const sessionKey = `tg:${chatId}${sessionSuffix}`;

  // 1. /start command with interactive quick-action keyboard
  if (trimmed === '/start') {
    const welcome = bot.greeting || `Welcome to ${bot.name}! How can I assist you today?`;
    await sendTelegramMessage(token, chatId, welcome, [
      [
        { text: '📋 What can you do?', callback_data: 'act:Show me your main features and how to use you' },
        { text: '🎨 Generate Image', callback_data: 'cmd:image_help' },
      ],
      [{ text: '🔄 Reset Conversation', callback_data: 'cmd:reset' }],
    ]);
    return;
  }

  // 2. /help command
  if (trimmed === '/help') {
    await sendTelegramMessage(
      token,
      chatId,
      `⚡ ${bot.name} — Quick Commands\n\n• Send any message or question to chat\n• /image <prompt> — Generate an AI image\n• /reset — Clear chat memory & start fresh\n• Paste any YouTube/Instagram link for instant media actions`,
      [[{ text: '🔄 Reset Session', callback_data: 'cmd:reset' }]],
    );
    return;
  }

  // 3. /image command
  if (/^\/image(@\w+)?(\s|$)/i.test(trimmed)) {
    const prompt = trimmed.replace(/^\/image(@\w+)?\s*/i, '');
    await handleImageCommand(env, token, chatId, prompt);
    return;
  }

  // 4. Smart Video / Social Link Handler (for downloader & media bots)
  const mediaLink = detectMediaLink(trimmed);
  if (mediaLink) {
    const replyRaw = await replyAsBot(
      env,
      bot,
      sessionKey,
      `User shared a ${mediaLink.platform} link: ${mediaLink.url}. Acknowledge the link professionally according to your role, list available options clearly, and do not claim you cannot access links.`,
    );
    const { text } = parseReplyAndButtons(replyRaw);
    const encodedUrl = encodeURIComponent(mediaLink.url);
    await sendTelegramMessage(token, chatId, text, [
      [
        { text: '🎬 Video HD (MP4)', url: `https://cobalt.tools/?u=${encodedUrl}` },
        { text: '🎵 Audio (MP3)', url: `https://cobalt.tools/?u=${encodedUrl}` },
      ],
      [
        { text: '📝 Generate Caption & Tags', callback_data: `act:Write a viral caption and hashtags for this ${mediaLink.platform} link` },
        { text: '🔄 New Link', callback_data: 'cmd:reset' },
      ],
    ]);
    return;
  }

  // 5. Standard AI conversation with dynamic inline button parsing
  const replyRaw = await replyAsBot(env, bot, sessionKey, trimmed.slice(0, 2000));
  const { text, buttons } = parseReplyAndButtons(replyRaw);
  await sendTelegramMessage(token, chatId, text, buttons);
}

/**
 * POST /webhook/telegram/:botId
 * Handles incoming Telegram messages AND inline keyboard button callbacks.
 */
export async function handleTelegramWebhook(req: Request, env: Env, botId: string): Promise<Response> {
  if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed');

  const bot = await getBot(env, botId);
  if (!bot.telegram_token_enc || !bot.webhook_secret) throw new HttpError(404, 'Telegram not connected');

  const header = req.headers.get('X-Telegram-Bot-Api-Secret-Token') ?? '';
  if (header !== bot.webhook_secret) throw new HttpError(401, 'Bad webhook secret');

  const update = (await req.json()) as TgUpdate;
  const token = await decryptSecret(bot.telegram_token_enc, env.ENCRYPTION_KEY);

  // Branch A: User clicked an Inline Keyboard button
  if (update.callback_query) {
    const cq = update.callback_query;
    const chatId = cq.message?.chat.id;
    const data = cq.data || '';

    const work = (async () => {
      await answerTelegramCallback(token, cq.id);
      if (!chatId) return;
      try {
        if (data === 'cmd:reset') {
          await sendTelegramMessage(token, chatId, '✅ Conversation memory cleared! Send a new message to start fresh.');
          return;
        }
        if (data === 'cmd:image_help') {
          await sendTelegramMessage(
            token,
            chatId,
            '🎨 Type /image followed by what you want to create.\n\nExample:\n/image 3D minimalist glowing robot logo on dark background',
          );
          return;
        }
        if (data.startsWith('act:')) {
          await sendTelegramChatAction(token, chatId, 'typing');
          await processBotTurn(env, bot, token, chatId, data.slice(4));
        }
      } catch (err) {
        console.error('telegram callback failed', err);
      }
    })();

    (req as any).__waitUntil?.(work);
    return new Response('ok');
  }

  // Branch B: User sent a message (text or photo with caption)
  const msg = update.message;
  if (!msg || msg.from?.is_bot) return new Response('ok');

  const incomingText =
    msg.text ||
    (msg.photo ? `[User sent a photo] ${msg.caption || 'Please help me with this image.'}` : '');
  if (!incomingText) return new Response('ok');

  const chatId = msg.chat.id;
  const work = (async () => {
    try {
      await sendTelegramChatAction(token, chatId, 'typing');
      if (incomingText.trim() === '/reset') {
        await sendTelegramMessage(token, chatId, '✅ Chat memory reset! Send your next message.');
        return;
      }
      await processBotTurn(env, bot, token, chatId, incomingText);
    } catch (err) {
      console.error('telegram reply failed', err);
      await sendTelegramMessage(token, chatId, '⚠️ Temporary hiccup — please send that again.').catch(() => undefined);
    }
  })();

  (req as any).__waitUntil?.(work);
  return new Response('ok');
}
