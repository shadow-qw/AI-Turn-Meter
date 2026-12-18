# 更新日志

本文件记录 Wick（原名 AI Turn Meter）的功能演进与问题修复。完整发布包与各版本归档也可查看 [GitHub Releases](https://github.com/shadow-qw/wick/releases)。

## [0.3.3] - 2026-12-18

### 新增
- **只读 MCP Server 扩展至 10 工具**：在原有 5 个工具基础上新增 `get_recent_sessions`、`get_session_timeline`、`get_analytics`、`get_quota_history` 与 `get_pricing_overview`，覆盖会话聚合、逐轮时间轴诊断、活跃编码分布、配额燃尽历史与未定价模型查询。
- **轻量 `statusline` 链路**：新增只读 `GET /v1/statusline` 端点与离线 `daily_rollup` 快读路径（`readStatuslineFastOffline`），显著降低 CLI `wick statusline` 终端查询延迟与内存开销。
- **桌面端会话列表、分工具预算与未定价诊断**：
  - 「最近记录」页签支持「**轮次 / 会话**」双视图切换，可直接展开会话卡片查看逐轮时间轴（含隐私模式脱敏）。
  - 「设置 → 通用」支持全部 9 款内置工具的订阅月费与按工具日/周/月成本预算（保存时保留外部插件独立配置），并新增可折叠未定价模型清单与 `custom-pricing.json` 模板一键复制按钮。

### 优化与修复
- **安全与稳定性加固**：加固外部数据源插件的 Worker 沙箱与 RPC 校验；支持异步 Keychain 写入与写穿缓存；隔离多账号 Claude 配额缓存与 429 限流状态；静默时段告警改为延后补发而非静默丢弃。
- **SQLite 与守护进程性能优化**：补充高频查询复合索引与 `daily_rollup` 更新 `WHEN` 守卫以减少无意义触发；无目标 CDP 轮询采用自适应退避；为目录尚未存在的未安装适配器引入 `poll-policy.mjs`（30 秒低频探测并在目录出现后自动挂载 `fs.watch`）。
- **核心架构模块化拆分**：引入统一工具注册表 `tools.mjs`；将 `store.mjs`、`server.mjs` HTTP 路由组以及桌面端 `MeterViewModel` / `SettingsPanesView` 按职责拆分为清晰子模块与独立视图文件。

## [0.3.2] - 2026-12-17

### 变更与新增
- **项目更名为 Wick**：GitHub 仓库更名为 [shadow-qw/wick](https://github.com/shadow-qw/wick)，macOS 桌面应用、安装包与界面文案统一更名为 `Wick.app`、`Wick-<version>-arm64.dmg`、小票抬头 `WICK` 及更新通道。
- **新增 `wick` CLI 别名**：`package.json`、`~/.local/bin/wick` 与 Homebrew Formula 均同步提供 `wick` 命令别名，并安全跳过已存在的非 Wick 同名程序；原 `ai-turn-meter` 命令保持完全可用。
- **零迁移升级兼容**：保留内部 Bundle ID（`com.local.ai-turn-meter.app`）、LaunchAgent 标签、macOS Keychain 服务名（`com.local.ai-turn-meter`）与 `~/.local/share/ai-turn-meter` 数据目录不变，旧版 `AI Turn Meter.app` 用户直接将 `Wick.app` 拖入「应用程序」即可无缝继承全部历史记录与钥匙串凭证。

## [0.3.1] - 2026-12-17

### 修复与改进
- **macOS Keychain 超长凭证支持**：修复 `/usr/bin/security -i` 单行 4095 字节上限导致超长凭证被静默截断的问题，支持自动 gzip 压缩与 `atm-v2` 分片写入、严格 Base64 校验、幂等短路及失败回滚清理。
- **凭证存储状态准确性**：Daemon 与「设置 → 通用」现区分 `Keychain`、`部分文件 0600`（`partial`）与 `文件 0600`，避免迁移全部失败时误显示为 Keychain，并在 Keychain 临时不可读时保留 `provider-credentials.json` 中的 `_keychain` 标记且避免无效重写。
- **文档重构**：参考常见开源项目规范重写 `README.md`，补全 9 款工具说明、快速开始、MCP / StatusLine / Remote-SSH / 外部插件指南、安全与隐私说明及目录结构。

## [0.3.0] - 2026-12-17

### 新增
- **多客户端原生适配**：新增 OpenCode（SQLite 与历史 JSON）、Gemini CLI（JSONL/JSON，自动跳过 checkpoint）与 Cline / Roo Code 只读日志适配器；未安装且无数据时自动从左侧栏隐藏。
- **官方插件模板库**：新增 7 个外部数据源模板（New-API / One-API、OpenRouter、GitHub Copilot、DeepSeek、Kimi、Z.ai、MiniMax），可在「插件」设置页一键安装。
- **同厂商多账号支持**：支持 Antigravity 多活跃 LanguageServer 并行探测、切换账号后保留 `account_quotas` 缓存快照，以及 Antigravity / Codex / Cursor / Claude 独立配置目录与 Cookie 备注管理。
- **macOS Keychain 凭证托管**：默认通过系统钥匙串安全保存 Cookie、API Key、Webhook 密钥与外部插件凭证，支持在通用设置查看存储方式并按需切换。
- **告警配置化与 Webhook 推送**：支持自定义低额 / 告急阈值、基于 `pacePct` 速率的提前耗尽预警、跨零点静默时段、月度与分工具预算，以及飞书、钉钉、Slack、Discord、Bark 与通用 Webhook（含 HMAC-SHA256 签名与测试发送）。
- **配额快照持久化与燃尽曲线**：新增 `quota_snapshots` 表与 `/v1/quota/history`，在工具详情页展示 `24h / 7d / 30d` 燃尽曲线与历史重置周期最低余量。
- **深度用量分析**：新增订阅月费与回本 ROI 估算（仪表盘 + 热敏小票）、会话逐轮时间轴（含 5 分钟间隔缓存 TTL 掉落告警）、活跃编码时长与 24h 时段分布，以及按日 / 会话 / 轮次的 CSV / JSON 多粒度导出。
- **终端 StatusLine 与只读 MCP Server**：升级 `ai-turn-meter statusline`（兼容 Claude Code stdin JSON、自定义模板占位符与 `--install-claude` 自动写入 `~/.claude/settings.json`）；新增 `ai-turn-meter mcp` 只读 stdio MCP Server（提供 5 个查询工具）。
- **官方服务状态监测**：接入 OpenAI、Claude、Cursor、Devin 与 Google GCP（Gemini / Vertex AI）Statuspage 监测，并在弹窗卡片与指纹检测页展示。
- **全局隐私 / 录屏模式 (`⌘⇧P`)**：支持隐藏菜单栏、弹窗、仪表盘、最近轮次与小票中的金额、Token、邮箱、工作区路径与预览文本；可在「设置 → 通用」、菜单栏右键菜单或快捷键 `⌘⇧P` 切换。
- **Remote-SSH 扩展上报**：新增 Claude Code Stop Hook 与 Codex CLI 批量 `/v1/ingest` 上报（支持独立 `ingest.token`）。
- **应用内更新日志**：在「设置 → 关于」新增「更新日志」查看弹窗，内置 `CHANGELOG.md`。

### 改进与修复
- 扩展自动定价源（`models.dev` + LiteLLM 兜底），遇到未定价模型自动触发后台刷新，并在 CLI（`ai-turn-meter pricing`）与通用设置页暴露 `custom-pricing.json` 路径、初始化与手动同步。
- 修复 `ai-turn-meter providers` 缺失 `X-ATM-Token` 认证头、`search` 离线 `--from`/`--to` 日期过滤、帮助信息及 README / Homebrew Formula 描述过期问题。
- 修复 `statusline` 在非 TTY 管道读取结束后进程驻留的问题，以及 `/v1/remote/ssh-info` 在动态端口场景下的端口校验。

## [0.2.44] - 2026-12-17

### 修复
- 修复采集器扫描异常处理、回滚保护与 `timed_output_tokens` 统计口径。
- 优化守护进程优雅退出时序，完善 Cursor Hook 在终止或异常切换时的闭环统计。

## [0.2.43] - 2026-12-17

### 新增
- 集成 Claude `turn-meter` 内嵌插件、Magpie 用量核算与自然月统计。
- 在菜单栏概览中展示外部数据源插件配额、Devin 配额 / TPS / 会话内胶囊、全历史搜索 API 与用量热力图。
- 接入 `models.dev` 实时定价源、`statusline` 基础命令、每日/每周成本预算与无损 Remote-SSH Cursor Hooks。

### 修复与优化
- 加强守护进程未捕获异常保护、限制 LRU 缓存规模，并在 VSIX / Cursor Wait 口径与增量解析性能上做多项优化。

## [0.2.42] - 2026-12-07

### 修复
- 解耦 Cursor 配额同步并在瞬时网络异常时保留最近一次有效额度窗口，减少无谓波动。

## [0.2.41] - 2026-12-07

### 改进
- 适配 macOS 15 构建工具链并完善发行版打包流程。

## [0.2.40] - 2026-12-07

### 新增
- 支持外部数据源插件在会话过期后自动恢复认证并重新拉取配额。

## [0.2.39] - 2026-11-27

### 改进与修复
- 精准映射 Antigravity 调度器与历史代号模型价格，修正 Antigravity / Claude Code / Codex 用量统计偏差。
- 优化 CI `.nvmrc` 对齐，确保 Homebrew 发布包 sha256 可复现校验。

## [0.2.38] - 2026-11-27

### 修复
- 增强 Cursor spool 队列恢复与迁移健壮性，修复 Node 22.5 兼容性及用量筛选竞态问题。

## [0.2.37] - 2026-11-27

### 修复
- 修复跨文件去重误删 Claude 分叉会话（forked sessions）轮次的问题。

## [0.2.36] - 2026-11-27

### 修复
- 修复 Claude 跨会话文件调用去重与陈旧文件重采问题，补充 Claude 5.x 定价表。

---
> 更早版本（`v0.2.35` 及以前）请参阅 [GitHub Releases](https://github.com/shadow-qw/wick/releases)。
