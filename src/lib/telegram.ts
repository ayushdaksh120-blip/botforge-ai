const API = 'https://api.telegram.org';

interface TgResponse<T> {
  ok: boolean;
  result?: T;
  description?: string;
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

export async function setTelegramWebhook(token: string, url: string, secretToken: string) {
  await call(token, 'setWebhook', {
    url,
    secret_token: secretToken,
    allowed_updates: ['message'],
    drop_pending_updates: true,
  });
}

export async function removeTelegramWebhook(token: string) {
  await call(token, 'deleteWebhook', { drop_pending_updates: true });
}

/** Sends a text message; splits anything over Telegram's 4096-character limit. */
export async function sendTelegramMessage(token: string, chatId: number | string, text: string) {
  const LIMIT = 4000;
  for (let i = 0; i < text.length; i += LIMIT) {
    await call(token, 'sendMessage', { chat_id: chatId, text: text.slice(i, i + LIMIT) });
  }
}

export async function sendTelegramChatAction(token: string, chatId: number | string) {
  await call(token, 'sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => undefined);
}
