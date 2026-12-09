import { parentPort, workerData } from 'node:worker_threads';
import { computeQuotaWindow, formatDurationZh } from './quota-format.mjs';

function serializeError(err) {
  return {
    message: err?.message ? String(err.message) : String(err || '插件执行失败'),
    name: err?.name ? String(err.name) : 'Error',
  };
}

function resolveFetchExport(mod) {
  const def = mod?.default && typeof mod.default === 'object' ? mod.default : mod;
  if (typeof def?.fetch === 'function') return def.fetch.bind(def);
  if (typeof mod?.fetch === 'function') return mod.fetch;
  if (typeof def?.fetchQuota === 'function') return def.fetchQuota.bind(def);
  if (typeof mod?.default === 'function') return mod.default;
  return null;
}

function inspectModule(mod) {
  const def = mod?.default && typeof mod.default === 'object' ? mod.default : mod;
  const hasFetch = Boolean(resolveFetchExport(mod));
  return {
    id: def?.id ?? mod?.id ?? null,
    name: def?.name ?? mod?.name ?? null,
    shortName: def?.shortName ?? mod?.shortName ?? null,
    icon: def?.icon ?? mod?.icon ?? null,
    accentColor: def?.accentColor ?? mod?.accentColor ?? null,
    currency: def?.currency ?? mod?.currency ?? null,
    currencySymbol: def?.currencySymbol ?? mod?.currencySymbol ?? null,
    detailUrl: def?.detailUrl ?? mod?.detailUrl ?? null,
    auth: def?.auth ?? mod?.auth ?? null,
    cacheTtlMs: def?.cacheTtlMs ?? mod?.cacheTtlMs ?? null,
    timeoutMs: def?.timeoutMs ?? mod?.timeoutMs ?? null,
    hasFetch,
  };
}

const pendingRpc = new Map();
let nextRpcId = 1;
let mod = null;
let fetchFn = null;
let importError = null;

function callMain(method, args = [], requestId = null) {
  const id = nextRpcId++;
  return new Promise((resolve, reject) => {
    pendingRpc.set(id, { resolve, reject });
    try {
      parentPort.postMessage({ type: 'rpc', id, requestId, method, args });
    } catch (err) {
      pendingRpc.delete(id);
      reject(err);
    }
  });
}

function postCommandResult(requestId, ok, valueOrError) {
  try {
    parentPort.postMessage({
      type: 'commandResult',
      requestId,
      ok,
      ...(ok ? { result: valueOrError } : { error: valueOrError }),
    });
  } catch (err) {
    if (!ok) return;
    try {
      parentPort.postMessage({ type: 'commandResult', requestId, ok: false, error: serializeError(err) });
    } catch {}
  }
}

async function handleFetch(msg) {
  if (importError) {
    const err = new Error(importError.message);
    err.name = importError.name;
    throw err;
  }
  if (!fetchFn) {
    throw new Error('插件缺少 fetch(ctx) 导出函数');
  }
  const requestId = msg.requestId;
  const helpers = {
    httpRequestJson: (...args) => callMain('helper:httpRequestJson', args, requestId),
    httpRequestRaw: (...args) => callMain('helper:httpRequestRaw', args, requestId),
    computeQuotaWindow,
    formatDurationZh,
  };
  const ctx = {
    ...(msg.ctx || {}),
    saveCredentials: (patch) => callMain('saveCredentials', [patch], requestId),
    clearCredentials: () => callMain('clearCredentials', [], requestId),
    helpers,
  };
  return fetchFn(ctx);
}

async function bootstrap() {
  try {
    mod = await import(workerData.fileUrl);
    fetchFn = resolveFetchExport(mod);
    parentPort.postMessage({ type: 'ready', ok: true });
  } catch (err) {
    importError = serializeError(err);
    parentPort.postMessage({ type: 'ready', ok: false, error: importError });
  }
}

const bootstrapPromise = bootstrap();

parentPort.on('message', async (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'rpcResult') {
    const pending = pendingRpc.get(msg.id);
    if (!pending) return;
    pendingRpc.delete(msg.id);
    if (msg.ok) {
      pending.resolve(msg.value);
    } else {
      const err = new Error(msg.error?.message || '宿主回调失败');
      err.name = msg.error?.name || 'Error';
      pending.reject(err);
    }
    return;
  }

  if (msg.type !== 'inspect' && msg.type !== 'fetch') return;
  const requestId = msg.requestId;
  try {
    await bootstrapPromise;
    if (msg.type === 'inspect') {
      if (importError) {
        const err = new Error(importError.message);
        err.name = importError.name;
        throw err;
      }
      postCommandResult(requestId, true, inspectModule(mod));
      return;
    }
    const result = await handleFetch(msg);
    postCommandResult(requestId, true, result);
  } catch (err) {
    postCommandResult(requestId, false, serializeError(err));
  }
});
