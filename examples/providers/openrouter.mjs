export default {
  id: 'openrouter',
  name: 'OpenRouter',
  shortName: 'OpenRouter',
  icon: 'arrow.triangle.branch',
  accentColor: '#6366F1',
  currency: 'USD',
  detailUrl: 'https://openrouter.ai/activity',
  description: '查询 OpenRouter API Key 限额与账户 Credits 余额（支持自动读取 OPENROUTER_API_KEY）。',
  auth: {
    type: 'token',
    label: '配置 API Key',
    hint: '填写 OpenRouter API Key（sk-or-v1-...），或设置环境变量 OPENROUTER_API_KEY',
  },
  async fetch({ credentials, helpers }) {
    const apiKey = String(credentials?.token || process.env.OPENROUTER_API_KEY || '').trim();
    if (!apiKey) {
      return {
        needsAuth: true,
        hint: '请配置 OpenRouter API Key（或设置 OPENROUTER_API_KEY）',
        quotaWindows: [],
      };
    }
    const headers = { Authorization: `Bearer ${apiKey}` };
    const [keyRes, creditsRes] = await Promise.all([
      helpers.httpRequestJson('https://openrouter.ai/api/v1/key', { headers }),
      helpers.httpRequestJson('https://openrouter.ai/api/v1/credits', { headers }).catch(() => null),
    ]);
    if (!keyRes?.ok) {
      return {
        needsAuth: keyRes?.status === 401 || keyRes?.status === 403,
        hint: `OpenRouter 鉴权失败 (HTTP ${keyRes?.status || 'ERR'})`,
        quotaWindows: [],
      };
    }
    const kd = keyRes?.data?.data || {};
    const cd = creditsRes?.data?.data || {};
    const totalCredits = Number(cd.total_credits);
    const totalUsage = Number(cd.total_usage);
    const hasCredits = Number.isFinite(totalCredits) && totalCredits > 0;
    const limit = Number.isFinite(kd.limit) && kd.limit > 0 ? kd.limit : hasCredits ? totalCredits : null;
    const used = Number.isFinite(kd.usage) ? kd.usage : Number.isFinite(totalUsage) ? totalUsage : 0;
    const quotaWindows = limit
      ? [{ id: 'credits', title: kd.limit ? 'Key 限额' : '账户余额', used, limit }]
      : [];
    return {
      account: kd.label || 'OpenRouter Key',
      planTitle: kd.is_free_tier ? 'Free Tier' : 'Pay-as-you-go',
      quotaWindows,
      metrics: {
        todayCost: Number.isFinite(kd.usage_daily) ? kd.usage_daily : null,
        periodLabel: '累计',
        periodCost: used,
        periodLimit: limit,
        periodRemaining: limit !== null ? Math.max(0, limit - used) : null,
      },
    };
  },
};
