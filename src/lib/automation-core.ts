// Pure automation helpers: budget math, credit costs, image/code safety,
// checker heuristics and deploy planning. No DB or network access here, so
// this file is unit-testable in Node (see test/automation.test.mjs).

// Free-plan defaults, verified on the preview Worker (2026-12-24):
// DeepSeek V4 Flash needs Workers Paid, and Llama 3.1 8B fp8 / DeepSeek R1
// distill are deprecated, so the coder is Qwen2.5 Coder 32B and the checker
// is Llama 4 Scout. Both run inside the free daily neuron allowance.
export const DEFAULT_MODELS = {
  checker: '@cf/meta/llama-4-scout-17b-16e-instruct',
  coder: '@cf/qwen/qwen2.5-coder-32b-instruct',
  coderFallback: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
  vision: '',
};

export interface AutomationConfig {
  models: typeof DEFAULT_MODELS;
  monthlyCapUsd: number;
  stopAtUsd: number;
  maxImageBytes: number;
}

export function getAutomationConfig(env: Record<string, unknown> = {}): AutomationConfig {
  return {
    models: {
      checker: String(env.CHECKER_MODEL || DEFAULT_MODELS.checker),
      coder: String(env.CODER_MODEL || DEFAULT_MODELS.coder),
      coderFallback: String(env.CODER_FALLBACK_MODEL || DEFAULT_MODELS.coderFallback),
      vision: String(env.VISION_MODEL || DEFAULT_MODELS.vision),
    },
    monthlyCapUsd: Number(env.MONTHLY_CAP_USD || 5),
    // Stop free generation before the cap so the bill never crosses $5.
    stopAtUsd: Number(env.BUDGET_STOP_AT_USD || 4.5),
    maxImageBytes: Number(env.MAX_IMAGE_BYTES || 5 * 1024 * 1024),
  };
}

// Cloudflare Workers AI list prices, USD per 1M tokens (after free neurons).
export const MODEL_PRICES_USD_PER_M: Record<string, { input: number; output: number }> = {
  '@cf/meta/llama-4-scout-17b-16e-instruct': { input: 0.27, output: 0.85 },
  '@cf/qwen/qwen2.5-coder-32b-instruct': { input: 0.66, output: 1.0 },
  // Paid-plan only (403 on Workers Free); kept so a paid upgrade just works.
  '@cf/deepseek-ai/deepseek-v4.1-flash-1214': { input: 0.3, output: 1.2 },
  '@cf/deepseek-ai/deepseek-v4.1-flash-1017': { input: 0.3, output: 1.2 },
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast': { input: 0.293, output: 2.253 },
  // Intentionally not used as coder: output is ~4x Flash.
  '@cf/deepseek-ai/deepseek-r1-distill-qwen-32b': { input: 0.497, output: 4.881 },
};

export function estimateCostUsd(model: string, inputTokens = 0, outputTokens = 0): number {
  const price = MODEL_PRICES_USD_PER_M[model] || { input: 0.5, output: 2 };
  return (inputTokens * price.input + outputTokens * price.output) / 1_000_000;
}

export function estimateTokens(text = ''): number {
  return Math.ceil(String(text).length / 4);
}

export interface BudgetDecision {
  allowed: boolean;
  reason: string;
  message?: string;
  monthSpendUsd: number;
  projectedUsd: number;
  capUsd: number;
  stopAtUsd: number;
  remainingUsd: number;
}

/** Hard budget guard. Call BEFORE every model call. */
export function budgetGuard(opts: {
  monthSpendUsd?: number;
  estimatedCostUsd?: number;
  capUsd?: number;
  stopAtUsd?: number;
}): BudgetDecision {
  const monthSpendUsd = opts.monthSpendUsd ?? 0;
  const capUsd = opts.capUsd ?? 5;
  const stopAtUsd = opts.stopAtUsd ?? 4.5;
  const projectedUsd = monthSpendUsd + (opts.estimatedCostUsd ?? 0);
  if (projectedUsd > stopAtUsd) {
    return {
      allowed: false,
      reason: 'monthly_budget_stop',
      message: 'Free generation is paused for this month to stay inside the budget. Subscribe or wait for next month.',
      monthSpendUsd,
      projectedUsd,
      capUsd,
      stopAtUsd,
      remainingUsd: Math.max(0, stopAtUsd - monthSpendUsd),
    };
  }
  return {
    allowed: true,
    reason: 'ok',
    monthSpendUsd,
    projectedUsd,
    capUsd,
    stopAtUsd,
    remainingUsd: Math.max(0, stopAtUsd - projectedUsd),
  };
}

// Credits reuse the existing users.credits balance (30 on signup in the
// current app; chat/image bot = 5, powerful bot = 20). Automation adds:
// analyze 1, code generation 10 + 1/1k output tokens, daily deploy debit.
export const CREDIT_COSTS = {
  analyzeIdea: 1,
  generateBot: 10,
  deployFixedPerDay: 2,
  deployAlwaysOnPerDay: 5,
};

export function generationCreditCost(outputTokens = 0): number {
  return CREDIT_COSTS.generateBot + Math.ceil(outputTokens / 1000);
}

export type DeployMode = 'fixed' | 'always_on';

export function deployCreditCost(mode: DeployMode = 'fixed', days = 1): number {
  const perDay = mode === 'always_on' ? CREDIT_COSTS.deployAlwaysOnPerDay : CREDIT_COSTS.deployFixedPerDay;
  return perDay * Math.max(1, Math.ceil(days));
}

export const SUBSCRIPTION_PLANS = [
  { id: 'starter', name: 'Starter', priceInr: 199, creditsPerMonth: 500 },
  { id: 'pro', name: 'Pro', priceInr: 499, creditsPerMonth: 1500 },
];

export function subscriptionOffer(balance: number) {
  if (balance > 0) return null;
  return {
    reason: 'credits_exhausted',
    message: 'Your credits are finished. Subscribe to keep your bots running. Paused bots are not deleted.',
    plans: SUBSCRIPTION_PLANS,
    provider: 'razorpay',
    status: 'stub_not_connected',
  };
}

// ---------------------------------------------------------------------------
// Image safety: size, magic bytes, declared type must match, SVG blocked.
// Accepted files go to R2 quarantine first; never served publicly from there.
// ---------------------------------------------------------------------------

const IMAGE_SIGNATURES = [
  { type: 'image/png', ext: 'png', test: (b: Uint8Array) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  { type: 'image/jpeg', ext: 'jpg', test: (b: Uint8Array) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  {
    type: 'image/webp',
    ext: 'webp',
    test: (b: Uint8Array) =>
      b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50,
  },
  { type: 'image/gif', ext: 'gif', test: (b: Uint8Array) => b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 },
];

export function detectImageType(bytes: Uint8Array): { contentType: string; ext: string } | null {
  if (!bytes || bytes.length < 12) return null;
  const found = IMAGE_SIGNATURES.find((sig) => sig.test(bytes));
  return found ? { contentType: found.type, ext: found.ext } : null;
}

export interface ImageCheck {
  ok: boolean;
  status: 'quarantine' | 'rejected';
  reason?: string;
  contentType?: string;
  ext?: string;
  size: number;
  metadataStripRequired?: boolean;
}

export function checkImageSafety(bytes: Uint8Array, declaredContentType = '', maxBytes = 5 * 1024 * 1024): ImageCheck {
  const size = bytes?.length || 0;
  if (!size) return { ok: false, status: 'rejected', reason: 'empty_file', size };
  if (size > maxBytes) return { ok: false, status: 'rejected', reason: 'file_too_large', size };
  if (declaredContentType === 'image/svg+xml') return { ok: false, status: 'rejected', reason: 'svg_not_allowed', size };
  const detected = detectImageType(bytes);
  if (!detected) return { ok: false, status: 'rejected', reason: 'not_a_real_image', size };
  if (declaredContentType && declaredContentType !== detected.contentType) {
    return { ok: false, status: 'rejected', reason: 'content_type_mismatch', size };
  }
  return {
    ok: true,
    status: 'quarantine',
    contentType: detected.contentType,
    ext: detected.ext,
    size,
    metadataStripRequired: true,
  };
}

// ---------------------------------------------------------------------------
// Generated-code safety scan. Safety net only: generated code is stored for
// review/future isolated deploy, it is never eval'd inside this Worker.
// ---------------------------------------------------------------------------

export const DEFAULT_FETCH_ALLOWLIST = ['api.telegram.org'];

const BLOCKED_PATTERNS: Array<{ id: string; re: RegExp; message: string }> = [
  { id: 'eval', re: /\beval\s*\(/, message: 'eval() is not allowed' },
  { id: 'function_constructor', re: /\bnew\s+Function\s*\(/, message: 'Function constructor is not allowed' },
  { id: 'node_process', re: /\bprocess\s*\.\s*env\b/, message: 'process.env access is not allowed' },
  { id: 'require', re: /\brequire\s*\(/, message: 'require() is not allowed' },
  { id: 'child_process', re: /child_process/, message: 'child_process is not allowed' },
  { id: 'fs_access', re: /from\s+["'](?:node:)?fs["']|require\(["']fs["']\)/, message: 'filesystem access is not allowed' },
  { id: 'import_scripts', re: /\bimportScripts\s*\(/, message: 'importScripts is not allowed' },
  { id: 'websocket', re: /\bnew\s+WebSocket\s*\(/, message: 'raw WebSocket is not allowed in generated bots' },
  { id: 'obfuscated_blob', re: /["'][A-Za-z0-9+/=]{400,}["']/, message: 'large obfuscated string blob is not allowed' },
];

export interface ScanFinding {
  id: string;
  message: string;
  host?: string;
}

export function scanGeneratedCode(code = '', fetchAllowlist: string[] = DEFAULT_FETCH_ALLOWLIST): { ok: boolean; findings: ScanFinding[] } {
  const findings: ScanFinding[] = [];
  for (const rule of BLOCKED_PATTERNS) {
    if (rule.re.test(code)) findings.push({ id: rule.id, message: rule.message });
  }
  const allow = fetchAllowlist.map((h) => h.toLowerCase());
  const hosts = [...code.matchAll(/https?:\/\/([a-zA-Z0-9.-]+)/g)].map((m) => m[1].toLowerCase());
  for (const host of new Set(hosts)) {
    if (!allow.includes(host)) {
      findings.push({ id: 'fetch_host_not_allowlisted', host, message: `fetch to ${host} is not allowlisted` });
    }
  }
  // Exfiltration = secret mentioned + fetch to a host the checker did NOT
  // approve. Analysis-approved API hosts (quote/joke/weather APIs) are in
  // the allowlist, so using them with the user's own key is fine.
  const sendsSecret = /(token|secret|api[_-]?key|password)/i.test(code) && /fetch\s*\(/.test(code);
  const allHostsApproved = hosts.every((h) => allow.includes(h));
  if (sendsSecret && !allHostsApproved) {
    findings.push({ id: 'possible_secret_exfiltration', message: 'code mentions a secret/token and fetches a host that was not approved in analysis' });
  }
  // Generated code sometimes reads env.X without env being a handler param.
  const usesEnv = /\benv\s*\./.test(code);
  const envDefined =
    /(?:async\s+)?fetch\s*\(\s*[\w$]+\s*,\s*env\b/.test(code) ||
    /fetch\s*:\s*(?:async\s*)?\([^)]*\benv\b/.test(code) ||
    /\{[^}]*\benv\b[^}]*\}\s*=/.test(code) ||
    /(?:const|let|var)\s+env\b/.test(code);
  if (usesEnv && !envDefined) {
    findings.push({ id: 'env_not_defined', message: 'code reads env.* but env is not a fetch handler parameter' });
  }
  return { ok: findings.length === 0, findings };
}

// ---------------------------------------------------------------------------
// Checker: does the idea need an external API?
// ---------------------------------------------------------------------------

export interface ApiNeed {
  name: string;
  host: string;
  why: string;
}

export interface IdeaAnalysis {
  needsApi: boolean;
  apis: ApiNeed[];
  missingInputs: string[];
  summary: string;
  source: string;
  botTier: 'chat' | 'image' | 'powerful';
}

export function buildCheckerPrompt(idea: string): string {
  return [
    'You are a product checker for a Telegram bot builder.',
    'Decide if building this bot needs an external API KEY from the user.',
    'needsApi=true ONLY when the bot cannot work at all without a key the user',
    'must supply (for example weather data, payments, live crypto/stock prices, maps).',
    'If a free no-key public API can do it (quotes, jokes, facts, memes), set',
    'needsApi=false, still list that API in "apis" with its host, and say in the',
    'summary that a free API will be used and no key is needed.',
    'Chat, study, fitness, writing and roleplay bots need no API: needsApi=false, apis=[].',
    'A Telegram bot token is always needed later; do not count it here.',
    'Reply with JSON only: {"needsApi": true/false, "apis": [{"name": "...", "host": "api.example.com", "why": "..."}],',
    '"missingInputs": ["things to ask the user"], "summary": "one line", "botTier": "chat"|"image"|"powerful"}',
    '',
    `User idea: ${idea}`,
  ].join('\n');
}

export function heuristicAnalyzeIdea(idea = ''): IdeaAnalysis {
  const text = idea.toLowerCase();
  const known = [
    { words: ['weather', 'mausam'], name: 'Weather API', host: 'api.openweathermap.org' },
    { words: ['payment', 'upi', 'razorpay'], name: 'Payments API', host: 'api.razorpay.com' },
    { words: ['crypto', 'bitcoin'], name: 'Crypto price API', host: 'api.coingecko.com' },
    { words: ['map', 'location', 'distance'], name: 'Maps API', host: 'maps.googleapis.com' },
    { words: ['youtube', 'instagram', 'downloader', 'download'], name: 'Social downloader API', host: 'rapidapi.com' },
    { words: ['stock', 'share price'], name: 'Stock data API', host: 'www.alphavantage.co' },
  ];
  const apis = known
    .filter((k) => k.words.some((w) => text.includes(w)))
    .map(({ name, host }) => ({ name, host, why: 'detected from idea keywords' }));
  // Free no-key APIs: list the host for the code allowlist, but never demand a key.
  const freeApis = [
    { words: ['quote', 'motivational'], name: 'Free quotes API', host: 'api.quotable.io' },
    { words: ['joke', 'funny'], name: 'Free jokes API', host: 'official-joke-api.appspot.com' },
    { words: ['fact', 'trivia'], name: 'Free facts API', host: 'uselessfacts.jsph.pl' },
  ]
    .filter((k) => k.words.some((w) => text.includes(w)))
    .map(({ name, host }) => ({ name, host, why: 'free API, no key needed' }));
  const allApis = apis.length ? apis : freeApis;
  const image = /(image|photo|picture|avatar|draw)/.test(text);
  return {
    needsApi: apis.length > 0,
    apis: allApis,
    missingInputs: ['Telegram bot token (from @BotFather)'],
    summary: apis.length
      ? 'External API key needed.'
      : freeApis.length
        ? 'A free API will be used; no key needed.'
        : 'No external API needed.',
    source: 'heuristic',
    botTier: apis.length ? 'powerful' : image ? 'image' : 'chat',
  };
}

export function buildCodingPrompt(opts: {
  idea: string;
  analysis?: Partial<IdeaAnalysis>;
  imageSummary?: string;
  botName?: string;
}): string {
  const apiHosts = (opts.analysis?.apis || []).map((a) => a.host).filter(Boolean);
  return [
    'Write ONE complete Cloudflare Worker (ES module) that works as a Telegram bot via webhook.',
    'Use EXACTLY this shape so env is defined:',
    'export default { async fetch(request, env, ctx) { /* your code, env is available here */ } };',
    'Never use env outside that handler and never leave env undefined.',
    '',
    'Hard rules:',
    '- Read the Telegram token from env.TELEGRAM_BOT_TOKEN. Never hardcode secrets.',
    '- Only fetch https://api.telegram.org' + (apiHosts.length ? ` and ${apiHosts.join(', ')}` : '') + '.',
    '- No eval, no Function constructor, no require, no process.env, no filesystem.',
    '- Handle /start and /help. Reply in a friendly tone. Keep code under 400 lines.',
    '- Return ONLY JavaScript code, no markdown fences, no explanation.',
    '',
    `Bot name: ${opts.botName || 'MyBot'}`,
    `User idea: ${opts.idea}`,
    opts.analysis?.summary ? `Checker summary: ${opts.analysis.summary}` : '',
    opts.imageSummary ? `Example image shows: ${opts.imageSummary}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

export interface DeployPlan {
  mode: DeployMode;
  days: number;
  expiresAt: string | null;
  expiresAtUnix: number | null;
  creditsPerDay: number;
  onExpiry: 'pause';
  onCreditsExhausted: 'pause_and_offer_subscription';
}

export function deployPlan(mode: DeployMode = 'fixed', days = 7, now = new Date()): DeployPlan {
  const safeDays = mode === 'always_on' ? Math.max(1, Math.ceil(days)) : Math.min(90, Math.max(1, Math.ceil(days)));
  const expires = mode === 'always_on' ? null : new Date(now.getTime() + safeDays * 24 * 60 * 60 * 1000);
  return {
    mode,
    days: safeDays,
    expiresAt: expires ? expires.toISOString() : null,
    expiresAtUnix: expires ? Math.floor(expires.getTime() / 1000) : null,
    creditsPerDay: deployCreditCost(mode, 1),
    onExpiry: 'pause',
    onCreditsExhausted: 'pause_and_offer_subscription',
  };
}

export function botRuntimeStatus(opts: { expiresAtUnix?: number | null; balance: number; nowUnix?: number }) {
  const now = opts.nowUnix ?? Math.floor(Date.now() / 1000);
  if (opts.expiresAtUnix && opts.expiresAtUnix <= now) {
    return { status: 'paused', reason: 'expired', action: 'offer_renew_or_subscription' };
  }
  if (opts.balance <= 0) {
    return { status: 'paused', reason: 'credits_exhausted', action: 'offer_subscription' };
  }
  return { status: 'running', reason: 'ok' };
}
