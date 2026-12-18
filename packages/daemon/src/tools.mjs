/**
 * Single source of truth for built-in AI coding tools and their capabilities.
 */

export const BUILT_IN_TOOLS = Object.freeze([
  {
    key: 'antigravity',
    label: 'Antigravity',
    quotaSupported: true,
    cdpSupported: true,
    cliOnly: false,
    cardOrder: 4,
  },
  {
    key: 'codex',
    label: 'Codex',
    quotaSupported: true,
    cdpSupported: false,
    cliOnly: false,
    cardOrder: 1,
  },
  {
    key: 'claude',
    label: 'Claude',
    quotaSupported: true,
    cdpSupported: false,
    cliOnly: false,
    cardOrder: 2,
  },
  {
    key: 'cursor',
    label: 'Cursor',
    quotaSupported: true,
    cdpSupported: false,
    cliOnly: false,
    cardOrder: 3,
  },
  {
    key: 'codebuddy',
    label: 'CodeBuddy',
    quotaSupported: true,
    cdpSupported: false,
    cliOnly: false,
    cardOrder: 5,
  },
  {
    key: 'devin',
    label: 'Devin',
    quotaSupported: true,
    cdpSupported: false,
    cliOnly: false,
    cardOrder: 6,
  },
  {
    key: 'opencode',
    label: 'OpenCode',
    quotaSupported: false,
    cdpSupported: false,
    cliOnly: true,
    cardOrder: 7,
  },
  {
    key: 'gemini-cli',
    label: 'Gemini CLI',
    quotaSupported: false,
    cdpSupported: false,
    cliOnly: true,
    cardOrder: 8,
  },
  {
    key: 'cline',
    label: 'Cline / Roo',
    quotaSupported: false,
    cdpSupported: false,
    cliOnly: false,
    cardOrder: 9,
  },
]);

export const TOOL_KEYS = Object.freeze(BUILT_IN_TOOLS.map((item) => item.key));
export const TOOL_KEY_SET = new Set(TOOL_KEYS);
export const CARD_TOOL_KEYS = Object.freeze(
  [...BUILT_IN_TOOLS]
    .sort((a, b) => a.cardOrder - b.cardOrder)
    .map((item) => item.key),
);
export const TOOL_LABELS = Object.freeze(
  Object.fromEntries(BUILT_IN_TOOLS.map((item) => [item.key, item.label])),
);
export const CLI_ONLY_TOOL_KEYS = Object.freeze(
  BUILT_IN_TOOLS.filter((item) => item.cliOnly).map((item) => item.key),
);
export const CDP_TOOL_KEYS = Object.freeze(
  BUILT_IN_TOOLS.filter((item) => item.cdpSupported).map((item) => item.key),
);
export const QUOTA_TOOL_KEYS = Object.freeze(
  BUILT_IN_TOOLS.filter((item) => item.quotaSupported).map((item) => item.key),
);
export const RESERVED_TOOL_IDS = new Set(['all', ...TOOL_KEYS]);

export function buildDefaultToolFlags(defaultValue = true) {
  const out = {};
  for (const key of TOOL_KEYS) {
    out[key] = defaultValue;
  }
  return out;
}

export function isBuiltInTool(toolKey) {
  return TOOL_KEY_SET.has(String(toolKey || '').trim().toLowerCase());
}

export function normalizeBuiltInTool(toolKey) {
  const norm = String(toolKey || '').trim().toLowerCase();
  return TOOL_KEY_SET.has(norm) ? norm : null;
}

export function getToolLabel(toolKey) {
  const raw = String(toolKey || '').trim();
  return TOOL_LABELS[raw] || raw;
}
