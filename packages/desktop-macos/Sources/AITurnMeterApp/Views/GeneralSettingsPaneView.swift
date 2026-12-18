import AITurnMeterCore
import AppKit
import SwiftUI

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

