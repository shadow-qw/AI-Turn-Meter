export default {
  id: 'new-api',
  name: 'New-API / One-API',
  shortName: 'NewAPI',
  icon: 'server.rack',
  accentColor: '#1677FF',
  currency: 'USD',
  detailUrl: '',
  description: '通用 New-API / One-API 中转站余额与消耗查询。凭证格式：Token 填 System Access Token，或设置环境变量 NEW_API_BASE_URL / NEW_API_USER / NEW_API_TOKEN。',
  auth: {
    type: 'token',
    label: '配置 API Token',
    hint: '填写 New-API 个人 Access Token（或在凭证 JSON extra.baseUrl 中指定站点地址，默认读取 NEW_API_BASE_URL）',
  },
  async fetch({ credentials, helpers }) {
    const baseUrl = String(credentials?.extra?.baseUrl || process.env.NEW_API_BASE_URL || '').trim().replace(/\/+$/, '');
    const token = String(credentials?.token || process.env.NEW_API_TOKEN || '').trim();
    const userId = String(credentials?.extra?.userId || process.env.NEW_API_USER || '').trim();
    if (!baseUrl || !token) {
      return {
        needsAuth: true,
        hint: '请配置 New-API 站点地址（extra.baseUrl 或 NEW_API_BASE_URL）与 Access Token',
        quotaWindows: [],
      };
    }
    const headers = { Authorization: `Bearer ${token}` };
    if (userId) headers['New-Api-User'] = userId;
    const res = await helpers.httpRequestJson(`${baseUrl}/api/user/self`, { headers });
    const d = res?.data?.data || res?.data || {};
    if (!res?.ok || (!d.username && d.quota === undefined)) {
      return {
        needsAuth: res?.status === 401 || res?.status === 403,
        hint: res?.data?.message || `请求失败 (HTTP ${res?.status || 'ERR'})`,
        quotaWindows: [],
      };
    }
    // One-API / New-API quota unit: 500000 = $1
    const unit = Number(credentials?.extra?.quotaPerUsd) || 500_000;
    const remUsd = Number(d.quota || 0) / unit;
    const usedUsd = Number(d.used_quota || 0) / unit;
    const totalUsd = remUsd + usedUsd;
    return {
      account: d.username || d.email || 'user',
      planTitle: d.group || 'New-API',
      detailUrl: baseUrl,
      quotaWindows: totalUsd > 0
        ? [{ id: 'balance', title: '账户余额', used: usedUsd, limit: totalUsd }]
        : [],
      metrics: {
        periodLabel: '累计',
        periodCost: usedUsd,
        periodLimit: totalUsd > 0 ? totalUsd : null,
        periodRemaining: remUsd,
      },
    };
  },
};
