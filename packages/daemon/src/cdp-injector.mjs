import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fetchCdpTargets, getCdpCandidatePorts } from './apps.mjs';

export { isEligibleCdpTarget } from './apps.mjs';

const CODEX_REPLY_SELECTOR = '[data-response-update-thread][data-response-update-turn]';
const CODEX_REPLY_UIDS = `Array.from(document.querySelectorAll(${JSON.stringify(CODEX_REPLY_SELECTOR)}),
  (reply) => 'codex:' + reply.getAttribute('data-response-update-thread') + ':' + reply.getAttribute('data-response-update-turn'))`;

export function getDefaultCdpSpecs() {
  return [
    {
      tool: 'antigravity',
      portFile: join(homedir(), 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort'),
      port: Number(process.env.AI_TURN_METER_ANTIGRAVITY_CDP_PORT || 47924),
    },
    {
      tool: 'codex',
      port: Number(process.env.AI_TURN_METER_CODEX_CDP_PORT || 47921),
    },
    {
      tool: 'cursor',
      port: Number(process.env.AI_TURN_METER_CURSOR_CDP_PORT || 47922),
    },
    {
      tool: 'codebuddy',
      port: Number(process.env.AI_TURN_METER_CODEBUDDY_CDP_PORT || 47923),
    },
    {
      tool: 'devin',
      port: Number(process.env.AI_TURN_METER_DEVIN_CDP_PORT || 47925),
    },
  ];
}

/** Bump whenever the injected runtime changes so already-injected pages swap to the new copy. */
export const CDP_RUNTIME_VERSION = 33;

/**
 * Self-contained browser runtime injected via loopback CDP into Electron/Chromium apps
 * (Antigravity Desktop, Codex Desktop, Cursor, CodeBuddy CN).
 * Uses pure DOM APIs (zero innerHTML) for strict Trusted Types / CSP compliance.
 * Safe to evaluate repeatedly and at any point of a navigation (even before <body> exists).
 */
export function buildInjectedRuntimeSource() {
  return `(() => {
  const RUNTIME_VERSION = ${CDP_RUNTIME_VERSION};
  if (window.__aiTurnMeterVersion === RUNTIME_VERSION) return;
  if (typeof window.__aiTurnMeterCleanup === 'function') {
    try { window.__aiTurnMeterCleanup(); } catch {}
  }
  window.__aiTurnMeterVersion = RUNTIME_VERSION;
  window.__aiTurnMeterInstalled = true;

  const PILL_CLASS = 'ai-turn-meter-inline-pill';
  const POPOVER_ID = 'ai-turn-meter-inline-popover';
  const STYLE_ID = 'ai-turn-meter-inline-style';

  let activeTool = null;
  let allTurns = [];
  const turnsByUid = new Map();
  let hideTimer = null;
  let pinnedUid = null;
  let activePill = null;
  let remountTimer = null;
  let followUpTimer = null;
  let cachedScrollRoot = null;
  let cleanedUp = false;

  function removeAllExisting() {
    pinnedUid = null;
    activePill = null;
    document
      .querySelectorAll('#ai-turn-meter-inline-pill, .' + PILL_CLASS + ', #' + POPOVER_ID)
      .forEach((el) => el.remove());
  }

  function ensureStyles() {
    let style = document.getElementById(STYLE_ID);
    if (style && style.dataset.atmVersion === String(RUNTIME_VERSION)) return;
    if (!style) {
      style = document.createElement('style');
      style.id = STYLE_ID;
      (document.head || document.documentElement).appendChild(style);
    }
    style.dataset.atmVersion = String(RUNTIME_VERSION);
    style.textContent = [
      '.' + PILL_CLASS + ' {',
      '  --atm-fg: var(--foreground, var(--vscode-editor-foreground, currentColor));',
      '  display: inline-flex; align-items: center; vertical-align: middle; gap: 0;',
      '  height: 22px; box-sizing: border-box;',
      '  padding: 0 8px; border-radius: 6px; font-size: 11px; line-height: 1;',
      '  letter-spacing: -0.01em;',
      '  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;',
      '  font-variant-numeric: tabular-nums;',
      '  color: color-mix(in srgb, var(--atm-fg) 80%, transparent);',
      '  background: color-mix(in srgb, var(--atm-fg) 3.5%, transparent);',
      '  border: 1px solid color-mix(in srgb, var(--atm-fg) 10%, transparent);',
      '  box-shadow: 0 0.5px 1px color-mix(in srgb, var(--atm-fg) 4%, transparent);',
      '  cursor: pointer; user-select: none; white-space: nowrap; flex-shrink: 0;',
      '  margin-right: 8px; max-width: 100%; overflow: hidden;',
      '  transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease, transform 120ms ease;',
      '}',
      '.' + PILL_CLASS + '[data-wide-row="1"]:not([data-align="right"]) { margin-right: auto; }',
      '[data-testid="cascade-system-message-toolbar"] > div:has(> .' + PILL_CLASS + '[data-wide-row="1"]) { width: 100%; }',
      '[data-testid="cascade-system-message-toolbar"] > div > .' + PILL_CLASS + '[data-wide-row="1"][data-align="right"] { margin-left: auto; margin-right: 0; }',
      '.' + PILL_CLASS + '[data-align="right"] { margin-left: 8px; margin-right: 0; }',
      '[data-testid="transcript-agent-message"] > .' + PILL_CLASS + ' { align-self: flex-start; margin-left: 0; margin-right: 0; }',
      '.' + PILL_CLASS + '[data-compact="1"] { height: 20px; font-size: 10.5px; padding: 0 6.5px; border-radius: 5px; margin-right: 6px; }',
      '.' + PILL_CLASS + '[data-compact="1"][data-align="right"] { margin-left: 6px; margin-right: 0; }',
      '[data-testid="cascade-system-message-toolbar"] > div > .' + PILL_CLASS + '[data-after-actions="1"][data-align][data-wide-row] { margin-left: 0; margin-right: 0; }',
      // Inside Devin's feedback row the flex gap of the parent group already spaces items,
      // so the pill must not add its own margins.
      '.' + PILL_CLASS + '[data-in-row="1"] { margin-left: 0; margin-right: 0; height: 20px; font-size: 10.5px; padding: 0 6.5px; border-radius: 5px; }',
      '.' + PILL_CLASS + ':hover {',
      '  background: color-mix(in srgb, var(--atm-fg) 7%, transparent);',
      '  border-color: color-mix(in srgb, var(--atm-fg) 18%, transparent);',
      '}',
      '.' + PILL_CLASS + '[data-pinned="1"] {',
      '  background: color-mix(in srgb, var(--atm-fg) 9%, transparent);',
      '  border-color: color-mix(in srgb, var(--atm-fg) 26%, transparent);',
      '}',
      '.' + PILL_CLASS + ':active { transform: scale(0.985); }',
      '.' + PILL_CLASS + ':focus-visible { outline: 2px solid CanvasText; outline-offset: 2px; }',
      '.' + PILL_CLASS + ' .atm-seg { display: inline-flex; align-items: baseline; gap: 2.5px; }',
      '.' + PILL_CLASS + ' .atm-val { font-weight: 560; color: color-mix(in srgb, var(--atm-fg) 84%, transparent); }',
      '.' + PILL_CLASS + ' .atm-val.atm-cost { font-weight: 600; color: color-mix(in srgb, var(--atm-fg) 88%, transparent); }',
      '.' + PILL_CLASS + ' .atm-lbl { font-size: 10.5px; font-weight: 450; color: color-mix(in srgb, var(--atm-fg) 56%, transparent); }',
      '.' + PILL_CLASS + ' .atm-sep-dot { color: color-mix(in srgb, var(--atm-fg) 36%, transparent); margin: 0 5.5px; font-weight: 600; }',
      '.' + PILL_CLASS + '[data-compact="1"] .atm-sep-dot { margin: 0 4px; }',
      '.' + PILL_CLASS + ':is(:hover, [data-pinned="1"]) .atm-val { color: color-mix(in srgb, var(--atm-fg) 95%, transparent); }',
      '.' + PILL_CLASS + ':is(:hover, [data-pinned="1"]) .atm-lbl { color: color-mix(in srgb, var(--atm-fg) 68%, transparent); }',

      '#' + POPOVER_ID + ' {',
      '  --atm-pop-bg: var(--popover, var(--card, var(--vscode-editorHoverWidget-background, #ffffff)));',
      '  --atm-pop-fg: var(--popover-foreground, var(--foreground, var(--vscode-editorHoverWidget-foreground, #1f2328)));',
      '  position: fixed; z-index: 2147483647; display: none; min-width: 284px; max-width: 420px;',
      '  padding: 12px 14px; border-radius: 10px; font-size: 12px; line-height: 1.45;',
      '  background: color-mix(in srgb, var(--atm-pop-bg) 92%, transparent);',
      '  backdrop-filter: blur(20px) saturate(160%); -webkit-backdrop-filter: blur(20px) saturate(160%);',
      '  color: var(--atm-pop-fg);',
      '  border: 1px solid color-mix(in srgb, var(--atm-pop-fg) 13%, transparent);',
      '  box-shadow: 0 12px 30px rgba(0, 0, 0, 0.12), 0 2px 6px rgba(0, 0, 0, 0.05);',
      '  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;',
      '  font-variant-numeric: tabular-nums;',
      '}',
      '#' + POPOVER_ID + ' .atm-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 10px; }',
      '#' + POPOVER_ID + ' .atm-title { font-weight: 600; font-size: 12px; letter-spacing: -0.01em; color: color-mix(in srgb, var(--atm-pop-fg) 92%, transparent); }',
      '#' + POPOVER_ID + ' .atm-badge {',
      '  font-size: 10.5px; padding: 1px 7px; border-radius: 999px;',
      '  color: color-mix(in srgb, var(--atm-pop-fg) 72%, transparent);',
      '  background: color-mix(in srgb, var(--atm-pop-fg) 5%, transparent);',
      '  border: 1px solid color-mix(in srgb, var(--atm-pop-fg) 10%, transparent);',
      '}',
      '#' + POPOVER_ID + ' .atm-grid { display: grid; grid-template-columns: repeat(4, minmax(0, auto)); justify-content: space-between; column-gap: 18px; padding: 2px 0; }',
      '#' + POPOVER_ID + ' .atm-col { display: flex; flex-direction: column; gap: 2px; }',
      '#' + POPOVER_ID + ' .atm-divider { height: 1px; margin: 9px 0 7px; background: color-mix(in srgb, var(--atm-pop-fg) 9%, transparent); }',
      '#' + POPOVER_ID + ' .atm-row { display: flex; align-items: baseline; justify-content: space-between; gap: 14px; padding: 1px 0; }',
      '#' + POPOVER_ID + ' .atm-k { color: color-mix(in srgb, var(--atm-pop-fg) 58%, transparent); font-size: 11px; white-space: nowrap; flex-shrink: 0; }',
      '#' + POPOVER_ID + ' .atm-main { font-weight: 600; font-size: 13px; line-height: 1.3; white-space: nowrap; color: color-mix(in srgb, var(--atm-pop-fg) 94%, transparent); }',
      '#' + POPOVER_ID + ' .atm-models { display: flex; flex-direction: column; gap: 4px; max-height: 180px; overflow-y: auto; }',
      '#' + POPOVER_ID + ' .atm-model-row { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; padding: 1.5px 0; }',
      '#' + POPOVER_ID + ' .atm-model-name { font-weight: 550; font-size: 11.5px; color: color-mix(in srgb, var(--atm-pop-fg) 88%, transparent); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }',
      '#' + POPOVER_ID + ' .atm-model-meta { font-size: 11px; white-space: nowrap; flex-shrink: 0; color: color-mix(in srgb, var(--atm-pop-fg) 68%, transparent); }',
      '#' + POPOVER_ID + ' .atm-foot-v { color: color-mix(in srgb, var(--atm-pop-fg) 82%, transparent); font-weight: 500; font-size: 11.5px; white-space: nowrap; text-align: right; }',
      '@media (prefers-reduced-motion: no-preference) {',
      '  #' + POPOVER_ID + '[data-placement="top"] { animation: atm-pop-in-top 130ms ease-out both; transform-origin: bottom left; }',
      '  #' + POPOVER_ID + '[data-placement="bottom"] { animation: atm-pop-in-bottom 130ms ease-out both; transform-origin: top left; }',
      '}',
      '@keyframes atm-pop-in-top { from { opacity: 0; transform: translateY(3px) scale(0.985); } }',
      '@keyframes atm-pop-in-bottom { from { opacity: 0; transform: translateY(-3px) scale(0.985); } }',
      '@media (prefers-reduced-motion: reduce) {',
      '  .' + PILL_CLASS + ' { transition: none; }',
      '  .' + PILL_CLASS + ':active { transform: none; }',
      '}',
      '@media (forced-colors: active) {',
      '  .' + PILL_CLASS + ' { background: ButtonFace; color: ButtonText; border-color: ButtonBorder; forced-color-adjust: none; }',
      '  #' + POPOVER_ID + ' { background: Canvas; color: CanvasText; border: 1px solid CanvasText; }',
      '}'
    ].join('\\n');
  }

  function fmtTok(n) {
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return 'N/A';
    if (n < 1000) return String(Math.round(n));
    if (n < 999950) return (n / 1000).toFixed(1).replace(/\\.0$/, '') + 'k';
    if (n < 999995000) return (n / 1000000).toFixed(2).replace(/\\.?0+$/, '') + 'M';
    return (n / 1000000000).toFixed(2).replace(/\\.?0+$/, '') + 'B';
  }

  function fmtTpsVal(tps) {
    if (typeof tps !== 'number' || !Number.isFinite(tps) || tps <= 0) return 'N/A';
    return tps >= 100 ? String(Math.round(tps)) : tps.toFixed(1).replace(/\\.0$/, '');
  }

  function resolveTurnCostUsd(t) {
    if (typeof t?.estimatedCostUsd === 'number' && Number.isFinite(t.estimatedCostUsd) && t.estimatedCostUsd >= 0) {
      return t.estimatedCostUsd;
    }
    if (typeof t?.explicitCostUsd === 'number' && Number.isFinite(t.explicitCostUsd) && t.explicitCostUsd >= 0) {
      return t.explicitCostUsd;
    }
    return null;
  }

  function fmtCost(val) {
    if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) return null;
    if (val === 0) return '$0.00';
    if (val < 0.01) return '$' + val.toFixed(4);
    return '$' + val.toFixed(2);
  }

  function span(cls, text) {
    const el = document.createElement('span');
    if (cls) el.className = cls;
    el.textContent = text;
    return el;
  }

  function seg(cls, ...children) {
    const el = document.createElement('span');
    el.className = cls ? 'atm-seg ' + cls : 'atm-seg';
    for (const ch of children) el.appendChild(ch);
    return el;
  }

  function resolveTotalTokens(t) {
    const hasIn = typeof t?.totalInputTokens === 'number' && Number.isFinite(t.totalInputTokens) && t.totalInputTokens >= 0;
    const hasOut = typeof t?.outputTokens === 'number' && Number.isFinite(t.outputTokens) && t.outputTokens >= 0;
    if (!hasIn && !hasOut) return null;
    return (hasIn ? t.totalInputTokens : 0) + (hasOut ? t.outputTokens : 0);
  }

  function renderPillContents(pill, t) {
    while (pill.firstChild) pill.removeChild(pill.firstChild);
    const totalTokStr = fmtTok(resolveTotalTokens(t));
    const tpsVal = fmtTpsVal(t.tps);
    const costStr = fmtCost(resolveTurnCostUsd(t));
    pill.appendChild(seg('', span('atm-val', totalTokStr), span('atm-lbl', 'tok')));
    if (tpsVal !== 'N/A') {
      pill.appendChild(span('atm-sep-dot', '·'));
      pill.appendChild(seg('', span('atm-val', tpsVal), span('atm-lbl', 'tok/s')));
    }
    if (costStr) {
      pill.appendChild(span('atm-sep-dot', '·'));
      pill.appendChild(seg('', span('atm-val atm-cost', costStr)));
    }
    const labelParts = [totalTokStr + ' tok'];
    if (tpsVal !== 'N/A') labelParts.push(tpsVal + ' tok/s');
    if (costStr) labelParts.push(costStr);
    pill.setAttribute('aria-label', '本轮用量：' + labelParts.join('，'));
  }

  function ensurePopover() {
    let pop = document.getElementById(POPOVER_ID);
    if (!pop) {
      pop = document.createElement('div');
      pop.id = POPOVER_ID;
      pop.addEventListener('mouseenter', () => {
        if (hideTimer) clearTimeout(hideTimer);
      });
      pop.addEventListener('mouseleave', () => scheduleHide());
      document.body.appendChild(pop);
    }
    return pop;
  }

  function addCol(parent, label, val) {
    const col = document.createElement('div');
    col.className = 'atm-col';
    col.appendChild(span('atm-k', label));
    col.appendChild(span('atm-main', val));
    parent.appendChild(col);
  }

  function resolveModelBreakdown(t) {
    if (Array.isArray(t?.modelBreakdown) && t.modelBreakdown.length > 1) {
      return t.modelBreakdown;
    }
    const buckets = Array.isArray(t?.usageBuckets) ? t.usageBuckets : null;
    if (!buckets || buckets.length <= 1) return null;
    const fallbackModel = t.model && t.model !== 'unknown' ? t.model : 'unknown';
    const groups = new Map();
    for (const bkt of buckets) {
      if (!bkt || typeof bkt !== 'object') continue;
      const modelName = typeof bkt.m === 'string' && bkt.m.trim() ? bkt.m.trim() : fallbackModel;
      let g = groups.get(modelName);
      if (!g) {
        g = {
          model: modelName,
          callCount: 0,
          totalInputTokens: 0,
          outputTokens: 0,
          activeMs: 0,
          timedOutput: 0,
          estimatedCostUsd: null,
        };
        groups.set(modelName, g);
      }
      g.callCount += Math.max(1, Number(bkt.c) || 1);
      g.totalInputTokens += Number(bkt.in) || 0;
      g.outputTokens += Number(bkt.out) || 0;
      if ((Number(bkt.ms) || 0) > 0 && (Number(bkt.so) || 0) > 0) {
        g.activeMs += Number(bkt.ms);
        g.timedOutput += Number(bkt.so);
      }
    }
    if (groups.size <= 1) return null;
    return Array.from(groups.values()).map((g) => ({
      model: g.model,
      callCount: g.callCount,
      totalInputTokens: g.totalInputTokens,
      outputTokens: g.outputTokens,
      tps:
        g.activeMs >= 150 && g.timedOutput > 0
          ? Number((g.timedOutput / (g.activeMs / 1000)).toFixed(1))
          : null,
      estimatedCostUsd: g.estimatedCostUsd,
    }));
  }

  function renderPopover(pop, t) {
    while (pop.firstChild) pop.removeChild(pop.firstChild);

    const models = resolveModelBreakdown(t);
    const head = document.createElement('div');
    head.className = 'atm-head';
    const toolName = t.toolLabel || t.tool || 'AI';
    const modelName = t.model && t.model !== 'unknown' ? t.model : toolName;
    head.appendChild(span('atm-title', models ? '多模型 (' + models.length + ')' : modelName));
    head.appendChild(span('atm-badge', (t.callCount || 1) + ' 次调用'));
    pop.appendChild(head);

    const grid = document.createElement('div');
    grid.className = 'atm-grid';
    const cachePct = t.cacheRatePct !== null && t.cacheRatePct !== undefined ? t.cacheRatePct.toFixed(1).replace(/\\.0$/, '') + '%' : '--';
    addCol(grid, '输入', fmtTok(t.totalInputTokens));
    addCol(grid, '输出', fmtTok(t.outputTokens));
    addCol(grid, '缓存率', cachePct);
    addCol(grid, '速度', fmtTpsVal(t.tps) + ' tok/s');
    pop.appendChild(grid);

    if (models) {
      const mDiv = document.createElement('div');
      mDiv.className = 'atm-divider';
      pop.appendChild(mDiv);
      const list = document.createElement('div');
      list.className = 'atm-models';
      for (const m of models) {
        const mRow = document.createElement('div');
        mRow.className = 'atm-model-row';
        mRow.appendChild(span('atm-model-name', m.model || 'unknown'));
        const mToks = (Number(m.totalInputTokens) || 0) + (Number(m.outputTokens) || 0);
        const parts = [fmtTok(mToks) + ' tok'];
        const mTpsStr = fmtTpsVal(m.tps);
        if (mTpsStr !== 'N/A') parts.push(mTpsStr + ' tok/s');
        const mCostStr = fmtCost(m.estimatedCostUsd);
        if (mCostStr) parts.push(mCostStr);
        mRow.appendChild(span('atm-model-meta', parts.join(' · ')));
        list.appendChild(mRow);
      }
      pop.appendChild(list);
    }

    const costStr = fmtCost(resolveTurnCostUsd(t));
    if (costStr || t.sessionTotal) {
      const div = document.createElement('div');
      div.className = 'atm-divider';
      pop.appendChild(div);
    }
    if (costStr) {
      const costRow = document.createElement('div');
      costRow.className = 'atm-row';
      costRow.appendChild(span('atm-k', '本次费用'));
      costRow.appendChild(span('atm-foot-v', costStr));
      pop.appendChild(costRow);
    }
    if (t.sessionTotal) {
      const row = document.createElement('div');
      row.className = 'atm-row';
      row.appendChild(span('atm-k', '会话 (' + t.sessionTotal.turnCount + ' 轮)'));
      row.appendChild(span('atm-foot-v', '输入 ' + fmtTok(t.sessionTotal.totalInputTokens) + ' · 输出 ' + fmtTok(t.sessionTotal.outputTokens)));
      pop.appendChild(row);
    }
  }

  function positionPopover(pill, pop) {
    const rect = pill.getBoundingClientRect();
    pop.style.display = 'block';
    const pw = pop.offsetWidth || 280;
    const ph = pop.offsetHeight || 135;
    const alignRightEdge =
      pill.getAttribute('data-align') === 'right' && pill.getAttribute('data-wide-row') === '1';
    const rawLeft = alignRightEdge ? rect.right - pw : rect.left;
    let left = Math.min(window.innerWidth - pw - 12, Math.max(12, rawLeft));
    const flipDown = rect.top - ph - 8 < 12;
    let top = flipDown ? rect.bottom + 8 : rect.top - ph - 8;
    pop.setAttribute('data-placement', flipDown ? 'bottom' : 'top');
    pop.style.left = Math.round(left) + 'px';
    pop.style.top = Math.round(top) + 'px';
  }

  function syncPillUiState(pill, { open, pinned }) {
    if (!pill) return;
    pill.setAttribute('aria-expanded', open ? 'true' : 'false');
    pill.setAttribute('data-pinned', pinned ? '1' : '0');
  }

  function closePopover() {
    pinnedUid = null;
    if (activePill) {
      syncPillUiState(activePill, { open: false, pinned: false });
      activePill = null;
    }
    const pop = document.getElementById(POPOVER_ID);
    if (pop) pop.style.display = 'none';
  }

  function openPopoverForPill(pill, t, { pin = false } = {}) {
    if (hideTimer) clearTimeout(hideTimer);
    if (activePill && activePill !== pill) {
      syncPillUiState(activePill, { open: false, pinned: false });
    }
    activePill = pill;
    syncPillUiState(pill, { open: true, pinned: pin });
    const pop = ensurePopover();
    pop.dataset.atmUid = t.turnUid;
    renderPopover(pop, t);
    positionPopover(pill, pop);
  }

  function scheduleHide() {
    if (pinnedUid) return;
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (pinnedUid) return;
      closePopover();
    }, 200);
  }

  function findChatComposerRect() {
    const explicitSelectors = [
      '[data-testid="agent-input-box"]',
      '[data-testid="prompt-textarea"]',
      '.aislash-editor-container',
    ];
    for (const sel of explicitSelectors) {
      const el = document.querySelector(sel);
      if (el) {
        const r = el.getBoundingClientRect();
        if (r.width >= 180 && r.height >= 24 && r.bottom >= window.innerHeight * 0.4) {
          return { el, rect: r };
        }
      }
    }

    const editors = Array.from(document.querySelectorAll('[contenteditable="true"], textarea, .ProseMirror'));
    let best = null;
    for (const ed of editors) {
      const r = ed.getBoundingClientRect();
      if (r.width < 180 || r.height < 16) continue;
      if (r.bottom < window.innerHeight * 0.45) continue;
      let box = ed;
      for (let i = 0; i < 4 && box.parentElement; i += 1) {
        const pr = box.parentElement.getBoundingClientRect();
        if (pr.width >= r.width && pr.width <= window.innerWidth * 0.92 && pr.height <= 280) {
          box = box.parentElement;
        }
      }
      const br = box.getBoundingClientRect();
      if (!best || br.bottom > best.rect.bottom) {
        best = { el: box, rect: br };
      }
    }
    return best;
  }

  const INLINE_TAGS = new Set([
    'A', 'ABBR', 'B', 'CODE', 'DEL', 'EM', 'I', 'KBD', 'MARK', 'S', 'SMALL', 'STRONG', 'SUB', 'SUP', 'U',
  ]);

  function cleanTextWithoutPill(el) {
    if (!el) return '';
    let out = '';
    const walk = (node) => {
      if (!node) return;
      if (node.nodeType === 3) {
        out += node.nodeValue || '';
        return;
      }
      if (node.nodeType !== 1) return;
      const tag = (node.tagName || '').toUpperCase();
      if (tag === 'STYLE' || tag === 'SCRIPT' || tag === 'SVG' || tag === 'NOSCRIPT' || tag === 'TEMPLATE') {
        return;
      }
      if (node.classList?.contains(PILL_CLASS) || node.id === POPOVER_ID || node.id === 'ai-turn-meter-inline-pill') {
        return;
      }
      for (const ch of node.childNodes) walk(ch);
      if (!INLINE_TAGS.has(tag)) out += ' ';
    };
    walk(el);
    return out.replace(/\\s+/g, ' ').trim();
  }

  function findChatScrollContainer(cRect) {
    if (cachedScrollRoot && cachedScrollRoot.isConnected) {
      const r = cachedScrollRoot.getBoundingClientRect();
      if (r.width >= cRect.width * 0.72 && r.height >= 120 && r.top <= cRect.top && r.bottom <= window.innerHeight + 48) {
        return cachedScrollRoot;
      }
      cachedScrollRoot = null;
    }
    const candidates = Array.from(document.querySelectorAll('div, main, section'));
    let best = null;
    let bestScore = -Infinity;
    for (const el of candidates) {
      const style = window.getComputedStyle(el);
      if (!/(auto|scroll)/.test(style.overflowY)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < cRect.width * 0.72 || r.height < 120) continue;
      if (r.top > cRect.top || r.bottom > window.innerHeight + 48) continue;
      let depth = 0;
      for (let p = el.parentElement; p; p = p.parentElement) depth += 1;
      const hasOverflow = el.scrollHeight > el.clientHeight + 4 ? 10000 : 0;
      const score = hasOverflow + depth * 10 - (r.height > window.innerHeight * 0.96 ? 50 : 0);
      if (score > bestScore) {
        bestScore = score;
        best = el;
      }
    }
    cachedScrollRoot = best;
    return best;
  }

  function findAllAssistantFooters() {
    if (activeTool === 'codex') {
      const replies = Array.from(document.querySelectorAll(${JSON.stringify(CODEX_REPLY_SELECTOR)}));
      if (replies.length > 0) {
        const byTurn = new Map();
        for (const reply of replies) {
          const sessionId = reply.getAttribute('data-response-update-thread');
          const turnId = reply.getAttribute('data-response-update-turn');
          // The inner button group fades out on mouse leave. The outer row stays visible.
          const el = reply.querySelector('.turn-action-controls');
          if (!sessionId || !turnId || !el || !el.querySelector('button')) continue;
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          const turnUid = 'codex:' + sessionId + ':' + turnId;
          byTurn.set(turnUid, { el, turnUid, msgSig: turnUid, alignRight: false, isWideRow: false, isCompact: false });
        }
        return { footers: Array.from(byTurn.values()) };
      }
    }

    if (activeTool === 'antigravity') {
      const toolbars = Array.from(document.querySelectorAll('[data-testid="cascade-system-message-toolbar"]'));
      const hasAntigravityChatDom =
        toolbars.length > 0 || Boolean(document.querySelector('[data-testid="agent-response"], [data-turn-content]'));
      if (hasAntigravityChatDom) {
        const footers = [];
        const seenEls = new Set();
        for (const toolbar of toolbars) {
          const el = toolbar.querySelector(':scope > div') || toolbar;
          if (!el || seenEls.has(el)) continue;
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;

          let content = null;
          let cur = toolbar.parentElement;
          for (let i = 0; i < 6 && cur && cur !== document.body; i += 1) {
            if (cur.querySelectorAll('[data-testid="cascade-system-message-toolbar"]').length > 1) break;
            const responses = cur.querySelectorAll('[data-testid="agent-response"]');
            if (responses.length === 1) {
              content = responses[0];
              break;
            }
            if (responses.length > 1) break;
            cur = cur.parentElement;
          }
          if (!content) continue;

          seenEls.add(el);
          const responseParts = Array.from(content.querySelectorAll('[data-testid="planner-response-text"]'));
          const stepParts = responseParts.length === 0 ? Array.from(content.querySelectorAll('[data-step-index]')) : [];
          const primaryText = responseParts
            .map((part) => (part.innerText || cleanTextWithoutPill(part)).trim())
            .filter(Boolean)
            .join(' ');
          const fullText = (content.innerText || '').trim() || cleanTextWithoutPill(content);
          const contextText = primaryText || fullText;
          const sigSource =
            (stepParts.length > 0 &&
              (stepParts[stepParts.length - 1].innerText || cleanTextWithoutPill(stepParts[stepParts.length - 1])).trim()) ||
            contextText;
          footers.push({
            el,
            contextText,
            msgSig: normalizeMatchText(sigSource).slice(0, 64) || sigSource.slice(0, 64),
            strictPreview: true,
            alignRight: true,
            insertAfterActionGroup: true,
            isWideRow: rect.width >= 340,
            isCompact: rect.width > 0 && rect.width < 340,
          });
        }
        return { footers };
      }
    }

    if (activeTool === 'devin') {
      // Devin renders each assistant reply as [data-testid="transcript-agent-message"].
      // The last reply of a completed turn is followed by a sibling feedback row
      // (thumbs up/down on the left, action icons on the right). The pill belongs inside
      // that row, right after the thumbs buttons. While the turn is still in progress
      // no row exists yet, so the pill falls back to the end of the message container.
      const findDevinFeedbackGroup = (msg) => {
        const sib = msg.nextElementSibling;
        if (!sib || sib.tagName !== 'DIV' || sib.hasAttribute('data-testid')) return null;
        let row = null;
        for (const child of sib.children) {
          const cls = String(child.className || '');
          if (cls.includes('justify-between') && cls.includes('flex-row')) {
            row = child;
            break;
          }
        }
        if (!row) return null;
        const left = Array.from(row.children).find((c) => c.tagName === 'DIV');
        if (!left) return null;
        const iconBtns = Array.from(left.querySelectorAll('button')).filter(
          (b) => b.querySelector('svg') && !(b.innerText || '').trim()
        );
        if (iconBtns.length < 2) return null;
        return left;
      };
      // While a turn is in progress, Devin shows a persistent activity indicator at the
      // bottom of the transcript ("✦ Thinking …"): a flex row ending in an sr-only
      // "In progress" label. It survives phase changes and never virtualizes, so it is
      // the natural inline home for the pill; without it the pill falls back to the end
      // of the message container. Sidebar session rows carry the same sr-only label, so
      // candidates must sit inside the transcript column.
      const findDevinLiveStatusMount = () => {
        let best = null;
        for (const s of document.querySelectorAll('span.sr-only')) {
          if ((s.innerText || '').trim() !== 'In progress') continue;
          const row = s.closest('div.flex.items-start') || s.parentElement;
          if (!row) continue;
          if (row.closest('div.worklog-group')) continue;
          const r = row.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0 || r.left < 300) continue;
          if (!best || r.top > best.top) best = { row, top: r.top };
        }
        return best ? best.row : null;
      };
      // While a worklog segment is active, the status instead shows inside the segment's
      // own header row ("Navigating · 43s +6 −26"). The pill rides after its stats.
      const findDevinEventHeaderMount = () => {
        const groups = Array.from(document.querySelectorAll('div.worklog-group'));
        for (let i = groups.length - 1; i >= 0; i--) {
          const h = Array.from(groups[i].children).find(
            (c) => c.classList && c.classList.contains('group/event-header')
          );
          if (!h) continue;
          const r = h.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) continue;
          const txt = (h.innerText || '').trim();
          if (/^worked for/i.test(txt)) continue;
          if (!/in progress/i.test(txt)) continue;
          const inner = Array.from(h.querySelectorAll('span')).find((s) => {
            const cls = String(s.className || '');
            return cls.includes('items-center') && cls.includes('gap-2') && cls.includes('whitespace-nowrap');
          });
          return inner || h;
        }
        return null;
      };
      const msgs = Array.from(document.querySelectorAll('[data-testid="transcript-agent-message"]'));
      let lastVisibleMsg = null;
      for (const msg of msgs) {
        if (msg.closest('[data-pending="true"]') || msg.querySelector('[data-pending-reply]')) continue;
        const r = msg.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) lastVisibleMsg = msg;
      }
      const footers = [];
      for (const msg of msgs) {
        if (msg.closest('[data-pending="true"]') || msg.querySelector('[data-pending-reply]')) continue;
        const rect = msg.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        const contextText = cleanTextWithoutPill(msg);
        if (!contextText) continue;
        const feedbackGroup = findDevinFeedbackGroup(msg);
        let mountEl = feedbackGroup || null;
        let inRow = Boolean(feedbackGroup);
        if (!mountEl && msg === lastVisibleMsg) {
          const statusMount = findDevinLiveStatusMount() || findDevinEventHeaderMount();
          if (statusMount) {
            mountEl = statusMount;
            inRow = true;
          }
        }
        if (!mountEl) mountEl = msg;
        footers.push({
          el: mountEl,
          contextText,
          msgSig: normalizeMatchText(contextText).slice(0, 64),
          strictPreview: true,
          alignRight: true,
          isWideRow: false,
          isCompact: inRow || (rect.width > 0 && rect.width < 340),
          inActionRow: inRow,
        });
      }
      return { scrollRoot: null, footers };
    }

    const composerInfo = findChatComposerRect();
    if (!composerInfo) return { scrollRoot: null, footers: [] };

    const cEl = composerInfo.el;
    const cRect = composerInfo.rect;
    const scrollRoot = findChatScrollContainer(cRect);
    const scope = scrollRoot || document;
    const minTop = scrollRoot ? scrollRoot.getBoundingClientRect().top - 12000 : 44;
    const candidates = Array.from(scope.querySelectorAll('div, footer'));

    const raw = [];
    for (const el of candidates) {
      if (el.id === POPOVER_ID || el.classList?.contains(PILL_CLASS)) continue;
      if (cEl.contains(el) || el.contains(cEl)) continue;
      if (el.closest('pre, code, nav, aside, header, [data-pending="true"], [role="tablist"], [role="menubar"], [role="navigation"]')) {
        continue;
      }

      const isIdeChat = activeTool === 'cursor' || activeTool === 'codebuddy' || activeTool === 'devin';
      const isExplicitCursorFooter =
        activeTool === 'cursor' &&
        (el.classList?.contains('agent-transcript-turn-actions') ||
          el.classList?.contains('agent-transcript-turn-actions-trailing'));

      const rect = el.getBoundingClientRect();
      if (rect.left < cRect.left - 64 || rect.right > cRect.right + 64) continue;
      if (rect.width < (isExplicitCursorFooter ? 40 : 70) || rect.width > cRect.width + 64) continue;
      if (rect.height < 16 || rect.height > 56) continue;
      if (rect.top < minTop || rect.bottom > cRect.top + 8) continue;

      const btns = Array.from(el.querySelectorAll('button'));
      const minBtns = isExplicitCursorFooter ? 1 : isIdeChat ? 2 : 3;
      if (btns.length < minBtns || btns.length > 7) continue;
      const svgBtns = btns.filter((b) => b.querySelector('svg, .codicon, [data-icon-name], .ui-icon'));
      if (svgBtns.length < (isExplicitCursorFooter ? 1 : 2)) continue;

      const style = window.getComputedStyle(el);
      if (!style.display.includes('flex') || style.flexDirection.startsWith('column')) continue;
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;

      const text = cleanTextWithoutPill(el);
      if (text.length > 48) continue;

      const hasTimeHint = /(?:just now|ago|刚刚|秒前|分钟前|小时前|星期|今天|昨天|\\d{1,2}:\\d{2}|\\d+[smh])/i.test(text);
      if (isIdeChat && btns.length === 2 && !hasTimeHint && !isExplicitCursorFooter) continue;

      const firstBtnOffset = btns[0].getBoundingClientRect().left - rect.left;
      const alignRight = isIdeChat && style.justifyContent !== 'flex-end' && firstBtnOffset <= 24;

      const score =
        (isExplicitCursorFooter && el.classList?.contains('agent-transcript-turn-actions') ? 1000 : 0) +
        (hasTimeHint ? 2000 : 0) +
        (btns.length >= 3 && btns.length <= 6 ? 600 : 0) +
        Math.round(rect.width * 0.2) -
        Math.round(rect.height);

      raw.push({
        el,
        rect,
        score,
        alignRight,
        isWideRow: rect.width >= cRect.width * 0.55,
        isCompact: rect.width < 340,
      });
    }

    // Keep one canonical action bar per message reply (avoid nested wrapper duplication)
    raw.sort((a, b) => b.score - a.score);
    const deduped = [];
    for (const cand of raw) {
      const overlaps = deduped.some((kept) => {
        if (kept.el.contains(cand.el) || cand.el.contains(kept.el)) return true;
        return (
          Math.abs(kept.rect.top - cand.rect.top) <= 12 &&
          Math.abs(kept.rect.bottom - cand.rect.bottom) <= 12
        );
      });
      if (!overlaps) deduped.push(cand);
    }

    deduped.sort((a, b) => a.rect.top - b.rect.top);
    const footerEls = deduped.map((d) => d.el);

    for (const f of deduped) {
      const vRow = f.el.closest?.('.virtualized-composer-messages-row');
      if (vRow && vRow.parentElement) {
        const chunks = [];
        let totalLen = 0;
        let prev = vRow.previousElementSibling;
        for (let i = 0; i < 16 && prev && totalLen < 2500; i += 1) {
          if (footerEls.some((fe) => prev === fe || prev.contains(fe))) break;
          const hasHumanMarker =
            prev.getAttribute?.('data-human-row') === 'true' ||
            Boolean(prev.querySelector?.('[data-human-row="true"]'));
          if (hasHumanMarker && activeTool === 'cursor') break;
          const txt = cleanTextWithoutPill(prev);
          if (txt) {
            chunks.unshift(txt);
            totalLen += txt.length;
          }
          if (hasHumanMarker) break;
          prev = prev.previousElementSibling;
        }
        f.contextText = chunks.join(' ');
        f.msgSig = f.contextText.slice(0, 64);
        continue;
      }
      let msgBox = f.el.parentElement;
      let cur = msgBox;
      for (let i = 0; i < 5 && cur && cur !== scrollRoot && cur !== document.body; i += 1) {
        const containedFooters = footerEls.filter((fe) => cur.contains(fe));
        if (containedFooters.length > 1) break;
        msgBox = cur;
        cur = cur.parentElement;
      }
      f.contextText = cleanTextWithoutPill(msgBox);
      f.msgSig = f.contextText.slice(0, 64);
    }

    return { scrollRoot, footers: deduped };
  }

  function normalizeMatchText(s) {
    return String(s || '')
      .replace(/!\\[([^\\]]*)\\]\\([^)]*\\)/g, '$1')
      .replace(/\\[([^\\]]+)\\]\\([^)]*\\)/g, '$1')
      .replace(/[\\x60*]+|~~/g, '')
      .replace(/(?:^|\\s)(?:#{1,6}|>+|-+|\\d+\\.)(?=\\s|$)/g, ' ')
      .replace(/[_|>#\\[\\]]+/g, ' ')
      .replace(/\\s+/g, ' ')
      .replace(/\\s+([，。！？；：、,.!?;:）)】》”’」])/g, '$1')
      .replace(/([（(【《“‘「])\\s+/g, '$1')
      .trim();
  }

  function prepareMatchEntry(text) {
    const raw = typeof text === 'string' ? text : '';
    if (!raw) return { raw: '', norm: '', compact: '' };
    const norm = normalizeMatchText(raw);
    return {
      raw,
      norm,
      compact: norm.length >= 12 ? norm.replace(/\\s+/g, '') : '',
    };
  }

  function matchPreparedPreview(ctxEntry, preEntry) {
    if (!ctxEntry?.raw || !preEntry?.raw || preEntry.norm.length < 4) return false;
    if (ctxEntry.raw.includes(preEntry.raw)) return true;
    const normCtx = ctxEntry.norm;
    const normPre = preEntry.norm;
    if (normCtx.includes(normPre)) return true;
    if (normPre.length >= 24 && normCtx.includes(normPre.slice(0, 24))) return true;
    if (normPre.length >= 12 && normCtx.includes(normPre.slice(-Math.min(24, normPre.length)))) return true;
    const compactCtx = ctxEntry.compact;
    const compactPre = preEntry.compact;
    if (compactPre.length >= 12 && compactCtx.length >= compactPre.length) {
      if (compactCtx.includes(compactPre)) return true;
      if (compactPre.length >= 24 && compactCtx.includes(compactPre.slice(0, 24))) return true;
      if (compactCtx.includes(compactPre.slice(-Math.min(24, compactPre.length)))) return true;
    }
    return false;
  }

  function matchPreview(contextText, preview) {
    return matchPreparedPreview(prepareMatchEntry(contextText), prepareMatchEntry(preview));
  }

  function assignTurnsToFooters(footers, turns) {
    const urlMatch = window.location.pathname.match(/^\\/c\\/([a-f0-9-]{8,})/i);
    const urlSessionId = urlMatch ? urlMatch[1] : null;
    let pool = urlSessionId ? turns.filter((t) => t.sessionId === urlSessionId) : turns.slice();
    if (pool.length === 0) return new Map();

    if (activeTool === 'cursor') {
      // Virtualized rows have no stable turn ID. Both the record and its footer must be unique.
      const previews = pool.map(turn => ({ turn, text: normalizeMatchText(turn.replyPreview) }))
        .filter(({ text }) => text.length >= 4);
      const matches = new Map();
      const candidateCounts = new Map();
      for (const footer of footers) {
        const context = normalizeMatchText(footer.contextText);
        const hits = previews.filter(({ text }) => context.includes(text));
        for (const { turn } of hits) candidateCounts.set(turn.turnUid, (candidateCounts.get(turn.turnUid) || 0) + 1);
        if (hits.length === 1) matches.set(footer, hits[0].turn);
      }
      for (const [footer, turn] of matches) {
        if (candidateCounts.get(turn.turnUid) !== 1) matches.delete(footer);
      }
      return new Set(Array.from(matches.values(), turn => turn.sessionId)).size > 1 ? new Map() : matches;
    }

    const assignedByFooter = new Map();
    const usedTurnUids = new Set();
    let detectedSessionId = urlSessionId;

    // Pass 1: exact text preview match (prioritize longer previews)
    const preparedFooters = new Map();
    for (const f of footers) {
      preparedFooters.set(f, prepareMatchEntry(f.contextText));
    }
    const preparedPool = pool
      .filter((t) => typeof t.replyPreview === 'string' && t.replyPreview.length >= 4)
      .map((t) => ({ turn: t, pre: prepareMatchEntry(t.replyPreview) }))
      .filter((item) => item.pre.norm.length >= 4)
      .sort(
        (a, b) =>
          b.turn.replyPreview.length - a.turn.replyPreview.length ||
          (b.turn.completedAtMs || 0) - (a.turn.completedAtMs || 0)
      );

    for (const f of footers) {
      const ctxEntry = preparedFooters.get(f);
      const hitItem = preparedPool.find(
        (item) => !usedTurnUids.has(item.turn.turnUid) && matchPreparedPreview(ctxEntry, item.pre)
      );
      if (hitItem) {
        assignedByFooter.set(f, hitItem.turn);
        usedTurnUids.add(hitItem.turn.turnUid);
      }
    }

    if (!detectedSessionId && assignedByFooter.size > 0) {
      const sessionStats = new Map();
      for (const hit of assignedByFooter.values()) {
        const cur = sessionStats.get(hit.sessionId) || { count: 0, maxLen: 0, latestMs: 0 };
        cur.count += 1;
        cur.maxLen = Math.max(cur.maxLen, (hit.replyPreview || '').length);
        cur.latestMs = Math.max(cur.latestMs, hit.completedAtMs || 0);
        sessionStats.set(hit.sessionId, cur);
      }
      let bestSid = null;
      let bestStat = null;
      for (const [sid, st] of sessionStats.entries()) {
        if (
          !bestStat ||
          st.count > bestStat.count ||
          (st.count === bestStat.count && st.maxLen > bestStat.maxLen) ||
          (st.count === bestStat.count &&
            st.maxLen === bestStat.maxLen &&
            st.latestMs > bestStat.latestMs)
        ) {
          bestSid = sid;
          bestStat = st;
        }
      }
      detectedSessionId = bestSid;
    }

    if (detectedSessionId) {
      pool = pool.filter((t) => t.sessionId === detectedSessionId);
      let evicted = false;
      for (const [f, t] of Array.from(assignedByFooter.entries())) {
        if (t.sessionId !== detectedSessionId) {
          assignedByFooter.delete(f);
          usedTurnUids.delete(t.turnUid);
          evicted = true;
        }
      }
      if (evicted) {
        const scopedPreparedPool = preparedPool.filter((item) => item.turn.sessionId === detectedSessionId);
        for (const f of footers) {
          if (assignedByFooter.has(f)) continue;
          const ctxEntry = preparedFooters.get(f);
          const hitItem = scopedPreparedPool.find(
            (item) => !usedTurnUids.has(item.turn.turnUid) && matchPreparedPreview(ctxEntry, item.pre)
          );
          if (hitItem) {
            assignedByFooter.set(f, hitItem.turn);
            usedTurnUids.add(hitItem.turn.turnUid);
          }
        }
      }
    }

    // Pass 2: preserve already-mounted turn pins when the message wrapper wasn't recycled
    for (const f of footers) {
      if (assignedByFooter.has(f)) continue;
      const existingPill = f.el.querySelector(':scope > .' + PILL_CLASS);
      const prevUid = existingPill?.dataset?.atmTurnUid;
      const prevSig = f.el.dataset?.atmMsgSig || '';
      if (prevUid && !usedTurnUids.has(prevUid) && prevSig === f.msgSig) {
        const found = pool.find(
          (t) => t.turnUid === prevUid && (!detectedSessionId || t.sessionId === detectedSessionId)
        );
        if (found) {
          assignedByFooter.set(f, found);
          usedTurnUids.add(found.turnUid);
          if (!detectedSessionId) {
            detectedSessionId = found.sessionId;
            pool = pool.filter((t) => t.sessionId === detectedSessionId);
          }
        }
      }
    }

    // Antigravity virtualizes older replies. Its visible row order alone cannot identify a turn.
    if (footers[0]?.strictPreview) return assignedByFooter;

    // Pass 3: align remaining session turns chronologically bottom-up within anchored segments
    let workspaceSessionId = null;
    if (!detectedSessionId && !urlSessionId) {
      const rawTitle = (document.title || '').split(' [')[0].split(' — ')[0].trim();
      const wsMatch = rawTitle
        ? pool.find((t) => typeof t.workspacePath === 'string' && t.workspacePath.split('/').pop() === rawTitle)
        : null;
      if (wsMatch) workspaceSessionId = wsMatch.sessionId;
      else if (new Set(pool.map((t) => t.sessionId)).size === 1) workspaceSessionId = pool[0]?.sessionId;
    }
    const activeSessionId =
      detectedSessionId ||
      workspaceSessionId ||
      (!urlSessionId && pool.every((t) => !t.replyPreview) ? pool[0]?.sessionId : null);
    if (activeSessionId) {
      const sessionTurns = pool
        .filter((t) => t.sessionId === activeSessionId)
        .sort((a, b) => (a.completedAtMs || 0) - (b.completedAtMs || 0));

      const anchorIndices = [];
      for (let i = 0; i < footers.length; i += 1) {
        if (assignedByFooter.has(footers[i])) anchorIndices.push(i);
      }

      if (anchorIndices.length === 0) {
        const unusedTurns = sessionTurns.filter((t) => !usedTurnUids.has(t.turnUid));
        let fi = footers.length - 1;
        let ti = unusedTurns.length - 1;
        while (fi >= 0 && ti >= 0) {
          assignedByFooter.set(footers[fi], unusedTurns[ti]);
          usedTurnUids.add(unusedTurns[ti].turnUid);
          fi -= 1;
          ti -= 1;
        }
      } else {
        const segStarts = [-1, ...anchorIndices];
        const segEnds = [...anchorIndices, footers.length];
        for (let s = 0; s < segStarts.length; s += 1) {
          const leftIdx = segStarts[s];
          const rightIdx = segEnds[s];
          if (rightIdx - leftIdx <= 1) continue;
          const lowerTurn = leftIdx >= 0 ? assignedByFooter.get(footers[leftIdx]) : null;
          const upperTurn = rightIdx < footers.length ? assignedByFooter.get(footers[rightIdx]) : null;
          const lowerMs = lowerTurn ? lowerTurn.completedAtMs || 0 : -Infinity;
          const upperMs = upperTurn ? upperTurn.completedAtMs || 0 : Infinity;
          if (lowerMs > upperMs) continue;

          const segFooters = footers.slice(leftIdx + 1, rightIdx);
          const segTurns = sessionTurns.filter((t) => {
            if (usedTurnUids.has(t.turnUid)) return false;
            const ms = t.completedAtMs || 0;
            return ms >= lowerMs && ms <= upperMs;
          });
          let fi = segFooters.length - 1;
          let ti = segTurns.length - 1;
          while (fi >= 0 && ti >= 0) {
            assignedByFooter.set(segFooters[fi], segTurns[ti]);
            usedTurnUids.add(segTurns[ti].turnUid);
            fi -= 1;
            ti -= 1;
          }
        }
      }
    }

    return assignedByFooter;
  }

  function findAntigravityActionGroup(row) {
    let fallback = null;
    let best = null;
    let bestButtonCount = 0;
    for (const child of Array.from(row.children || [])) {
      if (child.classList?.contains(PILL_CLASS)) continue;
      if (!fallback && child.tagName === 'DIV') fallback = child;
      const buttonCount = child.querySelectorAll ? child.querySelectorAll('button').length : 0;
      if (buttonCount > bestButtonCount) {
        best = child;
        bestButtonCount = buttonCount;
      }
    }
    return best || fallback;
  }

  function placePill(f, pill) {
    if (f.insertAfterActionGroup) {
      const anchor = findAntigravityActionGroup(f.el);
      if (anchor && anchor !== pill) {
        if (anchor.nextElementSibling !== pill) f.el.insertBefore(pill, anchor.nextElementSibling);
      } else if (f.el.lastElementChild !== pill) {
        f.el.appendChild(pill);
      }
      return;
    }
    if (f.alignRight) {
      if (f.el.lastElementChild !== pill) f.el.appendChild(pill);
    } else if (f.el.firstElementChild !== pill) {
      f.el.insertBefore(pill, f.el.firstChild);
    }
  }

  function createPillElement() {
    const pill = document.createElement('span');
    pill.className = PILL_CLASS;
    pill.setAttribute('role', 'button');
    pill.setAttribute('tabindex', '0');
    pill.setAttribute('aria-expanded', 'false');
    pill.setAttribute('data-pinned', '0');
    const previewOpen = () => {
      if (pinnedUid) return;
      if (hideTimer) clearTimeout(hideTimer);
      const uid = pill.dataset.atmTurnUid;
      const t = uid ? turnsByUid.get(uid) : null;
      if (!t) return;
      openPopoverForPill(pill, t, { pin: false });
    };
    const togglePin = (e) => {
      e?.stopPropagation?.();
      if (hideTimer) clearTimeout(hideTimer);
      const uid = pill.dataset.atmTurnUid;
      const t = uid ? turnsByUid.get(uid) : null;
      if (!t) return;
      const pop = ensurePopover();
      if (pinnedUid === uid && pop.style.display === 'block') {
        closePopover();
      } else {
        pinnedUid = uid;
        openPopoverForPill(pill, t, { pin: true });
      }
    };
    pill.addEventListener('mouseenter', previewOpen);
    pill.addEventListener('mouseleave', () => scheduleHide());
    pill.addEventListener('focus', previewOpen);
    pill.addEventListener('blur', () => scheduleHide());
    pill.addEventListener('click', togglePin);
    pill.addEventListener('keydown', (e) => {
      if (e?.key === 'Enter' || e?.key === ' ') {
        e.preventDefault?.();
        togglePin(e);
      }
    });
    return pill;
  }

  function matchingTurns(footers) {
    return footers[0]?.turnUid
      ? new Map(footers.map((footer) => [footer, turnsByUid.get(footer.turnUid)]))
      : assignTurnsToFooters(footers, allTurns);
  }

  function mountAllTurns() {
    if (cleanedUp || allTurns.length === 0 || !document.body) return;
    ensureStyles();

    const { footers } = findAllAssistantFooters();
    const assigned = matchingTurns(footers);
    const currentFooters = new Set(footers.map((footer) => footer.el));
    for (const pill of document.querySelectorAll('.' + PILL_CLASS)) {
      if (!currentFooters.has(pill.parentElement)) {
        if (pill === activePill) closePopover();
        pill.remove();
      }
    }
    for (const f of footers) {
      const t = assigned.get(f);
      let pill = f.el.querySelector(':scope > .' + PILL_CLASS);
      if (!t) {
        if (pill) {
          if (pill === activePill) closePopover();
          pill.remove();
        }
        continue;
      }
      if (!pill) pill = createPillElement();
      placePill(f, pill);
      const alignVal = f.alignRight ? 'right' : 'left';
      if (pill.getAttribute('data-align') !== alignVal) pill.setAttribute('data-align', alignVal);
      const wideVal = f.isWideRow ? '1' : '0';
      if (pill.getAttribute('data-wide-row') !== wideVal) pill.setAttribute('data-wide-row', wideVal);
      const compactVal = f.isCompact ? '1' : '0';
      if (pill.getAttribute('data-compact') !== compactVal) pill.setAttribute('data-compact', compactVal);
      const inRowVal = f.inActionRow ? '1' : '0';
      if (pill.getAttribute('data-in-row') !== inRowVal) pill.setAttribute('data-in-row', inRowVal);
      const afterActionsVal = f.insertAfterActionGroup ? '1' : '0';
      if (pill.getAttribute('data-after-actions') !== afterActionsVal) pill.setAttribute('data-after-actions', afterActionsVal);
      if (f.el.dataset.atmMsgSig !== f.msgSig) f.el.dataset.atmMsgSig = f.msgSig;

      const sig = [
        t.turnUid,
        t.totalInputTokens,
        t.cacheReadTokens,
        t.outputTokens,
        t.tps,
        resolveTurnCostUsd(t) ?? '',
      ].join(':');

      if (pill.dataset.atmRenderSig !== sig || !pill.firstChild) {
        pill.dataset.atmTurnUid = t.turnUid;
        pill.dataset.atmRenderSig = sig;
        renderPillContents(pill, t);
      }
    }
  }

  window.__aiTurnMeterMountReport = () => {
    if (!document.body || cleanedUp || !activeTool) return null;
    const { footers } = findAllAssistantFooters();
    const assigned = matchingTurns(footers);
    const sessions = new Set();
    const urlSession = window.location.pathname.match(/^\\/c\\/([a-f0-9-]{8,})(?:\\/|$)/i)?.[1];
    if (urlSession) sessions.add(urlSession);
    let mountedCount = 0;
    for (const footer of footers) {
      if (footer.turnUid) sessions.add(footer.turnUid.split(':')[1]);
      const pill = footer.el.querySelector(':scope > .' + PILL_CLASS);
      const turn = assigned.get(footer);
      if (turn && pill?.firstChild && pill.dataset.atmTurnUid === turn.turnUid) {
        mountedCount++;
        sessions.add(turn.sessionId);
      }
    }
    return { sessionId: sessions.size === 1 ? [...sessions][0] : null, replyCount: footers.length, mountedCount };
  };

  function scheduleRemount() {
    if (remountTimer || allTurns.length === 0) return;
    remountTimer = setTimeout(() => {
      remountTimer = null;
      mountAllTurns();
    }, 220);
  }

  window.__aiTurnMeterUpdateTurns = (turns, tool) => {
    if (!Array.isArray(turns)) return;
    if (tool) activeTool = tool;
    else if (turns[0]?.tool) activeTool = turns[0].tool;
    allTurns = turns;
    turnsByUid.clear();
    for (const t of turns) {
      if (t?.turnUid) turnsByUid.set(t.turnUid, t);
    }
    if (turns.length === 0) {
      removeAllExisting();
      return;
    }
    mountAllTurns();
    if (followUpTimer) clearTimeout(followUpTimer);
    followUpTimer = setTimeout(() => {
      followUpTimer = null;
      mountAllTurns();
    }, 450);
  };

  window.__aiTurnMeterUpdate = (turn) => {
    window.__aiTurnMeterUpdateTurns(turn ? [turn] : []);
  };

  function isSelfNode(node) {
    return Boolean(
      node &&
        (node.id === POPOVER_ID ||
          node.id === STYLE_ID ||
          node.id === 'ai-turn-meter-inline-pill' ||
          node.classList?.contains(PILL_CLASS) ||
          node.closest?.('.' + PILL_CLASS + ', #' + POPOVER_ID))
    );
  }

  const obs = new MutationObserver((mutations) => {
    if (allTurns.length === 0) return;
    const onlySelf = mutations.every((m) => {
      if (isSelfNode(m.target)) return true;
      const changedCount = (m.addedNodes?.length || 0) + (m.removedNodes?.length || 0);
      if (changedCount === 0) return false;
      for (const n of m.addedNodes || []) {
        if (!isSelfNode(n)) return false;
      }
      for (const n of m.removedNodes || []) {
        if (!isSelfNode(n)) return false;
      }
      return true;
    });
    if (onlySelf) return;
    scheduleRemount();
  });
  // A push can land right after a navigation commits, before <body> exists.
  const startObserving = () => {
    if (!document.body) return false;
    obs.observe(document.body, { childList: true, subtree: true });
    scheduleRemount();
    return true;
  };
  const handleDocClick = (e) => {
    if (!pinnedUid) return;
    const target = e?.target;
    if (target?.closest?.('.' + PILL_CLASS + ', #' + POPOVER_ID)) return;
    closePopover();
  };
  const handleDocKeydown = (e) => {
    if (e?.key !== 'Escape') return;
    const pop = document.getElementById(POPOVER_ID);
    if (pop && pop.style.display === 'block') {
      closePopover();
    }
  };
  if (!startObserving()) document.addEventListener('DOMContentLoaded', startObserving, { once: true });
  document.addEventListener('scroll', scheduleRemount, { capture: true, passive: true });
  document.addEventListener('click', handleDocClick);
  document.addEventListener('keydown', handleDocKeydown);

  window.__aiTurnMeterCleanup = () => {
    cleanedUp = true;
    pinnedUid = null;
    cachedScrollRoot = null;
    if (hideTimer) clearTimeout(hideTimer);
    if (remountTimer) clearTimeout(remountTimer);
    if (followUpTimer) {
      clearTimeout(followUpTimer);
      followUpTimer = null;
    }
    obs.disconnect();
    document.removeEventListener('DOMContentLoaded', startObserving);
    document.removeEventListener('scroll', scheduleRemount, { capture: true });
    document.removeEventListener('click', handleDocClick);
    document.removeEventListener('keydown', handleDocKeydown);
    document.getElementById(STYLE_ID)?.remove();
    removeAllExisting();
  };

  removeAllExisting();
})();`;
}

const WS_OPEN = 1;
/** A watcher socket must stay up this long before its reconnect backoff resets. */
const WATCHER_HEALTHY_AFTER_MS = 5000;

function hashTurnsSig(sig) {
  return createHash('sha1').update(sig).digest('hex').slice(0, 16);
}

/**
 * Tiny expression that throws unless the page still runs the current runtime with the given
 * turns signature, so `evaluateOnTarget` doubles as a cheap "is the pill still there?" check.
 */
export function buildRuntimeProbeExpression(sigHash) {
  return `if (window.__aiTurnMeterVersion !== ${CDP_RUNTIME_VERSION} || window.__aiTurnMeterPushSig !== ${JSON.stringify(sigHash)}) { throw new Error('ai-turn-meter runtime missing'); }`;
}

/**
 * Multi-host loopback CDP inline pill injector.
 *
 * Discovery polls `/json/list` every `pollIntervalMs`, which naturally survives app restarts,
 * changed target ids and changed ports. Once started, every eligible target also gets a
 * persistent watcher socket subscribed to Page lifecycle events, so a reload, navigation or
 * renderer crash re-injects within a fraction of a second instead of waiting for the next turn.
 * Watchers reconnect with exponential backoff, and cached targets are re-verified with a tiny
 * probe every `revalidateMs` in case an event was missed. Injection itself is idempotent.
 */
export class CdpInlineInjector {
  constructor({
    specs = getDefaultCdpSpecs(),
    getTurnForTool = null,
    getTurnsForTool = null,
    getTurnsByUid = null,
    getTurnsForSession = null,
    shouldPushTool = null,
    pollIntervalMs = 3000,
    emptyPollBackoffMaxMs = 15_000,
    healthyPollIntervalMs = 9_000,
    watchTargets = true,
    revalidateMs = 30_000,
    reconnectBaseMs = 500,
    reconnectMaxMs = 30_000,
    navigationPushDelayMs = 150,
    evaluateTimeoutMs = 1400,
    nowFn = () => Date.now(),
    WebSocketImpl = globalThis.WebSocket,
  } = {}) {
    this.specs = specs;
    this.getTurnForTool = getTurnForTool;
    this.getTurnsForTool = getTurnsForTool;
    this.getTurnsByUid = getTurnsByUid;
    this.getTurnsForSession = getTurnsForSession;
    this.shouldPushTool = shouldPushTool;
    this.pollIntervalMs = pollIntervalMs;
    this.emptyPollBackoffMaxMs = emptyPollBackoffMaxMs;
    this.healthyPollIntervalMs = healthyPollIntervalMs;
    this.watchTargets = watchTargets;
    this.revalidateMs = revalidateMs;
    this.reconnectBaseMs = reconnectBaseMs;
    this.reconnectMaxMs = reconnectMaxMs;
    this.navigationPushDelayMs = navigationPushDelayMs;
    this.evaluateTimeoutMs = evaluateTimeoutMs;
    this.nowFn = nowFn;
    this.WebSocketImpl = WebSocketImpl;
    this.running = false;
    this.timer = null;
    /** targetKey -> { sig, url, verifiedAtMs } for targets that currently hold our runtime. */
    this.lastPushedByTarget = new Map();
    /** targetKey -> bumped on every invalidation, so an in-flight push cannot re-cache a dead document. */
    this.targetEpochs = new Map();
    /** targetKey -> persistent Page-event watcher. */
    this.watchers = new Map();
    /** tool -> promise of the last queued push or cleanup for that tool. */
    this.pushChains = new Map();
    /** tool -> debounce timer for event-driven pushes. */
    this.pendingPushTimers = new Map();
    /** tool -> cumulative injection/discovery health counters. */
    this.statsByTool = new Map();
    /** Adaptive backoff state when no CDP targets exist or all targets have open healthy watchers. */
    this.emptyStreakByTool = new Map();
    this.nextPollAtByTool = new Map();
    this.runtimeSource = buildInjectedRuntimeSource();
  }

  getToolStats(tool) {
    let stats = this.statsByTool.get(tool);
    if (!stats) {
      stats = {
        tool,
        pushAttempts: 0,
        pushSuccesses: 0,
        pushFailures: 0,
        emptyPushes: 0,
        noopPushes: 0,
        targetAttempts: 0,
        targetSuccesses: 0,
        targetFailures: 0,
        probeAttempts: 0,
        probeFailures: 0,
        lastTargetCount: 0,
        lastPushAtMs: null,
        lastSuccessAtMs: null,
        lastFailureAtMs: null,
        lastError: null,
      };
      this.statsByTool.set(tool, stats);
    }
    return stats;
  }

  getStats() {
    const tools = new Set(this.specs.map((spec) => spec.tool));
    for (const tool of this.statsByTool.keys()) tools.add(tool);
    return Object.fromEntries(Array.from(tools).sort().map((tool) => {
      const base = { ...this.getToolStats(tool) };
      const prefix = `${tool}:`;
      let watchersTotal = 0;
      let watchersOpen = 0;
      for (const w of this.watchers.values()) {
        if (w.tool !== tool) continue;
        watchersTotal += 1;
        if (w.open) watchersOpen += 1;
      }
      let injectedTargets = 0;
      for (const key of this.lastPushedByTarget.keys()) {
        if (key.startsWith(prefix)) injectedTargets += 1;
      }
      return [tool, {
        ...base,
        watchersTotal,
        watchersOpen,
        injectedTargets,
      }];
    }));
  }

  resolvePort(spec, { listeningPorts = null, isListening = null } = {}) {
    const checkPort = (p) => {
      if (typeof isListening === 'function') return Boolean(isListening(p));
      if (listeningPorts instanceof Set) return listeningPorts.has(p);
      return true;
    };
    return getCdpCandidatePorts(spec).find(checkPort) ?? null;
  }

  async findTargets(port) {
    return fetchCdpTargets(port, 900);
  }

  async findTargetsForSpec(spec) {
    const primaryPort = this.resolvePort(spec);
    if (!primaryPort) return [];
    const primaryTargets = await this.findTargets(primaryPort);
    if (primaryTargets.length > 0) return primaryTargets;
    const fallbackPort =
      typeof spec.port === 'number' && spec.port > 0 && spec.port <= 65535 ? spec.port : null;
    if (fallbackPort && fallbackPort !== primaryPort) {
      return this.findTargets(fallbackPort);
    }
    return [];
  }

  targetKey(tool, target) {
    return `${tool}:${target.id || target.webSocketDebuggerUrl}`;
  }

  /**
   * Evaluate `expression` in the target; resolves true only when it ran without throwing.
   * Reuses the target's watcher socket when one is open (keeps evaluation ordered with the
   * page events on that socket), otherwise opens a one-shot socket.
   */
  async evaluateOnTarget(wsUrl, expression) {
    return Boolean(await this.evaluateTarget(wsUrl, expression));
  }

  async evaluateTarget(wsUrl, expression) {
    const watcher = this.findOpenWatcher(wsUrl);
    const msg = watcher
      ? await this.sendWatcher(watcher, 'Runtime.evaluate', { expression, returnByValue: true })
      : await this.evaluateOnce(wsUrl, expression);
    return msg && !msg.error && !msg.result?.exceptionDetails ? msg.result?.result ?? {} : null;
  }

  evaluateOnce(wsUrl, expression) {
    return new Promise((resolve) => {
      let settled = false;
      let timeout = null;
      const done = (val) => {
        if (settled) return;
        settled = true;
        if (timeout) clearTimeout(timeout);
        resolve(val);
      };
      let ws;
      try {
        ws = new this.WebSocketImpl(wsUrl);
      } catch {
        return done(false);
      }
      timeout = setTimeout(() => {
        try {
          ws.close();
        } catch {}
        done(false);
      }, this.evaluateTimeoutMs);

      ws.addEventListener('open', () => {
        try {
          ws.send(
            JSON.stringify({
              id: 1,
              method: 'Runtime.evaluate',
              params: { expression, returnByValue: true },
            })
          );
        } catch {
          done(false);
        }
      });
      ws.addEventListener('message', (ev) => {
        try {
          const msg = JSON.parse(String(ev.data));
          if (msg.id === 1) {
            done(msg);
            try {
              ws.close();
            } catch {}
          }
        } catch {
          // ignore
        }
      });
      ws.addEventListener('error', () => {
        done(false);
      });
      ws.addEventListener('close', () => {
        done(false);
      });
    });
  }

  collectTurns(tool) {
    const records = this.getTurnsForTool ? this.getTurnsForTool(tool) ?? [] : [this.getTurnForTool?.(tool)].filter(Boolean);
    const live = records.filter(t => t && t.host !== 'cursor-cloud' && t.host !== 'antigravity-subagent');
    // An empty history still needs the renderer to report its replies. A billing-only update is unrelated to the page.
    return records.length && !live.length ? null : live;
  }

  /** Push the current turns to every target of `spec`. Calls for one tool run one after another. */
  pushTool(spec, opts = {}) {
    if (opts?.force) {
      this.emptyStreakByTool.delete(spec.tool);
      this.nextPollAtByTool.delete(spec.tool);
    }
    return this.queueToolAction(spec.tool, async () => {
      const stats = this.getToolStats(spec.tool);
      stats.pushAttempts += 1;
      stats.lastPushAtMs = this.nowFn();
      const targetFailuresBefore = stats.targetFailures;
      try {
        const ok = await this.pushToolOnce(spec, opts);
        if (ok) {
          stats.pushSuccesses += 1;
          stats.lastSuccessAtMs = this.nowFn();
          stats.lastError = null;
        } else if (stats.targetFailures > targetFailuresBefore) {
          stats.pushFailures += 1;
          stats.lastFailureAtMs = this.nowFn();
        } else if (stats.lastTargetCount === 0) {
          stats.emptyPushes += 1;
        } else {
          stats.noopPushes += 1;
        }
        return ok;
      } catch (err) {
        stats.pushFailures += 1;
        stats.lastFailureAtMs = this.nowFn();
        stats.lastError = String(err?.message || err || 'push failed').slice(0, 240);
        throw err;
      }
    });
  }

  queueToolAction(tool, action) {
    const prev = this.pushChains.get(tool);
    const run = (prev ? prev.catch(() => {}) : Promise.resolve()).then(action);
    this.pushChains.set(tool, run);
    const release = () => {
      if (this.pushChains.get(tool) === run) this.pushChains.delete(tool);
    };
    run.then(release, release);
    return run;
  }

  async pushToolOnce(spec, { force = false } = {}) {
    const stats = this.getToolStats(spec.tool);
    stats.lastTargetCount = 0;
    const recordEmptyBackoff = () => {
      const streak = (this.emptyStreakByTool.get(spec.tool) || 0) + 1;
      this.emptyStreakByTool.set(spec.tool, streak);
      if (this.pollIntervalMs >= 1000) {
        const delay = Math.min(this.emptyPollBackoffMaxMs, this.pollIntervalMs * 2 ** Math.min(streak - 1, 3));
        this.nextPollAtByTool.set(spec.tool, this.nowFn() + delay);
      }
    };
    if (typeof this.shouldPushTool === 'function' && !this.shouldPushTool(spec.tool)) {
      this.closeWatchersForTool(spec.tool);
      recordEmptyBackoff();
      return false;
    }

    const targets = await this.findTargetsForSpec(spec);
    const prefix = `${spec.tool}:`;
    const live = new Map();
    for (const target of targets) {
      live.set(this.targetKey(spec.tool, target), target);
    }
    // Forget targets that disappeared (window closed, app quit or relaunched with new target ids).
    for (const k of Array.from(this.lastPushedByTarget.keys())) {
      if (k.startsWith(prefix) && !live.has(k)) this.lastPushedByTarget.delete(k);
    }
    for (const k of Array.from(this.targetEpochs.keys())) {
      if (k.startsWith(prefix) && !live.has(k)) this.targetEpochs.delete(k);
    }
    for (const [k, w] of Array.from(this.watchers.entries())) {
      if (w.tool === spec.tool && !live.has(k)) this.closeWatcher(k);
    }
    stats.lastTargetCount = live.size;
    if (live.size === 0) {
      recordEmptyBackoff();
      return false;
    }
    this.emptyStreakByTool.delete(spec.tool);

    for (const [k, target] of live) this.ensureWatcher(spec.tool, k, target);

    let recentTurns;
    let anyOk = false;
    for (const [targetKey, target] of live) {
      const replyScopeEpoch = this.targetEpochs.get(targetKey) || 0;
      let turns;
      if (spec.tool === 'codex' && this.getTurnsByUid) {
        const replyUids = (await this.evaluateTarget(target.webSocketDebuggerUrl, CODEX_REPLY_UIDS))?.value;
        if (Array.isArray(replyUids) && replyUids.length > 0) {
          const uids = replyUids.filter((uid) => typeof uid === 'string' && uid.startsWith('codex:'));
          turns = this.getTurnsByUid([...new Set(uids)]);
        }
      }
      if (spec.tool === 'antigravity' && this.getTurnsForSession) {
        const path = URL.canParse(target.url) ? new URL(target.url).pathname : '';
        const sessionId = path.match(/^\/c\/([a-f0-9-]{8,})(?:\/|$)/i)?.[1];
        if (sessionId) turns = this.getTurnsForSession(spec.tool, sessionId);
      }
      if (turns === undefined) {
        if (recentTurns === undefined) recentTurns = this.collectTurns(spec.tool);
        if (recentTurns === null) continue;
        turns = recentTurns;
      }
      if ((this.targetEpochs.get(targetKey) || 0) !== replyScopeEpoch) continue;

      const payload = JSON.stringify(turns);
      const sigHash = hashTurnsSig(payload);
      const targetUrl = target.url || '';
      const prev = this.lastPushedByTarget.get(targetKey);
      if (!force && prev && prev.sig === sigHash && prev.url === targetUrl) {
        if (this.nowFn() - prev.verifiedAtMs < this.revalidateMs) continue;
        // Cached as injected, but a reload we never heard about would have wiped it: verify cheaply.
        const epoch = this.targetEpochs.get(targetKey) || 0;
        stats.probeAttempts += 1;
        const alive = await this.evaluateOnTarget(target.webSocketDebuggerUrl, buildRuntimeProbeExpression(sigHash));
        if (alive && (this.targetEpochs.get(targetKey) || 0) === epoch) {
          prev.verifiedAtMs = this.nowFn();
          continue;
        }
        stats.probeFailures += 1;
        this.lastPushedByTarget.delete(targetKey);
      }
      const epoch = this.targetEpochs.get(targetKey) || 0;
      stats.targetAttempts += 1;
      let ok = false;
      if (!force && prev && prev.url === targetUrl) {
        const fastExpr =
          `(() => { if (window.__aiTurnMeterVersion !== ${CDP_RUNTIME_VERSION} || typeof window.__aiTurnMeterUpdateTurns !== 'function') throw new Error('ai-turn-meter runtime unavailable');\n` +
          `window.__aiTurnMeterUpdateTurns(${payload}, ${JSON.stringify(spec.tool)});\n` +
          `window.__aiTurnMeterPushSig = ${JSON.stringify(sigHash)}; return true; })()`;
        ok = await this.evaluateOnTarget(target.webSocketDebuggerUrl, fastExpr);
      }
      if (!ok) {
        const payloadExpr =
          `${this.runtimeSource}\n` +
          `window.__aiTurnMeterUpdateTurns(${payload}, ${JSON.stringify(spec.tool)});\n` +
          `window.__aiTurnMeterPushSig = ${JSON.stringify(sigHash)};`;
        ok = await this.evaluateOnTarget(target.webSocketDebuggerUrl, payloadExpr);
      }
      if (ok) {
        anyOk = true;
        stats.targetSuccesses += 1;
        // A navigation that raced this push has already destroyed the document we wrote into.
        if ((this.targetEpochs.get(targetKey) || 0) === epoch) {
          this.lastPushedByTarget.set(targetKey, { sig: sigHash, url: targetUrl, verifiedAtMs: this.nowFn() });
        }
      } else {
        stats.targetFailures += 1;
      }
    }
    if (this.pollIntervalMs >= 1000) {
      let allHealthy = true;
      for (const targetKey of live.keys()) {
        const w = this.watchers.get(targetKey);
        const pushed = this.lastPushedByTarget.get(targetKey);
        if (!w || !w.open || !pushed) {
          allHealthy = false;
          break;
        }
      }
      if (allHealthy) {
        this.nextPollAtByTool.set(
          spec.tool,
          this.nowFn() + Math.max(this.pollIntervalMs, this.healthyPollIntervalMs)
        );
      } else {
        this.nextPollAtByTool.delete(spec.tool);
      }
    }
    return anyOk;
  }

  async getMountReports(tool) {
    const watchers = [...this.watchers.values()].filter(w => w.tool === tool);
    return Promise.all(watchers.map(async w => {
      const epoch = this.targetEpochs.get(w.key);
      const msg = await this.sendWatcher(w, 'Runtime.evaluate', {
        expression: `window.__aiTurnMeterVersion === ${CDP_RUNTIME_VERSION} && window.__aiTurnMeterMountReport?.()`,
        returnByValue: true,
      });
      const value = msg?.result?.result?.value;
      if (this.watchers.get(w.key) !== w || this.targetEpochs.get(w.key) !== epoch ||
          !Number.isSafeInteger(value?.replyCount) || !Number.isSafeInteger(value?.mountedCount) ||
          value.mountedCount < 0 || value.replyCount < value.mountedCount) return null;
      return { sessionId: typeof value.sessionId === 'string' ? value.sessionId : null,
        replyCount: value.replyCount, mountedCount: value.mountedCount };
    }));
  }

  /** The target's document was replaced: drop its cache entry and re-inject soon. */
  invalidateTarget(key) {
    this.lastPushedByTarget.delete(key);
    this.targetEpochs.set(key, (this.targetEpochs.get(key) || 0) + 1);
    const w = this.watchers.get(key);
    if (w) {
      this.emptyStreakByTool.delete(w.tool);
      this.nextPollAtByTool.delete(w.tool);
      this.schedulePush(w.tool);
    }
  }

  schedulePush(tool, delayMs = this.navigationPushDelayMs) {
    this.emptyStreakByTool.delete(tool);
    this.nextPollAtByTool.delete(tool);
    if (!this.running || this.pendingPushTimers.has(tool)) return;
    const spec = this.specs.find((s) => s.tool === tool);
    if (!spec) return;
    const timer = setTimeout(() => {
      this.pendingPushTimers.delete(tool);
      if (this.running) this.pushTool(spec).catch(() => {});
    }, delayMs);
    timer.unref?.();
    this.pendingPushTimers.set(tool, timer);
  }

  findOpenWatcher(wsUrl) {
    for (const w of this.watchers.values()) {
      if (w.wsUrl === wsUrl && w.open && w.ws && w.ws.readyState === WS_OPEN) return w;
    }
    return null;
  }

  ensureWatcher(tool, key, target) {
    if (!this.running || !this.watchTargets || typeof this.WebSocketImpl !== 'function') return;
    const wsUrl = target.webSocketDebuggerUrl;
    const existing = this.watchers.get(key);
    if (existing) {
      if (existing.wsUrl === wsUrl) return;
      this.closeWatcher(key);
    }
    const w = {
      key,
      tool,
      wsUrl,
      ws: null,
      open: false,
      openedAtMs: 0,
      everOpened: false,
      failures: 0,
      retryTimer: null,
      closed: false,
      nextId: 1,
      pending: new Map(),
    };
    this.watchers.set(key, w);
    this.connectWatcher(w);
  }

  connectWatcher(w) {
    if (w.closed || !this.running) return;
    let ws;
    try {
      ws = new this.WebSocketImpl(w.wsUrl);
    } catch {
      this.scheduleWatcherReconnect(w);
      return;
    }
    w.ws = ws;
    ws.addEventListener('open', () => {
      if (w.ws !== ws) return;
      w.open = true;
      w.openedAtMs = this.nowFn();
      this.sendWatcher(w, 'Page.enable').catch(() => {});
      // While we were disconnected the page may have reloaded unseen.
      if (w.everOpened) this.invalidateTarget(w.key);
      w.everOpened = true;
    });
    ws.addEventListener('message', (ev) => this.onWatcherMessage(w, ev));
    const down = () => {
      if (w.ws !== ws) return;
      w.ws = null;
      if (w.open && this.nowFn() - w.openedAtMs >= WATCHER_HEALTHY_AFTER_MS) w.failures = 0;
      w.open = false;
      this.failWatcherPending(w);
      if (!w.closed) this.scheduleWatcherReconnect(w);
    };
    ws.addEventListener('close', down);
    ws.addEventListener('error', () => {
      try {
        ws.close();
      } catch {}
      down();
    });
  }

  onWatcherMessage(w, ev) {
    let msg;
    try {
      msg = JSON.parse(String(ev.data));
    } catch {
      return;
    }
    if (msg.id !== undefined) {
      const pending = w.pending.get(msg.id);
      if (pending) {
        w.pending.delete(msg.id);
        clearTimeout(pending.timer);
        pending.resolve(msg);
      }
      return;
    }
    switch (msg.method) {
      case 'Page.frameNavigated':
        // Main frame committed a new document: our runtime is gone.
        if (!msg.params?.frame?.parentId) this.invalidateTarget(w.key);
        break;
      case 'Inspector.targetReloadedAfterCrash':
        this.invalidateTarget(w.key);
        break;
      case 'Page.loadEventFired':
      case 'Page.navigatedWithinDocument':
        // Retry soon if the push right after the navigation did not land (busy renderer).
        this.schedulePush(w.tool);
        break;
      case 'Inspector.targetCrashed':
        this.lastPushedByTarget.delete(w.key);
        this.targetEpochs.set(w.key, (this.targetEpochs.get(w.key) || 0) + 1);
        break;
      case 'Inspector.detached':
        try {
          w.ws?.close();
        } catch {}
        break;
      default:
        break;
    }
  }

  sendWatcher(w, method, params = {}) {
    return new Promise((resolve) => {
      const ws = w.ws;
      if (!ws || !w.open) return resolve(null);
      const id = w.nextId;
      w.nextId += 1;
      const timer = setTimeout(() => {
        w.pending.delete(id);
        resolve(null);
      }, this.evaluateTimeoutMs);
      w.pending.set(id, { resolve, timer });
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch {
        clearTimeout(timer);
        w.pending.delete(id);
        resolve(null);
      }
    });
  }

  failWatcherPending(w) {
    for (const [id, pending] of Array.from(w.pending.entries())) {
      w.pending.delete(id);
      clearTimeout(pending.timer);
      pending.resolve(null);
    }
  }

  scheduleWatcherReconnect(w) {
    if (w.closed || w.retryTimer || !this.running) return;
    const delay = Math.min(this.reconnectMaxMs, this.reconnectBaseMs * 2 ** Math.min(w.failures, 16));
    w.failures += 1;
    w.retryTimer = setTimeout(() => {
      w.retryTimer = null;
      this.connectWatcher(w);
    }, delay);
    w.retryTimer.unref?.();
  }

  closeWatcher(key) {
    const w = this.watchers.get(key);
    if (!w) return;
    this.watchers.delete(key);
    w.closed = true;
    if (w.retryTimer) clearTimeout(w.retryTimer);
    w.retryTimer = null;
    this.failWatcherPending(w);
    const ws = w.ws;
    w.ws = null;
    w.open = false;
    if (ws) {
      try {
        ws.close();
      } catch {}
    }
  }

  closeWatchersForTool(tool) {
    for (const [k, w] of Array.from(this.watchers.entries())) {
      if (w.tool === tool) this.closeWatcher(k);
    }
    const timer = this.pendingPushTimers.get(tool);
    if (timer) clearTimeout(timer);
    this.pendingPushTimers.delete(tool);
  }

  clearTool(tool) {
    return this.queueToolAction(tool, () => this.clearToolOnce(tool));
  }

  async clearToolOnce(tool) {
    const spec = this.specs.find((s) => s.tool === tool);
    if (!spec) return false;
    this.closeWatchersForTool(tool);
    const prefix = `${tool}:`;
    for (const k of Array.from(this.lastPushedByTarget.keys())) {
      if (k.startsWith(prefix)) {
        this.lastPushedByTarget.delete(k);
      }
    }
    const targets = await this.findTargetsForSpec(spec);
    if (targets.length === 0) return false;
    const expr =
      'if (typeof window.__aiTurnMeterCleanup === "function") { window.__aiTurnMeterCleanup(); window.__aiTurnMeterVersion = 0; window.__aiTurnMeterPushSig = null; }';
    await Promise.all(targets.map((t) => this.evaluateOnTarget(t.webSocketDebuggerUrl, expr)));
    return true;
  }

  async clearAll() {
    await Promise.all(this.specs.map((s) => this.clearTool(s.tool).catch(() => false)));
  }

  async pushAll({ force = false, tools = null } = {}) {
    const list = tools ? this.specs.filter((s) => tools.includes(s.tool)) : this.specs;
    await Promise.all(list.map((s) => this.pushTool(s, { force })));
  }

  /** Periodic discovery: skips tools whose previous push is still running or backed off cleanly. */
  tick() {
    for (const spec of this.specs) {
      if (this.pushChains.has(spec.tool)) continue;
      if (this.pollIntervalMs >= 1000) {
        const nextAt = this.nextPollAtByTool.get(spec.tool) || 0;
        if (this.nowFn() < nextAt) continue;
      }
      this.pushTool(spec).catch(() => {});
    }
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.pushAll({ force: true }).catch(() => {});
    this.timer = setInterval(() => this.tick(), this.pollIntervalMs);
    this.timer.unref?.();
  }

  stop() {
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.emptyStreakByTool.clear();
    this.nextPollAtByTool.clear();
    for (const timer of this.pendingPushTimers.values()) clearTimeout(timer);
    this.pendingPushTimers.clear();
    for (const k of Array.from(this.watchers.keys())) this.closeWatcher(k);
  }
}
