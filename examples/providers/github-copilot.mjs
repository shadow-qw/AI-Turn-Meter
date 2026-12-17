export default {
  id: 'github-copilot',
  name: 'GitHub Copilot',
  shortName: 'Copilot',
  icon: 'chevron.left.forwardslash.chevron.right',
  accentColor: '#24292F',
  currency: 'USD',
  detailUrl: 'https://github.com/settings/copilot',
  description: '查询 GitHub Copilot 订阅与 Premium Requests 剩余配额（支持 GITHUB_TOKEN）。',
  auth: {
    type: 'token',
    label: '配置 GitHub Token',
    hint: '填写带有 Copilot 权限的 GitHub OAuth / Personal Access Token（或设置 GITHUB_TOKEN）',
  },
  async fetch({ credentials, helpers }) {
    const token = String(credentials?.token || process.env.GITHUB_TOKEN || '').trim();
    if (!token) {
      return {
        needsAuth: true,
        hint: '请配置 GitHub Token（或设置环境变量 GITHUB_TOKEN）',
        quotaWindows: [],
      };
    }
    const res = await helpers.httpRequestJson('https://api.github.com/copilot_internal/user', {
      headers: {
        Authorization: `token ${token}`,
        Accept: 'application/json',
        'User-Agent': 'ai-turn-meter',
      },
    });
    if (!res?.ok || !res?.data) {
      return {
        needsAuth: res?.status === 401 || res?.status === 403,
        hint: `GitHub Copilot 查询失败 (HTTP ${res?.status || 'ERR'})`,
        quotaWindows: [],
      };
    }
    const d = res.data;
    const resetAtMs = d.quota_reset_date ? Date.parse(d.quota_reset_date) : null;
    const quotaWindows = [];
    const snapshots = d.quota_snapshots || {};
    for (const [k, snap] of Object.entries(snapshots)) {
      if (!snap || typeof snap !== 'object' || snap.unlimited) continue;
      if (typeof snap.percent_remaining === 'number') {
        quotaWindows.push({
          id: k,
          title: k === 'premium_interactions' ? '高级请求' : k === 'chat' ? 'Chat' : k,
          remainingPct: snap.percent_remaining,
          resetAtMs: Number.isFinite(resetAtMs) ? resetAtMs : null,
        });
      }
    }
    return {
      account: d.login || 'GitHub User',
      planTitle: d.copilot_plan || 'Copilot',
      quotaWindows,
      hint: quotaWindows.length === 0 ? '当前订阅无固定次数上限或未返回配额快照' : null,
    };
  },
};
