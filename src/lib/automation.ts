// DB + model layer for the full-auto builder. Pure math/safety helpers live
// in automation-core.ts; this file wires them to D1 and Workers AI.
import type { Env } from '../types';
import { HttpError } from './http';
import { randomId } from './crypto';
import {
  budgetGuard,
  deployCreditCost,
  estimateCostUsd,
  estimateTokens,
  getAutomationConfig,
  heuristicAnalyzeIdea,
  buildCheckerPrompt,
  buildCodingPrompt,
  parseGeneratedFiles,
  scanGeneratedFiles,
  type BuildOptions,
  type GeneratedFile,
  DEFAULT_FETCH_ALLOWLIST,
  type IdeaAnalysis,
} from './automation-core';

let schemaReady: Promise<void> | null = null;

/**
 * Creates automation tables if missing and adds columns the app already
 * uses but no migration created (users.credits, bots.tier, ...).
 * Idempotent; safe on the live DB where those columns already exist.
 * Migration 0003 creates the same tables for fresh installs.
 */
export function ensureAutomationSchema(env: Env): Promise<void> {
  if (!schemaReady) {
    schemaReady = (async () => {
      const stmts = [
        `CREATE TABLE IF NOT EXISTS bot_likes (bot_id TEXT NOT NULL, user_id TEXT NOT NULL,
           created_at INTEGER NOT NULL DEFAULT (unixepoch()), PRIMARY KEY (bot_id, user_id))`,
        `CREATE TABLE IF NOT EXISTS bot_comments (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL,
           user_id TEXT NOT NULL, user_email TEXT NOT NULL, content TEXT NOT NULL,
           created_at INTEGER NOT NULL DEFAULT (unixepoch()))`,
        `CREATE TABLE IF NOT EXISTS credit_ledger (id TEXT PRIMARY KEY, user_id TEXT NOT NULL,
           delta INTEGER NOT NULL, reason TEXT NOT NULL, ref_id TEXT,
           created_at INTEGER NOT NULL DEFAULT (unixepoch()))`,
        `CREATE TABLE IF NOT EXISTS subscriptions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL,
           plan_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'created',
           provider TEXT NOT NULL DEFAULT 'razorpay', provider_sub_id TEXT,
           credits_per_month INTEGER NOT NULL DEFAULT 0, current_period_end INTEGER,
           created_at INTEGER NOT NULL DEFAULT (unixepoch()),
           updated_at INTEGER NOT NULL DEFAULT (unixepoch()))`,
        `CREATE TABLE IF NOT EXISTS budget_usage (month TEXT PRIMARY KEY,
           spend_usd REAL NOT NULL DEFAULT 0, calls INTEGER NOT NULL DEFAULT 0,
           updated_at INTEGER NOT NULL DEFAULT (unixepoch()))`,
        `CREATE TABLE IF NOT EXISTS bot_builds (id TEXT PRIMARY KEY, user_id TEXT NOT NULL,
           bot_id TEXT, idea TEXT NOT NULL, analysis_json TEXT,
           status TEXT NOT NULL DEFAULT 'analyzing', model_used TEXT, generated_code TEXT,
           scan_json TEXT, deploy_mode TEXT, deploy_days INTEGER, expires_at INTEGER,
           last_credit_charge_at INTEGER, credits_spent INTEGER NOT NULL DEFAULT 0,
           cost_usd REAL NOT NULL DEFAULT 0,
           created_at INTEGER NOT NULL DEFAULT (unixepoch()),
           updated_at INTEGER NOT NULL DEFAULT (unixepoch()))`,
        `CREATE TABLE IF NOT EXISTS user_secrets (id TEXT PRIMARY KEY, user_id TEXT NOT NULL,
           build_id TEXT, label TEXT NOT NULL, host TEXT, encrypted_value TEXT NOT NULL,
           created_at INTEGER NOT NULL DEFAULT (unixepoch()))`,
        `CREATE TABLE IF NOT EXISTS uploads_quarantine (id TEXT PRIMARY KEY, user_id TEXT NOT NULL,
           build_id TEXT, r2_key TEXT NOT NULL, content_type TEXT NOT NULL,
           size_bytes INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'manual_review',
           check_json TEXT, summary TEXT,
           created_at INTEGER NOT NULL DEFAULT (unixepoch()),
           updated_at INTEGER NOT NULL DEFAULT (unixepoch()))`,
      ];
      for (const sql of stmts) await env.DB.prepare(sql).run();

      const addColumn = async (table: string, column: string, ddl: string) => {
        const { results } = await env.DB.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>();
        if (!(results ?? []).some((r) => r.name === column)) {
          await env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${ddl}`).run();
        }
      };
      await addColumn('users', 'credits', 'credits INTEGER NOT NULL DEFAULT 30');
      await addColumn('bots', 'config_json', 'config_json TEXT');
      await addColumn('bots', 'tier', "tier TEXT NOT NULL DEFAULT 'chat'");
      await addColumn('bots', 'external_api_key', 'external_api_key TEXT');
      await addColumn('bots', 'expires_at', 'expires_at INTEGER');
      await addColumn('bot_builds', 'language', "language TEXT NOT NULL DEFAULT 'python'");
      await addColumn('bot_builds', 'build_config_json', 'build_config_json TEXT');
      await addColumn('bot_builds', 'generated_files_json', 'generated_files_json TEXT');
    })().catch((err) => {
      schemaReady = null; // allow retry on next request
      throw err;
    });
  }
  return schemaReady;
}

export function currentMonth(now = new Date()): string {
  return now.toISOString().slice(0, 7); // YYYY-MM (UTC)
}

export async function monthSpendUsd(env: Env): Promise<number> {
  const row = await env.DB.prepare('SELECT spend_usd FROM budget_usage WHERE month = ?')
    .bind(currentMonth())
    .first<{ spend_usd: number }>();
  return row?.spend_usd ?? 0;
}

export async function recordSpend(env: Env, costUsd: number): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO budget_usage (month, spend_usd, calls, updated_at) VALUES (?, ?, 1, unixepoch())
     ON CONFLICT(month) DO UPDATE SET spend_usd = spend_usd + excluded.spend_usd,
       calls = calls + 1, updated_at = unixepoch()`,
  )
    .bind(currentMonth(), costUsd)
    .run();
}

/** Throws 402 when the projected month spend would pass the stop line. */
export async function guardBudget(env: Env, model: string, inputTokens: number, maxOutputTokens: number) {
  const cfg = getAutomationConfig(env as unknown as Record<string, unknown>);
  const estimated = estimateCostUsd(model, inputTokens, maxOutputTokens);
  const decision = budgetGuard({
    monthSpendUsd: await monthSpendUsd(env),
    estimatedCostUsd: estimated,
    capUsd: cfg.monthlyCapUsd,
    stopAtUsd: cfg.stopAtUsd,
  });
  if (!decision.allowed) throw new HttpError(402, decision.message || 'Monthly budget stop reached.');
  return decision;
}

export async function creditBalance(env: Env, userId: string): Promise<number> {
  const row = await env.DB.prepare('SELECT credits FROM users WHERE id = ?')
    .bind(userId)
    .first<{ credits: number }>();
  return row?.credits ?? 30;
}

/**
 * Atomically debits users.credits (only if balance covers it) and writes a
 * ledger row. Returns the new balance; throws 402 with subscription hint.
 */
export async function debitCredits(
  env: Env,
  userId: string,
  cost: number,
  reason: string,
  refId?: string,
): Promise<number> {
  if (cost <= 0) return creditBalance(env, userId);
  const res = await env.DB.prepare('UPDATE users SET credits = credits - ? WHERE id = ? AND credits >= ?')
    .bind(cost, userId, cost)
    .run();
  if (!res.meta || res.meta.changes === 0) {
    const balance = await creditBalance(env, userId);
    throw new HttpError(
      402,
      `Insufficient credits. Need ${cost}, you have ${balance}. Subscribe to continue — your bots are paused, not deleted.`,
    );
  }
  await env.DB.prepare('INSERT INTO credit_ledger (id, user_id, delta, reason, ref_id) VALUES (?, ?, ?, ?, ?)')
    .bind(randomId(), userId, -cost, reason, refId ?? null)
    .run();
  return creditBalance(env, userId);
}

export async function refundCredits(env: Env, userId: string, cost: number, reason: string, refId?: string) {
  if (cost <= 0) return;
  await env.DB.prepare('UPDATE users SET credits = credits + ? WHERE id = ?').bind(cost, userId).run();
  await env.DB.prepare('INSERT INTO credit_ledger (id, user_id, delta, reason, ref_id) VALUES (?, ?, ?, ?, ?)')
    .bind(randomId(), userId, cost, reason, refId ?? null)
    .run();
}

function extractModelText(result: any): string {
  if (!result) return '';
  if (typeof result === 'string') return result;
  if (typeof result.response === 'string') return result.response;
  const choice = result.choices?.[0]?.message?.content;
  return typeof choice === 'string' ? choice : '';
}

/** Checker step: small model first, keyword heuristic if it fails. */
export async function analyzeIdeaWithModel(env: Env, idea: string): Promise<{ analysis: IdeaAnalysis; costUsd: number; model: string }> {
  const cfg = getAutomationConfig(env as unknown as Record<string, unknown>);
  const prompt = buildCheckerPrompt(idea);
  const inputTokens = estimateTokens(prompt);
  await guardBudget(env, cfg.models.checker, inputTokens, 220);
  try {
    // Checker must stay snappy: 12s cap, then keyword heuristic fallback.
    const result: any = await Promise.race([
      env.AI.run(cfg.models.checker as any, {
        messages: [{ role: 'user', content: prompt }],
        max_tokens: 220,
      }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('checker_timeout')), 12000)),
    ]);
    const text = extractModelText(result);
    const parsed = JSON.parse(text.match(/\{[\s\S]*\}/)?.[0] || '{}');
    const fallback = heuristicAnalyzeIdea(idea);
    const apis = Array.isArray(parsed.apis)
      ? parsed.apis
          .filter((a: any) => a && typeof a.host === 'string')
          .map((a: any) => ({ name: String(a.name || 'External API'), host: String(a.host), why: String(a.why || '') }))
      : fallback.apis;
    const needsApi = typeof parsed.needsApi === 'boolean' ? parsed.needsApi : fallback.needsApi;
    const analysis: IdeaAnalysis = {
      needsApi,
      apis,
      missingInputs: Array.isArray(parsed.missingInputs) && parsed.missingInputs.length
        ? parsed.missingInputs.map(String)
        : fallback.missingInputs,
      summary: String(parsed.summary || fallback.summary),
      source: cfg.models.checker,
      botTier: needsApi
        ? 'powerful'
        : ['chat', 'image'].includes(parsed.botTier)
          ? parsed.botTier
          : fallback.botTier === 'powerful'
            ? 'chat'
            : fallback.botTier,
    };
    const costUsd = estimateCostUsd(cfg.models.checker, inputTokens, estimateTokens(text));
    await recordSpend(env, costUsd);
    return { analysis, costUsd, model: cfg.models.checker };
  } catch (err) {
    if (err instanceof HttpError) throw err; // budget stop must not fall through
    return { analysis: heuristicAnalyzeIdea(idea), costUsd: 0, model: 'heuristic' };
  }
}

export interface GeneratedCode {
  code: string;
  files: GeneratedFile[];
  model: string;
  scan: ReturnType<typeof scanGeneratedFiles>;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

/** Coding agent: Qwen2.5 Coder first (free plan), Mistral Small fallback, budget-guarded. */
export async function generateCodeWithModel(
  env: Env,
  opts: { idea: string; analysis: IdeaAnalysis; imageSummary?: string; botName?: string; build?: BuildOptions },
): Promise<GeneratedCode> {
  const cfg = getAutomationConfig(env as unknown as Record<string, unknown>);
  const build: BuildOptions = opts.build || { language: 'python', forceSubscribe: false, forceSubChannel: null, forceSubUrl: null };
  const prompt = buildCodingPrompt({ ...opts, language: build.language, forceSubscribe: build.forceSubscribe, forceSubChannel: build.forceSubChannel });
  const inputTokens = estimateTokens(prompt);
  const maxOutputTokens = 6000;
  await guardBudget(env, cfg.models.coder, inputTokens, maxOutputTokens);

  let lastError: unknown = null;
  for (const model of [cfg.models.coder, cfg.models.coderFallback]) {
    try {
      const result: any = await env.AI.run(model as any, {
        messages: [{ role: 'user', content: prompt }],
        max_tokens: maxOutputTokens,
      });
      const raw = extractModelText(result).trim();
      if (!raw) throw new Error('empty model response');
      const files = parseGeneratedFiles(raw, build, opts.botName);
      const mainExt = build.language === 'python' ? '.py' : build.language === 'java' ? '.java' : '.js';
      const code = files.find((f) => f.path.endsWith(mainExt))?.content || files[0]?.content || '';
      const outputTokens = estimateTokens(raw);
      const costUsd = estimateCostUsd(model, inputTokens, outputTokens);
      await recordSpend(env, costUsd);
      const scan = scanGeneratedFiles(
        files,
        [...DEFAULT_FETCH_ALLOWLIST, ...opts.analysis.apis.map((a) => a.host).filter(Boolean)],
        { language: build.language, forceSubscribe: build.forceSubscribe },
      );
      return { code, files, model, scan, inputTokens, outputTokens, costUsd };
    } catch (err) {
      lastError = err;
    }
  }
  throw new HttpError(502, `Coding model unavailable. Please try again. (${String((lastError as Error)?.message || lastError).slice(0, 160)})`);
}

/** Vision moderation hook. No vision model configured = manual review. */
export async function moderateImage(
  env: Env,
  bytes: Uint8Array,
): Promise<{ status: 'approved' | 'rejected' | 'manual_review'; summary: string | null; reason: string }> {
  const cfg = getAutomationConfig(env as unknown as Record<string, unknown>);
  if (!cfg.models.vision) return { status: 'manual_review', summary: null, reason: 'no_vision_model_configured' };
  try {
    const result: any = await env.AI.run(cfg.models.vision as any, {
      image: [...bytes],
      prompt:
        'Is this image safe for a public website? Reply with JSON only: ' +
        '{"safe": true/false, "reason": "short reason", "summary": "what the image shows"}',
    });
    const text = extractModelText(result) || String(result?.description || '');
    const parsed = JSON.parse(text.match(/\{[\s\S]*\}/)?.[0] || '{}');
    if (typeof parsed.safe !== 'boolean') return { status: 'manual_review', summary: null, reason: 'vision_response_unparsable' };
    return {
      status: parsed.safe ? 'approved' : 'rejected',
      summary: parsed.summary ? String(parsed.summary).slice(0, 500) : null,
      reason: String(parsed.reason || ''),
    };
  } catch {
    return { status: 'manual_review', summary: null, reason: 'vision_model_error' };
  }
}

/**
 * Hourly cron work: expire fixed-time builds, debit daily deploy credits,
 * pause bots (is_public = 0, build status paused) instead of deleting them.
 * Best-effort: never throws, so the existing expiry cron keeps working even
 * before migration 0003 is applied.
 */
export async function runAutomationCron(env: Env): Promise<void> {
  try {
    await ensureAutomationSchema(env);
    const now = Math.floor(Date.now() / 1000);

    // Fixed-time expiry -> pause.
    const { results: expired } = await env.DB.prepare(
      `SELECT id, bot_id FROM bot_builds WHERE status = 'deployed'
         AND expires_at IS NOT NULL AND expires_at <= ?`,
    )
      .bind(now)
      .all<{ id: string; bot_id: string | null }>();
    for (const build of expired ?? []) {
      await env.DB.prepare("UPDATE bot_builds SET status = 'expired', updated_at = unixepoch() WHERE id = ?")
        .bind(build.id)
        .run();
      if (build.bot_id) {
        await env.DB.prepare('UPDATE bots SET is_public = 0 WHERE id = ?').bind(build.bot_id).run();
      }
    }

    // Daily deploy credits for still-running builds.
    const { results: running } = await env.DB.prepare(
      `SELECT id, user_id, bot_id, deploy_mode, last_credit_charge_at FROM bot_builds
        WHERE status = 'deployed' AND (expires_at IS NULL OR expires_at > ?)`,
    )
      .bind(now)
      .all<{ id: string; user_id: string; bot_id: string | null; deploy_mode: string | null; last_credit_charge_at: number | null }>();
    for (const build of running ?? []) {
      const last = build.last_credit_charge_at ?? 0;
      if (now - last < 24 * 60 * 60) continue;
      const cost = deployCreditCost(build.deploy_mode === 'always_on' ? 'always_on' : 'fixed', 1);
      try {
        await debitCredits(env, build.user_id, cost, 'deploy_daily', build.id);
        await env.DB.prepare(
          'UPDATE bot_builds SET last_credit_charge_at = ?, credits_spent = credits_spent + ?, updated_at = unixepoch() WHERE id = ?',
        )
          .bind(now, cost, build.id)
          .run();
      } catch {
        // Out of credits: pause, offer subscription in Studio, never delete.
        await env.DB.prepare("UPDATE bot_builds SET status = 'paused', updated_at = unixepoch() WHERE id = ?")
          .bind(build.id)
          .run();
        if (build.bot_id) {
          await env.DB.prepare('UPDATE bots SET is_public = 0 WHERE id = ?').bind(build.bot_id).run();
        }
      }
    }
  } catch (err) {
    console.error('automation cron failed', err);
  }
}
