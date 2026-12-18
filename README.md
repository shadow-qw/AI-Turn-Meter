<div align="center">

# Wick

**面向 macOS 的统一本地 AI 编程工具用量、配额与性能监控工具**

[![Release](https://img.shields.io/github/v/release/shadow-qw/wick?display_name=tag)](https://github.com/shadow-qw/wick/releases)
[![CI](https://img.shields.io/github/actions/workflow/status/shadow-qw/wick/ci.yml?branch=main&label=CI)](https://github.com/shadow-qw/wick/actions/workflows/ci.yml)
![Platform](https://img.shields.io/badge/macOS-13.5%2B%20%7C%20Apple%20Silicon-111827)
![Node](https://img.shields.io/badge/Node-%3E%3D%2022.5-339933)

[核心特性](#核心特性) · [支持工具](#支持工具) · [快速开始](#快速开始) · [集成与插件](#集成与插件) · [CLI 与 API](#cli-与-api) · [安全与隐私](#安全与隐私) · [更新日志](CHANGELOG.md)

</div>

---

**Wick**（原名 AI Turn Meter）将多个 AI 编程工具的本地会话日志、套餐配额与实时生成速度汇总到一套本地优先（Local-First）的监测体系中，零云端遥测，仅在需要时连接对应平台或官方 Statuspage。

整套工具由四个部分组成：

- **本地守护进程**（`com.local.ai-turn-meter.daemon`，监听 `127.0.0.1:47831`）：扫描本地日志、存储 SQLite 历史、计算等效费用与配额燃尽，并通过 HTTP / SSE 对外提供服务。
- **原生 macOS 控制台与菜单栏应用**（`Wick.app`）：提供顶部菜单栏监控、多工具概览弹窗、深度分析仪表盘、每日 AI 账单小票与设置中心。
- **统一 CLI 与只读 MCP Server**（`wick` / `ai-turn-meter`，以及 `wick mcp`）：支持状态查询、费用汇总、账单打印、Remote-SSH 配置、终端 `statusline` 与 MCP 查询。
- **通用 IDE 状态栏扩展**（`dist/ai-turn-meter.vsix`）：运行于 Cursor / CodeBuddy CN 本地 UI Extension Host，在右下角状态栏实时展示当前工作区最近轮次。

---

## 核心特性

- **9 款 AI 客户端统一监测**：覆盖 Antigravity、Codex（`ChatGPT.app`）、Claude（`Claude.app` / Claude Code / Magpie）、Cursor、CodeBuddy CN、Devin、OpenCode、Gemini CLI 与 Cline / Roo Code；未安装且无历史数据的工具会自动从侧栏隐藏。
- **原生菜单栏与回复内嵌展示**：
  - 菜单栏支持自适应双/单栏配额条、仪表盘与「纯文字」模式，可自由组合显示剩余额度、今日费用、今日 Token、实时 TPS 或最近一轮简报。
  - 支持在客户端回复操作栏内嵌单行摘要胶囊（如 `1.14M tok · 289 tok/s · $0.42`）与悬浮详情卡（输入 / 输出 / 缓存命中率 / 速度 / 会话累计）。
- **套餐配额、燃尽曲线与多账号管理**：
  - 追踪 5 小时 / 每日 / 每周等多窗口配额与 `pacePct` 消耗节奏，并将快照持久化到 `quota_snapshots` 表，在详情页呈现 `24h / 7d / 30d` 燃尽曲线与历史周期最低余量。
  - 支持同厂商多账号（如 Antigravity 多活跃 LanguageServer 并行探测、切换账号保留 `account_quotas` 快照、独立配置目录与 Cookie 备注）。
- **可配置告警、静默时段与 Webhook 推送**：支持自定义低额 / 告急阈值、按当前消耗速率提前预警、跨零点静默时段、月度与 9 款内置工具分项预算上限，以及飞书、钉钉、Slack、Discord、Bark 与通用 Webhook（支持 HMAC-SHA256 签名）。
- **深度用量分析、会话视图与每日热敏小票**：
  - 提供订阅月费回本 ROI 估算（覆盖全部 9 款内置工具）、「最近记录」页签支持**轮次 / 会话**双视图切换与会话逐轮时间轴（标注超过 5 分钟间隔的缓存 TTL 失效掉落）、活跃编码时长与 24h 时段分布，支持按日 / 会话 / 轮次导出 CSV 或 JSON。
  - 内置「每日 AI 账单」热敏小票（支持米白热敏纸 / 暗夜双主题与 `USD+¥` / `USD` / `CNY ¥` 切换），一键复制高清图片、导出 2x PNG、矢量 SVG 或纯文本小票。
- **自动定价源、未定价诊断与模型指纹检测**：
  - 内置模型定价表并自动同步 `models.dev`（LiteLLM 兜底），支持在通用设置直接展开未定价模型清单并一键复制 `custom-pricing.json` 配置模板，覆盖或补充私有模型单价。
  - 接入 OpenAI、Claude、Cursor、Devin 与 Google GCP（Gemini / Vertex AI）官方 Statuspage 状态监测。
  - 集成手动触发的 `lmfpd` 3 轮模型指纹检测，支持本机 CLI（Codex / Claude / CodeBuddy / Cursor）与自定义 `openai` / `responses` / `anthropic` / `gemini` 端点。
- **终端 StatusLine、10 工具只读 MCP 与外部插件生态**：内置 `/v1/statusline` 轻量端点与离线 `daily_rollup` 快读路径（兼容 Claude Code 单行 `statusline`）、提供 10 个只读工具的 stdio MCP Server，以及支持热加载和 worker 隔离的 `.mjs` 外部数据源插件系统（附带 7 个官方模板）。
- **全局隐私模式与 Keychain 托管**：按 `⌘⇧P`（或在设置 / 菜单栏右键菜单）一键隐藏金额、Token、邮箱、工作区路径与预览文本；敏感凭证默认托管到 macOS 系统钥匙串（自动压缩分片以兼容系统单行限制）。

---

## 支持工具

| 工具 | 采集来源 | 编辑器内嵌 / 状态栏 | 说明 |
|---|---|---|---|
| **Antigravity** | `~/.gemini/{antigravity,antigravity-ide,antigravity-cli}/brain/` + `language_server` RPC | CDP 内嵌胶囊（端口 `47924`） | 支持多账号探测与子代理过滤 |
| **Codex (`ChatGPT.app`)** | `~/.codex/sessions/**/*.jsonl` | CDP 内嵌胶囊（端口 `47921`） | 支持历史 `.jsonl.zst` 与 5h/周配额 |
| **Claude (`Claude.app` / Code)** | `~/.claude/projects/**/*.jsonl` & `~/.claude-magpie-desktop/projects/**/*.jsonl` | 托管插件 `turn-meter`（免 CDP） | 支持 Magpie 本地成本核算与代理额度同步 |
| **Cursor** | `~/.cursor/hooks.json`（7 个生命周期事件 + 离线 spool） | VSIX 状态栏 + 可选 CDP（端口 `47922`） | 支持 Remote-SSH 与双池 / Grok Bot 配额 |
| **CodeBuddy CN** | `CodeBuddyExtension/.../history` & `~/.codebuddy/projects/**/*.jsonl` | VSIX 状态栏 + 可选 CDP（端口 `47923`） | IDE 与 CLI 双源去重统计 |
| **Devin** | `~/.local/share/devin/cli/sessions.db` | CDP 内嵌胶囊（端口 `47925`） | 同步日/周缓存配额与会话标题 |
| **OpenCode** | `~/.local/share/opencode`、`~/Library/Application Support/opencode`、`$XDG_DATA_HOME/opencode` | 菜单栏与仪表盘（免 CDP） | 支持 SQLite 与旧版 JSON 只读解析 |
| **Gemini CLI** | `~/.gemini/tmp/` JSONL / JSON 会话记录 | 菜单栏与仪表盘（免 CDP） | 自动跳过 checkpoint 文件 |
| **Cline / Roo Code** | IDE `globalStorage`（`saoudrizwan.claude-dev`、`rooveterinaryinc.roo-cline`） | 菜单栏与仪表盘（免 CDP） | 解析 `api_req_started` 只读消息 |

<details>
<summary>采集口径、隔离机制与各工具行为细节</summary>

- **统一指标规整**（[format.mjs](packages/daemon/src/format.mjs)）：缓存率 = `cacheReadTokens / totalInputTokens * 100`；低于 `150ms` 的极短样本自动标记速度不可用（`unavailable`），避免异常尖峰读数。
- **TPS 口径分级**：
  - `streaming_decode`：优先采用 Antigravity RPC 的 `streamingDuration` 或 Codex `item_completed`（`Reasoning` + `AgentMessage` 区间），扣除隐藏思考误算；
  - `active_model`：优先采用模型自身上报的活跃耗时（如 CodeBuddy `statsSnapshot.elapsedMs`）；
  - `e2e_minus_tools` / `e2e_turn`：从完整交互耗时中扣除 Shell / MCP 等工具等待时长。
- **严格隔离**：SQLite `turns` 表以 `<tool>:<session>:<turn>` 为主键，会话累计按 `WHERE tool = ? AND session_id = ?` 聚合；IDE 右下角状态栏（[getMatchForIde](packages/daemon/src/store.mjs)）在指定 `tool` 时绝不跨软件串显。
- **Claude 托管插件**：官方客户端禁用调试口，`wick install` 会将 [packages/claude-plugin](packages/claude-plugin) 部署到对应配置目录的 `plugins/turn-meter/` 并写入 `settings.json` 的 `env.CLAUDE_CODE_PLUGIN_DIRS`（`uninstall` 时仅清理自身托管目录，不误删已有同名插件）。
- **程序坞启动器**：可在设置中为 Antigravity / Cursor 生成 `~/Applications/Wick/` 启动器，或运行 `wick dock-launcher <app>` 获取路径并拖入 Dock。

</details>

---

## 快速开始

### 环境要求

- **操作系统**：macOS 13.5+（推荐 Apple Silicon）。
- **运行环境**：
  - `.dmg` 安装包已内置独立 Node 24 运行时，**开箱即用、无需额外安装 Node**。
  - 通过 Homebrew 或源码安装 CLI / Daemon 需要 **Node.js `>= 22.5.0`**（支持内置 `node:sqlite`）。

### 安装方式

#### 方式一：下载桌面安装包（`.dmg`，推荐）

1. 前往 [GitHub Releases](https://github.com/shadow-qw/wick/releases) 下载最新版 `Wick-<version>-arm64.dmg`。
2. 打开 `.dmg`，将 **Wick.app** 拖入「应用程序（`/Applications`）」。
3. 若首次打开遇到未公证拦截，可在「系统设置 → 隐私与安全性」点击「仍要打开」，或运行：
   ```bash
   xattr -dr com.apple.quarantine "/Applications/Wick.app"
   ```
4. 双击启动即可自动完成 LaunchAgent、Hooks、Claude 插件、VSIX 与 `wick` / `ai-turn-meter` CLI 的初始化安装；原 `AI Turn Meter.app` 用户直接升级安装即可继承历史数据与钥匙串凭证。

#### 方式二：通过 Homebrew 安装

Homebrew Formula 名称保持为 `ai-turn-meter`，安装后同时提供 `wick` 与 `ai-turn-meter` 两条等价命令：

```bash
brew tap shadow-qw/tap
brew install ai-turn-meter
wick install
wick doctor
```

#### 方式三：从源码运行

```bash
git clone https://github.com/shadow-qw/wick.git
cd wick
npm run install:all
wick doctor
```

### 启用编辑器内嵌胶囊（可选）

如果需要 Antigravity、Codex Desktop、Cursor、CodeBuddy CN 或 Devin 在回复旁直接挂载内嵌胶囊，请通过以下命令带调试端口启动对应客户端：

```bash
wick open antigravity   # 或 codex / cursor / codebuddy / devin / all
```

> 安全约束：`wick open` 在目标应用已运行时仅通过 AppleScript 温和请求退出（最长等待 8 秒），绝不强制 `pkill`，也不会修改任何 `.app` 签名。

### 卸载

```bash
wick uninstall
```

该命令会清理 LaunchAgent、VSIX、托管的 Cursor Hooks、Claude `turn-meter` 插件与托管的 CLI 软链接（保留个人数据、非托管配置以及非 Wick 创建的同名二进制）。

---

## 集成与插件

### 只读 MCP Server

守护进程启动后，可将 `wick mcp`（或 `ai-turn-meter mcp`）接入任意支持 stdio MCP 的客户端（如 Claude Desktop、Cursor、Codex 等）：

```json
{
  "mcpServers": {
    "wick": {
      "command": "wick",
      "args": ["mcp"]
    }
  }
}
```

当前暴露 10 个只读工具：
- `get_usage_summary`：查询指定天数与工具维度的用量、费用、模型统计与 ROI
- `get_quotas`：查询各客户端与已配置账号的配额窗口与消耗节奏
- `get_recent_turns`：搜索或读取最近对话轮次与 Token / 速度明细
- `get_statusline`：生成紧凑状态栏文本摘要
- `get_provider_incidents`：查询各官方服务的实时 Statuspage 事件状态
- `get_recent_sessions`：按会话聚合查询最近编程会话的标题、工作区、模型、Token 与费用
- `get_session_timeline`：获取指定会话的逐轮时间轴、上下文增长与缓存 TTL 失效诊断
- `get_analytics`：获取活跃编码时长估算、24h 时段分布与缓存 TTL 命中率诊断
- `get_quota_history`：查询配额燃尽历史时间序列与历史重置周期最低余量
- `get_pricing_overview`：查询定价源元数据、内置/同步/自定义模型数量与未定价模型清单

### 终端 StatusLine（支持 Claude Code）

```bash
# 查看当前终端状态行
wick statusline

# 自动写入 ~/.claude/settings.json 的 statusLine 配置
wick statusline --install-claude
```

### Remote-SSH 远端开发机上报

针对本地 macOS 客户端连接远端 Linux 开发机的场景，支持在远端仅用自带 `curl` 与 SSH 反向隧道回传数据：

```bash
# 查看对应工具的 ~/.ssh/config 与远端上报配置（cursor / claude / codex / all）
wick ssh-info dev-server.example.com --tool=all

# 自动将 RemoteForward 47831 写入本机 ~/.ssh/config（加 --remote 可同步写入远端配置）
wick ssh-apply dev-server.example.com --remote
```

VSIX 扩展已在 [packages/vscode-extension/package.json](packages/vscode-extension/package.json) 声明 `"extensionKind": ["ui"]`，确保始终运行在 Mac 本地 UI Extension Host，直接读取本机 `127.0.0.1:47831`；远端 Hook 通过独立 `ingest.token` 上报到 `/v1/ingest` 或 `/v1/ingest/cursor-hook`。

### 自定义模型定价

守护进程会自动拉取 `models.dev` 与 LiteLLM 定价源缓存；遇到未收录的模型或私有部署折扣价时，可查看路径并生成模板：

```bash
wick pricing             # 查看定价源、未定价模型与 custom-pricing.json 路径
wick pricing --refresh   # 立即从 models.dev + LiteLLM 同步最新价格表
```

### 外部数据源插件（`.mjs`）

无需修改源码即可接入中转站、多云聚合网关或私有企业接口。仓库内置 7 个官方模板位于 [examples/providers/](examples/providers/)：

`new-api.mjs` · `openrouter.mjs` · `github-copilot.mjs` · `deepseek.mjs` · `kimi.mjs` · `zai.mjs` · `minimax.mjs`

可在桌面端「**插件**」页拖拽导入、一键安装官方模板，或通过命令行安装：

```bash
wick providers import ~/.local/share/ai-turn-meter/providers/my-gateway.mjs
```

插件运行在独立 worker 中（按 `mtime` 自动热加载，单插件 8s 超时保护与 15 分钟缓存兜底）。

<details>
<summary>查看最小外部数据源插件（.mjs）示例</summary>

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

</details>

---

## CLI 与 API

### 常用 CLI 命令

> `ai-turn-meter` 与 `wick` 完全等价，均支持以下所有子命令：

```bash
# 状态、诊断与统计
wick status                       # 查看守护进程与各客户端最新轮次状态
wick cost [--days=7]              # 查看今日 / 本周 / 历史 Token 与等效费用
wick search [--q=...]             # 检索历史轮次（支持 --tool= --model= --workspace= --from= --to= --limit=）
wick export [--format=csv]        # 导出数据（--granularity=daily|sessions|turns --days=30 --out=path）
wick receipt [--date=...]         # 输出每日 AI 账单（--scope=day|week|month --currency=both|usd|cny --theme=paper|dark --svg=out.svg）
wick doctor                       # 诊断 Node、LaunchAgent、Hooks、Claude 插件、VSIX 与 CDP 状态

# 配额源、定价与指纹检测
wick providers [import|remove]    # 管理外部数据源插件（列表 / 导入 .mjs / 移除）
wick pricing [--refresh]          # 查看与刷新模型定价源、未定价模型与 custom-pricing.json 路径
wick fingerprint [--target=...]   # 手动触发 3 轮 lmfpd 模型指纹降智检测

# 终端、SSH 与系统管理
wick statusline [--install-claude] # 输出单行状态栏或配置 Claude Code statusLine
wick mcp                          # 以只读 stdio MCP Server 模式运行
wick install / uninstall          # 安装或清理 LaunchAgent、Hooks、插件与 VSIX
wick open <app|all>               # 带调试端口启动目标客户端
wick dock-launcher <app>          # 获取程序坞启动器路径
wick ssh-info / ssh-apply <host>  # 生成或写入 Remote-SSH 隧道与远端上报配置
wick app-autostart <enable|disable|status> # 管理菜单栏应用开机自启
wick daemon [--port=47831]        # 前台运行守护进程（支持 --once --json，另有 start-daemon / stop-daemon）
```

<details>
<summary>Daemon HTTP / SSE 接口列表（默认 http://127.0.0.1:47831）</summary>

所有 `/v1/*` 与 `/events` 接口（除 `GET /health` 外）均须携带 `X-ATM-Token`（`~/.local/share/ai-turn-meter/daemon.token`）。

- `GET /health`：健康检查（返回 `ok`、`pid`、`port`、`version`、适配器与 SQLite 指标）
- `GET /events`：SSE 实时推送（`state` / `turn` 事件）
- `GET /v1/apps`、`GET /v1/state?limit=20`：客户端与插件列表、最新全局状态与 `byTool` 摘要
- `GET /v1/turns?limit=30&tool=&excludeCloud=1`、`GET /v1/turns/search`：最近轮次列表与条件分页检索
- `GET /v1/sessions?tool=&limit=10`、`GET /v1/sessions/turns`：会话聚合列表与逐轮时间轴（含 5 分钟 TTL 失效标注）
- `GET /v1/statusline?days=1&tool=`、`GET /v1/usage?days=7&tool=`、`GET /v1/analytics`、`GET /v1/export`：轻量状态行摘要、多维度用量卡片、24h 活跃分布、ROI 与 CSV/JSON 导出
- `GET /v1/quota/history`、`GET /v1/incidents`：配额燃尽历史快照、重置周期统计与官方 Statuspage 事件
- `GET /v1/receipt?date=&scope=day&groupBy=model&format=json|ascii|svg`：每日/周期热敏小票数据、纯文本与 SVG
- `GET / POST /v1/config`、`POST /v1/cursor/sync-local`、`POST /v1/claude/sync-local`：读取与更新配置、同步本机 Cookie/凭据
- `GET / POST / DELETE /v1/accounts`、`POST /v1/alerts/test`：多账号配置/配额缓存与 Webhook 连通性测试
- `GET /v1/pricing`、`POST /v1/pricing/refresh`、`POST /v1/pricing/init-custom`：定价源查询、刷新与模板初始化
- `GET /v1/providers`、`GET /v1/providers/templates`、`POST /v1/providers/templates/install`、`POST /v1/providers/import`、`POST /v1/providers/reload`、`DELETE /v1/providers`、`POST / DELETE /v1/providers/auth`：外部数据源插件与鉴权管理
- `GET /v1/fingerprint/overview`、`POST /v1/fingerprint/run`、`POST / DELETE /v1/fingerprint/endpoints`：模型指纹与自定义端点管理
- `GET / POST /v1/claude/statusline`、`GET /v1/remote/ssh-info`、`GET /v1/match`：statusLine、Remote-SSH 生成与 IDE 窗口匹配
- `POST /v1/ingest`、`POST /v1/ingest/cursor-hook`：单条/批量轮次及 Cursor Hook 上报（支持独立 `ingest.token`）

</details>

---

## 安全与隐私

- **仅限本地回环监听**：守护进程只监听 `127.0.0.1`，所有请求强制校验 `Host` 并拒绝携带浏览器 `Origin` 或跨站 `Sec-Fetch-Site` 头的访问。
- **双令牌分级鉴权**：本地管理与查询接口要求 `~/.local/share/ai-turn-meter/daemon.token`（`X-ATM-Token`）；Remote-SSH 场景提供作用域更小的独立 `ingest.token`，仅授权数据上报端点。
- **macOS Keychain 凭证托管**：Cookie、API Key、Webhook 密钥与外部插件凭证默认通过苹果签名的 `/usr/bin/security -i`（标准输入写入，不暴露在进程命令行参数中）存入系统钥匙串（service: `com.local.ai-turn-meter`）；针对 `security -i` 的 4095 字节单行缓冲限制，自动执行 gzip 压缩与分片存储并在写入后回读校验，并在设置页如实展示 `Keychain` / `部分文件 0600` / `文件 0600`。
- **全局隐私 / 录屏模式（`⌘⇧P`）**：开启后立即对菜单栏、弹窗、仪表盘、最近轮次与每日小票中的金额、Token、邮箱、工作区路径及回复预览脱敏。
- **严格目录与文件权限**：运行数据目录（`~/.local/share/ai-turn-meter`）与 `meter.db`、`config.json`、`provider-credentials.json` 等文件启动时自动收敛为 `0700` / `0600`。

---

## 架构与目录

```text
  Antigravity Logs + RPC ───────────────────────┐
  Codex JSONL (.codex/sessions) ────────────────┤
  Claude Code / Magpie JSONL ───────────────────┤
  Cursor Hooks (本地 / Remote-SSH) ─────────────┼─▶ Daemon (127.0.0.1:47831)
  CodeBuddy IDE & CLI / Devin SQLite ───────────┤     ├─ TurnStore & quota_snapshots (SQLite)
  OpenCode / Gemini CLI / Cline / Roo Code ─────┤     ├─ Pricing (models.dev + LiteLLM + custom)
  外部 .mjs 插件 (Worker 隔离) ─────────────────┘     ├─ Keychain / Webhook Alerts / Statuspage
                                                      ├─ Receipt (ASCII / SVG) & lmfpd 检测
                                                      ├─ HTTP + SSE (/v1/*, /events) & MCP Server
                                                      └─ CdpInlineInjector (WebSocket :47921-:47925)
```

<details>
<summary>核心源码目录映射</summary>

- 守护进程与服务入口：[packages/daemon/bin/daemon.mjs](packages/daemon/bin/daemon.mjs)、[packages/daemon/bin/cli.mjs](packages/daemon/bin/cli.mjs)、[packages/daemon/src/tools.mjs](packages/daemon/src/tools.mjs)、[packages/daemon/src/server.mjs](packages/daemon/src/server.mjs)（路由、配置与指标模块化拆分于 [packages/daemon/src/server/](packages/daemon/src/server/)）
- 存储、定价与配额引擎：[packages/daemon/src/store.mjs](packages/daemon/src/store.mjs)（辅助、Schema 与分析拆分子模块位于 [packages/daemon/src/store/](packages/daemon/src/store/)）、[packages/daemon/src/pricing.mjs](packages/daemon/src/pricing.mjs)、[packages/daemon/src/pricing-feed.mjs](packages/daemon/src/pricing-feed.mjs)、[packages/daemon/src/quota.mjs](packages/daemon/src/quota.mjs)、[packages/daemon/src/format.mjs](packages/daemon/src/format.mjs)
- 安全、通知与状态监测：[packages/daemon/src/keychain.mjs](packages/daemon/src/keychain.mjs)、[packages/daemon/src/alerts.mjs](packages/daemon/src/alerts.mjs)、[packages/daemon/src/statuspage.mjs](packages/daemon/src/statuspage.mjs)
- 小票、终端与 MCP：[packages/daemon/src/receipt.mjs](packages/daemon/src/receipt.mjs)、[packages/daemon/src/statusline.mjs](packages/daemon/src/statusline.mjs)、[packages/daemon/src/mcp-server.mjs](packages/daemon/src/mcp-server.mjs)
- 模型指纹检测：[packages/daemon/src/fingerprint.mjs](packages/daemon/src/fingerprint.mjs)、[packages/daemon/src/vendor/lmfpd-sdk.mjs](packages/daemon/src/vendor/lmfpd-sdk.mjs)
- 客户端适配器与官方插件模板：[packages/daemon/src/adapters/](packages/daemon/src/adapters/)、[examples/providers/](examples/providers/)
- CDP 注入与本机安装器：[packages/daemon/src/cdp-injector.mjs](packages/daemon/src/cdp-injector.mjs)、[packages/daemon/src/installer.mjs](packages/daemon/src/installer.mjs)、[packages/daemon/src/apps.mjs](packages/daemon/src/apps.mjs)
- 原生 macOS 应用（SwiftPM）：[packages/desktop-macos/](packages/desktop-macos/)（`AITurnMeterCore` + `AITurnMeterApp` + `AITurnMeterCoreTests`）
- IDE 状态栏与 Claude 插件：[packages/vscode-extension/](packages/vscode-extension/)、[packages/claude-plugin/](packages/claude-plugin/)
- 安装、打包脚本与 Homebrew Formula：[scripts/](scripts/)、[packaging/homebrew/ai-turn-meter.rb](packaging/homebrew/ai-turn-meter.rb)

</details>

---

## 开发与打包

发布构建脚本默认对齐 `.nvmrc`（Node `24.12.0`）：

```bash
npm run check:static      # 检查全部 JS 文件语法
npm test                  # 运行 Node 单元测试
npm run test:swift        # 运行 Swift Core 单元测试
npm run test:all          # 运行 Node + Swift 全量测试
npm run verify:local      # 只读扫描本机历史日志并在内存库校验口径
npm run build:macos       # 编译 Release arm64 macOS 应用
npm run package:vsix      # 打包 dist/ai-turn-meter.vsix
npm run release:dmg       # 编译原生应用并生成免 Node 的 arm64 DMG
npm run release:tarball   # 生成发布包并自动更新 Homebrew Formula sha256
npm run check:release     # 发布前一致性与干净工作区校验
```

---

## 更新日志与贡献

- 版本演进与修复明细见 [CHANGELOG.md](CHANGELOG.md) 与 [GitHub Releases](https://github.com/shadow-qw/wick/releases)。
- 欢迎通过 Issue 反馈适配问题或提交 Pull Request。
- 注：仓库当前尚未添加独立 `LICENSE` 文件。
