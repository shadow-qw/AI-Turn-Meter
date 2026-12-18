export default {
  id: 'minimax',
  name: 'MiniMax 开放平台',
  shortName: 'MiniMax',
  icon: 'bolt.horizontal',
  accentColor: '#EF4444',
  currency: 'CNY',
  detailUrl: 'https://platform.minimaxi.com/user-center/payment/balance',
  description: '查询 MiniMax Coding Plan / 开放平台配额（支持 MINIMAX_API_KEY）。',
  auth: {
    type: 'token',
    label: '配置 API Key',
    hint: '填写 MiniMax API Key（或设置环境变量 MINIMAX_API_KEY）',
    fields: [
      {
        key: 'endpoint',
        label: '接口地址（可选）',
        placeholder: 'https://www.minimaxi.com/v1/api/openplatform/coding_plan/remains',
        required: false,
      },
    ],
  },
  async fetch({ credentials, helpers }) {
    const apiKey = String(credentials?.token || process.env.MINIMAX_API_KEY || '').trim();
    if (!apiKey) {
      return {
        needsAuth: true,
        hint: '请配置 MiniMax API Key（或设置 MINIMAX_API_KEY）',
        quotaWindows: [],
      };
    }
    const endpoint = String(
      credentials?.extra?.endpoint || 'https://www.minimaxi.com/v1/api/openplatform/coding_plan/remains'
    ).trim();
    const res = await helpers.httpRequestJson(endpoint, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    if (!res?.ok || !res?.data) {
      return {
        needsAuth: res?.status === 401 || res?.status === 403,
        hint: `MiniMax 查询失败 (HTTP ${res?.status || 'ERR'})`,
        quotaWindows: [],
      };
    }
    const list = Array.isArray(res.data?.model_remains) ? res.data.model_remains : [];
    const first = list[0];
    const quotaWindows = [];
    if (first && typeof first.current_interval_total_count === 'number' && first.current_interval_total_count > 0) {
      const total = first.current_interval_total_count;
      const rem = Number(first.current_interval_usage_count ?? 0);
      quotaWindows.push({
        id: 'interval',
        title: '当前周期配额',
        remaining: Math.max(0, total - rem),
        limit: total,
        resetAtMs: typeof first.end_time === 'number' ? first.end_time : null,
      });
    }
    return {
      planTitle: 'MiniMax Coding Plan',
      quotaWindows,
      hint: quotaWindows.length === 0 ? (res.data?.base_resp?.status_msg || '已连通，未返回配额窗口') : null,
    };
  },
};
