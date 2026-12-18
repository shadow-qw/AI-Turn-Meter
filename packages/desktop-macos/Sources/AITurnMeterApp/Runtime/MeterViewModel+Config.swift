import AITurnMeterCore
import AppKit
import SwiftUI

extension MeterViewModel {
  func setShowMenuBarExtra(_ value: Bool) {
    if !value && hideDockIcon {
      hideDockIcon = false
      UserDefaults.standard.set(false, forKey: PrefKey.hideDockIcon)
      bannerIsError = false
      statusBanner = "关闭菜单栏图标后已自动恢复程序坞图标，以保留打开控制面板的入口"
    }
    showMenuBarExtra = value
    UserDefaults.standard.set(value, forKey: PrefKey.showMenuBarExtra)
    onPreferencesChanged?()
  }

  func updateMenuBarConfig(_ mutate: (inout MenuBarCustomConfig) -> Void) {
    var next = menuBarConfig
    mutate(&next)
    next.normalize()
    if next.items.isEmpty && menuBarIconStyle == .none {
      menuBarIconStyle = .dualBar
      UserDefaults.standard.set(MenuBarIconStyle.dualBar.rawValue, forKey: PrefKey.menuBarIconStyle)
    }
    menuBarConfig = next
    if let data = try? JSONEncoder().encode(next) {
      UserDefaults.standard.set(data, forKey: PrefKey.menuBarCustomConfig)
    }
    let firstProvider = next.selectedProviders.first ?? "auto"
    if menuBarProvider != firstProvider {
      menuBarProvider = firstProvider
      UserDefaults.standard.set(firstProvider, forKey: PrefKey.menuBarProvider)
    }
    if showRecentWindowsInMenu != next.popoverSections.showRecentWindows {
      showRecentWindowsInMenu = next.popoverSections.showRecentWindows
      UserDefaults.standard.set(next.popoverSections.showRecentWindows, forKey: PrefKey.showRecentWindowsInMenu)
    }
    UserDefaults.standard.set(!next.items.isEmpty, forKey: PrefKey.showMenuBarSummary)
    onPreferencesChanged?()
  }

  func applyMenuBarPreset(_ preset: MenuBarPreset) {
    updateMenuBarConfig { cfg in
      cfg.items = preset.items
    }
  }

  func resetMenuBarConfigToDefaults() {
    menuBarIconStyle = .dualBar
    UserDefaults.standard.set(MenuBarIconStyle.dualBar.rawValue, forKey: PrefKey.menuBarIconStyle)
    menuBarUsageScope = .all
    UserDefaults.standard.set(MenuBarUsageScope.all.rawValue, forKey: PrefKey.menuBarUsageScope)
    quotaDisplayMode = .remaining
    UserDefaults.standard.set(QuotaDisplayMode.remaining.rawValue, forKey: PrefKey.quotaDisplayMode)
    updateMenuBarConfig { cfg in
      cfg = MenuBarCustomConfig()
    }
  }

  func buildMenuBarRenderSnapshot(useSampleFallback: Bool = false) -> MenuBarRenderSnapshot {
    let enabledOrdered = orderedAllProviderKeys.filter { isToolEnabled($0) }
    var labels: [String: String] = [:]
    for key in orderedAllProviderKeys {
      labels[key] = (key == "antigravity") ? "AGY" : toolShortTitle(for: key)
    }

    let turnCandidateKeys: [String] = menuBarConfig.selectedProviders.isEmpty
      ? orderedKeys.filter { isToolEnabled($0) }
      : menuBarConfig.selectedProviders.filter { !isExternalProvider($0) && isToolEnabled($0) }
    var bestTurn: (turn: TurnSummary, ts: Double)? = nil
    for key in turnCandidateKeys {
      guard let entry = apps[key],
            (entry.installed || entry.latestTurn != nil),
            let turn = entry.latestTurn else { continue }
      let ts = turn.completedAtMs ?? 0
      if bestTurn == nil || ts > bestTurn!.ts {
        bestTurn = (turn, ts)
      }
    }

    return MenuBarRenderSnapshot(
      isActiveOverall: isActiveOverall,
      orderedProviderKeys: enabledOrdered,
      providerLabels: labels,
      cards: usageData?.cards ?? [:],
      todayFallback: todaySummary,
      latestTurn: bestTurn?.turn,
      useSampleFallback: useSampleFallback
    )
  }

  func formattedMenuBarTitle(useSampleFallback: Bool = false) -> String {
    if privacyMode && !useSampleFallback {
      return menuBarIconStyle == .none ? "•••" : ""
    }
    let snapshot = buildMenuBarRenderSnapshot(useSampleFallback: useSampleFallback)
    return MenuBarFormatter.format(
      config: menuBarConfig,
      usageScope: menuBarUsageScope,
      quotaDisplayMode: quotaDisplayMode,
      snapshot: snapshot
    )
  }

  func setMenuBarDisplayMode(_ mode: MenuBarDisplayMode) {
    menuBarDisplayMode = mode
    UserDefaults.standard.set(mode.rawValue, forKey: PrefKey.menuBarDisplayMode)
    let migrated = MenuBarCustomConfig.migrated(
      displayMode: mode,
      provider: menuBarProvider,
      showRecentWindows: showRecentWindowsInMenu
    )
    updateMenuBarConfig { cfg in
      cfg.items = migrated.items
    }
  }

  func setMenuBarIconStyle(_ style: MenuBarIconStyle) {
    menuBarIconStyle = style
    UserDefaults.standard.set(style.rawValue, forKey: PrefKey.menuBarIconStyle)
    if style == .none && menuBarConfig.items.isEmpty {
      updateMenuBarConfig { cfg in
        cfg.items = [.todayTokens, .todayCost]
      }
      return
    }
    onPreferencesChanged?()
  }

  /// One-click: show this provider in the menu bar with the given text style.
  /// `mode == nil` restores automatic selection.
  func pinProviderToMenuBar(_ key: String, mode: MenuBarDisplayMode?) {
    if !showMenuBarExtra { setShowMenuBarExtra(true) }
    guard let mode = mode else {
      setMenuBarProvider("auto")
      return
    }
    let migrated = MenuBarCustomConfig.migrated(
      displayMode: mode,
      provider: key,
      showRecentWindows: showRecentWindowsInMenu
    )
    updateMenuBarConfig { cfg in
      cfg.selectedProviders = [key]
      cfg.items = migrated.items
    }
    bannerIsError = false
    statusBanner = "已在菜单栏显示 \(toolShortTitle(for: key))"
  }

  func setMenuBarProvider(_ provider: String) {
    updateMenuBarConfig { cfg in
      if provider.isEmpty || provider == "auto" {
        cfg.selectedProviders = []
      } else {
        cfg.selectedProviders = [provider]
      }
    }
  }

  func setMenuBarUsageScope(_ scope: MenuBarUsageScope) {
    menuBarUsageScope = scope
    UserDefaults.standard.set(scope.rawValue, forKey: PrefKey.menuBarUsageScope)
    onPreferencesChanged?()
  }

  func setQuotaDisplayMode(_ mode: QuotaDisplayMode) {
    quotaDisplayMode = mode
    UserDefaults.standard.set(mode.rawValue, forKey: PrefKey.quotaDisplayMode)
    onPreferencesChanged?()
  }

  func setLaunchAtLogin(_ enabled: Bool) {
    guard !busy, !runtime.runningFromDmg else { return }
    let bundlePath = Bundle.main.bundlePath
    let rt = runtime
    busy = true
    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
      var args = ["app-autostart", enabled ? "enable" : "disable", "--json"]
      if bundlePath.hasSuffix(".app") {
        args.append("--app=\(bundlePath)")
      }
      let res = rt.runCli(args, timeoutSec: 8)
      DispatchQueue.main.async { [weak self] in
        guard let self = self else { return }
        self.busy = false
        if res.exitCode == 0 {
          self.launchAtLogin = enabled
          self.bannerIsError = false
          self.statusBanner = enabled ? "已开启开机自动驻留顶部菜单栏" : "已关闭开机自动启动菜单栏"
        } else {
          self.bannerIsError = true
          struct CliErrRes: Decodable { let error: String? }
          let stdoutErr = res.stdout.data(using: .utf8)
            .flatMap { try? JSONDecoder().decode(CliErrRes.self, from: $0) }?
            .error?
            .trimmingCharacters(in: .whitespacesAndNewlines)
          let stderrMsg = res.stderr.trimmingCharacters(in: .whitespacesAndNewlines)
          let msg = (stdoutErr?.isEmpty == false ? stdoutErr! : stderrMsg)
          self.statusBanner = msg.isEmpty ? "设置开机自启失败" : msg
        }
      }
    }
  }

  func setHideDockIcon(_ value: Bool) {
    hideDockIcon = value
    UserDefaults.standard.set(value, forKey: PrefKey.hideDockIcon)
    if value && !showMenuBarExtra {
      showMenuBarExtra = true
      UserDefaults.standard.set(true, forKey: PrefKey.showMenuBarExtra)
    }
    onPreferencesChanged?()
  }

  func setShowRecentWindowsInMenu(_ value: Bool) {
    updateMenuBarConfig { cfg in
      cfg.popoverSections.showRecentWindows = value
    }
  }

  func setAlertsEnabled(_ value: Bool) {
    alertsEnabled = value
    alertManager.enabled = value
    onPreferencesChanged?()
  }

  func openNotificationSettings() {
    if let url = URL(string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension") {
      NSWorkspace.shared.open(url)
    }
  }

  func evaluateAlerts() {
    var names: [String: String] = [:]
    for key in orderedAllProviderKeys {
      names[key] = displayTitle(for: key)
    }
    for key in apps.keys where names[key] == nil {
      names[key] = displayTitle(for: key)
    }
    if let cards = usageData?.cards {
      for key in cards.keys where key != "all" && names[key] == nil {
        names[key] = displayTitle(for: key)
      }
    }
    let enabledTools = Set(orderedAllProviderKeys.filter { isToolEnabled($0) })
    alertManager.evaluate(
      usage: usageData,
      apps: apps,
      displayNames: names,
      masterEnabled: masterEnabled,
      enabledTools: enabledTools
    )
    evaluateCostBudgetAlerts()
  }

  func setQuotaRefreshSecs(_ secs: Double) {
    postConfig(["quotaRefreshSecs": secs >= 5 ? secs : NSNull()], quietBanner: true)
  }

  func setCostBudgets(dailyUsd: Double, weeklyUsd: Double) {
    let body: [String: Any] = [
      "costBudgetDailyUsd": dailyUsd > 0 ? dailyUsd : NSNull(),
      "costBudgetWeeklyUsd": weeklyUsd > 0 ? weeklyUsd : NSNull(),
    ]
    postConfig(body, quietBanner: true)
  }

  /// Fire cost budget notifications once per day/week/month when a configured budget is exceeded.
  func evaluateCostBudgetAlerts() {
    guard alertManager.enabled else { return }
    let now = Date()
    guard !alertConfig.isWithinQuietHours(now) else { return }
    guard let budgets = usageData?.costBudgets else { return }
    let todayKey = MeterFormat.isoDayString(from: now)
    let monthKey = String(todayKey.prefix(7))
    let weekKey = {
      let cal = Calendar.current
      let week = cal.component(.weekOfYear, from: now)
      let year = cal.component(.yearForWeekOfYear, from: now)
      return "\(year)-W\(week)"
    }()
    let checks: [(CostBudgetStatus?, String, String, String)] = [
      (budgets.daily, "daily", "今日", todayKey),
      (budgets.weekly, "weekly", "本周", weekKey),
      (budgets.monthly, "monthly", "本月", monthKey),
    ]
    for (status, kind, label, periodKey) in checks {
      guard let status, status.exceeded else { continue }
      let dedupeKey = "atm.budgetAlerted.\(kind).\(periodKey)"
      guard !UserDefaults.standard.bool(forKey: dedupeKey) else { continue }
      UserDefaults.standard.set(true, forKey: dedupeKey)
      alertManager.postAdHoc(
        title: "\(label)成本预算已超出",
        body: String(format: "%@已用 $%.2f，预算 $%.2f（%.0f%%）", label, status.usedUsd, status.limitUsd, status.pct),
        dedupeKey: "cost-budget:\(kind):\(periodKey)"
      )
    }
  }
  func fetchPricingOverview() {
    guard let url = daemonUrl("/v1/pricing") else { return }
    let req = DaemonAuth.authorizedRequest(url: url, method: "GET", timeout: 5)
    DaemonAuth.localSession.dataTask(with: req) { [weak self] data, resp, _ in
      guard (resp as? HTTPURLResponse)?.statusCode == 200,
            let data,
            let parsed = try? JSONDecoder().decode(PricingOverviewResponse.self, from: data) else {
        return
      }
      DispatchQueue.main.async { [weak self] in
        self?.pricingOverview = parsed
      }
    }.resume()
  }

  func refreshPricingFeed() {
    guard let url = daemonUrl("/v1/pricing/refresh") else { return }
    var req = DaemonAuth.authorizedRequest(url: url, method: "POST", timeout: 20)
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.httpBody = Data("{}".utf8)
    DaemonAuth.localSession.dataTask(with: req) { [weak self] data, resp, err in
      DispatchQueue.main.async { [weak self] in
        guard let self else { return }
        if let err {
          self.bannerIsError = true
          self.statusBanner = "刷新价格源失败：\(err.localizedDescription)"
          return
        }
        guard (resp as? HTTPURLResponse)?.statusCode == 200,
              let data,
              let parsed = try? JSONDecoder().decode(PricingOverviewResponse.self, from: data) else {
          self.bannerIsError = true
          self.statusBanner = "刷新价格源失败"
          return
        }
        self.pricingOverview = parsed
        self.bannerIsError = false
        self.statusBanner = "已同步最新定价表（\(parsed.feed?.modelCount ?? parsed.builtInModelCount ?? 0) 个模型）"
        self.fetchUsageSummary(silent: true)
      }
    }.resume()
  }

  func initCustomPricing(openAfter: Bool = true) {
    guard let url = daemonUrl("/v1/pricing/init-custom") else { return }
    var req = DaemonAuth.authorizedRequest(url: url, method: "POST", timeout: 5)
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.httpBody = Data("{}".utf8)
    struct InitRes: Decodable { let ok: Bool; let created: Bool?; let path: String? }
    DaemonAuth.localSession.dataTask(with: req) { [weak self] data, resp, _ in
      let parsed = data.flatMap { try? JSONDecoder().decode(InitRes.self, from: $0) }
      DispatchQueue.main.async { [weak self] in
        guard let self else { return }
        self.fetchPricingOverview()
        if let path = parsed?.path, !path.isEmpty {
          if openAfter {
            NSWorkspace.shared.open(URL(fileURLWithPath: path))
          }
          self.bannerIsError = false
          self.statusBanner = parsed?.created == true ? "已生成并打开 custom-pricing.json" : "已打开 custom-pricing.json"
        }
      }
    }.resume()
  }

  func saveAlertConfig(_ cfg: QuotaAlertConfig) {
    self.alertConfig = cfg
    guard let data = try? JSONEncoder().encode(cfg),
          let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      return
    }
    postConfig(["alerts": dict], quietBanner: false, bannerText: "已更新告警阈值与静默时段")
  }

  func saveMonthlyBudget(_ monthlyUsd: Double) {
    self.costBudgetMonthlyUsd = monthlyUsd
    postConfig(["costBudgetMonthlyUsd": monthlyUsd > 0 ? monthlyUsd : NSNull()], quietBanner: true)
  }

  func saveWebhook(url: String?, secret: String?) {
    var body: [String: Any] = [:]
    if let url {
      let clean = url.trimmingCharacters(in: .whitespacesAndNewlines)
      body["webhookUrl"] = clean.isEmpty ? NSNull() : clean
    }
    if let secret {
      let clean = secret.trimmingCharacters(in: .whitespacesAndNewlines)
      body["webhookSecret"] = clean.isEmpty ? NSNull() : clean
    }
    postConfig(body, quietBanner: false, bannerText: "已保存 Webhook 通知配置")
  }

  func testWebhook(url: String? = nil, secret: String? = nil) async -> (ok: Bool, message: String) {
    guard let endpoint = daemonUrl("/v1/alerts/test") else {
      return (false, "无效的服务地址")
    }
    var req = DaemonAuth.authorizedRequest(url: endpoint, method: "POST", timeout: 10)
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    var body: [String: Any] = [:]
    if let url, !url.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      body["webhookUrl"] = url.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    if let secret, !secret.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      body["webhookSecret"] = secret.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    req.httpBody = try? JSONSerialization.data(withJSONObject: body)
    struct TestRes: Decodable { let ok: Bool; let status: Int?; let error: String? }
    do {
      let (data, _) = try await DaemonAuth.localSession.data(for: req)
      let res = try JSONDecoder().decode(TestRes.self, from: data)
      if res.ok {
        return (true, "Webhook 测试消息发送成功（HTTP \(res.status ?? 200)）")
      }
      return (false, res.error ?? "发送失败")
    } catch {
      return (false, error.localizedDescription)
    }
  }

  func savePlanFees(_ fees: [String: Double]) {
    var clean: [String: Double] = [:]
    for (k, v) in fees where v > 0 { clean[k] = v }
    self.planFeesUsd = clean
    postConfig(["planFeesUsd": clean], quietBanner: false, bannerText: "已保存订阅月费配置") { [weak self] in
      self?.fetchUsageSummary(silent: true)
    }
  }

  func saveToolBudgets(_ budgets: [String: ToolBudgetConfig]) {
    var clean: [String: ToolBudgetConfig] = [:]
    var payload: [String: [String: Double]] = [:]
    for (k, tb) in budgets {
      var entryPayload: [String: Double] = [:]
      var entry = ToolBudgetConfig()
      if let d = tb.dailyUsd, d > 0 {
        entry.dailyUsd = d
        entryPayload["dailyUsd"] = d
      }
      if let w = tb.weeklyUsd, w > 0 {
        entry.weeklyUsd = w
        entryPayload["weeklyUsd"] = w
      }
      if let m = tb.monthlyUsd, m > 0 {
        entry.monthlyUsd = m
        entryPayload["monthlyUsd"] = m
      }
      if !entryPayload.isEmpty {
        clean[k] = entry
        payload[k] = entryPayload
      }
    }
    self.toolBudgetsConfig = clean
    postConfig(["toolBudgets": payload], quietBanner: false, bannerText: "已保存按工具成本预算") { [weak self] in
      self?.fetchUsageSummary(silent: true)
    }
  }

  func setUseKeychain(_ enabled: Bool) {
    self.useKeychain = enabled
    postConfig(["useKeychain": enabled], quietBanner: false, bannerText: enabled ? "已启用 macOS 钥匙串存储凭证" : "已切换为本地文件存储凭证")
  }

}
