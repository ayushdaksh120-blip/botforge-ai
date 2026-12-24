const API = 'https://api.telegram.org';

interface TgResponse<T> {
  ok: boolean;
  result?: T;
  description?: string;
}

export interface TgInlineButton {
  text: string;
  callback_data?: string;
  url?: string;
}

async function call<T>(token: string, method: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API}/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = (await res.json()) as TgResponse<T>;
  if (!data.ok) throw new Error(`Telegram ${method} failed: ${data.description ?? res.status}`);
  return data.result as T;
}

export async function getTelegramMe(token: string): Promise<{ username?: string; first_name?: string }> {
  return call<{ username?: string; first_name?: string }>(token, 'getMe');
}

export async function getTelegramChatMemberStatus(token: string, chatId: string, userId: number): Promise<string> {
  const member = await call<{ status: string }>(token, 'getChatMember', { chat_id: chatId, user_id: userId });
  return member.status;
}

export async function setTelegramWebhook(token: string, url: string, secretToken: string) {
  await call(token, 'setWebhook', {
    url,
    secret_token: secretToken,
    allowed_updates: ['message', 'callback_query'],
    drop_pending_updates: true,
  });
}

export async function removeTelegramWebhook(token: string) {
  await call(token, 'deleteWebhook', { drop_pending_updates: true });
}

/** Sends a text message with optional inline keyboard buttons; splits long messages safely. */
export async function sendTelegramMessage(
  token: string,
  chatId: number | string,
  text: string,
  buttons?: TgInlineButton[][],
) {
  const LIMIT = 4000;
  const reply_markup = buttons && buttons.length ? { inline_keyboard: buttons } : undefined;
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += LIMIT) {
    chunks.push(text.slice(i, i + LIMIT));
  }
  if (!chunks.length) chunks.push('...');

  for (let idx = 0; idx < chunks.length; idx++) {
    const isLast = idx === chunks.length - 1;
    await call(token, 'sendMessage', {
      chat_id: chatId,
      text: chunks[idx],
      ...(isLast && reply_markup ? { reply_markup } : {}),
    });
  }
}

/** Sends a binary image buffer (e.g. from Workers AI Flux) directly to Telegram chat. */
export async function sendTelegramPhoto(
  token: string,
  chatId: number | string,
  imageBytes: Uint8Array,
  caption?: string,
) {
  const form = new FormData();
  form.append('chat_id', String(chatId));
  form.append('photo', new Blob([imageBytes], { type: 'image/png' }), 'botforge.png');
  if (caption) form.append('caption', caption.slice(0, 1000));

  const res = await fetch(`${API}/bot${token}/sendPhoto`, {
    method: 'POST',
    body: form,
  });
  const data = (await res.json()) as TgResponse<unknown>;
  if (!data.ok) throw new Error(`Telegram sendPhoto failed: ${data.description ?? res.status}`);
}

export async function answerTelegramCallback(token: string, callbackQueryId: string, text?: string) {
  await call(token, 'answerCallbackQuery', {
    callback_query_id: callbackQueryId,
    ...(text ? { text } : {}),
  }).catch(() => undefined);
}

export async function sendTelegramChatAction(
  token: string,
  chatId: number | string,
  action: 'typing' | 'upload_photo' = 'typing',
) {
  await call(token, 'sendChatAction', { chat_id: chatId, action }).catch(() => undefined);
}
