export default {
  id: 'zai',
  name: 'Z.ai / 智谱开放平台',
  shortName: 'Z.ai',
  icon: 'sparkles',
  accentColor: '#2563EB',
  currency: 'CNY',
  detailUrl: 'https://open.bigmodel.cn/usercenter/proj-mgmt/rate-limits',
  description: '查询 Z.ai / 智谱开放平台套餐或余额（支持 ZAI_API_KEY / ZHIPU_API_KEY，可通过 extra.endpoint 自定义查询端点）。',
  auth: {
    type: 'token',
    label: '配置 API Key',
    hint: '填写 Z.ai / 智谱 API Key（或设置 ZAI_API_KEY / ZHIPU_API_KEY）',
    fields: [
      {
        key: 'endpoint',
        label: '接口地址（可选）',
        placeholder: 'https://api.z.ai/api/monitor/usage/quota/limit',
        required: false,
      },
    ],
  },
  async fetch({ credentials, helpers }) {
    const apiKey = String(credentials?.token || process.env.ZAI_API_KEY || process.env.ZHIPU_API_KEY || '').trim();
    if (!apiKey) {
      return {
        needsAuth: true,
        hint: '请配置 Z.ai / 智谱 API Key（或设置 ZAI_API_KEY）',
        quotaWindows: [],
      };
    }
    const endpoint = String(
      credentials?.extra?.endpoint || 'https://api.z.ai/api/monitor/usage/quota/limit'
    ).trim();
    const res = await helpers.httpRequestJson(endpoint, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    if (!res?.ok || !res?.data) {
      return {
        needsAuth: res?.status === 401 || res?.status === 403,
        hint: `Z.ai 查询失败 (HTTP ${res?.status || 'ERR'})`,
        quotaWindows: [],
      };
    }
    const limits = Array.isArray(res.data?.data?.limits) ? res.data.data.limits : [];
    const quotaWindows = limits
      .map((l, idx) => {
        if (typeof l.percentage === 'number') {
          return {
            id: String(l.type || `win-${idx}`),
            title: String(l.type || `配额 ${idx + 1}`),
            usedPct: l.percentage,
            resetAtMs: typeof l.nextResetTime === 'number' ? l.nextResetTime : null,
          };
        }
        return null;
      })
      .filter(Boolean);
    return {
      planTitle: 'Z.ai / BigModel',
      quotaWindows,
      hint: quotaWindows.length === 0 ? '已连通，未返回标准限额窗口' : null,
    };
  },
};
