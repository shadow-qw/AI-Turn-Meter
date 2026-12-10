import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as zlib from 'node:zlib';

import {
  LMFPD_DATA_PIN,
  evaluateLmfpdVerdict,
  findLocalCliBinaryAsync,
  inspectLocalClaudeConfig,
  inspectLocalCodeBuddyConfig,
  inspectLocalFingerprintTargetsAsync,
  loadLmfpdDetector,
  modelsMatchSlug,
  parseHeadlessCliOutput,
  readLmfpdCacheMeta,
  resetLocalCliBinaryCacheForTests,
  runLmfpdCheck,
  sanitizeEndpoint,
} from '../packages/daemon/src/fingerprint.mjs';
import {
  buildBarcodeBars,
  formatReceiptMoney,
  renderReceiptAscii,
  renderReceiptSvg,
} from '../packages/daemon/src/receipt.mjs';
import { estimateTurnCost, resolveModelPricing } from '../packages/daemon/src/pricing.mjs';
import { APP_SPECS, readActivePort } from '../packages/daemon/src/apps.mjs';
import { CdpInlineInjector } from '../packages/daemon/src/cdp-injector.mjs';
import { parseCursorQuotaSummary } from '../packages/daemon/src/quota.mjs';
import { createMeterServer } from '../packages/daemon/src/server.mjs';
import { TurnStore } from '../packages/daemon/src/store.mjs';
import { loadDetector } from '../packages/daemon/src/vendor/lmfpd-sdk.mjs';

function createMockLmfpdDetector({
  decision = 'scored',
  prediction = 'claude-opus-4.6',
  predictionName = 'claude-opus-4.6',
  familyPrediction = 'claude',
  familyPredictionName = 'Claude',
  probability = 0.94,
  results = null,
} = {}) {
  return {
    builtAt: '2026-12-05T11:16:10.742Z',
    analyze(outputs) {
      const usedOutputs = outputs.filter((o) => o.text && o.text.trim().length > 0).length;
      const defaultResults = results || [
        {
          model: prediction,
          display_name: predictionName,
          family: familyPrediction,
          family_name: familyPredictionName,
          score: 0.91,
          probability,
        },
        {
          model: 'claude-sonnet-4.6',
          display_name: 'claude-sonnet-4.6',
          family: 'claude',
          family_name: 'Claude',
          score: 0.55,
          probability: 0.06,
        },
      ];
      return {
        decision,
        prediction,
        prediction_name: predictionName,
        family_prediction: familyPrediction,
        family_prediction_name: familyPredictionName,
        results: defaultResults,
        ranking_score: 0.91,
        probability: decision === 'scored' ? probability : null,
        used_outputs: usedOutputs,
      };
    },
  };
}

function makeThreeHundredNumbersText(count = 310) {
  return Array.from({ length: count }, (_, i) => ((i * 37 + 13) % 355) + 1).join(', ');
}

test('runLmfpdCheck sends exactly 3 requests without temperature across OpenAI, Responses, Anthropic, and Gemini', async () => {
  const protocols = [
    {
      protocol: 'openai',
      baseUrl: 'https://api.example.com/v1',
      model: 'claude-opus-4-6',
      expectedUrl: 'https://api.example.com/v1/chat/completions',
      buildResp: () => ({
        model: 'claude-opus-4-6',
        choices: [{ message: { content: makeThreeHundredNumbersText(310) } }],
      }),
    },
    {
      protocol: 'responses',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-5.4',
      expectedUrl: 'https://api.openai.com/v1/responses',
      buildResp: () => ({
        model: 'gpt-5.4',
        output_text: makeThreeHundredNumbersText(310),
      }),
    },
    {
      protocol: 'anthropic',
      baseUrl: 'https://relay.example.com',
      model: 'claude-opus-4-6',
      expectedUrl: 'https://relay.example.com/v1/messages',
      buildResp: () => ({
        model: 'claude-opus-4-6',
        content: [{ type: 'text', text: makeThreeHundredNumbersText(310) }],
      }),
    },
    {
      protocol: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com',
      model: 'gemini-3.1-pro-preview',
      expectedUrl: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-pro-preview:generateContent',
      buildResp: () => ({
        modelVersion: 'gemini-3.1-pro-preview',
        candidates: [{ index: 0, content: { parts: [{ text: makeThreeHundredNumbersText(310) }] } }],
      }),
    },
  ];

  for (const spec of protocols) {
    const calls = [];
    const detector = createMockLmfpdDetector({
      prediction: spec.model.replace(/(\d)-(\d)/g, '$1.$2'),
      predictionName: spec.model.replace(/(\d)-(\d)/g, '$1.$2'),
      familyPrediction: spec.protocol === 'gemini' ? 'gemini' : spec.model.startsWith('gpt') ? 'gpt' : 'claude',
      familyPredictionName: spec.protocol === 'gemini' ? 'Gemini' : spec.model.startsWith('gpt') ? 'GPT' : 'Claude',
    });

    const res = await runLmfpdCheck({
      targetType: 'endpoint',
      targetName: `Test ${spec.protocol}`,
      endpointConfig: {
        protocol: spec.protocol,
        baseUrl: spec.baseUrl,
        apiKey: 'sk-test-secret-1234',
        model: spec.model,
      },
      detectorOverride: detector,
      fetchImpl: async (url, init) => {
        const body = JSON.parse(init.body);
        calls.push({ url, headers: init.headers, body });
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          text: async () => JSON.stringify(spec.buildResp()),
        };
      },
    });

    assert.equal(calls.length, 3, `${spec.protocol} must send exactly 3 requests`);
    for (const c of calls) {
      assert.equal(c.url, spec.expectedUrl);
      assert.equal('temperature' in c.body, false, `${spec.protocol} must not send temperature`);
    }
    assert.equal(res.ok, true);
    assert.equal(res.mode, 'lmfpd');
    assert.equal(res.verdict, 'healthy');
    assert.equal(res.score, 94);
    assert.equal(res.details.rounds.length, 3);
    assert.equal(res.details.rounds.every((r) => r.ok && r.parsedCount >= 300), true);
  }
});

test('evaluateLmfpdVerdict classifies consistent, out-of-bank, suspected_swap, warning, and uncertain cleanly', () => {
  const baseResults = [
    { model: 'claude-opus-4.6', display_name: 'claude-opus-4.6', family: 'claude', family_name: 'Claude', score: 0.92, probability: 0.91 },
    { model: 'claude-haiku-4.5', display_name: 'claude-haiku-4.5', family: 'claude', family_name: 'Claude', score: 0.4, probability: 0.09 },
  ];

  const matched = evaluateLmfpdVerdict({
    requestedModel: 'claude-opus-4-6',
    responseModel: 'claude-opus-4-6-20260101',
    analysis: {
      decision: 'scored',
      prediction: 'claude-opus-4.6',
      prediction_name: 'claude-opus-4.6',
      family_prediction: 'claude',
      family_prediction_name: 'Claude',
      probability: 0.91,
      used_outputs: 3,
      results: baseResults,
    },
    rounds: [{ ok: true, parsedCount: 300 }, { ok: true, parsedCount: 300 }, { ok: true, parsedCount: 300 }],
  });
  assert.equal(matched.verdict, 'healthy');
  assert.equal(matched.score, 91);

  const outOfBankSameFamily = evaluateLmfpdVerdict({
    requestedModel: 'claude-opus-9.9',
    responseModel: 'claude-opus-9.9',
    analysis: {
      decision: 'scored',
      prediction: 'claude-opus-4.6',
      prediction_name: 'claude-opus-4.6',
      family_prediction: 'claude',
      family_prediction_name: 'Claude',
      probability: 0.88,
      used_outputs: 3,
      results: baseResults,
    },
    rounds: [{ ok: true, parsedCount: 300 }, { ok: true, parsedCount: 300 }, { ok: true, parsedCount: 300 }],
  });
  assert.equal(outOfBankSameFamily.verdict, 'healthy');
  assert.match(outOfBankSameFamily.summary, /不在参考库/);

  const swappedByFingerprint = evaluateLmfpdVerdict({
    requestedModel: 'claude-opus-4-6',
    responseModel: 'claude-opus-4-6',
    analysis: {
      decision: 'scored',
      prediction: 'claude-haiku-4.5',
      prediction_name: 'claude-haiku-4.5',
      family_prediction: 'claude',
      family_prediction_name: 'Claude',
      probability: 0.89,
      used_outputs: 3,
      results: [
        { model: 'claude-haiku-4.5', display_name: 'claude-haiku-4.5', family: 'claude', family_name: 'Claude', score: 0.9, probability: 0.89 },
        { model: 'claude-opus-4.6', display_name: 'claude-opus-4.6', family: 'claude', family_name: 'Claude', score: 0.3, probability: 0.11 },
      ],
    },
    rounds: [{ ok: true, parsedCount: 300 }, { ok: true, parsedCount: 300 }, { ok: true, parsedCount: 300 }],
  });
  assert.equal(swappedByFingerprint.verdict, 'suspected_swap');

  const swappedByHeader = evaluateLmfpdVerdict({
    requestedModel: 'claude-opus-4-6',
    responseModel: 'gpt-4o-mini',
    analysis: {
      decision: 'scored',
      prediction: 'claude-opus-4.6',
      prediction_name: 'claude-opus-4.6',
      family_prediction: 'claude',
      family_prediction_name: 'Claude',
      probability: 0.9,
      used_outputs: 3,
      results: baseResults,
    },
    rounds: [{ ok: true, parsedCount: 300 }, { ok: true, parsedCount: 300 }, { ok: true, parsedCount: 300 }],
  });
  assert.equal(swappedByHeader.verdict, 'suspected_swap');

  const uncertain = evaluateLmfpdVerdict({
    requestedModel: 'claude-opus-4-6',
    responseModel: null,
    analysis: {
      decision: 'unscorable',
      prediction: '',
      prediction_name: '',
      family_prediction: '',
      family_prediction_name: '',
      probability: null,
      used_outputs: 0,
      results: [],
    },
    rounds: [{ ok: true, parsedCount: 12 }, { ok: true, parsedCount: 8 }, { ok: false, parsedCount: 0 }],
  });
  assert.equal(uncertain.verdict, 'uncertain');
  assert.equal(uncertain.score, null);
});

test('inspectLocalClaudeConfig, sanitizeEndpoint, and readLmfpdCacheMeta isolate credentials and normalize protocols', () => {
  const tmpClaude = mkdtempSync(join(tmpdir(), 'atm-claude-cfg-'));
  const prevEnv = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'sk-ambient-should-not-leak';
  try {
    writeFileSync(
      join(tmpClaude, 'settings.json'),
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: 'https://relay.claude.example/v1',
          ANTHROPIC_MODEL: 'claude-opus-4-6',
        },
      })
    );
    const noKey = inspectLocalClaudeConfig(tmpClaude);
    assert.equal(noKey.configured, false);
    assert.equal(noKey.authMode, 'custom_provider_no_key');
    assert.equal(noKey.apiKey, null);

    writeFileSync(
      join(tmpClaude, 'settings.json'),
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: 'https://relay.claude.example/v1',
          ANTHROPIC_AUTH_TOKEN: 'sk-relay-bearer-123',
          ANTHROPIC_MODEL: 'claude-opus-4-6',
        },
      })
    );
    const withBearer = inspectLocalClaudeConfig(tmpClaude);
    assert.equal(withBearer.configured, true);
    assert.equal(withBearer.authStyle, 'bearer');
    assert.equal(withBearer.apiKey, 'sk-relay-bearer-123');

    for (const p of ['openai', 'responses', 'anthropic', 'gemini']) {
      const san = sanitizeEndpoint({
        id: 'e1',
        name: 'Ep',
        protocol: p,
        baseUrl: 'https://api.example.com/v1',
        model: 'm1',
        apiKey: 'sk-secret-abcdef1234',
      });
      assert.equal(san.protocol, p);
      assert.equal(san.apiKeyPreview, 'sk-s...1234');
      assert.equal('apiKey' in san, false);
    }

    const meta = readLmfpdCacheMeta(tmpClaude);
    assert.deepEqual(meta, {
      bankCached: false,
      bankBuiltAt: null,
      bankModelCount: null,
      bankDataVersion: LMFPD_DATA_PIN.dataVersion,
      bankBundleSha256: null,
      bankPinMatched: false,
    });
  } finally {
    if (prevEnv === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevEnv;
    rmSync(tmpClaude, { recursive: true, force: true });
  }
});

test('Daily thermal receipt aggregates items, currency conversion (1:7 & custom), ASCII & SVG exports', () => {
  const store = new TurnStore(':memory:');
  try {
    const dayTs = new Date(2026, 10, 19, 14, 30, 0).getTime();
    store.upsertTurn({
      turnUid: 'codex:s1:r1',
      tool: 'codex',
      sessionId: 's1',
      turnId: 'r1',
      model: 'gpt-6.2-sol',
      workspacePath: '/Users/dev/secret-repo',
      completedAtMs: dayTs,
      totalInputTokens: 100_000,
      uncachedInputTokens: 10_000,
      cacheReadTokens: 90_000,
      outputTokens: 5_000,
      tps: 92,
      tpsMethod: 'streaming_decode',
    });
    store.upsertTurn({
      turnUid: 'antigravity:s2:r2',
      tool: 'antigravity',
      sessionId: 's2',
      turnId: 'r2',
      model: 'claude-sonnet-4-5',
      workspacePath: '/Users/dev/secret-repo',
      completedAtMs: dayTs + 3600_000,
      totalInputTokens: 50_000,
      uncachedInputTokens: 10_000,
      cacheReadTokens: 40_000,
      outputTokens: 2_000,
      tps: 75,
      tpsMethod: 'streaming_decode',
    });

    const receipt = store.getReceiptData({ date: '2026-11-19', scope: 'day', groupBy: 'model', nowMs: dayTs + 7200_000 });
    assert.equal(receipt.date, '2026-11-19');
    assert.equal(receipt.receiptNo, 'ATM-20261119-002');
    assert.equal(receipt.items.length, 2);
    assert.equal(receipt.agentBreakdown.length, 2);
    assert.equal(receipt.streakDays, 1);
    assert.equal(receipt.vsDailyAvgRatio, 1);
    assert.ok(receipt.totals.estimatedCostUsd > 0);
    assert.ok(receipt.totals.cacheSavingsUsd > 0);
    assert.ok(receipt.totals.grossCostUsd > receipt.totals.estimatedCostUsd);
    assert.equal(receipt.highlights.topProject.name, 'secret-repo');

    assert.equal(formatReceiptMoney(1.0, { currency: 'both', usdToCny: 7 }), '$1.00 (¥7.00)');
    assert.equal(formatReceiptMoney(1.0, { currency: 'cny', usdToCny: 7.25 }), '¥7.25');
    assert.equal(formatReceiptMoney(1.0, { currency: 'usd', usdToCny: 7 }), '$1.00');
    assert.equal(buildBarcodeBars(receipt.barcodeSeed, 20).length, 20);

    const ascii = renderReceiptAscii(receipt, { currency: 'both', usdToCny: 7, hideProjects: true });
    assert.ok(ascii.includes('每日 AI 账单'));
    assert.ok(ascii.includes('ATM-20261119-002'));
    assert.ok(ascii.includes('1 USD = 7 CNY'));
    assert.ok(!ascii.includes('secret-repo'), 'hideProjects should strip project name');

    const svg = renderReceiptSvg(receipt, { theme: 'dark', currency: 'both', usdToCny: 7.2, hideProjects: false });
    assert.ok(svg.startsWith('<svg '));
    assert.ok(svg.includes('每日 AI 账单'));
    assert.ok(svg.includes('AI Turn Meter'));
    assert.ok(svg.includes('ATM-20261119-002'));
    assert.ok(svg.includes('1:7.2'));

    const tokenAscii = renderReceiptAscii(receipt, { metric: 'tokens' });
    assert.ok(tokenAscii.includes('TOKEN 总量'));
    assert.ok(tokenAscii.includes('按本地采集统计 · 非 API 计费'));
    assert.ok(!tokenAscii.includes('API 总费用'));
    assert.ok(!tokenAscii.includes('未定价'), 'token mode should still show usage for unpriced rows');

    const tokenSvg = renderReceiptSvg(receipt, { metric: 'tokens' });
    assert.ok(tokenSvg.includes('TOKEN 总量'));
    assert.ok(tokenSvg.includes('按本地采集统计 · 非 API 计费'));
    assert.ok(!tokenSvg.includes('API 总费用'));
  } finally {
    store.close();
  }
});

test('Pricing resolves gemini-4-neon, inverted Claude names, parenthetical context suffixes, and DeepSeek/GLM variants', () => {
  for (const name of [
    'gemini-4-neon',
    'gemini-4-neon-high',
    'Claude-Opus-4.6 (1M context)',
    'Claude-Opus-4.8 (1M context)',
    'Claude-4.5-Opus',
    'Claude-4.0-Sonnet',
    'DeepSeek V4 Pro 1M',
    'GLM-5.2',
    'cursor-grok-4.6-xhigh-fast',
  ]) {
    assert.ok(resolveModelPricing(name), `expected pricing for ${name}`);
  }

  const est = estimateTurnCost({
    model: 'gemini-4-neon',
    totalInputTokens: 4_876_869,
    uncachedInputTokens: 336_320,
    cacheReadTokens: 4_540_549,
    cacheWriteTokens: 0,
    outputTokens: 89_823,
    callCount: 38,
  });
  assert.equal(est.priced, true);
  assert.ok(est.costUsd > 2 && est.costUsd < 4);
  assert.ok(est.savingsUsd > 7);
});

test('Antigravity CDP port resolution prefers DevToolsActivePort and falls back to static port 47924', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'atm-agy-port-'));
  try {
    const injector = new CdpInlineInjector({ getTurnsForTool: () => [] });
    const missingPortFile = join(tmpDir, 'DevToolsActivePort');
    // Fallback to static port when DevToolsActivePort is absent
    assert.equal(
      injector.resolvePort({ tool: 'antigravity', portFile: missingPortFile, port: 47924 }),
      47924
    );
    assert.equal(
      readActivePort({ ...APP_SPECS.antigravity, portFile: missingPortFile, port: 47924 }, tmpDir, new Set([47924])),
      47924
    );
    assert.equal(
      readActivePort({ ...APP_SPECS.antigravity, portFile: missingPortFile, port: 47924 }, tmpDir, new Set()),
      null
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('parseCursorQuotaSummary appends standalone Grok Bot weekly quota alongside dual-pool plans', () => {
  const nowMs = Date.parse('2026-11-19T07:24:00.000Z');
  const parsed = parseCursorQuotaSummary(
    {
      billingCycleStart: '2026-10-30T16:06:35.000Z',
      billingCycleEnd: '2026-11-30T16:06:35.000Z',
      membershipType: 'enterprise',
      individualUsage: {
        plan: {
          autoPercentUsed: 32.68,
          apiPercentUsed: 100,
        },
        onDemand: {
          enabled: true,
          used: 14247,
          limit: 33300,
        },
      },
    },
    {
      nowMs,
      sandUsage: {
        currentPeriodStart: '2026-11-18T02:44:41.695Z',
        nextResetTimestampUtc: '2026-11-25T02:44:41.695Z',
        usagePercent: 0.56769,
        hasAvailableUsage: true,
        hasNonZeroIncludedLimit: true,
        grokPlanLabel: 'Grok Bot Plan',
        isTeamSeat: true,
      },
    }
  );

  assert.equal(parsed.quotaWindows.length, 3);
  assert.equal(parsed.quotaWindows[0].id, 'cursor-auto');
  assert.equal(parsed.quotaWindows[1].id, 'cursor-api');
  assert.equal(parsed.quotaWindows[2].id, 'cursor-grok-bot');
  assert.equal(parsed.quotaWindows[2].title, 'Grok Bot');
  assert.equal(Math.round(parsed.quotaWindows[2].remainingPct), 99);
  assert.ok(parsed.quotaWindows[2].resetText.includes('天'));
});

test('HTTP server exposes /v1/receipt (json/ascii/svg) and /v1/fingerprint/* CRUD & run endpoints', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'atm-fp-test-'));
  const dbPath = join(tmpDir, 'meter.db');
  const meter = createMeterServer({ requireAuthToken: false,
    port: 0,
    dbPath,
    stateDir: tmpDir,
    enableWatchers: false,
    enableCdp: false,
    enableAntigravityRpc: false,
    enableQuotaProbe: false,
  });

  try {
    const addr = await meter.start();
    const base = `http://127.0.0.1:${addr.port}`;

    meter.store.upsertTurn({
      turnUid: 'cursor:s1:t1',
      tool: 'cursor',
      sessionId: 's1',
      turnId: 't1',
      model: 'claude-sonnet-4-5',
      completedAtMs: Date.now(),
      totalInputTokens: 30_000,
      cacheReadTokens: 25_000,
      outputTokens: 1_500,
      tps: 88,
      tpsMethod: 'e2e_turn',
      replyPreview: '{"q1":"3,1","q2":8,"q3":4,"q4":2,"q5":"R,Q,P,S"}',
    });

    // Receipt JSON + SVG + ASCII
    const recJson = await (await fetch(`${base}/v1/receipt?scope=day&groupBy=model`)).json();
    assert.equal(recJson.totals.turnCount, 1);
    const recSvg = await (await fetch(`${base}/v1/receipt?format=svg&theme=paper&rate=7`)).text();
    assert.ok(recSvg.includes('<svg '));
    const recAscii = await (await fetch(`${base}/v1/receipt?format=ascii&currency=both&rate=7`)).text();
    assert.ok(recAscii.includes('DAILY RECEIPT'));
    const recTokenAscii = await (await fetch(`${base}/v1/receipt?format=ascii&metric=tokens`)).text();
    assert.ok(recTokenAscii.includes('TOKEN 总量'));
    assert.ok(!recTokenAscii.includes('API 总费用'));
    const recTokenSvg = await (await fetch(`${base}/v1/receipt?format=svg&metric=tokens`)).text();
    assert.ok(recTokenSvg.includes('TOKEN 总量'));

    const authHeaders = { 'Content-Type': 'application/json', 'x-atm-token': meter.authToken };

    // Fingerprint endpoint add -> overview -> delete
    const addRes = await (
      await fetch(`${base}/v1/fingerprint/endpoints`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          name: 'My Relay',
          protocol: 'anthropic',
          baseUrl: 'https://relay.test/v1',
          model: 'claude-opus-4-6',
          apiKey: 'sk-ant-secret-987654',
        }),
      })
    ).json();
    assert.equal(addRes.ok, true);
    assert.equal(addRes.endpoint.apiKeyPreview, 'sk-a...7654');

    const overview = await (await fetch(`${base}/v1/fingerprint/overview`, { headers: { 'x-atm-token': meter.authToken } })).json();
    assert.equal(overview.endpoints.length, 1);
    assert.equal(overview.engine.name, 'lm.ikale.io');
    assert.equal(overview.engine.roundsPerCheck, 3);
    assert.equal('passive' in overview, false);
    assert.equal('baselines' in overview, false);
    assert.equal('manualProbe' in overview, false);

    // Run check against missing target returns error cleanly
    const missingRun = await (
      await fetch(`${base}/v1/fingerprint/run`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ target: 'ep-nonexistent' }),
      })
    ).json();
    assert.equal(missingRun.ok, false);
    assert.match(missingRun.error, /未找到/);

    // Delete endpoint
    const delRes = await (
      await fetch(`${base}/v1/fingerprint/endpoints?id=${encodeURIComponent(addRes.endpoint.id)}`, {
        method: 'DELETE',
        headers: { 'x-atm-token': meter.authToken },
      })
    ).json();
    assert.equal(delRes.ok, true);
    assert.equal(delRes.deleted, true);
    assert.equal(delRes.endpoints.length, 0);
  } finally {
    await meter.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('getReceiptData sanitizes blank tool/model fields and rounds integer token counts', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'atm-receipt-sanitize-'));
  const dbPath = join(tmpDir, 'meter.db');
  const store = new TurnStore(dbPath);
  try {
    const ts = new Date(2026, 10, 19, 14, 0, 0).getTime();
    store.db
      .prepare(
        `INSERT INTO turns (
          turn_uid, tool, host, session_id, turn_id, model, workspace_path,
          total_input_tokens, uncached_input_tokens, cache_read_tokens, cache_write_tokens,
          output_tokens, thinking_tokens, call_count, completed_at_ms, tps_method
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run('dirty:1', '', 'local', 's1', 't1', '', null, 1234.6, 234.4, 1000.2, 0, 56.7, 0, 1.5, ts, 'none');

    const receipt = store.getReceiptData({ date: '2026-11-19', scope: 'day', nowMs: ts + 60_000 });
    assert.equal(receipt.totals.turnCount, 1);
    assert.equal(Number.isInteger(receipt.totals.totalInputTokens), true);
    assert.equal(Number.isInteger(receipt.totals.outputTokens), true);
    assert.equal(Number.isInteger(receipt.totals.callCount), true);
    assert.equal(receipt.agentBreakdown.length, 1);
    assert.equal(receipt.agentBreakdown[0].tool, 'unknown');
    assert.equal(receipt.agentBreakdown[0].label, 'UNKNOWN');
    assert.equal(receipt.agentBreakdown[0].models[0].model, 'unknown');
  } finally {
    store.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('getRecentTurns(excludeHosts) & CdpInlineInjector prevent cursor-cloud billing events from crowding out cursor-ide turns', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'atm-cursor-cloud-iso-'));
  const dbPath = join(tmpDir, 'meter.db');
  const store = new TurnStore(dbPath);
  try {
    const baseMs = Date.UTC(2026, 10, 19, 8, 0, 0);
    store.upsertTurn({
      turnUid: 'cursor:local-conv:turn-1',
      tool: 'cursor',
      host: 'cursor-ide',
      sessionId: 'local-conv',
      turnId: 'turn-1',
      model: 'gemini-4-neon',
      completedAtMs: baseMs,
      totalInputTokens: 500_000,
      cacheReadTokens: 450_000,
      outputTokens: 2100,
      modelActiveMs: 30_000,
      tpsMethod: 'e2e_minus_tools',
      replyPreview: '本地真实对话回复预览',
    });

    // Flood with 70 newer cursor-cloud billing calls (e.g. grok-bot-default output=4, tps=null)
    for (let i = 1; i <= 70; i += 1) {
      store.upsertTurn({
        turnUid: `cursor:api:cloud-${i}`,
        tool: 'cursor',
        host: 'cursor-cloud',
        sessionId: 'cloud-grok-session',
        turnId: `cloud-${i}`,
        model: 'grok-bot-default',
        completedAtMs: baseMs + i * 5000,
        totalInputTokens: 135_800,
        cacheReadTokens: 134_500,
        outputTokens: 4,
        tpsMethod: 'unavailable',
      });
    }

    const unfiltered = store.getRecentTurns(60, 'cursor', { includeAutomation: true });
    assert.equal(unfiltered.every((t) => t.host === 'cursor-cloud'), true);

    // grok-bot automation turns are hidden by default even without host exclusion
    const defaultFiltered = store.getRecentTurns(60, 'cursor');
    assert.equal(defaultFiltered.length, 1);
    assert.equal(defaultFiltered[0].host, 'cursor-ide');

    const ideOnly = store.getRecentTurns(60, 'cursor', { excludeHosts: ['cursor-cloud'] });
    assert.equal(ideOnly.length, 1);
    assert.equal(ideOnly[0].turnUid, 'cursor:local-conv:turn-1');
    assert.equal(ideOnly[0].host, 'cursor-ide');
    assert.equal(ideOnly[0].outputTokens, 2100);
    assert.ok(ideOnly[0].tps > 0);

    // Verify CdpInlineInjector ignores cursor-cloud even if passed directly
    let evaluated = false;
    const injector = new CdpInlineInjector({
      getTurnsForTool: () => unfiltered,
    });
    injector.resolvePort = () => 47922;
    injector.findTargets = async () => [{ id: 't1', webSocketDebuggerUrl: 'ws://127.0.0.1/t1' }];
    injector.evaluateOnTarget = async () => {
      evaluated = true;
      return true;
    };
    const pushed = await injector.pushTool({ tool: 'cursor', port: 47922 }, { force: true });
    assert.equal(pushed, false);
    assert.equal(evaluated, false);
  } finally {
    store.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Server /v1/fingerprint/run executes 3-round lmfpd check with injected detector and returns error shape when all 3 requests fail', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'atm-fp-new-'));
  let meter = null;
  let serverCalls = 0;
  const mockUpstream = (await import('node:http')).createServer((req, res) => {
    serverCalls += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        model: 'claude-opus-4-6',
        choices: [{ message: { content: makeThreeHundredNumbersText(310) } }],
      })
    );
  });

  try {
    await new Promise((resolve) => mockUpstream.listen(0, '127.0.0.1', resolve));
    const upstreamPort = mockUpstream.address().port;

    meter = createMeterServer({ requireAuthToken: false,
      port: 0,
      dbPath: ':memory:',
      stateDir: tmpDir,
      authToken: 'tok-fp',
      enableWatchers: false,
      enableCdp: false,
      enableAntigravityRpc: false,
      enableQuotaProbe: false,
      lmfpdDetector: createMockLmfpdDetector(),
    });
    const addr = await meter.start();
    const authHeaders = { 'Content-Type': 'application/json', 'x-atm-token': meter.authToken };

    const addRes = await (
      await fetch(`http://127.0.0.1:${addr.port}/v1/fingerprint/endpoints`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          name: 'Local Mock Relay',
          protocol: 'openai',
          baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
          model: 'claude-opus-4-6',
          apiKey: 'sk-local-test-123456',
        }),
      })
    ).json();
    assert.equal(addRes.ok, true);

    const runRes = await (
      await fetch(`http://127.0.0.1:${addr.port}/v1/fingerprint/run`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ target: addRes.endpoint.id }),
      })
    ).json();
    assert.equal(serverCalls, 3);
    assert.equal(runRes.ok, true);
    assert.equal(runRes.mode, 'lmfpd');
    assert.equal(runRes.run.verdict, 'healthy');
    assert.equal(runRes.run.score, 94);
    assert.equal(runRes.run.details.rounds.length, 3);
    assert.equal(runRes.run.details.candidates.length, 2);

    // All-3-requests-failed returns ok: false + error + run metadata
    const failRes = await runLmfpdCheck({
      targetType: 'endpoint',
      targetName: 'Broken Relay',
      endpointConfig: {
        protocol: 'openai',
        baseUrl: 'https://relay.invalid.example/v1',
        apiKey: 'sk-test-1234',
        model: 'claude-opus-4-6',
      },
      detectorOverride: createMockLmfpdDetector(),
      fetchImpl: async () => ({
        ok: false,
        status: 502,
        headers: new Map(),
        text: async () => JSON.stringify({ error: { message: 'bad gateway' } }),
      }),
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.verdict, 'error');
    assert.match(failRes.summary, /502/);
  } finally {
    await new Promise((resolve) => mockUpstream.close(resolve));
    await meter?.stop?.();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('inspectLocalCodeBuddyConfig, parseHeadlessCliOutput, and runLmfpdCheck support CLI-backed 3-request checks', async () => {
  const tmpCb = mkdtempSync(join(tmpdir(), 'atm-cb-cli-'));
  try {
    writeFileSync(join(tmpCb, 'settings.json'), JSON.stringify({ model: 'claude-opus-4.6' }));
    const cfg = inspectLocalCodeBuddyConfig(tmpCb, { cliPathOverride: '/opt/homebrew/bin/codebuddy' });
    assert.equal(cfg.configured, true);
    assert.equal(cfg.authMode, 'cli');
    assert.equal(cfg.model, 'claude-opus-4.6');
    assert.equal(cfg.cliPath, '/opt/homebrew/bin/codebuddy');

    const numsText = makeThreeHundredNumbersText(310);
    const parsedObj = parseHeadlessCliOutput(
      JSON.stringify({ type: 'result', is_error: false, result: numsText, modelUsage: { 'claude-opus-4.6': {} } })
    );
    assert.equal(parsedObj.text, numsText);
    assert.equal(parsedObj.responseModel, 'claude-opus-4.6');

    const parsedNdjson = parseHeadlessCliOutput(
      `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'working' }] } })}\n${JSON.stringify({ type: 'result', result: numsText })}`
    );
    assert.equal(parsedNdjson.text, numsText);

    const cliCalls = [];
    const cbRes = await runLmfpdCheck({
      targetType: 'codebuddy',
      codebuddyHome: tmpCb,
      codebuddyCliPath: '/opt/homebrew/bin/codebuddy',
      detectorOverride: createMockLmfpdDetector(),
      execFileFn: async (bin, args, opts) => {
        cliCalls.push({ bin, args, opts });
        return {
          stdout: JSON.stringify({
            type: 'result',
            is_error: false,
            result: numsText,
            model: 'claude-opus-4.6',
          }),
          stderr: '',
        };
      },
    });
    assert.equal(cliCalls.length, 3);
    for (const c of cliCalls) {
      assert.equal(c.bin, '/opt/homebrew/bin/codebuddy');
      assert.ok(c.opts?.cwd && c.opts.cwd !== process.cwd() && c.opts.cwd.includes('ai-turn-meter-fp-cwd'));
      assert.ok(c.args.includes('--no-session-persistence'));
      const toolsIdx = c.args.indexOf('--tools');
      assert.ok(toolsIdx >= 0 && c.args[toolsIdx + 1] === '');
      assert.ok(c.args.includes('--model') && c.args.includes('claude-opus-4.6'));
    }
    assert.equal(cbRes.ok, true);
    assert.equal(cbRes.verdict, 'healthy');
    assert.equal(cbRes.score, 94);

    // Unspecified 'default'/'auto' model does not trigger false mismatch
    const autoVerdict = evaluateLmfpdVerdict({
      requestedModel: 'auto',
      responseModel: null,
      analysis: {
        decision: 'scored',
        prediction: 'claude-opus-4.6',
        prediction_name: 'claude-opus-4.6',
        family_prediction: 'claude',
        family_prediction_name: 'Claude',
        probability: 0.91,
        used_outputs: 3,
        results: [
          { model: 'claude-opus-4.6', display_name: 'claude-opus-4.6', family: 'claude', family_name: 'Claude', score: 0.9, probability: 0.91 },
        ],
      },
      rounds: [{ ok: true, parsedCount: 300 }, { ok: true, parsedCount: 300 }, { ok: true, parsedCount: 300 }],
    });
    assert.equal(autoVerdict.verdict, 'healthy');
    assert.equal(autoVerdict.score, 91);
    assert.match(autoVerdict.summary, /识别为 claude-opus-4\.6/);

    // Cursor CLI passes read-only `--mode ask` and runs inside isolated cwd
    const cursorCliCalls = [];
    const cursorRes = await runLmfpdCheck({
      targetType: 'cursor',
      cursorCliPath: '/opt/homebrew/bin/cursor-agent',
      endpointConfig: { model: 'claude-4.5-sonnet' },
      detectorOverride: createMockLmfpdDetector(),
      execFileFn: async (bin, args, opts) => {
        cursorCliCalls.push({ bin, args, opts });
        return {
          stdout: JSON.stringify({ type: 'result', is_error: false, result: numsText }),
          stderr: '',
        };
      },
    });
    assert.equal(cursorCliCalls.length, 3);
    for (const c of cursorCliCalls) {
      assert.ok(c.opts?.cwd && c.opts.cwd.includes('ai-turn-meter-fp-cwd'));
      const modeIdx = c.args.indexOf('--mode');
      assert.ok(modeIdx >= 0 && c.args[modeIdx + 1] === 'ask');
    }
    assert.equal(cursorRes.ok, true);
  } finally {
    rmSync(tmpCb, { recursive: true, force: true });
  }
});

test('Fingerprint regressions: endpoint protocols persist across restarts, SSE ignores duplicate item.done, concurrent runs return 409, and lmfpd-sdk verifies chunk size/sha256', async () => {
  const tmpState = mkdtempSync(join(tmpdir(), 'atm-fp-persist-'));
  const token = 'tok-fp-persist';
  let meter1 = null;
  let meter2 = null;
  try {
    // 1. Persisting gemini & responses protocols survives daemon restart
    meter1 = createMeterServer({ requireAuthToken: false,
      port: 0,
      dbPath: ':memory:',
      stateDir: tmpState,
      authToken: token,
      enableWatchers: false,
      enableCdp: false,
      enableAntigravityRpc: false,
      enableQuotaProbe: false,
    });
    const addr1 = await meter1.start();
    for (const [id, protocol] of [
      ['ep-gem', 'gemini'],
      ['ep-resp', 'responses'],
    ]) {
      const saveRes = await fetch(`http://127.0.0.1:${addr1.port}/v1/fingerprint/endpoints`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-atm-token': token },
        body: JSON.stringify({
          id,
          name: id,
          protocol,
          baseUrl: 'https://relay.example.com/v1',
          model: 'test-model',
          apiKey: 'sk-secret-key',
        }),
      });
      assert.equal(saveRes.status, 200);
    }
    await meter1.stop();
    meter1 = null;

    let slowStarted;
    let releaseSlow;
    const slowStartedPromise = new Promise((resolve) => {
      slowStarted = resolve;
    });
    const slowGate = new Promise((resolve) => {
      releaseSlow = resolve;
    });
    meter2 = createMeterServer({ requireAuthToken: false,
      port: 0,
      dbPath: ':memory:',
      stateDir: tmpState,
      authToken: token,
      enableWatchers: false,
      enableCdp: false,
      enableAntigravityRpc: false,
      enableQuotaProbe: false,
      lmfpdDetector: {
        builtAt: '2026-12-05T11:16:10.742Z',
        analyze(outputs) {
          return createMockLmfpdDetector().analyze(outputs);
        },
      },
    });
    const addr2 = await meter2.start();
    const ov = await (
      await fetch(`http://127.0.0.1:${addr2.port}/v1/fingerprint/overview`, {
        headers: { 'x-atm-token': token },
      })
    ).json();
    const byId = Object.fromEntries((ov.endpoints || []).map((e) => [e.id, e]));
    assert.equal(byId['ep-gem']?.protocol, 'gemini');
    assert.equal(byId['ep-resp']?.protocol, 'responses');

    // 2. Concurrent /v1/fingerprint/run on same target returns 409
    // Use missing-cli/fast custom check? Wait: use a local HTTP mock with controllable response
    const gateSrv = await new Promise((resolve) => {
      const srv = http.createServer((req, res) => {
        if (req.url === '/v1/responses') {
          slowStarted();
          slowGate.then(() => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ model: 'gpt-5', output_text: makeThreeHundredNumbersText(305) }));
          });
          return;
        }
        res.writeHead(404);
        res.end();
      });
      srv.listen(0, '127.0.0.1', () => resolve(srv));
    });
    try {
      const gatePort = gateSrv.address().port;
      const pFirst = fetch(`http://127.0.0.1:${addr2.port}/v1/fingerprint/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-atm-token': token },
        body: JSON.stringify({
          target: 'ep-gate',
          endpoint: {
            protocol: 'responses',
            baseUrl: `http://127.0.0.1:${gatePort}/v1`,
            model: 'gpt-5',
            apiKey: 'sk-gate',
          },
        }),
      });
      await slowStartedPromise;
      const dupRes = await fetch(`http://127.0.0.1:${addr2.port}/v1/fingerprint/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-atm-token': token },
        body: JSON.stringify({
          target: 'ep-gate',
          endpoint: {
            protocol: 'responses',
            baseUrl: `http://127.0.0.1:${gatePort}/v1`,
            model: 'gpt-5',
            apiKey: 'sk-gate',
          },
        }),
      });
      assert.equal(dupRes.status, 409);
      releaseSlow();
      const firstJson = await (await pFirst).json();
      assert.equal(firstJson.ok, true);
    } finally {
      gateSrv.closeAllConnections?.();
      await new Promise((resolve) => gateSrv.close(resolve));
    }

    // 3. Responses SSE with both output_text.delta and output_item.done does not double-append text
    const nums = makeThreeHundredNumbersText(150);
    const sseBody = [
      `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: nums })}`,
      `data: ${JSON.stringify({
        type: 'response.output_item.done',
        item: { type: 'message', content: [{ type: 'output_text', text: nums }] },
      })}`,
      'data: [DONE]',
      '',
    ].join('\n\n');
    const sseRes = await runLmfpdCheck({
      targetType: 'endpoint',
      targetName: 'SSE Dedup',
      endpointConfig: {
        protocol: 'responses',
        baseUrl: 'https://relay.example.com/v1',
        apiKey: 'sk-sse',
        model: 'gpt-5',
      },
      detectorOverride: createMockLmfpdDetector(),
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Map([['content-type', 'text/event-stream']]),
        text: async () => sseBody,
      }),
    });
    assert.equal(sseRes.ok, true);
    assert.equal(sseRes.details.rounds[0].parsedCount, 150);

    // 4. lmfpd-sdk verifies downloaded chunk compressed byte length and SHA-256 before caching
    if (typeof zlib.zstdCompressSync === 'function') {
      const payloadRaw = Buffer.from('corrupt-or-fake-detector-bytes', 'utf8');
      const compressed = zlib.zstdCompressSync(payloadRaw);
      const cacheFile = join(tmpState, 'lmfpd-sdk-verify.bin');
      const makeBundle = (bytes, sha256) =>
        Buffer.from(
          JSON.stringify({
            schema: 'lmfpd-data-v1',
            detector_schema: 'shared-detector-v2',
            built_at: '2026-12-05T00:00:00Z',
            models: [],
            files: {
              'shared_detector.bin': {
                parts: ['p0.zst'],
                bytes,
                sha256,
              },
            },
          }),
          'utf8'
        );

      await assert.rejects(
        () =>
          loadDetector({
            source: ['https://lm.ikale.io/data/'],
            cache: cacheFile,
            downloadImpl: async (u) =>
              u.endsWith('bundle.json') ? makeBundle(compressed.length + 10, '0'.repeat(64)) : compressed,
          }),
        /size mismatch/
      );
      assert.equal(existsSync(cacheFile), false);

      await assert.rejects(
        () =>
          loadDetector({
            source: ['https://lm.ikale.io/data/'],
            cache: cacheFile,
            downloadImpl: async (u) =>
              u.endsWith('bundle.json')
                ? makeBundle(
                    compressed.length,
                    createHash('sha256').update(Buffer.from('different-bytes')).digest('hex')
                  )
                : compressed,
          }),
        /sha256 mismatch/
      );
      assert.equal(existsSync(cacheFile), false);
    }
  } finally {
    await meter1?.stop?.();
    await meter2?.stop?.();
    rmSync(tmpState, { recursive: true, force: true });
  }
});

test('loadLmfpdDetector rejects a bundle that does not match the pinned reference-bank hash', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'atm-lmfpd-pin-'));
  try {
    const badBundle = JSON.stringify({ schema: 'lmfpd-data-v1', detector_schema: 'shared-detector-v2', files: {} });
    await assert.rejects(
      () => loadLmfpdDetector({
        stateDir: tmpDir,
        fetchImpl: async () => new Response(badBundle, { status: 200 }),
      }),
      /pinned lmfpd bundle sha256 mismatch/
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('findLocalCliBinaryAsync caches within TTL, refreshes on bypassCache/reset, and inspectLocalFingerprintTargetsAsync resolves targets', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'atm-fp-async-'));
  resetLocalCliBinaryCacheForTests();
  try {
    const binDir = join(tmpDir, 'bin');
    const codexHome = join(tmpDir, '.codex');
    const claudeHome = join(tmpDir, '.claude');
    const codebuddyHome = join(tmpDir, '.codebuddy');
    mkdirSync(binDir, { recursive: true });
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(claudeHome, { recursive: true });
    mkdirSync(codebuddyHome, { recursive: true });

    const claudeBin = join(binDir, 'claude');
    writeFileSync(claudeBin, '#!/bin/sh\nexit 0\n', 'utf8');
    chmodSync(claudeBin, 0o755);

    const env = { PATH: binDir };
    const found1 = await findLocalCliBinaryAsync(['claude'], { env, homeDir: tmpDir, nowMs: 10_000 });
    assert.equal(found1, claudeBin);

    // Delete binary: within 15s TTL the cache returns the prior result; bypassCache or reset clears it
    rmSync(claudeBin, { force: true });
    const cachedHit = await findLocalCliBinaryAsync(['claude'], { env, homeDir: tmpDir, nowMs: 15_000 });
    assert.equal(cachedHit, claudeBin);

    const refreshedMiss = await findLocalCliBinaryAsync(['claude'], {
      env,
      homeDir: tmpDir,
      nowMs: 15_000,
      bypassCache: true,
    });
    assert.equal(refreshedMiss, null);

    writeFileSync(claudeBin, '#!/bin/sh\nexit 0\n', 'utf8');
    chmodSync(claudeBin, 0o755);
    resetLocalCliBinaryCacheForTests();

    writeFileSync(join(codexHome, 'config.toml'), 'model = "gpt-5.4"\n', 'utf8');
    writeFileSync(join(codexHome, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'sk-codex-test' }), 'utf8');
    writeFileSync(join(binDir, 'cursor-agent'), '#!/bin/sh\nexit 0\n', 'utf8');
    chmodSync(join(binDir, 'cursor-agent'), 0o755);

    const targets = await inspectLocalFingerprintTargetsAsync({
      codexHome,
      claudeHome,
      codebuddyHome,
      env,
      homeDir: tmpDir,
      bypassCache: true,
    });
    assert.equal(targets.codex.configured, true);
    assert.equal(targets.codex.model, 'gpt-5.4');
    assert.equal(targets.claude.configured, true);
    assert.equal(targets.claude.cliPath, claudeBin);
    assert.equal(targets.codebuddy.configured, false);
    assert.equal(targets.cursor.configured, true);
    assert.equal(targets.cursor.cliPath, join(binDir, 'cursor-agent'));
  } finally {
    resetLocalCliBinaryCacheForTests();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
