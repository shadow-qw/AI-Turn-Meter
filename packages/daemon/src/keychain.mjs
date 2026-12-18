import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { gunzipSync, gzipSync } from 'node:zlib';

export const KEYCHAIN_SERVICE = 'com.local.ai-turn-meter';
export const KEYCHAIN_REF = '__KEYCHAIN__';
export const ACCOUNT_RE = /^[a-zA-Z0-9._:@-]{1,128}$/;

const B64_PREFIX = 'atm-b64:';
const GZB64_PREFIX = 'atm-gzb64:';
const MANIFEST_PREFIX = 'atm-v2:';
const DEFAULT_MAX_LINE_BYTES = 3200;
const MAX_CHUNKS = 64;
const INTERNAL_ACCOUNT_RE = /^[a-zA-Z0-9._:@-]{1,160}$/;

function defaultRunner(args, input = undefined) {
  try {
    const stdout = execFileSync('/usr/bin/security', args, {
      input,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 4000,
    });
    return { status: 0, stdout: String(stdout || ''), stderr: '' };
  } catch (err) {
    return {
      status: typeof err?.status === 'number' ? err.status : 1,
      stdout: err?.stdout ? String(err.stdout) : '',
      stderr: err?.stderr ? String(err.stderr) : String(err?.message || ''),
    };
  }
}

function defaultAsyncRunner(args, input = undefined) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let child;
    try {
      child = spawn('/usr/bin/security', args, {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({ status: 1, stdout: '', stderr: String(err?.message || err) });
      return;
    }
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {}
      finish({ status: 1, stdout, stderr: 'timeout' });
    }, 4000);
    timer.unref?.();

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (err) => {
      finish({ status: 1, stdout, stderr: String(err?.message || err) });
    });
    child.on('close', (code) => {
      finish({ status: typeof code === 'number' ? code : 1, stdout, stderr });
    });
    try {
      if (input !== undefined) {
        child.stdin?.write(input);
      }
      child.stdin?.end();
    } catch {}
  });
}

export function isDefaultKeychainEnabled(stateDir) {
  if (process.platform !== 'darwin') return false;
  if (process.env.AI_TURN_METER_NO_KEYCHAIN === '1') return false;
  if (process.env.NODE_TEST_CONTEXT) return false;
  if (!stateDir || stateDir === ':memory:') return false;
  const tmp = tmpdir();
  if (tmp && stateDir.startsWith(tmp)) return false;
  return true;
}

function decodeBase64Strict(b64) {
  if (typeof b64 !== 'string') return null;
  if (b64.length === 0) return Buffer.alloc(0);
  if (b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  if (buf.toString('base64') !== b64) return null;
  return buf;
}

export function encodeKeychainSecret(value) {
  return `${B64_PREFIX}${Buffer.from(String(value), 'utf8').toString('base64')}`;
}

export function decodeKeychainSecret(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.replace(/[\r\n]+$/, '');
  if (!trimmed) return null;
  if (trimmed.startsWith(B64_PREFIX)) {
    const buf = decodeBase64Strict(trimmed.slice(B64_PREFIX.length));
    return buf ? buf.toString('utf8') : null;
  }
  if (trimmed.startsWith(GZB64_PREFIX)) {
    const buf = decodeBase64Strict(trimmed.slice(GZB64_PREFIX.length));
    if (!buf) return null;
    try {
      return gunzipSync(buf).toString('utf8');
    } catch {
      return null;
    }
  }
  return trimmed;
}

function parseChunkManifest(raw) {
  if (typeof raw !== 'string') return null;
  const m = raw.match(/^atm-v2:([a-f0-9]{1,32}):(\d{1,3}):(raw|gz)$/);
  if (!m) return null;
  const count = Number.parseInt(m[2], 10);
  if (!Number.isInteger(count) || count < 1 || count > MAX_CHUNKS) return null;
  return { gen: m[1], count, alg: m[3] };
}

/**
 * macOS Keychain wrapper backed by Apple-signed `/usr/bin/security` so ad-hoc
 * bundle rebuilds preserve silent access across updates.
 * Automatically compresses and chunks secrets exceeding `security -i`'s 4095-byte line limit.
 */
export function createKeychainStore({
  enabled = true,
  service = KEYCHAIN_SERVICE,
  runner = defaultRunner,
  asyncRunner = null,
  maxLineBytes = DEFAULT_MAX_LINE_BYTES,
} = {}) {
  if (typeof service !== 'string' || !service || /\s/.test(service)) {
    throw new Error(`Invalid keychain service identifier: ${String(service)}`);
  }
  const runAsync =
    typeof asyncRunner === 'function'
      ? asyncRunner
      : runner !== defaultRunner
        ? async (args, input) => runner(args, input)
        : defaultAsyncRunner;
  let availableCache = enabled ? null : false;
  const valueCache = new Map();

  function validateAccount(account) {
    if (typeof account !== 'string' || !ACCOUNT_RE.test(account)) {
      throw new Error(`Invalid keychain account identifier: ${String(account)}`);
    }
  }

  function validateInternalAccount(account) {
    if (typeof account !== 'string' || !INTERNAL_ACCOUNT_RE.test(account)) {
      throw new Error(`Invalid internal keychain account identifier: ${String(account)}`);
    }
  }

  function chunkAccount(account, gen, index) {
    return `${account}:c:${gen}:${index}`;
  }

  function buildAddCmd(acct, payload) {
    validateInternalAccount(acct);
    return `add-generic-password -U -s ${service} -a ${acct} -w ${payload}\n`;
  }

  function lineBytes(acct, payload) {
    return Buffer.byteLength(buildAddCmd(acct, payload), 'utf8');
  }

  function readRaw(acct) {
    validateInternalAccount(acct);
    try {
      const res = runner(['find-generic-password', '-s', service, '-a', acct, '-w']);
      if (res.status !== 0) return null;
      return String(res.stdout || '').replace(/[\r\n]+$/, '');
    } catch {
      return null;
    }
  }

  function writeRaw(acct, payload) {
    try {
      const res = runner(['-i'], buildAddCmd(acct, payload));
      return res.status === 0;
    } catch {
      return false;
    }
  }

  function deleteRaw(acct) {
    validateInternalAccount(acct);
    try {
      const res = runner(['delete-generic-password', '-s', service, '-a', acct]);
      return res.status === 0 || res.status === 44;
    } catch {
      return false;
    }
  }

  function deleteChunks(account, gen, count) {
    let ok = true;
    for (let i = 0; i < count; i += 1) {
      if (!deleteRaw(chunkAccount(account, gen, i))) ok = false;
    }
    return ok;
  }

  function readEntry(account) {
    const raw = readRaw(account);
    if (raw === null) {
      return { raw: null, manifest: null, value: null, managed: false };
    }
    const manifest = parseChunkManifest(raw);
    if (manifest) {
      const parts = [];
      for (let i = 0; i < manifest.count; i += 1) {
        const part = readRaw(chunkAccount(account, manifest.gen, i));
        if (!part) {
          return { raw, manifest, value: null, managed: true };
        }
        parts.push(part);
      }
      const buf = decodeBase64Strict(parts.join(''));
      if (!buf) {
        return { raw, manifest, value: null, managed: true };
      }
      try {
        const value = manifest.alg === 'gz' ? gunzipSync(buf).toString('utf8') : buf.toString('utf8');
        return { raw, manifest, value, managed: true };
      } catch {
        return { raw, manifest, value: null, managed: true };
      }
    }
    const managed = raw.startsWith(B64_PREFIX) || raw.startsWith(GZB64_PREFIX);
    return { raw, manifest: null, value: decodeKeychainSecret(raw), managed };
  }

  function rollbackMain(account, prevRaw) {
    if (prevRaw !== null && lineBytes(account, prevRaw) <= maxLineBytes) {
      writeRaw(account, prevRaw);
    } else {
      deleteRaw(account);
    }
  }

  function isAvailable() {
    if (!enabled) return false;
    if (availableCache !== null) return availableCache;
    try {
      const res = runner(['find-generic-password', '-s', service, '-a', '__probe__']);
      // Exit 0 = item exists, Exit 44 = errSecItemNotFound (keychain accessible).
      availableCache = res.status === 0 || res.status === 44;
    } catch {
      availableCache = false;
    }
    return availableCache;
  }

  function get(account) {
    validateAccount(account);
    if (!isAvailable()) return null;
    const entry = readEntry(account);
    if (entry.managed && entry.value !== null) {
      valueCache.set(account, entry.value);
    }
    return entry.value;
  }

  function del(account) {
    validateAccount(account);
    valueCache.delete(account);
    if (!isAvailable()) return false;
    const prevManifest = parseChunkManifest(readRaw(account));
    const mainOk = deleteRaw(account);
    const chunksOk = prevManifest ? deleteChunks(account, prevManifest.gen, prevManifest.count) : true;
    return mainOk && chunksOk;
  }

  function planPayload(account, strVal, prevManifest) {
    const rawBuf = Buffer.from(strVal, 'utf8');
    const rawB64 = rawBuf.toString('base64');
    const singleRaw = `${B64_PREFIX}${rawB64}`;
    if (lineBytes(account, singleRaw) <= maxLineBytes) {
      return { kind: 'single', encoded: singleRaw };
    }

    const gzB64 = gzipSync(rawBuf, { level: 6 }).toString('base64');
    const useGz = gzB64.length < rawB64.length;
    const alg = useGz ? 'gz' : 'raw';
    const payloadB64 = useGz ? gzB64 : rawB64;

    if (useGz) {
      const singleGz = `${GZB64_PREFIX}${gzB64}`;
      if (lineBytes(account, singleGz) <= maxLineBytes) {
        return { kind: 'single', encoded: singleGz };
      }
    }

    let gen = randomBytes(4).toString('hex');
    if (prevManifest && prevManifest.gen === gen) {
      gen = randomBytes(4).toString('hex');
    }
    const overhead = lineBytes(chunkAccount(account, gen, MAX_CHUNKS - 1), '');
    const maxChunkChars = maxLineBytes - overhead;
    if (maxChunkChars < 64) return { kind: 'invalid' };

    const chunks = [];
    for (let offset = 0; offset < payloadB64.length; offset += maxChunkChars) {
      chunks.push(payloadB64.slice(offset, offset + maxChunkChars));
    }
    if (chunks.length === 0 || chunks.length > MAX_CHUNKS) return { kind: 'invalid' };

    const manifestStr = `${MANIFEST_PREFIX}${gen}:${chunks.length}:${alg}`;
    if (lineBytes(account, manifestStr) > maxLineBytes) {
      return { kind: 'invalid', gen, chunksCount: chunks.length };
    }
    return { kind: 'chunked', gen, chunks, manifestStr };
  }

  function set(account, value) {
    validateAccount(account);
    if (!isAvailable()) return false;
    if (value === null || value === undefined || value === '') {
      return del(account);
    }
    const strVal = String(value);
    if (valueCache.has(account) && valueCache.get(account) === strVal) return true;
    const prev = readEntry(account);
    if (prev.managed && prev.value === strVal) {
      valueCache.set(account, strVal);
      return true;
    }

    const plan = planPayload(account, strVal, prev.manifest);
    if (plan.kind === 'invalid') {
      valueCache.delete(account);
      return false;
    }
    if (plan.kind === 'single') {
      const encoded = plan.encoded;
      if (!writeRaw(account, encoded) || readRaw(account) !== encoded || decodeKeychainSecret(encoded) !== strVal) {
        rollbackMain(account, prev.raw);
        valueCache.delete(account);
        return false;
      }
      if (prev.manifest) {
        deleteChunks(account, prev.manifest.gen, prev.manifest.count);
      }
      valueCache.set(account, strVal);
      return true;
    }

    for (let i = 0; i < plan.chunks.length; i += 1) {
      const acctI = chunkAccount(account, plan.gen, i);
      if (!writeRaw(acctI, plan.chunks[i]) || readRaw(acctI) !== plan.chunks[i]) {
        deleteChunks(account, plan.gen, i + 1);
        valueCache.delete(account);
        return false;
      }
    }

    const ok =
      writeRaw(account, plan.manifestStr) &&
      readRaw(account) === plan.manifestStr &&
      readEntry(account).value === strVal;
    if (!ok) {
      deleteChunks(account, plan.gen, plan.chunks.length);
      rollbackMain(account, prev.raw);
      valueCache.delete(account);
      return false;
    }
    if (prev.manifest && prev.manifest.gen !== plan.gen) {
      deleteChunks(account, prev.manifest.gen, prev.manifest.count);
    }
    valueCache.set(account, strVal);
    return true;
  }

  async function readRawAsync(acct) {
    validateInternalAccount(acct);
    try {
      const res = await runAsync(['find-generic-password', '-s', service, '-a', acct, '-w']);
      if (res.status !== 0) return null;
      return String(res.stdout || '').replace(/[\r\n]+$/, '');
    } catch {
      return null;
    }
  }

  async function writeRawAsync(acct, payload) {
    try {
      const res = await runAsync(['-i'], buildAddCmd(acct, payload));
      return res.status === 0;
    } catch {
      return false;
    }
  }

  async function deleteRawAsync(acct) {
    validateInternalAccount(acct);
    try {
      const res = await runAsync(['delete-generic-password', '-s', service, '-a', acct]);
      return res.status === 0 || res.status === 44;
    } catch {
      return false;
    }
  }

  async function deleteChunksAsync(account, gen, count) {
    let ok = true;
    for (let i = 0; i < count; i += 1) {
      if (!(await deleteRawAsync(chunkAccount(account, gen, i)))) ok = false;
    }
    return ok;
  }

  async function readEntryAsync(account) {
    const raw = await readRawAsync(account);
    if (raw === null) {
      return { raw: null, manifest: null, value: null, managed: false };
    }
    const manifest = parseChunkManifest(raw);
    if (manifest) {
      const parts = [];
      for (let i = 0; i < manifest.count; i += 1) {
        const part = await readRawAsync(chunkAccount(account, manifest.gen, i));
        if (!part) {
          return { raw, manifest, value: null, managed: true };
        }
        parts.push(part);
      }
      const buf = decodeBase64Strict(parts.join(''));
      if (!buf) {
        return { raw, manifest, value: null, managed: true };
      }
      try {
        const value = manifest.alg === 'gz' ? gunzipSync(buf).toString('utf8') : buf.toString('utf8');
        return { raw, manifest, value, managed: true };
      } catch {
        return { raw, manifest, value: null, managed: true };
      }
    }
    const managed = raw.startsWith(B64_PREFIX) || raw.startsWith(GZB64_PREFIX);
    return { raw, manifest: null, value: decodeKeychainSecret(raw), managed };
  }

  async function rollbackMainAsync(account, prevRaw) {
    if (prevRaw !== null && lineBytes(account, prevRaw) <= maxLineBytes) {
      await writeRawAsync(account, prevRaw);
    } else {
      await deleteRawAsync(account);
    }
  }

  async function isAvailableAsync() {
    if (!enabled) return false;
    if (availableCache !== null) return availableCache;
    try {
      const res = await runAsync(['find-generic-password', '-s', service, '-a', '__probe__']);
      availableCache = res.status === 0 || res.status === 44;
    } catch {
      availableCache = false;
    }
    return availableCache;
  }

  async function getAsync(account) {
    validateAccount(account);
    if (!(await isAvailableAsync())) return null;
    const entry = await readEntryAsync(account);
    if (entry.managed && entry.value !== null) {
      valueCache.set(account, entry.value);
    }
    return entry.value;
  }

  async function deleteAsync(account) {
    validateAccount(account);
    valueCache.delete(account);
    if (!(await isAvailableAsync())) return false;
    const prevManifest = parseChunkManifest(await readRawAsync(account));
    const mainOk = await deleteRawAsync(account);
    const chunksOk = prevManifest ? await deleteChunksAsync(account, prevManifest.gen, prevManifest.count) : true;
    return mainOk && chunksOk;
  }

  async function setAsync(account, value) {
    validateAccount(account);
    if (!(await isAvailableAsync())) return false;
    if (value === null || value === undefined || value === '') {
      return deleteAsync(account);
    }
    const strVal = String(value);
    if (valueCache.has(account) && valueCache.get(account) === strVal) return true;
    const prev = await readEntryAsync(account);
    if (prev.managed && prev.value === strVal) {
      valueCache.set(account, strVal);
      return true;
    }

    const plan = planPayload(account, strVal, prev.manifest);
    if (plan.kind === 'invalid') {
      valueCache.delete(account);
      return false;
    }
    if (plan.kind === 'single') {
      const encoded = plan.encoded;
      if (
        !(await writeRawAsync(account, encoded)) ||
        (await readRawAsync(account)) !== encoded ||
        decodeKeychainSecret(encoded) !== strVal
      ) {
        await rollbackMainAsync(account, prev.raw);
        valueCache.delete(account);
        return false;
      }
      if (prev.manifest) {
        await deleteChunksAsync(account, prev.manifest.gen, prev.manifest.count);
      }
      valueCache.set(account, strVal);
      return true;
    }

    for (let i = 0; i < plan.chunks.length; i += 1) {
      const acctI = chunkAccount(account, plan.gen, i);
      if (!(await writeRawAsync(acctI, plan.chunks[i])) || (await readRawAsync(acctI)) !== plan.chunks[i]) {
        await deleteChunksAsync(account, plan.gen, i + 1);
        valueCache.delete(account);
        return false;
      }
    }

    const ok =
      (await writeRawAsync(account, plan.manifestStr)) &&
      (await readRawAsync(account)) === plan.manifestStr &&
      (await readEntryAsync(account)).value === strVal;
    if (!ok) {
      await deleteChunksAsync(account, plan.gen, plan.chunks.length);
      await rollbackMainAsync(account, prev.raw);
      valueCache.delete(account);
      return false;
    }
    if (prev.manifest && prev.manifest.gen !== plan.gen) {
      await deleteChunksAsync(account, prev.manifest.gen, prev.manifest.count);
    }
    valueCache.set(account, strVal);
    return true;
  }

  return {
    service,
    get enabled() {
      return Boolean(enabled);
    },
    isAvailable,
    get,
    set,
    delete: del,
    isAvailableAsync,
    getAsync,
    setAsync,
    deleteAsync,
  };
}
