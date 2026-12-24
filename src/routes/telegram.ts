import type { Env, Bot, BotConfig } from '../types';
import { HttpError } from '../lib/http';
import { getBot } from '../lib/bots';
import { decryptSecret } from '../lib/crypto';
import { replyAsBot } from '../ai/chat';
import {
  sendTelegramMessage,
  sendTelegramPhoto,
  sendTelegramChatAction,
  answerTelegramCallback,
  getTelegramChatMemberStatus,
  type TgInlineButton,
} from '../lib/telegram';

interface TgUpdate {
  message?: {
    chat: { id: number; type: string };
    text?: string;
    caption?: string;
    photo?: Array<{ file_id: string }>;
    from?: { id: number; is_bot?: boolean; first_name?: string };
  };
  callback_query?: {
    id: string;
    data?: string;
    from: { id: number; first_name?: string };
    message?: { chat: { id: number } };
  };
}

function getConfig(bot: Bot): BotConfig {
  if (!bot.config_json) return { mode: 'ai_chat', commands: [], buttons: [] };
  try {
    return { mode: 'ai_chat', commands: [], buttons: [], ...JSON.parse(bot.config_json) };
  } catch {
    return { mode: 'ai_chat', commands: [], buttons: [] };
  }
}

function toTgButtons(cfg: BotConfig): TgInlineButton[][] {
  const btns = (cfg.buttons || []).slice(0, 6);
  const rows: TgInlineButton[][] = [];
  for (let i = 0; i < btns.length; i += 2) {
    rows.push(
      btns.slice(i, i + 2).map((b) =>
        b.type === 'url' && /^https?:\/\//i.test(b.value)
          ? { text: b.text.slice(0, 32), url: b.value }
          : { text: b.text.slice(0, 32), callback_data: `act:${b.value.slice(0, 56)}` },
      ),
    );
  }
  return rows;
}

function parseReplyAndButtons(raw: string): { text: string; buttons: TgInlineButton[][] } {
  const buttons: TgInlineButton[][] = [];
  const cleanLines: string[] = [];
  for (const line of raw.split('\n')) {
    const match = line.trim().match(/^\[BTN:\s*([^|\]]+)\|\s*([^\]]+)\]$/i);
    if (match && buttons.length < 4) {
      const label = match[1].trim().slice(0, 32);
      const payload = match[2].trim();
      buttons.push(
        /^https?:\/\//i.test(payload)
          ? [{ text: label, url: payload }]
          : [{ text: label, callback_data: `act:${payload.slice(0, 56)}` }],
      );
    } else {
      cleanLines.push(line);
    }
  }
  return { text: cleanLines.join('\n').trim(), buttons };
}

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

async function handleImageCommand(env: Env, token: string, chatId: number, prompt: string) {
  if (!prompt.trim()) {
    await sendTelegramMessage(token, chatId, '🎨 Example: /image neon cyber car in rain');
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

async function processBotTurn(env: Env, bot: Bot, token: string, chatId: number, input: string, userId?: number) {
  const trimmed = input.trim();
  const lower = trimmed.toLowerCase();
  const cfg = getConfig(bot);

  // Force-subscribe gate: user must join the channel before using the bot.
  const fs = cfg.force_subscribe;
  if (fs?.enabled && fs.channel && userId) {
    let joined = true;
    try {
      const status = await getTelegramChatMemberStatus(token, fs.channel, userId);
      joined = ['member', 'administrator', 'creator'].includes(status);
    } catch {
      joined = true; // fail open if bot is not admin in the channel yet
    }
    if (!joined) {
      await sendTelegramMessage(
        token,
        chatId,
        `🔒 Please join our channel first to use this bot:\n${fs.url || 'https://t.me/' + fs.channel.replace('@', '')}\n\nAfter joining, tap the button below.`,
        [
          [{ text: '📢 Join Channel', url: fs.url || 'https://t.me/' + fs.channel.replace('@', '') }],
          [{ text: '✅ Joined / Check again', callback_data: 'check_joined' }],
        ],
      );
      return;
    }
    if (trimmed === '__check_joined__') {
      await sendTelegramMessage(token, chatId, `✅ Thanks for joining! Send /start to use ${bot.name}.`);
      return;
    }
  }
  const customButtons = toTgButtons(cfg);

  // 1. /start command (uses custom start_message + custom buttons)
  if (trimmed === '/start') {
    const welcome = cfg.start_message || bot.greeting || `Welcome to ${bot.name}!`;
    await sendTelegramMessage(token, chatId, welcome, customButtons.length ? customButtons : undefined);
    return;
  }

  // 2. Custom Admin Commands (exact match e.g. /help, /plans, /support)
  const cmdMatch = (cfg.commands || []).find(
    (c) => c.command.trim().toLowerCase() === lower.split(/\s+/)[0],
  );
  if (cmdMatch) {
    await sendTelegramMessage(token, chatId, cmdMatch.reply, customButtons.length ? customButtons : undefined);
    return;
  }

  // 3. Built-in /image command
  if (/^\/image(@\w+)?(\s|$)/i.test(trimmed)) {
    await handleImageCommand(env, token, chatId, trimmed.replace(/^\/image(@\w+)?\s*/i, ''));
    return;
  }

  // 4. Smart Video / Social Link Handler
  const mediaLink = detectMediaLink(trimmed);
  if (mediaLink) {
    const encodedUrl = encodeURIComponent(mediaLink.url);
    await sendTelegramMessage(
      token,
      chatId,
      `✅ ${mediaLink.platform} link detected!\n\nChoose an action below:`,
      [
        [
          { text: '🎬 Video HD (MP4)', url: `https://cobalt.tools/?u=${encodedUrl}` },
          { text: '🎵 Audio (MP3)', url: `https://cobalt.tools/?u=${encodedUrl}` },
        ],
        ...customButtons.slice(0, 1),
      ],
    );
    return;
  }

  // 5. STRICT UTILITY MODE: Do NOT chat on "hi" or random messages!
  if (cfg.mode === 'strict_utility') {
    const fallback =
      cfg.fallback_message ||
      `Please tap /start or send a valid command/link to use ${bot.name}.`;
    await sendTelegramMessage(token, chatId, fallback, customButtons.length ? customButtons : undefined);
    return;
  }

  // 6. AI Chat / Hybrid Mode (includes uploaded knowledge_text context)
  const contextNote = cfg.knowledge_text
    ? `\n\n[Reference Knowledge]\n${cfg.knowledge_text.slice(0, 1500)}\n\n`
    : '';
  const replyRaw = await replyAsBot(env, bot, `tg:${chatId}`, `${contextNote}${trimmed.slice(0, 2000)}`);
  const { text, buttons } = parseReplyAndButtons(replyRaw);
  await sendTelegramMessage(token, chatId, text, buttons.length ? buttons : undefined);
}

export async function handleTelegramWebhook(req: Request, env: Env, botId: string): Promise<Response> {
  if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed');
  const bot = await getBot(env, botId);
  if (!bot.telegram_token_enc || !bot.webhook_secret) throw new HttpError(404, 'Telegram not connected');

  const header = req.headers.get('X-Telegram-Bot-Api-Secret-Token') ?? '';
  if (header !== bot.webhook_secret) throw new HttpError(401, 'Bad webhook secret');

  if ((bot as any).expires_at && (bot as any).expires_at <= Math.floor(Date.now() / 1000)) {
    return new Response('ok'); // fixed-time bot expired: paused, not deleted
  }

  const update = (await req.json()) as TgUpdate;
  const token = await decryptSecret(bot.telegram_token_enc, env.ENCRYPTION_KEY);

  if (update.callback_query) {
    const cq = update.callback_query;
    const chatId = cq.message?.chat.id;
    const data = cq.data || '';
    const work = (async () => {
      await answerTelegramCallback(token, cq.id);
      if (!chatId) return;
      if (data === 'cmd:reset') {
        await sendTelegramMessage(token, chatId, '✅ Session reset!');
        return;
      }
      if (data === 'check_joined') {
        await processBotTurn(env, bot, token, chatId, '__check_joined__', cq.from.id);
        return;
      }
      if (data.startsWith('act:')) {
        await sendTelegramChatAction(token, chatId, 'typing');
        await processBotTurn(env, bot, token, chatId, data.slice(4), cq.from.id);
      }
    })();
    (req as any).__waitUntil?.(work);
    return new Response('ok');
  }

  const msg = update.message;
  if (!msg || msg.from?.is_bot) return new Response('ok');
  const incomingText =
    msg.text || (msg.photo ? `[User sent a photo] ${msg.caption || 'Help me with this image.'}` : '');
  if (!incomingText) return new Response('ok');

  const chatId = msg.chat.id;
  const work = (async () => {
    try {
      await sendTelegramChatAction(token, chatId, 'typing');
      await processBotTurn(env, bot, token, chatId, incomingText, msg.from?.id);
    } catch (err) {
      console.error('telegram reply failed', err);
      await sendTelegramMessage(token, chatId, '⚠️ Temporary error — please try again.').catch(() => undefined);
    }
  })();

  (req as any).__waitUntil?.(work);
  return new Response('ok');
}
