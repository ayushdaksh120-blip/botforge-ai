// Full-auto builder API (all routes require auth):
//   POST /api/automation/analyze    idea -> API-needed check + build row
//   POST /api/automation/secrets    secure API-key intake (encrypted)
//   POST /api/automation/uploads    example image -> safety check -> quarantine
//   POST /api/automation/generate   Qwen Coder coding agent + code safety scan
//   POST /api/automation/deploy     create bot + Telegram webhook, 7d/30d/24-7
//   GET  /api/automation/credits    balance, ledger, budget, subscription
//   POST /api/automation/subscribe  Razorpay-ready stub (no payment taken)
import type { Env } from '../types';
import { publicBot } from '../types';
import { json, readJson, HttpError, requireUser } from '../lib/http';
import { randomId, encryptSecret, sha256Hex } from '../lib/crypto';
import { getOwnedBot } from '../lib/bots';
import { draftPersona } from '../ai';
import { getTelegramMe, setTelegramWebhook } from '../lib/telegram';
import {
  CREDIT_COSTS,
  SUBSCRIPTION_PLANS,
  checkImageSafety,
  deployPlan,
  generationCreditCost,
  getAutomationConfig,
  parseBuildOptions,
  subscriptionOffer,
  type BuildOptions,
  type DeployMode,
  type IdeaAnalysis,
} from '../lib/automation-core';
import {
  analyzeIdeaWithModel,
  creditBalance,
  debitCredits,
  ensureAutomationSchema,
  generateCodeWithModel,
  moderateImage,
  monthSpendUsd,
  refundCredits,
} from '../lib/automation';

interface BuildRow {
  id: string;
  user_id: string;
  bot_id: string | null;
  idea: string;
  analysis_json: string | null;
  status: string;
  generated_code: string | null;
  deploy_mode: string | null;
  expires_at: number | null;
  language?: string | null;
  build_config_json?: string | null;
  generated_files_json?: string | null;
}

function storedBuildOptions(build: BuildRow | null): BuildOptions | null {
  if (!build?.build_config_json) return null;
  try { return JSON.parse(build.build_config_json); } catch { return null; }
}

function readBuildOptions(body: Record<string, unknown>, build: BuildRow | null): BuildOptions {
  try {
    return parseBuildOptions(body, storedBuildOptions(build));
  } catch (err) {
    const msg = String((err as Error)?.message || err);
    if (msg.includes('force_sub_channel_required')) throw new HttpError(400, 'Force-subscribe is ON — please add your channel link, e.g. https://t.me/yourchannel');
    throw new HttpError(400, 'That channel link does not look right. Use https://t.me/yourchannel or @yourchannel (public channel, no invite link).');
  }
}

async function getBuild(env: Env, userId: string, buildId: string): Promise<BuildRow> {
  const build = await env.DB.prepare('SELECT * FROM bot_builds WHERE id = ? AND user_id = ?')
    .bind(buildId, userId)
    .first<BuildRow>();
  if (!build) throw new HttpError(404, 'Build not found');
  return build;
}

function parseAnalysis(build: BuildRow): IdeaAnalysis {
  try {
    return JSON.parse(build.analysis_json || '{}');
  } catch {
    return { needsApi: false, apis: [], missingInputs: [], summary: '', source: 'stored', botTier: 'chat' };
  }
}

export async function handleAutomation(req: Request, env: Env, path: string): Promise<Response> {
  const user = await requireUser(req, env);
  await ensureAutomationSchema(env);

  if (path === '/api/automation/analyze' && req.method === 'POST') return analyze(req, env, user.id);
  if (path === '/api/automation/secrets' && req.method === 'POST') return saveSecret(req, env, user.id);
  if (path === '/api/automation/uploads' && req.method === 'POST') return uploadImage(req, env, user.id);
  if (path === '/api/automation/generate' && req.method === 'POST') return generate(req, env, user.id);
  if (path === '/api/automation/deploy' && req.method === 'POST') return deploy(req, env, user.id);
  if (path === '/api/automation/credits' && req.method === 'GET') return credits(env, user.id);
  if (path === '/api/automation/subscribe' && req.method === 'POST') return subscribe(req, env, user.id);
  throw new HttpError(404, 'Not found');
}

async function analyze(req: Request, env: Env, userId: string): Promise<Response> {
  const body = await readJson<Record<string, any>>(req);
  const idea = (body.idea || '').trim().slice(0, 1000);
  if (!idea) throw new HttpError(400, 'Please describe what type of bot you want.');
  const buildOptions = readBuildOptions(body, null);

  const buildId = randomId();
  await debitCredits(env, userId, CREDIT_COSTS.analyzeIdea, 'analyze', buildId);
  try {
    const { analysis, costUsd } = await analyzeIdeaWithModel(env, idea);
    const status = analysis.needsApi ? 'waiting_for_secret' : 'ready_to_generate';
    await env.DB.prepare(
      `INSERT INTO bot_builds (id, user_id, idea, analysis_json, status, credits_spent, cost_usd, language, build_config_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(buildId, userId, idea, JSON.stringify(analysis), status, CREDIT_COSTS.analyzeIdea, costUsd, buildOptions.language, JSON.stringify(buildOptions))
      .run();
    return json({
      build_id: buildId,
      build: buildOptions,
      analysis,
      // Shape the existing Studio wizard already understands:
      needs_api_key: analysis.needsApi,
      credits: await creditBalance(env, userId),
    });
  } catch (err) {
    await refundCredits(env, userId, CREDIT_COSTS.analyzeIdea, 'refund', buildId).catch(() => undefined);
    throw err;
  }
}

async function saveSecret(req: Request, env: Env, userId: string): Promise<Response> {
  const body = await readJson<{ build_id?: string; label?: string; host?: string; value?: string }>(req);
  const value = (body.value || '').trim();
  const label = (body.label || 'External API key').trim().slice(0, 80);
  if (!value) throw new HttpError(400, 'API key value is required');
  if (value.length > 500) throw new HttpError(400, 'API key looks too long');
  if (body.build_id) await getBuild(env, userId, body.build_id);

  const encrypted = await encryptSecret(value, env.ENCRYPTION_KEY);
  const id = randomId();
  await env.DB.prepare(
    'INSERT INTO user_secrets (id, user_id, build_id, label, host, encrypted_value) VALUES (?, ?, ?, ?, ?, ?)',
  )
    .bind(id, userId, body.build_id ?? null, label, body.host?.trim().slice(0, 120) || null, encrypted)
    .run();
  if (body.build_id) {
    await env.DB.prepare(
      "UPDATE bot_builds SET status = 'ready_to_generate', updated_at = unixepoch() WHERE id = ? AND status = 'waiting_for_secret'",
    )
      .bind(body.build_id)
      .run();
  }
  // Never echo the value back.
  return json({ ok: true, secret_id: id, label, host: body.host ?? null }, 201);
}

async function uploadImage(req: Request, env: Env, userId: string): Promise<Response> {
  const form = await req.formData();
  const file = form.get('file') as unknown as File | null;
  const buildId = String(form.get('build_id') || '') || null;
  if (!file || typeof (file as any).arrayBuffer !== 'function') throw new HttpError(400, 'No file uploaded');
  if (buildId) await getBuild(env, userId, buildId);

  const cfg = getAutomationConfig(env as unknown as Record<string, unknown>);
  const bytes = new Uint8Array(await file.arrayBuffer());
  const check = checkImageSafety(bytes, file.type || '', cfg.maxImageBytes);
  if (!check.ok || !check.ext || !check.contentType) {
    throw new HttpError(400, `Image rejected (${check.reason || 'unsafe'}). Use a real PNG/JPG/WebP/GIF under 5 MB.`);
  }

  const uploadId = randomId();
  const key = `quarantine/${userId}/${uploadId}.${check.ext}`;
  await env.MEDIA.put(key, bytes, { httpMetadata: { contentType: check.contentType } });

  const moderation = await moderateImage(env, bytes);
  await env.DB.prepare(
    `INSERT INTO uploads_quarantine (id, user_id, build_id, r2_key, content_type, size_bytes, status, check_json, summary)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      uploadId,
      userId,
      buildId,
      key,
      check.contentType,
      check.size,
      moderation.status,
      JSON.stringify({ ...check, moderation }),
      moderation.summary,
    )
    .run();

  return json(
    {
      ok: moderation.status !== 'rejected',
      upload_id: uploadId,
      status: moderation.status, // approved | manual_review | rejected
      summary: moderation.summary,
      message:
        moderation.status === 'approved'
          ? 'Image passed safety checks.'
          : moderation.status === 'rejected'
            ? 'Image was rejected by safety checks.'
            : 'Image stored safely in quarantine for review before use.',
    },
    201,
  );
}

async function generate(req: Request, env: Env, userId: string): Promise<Response> {
  const body = await readJson<Record<string, any>>(req);
  let build: BuildRow | null = null;
  let idea = (body.idea || '').trim().slice(0, 1000);
  if (body.build_id) {
    build = await getBuild(env, userId, body.build_id);
    idea = idea || build.idea;
  }
  if (!idea) throw new HttpError(400, 'Describe the bot idea first (or pass build_id).');

  const analysis: IdeaAnalysis = build
    ? parseAnalysis(build)
    : (await analyzeIdeaWithModel(env, idea)).analysis;
  const buildOptions = readBuildOptions(body, build);

  // Approved example-image summary (if any) guides the coding agent.
  let imageSummary = '';
  if (build) {
    const upload = await env.DB.prepare(
      `SELECT summary FROM uploads_quarantine
        WHERE build_id = ? AND user_id = ? AND status = 'approved' AND summary IS NOT NULL
        ORDER BY created_at DESC LIMIT 1`,
    )
      .bind(build.id, userId)
      .first<{ summary: string }>();
    imageSummary = upload?.summary || '';
  }

  // Reserve the base generation cost up front; top up per output tokens after.
  const buildRef = build?.id || randomId();
  await debitCredits(env, userId, CREDIT_COSTS.generateBot, 'generate', buildRef);
  let result;
  try {
    result = await generateCodeWithModel(env, { idea, analysis, imageSummary, botName: body.bot_name, build: buildOptions });
  } catch (err) {
    await refundCredits(env, userId, CREDIT_COSTS.generateBot, 'refund', buildRef).catch(() => undefined);
    throw err;
  }

  const totalCredits = generationCreditCost(result.outputTokens);
  const extraCredits = totalCredits - CREDIT_COSTS.generateBot;
  if (extraCredits > 0) {
    try {
      await debitCredits(env, userId, extraCredits, 'generate', buildRef);
    } catch {
      // Code is generated; do not fail the request over the token top-up.
      console.error('generate credit top-up failed', { userId, extraCredits });
    }
  }

  const status = result.scan.ok ? (buildOptions.language === 'javascript' ? 'ready_to_deploy' : 'ready_to_download') : 'scan_failed';
  if (build) {
    await env.DB.prepare(
      `UPDATE bot_builds SET status = ?, model_used = ?, generated_code = ?, scan_json = ?,
         credits_spent = credits_spent + ?, cost_usd = cost_usd + ?, language = ?, build_config_json = ?,
         generated_files_json = ?, updated_at = unixepoch()
       WHERE id = ?`,
    )
      .bind(status, result.model, result.code, JSON.stringify(result.scan), totalCredits, result.costUsd, buildOptions.language, JSON.stringify(buildOptions), JSON.stringify(result.files), build.id)
      .run();
  } else {
    await env.DB.prepare(
      `INSERT INTO bot_builds (id, user_id, idea, analysis_json, status, model_used, generated_code,
         scan_json, credits_spent, cost_usd, language, build_config_json, generated_files_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        buildRef,
        userId,
        idea,
        JSON.stringify(analysis),
        status,
        result.model,
        result.code,
        JSON.stringify(result.scan),
        totalCredits,
        result.costUsd,
        buildOptions.language,
        JSON.stringify(buildOptions),
        JSON.stringify(result.files),
      )
      .run();
  }

  const missingInputs = [...(analysis.missingInputs || [])];
  if (!missingInputs.some((m) => /telegram/i.test(m))) missingInputs.push('Telegram bot token (from @BotFather)');

  return json({
    build_id: buildRef,
    ok: result.scan.ok,
    status,
    model: result.model,
    language: buildOptions.language,
    build: buildOptions,
    hosting: buildOptions.language === 'javascript' ? 'botforge' : 'termux_download',
    code: result.code,
    files: result.files,
    scan: result.scan,
    missing_inputs: missingInputs,
    credits_spent: totalCredits,
    credits: await creditBalance(env, userId),
  });
}

async function deploy(req: Request, env: Env, userId: string): Promise<Response> {
  const body = await readJson<{
    build_id?: string;
    token?: string;
    idea?: string;
    mode?: string;
    days?: number;
    duration_hours?: number | null;
  }>(req);
  if (!body.build_id) throw new HttpError(400, 'build_id is required — analyze and generate first.');
  const build = await getBuild(env, userId, body.build_id);
  if (build.status === 'scan_failed') {
    throw new HttpError(422, 'Generated code failed the safety scan. Regenerate before deploying.');
  }
  if (build.bot_id) throw new HttpError(409, 'This build is already deployed.');
  const buildOptions = readBuildOptions(body as Record<string, unknown>, build);

  // Python/Java bots run in Termux/VPS — BotForge cannot host them. Validate
  // the token if given, then hand back the project files + run steps.
  if (buildOptions.language !== 'javascript') {
    const dlToken = (body.token || '').trim();
    let botInfo: { username?: string; first_name?: string } | null = null;
    if (dlToken) {
      if (!/^\d+:[\w-]{20,}$/.test(dlToken)) {
        throw new HttpError(400, 'That does not look like a Telegram bot token. It looks like 123456789:AAH...');
      }
      try {
        botInfo = await getTelegramMe(dlToken);
      } catch {
        throw new HttpError(400, 'Telegram did not accept this token. Copy it again from @BotFather.');
      }
    }
    let files: unknown = [];
    try { files = JSON.parse(build.generated_files_json || '[]'); } catch { files = []; }
    await env.DB.prepare(
      "UPDATE bot_builds SET status = 'ready_to_download', language = ?, build_config_json = ?, updated_at = unixepoch() WHERE id = ?",
    ).bind(buildOptions.language, JSON.stringify(buildOptions), build.id).run();
    const runCmd = buildOptions.language === 'python' ? 'python bot.py' : 'mvn -q package && java -jar target/botforge-bot.jar';
    const installCmd = buildOptions.language === 'python' ? 'pkg install python -y && pip install -r requirements.txt' : 'pkg install openjdk-17 maven -y';
    return json({
      ok: true,
      build_id: build.id,
      language: buildOptions.language,
      build: buildOptions,
      hosting: 'termux_download',
      bot: botInfo,
      files,
      credits: await creditBalance(env, userId),
      instructions: [
        'Download the ZIP and unzip it in Termux (or your VPS).',
        installCmd,
        'cp .env.example .env — then edit .env and paste your BOT_TOKEN' + (buildOptions.forceSubscribe ? ` and FORCE_SUB_CHANNEL=${buildOptions.forceSubChannel}` : '') + '.',
        runCmd,
        'Bot runs while Termux stays open (termux-wake-lock helps); use a VPS for true 24/7.',
        ...(buildOptions.forceSubscribe ? ['Make your bot an ADMIN in the force-subscribe channel so it can check members.'] : []),
      ],
      note: 'Python/Java bots are not hosted on BotForge — you run them yourself in Termux/VPS. No daily deploy credits are charged.',
    });
  }

  const token = (body.token || '').trim();
  if (!/^\d+:[\w-]{20,}$/.test(token)) {
    throw new HttpError(400, 'That does not look like a Telegram bot token. It looks like 123456789:AAH...');
  }

  const mode: DeployMode = body.mode === 'always_on' || body.duration_hours === null ? 'always_on' : 'fixed';
  const days =
    body.days && body.days > 0
      ? Math.ceil(body.days)
      : body.duration_hours && body.duration_hours > 0
        ? Math.max(1, Math.ceil(body.duration_hours / 24))
        : 7;
  const plan = deployPlan(mode, days);

  const balance = await creditBalance(env, userId);
  if (balance < plan.creditsPerDay) {
    throw new HttpError(
      402,
      `Insufficient credits to deploy. Need ${plan.creditsPerDay} credits/day, you have ${balance}. Subscribe to continue.`,
    );
  }

  const tokenHash = await sha256Hex(token);
  const duplicate = await env.DB.prepare('SELECT id FROM bots WHERE telegram_token_hash = ?').bind(tokenHash).first();
  if (duplicate) throw new HttpError(409, 'This Telegram bot is already connected to a BotForge bot.');

  let me: { username?: string; first_name?: string };
  try {
    me = await getTelegramMe(token);
  } catch {
    throw new HttpError(400, 'Telegram did not accept this token. Copy it again from @BotFather.');
  }

  const analysis = parseAnalysis(build);
  const idea = (body.idea || build.idea).trim();
  const name = (me.first_name || me.username || 'My bot').slice(0, 60);
  const persona = await draftPersona(env, `${idea} The bot is called "${name}".`);
  const tier = analysis.needsApi ? 'powerful' : analysis.botTier || 'chat';
  const config = {
    mode: tier === 'powerful' ? 'strict_utility' : 'hybrid',
    start_message: persona.greeting,
    fallback_message: `Please tap /start or send a valid command/link to use ${name}.`,
    commands: [],
    buttons: [],
    reference_images: [],
    force_subscribe: buildOptions.forceSubscribe
      ? { enabled: true, channel: buildOptions.forceSubChannel, url: buildOptions.forceSubUrl }
      : { enabled: false },
  };

  const botId = randomId();
  const webhookSecret = randomId(24);
  const encrypted = await encryptSecret(token, env.ENCRYPTION_KEY);
  await env.DB.prepare(
    `INSERT INTO bots (id, user_id, name, description, system_prompt, model, greeting, is_public,
       telegram_token_enc, telegram_username, webhook_secret, telegram_token_hash, config_json,
       tier, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      botId,
      userId,
      name,
      idea,
      persona.system_prompt,
      env.DEFAULT_CHAT_MODEL,
      persona.greeting,
      encrypted,
      me.username ?? null,
      webhookSecret,
      tokenHash,
      JSON.stringify(config),
      tier,
      plan.expiresAtUnix,
    )
    .run();

  try {
    await setTelegramWebhook(token, `${env.PUBLIC_BASE_URL}/webhook/telegram/${botId}`, webhookSecret);
  } catch {
    await env.DB.prepare('DELETE FROM bots WHERE id = ?').bind(botId).run();
    throw new HttpError(502, 'Could not connect the bot to Telegram. Check that PUBLIC_BASE_URL is your live https URL.');
  }

  const now = Math.floor(Date.now() / 1000);
  await debitCredits(env, userId, plan.creditsPerDay, 'deploy_daily', build.id);
  await env.DB.prepare(
    `UPDATE bot_builds SET bot_id = ?, status = 'deployed', deploy_mode = ?, deploy_days = ?,
       expires_at = ?, last_credit_charge_at = ?, credits_spent = credits_spent + ?,
       updated_at = unixepoch() WHERE id = ?`,
  )
    .bind(botId, plan.mode, plan.days, plan.expiresAtUnix, now, plan.creditsPerDay, build.id)
    .run();

  return json(
    {
      ok: true,
      build_id: build.id,
      bot: publicBot(await getOwnedBot(env, userId, botId)),
      deploy: plan,
      credits: await creditBalance(env, userId),
      note: 'Bot is live on the BotForge runtime. Generated code is saved on the build for review/future isolated deploy.',
    },
    201,
  );
}

async function credits(env: Env, userId: string): Promise<Response> {
  const cfg = getAutomationConfig(env as unknown as Record<string, unknown>);
  const balance = await creditBalance(env, userId);
  const { results: ledger } = await env.DB.prepare(
    'SELECT delta, reason, ref_id, created_at FROM credit_ledger WHERE user_id = ? ORDER BY created_at DESC LIMIT 20',
  )
    .bind(userId)
    .all();
  const subscription = await env.DB.prepare(
    `SELECT id, plan_id, status, provider, credits_per_month, current_period_end, created_at
       FROM subscriptions WHERE user_id = ? ORDER BY created_at DESC LIMIT 1`,
  )
    .bind(userId)
    .first();
  return json({
    credits: balance,
    balance,
    ledger: ledger ?? [],
    subscription: subscription ?? null,
    plans: SUBSCRIPTION_PLANS,
    offer: subscriptionOffer(balance),
    budget: {
      month_spend_usd: await monthSpendUsd(env),
      cap_usd: cfg.monthlyCapUsd,
      stop_at_usd: cfg.stopAtUsd,
    },
    costs: CREDIT_COSTS,
  });
}

async function subscribe(req: Request, env: Env, userId: string): Promise<Response> {
  const body = await readJson<{ plan_id?: string }>(req);
  const plan = SUBSCRIPTION_PLANS.find((p) => p.id === body.plan_id) || SUBSCRIPTION_PLANS[0];
  const id = randomId();
  await env.DB.prepare(
    `INSERT INTO subscriptions (id, user_id, plan_id, status, provider, credits_per_month)
     VALUES (?, ?, ?, 'created', 'razorpay', ?)`,
  )
    .bind(id, userId, plan.id, plan.creditsPerMonth)
    .run();
  return json(
    {
      ok: true,
      subscription_id: id,
      plan,
      status: 'created',
      provider: 'razorpay',
      message:
        'Subscription recorded. Razorpay checkout is not connected yet — no payment was taken. ' +
        'Add RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET / RAZORPAY_WEBHOOK_SECRET secrets to go live.',
    },
    201,
  );
}
