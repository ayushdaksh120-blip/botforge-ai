import type { Env } from '../types';
import { json, readJson, HttpError, requireUser } from '../lib/http';

// POST /api/architect/analyze
// User input ko padh kar AI batayega ki API key chahiye ya nahi, aur konsi website ki key lagegi
export async function handleArchitectAnalyze(req: Request, env: Env): Promise<Response> {
  await requireUser(req, env);
  const body = await readJson<{ idea?: string }>(req);
  const idea = (body.idea || '').trim();
  if (!idea) throw new HttpError(400, 'Please describe what type of bot you want.');

  const prompt = `You are a senior bot architect. Analyze this bot idea: "${idea}".
Determine if it needs an external third-party API key (for example: YouTube/Instagram downloaders, weather, crypto prices, SMS, translation, stock data, etc.).
Reply ONLY with valid JSON in this exact format:
{
  "bot_tier": "chat" | "image" | "powerful",
  "needs_api_key": true | false,
  "api_reason": "short 1-line reason",
  "recommended_api_site": "1 short line naming the exact website/API needed (e.g. RapidAPI Social Downloader - rapidapi.com) or null if none",
  "suggested_commands": ["/start", "/help"]
}`;

  const aiRes = await env.AI.run('@cf/meta/llama-3.3-70b-instruct-fp8-fast', {
    messages: [{ role: 'user', content: prompt }],
    max_tokens: 300,
  }) as { response?: string };

  let parsed = {
    bot_tier: 'chat',
    needs_api_key: false,
    api_reason: 'Standard AI bot — works directly on BotForge.',
    recommended_api_site: null,
    suggested_commands: ['/start', '/help'],
  };

  try {
    const raw = (aiRes.response || '{}').replace(/```json|```/g, '').trim();
    parsed = { ...parsed, ...JSON.parse(raw) };
  } catch {}

  return json({ analysis: parsed });
}

// Helper: Check Bot Limit (2 chat/image + 1 powerful) & Credits (30 total)
export async function checkAndDeductCredits(
  env: Env,
  userId: string,
  tier: 'chat' | 'image' | 'powerful'
): Promise<void> {
  const cost = tier === 'powerful' ? 20 : 5;

  const user = await env.DB.prepare('SELECT credits FROM users WHERE id = ?')
    .bind(userId).first<{ credits: number }>();
  const credits = user?.credits ?? 30;
  if (credits < cost) {
    throw new HttpError(402, `Insufficient credits. Need ${cost} credits, you have ${credits}.`);
  }

  const { results } = await env.DB.prepare('SELECT tier FROM bots WHERE user_id = ?')
    .bind(userId).all<{ tier: string }>();
  const list = results ?? [];
  const chatImageCount = list.filter((b) => b.tier === 'chat' || b.tier === 'image').length;
  const powerfulCount = list.filter((b) => b.tier === 'powerful').length;

  if (list.length >= 3) {
    throw new HttpError(403, 'Maximum limit reached: 1 email can create only 3 bots.');
  }
  if (tier === 'powerful' && powerfulCount >= 1) {
    throw new HttpError(403, 'You can create only 1 Powerful (Coding/API) bot per email.');
  }
  if ((tier === 'chat' || tier === 'image') && chatImageCount >= 2) {
    throw new HttpError(403, 'You can create only 2 Chat/Image bots per email.');
  }

  await env.DB.prepare('UPDATE users SET credits = credits - ? WHERE id = ?')
    .bind(cost, userId).run();
}
