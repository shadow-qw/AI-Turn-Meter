import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isExternalProviderKey } from '../external-providers.mjs';
import { resolvePackageRoot } from '../installer.mjs';

const VALID_TEMPLATE_FILENAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}\.mjs$/;

async function handlePluginImport({ fileName, content, res, ctx }) {
  const { externalProviders, enableExternalProviders, config, store, persistConfigAsync, broadcast, currentPublicConfig } = ctx;
  try {
    const imp = await externalProviders.importPluginSource({ fileName, content });
    config.tools[imp.meta.key] = true;
    await persistConfigAsync();
    broadcast('state', { ...store.getState(20, config.tools), config: currentPublicConfig() });
    const out = enableExternalProviders
      ? await externalProviders.fetchAll({
          nowMs: Date.now(),
          enabledTools: config.tools,
          onlyKey: imp.meta.key,
        })
      : { providersDir: externalProviders.providersDir, providers: [imp.meta], cards: {} };
    if (!res.headersSent) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          ok: true,
          imported: imp.meta,
          providersDir: out.providersDir,
          providers: out.providers,
          card: out.cards?.[imp.meta.key] || null,
        })
      );
    }
  } catch (err) {
    if (!res.headersSent) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: err?.message || '导入插件失败' }));
    }
  }
}

export function handleProvidersRequest(req, res, url, ctx) {
  const { externalProviders, enableExternalProviders, config, store, persistConfigAsync, broadcast, currentPublicConfig } = ctx;

  if (req.method === 'DELETE' && url.pathname === '/v1/providers/auth') {
    const key = url.searchParams.get('key') || '';
    if (!isExternalProviderKey(key)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'invalid key' }));
      return true;
    }
    externalProviders
      .clearCredentialsAsync(key)
      .then(async (cleared) => {
        const out = enableExternalProviders
          ? await externalProviders
              .fetchAll({ nowMs: Date.now(), enabledTools: config.tools, onlyKey: key })
              .catch(() => ({ providers: [] }))
          : { providers: [] };
        broadcast('state', { ...store.getState(20, config.tools), config: currentPublicConfig() });
        if (!res.headersSent) {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, cleared, providers: out.providers || [] }));
        }
      })
      .catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: err?.message || '清除凭证失败' }));
        }
      });
    return true;
  }

  if (req.method === 'DELETE' && url.pathname === '/v1/providers') {
    const fileName = url.searchParams.get('fileName') || null;
    const key = url.searchParams.get('key') || null;
    if (!fileName && !key) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'missing fileName or key' }));
      return true;
    }
    externalProviders
      .removePlugin({ fileName, key })
      .then(async (rmRes) => {
        if (rmRes.key && Object.prototype.hasOwnProperty.call(config.tools, rmRes.key)) {
          delete config.tools[rmRes.key];
          await persistConfigAsync();
          broadcast('state', { ...store.getState(20, config.tools), config: currentPublicConfig() });
        }
        const providers = enableExternalProviders
          ? await externalProviders.listMetadata({ enabledTools: config.tools }).catch(() => [])
          : [];
        if (!res.headersSent) {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(
            JSON.stringify({
              ok: true,
              deleted: rmRes.deleted,
              fileName: rmRes.fileName,
              key: rmRes.key,
              providersDir: externalProviders.providersDir,
              providers,
            })
          );
        }
      })
      .catch((err) => {
        if (!res.headersSent) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: err?.message || '移除插件失败' }));
        }
      });
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/v1/providers') {
    const forceRefresh = url.searchParams.get('refresh') === '1';
    const run = enableExternalProviders
      ? forceRefresh
        ? externalProviders
            .fetchAll({ nowMs: Date.now(), forceRefresh: true, enabledTools: config.tools })
            .then((out) => ({ providersDir: out.providersDir, providers: out.providers, cards: out.cards }))
        : externalProviders
            .listMetadata({ enabledTools: config.tools })
            .then((providers) => ({ providersDir: externalProviders.providersDir, providers }))
      : Promise.resolve({ providersDir: externalProviders.providersDir, providers: [] });
    run
      .then((payload) => {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(payload));
      })
      .catch(() => {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'failed to inspect providers' }));
        }
      });
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/v1/providers/templates') {
    const templatesDir = join(resolvePackageRoot(), 'examples', 'providers');
    const loadTemplates = async () => {
      if (!existsSync(templatesDir)) return [];
      const files = readdirSync(templatesDir)
        .filter((fn) => VALID_TEMPLATE_FILENAME_RE.test(fn))
        .sort();
      const items = [];
      for (const fn of files) {
        try {
          const mod = await import(`${pathToFileURL(join(templatesDir, fn)).href}`);
          const def = mod?.default || mod;
          items.push({
            fileName: fn,
            id: def?.id || fn.replace(/\.mjs$/, ''),
            name: def?.name || fn,
            shortName: def?.shortName || def?.name || fn,
            description: def?.description || '',
            icon: def?.icon || 'puzzlepiece.extension',
            accentColor: def?.accentColor || '#6B7280',
            authType: def?.auth?.type || 'token',
            authHint: def?.auth?.hint || '',
          });
        } catch {}
      }
      return items;
    };
    loadTemplates()
      .then((templates) => {
        if (!res.headersSent) {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, templates }));
        }
      })
      .catch(() => {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'failed to load templates' }));
        }
      });
    return true;
  }

  return false;
}

export function handleProvidersPost(req, res, url, payload, ctx) {
  const { externalProviders, enableExternalProviders, config, store, broadcast, currentPublicConfig } = ctx;

  if (url.pathname === '/v1/providers/auth/resume') {
    const key = payload?.key;
    externalProviders
      .resumeWebSession(
        key,
        payload?.credentials,
        payload?.savedAtMs,
        () => enableExternalProviders && config.enabled !== false && config.tools[key] !== false
      )
      .catch(() => false)
      .then((ok) => {
        res.writeHead(ok ? 200 : 409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok }));
      });
    return true;
  }

  if (url.pathname === '/v1/providers/auth') {
    const key = typeof payload?.key === 'string' ? payload.key : '';
    if (!isExternalProviderKey(key)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'invalid key' }));
      return true;
    }
    externalProviders
      .setCredentialsAsync(key, payload?.credentials || {})
      .then(async () => {
        const out = enableExternalProviders
          ? await externalProviders
              .fetchAll({ nowMs: Date.now(), enabledTools: config.tools, onlyKey: key })
              .catch(() => ({ providers: [], cards: {} }))
          : { providers: [], cards: {} };
        broadcast('state', { ...store.getState(20, config.tools), config: currentPublicConfig() });
        const prov = (out.providers || []).find((p) => p.key === key) || null;
        if (!res.headersSent) {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(
            JSON.stringify({
              ok: true,
              provider: prov,
              providers: out.providers || [],
              card: out.cards?.[key] || null,
            })
          );
        }
      })
      .catch((err) => {
        if (!res.headersSent) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: err?.message || '保存凭证失败' }));
        }
      });
    return true;
  }

  if (url.pathname === '/v1/providers/import') {
    const fileName = typeof payload?.fileName === 'string' ? payload.fileName : '';
    const content = typeof payload?.content === 'string' ? payload.content : '';
    void handlePluginImport({ fileName, content, res, ctx });
    return true;
  }

  if (url.pathname === '/v1/providers/reload') {
    externalProviders.clearCaches();
    const run = enableExternalProviders
      ? externalProviders.fetchAll({
          nowMs: Date.now(),
          forceRefresh: true,
          enabledTools: config.tools,
        })
      : Promise.resolve({
          providersDir: externalProviders.providersDir,
          providers: [],
          cards: {},
        });
    run
      .then((out) => {
        if (!res.headersSent) {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(
            JSON.stringify({
              ok: true,
              providersDir: out.providersDir,
              providers: out.providers,
            })
          );
        }
      })
      .catch(() => {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'failed to reload providers' }));
        }
      });
    return true;
  }

  if (url.pathname === '/v1/providers/templates/install') {
    const fileName = typeof payload?.fileName === 'string' ? payload.fileName.trim() : '';
    if (!VALID_TEMPLATE_FILENAME_RE.test(fileName)) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '无效的模板文件名' }));
      return true;
    }
    const tplPath = join(resolvePackageRoot(), 'examples', 'providers', fileName);
    if (!existsSync(tplPath)) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '未找到指定官方模板' }));
      return true;
    }
    const content = readFileSync(tplPath, 'utf8');
    void handlePluginImport({ fileName, content, res, ctx });
    return true;
  }

  return false;
}
