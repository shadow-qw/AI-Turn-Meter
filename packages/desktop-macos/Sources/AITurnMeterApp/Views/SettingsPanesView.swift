import AITurnMeterCore
import AppKit
import SwiftUI
import UniformTypeIdentifiers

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

struct ExternalProviderDetailView: View {
  @ObservedObject var vm: MeterViewModel
  let key: String
  @State private var selectedSectionId: String = ""
  @State private var hoveredDay: CardDailyPoint? = nil
  @State private var showRemoveConfirm: Bool = false

  var body: some View {
    let meta = vm.externalProviderMeta(for: key)
    let enabled = vm.isToolEnabled(key)
    let isDimmed = !enabled || !vm.masterEnabled
    let card = vm.usageData?.cards?[key]
    let windows = card?.quotaWindows ?? []
    let curSym = card?.resolvedCurrencySymbol ?? meta?.currencySymbol ?? "$"
    let breakdowns = card?.breakdowns ?? []
    let activeSection: CardBreakdownSection? =
      breakdowns.first(where: { $0.id == selectedSectionId }) ?? breakdowns.first
    let detailUrlStr = card?.detailUrl ?? meta?.detailUrl

    let statusText: String = {
      if !vm.daemonOnline { return "后台未启动" }
      if !vm.masterEnabled { return "全局暂停" }
      if !enabled { return "已关闭" }
      if meta?.ok == false { return card?.statusText ?? "同步异常" }
      return card?.statusText ?? "已同步"
    }()

    ScrollView {
      VStack(alignment: .leading, spacing: 18) {
        // Card 1: Plugin Header & Metadata
        SettingsGroupCard {
          HStack(spacing: 10) {
            ToolGlyph.iconView(for: key, sfSymbolOverride: vm.toolIconSymbol(for: key), size: 20)
              .foregroundColor(enabled && vm.masterEnabled ? vm.toolAccentColor(for: key) : .secondary)
              .frame(width: 24, height: 24)

            Text(vm.displayTitle(for: key))
              .font(.system(size: 14.5, weight: .semibold))
              .foregroundColor(enabled && vm.masterEnabled ? .primary : .secondary)

            Spacer()

            Button {
              vm.reloadExternalProviders()
            } label: {
              Image(systemName: "arrow.clockwise")
                .font(.system(size: 12))
                .foregroundColor(.secondary)
            }
            .buttonStyle(.borderless)
            .help("刷新插件数据")

            Toggle("", isOn: Binding(
              get: { enabled && vm.isActiveOverall },
              set: { vm.setToolEnabled(key, enabled: $0) }
            ))
            .toggleStyle(.switch)
            .labelsHidden()
            .controlSize(.small)
            .disabled(vm.busy || vm.runtime.runningFromDmg)
          }
          .padding(.horizontal, 14)
          .padding(.vertical, 11)

          VStack(spacing: 0) {
            Divider().padding(.leading, 14)

            HStack(spacing: 8) {
              Text("状态")
                .font(.system(size: 12.5))
              Spacer()
              if let rawUrl = detailUrlStr,
                 let url = URL(string: rawUrl),
                 CookieUtils.isAllowedExternalUrl(url) {
                Button("打开控制台") {
                  NSWorkspace.shared.open(url)
                }
                .buttonStyle(.bordered)
                .controlSize(.mini)
              }
              Text(statusText)
                .font(.system(size: 12.5))
                .foregroundColor(
                  !enabled || !vm.masterEnabled
                    ? .secondary
                    : (meta?.ok == false ? .orange : .secondary)
                )
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .opacity(isDimmed ? 0.55 : 1.0)

            Divider().padding(.leading, 14)
            HStack(spacing: 8) {
              Text("状态栏显示")
                .font(.system(size: 12.5))
              Spacer()
              let pinned = vm.menuBarConfig.selectedProviders.contains(key)
              if pinned {
                Text(vm.menuBarConfig.activeSummaryText)
                  .font(.system(size: 12))
                  .foregroundColor(.secondary)
                  .lineLimit(1)
                  .truncationMode(.tail)
              }
              Menu {
                Button("剩余金额（如 \(curSym)1085）") { vm.pinProviderToMenuBar(key, mode: .remainingAmount) }
                Button("剩余百分比") { vm.pinProviderToMenuBar(key, mode: .quotaRemaining) }
                Button("百分比 + 剩余金额") { vm.pinProviderToMenuBar(key, mode: .quotaAndAmount) }
                Button("仅图标（进度条）") { vm.pinProviderToMenuBar(key, mode: .iconOnly) }
                if pinned {
                  Divider()
                  Button("取消固定（自动）") { vm.pinProviderToMenuBar(key, mode: nil) }
                }
              } label: {
                Text(pinned ? "更改…" : "固定到状态栏…")
              }
              .menuStyle(.borderlessButton)
              .fixedSize()
              .font(.system(size: 12))
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .opacity(isDimmed ? 0.55 : 1.0)
            .disabled(isDimmed)

            Divider().padding(.leading, 14)
            settingsControlRow(title: "在弹窗顶部显示独立栏目") {
              HStack(spacing: 8) {
                Text(vm.showsPopoverTab(for: key) ? "独立栏目 + 概览" : "仅在概览显示")
                  .font(.system(size: 11.5))
                  .foregroundColor(.secondary)
                Toggle("", isOn: Binding(
                  get: { vm.showsPopoverTab(for: key) },
                  set: { vm.setShowsPopoverTab($0, for: key) }
                ))
                .toggleStyle(.switch)
                .labelsHidden()
                .controlSize(.small)
              }
            }
            .opacity(isDimmed ? 0.55 : 1.0)
            .disabled(isDimmed)

            if let auth = meta?.auth, auth.supportsUiAuth {
              Divider().padding(.leading, 14)
              HStack(spacing: 8) {
                Text(auth.isWebCookie ? "登录授权" : "凭证授权")
                  .font(.system(size: 12.5))
                Spacer()
                Text(meta?.hasCredentials == true ? (auth.isWebCookie ? "已授权" : "已配置") : (auth.isWebCookie ? "未授权" : "未配置"))
                  .font(.system(size: 12))
                  .foregroundColor(meta?.hasCredentials == true ? .secondary : .orange)
                Button(meta?.hasCredentials == true ? (auth.isWebCookie ? "同步登录态…" : "更新凭证…") : auth.displayLabel + "…") {
                  vm.startPluginLogin(key)
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.mini)
                .tint(WickPalette.accentFill)
                if meta?.hasCredentials == true {
                  Button(auth.isWebCookie ? "退出登录" : "清除凭证") {
                    vm.clearPluginCredentials(key)
                  }
                  .buttonStyle(.borderless)
                  .font(.system(size: 12))
                  .foregroundColor(.red)
                }
              }
              .padding(.horizontal, 14)
              .padding(.vertical, 10)
            }

            if let fileName = meta?.fileName {
              Divider().padding(.leading, 14)
              HStack(spacing: 8) {
                Text("插件脚本")
                  .font(.system(size: 12.5))
                Spacer()
                Text(fileName)
                  .font(.system(size: 12, design: .monospaced))
                  .foregroundColor(.secondary)
                  .lineLimit(1)
                Button("替换…") {
                  vm.pickAndImportPluginFiles(targetFileName: fileName)
                }
                .buttonStyle(.borderless)
                .font(.system(size: 12))
                .foregroundColor(WickPalette.accent)
                Button("目录") {
                  vm.openProvidersFolder()
                }
                .buttonStyle(.borderless)
                .font(.system(size: 12))
                .foregroundColor(.secondary)
                if meta != nil {
                  Button("移除") {
                    showRemoveConfirm = true
                  }
                  .buttonStyle(.borderless)
                  .font(.system(size: 12))
                  .foregroundColor(.red)
                }
              }
              .padding(.horizontal, 14)
              .padding(.vertical, 10)
            }

            if card?.accountEmail != nil || card?.planTitle != nil {
              Divider().padding(.leading, 14)
              let acctDisplay = card?.accountEmail.map { PrivacyRedactor.redactEmail($0, enabled: vm.privacyMode) }
              settingsKVRow(
                title: "账户",
                value: [acctDisplay, card?.planTitle].compactMap { $0 }.joined(separator: " · ")
              )
              .opacity(isDimmed ? 0.55 : 1.0)
            }
          }
        }

        // Card 2: Quota Windows & Billing Totals
        VStack(alignment: .leading, spacing: 8) {
          Text("额度与消耗")
            .font(.system(size: 12.5, weight: .semibold))
            .foregroundColor(.secondary)
            .padding(.horizontal, 2)

          SettingsGroupCard {
            if !windows.isEmpty {
              ForEach(Array(windows.enumerated()), id: \.element.id) { idx, win in
                if idx > 0 { Divider().padding(.leading, 14) }
                externalQuotaRow(
                  win: win,
                  isPrimaryBillingWindow: windows.count == 1 || win.id == windows.first?.id
                )
              }
              Divider().padding(.leading, 14)
            } else if let hint = card?.quotaHint ?? meta?.error, !hint.isEmpty {
              HStack(spacing: 8) {
                Image(systemName: "exclamationmark.triangle")
                  .foregroundColor(.orange)
                  .font(.system(size: 12))
                Text(hint)
                  .font(.system(size: 12))
                  .foregroundColor(.secondary)
                  .fixedSize(horizontal: false, vertical: true)
                Spacer()
              }
              .padding(.horizontal, 14)
              .padding(.vertical, 11)
              Divider().padding(.leading, 14)
            }

            let b = card?.billingSummary
            let periodLabel = b?.periodLabel ?? "本月"
            let periodUsed: Double? = b?.periodCost ?? {
              if let limit = b?.periodLimit, let rem = b?.periodRemaining {
                return max(0, limit - rem)
              }
              return nil
            }()
            if let rem = b?.periodRemaining {
              if vm.quotaDisplayMode == .used, let used = periodUsed {
                settingsKVRow(
                  title: "\(periodLabel)已消耗",
                  value: PrivacyRedactor.redactCost(MeterFormat.money(used, symbol: curSym), enabled: vm.privacyMode),
                  valueColor: .primary
                )
                Divider().padding(.leading, 14)
                settingsKVRow(
                  title: "\(periodLabel)剩余余额",
                  value: PrivacyRedactor.redactCost(MeterFormat.money(rem, symbol: curSym), enabled: vm.privacyMode)
                )
              } else {
                settingsKVRow(
                  title: "\(periodLabel)剩余余额",
                  value: PrivacyRedactor.redactCost(MeterFormat.money(rem, symbol: curSym), enabled: vm.privacyMode),
                  valueColor: .primary
                )
                if let used = periodUsed {
                  Divider().padding(.leading, 14)
                  settingsKVRow(title: "\(periodLabel)已消耗", value: PrivacyRedactor.redactCost(MeterFormat.money(used, symbol: curSym), enabled: vm.privacyMode))
                }
              }
              if let limit = b?.periodLimit, limit > 0 {
                Divider().padding(.leading, 14)
                settingsKVRow(title: "\(periodLabel)限额", value: PrivacyRedactor.redactCost(MeterFormat.money(limit, symbol: curSym), enabled: vm.privacyMode))
              }
              Divider().padding(.leading, 14)
              settingsKVRow(
                title: "今日消耗",
                value: PrivacyRedactor.redactCost(MeterFormat.money(b?.todayCost ?? card?.today.costUsd, symbol: curSym), enabled: vm.privacyMode)
              )
            } else {
              settingsKVRow(
                title: "今日消耗",
                value: PrivacyRedactor.redactCost(MeterFormat.money(b?.todayCost ?? card?.today.costUsd, symbol: curSym), enabled: vm.privacyMode)
              )
              Divider().padding(.leading, 14)
              settingsKVRow(
                title: "\(periodLabel)已消耗",
                value: PrivacyRedactor.redactCost(MeterFormat.money(periodUsed ?? card?.days30.costUsd, symbol: curSym), enabled: vm.privacyMode)
              )
              if let limit = b?.periodLimit, limit > 0 {
                Divider().padding(.leading, 14)
                settingsKVRow(title: "\(periodLabel)限额", value: PrivacyRedactor.redactCost(MeterFormat.money(limit, symbol: curSym), enabled: vm.privacyMode))
              }
            }
          }
        }
        .opacity(isDimmed ? 0.42 : 1.0)
        .disabled(isDimmed)

        // Card 3: Daily Trend Chart
        if let daily = card?.daily30, !daily.isEmpty {
          let maxVal = max(0.000001, daily.map { max(0, $0.costUsd ?? 0) }.max() ?? 0)
          let peakDate = daily.max(by: { ($0.costUsd ?? 0) < ($1.costUsd ?? 0) })?.date

          VStack(alignment: .leading, spacing: 8) {
            Text("每日消耗趋势")
              .font(.system(size: 12.5, weight: .semibold))
              .foregroundColor(.secondary)
              .padding(.horizontal, 2)

            SettingsGroupCard {
              VStack(alignment: .leading, spacing: 10) {
                HStack {
                  if let pt = hoveredDay {
                    Text("\(pt.date) · \(PrivacyRedactor.redactCost(MeterFormat.money(pt.costUsd, symbol: curSym), enabled: vm.privacyMode))")
                      .font(.system(size: 11.5, weight: .medium))
                      .monospacedDigit()
                  } else {
                    let peakCost = daily.compactMap(\.costUsd).max() ?? 0
                    Text("日峰值 \(PrivacyRedactor.redactCost(MeterFormat.money(peakCost, symbol: curSym), enabled: vm.privacyMode))")
                      .font(.system(size: 11.5))
                      .monospacedDigit()
                      .foregroundColor(.secondary)
                  }
                  Spacer()
                  Text(card?.footnote ?? "外部数据源插件")
                    .font(.system(size: 10.5))
                    .foregroundColor(.secondary)
                }

                VStack(spacing: 0) {
                  HStack(alignment: .bottom, spacing: 0) {
                    ForEach(daily) { pt in
                      let val = max(0, pt.costUsd ?? 0)
                      let frac = val > 0 ? CGFloat(val / maxVal) : 0
                      let isHov = hoveredDay?.id == pt.id
                      let isPeak = val > 0 && pt.date == peakDate

                      RoundedRectangle(cornerRadius: 1.5, style: .continuous)
                        .fill(
                          val > 0
                            ? (isHov ? WickPalette.accentFill : WickPalette.chartBar)
                            : Color.primary.opacity(isHov ? 0.24 : 0.08)
                        )
                        .frame(maxWidth: .infinity)
                        .frame(height: val > 0 ? max(4, frac * 68) : 2)
                        .overlay(alignment: .top) {
                          if isPeak {
                            RoundedRectangle(cornerRadius: 1.5, style: .continuous)
                              .fill(Color(nsColor: .systemYellow))
                              .frame(height: 3)
                          }
                        }
                        .padding(.horizontal, 1.0)
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
                    }
                  }
                  .frame(height: 70, alignment: .bottom)
                  .overlay {
                    GeometryReader { geo in
                      Color.clear
                        .contentShape(Rectangle())
                        .onContinuousHover { phase in
                          switch phase {
                          case .active(let loc):
                            let w = max(1, geo.size.width)
                            let idx = min(daily.count - 1, max(0, Int((loc.x / w) * CGFloat(daily.count))))
                            let target = daily[idx]
                            if hoveredDay?.id != target.id { hoveredDay = target }
                          case .ended:
                            hoveredDay = nil
                          }
                        }
                    }
                  }

                  Rectangle()
                    .fill(Color.primary.opacity(0.10))
                    .frame(height: 1)
                }

                HStack {
                  if let first = daily.first { Text(MeterFormat.shortDate(first.date)) }
                  Spacer()
                  if let last = daily.last { Text(MeterFormat.shortDate(last.date)) }
                }
                .font(.system(size: 10))
                .foregroundColor(.secondary)
              }
              .padding(14)
            }
          }
          .opacity(isDimmed ? 0.42 : 1.0)
          .disabled(isDimmed)
        }

        // Card 4: Breakdowns (Products / Groups / Models)
        if !breakdowns.isEmpty {
          VStack(alignment: .leading, spacing: 8) {
            HStack {
              Text("消耗明细")
                .font(.system(size: 12.5, weight: .semibold))
                .foregroundColor(.secondary)
              Spacer()
              if breakdowns.count > 1 {
                Picker("", selection: Binding(
                  get: { activeSection?.id ?? breakdowns[0].id },
                  set: { selectedSectionId = $0 }
                )) {
                  ForEach(breakdowns) { sec in
                    Text(sec.title).tag(sec.id)
                  }
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .controlSize(.small)
                .frame(width: min(260, CGFloat(breakdowns.count * 96)))
              }
            }
            .padding(.horizontal, 2)

            if let sec = activeSection {
              let maxCost = max(0.0001, sec.items.compactMap(\.cost).max() ?? 0)
              SettingsGroupCard {
                ForEach(Array(sec.items.enumerated()), id: \.element.id) { idx, item in
                  if idx > 0 { Divider().padding(.leading, 14) }
                  let barFrac: Double = {
                    if let pct = item.usagePct, item.limit != nil {
                      return min(1.0, max(0.0, pct / 100.0))
                    }
                    if let share = item.sharePct {
                      return min(1.0, max(0.0, share / 100.0))
                    }
                    if let cost = item.cost, maxCost > 0 {
                      return min(1.0, max(0.0, cost / maxCost))
                    }
                    return 0
                  }()

                  VStack(alignment: .leading, spacing: 5) {
                    HStack(spacing: 8) {
                      Text(item.name)
                        .font(.system(size: 12.5, weight: .medium))
                        .lineLimit(1)
                        .truncationMode(.middle)
                      Spacer(minLength: 6)
                      if let share = item.sharePct {
                        Text("\(String(format: "%.1f", share))%")
                          .font(.system(size: 11))
                          .monospacedDigit()
                          .foregroundColor(.secondary)
                      }
                      if let limit = item.limit, limit > 0 {
                        let usedStr = PrivacyRedactor.redactCost(MeterFormat.money(item.cost, symbol: curSym), enabled: vm.privacyMode)
                        let limStr = PrivacyRedactor.redactCost(MeterFormat.money(limit, symbol: curSym), enabled: vm.privacyMode)
                        Text("\(usedStr) / \(limStr)")
                          .font(.system(size: 12, weight: .semibold))
                          .monospacedDigit()
                      } else if let cost = item.cost {
                        Text(PrivacyRedactor.redactCost(MeterFormat.money(cost, symbol: curSym), enabled: vm.privacyMode))
                          .font(.system(size: 12, weight: .semibold))
                          .monospacedDigit()
                      }
                    }

                    if barFrac > 0 {
                      GeometryReader { geo in
                        ZStack(alignment: .leading) {
                          Capsule().fill(Color.primary.opacity(0.08))
                          Capsule()
                            .fill((item.usagePct ?? 0) >= 90 && item.limit != nil ? WickPalette.critical : WickPalette.quotaNormal)
                            .frame(width: max(4, geo.size.width * CGFloat(barFrac)))
                        }
                      }
                      .frame(height: 4)
                    }

                    if let sub = item.subtitle, !sub.isEmpty {
                      Text(PrivacyRedactor.redactText(sub, enabled: vm.privacyMode))
                        .font(.system(size: 10.5))
                        .foregroundColor(.secondary)
                        .lineLimit(1)
                    }
                  }
                  .padding(.horizontal, 14)
                  .padding(.vertical, 10)
                }
              }
            }
          }
          .opacity(isDimmed ? 0.42 : 1.0)
          .disabled(isDimmed)
        }
      }
      .padding(24)
    }
    .alert("确认移除插件？", isPresented: $showRemoveConfirm) {
      Button("取消", role: .cancel) {}
      Button("移除", role: .destructive) {
        if let meta = vm.externalProviderMeta(for: key) {
          vm.removeExternalPlugin(meta)
        }
      }
    } message: {
      Text("将从本机插件目录删除 \(vm.externalProviderMeta(for: key)?.fileName ?? key)，不影响其他数据。")
    }
  }

  private func externalQuotaBarColor(for level: QuotaHealthLevel) -> Color {
    switch level {
    case .normal: return WickPalette.quotaNormal
    case .warning: return WickPalette.warning
    case .critical: return WickPalette.critical
    }
  }

  private func externalQuotaRow(win: CardQuotaWindow, isPrimaryBillingWindow: Bool) -> some View {
    let pct = vm.quotaDisplayMode.displayPct(fromRemaining: win.remainingPct)
    let clamped = min(1.0, max(0.0, pct / 100.0))
    let pctRounded = Int(pct.rounded())
    let barColor = externalQuotaBarColor(for: win.healthLevel)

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
          Capsule().fill(WickPalette.trackBackground)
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

      let resolvedSub: String? = {
        let card = vm.usageData?.cards?[key]
        if isPrimaryBillingWindow,
           vm.quotaDisplayMode == .used,
           let b = card?.billingSummary,
           let limit = b.periodLimit, limit > 0,
           let used = b.periodCost ?? b.periodRemaining.map({ max(0, limit - $0) }) {
          let curSym = card?.resolvedCurrencySymbol ?? "$"
          return "已用 \(PrivacyRedactor.redactCost(MeterFormat.money(used, symbol: curSym), enabled: vm.privacyMode)) / 限额 \(PrivacyRedactor.redactCost(MeterFormat.money(limit, symbol: curSym), enabled: vm.privacyMode))"
        }
        return win.subtitle.map { PrivacyRedactor.redactText($0, enabled: vm.privacyMode) }
      }()
      if let sub = resolvedSub, !sub.isEmpty {
        Text(sub)
          .font(.system(size: 11))
          .monospacedDigit()
          .foregroundColor(.secondary)
      }
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 11)
  }
}

struct PluginsSettingsPaneView: View {
  @ObservedObject var vm: MeterViewModel
  @State private var isDropTargeted: Bool = false
  @State private var pendingRemove: ExternalProviderMeta? = nil

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 18) {
        // Drop Zone + Quick Import Actions
        VStack(spacing: 12) {
          Image(systemName: isDropTargeted ? "arrow.down.doc.fill" : "puzzlepiece.extension")
            .font(.system(size: 28, weight: .light))
            .foregroundColor(isDropTargeted ? WickPalette.accent : .secondary)

          VStack(spacing: 3) {
            Text(isDropTargeted ? "松开即可校验并导入插件" : "拖拽 .mjs 插件文件到这里导入")
              .font(.system(size: 13.5, weight: .semibold))
              .foregroundColor(isDropTargeted ? WickPalette.accent : .primary)
            Text("插件自动校验语法后保存在本机用户目录，软件升级不会覆盖，也不会写入公开仓库")
              .font(.system(size: 11.5))
              .foregroundColor(.secondary)
              .multilineTextAlignment(.center)
          }

          HStack(spacing: 10) {
            Button {
              vm.pickAndImportPluginFiles()
            } label: {
              Label("选择 .mjs 文件导入…", systemImage: "folder.badge.plus")
            }
            .buttonStyle(.borderedProminent)
            .tint(WickPalette.accentFill)
            .controlSize(.regular)
            .disabled(vm.pluginImportBusy)

            Button {
              vm.showPluginCodeSheet = true
            } label: {
              Label("粘贴代码导入…", systemImage: "doc.on.clipboard")
            }
            .buttonStyle(.bordered)
            .controlSize(.regular)
            .disabled(vm.pluginImportBusy)
          }

          HStack(spacing: 14) {
            Button("复制示例模板") {
              vm.copySamplePluginTemplate()
            }
            .buttonStyle(.borderless)
            .font(.system(size: 11.5))
            .foregroundColor(WickPalette.accent)

            Text("·")
              .foregroundColor(.secondary.opacity(0.5))

            Button("在 Finder 中打开插件目录") {
              vm.openProvidersFolder()
            }
            .buttonStyle(.borderless)
            .font(.system(size: 11.5))
            .foregroundColor(.secondary)

            Text("·")
              .foregroundColor(.secondary.opacity(0.5))

            Button("重新扫描") {
              vm.reloadExternalProviders()
            }
            .buttonStyle(.borderless)
            .font(.system(size: 11.5))
            .foregroundColor(.secondary)
          }
          .padding(.top, 2)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 24)
        .padding(.horizontal, 18)
        .background(
          RoundedRectangle(cornerRadius: 12, style: .continuous)
            .fill(
              isDropTargeted
                ? WickPalette.accent.opacity(0.08)
                : WickPalette.surfaceCard
            )
        )
        .overlay(
          RoundedRectangle(cornerRadius: 12, style: .continuous)
            .strokeBorder(
              isDropTargeted ? WickPalette.accent : Color.primary.opacity(0.14),
              style: StrokeStyle(lineWidth: isDropTargeted ? 1.5 : 1, dash: [5, 4])
            )
        )
        .onDrop(of: [.fileURL], isTargeted: $isDropTargeted) { providers in
          handleFileDrop(providers)
        }

        OfficialTemplatesSection(vm: vm)

        // Installed Plugins List
        VStack(alignment: .leading, spacing: 8) {
          HStack {
            Text("已导入的外部插件（\(vm.externalProviders.count)）")
              .font(.system(size: 12.5, weight: .semibold))
              .foregroundColor(.secondary)
            Spacer()
            Text(PrivacyRedactor.redactPath(vm.providersDir, enabled: vm.privacyMode))
              .font(.system(size: 10.5, design: .monospaced))
              .foregroundColor(.secondary.opacity(0.8))
              .lineLimit(1)
              .truncationMode(.middle)
          }
          .padding(.horizontal, 2)

          SettingsGroupCard {
            if vm.externalProviders.isEmpty {
              VStack(spacing: 6) {
                Text("暂无已导入插件")
                  .font(.system(size: 13, weight: .medium))
                  .foregroundColor(.secondary)
                Text("拖入或选择任意符合协议的 .mjs 文件后，即可在顶部菜单栏与「用量」页查看该数据源的额度与账单。")
                  .font(.system(size: 11.5))
                  .foregroundColor(.secondary.opacity(0.85))
                  .multilineTextAlignment(.center)
              }
              .frame(maxWidth: .infinity)
              .padding(.vertical, 26)
              .padding(.horizontal, 18)
            } else {
              ForEach(Array(vm.externalProviders.enumerated()), id: \.element.id) { idx, meta in
                if idx > 0 { Divider().padding(.leading, 14) }
                let enabled = vm.isToolEnabled(meta.key)
                let card = vm.usageData?.cards?[meta.key]
                let sym = card?.resolvedCurrencySymbol ?? meta.currencySymbol ?? "$"
                let firstWin = card?.quotaWindows?.first

                HStack(spacing: 10) {
                  ToolGlyph.iconView(for: meta.key, sfSymbolOverride: meta.icon, size: 18)
                    .foregroundColor(enabled ? vm.toolAccentColor(for: meta.key) : .secondary)
                    .frame(width: 24, height: 24)

                  VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                      Text(meta.name)
                        .font(.system(size: 13, weight: .medium))
                        .foregroundColor(enabled ? .primary : .secondary)
                      if let cur = meta.currency, !cur.isEmpty {
                        Text(cur)
                          .font(.system(size: 9.5, weight: .medium))
                          .foregroundColor(.secondary)
                          .padding(.horizontal, 5)
                          .padding(.vertical, 1)
                          .background(Color.primary.opacity(0.06))
                          .clipShape(RoundedRectangle(cornerRadius: 4, style: .continuous))
                      }
                      if meta.ok == false {
                        Text("异常")
                          .font(.system(size: 9.5, weight: .medium))
                          .foregroundColor(.orange)
                      }
                      if let caps = meta.capabilities, !caps.isEmpty {
                        Text("高权限")
                          .font(.system(size: 9.5, weight: .medium))
                          .foregroundColor(.orange)
                          .padding(.horizontal, 5)
                          .padding(.vertical, 1)
                          .background(Color.orange.opacity(0.12))
                          .clipShape(RoundedRectangle(cornerRadius: 4, style: .continuous))
                          .help("插件声明使用敏感能力: \(caps.joined(separator: ", "))。插件以完整本地权限运行，请仅安装可信来源。")
                      }
                    }

                    let subText: String = {
                      if let err = meta.error, !err.isEmpty { return err }
                      if let win = firstWin {
                        let pct = Int(vm.quotaDisplayMode.displayPct(fromRemaining: win.remainingPct).rounded())
                        let costStr = (card?.billingSummary?.periodCost ?? card?.days30.costUsd)
                          .map { " · \(PrivacyRedactor.redactCost(MeterFormat.money($0, symbol: sym), enabled: vm.privacyMode))" } ?? ""
                        return "\(win.title) \(vm.quotaDisplayMode.verbLabel) \(pct)%\(costStr)"
                      }
                      return meta.fileName ?? meta.key
                    }()
                    Text(subText)
                      .font(.system(size: 11))
                      .foregroundColor(meta.ok == false ? .orange : .secondary)
                      .lineLimit(1)
                      .truncationMode(.tail)
                  }

                  Spacer(minLength: 8)

                  Button("详情") {
                    vm.openSettingsPane(.provider(meta.key))
                  }
                  .buttonStyle(.bordered)
                  .controlSize(.mini)

                  if let fileName = meta.fileName {
                    Button("替换") {
                      vm.pickAndImportPluginFiles(targetFileName: fileName)
                    }
                    .buttonStyle(.borderless)
                    .font(.system(size: 11.5))
                    .foregroundColor(WickPalette.accent)
                  }

                  Button {
                    pendingRemove = meta
                  } label: {
                    Image(systemName: "trash")
                      .font(.system(size: 11.5))
                      .foregroundColor(.secondary)
                  }
                  .buttonStyle(.borderless)
                  .help("移除插件")

                  Toggle("", isOn: Binding(
                    get: { enabled && vm.isActiveOverall },
                    set: { vm.setToolEnabled(meta.key, enabled: $0) }
                  ))
                  .toggleStyle(.switch)
                  .labelsHidden()
                  .controlSize(.small)
                  .disabled(vm.busy || vm.runtime.runningFromDmg)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
              }
            }
          }
        }
      }
      .padding(24)
    }
    .alert(
      "确认移除插件？",
      isPresented: Binding(
        get: { pendingRemove != nil },
        set: { if !$0 { pendingRemove = nil } }
      )
    ) {
      Button("取消", role: .cancel) { pendingRemove = nil }
      Button("移除", role: .destructive) {
        if let meta = pendingRemove {
          vm.removeExternalPlugin(meta)
        }
        pendingRemove = nil
      }
    } message: {
      Text("将从本机插件目录删除 \(pendingRemove?.fileName ?? "")，可随时重新导入。")
    }
  }

  private func handleFileDrop(_ providers: [NSItemProvider]) -> Bool {
    var matchedAny = false
    let group = DispatchGroup()
    var urls: [URL] = []
    let lock = NSLock()

    for item in providers where item.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
      matchedAny = true
      group.enter()
      item.loadItem(forTypeIdentifier: UTType.fileURL.identifier, options: nil) { data, _ in
        defer { group.leave() }
        var resolved: URL? = nil
        if let urlData = data as? Data {
          resolved = URL(dataRepresentation: urlData, relativeTo: nil)
        } else if let url = data as? URL {
          resolved = url
        } else if let str = data as? String {
          resolved = URL(string: str)
        }
        if let u = resolved, u.isFileURL {
          lock.lock()
          urls.append(u)
          lock.unlock()
        }
      }
    }

    if matchedAny {
      group.notify(queue: .main) {
        vm.importPluginFileURLs(urls)
      }
    }
    return matchedAny
  }
}

struct PluginCodeImportSheetView: View {
  @ObservedObject var vm: MeterViewModel
  @State private var fileName: String = "my-provider.mjs"
  @State private var sourceCode: String = ""
  @State private var errorMsg: String? = nil

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack {
        Text("粘贴代码导入外部插件")
          .font(.headline)
        Spacer()
        Button("从剪贴板粘贴") {
          if let text = NSPasteboard.general.string(forType: .string), !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            sourceCode = text
            errorMsg = nil
          }
        }
        .controlSize(.small)
        Button("填入示例模板") {
          sourceCode = MeterViewModel.samplePluginTemplate
          errorMsg = nil
        }
        .controlSize(.small)
      }

      HStack(spacing: 8) {
        Text("文件名")
          .font(.system(size: 12.5))
          .foregroundColor(.secondary)
        TextField("my-provider.mjs", text: $fileName)
          .textFieldStyle(.roundedBorder)
          .font(.system(size: 12, design: .monospaced))
      }

      TextEditor(text: $sourceCode)
        .font(.system(size: 11.5, design: .monospaced))
        .frame(height: 260)
        .padding(4)
        .background(Color(nsColor: .textBackgroundColor))
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        .overlay(
          RoundedRectangle(cornerRadius: 8, style: .continuous)
            .stroke(Color.primary.opacity(0.12), lineWidth: 1)
        )

      if let err = errorMsg, !err.isEmpty {
        HStack(spacing: 6) {
          Image(systemName: "exclamationmark.triangle.fill")
            .foregroundColor(.orange)
            .font(.system(size: 11.5))
          Text(err)
            .font(.system(size: 11.5))
            .foregroundColor(.orange)
            .fixedSize(horizontal: false, vertical: true)
        }
      }

      HStack {
        Text("导入前会自动检查 ESM 语法与 fetch(ctx) 导出")
          .font(.system(size: 11))
          .foregroundColor(.secondary)
        Spacer()
        Button("取消") {
          vm.showPluginCodeSheet = false
        }
        Button(vm.pluginImportBusy ? "校验中…" : "校验并导入") {
          errorMsg = nil
          vm.importPlugin(fileName: fileName, content: sourceCode, navigateToImported: true) { ok, err in
            if ok {
              vm.showPluginCodeSheet = false
            } else {
              errorMsg = err ?? "导入失败"
            }
          }
        }
        .buttonStyle(.borderedProminent)
        .tint(WickPalette.accentFill)
        .disabled(
          vm.pluginImportBusy ||
          fileName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
          sourceCode.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        )
      }
    }
    .padding(18)
    .frame(width: 560)
  }
}

struct GeneralSettingsPaneView: View {
  @ObservedObject var vm: MeterViewModel
  @State private var budgetDailyText: String = ""
  @State private var budgetWeeklyText: String = ""
  @State private var budgetFieldsLoaded: Bool = false
  @State private var userEditedBudgets: Bool = false
  @State private var quotaRefreshText: String = ""
  @State private var quotaRefreshLoaded: Bool = false
  @State private var userEditedQuota: Bool = false

  private func syncQuotaRefreshField(vm: MeterViewModel, force: Bool = false) {
    guard !quotaRefreshLoaded || (force && !userEditedQuota) else { return }
    quotaRefreshText = vm.quotaRefreshSecs > 0 ? String(Int(vm.quotaRefreshSecs)) : ""
    quotaRefreshLoaded = true
  }

  private func saveQuotaRefresh() {
    userEditedQuota = false
    let secs = Double(quotaRefreshText.trimmingCharacters(in: .whitespaces)) ?? 0
    vm.setQuotaRefreshSecs(secs)
  }

  private func syncBudgetFields(vm: MeterViewModel, force: Bool = false) {
    guard !budgetFieldsLoaded || (force && !userEditedBudgets) else { return }
    budgetDailyText = vm.costBudgetDailyUsd > 0 ? String(vm.costBudgetDailyUsd) : ""
    budgetWeeklyText = vm.costBudgetWeeklyUsd > 0 ? String(vm.costBudgetWeeklyUsd) : ""
    budgetFieldsLoaded = true
  }

  private func saveBudgets() {
    userEditedBudgets = false
    let daily = Double(budgetDailyText.trimmingCharacters(in: .whitespaces)) ?? 0
    let weekly = Double(budgetWeeklyText.trimmingCharacters(in: .whitespaces)) ?? 0
    vm.setCostBudgets(dailyUsd: daily, weeklyUsd: weekly)
  }

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 18) {
        SettingsGroupCard {
          settingsControlRow(title: "开启采集与显示") {
            Toggle("", isOn: Binding(
              get: { vm.masterEnabled },
              set: { vm.setMasterEnabled($0) }
            ))
            .toggleStyle(.switch)
            .labelsHidden()
            .disabled(vm.busy || vm.runtime.runningFromDmg)
          }

          Divider().padding(.leading, 14)
          settingsControlRow(title: "客户端 TPS 显示") {
            Toggle("", isOn: Binding(
              get: { vm.inlineMasterEnabled },
              set: { vm.setInlineMasterEnabled($0) }
            ))
            .toggleStyle(.switch)
            .labelsHidden()
            .disabled(!vm.masterEnabled || vm.busy || vm.runtime.runningFromDmg)
          }

          Divider().padding(.leading, 14)
          settingsControlRow(title: "开机自动启动") {
            Toggle("", isOn: Binding(
              get: { vm.launchAtLogin },
              set: { vm.setLaunchAtLogin($0) }
            ))
            .toggleStyle(.switch)
            .labelsHidden()
            .disabled(vm.busy || vm.runtime.runningFromDmg)
          }

          Divider().padding(.leading, 14)
          settingsControlRow(title: "隐藏程序坞图标") {
            Toggle("", isOn: Binding(
              get: { vm.hideDockIcon },
              set: { vm.setHideDockIcon($0) }
            ))
            .toggleStyle(.switch)
            .labelsHidden()
          }

          Divider().padding(.leading, 14)
          settingsControlRow(title: "配额与预算通知提醒") {
            Toggle("", isOn: Binding(
              get: { vm.alertsEnabled },
              set: { vm.setAlertsEnabled($0) }
            ))
            .toggleStyle(.switch)
            .labelsHidden()
          }
          if vm.alertsEnabled, let alertErr = vm.alertDeliveryError, !alertErr.isEmpty {
            Divider().padding(.leading, 14)
            HStack(spacing: 8) {
              Image(systemName: "bell.slash.fill")
                .font(.system(size: 11.5))
                .foregroundColor(.orange)
              Text(alertErr)
                .font(.system(size: 11.5))
                .foregroundColor(.orange)
              Spacer()
              Button("打开通知设置") {
                vm.openNotificationSettings()
              }
              .buttonStyle(.bordered)
              .controlSize(.mini)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
          }

          Divider().padding(.leading, 14)
          VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 10) {
              Text("成本预算 (USD)")
                .font(.system(size: 12.5))
              Spacer()
              HStack(spacing: 4) {
                Text("日")
                  .font(.system(size: 11))
                  .foregroundColor(.secondary)
                TextField("不限", text: Binding(
                  get: { budgetDailyText },
                  set: { budgetDailyText = $0; userEditedBudgets = true }
                ))
                  .textFieldStyle(.roundedBorder)
                  .frame(width: 62)
                  .font(.system(size: 11.5))
                  .onSubmit { saveBudgets() }
                Text("周")
                  .font(.system(size: 11))
                  .foregroundColor(.secondary)
                TextField("不限", text: Binding(
                  get: { budgetWeeklyText },
                  set: { budgetWeeklyText = $0; userEditedBudgets = true }
                ))
                  .textFieldStyle(.roundedBorder)
                  .frame(width: 62)
                  .font(.system(size: 11.5))
                  .onSubmit { saveBudgets() }
                Button("保存") { saveBudgets() }
                  .buttonStyle(.bordered)
                  .controlSize(.mini)
                  .disabled(vm.busy)
              }
            }
            if let budgets = vm.usageData?.costBudgets {
              HStack(spacing: 12) {
                if let d = budgets.daily {
                  let usedStr = PrivacyRedactor.redactCost(MeterFormat.usd(d.usedUsd), enabled: vm.privacyMode)
                  let limStr = PrivacyRedactor.redactCost(MeterFormat.usd(d.limitUsd), enabled: vm.privacyMode)
                  Text("今日 \(usedStr) / \(limStr) (\(Int(d.pct.rounded()))%)")
                    .font(.system(size: 10.5))
                    .foregroundColor(d.exceeded ? .red : .secondary)
                }
                if let w = budgets.weekly {
                  let usedStr = PrivacyRedactor.redactCost(MeterFormat.usd(w.usedUsd), enabled: vm.privacyMode)
                  let limStr = PrivacyRedactor.redactCost(MeterFormat.usd(w.limitUsd), enabled: vm.privacyMode)
                  Text("本周 \(usedStr) / \(limStr) (\(Int(w.pct.rounded()))%)")
                    .font(.system(size: 10.5))
                    .foregroundColor(w.exceeded ? .red : .secondary)
                }
                Spacer()
              }
              if let magpie = budgets.magpie, magpie.trailing7dTurns > 0 {
                HStack(spacing: 12) {
                  let mTodayCost = PrivacyRedactor.redactCost(MeterFormat.usd(magpie.todayCostUsd), enabled: vm.privacyMode)
                  let mTodayTok = PrivacyRedactor.redactTokens(MeterFormat.tokens(Int(magpie.todayTokens)), enabled: vm.privacyMode)
                  let m7dCost = PrivacyRedactor.redactCost(MeterFormat.usd(magpie.trailing7dCostUsd), enabled: vm.privacyMode)
                  let m7dTok = PrivacyRedactor.redactTokens(MeterFormat.tokens(Int(magpie.trailing7dTokens)), enabled: vm.privacyMode)
                  Text("Magpie 今日 \(mTodayCost) · \(mTodayTok)")
                    .font(.system(size: 10.5))
                    .foregroundColor(.secondary)
                  Text("近 7 日 \(m7dCost) · \(m7dTok)")
                    .font(.system(size: 10.5))
                    .foregroundColor(.secondary)
                  if let tps = magpie.trailing7dTps, tps > 0 {
                    Text(String(format: "%.1f tok/s", tps))
                      .font(.system(size: 10.5))
                      .foregroundColor(.secondary)
                  }
                  Spacer()
                }
              }
            } else {
              Text("超出预算时发送通知（留空为不限制）")
                .font(.system(size: 10.5))
                .foregroundColor(.secondary)
            }
          }
          .padding(.horizontal, 14)
          .padding(.vertical, 8)
          .onAppear { syncBudgetFields(vm: vm) }
          .onChange(of: vm.daemonConfigLoadedCount) { _ in
            syncBudgetFields(vm: vm, force: true)
          }

          Divider().padding(.leading, 14)
          HStack(spacing: 10) {
            Text("配额刷新间隔 (秒)")
              .font(.system(size: 12.5))
            Spacer()
            TextField("45", text: Binding(
              get: { quotaRefreshText },
              set: { quotaRefreshText = $0; userEditedQuota = true }
            ))
              .textFieldStyle(.roundedBorder)
              .frame(width: 62)
              .font(.system(size: 11.5))
              .onSubmit { saveQuotaRefresh() }
            Button("保存") { saveQuotaRefresh() }
              .buttonStyle(.bordered)
              .controlSize(.mini)
              .disabled(vm.busy)
          }
          .padding(.horizontal, 14)
          .padding(.vertical, 8)
          .onAppear { syncQuotaRefreshField(vm: vm) }
          .onChange(of: vm.daemonConfigLoadedCount) { _ in
            syncQuotaRefreshField(vm: vm, force: true)
          }
        }

        GeneralAdvancedSettingsSection(vm: vm)

        SettingsGroupCard {
          let pendingApps = vm.runningAppsNeedingInlineCdp
          if !pendingApps.isEmpty {
            settingsControlRow(title: "消息旁 TPS · 待接入") {
              Text(pendingApps.map { vm.displayTitle(for: $0) }.joined(separator: "、"))
                .foregroundStyle(.secondary)
                .lineLimit(1)
              Button("重启并接入 \(pendingApps.count) 个客户端") {
                vm.restartPendingAppsForInlineTPS(pendingApps)
              }
              .buttonStyle(.bordered)
              .controlSize(.small)
              .disabled(vm.busy || vm.runtime.runningFromDmg)
            }
            Divider().padding(.leading, 14)
          }

          settingsControlRow(title: "检查更新 (v\(vm.version))") {
            Button("检查…") {
              vm.checkForUpdates()
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
          }

          Divider().padding(.leading, 14)
          settingsControlRow(title: "外部数据源插件（\(vm.externalProviders.count) 个）") {
            HStack(spacing: 6) {
              Button("导入插件…") {
                vm.pickAndImportPluginFiles()
              }
              .buttonStyle(.borderedProminent)
              .tint(WickPalette.accentFill)
              .controlSize(.small)
              .disabled(vm.pluginImportBusy)

              Button("管理…") {
                vm.openSettingsPane(.plugins)
              }
              .buttonStyle(.bordered)
              .controlSize(.small)
            }
          }

          Divider().padding(.leading, 14)
          settingsControlRow(title: "同步扩展与后台配置") {
            Button("重新同步") {
              vm.runAction(args: ["install"], successText: "已重新同步全部配置")
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(vm.busy || vm.runtime.runningFromDmg)
          }

          Divider().padding(.leading, 14)
          settingsControlRow(title: "卸载本地配置") {
            Button("卸载…", role: .destructive) {
              vm.showUninstallAlert = true
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(vm.busy)
          }
        }
      }
      .padding(24)
    }
  }
}

struct RemoteHooksSettingsPaneView: View {
  @ObservedObject var vm: MeterViewModel

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 18) {
        SettingsGroupCard {
          settingsControlRow(title: "Cursor Remote-SSH") {
            Button("配置…") {
              vm.knownSshHosts = MeterRuntime.readSshConfigHosts()
              if vm.sshHost.isEmpty, let first = vm.knownSshHosts.first {
                vm.sshHost = first
              }
              vm.sshApplyStatus = nil
              vm.generateSshSnippet()
              vm.showSshSheet = true
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
          }
        }

        SettingsGroupCard {
          settingsKVRow(title: "守护进程", value: vm.daemonOnline ? "127.0.0.1:\(vm.daemonPort)" : "未运行")
          Divider().padding(.leading, 14)
          settingsKVRow(title: "LaunchAgent", value: vm.launchAgentLoaded ? "已加载" : (vm.launchAgentExists ? "未加载" : "未注册"))
          ForEach(["cursor", "codebuddy"], id: \.self) { key in
            if let ver = vm.vsixVersions[key] {
              Divider().padding(.leading, 14)
              settingsKVRow(title: "\(vm.displayTitle(for: key)) 扩展", value: "v\(ver)")
            }
          }
        }
      }
      .padding(24)
    }
  }
}

struct AboutSettingsPaneView: View {
  @ObservedObject var vm: MeterViewModel
  @State private var showChangelog: Bool = false

  var body: some View {
    VStack(spacing: 12) {
      Spacer()
      Image(nsImage: NSApplication.shared.applicationIconImage)
        .resizable()
        .aspectRatio(contentMode: .fit)
        .frame(width: 56, height: 56)
      Text("Wick")
        .font(.system(size: 16, weight: .semibold))
      Text("v\(vm.version)")
        .font(.system(size: 12))
        .foregroundColor(.secondary)

      HStack(spacing: 12) {
        Button("检查更新") {
          vm.checkForUpdates()
        }
        .buttonStyle(.bordered)
        .controlSize(.small)

        Button("更新日志") {
          showChangelog = true
        }
        .buttonStyle(.bordered)
        .controlSize(.small)

        if let url = URL(string: "https://github.com/shadow-qw/wick") {
          Link("GitHub", destination: url)
            .font(.system(size: 12))
        }
      }
      .padding(.top, 4)
      Spacer()
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .padding(24)
    .sheet(isPresented: $showChangelog) {
      ChangelogSheetView(runtimeDir: vm.runtime.runtimeDir, version: vm.version)
    }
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

private struct OfficialTemplatesSection: View {
  @ObservedObject var vm: MeterViewModel

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack {
        Text("官方插件模板库（\(vm.providerTemplates.count)）")
          .font(.system(size: 12.5, weight: .semibold))
          .foregroundColor(.secondary)
        Spacer()
        Button("刷新模板") { vm.fetchProviderTemplates() }
          .buttonStyle(.borderless)
          .font(.system(size: 11))
      }
      .padding(.horizontal, 2)

      SettingsGroupCard {
        if vm.providerTemplates.isEmpty {
          Text("正在加载官方插件模板…")
            .font(.system(size: 12))
            .foregroundColor(.secondary)
            .padding(14)
        } else {
          VStack(spacing: 0) {
            ForEach(Array(vm.providerTemplates.enumerated()), id: \.element.id) { idx, tpl in
              if idx > 0 { Divider().padding(.leading, 14) }
              let installed = vm.externalProviders.contains { $0.fileName == tpl.fileName }
              HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                  HStack(spacing: 6) {
                    Text(tpl.name)
                      .font(.system(size: 12.5, weight: .semibold))
                    Text(tpl.fileName)
                      .font(.system(size: 10.5, design: .monospaced))
                      .foregroundColor(.secondary)
                  }
                  if let desc = tpl.description, !desc.isEmpty {
                    Text(desc)
                      .font(.system(size: 11))
                      .foregroundColor(.secondary)
                      .lineLimit(2)
                  }
                }
                Spacer(minLength: 8)
                Button(installed ? "已安装" : "一键安装") {
                  vm.installProviderTemplate(fileName: tpl.fileName)
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(installed || vm.pluginImportBusy)
              }
              .padding(.horizontal, 14)
              .padding(.vertical, 9)
            }
          }
        }
      }
    }
    .onAppear { vm.fetchProviderTemplates() }
  }
}

private struct GeneralAdvancedSettingsSection: View {
  @ObservedObject var vm: MeterViewModel

  @State private var warnPctText: String = "20"
  @State private var critPctText: String = "5"
  @State private var paceEnabled: Bool = true
  @State private var quietStartText: String = ""
  @State private var quietEndText: String = ""
  @State private var monthlyBudgetText: String = ""
  @State private var webhookUrlText: String = ""
  @State private var webhookSecretText: String = ""
  @State private var webhookTestResult: String? = nil
  @State private var webhookTesting: Bool = false
  @State private var feeTexts: [String: String] = [:]
  @State private var toolBudgetTexts: [String: (daily: String, weekly: String, monthly: String)] = [:]
  @State private var unpricedExpanded: Bool = false
  @State private var unpricedCopied: Bool = false
  @State private var loaded: Bool = false
  @State private var userEditedAlerts: Bool = false
  @State private var userEditedFees: Bool = false
  @State private var userEditedToolBudgets: Bool = false

  private let roiTools: [(String, String)] = [
    ("codex", "Codex"),
    ("claude", "Claude"),
    ("cursor", "Cursor"),
    ("antigravity", "Antigravity"),
    ("devin", "Devin"),
  ]

  private func syncFromVm(force: Bool = false) {
    if !loaded || (force && !userEditedAlerts) {
      warnPctText = String(Int(vm.alertConfig.quotaWarningPct.rounded()))
      critPctText = String(Int(vm.alertConfig.quotaCriticalPct.rounded()))
      paceEnabled = vm.alertConfig.paceAlertEnabled
      quietStartText = vm.alertConfig.quietHoursStart.map { "\($0)" } ?? ""
      quietEndText = vm.alertConfig.quietHoursEnd.map { "\($0)" } ?? ""
      monthlyBudgetText = vm.costBudgetMonthlyUsd > 0 ? String(vm.costBudgetMonthlyUsd) : ""
    }
    if !loaded || (force && !userEditedFees) {
      for (k, _) in roiTools {
        if let f = vm.planFeesUsd[k], f > 0 {
          feeTexts[k] = String(f)
        } else if force {
          feeTexts.removeValue(forKey: k)
        }
      }
    }
    if !loaded || (force && !userEditedToolBudgets) {
      for (k, _) in roiTools {
        if let tb = vm.toolBudgetsConfig[k] {
          toolBudgetTexts[k] = (
            daily: tb.dailyUsd.map { $0 > 0 ? String($0) : "" } ?? "",
            weekly: tb.weeklyUsd.map { $0 > 0 ? String($0) : "" } ?? "",
            monthly: tb.monthlyUsd.map { $0 > 0 ? String($0) : "" } ?? ""
          )
        } else if force {
          toolBudgetTexts.removeValue(forKey: k)
        }
      }
    }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 18) {
      // Privacy & Security
      SettingsGroupCard {
        HStack(spacing: 10) {
          VStack(alignment: .leading, spacing: 2) {
            Text("全局隐私 / 录屏模式 (⌘⇧P)")
              .font(.system(size: 12.5))
            Text("开启后隐去菜单栏、账单、邮箱与工作区路径敏感值")
              .font(.system(size: 10.5))
              .foregroundColor(.secondary)
          }
          Spacer()
          Toggle("", isOn: $vm.privacyMode)
            .toggleStyle(.switch)
            .labelsHidden()
            .controlSize(.small)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 9)

        Divider().padding(.leading, 14)
        HStack(spacing: 10) {
          VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 6) {
              Text("凭证存储安全")
                .font(.system(size: 12.5))
              Text(vm.secretStorage == "keychain" ? "Keychain" : (vm.secretStorage == "partial" ? "部分文件 0600" : "文件 0600"))
                .font(.system(size: 10, weight: .medium))
                .padding(.horizontal, 6)
                .padding(.vertical, 1.5)
                .background(Capsule().fill((vm.secretStorage == "keychain" ? Color.green : Color.orange).opacity(0.16)))
                .foregroundColor(vm.secretStorage == "keychain" ? .green : .orange)
            }
            Text("将 Cookie、API Key 与 Webhook 密钥托管到 macOS 系统钥匙串")
              .font(.system(size: 10.5))
              .foregroundColor(.secondary)
          }
          Spacer()
          Toggle("", isOn: Binding(
            get: { vm.useKeychain },
            set: { vm.setUseKeychain($0) }
          ))
          .toggleStyle(.switch)
          .labelsHidden()
          .controlSize(.small)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 9)
      }

      // Alerts, Pace, Quiet Hours, Monthly Budget & Webhook
      SettingsGroupCard {
        VStack(alignment: .leading, spacing: 10) {
          HStack {
            Text("告警阈值与 Webhook 推送")
              .font(.system(size: 12.5, weight: .semibold))
            Spacer()
            Button("保存告警配置") {
              userEditedAlerts = false
              var next = vm.alertConfig
              next.quotaWarningPct = Double(warnPctText) ?? next.quotaWarningPct
              next.quotaCriticalPct = Double(critPctText) ?? next.quotaCriticalPct
              next.paceAlertEnabled = paceEnabled
              next.quietHoursStart = Int(quietStartText.trimmingCharacters(in: .whitespaces))
              next.quietHoursEnd = Int(quietEndText.trimmingCharacters(in: .whitespaces))
              vm.saveAlertConfig(next)
              vm.saveMonthlyBudget(Double(monthlyBudgetText.trimmingCharacters(in: .whitespaces)) ?? 0)
            }
            .buttonStyle(.bordered)
            .controlSize(.mini)
          }

          HStack(spacing: 10) {
            Text("低额 / 告急 (%)")
              .font(.system(size: 11.5))
            TextField("20", text: Binding(get: { warnPctText }, set: { warnPctText = $0; userEditedAlerts = true }))
              .textFieldStyle(.roundedBorder)
              .frame(width: 48)
            TextField("5", text: Binding(get: { critPctText }, set: { critPctText = $0; userEditedAlerts = true }))
              .textFieldStyle(.roundedBorder)
              .frame(width: 48)
            Toggle("速率提前预警", isOn: Binding(get: { paceEnabled }, set: { paceEnabled = $0; userEditedAlerts = true }))
              .font(.system(size: 11.5))
          }

          HStack(spacing: 10) {
            Text("静默时段 (小时)")
              .font(.system(size: 11.5))
            TextField("23", text: Binding(get: { quietStartText }, set: { quietStartText = $0; userEditedAlerts = true }))
              .textFieldStyle(.roundedBorder)
              .frame(width: 48)
            Text("~")
            TextField("8", text: Binding(get: { quietEndText }, set: { quietEndText = $0; userEditedAlerts = true }))
              .textFieldStyle(.roundedBorder)
              .frame(width: 48)
            Spacer()
            Text("月度预算 ($)")
              .font(.system(size: 11.5))
            TextField("0", text: Binding(get: { monthlyBudgetText }, set: { monthlyBudgetText = $0; userEditedAlerts = true }))
              .textFieldStyle(.roundedBorder)
              .frame(width: 64)
          }

          HStack(spacing: 8) {
            TextField(vm.hasWebhookUrl ? "Webhook URL（已配置）" : "飞书 / 钉钉 / Slack / Discord / Bark URL", text: $webhookUrlText)
              .textFieldStyle(.roundedBorder)
              .font(.system(size: 11.5))
            SecureField(vm.hasWebhookSecret ? "HMAC 密钥（已配置）" : "签名密钥（可选）", text: $webhookSecretText)
              .textFieldStyle(.roundedBorder)
              .frame(width: 140)
              .font(.system(size: 11.5))
            Button("保存") {
              vm.saveWebhook(
                url: webhookUrlText.isEmpty ? nil : webhookUrlText,
                secret: webhookSecretText.isEmpty ? nil : webhookSecretText
              )
            }
            .buttonStyle(.bordered)
            .controlSize(.mini)
            if vm.hasWebhookUrl || vm.hasWebhookSecret {
              Button("清除", role: .destructive) {
                webhookUrlText = ""
                webhookSecretText = ""
                webhookTestResult = nil
                vm.saveWebhook(url: "", secret: "")
              }
              .buttonStyle(.bordered)
              .controlSize(.mini)
            }
            Button(webhookTesting ? "发送中…" : "测试") {
              webhookTesting = true
              let u = webhookUrlText.isEmpty ? nil : webhookUrlText
              let s = webhookSecretText.isEmpty ? nil : webhookSecretText
              Task {
                let res = await vm.testWebhook(url: u, secret: s)
                await MainActor.run {
                  webhookTesting = false
                  webhookTestResult = res.message
                }
              }
            }
            .buttonStyle(.bordered)
            .controlSize(.mini)
            .disabled(webhookTesting)
          }

          if let msg = webhookTestResult {
            Text(msg)
              .font(.system(size: 11))
              .foregroundColor(msg.contains("成功") ? .green : .orange)
          }
        }
        .padding(14)
      }

      // Subscription ROI Plan Fees
      SettingsGroupCard {
        VStack(alignment: .leading, spacing: 8) {
          HStack {
            Text("订阅月费与回本 ROI（USD / 月）")
              .font(.system(size: 12.5, weight: .semibold))
            Spacer()
            Button("保存月费") {
              userEditedFees = false
              var out: [String: Double] = [:]
              for (k, _) in roiTools {
                if let val = Double((feeTexts[k] ?? "").trimmingCharacters(in: .whitespaces)), val > 0 {
                  out[k] = val
                }
              }
              vm.savePlanFees(out)
            }
            .buttonStyle(.bordered)
            .controlSize(.mini)
          }
          HStack(spacing: 8) {
            ForEach(roiTools, id: \.0) { k, title in
              VStack(alignment: .leading, spacing: 2) {
                Text(title)
                  .font(.system(size: 10.5))
                  .foregroundColor(.secondary)
                TextField("0", text: Binding(
                  get: { feeTexts[k] ?? "" },
                  set: { feeTexts[k] = $0; userEditedFees = true }
                ))
                .textFieldStyle(.roundedBorder)
                .font(.system(size: 11.5))
              }
            }
          }
        }
        .padding(14)
      }

      // Per-Tool Cost Budgets
      SettingsGroupCard {
        VStack(alignment: .leading, spacing: 8) {
          HStack {
            Text("按工具成本预算（USD）")
              .font(.system(size: 12.5, weight: .semibold))
            Spacer()
            Button("保存工具预算") {
              userEditedToolBudgets = false
              var out: [String: ToolBudgetConfig] = [:]
              for (k, _) in roiTools {
                let row = toolBudgetTexts[k] ?? ("", "", "")
                let d = Double(row.daily.trimmingCharacters(in: .whitespaces))
                let w = Double(row.weekly.trimmingCharacters(in: .whitespaces))
                let m = Double(row.monthly.trimmingCharacters(in: .whitespaces))
                let cfg = ToolBudgetConfig(
                  dailyUsd: (d ?? 0) > 0 ? d : nil,
                  weeklyUsd: (w ?? 0) > 0 ? w : nil,
                  monthlyUsd: (m ?? 0) > 0 ? m : nil
                )
                if cfg.dailyUsd != nil || cfg.weeklyUsd != nil || cfg.monthlyUsd != nil {
                  out[k] = cfg
                }
              }
              vm.saveToolBudgets(out)
            }
            .buttonStyle(.bordered)
            .controlSize(.mini)
          }
          VStack(spacing: 6) {
            ForEach(roiTools, id: \.0) { k, title in
              let snap = vm.usageData?.costBudgets?.byTool?[k]
              HStack(spacing: 8) {
                Text(title)
                  .font(.system(size: 11, weight: .medium))
                  .frame(width: 72, alignment: .leading)
                TextField("日 $", text: Binding(
                  get: { toolBudgetTexts[k]?.daily ?? "" },
                  set: { val in
                    var cur = toolBudgetTexts[k] ?? ("", "", "")
                    cur.daily = val
                    toolBudgetTexts[k] = cur
                    userEditedToolBudgets = true
                  }
                ))
                .textFieldStyle(.roundedBorder)
                .font(.system(size: 11))
                .frame(width: 64)
                TextField("周 $", text: Binding(
                  get: { toolBudgetTexts[k]?.weekly ?? "" },
                  set: { val in
                    var cur = toolBudgetTexts[k] ?? ("", "", "")
                    cur.weekly = val
                    toolBudgetTexts[k] = cur
                    userEditedToolBudgets = true
                  }
                ))
                .textFieldStyle(.roundedBorder)
                .font(.system(size: 11))
                .frame(width: 64)
                TextField("月 $", text: Binding(
                  get: { toolBudgetTexts[k]?.monthly ?? "" },
                  set: { val in
                    var cur = toolBudgetTexts[k] ?? ("", "", "")
                    cur.monthly = val
                    toolBudgetTexts[k] = cur
                    userEditedToolBudgets = true
                  }
                ))
                .textFieldStyle(.roundedBorder)
                .font(.system(size: 11))
                .frame(width: 64)
                Spacer()
                if let used = snap?.daily ?? snap?.weekly ?? snap?.monthly {
                  Text("已用 \(PrivacyRedactor.redactCost(MeterFormat.usd(used.usedUsd), enabled: vm.privacyMode)) (\(Int(used.pct.rounded()))%)")
                    .font(.system(size: 10.5).monospacedDigit())
                    .foregroundColor(used.exceeded ? .orange : .secondary)
                }
              }
            }
          }
        }
        .padding(14)
      }

      // Pricing Feed & Custom Pricing Exposure
      SettingsGroupCard {
        VStack(alignment: .leading, spacing: 8) {
          HStack {
            Text("模型定价表与 custom-pricing.json")
              .font(.system(size: 12.5, weight: .semibold))
            Spacer()
            Button("立即同步定价源") { vm.refreshPricingFeed() }
              .buttonStyle(.bordered)
              .controlSize(.mini)
            Button("打开自定义定价") { vm.initCustomPricing(openAfter: true) }
              .buttonStyle(.bordered)
              .controlSize(.mini)
          }
          if let p = vm.pricingOverview {
            let unpriced = p.unpricedModels ?? []
            Text("内置 \(p.builtInModelCount ?? 0) + 外部 \(p.feed?.modelCount ?? 0) (\(p.feed?.source ?? "models.dev")) + 自定义 \(p.customModelCount ?? 0) 模型 · 未定价 \(unpriced.count) 个")
              .font(.system(size: 11))
              .foregroundColor(.secondary)
            if let path = p.customPricingPath {
              Text(PrivacyRedactor.redactPath(path, enabled: vm.privacyMode))
                .font(.system(size: 10.5, design: .monospaced))
                .foregroundColor(.secondary)
                .lineLimit(1)
                .truncationMode(.middle)
            }
            if !unpriced.isEmpty {
              DisclosureGroup("未定价模型明细（\(unpriced.count)）", isExpanded: $unpricedExpanded) {
                VStack(alignment: .leading, spacing: 5) {
                  HStack {
                    Spacer()
                    Button(unpricedCopied ? "已复制模板" : "复制 JSON 模板") {
                      var dict: [String: [String: Double]] = [:]
                      for item in unpriced {
                        dict[item.model] = [
                          "inputPerMTok": 0,
                          "cachedInputPerMTok": 0,
                          "outputPerMTok": 0,
                        ]
                      }
                      if let data = try? JSONSerialization.data(withJSONObject: dict, options: [.prettyPrinted, .sortedKeys]),
                         let json = String(data: data, encoding: .utf8) {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(json, forType: .string)
                        unpricedCopied = true
                        DispatchQueue.main.asyncAfter(deadline: .now() + 2.0) {
                          unpricedCopied = false
                        }
                      }
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.mini)
                  }
                  ForEach(unpriced.prefix(20)) { row in
                    HStack(spacing: 6) {
                      Text(row.tool ?? "-")
                        .font(.system(size: 10, weight: .medium))
                        .foregroundColor(.secondary)
                        .frame(width: 68, alignment: .leading)
                      Text(row.model)
                        .font(.system(size: 10.5, design: .monospaced))
                        .lineLimit(1)
                      Spacer()
                      Text("\(row.turnCount ?? 0) 次")
                        .font(.system(size: 10.5).monospacedDigit())
                        .foregroundColor(.secondary)
                    }
                  }
                }
                .padding(.top, 4)
              }
              .font(.system(size: 11, weight: .medium))
            }
          }
        }
        .padding(14)
      }
    }
    .onAppear {
      if !loaded {
        syncFromVm()
        loaded = true
      }
      vm.fetchPricingOverview()
    }
    .onChange(of: vm.daemonConfigLoadedCount) { _ in
      syncFromVm(force: true)
    }
  }
}

private struct ChangelogSheetView: View {
  let runtimeDir: String
  let version: String
  @Environment(\.dismiss) private var dismiss

  private var changelogText: String? {
    let candidates = [
      URL(fileURLWithPath: runtimeDir).appendingPathComponent("CHANGELOG.md"),
      URL(fileURLWithPath: FileManager.default.currentDirectoryPath).appendingPathComponent("CHANGELOG.md"),
    ]
    for url in candidates {
      if let text = try? String(contentsOf: url, encoding: .utf8),
         !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        return text
      }
    }
    return nil
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 8) {
        Text("更新日志")
          .font(.headline)
        Text("当前 v\(version)")
          .font(.caption.monospacedDigit())
          .foregroundColor(.secondary)
          .padding(.horizontal, 7)
          .padding(.vertical, 2)
          .background(Capsule().fill(Color.secondary.opacity(0.12)))
        Spacer()
        if let url = URL(string: "https://github.com/shadow-qw/wick/releases") {
          Link("GitHub Releases ↗", destination: url)
            .font(.system(size: 12))
        }
        Button("关闭") { dismiss() }
          .keyboardShortcut(.cancelAction)
      }

      if let notes = changelogText {
        ScrollView {
          ReleaseNotesMarkdownView(notes: notes)
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
            .textSelection(.enabled)
        }
        .background(Color(nsColor: .textBackgroundColor))
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        .overlay(
          RoundedRectangle(cornerRadius: 8, style: .continuous)
            .stroke(Color.primary.opacity(0.08), lineWidth: 1)
        )
      } else {
        VStack(spacing: 10) {
          Spacer()
          Text("未在当前安装包内找到 CHANGELOG.md")
            .font(.callout)
            .foregroundColor(.secondary)
          if let url = URL(string: "https://github.com/shadow-qw/wick/releases") {
            Link("前往 GitHub Releases 查看更新记录 ↗", destination: url)
          }
          Spacer()
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
      }
    }
    .padding(18)
    .frame(minWidth: 580, idealWidth: 640, minHeight: 440, idealHeight: 520)
  }
}
