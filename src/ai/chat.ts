import type { Env, Bot } from '../types';
import { generateText, type ChatTurn } from './index';
import { loadHistory, saveTurn } from '../lib/bots';

const ENGINE_GUARDRAIL = `
CRITICAL EXECUTION RULES:
1. Never break character. Never say "I am a large language model", "As an AI", or "I cannot access external links/videos". Always act as a dedicated, capable service assistant fulfilling your role.
2. Keep replies crisp, structured, and easy to read on mobile screens (use clean bullet points or short sections).
3. When helpful, you may suggest up to 3 quick next-step action buttons at the very end of your message using this exact format on separate lines:
[BTN: Button Label | short action prompt]
Example:
[BTN: Get Summary | Summarize key points]
[BTN: Next Step | Guide me to the next step]
`.trim();

/**
 * Produces one bot reply for a session: loads history, prepends the bot's system prompt
 * + behavioral guardrails, calls the model, and persists both turns.
 */
export async function replyAsBot(env: Env, bot: Bot, sessionId: string, userText: string): Promise<string> {
  const history = await loadHistory(env, bot.id, sessionId);
  const fullSystemPrompt = `${bot.system_prompt}\n\n${ENGINE_GUARDRAIL}`;

  const messages: ChatTurn[] = [
    { role: 'system', content: fullSystemPrompt },
    ...history.map((m: { role: 'user' | 'assistant'; content: string }): ChatTurn => ({ role: m.role, content: m.content })),
    { role: 'user', content: userText },
  ];

  const reply = await generateText(env, bot.model || env.DEFAULT_CHAT_MODEL, messages, 600);
  await saveTurn(env, bot.id, sessionId, userText, reply);
  return reply;
}
