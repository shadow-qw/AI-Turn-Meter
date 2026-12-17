# AI Turn Meter

一套面向 macOS 的单后台多客户端 AI 用量与回合监控工具，统一采集并展示 **Antigravity**、**Codex (`ChatGPT.app`)**、**Claude (`Claude.app` / Claude Code)**、**Cursor**、**CodeBuddy CN**、**Devin**、**OpenCode**、**Gemini CLI** 与 **Cline / Roo Code** 每轮对话的输入 Token、输出 Token、缓存命中率、生成速度（TPS）、API 等效费用、订阅回本 ROI、套餐剩余配额与燃尽曲线、**每日 AI 账单小票**、**官方 Statuspage 状态**以及**模型指纹与降智检测**。

全套能力由 **1 个常驻本地守护进程**（`com.local.ai-turn-meter.daemon`）、**1 个原生 macOS 控制台与可选菜单栏应用**（`AI Turn Meter.app`，支持隐私/录屏模式 `⌘⇧P` 与多账号监测）、**1 个 CLI / 只读 MCP Server**（`ai-turn-meter` / `ai-turn-meter mcp`）与 **1 个通用 VSIX 扩展**（`dist/ai-turn-meter.vsix`）完成。

---

## 1. 整体架构

```text
  Codex JSONL (~/.codex/sessions) ──────────────┐
  Claude Code JSONL (~/.claude/projects) ────────┤
  Antigravity Logs + LanguageServer RPC ─────────┼─▶ Daemon (127.0.0.1:47831)
  CodeBuddy IDE history + CLI JSONL ─────────────┤     ├─ TurnStore (SQLite meter.db)
  Cursor Hooks (本地 node / Remote-SSH curl) ────┘     ├─ Pricing & Quota Probes (Claude 严格走代理)
                                                       ├─ Receipt Renderer (ASCII / SVG)
                                                       ├─ lmfpd 降智检测引擎 (lm.ikale.io 3 轮指纹)
                                                       ├─ HTTP + SSE API (/v1/*, /events)
                                                       └─ CdpInlineInjector (WebSocket)
                                                             ├─ Antigravity (DevToolsActivePort / :47924)
                                                             ├─ Codex Desktop (:47921)
                                                             ├─ Cursor (:47922, 可选)
                                                             └─ CodeBuddy CN (:47923, 可选)
```

核心源码与入口分布：

- 守护进程与 HTTP/SSE 服务：[packages/daemon/bin/daemon.mjs](packages/daemon/bin/daemon.mjs)、[packages/daemon/src/server.mjs](packages/daemon/src/server.mjs)
- 存储、用量聚合与分析引擎：[packages/daemon/src/store.mjs](packages/daemon/src/store.mjs)、[packages/daemon/src/pricing.mjs](packages/daemon/src/pricing.mjs)、[packages/daemon/src/pricing-feed.mjs](packages/daemon/src/pricing-feed.mjs)、[packages/daemon/src/quota.mjs](packages/daemon/src/quota.mjs)
- 凭证安全（macOS Keychain）、告警推送（Webhook）与官方状态监测：[packages/daemon/src/keychain.mjs](packages/daemon/src/keychain.mjs)、[packages/daemon/src/alerts.mjs](packages/daemon/src/alerts.mjs)、[packages/daemon/src/statuspage.mjs](packages/daemon/src/statuspage.mjs)
- 每日 AI 账单（热敏小票 ASCII / SVG 渲染）：[packages/daemon/src/receipt.mjs](packages/daemon/src/receipt.mjs)
- 终端 StatusLine 与只读 stdio MCP Server：[packages/daemon/src/statusline.mjs](packages/daemon/src/statusline.mjs)、[packages/daemon/src/mcp-server.mjs](packages/daemon/src/mcp-server.mjs)
- 模型指纹与降智检测引擎：[packages/daemon/src/fingerprint.mjs](packages/daemon/src/fingerprint.mjs)、[packages/daemon/src/vendor/lmfpd-sdk.mjs](packages/daemon/src/vendor/lmfpd-sdk.mjs)
- 口径归一化与格式化：[packages/daemon/src/format.mjs](packages/daemon/src/format.mjs)
- 各客户端适配器：[packages/daemon/src/adapters/](packages/daemon/src/adapters/)（`codex.mjs`、`claude-code.mjs`、`antigravity.mjs`、`cursor.mjs`、`codebuddy.mjs`、`devin.mjs`、`opencode.mjs`、`gemini-cli.mjs`、`cline.mjs`）与官方扩展插件模板 [examples/providers/](examples/providers/)（New-API、OpenRouter、GitHub Copilot、DeepSeek、Kimi、Z.ai、MiniMax）
- CDP 内嵌脚本注入器：[packages/daemon/src/cdp-injector.mjs](packages/daemon/src/cdp-injector.mjs)
- 统一 CLI 与安装器：[packages/daemon/bin/cli.mjs](packages/daemon/bin/cli.mjs)、[packages/daemon/src/installer.mjs](packages/daemon/src/installer.mjs)、[packages/daemon/src/apps.mjs](packages/daemon/src/apps.mjs)
- IDE 状态栏扩展：[packages/vscode-extension/package.json](packages/vscode-extension/package.json)、[packages/vscode-extension/extension.js](packages/vscode-extension/extension.js)
- 原生 macOS 控制台与菜单栏软件（SwiftPM）：[packages/desktop-macos/](packages/desktop-macos/)（`AITurnMeterCore` + `AITurnMeterApp` + `AITurnMeterCoreTests`）
- 安装、发布打包与 Homebrew Formula：[scripts/](scripts/)（`install.mjs`、`package-vsix.mjs`、`build-dmg.mjs`、`build-release.mjs`、`verify-local.mjs`、`uninstall.mjs`）、[packaging/homebrew/ai-turn-meter.rb](packaging/homebrew/ai-turn-meter.rb)

---

## 2. 核心功能与展示形态

### 2.1 五家客户端回合监控位置

| 客户端 | 展示位置 | 带调试口打开客户端 |
|---|---|---|
| **Antigravity Desktop** | 每条已采集回复的操作栏 | `ai-turn-meter open antigravity`（`47924`） |
| **Codex Desktop (`ChatGPT.app`)** | 每条已采集回复的操作栏 | `ai-turn-meter open codex`（`47921`） |
| **Claude (`Claude.app` / Claude Code)** | 菜单栏、用量仪表盘与每日账单（默认纯本地日志离线统计，可按需开启严格代理联网同步 5h / 每周配额；官方客户端禁用 CDP，不注入内嵌胶囊）；`ai-turn-meter install` 会部署 `turn-meter` 插件，在每轮最后一条回复下方显示总 Token、速度、缓存命中率与首字延迟 | 无需调试口 |
| **Cursor** | 右下角状态栏（VSIX，支持 Remote-SSH）及可匹配的回复操作栏 | `ai-turn-meter open cursor`（`47922`） |
| **CodeBuddy CN** | 右下角状态栏（VSIX） | `ai-turn-meter open codebuddy`（`47923`） |

回复旁胶囊随各条消息滚动，页面刷新或重新连接后由后台自动恢复。客户端已退出时，从 AI Turn Meter 菜单栏的「打开客户端」或客户端设置页的「打开」启动，会一并带上调试参数。通过原客户端图标直接启动时，调试参数取决于该客户端的启动方式。

客户端正在运行但胶囊待接入时，点开 AI Turn Meter 菜单栏即可看到待接入的名称。点「重启并接入」会退出并重新打开列出的客户端，随后在原处显示各自的连接结果。在「概览」页可一起处理，切到某个待接入客户端的页签可单独处理。

**日常从程序坞启动。** 在设置中选择 Antigravity 或 Cursor，点「程序坞启动器 → 在 Finder 中显示」，将选中的启动器拖进程序坞。启动器保存在 `~/Applications/AI Turn Meter/`，会遵循当前的采集与胶囊开关。客户端已运行时点击只切回窗口，已退出时点击会按设置启动。命令行也可运行 `ai-turn-meter dock-launcher cursor` 或 `ai-turn-meter dock-launcher antigravity` 获取启动器路径。

菜单栏和客户端设置显示页面实际回报的挂载数。例如「胶囊已挂载 2/3」表示页面当前识别到三个回复操作栏，其中两个已有胶囊。多窗口会汇总已回报的页面，在设置中悬停可看各页计数。切换会话或滚动后，结果随下次状态刷新更新。

> 安全约束：`ai-turn-meter open` 在目标进程已运行时仅通过 AppleScript 温和请求退出（最长等待 8 秒），绝不强制 `pkill`，也不会修改任何 `.app` 安装包签名。

### 2.2 展示格式与顶部菜单栏

- **单行主摘要（内嵌胶囊）**：仅展示**当前这一轮**总 Token、生成速度与估算费用（速度不可用或未定价模型自动省略）：
  `1.14M tok · 289 tok/s · $0.42`
  IDE 右下角状态栏与菜单栏最近轮次保留输入/输出明细格式。
- **悬浮详情卡 / 状态栏 Tooltip**：顶部模型名 + 调用数，中部四列（`输入` | `输出` | `缓存率` | `速度`），底部展示本次费用与当前会话累计参考。
- **原生 macOS 菜单栏（可在「设置 → 菜单栏」自由开关与定制）**：
  - 图标样式支持 `配额进度条（自适应单/双栏，默认）`、`仪表盘` 以及 **`无图标（仅文字）`**（适合直接在顶栏展示 `Token · 金额`）；
  - 文本模式支持 `仅图标`、`配额百分比`、`今日费用`、`今日用量 + 费用`、`实时速度`、`最近一轮简报`；
  - 用量与费用范围支持 `全部软件汇总（默认）` 与 `仅当前展示软件`，与配额图标软件独立解耦；
  - 套餐配额支持 Codex（5h/周窗口）、Antigravity 多模型池、Cursor 双池（Cursor 模型 / 其他模型）与独立 **Grok Bot** 周配额池。

### 2.3 每日 AI 账单（热敏小票风 Day Card）

在 macOS 应用的 **`用量 → 每日账单`** 或 CLI `ai-turn-meter receipt` 中查看和分享：
- **极简热敏小票视觉**：顶平底锯齿米白热敏纸（支持热敏纸 / 暗夜双主题）搭配雾感山林湖畔渐变衬底；
- **六段式账单结构**：居中「每日 AI 账单」与日期/开具时间 → 超大居中 API 总费用 → 连续使用天数 / 请求数 / 对话轮次 / 对比近 30 天日均倍数 → 两级 **`AGENT / 模型`** 费用明细清单（也可切换按项目分组并支持隐私隐藏项目名） → 底部 Token 总量 / 输入 / 输出 / 缓存命中率与缓存节省汇总；
- **多币种与一键分享**：支持 `USD+¥` / `USD` / `CNY ¥` 三种模式与自定义汇率（默认 `1:7`），支持一键**复制高清图片、保存 2x PNG、导出矢量 SVG 与复制终端纯文本小票**。

### 2.4 模型指纹与降智检测

在 macOS 应用左侧边栏的 **`降智检测`** 或 CLI `ai-turn-meter fingerprint` 中全部手动触发（基于内嵌 `lmfpd` / `lm.ikale.io` 3 轮随机数分布统计指纹引擎）：
- **本机命令行 / 配置直测**：自动探测并支持检测本机 **Codex**（复用 `~/.codex/auth.json` 与 `config.toml`）、**Claude**（CLI 或 Anthropic API 配置）、**CodeBuddy CLI** 与 **Cursor CLI**（只读 `--mode ask`），执行 3 轮挑战并对结果做参考库概率分布匹配，识别模型降级或静默替换；
- **中转站 / 自定义 API 端点**：支持添加 `openai`（Chat Completions）、`responses`（OpenAI Responses）、`anthropic`（Messages）与 `gemini`（`generateContent`）四种协议的自定义端点（API Key 仅存本机 `config.json`，接口响应脱敏）；
- **本地参考库缓存与完整性校验**：参考库按需缓存到 `lmfpd-data.bin` 并校验压缩字节长度与解压后的 SHA-256。

### 2.5 外部数据源插件（External Provider Plugins）

支持在不改动主仓源码的前提下，通过本地单文件 ESM 插件（默认位于 `~/.local/share/ai-turn-meter/providers/*.mjs`，也可通过 `AI_TURN_METER_PROVIDERS_DIR` 指定）接入任意外部配额与账单来源（如中转站余额、多云聚合网关或私有企业配额接口）：

- **一键导入与管理**：在 macOS 应用左侧栏「**插件**」页支持**拖拽 `.mjs` 文件投放、文件选择器导入、粘贴代码导入**，导入前自动校验语法与 `fetch(ctx)` 导出，并支持一键替换、启用开关与移除；也支持命令行 `ai-turn-meter providers import <file.mjs>`；
- **自动热加载与隔离**：Daemon 按文件 `mtime` 自动热加载插件，插件元数据检查和 `fetch(ctx)` 均在独立 worker 中执行，单插件超时（默认 8s）、同步 CPU 卡死或异常不会影响内置客户端，并带 15 分钟缓存兜底；
- **全端原生展示**：插件自动出现在顶部菜单栏切换栏（`ProviderSwitcherBar`）、悬浮详情 Flyout、菜单栏图标/文本数据源、「设置 → 外部插件」详情页以及「用量」页独立账单区，支持自定义币种（`USD`/`CNY`）、多条额度进度条、每日柱状图与产品/模型分组明细；
- **最小插件示例**（保存为 `~/.local/share/ai-turn-meter/providers/my-gateway.mjs`，修改后在「设置 → 通用 → 外部数据源插件」点击「重新扫描」或等待缓存过期即可生效）：

```js
export default {
  id: 'my-gateway',
  name: 'Custom Token Gateway',
  shortName: 'Gateway',
  icon: 'building.2',          // 可选 SF Symbol 图标名
  accentColor: '#1677FF',      // 可选主题色
  currency: 'CNY',             // 'USD' | 'CNY'
  detailUrl: 'https://gateway.example.com/dashboard',
  async fetch({ nowMs, helpers }) {
    const res = await helpers.httpRequestJson('https://gateway.example.com/v1/quota', {
      headers: { Authorization: `Bearer ${process.env.MY_GATEWAY_KEY || ''}` },
    });
    const used = Number(res.data?.used || 0);
    const limit = Number(res.data?.limit || 1000);
    return {
      account: res.data?.user || 'user',
      planTitle: 'Monthly Plan',
      quotaWindows: [{ id: 'monthly', title: '本月额度', used, limit }],
      metrics: { todayCost: res.data?.todayUsed ?? 0, periodLabel: '本月', periodCost: used, periodLimit: limit },
      daily: res.data?.daily || [],       // [{ date: 'YYYY-MM-DD', cost: 12.5 }]
      breakdowns: res.data?.breakdowns || [],
    };
  },
};
```

---

## 3. 各软件采集来源与 TPS 计算口径

所有指标经 [normalizeTurn](packages/daemon/src/format.mjs) 统一规整：
- 缓存率：`cacheReadTokens / totalInputTokens * 100`
- 最小有效统计耗时门槛：`150ms`（低于门槛视为 `unavailable`，避免极短样本算出异常高 TPS）

| 工具 | 数据来源 | 速度与延迟口径 |
|---|---|---|
| **Antigravity** | 扫描 `~/.gemini/{antigravity,antigravity-ide,antigravity-cli}/brain/<sessionId>/.system_generated/logs/transcript.jsonl` 与对话元数据库；结合本地 `language_server` RPC（`GetCascadeTrajectoryGeneratorMetadata`） | 优先使用 RPC 返回的 `streamingDuration` 与 `timeToFirstToken`（`streaming_decode`）；`antigravity-subagent` 子代理单独标记并在主界面内嵌胶囊中过滤 |
| **Codex** | 监听 `~/.codex/sessions/**/*.jsonl` 中的 `token_usage_record`、`token_count`、`response_item`、`event_msg` | 合并 `event_msg:item_completed` 中 `Reasoning` 与 `AgentMessage` 的 `[started_at_ms, completed_at_ms]` 区间作为解码活跃时长（`streaming_decode`），`ttftMs` 取首个模型生成开始相对用户提交锚点延迟；无 `item_completed` 时扣除工具等待时间，且仅在 `callCount === 1 && thinkingTokens === 0` 时扣除 `time_to_first_token_ms`，避免把前置隐藏思考算进可见首字延迟导致 TPS 虚高 |
| **Claude Code / Magpie** | 监听 `~/.claude/projects/**/*.jsonl` 与 `~/.claude-magpie-desktop/projects/**/*.jsonl`（按 `requestId` / `message.id` 去重增量 usage；Magpie 回合记为 `tool=claude`、`host=claude-magpie`） | 从 `user` -> `assistant` 完整消息流提取耗时并扣除工具执行等待区间（`e2e_minus_tools` / `e2e_turn`） |
| **Cursor** | 通过 `~/.cursor/hooks.json`（根字段要求数字 `"version": 1`）挂载 7 个生命周期事件：`beforeSubmitPrompt` / `beforeShellExecution` / `afterShellExecution` / `beforeMCPExecution` / `afterMCPExecution` / `afterAgentResponse` / `stop` | 按 `conversation_id:generation_id` 去重 `afterAgentResponse`/`stop`；跨进程文件锁保护 `cursor-inflight.json`，从整轮耗时中扣除 Shell 与 MCP 执行等待时间（`e2e_minus_tools` / `e2e_turn`）；本地 Daemon 离线时自动落盘到 `~/.local/share/ai-turn-meter/cursor-spool.jsonl` 并在恢复后回放 |
| **CodeBuddy CN** | 监听 `~/Library/Application Support/CodeBuddyExtension/Data/<user>/CodeBuddyIDE/<user>/history/<workspaceHash>/<session>/index.json`（及 `messages/*.json` 中的 `statsSnapshot`）与 `~/.codebuddy/projects/**/*.jsonl` | IDE 优先使用 `statsSnapshot.elapsedMs`（`active_model`），回退 `completedAt - startedAt`；CLI 对每次调用按 `providerData.rawUsage` 去重并扣除工具等待耗时（`e2e_minus_tools`） |

Magpie 当前走组织网关，没有可查询的套餐剩余额度；Claude 卡片里的「Magpie · 本地用量」按今日/近 7 日统计本地 Token、等效费用与加权 TPS，并与「设置 → 通用 → 成本预算」里的日/周上限对照，不进行联网额度探测。

Claude 客户端拒绝调试开关，消息旁指标不走 CDP。`ai-turn-meter install`（或在桌面端「设置 → 应用接入 → Claude」中开启「回复旁 TPS」）把 `turn-meter` 插件（[packages/claude-plugin](packages/claude-plugin)）复制到本机每个 Claude 配置根目录的 `plugins/turn-meter/`，并将该路径追加到对应 `settings.json` 的 `env.CLAUDE_CODE_PLUGIN_DIRS`（保留其他已有设置与插件目录，并自动清理旧版托管的 `skills/turn-meter/`），确保即使 Claude Desktop 注入了 `--managed-settings`（含 `strictPluginOnlyCustomization`）也能在每个新会话自动加载：插件在 `turn.step` 流上测量每一步的输出与解码窗口，在 `turn.complete` 汇总为一轮一条，并在 `ui.render` 画到该轮最后一条回复下方，例如 `664.8k tok   24.4 tok/s   66.6% cached   13.4s ttft`。会话启动时还会解析本会话 transcript 回填历史回合（历史 `tok/s` 含工具耗时，读数偏低）。关闭开关或执行 `ai-turn-meter uninstall` 会移除托管插件目录并仅清理自身在 `CLAUDE_CODE_PLUGIN_DIRS` 中的路径；非 ai-turn-meter 安装的同名目录不会被覆盖或删除。

---

## 4. 软件间与窗口隔离机制

1. **存储与会话累计隔离**：
   SQLite 表 `turns`（`~/.local/share/ai-turn-meter/meter.db`）以带工具前缀的 `turn_uid` 为主键，所有轮次带独立 `tool` 字段，会话累计固定按 `WHERE tool = ? AND session_id = ?` 聚合。
2. **CDP 内嵌胶囊隔离**：
   每个客户端使用独立端口。Codex 按页面中的会话和回合 ID 取数，Antigravity 优先按会话地址查询并用正文片段匹配。Cursor 使用最近 60 条本地回合，仅在记录与页面回复能唯一对应时挂载。相同回复、多会话冲突或缺少可识别文本时，对应操作栏留空。
3. **IDE 右下角状态栏严格隔离**：
   [getMatchForIde](packages/daemon/src/store.mjs) 在传入 `tool` 时严格按 `同 tool + workspace_path` -> `同 tool + workspace_hash` -> `同 tool 最新记录` 顺序匹配；若该软件尚未产生任何记录，直接返回 `null`（状态栏显示 `等待首轮回复`），不会跨软件兜底显示其他工具在同一目录的记录。

---

## 5. Cursor Remote-SSH 接入方案

针对在 Mac 本地使用 Cursor 连接远端 Linux 开发机（如 `dev-server.example.com`）的场景，项目做了三层适配：

1. **VSIX 本地 UI 模式执行**：
   [packages/vscode-extension/package.json](packages/vscode-extension/package.json) 设置 `"extensionKind": ["ui"]`，确保状态栏扩展始终运行在 Mac 本地 UI Extension Host，直接访问本机 `http://127.0.0.1:47831`（不会尝试连接远端回环地址；若此前在远端装过旧版 `0.1.0` 需从 `~/.cursor-server` 卸载）。
2. **Daemon 原生 Hook 接口**：
   [server.mjs](packages/daemon/src/server.mjs) 提供 `POST /v1/ingest/cursor-hook`，可直接接收 Cursor Hook 的原始 stdin JSON 并交由 `processCursorHookPayload` 处理，远端主机无需安装 Node.js 或拷贝脚本，只需系统自带 `curl`。
3. **SSH 反向端口转发与隔离配置**：
   - 在 Mac `~/.ssh/config` 仅为目标开发机（例如 `Host dev-server.example.com`）添加 `RemoteForward 47831 127.0.0.1:47831` 与 `ExitOnForwardFailure no`（避免影响如 Codex 使用的 `-o ExitOnForwardFailure=yes` 的其他 SSH Host）。
   - 在远端主机 `~/.cursor/hooks.json` 配置 `"version": 1` 与 7 个事件 `curl` 上报。
   - 执行 `ai-turn-meter ssh-info <host>` 可随时生成对应的 `~/.ssh/config` 与远端 `hooks.json` 模板。

---

## 6. 分发与给其他人使用（macOS `.dmg` 软件 / Homebrew）

### 方式一：分发 `.dmg` 桌面软件（零环境依赖，推荐）

执行打包命令（需本机存在独立 arm64 Node >= 22.5，如 nvm Node 24）：

```bash
npm run release:dmg -- --repo=shadow-qw/AI-Turn-Meter
```

会通过 SwiftPM 编译原生 Swift 应用（[packages/desktop-macos/Package.swift](packages/desktop-macos/Package.swift)），并把独立 Node 24 运行时、`packages/` 与 `dist/ai-turn-meter.vsix` 一起打入 `dist/AI-Turn-Meter-<version>-arm64.dmg`（同步生成 `.dmg.sha256` 校验文件）。

收到 `.dmg` 的用户（Apple Silicon Mac，无需装 Node）：
1. 打开 `.dmg`，将 **AI Turn Meter.app** 拖入 `Applications`（应用程序）。
2. 如经浏览器/聊天工具下载触发 macOS 未公证拦截，可在「系统设置 -> 隐私与安全性」点击「仍要打开」（或终端执行 `xattr -dr com.apple.quarantine "/Applications/AI Turn Meter.app"`）。
3. 双击打开 `AI Turn Meter.app`：软件会自动完成首次本地安装并拉起后台服务，可在界面内查看 4 家实时状态与配额、切换菜单栏样式、生成每日 AI 账单小票、一键运行降智检测、生成 Cursor Remote-SSH 配置或检查更新。

### 方式二：通过 Homebrew Tap 分发 CLI

1. 在发布机器执行打包脚本：
   ```bash
   npm test
   npm run release:tarball -- --repo=shadow-qw/AI-Turn-Meter
   ```
   脚本会构建 `dist/ai-turn-meter.vsix` 与 `dist/ai-turn-meter-<version>.tar.gz`，并将 `sha256`、`homepage`、`url` 自动写入 [packaging/homebrew/ai-turn-meter.rb](packaging/homebrew/ai-turn-meter.rb)。
2. 将生成的 `.tar.gz` 上传到 GitHub Release `v<version>`，并把 `ai-turn-meter.rb` 放入 Homebrew Tap 仓库的 `Formula/ai-turn-meter.rb`。
3. 其他 Mac 开发者只需执行（Homebrew 会自动安装 `node`，无需预先配环境）：
   ```bash
   brew tap shadow-qw/tap
   brew install ai-turn-meter
   ai-turn-meter install
   ai-turn-meter doctor
   ```

> 说明：如暂未搭建 Homebrew Tap，也可将仓库或 `npm pack` 包分发给同事，在全局安装后执行 `ai-turn-meter install`。

---

## 7. CLI、HTTP API 与常用命令

### CLI 与 npm 脚本

```bash
ai-turn-meter status                 # 查看守护进程与各客户端最新轮次状态
ai-turn-meter providers [import|remove] # 管理外部数据源插件（列表、导入 .mjs 或移除）
ai-turn-meter cost [--days=7]        # 查看今日/本周/历史 Token 用量与 API 等效费用估算
ai-turn-meter search [--q=...]       # 检索历史轮次（支持 --tool= --model= --workspace= --from= --to= --limit=）
ai-turn-meter statusline [--format=] # 输出终端单行状态栏（兼容 Claude Code stdin JSON，可用 --install-claude 自动接入）
ai-turn-meter mcp                    # 以只读 stdio MCP Server 模式运行（暴露 get_usage_summary/get_quotas/get_recent_turns 等 5 个工具）
ai-turn-meter pricing [--refresh]    # 查看 models.dev + LiteLLM 定价源状态、未定价模型与 custom-pricing.json 路径
ai-turn-meter export [--format=csv]  # 导出数据（支持 --granularity=daily|sessions|turns --days=30 --out=path）
ai-turn-meter receipt [--date=...]   # 打印每日 AI 账单小票（支持 --scope=day|week|month --currency=both|usd|cny --rate=7 --theme=paper|dark --svg=out.svg）
ai-turn-meter fingerprint [--target=codex|claude|codebuddy|cursor|<endpointId>] [--model=...] # 运行 3 轮 lmfpd 模型指纹降智检测
ai-turn-meter doctor                 # 诊断 Node、LaunchAgent、Cursor Hooks、Claude 插件、VSIX 与 CDP 状态（含版本一致性告警）
ai-turn-meter install                # 注册 LaunchAgent、合并 Cursor Hooks、部署 Claude 插件、装入 VSIX 与 CLI 软链
ai-turn-meter uninstall              # 清理 LaunchAgent、VSIX、Cursor Hooks、Claude 插件与 CLI 软链
ai-turn-meter open <app|all>         # 带调试口打开客户端
ai-turn-meter ssh-info [host] [--tool=all|cursor|claude|codex] # 输出 Remote-SSH 所需 RemoteForward 与各工具上报命令
ai-turn-meter ssh-apply <host> [--remote] # 一键将 RemoteForward 写入本机 ~/.ssh/config（加 --remote 同步写远端 hooks.json）
ai-turn-meter app-autostart <enable|disable|status> # 管理菜单栏应用开机自启（兼容 on|true / off|false）
ai-turn-meter daemon [--port=47831]  # 在前台直接启动守护进程（另有 start-daemon / stop-daemon 管理 LaunchAgent）
ai-turn-meter daemon --once [--json] # 启动一次并输出状态后退出；--json 时 stdout 只保留机器可读 JSON

npm test                             # 运行 Node 单元测试（node --test tests/*.test.mjs）
npm run test:swift                   # 运行 macOS Swift Core 单元测试（swift test）
npm run test:all                     # 同时运行 Node 与 Swift 全部测试
npm run build:macos                  # 使用 SwiftPM 编译 Release arm64 macOS 应用
npm run verify:local                 # 只读扫描本机历史日志并在内存库验证口径（不写正式库/外部配置）
npm run package:vsix                 # 打包 dist/ai-turn-meter.vsix
npm run release:dmg                  # 编译原生 AI Turn Meter.app 并生成免 Node 的 arm64 DMG
npm run release:tarball              # 生成发布包并更新 Homebrew Formula sha256
npm run install:all                  # 等价于本地仓库执行 ai-turn-meter install
npm run uninstall:all                # 等价于本地仓库运行 ai-turn-meter uninstall
```

### Daemon HTTP / SSE 接口（默认 `http://127.0.0.1:47831`）

> 安全模型：守护进程仅监听回环地址，所有接口均校验 `Host` 并拒绝浏览器 `Origin` / 跨站 `Sec-Fetch-Site`；除 `GET /health` 外所有 `/v1/*` 与 `/events` 接口都要求请求头携带 `~/.local/share/ai-turn-meter/daemon.token`（`X-ATM-Token`）。`POST /v1/ingest/cursor-hook` 另接受独立的 `ingest.token`（仅授权 Hook 上报，供 Remote-SSH 场景嵌入远端 `hooks.json`；重新运行 `ai-turn-meter install` / `ssh-info` 会生成携带该 Token 的钩子命令）。状态目录与 `meter.db`、inflight、spool 等文件在启动时自动收紧为 `0700`/`0600`。

- `GET /health`：健康检查（返回 `ok`、`pid`、`port`、`version`）
- `GET /v1/apps`：各客户端安装状态、调试端口（5s 异步缓存）、外部数据源插件列表与最新轮次状态
- `GET /v1/config` & `POST /v1/config`：读取与更新全局/单软件开关、内嵌胶囊开关及 Cursor 会话配置（写操作需 `X-ATM-Token`）
- `GET /v1/providers`、`POST /v1/providers/import`、`POST /v1/providers/reload`、`DELETE /v1/providers` & `POST / DELETE /v1/providers/auth`：查看、校验导入、重载、移除外部数据源插件与管理插件认证凭证（变更与认证接口均受 `X-ATM-Token` 保护）
- `GET /v1/state?limit=20`：最新全局状态与 `byTool` 摘要
- `GET /v1/turns?limit=30&tool=&excludeCloud=1`：按时间倒序的最近轮次列表（传 `excludeCloud=1` 可过滤 `cursor-cloud` 账单行）
- `GET /v1/sessions?tool=&limit=10`：按 `(tool, session_id)` 聚合的最近会话列表（含标题、活跃状态、模型与 Token/费用汇总）
- `GET /v1/usage?days=7&tool=`：多维度用量统计、费用估算、工作区排行（`byWorkspace`）、最近会话（`recentSessions`）与各软件剩余配额卡片
- `GET /v1/receipt?date=&scope=day&groupBy=model&format=json|ascii|svg`：每日/周期 AI 账单数据、文本小票与矢量 SVG
- `GET /v1/fingerprint/overview`：本机工具检测配置（Codex / Claude / CodeBuddy / Cursor CLI）、自定义端点列表、`lmfpd` 参考库缓存元信息与最近体检记录
- `POST /v1/fingerprint/run`：手动触发对 `codex` / `claude` / `codebuddy` / `cursor` 或自定义端点 ID 的 3 轮 `lmfpd` 模型指纹检测
- `POST / DELETE /v1/fingerprint/endpoints`：自定义检测端点管理（支持 `openai` / `responses` / `anthropic` / `gemini` 协议）
- `GET /v1/match?tool=&workspace=&workspaceHash=`：IDE 窗口匹配查询（传 `tool` 时严格隔离）
- `GET /events`：SSE 实时推送（`state` / `turn` 事件）
- `GET /v1/pricing`、`POST /v1/pricing/refresh`、`POST /v1/pricing/init-custom`：查看定价源统计与未定价模型、手动同步 `models.dev` + LiteLLM、初始化 `custom-pricing.json` 模板
- `GET /v1/incidents`：获取并刷新官方服务状态（OpenAI / Claude / Cursor / Devin / Google GCP Gemini & Vertex AI）
- `GET /v1/quota/history`、`GET /v1/sessions/turns`、`GET /v1/analytics`、`GET /v1/export`：配额燃尽快照与周期、会话轮次时间轴（含 5m TTL 失效标注）、24h 活跃统计与多粒度 CSV/JSON 导出
- `GET / POST / DELETE /v1/accounts` & `POST /v1/alerts/test`：多账号配置与已缓存配额管理、Webhook 连通性测试（支持飞书、钉钉、Slack、Discord、Bark 与 HMAC-SHA256）
- `GET / POST /v1/claude/statusline`、`GET /v1/providers/templates`、`POST /v1/providers/templates/install` & `GET /v1/remote/ssh-info`：Claude Code statusLine 集成、官方插件模板安装与 Remote-SSH 命令生成
- `POST /v1/ingest`：写入单个 Turn 对象或 `{ turns: [...] }` 批量数组（受 `X-ATM-Token` 或 `ingest.token` 保护）
- `POST /v1/ingest/cursor-hook`：接收原始 Cursor Hook JSON 并就地转换入库
