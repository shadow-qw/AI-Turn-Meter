import AITurnMeterCore
import AppKit
import SwiftUI
import UniformTypeIdentifiers
import WebKit

extension MeterViewModel {
  func isExternalProvider(_ key: String) -> Bool {
    key.hasPrefix("ext:")
  }

  func showsPopoverTab(for key: String) -> Bool {
    menuBarConfig.popoverSections.showsPopoverTab(for: key, isExternal: isExternalProvider(key))
  }

  func setShowsPopoverTab(_ show: Bool, for key: String) {
    let external = isExternalProvider(key)
    updateMenuBarConfig { cfg in
      cfg.popoverSections.setShowsPopoverTab(show, for: key, isExternal: external)
    }
    if !show && popoverSelection == key {
      popoverSelection = "all"
    }
  }

  var externalProviderKeys: [String] {
    externalProviders.map(\.key)
  }

  var orderedAllProviderKeys: [String] {
    ProviderOrder.resolve(
      saved: providerOrder,
      available: ProviderOrder.defaultBuiltIn + externalProviderKeys
    )
  }

  var orderedKeys: [String] {
    orderedAllProviderKeys.filter { !isExternalProvider($0) }
  }

  var allQuotaProviderKeys: [String] {
    orderedAllProviderKeys
  }

  func moveProvider(from sourceKey: String, to targetKey: String) {
    let current = orderedAllProviderKeys
    let updated = ProviderOrder.move(order: current, from: sourceKey, to: targetKey)
    guard updated != current else { return }
    providerOrder = updated
    UserDefaults.standard.set(updated, forKey: PrefKey.providerOrder)
    onPreferencesChanged?()
    onStateUpdated?()
  }

  func externalProviderMeta(for key: String) -> ExternalProviderMeta? {
    externalProviders.first(where: { $0.key == key })
  }

  func toolIconSymbol(for key: String) -> String? {
    if let meta = externalProviderMeta(for: key), let icon = meta.icon, !icon.isEmpty {
      return icon
    }
    if let icon = usageData?.cards?[key]?.providerIcon, !icon.isEmpty {
      return icon
    }
    return nil
  }

  func openProvidersFolder() {
    let dir = providersDir.isEmpty
      ? (NSHomeDirectory() as NSString).appendingPathComponent(".local/share/ai-turn-meter/providers")
      : providersDir
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    NSWorkspace.shared.open(URL(fileURLWithPath: dir))
  }

  static let samplePluginTemplate: String = #"""
export default {
  id: 'my-gateway',
  name: 'Custom Token Gateway',
  shortName: 'Gateway',
  icon: 'building.2',
  accentColor: '#1677FF',
  currency: 'CNY',
  detailUrl: 'https://gateway.example.com/dashboard',
  async fetch({ nowMs, helpers }) {
    // Replace with your endpoint & auth logic
    const used = 120.5;
    const limit = 1000;
    return {
      account: 'demo-user',
      planTitle: 'Monthly Plan',
      quotaWindows: [
        {
          id: 'monthly',
          title: '本月额度',
          used,
          limit,
          resetAtMs: nowMs + 15 * 86400 * 1000,
          windowSeconds: 30 * 86400,
        },
      ],
      metrics: {
        todayCost: 12.8,
        periodLabel: '本月',
        periodCost: used,
        periodLimit: limit,
      },
      daily: [],
      breakdowns: [],
    };
  },
};
"""#

  func copySamplePluginTemplate() {
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(Self.samplePluginTemplate, forType: .string)
    bannerIsError = false
    statusBanner = "已复制外部插件示例模板到剪贴板"
  }

  func pickAndImportPluginFiles(targetFileName: String? = nil) {
    let panel = NSOpenPanel()
    panel.title = targetFileName == nil ? "选择外部数据源插件 (.mjs)" : "选择用于替换 \(targetFileName!) 的插件文件 (.mjs)"
    panel.message = "导入的插件会保存在本机用户目录，升级软件不会被覆盖"
    panel.prompt = "导入"
    panel.canChooseFiles = true
    panel.canChooseDirectories = false
    panel.allowsMultipleSelection = targetFileName == nil
    if let mjsType = UTType(filenameExtension: "mjs") {
      panel.allowedContentTypes = [mjsType]
    }
    guard !pluginImportBusy else {
      bannerIsError = true
      statusBanner = "正在导入其他插件，请稍候"
      return
    }
    guard panel.runModal() == .OK, !panel.urls.isEmpty else { return }
    if let overrideName = targetFileName, let first = panel.urls.first {
      importPluginFileURL(first, overrideFileName: overrideName, navigateToImported: false)
    } else {
      importPluginFileURLs(panel.urls)
    }
  }

  func importPluginFileURLs(_ urls: [URL]) {
    guard !pluginImportBusy else {
      bannerIsError = true
      statusBanner = "正在导入其他插件，请稍候"
      return
    }
    let mjsUrls = urls.filter { $0.pathExtension.lowercased() == "mjs" }
    guard !mjsUrls.isEmpty else {
      bannerIsError = true
      statusBanner = "仅支持导入 .mjs 格式的外部数据源插件"
      return
    }
    if mjsUrls.count == 1 {
      importPluginFileURL(mjsUrls[0], overrideFileName: nil, navigateToImported: true, clearBusyOnFinish: true)
      return
    }
    pluginImportBusy = true
    importNextPluginURL(remaining: mjsUrls, successCount: 0, lastError: nil)
  }

  func importNextPluginURL(remaining: [URL], successCount: Int, lastError: String?) {
    guard !remaining.isEmpty else {
      pluginImportBusy = false
      if let err = lastError, successCount == 0 {
        bannerIsError = true
        statusBanner = err
      } else if let err = lastError {
        bannerIsError = true
        statusBanner = "已导入 \(successCount) 个插件，部分失败：\(err)"
      } else {
        bannerIsError = false
        statusBanner = "已成功导入 \(successCount) 个外部插件"
      }
      return
    }
    var rest = remaining
    let url = rest.removeFirst()
    importPluginFileURL(
      url,
      overrideFileName: nil,
      navigateToImported: rest.isEmpty && successCount == 0,
      clearBusyOnFinish: false
    ) { [weak self] ok, err in
      guard let self = self else { return }
      let nextSuccess = ok ? successCount + 1 : successCount
      let nextErr = (!ok ? err : nil) ?? lastError
      self.importNextPluginURL(remaining: rest, successCount: nextSuccess, lastError: nextErr)
    }
  }

  func importPluginFileURL(
    _ fileUrl: URL,
    overrideFileName: String?,
    navigateToImported: Bool,
    clearBusyOnFinish: Bool = true,
    completion: ((Bool, String?) -> Void)? = nil
  ) {
    guard let content = try? String(contentsOf: fileUrl, encoding: .utf8) else {
      let msg = "无法读取文件：\(fileUrl.lastPathComponent)"
      bannerIsError = true
      statusBanner = msg
      if clearBusyOnFinish { pluginImportBusy = false }
      completion?(false, msg)
      return
    }
    let fileName = overrideFileName ?? fileUrl.lastPathComponent
    performImportPlugin(
      fileName: fileName,
      content: content,
      navigateToImported: navigateToImported,
      clearBusyOnFinish: clearBusyOnFinish,
      completion: completion
    )
  }

  func importPlugin(
    fileName: String,
    content: String,
    navigateToImported: Bool = true,
    completion: ((Bool, String?) -> Void)? = nil
  ) {
    guard !pluginImportBusy else {
      completion?(false, "正在导入其他插件，请稍候")
      return
    }
    performImportPlugin(
      fileName: fileName,
      content: content,
      navigateToImported: navigateToImported,
      clearBusyOnFinish: true,
      completion: completion
    )
  }

  func performImportPlugin(
    fileName: String,
    content: String,
    navigateToImported: Bool,
    clearBusyOnFinish: Bool,
    completion: ((Bool, String?) -> Void)?
  ) {
    guard let url = daemonUrl("/v1/providers/import"),
          let jsonData = try? JSONSerialization.data(withJSONObject: [
            "fileName": fileName,
            "content": content,
          ]) else {
      if clearBusyOnFinish { pluginImportBusy = false }
      completion?(false, "无法构建导入请求")
      return
    }
    pluginImportBusy = true
    bannerIsError = false
    statusBanner = "正在校验并导入插件 \(fileName)…"

    var req = DaemonAuth.authorizedRequest(url: url, method: "POST", timeout: 25)
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.httpBody = jsonData

    DaemonAuth.localSession.dataTask(with: req) { [weak self] data, resp, err in
      DispatchQueue.main.async { [weak self] in
        guard let self = self else { return }
        if clearBusyOnFinish {
          self.pluginImportBusy = false
        }
        if let err = err {
          let msg = "导入失败：\(err.localizedDescription)"
          self.bannerIsError = true
          self.statusBanner = msg
          completion?(false, msg)
          return
        }
        guard let http = resp as? HTTPURLResponse else {
          let msg = "后台服务无响应"
          self.bannerIsError = true
          self.statusBanner = msg
          completion?(false, msg)
          return
        }
        if http.statusCode == 404 {
          let msg = "当前后台守护进程版本过旧，请先在「通用 → 同步扩展与后台配置」点击重新同步"
          self.bannerIsError = true
          self.statusBanner = msg
          completion?(false, msg)
          return
        }
        struct ImportRes: Decodable {
          let ok: Bool?
          let error: String?
          let imported: ExternalProviderMeta?
          let providersDir: String?
          let providers: [ExternalProviderMeta]?
        }
        let parsed = data.flatMap { try? JSONDecoder().decode(ImportRes.self, from: $0) }
        if http.statusCode == 200, parsed?.ok == true {
          if let dir = parsed?.providersDir, !dir.isEmpty { self.providersDir = dir }
          if let list = parsed?.providers { self.applyExternalProviders(list) }
          let importedName = parsed?.imported?.name ?? fileName
          self.bannerIsError = false
          self.statusBanner = "已导入外部插件：\(importedName)"
          self.appsStatusSeq &+= 1
          self.usageFetchSeq &+= 1
          self.fetchAppsStatusHttp(forceRefresh: true)
          self.fetchUsageSummary(silent: false, forceRefresh: true)
          if navigateToImported, let key = parsed?.imported?.key {
            self.openSettingsPane(.provider(key))
          }
          completion?(true, nil)
        } else {
          let msg = parsed?.error ?? "插件校验失败（HTTP \(http.statusCode)）"
          self.bannerIsError = true
          self.statusBanner = msg
          completion?(false, msg)
        }
      }
    }.resume()
  }

  func removeExternalPlugin(_ meta: ExternalProviderMeta) {
    cancelSessionResume(meta.key)
    var query: [(String, String?)] = [("key", meta.key)]
    if let fileName = meta.fileName, !fileName.isEmpty {
      query.append(("fileName", fileName))
    }
    guard let url = daemonUrl("/v1/providers", query: query) else { return }
    let req = DaemonAuth.authorizedRequest(url: url, method: "DELETE", timeout: 10)
    DaemonAuth.localSession.dataTask(with: req) { [weak self] data, resp, err in
      DispatchQueue.main.async { [weak self] in
        guard let self = self else { return }
        if let err = err {
          self.bannerIsError = true
          self.statusBanner = "移除插件失败：\(err.localizedDescription)"
          return
        }
        struct RemoveRes: Decodable {
          let ok: Bool?
          let deleted: Bool?
          let error: String?
          let providers: [ExternalProviderMeta]?
        }
        let parsed = data.flatMap { try? JSONDecoder().decode(RemoveRes.self, from: $0) }
        guard let http = resp as? HTTPURLResponse, http.statusCode == 200, parsed?.ok == true else {
          self.bannerIsError = true
          self.statusBanner = parsed?.error ?? "移除插件失败"
          return
        }
        if parsed?.deleted == false {
          self.bannerIsError = true
          self.statusBanner = "移除插件失败（未找到插件文件：\(meta.fileName ?? meta.key)）"
          return
        }
        if let list = parsed?.providers {
          self.applyExternalProviders(list)
        } else {
          self.externalProviders.removeAll(where: { $0.key == meta.key })
        }
        if self.settingsPane == .provider(meta.key) {
          self.settingsPane = .plugins
        }
        if self.popoverSelection == meta.key {
          self.popoverSelection = "all"
        }
        if self.menuBarProvider == meta.key || self.menuBarConfig.selectedProviders.contains(meta.key) {
          self.updateMenuBarConfig { cfg in
            cfg.selectedProviders.removeAll { $0 == meta.key }
          }
        }
        self.bannerIsError = false
        self.statusBanner = "已移除外部插件：\(meta.name)"
        self.appsStatusSeq &+= 1
        self.usageFetchSeq &+= 1
        self.fetchAppsStatusHttp(forceRefresh: true)
        self.fetchUsageSummary(silent: true, forceRefresh: true)
      }
    }.resume()
  }

  func cancelSessionResume(_ key: String) {
    sessionResumes.removeValue(forKey: key)?.cancel()
    resumingProviders.remove(key)
  }

  func resumeExpiredSessions(_ summary: UsageSummaryResponse) {
    guard masterEnabled else { return }
    for provider in summary.externalProviders ?? [] {
      let key = provider.key
      guard summary.cards?[key]?.needsAuth == true else {
        if summary.cards?[key]?.needsAuth == false && provider.ok == true {
          nextResumeAttempt[key] = nil
        }
        continue
      }
      guard isToolEnabled(key), provider.enabled != false, provider.hasCredentials == true,
            let saved = provider.credentialsSavedAtMs,
            let auth = provider.auth, auth.resumeWebSession == true, auth.isWebCookie,
            let raw = auth.loginUrl, let dashboard = URL(string: raw), CookieUtils.isAllowedExternalUrl(dashboard),
            pluginLoginKey != key, sessionResumes[key] == nil,
            Date() >= nextResumeAttempt[key, default: .distantPast],
            let url = daemonUrl("/v1/providers/auth/resume") else { continue }

      nextResumeAttempt[key] = Date().addingTimeInterval(30 * 60)
      let resume = ProviderSessionResume(key: key, dashboard: dashboard)
      sessionResumes[key] = resume
      resumingProviders.insert(key)
      resume.start { [weak self, weak resume] cookies in
        guard let self, let resume, self.sessionResumes[key] === resume else { return }
        guard let cookies, let body = try? JSONSerialization.data(withJSONObject: [
          "key": key, "savedAtMs": saved, "credentials": ["cookies": cookies],
        ]) else {
          self.cancelSessionResume(key)
          return
        }
        var request = DaemonAuth.authorizedRequest(url: url, method: "POST", timeout: 20)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = body
        DaemonAuth.localSession.dataTask(with: request) { [weak self, weak resume] _, response, _ in
          DispatchQueue.main.async {
            guard let self, let resume, self.sessionResumes[key] === resume else { return }
            self.cancelSessionResume(key)
            if (response as? HTTPURLResponse)?.statusCode == 200 {
              self.fetchUsageSummary(silent: true, forceRefresh: true)
            }
          }
        }.resume()
      }
    }
  }

  func startPluginLogin(_ key: String) {
    guard let meta = externalProviderMeta(for: key), meta.auth?.supportsUiAuth == true else {
      bannerIsError = true
      statusBanner = "该插件未声明应用内授权方式"
      return
    }
    if meta.auth?.isWebCookie == true {
      cancelSessionResume(key)
    }
    pluginLoginKey = key
  }

  func savePluginCredentials(key: String, credentials: [String: Any]) {
    guard let url = daemonUrl("/v1/providers/auth"),
          let body = try? JSONSerialization.data(withJSONObject: ["key": key, "credentials": credentials]) else { return }
    bannerIsError = false
    statusBanner = "已获取登录凭证，正在同步额度…"
    var req = DaemonAuth.authorizedRequest(url: url, method: "POST", timeout: 25)
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.httpBody = body
    DaemonAuth.localSession.dataTask(with: req) { [weak self] data, resp, err in
      DispatchQueue.main.async { [weak self] in
        guard let self = self else { return }
        struct AuthRes: Decodable {
          let ok: Bool?
          let error: String?
          let provider: ExternalProviderMeta?
          let providers: [ExternalProviderMeta]?
        }
        let http = resp as? HTTPURLResponse
        let parsed = data.flatMap { try? JSONDecoder().decode(AuthRes.self, from: $0) }
        if err == nil, http?.statusCode == 200, parsed?.ok == true {
          if let list = parsed?.providers { self.applyExternalProviders(list) }
          if let prov = parsed?.provider, prov.ok == false {
            self.bannerIsError = true
            self.statusBanner = prov.error ?? "已保存登录凭证，但同步额度失败"
          } else {
            self.bannerIsError = false
            self.statusBanner = "登录授权成功"
          }
          self.appsStatusSeq &+= 1
          self.usageFetchSeq &+= 1
          self.fetchAppsStatusHttp(forceRefresh: true)
          self.fetchUsageSummary(silent: false, forceRefresh: true)
        } else {
          self.bannerIsError = true
          self.statusBanner = parsed?.error ?? err?.localizedDescription ?? "保存登录凭证失败"
        }
      }
    }.resume()
  }

  func clearPluginCredentials(_ key: String) {
    cancelSessionResume(key)
    guard let url = daemonUrl("/v1/providers/auth", query: [("key", key)]) else { return }
    let req = DaemonAuth.authorizedRequest(url: url, method: "DELETE", timeout: 25)
    DaemonAuth.localSession.dataTask(with: req) { [weak self] data, resp, err in
      DispatchQueue.main.async { [weak self] in
        guard let self = self else { return }
        if let err = err {
          self.bannerIsError = true
          self.statusBanner = "清除登录凭证失败：\(err.localizedDescription)"
          return
        }
        struct Res: Decodable {
          let ok: Bool?
          let error: String?
          let providers: [ExternalProviderMeta]?
        }
        let http = resp as? HTTPURLResponse
        let parsed = data.flatMap { try? JSONDecoder().decode(Res.self, from: $0) }
        guard http?.statusCode == 200, parsed?.ok == true else {
          self.bannerIsError = true
          self.statusBanner = parsed?.error ?? "清除登录凭证失败（HTTP \(http?.statusCode ?? 0)）"
          return
        }
        let store = ExternalProviderAuthWebView.isolatedDataStore(for: key)
        store.removeData(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(), modifiedSince: .distantPast) {
          Task { @MainActor in
            if let list = parsed?.providers {
              self.applyExternalProviders(list)
            }
            self.bannerIsError = false
            self.statusBanner = "已清除登录凭证"
            self.appsStatusSeq &+= 1
            self.usageFetchSeq &+= 1
            self.fetchUsageSummary(silent: true, forceRefresh: true)
          }
        }
      }
    }.resume()
  }

  func reloadExternalProviders() {
    guard let url = daemonUrl("/v1/providers/reload") else { return }
    var req = DaemonAuth.authorizedRequest(url: url, method: "POST", timeout: 25)
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.httpBody = Data("{}".utf8)
    statusBanner = "正在重新扫描外部数据源插件…"
    bannerIsError = false

    DaemonAuth.localSession.dataTask(with: req) { [weak self] data, resp, err in
      DispatchQueue.main.async { [weak self] in
        guard let self = self else { return }
        if let err = err {
          self.bannerIsError = true
          self.statusBanner = "重新扫描插件失败：\(err.localizedDescription)"
          return
        }
        guard let http = resp as? HTTPURLResponse, http.statusCode == 200 else {
          self.bannerIsError = true
          self.statusBanner = "重新扫描插件失败（后台服务未响应）"
          return
        }
        struct ReloadRes: Decodable {
          let ok: Bool?
          let providersDir: String?
          let providers: [ExternalProviderMeta]?
        }
        if let data = data, let parsed = try? JSONDecoder().decode(ReloadRes.self, from: data) {
          if let dir = parsed.providersDir, !dir.isEmpty { self.providersDir = dir }
          if let list = parsed.providers {
            self.applyExternalProviders(list)
          }
          self.bannerIsError = false
          self.statusBanner = "已重新扫描插件（共 \(self.externalProviders.count) 个）"
        }
        self.appsStatusSeq &+= 1
        self.usageFetchSeq &+= 1
        self.fetchAppsStatusHttp(forceRefresh: true)
        self.fetchUsageSummary(silent: false, forceRefresh: true)
      }
    }.resume()
  }

  func applyExternalProviders(_ list: [ExternalProviderMeta]) {
    self.externalProviders = list
    for p in list {
      if let enabled = p.enabled {
        self.toolToggles[p.key] = enabled
      } else if self.toolToggles[p.key] == nil {
        self.toolToggles[p.key] = true
      }
    }
    if isExternalProvider(popoverSelection) &&
       (!showsPopoverTab(for: popoverSelection) || !list.contains(where: { $0.key == popoverSelection && isToolEnabled($0.key) })) {
      popoverSelection = "all"
    }
    if (isExternalProvider(menuBarProvider) && !list.contains(where: { $0.key == menuBarProvider })) ||
       menuBarConfig.selectedProviders.contains(where: { key in isExternalProvider(key) && !list.contains(where: { $0.key == key }) }) {
      updateMenuBarConfig { cfg in
        cfg.selectedProviders.removeAll { key in isExternalProvider(key) && !list.contains(where: { $0.key == key }) }
      }
    }
    if case .provider(let activeKey) = settingsPane,
       isExternalProvider(activeKey),
       !list.contains(where: { $0.key == activeKey }) {
      settingsPane = .plugins
    }
  }

  var isActiveOverall: Bool {
    daemonOnline && masterEnabled
  }

  var inlineLaunchableApps: [String] {
    orderedKeys.filter { key in
      shouldLaunchWithInlineTPS(key) && apps[key]?.appPath != nil
    }
  }

  var runningAppsNeedingInlineCdp: [String] {
    inlineLaunchableApps.filter { apps[$0]?.needsInlineRestart == true }
  }

  func shouldLaunchWithInlineTPS(_ key: String) -> Bool {
    ["antigravity", "codex", "cursor", "codebuddy", "devin"].contains(key) &&
      isActiveOverall && isToolEnabled(key) && inlineMasterEnabled && isInlineToolEnabled(key)
  }

  func refreshSystemProxyStatus() {
    guard !isRefreshingSystemProxy else { return }
    isRefreshingSystemProxy = true
    lastProxyCheckAt = Date()
    Self.proxyCheckQueue.async { [weak self] in
      let active = HeadlessCliHelper.hasActiveSystemProxy()
      DispatchQueue.main.async { [weak self] in
        guard let self = self else { return }
        self.isRefreshingSystemProxy = false
        if self.systemProxyActive != active {
          self.systemProxyActive = active
        }
      }
    }
  }

  var hasUsableClaudeProxy: Bool {
    if let eff = effectiveClaudeProxyUrl, !eff.isEmpty { return true }
    return systemProxyActive
  }

  var claudeActiveProxySummary: String {
    if let eff = effectiveClaudeProxyUrl, !eff.isEmpty {
      let srcLabel: String
      switch claudeProxySource {
      case "config": srcLabel = "手动配置"
      case "claude_settings": srcLabel = "继承 ~/.claude/settings.json"
      case "env": srcLabel = "环境变量"
      case "system": srcLabel = "系统代理"
      default: srcLabel = "已配置"
      }
      return "\(eff)（\(srcLabel)）"
    }
    if systemProxyActive {
      return "跟随 macOS 系统代理"
    }
    return "未检测到可用代理（已阻止直连）"
  }

  func isToolEnabled(_ key: String) -> Bool {
    toolToggles[key] ?? true
  }

  func isInlineToolEnabled(_ key: String) -> Bool {
    inlineToolToggles[key] ?? true
  }
  func fetchAccounts() {
    guard let url = daemonUrl("/v1/accounts") else { return }
    let req = DaemonAuth.authorizedRequest(url: url, method: "GET", timeout: 5)
    DaemonAuth.localSession.dataTask(with: req) { [weak self] data, resp, _ in
      guard (resp as? HTTPURLResponse)?.statusCode == 200,
            let data,
            let parsed = try? JSONDecoder().decode(AccountsListResponse.self, from: data) else {
        return
      }
      DispatchQueue.main.async { [weak self] in
        self?.accountProfiles = parsed.profiles
        self?.cachedAccounts = parsed.cached
      }
    }.resume()
  }

  func saveAccount(
    id: String? = nil,
    tool: String,
    accountKey: String? = nil,
    label: String?,
    email: String? = nil,
    geminiRoot: String? = nil,
    codexHome: String? = nil,
    cookie: String? = nil
  ) {
    guard let url = daemonUrl("/v1/accounts") else { return }
    var req = DaemonAuth.authorizedRequest(url: url, method: "POST", timeout: 8)
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    var body: [String: Any] = ["tool": tool]
    if let id, !id.isEmpty { body["id"] = id }
    if let accountKey, !accountKey.isEmpty { body["accountKey"] = accountKey }
    if let label { body["label"] = label }
    if let email, !email.isEmpty { body["email"] = email }
    if let geminiRoot, !geminiRoot.isEmpty { body["geminiRoot"] = geminiRoot }
    if let codexHome, !codexHome.isEmpty { body["codexHome"] = codexHome }
    if let cookie { body["cookie"] = cookie.isEmpty ? NSNull() : cookie }
    req.httpBody = try? JSONSerialization.data(withJSONObject: body)
    DaemonAuth.localSession.dataTask(with: req) { [weak self] data, resp, _ in
      DispatchQueue.main.async { [weak self] in
        guard let self else { return }
        if (resp as? HTTPURLResponse)?.statusCode == 200,
           let data,
           let parsed = try? JSONDecoder().decode(AccountsListResponse.self, from: data) {
          self.accountProfiles = parsed.profiles
          self.cachedAccounts = parsed.cached
          self.bannerIsError = false
          self.statusBanner = "已保存账号配置"
          self.fetchUsageSummary(silent: true, forceRefresh: true)
        } else {
          self.bannerIsError = true
          self.statusBanner = "保存账号配置失败"
        }
      }
    }.resume()
  }

  func deleteAccount(id: String? = nil, tool: String? = nil, accountKey: String? = nil) {
    var query: [(String, String?)] = []
    if let id, !id.isEmpty { query.append(("id", id)) }
    if let tool, !tool.isEmpty { query.append(("tool", tool)) }
    if let accountKey, !accountKey.isEmpty { query.append(("accountKey", accountKey)) }
    guard let url = daemonUrl("/v1/accounts", query: query) else { return }
    let req = DaemonAuth.authorizedRequest(url: url, method: "DELETE", timeout: 5)
    DaemonAuth.localSession.dataTask(with: req) { [weak self] data, resp, err in
      DispatchQueue.main.async { [weak self] in
        guard let self else { return }
        if (resp as? HTTPURLResponse)?.statusCode == 200,
           let data,
           let parsed = try? JSONDecoder().decode(AccountsListResponse.self, from: data) {
          self.accountProfiles = parsed.profiles
          self.cachedAccounts = parsed.cached
          self.bannerIsError = false
          self.statusBanner = "已删除账号配置"
          self.fetchUsageSummary(silent: true)
        } else {
          self.bannerIsError = true
          self.statusBanner = "删除账号配置失败：\(err?.localizedDescription ?? "HTTP \((resp as? HTTPURLResponse)?.statusCode ?? 0)")"
        }
      }
    }.resume()
  }
  func fetchClaudeStatusline() {
    guard let url = daemonUrl("/v1/claude/statusline") else { return }
    let req = DaemonAuth.authorizedRequest(url: url, method: "GET", timeout: 4)
    DaemonAuth.localSession.dataTask(with: req) { [weak self] data, resp, _ in
      guard (resp as? HTTPURLResponse)?.statusCode == 200,
            let data,
            let parsed = try? JSONDecoder().decode(ClaudeStatuslineStatus.self, from: data) else {
        return
      }
      DispatchQueue.main.async { [weak self] in
        self?.claudeStatuslineStatus = parsed
      }
    }.resume()
  }

  func setClaudeStatusline(enabled: Bool, force: Bool = false) {
    guard let url = daemonUrl("/v1/claude/statusline") else { return }
    var req = DaemonAuth.authorizedRequest(url: url, method: "POST", timeout: 6)
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.httpBody = try? JSONSerialization.data(withJSONObject: ["enabled": enabled, "force": force])
    struct Res: Decodable { let ok: Bool; let error: String?; let installed: Bool?; let managed: Bool?; let command: String?; let settingsPath: String? }
    DaemonAuth.localSession.dataTask(with: req) { [weak self] data, resp, err in
      DispatchQueue.main.async { [weak self] in
        guard let self else { return }
        if let err {
          self.bannerIsError = true
          self.statusBanner = "设置 Claude statusLine 失败：\(err.localizedDescription)"
          return
        }
        let parsed = data.flatMap { try? JSONDecoder().decode(Res.self, from: $0) }
        if (resp as? HTTPURLResponse)?.statusCode == 200, parsed?.ok != false {
          self.fetchClaudeStatusline()
          self.bannerIsError = false
          self.statusBanner = enabled ? "已安装 Claude Code statusLine" : "已移除 Claude Code statusLine"
        } else {
          self.bannerIsError = true
          self.statusBanner = parsed?.error ?? "设置 Claude statusLine 失败"
        }
      }
    }.resume()
  }

  func fetchProviderTemplates() {
    guard let url = daemonUrl("/v1/providers/templates") else { return }
    let req = DaemonAuth.authorizedRequest(url: url, method: "GET", timeout: 6)
    DaemonAuth.localSession.dataTask(with: req) { [weak self] data, resp, _ in
      guard (resp as? HTTPURLResponse)?.statusCode == 200,
            let data,
            let parsed = try? JSONDecoder().decode(ProviderTemplatesResponse.self, from: data) else {
        return
      }
      DispatchQueue.main.async { [weak self] in
        self?.providerTemplates = parsed.templates
      }
    }.resume()
  }

  func installProviderTemplate(fileName: String) {
    guard let url = daemonUrl("/v1/providers/templates/install") else { return }
    var req = DaemonAuth.authorizedRequest(url: url, method: "POST", timeout: 10)
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.httpBody = try? JSONSerialization.data(withJSONObject: ["fileName": fileName])
    struct InstallRes: Decodable { let ok: Bool; let error: String?; let providers: [ExternalProviderMeta]? }
    DaemonAuth.localSession.dataTask(with: req) { [weak self] data, resp, err in
      DispatchQueue.main.async { [weak self] in
        guard let self else { return }
        if let err {
          self.bannerIsError = true
          self.statusBanner = "安装模板失败：\(err.localizedDescription)"
          return
        }
        let parsed = data.flatMap { try? JSONDecoder().decode(InstallRes.self, from: $0) }
        if (resp as? HTTPURLResponse)?.statusCode == 200, parsed?.ok != false {
          if let list = parsed?.providers {
            self.applyExternalProviders(list)
          }
          self.bannerIsError = false
          self.statusBanner = "已安装官方插件模板 \(fileName)"
          self.fetchAppsStatusHttp(forceRefresh: false)
          self.fetchUsageSummary(silent: true, forceRefresh: true)
        } else {
          self.bannerIsError = true
          self.statusBanner = parsed?.error ?? "安装模板失败"
        }
      }
    }.resume()
  }

  func setMasterEnabled(_ enabled: Bool) {
    guard !busy, !runtime.runningFromDmg else { return }
    masterEnabled = enabled
    if enabled && (!launchAgentExists || !daemonOnline) {
      let args = launchAgentExists ? ["start-daemon"] : ["install"]
      runAction(args: args, successText: "已一键开启") { [weak self] in
        if let p = self?.daemonPort { self?.sseClient.reconnect(port: p) }
        self?.postConfig(["enabled": true], quietBanner: true)
      }
      return
    }
    postConfig(["enabled": enabled], quietBanner: false, bannerText: enabled ? "已一键开启全部显示" : "已一键关闭全部显示")
  }

  func setToolEnabled(_ key: String, enabled: Bool) {
    guard !busy, !runtime.runningFromDmg else { return }
    toolToggles[key] = enabled
    if !enabled { cancelSessionResume(key) }
    if !enabled && popoverSelection == key {
      popoverSelection = "all"
    }
    if enabled && (!launchAgentExists || !daemonOnline) {
      masterEnabled = true
      let args = launchAgentExists ? ["start-daemon"] : ["install"]
      runAction(args: args, successText: "\(displayTitle(for: key)) 已开启") { [weak self] in
        if let p = self?.daemonPort { self?.sseClient.reconnect(port: p) }
        self?.postConfig(["enabled": true, "tools": [key: true]], quietBanner: true)
      }
      return
    }
    var body: [String: Any] = ["tools": [key: enabled]]
    if enabled && !masterEnabled {
      masterEnabled = true
      body["enabled"] = true
    }
    postConfig(body, quietBanner: false, bannerText: "\(displayTitle(for: key)) 已\(enabled ? "开启" : "关闭")")
  }

  func setInlineMasterEnabled(_ enabled: Bool) {
    guard !busy, !runtime.runningFromDmg else { return }
    inlineMasterEnabled = enabled
    postConfig(
      ["inlineEnabled": enabled],
      quietBanner: false,
      bannerText: enabled ? "已开启客户端 TPS 显示" : "已关闭客户端 TPS 显示"
    )
  }

  func setInlineToolEnabled(_ key: String, enabled: Bool) {
    guard !busy, !runtime.runningFromDmg else { return }
    inlineToolToggles[key] = enabled
    var body: [String: Any] = ["inlineTools": [key: enabled]]
    if enabled && !inlineMasterEnabled {
      inlineMasterEnabled = true
      body["inlineEnabled"] = true
    }
    let bannerText = key == "claude"
      ? "Claude 回复旁 TPS 已\(enabled ? "开启" : "关闭")（新会话生效）"
      : "\(displayTitle(for: key)) TPS 显示已\(enabled ? "开启" : "关闭")"
    postConfig(
      body,
      quietBanner: false,
      bannerText: bannerText
    )
  }

  final class LocalAppSyncBox: @unchecked Sendable {
    private let lock = NSLock()
    private let label: String
    var syncOk = false
    var email: String? = nil
    var errorMsg: String? = nil
    var timedOut = false

    init(label: String) {
      self.label = label
    }

    func finishWithResponse(_ data: Data?, error: Error?) {
      lock.lock()
      defer { lock.unlock() }
      guard !timedOut else { return }
      if let error = error {
        errorMsg = "同步本机 \(label) 登录态失败：\(error.localizedDescription)"
        return
      }
      if let data = data,
         let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
        syncOk = (obj["ok"] as? Bool) == true
        email = obj["email"] as? String
        errorMsg = obj["error"] as? String
      }
    }

    func markTimedOut() {
      lock.lock()
      defer { lock.unlock() }
      timedOut = true
      errorMsg = "同步本机 \(label) 登录态超时，请重试或使用「网页登录同步…」"
    }

    func snapshot() -> (syncOk: Bool, email: String?, errorMsg: String?) {
      lock.lock()
      defer { lock.unlock() }
      return (syncOk, email, errorMsg)
    }
  }
  func saveCursorCookie(_ raw: String?) {
    guard !runtime.runningFromDmg else { return }
    let trimmed = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    didTryRestoreWebCookie = true
    hasCursorCookie = !trimmed.isEmpty
    if trimmed.isEmpty {
      let cookieStore = WKWebsiteDataStore.default().httpCookieStore
      cookieStore.getAllCookies { cookies in
        for c in cookies {
          let dom = c.domain
          if (CookieUtils.hostMatches(dom, domain: "cursor.com") || CookieUtils.hostMatches(dom, domain: "cursor.sh")) &&
              Self.cursorSessionCookieNames.contains(c.name) {
            cookieStore.delete(c, completionHandler: nil)
          }
        }
      }
    }
    postConfig(
      ["cursorCookie": trimmed],
      quietBanner: false,
      bannerText: trimmed.isEmpty ? "已清除 Cursor 会话 Cookie" : "已保存 Cursor 会话 Cookie，正在同步额度…"
    ) { [weak self] in
      self?.fetchUsageSummary(silent: false, forceRefresh: true)
    }
  }

  func syncCursorFromLocalApp() {
    guard !busy, !runtime.runningFromDmg else { return }
    busy = true
    bannerIsError = false
    statusBanner = "正在读取本机 Cursor 登录凭证…"
    let port = daemonPort

    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
      let passwords = HeadlessCliHelper.readCursorSafeStoragePasswords(allowPrompt: true)
      let box = LocalAppSyncBox(label: "Cursor")

      if let url = URL(string: "http://127.0.0.1:\(port)/v1/cursor/sync-local"),
         let jsonData = try? JSONSerialization.data(withJSONObject: ["passwords": passwords]) {
        var req = DaemonAuth.authorizedRequest(url: url, method: "POST", timeout: 15)
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = jsonData
        let sem = DispatchSemaphore(value: 0)
        let task = DaemonAuth.localSession.dataTask(with: req) { data, _, err in
          box.finishWithResponse(data, error: err)
          sem.signal()
        }
        task.resume()
        if sem.wait(timeout: .now() + 16) == .timedOut {
          box.markTimedOut()
          task.cancel()
        }
      } else {
        box.markTimedOut()
      }

      let result = box.snapshot()
      DispatchQueue.main.async { [weak self] in
        guard let self = self else { return }
        self.busy = false
        if result.syncOk {
          self.hasCursorCookie = true
          self.bannerIsError = false
          self.statusBanner = result.email != nil
            ? "已从本机 Cursor 同步账号（\(PrivacyRedactor.redactEmail(result.email, enabled: self.privacyMode))）"
            : "已从本机 Cursor 同步套餐额度"
          self.fetchAppsStatusHttp()
          self.fetchUsageSummary(silent: false, forceRefresh: true)
        } else {
          self.bannerIsError = true
          self.statusBanner = result.errorMsg ?? "未检测到本机 Cursor 登录态，请使用「登录同步…」"
        }
      }
    }
  }

  func restoreCursorWebCookieIfPresent() {
    let now = Date()
    WKWebsiteDataStore.default().httpCookieStore.getAllCookies { [weak self] cookies in
      let validCookies = cookies.filter { c in
        let isCursorDom = CookieUtils.hostMatches(c.domain, domain: "cursor.com") ||
          CookieUtils.hostMatches(c.domain, domain: "cursor.sh")
        let notExpired = c.expiresDate.map { $0 > now } ?? true
        return isCursorDom && notExpired && !c.value.isEmpty
      }
      var deduped: [String: HTTPCookie] = [:]
      for c in CookieUtils.sortCookiesBySpecificity(validCookies) {
        deduped[c.name] = c
      }
      let finalCookies = Array(deduped.values).sorted { $0.name < $1.name }
      guard finalCookies.contains(where: { Self.cursorSessionCookieNames.contains($0.name) }) else { return }
      let header = finalCookies.map { "\($0.name)=\($0.value)" }.joined(separator: "; ")
      DispatchQueue.main.async {
        guard let self = self, !self.hasCursorCookie else { return }
        self.hasCursorCookie = true
        self.postConfig(["cursorCookie": header], quietBanner: true) { [weak self] in
          self?.fetchUsageSummary(silent: true, forceRefresh: true)
        }
      }
    }
  }

  func setClaudeQuotaEnabled(_ enabled: Bool) {
    guard !busy, !runtime.runningFromDmg else { return }
    let previous = claudeQuotaEnabled
    claudeQuotaEnabled = enabled
    if !enabled && (activeSheet == .claudeLogin || activeSheet == .claudeCookie || activeSheet == .claudeProxy) {
      activeSheet = nil
    }
    postConfig(
      ["claudeQuotaEnabled": enabled],
      quietBanner: false,
      bannerText: enabled
        ? "已开启 Claude 联网配额同步，正在刷新…"
        : "已关闭 Claude 联网配额同步（纯本地统计 Token 与费用）"
    ) { [weak self] in
      guard let self = self else { return }
      if enabled != previous {
        self.fetchDaemonStateLight()
        self.fetchUsageSummary(silent: false, forceRefresh: true)
      }
    }
  }

  func saveClaudeProxyUrl(_ raw: String?) {
    guard !busy, !runtime.runningFromDmg else { return }
    let trimmed = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    postConfig(
      ["claudeProxyUrl": trimmed],
      quietBanner: false,
      bannerText: trimmed.isEmpty ? "已恢复自动检测 Claude 代理，正在同步额度…" : "已保存 Claude 代理，正在同步额度…"
    ) { [weak self] in
      self?.fetchDaemonStateLight()
      self?.fetchUsageSummary(silent: false, forceRefresh: true)
    }
  }

  func saveClaudeCookie(_ raw: String?) {
    guard !runtime.runningFromDmg else { return }
    let trimmed = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    didTryRestoreClaudeWebCookie = true
    hasClaudeCookie = !trimmed.isEmpty
    if trimmed.isEmpty {
      let dedicatedStore = ClaudeWebProxyHelper.claudeWebsiteDataStore()
      let stores: [WKWebsiteDataStore] = dedicatedStore === WKWebsiteDataStore.default()
        ? [dedicatedStore]
        : [dedicatedStore, .default()]
      for store in stores {
        let cookieStore = store.httpCookieStore
        cookieStore.getAllCookies { cookies in
          for c in cookies {
            if CookieUtils.hostMatches(c.domain, domain: "claude.ai") && Self.claudeSessionCookieNames.contains(c.name) {
              cookieStore.delete(c, completionHandler: nil)
            }
          }
        }
      }
    }
    postConfig(
      ["claudeCookie": trimmed],
      quietBanner: false,
      bannerText: trimmed.isEmpty ? "已清除 Claude 会话 Cookie" : "已保存 Claude 会话 Cookie，正在同步额度…"
    ) { [weak self] in
      self?.fetchUsageSummary(silent: false, forceRefresh: true)
    }
  }

  func syncClaudeFromLocalApp() {
    guard !busy, !runtime.runningFromDmg else { return }
    busy = true
    bannerIsError = false
    statusBanner = "正在读取本机 Claude 登录凭证…"
    let port = daemonPort

    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
      let creds = HeadlessCliHelper.readClaudeCredentials(allowPrompt: true)
      let box = LocalAppSyncBox(label: "Claude")

      if let url = URL(string: "http://127.0.0.1:\(port)/v1/claude/sync-local"),
         let jsonData = try? JSONSerialization.data(withJSONObject: [
          "passwords": creds.passwords,
          "cliCredentials": creds.cliCredentials,
         ]) {
        var req = DaemonAuth.authorizedRequest(url: url, method: "POST", timeout: 15)
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = jsonData
        let sem = DispatchSemaphore(value: 0)
        let task = DaemonAuth.localSession.dataTask(with: req) { data, _, err in
          box.finishWithResponse(data, error: err)
          sem.signal()
        }
        task.resume()
        if sem.wait(timeout: .now() + 16) == .timedOut {
          box.markTimedOut()
          task.cancel()
        }
      } else {
        box.markTimedOut()
      }

      let result = box.snapshot()
      DispatchQueue.main.async { [weak self] in
        guard let self = self else { return }
        self.busy = false
        if result.syncOk {
          self.bannerIsError = false
          self.statusBanner = result.email != nil
            ? "已从本机 Claude 同步账号（\(PrivacyRedactor.redactEmail(result.email, enabled: self.privacyMode))）"
            : "已从本机 Claude 同步套餐额度"
          self.fetchAppsStatusHttp()
          self.fetchUsageSummary(silent: false, forceRefresh: true)
        } else {
          self.bannerIsError = true
          self.statusBanner = result.errorMsg ?? "未检测到本机 Claude 登录态，请使用「网页登录同步…」"
        }
      }
    }
  }

  func restoreClaudeWebCookieIfPresent() {
    let now = Date()
    let extractHeader: ([HTTPCookie]) -> String? = { cookies in
      let validCookies = cookies.filter { c in
        let notExpired = c.expiresDate.map { $0 > now } ?? true
        return CookieUtils.hostMatches(c.domain, domain: "claude.ai") && notExpired && !c.value.isEmpty
      }
      var deduped: [String: HTTPCookie] = [:]
      for c in CookieUtils.sortCookiesBySpecificity(validCookies) {
        deduped[c.name] = c
      }
      let finalCookies = Array(deduped.values).sorted { $0.name < $1.name }
      guard finalCookies.contains(where: { Self.claudeSessionCookieNames.contains($0.name) }) else { return nil }
      return finalCookies.map { "\($0.name)=\($0.value)" }.joined(separator: "; ")
    }

    let dedicatedStore = ClaudeWebProxyHelper.claudeWebsiteDataStore()
    dedicatedStore.httpCookieStore.getAllCookies { [weak self] cookies in
      if let header = extractHeader(cookies) {
        DispatchQueue.main.async {
          guard let self = self, self.claudeQuotaEnabled, !self.hasClaudeCookie else { return }
          self.hasClaudeCookie = true
          self.postConfig(["claudeCookie": header], quietBanner: true) { [weak self] in
            self?.fetchUsageSummary(silent: true, forceRefresh: true)
          }
        }
        return
      }
      guard dedicatedStore !== WKWebsiteDataStore.default() else { return }
      WKWebsiteDataStore.default().httpCookieStore.getAllCookies { [weak self] legacyCookies in
        guard let header = extractHeader(legacyCookies) else { return }
        DispatchQueue.main.async {
          guard let self = self, self.claudeQuotaEnabled, !self.hasClaudeCookie else { return }
          self.hasClaudeCookie = true
          self.postConfig(["claudeCookie": header], quietBanner: true) { [weak self] in
            self?.fetchUsageSummary(silent: true, forceRefresh: true)
          }
        }
      }
    }
  }
}
