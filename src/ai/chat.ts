import type { Env, Bot } from '../types';
import { generateText, type ChatTurn } from './index';
import { loadHistory, saveTurn } from '../lib/bots';

/**
 * Produces one bot reply for a session: loads history, prepends the bot's system prompt,
 * calls the model, and persists both turns. Used by both the web widget and Telegram.
 */
export async function replyAsBot(env: Env, bot: Bot, sessionId: string, userText: string): Promise<string> {
  const history = await loadHistory(env, bot.id, sessionId);
  const messages: ChatTurn[] = [
    { role: 'system', content: bot.system_prompt },
    ...history.map((m: { role: 'user' | 'assistant'; content: string }): ChatTurn => ({ role: m.role, content: m.content })),
    { role: 'user', content: userText },
  ];

  const reply = await generateText(env, bot.model || env.DEFAULT_CHAT_MODEL, messages, 512);
  await saveTurn(env, bot.id, sessionId, userText, reply);
  return reply;
}
