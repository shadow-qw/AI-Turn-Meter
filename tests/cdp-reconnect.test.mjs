import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CDP_RUNTIME_VERSION,
  CdpInlineInjector,
  buildInjectedRuntimeSource,
} from '../packages/daemon/src/cdp-injector.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(fn, timeoutMs = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return true;
    await sleep(5);
  }
  return false;
}

function makeTurn(i = 1) {
  return {
    turnUid: `codex:s1:t${i}`,
    tool: 'codex',
    host: 'codex-desktop',
    sessionId: 's1',
    turnId: `t${i}`,
    completedAtMs: 1000 * i,
    tps: 40 + i,
    totalInputTokens: 1000 * i,
    replyPreview: `reply ${i}`,
  };
}

/**
 * In-memory stand-in for an Electron app's DevTools endpoint: targets, per-document runtime state,
 * and WebSocket sessions that receive Page events. Lets tests drop sockets, refuse connections,
 * reload documents and swap targets deterministically.
 */
class FakeCdpBrowser {
  constructor() {
    this.targets = new Map();
    this.sockets = new Set();
    this.refuseConnections = false;
    this.connectAttempts = [];
    this.evals = [];
  }

  addTarget(id, url = `app://-/index.html#${id}`) {
    this.targets.set(id, {
      id,
      type: 'page',
      url,
      webSocketDebuggerUrl: `ws://127.0.0.1:47921/devtools/page/${id}`,
      runtimeSig: null,
    });
  }

  list() {
    return [...this.targets.values()].map(({ runtimeSig, ...t }) => ({ ...t }));
  }

  socketsFor(id) {
    return [...this.sockets].filter((s) => s.target?.id === id);
  }

  /** The page reloads in place (same target id, same URL): the injected runtime is gone. */
  reload(id) {
    const t = this.targets.get(id);
    t.runtimeSig = null;
    for (const s of this.socketsFor(id)) {
      s.deliver({ method: 'Page.frameNavigated', params: { frame: { id: 'main', url: t.url } } });
    }
  }

  removeTarget(id) {
    for (const s of this.socketsFor(id)) s.serverClose();
    this.targets.delete(id);
  }

  dropAllSockets() {
    for (const s of [...this.sockets]) s.serverClose();
  }

  handle(ws, msg) {
    const t = ws.target;
    let result = {};
    if (msg.method === 'Runtime.evaluate') {
      const expr = msg.params.expression;
      if (expr.includes('__aiTurnMeterMountReport?.()')) {
        result = { result: { value: t.runtimeSig ? t.mountReport : null } };
      } else if (expr.includes('ai-turn-meter runtime missing')) {
        const want = /PushSig !== "([0-9a-f]+)"/.exec(expr)?.[1];
        this.evals.push({ id: t.id, kind: 'probe' });
        if (t.runtimeSig !== want) result = { exceptionDetails: { text: 'runtime missing' } };
      } else if (expr.includes('window.__aiTurnMeterPushSig = "')) {
        this.evals.push({ id: t.id, kind: 'push' });
        t.runtimeSig = /window\.__aiTurnMeterPushSig = "([0-9a-f]+)"/.exec(expr)[1];
      } else if (expr.includes('__aiTurnMeterVersion = 0')) {
        this.evals.push({ id: t.id, kind: 'clear' });
        t.runtimeSig = null;
      }
    }
    ws.deliver({ id: msg.id, result });
  }

  pushesFor(id) {
    return this.evals.filter((e) => e.id === id && e.kind === 'push').length;
  }

  get WebSocket() {
    const browser = this;
    return class FakeWebSocket {
      constructor(url) {
        this.url = url;
        this.readyState = 0;
        this.listeners = new Map();
        browser.connectAttempts.push({ url, atMs: Date.now() });
        setTimeout(() => {
          const target = [...browser.targets.values()].find((t) => t.webSocketDebuggerUrl === url);
          if (browser.refuseConnections || !target) {
            this.readyState = 3;
            this.emit('error', {});
            this.emit('close', {});
            return;
          }
          this.target = target;
          this.readyState = 1;
          browser.sockets.add(this);
          this.emit('open', {});
        }, 0);
      }

      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(fn);
      }

      emit(type, ev) {
        for (const fn of this.listeners.get(type) || []) fn(ev);
      }

      send(raw) {
        const msg = JSON.parse(raw);
        setTimeout(() => {
          if (this.readyState === 1) browser.handle(this, msg);
        }, 0);
      }

      deliver(obj) {
        if (this.readyState === 1) this.emit('message', { data: JSON.stringify(obj) });
      }

      close() {
        if (this.readyState === 3) return;
        this.readyState = 3;
        browser.sockets.delete(this);
        setTimeout(() => this.emit('close', {}), 0);
      }

      /** Connection dropped from the browser side (target closed, app quit, crash). */
      serverClose() {
        if (this.readyState === 3) return;
        this.readyState = 3;
        browser.sockets.delete(this);
        this.emit('close', {});
      }
    };
  }
}

function makeInjector(browser, overrides = {}) {
  const injector = new CdpInlineInjector({
    specs: [{ tool: 'codex', port: 47921 }],
    getTurnsForTool: () => [makeTurn(1)],
    pollIntervalMs: 60_000,
    reconnectBaseMs: 20,
    reconnectMaxMs: 160,
    navigationPushDelayMs: 5,
    WebSocketImpl: browser.WebSocket,
    ...overrides,
  });
  injector.findTargets = async () => browser.list();
  return injector;
}

test('cdp: live mount counts stay scoped to each page and clear when the runtime disappears', async () => {
  const browser = new FakeCdpBrowser();
  browser.addTarget('a');
  browser.addTarget('b');
  const injector = makeInjector(browser);
  try {
    injector.start();
    assert.ok(await waitUntil(() => browser.pushesFor('a') && browser.pushesFor('b')));
    const page = browser.targets.get('a');
    page.mountReport = { sessionId: 's1', replyCount: 4, mountedCount: 2 };
    assert.deepEqual(await injector.getMountReports('codex'), [page.mountReport, null]);
    page.mountReport.mountedCount = 3;
    assert.equal((await injector.getMountReports('codex'))[0].mountedCount, 3);
    page.runtimeSig = null;
    assert.deepEqual(await injector.getMountReports('codex'), [null, null]);
    assert.deepEqual(await injector.getMountReports('cursor'), []);
  } finally { injector.stop(); }
});

test('cdp: a same-URL reload re-injects via the page watcher without waiting for a new turn', async () => {
  const browser = new FakeCdpBrowser();
  browser.addTarget('win-1');
  const injector = makeInjector(browser);
  try {
    injector.start();
    assert.ok(await waitUntil(() => browser.targets.get('win-1').runtimeSig !== null), 'initial injection');
    assert.ok(await waitUntil(() => [...injector.watchers.values()].some((w) => w.open)), 'watcher attached');
    assert.equal(browser.pushesFor('win-1'), 1);

    // Polling alone would skip this target: same target id, same URL, same turns.
    browser.reload('win-1');
    assert.equal(browser.targets.get('win-1').runtimeSig, null);
    assert.ok(await waitUntil(() => browser.targets.get('win-1').runtimeSig !== null), 're-injected after reload');
    assert.equal(browser.pushesFor('win-1'), 2);

    // Unchanged state afterwards: a regular tick does not push again.
    assert.equal(await injector.pushTool(injector.specs[0]), false);
    assert.equal(browser.pushesFor('win-1'), 2);
  } finally {
    injector.stop();
  }
});

test('cdp: a dropped watcher reconnects with exponential backoff and repairs a reload it missed', async () => {
  const browser = new FakeCdpBrowser();
  browser.addTarget('win-1');
  const injector = makeInjector(browser);
  try {
    injector.start();
    assert.ok(await waitUntil(() => [...injector.watchers.values()].some((w) => w.open)));

    browser.refuseConnections = true;
    const attemptsBefore = browser.connectAttempts.length;
    browser.dropAllSockets();
    // The page reloads while nobody is listening.
    browser.targets.get('win-1').runtimeSig = null;
    await sleep(450);

    const retries = browser.connectAttempts.slice(attemptsBefore).map((a) => a.atMs);
    assert.ok(retries.length >= 3 && retries.length <= 6, `expected a handful of retries, got ${retries.length}`);
    const gaps = retries.slice(1).map((ms, i) => ms - retries[i]);
    for (let i = 1; i < gaps.length; i += 1) {
      assert.ok(gaps[i] >= Math.min(gaps[i - 1], 160) * 1.5 - 15, `backoff should grow: ${gaps.join(',')}`);
    }

    browser.refuseConnections = false;
    assert.ok(
      await waitUntil(() => browser.targets.get('win-1').runtimeSig !== null, 2000),
      'reconnected watcher invalidates and re-injects'
    );
    assert.ok([...injector.watchers.values()][0].open);
  } finally {
    injector.stop();
  }
});

test('cdp: app relaunch with new target ids replaces watchers; closed targets stop reconnecting', async () => {
  const browser = new FakeCdpBrowser();
  browser.addTarget('old-1');
  const injector = makeInjector(browser);
  try {
    injector.start();
    assert.ok(await waitUntil(() => [...injector.watchers.values()].some((w) => w.open)));

    // App quits and comes back with the debug port: same port, brand new target ids.
    browser.removeTarget('old-1');
    browser.addTarget('new-1');
    assert.equal(await injector.pushTool(injector.specs[0]), true);
    assert.deepEqual([...injector.watchers.keys()], ['codex:new-1']);
    assert.ok(!injector.lastPushedByTarget.has('codex:old-1'));
    assert.notEqual(browser.targets.get('new-1').runtimeSig, null);

    // Window closes for good: once discovery no longer lists it, its watcher stops retrying.
    browser.removeTarget('new-1');
    await injector.pushTool(injector.specs[0]);
    assert.equal(injector.watchers.size, 0);
    const attempts = browser.connectAttempts.length;
    await sleep(250);
    assert.equal(browser.connectAttempts.length, attempts, 'no reconnects for a pruned target');
  } finally {
    injector.stop();
  }
});

test('cdp: stop() closes watcher sockets and cancels pending reconnects', async () => {
  const browser = new FakeCdpBrowser();
  browser.addTarget('win-1');
  browser.addTarget('win-2');
  const injector = makeInjector(browser);
  injector.start();
  assert.ok(await waitUntil(() => [...injector.watchers.values()].filter((w) => w.open).length === 2));
  browser.refuseConnections = true;
  browser.dropAllSockets();
  injector.stop();
  const attempts = browser.connectAttempts.length;
  await sleep(150);
  assert.equal(browser.connectAttempts.length, attempts);
  assert.equal(injector.watchers.size, 0);
  assert.equal(browser.sockets.size, 0);
});

test('cdp: a navigation racing an in-flight push leaves no stale cache entry', async () => {
  const injector = new CdpInlineInjector({
    specs: [{ tool: 'codex', port: 47921 }],
    getTurnsForTool: () => [makeTurn(1)],
  });
  const target = { id: 'win-1', type: 'page', url: 'app://-/index.html', webSocketDebuggerUrl: 'ws://127.0.0.1:47921/1' };
  injector.findTargets = async () => [target];
  let evals = 0;
  let navigateDuringPush = true;
  injector.evaluateOnTarget = async () => {
    evals += 1;
    // The document we are writing into gets replaced before the response is processed.
    if (navigateDuringPush) injector.invalidateTarget('codex:win-1');
    return true;
  };
  assert.equal(await injector.pushTool(injector.specs[0]), true);
  assert.equal(injector.lastPushedByTarget.has('codex:win-1'), false);

  navigateDuringPush = false;
  assert.equal(await injector.pushTool(injector.specs[0]), true, 'next tick pushes again');
  assert.equal(evals, 2);
  assert.equal(injector.lastPushedByTarget.has('codex:win-1'), true);
  assert.equal(await injector.pushTool(injector.specs[0]), false);
});

test('cdp: desktop conversations use recorded replies from the open conversation even outside the recent list', async () => {
  const codexTurn = makeTurn(1);
  const oldAntigravityTurn = { turnUid: 'antigravity:aaaaaaaa:turn-0', sessionId: 'aaaaaaaa', tool: 'antigravity' };
  const specs = [{ tool: 'codex', port: 47921 }, { tool: 'antigravity', port: 47924 }];
  const injector = new CdpInlineInjector({
    specs,
    getTurnsForTool: () => assert.fail('recency cannot determine replies in an open conversation'),
    getTurnsByUid: (uids) => {
      assert.deepEqual(uids, [codexTurn.turnUid]);
      return [codexTurn];
    },
    getTurnsForSession: (tool, sessionId) => {
      assert.deepEqual([tool, sessionId], ['antigravity', 'aaaaaaaa']);
      return [oldAntigravityTurn];
    },
  });
  injector.findTargets = async (port) => [{
    id: 'window', url: port === 47921 ? 'app://-/index.html' : 'https://localhost/c/aaaaaaaa',
    webSocketDebuggerUrl: `ws://127.0.0.1:${port}/page/1`,
  }];
  injector.evaluateTarget = async () => ({ value: [codexTurn.turnUid, codexTurn.turnUid, 'cursor:other:turn'] });
  const payloads = [];
  injector.evaluateOnTarget = async (_url, expression) => {
    const match = expression.match(/\nwindow\.__aiTurnMeterUpdateTurns\((.*), "([^\"]+)"\);/);
    payloads.push([match[2], JSON.parse(match[1])]);
    return true;
  };
  assert.equal(await injector.pushTool(specs[0]), true);
  assert.equal(await injector.pushTool(specs[1]), true);
  assert.deepEqual(payloads, [['codex', [codexTurn]], ['antigravity', [oldAntigravityTurn]]]);
});

test('cdp: cached targets are re-verified after revalidateMs and re-injected only if the runtime vanished', async () => {
  let now = 1_000_000;
  const injector = new CdpInlineInjector({
    specs: [{ tool: 'codex', port: 47921 }],
    getTurnsForTool: () => [makeTurn(1)],
    revalidateMs: 30_000,
    nowFn: () => now,
  });
  injector.findTargets = async () => [
    { id: 'win-1', type: 'page', url: 'app://-/index.html', webSocketDebuggerUrl: 'ws://127.0.0.1:47921/1' },
  ];
  const calls = [];
  let runtimeAlive = true;
  injector.evaluateOnTarget = async (_ws, expr) => {
    const kind = expr.includes('ai-turn-meter runtime missing') ? 'probe' : 'push';
    calls.push(kind);
    return kind === 'push' ? true : runtimeAlive;
  };
  const spec = injector.specs[0];
  assert.equal(await injector.pushTool(spec), true);
  assert.equal(await injector.pushTool(spec), false);
  assert.deepEqual(calls, ['push']);

  now += 30_001;
  assert.equal(await injector.pushTool(spec), false, 'probe passes: nothing to push');
  assert.deepEqual(calls, ['push', 'probe']);
  assert.equal(await injector.pushTool(spec), false, 'freshly verified: no probe');
  assert.deepEqual(calls, ['push', 'probe']);

  now += 30_001;
  runtimeAlive = false;
  assert.equal(await injector.pushTool(spec), true, 'probe fails: runtime is re-injected');
  assert.deepEqual(calls, ['push', 'probe', 'probe', 'push']);
});

test('cdp: pushes for one tool are serialized and ticks skip a tool that is still pushing', async () => {
  const injector = new CdpInlineInjector({
    specs: [{ tool: 'codex', port: 47921 }],
    getTurnsForTool: () => [makeTurn(1)],
  });
  injector.findTargets = async () => [
    { id: 'win-1', type: 'page', url: 'app://-/a', webSocketDebuggerUrl: 'ws://127.0.0.1:47921/1' },
    { id: 'win-2', type: 'page', url: 'app://-/b', webSocketDebuggerUrl: 'ws://127.0.0.1:47921/2' },
  ];
  let inFlight = 0;
  let maxInFlight = 0;
  let evals = 0;
  injector.evaluateOnTarget = async () => {
    evals += 1;
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await sleep(15);
    inFlight -= 1;
    return true;
  };
  const spec = injector.specs[0];
  const a = injector.pushTool(spec, { force: true });
  const b = injector.pushTool(spec, { force: true });
  injector.tick();
  await Promise.all([a, b]);
  await waitUntil(() => injector.pushChains.size === 0);
  assert.equal(maxInFlight, 1);
  assert.equal(evals, 4, 'two forced pushes x two windows; the tick was skipped');
});

test('cdp: injected runtime installs before <body> exists and attaches its observer on DOMContentLoaded', () => {
  const listeners = new Map();
  const observed = [];
  const head = { children: [], appendChild(el) { this.children.push(el); } };
  const doc = {
    body: null,
    head,
    documentElement: head,
    title: '',
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: (type) => listeners.delete(type),
    getElementById: () => null,
    createElement: (tag) => ({ tagName: tag, style: {}, dataset: {}, setAttribute() {}, appendChild() {} }),
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const win = { location: { pathname: '/' }, innerWidth: 1280, innerHeight: 900, document: doc };
  win.window = win;
  class FakeMutationObserver {
    observe(node) {
      observed.push(node);
    }
    disconnect() {}
  }
  const run = () =>
    new Function('window', 'document', 'MutationObserver', 'setTimeout', 'clearTimeout', buildInjectedRuntimeSource())(
      win,
      doc,
      FakeMutationObserver,
      () => 0,
      () => {}
    );
  assert.doesNotThrow(run);
  assert.equal(win.__aiTurnMeterVersion, CDP_RUNTIME_VERSION);
  assert.equal(observed.length, 0);
  assert.equal(typeof listeners.get('DOMContentLoaded'), 'function');

  doc.body = { tagName: 'BODY' };
  listeners.get('DOMContentLoaded')();
  assert.deepEqual(observed, [doc.body]);

  // Re-evaluating the same version is a no-op (idempotent push).
  assert.doesNotThrow(run);
  assert.equal(observed.length, 1);
});

test('cdp: injection health stats distinguish success, no-op cache hits, target failure, and no targets', async () => {
  let now = 1_000_000;
  const injector = new CdpInlineInjector({
    specs: [{ tool: 'codex', port: 47921 }],
    getTurnsForTool: () => [makeTurn(1)],
    watchTargets: false,
    nowFn: () => now,
  });
  const target = { id: 'win-1', type: 'page', url: 'app://-/index.html', webSocketDebuggerUrl: 'ws://127.0.0.1:47921/1' };
  let targets = [target];
  let evalOk = true;
  injector.findTargets = async () => targets;
  injector.evaluateOnTarget = async () => evalOk;
  const spec = injector.specs[0];

  assert.equal(await injector.pushTool(spec), true);
  let stats = injector.getStats().codex;
  assert.equal(stats.pushAttempts, 1);
  assert.equal(stats.pushSuccesses, 1);
  assert.equal(stats.targetAttempts, 1);
  assert.equal(stats.targetSuccesses, 1);
  assert.equal(stats.targetFailures, 0);
  assert.equal(stats.lastTargetCount, 1);
  assert.equal(stats.injectedTargets, 1);

  assert.equal(await injector.pushTool(spec), false, 'fresh cache entry is a no-op');
  stats = injector.getStats().codex;
  assert.equal(stats.noopPushes, 1);
  assert.equal(stats.pushFailures, 0);
  assert.equal(stats.targetAttempts, 1);

  evalOk = false;
  assert.equal(await injector.pushTool(spec, { force: true }), false);
  stats = injector.getStats().codex;
  assert.equal(stats.targetAttempts, 2);
  assert.equal(stats.targetFailures, 1);
  assert.equal(stats.pushFailures, 1);
  assert.equal(stats.lastFailureAtMs, now);

  targets = [];
  assert.equal(await injector.pushTool(spec, { force: true }), false);
  stats = injector.getStats().codex;
  assert.equal(stats.emptyPushes, 1);
  assert.equal(stats.lastTargetCount, 0);
  assert.equal(stats.injectedTargets, 0);
});
