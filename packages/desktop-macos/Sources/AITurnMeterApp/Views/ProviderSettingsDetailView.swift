import AITurnMeterCore
import AppKit
import SwiftUI

struct ProviderSettingsDetailView: View {
  @ObservedObject var vm: MeterViewModel
  let key: String

  var body: some View {
    if vm.isExternalProvider(key) {
      ExternalProviderDetailView(vm: vm, key: key)
    } else {
      builtInBody
    }
  }

  @ViewBuilder
  private var builtInBody: some View {
    let entry = vm.apps[key]
    let card = vm.usageData?.cards?[key]
    let latestTurn = entry?.latestTurn
    let rawWindows = card?.quotaWindows ?? []
    let windows = (key == "claude" && !vm.claudeQuotaEnabled) ? [] : rawWindows
    let appInstalled = entry?.installed ?? false
    let hasCliActivity = !windows.isEmpty
      || ((key != "claude" || vm.claudeQuotaEnabled) && card?.accountEmail != nil)
      || latestTurn != nil
      || (card?.today.turnCount ?? 0) > 0
      || (card?.days30.turnCount ?? 0) > 0
    let isAvailable = appInstalled || hasCliActivity || (key == "claude" && (entry?.claudePlugin?.targetCount ?? 0) > 0)
    let enabled = vm.isToolEnabled(key)
    let active = isAvailable && vm.isActiveOverall && enabled
    let isDimmed = !isAvailable || !enabled || !vm.masterEnabled
    let inlineEnabled = appInstalled && vm.shouldLaunchWithInlineTPS(key)
    let canReconnectInline = inlineEnabled && entry?.needsInlineRestart == true && !vm.runtime.runningFromDmg

    let statusText: String = {
      if !isAvailable { return "未安装" }
      if !vm.daemonOnline { return "后台未启动" }
      if !vm.masterEnabled { return "全局暂停" }
      if !enabled { return "已关闭" }
      if key == "claude" {
        if !vm.claudeQuotaEnabled {
          return appInstalled ? ((entry?.running ?? false) ? "正常运行 · 纯本地" : "已安装 · 纯本地") : "正常运行 · CLI 纯本地"
        }
        return appInstalled ? ((entry?.running ?? false) ? "正常运行" : "已安装") : "正常运行 · CLI 模式"
      }
      if !appInstalled { return "正常运行 · CLI 模式" }
      return entry?.running == true ? "正在运行" : "未启动"
    }()

    ScrollView {
      VStack(alignment: .leading, spacing: 18) {
        // Card 1: Clean Provider Header & Core Info
        SettingsGroupCard {
          HStack(spacing: 10) {
            ToolGlyph.iconView(for: key, size: 20)
              .foregroundColor(isAvailable && enabled && vm.masterEnabled ? .primary : .secondary)
              .frame(width: 24, height: 24)

            Text(vm.displayTitle(for: key))
              .font(.system(size: 14.5, weight: .semibold))
              .foregroundColor(isAvailable && enabled && vm.masterEnabled ? .primary : .secondary)

            Spacer()

            Button {
              vm.refreshDoctorAndBootstrap()
              vm.fetchUsageSummary(forceRefresh: true)
            } label: {
              Image(systemName: "arrow.clockwise")
                .font(.system(size: 12))
                .foregroundColor(.secondary)
            }
            .buttonStyle(.borderless)
            .help("刷新")

            Toggle("", isOn: Binding(
              get: { isAvailable && enabled && vm.isActiveOverall },
              set: { vm.setToolEnabled(key, enabled: $0) }
            ))
            .toggleStyle(.switch)
            .labelsHidden()
            .controlSize(.small)
            .disabled(!isAvailable || vm.busy || vm.runtime.runningFromDmg)
          }
          .padding(.horizontal, 14)
          .padding(.vertical, 11)

          VStack(spacing: 0) {
            Divider().padding(.leading, 14)

            HStack(spacing: 8) {
              Text("状态")
                .font(.system(size: 12.5))
              Spacer()
              if appInstalled && entry?.appPath != nil {
                Button("打开") {
                  vm.openClientApp(key)
                }
                .buttonStyle(.bordered)
                .controlSize(.mini)
                .disabled(vm.busy)
                .help(inlineEnabled ? "启动时自动接入回复旁 TPS。已运行时切到现有窗口。" : "打开客户端")
              }
              Text(statusText)
                .font(.system(size: 12.5))
                .foregroundColor(!enabled || !vm.masterEnabled ? .secondary : (active ? .secondary : .orange))
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)

            if key != "claude" {
              Divider().padding(.leading, 14)
              settingsControlRow(title: ["codex", "antigravity", "devin"].contains(key) ? "回复旁 TPS" : "客户端 TPS 显示") {
                if inlineEnabled {
                  if let status = entry?.inlineStatusText {
                    Text(status)
                      .foregroundStyle(.secondary)
                      .help(entry?.inlinePageDetail ?? status)
                  } else if entry?.running == true {
                    Text("消息旁待接入")
                      .foregroundStyle(.secondary)
                    if canReconnectInline {
                      Button("重启并接入") {
                        vm.restartPendingAppsForInlineTPS([key])
                      }
                      .buttonStyle(.bordered)
                      .controlSize(.mini)
                      .disabled(vm.busy)
                      .help("退出后带调试口重新打开客户端")
                    }
                  } else {
                    Text("从这里或菜单栏打开即可接入")
                      .foregroundStyle(.secondary)
                  }
                }
                Toggle("", isOn: Binding(
                  get: { inlineEnabled },
                  set: { vm.setInlineToolEnabled(key, enabled: $0) }
                ))
                .toggleStyle(.switch)
                .labelsHidden()
                .controlSize(.small)
                .disabled(!appInstalled || !enabled || !vm.isActiveOverall || vm.busy || vm.runtime.runningFromDmg)
                .help("显示此客户端的 TPS")
              }
              if appInstalled && ["antigravity", "cursor", "devin"].contains(key) {
                Divider().padding(.leading, 14)
                settingsControlRow(title: "程序坞启动器") {
                  Button("在 Finder 中显示") { vm.revealDockLauncher(key) }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(vm.busy || vm.runtime.runningFromDmg)
                    .help("首次使用会创建启动器，将它拖入程序坞即可")
                }
              }
            } else {
              Divider().padding(.leading, 14)
              let claudeInlineOn = vm.isActiveOverall && enabled && vm.inlineMasterEnabled && vm.isInlineToolEnabled("claude")
              let claudePlugin = entry?.claudePlugin
              settingsControlRow(title: "回复旁 TPS") {
                if let status = entry?.claudePluginStatusText {
                  Text(status)
                    .foregroundStyle(.secondary)
                    .help(entry?.claudePluginDetail ?? status)
                  if claudeInlineOn,
                     let plugin = claudePlugin,
                     plugin.sourceAvailable,
                     plugin.targetCount > 0,
                     plugin.managedCount + plugin.foreignCount < plugin.targetCount,
                     !vm.runtime.runningFromDmg {
                    Button("立即部署") {
                      vm.setInlineToolEnabled("claude", enabled: true)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.mini)
                    .disabled(vm.busy)
                    .help("将 turn-meter 插件部署到本机 Claude 配置目录（新会话生效）")
                  }
                } else if claudeInlineOn {
                  Text("新会话生效")
                    .foregroundStyle(.secondary)
                }
                Toggle("", isOn: Binding(
                  get: { claudeInlineOn },
                  set: { vm.setInlineToolEnabled("claude", enabled: $0) }
                ))
                .toggleStyle(.switch)
                .labelsHidden()
                .controlSize(.small)
                .disabled(!enabled || !vm.isActiveOverall || vm.busy || vm.runtime.runningFromDmg)
                .help("开启时部署本地 turn-meter 插件到 Claude 配置目录，关闭时移除本工具管理的副本（新会话生效）")
              }
              Divider().padding(.leading, 14)
              HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                  Text("联网同步 5h / 每周配额")
                    .font(.system(size: 12.5))
                    .foregroundColor(.primary)
                  Text("默认关闭，仅纯本地离线统计 Token、费用与轮次（0 风控）")
                    .font(.system(size: 11))
                    .foregroundColor(.secondary)
                    .lineLimit(2)
                }
                Spacer(minLength: 12)
                Toggle("", isOn: Binding(
                  get: { vm.claudeQuotaEnabled },
                  set: { vm.setClaudeQuotaEnabled($0) }
                ))
                .toggleStyle(.switch)
                .labelsHidden()
                .controlSize(.small)
                .disabled(!enabled || !vm.isActiveOverall || vm.busy || vm.runtime.runningFromDmg)
                .help("开启后才会读取本机凭证或网页会话，并通过代理联网同步 Claude 5 小时与每周额度百分比")
              }
              .padding(.horizontal, 14)
              .padding(.vertical, 10)
            }

            if (key != "claude" || vm.claudeQuotaEnabled), (card?.accountEmail != nil || card?.planTitle != nil) {
              Divider().padding(.leading, 14)
              let acctDisplay = card?.accountEmail.map { PrivacyRedactor.redactEmail($0, enabled: vm.privacyMode) }
              settingsKVRow(
                title: "账户",
                value: [acctDisplay, card?.planTitle].compactMap { $0 }.joined(separator: " · ")
              )
            }
          }
          .opacity(isDimmed ? 0.42 : 1.0)
          .disabled(isDimmed)
        }

          if key == "cursor" || (key == "claude" && vm.claudeQuotaEnabled) || latestTurn != nil {
            SettingsGroupCard {
              VStack(spacing: 0) {
                if key == "cursor" {
                  HStack(spacing: 8) {
                    Text("会话授权")
                      .font(.system(size: 12.5))
                    Spacer()
                    Button(vm.hasCursorCookie ? "已连接 · 重新登录…" : "网页登录同步…") {
                      vm.showCursorLoginSheet = true
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.mini)
                    Button("Cookie…") {
                      vm.cursorCookieDraft = ""
                      vm.showCursorCookieSheet = true
                    }
                    .buttonStyle(.borderless)
                    .font(.system(size: 12))
                    .foregroundColor(WickPalette.accent)
                  }
                  .padding(.horizontal, 14)
                  .padding(.vertical, 10)
                } else if key == "claude", vm.claudeQuotaEnabled {
                  HStack(spacing: 8) {
                    Text("会话授权")
                      .font(.system(size: 12.5))
                    Spacer()
                    Button("读取本机") {
                      vm.syncClaudeFromLocalApp()
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.mini)
                    .disabled(vm.busy)
                    Button(vm.hasClaudeCookie ? "已连接 · 重新登录…" : "网页登录同步…") {
                      vm.showClaudeLoginSheet = true
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.mini)
                    Button("Cookie…") {
                      vm.claudeCookieDraft = ""
                      vm.showClaudeCookieSheet = true
                    }
                    .buttonStyle(.borderless)
                    .font(.system(size: 12))
                    .foregroundColor(WickPalette.accent)
                  }
                  .padding(.horizontal, 14)
                  .padding(.vertical, 10)
                  Divider().padding(.leading, 14)
                  HStack(spacing: 8) {
                    Text("网络代理")
                      .font(.system(size: 12.5))
                    Spacer()
                    Text(vm.claudeProxyUrl.isEmpty ? vm.claudeActiveProxySummary : PrivacyRedactor.redactText(vm.claudeActiveProxySummary, enabled: vm.privacyMode))
                      .font(.system(size: 11.5))
                      .monospacedDigit()
                      .foregroundColor(vm.hasUsableClaudeProxy ? .secondary : .orange)
                      .lineLimit(1)
                      .truncationMode(.middle)
                    Button("配置代理…") {
                      vm.claudeProxyDraft = vm.claudeProxyUrl
                      vm.showClaudeProxySheet = true
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.mini)
                  }
                  .padding(.horizontal, 14)
                  .padding(.vertical, 10)
                }

                if let turn = latestTurn {
                  let summaryText = turn.inlineText ?? turn.tps.map { MeterFormat.tps($0) }
                  if let summary = summaryText, !summary.isEmpty {
                    if key == "cursor" || (key == "claude" && vm.claudeQuotaEnabled) { Divider().padding(.leading, 14) }
                    HStack(spacing: 8) {
                      Text("最近轮次")
                        .font(.system(size: 12.5))
                      Spacer()
                      Text(PrivacyRedactor.redactText(summary, enabled: vm.privacyMode))
                        .font(.system(size: 12))
                        .monospacedDigit()
                        .foregroundColor(.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                      Button("查看") {
                        vm.recentTurnsFilterTool = key
                        vm.openSettingsPane(.turns)
                      }
                      .buttonStyle(.borderless)
                      .font(.system(size: 12))
                      .foregroundColor(WickPalette.accent)
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                  }
                }
              }
            }
          }

        // Card 2: Quota & Spend (Core Focus)
        VStack(alignment: .leading, spacing: 8) {
          Text("额度与用量")
            .font(.system(size: 12.5, weight: .semibold))
            .foregroundColor(.secondary)
            .padding(.horizontal, 2)

          SettingsGroupCard {
            if !windows.isEmpty {
              ForEach(Array(windows.enumerated()), id: \.element.id) { idx, win in
                if idx > 0 {
                  Divider().padding(.leading, 14)
                }
                providerQuotaRow(win: win)
              }
              if let resetCredits = card?.resetCreditsText, !resetCredits.isEmpty {
                Divider().padding(.leading, 14)
                settingsKVRow(
                  title: key == "cursor" ? "按需超额用量" : (key == "claude" ? "额外按量用量" : "附加额度"),
                  value: PrivacyRedactor.redactText(resetCredits, enabled: vm.privacyMode)
                )
              }
              Divider().padding(.leading, 14)
            } else if key == "cursor" {
              HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                  Text("套餐剩余额度")
                    .font(.system(size: 12.5))
                    .foregroundColor(.primary)
                  Text(
                    card?.quotaHint ?? (
                      vm.hasCursorCookie
                        ? "未读取到套餐限额，可读取本机凭证或重新登录"
                        : "需连接 cursor.com 会话，才可同步套餐剩余百分比与重置时间"
                    )
                  )
                  .font(.system(size: 11))
                  .foregroundColor(.secondary)
                  .lineLimit(2)
                }
                Spacer(minLength: 8)
                Button("读取本机") {
                  vm.syncCursorFromLocalApp()
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.mini)
                .tint(WickPalette.accentFill)
                .disabled(vm.busy)

                Button(vm.hasCursorCookie ? "重登…" : "网页登录…") {
                  vm.showCursorLoginSheet = true
                }
                .buttonStyle(.bordered)
                .controlSize(.mini)

                Button("Cookie…") {
                  vm.cursorCookieDraft = ""
                  vm.showCursorCookieSheet = true
                }
                .buttonStyle(.bordered)
                .controlSize(.mini)
              }
              .padding(.horizontal, 14)
              .padding(.vertical, 10)
              if let resetCredits = card?.resetCreditsText, !resetCredits.isEmpty {
                Divider().padding(.leading, 14)
                settingsKVRow(title: "按需超额用量", value: PrivacyRedactor.redactText(resetCredits, enabled: vm.privacyMode))
              }
              Divider().padding(.leading, 14)
            } else if key == "claude", !vm.claudeQuotaEnabled {
              HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                  Text("套餐剩余额度（已关闭）")
                    .font(.system(size: 12.5))
                    .foregroundColor(.primary)
                  Text("当前为纯本地离线模式，仅统计 ~/.claude 本地日志的 Token、费用与轮次，不联网请求 Claude")
                    .font(.system(size: 11))
                    .foregroundColor(.secondary)
                    .lineLimit(2)
                }
                Spacer(minLength: 8)
                Button("开启同步") {
                  vm.setClaudeQuotaEnabled(true)
                }
                .buttonStyle(.bordered)
                .controlSize(.mini)
                .disabled(vm.busy || vm.runtime.runningFromDmg)
              }
              .padding(.horizontal, 14)
              .padding(.vertical, 10)
              Divider().padding(.leading, 14)
            } else if key == "claude" {
              HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                  Text("套餐剩余额度")
                    .font(.system(size: 12.5))
                    .foregroundColor(.primary)
                  Text(
                    card?.quotaHint ?? (
                      vm.hasClaudeCookie
                        ? "未读取到套餐限额，可读取本机凭证或重新登录"
                        : "可读取本机 Claude 桌面版登录态，或网页登录 claude.ai 同步额度"
                    )
                  )
                  .font(.system(size: 11))
                  .foregroundColor(.secondary)
                  .lineLimit(2)
                }
                Spacer(minLength: 8)
                Button("读取本机") {
                  vm.syncClaudeFromLocalApp()
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.mini)
                .tint(WickPalette.accentFill)
                .disabled(vm.busy)

                Button(vm.hasClaudeCookie ? "重登…" : "网页登录…") {
                  vm.showClaudeLoginSheet = true
                }
                .buttonStyle(.bordered)
                .controlSize(.mini)

                Button("Cookie…") {
                  vm.claudeCookieDraft = ""
                  vm.showClaudeCookieSheet = true
                }
                .buttonStyle(.bordered)
                .controlSize(.mini)
              }
              .padding(.horizontal, 14)
              .padding(.vertical, 10)
              if let resetCredits = card?.resetCreditsText, !resetCredits.isEmpty {
                Divider().padding(.leading, 14)
                settingsKVRow(title: "额外按量用量", value: PrivacyRedactor.redactText(resetCredits, enabled: vm.privacyMode))
              }
              Divider().padding(.leading, 14)
            } else if let hint = card?.quotaHint, !hint.isEmpty {
              HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                  Text("套餐剩余额度")
                    .font(.system(size: 12.5))
                    .foregroundColor(.primary)
                  Text(hint)
                    .font(.system(size: 11))
                    .foregroundColor(.secondary)
                    .lineLimit(2)
                }
                Spacer(minLength: 8)
              }
              .padding(.horizontal, 14)
              .padding(.vertical, 10)
              Divider().padding(.leading, 14)
            }
            settingsKVRow(
              title: "今日",
              value: "\(PrivacyRedactor.redactCost(MeterFormat.usd(card?.today.costUsd), enabled: vm.privacyMode)) · \(PrivacyRedactor.redactTokens(MeterFormat.tokens(card?.today.totalTokens ?? 0), enabled: vm.privacyMode))"
            )
            Divider().padding(.leading, 14)
            settingsKVRow(
              title: "近 30 天",
              value: "\(PrivacyRedactor.redactCost(MeterFormat.usd(card?.days30.costUsd), enabled: vm.privacyMode)) · \(PrivacyRedactor.redactTokens(MeterFormat.tokens(card?.days30.totalTokens ?? 0), enabled: vm.privacyMode))"
            )
          }
        }
        .opacity(isDimmed ? 0.42 : 1.0)
        .disabled(isDimmed)

        if key == "claude" {
          ClaudeStatuslineSettingsCard(vm: vm)
        }

        if !ProviderOrder.cliOnlyTools.contains(key) {
          SettingsGroupCard {
            QuotaBurndownView(tool: key, accounts: card?.accounts, viewModel: vm)
              .padding(14)
          }
        }

        if ["antigravity", "codex", "cursor", "claude"].contains(key) {
          ProviderMultiAccountSection(vm: vm, tool: key)
        }
      }
      .padding(24)
    }
  }

  private func quotaBarColor(for level: QuotaHealthLevel) -> Color {
    switch level {
    case .normal: return WickPalette.quotaNormal
    case .warning: return WickPalette.warning
    case .critical: return WickPalette.critical
    }
  }

  private func providerQuotaRow(win: CardQuotaWindow) -> some View {
    let pct = vm.quotaDisplayMode.displayPct(fromRemaining: win.remainingPct)
    let clamped = min(1.0, max(0.0, pct / 100.0))
    let pctRounded = Int(pct.rounded())
    let barColor = quotaBarColor(for: win.healthLevel)

    return VStack(alignment: .leading, spacing: 6) {
      HStack {
        Text("\(win.title) \(vm.quotaDisplayMode.verbLabel) \(pctRounded)%")
          .font(.system(size: 12.5, weight: .medium))
          .monospacedDigit()
        Spacer()
        if let resetText = win.resetText, !resetText.isEmpty {
          Text(resetText)
            .font(.system(size: 11.5))
            .monospacedDigit()
            .foregroundColor(.secondary)
        }
      }

      GeometryReader { geo in
        ZStack(alignment: .leading) {
          Capsule()
            .fill(Color.primary.opacity(0.09))
          if clamped > 0 {
            Capsule()
              .fill(barColor)
              .frame(width: max(5, geo.size.width * CGFloat(clamped)))
          }
          if let pacePct = vm.quotaDisplayMode.displayPacePct(fromRemainingPace: win.pacePct) {
            let paceFrac = min(1.0, max(0.0, pacePct / 100.0))
            let paceX = min(max(0, geo.size.width - 5.0), max(0, geo.size.width * CGFloat(paceFrac) - 2.5))
            ZStack {
              RoundedRectangle(cornerRadius: 1)
                .fill(Color(nsColor: .controlBackgroundColor))
                .frame(width: 5.0, height: 8)
              RoundedRectangle(cornerRadius: 0.75)
                .fill(WickPalette.paceGreen)
                .frame(width: 2.0, height: 8)
            }
            .offset(x: paceX)
          }
        }
      }
      .frame(height: 6)

      if let sub = win.subtitle, !sub.isEmpty {
        Text(PrivacyRedactor.redactText(sub, enabled: vm.privacyMode))
          .font(.system(size: 11))
          .monospacedDigit()
          .foregroundColor(.secondary)
      }
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 11)
  }
}

private struct ClaudeStatuslineSettingsCard: View {
  @ObservedObject var vm: MeterViewModel

  var body: some View {
    SettingsGroupCard {
      HStack(spacing: 10) {
        VStack(alignment: .leading, spacing: 2) {
          Text("Claude Code StatusLine 状态栏集成")
            .font(.system(size: 12.5, weight: .medium))
          if let st = vm.claudeStatuslineStatus {
            let desc = st.managed
              ? "已托管安装（显示模型、上下文占比与今日消耗）"
              : (st.installed ? "检测到外部 statusLine，如需接管可点击覆盖" : "未安装到 ~/.claude/settings.json")
            Text(desc)
              .font(.system(size: 11))
              .foregroundColor(.secondary)
          }
        }
        Spacer()
        if let st = vm.claudeStatuslineStatus, st.installed && !st.managed {
          Button("强制覆盖") { vm.setClaudeStatusline(enabled: true, force: true) }
            .buttonStyle(.bordered)
            .controlSize(.small)
        }
        Toggle("", isOn: Binding(
          get: { vm.claudeStatuslineStatus?.managed ?? false },
          set: { vm.setClaudeStatusline(enabled: $0) }
        ))
        .toggleStyle(.switch)
        .labelsHidden()
        .controlSize(.small)
      }
      .padding(.horizontal, 14)
      .padding(.vertical, 10)
    }
    .onAppear { vm.fetchClaudeStatusline() }
  }
}

private struct ProviderMultiAccountSection: View {
  @ObservedObject var vm: MeterViewModel
  let tool: String

  @State private var showAddProfile = false
  @State private var labelText = ""
  @State private var emailText = ""
  @State private var pathOrCookieText = ""
  @State private var pendingDeleteTitle = ""
  @State private var pendingDeleteId: String? = nil
  @State private var pendingDeleteTool: String? = nil
  @State private var pendingDeleteAccountKey: String? = nil
  @State private var showDeleteConfirm = false

  private var matchingCached: [CachedAccountQuotaRow] {
    vm.cachedAccounts.filter { $0.tool == tool }
  }

  private var matchingProfiles: [AccountProfileMeta] {
    vm.accountProfiles.filter { $0.tool == tool }
  }

  private var isPathBased: Bool {
    tool == "antigravity" || tool == "codex"
  }

  var body: some View {
    SettingsGroupCard {
      VStack(alignment: .leading, spacing: 10) {
        HStack {
          Text("多账号管理")
            .font(.system(size: 12.5, weight: .semibold))
          Spacer()
          Button(showAddProfile ? "收起" : "添加账号配置") {
            showAddProfile.toggle()
          }
          .buttonStyle(.bordered)
          .controlSize(.mini)
        }

        if matchingCached.isEmpty && matchingProfiles.isEmpty {
          Text("已自动探测运行中的本地账号（切换账号后会自动缓存历史快照）；如需并发监测多目录或额外 Cookie，可在此添加配置。")
            .font(.system(size: 11))
            .foregroundColor(.secondary)
        } else {
          ForEach(matchingCached) { row in
            let title: String = {
              if let lbl = row.label, !lbl.isEmpty {
                return PrivacyRedactor.redactText(lbl, enabled: vm.privacyMode)
              }
              return PrivacyRedactor.redactEmail(row.accountEmail ?? row.accountKey, enabled: vm.privacyMode)
            }()
            HStack(spacing: 8) {
              VStack(alignment: .leading, spacing: 1) {
                Text(title)
                  .font(.system(size: 12, weight: .medium))
                if let plan = row.planTitle {
                  Text("\(plan) · 已缓存")
                    .font(.system(size: 10.5))
                    .foregroundColor(.secondary)
                }
              }
              Spacer()
              Button("删除") {
                pendingDeleteTitle = title
                pendingDeleteId = nil
                pendingDeleteTool = row.tool
                pendingDeleteAccountKey = row.accountKey
                showDeleteConfirm = true
              }
              .buttonStyle(.borderless)
              .font(.system(size: 11))
              .foregroundColor(.red)
            }
          }

          ForEach(matchingProfiles) { p in
            let profileTitle: String = {
              if let lbl = p.label, !lbl.isEmpty {
                return PrivacyRedactor.redactText(lbl, enabled: vm.privacyMode)
              }
              if let email = p.email, !email.isEmpty {
                return PrivacyRedactor.redactEmail(email, enabled: vm.privacyMode)
              }
              return PrivacyRedactor.redactText(p.id, enabled: vm.privacyMode)
            }()
            HStack(spacing: 8) {
              VStack(alignment: .leading, spacing: 1) {
                Text(profileTitle)
                  .font(.system(size: 12, weight: .medium))
                let sub = p.geminiRoot ?? p.codexHome ?? (p.hasCookie == true ? "已存凭证 (Keychain/本地)" : "配置档")
                Text(PrivacyRedactor.redactPath(sub, enabled: vm.privacyMode))
                  .font(.system(size: 10.5))
                  .foregroundColor(.secondary)
              }
              Spacer()
              Button("移除") {
                pendingDeleteTitle = profileTitle
                pendingDeleteId = p.id
                pendingDeleteTool = nil
                pendingDeleteAccountKey = nil
                showDeleteConfirm = true
              }
              .buttonStyle(.borderless)
              .font(.system(size: 11))
              .foregroundColor(.red)
            }
          }
        }

        if showAddProfile {
          Divider()
          VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
              TextField("备注名称（如 工作号 / 个人号）", text: $labelText)
                .textFieldStyle(.roundedBorder)
                .font(.system(size: 11.5))
              TextField("邮箱（可选）", text: $emailText)
                .textFieldStyle(.roundedBorder)
                .font(.system(size: 11.5))
            }
            if isPathBased {
              TextField(
                tool == "antigravity"
                  ? "Gemini 配置目录路径（如 ~/.gemini-work）"
                  : "Codex Home 目录（如 ~/.codex-work）",
                text: $pathOrCookieText
              )
              .textFieldStyle(.roundedBorder)
              .font(.system(size: 11.5))
            } else {
              SecureField("独立 Cookie 值", text: $pathOrCookieText)
                .textFieldStyle(.roundedBorder)
                .font(.system(size: 11.5, design: .monospaced))
            }
            HStack {
              Spacer()
              Button("保存账号") {
                vm.saveAccount(
                  tool: tool,
                  label: labelText.isEmpty ? nil : labelText,
                  email: emailText.isEmpty ? nil : emailText,
                  geminiRoot: tool == "antigravity" ? pathOrCookieText : nil,
                  codexHome: tool == "codex" ? pathOrCookieText : nil,
                  cookie: isPathBased ? nil : pathOrCookieText
                )
                labelText = ""
                emailText = ""
                pathOrCookieText = ""
                showAddProfile = false
              }
              .buttonStyle(.borderedProminent)
              .controlSize(.mini)
              .disabled(labelText.trimmingCharacters(in: .whitespaces).isEmpty && pathOrCookieText.trimmingCharacters(in: .whitespaces).isEmpty)
            }
          }
        }
      }
      .padding(14)
    }
    .onAppear { vm.fetchAccounts() }
    .alert("确认删除账号配置？", isPresented: $showDeleteConfirm) {
      Button("取消", role: .cancel) {}
      Button("删除", role: .destructive) {
        vm.deleteAccount(id: pendingDeleteId, tool: pendingDeleteTool, accountKey: pendingDeleteAccountKey)
      }
    } message: {
      Text("将移除「\(pendingDeleteTitle)」的账号配置或缓存快照。")
    }
  }
}

