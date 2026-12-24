// Pure automation helpers: budget math, credit costs, image/code safety,
// checker heuristics and deploy planning. No DB or network access here, so
// this file is unit-testable in Node (see test/automation.test.mjs).

// Free-plan defaults, verified on the preview Worker (2026-12-24):
// Qwen2.5 Coder 32B writes the code, Llama 4 Scout checks ideas, and
// Mistral Small 3.1 is the non-coding fallback. All run inside the free
// daily neuron allowance.
export const DEFAULT_MODELS = {
  checker: '@cf/meta/llama-4-scout-17b-16e-instruct',
  coder: '@cf/qwen/qwen2.5-coder-32b-instruct',
  coderFallback: '@cf/mistralai/mistral-small-3.1-24b-instruct',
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
  '@cf/mistralai/mistral-small-3.1-24b-instruct': { input: 0.351, output: 0.555 },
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

export type BotLanguage = 'python' | 'java' | 'javascript';

export function normalizeLanguage(value: unknown): BotLanguage {
  const v = String(value || '').toLowerCase();
  if (v === 'java') return 'java';
  if (v === 'javascript' || v === 'js' || v === 'cloudflare') return 'javascript';
  return 'python'; // Termux-friendly default
}

export interface ForceSubChannel {
  ok: boolean;
  username?: string;
  chatId?: string; // "@username" for getChatMember
  url?: string;
  reason?: string;
}

/** Accepts @channel, t.me/channel, https://t.me/channel. Invite links rejected. */
export function validateForceSubChannel(input: unknown): ForceSubChannel {
  const raw = String(input || '').trim();
  if (!raw) return { ok: false, reason: 'empty' };
  let name = raw.replace(/^@/, '');
  const urlMatch = raw.match(/^(?:https?:\/\/)?(?:t\.me|telegram\.me)\/([A-Za-z0-9_]+)\/?$/i);
  if (urlMatch) name = urlMatch[1];
  else if (/t\.me|telegram\.me|:\/\//i.test(raw)) return { ok: false, reason: 'invalid_link' };
  if (/^(joinchat|addstickers|share)$/i.test(name) || raw.includes('+')) return { ok: false, reason: 'invite_link_not_supported' };
  if (!/^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(name)) return { ok: false, reason: 'invalid_username' };
  return { ok: true, username: name, chatId: '@' + name, url: 'https://t.me/' + name };
}

export interface BuildOptions {
  language: BotLanguage;
  forceSubscribe: boolean;
  forceSubChannel: string | null; // "@username"
  forceSubUrl: string | null;
}

export function parseBuildOptions(body: Record<string, unknown> = {}, stored?: Partial<BuildOptions> | null): BuildOptions {
  const language = normalizeLanguage(body.language ?? stored?.language ?? 'python');
  const forceSubscribe = Boolean(body.force_subscribe ?? body.forceSubscribe ?? stored?.forceSubscribe ?? false);
  let channel: string | null = stored?.forceSubChannel ?? null;
  let url: string | null = stored?.forceSubUrl ?? null;
  const rawChannel = body.force_sub_channel ?? body.forceSubChannel;
  if (rawChannel !== undefined && rawChannel !== null && String(rawChannel).trim() !== '') {
    const v = validateForceSubChannel(rawChannel);
    if (!v.ok) throw new Error('force_sub_channel_invalid:' + v.reason);
    channel = v.chatId!;
    url = v.url!;
  }
  if (forceSubscribe && !channel) throw new Error('force_sub_channel_required');
  if (!forceSubscribe) { channel = null; url = null; }
  return { language, forceSubscribe, forceSubChannel: channel, forceSubUrl: url };
}

const LANGUAGE_BLOCKED: Record<BotLanguage, Array<{ id: string; re: RegExp; message: string }>> = {
  javascript: BLOCKED_PATTERNS,
  python: [
    { id: 'py_os_system', re: /\bos\.system\s*\(|\bos\.popen\s*\(/, message: 'os.system/os.popen is not allowed' },
    { id: 'py_subprocess', re: /\bsubprocess\b/, message: 'subprocess is not allowed' },
    { id: 'py_eval_exec', re: /\b(?:eval|exec)\s*\(/, message: 'eval/exec is not allowed' },
    { id: 'py_dunder_import', re: /__import__\s*\(/, message: '__import__ is not allowed' },
    { id: 'py_pickle', re: /\bpickle\b/, message: 'pickle is not allowed' },
    { id: 'obfuscated_blob', re: /["'][A-Za-z0-9+/=]{400,}["']/, message: 'large obfuscated string blob is not allowed' },
  ],
  java: [
    { id: 'java_runtime_exec', re: /Runtime\s*\.\s*getRuntime\s*\(\s*\)\s*\.\s*exec\s*\(/, message: 'Runtime.exec is not allowed' },
    { id: 'java_process_builder', re: /\bProcessBuilder\b/, message: 'ProcessBuilder is not allowed' },
    { id: 'java_reflection', re: /Class\.forName\s*\(|setAccessible\s*\(/, message: 'reflection is not allowed' },
    { id: 'java_script_engine', re: /\bScriptEngine\b/, message: 'ScriptEngine is not allowed' },
    { id: 'obfuscated_blob', re: /["'][A-Za-z0-9+/=]{400,}["']/, message: 'large obfuscated string blob is not allowed' },
  ],
};

const HARDCODED_TOKEN = /\b\d{6,}:[A-Za-z0-9_-]{30,}\b/;

export function scanGeneratedCode(
  code = '',
  fetchAllowlist: string[] = DEFAULT_FETCH_ALLOWLIST,
  opts: { language?: BotLanguage; forceSubscribe?: boolean } = {},
): { ok: boolean; findings: ScanFinding[] } {
  const language = opts.language || 'javascript';
  const findings: ScanFinding[] = [];
  for (const rule of LANGUAGE_BLOCKED[language]) {
    if (rule.re.test(code)) findings.push({ id: rule.id, message: rule.message });
  }
  if (HARDCODED_TOKEN.test(code)) {
    findings.push({ id: 'hardcoded_bot_token', message: 'bot token must come from env/config, never hardcoded' });
  }
  const allow = fetchAllowlist.map((h) => h.toLowerCase());
  const hosts = [...code.matchAll(/https?:\/\/([a-zA-Z0-9.-]+)/g)].map((m) => m[1].toLowerCase());
  for (const host of new Set(hosts)) {
    if (host === 't.me' || host === 'telegram.me') continue; // join-channel button links
    if (!allow.includes(host)) {
      findings.push({ id: 'fetch_host_not_allowlisted', host, message: `fetch to ${host} is not allowlisted` });
    }
  }
  // Exfiltration = secret mentioned + fetch to a host the checker did NOT
  // approve. Analysis-approved API hosts (quote/joke/weather APIs) are in
  // the allowlist, so using them with the user's own key is fine.
  const sendsSecret =
    /(token|secret|api[_-]?key|password)/i.test(code) &&
    (language === 'javascript' ? /fetch\s*\(/.test(code) : /(requests\.|httpx\.|urllib|HttpClient|URL\s*\()/.test(code));
  const allHostsApproved = hosts.every((h) => allow.includes(h) || h === 't.me');
  if (sendsSecret && !allHostsApproved) {
    findings.push({ id: 'possible_secret_exfiltration', message: 'code mentions a secret/token and fetches a host that was not approved in analysis' });
  }
  if (language === 'javascript') {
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
  }
  if (language !== 'javascript' && !/BOT_TOKEN/.test(code)) {
    findings.push({ id: 'token_not_from_config', message: 'code must read BOT_TOKEN from env/config' });
  }
  if (opts.forceSubscribe) {
    const checksMember = /get_?chat_?member|getChatMember/i.test(code);
    const readsChannel = /FORCE_SUB_CHANNEL/.test(code);
    if (!checksMember || !readsChannel) {
      findings.push({ id: 'force_subscribe_missing', message: 'force-subscribe must read FORCE_SUB_CHANNEL from config and check membership (getChatMember)' });
    }
  }
  return { ok: findings.length === 0, findings };
}

export interface GeneratedFile {
  path: string;
  content: string;
}

const SAFE_PATH = /^[A-Za-z0-9._/-]+$/;

export function sanitizeGeneratedFiles(files: unknown): GeneratedFile[] {
  if (!Array.isArray(files)) return [];
  const out: GeneratedFile[] = [];
  for (const f of files.slice(0, 12)) {
    const path = String((f as any)?.path || '').replace(/^\.?\//, '');
    const content = String((f as any)?.content || '');
    if (!path || !content || path.includes('..') || path.startsWith('/') || !SAFE_PATH.test(path)) continue;
    if (/\.(exe|dll|so|jar|class|sh|bat)$/i.test(path)) continue;
    out.push({ path, content: content.slice(0, 60000) });
  }
  return out;
}

function envExample(opts: BuildOptions): string {
  return [
    '# Copy this file to .env and fill your own values. Never share your token.',
    'BOT_TOKEN=123456789:AAH...your-token-from-BotFather',
    opts.forceSubscribe ? `FORCE_SUB_CHANNEL=${opts.forceSubChannel}` : '# FORCE_SUB_CHANNEL=@yourchannel',
    '',
  ].join('\n');
}

function pythonReadme(botName: string): string {
  return [
    `# ${botName} (Python, Termux-ready)`,
    '',
    '## Run in Termux (Android)',
    '```bash',
    'pkg update && pkg install python -y',
    'cd botforge-bot        # folder where you unzipped this project',
    'pip install -r requirements.txt',
    'cp .env.example .env   # then edit .env and paste your BOT_TOKEN',
    'python bot.py',
    '```',
    '',
    '## Run on a VPS / PC',
    '```bash',
    'pip install -r requirements.txt',
    'cp .env.example .env   # fill BOT_TOKEN',
    'python bot.py',
    '```',
    '',
    'Keep-alive: the bot runs only while Termux/the terminal stays open.',
    'In Termux run `termux-wake-lock` and keep the session alive, or use a',
    'small VPS / `nohup python bot.py &` for true 24/7.',
    'Get a token: message @BotFather on Telegram -> /newbot.',
    '',
  ].join('\n');
}

function javaReadme(botName: string): string {
  return [
    `# ${botName} (Java, Termux-ready)`,
    '',
    '## Run in Termux (Android)',
    '```bash',
    'pkg update && pkg install openjdk-17 maven -y',
    'cd botforge-bot        # folder where you unzipped this project',
    'cp .env.example .env   # then edit .env and paste your BOT_TOKEN',
    'mvn -q package',
    'java -jar target/botforge-bot.jar',
    '```',
    '',
    'Keep-alive: the bot runs only while Termux/the terminal stays open.',
    'In Termux run `termux-wake-lock`, or use a small VPS for true 24/7.',
    'Get a token: message @BotFather on Telegram -> /newbot.',
    '',
  ].join('\n');
}

function javaPom(botName: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 https://maven.apache.org/xsd/maven-4.0.0.xsd">
  <modelVersion>4.0.0</modelVersion>
  <groupId>ai.botforge</groupId>
  <artifactId>botforge-bot</artifactId>
  <version>1.0.0</version>
  <properties>
    <maven.compiler.source>17</maven.compiler.source>
    <maven.compiler.target>17</maven.compiler.target>
    <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
  </properties>
  <dependencies>
    <dependency>
      <groupId>org.telegram</groupId>
      <artifactId>telegrambots</artifactId>
      <version>6.9.7.1</version>
    </dependency>
  </dependencies>
  <build>
    <finalName>botforge-bot</finalName>
    <plugins>
      <plugin>
        <groupId>org.apache.maven.plugins</groupId>
        <artifactId>maven-shade-plugin</artifactId>
        <version>3.5.3</version>
        <executions>
          <execution>
            <phase>package</phase>
            <goals><goal>shade</goal></goals>
            <configuration>
              <transformers>
                <transformer implementation="org.apache.maven.plugins.shade.resource.ManifestResourceTransformer">
                  <mainClass>Main</mainClass>
                </transformer>
              </transformers>
            </configuration>
          </execution>
        </executions>
      </plugin>
    </plugins>
  </build>
</project>
`;
}

/** Adds professional project files the model may have skipped. */
export function ensureProjectFiles(files: GeneratedFile[], opts: BuildOptions, botName = 'MyBot'): GeneratedFile[] {
  const have = new Set(files.map((f) => f.path));
  // Model-provided .env.example must still carry token + channel placeholders.
  const envFile = files.find((f) => f.path === '.env.example');
  if (envFile) {
    if (!/BOT_TOKEN=/.test(envFile.content)) envFile.content += '\nBOT_TOKEN=123456789:AAH...your-token-from-BotFather\n';
    if (opts.forceSubscribe && !/FORCE_SUB_CHANNEL=/.test(envFile.content)) {
      envFile.content += `FORCE_SUB_CHANNEL=${opts.forceSubChannel}\n`;
    }
  }
  const add = (path: string, content: string) => {
    if (!have.has(path)) files.push({ path, content });
  };
  if (opts.language === 'python') {
    add('requirements.txt', 'python-telegram-bot>=21.0,<22.0\npython-dotenv>=1.0\n');
    add('.env.example', envExample(opts));
    add('README.md', pythonReadme(botName));
    add('.gitignore', '.env\n__pycache__/\n*.pyc\n');
  } else if (opts.language === 'java') {
    add('pom.xml', javaPom(botName));
    add('.env.example', envExample(opts));
    add('README.md', javaReadme(botName));
    add('.gitignore', '.env\ntarget/\n*.class\n');
  } else {
    add('README.md', `# ${botName} (JavaScript, Cloudflare Worker)\n\nDeploy on BotForge for 24/7 or fixed-time hosting, or run with Wrangler.\nSet BOT_TOKEN${opts.forceSubscribe ? ' and FORCE_SUB_CHANNEL' : ''} as Worker secrets/vars. Never hardcode the token.\n`);
    add('.env.example', envExample(opts));
  }
  return files;
}

/** Parse model output: JSON {files:[...]} preferred, single-code fallback. */
export function parseGeneratedFiles(text: string, opts: BuildOptions, botName = 'MyBot'): GeneratedFile[] {
  const cleaned = String(text || '').replace(/^```(?:json|python|java|js|javascript)?\n?/i, '').replace(/```\s*$/g, '').trim();
  let files: GeneratedFile[] = [];
  const markerFiles = [...cleaned.matchAll(/===FILE:\s*([^\s=]+)===\n([\s\S]*?)(?=\n===FILE:|\n===END===|$)/g)].map(
    (m) => ({ path: m[1], content: m[2].replace(/\n===END===\s*$/, '').trim() + '\n' }),
  );
  files = sanitizeGeneratedFiles(markerFiles);
  const jsonMatch = files.length ? null : cleaned.match(/\{[\s\S]*\}/);
  if (jsonMatch) {
    try {
      files = sanitizeGeneratedFiles(JSON.parse(jsonMatch[0]).files);
    } catch {
      files = [];
    }
  }
  if (!files.length && cleaned) {
    const mainPath =
      opts.language === 'python' ? 'bot.py' : opts.language === 'java' ? 'src/main/java/Main.java' : 'worker.js';
    files = [{ path: mainPath, content: cleaned }];
  }
  return ensureProjectFiles(files, opts, botName);
}

export function scanGeneratedFiles(
  files: GeneratedFile[],
  fetchAllowlist: string[] = DEFAULT_FETCH_ALLOWLIST,
  opts: { language?: BotLanguage; forceSubscribe?: boolean } = {},
): { ok: boolean; findings: ScanFinding[] } {
  const findings: ScanFinding[] = [];
  const language = opts.language || 'javascript';
  const mainExt = language === 'python' ? '.py' : language === 'java' ? '.java' : '.js';
  const codeFiles = files.filter((f) => f.path.endsWith(mainExt));
  if (!codeFiles.length) findings.push({ id: 'no_main_code_file', message: `no ${mainExt} code file generated` });
  for (const f of files) {
    if (HARDCODED_TOKEN.test(f.content) && !f.path.endsWith('.env.example')) {
      findings.push({ id: 'hardcoded_bot_token', message: `${f.path}: bot token must come from env/config, never hardcoded` });
    }
  }
  const combined = codeFiles.map((f) => f.content).join('\n');
  if (/^\s*\{\s*"files"/.test(combined)) {
    findings.push({ id: 'unparsed_model_output', message: 'model output was not parsed into files; regenerate' });
  }
  const scan = scanGeneratedCode(combined, fetchAllowlist, opts);
  for (const finding of scan.findings) {
    if (!findings.some((x) => x.id === finding.id && x.host === finding.host)) findings.push(finding);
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
  language?: BotLanguage;
  forceSubscribe?: boolean;
  forceSubChannel?: string | null;
}): string {
  const language = opts.language || 'python';
  const apiHosts = (opts.analysis?.apis || []).map((a) => a.host).filter(Boolean);
  const hostsLine =
    'Only contact https://api.telegram.org' + (apiHosts.length ? ` and ${apiHosts.join(', ')}` : '') + '.';
  const forceSub = opts.forceSubscribe
    ? [
        'FORCE-SUBSCRIBE (mandatory): read FORCE_SUB_CHANNEL from env/config (never hardcode the channel).',
        'Before answering ANY command/message, check membership with getChatMember(FORCE_SUB_CHANNEL, user_id).',
        'Statuses member/administrator/creator pass; left/kicked/restricted do not.',
        'If not joined, reply with an inline keyboard: [Join Channel] URL button to https://t.me/<channel without @>',
        'and [✅ Joined / Check again] callback button (callback_data "check_joined").',
        'On "check_joined" callback, re-check membership: if joined, confirm and show the main menu; if not, ask again.',
        'If the membership check itself errors (bot not admin in channel), fail open and log a warning.',
      ]
    : ['No force-subscribe needed.'];
  const common = [
    hostsLine,
    'Never hardcode the bot token or any secret. Handle /start and /help. Friendly tone.',
    'Professional structure: config from env, logging, error handling around network calls, clear handler functions.',
    'Return ONLY files in this exact format (no JSON, no markdown fences, no explanation):',
    '===FILE: path/to/file===',
    '<full file content>',
    '===FILE: next/file===',
    '<full file content>',
    '===END===',
    '',
    `Bot name: ${opts.botName || 'MyBot'}`,
    `User idea: ${opts.idea}`,
    opts.analysis?.summary ? `Checker summary: ${opts.analysis.summary}` : '',
    opts.imageSummary ? `Example image shows: ${opts.imageSummary}` : '',
  ].filter(Boolean);

  if (language === 'python') {
    return [
      'Write a complete, professional Telegram bot in Python for Termux/VPS, like real Python bots people run in Termux.',
      'Use python-telegram-bot v21+ (ApplicationBuilder, CommandHandler, MessageHandler, CallbackQueryHandler, InlineKeyboardMarkup).',
      'Files: bot.py (main, handlers, force-subscribe guard if required), requirements.txt, .env.example, README.md with Termux steps.',
      'Read BOT_TOKEN and FORCE_SUB_CHANNEL from environment via python-dotenv load_dotenv() + os.getenv. Exit with a clear error if BOT_TOKEN is missing.',
      'Use polling: application.run_polling(). Add logging.basicConfig. No os.system, no subprocess, no eval/exec.',
      ...forceSub,
      ...common,
    ].join('\n');
  }
  if (language === 'java') {
    return [
      'Write a complete, professional Telegram bot in Java (17) for Termux/VPS, like real Java bots people run in Termux.',
      'Use the TelegramBots library (org.telegram:telegrambots 6.9.7.1): TelegramLongPollingBot, SendMessage, InlineKeyboardMarkup.',
      'Files: src/main/java/Main.java (bot class + main), pom.xml (Maven, shade plugin, mainClass Main), .env.example, README.md with Termux steps.',
      'Read BOT_TOKEN and FORCE_SUB_CHANNEL from environment variables (System.getenv), falling back to a local .env file if present. Never hardcode them.',
      'Membership check: execute(new GetChatMember(channel, userId)). No Runtime.exec, no ProcessBuilder, no reflection.',
      ...forceSub,
      ...common,
    ].join('\n');
  }
  return [
    'Write ONE complete Cloudflare Worker (ES module) that works as a Telegram bot via webhook.',
    'Use EXACTLY this shape so env is defined:',
    'export default { async fetch(request, env, ctx) { /* your code, env is available here */ } };',
    'Never use env outside that handler and never leave env undefined.',
    'Files: worker.js (the Worker), README.md, .env.example.',
    'Read the Telegram token from env.BOT_TOKEN (fallback env.TELEGRAM_BOT_TOKEN) and channel from env.FORCE_SUB_CHANNEL.',
    'No eval, no Function constructor, no require, no process.env, no filesystem. Keep code under 400 lines.',
    ...forceSub,
    ...common,
  ].join('\n');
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
