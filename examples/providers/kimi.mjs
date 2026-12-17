export default {
  id: 'kimi',
  name: 'Kimi / Moonshot',
  shortName: 'Kimi',
  icon: 'moon.stars',
  accentColor: '#111827',
  currency: 'CNY',
  detailUrl: 'https://platform.moonshot.cn/console/account',
  description: '查询 Moonshot AI (Kimi) 开放平台现金与代金券余额（支持 MOONSHOT_API_KEY）。',
  auth: {
    type: 'token',
    label: '配置 API Key',
    hint: '填写 Moonshot API Key（sk-...），或设置环境变量 MOONSHOT_API_KEY',
  },
  async fetch({ credentials, helpers }) {
    const apiKey = String(credentials?.token || process.env.MOONSHOT_API_KEY || '').trim();
    if (!apiKey) {
      return {
        needsAuth: true,
        hint: '请配置 Moonshot API Key（或设置 MOONSHOT_API_KEY）',
        quotaWindows: [],
      };
    }
    const res = await helpers.httpRequestJson('https://api.moonshot.cn/v1/users/me/balance', {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    if (!res?.ok || !res?.data?.data) {
      return {
        needsAuth: res?.status === 401 || res?.status === 403,
        hint: res?.data?.error?.message || `Kimi 查询失败 (HTTP ${res?.status || 'ERR'})`,
        quotaWindows: [],
      };
    }
    const d = res.data.data;
    const available = Number(d.available_balance || 0);
    const cash = Number(d.cash_balance || 0);
    const voucher = Number(d.voucher_balance || 0);
    return {
      currency: 'CNY',
      account: available > 0 ? '正常' : '已欠费',
      planTitle: 'Moonshot AI',
      quotaWindows: [
        {
          id: 'balance',
          title: '可用余额',
          remainingPct: available > 0 ? 100 : 0,
          subtitle: `可用 ¥${available.toFixed(2)}（现金 ¥${cash.toFixed(2)} + 代金券 ¥${voucher.toFixed(2)}）`,
        },
      ],
      metrics: {
        periodLabel: '余额',
        periodRemaining: available,
      },
    };
  },
};
