import AITurnMeterCore
import AppKit
import SwiftUI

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

