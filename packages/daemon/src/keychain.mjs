import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';

export const KEYCHAIN_SERVICE = 'com.local.ai-turn-meter';
export const KEYCHAIN_REF = '__KEYCHAIN__';
export const ACCOUNT_RE = /^[a-zA-Z0-9._:@-]{1,128}$/;

const B64_PREFIX = 'atm-b64:';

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

export function isDefaultKeychainEnabled(stateDir) {
  if (process.platform !== 'darwin') return false;
  if (process.env.AI_TURN_METER_NO_KEYCHAIN === '1') return false;
  if (process.env.NODE_TEST_CONTEXT) return false;
  if (!stateDir || stateDir === ':memory:') return false;
  const tmp = tmpdir();
  if (tmp && stateDir.startsWith(tmp)) return false;
  return true;
}

export function encodeKeychainSecret(value) {
  return `${B64_PREFIX}${Buffer.from(String(value), 'utf8').toString('base64')}`;
}

export function decodeKeychainSecret(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.replace(/[\r\n]+$/, '');
  if (!trimmed) return null;
  if (trimmed.startsWith(B64_PREFIX)) {
    const b64 = trimmed.slice(B64_PREFIX.length);
    try {
      return Buffer.from(b64, 'base64').toString('utf8');
    } catch {
      return null;
    }
  }
  return trimmed;
}

/**
 * macOS Keychain wrapper backed by Apple-signed `/usr/bin/security` so ad-hoc
 * bundle rebuilds preserve silent access across updates.
 */
export function createKeychainStore({
  enabled = true,
  service = KEYCHAIN_SERVICE,
  runner = defaultRunner,
} = {}) {
  let availableCache = enabled ? null : false;

  function validateAccount(account) {
    if (typeof account !== 'string' || !ACCOUNT_RE.test(account)) {
      throw new Error(`Invalid keychain account identifier: ${String(account)}`);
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
    try {
      const res = runner(['find-generic-password', '-s', service, '-a', account, '-w']);
      if (res.status !== 0) return null;
      return decodeKeychainSecret(res.stdout);
    } catch {
      return null;
    }
  }

  function del(account) {
    validateAccount(account);
    if (!isAvailable()) return false;
    try {
      const res = runner(['delete-generic-password', '-s', service, '-a', account]);
      return res.status === 0 || res.status === 44;
    } catch {
      return false;
    }
  }

  function set(account, value) {
    validateAccount(account);
    if (!isAvailable()) return false;
    if (value === null || value === undefined || value === '') {
      return del(account);
    }
    const strVal = String(value);
    const encoded = encodeKeychainSecret(strVal);
    try {
      const cmd = `add-generic-password -U -s ${service} -a ${account} -w ${encoded}\n`;
      const res = runner(['-i'], cmd);
      if (res.status !== 0) return false;
      const readBack = get(account);
      return readBack === strVal;
    } catch {
      return false;
    }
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
  };
}
