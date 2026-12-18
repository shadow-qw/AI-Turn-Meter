import AITurnMeterCore
import AppKit
import SwiftUI
import UniformTypeIdentifiers
import WebKit

enum ActiveMainSheet: Identifiable, Equatable {
  case ssh
  case cursorLogin
  case cursorCookie
  case claudeLogin
  case claudeCookie
  case claudeProxy
  case pluginLogin(String)
  case pluginCode
  case update

  var id: String {
    switch self {
    case .ssh: return "ssh"
    case .cursorLogin: return "cursorLogin"
    case .cursorCookie: return "cursorCookie"
    case .claudeLogin: return "claudeLogin"
    case .claudeCookie: return "claudeCookie"
    case .claudeProxy: return "claudeProxy"
    case .pluginLogin(let key): return "pluginLogin:\(key)"
    case .pluginCode: return "pluginCode"
    case .update: return "update"
    }
  }
}

struct SessionTimelineSelection: Identifiable, Equatable {
  var id: String { "\(tool):\(sessionId)" }
  let tool: String
  let sessionId: String
  let title: String
}

@MainActor
final class MeterViewModel: ObservableObject {
  nonisolated static let cursorSessionCookieNames: Set<String> = [
    "WorkosCursorSessionToken",
    "__Secure-next-auth.session-token",
    "next-auth.session-token",
    "wos-session",
    "__Secure-wos-session",
    "authjs.session-token",
    "__Secure-authjs.session-token",
  ]
  nonisolated static let claudeSessionCookieNames: Set<String> = [
    "sessionKey",
  ]

  let runtime = MeterRuntime()
  private let bundleVersion: String? = Bundle.main.bundlePath.hasSuffix(".app")
    ? (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String)
    : nil

  private static func resolveInitialDaemonPort() -> Int {
    if let raw = ProcessInfo.processInfo.environment["AI_TURN_METER_PORT"]?
        .trimmingCharacters(in: .whitespacesAndNewlines),
       let p = Int(raw), (1...65535).contains(p) {
      return p
    }
    return 47831
  }

  nonisolated static func detectAppAutostartEnabled() -> Bool {
    FileManager.default.fileExists(
      atPath: (NSHomeDirectory() as NSString).appendingPathComponent("Library/LaunchAgents/com.local.ai-turn-meter.app.plist")
    )
  }

  enum PrefKey {
    static let showMenuBarExtra = "aiTurnMeter.showMenuBarExtra"
    static let showMenuBarSummary = "aiTurnMeter.showMenuBarSummary"
    static let menuBarDisplayMode = "atm.menuBarDisplayMode.v3"
    static let menuBarIconStyle = "atm.menuBarIconStyle.v1"
    static let menuBarProvider = "atm.menuBarProvider.v1"
    static let menuBarUsageScope = "atm.menuBarUsageScope.v1"
    static let menuBarCustomConfig = "atm.menuBarCustomConfig.v1"
    static let providerOrder = "atm.providerOrder.v1"
    static let quotaDisplayMode = "atm.quotaDisplayMode.v1"
    static let hideDockIcon = "aiTurnMeter.hideDockIcon"
    static let showRecentWindowsInMenu = "atm.showRecentWindowsInMenu.v2"
    static let receiptCurrencyMode = "atm.receiptCurrencyMode.v1"
    static let receiptMetricMode = "atm.receiptMetricMode.v1"
    static let receiptUsdToCny = "atm.receiptUsdToCny.v1"
    static let receiptTheme = "atm.receiptTheme.v1"
    static let receiptHideProjects = "atm.receiptHideProjects.v1"
    static let alertsEnabled = "atm.alertsEnabled.v1"
    static let privacyMode = "aiTurnMeter.privacyMode"
  }

  @Published var version: String = (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String) ?? "0.3.2"
  @Published var daemonVersion: String? = nil
  @Published var updateFeedUrl: String? = nil
  @Published var daemonOnline: Bool = false
  @Published var daemonPort: Int = MeterViewModel.resolveInitialDaemonPort()
  @Published var launchAgentExists: Bool = false
  @Published var launchAgentLoaded: Bool = false

  @Published var masterEnabled: Bool = true
  @Published var toolToggles: [String: Bool] = [
    "antigravity": true,
    "codex": true,
    "claude": true,
    "cursor": true,
    "codebuddy": true,
    "devin": true,
    "opencode": true,
    "gemini-cli": true,
    "cline": true,
  ]
  @Published var inlineMasterEnabled: Bool = true
  @Published var inlineToolToggles: [String: Bool] = [
    "antigravity": true,
    "codex": true,
    "claude": true,
    "cursor": true,
    "codebuddy": true,
    "devin": true,
    "opencode": true,
    "gemini-cli": true,
    "cline": true,
  ]
  @Published var hasCursorCookie: Bool = false
  @Published var hasClaudeCookie: Bool = false
  @Published var claudeQuotaEnabled: Bool = false
  @Published var costBudgetDailyUsd: Double = 0
  @Published var costBudgetWeeklyUsd: Double = 0
  @Published var costBudgetMonthlyUsd: Double = 0
  @Published var quotaRefreshSecs: Double = 0
  @Published var claudeProxyUrl: String = ""
  @Published var effectiveClaudeProxyUrl: String? = nil
  @Published var claudeProxySource: String = "none"
  @Published var privacyMode: Bool = UserDefaults.standard.bool(forKey: PrefKey.privacyMode) {
    didSet {
      UserDefaults.standard.set(privacyMode, forKey: PrefKey.privacyMode)
      alertManager.privacyMode = privacyMode
      onStateUpdated?()
    }
  }
  @Published var daemonConfigLoadedCount: UInt64 = 0
  @Published var incidents: [String: ProviderIncidentStatus] = [:]
  @Published var pricingOverview: PricingOverviewResponse? = nil
  @Published var alertConfig: QuotaAlertConfig = .defaultConfig {
    didSet {
      alertManager.alertConfig = alertConfig
    }
  }
  @Published var hasWebhookUrl: Bool = false
  @Published var hasWebhookSecret: Bool = false
  @Published var toolBudgetsConfig: [String: ToolBudgetConfig] = [:]
  @Published var planFeesUsd: [String: Double] = [:]
  @Published var recentSessionsList: [CardSessionSummary] = []
  @Published var recentSessionsLoading: Bool = false
  var sessionsFetchSeq: UInt64 = 0
  @Published var secretStorage: String = "file"
  @Published var useKeychain: Bool = true
  @Published var accountProfiles: [AccountProfileMeta] = []
  @Published var cachedAccounts: [CachedAccountQuotaRow] = []
  @Published var providerTemplates: [ProviderTemplateMeta] = []
  @Published var claudeStatuslineStatus: ClaudeStatuslineStatus? = nil
  @Published var usageAnalytics: UsageAnalyticsResponse? = nil
  @Published var selectedSessionForTimeline: SessionTimelineSelection? = nil
  @Published var activeSheet: ActiveMainSheet? = nil
  @Published var cursorCookieDraft: String = ""
  @Published var claudeCookieDraft: String = ""
  @Published var claudeProxyDraft: String = ""

  var showCursorCookieSheet: Bool {
    get { activeSheet == .cursorCookie }
    set { setSheet(.cursorCookie, presented: newValue) }
  }
  var showCursorLoginSheet: Bool {
    get { activeSheet == .cursorLogin }
    set { setSheet(.cursorLogin, presented: newValue) }
  }
  var showClaudeCookieSheet: Bool {
    get { activeSheet == .claudeCookie }
    set { setSheet(.claudeCookie, presented: newValue) }
  }
  var showClaudeLoginSheet: Bool {
    get { activeSheet == .claudeLogin }
    set { setSheet(.claudeLogin, presented: newValue) }
  }
  var showClaudeProxySheet: Bool {
    get { activeSheet == .claudeProxy }
    set { setSheet(.claudeProxy, presented: newValue) }
  }
  var showPluginCodeSheet: Bool {
    get { activeSheet == .pluginCode }
    set { setSheet(.pluginCode, presented: newValue) }
  }
  var showSshSheet: Bool {
    get { activeSheet == .ssh }
    set { setSheet(.ssh, presented: newValue) }
  }
  var showUpdateSheet: Bool {
    get { activeSheet == .update }
    set { setSheet(.update, presented: newValue) }
  }
  var pluginLoginKey: String? {
    get {
      if case .pluginLogin(let k) = activeSheet { return k }
      return nil
    }
    set {
      if let k = newValue {
        presentSheet(.pluginLogin(k))
      } else if case .pluginLogin = activeSheet {
        activeSheet = nil
      }
    }
  }

  func setSheet(_ sheet: ActiveMainSheet, presented: Bool) {
    if presented {
      presentSheet(sheet)
    } else if activeSheet == sheet {
      sheetPresentSeq &+= 1
      activeSheet = nil
    }
  }

  func presentSheet(_ target: ActiveMainSheet) {
    sheetPresentSeq &+= 1
    let seq = sheetPresentSeq
    if activeSheet == nil {
      activeSheet = target
    } else if activeSheet != target {
      activeSheet = nil
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.14) { [weak self] in
        guard let self = self, self.sheetPresentSeq == seq else { return }
        self.activeSheet = target
      }
    }
  }

  func daemonUrl(_ path: String, query: [(String, String?)] = []) -> URL? {
    var comps = URLComponents()
    comps.scheme = "http"
    comps.host = "127.0.0.1"
    comps.port = daemonPort
    comps.path = path.hasPrefix("/") ? path : "/\(path)"
    let items = query.compactMap { name, val -> URLQueryItem? in
      guard let val = val else { return nil }
      return URLQueryItem(name: name, value: val)
    }
    if !items.isEmpty {
      comps.queryItems = items
    }
    return comps.url
  }

  @Published var showMenuBarExtra: Bool = UserDefaults.standard.object(forKey: PrefKey.showMenuBarExtra) as? Bool ?? true
  @Published var menuBarDisplayMode: MenuBarDisplayMode = {
    if let raw = UserDefaults.standard.string(forKey: PrefKey.menuBarDisplayMode),
       let mode = MenuBarDisplayMode(rawValue: raw) {
      return mode
    }
    return .iconOnly
  }()
  @Published var menuBarIconStyle: MenuBarIconStyle = {
    if let raw = UserDefaults.standard.string(forKey: PrefKey.menuBarIconStyle),
       let style = MenuBarIconStyle(rawValue: raw) {
      return style
    }
    return .dualBar
  }()
  @Published var menuBarProvider: String = {
    let raw = UserDefaults.standard.string(forKey: PrefKey.menuBarProvider) ?? "auto"
    let allowed: Set<String> = ["auto", "codex", "claude", "cursor", "antigravity", "codebuddy", "devin", "opencode", "gemini-cli", "cline"]
    if allowed.contains(raw) || raw.hasPrefix("ext:") {
      return raw
    }
    return "auto"
  }()
  @Published var menuBarUsageScope: MenuBarUsageScope = {
    if let raw = UserDefaults.standard.string(forKey: PrefKey.menuBarUsageScope),
       let scope = MenuBarUsageScope(rawValue: raw) {
      return scope
    }
    return .all
  }()
  @Published var quotaDisplayMode: QuotaDisplayMode = {
    if let raw = UserDefaults.standard.string(forKey: PrefKey.quotaDisplayMode),
       let mode = QuotaDisplayMode(rawValue: raw) {
      return mode
    }
    return .remaining
  }()
  @Published var hideDockIcon: Bool = UserDefaults.standard.bool(forKey: PrefKey.hideDockIcon)
  @Published var showRecentWindowsInMenu: Bool = UserDefaults.standard.bool(forKey: PrefKey.showRecentWindowsInMenu)
  @Published var menuBarConfig: MenuBarCustomConfig = MeterViewModel.loadMenuBarConfig()
  @Published var alertsEnabled: Bool = UserDefaults.standard.object(forKey: PrefKey.alertsEnabled) as? Bool ?? true
  @Published var alertDeliveryError: String? = nil
  @Published var systemProxyActive: Bool = false
  @Published var launchAtLogin: Bool = MeterViewModel.detectAppAutostartEnabled()

  @Published var settingsPane: SettingsPane = .provider("antigravity")
  @Published var activeTab: MainTab = .control
  @Published var popoverSelection: String = "all" {
    didSet {
      if oldValue != popoverSelection {
        onStateUpdated?()
      }
    }
  }
  @Published var lastSyncedAt: Date? = nil
  @Published var todaySummary: UsageTotals? = nil
  @Published var usageDays: Int = 7
  @Published var usageToolFilter: String = "all"
  @Published var usageGroupMode: String = "model"
  @Published var usageData: UsageSummaryResponse? = nil
  @Published var heatmapDaily: [UsageDailyPoint] = []
  @Published var usageLoading: Bool = false

  // Daily Receipt (Day Card) state
  @Published var receiptData: ReceiptDataResponse? = nil
  @Published var receiptLoading: Bool = false
  @Published var receiptError: String? = nil
  @Published var receiptDate: String = MeterFormat.isoDayString(from: Date()) {
    didSet {
      guard !isUpdatingReceiptDateAutomatically else { return }
      isReceiptDateAutoToday = (receiptDate == Self.currentIsoDayString())
    }
  }
  @Published var receiptScope: String = "day"
  @Published var receiptGroupBy: String = "model"
  @Published var receiptCurrencyMode: String = UserDefaults.standard.string(forKey: PrefKey.receiptCurrencyMode) ?? "both"
  @Published var receiptMetricMode: String = UserDefaults.standard.string(forKey: PrefKey.receiptMetricMode) ?? "cost"
  @Published var receiptUsdToCny: Double = {
    let v = UserDefaults.standard.double(forKey: PrefKey.receiptUsdToCny)
    return v > 0 ? v : 7.0
  }()
  @Published var receiptTheme: String = UserDefaults.standard.string(forKey: PrefKey.receiptTheme) ?? "paper"
  @Published var receiptHideProjects: Bool = UserDefaults.standard.bool(forKey: PrefKey.receiptHideProjects)
  @Published var receiptPunchlineIndex: Int = 0

  // Model Fingerprint / Degradation Detection state
  @Published var fingerprintOverview: FingerprintOverviewResponse? = nil
  @Published var fingerprintLoading: Bool = false
  @Published var fingerprintRunningAction: String? = nil
  @Published var fingerprintRunningTarget: String? = nil
  @Published var fingerprintLastCompletedRunId: String? = nil

  @Published var recentTurns: [TurnSummary] = []
  @Published var recentTurnsFilterTool: String = "all"
  @Published var recentTurnsSearch: String = ""
  @Published var recentTurnsDateFilter: String? = nil
  @Published var recentTurnsLoading: Bool = false
  @Published var searchResults: [TurnSummary] = []
  @Published var searchNextCursor: String? = nil
  @Published var searchLoading: Bool = false
  var searchSeq: Int = 0
  var searchDebounceWork: DispatchWorkItem? = nil
  var recentTurnsByTool: [String: [TurnSummary]] = [:]

  @Published var apps: [String: StatusAppEntry] = [:]
  @Published var vsixVersions: [String: String] = [:]
  @Published var externalProviders: [ExternalProviderMeta] = []
  @Published var resumingProviders: Set<String> = []
  var sessionResumes: [String: ProviderSessionResume] = [:]
  var nextResumeAttempt: [String: Date] = [:]
  @Published var providerOrder: [String] = UserDefaults.standard.stringArray(forKey: PrefKey.providerOrder) ?? ProviderOrder.defaultBuiltIn
  @Published var providersDir: String = (NSHomeDirectory() as NSString).appendingPathComponent(".local/share/ai-turn-meter/providers")
  @Published var pluginImportBusy: Bool = false

  @Published var busy: Bool = false
  @Published var inlineReconnectFeedback: String? = nil
  @Published var statusBanner: String? = nil
  @Published var bannerIsError: Bool = false
  @Published var showUninstallAlert: Bool = false
  @Published var sshHost: String = ""
  @Published var sshPreview: String = ""
  @Published var sshOneLiner: String = ""
  @Published var sshApplyStatus: String? = nil
  @Published var sshApplyIsError: Bool = false
  @Published var sshApplying: Bool = false
  @Published var knownSshHosts: [String] = []

  @Published var updateChecking: Bool = false
  @Published var updateDownloading: Bool = false
  @Published var updateDownloadProgress: Double? = nil
  @Published var updateStage: UpdateStage = .idle
  @Published var updateErrorDetail: String? = nil
  @Published var updateDownloadedBytes: Int64 = 0
  @Published var updateTotalBytes: Int64 = 0
  @Published var updateSpeedBytesPerSec: Double? = nil
  @Published var availableUpdate: UpdateReleaseInfo? = nil
  @Published var updateStatusText: String = ""

  var onStateUpdated: (() -> Void)?
  var onPreferencesChanged: (() -> Void)?

  var pollTimer: Timer?
  let sseClient = DaemonSSEClient()
  let alertManager = QuotaAlertManager()
  var sseConnected: Bool = false
  var sseTurnRefreshWorkItem: DispatchWorkItem?
  var didBootstrap = false
  var doctorBootstrapInFlight = false
  var didTryRestoreWebCookie = false
  var didTryRestoreClaudeWebCookie = false
  var hasStarted = false
  var lastUsageRefreshAt: Date = .distantPast
  var isReceiptDateAutoToday: Bool = true
  var isUpdatingReceiptDateAutomatically: Bool = false
  var sseStateSeq: UInt64 = 0
  var isRefreshingSystemProxy: Bool = false
  var lastProxyCheckAt: Date = .distantPast
  var lastAppsStatusRefreshAt: Date = .distantPast
  static let sseDecodeQueue = DispatchQueue(label: "ai.turn.meter.sse.decode", qos: .userInitiated)
  static let proxyCheckQueue = DispatchQueue(label: "ai.turn.meter.proxy.check", qos: .utility)
  static let posixLocale = Locale(identifier: "en_US_POSIX")
  var appsStatusSeq: UInt64 = 0
  var stateLightSeq: UInt64 = 0
  var usageFetchSeq: UInt64 = 0
  var sheetPresentSeq: UInt64 = 0
  struct PendingConfigPost {
    let jsonData: Data
    let quietBanner: Bool
    let bannerText: String
    let onSuccess: (() -> Void)?
  }
  var configPostQueue: [PendingConfigPost] = []
  var configPostInFlight: Bool = false
  var usageInFlightIsForce: Bool = false
  var usageLastStartedAt: Date = .distantPast
  var usageLastFilter: String = "all"
  var usageLastDays: Int = 7
  var turnsFetchSeq: UInt64 = 0
  var receiptFetchSeq: UInt64 = 0
  var fingerprintSeq: UInt64 = 0
  var sshSnippetSeq: UInt64 = 0
  var activeUpdateDownloader: UpdateDownloader? = nil

  static func loadMenuBarConfig() -> MenuBarCustomConfig {
    let defaults = UserDefaults.standard
    if let data = defaults.data(forKey: PrefKey.menuBarCustomConfig),
       var decoded = try? JSONDecoder().decode(MenuBarCustomConfig.self, from: data) {
      decoded.normalize()
      return decoded
    }
    let legacyDisplay: MenuBarDisplayMode = {
      if let raw = defaults.string(forKey: PrefKey.menuBarDisplayMode),
         let mode = MenuBarDisplayMode(rawValue: raw) {
        return mode
      }
      return .iconOnly
    }()
    let legacyProvider = defaults.string(forKey: PrefKey.menuBarProvider) ?? "auto"
    let legacyRecent = defaults.bool(forKey: PrefKey.showRecentWindowsInMenu)
    return MenuBarCustomConfig.migrated(
      displayMode: legacyDisplay,
      provider: legacyProvider,
      showRecentWindows: legacyRecent
    )
  }

  var heatmapFetchedAt: Date = .distantPast
  var heatmapLoading = false

  init() {
    if hideDockIcon && !showMenuBarExtra {
      showMenuBarExtra = true
      UserDefaults.standard.set(true, forKey: PrefKey.showMenuBarExtra)
    }
    showRecentWindowsInMenu = menuBarConfig.popoverSections.showRecentWindows
    menuBarProvider = menuBarConfig.selectedProviders.first ?? "auto"
    alertManager.privacyMode = privacyMode
  }


  func openSettingsPane(_ pane: SettingsPane) {
    settingsPane = pane
    switch pane {
    case .usage:
      activeTab = .usage
    case .turns:
      activeTab = .turns
    default:
      activeTab = .control
    }
    if pane == .general {
      alertManager.refreshPermissionStatus()
    }
  }

  func ensureStarted() {
    if !hasStarted {
      start()
    }
  }

  func start() {
    guard !hasStarted else { return }
    hasStarted = true
    refreshSystemProxyStatus()
    alertManager.onDeliveryErrorChanged = { [weak self] err in
      self?.alertDeliveryError = err
    }
    alertManager.enabled = alertsEnabled
    if alertsEnabled {
      alertManager.requestPermissionIfNeeded()
    }
    DispatchQueue.global(qos: .utility).async { [weak self] in
      let hosts = MeterRuntime.readSshConfigHosts()
      DispatchQueue.main.async { [weak self] in
        self?.knownSshHosts = hosts
      }
    }
    configureSSE()
    sseClient.start(port: daemonPort)
    refreshSystemProxyStatus()
    refreshDoctorAndBootstrap()
    fetchUsageSummary(silent: true)
    pollTimer?.invalidate()
    let timer = Timer.scheduledTimer(withTimeInterval: 10.0, repeats: true) { [weak self] _ in
      Task { @MainActor [weak self] in
        self?.pollTick()
      }
    }
    timer.tolerance = 2.0
    pollTimer = timer
  }

  func stopPolling() {
    pollTimer?.invalidate()
    pollTimer = nil
    sseTurnRefreshWorkItem?.cancel()
    sseTurnRefreshWorkItem = nil
    activeUpdateDownloader?.cancel()
    activeUpdateDownloader = nil
    sseClient.stop()
    sseConnected = false
    hasStarted = false
  }

  func configureSSE() {
    sseClient.onConnected = { [weak self] in
      self?.sseConnected = true
    }
    sseClient.onDisconnected = { [weak self] in
      guard let self = self else { return }
      self.sseConnected = false
      DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) { [weak self] in
        guard let self = self, !self.busy, !self.sseConnected else { return }
        self.fetchDaemonStateLight()
      }
    }
    sseClient.onEvent = { [weak self] ev in
      guard let self = self else { return }
      if ev.event == "state",
         let data = ev.data.data(using: .utf8) {
        self.sseStateSeq &+= 1
        let seq = self.sseStateSeq
        Self.sseDecodeQueue.async { [weak self] in
          let parsed = try? JSONDecoder().decode(DaemonStateResponse.self, from: data)
          DispatchQueue.main.async { [weak self] in
            guard let self = self, self.sseStateSeq == seq, let parsed = parsed else { return }
            self.daemonOnline = true
            self.applyDaemonState(parsed)
            self.onStateUpdated?()
          }
        }
      } else if ev.event == "turn" {
        self.daemonOnline = true
        self.scheduleSseTurnRefresh()
      }
    }
  }

  var hasVisibleAppWindow: Bool {
    NSApp.windows.contains { win in
      guard win.isVisible, !win.isMiniaturized, win.alphaValue > 0.01 else { return false }
      let className = NSStringFromClass(type(of: win))
      if className.contains("Popover") {
        return true
      }
      if win is NSPanel || className.contains("StatusBar") || win.level == .statusBar {
        return false
      }
      if className.contains("ToolTip") {
        return false
      }
      return true
    }
  }

  func scheduleSseTurnRefresh() {
    sseTurnRefreshWorkItem?.cancel()
    let item = DispatchWorkItem { [weak self] in
      MainActor.assumeIsolated {
        guard let self = self else { return }
        let hasVisibleWindow = self.hasVisibleAppWindow
        if (hasVisibleWindow || self.showMenuBarExtra),
           Date().timeIntervalSince(self.usageLastStartedAt) >= 0.6 {
          self.fetchUsageSummary(silent: true)
        }
        if self.activeTab == .turns && hasVisibleWindow {
          self.fetchRecentTurns(silent: true)
        }
        if self.settingsPane == .usage && self.usageGroupMode == "daily" && hasVisibleWindow {
          _ = self.syncReceiptDateForCurrentDayIfNeeded()
          if self.receiptDate == Self.currentIsoDayString() {
            self.fetchReceipt(silent: true)
          }
        }
      }
    }
    sseTurnRefreshWorkItem = item
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.35, execute: item)
  }

  func pollTick() {
    guard !busy else { return }
    let hasVisible = hasVisibleAppWindow
    let proxyInterval: TimeInterval = hasVisible ? 30 : 120
    if Date().timeIntervalSince(lastProxyCheckAt) >= proxyInterval {
      refreshSystemProxyStatus()
    }
    let receiptRolledOver = syncReceiptDateForCurrentDayIfNeeded()
    if receiptRolledOver {
      fetchReceipt(silent: true)
    }
    if hasVisible {
      let appsInterval: TimeInterval = (sseConnected && (settingsPane == .usage || settingsPane == .turns || settingsPane == .about || settingsPane == .fingerprint)) ? 20 : 10
      if Date().timeIntervalSince(lastAppsStatusRefreshAt) >= appsInterval {
        fetchAppsStatusHttp()
      }
      if Date().timeIntervalSince(lastUsageRefreshAt) >= 30 || receiptRolledOver {
        fetchUsageSummary(silent: true)
      }
      if activeTab == .turns && !sseConnected {
        fetchRecentTurns(silent: true)
      }
    } else if showMenuBarExtra {
      if !sseConnected {
        fetchDaemonStateLight()
      }
      let usageFallbackInterval: TimeInterval = sseConnected ? 60 : 45
      if Date().timeIntervalSince(lastUsageRefreshAt) >= usageFallbackInterval || receiptRolledOver {
        fetchUsageSummary(silent: true)
      }
    }
  }

  func toolAccentColor(for key: String) -> Color {
    if let meta = externalProviderMeta(for: key), let c = WickPalette.color(hex: meta.accentColor) {
      return c
    }
    if let hex = usageData?.cards?[key]?.accentColor, let c = WickPalette.color(hex: hex) {
      return c
    }
    switch key {
    case "antigravity": return Color(red: 0.15, green: 0.45, blue: 0.96)
    case "codex": return Color(red: 0.06, green: 0.72, blue: 0.50)
    case "claude": return Color(red: 0.85, green: 0.47, blue: 0.34)
    case "cursor": return Color(red: 0.96, green: 0.52, blue: 0.14)
    case "codebuddy": return Color(red: 0.56, green: 0.36, blue: 0.96)
    case "opencode": return Color(red: 0.18, green: 0.68, blue: 0.88)
    case "gemini-cli": return Color(red: 0.25, green: 0.52, blue: 0.96)
    case "cline": return Color(red: 0.16, green: 0.62, blue: 0.54)
    default: return Color(red: 0.05, green: 0.38, blue: 0.92)
    }
  }

  func toolShortTitle(for key: String) -> String {
    if let meta = externalProviderMeta(for: key) { return meta.shortName }
    if let short = usageData?.cards?[key]?.providerShortName, !short.isEmpty { return short }
    switch key {
    case "all": return "概览"
    case "antigravity": return "Antigravity"
    case "codex": return "Codex"
    case "claude": return "Claude"
    case "cursor": return "Cursor"
    case "codebuddy": return "CodeBuddy"
    case "devin": return "Devin"
    case "opencode": return "OpenCode"
    case "gemini-cli": return "Gemini CLI"
    case "cline": return "Cline / Roo"
    default: return key.hasPrefix("ext:") ? String(key.dropFirst(4)) : key
    }
  }

  func relativeUpdateLabel() -> String {
    guard let d = lastSyncedAt else { return "同步中…" }
    let sec = Int(Date().timeIntervalSince(d))
    if sec < 15 { return "刚刚更新" }
    if sec < 60 { return "\(sec) 秒前更新" }
    return "\(sec / 60) 分钟前更新"
  }

  func displayTitle(for key: String) -> String {
    if let meta = externalProviderMeta(for: key) { return meta.name }
    if let name = usageData?.cards?[key]?.providerName, !name.isEmpty { return name }
    switch key {
    case "antigravity": return "Antigravity"
    case "codex": return "Codex Desktop"
    case "claude": return "Claude Desktop"
    case "cursor": return "Cursor"
    case "codebuddy": return "CodeBuddy CN"
    case "devin": return "Devin"
    case "opencode": return "OpenCode"
    case "gemini-cli": return "Gemini CLI"
    case "cline": return "Cline / Roo"
    default: return key.hasPrefix("ext:") ? String(key.dropFirst(4)) : key
    }
  }

  func appSubtitle(for key: String) -> String {
    guard let entry = apps[key], (entry.installed || entry.latestTurn != nil) else { return "未安装" }
    if !masterEnabled { return "全局已暂停显示" }
    if !isToolEnabled(key) { return "已关闭此软件显示" }

    if let turn = entry.latestTurn, let inline = turn.inlineText {
      let modelStr = (turn.model != nil && turn.model != "unknown") ? "\(turn.model!) · " : ""
      return "\(modelStr)\(inline)"
    }
    if !entry.installed {
      return "CLI 已就绪，等待新对话记录"
    }
    if key == "cursor" || key == "codebuddy" {
      return entry.cdpPort != nil ? "已开启状态栏与消息旁胶囊，等待首轮对话" : "已在右下角状态栏就绪，等待首轮对话"
    }
    if key == "claude" {
      if !claudeQuotaEnabled {
        return (entry.running ?? false) ? "正在运行（纯本地离线 · 仅统计本地日志）" : "已安装（纯本地离线 · 仅统计本地日志）"
      }
      return (entry.running ?? false) ? "正在运行（官方客户端禁用 CDP，直接同步额度与本地日志）" : "已安装（无需开启调试口）"
    }
    return "等待新对话记录"
  }

  func fetchAppsStatusHttp(forceRefresh: Bool = false) {
    guard !busy else { return }
    lastAppsStatusRefreshAt = Date()
    let query: [(String, String?)] = forceRefresh ? [("refresh", "1")] : []
    guard let url = daemonUrl("/v1/apps", query: query) else { return }
    appsStatusSeq &+= 1
    let seq = appsStatusSeq
    let req = DaemonAuth.authorizedRequest(url: url, method: "GET", timeout: 4)

    DaemonAuth.localSession.dataTask(with: req) { [weak self] data, resp, err in
      let http = resp as? HTTPURLResponse
      let parsed: StatusResponse? = (err == nil && http?.statusCode == 200 && data != nil)
        ? (try? JSONDecoder().decode(StatusResponse.self, from: data!))
        : nil
      DispatchQueue.main.async { [weak self] in
        guard let self = self, self.appsStatusSeq == seq else { return }
        if err != nil {
          if !self.sseConnected {
            self.daemonOnline = false
          }
          self.onStateUpdated?()
          return
        }
        guard let parsed = parsed else { return }
        self.applyStatus(parsed)
      }
    }.resume()
  }

  func fetchDaemonStateLight() {
    refreshSystemProxyStatus()
    guard let url = daemonUrl("/v1/state", query: [("limit", "30")]) else { return }
    stateLightSeq &+= 1
    let seq = stateLightSeq
    let req = DaemonAuth.authorizedRequest(url: url, method: "GET", timeout: 2)

    DaemonAuth.localSession.dataTask(with: req) { [weak self] data, resp, err in
      let http = resp as? HTTPURLResponse
      let parsed: DaemonStateResponse? = (err == nil && http?.statusCode == 200 && data != nil)
        ? (try? JSONDecoder().decode(DaemonStateResponse.self, from: data!))
        : nil
      DispatchQueue.main.async { [weak self] in
        guard let self = self, self.stateLightSeq == seq else { return }
        if err != nil {
          if !self.sseConnected {
            self.daemonOnline = false
          }
          self.onStateUpdated?()
          return
        }
        guard let parsed = parsed else { return }
        self.daemonOnline = true
        self.applyDaemonState(parsed)
        self.onStateUpdated?()
      }
    }.resume()
  }

  func updateRecentTurnsCache(_ recent: [TurnSummary]?) {
    guard let recent = recent else { return }
    var grouped: [String: [TurnSummary]] = [:]
    for t in recent {
      guard let tool = t.tool else { continue }
      var arr = grouped[tool] ?? []
      if arr.count < 3 {
        arr.append(t)
        grouped[tool] = arr
      }
    }
    self.recentTurnsByTool = grouped
  }

  func applyDaemonConfig(_ cfg: MeterConfigPayload) {
    if self.masterEnabled != cfg.enabled { self.masterEnabled = cfg.enabled }
    for (k, v) in cfg.tools {
      if self.toolToggles[k] != v { self.toolToggles[k] = v }
    }
    if self.popoverSelection != "all" && !self.isToolEnabled(self.popoverSelection) {
      self.popoverSelection = "all"
    }
    if let ie = cfg.inlineEnabled, self.inlineMasterEnabled != ie { self.inlineMasterEnabled = ie }
    if let it = cfg.inlineTools {
      for (k, v) in it {
        if self.inlineToolToggles[k] != v { self.inlineToolToggles[k] = v }
      }
    }
    if let hasCookie = cfg.hasCursorCookie {
      if self.hasCursorCookie != hasCookie { self.hasCursorCookie = hasCookie }
      if !hasCookie && !didTryRestoreWebCookie && !busy && !runtime.runningFromDmg {
        didTryRestoreWebCookie = true
        restoreCursorWebCookieIfPresent()
      }
    }
    let nextClaudeQuota = cfg.claudeQuotaEnabled ?? false
    if self.claudeQuotaEnabled != nextClaudeQuota { self.claudeQuotaEnabled = nextClaudeQuota }
    let nextDailyBudget = cfg.costBudgetDailyUsd ?? 0
    if self.costBudgetDailyUsd != nextDailyBudget { self.costBudgetDailyUsd = nextDailyBudget }
    let nextWeeklyBudget = cfg.costBudgetWeeklyUsd ?? 0
    if self.costBudgetWeeklyUsd != nextWeeklyBudget { self.costBudgetWeeklyUsd = nextWeeklyBudget }
    let nextMonthlyBudget = cfg.costBudgetMonthlyUsd ?? 0
    if self.costBudgetMonthlyUsd != nextMonthlyBudget { self.costBudgetMonthlyUsd = nextMonthlyBudget }
    if let alerts = cfg.alerts, self.alertConfig != alerts { self.alertConfig = alerts }
    if let hasWh = cfg.hasWebhookUrl, self.hasWebhookUrl != hasWh { self.hasWebhookUrl = hasWh }
    if let hasWhSec = cfg.hasWebhookSecret, self.hasWebhookSecret != hasWhSec { self.hasWebhookSecret = hasWhSec }
    if let tb = cfg.toolBudgets, self.toolBudgetsConfig != tb { self.toolBudgetsConfig = tb }
    if let fees = cfg.planFeesUsd, self.planFeesUsd != fees { self.planFeesUsd = fees }
    if let uk = cfg.useKeychain, self.useKeychain != uk { self.useKeychain = uk }
    if let storage = cfg.secretStorage, self.secretStorage != storage { self.secretStorage = storage }
    if let profiles = cfg.accountProfiles, self.accountProfiles != profiles { self.accountProfiles = profiles }
    let nextRefreshSecs = cfg.quotaRefreshSecs ?? 0
    if self.quotaRefreshSecs != nextRefreshSecs { self.quotaRefreshSecs = nextRefreshSecs }
    if let hasClaude = cfg.hasClaudeCookie {
      if self.hasClaudeCookie != hasClaude { self.hasClaudeCookie = hasClaude }
      if self.claudeQuotaEnabled && !hasClaude && !didTryRestoreClaudeWebCookie && !busy && !runtime.runningFromDmg {
        didTryRestoreClaudeWebCookie = true
        restoreClaudeWebCookieIfPresent()
      }
    }
    let nextProxyUrl = cfg.claudeProxyUrl ?? ""
    if self.claudeProxyUrl != nextProxyUrl { self.claudeProxyUrl = nextProxyUrl }
    if self.effectiveClaudeProxyUrl != cfg.effectiveClaudeProxyUrl {
      self.effectiveClaudeProxyUrl = cfg.effectiveClaudeProxyUrl
    }
    let nextProxySource = cfg.claudeProxySource ?? "none"
    if self.claudeProxySource != nextProxySource { self.claudeProxySource = nextProxySource }
    self.daemonConfigLoadedCount &+= 1
    self.refreshSystemProxyStatus()
  }

  func applyDaemonState(_ parsed: DaemonStateResponse) {
    self.lastSyncedAt = Date()
    if let cfg = parsed.config {
      applyDaemonConfig(cfg)
    }
    if let today = parsed.todaySummary {
      let prevTurns = self.todaySummary?.turnCount ?? -1
      self.todaySummary = today
      if (today.turnCount != prevTurns || self.usageData == nil),
         !self.usageInFlightIsForce,
         Date().timeIntervalSince(self.usageLastStartedAt) >= 0.6 {
        self.fetchUsageSummary(silent: true)
      }
    }
    updateRecentTurnsCache(parsed.recent)
    if let byTool = parsed.byTool {
      var nextApps = self.apps
      for (k, maybeTurn) in byTool {
        if nextApps[k] != nil {
          nextApps[k]?.latestTurn = maybeTurn
        } else {
          nextApps[k] = StatusAppEntry(
            name: self.displayTitle(for: k),
            appPath: nil,
            installed: maybeTurn != nil,
            running: nil,
            cdpPort: nil,
            latestTurn: maybeTurn
          )
        }
      }
      self.apps = nextApps
    }
    self.evaluateAlerts()
  }

  func applyStatus(_ st: StatusResponse) {
    if bundleVersion == nil, let v = st.version { self.version = v }
    self.daemonOnline = st.online
    if self.daemonPort != st.port {
      self.daemonPort = st.port
      if self.hasStarted {
        self.sseClient.reconnect(port: st.port)
      }
    }
    self.apps = st.apps
    if let dir = st.providersDir, !dir.isEmpty {
      self.providersDir = dir
    }
    if let extList = st.externalProviders {
      self.applyExternalProviders(extList)
    } else if st.online {
      self.applyExternalProviders([])
    }
    if let inc = st.incidents {
      self.incidents = inc
    }
    self.lastSyncedAt = Date()
    if let cfg = st.config {
      applyDaemonConfig(cfg)
    }
    if let state = st.state {
      if let today = state.todaySummary {
        let prevTurns = self.todaySummary?.turnCount ?? -1
        self.todaySummary = today
        if (today.turnCount != prevTurns || self.usageData == nil),
           !self.usageInFlightIsForce,
           Date().timeIntervalSince(self.usageLastStartedAt) >= 0.6 {
          self.fetchUsageSummary(silent: true)
        }
      }
      updateRecentTurnsCache(state.recent)
    }
    self.evaluateAlerts()
    self.onStateUpdated?()
  }

  func applyDoctor(_ doc: DoctorResponse) {
    if bundleVersion == nil, let v = doc.version { self.version = v }
    self.daemonVersion = doc.daemon.version
    self.updateFeedUrl = doc.updateFeedUrl
    self.daemonOnline = doc.daemon.ok
    if self.daemonPort != doc.daemon.port {
      self.daemonPort = doc.daemon.port
      if self.hasStarted {
        self.sseClient.reconnect(port: doc.daemon.port)
      }
    }
    self.launchAgentExists = doc.launchAgent.plistExists
    self.launchAgentLoaded = doc.launchAgent.launchAgentLoaded
    var map: [String: String] = [:]
    for (k, v) in doc.apps {
      if let vv = v.vsixVersion { map[k] = vv }
    }
    self.vsixVersions = map
    self.onStateUpdated?()
  }

  func refreshDoctorAndBootstrap() {
    guard !busy, !doctorBootstrapInFlight else { return }
    let rt = runtime
    let shouldAutoBootstrap = !didBootstrap
    doctorBootstrapInFlight = true

    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
      let docRes = rt.runCli(["doctor", "--json"], timeoutSec: 12)
      let stRes = rt.runCli(["status", "--json"], timeoutSec: 6)

      let doc = docRes.stdout.data(using: .utf8).flatMap { try? JSONDecoder().decode(DoctorResponse.self, from: $0) }
      let st = stRes.stdout.data(using: .utf8).flatMap { try? JSONDecoder().decode(StatusResponse.self, from: $0) }

      DispatchQueue.main.async { [weak self] in
        guard let self = self else { return }
        self.doctorBootstrapInFlight = false
        if let doc = doc { self.applyDoctor(doc) }
        if let st = st { self.applyStatus(st) }

        if shouldAutoBootstrap, !rt.runningFromDmg, let doc = doc, !self.busy {
          self.didBootstrap = true
          let targetVersion = doc.version ?? self.version
          let isBundledApp = Bundle.main.bundlePath.hasSuffix(".app")
          let daemonVersionMismatch = doc.daemon.ok && doc.daemon.version != targetVersion
          let vsixNeedsUpgrade = (doc.vsixVersionMismatch == true)
          let needsAppUpgrade =
            (isBundledApp && doc.launchAgent.pointsToCurrentRoot == false) ||
            daemonVersionMismatch ||
            vsixNeedsUpgrade

          if !doc.launchAgent.plistExists {
            self.runAction(args: ["install"], successText: "已完成首次安装并开启") { [weak self] in
              self?.fetchUsageSummary(silent: true)
              self?.fetchReceipt(silent: true)
              if let p = self?.daemonPort { self?.sseClient.reconnect(port: p) }
            }
          } else if needsAppUpgrade {
            self.runAction(args: ["install"], successText: "已自动更新到 v\(targetVersion)") { [weak self] in
              self?.fetchUsageSummary(silent: true)
              self?.fetchReceipt(silent: true)
              if let p = self?.daemonPort { self?.sseClient.reconnect(port: p) }
            }
          } else if !doc.daemon.ok && self.masterEnabled {
            self.runAction(args: ["start-daemon"], successText: "已开启后台统计") { [weak self] in
              self?.fetchUsageSummary(silent: true)
              self?.fetchReceipt(silent: true)
              if let p = self?.daemonPort { self?.sseClient.reconnect(port: p) }
            }
          }
        }
      }
    }
  }

  func postConfig(
    _ bodyObj: [String: Any],
    quietBanner: Bool,
    bannerText: String = "",
    onSuccess: (() -> Void)? = nil
  ) {
    guard let jsonData = try? JSONSerialization.data(withJSONObject: bodyObj) else {
      return
    }
    configPostQueue.append(PendingConfigPost(
      jsonData: jsonData,
      quietBanner: quietBanner,
      bannerText: bannerText,
      onSuccess: onSuccess
    ))
    drainConfigPostQueue()
  }

  func drainConfigPostQueue() {
    guard !configPostInFlight, !configPostQueue.isEmpty, let url = daemonUrl("/v1/config") else {
      return
    }
    let item = configPostQueue.removeFirst()
    configPostInFlight = true
    var req = DaemonAuth.authorizedRequest(url: url, method: "POST", timeout: 4)
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.httpBody = item.jsonData

    DaemonAuth.localSession.dataTask(with: req) { [weak self] data, resp, err in
      DispatchQueue.main.async { [weak self] in
        guard let self = self else { return }
        self.configPostInFlight = false
        let hasMore = !self.configPostQueue.isEmpty
        if let err = err {
          if !item.quietBanner {
            self.bannerIsError = true
            self.statusBanner = "设置同步失败：\(err.localizedDescription)"
          }
          if !hasMore {
            self.fetchDaemonStateLight()
          }
          self.drainConfigPostQueue()
          return
        }
        struct CfgErrRes: Decodable { let ok: Bool?; let error: String? }
        let parsed = data.flatMap { try? JSONDecoder().decode(CfgErrRes.self, from: $0) }
        if let http = resp as? HTTPURLResponse, http.statusCode == 200, parsed?.ok != false {
          if !item.quietBanner && !item.bannerText.isEmpty {
            self.bannerIsError = false
            self.statusBanner = item.bannerText
          }
          if !hasMore {
            self.fetchAppsStatusHttp()
            self.fetchUsageSummary(silent: true)
            self.onStateUpdated?()
          }
          item.onSuccess?()
        } else {
          let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
          if !item.quietBanner {
            self.bannerIsError = true
            self.statusBanner = parsed?.error ?? "设置同步失败（HTTP \(code)）"
          }
          if !hasMore {
            self.fetchDaemonStateLight()
          }
        }
        self.drainConfigPostQueue()
      }
    }.resume()
  }

  nonisolated static func waitForDaemonHealth(port: Int, maxWaitSec: TimeInterval = 4.0) {
    guard let url = URL(string: "http://127.0.0.1:\(port)/health") else { return }
    let deadline = Date().addingTimeInterval(maxWaitSec)
    while Date() < deadline {
      let sem = DispatchSemaphore(value: 0)
      var healthy = false
      var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 0.6)
      req.httpMethod = "GET"
      DaemonAuth.localSession.dataTask(with: req) { _, resp, _ in
        if let http = resp as? HTTPURLResponse, http.statusCode == 200 {
          healthy = true
        }
        sem.signal()
      }.resume()
      _ = sem.wait(timeout: .now() + 0.7)
      if healthy { return }
      Thread.sleep(forTimeInterval: 0.2)
    }
  }

  deinit {
    pollTimer?.invalidate()
  }
}
