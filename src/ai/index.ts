// AI generation layer: text (chat + drafting) and images (avatars / visuals), both via Workers AI.
import type { Env } from '../types';
import { HttpError } from '../lib/http';
import { randomId } from '../lib/crypto';

export interface ChatTurn {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

const FALLBACK_MODEL = '@cf/meta/llama-4-scout-17b-16e-instruct';

function extractText(result: any): string {
  if (!result) return '';
  if (typeof result === 'string') return result.trim();
  if (typeof result.response === 'string') return result.response.trim();
  const choice = result.choices?.[0]?.message?.content;
  if (typeof choice === 'string') return choice.trim();
  return '';
}

/** Runs a chat completion against a Workers AI text model. */
export async function generateText(env: Env, model: string, messages: ChatTurn[], maxTokens = 512): Promise<string> {
  const chosenModel = !model || /llama-3\.[13]-/.test(model) ? FALLBACK_MODEL : model; // retired models fall back to Scout
  let result: any;
  try {
    result = await env.AI.run(chosenModel as any, { messages, max_tokens: maxTokens });
  } catch {
    result = await env.AI.run(FALLBACK_MODEL as any, { messages, max_tokens: maxTokens });
  }
  const text = extractText(result);
  if (!text) throw new HttpError(502, 'The AI model returned an empty response');
  return text;
}

/** Drafts a bot system prompt + greeting from a short natural-language brief. */
export async function draftPersona(env: Env, brief: string): Promise<{ system_prompt: string; greeting: string }> {
  try {
    const raw = await generateText(
      env,
      env.DEFAULT_CHAT_MODEL || FALLBACK_MODEL,
      [
        {
          role: 'system',
          content:
            'You write configuration for chatbots. Reply with ONLY a JSON object with keys "system_prompt" (a detailed instruction for the bot, 80-200 words) and "greeting" (one short opening message).',
        },
        { role: 'user', content: `Bot brief: ${brief}` },
      ],
      700,
    );
    const match = raw.match(/\{[\s\S]*\}/);
    if (match) {
      try {
        const parsed = JSON.parse(match[0]);
        if (parsed.system_prompt && parsed.greeting) return parsed;
      } catch {
        /* fall through */
      }
    }
  } catch {
    /* If AI drafting fails, fall back cleanly so bot creation never breaks */
  }
  return {
    system_prompt: `You are a helpful, friendly AI assistant. ${brief}`,
    greeting: 'Hi! How can I help you today?',
  };
}

/** Generates an image with Workers AI and stores it in R2. Returns the R2 key. */
export async function generateImage(env: Env, userId: string, prompt: string): Promise<string> {
  const result = (await env.AI.run(env.IMAGE_MODEL as any, { prompt, steps: 4 })) as { image?: string };
  if (!result?.image) throw new HttpError(502, 'The image model returned no image');

  const bytes = Uint8Array.from(atob(result.image), (c) => c.charCodeAt(0));
  const key = `${userId}/${randomId(12)}.png`;
  await env.MEDIA.put(key, bytes, { httpMetadata: { contentType: 'image/png' } });
  return key;
}
