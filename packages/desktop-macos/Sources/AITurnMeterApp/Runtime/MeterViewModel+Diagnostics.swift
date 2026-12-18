import AITurnMeterCore
import AppKit
import SwiftUI

extension MeterViewModel {
  func fetchRemoteSshInfo(host: String, tool: String = "all") async -> RemoteSshInfoResponse? {
    let cleanHost = host.trimmingCharacters(in: .whitespacesAndNewlines)
    var query: [(String, String?)] = [("tool", tool)]
    if !cleanHost.isEmpty { query.append(("host", cleanHost)) }
    guard let url = daemonUrl("/v1/remote/ssh-info", query: query) else { return nil }
    let req = DaemonAuth.authorizedRequest(url: url, method: "GET", timeout: 5)
    guard let (data, resp) = try? await DaemonAuth.localSession.data(for: req),
          (resp as? HTTPURLResponse)?.statusCode == 200 else {
      return nil
    }
    return try? JSONDecoder().decode(RemoteSshInfoResponse.self, from: data)
  }

  func openClientApp(_ key: String) {
    guard !busy, let path = apps[key]?.appPath else { return }
    if shouldLaunchWithInlineTPS(key) && !runtime.runningFromDmg {
      runAction(args: ["open", key, "--no-restart"], successText: "已打开 \(displayTitle(for: key))")
    } else {
      NSWorkspace.shared.open(URL(fileURLWithPath: path))
    }
  }

  func revealDockLauncher(_ key: String) {
    guard !busy, !runtime.runningFromDmg, ["antigravity", "cursor", "devin"].contains(key) else { return }
    busy = true
    bannerIsError = false
    statusBanner = "正在准备程序坞启动器…"
    let rt = runtime
    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
      let result = rt.runCli(["dock-launcher", key, "--json"], timeoutSec: 30)
      let path = (try? JSONDecoder().decode([String: String].self, from: Data(result.stdout.utf8)))?["path"]
      DispatchQueue.main.async { [weak self] in
        guard let self = self else { return }
        self.busy = false
        if result.exitCode == 0, let path {
          self.statusBanner = "将 Finder 中选中的启动器拖入程序坞即可"
          NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
        } else {
          self.bannerIsError = true
          let detail = result.stderr.trimmingCharacters(in: .whitespacesAndNewlines)
          self.statusBanner = detail.isEmpty ? "创建程序坞启动器失败" : detail
        }
      }
    }
  }

  func restartPendingAppsForInlineTPS(_ selection: [String]) {
    let keys = runningAppsNeedingInlineCdp.filter(selection.contains)
    guard !busy, !runtime.runningFromDmg, !keys.isEmpty else { return }
    runAction(args: ["open", "--pending"] + keys, successText: "已检查所选客户端")
  }
  // MARK: - Model Fingerprint & Degradation Detection Actions

  func fetchFingerprintOverview(silent: Bool = false) {
    guard let url = daemonUrl("/v1/fingerprint/overview") else { return }
    fingerprintSeq &+= 1
    let seq = fingerprintSeq
    if !silent { fingerprintLoading = true }
    let req = DaemonAuth.authorizedRequest(url: url, method: "GET", timeout: 10)

    DaemonAuth.localSession.dataTask(with: req) { [weak self] data, resp, _ in
      let http = resp as? HTTPURLResponse
      let parsed: FingerprintOverviewResponse? = (http?.statusCode == 200 && data != nil)
        ? (try? JSONDecoder().decode(FingerprintOverviewResponse.self, from: data!))
        : nil
      DispatchQueue.main.async { [weak self] in
        guard let self = self, self.fingerprintSeq == seq else { return }
        self.fingerprintLoading = false
        guard let parsed = parsed else {
          return
        }
        self.fingerprintOverview = parsed
      }
    }.resume()
  }

  func runFingerprintCheck(target: String, actionId: String, model: String? = nil, timeout: TimeInterval = 240) {
    guard fingerprintRunningAction == nil,
          let url = daemonUrl("/v1/fingerprint/run") else {
      return
    }
    var payload: [String: Any] = ["target": target]
    if let m = model?.trimmingCharacters(in: .whitespacesAndNewlines), !m.isEmpty {
      payload["model"] = m
    }
    guard let jsonData = try? JSONSerialization.data(withJSONObject: payload) else { return }

    fingerprintRunningAction = actionId
    fingerprintRunningTarget = target
    var req = DaemonAuth.authorizedRequest(url: url, method: "POST", timeout: timeout)
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.httpBody = jsonData

    DaemonAuth.localSession.dataTask(with: req) { [weak self] data, resp, err in
      DispatchQueue.main.async { [weak self] in
        guard let self = self else { return }
        self.fingerprintRunningAction = nil
        self.fingerprintRunningTarget = nil
        if let err = err {
          self.bannerIsError = true
          self.statusBanner = "检测请求失败：\(err.localizedDescription)"
          return
        }
        guard let http = resp as? HTTPURLResponse else {
          self.bannerIsError = true
          self.statusBanner = "后台服务无响应"
          return
        }
        let parsed = data.flatMap { try? JSONDecoder().decode(FingerprintRunResponse.self, from: $0) }
        if http.statusCode != 200 {
          self.bannerIsError = true
          self.statusBanner = parsed?.error ?? parsed?.run?.summary ?? "检测失败（HTTP \(http.statusCode)）"
          return
        }
        guard let parsed = parsed else {
          self.bannerIsError = true
          self.statusBanner = "检测响应解析失败"
          return
        }
        if let run = parsed.run {
          self.fingerprintLastCompletedRunId = run.id
          self.bannerIsError = !parsed.ok
          self.statusBanner = run.summary
        } else if let errMsg = parsed.error {
          self.bannerIsError = true
          self.statusBanner = errMsg
        } else {
          self.bannerIsError = false
          self.statusBanner = "检测完成"
        }
        self.fetchFingerprintOverview(silent: true)
      }
    }.resume()
  }

  func saveFingerprintEndpoint(name: String, protocolType: String, baseUrl: String, model: String, apiKey: String) {
    guard let url = daemonUrl("/v1/fingerprint/endpoints"),
          let jsonData = try? JSONSerialization.data(withJSONObject: [
            "name": name,
            "protocol": protocolType,
            "baseUrl": baseUrl,
            "model": model,
            "apiKey": apiKey,
          ]) else {
      return
    }
    var req = DaemonAuth.authorizedRequest(url: url, method: "POST", timeout: 8)
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.httpBody = jsonData

    DaemonAuth.localSession.dataTask(with: req) { [weak self] data, resp, err in
      DispatchQueue.main.async { [weak self] in
        guard let self = self else { return }
        if let err = err {
          self.bannerIsError = true
          self.statusBanner = "保存端点失败：\(err.localizedDescription)"
          return
        }
        struct SaveErrRes: Decodable { let ok: Bool?; let error: String? }
        let parsed = data.flatMap { try? JSONDecoder().decode(SaveErrRes.self, from: $0) }
        if let http = resp as? HTTPURLResponse, http.statusCode == 200, parsed?.ok != false {
          self.bannerIsError = false
          self.statusBanner = "已保存检测端点：\(name.isEmpty ? model : name)"
          self.fetchFingerprintOverview(silent: true)
        } else {
          self.bannerIsError = true
          self.statusBanner = parsed?.error ?? "保存端点失败，请检查 Base URL 与模型名"
        }
      }
    }.resume()
  }

  func deleteFingerprintEndpoint(id: String) {
    guard let url = daemonUrl("/v1/fingerprint/endpoints", query: [("id", id)]) else { return }
    let req = DaemonAuth.authorizedRequest(url: url, method: "DELETE", timeout: 6)
    DaemonAuth.localSession.dataTask(with: req) { [weak self] data, resp, err in
      DispatchQueue.main.async { [weak self] in
        guard let self = self else { return }
        if let err = err {
          self.bannerIsError = true
          self.statusBanner = "删除端点失败：\(err.localizedDescription)"
          return
        }
        struct DelRes: Decodable { let ok: Bool?; let error: String? }
        let http = resp as? HTTPURLResponse
        let parsed = data.flatMap { try? JSONDecoder().decode(DelRes.self, from: $0) }
        guard http?.statusCode == 200, parsed?.ok != false else {
          self.bannerIsError = true
          self.statusBanner = parsed?.error ?? "删除端点失败（HTTP \(http?.statusCode ?? 0)）"
          return
        }
        self.bannerIsError = false
        self.statusBanner = "已删除检测端点"
        self.fetchFingerprintOverview(silent: true)
      }
    }.resume()
  }
  func runAction(args: [String], successText: String, onSuccess: (() -> Void)? = nil) {
    guard !busy else { return }
    busy = true
    let openingClient = args.first == "open"
    let reconnectKeys = args.starts(with: ["open", "--pending"]) ? Array(args.dropFirst(2)) : []
    statusBanner = openingClient ? "正在打开客户端并检查连接…" : "正在处理…"
    inlineReconnectFeedback = nil
    if !reconnectKeys.isEmpty {
      let names = reconnectKeys.map { displayTitle(for: $0) }.joined(separator: "、")
      statusBanner = "正在重新打开 \(names) 并检查连接…"
      inlineReconnectFeedback = statusBanner
    }
    bannerIsError = false
    appsStatusSeq &+= 1
    let rt = runtime
    let port = daemonPort
    let clientTimeout = args.contains("--pending") ? Double(args.count - 2) * 30.0 + 5.0 : 35.0

    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
      let cliTimeout: TimeInterval = openingClient ? clientTimeout : 30.0
      let res = rt.runCli(args, timeoutSec: cliTimeout)
      if res.exitCode == 0 && (args.first == "install" || args.first == "start-daemon") {
        Self.waitForDaemonHealth(port: port)
      }
      let doc = openingClient ? nil : try? JSONDecoder().decode(
        DoctorResponse.self,
        from: Data(rt.runCli(["doctor", "--json"], timeoutSec: 12).stdout.utf8)
      )
      let stRes = rt.runCli(["status", "--json"], timeoutSec: 6)
      let st = stRes.stdout.data(using: .utf8).flatMap { try? JSONDecoder().decode(StatusResponse.self, from: $0) }
      let autostartEnabled = args.first == "uninstall" ? Self.detectAppAutostartEnabled() : nil

      DispatchQueue.main.async { [weak self] in
        guard let self = self else { return }
        self.busy = false
        if let autostart = autostartEnabled {
          self.launchAtLogin = autostart
        }
        if let doc = doc { self.applyDoctor(doc) }
        if let st = st { self.applyStatus(st) }
        if res.exitCode == 0 {
          self.bannerIsError = false
          self.statusBanner = successText
          onSuccess?()
        } else {
          self.bannerIsError = true
          let msg = res.stderr.trimmingCharacters(in: .whitespacesAndNewlines)
          self.statusBanner = msg.isEmpty ? "操作失败（退出码 \(res.exitCode)）" : msg
        }
        if !reconnectKeys.isEmpty {
          let results = reconnectKeys.map { key in
            let name = self.displayTitle(for: key)
            guard let entry = st?.apps[key] else { return "\(name) 状态未确认" }
            if let status = entry.inlineStatusText { return "\(name) \(status)" }
            if entry.running == false { return "\(name) 已关闭" }
            return "\(name) 待接入"
          }
          let summary = results.joined(separator: " · ")
          let detail = self.bannerIsError ? self.statusBanner : nil
          self.statusBanner = [summary, detail].compactMap { $0 }.joined(separator: "\n")
          self.inlineReconnectFeedback = self.statusBanner
        }
      }
    }
  }

  func generateSshSnippet() {
    let targetHost = sshHost.trimmingCharacters(in: .whitespacesAndNewlines)
    let args = targetHost.isEmpty ? ["ssh-info"] : ["ssh-info", targetHost]
    sshSnippetSeq &+= 1
    let seq = sshSnippetSeq
    let rt = runtime
    sshPreview = "正在生成配置预览…"
    sshOneLiner = ""

    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
      let res = rt.runCli(args, timeoutSec: 5)
      let out = res.exitCode == 0 ? res.stdout : res.stderr
      let lines = out.components(separatedBy: .newlines).map { $0.trimmingCharacters(in: .whitespaces) }
      let oneLiner = lines.last(where: { $0.hasPrefix("ssh ") }) ?? ""
      DispatchQueue.main.async { [weak self] in
        guard let self = self, self.sshSnippetSeq == seq else { return }
        self.sshPreview = out
        self.sshOneLiner = oneLiner
      }
    }
  }

  func applySshConfig(includeRemote: Bool) {
    let targetHost = sshHost.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !targetHost.isEmpty else {
      sshApplyIsError = true
      sshApplyStatus = "请先输入或选择一个远端 Host"
      return
    }
    guard !sshApplying else { return }
    sshApplying = true
    sshApplyStatus = includeRemote ? "正在写入本机 ~/.ssh/config 并通过 SSH 配置远端…" : "正在写入本机 ~/.ssh/config…"
    sshApplyIsError = false
    let rt = runtime

    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
      var args = ["ssh-apply", targetHost, "--json"]
      if includeRemote { args.insert("--remote", at: 2) }
      let res = rt.runCli(args, timeoutSec: 18)
      DispatchQueue.main.async { [weak self] in
        guard let self = self else { return }
        self.sshApplying = false
        if res.exitCode == 0 {
          self.sshApplyIsError = false
          DispatchQueue.global(qos: .utility).async { [weak self] in
            let hosts = MeterRuntime.readSshConfigHosts()
            DispatchQueue.main.async { [weak self] in
              self?.knownSshHosts = hosts
            }
          }
          self.sshApplyStatus = includeRemote
            ? "已完成：本机 ~/.ssh/config 与远端 \(targetHost) 的 ~/.cursor/hooks.json 均已自动配置"
            : "已安全写入本机 ~/.ssh/config（Host \(targetHost)），已自动保留原文件备份"
        } else {
          self.sshApplyIsError = true
          let errText = res.stderr.trimmingCharacters(in: .whitespacesAndNewlines)
          if includeRemote && !errText.isEmpty {
            self.sshApplyStatus = "远端免密 SSH 写入失败（可能需要交互登录或密码），请点击下方「复制远端单行命令」在终端执行。详情：\(errText)"
          } else {
            self.sshApplyStatus = errText.isEmpty ? "配置写入失败（退出码 \(res.exitCode)）" : errText
          }
        }
      }
    }
  }

  func openApplicationsFolder() {
    NSWorkspace.shared.open(URL(fileURLWithPath: "/Applications"))
  }

  func checkForUpdates() {
    guard !updateChecking, !updateDownloading else {
      showUpdateSheet = true
      return
    }
    availableUpdate = nil
    updateDownloadProgress = nil
    updateStage = .checking
    updateErrorDetail = nil
    updateDownloadedBytes = 0
    updateTotalBytes = 0
    updateSpeedBytesPerSec = nil
    showUpdateSheet = true
    guard let rawUrl = updateFeedUrl?.trimmingCharacters(in: .whitespacesAndNewlines),
          !rawUrl.isEmpty,
          let url = URL(string: rawUrl) else {
      updateChecking = false
      updateStage = .failed
      let msg = "当前是离线独立安装包。\n\n收到新版 .dmg 时直接拖入「应用程序」覆盖原软件并打开一次，后台与扩展就会自动完成更新。"
      updateErrorDetail = msg
      updateStatusText = msg
      return
    }

    updateChecking = true
    updateStatusText = "正在检查更新…"
    let curVersion = self.version

    if let ghApiUrl = UpdateChecker.githubApiLatestUrl(from: url) {
      var apiReq = URLRequest(url: ghApiUrl, timeoutInterval: 10)
      apiReq.setValue("Wick/\(curVersion)", forHTTPHeaderField: "User-Agent")
      apiReq.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
      URLSession.shared.dataTask(with: apiReq) { [weak self] data, resp, _ in
        DispatchQueue.main.async { [weak self] in
          guard let self = self else { return }
          if let http = resp as? HTTPURLResponse, (200...299).contains(http.statusCode),
             let data = data {
            switch UpdateChecker.parseReleaseJson(data, currentVersion: curVersion) {
            case .updateAvailable(let info):
              self.updateChecking = false
              self.availableUpdate = info
              self.updateStage = .available
              self.updateTotalBytes = info.assetSizeBytes ?? 0
              self.updateStatusText = "发现新版本 v\(info.version)（当前 v\(curVersion)）"
              return
            case .upToDate(let v):
              self.updateChecking = false
              self.updateStage = .upToDate
              self.updateStatusText = "当前已是最新版本（v\(v)）。"
              return
            case .invalidResponse:
              break
            }
          }
          self.checkUpdateFallback(url: url, curVersion: curVersion)
        }
      }.resume()
      return
    }

    checkUpdateFallback(url: url, curVersion: curVersion)
  }

  func checkUpdateFallback(url: URL, curVersion: String) {
    var req = URLRequest(url: url, timeoutInterval: 10)
    req.setValue("Wick/\(curVersion)", forHTTPHeaderField: "User-Agent")
    req.setValue("application/json", forHTTPHeaderField: "Accept")
    let trimmedPath = url.path.hasSuffix("/") && url.path.count > 1
      ? String(url.path.dropLast())
      : url.path
    let lowerHost = url.host?.lowercased() ?? ""
    let isGithubReleasesLatest =
      (lowerHost == "github.com" || lowerHost == "www.github.com") && trimmedPath.hasSuffix("/releases/latest")
    if isGithubReleasesLatest {
      req.httpMethod = "HEAD"
    }

    URLSession.shared.dataTask(with: req) { [weak self] data, resp, err in
      DispatchQueue.main.async { [weak self] in
        guard let self = self else { return }
        self.updateChecking = false
        if let err = err {
          let msg = "检查更新失败：\(err.localizedDescription)"
          self.updateStage = .failed
          self.updateErrorDetail = msg
          self.updateStatusText = msg
          return
        }

        if isGithubReleasesLatest {
          guard let finalUrl = (resp as? HTTPURLResponse)?.url else {
            let msg = "无法解析最新版本页面。"
            self.updateStage = .failed
            self.updateErrorDetail = msg
            self.updateStatusText = msg
            return
          }
          guard finalUrl.scheme?.lowercased() == "https",
                let finalHost = finalUrl.host?.lowercased(),
                finalHost == "github.com" || finalHost == "www.github.com" else {
            let msg = "更新源重定向到不受信任的地址。"
            self.updateStage = .failed
            self.updateErrorDetail = msg
            self.updateStatusText = msg
            return
          }
          let abs = finalUrl.absoluteString
          guard let range = abs.range(of: "/releases/tag/") else {
            let msg = "当前仓库尚未发布 GitHub Release（当前运行 v\(curVersion)）。"
            self.updateStage = .failed
            self.updateErrorDetail = msg
            self.updateStatusText = msg
            return
          }
          let rawPart = String(abs[range.upperBound...])
          let cleanTag = rawPart
            .split(separator: "?", maxSplits: 1).first
            .flatMap { $0.split(separator: "#", maxSplits: 1).first }
            .map { $0.trimmingCharacters(in: CharacterSet(charactersIn: "/ \t\r\n")) } ?? ""
          let remoteVer = cleanTag.trimmingCharacters(in: CharacterSet(charactersIn: "vV "))
          let repoPrefix = String(abs[..<range.lowerBound])
          if remoteVer.isEmpty || cleanTag.contains("/") || cleanTag.contains("..") {
            let msg = "当前仓库尚未发布有效版本标签。"
            self.updateStage = .failed
            self.updateErrorDetail = msg
            self.updateStatusText = msg
            return
          }
          if UpdateChecker.compareSemver(remoteVer, curVersion) > 0 {
            let dlUrl = "\(repoPrefix)/releases/download/\(cleanTag)/Wick-\(remoteVer)-arm64.dmg"
            let sha256Url = "\(dlUrl).sha256"
            self.availableUpdate = UpdateReleaseInfo(
              version: remoteVer,
              downloadUrl: dlUrl,
              notes: "",
              sha256Url: sha256Url,
              releasePageUrl: abs
            )
            self.updateStage = .available
            self.updateTotalBytes = 0
            self.updateStatusText = "发现新版本 v\(remoteVer)（当前 v\(curVersion)）"
          } else {
            self.updateStage = .upToDate
            self.updateStatusText = "当前已是最新版本（v\(curVersion)）。"
          }
          return
        }

        guard let data = data else {
          let msg = "更新源未返回数据。"
          self.updateStage = .failed
          self.updateErrorDetail = msg
          self.updateStatusText = msg
          return
        }
        switch UpdateChecker.parseReleaseJson(data, currentVersion: curVersion) {
        case .updateAvailable(let info):
          self.availableUpdate = info
          self.updateStage = .available
          self.updateTotalBytes = info.assetSizeBytes ?? 0
          self.updateStatusText = "发现新版本 v\(info.version)（当前 v\(curVersion)）"
        case .upToDate(let v):
          self.updateStage = .upToDate
          self.updateStatusText = "当前已是最新版本（v\(v)）。"
        case .invalidResponse(let msg):
          self.updateStage = .failed
          self.updateErrorDetail = msg
          self.updateStatusText = msg
        }
      }
    }.resume()
  }

  func openUpdateReleasePage() {
    let raw = availableUpdate?.releasePageUrl
      ?? updateFeedUrl
      ?? "https://github.com/shadow-qw/wick/releases/latest"
    if let url = URL(string: raw), url.scheme?.lowercased() == "https" {
      NSWorkspace.shared.open(url)
    }
  }

  func openUpdateDirectDownload() {
    if let raw = availableUpdate?.downloadUrl,
       let url = URL(string: raw),
       url.scheme?.lowercased() == "https" {
      NSWorkspace.shared.open(url)
      return
    }
    openUpdateReleasePage()
  }

  func cancelUpdateDownload() {
    guard updateStage == .downloading else { return }
    activeUpdateDownloader?.cancel()
    activeUpdateDownloader = nil
    updateDownloading = false
    updateDownloadProgress = nil
    updateSpeedBytesPerSec = nil
    updateStage = .cancelled
    updateStatusText = "已取消下载，你可以随时重新开始或改用浏览器下载。"
  }

  func downloadAndOpenUpdate(_ info: UpdateReleaseInfo) {
    guard !updateDownloading,
          let url = URL(string: info.downloadUrl),
          url.scheme?.lowercased() == "https" else { return }
    guard let downloadsDir = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first else {
      updateStage = .failed
      updateErrorDetail = "无法定位「下载」文件夹。"
      updateStatusText = "无法定位「下载」文件夹。"
      return
    }
    let knownTotalBytes = info.assetSizeBytes ?? 0
    updateDownloading = true
    updateStage = .downloading
    updateErrorDetail = nil
    updateDownloadedBytes = 0
    updateTotalBytes = knownTotalBytes
    updateDownloadProgress = knownTotalBytes > 0 ? 0.0 : nil
    updateSpeedBytesPerSec = nil
    updateStatusText = "正在下载 v\(info.version) 安装包…"

    let bundleUrl = Bundle.main.bundleURL
    let canSelfReplace =
      !runtime.runningFromDmg &&
      bundleUrl.path.hasSuffix(".app") &&
      FileManager.default.isWritableFile(atPath: bundleUrl.deletingLastPathComponent().path)

    let dmgFilename = CookieUtils.sanitizedDmgFilename(urlLastPathComponent: url.lastPathComponent, version: info.version)
    let assetFilename = dmgFilename
    let dest = downloadsDir.appendingPathComponent(dmgFilename)

    let downloader = UpdateDownloader(
      url: url,
      destinationUrl: dest,
      userAgent: "Wick/\(self.version)",
      onProgress: { [weak self] written, expected, speed in
        DispatchQueue.main.async { [weak self] in
          guard let self = self, self.updateStage == .downloading else { return }
          self.updateDownloadedBytes = written
          let resolvedTotal = expected > 0 ? expected : (info.assetSizeBytes ?? 0)
          self.updateTotalBytes = resolvedTotal
          if resolvedTotal > 0 {
            self.updateDownloadProgress = min(1.0, max(0.0, Double(written) / Double(resolvedTotal)))
          } else {
            self.updateDownloadProgress = nil
          }
          if let speed = speed {
            self.updateSpeedBytesPerSec = speed
          }
        }
      },
      onFinish: { [weak self] result in
        DispatchQueue.main.async { [weak self] in
          guard let self = self else { return }
          self.activeUpdateDownloader = nil

          switch result {
          case .failure(let err):
            let nsErr = err as NSError
            if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled {
              return
            }
            let msg = "下载失败：\(err.localizedDescription)"
            self.updateDownloading = false
            self.updateDownloadProgress = nil
            self.updateSpeedBytesPerSec = nil
            self.updateStage = .failed
            self.updateErrorDetail = msg
            self.updateStatusText = msg

          case .success(let downloadedUrl):
            guard self.updateStage == .downloading else {
              try? FileManager.default.removeItem(at: downloadedUrl)
              return
            }
            self.updateStage = .verifying
            self.updateDownloadProgress = nil
            self.updateSpeedBytesPerSec = nil
            self.updateStatusText = "正在校验安装包完整性（SHA-256）…"

            // Run SHA-256 verification and hdiutil/ditto off the main thread.
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
              guard let self = self else { return }
              let fileSize = (try? FileManager.default.attributesOfItem(atPath: downloadedUrl.path)[.size] as? NSNumber)?.int64Value ?? 0
              guard fileSize >= 1_000_000 else {
                try? FileManager.default.removeItem(at: downloadedUrl)
                let msg = "下载文件异常（仅 \(MeterFormat.bytes(fileSize))，不足 1 MB），可能是网络代理拦截或更新源链接失效。请重试或改用浏览器下载。"
                DispatchQueue.main.async {
                  self.updateDownloading = false
                  self.updateDownloadProgress = nil
                  self.updateSpeedBytesPerSec = nil
                  self.updateStage = .failed
                  self.updateErrorDetail = msg
                  self.updateStatusText = msg
                }
                return
              }

              if let shaErr = Self.verifyDownloadedDmgSha256IfAvailable(dest: downloadedUrl, filename: assetFilename, info: info) {
                try? FileManager.default.removeItem(at: downloadedUrl)
                DispatchQueue.main.async {
                  self.updateDownloading = false
                  self.updateDownloadProgress = nil
                  self.updateSpeedBytesPerSec = nil
                  self.updateStage = .failed
                  self.updateErrorDetail = shaErr
                  self.updateStatusText = shaErr
                }
                return
              }

              if canSelfReplace {
                DispatchQueue.main.async {
                  self.updateStage = .installing
                  self.updateDownloadProgress = 1.0
                  self.updateStatusText = "校验通过，正在解压安装 v\(info.version) 并准备重启…"
                }
                if let errMsg = Self.installAppUpdateAndRelaunch(dmgUrl: downloadedUrl, targetAppUrl: bundleUrl) {
                  let msg = "自动覆盖失败（\(errMsg)），已保存到「下载」并打开安装包。"
                  DispatchQueue.main.async {
                    self.updateDownloading = false
                    self.updateDownloadProgress = nil
                    self.updateSpeedBytesPerSec = nil
                    self.updateStage = .failed
                    self.updateErrorDetail = msg
                    self.updateStatusText = msg
                    NSWorkspace.shared.open(downloadedUrl)
                  }
                } else {
                  DispatchQueue.main.async {
                    self.terminateForUpdateRelaunch()
                  }
                }
                return
              }

              DispatchQueue.main.async {
                self.updateDownloading = false
                self.updateDownloadProgress = nil
                self.updateSpeedBytesPerSec = nil
                self.updateStage = .completedManualOpen
                self.updateStatusText = "已下载到「下载」文件夹并打开安装包，拖入「应用程序」覆盖即可。"
                NSWorkspace.shared.open(downloadedUrl)
              }
            }
          }
        }
      }
    )

    activeUpdateDownloader = downloader
    downloader.start()
  }

  nonisolated static func verifyDownloadedDmgSha256IfAvailable(
    dest: URL,
    filename: String,
    info: UpdateReleaseInfo
  ) -> String? {
    let hasDeclaredChecksum = (info.expectedSha256 != nil) || (info.sha256Url != nil)
    if !hasDeclaredChecksum {
      return "更新源未提供 SHA-256 校验值，已拒绝自动安装（请手动在发布页核验）。"
    }
    var expected = info.expectedSha256?.lowercased()
    if expected == nil, let shaUrlStr = info.sha256Url {
      guard let shaUrl = URL(string: shaUrlStr),
            shaUrl.scheme?.lowercased() == "https" else {
        return "无法获取或解析安装包 SHA-256 校验文件，已中止更新。"
      }
      let config = URLSessionConfiguration.ephemeral
      config.timeoutIntervalForRequest = 10
      config.timeoutIntervalForResource = 12
      let session = URLSession(configuration: config)
      defer { session.finishTasksAndInvalidate() }

      let sem = DispatchSemaphore(value: 0)
      var fetchedText: String? = nil
      var req = URLRequest(url: shaUrl, timeoutInterval: 10)
      req.setValue("Wick/\(info.version)", forHTTPHeaderField: "User-Agent")
      let task = session.dataTask(with: req) { data, resp, _ in
        if let http = resp as? HTTPURLResponse, (200...299).contains(http.statusCode),
           let data = data {
          fetchedText = String(data: data, encoding: .utf8)
        }
        sem.signal()
      }
      task.resume()
      if sem.wait(timeout: .now() + 12) == .timedOut {
        task.cancel()
        return "获取安装包 SHA-256 校验文件超时，已中止更新。"
      }
      if let text = fetchedText {
        expected = UpdateChecker.parseSha256Checksum(from: text, filename: filename)
      }
    }
    guard let expectedHash = expected, expectedHash.count == 64 else {
      return "无法获取或解析安装包 SHA-256 校验文件，已中止更新。"
    }
    guard let actualHash = try? UpdateChecker.sha256Hex(ofFileAt: dest) else {
      return "无法计算安装包 SHA-256 校验值，已中止更新。"
    }
    if actualHash.lowercased() != expectedHash.lowercased() {
      return "安装包 SHA-256 校验不匹配，已中止更新。"
    }
    return nil
  }

  nonisolated static func runSync(_ launchPath: String, _ args: [String], timeoutSec: TimeInterval = 60) -> Int32 {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: launchPath)
    p.arguments = args
    p.standardOutput = FileHandle.nullDevice
    p.standardError = FileHandle.nullDevice
    let group = DispatchGroup()
    group.enter()
    p.terminationHandler = { _ in group.leave() }
    do {
      try p.run()
    } catch {
      group.leave()
      return -1
    }
    if group.wait(timeout: .now() + timeoutSec) == .timedOut {
      if p.isRunning { p.terminate() }
      if group.wait(timeout: .now() + 1.0) == .timedOut && p.isRunning {
        kill(p.processIdentifier, SIGKILL)
        _ = group.wait(timeout: .now() + 0.5)
      }
      return -1
    }
    return p.terminationStatus
  }

  nonisolated static func detachDmg(at mntPath: String) {
    if runSync("/usr/bin/hdiutil", ["detach", mntPath, "-quiet"], timeoutSec: 15) != 0 {
      _ = runSync("/usr/bin/hdiutil", ["detach", mntPath, "-force", "-quiet"], timeoutSec: 15)
    }
  }

  nonisolated static func codesignTeamIdentifier(at appUrl: URL) -> String? {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/usr/bin/codesign")
    p.arguments = ["-dv", "--verbose=2", appUrl.path]
    let errPipe = Pipe()
    p.standardOutput = FileHandle.nullDevice
    p.standardError = errPipe
    do {
      try p.run()
    } catch {
      return nil
    }
    let errData = errPipe.fileHandleForReading.readDataToEndOfFile()
    p.waitUntilExit()
    guard let text = String(data: errData, encoding: .utf8) else { return nil }
    for rawLine in text.components(separatedBy: .newlines) {
      let line = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
      if line.hasPrefix("TeamIdentifier=") {
        let val = String(line.dropFirst("TeamIdentifier=".count)).trimmingCharacters(in: .whitespacesAndNewlines)
        if !val.isEmpty && val.lowercased() != "not set" {
          return val
        }
      }
    }
    return nil
  }

  nonisolated static func installAppUpdateAndRelaunch(dmgUrl: URL, targetAppUrl: URL) -> String? {
    let fm = FileManager.default
    let stageDir = fm.temporaryDirectory.appendingPathComponent("ai-turn-meter-upd-\(UUID().uuidString)", isDirectory: true)
    let mntDir = stageDir.appendingPathComponent("mnt", isDirectory: true)

    do {
      try fm.createDirectory(at: mntDir, withIntermediateDirectories: true)
    } catch {
      return "准备更新目录失败"
    }

    let attachRc = runSync("/usr/bin/hdiutil", ["attach", "-nobrowse", "-readonly", "-mountpoint", mntDir.path, dmgUrl.path])
    guard attachRc == 0 else {
      try? fm.removeItem(at: stageDir)
      return "挂载镜像失败"
    }

    var resolvedSrcApp: URL? = nil
    for appName in ["Wick.app", "AI Turn Meter.app"] {
      let candidate = mntDir.appendingPathComponent(appName, isDirectory: true)
      let isSymlink = (try? candidate.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) == true
      if !isSymlink && fm.fileExists(atPath: candidate.appendingPathComponent("Contents/MacOS/AITurnMeter").path) {
        resolvedSrcApp = candidate
        break
      }
    }
    guard let srcApp = resolvedSrcApp else {
      detachDmg(at: mntDir.path)
      try? fm.removeItem(at: stageDir)
      return "安装包内未找到有效应用文件"
    }
    let stagedApp = stageDir.appendingPathComponent(srcApp.lastPathComponent, isDirectory: true)

    let copyRc = runSync("/usr/bin/ditto", [srcApp.path, stagedApp.path])
    detachDmg(at: mntDir.path)
    try? fm.removeItem(at: mntDir)

    guard copyRc == 0 else {
      try? fm.removeItem(at: stageDir)
      return "解压新版应用失败"
    }

    guard runSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", stagedApp.path], timeoutSec: 20) == 0 else {
      try? fm.removeItem(at: stageDir)
      return "新版应用签名校验失败，已中止更新"
    }
    let expectedBundleId = Bundle.main.bundleIdentifier ?? "com.local.ai-turn-meter.app"
    let stagedInfo = NSDictionary(contentsOf: stagedApp.appendingPathComponent("Contents/Info.plist"))
    let stagedBundleId = stagedInfo?["CFBundleIdentifier"] as? String
    guard stagedBundleId == expectedBundleId else {
      try? fm.removeItem(at: stageDir)
      return "新版应用 Bundle ID 不匹配，已中止更新"
    }
    if let currentTeam = codesignTeamIdentifier(at: targetAppUrl),
       codesignTeamIdentifier(at: stagedApp) != currentTeam {
      try? fm.removeItem(at: stageDir)
      return "新版应用签名团队标识不匹配，已中止更新"
    }

    let pid = ProcessInfo.processInfo.processIdentifier
    let daemonPlistPath = (NSHomeDirectory() as NSString)
      .appendingPathComponent("Library/LaunchAgents/com.local.ai-turn-meter.daemon.plist")
    let script = #"""
    target="${3%/}"
    updating="${target}.updating"
    backup="${target}.backup"
    uid="$(/usr/bin/id -u)"
    plist="$5"
    dmgPath="$6"

    i=0
    while kill -0 "$1" 2>/dev/null && [ "$i" -lt 150 ]; do
      sleep 0.1
      i=$((i + 1))
    done
    sleep 0.2

    rm -rf "$updating"
    if ! /usr/bin/ditto "$2" "$updating"; then
      rm -rf "$updating" "$4"
      exit 1
    fi
    /usr/bin/xattr -dr com.apple.quarantine "$updating" >/dev/null 2>&1 || true

    /bin/launchctl bootout "gui/${uid}/com.local.ai-turn-meter.daemon" >/dev/null 2>&1 || \
      ([ -n "$plist" ] && [ -f "$plist" ] && /bin/launchctl bootout "gui/${uid}" "$plist" >/dev/null 2>&1) || true
    w=0
    while /bin/launchctl print "gui/${uid}/com.local.ai-turn-meter.daemon" >/dev/null 2>&1 && [ "$w" -lt 25 ]; do
      sleep 0.1
      w=$((w + 1))
    done
    sleep 0.3

    rm -rf "$backup"
    if [ -e "$target" ]; then
      if ! /bin/mv "$target" "$backup"; then
        rm -rf "$updating" "$4"
        if [ -n "$plist" ] && [ -f "$plist" ]; then
          /bin/launchctl bootstrap "gui/${uid}" "$plist" >/dev/null 2>&1 || true
        fi
        exit 1
      fi
    fi

    if ! /bin/mv "$updating" "$target"; then
      if [ -e "$backup" ] && [ ! -e "$target" ]; then
        /bin/mv "$backup" "$target" >/dev/null 2>&1 || true
      fi
      rm -rf "$updating" "$4"
      if [ -n "$plist" ] && [ -f "$plist" ]; then
        /bin/launchctl bootstrap "gui/${uid}" "$plist" >/dev/null 2>&1 || true
      fi
      exit 1
    fi

    rm -rf "$backup" "$4" "$dmgPath"
    if [ -n "$plist" ] && [ -f "$plist" ]; then
      /bin/launchctl bootstrap "gui/${uid}" "$plist" >/dev/null 2>&1 || true
    fi
    /usr/bin/open -n "$target"
    """#
    let launcher = Process()
    launcher.executableURL = URL(fileURLWithPath: "/usr/bin/nohup")
    launcher.arguments = [
      "/bin/zsh", "-c", script, "atm-updater",
      "\(pid)", stagedApp.path, targetAppUrl.path, stageDir.path, daemonPlistPath, dmgUrl.path,
    ]
    launcher.standardInput = FileHandle.nullDevice
    launcher.standardOutput = FileHandle.nullDevice
    launcher.standardError = FileHandle.nullDevice
    do {
      try launcher.run()
    } catch {
      try? fm.removeItem(at: stageDir)
      return "启动替换脚本失败"
    }

    return nil
  }

  func terminateForUpdateRelaunch() {
    showUpdateSheet = false
    updateDownloading = false
    CostHistoryFlyoutController.shared.hideImmediately()
    for win in NSApp.windows {
      while let sheet = win.attachedSheet {
        win.endSheet(sheet)
      }
      win.orderOut(nil)
    }
    NSApp.stopModal()
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) {
      NSApp.terminate(nil)
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.9) {
      exit(0)
    }
  }

}
