import AITurnMeterCore
import SwiftUI
import WebKit

/// Generic in-app web login for external provider plugins.
/// The plugin declares `auth` (loginUrl / cookieDomains / ...); the app only captures
/// what the user's own interactive login produces and hands it to the local daemon.
struct ExternalProviderAuthWebView: NSViewRepresentable {
  let providerKey: String
  let auth: ExternalProviderAuth
  let manualCheckToken: Int
  let reloadToken: Int
  let onStatusChanged: (String) -> Void
  let onCaptured: ([String: Any]) -> Void

  static let userAgent =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15"

  final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate {
    var parent: ExternalProviderAuthWebView
    weak var webView: WKWebView?
    var didCapture = false
    var finishedNavigation = false
    var lastManualToken = 0
    var lastReloadToken = 0
    var pollTimer: Timer?
    var popupWindows: [WKWebView: NSWindow] = [:]
    var popupCloseObservers: [WKWebView: NSObjectProtocol] = [:]

    init(_ parent: ExternalProviderAuthWebView) {
      self.parent = parent
      self.lastManualToken = parent.manualCheckToken
      self.lastReloadToken = parent.reloadToken
    }

    deinit {
      pollTimer?.invalidate()
      for obs in popupCloseObservers.values {
        NotificationCenter.default.removeObserver(obs)
      }
      popupCloseObservers.removeAll()
    }

    func closeAllPopups() {
      for obs in popupCloseObservers.values {
        NotificationCenter.default.removeObserver(obs)
      }
      popupCloseObservers.removeAll()
      for (popup, win) in popupWindows {
        popup.navigationDelegate = nil
        popup.uiDelegate = nil
        win.contentView = nil
        win.close()
      }
      popupWindows.removeAll()
    }

    func startPolling() {
      pollTimer?.invalidate()
      pollTimer = Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { [weak self] _ in
        self?.check(force: false)
      }
    }

    func stopPolling() {
      pollTimer?.invalidate()
      pollTimer = nil
    }

    private var domains: [String] {
      (parent.auth.cookieDomains ?? []).map { $0.lowercased() }
    }

    func cookieAppliesForRead(_ cookie: HTTPCookie) -> Bool {
      let cd = cookie.domain.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "."))
      return domains.contains { t in
        cd == t || t.hasSuffix("." + cd) || cd.hasSuffix("." + t)
      }
    }

    private func onTargetPage(_ url: URL?) -> Bool {
      guard let url = url, let host = url.host?.lowercased() else { return false }
      let hostOk = domains.contains { host == $0 || host.hasSuffix("." + $0) }
      guard hostOk else { return false }
      let prefixes = parent.auth.successUrlPrefixes ?? []
      if !prefixes.isEmpty {
        return prefixes.contains { url.absoluteString.hasPrefix($0) }
      }
      let path = url.path.lowercased()
      let keywords = parent.auth.excludePathKeywords ?? []
      return !keywords.contains { path.contains($0.lowercased()) }
    }

    func check(force: Bool) {
      guard !didCapture, finishedNavigation, let wv = webView, !wv.isLoading,
            let page = wv.url, force || onTargetPage(page) else { return }
      let store = wv.configuration.websiteDataStore.httpCookieStore
      let now = Date()
      store.getAllCookies { [weak self] all in
        guard let self = self, !self.didCapture else { return }
        let rawCookies = all.filter { c in
          let notExpired = c.expiresDate.map { $0 > now } ?? true
          return self.cookieAppliesForRead(c) && notExpired && !c.value.isEmpty
        }
        var deduped: [String: HTTPCookie] = [:]
        for c in CookieUtils.sortCookiesBySpecificity(rawCookies) {
          deduped[c.name] = c
        }
        let cookies = Array(deduped.values).sorted { $0.name < $1.name }
        let required = self.parent.auth.requiredCookies ?? []
        let names = Set(cookies.map(\.name))
        let missing = required.filter { !names.contains($0) }
        guard !cookies.isEmpty, missing.isEmpty else {
          if force {
            DispatchQueue.main.async {
              self.parent.onStatusChanged("尚未检测到登录凭证，请先在下方完成登录后再试。")
            }
          }
          return
        }
        var cookieMap: [String: String] = [:]
        for c in cookies { cookieMap[c.name] = c.value }
        let header = cookies.map { "\($0.name)=\($0.value)" }.joined(separator: "; ")
        self.captureStorage(from: wv) { storage in
          guard !self.didCapture, self.finishedNavigation, !wv.isLoading, wv.url == page else { return }
          self.didCapture = true
          var creds: [String: Any] = [
            "cookie": header,
            "cookies": cookieMap,
            "userAgent": ExternalProviderAuthWebView.userAgent,
          ]
          if let origin = wv.url, let scheme = origin.scheme, let host = origin.host {
            creds["origin"] = "\(scheme)://\(host)"
          }
          if !storage.isEmpty { creds["storage"] = storage }
          self.stopPolling()
          self.closeAllPopups()
          self.parent.onCaptured(creds)
        }
      }
    }

    private func captureStorage(from wv: WKWebView, completion: @escaping ([String: Any]) -> Void) {
      let keys = parent.auth.captureStorageKeys ?? []
      guard !keys.isEmpty,
            let data = try? JSONSerialization.data(withJSONObject: keys),
            let keysJson = String(data: data, encoding: .utf8) else {
        completion([:])
        return
      }
      let js = """
      (function(){
        var keys = \(keysJson);
        function pick(s){ var o = {}; try { keys.forEach(function(k){ var v = s.getItem(k); if (v) o[k] = v; }); } catch(e){} return o; }
        return JSON.stringify({ local: pick(window.localStorage), session: pick(window.sessionStorage) });
      })()
      """
      wv.evaluateJavaScript(js) { result, _ in
        var out: [String: Any] = [:]
        if let s = result as? String,
           let d = s.data(using: .utf8),
           let obj = try? JSONSerialization.jsonObject(with: d) as? [String: Any] {
          if let l = obj["local"] as? [String: String], !l.isEmpty { out["local"] = l }
          if let ss = obj["session"] as? [String: String], !ss.isEmpty { out["session"] = ss }
        }
        completion(out)
      }
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
      guard webView === self.webView else { return }
      finishedNavigation = false
      if let host = webView.url?.host {
        parent.onStatusChanged("正在打开 \(host)…")
      }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
      guard webView === self.webView else {
        check(force: false)
        return
      }
      finishedNavigation = true
      parent.onStatusChanged("请在下方完成登录；登录成功后将自动同步。")
      check(force: false)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
      let nsErr = error as NSError
      if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled { return }
      DispatchQueue.main.async { [weak self] in
        self?.parent.onStatusChanged("页面加载失败：\(error.localizedDescription)")
      }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
      let nsErr = error as NSError
      if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled { return }
      DispatchQueue.main.async { [weak self] in
        self?.parent.onStatusChanged("页面加载失败：\(error.localizedDescription)")
      }
    }

    func webView(
      _ webView: WKWebView,
      createWebViewWith configuration: WKWebViewConfiguration,
      for navigationAction: WKNavigationAction,
      windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
      if navigationAction.targetFrame == nil {
        let w = max(420, windowFeatures.width?.doubleValue ?? 540)
        let h = max(480, windowFeatures.height?.doubleValue ?? 640)
        let popup = WKWebView(frame: NSRect(x: 0, y: 0, width: w, height: h), configuration: configuration)
        popup.customUserAgent = webView.customUserAgent ?? ExternalProviderAuthWebView.userAgent
        popup.navigationDelegate = self
        popup.uiDelegate = self
        let win = NSWindow(
          contentRect: NSRect(x: 0, y: 0, width: w, height: h),
          styleMask: [.titled, .closable, .resizable],
          backing: .buffered,
          defer: false
        )
        win.isReleasedWhenClosed = false
        win.title = "登录授权"
        win.center()
        win.contentView = popup
        win.makeKeyAndOrderFront(nil)
        let observer = NotificationCenter.default.addObserver(
          forName: NSWindow.willCloseNotification,
          object: win,
          queue: .main
        ) { [weak self, weak popup, weak win] _ in
          if let popup = popup {
            if let obs = self?.popupCloseObservers.removeValue(forKey: popup) {
              NotificationCenter.default.removeObserver(obs)
            }
            self?.popupWindows.removeValue(forKey: popup)
            popup.navigationDelegate = nil
            popup.uiDelegate = nil
          }
          win?.contentView = nil
        }
        popupCloseObservers[popup] = observer
        popupWindows[popup] = win
        return popup
      }
      return nil
    }

    func webViewDidClose(_ webView: WKWebView) {
      if let obs = popupCloseObservers.removeValue(forKey: webView) {
        NotificationCenter.default.removeObserver(obs)
      }
      if let win = popupWindows.removeValue(forKey: webView) {
        webView.navigationDelegate = nil
        webView.uiDelegate = nil
        win.contentView = nil
        win.close()
      }
    }
  }

  func makeCoordinator() -> Coordinator { Coordinator(self) }

  private static var inMemoryStores: [String: WKWebsiteDataStore] = [:]

  static func isolatedDataStore(for providerKey: String) -> WKWebsiteDataStore {
    if #available(macOS 14.0, *) {
      return WKWebsiteDataStore(forIdentifier: CookieUtils.deterministicUUID(for: "ext-provider:\(providerKey)"))
    }
    if let store = inMemoryStores[providerKey] { return store }
    let store = WKWebsiteDataStore.nonPersistent()
    inMemoryStores[providerKey] = store
    return store
  }

  func makeNSView(context: Context) -> WKWebView {
    let cfg = WKWebViewConfiguration()
    cfg.websiteDataStore = Self.isolatedDataStore(for: providerKey)
    let wv = WKWebView(frame: .zero, configuration: cfg)
    wv.customUserAgent = Self.userAgent
    wv.navigationDelegate = context.coordinator
    wv.uiDelegate = context.coordinator
    context.coordinator.webView = wv

    guard let raw = auth.loginUrl,
          let target = URL(string: raw),
          CookieUtils.isAllowedExternalUrl(target) else {
      context.coordinator.parent.onStatusChanged("插件登录地址无效（仅支持 HTTPS 或本机回环地址）。")
      return wv
    }
    context.coordinator.startPolling()
    wv.load(URLRequest(url: target))
    return wv
  }

  func updateNSView(_ nsView: WKWebView, context: Context) {
    context.coordinator.parent = self
    if manualCheckToken != context.coordinator.lastManualToken {
      context.coordinator.lastManualToken = manualCheckToken
      context.coordinator.check(force: true)
    }
    if reloadToken != context.coordinator.lastReloadToken {
      context.coordinator.lastReloadToken = reloadToken
      if nsView.url != nil {
        nsView.reload()
      } else if let raw = auth.loginUrl,
                let target = URL(string: raw),
                CookieUtils.isAllowedExternalUrl(target) {
        nsView.load(URLRequest(url: target))
      }
    }
  }

  static func dismantleNSView(_ nsView: WKWebView, coordinator: Coordinator) {
    coordinator.didCapture = true
    coordinator.stopPolling()
    coordinator.closeAllPopups()
    nsView.navigationDelegate = nil
    nsView.uiDelegate = nil
  }
}

/// Give the provider's existing browser session one normal navigation through SSO.
/// Interactive challenges stay in the login sheet, which the user can open explicitly.
@MainActor
final class ProviderSessionResume: NSObject, WKNavigationDelegate {
  private let dashboard: URL
  private let webView: WKWebView
  private var deadline: Task<Void, Never>?
  private var completion: (([String: String]?) -> Void)?

  init(key: String, dashboard: URL) {
    self.dashboard = dashboard
    let config = WKWebViewConfiguration()
    config.websiteDataStore = ExternalProviderAuthWebView.isolatedDataStore(for: key)
    webView = WKWebView(frame: .zero, configuration: config)
    super.init()
    webView.customUserAgent = ExternalProviderAuthWebView.userAgent
    webView.navigationDelegate = self
  }

  func start(completion: @escaping ([String: String]?) -> Void) {
    self.completion = completion
    deadline = Task { [weak self] in
      do { try await Task.sleep(nanoseconds: 12_000_000_000) } catch { return }
      self?.finish(nil)
    }
    webView.load(URLRequest(url: dashboard, cachePolicy: .reloadIgnoringLocalCacheData))
  }

  func cancel() {
    completion = nil
    finish(nil)
  }

  private func finish(_ cookies: [String: String]?) {
    let callback = completion
    completion = nil
    deadline?.cancel()
    deadline = nil
    webView.navigationDelegate = nil
    webView.stopLoading()
    callback?(cookies)
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    guard let page = webView.url, let host = dashboard.host?.lowercased(),
          page.scheme == dashboard.scheme, page.host?.lowercased() == host,
          page.port == dashboard.port, page.path == dashboard.path else { return }
    let now = Date()
    webView.configuration.websiteDataStore.httpCookieStore.getAllCookies { [weak self] cookies in
      guard let self, self.completion != nil, !webView.isLoading, webView.url == page else { return }
      var values: [String: String] = [:]
      for cookie in CookieUtils.sortCookiesBySpecificity(cookies) {
        let domain = cookie.domain.lowercased()
        let cookieHost = domain.trimmingCharacters(in: CharacterSet(charactersIn: "."))
        guard host == cookieHost || (domain.hasPrefix(".") && host.hasSuffix("." + cookieHost)),
              cookie.path == "/" || page.path == cookie.path ||
                page.path.hasPrefix(cookie.path.hasSuffix("/") ? cookie.path : cookie.path + "/"),
              !cookie.isSecure || page.scheme == "https",
              (cookie.expiresDate ?? .distantFuture) > now, !cookie.value.isEmpty else { continue }
        values[cookie.name] = cookie.value
      }
      self.finish(values.isEmpty ? nil : values)
    }
  }

  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    if (error as NSError).code != NSURLErrorCancelled { finish(nil) }
  }
}

struct ExternalProviderLoginSheetView: View {
  @ObservedObject var vm: MeterViewModel
  let key: String
  @State private var statusText: String = "正在加载登录页…"
  @State private var manualCheckToken: Int = 0
  @State private var reloadToken: Int = 0
  @State private var tokenText: String = ""
  @State private var extraValues: [String: String] = [:]
  @State private var showExtraJson: Bool = false
  @State private var extraJsonText: String = ""
  @State private var formError: String? = nil

  var body: some View {
    let meta = vm.externalProviderMeta(for: key)
    if let auth = meta?.auth, auth.isToken {
      tokenAuthBody(meta: meta, auth: auth)
    } else {
      webCookieAuthBody(meta: meta)
    }
  }

  @ViewBuilder
  private func tokenAuthBody(meta: ExternalProviderMeta?, auth: ExternalProviderAuth) -> some View {
    let fields = auth.fields ?? []
    VStack(alignment: .leading, spacing: 14) {
      HStack(spacing: 8) {
        Image(systemName: "key.fill")
          .foregroundColor(WickPalette.accent)
        Text("\(meta?.name ?? key) · \(auth.displayLabel)")
          .font(.system(size: 14, weight: .semibold))
        Spacer()
      }

      if let hint = auth.hint?.trimmingCharacters(in: .whitespacesAndNewlines), !hint.isEmpty {
        Text(hint)
          .font(.system(size: 11.5))
          .foregroundColor(.secondary)
          .fixedSize(horizontal: false, vertical: true)
      }

      VStack(alignment: .leading, spacing: 5) {
        Text("API Key / Token")
          .font(.system(size: 11.5, weight: .medium))
          .foregroundColor(.secondary)
        SecureField(meta?.hasCredentials == true ? "已配置（输入新值以覆盖）" : "输入 API Key / Token", text: $tokenText)
          .textFieldStyle(.roundedBorder)
          .font(.system(size: 12, design: .monospaced))
      }

      ForEach(fields) { field in
        VStack(alignment: .leading, spacing: 4) {
          HStack(spacing: 4) {
            Text(field.label)
              .font(.system(size: 11.5, weight: .medium))
              .foregroundColor(.secondary)
            if field.required == true {
              Text("*")
                .font(.system(size: 11.5, weight: .semibold))
                .foregroundColor(.orange)
            }
          }
          let binding = Binding<String>(
            get: { extraValues[field.key] ?? "" },
            set: { extraValues[field.key] = $0 }
          )
          if field.secret == true {
            SecureField(field.placeholder ?? "", text: binding)
              .textFieldStyle(.roundedBorder)
              .font(.system(size: 12, design: .monospaced))
          } else {
            TextField(field.placeholder ?? "", text: binding)
              .textFieldStyle(.roundedBorder)
              .font(.system(size: 12, design: .monospaced))
          }
        }
      }

      DisclosureGroup("附加参数 JSON（可选）", isExpanded: $showExtraJson) {
        TextField("例如: {\"region\": \"cn\"}", text: $extraJsonText)
          .textFieldStyle(.roundedBorder)
          .font(.system(size: 11.5, design: .monospaced))
          .padding(.top, 4)
      }
      .font(.system(size: 11.5))
      .foregroundColor(.secondary)

      if let formError {
        Text(formError)
          .font(.system(size: 11.5))
          .foregroundColor(.red)
      }

      HStack(spacing: 8) {
        if meta?.hasCredentials == true {
          Button("清除凭证", role: .destructive) {
            vm.pluginLoginKey = nil
            vm.clearPluginCredentials(key)
          }
          .controlSize(.small)
        }
        Spacer()
        Button("取消") { vm.pluginLoginKey = nil }
          .keyboardShortcut(.cancelAction)
        Button("保存") {
          submitTokenAuth(fields: fields)
        }
        .buttonStyle(.borderedProminent)
        .keyboardShortcut(.defaultAction)
      }
    }
    .padding(18)
    .frame(width: 480)
  }

  private func submitTokenAuth(fields: [ExternalProviderAuthField]) {
    formError = nil
    let trimmedToken = tokenText.trimmingCharacters(in: .whitespacesAndNewlines)
    var extra: [String: Any] = [:]
    for field in fields {
      let val = (extraValues[field.key] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
      if field.required == true && val.isEmpty {
        formError = "请填写「\(field.label)」"
        return
      }
      if !val.isEmpty {
        extra[field.key] = val
      }
    }
    let rawJson = extraJsonText.trimmingCharacters(in: .whitespacesAndNewlines)
    if !rawJson.isEmpty {
      guard let data = rawJson.data(using: .utf8),
            let parsed = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        formError = "附加参数 JSON 格式无效"
        return
      }
      for (k, v) in parsed {
        extra[k] = v
      }
    }
    if trimmedToken.isEmpty && extra.isEmpty {
      formError = "请填写 API Key / Token 或附加参数"
      return
    }
    var creds: [String: Any] = [:]
    if !trimmedToken.isEmpty { creds["token"] = trimmedToken }
    if !extra.isEmpty { creds["extra"] = extra }
    vm.pluginLoginKey = nil
    vm.savePluginCredentials(key: key, credentials: creds)
  }

  @ViewBuilder
  private func webCookieAuthBody(meta: ExternalProviderMeta?) -> some View {
    VStack(spacing: 0) {
      HStack(spacing: 8) {
        Image(systemName: "person.badge.key")
          .foregroundColor(WickPalette.accent)
        VStack(alignment: .leading, spacing: 2) {
          Text("登录授权 · \(meta?.name ?? key)")
            .font(.system(size: 13.5, weight: .semibold))
          if !statusText.isEmpty {
            Text(statusText)
              .font(.system(size: 11))
              .foregroundColor(.secondary)
              .lineLimit(1)
          }
          if let hint = meta?.auth?.hint?.trimmingCharacters(in: .whitespacesAndNewlines),
             !hint.isEmpty, hint != statusText {
            Text(hint)
              .font(.system(size: 10.5))
              .foregroundColor(Color(nsColor: .tertiaryLabelColor))
              .lineLimit(1)
              .truncationMode(.tail)
          }
        }
        Spacer()
        Button("重新加载") {
          statusText = "正在重新加载…"
          reloadToken += 1
        }
        .buttonStyle(.bordered)
        .controlSize(.small)
        Button("同步当前登录态") { manualCheckToken += 1 }
          .buttonStyle(.bordered)
          .controlSize(.small)
        Button("关闭") { vm.pluginLoginKey = nil }
          .buttonStyle(.bordered)
          .controlSize(.small)
          .keyboardShortcut(.cancelAction)
      }
      .padding(.horizontal, 14)
      .padding(.vertical, 10)

      Divider()

      if let auth = meta?.auth, auth.isWebCookie {
        ExternalProviderAuthWebView(
          providerKey: key,
          auth: auth,
          manualCheckToken: manualCheckToken,
          reloadToken: reloadToken,
          onStatusChanged: { msg in statusText = msg },
          onCaptured: { creds in
            vm.pluginLoginKey = nil
            vm.savePluginCredentials(key: key, credentials: creds)
          }
        )
      } else {
        VStack(spacing: 8) {
          Image(systemName: "exclamationmark.triangle")
            .foregroundColor(.orange)
          Text("该插件未声明应用内授权方式")
            .font(.system(size: 12.5))
            .foregroundColor(.secondary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
      }
    }
    .frame(width: 760, height: 580)
  }
}
