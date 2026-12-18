import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import {
  access as accessAsync,
  readdir as readdirAsync,
  readFile as readFileAsync,
  stat as statAsync,
} from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import {
  buildCurlNoProxyList,
  getProxyState,
  httpRequestRaw,
  isLoopbackUrl,
  nativeUrlSessionFetchRaw,
  resolveAppHelperBin,
} from './net.mjs';
import { isOfficialChatGptBaseUrl, resolveCodexUsageUrl } from './quota.mjs';
import { generateChallenges, loadDetector, parseNumbers } from './vendor/lmfpd-sdk.mjs';

const execFileAsync = promisify(execFile);

const LIGHTWEIGHT_MODEL_RE =
  /(?:^|[-_./:\s])(?:mini|nano|haiku|flash|lite|luna|small|instant|8b|7b|3b)(?:$|[-_./:\s])/i;
const LIGHTWEIGHT_QUALIFIER_RE = /(?:^|[-_.])(mini|nano|lite|haiku|flash|small|luna)(?:$|[-_.])/;

export const LMFPD_DATA_PIN = Object.freeze({
  sdkVersion: '0.2.2',
  dataVersion: '0.0.1796749542592',
  dataUrl: 'https://cdn.jsdmirror.com/npm/lmfpd-data@0.0.1796749542592/',
  bundleSha256: 'fdbbae39f73cb86b28f30cbc7568106ac07b497060800b9fefd094945fdc1d92',
  detectorSha256: '0dff1986e7b528e88d5674f4d05c8861cff05c0dabc1a6948966077f6e01a524',
});

function sha256Hex(bytes) {
  return createHash('sha256').update(Buffer.from(bytes)).digest('hex');
}

function lmfpdCacheFileName(source = defaultLmfpdSources()) {
  const normalized = Array.isArray(source) ? source : [source];
  if (normalized.length === 1 && normalized[0] === LMFPD_DATA_PIN.dataUrl) {
    return `lmfpd-data-${LMFPD_DATA_PIN.dataVersion}.bin`;
  }
  return `lmfpd-data-custom-${sha256Hex(JSON.stringify(normalized)).slice(0, 12)}.bin`;
}

function defaultLmfpdSources() {
  const raw = process.env.AI_TURN_METER_LMFPD_DATA_URLS;
  if (typeof raw === 'string' && raw.trim()) {
    return raw.split(',').map((x) => x.trim()).filter(Boolean);
  }
  return [LMFPD_DATA_PIN.dataUrl];
}

const VALID_PROTOCOLS = new Set(['openai', 'responses', 'anthropic', 'gemini']);
const UNSPECIFIED_MODEL_NAMES = new Set(['', 'unknown', 'default', 'auto']);
const TEMP_CA_ENV_VARS = [
  'SSL_CERT_FILE',
  'NODE_EXTRA_CA_CERTS',
  'CURL_CA_BUNDLE',
  'GIT_SSL_CAINFO',
  'GRPC_DEFAULT_SSL_ROOTS_FILE_PATH',
  'AWS_CA_BUNDLE',
  'PIP_CERT',
  'REQUESTS_CA_BUNDLE',
  'npm_config_cafile',
];
const TEMP_CA_VALUE_RE = /proxy_cert_|^\/(?:private\/)?(?:tmp|var\/folders)\//i;
const CLI_PROXY_ENV_VARS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'];

function isExecutableFile(filePath) {
  try {
    if (!existsSync(filePath)) return false;
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function isExecutableFileAsync(filePath) {
  try {
    const st = await statAsync(filePath);
    if (!st.isFile()) return false;
    await accessAsync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const CLI_BINARY_CACHE_TTL_MS = 15_000;
const CLI_BINARY_CACHE_MAX_ENTRIES = 32;
const cliBinaryCache = new Map();

export function resetLocalCliBinaryCacheForTests() {
  cliBinaryCache.clear();
}

function collectCliCandidateDirs(env, homeDir, nvmVersions) {
  const dirs = [];
  if (typeof env?.PATH === 'string' && env.PATH) {
    dirs.push(...env.PATH.split(':').filter(Boolean));
  }
  dirs.push('/opt/homebrew/bin', '/usr/local/bin', join(homeDir, '.local', 'bin'), join(homeDir, '.cursor', 'bin'));
  if (Array.isArray(nvmVersions) && nvmVersions.length > 0) {
    const sorted = [...nvmVersions].sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    const nvmDir = join(homeDir, '.nvm', 'versions', 'node');
    for (const ver of sorted) {
      dirs.push(join(nvmDir, ver, 'bin'));
    }
  }
  const seen = new Set();
  const unique = [];
  for (const dir of dirs) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    unique.push(dir);
  }
  return unique;
}

/**
 * Locate an executable CLI binary across PATH, standard macOS locations, and nvm node bins.
 * @param {string[]} names
 */
export function findLocalCliBinary(names, { env = process.env, homeDir = homedir() } = {}) {
  const nameList = Array.isArray(names) ? names : [names];
  const nvmDir = join(homeDir, '.nvm', 'versions', 'node');
  let nvmVersions = [];
  if (existsSync(nvmDir)) {
    try {
      nvmVersions = readdirSync(nvmDir);
    } catch {}
  }
  const dirs = collectCliCandidateDirs(env, homeDir, nvmVersions);
  for (const dir of dirs) {
    for (const name of nameList) {
      if (!name) continue;
      const candidate = join(dir, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Asynchronously locate an executable CLI binary with bounded 15s TTL caching.
 * @param {string[]} names
 */
export async function findLocalCliBinaryAsync(
  names,
  {
    env = process.env,
    homeDir = homedir(),
    ttlMs = CLI_BINARY_CACHE_TTL_MS,
    nowMs = Date.now(),
    bypassCache = false,
  } = {}
) {
  const nameList = (Array.isArray(names) ? names : [names]).filter(Boolean);
  const cacheKey = `${nameList.join(',')}\0${env?.PATH || ''}\0${homeDir}`;
  if (!bypassCache && ttlMs > 0) {
    const cached = cliBinaryCache.get(cacheKey);
    if (cached && nowMs >= cached.checkedAt && nowMs - cached.checkedAt < ttlMs) {
      return cached.path;
    }
  }
  const nvmDir = join(homeDir, '.nvm', 'versions', 'node');
  const nvmVersions = await readdirAsync(nvmDir).catch(() => []);
  const dirs = collectCliCandidateDirs(env, homeDir, nvmVersions);
  let resolved = null;
  outer: for (const dir of dirs) {
    for (const name of nameList) {
      const candidate = join(dir, name);
      if (await isExecutableFileAsync(candidate)) {
        resolved = candidate;
        break outer;
      }
    }
  }
  if (!cliBinaryCache.has(cacheKey) && cliBinaryCache.size >= CLI_BINARY_CACHE_MAX_ENTRIES) {
    const oldestKey = cliBinaryCache.keys().next().value;
    if (oldestKey !== undefined) cliBinaryCache.delete(oldestKey);
  }
  cliBinaryCache.set(cacheKey, { checkedAt: nowMs, path: resolved });
  return resolved;
}

const detectorMemo = new Map();
const detectorInflight = new Map();

function defaultStateDir() {
  return process.env.AI_TURN_METER_STATE_DIR?.trim() || join(homedir(), '.local', 'share', 'ai-turn-meter');
}

export function resetLmfpdDetectorCacheForTests() {
  detectorMemo.clear();
  detectorInflight.clear();
}

function isLightweightModel(model) {
  return LIGHTWEIGHT_MODEL_RE.test(String(model || ''));
}

function normalizeModelSlugForMatch(raw) {
  let s = String(raw || '')
    .trim()
    .toLowerCase();
  if (!s) return '';
  s = s.replace(/\([^)]*\)/g, ' ').trim();
  s = s.replace(/^(?:openai|anthropic|google|models|vertex|bedrock)\//, '');
  s = s.replace(/:free$/, '');
  s = s.replace(/-(?:20\d{6}|latest|preview)$/g, '');
  s = s.replace(/(\d)[_-](\d)/g, '$1.$2');
  s = s.replace(/\s+/g, '-');
  return s;
}

export function modelsMatchSlug(requested, actual) {
  const reqNorm = normalizeModelSlugForMatch(requested);
  const actNorm = normalizeModelSlugForMatch(actual);
  if (!reqNorm || !actNorm) return true;
  const actQual = actNorm.match(LIGHTWEIGHT_QUALIFIER_RE)?.[1] || null;
  const reqQual = reqNorm.match(LIGHTWEIGHT_QUALIFIER_RE)?.[1] || null;
  if (actQual !== reqQual) return false;
  return actNorm === reqNorm || actNorm.includes(reqNorm) || reqNorm.includes(actNorm);
}

/**
 * Parse local ~/.codex/config.toml & auth.json to discover active Codex endpoint, model and credentials.
 * @param {string} [codexHome]
 */
export function inspectLocalCodexConfig(
  codexHome = process.env.CODEX_HOME?.trim() || join(homedir(), '.codex'),
  { configText: preConfigText, authText: preAuthText } = {}
) {
  const cfgPath = join(codexHome, 'config.toml');
  const authPath = join(codexHome, 'auth.json');
  let configText = '';
  if (typeof preConfigText === 'string') {
    configText = preConfigText;
  } else if (existsSync(cfgPath)) {
    try {
      configText = readFileSync(cfgPath, 'utf8');
    } catch {}
  }

  let model = null;
  let modelProvider = null;
  let providerBaseUrl = null;
  let providerEnvKey = null;
  let wireApi = null;

  let currentSection = '';
  const providers = {};
  for (const rawLine of configText.split(/\r?\n/)) {
    const line = rawLine.split('#')[0].trim();
    if (!line) continue;
    const secMatch = line.match(/^\[(.+)\]$/);
    if (secMatch) {
      currentSection = secMatch[1].trim();
      continue;
    }
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const k = line.slice(0, eqIdx).trim();
    let v = line.slice(eqIdx + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1).trim();
    }
    if (!currentSection) {
      if (k === 'model') model = v;
      else if (k === 'model_provider') modelProvider = v;
    } else {
      const pm = currentSection.match(/^model_providers\.([^\s]+)$/);
      if (pm) {
        const pName = pm[1].replace(/^["']|["']$/g, '');
        if (!providers[pName]) providers[pName] = {};
        providers[pName][k] = v;
      }
    }
  }

  if (modelProvider && providers[modelProvider]) {
    providerBaseUrl = providers[modelProvider].base_url || null;
    providerEnvKey = providers[modelProvider].env_key || null;
    wireApi = providers[modelProvider].wire_api || null;
  }

  let rawAccessToken = null;
  let rawAccountId = null;
  let authOpenAiApiKey = null;
  const resolvedAuthText =
    preAuthText !== undefined
      ? preAuthText
      : existsSync(authPath)
        ? (() => {
            try {
              return readFileSync(authPath, 'utf8');
            } catch {
              return null;
            }
          })()
        : null;
  if (typeof resolvedAuthText === 'string' && resolvedAuthText) {
    try {
      const auth = JSON.parse(resolvedAuthText);
      rawAccessToken = auth?.tokens?.access_token || null;
      rawAccountId = auth?.tokens?.account_id || null;
      if (typeof auth?.OPENAI_API_KEY === 'string' && auth.OPENAI_API_KEY.trim()) {
        authOpenAiApiKey = auth.OPENAI_API_KEY.trim();
      }
    } catch {}
  }

  let apiKey = null;
  if (providerBaseUrl) {
    // Custom third-party provider: never reuse ChatGPT OAuth tokens or accountId.
    // When env_key is explicitly configured, only resolve that env var so OPENAI_API_KEY isn't leaked either.
    if (providerEnvKey) {
      if (process.env[providerEnvKey] && process.env[providerEnvKey].trim()) {
        apiKey = process.env[providerEnvKey].trim();
      }
    } else {
      apiKey = authOpenAiApiKey || (process.env.OPENAI_API_KEY ? process.env.OPENAI_API_KEY.trim() : null);
    }
  } else {
    apiKey = authOpenAiApiKey;
    if (!apiKey && providerEnvKey && process.env[providerEnvKey]) {
      apiKey = process.env[providerEnvKey].trim();
    }
    if (!apiKey && process.env.OPENAI_API_KEY) {
      apiKey = process.env.OPENAI_API_KEY.trim();
    }
  }

  const { baseUrl: chatgptBaseUrl } = resolveCodexUsageUrl(codexHome, configText);
  const allowOauth = Boolean(!providerBaseUrl && chatgptBaseUrl && isOfficialChatGptBaseUrl(chatgptBaseUrl));
  // Never send official ChatGPT OAuth token or ChatGPT-Account-Id to a custom third-party host.
  const accessToken = allowOauth ? rawAccessToken : null;
  const accountId = allowOauth ? rawAccountId : null;
  const effectiveBaseUrl = providerBaseUrl || (accessToken ? `${chatgptBaseUrl}/codex` : 'https://api.openai.com/v1');
  const authMode = providerBaseUrl
    ? apiKey
      ? 'custom_provider'
      : 'custom_provider_no_key'
    : accessToken
      ? 'chatgpt_oauth'
      : apiKey
        ? 'openai_api_key'
        : 'none';
  const configured = authMode !== 'none' && authMode !== 'custom_provider_no_key';

  return {
    codexHome,
    configured,
    authMode,
    model: model || 'gpt-5-codex',
    modelProvider: modelProvider || (accessToken ? 'chatgpt-oauth' : 'openai'),
    providerEnvKey: providerEnvKey || null,
    baseUrl: effectiveBaseUrl,
    wireApi: wireApi || (accessToken && !providerBaseUrl ? 'responses' : 'chat'),
    hasAccessToken: Boolean(accessToken),
    hasApiKey: Boolean(apiKey),
    accessToken,
    accountId,
    apiKey,
  };
}

/**
 * Parse local ~/.claude/settings.json to discover configured Anthropic API base URL, model and credentials,
 * falling back to local `claude` CLI when no custom host is configured without a key.
 * @param {string} [claudeHome]
 */
export function inspectLocalClaudeConfig(
  claudeHome = process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), '.claude'),
  { cliPathOverride, settingsText } = {}
) {
  const settingsPath = join(claudeHome, 'settings.json');
  let settings = null;
  const resolvedSettingsText =
    settingsText !== undefined
      ? settingsText
      : existsSync(settingsPath)
        ? (() => {
            try {
              return readFileSync(settingsPath, 'utf8');
            } catch {
              return null;
            }
          })()
        : null;
  if (typeof resolvedSettingsText === 'string' && resolvedSettingsText) {
    try {
      settings = JSON.parse(resolvedSettingsText);
    } catch {}
  }

  const envObj = settings?.env && typeof settings.env === 'object' ? settings.env : {};
  const rawBaseUrl = typeof envObj.ANTHROPIC_BASE_URL === 'string' ? envObj.ANTHROPIC_BASE_URL.trim() : '';
  const settingsAuthToken =
    typeof envObj.ANTHROPIC_AUTH_TOKEN === 'string' ? envObj.ANTHROPIC_AUTH_TOKEN.trim() : '';
  const settingsApiKey =
    typeof envObj.ANTHROPIC_API_KEY === 'string' ? envObj.ANTHROPIC_API_KEY.trim() : '';
  const model =
    (typeof envObj.ANTHROPIC_MODEL === 'string' && envObj.ANTHROPIC_MODEL.trim()) ||
    (typeof settings?.model === 'string' && settings.model.trim()) ||
    null;

  let isCustomHost = false;
  if (rawBaseUrl) {
    try {
      const host = new URL(rawBaseUrl).hostname.toLowerCase();
      isCustomHost = host !== 'api.anthropic.com' && !host.endsWith('.anthropic.com');
    } catch {
      isCustomHost = true;
    }
  }

  let apiKey = null;
  let authStyle = 'x-api-key';
  if (isCustomHost) {
    // Custom third-party host: never leak unrelated ambient ANTHROPIC_API_KEY from process env.
    if (settingsApiKey) {
      apiKey = settingsApiKey;
      authStyle = 'x-api-key';
    } else if (settingsAuthToken) {
      apiKey = settingsAuthToken;
      authStyle = 'bearer';
    }
  } else {
    if (settingsApiKey) {
      apiKey = settingsApiKey;
      authStyle = 'x-api-key';
    } else if (settingsAuthToken) {
      apiKey = settingsAuthToken;
      authStyle = 'bearer';
    } else if (process.env.ANTHROPIC_API_KEY?.trim()) {
      apiKey = process.env.ANTHROPIC_API_KEY.trim();
      authStyle = 'x-api-key';
    }
  }

  if (!apiKey && !isCustomHost) {
    const cliPath = cliPathOverride !== undefined ? cliPathOverride : findLocalCliBinary(['claude']);
    if (cliPath) {
      return {
        claudeHome,
        configured: true,
        authMode: 'cli',
        model: model || 'default',
        baseUrl: null,
        authStyle: 'x-api-key',
        hasApiKey: false,
        apiKey: null,
        cliPath,
      };
    }
  }

  const effectiveBaseUrl = rawBaseUrl || 'https://api.anthropic.com';
  const authMode = isCustomHost
    ? apiKey
      ? 'custom_provider'
      : 'custom_provider_no_key'
    : apiKey
      ? 'anthropic_api_key'
      : 'none';
  const configured = authMode !== 'none' && authMode !== 'custom_provider_no_key';

  return {
    claudeHome,
    configured,
    authMode,
    model: model || 'claude-sonnet-4-6',
    baseUrl: effectiveBaseUrl,
    authStyle,
    hasApiKey: Boolean(apiKey),
    apiKey,
    cliPath: null,
  };
}

/**
 * Inspect local CodeBuddy Code CLI installation & ~/.codebuddy settings.
 * @param {string} [codebuddyHome]
 */
export function inspectLocalCodeBuddyConfig(
  codebuddyHome = join(homedir(), '.codebuddy'),
  { cliPathOverride, settingsText, hasCredentialsFile } = {}
) {
  const cliPath = cliPathOverride !== undefined ? cliPathOverride : findLocalCliBinary(['codebuddy']);
  const settingsPath = join(codebuddyHome, 'settings.json');
  const credentialsPath = join(codebuddyHome, '.credentials.json');
  const resolvedSettingsText =
    settingsText !== undefined
      ? settingsText
      : existsSync(settingsPath)
        ? (() => {
            try {
              return readFileSync(settingsPath, 'utf8');
            } catch {
              return null;
            }
          })()
        : null;
  const hasCreds =
    hasCredentialsFile !== undefined ? Boolean(hasCredentialsFile) : existsSync(credentialsPath);
  const hasLocalState = hasCreds || typeof resolvedSettingsText === 'string';
  let model = null;
  if (typeof resolvedSettingsText === 'string' && resolvedSettingsText) {
    try {
      const settings = JSON.parse(resolvedSettingsText);
      if (typeof settings?.model === 'string' && settings.model.trim()) {
        model = settings.model.trim();
      }
    } catch {}
  }
  const configured = Boolean(cliPath && hasLocalState);
  return {
    codebuddyHome,
    configured,
    authMode: configured ? 'cli' : 'none',
    model: model || 'default',
    cliPath: cliPath || null,
  };
}

/**
 * Inspect local Cursor CLI (`cursor-agent` / `agent`) installation.
 */
export function inspectLocalCursorCliConfig({ cliPathOverride } = {}) {
  const cliPath =
    cliPathOverride !== undefined ? cliPathOverride : findLocalCliBinary(['cursor-agent', 'agent']);
  const configured = Boolean(cliPath);
  return {
    configured,
    authMode: configured ? 'cli' : 'none',
    model: 'auto',
    cliPath: cliPath || null,
  };
}

/**
 * Asynchronously inspect all local CLI/API fingerprint targets without blocking the event loop.
 */
export async function inspectLocalFingerprintTargetsAsync({
  codexHome,
  claudeHome,
  codebuddyHome,
  env = process.env,
  homeDir = homedir(),
  bypassCache = false,
} = {}) {
  const resolvedCodexHome = codexHome || env.CODEX_HOME?.trim() || join(homeDir, '.codex');
  const resolvedClaudeHome = claudeHome || env.CLAUDE_CONFIG_DIR?.trim() || join(homeDir, '.claude');
  const resolvedCodebuddyHome = codebuddyHome || join(homeDir, '.codebuddy');

  const [
    claudeCliPath,
    codebuddyCliPath,
    cursorCliPath,
    codexConfigText,
    codexAuthText,
    claudeSettingsText,
    codebuddySettingsText,
    hasCodebuddyCreds,
  ] = await Promise.all([
    findLocalCliBinaryAsync(['claude'], { env, homeDir, bypassCache }),
    findLocalCliBinaryAsync(['codebuddy'], { env, homeDir, bypassCache }),
    findLocalCliBinaryAsync(['cursor-agent', 'agent'], { env, homeDir, bypassCache }),
    readFileAsync(join(resolvedCodexHome, 'config.toml'), 'utf8').catch(() => ''),
    readFileAsync(join(resolvedCodexHome, 'auth.json'), 'utf8').catch(() => null),
    readFileAsync(join(resolvedClaudeHome, 'settings.json'), 'utf8').catch(() => null),
    readFileAsync(join(resolvedCodebuddyHome, 'settings.json'), 'utf8').catch(() => null),
    accessAsync(join(resolvedCodebuddyHome, '.credentials.json')).then(
      () => true,
      () => false
    ),
  ]);

  return {
    codex: inspectLocalCodexConfig(resolvedCodexHome, {
      configText: codexConfigText,
      authText: codexAuthText,
    }),
    claude: inspectLocalClaudeConfig(resolvedClaudeHome, {
      cliPathOverride: claudeCliPath,
      settingsText: claudeSettingsText,
    }),
    codebuddy: inspectLocalCodeBuddyConfig(resolvedCodebuddyHome, {
      cliPathOverride: codebuddyCliPath,
      settingsText: codebuddySettingsText,
      hasCredentialsFile: hasCodebuddyCreds,
    }),
    cursor: inspectLocalCursorCliConfig({ cliPathOverride: cursorCliPath }),
  };
}

export function validateEndpointBaseUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { ok: false, error: 'Base URL 不能为空' };
  }
  try {
    const parsed = new URL(rawUrl.trim());
    const proto = parsed.protocol.toLowerCase();
    if (proto !== 'http:' && proto !== 'https:') {
      return { ok: false, error: '仅支持 http:// 或 https:// 协议的端点地址' };
    }
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (
      !host ||
      host === '169.254.169.254' ||
      host.startsWith('169.254.') ||
      host.startsWith('fe80:') ||
      host.startsWith('::ffff:169.254.') ||
      host.startsWith('::ffff:a9fe:') ||
      host === 'metadata.google.internal' ||
      host === 'metadata'
    ) {
      return { ok: false, error: '不支持该端点主机地址' };
    }
    return { ok: true, url: parsed.toString().replace(/\/+$/, '') };
  } catch {
    return { ok: false, error: '无效的端点 Base URL' };
  }
}

/**
 * Normalize an endpoint config for public API output (never expose raw apiKey).
 * @param {object} ep
 */
export function sanitizeEndpoint(ep) {
  const key = typeof ep?.apiKey === 'string' ? ep.apiKey.trim() : '';
  const preview =
    key.length >= 10
      ? `${key.slice(0, 4)}...${key.slice(-4)}`
      : key.length > 0
        ? '****'
        : '';
  const rawProto = typeof ep?.protocol === 'string' ? ep.protocol.trim().toLowerCase() : 'openai';
  const protocol = VALID_PROTOCOLS.has(rawProto) ? rawProto : 'openai';
  return {
    id: String(ep.id || ''),
    name: String(ep.name || ep.model || '自定义端点'),
    protocol,
    baseUrl: String(ep.baseUrl || '').trim(),
    model: String(ep.model || '').trim(),
    hasApiKey: key.length > 0,
    apiKeyPreview: preview,
    createdAtMs: Number(ep.createdAtMs) || Date.now(),
  };
}

/**
 * Read cached lm.ikale.io reference bank metadata from disk without triggering network calls.
 * @param {string} [stateDir]
 */
export function readLmfpdCacheMeta(stateDir = defaultStateDir()) {
  const cachePath = join(stateDir, lmfpdCacheFileName());
  if (!existsSync(cachePath)) {
    return { bankCached: false, bankBuiltAt: null, bankModelCount: null, bankDataVersion: LMFPD_DATA_PIN.dataVersion, bankBundleSha256: null, bankPinMatched: false };
  }
  let fd = null;
  try {
    fd = openSync(cachePath, 'r');
    const st = fstatSync(fd);
    if (st.size < 8) {
      return { bankCached: false, bankBuiltAt: null, bankModelCount: null, bankDataVersion: LMFPD_DATA_PIN.dataVersion, bankBundleSha256: null, bankPinMatched: false };
    }
    const lenBuf = Buffer.alloc(4);
    if (readSync(fd, lenBuf, 0, 4, 0) !== 4) {
      return { bankCached: false, bankBuiltAt: null, bankModelCount: null, bankDataVersion: LMFPD_DATA_PIN.dataVersion, bankBundleSha256: null, bankPinMatched: false };
    }
    const headerLen = lenBuf.readUInt32LE(0);
    if (!Number.isFinite(headerLen) || headerLen <= 2 || headerLen > 2 * 1024 * 1024 || 4 + headerLen > st.size) {
      return { bankCached: false, bankBuiltAt: null, bankModelCount: null, bankDataVersion: LMFPD_DATA_PIN.dataVersion, bankBundleSha256: null, bankPinMatched: false };
    }
    const hdrBuf = Buffer.alloc(headerLen);
    if (readSync(fd, hdrBuf, 0, headerLen, 4) !== headerLen) {
      return { bankCached: false, bankBuiltAt: null, bankModelCount: null, bankDataVersion: LMFPD_DATA_PIN.dataVersion, bankBundleSha256: null, bankPinMatched: false };
    }
    const bundle = JSON.parse(hdrBuf.toString('utf8'));
    const bankBundleSha256 = sha256Hex(hdrBuf);
    return {
      bankCached: true,
      bankBuiltAt: typeof bundle?.built_at === 'string' ? bundle.built_at : null,
      bankModelCount: Array.isArray(bundle?.models) ? bundle.models.length : null,
      bankDataVersion: LMFPD_DATA_PIN.dataVersion,
      bankBundleSha256,
      bankPinMatched: bankBundleSha256 === LMFPD_DATA_PIN.bundleSha256,
    };
  } catch {
    return { bankCached: false, bankBuiltAt: null, bankModelCount: null, bankDataVersion: LMFPD_DATA_PIN.dataVersion, bankBundleSha256: null, bankPinMatched: false };
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

/**
 * Download binary data (bundle.json / chunks) honoring macOS system proxies via curl or native URLSession when configured.
 */
export async function downloadBinaryWithProxy(
  url,
  timeoutMs = 30_000,
  { fetchImpl, _nativeHelperBin = undefined, _proxyState = undefined } = {}
) {
  let parsedUrl;
  try {
    parsedUrl = new URL(String(url || ''));
  } catch {
    parsedUrl = null;
  }
  if (!parsedUrl || (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:')) {
    throw new Error('unsupported url scheme');
  }
  if (typeof fetchImpl === 'function') {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  }

  const proxyState = _proxyState !== undefined ? _proxyState : await getProxyState();
  const isRemote = !isLoopbackUrl(url);
  if (isRemote && proxyState.fallbackProxyUrl && existsSync('/usr/bin/curl')) {
    const tmpDir = mkdtempSync(join(tmpdir(), 'atm-fp-curl-'));
    const cfgPath = join(tmpDir, 'curl.cfg');
    try {
      const escapedProxy = String(proxyState.fallbackProxyUrl)
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"')
        .replace(/[\r\n]/g, '');
      writeFileSync(cfgPath, `proxy = "${escapedProxy}"\n`, { mode: 0o600 });
      const args = [
        '-sS',
        '-f',
        '-L',
        '--proto',
        '=http,https',
        '--proto-redir',
        '=http,https',
        '--max-time',
        String(Math.max(5, Math.ceil(timeoutMs / 1000))),
        '--noproxy',
        buildCurlNoProxyList({ strict: false }),
        '-K',
        cfgPath,
        '--',
        url,
      ];
      const { stdout } = await execFileAsync('/usr/bin/curl', args, {
        encoding: 'buffer',
        maxBuffer: 16 * 1024 * 1024,
        timeout: timeoutMs + 3000,
      });
      return new Uint8Array(stdout);
    } catch (err) {
      throw new Error(err?.message || 'curl proxy download failed');
    } finally {
      try {
        rmSync(tmpDir, { recursive: true, force: true });
      } catch {}
    }
  }

  if (isRemote && !proxyState.fallbackProxyUrl && proxyState.hasSystemProxy) {
    const helperBin = _nativeHelperBin !== undefined ? _nativeHelperBin : resolveAppHelperBin();
    if (helperBin) {
      const nativeRes = await nativeUrlSessionFetchRaw(helperBin, url, {
        timeoutMs,
        encoding: 'base64',
        maxBytes: 10 * 1024 * 1024,
      });
      if (nativeRes.ok && typeof nativeRes.bodyBase64 === 'string') {
        return new Uint8Array(Buffer.from(nativeRes.bodyBase64, 'base64'));
      }
      if (nativeRes.status !== null) {
        throw new Error(`HTTP ${nativeRes.status}`);
      }
    }
  }

  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

/**
 * Load (and memoize) the vendored lmfpd-sdk detector using local stateDir cache.
 */
export async function loadLmfpdDetector({
  stateDir = defaultStateDir(),
  source = defaultLmfpdSources(),
  ttl = 86400,
  fetchImpl,
} = {}) {
  const cachePath = join(stateDir, lmfpdCacheFileName(source));
  const key = `${cachePath}|${JSON.stringify(source)}`;
  const now = Date.now();
  const cached = detectorMemo.get(key);
  if (cached && now - cached.loadedAtMs < ttl * 1000) {
    return cached.detector;
  }
  if (detectorInflight.has(key)) {
    return detectorInflight.get(key);
  }
  const p = loadDetector({
    source,
    cache: cachePath,
    ttl,
    downloadImpl: async (u, ms) => {
      const bytes = await downloadBinaryWithProxy(u, ms, { fetchImpl });
      const usingPin = (Array.isArray(source) ? source : [source]).includes(LMFPD_DATA_PIN.dataUrl);
      if (usingPin && String(u).endsWith('bundle.json') && sha256Hex(bytes) !== LMFPD_DATA_PIN.bundleSha256) {
        throw new Error(`pinned lmfpd bundle sha256 mismatch (expected data ${LMFPD_DATA_PIN.dataVersion})`);
      }
      return bytes;
    },
  })
    .then((detector) => {
      detectorMemo.set(key, { detector, loadedAtMs: Date.now() });
      return detector;
    })
    .finally(() => {
      detectorInflight.delete(key);
    });
  detectorInflight.set(key, p);
  return p;
}

function buildGeminiGenerateUrl(cleanBase, model) {
  const parsed = new URL(cleanBase);
  const id = String(model || '').replace(/^models\//, '');
  if (!/^[a-z0-9][a-z0-9_.-]*$/i.test(id)) {
    throw new Error('无效的 Gemini 模型名');
  }
  const path = parsed.pathname.replace(/\/+$/, '');
  const full = /^(.*\/models\/)([^/]+):(generateContent|streamGenerateContent)$/.exec(path);
  const base = path || '/v1beta';
  const modelsPrefix = full?.[1] ?? (base.endsWith('/models') ? `${base}/` : `${base}/models/`);
  parsed.pathname = `${modelsPrefix}${id}:generateContent`;
  parsed.search = '';
  return parsed.href;
}

function extractResponsesMessageText(output) {
  if (!Array.isArray(output)) return '';
  const pieces = [];
  for (const item of output) {
    if (item?.type && item.type !== 'message') continue;
    if (Array.isArray(item?.content)) {
      for (const c of item.content) {
        if (c?.type && c.type !== 'output_text' && c.type !== 'text') continue;
        if (typeof c?.text === 'string') pieces.push(c.text);
      }
    }
  }
  return pieces.join('\n').trim();
}

function extractGeminiMessageText(data) {
  const candidates = Array.isArray(data?.candidates) ? data.candidates : [];
  const candidate = candidates.find((c) => c?.index === 0) ?? candidates[0];
  const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
  return parts
    .filter((p) => p?.thought !== true && typeof p?.text === 'string')
    .map((p) => p.text)
    .join('');
}

function parseLmfpdSsePayload(textBody, protocol, wireApi) {
  const deltas = [];
  let completedText = '';
  let responseModel = null;
  let hasStreamedDelta = false;

  for (const rawLine of String(textBody || '').split(/\r?\n/)) {
    if (!rawLine.startsWith('data:')) continue;
    const payloadStr = rawLine.slice(5).trim();
    if (!payloadStr || payloadStr === '[DONE]') continue;
    let ev;
    try {
      ev = JSON.parse(payloadStr);
    } catch {
      continue;
    }
    if (ev?.error || ev?.type === 'error') {
      const msg = ev?.error?.message || ev?.message || (typeof ev?.error === 'string' ? ev.error : 'Upstream SSE error');
      throw new Error(msg);
    }
    if (protocol === 'anthropic') {
      if (ev?.type === 'message_start' && ev?.message?.model && !responseModel) {
        responseModel = ev.message.model;
      }
      if (ev?.type === 'content_block_start' && ev?.content_block?.type === 'text' && typeof ev.content_block.text === 'string') {
        deltas.push(ev.content_block.text);
      } else if (ev?.type === 'content_block_delta' && ev?.delta?.type === 'text_delta' && typeof ev.delta.text === 'string') {
        deltas.push(ev.delta.text);
      }
    } else if (protocol === 'gemini') {
      if (ev?.modelVersion && !responseModel) responseModel = ev.modelVersion;
      const chunk = extractGeminiMessageText(ev);
      if (chunk) deltas.push(chunk);
    } else {
      if (ev?.model && !responseModel) responseModel = ev.model;
      if (ev?.response?.model && !responseModel) responseModel = ev.response.model;
      if (ev?.type === 'response.output_text.delta' && typeof ev.delta === 'string') {
        hasStreamedDelta = true;
        deltas.push(ev.delta);
      } else if (typeof ev?.choices?.[0]?.delta?.content === 'string') {
        hasStreamedDelta = true;
        deltas.push(ev.choices[0].delta.content);
      } else if (ev?.type === 'response.output_text.done' && typeof ev.text === 'string' && ev.text) {
        completedText = ev.text;
      } else if (ev?.type === 'response.output_item.done' && ev?.item && !completedText && !hasStreamedDelta) {
        const piece = extractResponsesMessageText([ev.item]);
        if (piece) deltas.push(piece);
      } else if (ev?.type === 'response.completed' && ev?.response) {
        if (ev.response.model) responseModel = ev.response.model;
        const full =
          typeof ev.response.output_text === 'string' && ev.response.output_text.trim()
            ? ev.response.output_text.trim()
            : extractResponsesMessageText(ev.response.output);
        if (full) completedText = full;
      } else if (ev?.type === 'response.failed' || ev?.type === 'response.incomplete') {
        const msg = ev?.response?.error?.message || ev?.response?.incomplete_details?.reason || ev.type;
        throw new Error(String(msg));
      }
    }
  }

  const text = (completedText || deltas.join('')).trim();
  return { text, responseModel };
}

/**
 * Send one number-challenge request to OpenAI Chat / Responses / Anthropic / Gemini without temperature.
 */
async function callModelForLmfpd(
  { protocol = 'openai', baseUrl, apiKey, accessToken, accountId, authStyle = 'x-api-key', model, prompt, wireApi = 'chat', timeoutMs = 90_000 },
  fetchImpl = globalThis.fetch
) {
  const validatedUrl = validateEndpointBaseUrl(String(baseUrl || ''));
  if (!validatedUrl.ok) {
    throw new Error(validatedUrl.error);
  }
  const cleanBase = validatedUrl.url;
  const token = apiKey || accessToken || '';
  if (!cleanBase || !token) {
    throw new Error('缺少端点 Base URL 或鉴权密钥（API Key / Token）');
  }

  const effectiveProto = protocol === 'openai' && wireApi === 'responses' ? 'responses' : protocol;
  let url;
  let headers;
  let body;

  if (effectiveProto === 'anthropic') {
    url = cleanBase.endsWith('/messages')
      ? cleanBase
      : cleanBase.endsWith('/v1')
        ? `${cleanBase}/messages`
        : `${cleanBase}/v1/messages`;
    headers = {
      'Content-Type': 'application/json',
      'anthropic-version': '2023-06-01',
      ...(authStyle === 'bearer' ? { Authorization: `Bearer ${token}` } : { 'x-api-key': token }),
    };
    body = {
      model,
      max_tokens: 8192,
      messages: [{ role: 'user', content: prompt }],
    };
  } else if (effectiveProto === 'gemini') {
    url = buildGeminiGenerateUrl(cleanBase, model);
    headers = {
      'Content-Type': 'application/json',
      'x-goog-api-key': token,
    };
    body = {
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
    };
  } else if (effectiveProto === 'responses') {
    const parsedPath = new URL(cleanBase).pathname.replace(/\/+$/, '');
    url = cleanBase.endsWith('/responses')
      ? cleanBase
      : parsedPath === ''
        ? `${cleanBase}/v1/responses`
        : `${cleanBase}/responses`;
    const isCodexOauth = Boolean(accountId);
    headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      ...(isCodexOauth ? { 'User-Agent': 'codex-cli', 'ChatGPT-Account-Id': accountId } : {}),
    };
    body = {
      model,
      input: [
        {
          role: 'user',
          content: [{ type: 'input_text', text: prompt }],
        },
      ],
      store: false,
      ...(isCodexOauth
        ? { instructions: 'Follow the user instructions directly.', stream: true }
        : { stream: false }),
    };
  } else {
    url = cleanBase.endsWith('/chat/completions')
      ? cleanBase
      : cleanBase.endsWith('/v1')
        ? `${cleanBase}/chat/completions`
        : `${cleanBase}/v1/chat/completions`;
    headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    };
    body = {
      model,
      messages: [{ role: 'user', content: prompt }],
    };
  }

  const raw = await httpRequestRaw(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    timeoutMs,
    fetchImpl: fetchImpl !== globalThis.fetch ? fetchImpl : null,
  });
  if (raw.status === null) {
    const err = new Error(raw.errorMessage || 'fetch failed');
    err.latencyMs = raw.latencyMs;
    throw err;
  }

  const latencyMs = raw.latencyMs;
  const rawHeaders = raw.headers || {};
  const textBody = raw.text || '';
  let json = null;
  try {
    json = JSON.parse(textBody);
  } catch {}

  if (!raw.ok) {
    const errMsg = json?.error?.message || json?.message || json?.detail || textBody.slice(0, 180) || `HTTP ${raw.status}`;
    const err = new Error(`HTTP ${raw.status}: ${errMsg}`);
    err.status = raw.status;
    err.latencyMs = latencyMs;
    throw err;
  }

  let text = '';
  let responseModel = json?.model || json?.modelVersion || rawHeaders['openai-model'] || null;

  if (!json && /(?:^|\n)data:\s*\{/.test(textBody)) {
    const parsedSse = parseLmfpdSsePayload(textBody, effectiveProto, wireApi);
    text = parsedSse.text;
    if (!responseModel && parsedSse.responseModel) responseModel = parsedSse.responseModel;
  } else if (effectiveProto === 'anthropic') {
    if (Array.isArray(json?.content)) {
      text = json.content
        .filter((b) => b?.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('\n')
        .trim();
    }
  } else if (effectiveProto === 'gemini') {
    text = extractGeminiMessageText(json).trim();
  } else if (effectiveProto === 'responses' || Array.isArray(json?.output)) {
    if (typeof json?.output_text === 'string') {
      text = json.output_text.trim();
    } else {
      text = extractResponsesMessageText(json?.output);
    }
  } else {
    const msg = json?.choices?.[0]?.message;
    text = typeof msg?.content === 'string' ? msg.content.trim() : '';
  }

  return {
    status: raw.status,
    latencyMs,
    responseModel,
    text,
  };
}

function extractTextFromCliJsonObj(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  if (obj.is_error === true) {
    const errText =
      (typeof obj.result === 'string' && obj.result.trim()) ||
      obj.error?.message ||
      obj.message ||
      'CLI 返回错误';
    throw new Error(errText);
  }
  const joinBlocks = (blocks) =>
    blocks
      .filter((b) => (!b?.type || b.type === 'text') && typeof b?.text === 'string')
      .map((b) => b.text)
      .join('\n')
      .trim();

  let text = null;
  if (typeof obj.result === 'string') text = obj.result.trim();
  else if (typeof obj.text === 'string') text = obj.text.trim();
  else if (typeof obj.content === 'string') text = obj.content.trim();
  else if (Array.isArray(obj.content)) text = joinBlocks(obj.content);
  else if (typeof obj.message?.content === 'string') text = obj.message.content.trim();
  else if (Array.isArray(obj.message?.content)) text = joinBlocks(obj.message.content);

  if (text === null) return null;
  let responseModel = typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim() : null;
  if (!responseModel && obj.modelUsage && typeof obj.modelUsage === 'object' && !Array.isArray(obj.modelUsage)) {
    const firstKey = Object.keys(obj.modelUsage).find((k) => typeof k === 'string' && k.trim());
    if (firstKey) responseModel = firstKey.trim();
  }
  return { text, responseModel };
}

/**
 * Parse headless CLI output (JSON object, JSON array, NDJSON stream, or plain text).
 * @param {string} stdout
 */
export function parseHeadlessCliOutput(stdout) {
  const trimmed = String(stdout || '').trim();
  if (!trimmed) {
    throw new Error('CLI 返回空输出');
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      const resultItem = [...parsed].reverse().find((item) => item?.type === 'result');
      if (resultItem) {
        const extracted = extractTextFromCliJsonObj(resultItem);
        if (extracted) return extracted;
      }
      for (let i = parsed.length - 1; i >= 0; i -= 1) {
        const extracted = extractTextFromCliJsonObj(parsed[i]);
        if (extracted) return extracted;
      }
    } else {
      const extracted = extractTextFromCliJsonObj(parsed);
      if (extracted) return extracted;
    }
  } catch (err) {
    if (err instanceof Error && err.message !== 'CLI 返回空输出' && !(err instanceof SyntaxError)) {
      throw err;
    }
  }

  const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let fallbackExtracted = null;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const item = JSON.parse(lines[i]);
      const extracted = extractTextFromCliJsonObj(item);
      if (extracted) {
        if (item?.type === 'result') return extracted;
        if (!fallbackExtracted) fallbackExtracted = extracted;
      }
    } catch (err) {
      if (err instanceof Error && !(err instanceof SyntaxError)) {
        throw err;
      }
    }
  }
  if (fallbackExtracted) return fallbackExtracted;

  return { text: trimmed, responseModel: null };
}

function buildCleanCliChildEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const k of Object.keys(env)) {
    if (k.startsWith('AI_TURN_METER_') || k.startsWith('ANTIGRAVITY_')) {
      delete env[k];
    }
  }
  let hadTempCa = false;
  for (const k of TEMP_CA_ENV_VARS) {
    if (typeof env[k] === 'string' && TEMP_CA_VALUE_RE.test(env[k])) {
      delete env[k];
      hadTempCa = true;
    }
  }
  if (hadTempCa) {
    for (const k of CLI_PROXY_ENV_VARS) {
      if (typeof env[k] === 'string' && /^https?:\/\/(?:127\.0\.0\.1|localhost):/i.test(env[k].trim())) {
        delete env[k];
      }
    }
  }
  const extraDirs = [dirname(process.execPath), '/opt/homebrew/bin', '/usr/local/bin'];
  const currentPath = typeof env.PATH === 'string' ? env.PATH.split(':').filter(Boolean) : [];
  const merged = [...extraDirs, ...currentPath.filter((d) => !extraDirs.includes(d))];
  env.PATH = merged.join(':');
  return env;
}

async function callLocalCliForLmfpd({ cliPath, args, timeoutMs = 120_000, execFileFn = execFileAsync }) {
  const startedAt = Date.now();
  const env = buildCleanCliChildEnv();
  const isolatedCwd = join(defaultStateDir(), 'ai-turn-meter-fp-cwd');
  mkdirSync(isolatedCwd, { recursive: true, mode: 0o700 });
  try {
    chmodSync(isolatedCwd, 0o700);
  } catch {}
  try {
    const res = await execFileFn(cliPath, args, {
      cwd: isolatedCwd,
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      env,
      encoding: 'utf8',
    });
    const stdout = typeof res === 'string' ? res : res?.stdout || '';
    const parsed = parseHeadlessCliOutput(stdout);
    return {
      latencyMs: Date.now() - startedAt,
      responseModel: parsed.responseModel,
      text: parsed.text,
    };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    const rawOut = typeof err?.stdout === 'string' ? err.stdout.trim() : '';
    if (rawOut) {
      try {
        parseHeadlessCliOutput(rawOut);
      } catch (parsedErr) {
        const wrapped = new Error(parsedErr.message);
        wrapped.latencyMs = latencyMs;
        throw wrapped;
      }
    }
    const detail = (typeof err?.stderr === 'string' && err.stderr.trim()) || err?.message || 'CLI 执行失败';
    const wrapped = new Error(detail.slice(0, 220));
    wrapped.latencyMs = latencyMs;
    throw wrapped;
  }
}

function inferRequestedFamily(requestedModel) {
  const s = normalizeModelSlugForMatch(requestedModel);
  if (!s) return null;
  if (s.includes('claude')) return 'claude';
  if (s.includes('gemini')) return 'gemini';
  if (s.includes('grok')) return 'grok';
  if (s.includes('deepseek')) return 'deepseek';
  if (s.includes('qwen')) return 'qwen';
  if (s.includes('glm')) return 'glm';
  if (s.includes('kimi') || s.includes('moonshot')) return 'kimi';
  if (s.includes('minimax')) return 'minimax';
  if (s.includes('hunyuan') || /^hy\d/.test(s)) return 'hunyuan';
  if (s.includes('step')) return 'step';
  if (s.includes('mimo')) return 'mimo';
  if (s.includes('seed') || s.includes('doubao')) return 'seed';
  if (s.includes('muse')) return 'muse';
  if (s.includes('openpangu') || s.includes('pangu')) return 'openpangu';
  if (/(?:^|[-./])(?:gpt|o1|o3|o4|codex)(?:$|[-./])/.test(s)) return 'gpt';
  return null;
}

/**
 * Turn lmfpd-sdk Analysis + requested/response model metadata into a user-facing verdict & summary.
 */
export function evaluateLmfpdVerdict({ requestedModel, responseModel, analysis, rounds = [] }) {
  const rawResults = Array.isArray(analysis?.results) ? analysis.results : [];
  const candidates = rawResults.slice(0, 5).map((r) => ({
    model: r.model,
    displayName: r.display_name || r.model,
    family: r.family || '',
    familyName: r.family_name || r.family || '',
    score: Number(r.score),
    probability: typeof r.probability === 'number' ? Number(r.probability.toFixed(4)) : null,
  }));

  const hasDeclaredModel = Boolean(requestedModel && !UNSPECIFIED_MODEL_NAMES.has(String(requestedModel).trim().toLowerCase()));
  const responseModelMismatch = Boolean(
    hasDeclaredModel && responseModel && !modelsMatchSlug(requestedModel, responseModel)
  );
  const inReferenceBank = hasDeclaredModel
    ? rawResults.some(
        (r) => modelsMatchSlug(requestedModel, r.model) || modelsMatchSlug(requestedModel, r.display_name)
      )
    : false;

  const validRounds = rounds.filter((r) => r.ok && r.parsedCount >= (r.minimumNumbers || 80)).length;
  const totalRounds = rounds.length || 3;

  if (!analysis || analysis.decision === 'unscorable' || analysis.decision === 'not_model') {
    const summary =
      analysis?.decision === 'not_model'
        ? '回复未呈现正常模型随机分布（疑似规则序列或调用了工具）'
        : `有效样本不足（${validRounds}/${totalRounds} 轮达标），无法判定真实模型`;
    return {
      verdict: 'uncertain',
      score: null,
      summary,
      candidates,
      inReferenceBank,
      responseModelMismatch,
      prediction: analysis?.prediction || null,
      predictionName: analysis?.prediction_name || null,
      familyPrediction: analysis?.family_prediction || null,
      familyPredictionName: analysis?.family_prediction_name || null,
      probability: null,
    };
  }

  const predId = analysis.prediction || candidates[0]?.model || '';
  const predName = analysis.prediction_name || candidates[0]?.displayName || predId;
  const familyName = analysis.family_prediction_name || analysis.family_prediction || candidates[0]?.familyName || '';
  const prob = typeof analysis.probability === 'number' ? analysis.probability : null;
  const pct = prob !== null ? Math.round(prob * 100) : null;
  const pctNote = pct !== null ? `（置信度 ${pct}%）` : '';

  if (!hasDeclaredModel) {
    return {
      verdict: 'healthy',
      score: pct,
      summary: `识别为 ${predName}${pctNote}`,
      candidates,
      inReferenceBank: false,
      responseModelMismatch: false,
      prediction: predId || null,
      predictionName: predName || null,
      familyPrediction: analysis.family_prediction || null,
      familyPredictionName: familyName || null,
      probability: prob !== null ? Number(prob.toFixed(4)) : null,
    };
  }

  const exactMatch = modelsMatchSlug(requestedModel, predId) || modelsMatchSlug(requestedModel, predName);
  const reqFamily = inferRequestedFamily(requestedModel);
  const predFamily = String(analysis.family_prediction || familyName || '').toLowerCase();
  const sameFamily = Boolean(reqFamily && predFamily && (predFamily.includes(reqFamily) || reqFamily.includes(predFamily)));
  const tierMismatch = Boolean(requestedModel && predId && isLightweightModel(requestedModel) !== isLightweightModel(predId));

  const top2 = candidates[1];
  const topProb = typeof candidates[0]?.probability === 'number' ? candidates[0].probability : prob;
  const top2Prob = typeof top2?.probability === 'number' ? top2.probability : null;
  const nearMatch = Boolean(
    top2 &&
      (modelsMatchSlug(requestedModel, top2.model) || modelsMatchSlug(requestedModel, top2.displayName)) &&
      sameFamily &&
      !tierMismatch &&
      (topProb === null || top2Prob === null || topProb - top2Prob <= 0.15)
  );

  let verdict = 'warning';
  let summary = '';
  if (responseModelMismatch) {
    verdict = 'suspected_swap';
    summary = `疑似换模：请求 ${requestedModel}，服务端实际返回 ${responseModel}（指纹预测 ${predName}${pct !== null ? ` · ${pct}%` : ''}）`;
  } else if (exactMatch || nearMatch) {
    verdict = 'healthy';
    summary = `识别为 ${predName}${pctNote}，与声明模型一致`;
  } else if (!inReferenceBank && sameFamily && !tierMismatch) {
    verdict = 'healthy';
    summary = `声明模型不在参考库中，最接近同系 ${predName}${pctNote}`;
  } else if (
    (inReferenceBank && (prob === null || prob >= 0.65)) ||
    (!sameFamily && reqFamily && (prob === null || prob >= 0.6)) ||
    (sameFamily && tierMismatch && (prob === null || prob >= 0.5))
  ) {
    verdict = 'suspected_swap';
    summary = `疑似换模：声明 ${requestedModel}，指纹识别为 ${predName}${pctNote}`;
  } else {
    verdict = 'warning';
    summary = `指纹指向 ${predName}${pctNote}，与声明 ${requestedModel} 存在偏差（建议复测）`;
  }

  return {
    verdict,
    score: pct,
    summary,
    candidates,
    inReferenceBank,
    responseModelMismatch,
    prediction: predId || null,
    predictionName: predName || null,
    familyPrediction: analysis.family_prediction || null,
    familyPredictionName: familyName || null,
    probability: prob !== null ? Number(prob.toFixed(4)) : null,
  };
}

function formatCodexUnavailableSummary(cfg) {
  if (cfg.authMode === 'custom_provider_no_key') {
    return cfg.providerEnvKey
      ? `自定义 Codex 提供商 (${cfg.modelProvider}) 缺少 API Key（请设置环境变量 ${cfg.providerEnvKey}）`
      : `自定义 Codex 提供商 (${cfg.modelProvider}) 缺少 API Key，已拒绝发送官方 ChatGPT OAuth 凭证`;
  }
  return '未在 ~/.codex 找到有效登录凭证（auth.json 或 API Key）';
}

function formatClaudeUnavailableSummary(cfg) {
  if (cfg.authMode === 'custom_provider_no_key') {
    return '自定义 Claude 接口缺少 API Key（请检查 ~/.claude/settings.json）';
  }
  return '未检测到可用的 Claude API 凭证或 claude CLI';
}

function formatCodeBuddyUnavailableSummary() {
  return '未检测到 codebuddy CLI 或 ~/.codebuddy 本地配置';
}

function formatCursorCliUnavailableSummary() {
  return '未检测到 cursor-agent / agent CLI';
}

/**
 * Run a 3-request lm.ikale.io fingerprint check against Codex, Claude, CodeBuddy, Cursor CLI, or a custom endpoint.
 */
export async function runLmfpdCheck({
  targetType = 'endpoint',
  targetName,
  endpointConfig,
  codexHome,
  claudeHome,
  codebuddyHome,
  claudeCliPath,
  codebuddyCliPath,
  cursorCliPath,
  stateDir,
  detectorOverride = null,
  challengesOverride = null,
  fetchImpl = globalThis.fetch,
  execFileFn = execFileAsync,
} = {}) {
  let conn = endpointConfig;
  let name = targetName;
  let cliRunner = null;

  if (targetType === 'codex') {
    const cfg = inspectLocalCodexConfig(codexHome);
    if (!cfg.configured) {
      return {
        ok: false,
        mode: 'lmfpd',
        targetType: 'codex',
        targetName: cfg.authMode === 'custom_provider_no_key' ? `Codex (${cfg.modelProvider})` : 'Codex',
        requestedModel: endpointConfig?.model || cfg.model,
        responseModel: null,
        verdict: 'unavailable',
        score: null,
        jsDistance: null,
        summary: formatCodexUnavailableSummary(cfg),
        details: {
          authMode: cfg.authMode,
          baseUrl: cfg.baseUrl,
          ...(cfg.providerEnvKey ? { providerEnvKey: cfg.providerEnvKey } : {}),
        },
      };
    }
    conn = {
      protocol: cfg.wireApi === 'responses' ? 'responses' : 'openai',
      baseUrl: cfg.baseUrl,
      apiKey: cfg.apiKey,
      accessToken: cfg.accessToken,
      accountId: cfg.accountId,
      model: endpointConfig?.model || cfg.model,
      wireApi: cfg.wireApi,
    };
    name = name || `Codex (${cfg.modelProvider})`;
  } else if (targetType === 'claude') {
    const cfg = inspectLocalClaudeConfig(claudeHome, { cliPathOverride: claudeCliPath });
    if (!cfg.configured) {
      return {
        ok: false,
        mode: 'lmfpd',
        targetType: 'claude',
        targetName: 'Claude',
        requestedModel: endpointConfig?.model || cfg.model,
        responseModel: null,
        verdict: 'unavailable',
        score: null,
        jsDistance: null,
        summary: formatClaudeUnavailableSummary(cfg),
        details: {
          authMode: cfg.authMode,
          baseUrl: cfg.baseUrl,
        },
      };
    }
    const chosenModel = endpointConfig?.model || cfg.model;
    if (cfg.authMode === 'cli') {
      cliRunner = {
        cliPath: cfg.cliPath,
        model: chosenModel,
        buildArgs: (prompt) => [
          '-p',
          prompt,
          '--output-format',
          'json',
          '--no-session-persistence',
          '--tools',
          '',
          ...(chosenModel && !UNSPECIFIED_MODEL_NAMES.has(chosenModel.toLowerCase()) ? ['--model', chosenModel] : []),
        ],
      };
      conn = { model: chosenModel };
      name = name || 'Claude CLI';
    } else {
      conn = {
        protocol: 'anthropic',
        baseUrl: cfg.baseUrl,
        apiKey: cfg.apiKey,
        authStyle: cfg.authStyle,
        model: chosenModel,
      };
      name = name || 'Claude API';
    }
  } else if (targetType === 'codebuddy') {
    const cfg = inspectLocalCodeBuddyConfig(codebuddyHome, { cliPathOverride: codebuddyCliPath });
    if (!cfg.configured) {
      return {
        ok: false,
        mode: 'lmfpd',
        targetType: 'codebuddy',
        targetName: 'CodeBuddy',
        requestedModel: endpointConfig?.model || cfg.model,
        responseModel: null,
        verdict: 'unavailable',
        score: null,
        jsDistance: null,
        summary: formatCodeBuddyUnavailableSummary(),
        details: { authMode: cfg.authMode },
      };
    }
    const chosenModel = endpointConfig?.model || cfg.model;
    cliRunner = {
      cliPath: cfg.cliPath,
      model: chosenModel,
      buildArgs: (prompt) => [
        '-p',
        prompt,
        '--output-format',
        'json',
        '--no-session-persistence',
        '--tools',
        '',
        ...(chosenModel && !UNSPECIFIED_MODEL_NAMES.has(chosenModel.toLowerCase()) ? ['--model', chosenModel] : []),
      ],
    };
    conn = { model: chosenModel };
    name = name || 'CodeBuddy';
  } else if (targetType === 'cursor') {
    const cfg = inspectLocalCursorCliConfig({ cliPathOverride: cursorCliPath });
    if (!cfg.configured) {
      return {
        ok: false,
        mode: 'lmfpd',
        targetType: 'cursor',
        targetName: 'Cursor CLI',
        requestedModel: endpointConfig?.model || cfg.model,
        responseModel: null,
        verdict: 'unavailable',
        score: null,
        jsDistance: null,
        summary: formatCursorCliUnavailableSummary(),
        details: { authMode: cfg.authMode },
      };
    }
    const chosenModel = endpointConfig?.model || cfg.model;
    cliRunner = {
      cliPath: cfg.cliPath,
      model: chosenModel,
      buildArgs: (prompt) => [
        '-p',
        prompt,
        '--mode',
        'ask',
        '--output-format',
        'json',
        ...(chosenModel && !UNSPECIFIED_MODEL_NAMES.has(chosenModel.toLowerCase()) ? ['--model', chosenModel] : []),
      ],
    };
    conn = { model: chosenModel };
    name = name || 'Cursor CLI';
  }

  const requestedModel = conn?.model || 'unknown';
  const resolvedName = name || requestedModel || '端点';
  if (!cliRunner) {
    const urlCheck = validateEndpointBaseUrl(String(conn?.baseUrl || ''));
    const token = conn?.apiKey || conn?.accessToken || '';
    if (!urlCheck.ok || !token) {
      return {
        ok: false,
        mode: 'lmfpd',
        targetType,
        targetName: resolvedName,
        requestedModel,
        responseModel: null,
        verdict: 'error',
        score: null,
        jsDistance: null,
        summary: urlCheck.ok ? '缺少 API Key 或鉴权凭证' : urlCheck.error,
        details: { error: urlCheck.ok ? 'missing credentials' : urlCheck.error },
      };
    }
  }

  let detector = detectorOverride;
  if (!detector) {
    try {
      detector = await loadLmfpdDetector({
        stateDir,
        fetchImpl: fetchImpl !== globalThis.fetch ? fetchImpl : undefined,
      });
    } catch (err) {
      return {
        ok: false,
        mode: 'lmfpd',
        targetType,
        targetName: resolvedName,
        requestedModel,
        responseModel: null,
        verdict: 'error',
        score: null,
        jsDistance: null,
        summary: `无法加载 lm.ikale.io 参考库：${err?.message || '网络请求失败'}`,
        details: { error: err?.message || 'loadDetector failed' },
      };
    }
  }

  const challenges =
    Array.isArray(challengesOverride) && challengesOverride.length > 0
      ? challengesOverride.slice(0, 3)
      : generateChallenges(3);

  const rounds = await Promise.all(
    challenges.map(async (challenge, index) => {
      const expectedCount = Number(challenge.expected_count) || 300;
      const minimumNumbers = Math.max(80, Math.ceil(expectedCount * 0.55));
      try {
        const res = cliRunner
          ? await callLocalCliForLmfpd({
              cliPath: cliRunner.cliPath,
              args: cliRunner.buildArgs(challenge.prompt),
              timeoutMs: 120_000,
              execFileFn,
            })
          : await callModelForLmfpd(
              {
                ...conn,
                prompt: challenge.prompt,
                timeoutMs: 90_000,
              },
              fetchImpl
            );
        const numbers = parseNumbers(res.text);
        return {
          index: index + 1,
          ok: true,
          parsedCount: numbers.length,
          expectedCount,
          minimumNumbers,
          latencyMs: res.latencyMs,
          responseModel: res.responseModel,
          rawText: res.text,
          error: null,
        };
      } catch (err) {
        return {
          index: index + 1,
          ok: false,
          parsedCount: 0,
          expectedCount,
          minimumNumbers,
          latencyMs: err?.latencyMs || null,
          responseModel: null,
          rawText: '',
          error: err?.message || '请求失败',
        };
      }
    })
  );

  const succeededRounds = rounds.filter((r) => r.ok);
  if (succeededRounds.length === 0) {
    const firstErr = rounds[0]?.error || '全部 3 次请求失败';
    return {
      ok: false,
      mode: 'lmfpd',
      targetType,
      targetName: resolvedName,
      requestedModel,
      responseModel: null,
      verdict: 'error',
      score: null,
      jsDistance: null,
      summary: `3 次请求全部失败：${firstErr}`,
      details: {
        error: firstErr,
        rounds: rounds.map(({ rawText, minimumNumbers, ...rest }) => rest),
      },
    };
  }

  const responseModel = succeededRounds.find((r) => r.responseModel)?.responseModel || null;
  const latencies = succeededRounds.map((r) => r.latencyMs).filter((ms) => typeof ms === 'number' && ms >= 0);
  const avgLatencyMs =
    latencies.length > 0 ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length) : null;

  const outputs = rounds.map((r) => ({
    text: r.ok ? r.rawText : '',
    expected_count: r.expectedCount,
  }));

  let analysis;
  try {
    analysis = detector.analyze(outputs, { strict: false });
  } catch (err) {
    return {
      ok: false,
      mode: 'lmfpd',
      targetType,
      targetName: resolvedName,
      requestedModel,
      responseModel,
      verdict: 'error',
      score: null,
      jsDistance: null,
      summary: `指纹分析失败：${err?.message || '评分引擎异常'}`,
      details: {
        error: err?.message || 'analyze failed',
        avgLatencyMs,
        rounds: rounds.map(({ rawText, minimumNumbers, ...rest }) => rest),
      },
    };
  }

  const effectiveRequestedModel =
    UNSPECIFIED_MODEL_NAMES.has(String(requestedModel).trim().toLowerCase()) && responseModel
      ? responseModel
      : requestedModel;

  const evaluated = evaluateLmfpdVerdict({
    requestedModel: effectiveRequestedModel,
    responseModel,
    analysis,
    rounds,
  });

  return {
    ok: true,
    mode: 'lmfpd',
    targetType,
    targetName: resolvedName,
    requestedModel: effectiveRequestedModel,
    responseModel,
    verdict: evaluated.verdict,
    score: evaluated.score,
    jsDistance: null,
    summary: evaluated.summary,
    details: {
      prediction: evaluated.prediction,
      predictionName: evaluated.predictionName,
      familyPrediction: evaluated.familyPrediction,
      familyPredictionName: evaluated.familyPredictionName,
      probability: evaluated.probability,
      decision: analysis.decision,
      usedOutputs: analysis.used_outputs,
      inReferenceBank: evaluated.inReferenceBank,
      modelMismatch: evaluated.responseModelMismatch,
      avgLatencyMs,
      bankBuiltAt: detector.builtAt || null,
      bankModelCount: Array.isArray(analysis.results) ? analysis.results.length : null,
      ...readLmfpdCacheMeta(stateDir),
      candidates: evaluated.candidates,
      rounds: rounds.map(({ rawText, minimumNumbers, ...rest }) => rest),
    },
  };
}
