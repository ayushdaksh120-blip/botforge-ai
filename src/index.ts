import type { Env } from './types';
import { json, withCors, preflight, errorResponse, HttpError } from './lib/http';
import { handleAuth } from './routes/auth';
import { handleBots } from './routes/bots';
import { handlePublic } from './routes/public';
import { handleTelegramWebhook } from './routes/telegram';
import { handleMedia } from './routes/media';
import { handleArchitectAnalyze } from './routes/architect';
import { handleAutomation } from './routes/automation';
import { ensureAutomationSchema, runAutomationCron } from './lib/automation';

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;

    // Static dashboard and assets (anything not handled by the Worker).
    if (!path.startsWith('/api/') && !path.startsWith('/c/') && !path.startsWith('/webhook/') && !path.startsWith('/media/')) {
      return env.ASSETS.fetch(req);
    }

    if (req.method === 'OPTIONS') return preflight();

    // Give the Telegram route a way to schedule background work after it responds.
    (req as any).__waitUntil = (p: Promise<unknown>) => ctx.waitUntil(p);

    try {
      let res: Response;

      if (path === '/api/health') {
        res = json({ ok: true, app: env.APP_NAME });
      } else if (path === '/api/architect/analyze' && req.method === 'POST') {
        res = await handleArchitectAnalyze(req, env);
      } else if (path.startsWith('/api/automation/')) {
        res = await handleAutomation(req, env, path);
      } else if (path.startsWith('/api/auth/')) {
        res = await handleAuth(req, env, path);
      } else if (path.startsWith('/api/bots')) {
        res = await handleBots(req, env, path);
      } else if (path.startsWith('/c/')) {
        res = withCors(await handlePublic(req, env, path));
        return res;
      } else if (path.startsWith('/webhook/telegram/')) {
        res = await handleTelegramWebhook(req, env, path.split('/')[3]);
      } else if (path.startsWith('/media/')) {
        res = await handleMedia(req, env, path);
      } else {
        throw new HttpError(404, 'Not found');
      }

      return res;
    } catch (err) {
      return errorResponse(err);
    }
  },

  // Har ghante chalega: jin bots ka time khatam ho gaya (expires_at <= now), unhe auto-disable karega.
  async scheduled(_event: ScheduledEvent, env: Env): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    try {
      await ensureAutomationSchema(env);
      await env.DB.prepare(
        'UPDATE bots SET is_public = 0 WHERE expires_at IS NOT NULL AND expires_at <= ?'
      )
        .bind(now)
        .run();
    } catch (err) {
      console.error('expiry cron failed', err);
    }
    // Expire fixed-time builds, debit daily deploy credits, pause at zero.
    await runAutomationCron(env);
  },
};
