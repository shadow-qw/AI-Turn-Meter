export default {
  id: 'deepseek',
  name: 'DeepSeek API',
  shortName: 'DeepSeek',
  icon: 'waveform.path.ecg',
  accentColor: '#4D6BFE',
  currency: 'CNY',
  detailUrl: 'https://platform.deepseek.com/usage',
  description: '查询 DeepSeek 开放平台账户余额与赠金明细（支持 DEEPSEEK_API_KEY）。',
  auth: {
    type: 'token',
    label: '配置 API Key',
    hint: '填写 DeepSeek API Key（sk-...），或设置环境变量 DEEPSEEK_API_KEY',
  },
  async fetch({ credentials, helpers }) {
    const apiKey = String(credentials?.token || process.env.DEEPSEEK_API_KEY || '').trim();
    if (!apiKey) {
      return {
        needsAuth: true,
        hint: '请配置 DeepSeek API Key（或设置 DEEPSEEK_API_KEY）',
        quotaWindows: [],
      };
    }
    const res = await helpers.httpRequestJson('https://api.deepseek.com/user/balance', {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    if (!res?.ok || !res?.data) {
      return {
        needsAuth: res?.status === 401 || res?.status === 403,
        hint: `DeepSeek 查询失败 (HTTP ${res?.status || 'ERR'})`,
        quotaWindows: [],
      };
    }
    const infos = Array.isArray(res.data.balance_infos) ? res.data.balance_infos : [];
    const cny = infos.find((i) => i.currency === 'CNY') || infos[0];
    const total = Number(cny?.total_balance || 0);
    const granted = Number(cny?.granted_balance || 0);
    const topped = Number(cny?.topped_up_balance || 0);
    const currency = cny?.currency || 'CNY';
    return {
      currency,
      account: res.data.is_available ? '可用' : '余额不足',
      planTitle: 'DeepSeek Open Platform',
      quotaWindows: [
        {
          id: 'balance',
          title: '账户余额',
          remainingPct: total > 0 ? 100 : 0,
          subtitle: `总余额 ${total.toFixed(2)} ${currency}（充值 ${topped.toFixed(2)} + 赠金 ${granted.toFixed(2)}）`,
        },
      ],
      metrics: {
        periodLabel: '余额',
        periodRemaining: total,
      },
    };
  },
};
