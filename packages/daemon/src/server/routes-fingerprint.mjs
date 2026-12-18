import { randomUUID } from 'node:crypto';
import {
  inspectLocalFingerprintTargetsAsync,
  readLmfpdCacheMeta,
  runLmfpdCheck,
  sanitizeEndpoint,
  validateEndpointBaseUrl,
} from '../fingerprint.mjs';
import { ACCOUNT_RE } from '../keychain.mjs';
import { FINGERPRINT_PROTOCOLS } from './config.mjs';

export function handleFingerprintRequest(req, res, url, ctx) {
  const { config, store, statusMonitor, hookStateDir, keychainStore, persistConfigAsync } = ctx;

  if (req.method === 'GET' && url.pathname === '/v1/fingerprint/overview') {
    inspectLocalFingerprintTargetsAsync({
      bypassCache: url.searchParams.get('fresh') === '1',
    })
      .then(({ codex: codexRaw, claude: claudeRaw, codebuddy: codebuddyRaw, cursor: cursorRaw }) => {
        const codex = {
          configured: codexRaw.configured,
          authMode: codexRaw.authMode,
          model: codexRaw.model,
          modelProvider: codexRaw.modelProvider,
          baseUrl: codexRaw.baseUrl,
          wireApi: codexRaw.wireApi,
          hasAccessToken: codexRaw.hasAccessToken,
          hasApiKey: codexRaw.hasApiKey,
        };
        const claude = {
          configured: claudeRaw.configured,
          authMode: claudeRaw.authMode,
          model: claudeRaw.model,
          baseUrl: claudeRaw.baseUrl,
          hasApiKey: claudeRaw.hasApiKey,
          cliPath: claudeRaw.cliPath || null,
        };
        const codebuddy = {
          configured: codebuddyRaw.configured,
          authMode: codebuddyRaw.authMode,
          model: codebuddyRaw.model,
          cliPath: codebuddyRaw.cliPath,
        };
        const cursor = {
          configured: cursorRaw.configured,
          authMode: cursorRaw.authMode,
          model: cursorRaw.model,
          cliPath: cursorRaw.cliPath,
        };
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            codex,
            claude,
            codebuddy,
            cursor,
            endpoints: (config.fingerprintEndpoints || []).map(sanitizeEndpoint),
            runs: store.listFingerprintRuns(20),
            incidents: statusMonitor.getCached(),
            engine: {
              name: 'lm.ikale.io',
              url: 'https://lm.ikale.io/',
              roundsPerCheck: 3,
              ...readLmfpdCacheMeta(hookStateDir),
            },
          })
        );
      })
      .catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: err?.message || 'failed to inspect targets' }));
        }
      });
    return true;
  }

  if (req.method === 'DELETE' && url.pathname === '/v1/fingerprint/endpoints') {
    const id = url.searchParams.get('id');
    if (!id) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'missing id' }));
      return true;
    }
    (async () => {
      const prevLen = (config.fingerprintEndpoints || []).length;
      config.fingerprintEndpoints = (config.fingerprintEndpoints || []).filter((ep) => ep.id !== id);
      if (
        config.fingerprintEndpoints.length < prevLen &&
        (typeof keychainStore.isAvailableAsync === 'function' ? await keychainStore.isAvailableAsync() : keychainStore.isAvailable())
      ) {
        if (typeof keychainStore.deleteAsync === 'function') await keychainStore.deleteAsync(`fingerprint:${id}:apiKey`);
        else keychainStore.delete(`fingerprint:${id}:apiKey`);
      }
      await persistConfigAsync();
      if (!res.headersSent) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            deleted: config.fingerprintEndpoints.length < prevLen,
            endpoints: config.fingerprintEndpoints.map(sanitizeEndpoint),
          })
        );
      }
    })().catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err?.message || 'failed to delete endpoint' }));
      }
    });
    return true;
  }

  return false;
}

export function handleFingerprintPost(req, res, url, payload, ctx) {
  const {
    config,
    store,
    hookStateDir,
    persistConfigAsync,
    fingerprintRunsInFlight,
    MAX_CONCURRENT_FINGERPRINT_RUNS,
    lmfpdDetector,
  } = ctx;

  if (url.pathname === '/v1/fingerprint/endpoints') {
    const baseUrl = typeof payload?.baseUrl === 'string' ? payload.baseUrl.trim() : '';
    const model = typeof payload?.model === 'string' ? payload.model.trim() : '';
    if (!baseUrl || !model) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: '请填写 Base URL 和模型名称' }));
      return true;
    }
    const urlCheck = validateEndpointBaseUrl(baseUrl);
    if (!urlCheck.ok) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: urlCheck.error }));
      return true;
    }
    const id =
      typeof payload?.id === 'string' && payload.id.trim()
        ? payload.id.trim()
        : `ep-${randomUUID().slice(0, 8)}`;
    if (!ACCOUNT_RE.test(id) || id.length > 96) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '端点 ID 格式无效' }));
      return true;
    }
    const existing = (config.fingerprintEndpoints || []).find((e) => e.id === id);
    const rawProto = typeof payload?.protocol === 'string' ? payload.protocol.trim().toLowerCase() : 'openai';
    const allowedProto = FINGERPRINT_PROTOCOLS.has(rawProto) ? rawProto : 'openai';
    const nextEp = {
      id,
      name:
        typeof payload?.name === 'string' && payload.name.trim()
          ? payload.name.trim()
          : model,
      protocol: allowedProto,
      baseUrl: urlCheck.url,
      model,
      apiKey:
        typeof payload?.apiKey === 'string' && payload.apiKey.trim()
          ? payload.apiKey.trim()
          : existing?.apiKey || '',
      createdAtMs: existing?.createdAtMs || Date.now(),
    };
    config.fingerprintEndpoints = [
      ...(config.fingerprintEndpoints || []).filter((e) => e.id !== id),
      nextEp,
    ];
    persistConfigAsync()
      .then(() => {
        if (!res.headersSent) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              endpoint: sanitizeEndpoint(nextEp),
              endpoints: config.fingerprintEndpoints.map(sanitizeEndpoint),
            })
          );
        }
      })
      .catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: err?.message || 'failed to save endpoint' }));
        }
      });
    return true;
  }

  if (url.pathname === '/v1/fingerprint/run') {
    const target = typeof payload?.target === 'string' && payload.target.trim() ? payload.target.trim() : 'codex';
    const modelOverride =
      typeof payload?.model === 'string' && payload.model.trim() ? payload.model.trim() : null;
    const targetKey = `${target}:${modelOverride || ''}`;
    if (fingerprintRunsInFlight.has(targetKey)) {
      res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, mode: 'lmfpd', error: '该目标正在检测中，请稍候' }));
      return true;
    }
    if (fingerprintRunsInFlight.size >= MAX_CONCURRENT_FINGERPRINT_RUNS) {
      res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, mode: 'lmfpd', error: '已有过多检测任务在运行，请稍候重试' }));
      return true;
    }
    fingerprintRunsInFlight.add(targetKey);
    const handleRun = async () => {
      let targetType = 'endpoint';
      let targetName = null;
      let endpointConfig = null;

      if (target === 'codex' || target === 'claude' || target === 'codebuddy' || target === 'cursor') {
        targetType = target;
        endpointConfig = modelOverride ? { model: modelOverride } : undefined;
      } else {
        const savedEp = (config.fingerprintEndpoints || []).find(
          (e) => e.id === target || e.id === payload?.endpointId
        );
        if (savedEp) {
          endpointConfig = modelOverride ? { ...savedEp, model: modelOverride } : savedEp;
          targetName = savedEp.name;
        } else if (payload?.endpoint && typeof payload.endpoint === 'object') {
          endpointConfig = payload.endpoint;
          targetName = payload.endpoint.name || payload.endpoint.model || '临时端点';
        } else {
          return { ok: false, mode: 'lmfpd', error: '未找到指定端点配置' };
        }
      }

      const result = await runLmfpdCheck({
        targetType,
        targetName,
        endpointConfig,
        stateDir: hookStateDir,
        detectorOverride: lmfpdDetector,
      });
      const saved = store.saveFingerprintRun(result);
      return {
        ok: result.ok,
        mode: 'lmfpd',
        run: saved,
        ...(result.ok ? {} : { error: result.summary }),
      };
    };

    handleRun()
      .then((out) => {
        if (!res.headersSent) {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(out));
        }
      })
      .catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: err?.message || '检测执行失败' }));
        }
      })
      .finally(() => {
        fingerprintRunsInFlight.delete(targetKey);
      });
    return true;
  }

  return false;
}
