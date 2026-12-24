import type { Env } from '../types';
import { json, readJson, HttpError, requireUser } from '../lib/http';
import { analyzeIdeaWithModel, ensureAutomationSchema } from '../lib/automation';

// POST /api/architect/analyze
// User input ko padh kar AI batayega ki API key chahiye ya nahi, aur konsi website ki key lagegi
export async function handleArchitectAnalyze(req: Request, env: Env): Promise<Response> {
  await requireUser(req, env);
  const body = await readJson<{ idea?: string }>(req);
  const idea = (body.idea || '').trim();
  if (!idea) throw new HttpError(400, 'Please describe what type of bot you want.');

  // Small checker model (budget-capped) with keyword fallback.
  await ensureAutomationSchema(env);
  const { analysis } = await analyzeIdeaWithModel(env, idea);
  const parsed = {
    bot_tier: analysis.botTier,
    needs_api_key: analysis.needsApi,
    api_reason: analysis.summary,
    recommended_api_site: analysis.apis.length
      ? analysis.apis.map((a) => `${a.name} - ${a.host}`).join(', ')
      : null,
    suggested_commands: ['/start', '/help'],
    apis: analysis.apis,
    missing_inputs: analysis.missingInputs,
  };

  return json({ analysis: parsed });
}

// Helper: Check Bot Limit (2 chat/image + 1 powerful) & Credits (30 total)
export async function checkAndDeductCredits(
  env: Env,
  userId: string,
  tier: 'chat' | 'image' | 'powerful'
): Promise<void> {
  await ensureAutomationSchema(env);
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
