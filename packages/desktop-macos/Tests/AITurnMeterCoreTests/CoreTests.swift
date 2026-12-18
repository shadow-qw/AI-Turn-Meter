import Foundation
import Testing
@testable import AITurnMeterCore

@Suite("AITurnMeterCore Tests")
struct AITurnMeterCoreTests {
  @Test("Inline status distinguishes missing ports, pending pages and actual mounted replies")
  func inlinePageStatus() throws {
    func entry(_ fields: String) throws -> StatusAppEntry {
      let json = #"{"name":"Cursor","installed":true,"running":true,"# + fields + "}"
      return try JSONDecoder().decode(StatusAppEntry.self, from: Data(json.utf8))
    }
    #expect(try entry(#""cdpPort":null"#).needsInlineRestart)
    #expect(try !entry(#""cdpListeningPort":47922"#).needsInlineRestart)
    #expect(try entry(#""cdpPort":47922"#).inlineStatusText == "调试页已就绪，等待页面回报")
    #expect(try entry(#""cdpPort":47922,"inlinePages":[{"replyCount":0,"mountedCount":0}]"#).inlineStatusText == "等待识别回复操作栏")
    let unmatched = try entry(#""cdpPort":47922,"inlinePages":[{"replyCount":2,"mountedCount":0}]"#)
    #expect(unmatched.inlineStatusText == "2 条回复待匹配")
    let partial = try entry(#""cdpPort":47922,"inlinePages":[{"replyCount":3,"mountedCount":2},null]"#)
    #expect(partial.inlineStatusText == "1/2 页已回报 · 胶囊已挂载 2/3")
  }

  @Test("Claude plugin status decodes cleanly and formats enabled, foreign, and disabled states")
  func claudePluginStatusFormatting() throws {
    func entry(_ pluginJson: String?) throws -> StatusAppEntry {
      let extra = pluginJson.map { #","claudePlugin":"# + $0 } ?? ""
      let json = #"{"name":"Claude","installed":true,"running":true"# + extra + "}"
      return try JSONDecoder().decode(StatusAppEntry.self, from: Data(json.utf8))
    }

    #expect(try entry(nil).claudePluginStatusText == nil)

    let deployed = try entry(#"{"enabled":true,"sourceAvailable":true,"targetCount":2,"installedCount":2,"managedCount":2,"foreignCount":0,"targets":[{"key":"claude-code","name":"Claude Code","configRootExists":true,"installed":true,"managed":true,"packageVersion":"0.2.42"}]}"#)
    #expect(deployed.claudePluginStatusText == "已部署 · 新会话生效")
    #expect(deployed.claudePluginDetail == "Claude Code：已部署 v0.2.42")

    let mixed = try entry(#"{"enabled":true,"sourceAvailable":true,"targetCount":2,"installedCount":2,"managedCount":1,"foreignCount":1}"#)
    #expect(mixed.claudePluginStatusText == "已部署 1/2 · 1 处未接管")

    let off = try entry(#"{"enabled":false,"sourceAvailable":true,"targetCount":2,"installedCount":0,"managedCount":0,"foreignCount":0}"#)
    #expect(off.claudePluginStatusText == "已关闭 · 新会话生效")

    let offForeign = try entry(#"{"enabled":false,"sourceAvailable":true,"targetCount":1,"installedCount":1,"managedCount":0,"foreignCount":1}"#)
    #expect(offForeign.claudePluginStatusText == "已关闭 · 保留外部同名插件")

    let noRoot = try entry(#"{"enabled":true,"sourceAvailable":true,"targetCount":0,"installedCount":0,"managedCount":0,"foreignCount":0}"#)
    #expect(noRoot.claudePluginStatusText == "未检测到 Claude 配置目录")
  }

  @Test("DaemonSSEParser handles chunked CRLF, comments, and multi-line data")
  func sseParserChunkedCRLFAndComments() {
    var parser = DaemonSSEParser()

    let chunk1 = Data(": keepalive\r\n\r\nevent: state\r\ndata: {\"master".utf8)
    let ev1 = parser.feed(chunk1)
    #expect(ev1.isEmpty)

    let chunk2 = Data("Enabled\":true}\r\n\r\nevent: turn\ndata: {\"tool\":\"codex\"}\n\n".utf8)
    let ev2 = parser.feed(chunk2)
    #expect(ev2.count == 2)
    #expect(ev2[0] == SSEEvent(event: "state", data: "{\"masterEnabled\":true}"))
    #expect(ev2[1] == SSEEvent(event: "turn", data: "{\"tool\":\"codex\"}"))

    let chunk3 = Data("data: line1\ndata: line2\n\n".utf8)
    let ev3 = parser.feed(chunk3)
    #expect(ev3 == [SSEEvent(event: "message", data: "line1\nline2")])
  }

  @Test("DaemonSSEParser preserves split multi-byte UTF-8 Chinese characters across chunks and resets cleanly")
  func sseParserSplitMultibyteUTF8AndReset() {
    var parser = DaemonSSEParser()

    let payload = "event: turn\r\ndata: {\"title\":\"中文配额提醒🚀\",\"note\":\"跨分片字节\"}\r\n\r\n"
    let rawBytes = Array(payload.utf8)

    // Find a 3-byte Chinese character ("中" = 0xE4 0xB8 0xAD) and split right through all 3 bytes across 3 chunks,
    // plus split a 4-byte emoji ("🚀" = 0xF0 0x9F 0x9A 0x80) and CRLF ("\r\n") across chunk boundaries.
    let zhongIndex = rawBytes.firstIndex(of: 0xE4)!
    let emojiIndex = rawBytes.firstIndex(of: 0xF0)!
    let lastCrIndex = rawBytes.lastIndex(of: 0x0D)!

    let c1 = Data(rawBytes[0..<(zhongIndex + 1)])           // ends after byte 1 of "中"
    let c2 = Data(rawBytes[(zhongIndex + 1)..<(zhongIndex + 2)]) // byte 2 of "中" alone
    let c3 = Data(rawBytes[(zhongIndex + 2)..<(emojiIndex + 2)]) // byte 3 of "中" .. first 2 bytes of "🚀"
    let c4 = Data(rawBytes[(emojiIndex + 2)..<(lastCrIndex + 1)]) // remaining bytes of "🚀" .. trailing "\r"
    let c5 = Data(rawBytes[(lastCrIndex + 1)...])           // final "\n"

    #expect(parser.feed(c1).isEmpty)
    #expect(parser.feed(c2).isEmpty)
    #expect(parser.feed(c3).isEmpty)
    #expect(parser.feed(c4).isEmpty)

    let events = parser.feed(c5)
    #expect(events.count == 1)
    #expect(events[0] == SSEEvent(event: "turn", data: "{\"title\":\"中文配额提醒🚀\",\"note\":\"跨分片字节\"}"))

    // Partial incomplete UTF-8 bytes and event header must be cleared by reset()
    #expect(parser.feed(Data([0x65, 0x76, 0x65, 0x6E, 0x74, 0x3A, 0x20, 0x73, 0x74, 0x61, 0x74, 0x65, 0x0A, 0x64, 0x61, 0x74, 0x61, 0x3A, 0x20, 0xE4])).isEmpty)
    parser.reset()
    let afterReset = parser.feed(Data("data: ok\n\n".utf8))
    #expect(afterReset == [SSEEvent(event: "message", data: "ok")])
  }

  @Test("Semver comparison and GitHub Releases API URL derivation")
  func semverComparisonAndGithubUrlDerivation() {
    #expect(UpdateChecker.compareSemver("v0.2.26", "0.2.25") == 1)
    #expect(UpdateChecker.compareSemver("0.2.25", "v0.2.25") == 0)
    #expect(UpdateChecker.compareSemver("0.2.24", "0.2.25") == -1)
    #expect(UpdateChecker.compareSemver("1.0", "0.9.9") == 1)
    #expect(UpdateChecker.compareSemver("0.2.31-beta.1", "0.2.30") == 1)
    #expect(UpdateChecker.compareSemver("0.2.31", "0.2.31-beta.1") == 1)
    #expect(UpdateChecker.compareSemver("0.2.31-beta.2", "0.2.31-beta.1") == 1)
    #expect(UpdateChecker.compareSemver("0.2.31+build1", "0.2.31") == 0)

    let latestUrl = URL(string: "https://github.com/shadow-qw/wick/releases/latest")!
    #expect(
      UpdateChecker.githubApiLatestUrl(from: latestUrl)?.absoluteString
        == "https://api.github.com/repos/shadow-qw/wick/releases/latest"
    )
    let customFeed = URL(string: "https://updates.example.com/latest.json")!
    #expect(UpdateChecker.githubApiLatestUrl(from: customFeed) == nil)
  }

  @Test("parseReleaseJson picks arm64 dmg and matching sha256 asset")
  func parseReleaseJsonPicksArm64DmgAndSha256() throws {
    let payload: [String: Any] = [
      "tag_name": "v0.3.2",
      "html_url": "https://github.com/shadow-qw/wick/releases/tag/v0.3.2",
      "url": "https://api.github.com/repos/shadow-qw/wick/releases/987654",
      "body": "- Fix SSE reconnect\n- Add SHA-256 check",
      "assets": [
        [
          "name": "ai-turn-meter-0.3.2.tar.gz",
          "browser_download_url": "https://example.com/ai-turn-meter-0.3.2.tar.gz",
        ],
        [
          "name": "Wick-0.3.2-x86_64.dmg",
          "browser_download_url": "https://example.com/Wick-0.3.2-x86_64.dmg",
        ],
        [
          "name": "Wick-0.3.2-arm64.dmg",
          "size": 48_555_137,
          "browser_download_url": "https://example.com/Wick-0.3.2-arm64.dmg",
        ],
        [
          "name": "Wick-0.3.2-arm64.dmg.sha256",
          "browser_download_url": "https://example.com/Wick-0.3.2-arm64.dmg.sha256",
        ],
      ],
    ]
    let data = try JSONSerialization.data(withJSONObject: payload)
    let outcome = UpdateChecker.parseReleaseJson(data, currentVersion: "0.3.1")
    guard case .updateAvailable(let info) = outcome else {
      Issue.record("Expected .updateAvailable, got \(outcome)")
      return
    }
    #expect(info.version == "0.3.2")
    #expect(info.downloadUrl == "https://example.com/Wick-0.3.2-arm64.dmg")
    #expect(info.sha256Url == "https://example.com/Wick-0.3.2-arm64.dmg.sha256")
    #expect(info.notes == "- Fix SSE reconnect\n- Add SHA-256 check")
    #expect(info.assetSizeBytes == 48_555_137)
    #expect(info.releasePageUrl == "https://github.com/shadow-qw/wick/releases/tag/v0.3.2")

    let flatPayload: [String: Any] = [
      "version": "0.3.3",
      "url": "https://example.com/app.dmg",
    ]
    let flatData = try JSONSerialization.data(withJSONObject: flatPayload)
    let flatOutcome = UpdateChecker.parseReleaseJson(flatData, currentVersion: "0.3.2")
    guard case .updateAvailable(let flatInfo) = outcomeOrFlat(flatOutcome) else {
      Issue.record("Expected .updateAvailable for flat feed, got \(flatOutcome)")
      return
    }
    #expect(flatInfo.version == "0.3.3")
    #expect(flatInfo.downloadUrl == "https://example.com/app.dmg")

    let upToDate = UpdateChecker.parseReleaseJson(data, currentVersion: "0.3.2")
    #expect(upToDate == .upToDate(currentVersion: "0.3.2"))
  }

  private func outcomeOrFlat(_ o: UpdateCheckOutcome) -> UpdateCheckOutcome { o }

  @Test("parseSha256Checksum handles single-file and SHA256SUMS.txt and sha256Hex matches")
  func parseSha256ChecksumAndHashing() throws {
    let hashA = String(repeating: "a", count: 64)
    let hashB = String(repeating: "b", count: 64)

    let singleLine = "\(hashA)  Wick-0.3.2-arm64.dmg\n"
    #expect(
      UpdateChecker.parseSha256Checksum(from: singleLine, filename: "Wick-0.3.2-arm64.dmg") == hashA
    )

    let sumsTxt = """
    \(hashA)  ai-turn-meter-0.3.2.tar.gz
    \(hashB) *Wick-0.3.2-arm64.dmg
    """
    #expect(
      UpdateChecker.parseSha256Checksum(from: sumsTxt, filename: "Wick-0.3.2-arm64.dmg") == hashB
    )
    #expect(
      UpdateChecker.parseSha256Checksum(from: hashA.uppercased(), filename: "anything.dmg") == hashA
    )

    let tmpDir = FileManager.default.temporaryDirectory.appendingPathComponent("atm-sha-test-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tmpDir) }

    let sampleFile = tmpDir.appendingPathComponent("sample.bin")
    let sampleData = Data("ai-turn-meter-sha256-payload".utf8)
    try sampleData.write(to: sampleFile)
    #expect(try UpdateChecker.sha256Hex(ofFileAt: sampleFile) == UpdateChecker.sha256Hex(of: sampleData))
  }

  @Test("MeterFormat and DaemonAuth formatters and token headers")
  func meterFormatAndDaemonAuth() throws {
    #expect(MeterFormat.tokens(nil) == "N/A")
    #expect(MeterFormat.tokens(999) == "999")
    #expect(MeterFormat.tokens(1500) == "1.5k")
    #expect(MeterFormat.tokens(999_950) == "1M")
    #expect(MeterFormat.tokens(2_000_000) == "2M")
    #expect(MeterFormat.tokens(1_851_610_000) == "1.85B")
    #expect(MeterFormat.usd(0.0042) == "$0.0042")
    #expect(MeterFormat.usd(1.234) == "$1.23")
    #expect(MeterFormat.money(420.5, symbol: "¥") == "¥420.50")
    #expect(MeterFormat.compactMoney(420.5, symbol: "¥") == "¥421")
    #expect(MeterFormat.tps(42.0) == "42 tok/s")
    #expect(MeterFormat.pct(87.0) == "87%")
    #expect(MeterFormat.shortDate("2026-11-19") == "11/19")
    #expect(MeterFormat.bytes(0) == "0 B")
    #expect(MeterFormat.bytes(512) == "512 B")
    #expect(MeterFormat.bytes(48_555_137) == "46.3 MB")
    #expect(MeterFormat.byteRate(4_404_019.2) == "4.2 MB/s")
    #expect(MeterFormat.byteRate(0) == "")
    #expect(MeterFormat.eta(12) == "剩余约 12 秒")
    #expect(MeterFormat.eta(0.4) == "")

    let tmpDir = FileManager.default.temporaryDirectory.appendingPathComponent("atm-auth-test-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tmpDir) }

    let tokenFile = tmpDir.appendingPathComponent("daemon.token")
    try "  secret-test-token-123 \n".write(to: tokenFile, atomically: true, encoding: .utf8)

    #expect(DaemonAuth.readToken(tokenPath: tokenFile.path) == "secret-test-token-123")
    let req = DaemonAuth.authorizedRequest(
      url: URL(string: "http://127.0.0.1:49153/v1/apps")!,
      method: "POST",
      tokenPath: tokenFile.path
    )
    #expect(req.httpMethod == "POST")
    #expect(req.value(forHTTPHeaderField: DaemonAuth.tokenHeader) == "secret-test-token-123")

    // Cached repeat read returns same token; rotating file picks up new token immediately
    #expect(DaemonAuth.readToken(tokenPath: tokenFile.path) == "secret-test-token-123")
    try "rotated-token-456\n".write(to: tokenFile, atomically: true, encoding: .utf8)
    #expect(DaemonAuth.readToken(tokenPath: tokenFile.path) == "rotated-token-456")

    // Removing token file evicts cached entry
    try FileManager.default.removeItem(at: tokenFile)
    #expect(DaemonAuth.readToken(tokenPath: tokenFile.path) == nil)
  }

  @Test("External provider metadata and billing card snapshots decode cleanly")
  func externalProviderDecoding() throws {
    let json = """
    {
      "days": 7,
      "tool": null,
      "today": { "turnCount": 0, "callCount": 0, "totalInputTokens": 0, "uncachedInputTokens": 0, "cacheReadTokens": 0, "cacheWriteTokens": 0, "outputTokens": 0, "thinkingTokens": 0, "totalTokens": 0, "cacheRatePct": null, "avgTps": null, "estimatedCostUsd": 0, "cacheSavingsUsd": 0, "pricedTurnCount": 0, "unpricedTurnCount": 0 },
      "totals": { "turnCount": 0, "callCount": 0, "totalInputTokens": 0, "uncachedInputTokens": 0, "cacheReadTokens": 0, "cacheWriteTokens": 0, "outputTokens": 0, "thinkingTokens": 0, "totalTokens": 0, "cacheRatePct": null, "avgTps": null, "estimatedCostUsd": 0, "cacheSavingsUsd": 0, "pricedTurnCount": 0, "unpricedTurnCount": 0 },
      "byTool": [],
      "byModel": [],
      "byProject": [],
      "daily": [],
      "providersDir": "/tmp/providers",
      "externalProviders": [
        { "key": "ext:gw", "providerId": "gw", "name": "Gateway", "shortName": "GW", "icon": "building.2", "accentColor": "#1677FF", "currency": "CNY", "currencySymbol": "¥", "detailUrl": "https://example.com", "fileName": "gw.mjs", "enabled": true, "ok": true }
      ],
      "cards": {
        "ext:gw": {
          "isExternal": true,
          "providerName": "Gateway",
          "providerShortName": "GW",
          "currencyCode": "CNY",
          "currencySymbol": "¥",
          "statusText": "已同步",
          "footnote": "实时账单",
          "accountEmail": "alice",
          "planTitle": "Team",
          "quotaWindows": [{ "id": "ext:gw:m", "title": "本月额度", "remainingPct": 62.5, "resetText": "10 天后重置", "pacePct": 50.0, "subtitle": "已用 ¥375.00 / ¥1000.00" }],
          "billingSummary": { "todayCost": 30.5, "todayTokens": null, "periodLabel": "本月", "periodCost": 375.0, "periodLimit": 1000.0, "periodRemaining": 625.0, "periodTokens": null, "updatedAtMs": 1700000000000 },
          "today": { "costUsd": 30.5, "totalTokens": 0, "totalInputTokens": 0, "outputTokens": 0, "turnCount": 0, "callCount": 0, "cacheRatePct": null, "avgTps": null, "cacheSavingsUsd": null },
          "currentWindow": { "costUsd": 375.0, "totalTokens": 0, "turnCount": 0 },
          "days30": { "costUsd": 375.0, "totalTokens": 0, "turnCount": 0 },
          "daily30": [{ "date": "2026-11-19", "label": "11月19日", "totalTokens": 0, "costUsd": 30.5, "turnCount": 0, "models": [] }],
          "projects": [],
          "recentWindows": [],
          "breakdowns": [{ "id": "models", "title": "模型明细", "items": [{ "id": "m1", "name": "pro-model", "cost": 200.0, "limit": null, "usagePct": null, "sharePct": 53.3, "tokens": null, "subtitle": null }] }],
          "topModel": "pro-model"
        }
      }
    }
    """
    let parsed = try JSONDecoder().decode(UsageSummaryResponse.self, from: Data(json.utf8))
    #expect(parsed.providersDir == "/tmp/providers")
    #expect(parsed.externalProviders?.count == 1)
    #expect(parsed.externalProviders?.first?.key == "ext:gw")
    let card = try #require(parsed.cards?["ext:gw"])
    #expect(card.isExternal == true)
    #expect(card.resolvedCurrencySymbol == "¥")
    #expect(card.billingSummary?.periodRemaining == 625.0)
    #expect(card.breakdowns?.first?.items.first?.name == "pro-model")
  }

  @Test("ProviderOrder resolves saved order, moves built-in and external providers, and sorts overview windows")
  func providerOrderResolveMoveAndSort() {
    let available = ["codex", "claude", "cursor", "antigravity", "codebuddy", "ext:gw", "ext:extra"]
    let resolved = ProviderOrder.resolve(saved: ["ext:gw", "cursor", "removed-key"], available: available)
    #expect(resolved == ["ext:gw", "cursor", "codex", "claude", "antigravity", "codebuddy", "ext:extra"])

    let moved = ProviderOrder.move(order: resolved, from: "codex", to: "ext:gw")
    #expect(moved == ["codex", "ext:gw", "cursor", "claude", "antigravity", "codebuddy", "ext:extra"])

    let movedToEnd = ProviderOrder.move(order: moved, from: "codex", to: "ext:extra")
    #expect(movedToEnd == ["ext:gw", "cursor", "claude", "antigravity", "codebuddy", "ext:extra", "codex"])

    let windows = [
      CardQuotaWindow(id: "overview-codex", title: "Codex", remainingPct: 80),
      CardQuotaWindow(id: "overview-cursor", title: "Cursor", remainingPct: 50),
      CardQuotaWindow(id: "overview-ext:gw", title: "GW", remainingPct: 30),
    ]
    let sorted = ProviderOrder.sortOverviewWindows(windows, by: ["ext:gw", "cursor", "codex"])
    #expect(sorted.map(\.id) == ["overview-ext:gw", "overview-cursor", "overview-codex"])
  }

  @Test("CardQuotaWindow, CardSessionSummary, and UsageWorkspaceRow decode with optional fields")
  func newModelsDecodingAndHealthLevel() throws {
    #expect(QuotaHealthLevel.quotaHealth(remainingPct: 0) == .critical)
    #expect(QuotaHealthLevel.quotaHealth(remainingPct: 5.0) == .critical)
    #expect(QuotaHealthLevel.quotaHealth(remainingPct: 5.1) == .warning)
    #expect(QuotaHealthLevel.quotaHealth(remainingPct: 20.0) == .warning)
    #expect(QuotaHealthLevel.quotaHealth(remainingPct: 20.1) == .normal)
    #expect(QuotaHealthLevel.quotaHealth(remainingPct: .nan) == .normal)

    let json = """
    {
      "days": 7,
      "tool": null,
      "today": { "turnCount": 2, "callCount": 3, "totalInputTokens": 1000, "uncachedInputTokens": 400, "cacheReadTokens": 600, "cacheWriteTokens": 0, "outputTokens": 500, "thinkingTokens": 200, "totalTokens": 1500, "cacheRatePct": 60.0, "avgTps": 45.0, "estimatedCostUsd": 0.12, "cacheSavingsUsd": 0.03, "pricedTurnCount": 2, "unpricedTurnCount": 0 },
      "totals": { "turnCount": 2, "callCount": 3, "totalInputTokens": 1000, "uncachedInputTokens": 400, "cacheReadTokens": 600, "cacheWriteTokens": 0, "outputTokens": 500, "thinkingTokens": 200, "totalTokens": 1500, "cacheRatePct": 60.0, "avgTps": 45.0, "estimatedCostUsd": 0.12, "cacheSavingsUsd": 0.03, "pricedTurnCount": 2, "unpricedTurnCount": 0 },
      "byTool": [],
      "byModel": [],
      "byWorkspace": [
        {
          "workspacePath": "/Users/dev/ai-turn-meter",
          "workspaceName": "ai-turn-meter",
          "turnCount": 12,
          "totalTokens": 98000,
          "thinkingTokens": 12000,
          "outputTokens": 25000,
          "estimatedCostUsd": 1.45,
          "sharePct": 72.5,
          "tools": ["antigravity", "codex"]
        }
      ],
      "daily": [],
      "cards": {
        "antigravity": {
          "accountEmail": "dev@example.com",
          "planTitle": "Pro",
          "quotaWindows": [
            { "id": "ag-gemini-5h", "title": "Gemini 会话", "remainingPct": 18.0, "group": "Gemini", "windowKind": "5h" },
            { "id": "ag-argon", "title": "Gemini 4 Argon", "remainingPct": 4.0 }
          ],
          "recentSessions": [
            {
              "sessionId": "sess-1",
              "tool": "antigravity",
              "title": "Fix quota pools",
              "workspacePath": "/Users/dev/ai-turn-meter",
              "model": "claude-opus-4-6",
              "modelCount": 2,
              "totalTokens": 42000,
              "thinkingTokens": 8000,
              "estimatedCostUsd": 0.85,
              "turnCount": 4,
              "lastActiveAtMs": 1700000000000,
              "isActive": true
            }
          ],
          "today": { "costUsd": 0.85, "totalTokens": 42000, "totalInputTokens": 30000, "outputTokens": 12000, "turnCount": 4, "callCount": 6, "cacheRatePct": 50.0, "avgTps": 40.0, "cacheSavingsUsd": 0.1 },
          "currentWindow": { "costUsd": 0.85, "totalTokens": 42000, "turnCount": 4 },
          "days30": { "costUsd": 0.85, "totalTokens": 42000, "turnCount": 4 },
          "daily30": [],
          "projects": [],
          "recentWindows": [],
          "topModel": "claude-opus-4-6"
        }
      }
    }
    """

    let parsed = try JSONDecoder().decode(UsageSummaryResponse.self, from: Data(json.utf8))
    let ws = try #require(parsed.byWorkspace?.first)
    #expect(ws.id == "/Users/dev/ai-turn-meter")
    #expect(ws.workspaceName == "ai-turn-meter")
    #expect(ws.thinkingTokens == 12000)
    #expect(ws.outputTokens == 25000)
    #expect(ws.tools == ["antigravity", "codex"])

    let card = try #require(parsed.cards?["antigravity"])
    let windows = try #require(card.quotaWindows)
    #expect(windows.count == 2)
    #expect(windows[0].group == "Gemini")
    #expect(windows[0].windowKind == "5h")
    #expect(windows[0].healthLevel == .warning)
    #expect(windows[1].group == nil)
    #expect(windows[1].windowKind == nil)
    #expect(windows[1].healthLevel == .critical)

    let session = try #require(card.recentSessions?.first)
    #expect(session.id == "antigravity:sess-1")
    #expect(session.title == "Fix quota pools")
    #expect(session.modelCount == 2)
    #expect(session.isActive == true)
  }

  private func makeCard(
    providerName: String? = nil,
    currencySymbol: String? = nil,
    isExternal: Bool? = nil,
    quotaWindows: [CardQuotaWindow]? = nil,
    billingSummary: CardBillingSummary? = nil
  ) -> CodexBarCardSnapshot {
    CodexBarCardSnapshot(
      accountEmail: nil,
      planTitle: nil,
      quotaWindows: quotaWindows,
      resetCreditsText: nil,
      quotaHint: nil,
      latestTpsText: nil,
      latestCacheText: nil,
      latestTurnSubline: nil,
      today: CardTodayMetrics(
        costUsd: nil,
        totalTokens: 0,
        totalInputTokens: 0,
        outputTokens: 0,
        turnCount: 0,
        callCount: 0,
        cacheRatePct: nil,
        avgTps: nil,
        cacheSavingsUsd: nil
      ),
      currentWindow: CardWindowMetrics(costUsd: nil, totalTokens: 0, turnCount: 0),
      days30: CardWindowMetrics(costUsd: nil, totalTokens: 0, turnCount: 0),
      daily30: [],
      projects: nil,
      recentWindows: [],
      topModel: nil,
      isExternal: isExternal,
      providerName: providerName,
      currencySymbol: currencySymbol,
      billingSummary: billingSummary
    )
  }

  @Test("QuotaAlertEvaluator triggers low-quota, escalation, reset recovery, and deduplicates")
  func quotaAlertEvaluatorLowQuotaAndReset() {
    var evaluator = QuotaAlertEvaluator()
    let names = ["codex": "Codex"]

    // Healthy poll (including "all" card which must be ignored) -> no alerts
    let u0 = UsageSummaryResponse(cards: [
      "all": makeCard(quotaWindows: [CardQuotaWindow(id: "overview-codex", title: "Codex", remainingPct: 10)]),
      "codex": makeCard(quotaWindows: [CardQuotaWindow(id: "5h", title: "5h 会话", remainingPct: 60)]),
    ])
    #expect(evaluator.evaluate(usage: u0, apps: [:], displayNames: names).isEmpty)

    // Drops to 18% -> warning fires once
    let u1 = UsageSummaryResponse(cards: [
      "codex": makeCard(quotaWindows: [CardQuotaWindow(id: "5h", title: "5h 会话", remainingPct: 18, resetText: "2h 后重置")]),
    ])
    let ev1 = evaluator.evaluate(usage: u1, apps: [:], displayNames: names)
    #expect(ev1.count == 1)
    #expect(ev1[0].dedupeKey == "quota:codex:5h:warning")

    // Repeat poll at 15% -> deduped
    let u2 = UsageSummaryResponse(cards: [
      "codex": makeCard(quotaWindows: [CardQuotaWindow(id: "5h", title: "5h 会话", remainingPct: 15)]),
    ])
    #expect(evaluator.evaluate(usage: u2, apps: [:], displayNames: names).isEmpty)

    // Drops to 4% -> critical fires
    let u3 = UsageSummaryResponse(cards: [
      "codex": makeCard(quotaWindows: [CardQuotaWindow(id: "5h", title: "5h 会话", remainingPct: 4)]),
    ])
    let ev3 = evaluator.evaluate(usage: u3, apps: [:], displayNames: names)
    #expect(ev3.count == 1)
    #expect(ev3[0].dedupeKey == "quota:codex:5h:critical")

    // Jitter to 6% -> neither critical nor warning re-fires
    let u4 = UsageSummaryResponse(cards: [
      "codex": makeCard(quotaWindows: [CardQuotaWindow(id: "5h", title: "5h 会话", remainingPct: 6)]),
    ])
    #expect(evaluator.evaluate(usage: u4, apps: [:], displayNames: names).isEmpty)

    // Reset recovery (<50% -> >=95%) fires once
    let u5 = UsageSummaryResponse(cards: [
      "codex": makeCard(quotaWindows: [CardQuotaWindow(id: "5h", title: "5h 会话", remainingPct: 100)]),
    ])
    let ev5 = evaluator.evaluate(usage: u5, apps: [:], displayNames: names)
    #expect(ev5.count == 1)
    #expect(ev5[0].dedupeKey == "quota-reset:codex:5h")

    // Subsequent poll at 99% -> no duplicate reset alert
    let u6 = UsageSummaryResponse(cards: [
      "codex": makeCard(quotaWindows: [CardQuotaWindow(id: "5h", title: "5h 会话", remainingPct: 99)]),
    ])
    #expect(evaluator.evaluate(usage: u6, apps: [:], displayNames: names).isEmpty)

    // Next cycle drops to 15% -> re-armed warning fires
    let ev7 = evaluator.evaluate(usage: u2, apps: [:], displayNames: names)
    #expect(ev7.count == 1)
    #expect(ev7[0].dedupeKey == "quota:codex:5h:warning")
  }

  @Test("QuotaAlertEvaluator triggers external billing 80% and 90% budget thresholds with dedupe")
  func quotaAlertEvaluatorBudgetThresholds() {
    var evaluator = QuotaAlertEvaluator()
    let names = ["ext:gw": "Gateway"]

    // 75% -> no alert
    let b0 = UsageSummaryResponse(cards: [
      "ext:gw": makeCard(
        providerName: "Gateway",
        currencySymbol: "¥",
        isExternal: true,
        billingSummary: CardBillingSummary(periodLabel: "本月", periodCost: 750, periodLimit: 1000)
      ),
    ])
    #expect(evaluator.evaluate(usage: b0, apps: [:], displayNames: names).isEmpty)

    // 82% -> 80% threshold fires once
    let b1 = UsageSummaryResponse(cards: [
      "ext:gw": makeCard(
        providerName: "Gateway",
        currencySymbol: "¥",
        isExternal: true,
        billingSummary: CardBillingSummary(periodLabel: "本月", periodCost: 820, periodLimit: 1000)
      ),
    ])
    let ev1 = evaluator.evaluate(usage: b1, apps: [:], displayNames: names)
    #expect(ev1.count == 1)
    #expect(ev1[0].dedupeKey == "budget:ext:gw:本月:80")

    // Repeat at 85% -> deduped
    let b2 = UsageSummaryResponse(cards: [
      "ext:gw": makeCard(
        providerName: "Gateway",
        currencySymbol: "¥",
        isExternal: true,
        billingSummary: CardBillingSummary(periodLabel: "本月", periodCost: 850, periodLimit: 1000)
      ),
    ])
    #expect(evaluator.evaluate(usage: b2, apps: [:], displayNames: names).isEmpty)

    // 92% via periodRemaining fallback (periodCost nil) -> 90% threshold fires once
    let b3 = UsageSummaryResponse(cards: [
      "ext:gw": makeCard(
        providerName: "Gateway",
        currencySymbol: "¥",
        isExternal: true,
        billingSummary: CardBillingSummary(periodLabel: "本月", periodCost: nil, periodLimit: 1000, periodRemaining: 80)
      ),
    ])
    let ev3 = evaluator.evaluate(usage: b3, apps: [:], displayNames: names)
    #expect(ev3.count == 1)
    #expect(ev3[0].dedupeKey == "budget:ext:gw:本月:90")

    // Repeat at 95% -> deduped
    let b4 = UsageSummaryResponse(cards: [
      "ext:gw": makeCard(
        providerName: "Gateway",
        currencySymbol: "¥",
        isExternal: true,
        billingSummary: CardBillingSummary(periodLabel: "本月", periodCost: 950, periodLimit: 1000)
      ),
    ])
    #expect(evaluator.evaluate(usage: b4, apps: [:], displayNames: names).isEmpty)
  }

  @Test("QuotaAlertEvaluator triggers 200k long-context alerts per turnUid and respects callCount & cooldown")
  func quotaAlertEvaluatorLongContextAndCooldown() {
    var evaluator = QuotaAlertEvaluator()
    let names = ["codex": "Codex"]

    // Multi-call turn: 300k / 3 calls = 100k avg -> should NOT trigger
    let multiCallLowAvg = StatusAppEntry(
      name: "Codex",
      appPath: nil,
      installed: true,
      running: true,
      cdpPort: nil,
      latestTurn: TurnSummary(turnUid: "turn-low-avg", tool: "codex", model: "claude-opus-4-6", callCount: 3, totalInputTokens: 300_000)
    )
    #expect(evaluator.evaluate(usage: nil, apps: ["codex": multiCallLowAvg], displayNames: names).isEmpty)

    // Single-call turn: 240k > 200k -> triggers once
    let longTurn1 = StatusAppEntry(
      name: "Codex",
      appPath: nil,
      installed: true,
      running: true,
      cdpPort: nil,
      latestTurn: TurnSummary(turnUid: "turn-1", tool: "codex", model: "claude-opus-4-6", callCount: 1, totalInputTokens: 240_000)
    )
    let ev1 = evaluator.evaluate(usage: nil, apps: ["codex": longTurn1], displayNames: names)
    #expect(ev1.count == 1)
    #expect(ev1[0].dedupeKey == "context200k:codex:turn-1")

    // Same turnUid repeated -> deduped
    #expect(evaluator.evaluate(usage: nil, apps: ["codex": longTurn1], displayNames: names).isEmpty)

    // New turnUid with 2 calls totaling 450k (225k avg) -> triggers
    let longTurn2 = StatusAppEntry(
      name: "Codex",
      appPath: nil,
      installed: true,
      running: true,
      cdpPort: nil,
      latestTurn: TurnSummary(turnUid: "turn-2", tool: "codex", model: "claude-opus-4-6", callCount: 2, totalInputTokens: 450_000)
    )
    let ev2 = evaluator.evaluate(usage: nil, apps: ["codex": longTurn2], displayNames: names)
    #expect(ev2.count == 1)
    #expect(ev2[0].dedupeKey == "context200k:codex:turn-2")

    // Stale turn age filter & cooldown check
    let t0 = Date(timeIntervalSince1970: 1_700_000_000)
    var timedEvaluator = QuotaAlertEvaluator(cooldownSeconds: 1800, maxLongContextTurnAgeSeconds: 600)
    let staleTurn = StatusAppEntry(
      name: "Codex",
      appPath: nil,
      installed: true,
      running: true,
      cdpPort: nil,
      latestTurn: TurnSummary(
        turnUid: "turn-stale",
        tool: "codex",
        totalInputTokens: 260_000,
        completedAtMs: (t0.timeIntervalSince1970 - 3600) * 1000
      )
    )
    #expect(timedEvaluator.evaluate(usage: nil, apps: ["codex": staleTurn], displayNames: names, now: t0).isEmpty)

    let healthyUsage = UsageSummaryResponse(cards: [
      "codex": makeCard(quotaWindows: [CardQuotaWindow(id: "5h", title: "5h", remainingPct: 60)]),
    ])
    let lowUsage = UsageSummaryResponse(cards: [
      "codex": makeCard(quotaWindows: [CardQuotaWindow(id: "5h", title: "5h", remainingPct: 15)]),
    ])
    let fullUsage = UsageSummaryResponse(cards: [
      "codex": makeCard(quotaWindows: [CardQuotaWindow(id: "5h", title: "5h", remainingPct: 100)]),
    ])
    // Cold-start baseline seeding produces 0 alerts
    #expect(timedEvaluator.evaluate(usage: healthyUsage, apps: [:], displayNames: names, now: t0).isEmpty)
    // Subsequent drop to 15% fires warning
    #expect(timedEvaluator.evaluate(usage: lowUsage, apps: [:], displayNames: names, now: t0.addingTimeInterval(10)).count == 1)
    _ = timedEvaluator.evaluate(usage: fullUsage, apps: [:], displayNames: names, now: t0.addingTimeInterval(60))
    // Re-armed by reset, but still within 1800s cooldown for warning -> suppressed
    #expect(timedEvaluator.evaluate(usage: lowUsage, apps: [:], displayNames: names, now: t0.addingTimeInterval(120)).isEmpty)
    // After reset + cooldown elapsed -> fires again
    _ = timedEvaluator.evaluate(usage: fullUsage, apps: [:], displayNames: names, now: t0.addingTimeInterval(1900))
    #expect(timedEvaluator.evaluate(usage: lowUsage, apps: [:], displayNames: names, now: t0.addingTimeInterval(2000)).count == 1)
  }

  @Test("QuotaAlertEvaluator cold-start baseline suppresses launch spam while subsequent crossings and resets fire")
  func quotaAlertEvaluatorColdStartBaseline() {
    var evaluator = QuotaAlertEvaluator()
    let names = ["codex": "Codex", "ext:gw": "Gateway"]

    // Cold-start poll already has low quota (14%), 85% budget, and an existing 250k turn -> 0 alerts
    let startupUsage = UsageSummaryResponse(cards: [
      "all": makeCard(quotaWindows: [CardQuotaWindow(id: "overview-codex", title: "Codex", remainingPct: 4)]),
      "codex": makeCard(quotaWindows: [CardQuotaWindow(id: "5h", title: "5h 会话", remainingPct: 14)]),
      "ext:gw": makeCard(
        providerName: "Gateway",
        currencySymbol: "¥",
        isExternal: true,
        billingSummary: CardBillingSummary(periodLabel: "本月", periodCost: 850, periodLimit: 1000)
      ),
    ])
    let startupApp = StatusAppEntry(
      name: "Codex",
      appPath: nil,
      installed: true,
      running: true,
      cdpPort: nil,
      latestTurn: TurnSummary(turnUid: "turn-startup", tool: "codex", callCount: 1, totalInputTokens: 250_000)
    )
    #expect(evaluator.evaluate(usage: startupUsage, apps: ["codex": startupApp], displayNames: names).isEmpty)

    // Repeat identical poll -> still 0 alerts
    #expect(evaluator.evaluate(usage: startupUsage, apps: ["codex": startupApp], displayNames: names).isEmpty)

    // Escalate quota 14% -> 4% (critical), budget 85% -> 92% (90% tier), and observe a brand-new 230k turn -> all 3 fire
    let escalatedUsage = UsageSummaryResponse(cards: [
      "codex": makeCard(quotaWindows: [CardQuotaWindow(id: "5h", title: "5h 会话", remainingPct: 4)]),
      "ext:gw": makeCard(
        providerName: "Gateway",
        currencySymbol: "¥",
        isExternal: true,
        billingSummary: CardBillingSummary(periodLabel: "本月", periodCost: 920, periodLimit: 1000)
      ),
    ])
    let newLongApp = StatusAppEntry(
      name: "Codex",
      appPath: nil,
      installed: true,
      running: true,
      cdpPort: nil,
      latestTurn: TurnSummary(turnUid: "turn-new", tool: "codex", callCount: 1, totalInputTokens: 230_000)
    )
    let escalatedEvents = evaluator.evaluate(usage: escalatedUsage, apps: ["codex": newLongApp], displayNames: names)
    #expect(Set(escalatedEvents.map(\.dedupeKey)) == Set([
      "quota:codex:5h:critical",
      "budget:ext:gw:本月:90",
      "context200k:codex:turn-new",
    ]))

    // Quota refills 4% -> 100% -> reset alert fires
    let refilledUsage = UsageSummaryResponse(cards: [
      "codex": makeCard(quotaWindows: [CardQuotaWindow(id: "5h", title: "5h 会话", remainingPct: 100)]),
    ])
    let resetEvents = evaluator.evaluate(usage: refilledUsage, apps: ["codex": newLongApp], displayNames: names)
    #expect(resetEvents.map(\.dedupeKey) == ["quota-reset:codex:5h"])

    // reset() clears baseline so next already-critical poll re-seeds with 0 alerts
    evaluator.reset()
    #expect(evaluator.evaluate(usage: escalatedUsage, apps: ["codex": newLongApp], displayNames: names).isEmpty)
  }

  @Test("QuotaAlertEvaluator respects masterEnabled and enabledTools filtering")
  func quotaAlertEvaluatorMasterAndToolFilters() {
    var evaluator = QuotaAlertEvaluator()
    let names = ["codex": "Codex", "cursor": "Cursor"]

    // Baseline healthy poll (even when masterEnabled is false, seeds baseline without alerting)
    let healthy = UsageSummaryResponse(cards: [
      "codex": makeCard(quotaWindows: [CardQuotaWindow(id: "5h", title: "5h", remainingPct: 70)]),
      "cursor": makeCard(quotaWindows: [CardQuotaWindow(id: "m", title: "月度", remainingPct: 70)]),
    ])
    let initialApps: [String: StatusAppEntry] = [
      "codex": StatusAppEntry(name: "Codex", appPath: nil, installed: true, running: true, cdpPort: nil, latestTurn: nil),
      "cursor": StatusAppEntry(name: "Cursor", appPath: nil, installed: true, running: true, cdpPort: nil, latestTurn: nil),
    ]
    #expect(evaluator.evaluate(usage: healthy, apps: initialApps, displayNames: names, masterEnabled: false).isEmpty)

    // Both tools drop to low quota & trigger 200k turns while masterEnabled == false -> 0 alerts
    let lowBoth = UsageSummaryResponse(cards: [
      "all": makeCard(quotaWindows: [CardQuotaWindow(id: "overview-codex", title: "Codex", remainingPct: 2)]),
      "codex": makeCard(quotaWindows: [CardQuotaWindow(id: "5h", title: "5h", remainingPct: 12)]),
      "cursor": makeCard(quotaWindows: [CardQuotaWindow(id: "m", title: "月度", remainingPct: 10)]),
    ])
    let longBothApps: [String: StatusAppEntry] = [
      "codex": StatusAppEntry(
        name: "Codex",
        appPath: nil,
        installed: true,
        running: true,
        cdpPort: nil,
        latestTurn: TurnSummary(turnUid: "turn-codex-200k", tool: "codex", callCount: 1, totalInputTokens: 250_000)
      ),
      "cursor": StatusAppEntry(
        name: "Cursor",
        appPath: nil,
        installed: true,
        running: true,
        cdpPort: nil,
        latestTurn: TurnSummary(turnUid: "turn-cursor-200k", tool: "cursor", callCount: 1, totalInputTokens: 260_000)
      ),
    ]
    #expect(evaluator.evaluate(usage: lowBoth, apps: longBothApps, displayNames: names, masterEnabled: false).isEmpty)

    // With masterEnabled == true and only "cursor" enabled (plus "all" which must still be skipped):
    // only cursor alerts fire; paused codex is suppressed
    let filteredEvents = evaluator.evaluate(
      usage: lowBoth,
      apps: longBothApps,
      displayNames: names,
      masterEnabled: true,
      enabledTools: Set(["cursor", "all"])
    )
    #expect(Set(filteredEvents.map(\.dedupeKey)) == Set([
      "quota:cursor:m:warning",
      "context200k:cursor:turn-cursor-200k",
    ]))
  }

  @Test("FingerprintOverviewResponse, FingerprintRunResponse, and DoctorResponse decode lmfpd & legacy shapes")
  func fingerprintRunAndDoctorTolerantDecoding() throws {
    let overviewJson = """
    {
      "codex": {
        "configured": true,
        "authMode": "chatgpt_oauth",
        "model": "gpt-5.4",
        "modelProvider": "chatgpt-oauth",
        "baseUrl": "https://chatgpt.com/backend-api/codex",
        "wireApi": "responses",
        "hasAccessToken": true,
        "hasApiKey": false
      },
      "claude": {
        "configured": false,
        "authMode": "none",
        "model": "claude-sonnet-4-6",
        "baseUrl": "https://api.anthropic.com",
        "hasApiKey": false,
        "cliPath": null
      },
      "codebuddy": {
        "configured": true,
        "authMode": "cli",
        "model": "claude-opus-4.6",
        "cliPath": "/opt/homebrew/bin/codebuddy"
      },
      "cursor": {
        "configured": false,
        "authMode": "none",
        "model": "auto",
        "cliPath": null
      },
      "endpoints": [],
      "runs": [
        {
          "id": "legacy-run-1",
          "createdAtMs": 1700000000000,
          "targetType": "one_click",
          "targetName": "Legacy",
          "mode": "one_click",
          "verdict": "healthy",
          "summary": "legacy ok",
          "details": { "days": 7, "anomalyCount": 0 }
        }
      ],
      "engine": {
        "name": "lm.ikale.io",
        "url": "https://lm.ikale.io/",
        "roundsPerCheck": 3,
        "bankCached": true,
        "bankBuiltAt": "2026-12-05T11:16:10.742Z",
        "bankModelCount": 82
      }
    }
    """
    let decodedOverview = try JSONDecoder().decode(FingerprintOverviewResponse.self, from: Data(overviewJson.utf8))
    #expect(decodedOverview.codex.configured == true)
    #expect(decodedOverview.codebuddy?.configured == true)
    #expect(decodedOverview.codebuddy?.cliPath == "/opt/homebrew/bin/codebuddy")
    #expect(decodedOverview.cursor?.configured == false)
    #expect(decodedOverview.engine?.bankModelCount == 82)
    #expect(decodedOverview.runs.count == 1)

    let runJson = """
    {
      "ok": true,
      "mode": "lmfpd",
      "run": {
        "targetType": "endpoint",
        "targetName": "Relay",
        "mode": "lmfpd",
        "verdict": "healthy",
        "score": 94,
        "summary": "识别为 claude-opus-4.6",
        "details": {
          "prediction": "claude-opus-4.6",
          "predictionName": "claude-opus-4.6",
          "familyPrediction": "claude",
          "familyPredictionName": "Claude",
          "probability": 0.94,
          "avgLatencyMs": 1200,
          "candidates": [
            { "model": "claude-opus-4.6", "displayName": "claude-opus-4.6", "probability": 0.94 }
          ],
          "rounds": [
            { "index": 1, "ok": true, "parsedCount": 305, "expectedCount": 310, "latencyMs": 1150 }
          ]
        }
      }
    }
    """
    let decodedRun = try JSONDecoder().decode(FingerprintRunResponse.self, from: Data(runJson.utf8))
    #expect(decodedRun.ok == true)
    let run = try #require(decodedRun.run)
    #expect(!run.id.isEmpty)
    #expect(run.createdAtMs == 0)
    #expect(run.details?.candidates?.first?.model == "claude-opus-4.6")
    #expect(run.details?.rounds?.first?.parsedCount == 305)

    let doctorJson = """
    {
      "version": "0.2.31",
      "daemon": { "ok": true, "port": 47831 },
      "launchAgent": { "plistPath": "/tmp/a.plist", "plistExists": false, "launchAgentLoaded": false },
      "cursorHooks": { "validVersion": true, "configured": true },
      "vsixVersionMismatch": true,
      "apps": {}
    }
    """
    let decodedDoctor = try JSONDecoder().decode(DoctorResponse.self, from: Data(doctorJson.utf8))
    #expect(decodedDoctor.vsixVersionMismatch == true)
  }

  @Test("QuotaAlertEvaluator clears paused baseline, preserves ext:* windows, and bounds dedupe cache")
  func quotaAlertEvaluatorPauseExtPrefixAndDedupeBound() {
    let names = ["codex": "Codex", "ext:gw": "Gateway"]

    // 1. Refill during masterEnabled == false must not emit stale reset alert upon resume
    var pauseEval = QuotaAlertEvaluator()
    let lowCodex = UsageSummaryResponse(cards: [
      "codex": makeCard(quotaWindows: [CardQuotaWindow(id: "5h", title: "5h", remainingPct: 5)]),
    ])
    let fullCodex = UsageSummaryResponse(cards: [
      "codex": makeCard(quotaWindows: [CardQuotaWindow(id: "5h", title: "5h", remainingPct: 100)]),
    ])
    #expect(pauseEval.evaluate(usage: lowCodex, apps: [:], displayNames: names).isEmpty)
    #expect(pauseEval.evaluate(usage: fullCodex, apps: [:], displayNames: names, masterEnabled: false).isEmpty)
    #expect(pauseEval.evaluate(usage: fullCodex, apps: [:], displayNames: names, masterEnabled: true).isEmpty)

    // 2. ext:* key filter must keep lastRemainingByWindow for enabled external providers
    var extEval = QuotaAlertEvaluator()
    let lowExt = UsageSummaryResponse(cards: [
      "ext:gw": makeCard(providerName: "Gateway", isExternal: true, quotaWindows: [CardQuotaWindow(id: "m", title: "月度", remainingPct: 5)]),
    ])
    let fullExt = UsageSummaryResponse(cards: [
      "ext:gw": makeCard(providerName: "Gateway", isExternal: true, quotaWindows: [CardQuotaWindow(id: "m", title: "月度", remainingPct: 100)]),
    ])
    #expect(extEval.evaluate(usage: lowExt, apps: [:], displayNames: names, enabledTools: Set(["ext:gw"])).isEmpty)
    let extResets = extEval.evaluate(usage: fullExt, apps: [:], displayNames: names, enabledTools: Set(["ext:gw"]))
    #expect(extResets.map(\.dedupeKey) == ["quota-reset:ext:gw:m"])

    // 3. >500 distinct alerts with cooldownSeconds == 0 continue emitting cleanly with bounded dedupe map
    var bulkEval = QuotaAlertEvaluator(cooldownSeconds: 0)
    let seedApp = StatusAppEntry(name: "Codex", appPath: nil, installed: true, running: true, cdpPort: nil, latestTurn: nil)
    #expect(bulkEval.evaluate(usage: nil, apps: ["codex": seedApp], displayNames: names).isEmpty)
    var totalEmitted = 0
    for i in 0..<520 {
      let app = StatusAppEntry(
        name: "Codex",
        appPath: nil,
        installed: true,
        running: true,
        cdpPort: nil,
        latestTurn: TurnSummary(turnUid: "turn-bulk-\(i)", tool: "codex", callCount: 1, totalInputTokens: 250_000)
      )
      totalEmitted += bulkEval.evaluate(usage: nil, apps: ["codex": app], displayNames: names).count
    }
    #expect(totalEmitted == 520)
  }

  @Test("MenuBarCustomConfig migrates legacy prefs and decodes resiliently")
  func menuBarCustomConfigMigrationAndResilience() throws {
    let migrated = MenuBarCustomConfig.migrated(
      displayMode: .quotaAndAmount,
      provider: "ext:gw",
      showRecentWindows: true
    )
    #expect(migrated.items == [.quotaPct, .billingAmount])
    #expect(migrated.selectedProviders == ["ext:gw"])
    #expect(migrated.popoverSections.showRecentWindows == true)
    #expect(migrated.matchingPreset == .quotaAndAmount)

    let latestMigrated = MenuBarCustomConfig.migrated(
      displayMode: .latestInline,
      provider: "auto",
      showRecentWindows: false
    )
    #expect(latestMigrated.items == [.latestTokens, .latestTps])
    #expect(latestMigrated.selectedProviders.isEmpty)
    #expect(latestMigrated.matchingPreset == .performance)

    let futureJson = """
    {
      "items": ["todayCost", "futureUnknownMetric", "latestTps", "todayCost"],
      "selectedProviders": ["codex", "auto", "codex"],
      "separator": "pipe",
      "showProviderName": false,
      "showQuotaPrefix": false,
      "showMetricLabels": true
    }
    """
    let decoded = try JSONDecoder().decode(MenuBarCustomConfig.self, from: Data(futureJson.utf8))
    #expect(decoded.items == [.todayCost, .latestTps])
    #expect(decoded.selectedProviders == ["codex"])
    #expect(decoded.separator == .pipe)
    #expect(decoded.showProviderName == false)
    #expect(decoded.showQuotaPrefix == false)
    #expect(decoded.showMetricLabels == true)
    #expect(decoded.popoverSections.showMiniChart == true)
    #expect(decoded.popoverSections.showRecentSessions == true)
  }

  @Test("MenuBarFormatter renders custom combinations, merged quota+amount, mixed currencies, and sample fallback")
  func menuBarFormatterCustomCombinations() {
    let allCard = CodexBarCardSnapshot(
      accountEmail: nil,
      planTitle: nil,
      quotaWindows: nil,
      resetCreditsText: nil,
      quotaHint: nil,
      latestTpsText: nil,
      latestCacheText: nil,
      latestTurnSubline: nil,
      today: CardTodayMetrics(
        costUsd: 12.50,
        totalTokens: 1_500_000,
        totalInputTokens: 1_200_000,
        outputTokens: 300_000,
        turnCount: 18,
        callCount: 30,
        cacheRatePct: nil,
        avgTps: nil,
        cacheSavingsUsd: nil
      ),
      currentWindow: CardWindowMetrics(costUsd: nil, totalTokens: 0, turnCount: 0),
      days30: CardWindowMetrics(costUsd: 240.0, totalTokens: 20_000_000, turnCount: 300),
      daily30: [],
      projects: nil,
      recentWindows: [],
      topModel: nil
    )

    let codexCard = CodexBarCardSnapshot(
      accountEmail: nil,
      planTitle: nil,
      quotaWindows: [CardQuotaWindow(id: "5h", title: "5h", remainingPct: 75)],
      resetCreditsText: nil,
      quotaHint: nil,
      latestTpsText: nil,
      latestCacheText: nil,
      latestTurnSubline: nil,
      today: CardTodayMetrics(
        costUsd: 5.20,
        totalTokens: 500_000,
        totalInputTokens: 400_000,
        outputTokens: 100_000,
        turnCount: 8,
        callCount: 12,
        cacheRatePct: nil,
        avgTps: nil,
        cacheSavingsUsd: nil
      ),
      currentWindow: CardWindowMetrics(costUsd: nil, totalTokens: 0, turnCount: 0),
      days30: CardWindowMetrics(costUsd: 80.0, totalTokens: 8_000_000, turnCount: 100),
      daily30: [],
      projects: nil,
      recentWindows: [],
      topModel: nil
    )

    let gwCard = CodexBarCardSnapshot(
      accountEmail: nil,
      planTitle: nil,
      quotaWindows: [CardQuotaWindow(id: "m", title: "月度", remainingPct: 60)],
      resetCreditsText: nil,
      quotaHint: nil,
      latestTpsText: nil,
      latestCacheText: nil,
      latestTurnSubline: nil,
      today: CardTodayMetrics(
        costUsd: 35.0,
        totalTokens: 200_000,
        totalInputTokens: 150_000,
        outputTokens: 50_000,
        turnCount: 4,
        callCount: 6,
        cacheRatePct: nil,
        avgTps: nil,
        cacheSavingsUsd: nil
      ),
      currentWindow: CardWindowMetrics(costUsd: nil, totalTokens: 0, turnCount: 0),
      days30: CardWindowMetrics(costUsd: 420.0, totalTokens: 4_000_000, turnCount: 60),
      daily30: [],
      projects: nil,
      recentWindows: [],
      topModel: nil,
      isExternal: true,
      providerName: "司内",
      currencySymbol: "¥",
      billingSummary: CardBillingSummary(todayCost: 35.0, periodCost: 400.0, periodLimit: 1000.0, periodRemaining: 600.0)
    )

    let latestTurn = TurnSummary(
      turnUid: "codex:s1:t1",
      tool: "codex",
      totalInputTokens: 64_200,
      cacheRatePct: 94.2,
      tps: 52.0
    )

    let snapshot = MenuBarRenderSnapshot(
      isActiveOverall: true,
      orderedProviderKeys: ["codex", "ext:gw"],
      providerLabels: ["codex": "Codex", "ext:gw": "司内"],
      cards: ["all": allCard, "codex": codexCard, "ext:gw": gwCard],
      latestTurn: latestTurn
    )

    // 1. Custom order, pipe separator, metric labels, and todayTurns/days30Cost/cacheRate
    let customCfg = MenuBarCustomConfig(
      items: [.todayTokens, .days30Cost, .latestTokens, .latestTps, .latestCacheRate, .todayTurns],
      separator: .pipe,
      showMetricLabels: true
    )
    let customOut = MenuBarFormatter.format(
      config: customCfg,
      usageScope: .all,
      quotaDisplayMode: .remaining,
      snapshot: snapshot
    )
    #expect(customOut == "今 1.5M | 30d $240.00 | 末 64.2k | 末 52 tok/s | 缓 94% | 今 18 轮")

    // 2. Adjacent quotaPct + billingAmount merges cleanly per provider, and reversed order respects user choice
    let mergedCfg = MenuBarCustomConfig(
      items: [.quotaPct, .billingAmount],
      selectedProviders: ["ext:gw"],
      separator: .dot,
      showProviderName: true,
      showQuotaPrefix: true
    )
    #expect(
      MenuBarFormatter.format(config: mergedCfg, usageScope: .all, quotaDisplayMode: .used, snapshot: snapshot)
        == "司内 用40% · ¥400"
    )

    let reversedMergedCfg = MenuBarCustomConfig(
      items: [.billingAmount, .quotaPct],
      selectedProviders: ["ext:gw"],
      separator: .slash,
      showProviderName: false,
      showQuotaPrefix: false
    )
    #expect(
      MenuBarFormatter.format(config: reversedMergedCfg, usageScope: .all, quotaDisplayMode: .remaining, snapshot: snapshot)
        == "¥600 / 60%"
    )

    // 3. Non-adjacent quotaPct + todayCost + billingAmount does NOT merge quotaPct and billingAmount
    let nonAdjCfg = MenuBarCustomConfig(
      items: [.quotaPct, .todayCost, .billingAmount],
      selectedProviders: ["codex", "ext:gw"],
      separator: .dot
    )
    let nonAdjOut = MenuBarFormatter.format(
      config: nonAdjCfg,
      usageScope: .provider,
      quotaDisplayMode: .remaining,
      snapshot: snapshot
    )
    #expect(nonAdjOut == "Codex 剩75% · 司内 剩60% · $5.20 + ¥35.00 · 司内 ¥600")

    // 4. Sample fallback populates metrics even when daemon is inactive / has no live cards
    let emptySnapshot = MenuBarRenderSnapshot(
      isActiveOverall: false,
      orderedProviderKeys: [],
      useSampleFallback: true
    )
    let sampleOut = MenuBarFormatter.format(
      config: MenuBarCustomConfig(items: [.todayTokens, .todayCost, .latestTps], separator: .pipe, showMetricLabels: true),
      usageScope: .all,
      quotaDisplayMode: .remaining,
      snapshot: emptySnapshot
    )
    #expect(sampleOut == "今 12.4M | 今 $18.20 | 末 52 tok/s")
  }

  @Test("Built-in claude order, config payload, menu bar formatting, and alerts work end-to-end")
  func claudeBuiltInProviderCoreSupport() throws {
    #expect(ProviderOrder.defaultBuiltIn == [
      "codex", "claude", "cursor", "antigravity", "codebuddy", "devin",
      "opencode", "gemini-cli", "cline",
    ])

    let cfgJson = """
    {
      "enabled": true,
      "tools": { "codex": true, "claude": true, "cursor": true, "antigravity": true, "codebuddy": true },
      "hasCursorCookie": false,
      "hasClaudeCookie": true,
      "claudeProxyUrl": "http://127.0.0.1:17890",
      "effectiveClaudeProxyUrl": "http://127.0.0.1:17890",
      "claudeProxySource": "config",
      "claudeQuotaEnabled": true
    }
    """
    let cfg = try JSONDecoder().decode(MeterConfigPayload.self, from: Data(cfgJson.utf8))
    #expect(cfg.hasClaudeCookie == true)
    #expect(cfg.tools["claude"] == true)
    #expect(cfg.claudeProxyUrl == "http://127.0.0.1:17890")
    #expect(cfg.effectiveClaudeProxyUrl == "http://127.0.0.1:17890")
    #expect(cfg.claudeProxySource == "config")
    #expect(cfg.claudeQuotaEnabled == true)

    let legacyCfgJson = """
    {
      "enabled": true,
      "tools": { "codex": true, "claude": true }
    }
    """
    let legacyCfg = try JSONDecoder().decode(MeterConfigPayload.self, from: Data(legacyCfgJson.utf8))
    #expect(legacyCfg.claudeProxyUrl == nil)
    #expect(legacyCfg.effectiveClaudeProxyUrl == nil)
    #expect(legacyCfg.claudeProxySource == nil)
    #expect(legacyCfg.claudeQuotaEnabled == nil)

    let claudeCard = CodexBarCardSnapshot(
      accountEmail: "dev@anthropic.example",
      planTitle: "Max 5x",
      quotaWindows: [
        CardQuotaWindow(id: "claude-5h", title: "Claude 会话", remainingPct: 68, group: "Claude", windowKind: "5h"),
        CardQuotaWindow(id: "claude-weekly", title: "Claude 每周", remainingPct: 82, group: "Claude", windowKind: "weekly"),
      ],
      resetCreditsText: "$4.50 / $50.00",
      quotaHint: nil,
      latestTpsText: nil,
      latestCacheText: nil,
      latestTurnSubline: nil,
      today: CardTodayMetrics(
        costUsd: 2.4,
        totalTokens: 120_000,
        totalInputTokens: 100_000,
        outputTokens: 20_000,
        turnCount: 4,
        callCount: 6,
        cacheRatePct: 85.0,
        avgTps: 62.0,
        cacheSavingsUsd: 0.8
      ),
      currentWindow: CardWindowMetrics(costUsd: nil, totalTokens: 0, turnCount: 0),
      days30: CardWindowMetrics(costUsd: 40.0, totalTokens: 1_200_000, turnCount: 40),
      daily30: [],
      projects: nil,
      recentWindows: [],
      topModel: "claude-sonnet-4-5"
    )

    let snap = MenuBarRenderSnapshot(
      isActiveOverall: true,
      orderedProviderKeys: ["claude"],
      providerLabels: ["claude": "Claude"],
      cards: ["claude": claudeCard]
    )
    let out = MenuBarFormatter.format(
      config: MenuBarCustomConfig(items: [.quotaPct], selectedProviders: ["claude"]),
      usageScope: .provider,
      quotaDisplayMode: .remaining,
      snapshot: snap
    )
    #expect(out == "Claude 剩68%")

    var evaluator = QuotaAlertEvaluator(cooldownSeconds: 0)
    let seed = UsageSummaryResponse(cards: ["claude": claudeCard])
    #expect(evaluator.evaluate(usage: seed, apps: [:], displayNames: ["claude": "Claude Desktop"]).isEmpty)
    let lowCard = CodexBarCardSnapshot(
      accountEmail: "dev@anthropic.example",
      planTitle: "Max 5x",
      quotaWindows: [CardQuotaWindow(id: "claude-5h", title: "Claude 会话", remainingPct: 4.0)],
      resetCreditsText: nil,
      quotaHint: nil,
      latestTpsText: nil,
      latestCacheText: nil,
      latestTurnSubline: nil,
      today: claudeCard.today,
      currentWindow: claudeCard.currentWindow,
      days30: claudeCard.days30,
      daily30: [],
      projects: nil,
      recentWindows: [],
      topModel: nil
    )
    let alerts = evaluator.evaluate(
      usage: UsageSummaryResponse(cards: ["claude": lowCard]),
      apps: [:],
      displayNames: ["claude": "Claude Desktop"]
    )
    #expect(alerts.map(\.dedupeKey) == ["quota:claude:claude-5h:critical"])
  }

  @Test("UsageQueryKey and UsageFetchGate prevent filter-mismatch UI and CSV exports during force refresh")
  func usageFilterScopeAndCsvGating() {
    let all7 = UsageQueryKey(days: 7, toolFilter: "all")
    let codex30 = UsageQueryKey(days: 30, toolFilter: "codex")
    let codex7 = UsageQueryKey(days: 7, toolFilter: "codex")

    #expect(all7.csvFilename == "ai-turn-meter-usage-7d.csv")
    #expect(codex30.csvFilename == "ai-turn-meter-usage-codex-30d.csv")
    #expect(UsageQueryKey(days: 0, toolFilter: "ext:my/gw").csvFilename == "ai-turn-meter-usage-ext-my-gw-all.csv")

    // Explicit filter change during an in-flight forceRefresh MUST NOT be skipped.
    #expect(
      UsageFetchGate.shouldSkipFetch(
        silent: false,
        forceRefresh: false,
        inFlightIsForce: true,
        loading: true,
        activeScope: codex30,
        lastScope: all7,
        elapsedSinceLastStart: 0.05
      ) == false
    )
    // Same-scope silent background poll during forceRefresh IS suppressed.
    #expect(
      UsageFetchGate.shouldSkipFetch(
        silent: true,
        forceRefresh: false,
        inFlightIsForce: true,
        loading: true,
        activeScope: all7,
        lastScope: all7,
        elapsedSinceLastStart: 0.1
      ) == true
    )

    let respAll7 = UsageSummaryResponse(days: 7, tool: nil)
    let respCodex7 = UsageSummaryResponse(days: 7, tool: "codex")
    let respCodex30 = UsageSummaryResponse(days: 30, tool: "codex")

    // Stale seq or mismatched scope response must be rejected, and CSV export blocked when mismatched.
    #expect(UsageFetchGate.shouldAcceptResponse(requestSeq: 4, currentSeq: 5, response: respCodex30, activeScope: codex30) == false)
    #expect(UsageFetchGate.shouldAcceptResponse(requestSeq: 5, currentSeq: 5, response: respAll7, activeScope: codex7) == false)
    #expect(UsageFetchGate.shouldAcceptResponse(requestSeq: 5, currentSeq: 5, response: respCodex30, activeScope: codex30) == true)

    #expect(UsageFetchGate.canExportCsv(data: respAll7, activeScope: codex7) == false)
    #expect(UsageFetchGate.canExportCsv(data: respCodex7, activeScope: codex7) == true)
    #expect(UsageQueryKey(response: respAll7) == all7)
  }

  @Test("CookieUtils strict weak ordering, host matching, dmg filename sanitization, and HTTPS-only updates")
  func cookieUtilsAndUpdateHardening() throws {
    let propsA: [HTTPCookiePropertyKey: Any] = [
      .domain: "example.co",
      .path: "/a/b/c",
      .name: "sid",
      .value: "1",
    ]
    let propsB: [HTTPCookiePropertyKey: Any] = [
      .domain: "sub.example.com",
      .path: "/",
      .name: "sid",
      .value: "2",
    ]
    let cA = try #require(HTTPCookie(properties: propsA))
    let cB = try #require(HTTPCookie(properties: propsB))
    let sortedAB = CookieUtils.sortCookiesBySpecificity([cA, cB])
    let sortedBA = CookieUtils.sortCookiesBySpecificity([cB, cA])
    #expect(sortedAB.map(\.domain) == ["example.co", "sub.example.com"])
    #expect(sortedBA.map(\.domain) == ["example.co", "sub.example.com"])

    #expect(CookieUtils.hostMatches("app.claude.ai", domain: "claude.ai") == true)
    #expect(CookieUtils.hostMatches(".claude.ai", domain: "claude.ai") == true)
    #expect(CookieUtils.hostMatches("claude.ai.evil.com", domain: "claude.ai") == false)
    #expect(CookieUtils.hostMatches("evil-cursor.com", domain: "cursor.com") == false)

    #expect(CookieUtils.sanitizedDmgFilename(urlLastPathComponent: "../../etc/passwd", version: "../../1.0") == "Wick-1.0.dmg")
    #expect(CookieUtils.sanitizedDmgFilename(urlLastPathComponent: "bad", version: "../../../") == "Wick-update.dmg")
    #expect(CookieUtils.sanitizedDmgFilename(urlLastPathComponent: "Wick-0.3.2-arm64.dmg", version: "0.3.2") == "Wick-0.3.2-arm64.dmg")

    let httpPayload: [String: Any] = [
      "version": "9.9.9",
      "url": "http://example.com/app.dmg",
    ]
    let httpOutcome = UpdateChecker.parseReleaseJson(try JSONSerialization.data(withJSONObject: httpPayload), currentVersion: "0.2.39")
    if case .invalidResponse = httpOutcome {
      // expected
    } else {
      Issue.record("Expected .invalidResponse for http:// download URL, got \(httpOutcome)")
    }

    let mixedPayload: [String: Any] = [
      "version": "9.9.9",
      "dmgUrl": "https://example.com/app.dmg",
      "sha256Url": "http://example.com/app.dmg.sha256",
      "html_url": "file:///etc/passwd",
    ]
    let mixedOutcome = UpdateChecker.parseReleaseJson(try JSONSerialization.data(withJSONObject: mixedPayload), currentVersion: "0.2.39")
    guard case .updateAvailable(let info) = mixedOutcome else {
      Issue.record("Expected .updateAvailable for https dmgUrl")
      return
    }
    #expect(info.sha256Url == nil)
    #expect(info.releasePageUrl == nil)
  }

  @Test("MeterFormat always emits POSIX dot decimals and strips .0 consistently")
  func meterFormatPosixLocale() {
    #expect(MeterFormat.tokens(1_200) == "1.2k")
    #expect(MeterFormat.tokens(2_000) == "2k")
    #expect(MeterFormat.tokens(1_500_000) == "1.5M")
    #expect(MeterFormat.bytes(1_536) == "1.5 KB")
    #expect(MeterFormat.bytes(2_097_152) == "2 MB")
    #expect(MeterFormat.money(0.0042) == "$0.0042")
    #expect(MeterFormat.money(12.3) == "$12.30")
    #expect(MeterFormat.tps(45.0) == "45 tok/s")
    #expect(MeterFormat.tps(45.6) == "45.6 tok/s")
    #expect(MeterFormat.pct(80.0) == "80%")
    #expect(MeterFormat.pct(80.4) == "80.4%")
  }

  @Test("PopoverSectionsConfig defaults external providers to overview-only and persists explicit tab overrides")
  func popoverTabVisibilityDefaultsAndPersistence() throws {
    var sections = PopoverSectionsConfig()
    #expect(sections.showsPopoverTab(for: "antigravity", isExternal: false) == true)
    #expect(sections.showsPopoverTab(for: "ext:corp-token", isExternal: true) == false)

    sections.setShowsPopoverTab(true, for: "ext:corp-token", isExternal: true)
    #expect(sections.showsPopoverTab(for: "ext:corp-token", isExternal: true) == true)
    #expect(sections.providerTabVisibility["ext:corp-token"] == true)

    sections.setShowsPopoverTab(false, for: "ext:corp-token", isExternal: true)
    #expect(sections.showsPopoverTab(for: "ext:corp-token", isExternal: true) == false)
    #expect(sections.providerTabVisibility["ext:corp-token"] == nil)

    sections.setShowsPopoverTab(false, for: "antigravity", isExternal: false)
    #expect(sections.showsPopoverTab(for: "antigravity", isExternal: false) == false)
    let encoded = try JSONEncoder().encode(sections)
    let decoded = try JSONDecoder().decode(PopoverSectionsConfig.self, from: encoded)
    #expect(decoded == sections)

    // Legacy JSON without providerTabVisibility still decodes cleanly
    let legacyJson = #"{"showMiniChart":true,"showRecentWindows":false,"showRecentSessions":true,"showFooterModelInfo":true}"#
    let legacyDecoded = try JSONDecoder().decode(PopoverSectionsConfig.self, from: Data(legacyJson.utf8))
    #expect(legacyDecoded.providerTabVisibility.isEmpty)
    #expect(legacyDecoded.showsPopoverTab(for: "ext:corp-token", isExternal: true) == false)
    #expect(legacyDecoded.showsPopoverTab(for: "cursor", isExternal: false) == true)
  }

  @Test("PrivacyRedactor masks costs, tokens, emails, and workspace paths when enabled")
  func privacyRedactorMasksSensitiveValues() {
    #expect(PrivacyRedactor.redactCost("$12.34", enabled: false) == "$12.34")
    #expect(PrivacyRedactor.redactCost("$12.34", enabled: true) == "$••")
    #expect(PrivacyRedactor.redactCost("¥88.00", enabled: true) == "¥••")
    #expect(PrivacyRedactor.redactCost("--", enabled: true) == "--")
    #expect(PrivacyRedactor.redactTokens("12.4k", enabled: true) == "•••")
    #expect(PrivacyRedactor.redactEmail("alice@example.com", enabled: true) == "a•••@•••")
    #expect(PrivacyRedactor.redactEmail("alice@example.com", enabled: false) == "alice@example.com")
    #expect(PrivacyRedactor.redactPath("/Users/alice/Project/secret", enabled: true) == "•••/••••")
    #expect(PrivacyRedactor.redactText("fix auth bug", enabled: true) == "•••")
  }

  @Test("QuotaAlertEvaluator supports pace alerts, custom thresholds, quiet hours wrap, and preserves pace dedupe")
  func quotaAlertEvaluatorPaceCustomAndQuietHours() throws {
    let cal = Calendar(identifier: .gregorian)
    let hour23 = cal.date(from: DateComponents(year: 2026, month: 4, day: 1, hour: 23, minute: 30))!
    let hour02 = cal.date(from: DateComponents(year: 2026, month: 4, day: 2, hour: 2, minute: 0))!
    let hour10 = cal.date(from: DateComponents(year: 2026, month: 4, day: 2, hour: 10, minute: 0))!
    #expect(QuotaAlertEvaluator.isWithinQuietHours(now: hour23, startHour: 23, endHour: 8, calendar: cal) == true)
    #expect(QuotaAlertEvaluator.isWithinQuietHours(now: hour02, startHour: 23, endHour: 8, calendar: cal) == true)
    #expect(QuotaAlertEvaluator.isWithinQuietHours(now: hour10, startHour: 23, endHour: 8, calendar: cal) == false)

    let cfg = QuotaAlertConfig(
      quotaWarningPct: 25,
      quotaCriticalPct: 8,
      paceAlertEnabled: true,
      paceMinElapsedRatio: 0.15,
      paceMinDeficitPct: 10,
      quietHoursStart: 23,
      quietHoursEnd: 8
    )
    var eval = QuotaAlertEvaluator(cooldownSeconds: 0, config: cfg)

    func makeCard(rem: Double, pace: Double?) -> CodexBarCardSnapshot {
      CodexBarCardSnapshot(
        accountEmail: "dev@example.com",
        planTitle: "Pro",
        quotaWindows: [CardQuotaWindow(id: "5h", title: "5h", remainingPct: rem, pacePct: pace)],
        resetCreditsText: nil,
        quotaHint: nil,
        latestTpsText: nil,
        latestCacheText: nil,
        latestTurnSubline: nil,
        today: CardTodayMetrics(costUsd: nil, totalTokens: 20, totalInputTokens: 10, outputTokens: 10, turnCount: 1, callCount: 1, cacheRatePct: nil, avgTps: nil, cacheSavingsUsd: nil),
        currentWindow: CardWindowMetrics(costUsd: nil, totalTokens: 0, turnCount: 0),
        days30: CardWindowMetrics(costUsd: nil, totalTokens: 0, turnCount: 0),
        daily30: [],
        projects: nil,
        recentWindows: [],
        topModel: nil
      )
    }

    // Seed baseline
    _ = eval.evaluate(usage: UsageSummaryResponse(cards: ["codex": makeCard(rem: 80, pace: 80)]), apps: [:], now: hour10)
    // Pace deficit: elapsed = 30% (pacePct 70), remaining = 55 -> deficit = 15 >= 10 -> triggers pace once
    let pace1 = eval.evaluate(usage: UsageSummaryResponse(cards: ["codex": makeCard(rem: 55, pace: 70)]), apps: [:], now: hour10)
    #expect(pace1.map(\.dedupeKey) == ["pace:codex:5h"])
    // Subsequent poll with same/slightly lower remainingPct > rearmPct must NOT re-emit pace
    let pace2 = eval.evaluate(usage: UsageSummaryResponse(cards: ["codex": makeCard(rem: 52, pace: 68)]), apps: [:], now: hour10)
    #expect(pace2.isEmpty)
    // Quiet hours suppresses custom warning threshold alert
    let muted = eval.evaluate(usage: UsageSummaryResponse(cards: ["codex": makeCard(rem: 22, pace: 60)]), apps: [:], now: hour23)
    #expect(muted.isEmpty)
  }

  @Test("Decodes new analytics, quota history, session timeline, incidents, and multi-account cards")
  func decodesAnalyticsHistoryIncidentsAndAccounts() throws {
    let json = #"""
    {
      "days": 7,
      "today": { "turnCount": 2, "callCount": 2, "totalInputTokens": 100, "uncachedInputTokens": 100, "cacheReadTokens": 0, "cacheWriteTokens": 0, "outputTokens": 50, "thinkingTokens": 0, "totalTokens": 150, "pricedTurnCount": 2, "unpricedTurnCount": 0 },
      "totals": { "turnCount": 2, "callCount": 2, "totalInputTokens": 100, "uncachedInputTokens": 100, "cacheReadTokens": 0, "cacheWriteTokens": 0, "outputTokens": 50, "thinkingTokens": 0, "totalTokens": 150, "pricedTurnCount": 2, "unpricedTurnCount": 0 },
      "byTool": [],
      "byModel": [],
      "daily": [],
      "roi": {
        "total": { "planFeeUsd": 20.0, "apiCostUsd": 68.0, "multiplier": 3.4, "netSavingsUsd": 48.0 },
        "byTool": {
          "antigravity": { "planFeeUsd": 20.0, "apiCostUsd": 68.0, "multiplier": 3.4, "netSavingsUsd": 48.0 }
        }
      },
      "cards": {
        "antigravity": {
          "accountEmail": "work@example.com",
          "planTitle": "AI Ultra",
          "quotaWindows": [
            { "id": "gemini", "title": "Gemini", "remainingPct": 85.0, "pacePct": 90.0, "windowSeconds": 18000 }
          ],
          "today": { "totalTokens": 150, "totalInputTokens": 100, "outputTokens": 50, "turnCount": 2, "callCount": 2 },
          "currentWindow": { "totalTokens": 150, "turnCount": 2 },
          "days30": { "totalTokens": 150, "turnCount": 2 },
          "daily30": [],
          "recentWindows": [],
          "accounts": [
            { "id": "a1", "accountEmail": "work@example.com", "label": "工作", "isActive": true, "stale": false },
            { "id": "a2", "accountEmail": "me@example.com", "label": "个人", "isActive": false, "stale": true }
          ]
        }
      }
    }
    """#
    let decoded = try JSONDecoder().decode(UsageSummaryResponse.self, from: Data(json.utf8))
    #expect(decoded.roi?.total.multiplier == 3.4)
    #expect(decoded.cards?["antigravity"]?.accounts?.count == 2)
    #expect(decoded.cards?["antigravity"]?.accounts?[1].stale == true)
    #expect(decoded.cards?["antigravity"]?.quotaWindows?[0].windowSeconds == 18000)

    let analyticsJson = #"{"days":7,"turnCount":12,"activeMinutes":95.5,"activeHours":1.59,"activeDays":3,"avgMinutesPerActiveDay":31.8,"longestSessionMinutes":45.0,"hourly":[{"hour":10,"turnCount":4,"activeMinutes":30.0}],"cacheDiagnostics":{"avgCacheRatePct":78.5,"ttlDropCount":1,"totalCacheReadTokens":5000,"totalCacheWriteTokens":400,"uncachedAfterDropTokens":250}}"#
    let analytics = try JSONDecoder().decode(UsageAnalyticsResponse.self, from: Data(analyticsJson.utf8))
    #expect(analytics.activeHours == 1.59)
    #expect(analytics.cacheDiagnostics.ttlDropCount == 1)
  }

  @Test("ExternalProviderAuth decodes token fields and QuotaAlertConfig quietHours + PrivacyRedactor work")
  func externalTokenAuthQuietHoursAndPrivacy() throws {
    let authJson = #"""
    {
      "type": "token",
      "label": "配置 API Token",
      "hint": "填写 Access Token",
      "fields": [
        { "key": "baseUrl", "label": "站点地址", "placeholder": "https://api.example.com", "required": true, "secret": false },
        { "key": "userId", "label": "User ID", "required": false }
      ]
    }
    """#
    let auth = try JSONDecoder().decode(ExternalProviderAuth.self, from: Data(authJson.utf8))
    #expect(auth.isToken == true)
    #expect(auth.isWebCookie == false)
    #expect(auth.supportsUiAuth == true)
    #expect(auth.fields?.count == 2)
    #expect(auth.fields?[0].key == "baseUrl")
    #expect(auth.fields?[0].required == true)

    let cal = Calendar(identifier: .gregorian)
    let h23 = cal.date(from: DateComponents(year: 2026, month: 4, day: 1, hour: 23, minute: 15))!
    let h03 = cal.date(from: DateComponents(year: 2026, month: 4, day: 2, hour: 3, minute: 0))!
    let h12 = cal.date(from: DateComponents(year: 2026, month: 4, day: 2, hour: 12, minute: 0))!
    let wrapCfg = QuotaAlertConfig(quietHoursStart: 23, quietHoursEnd: 8)
    #expect(wrapCfg.isWithinQuietHours(h23, calendar: cal) == true)
    #expect(wrapCfg.isWithinQuietHours(h03, calendar: cal) == true)
    #expect(wrapCfg.isWithinQuietHours(h12, calendar: cal) == false)

    let dayCfg = QuotaAlertConfig(quietHoursStart: 9, quietHoursEnd: 17)
    #expect(dayCfg.isWithinQuietHours(h12, calendar: cal) == true)
    #expect(dayCfg.isWithinQuietHours(h23, calendar: cal) == false)

    #expect(QuotaAlertConfig.defaultConfig.isWithinQuietHours(h12, calendar: cal) == false)
    #expect(PrivacyRedactor.redactText("secret-project", enabled: true) == "•••")
    #expect(PrivacyRedactor.redactCost("¥12.34", enabled: true) == "¥••")
  }

  @Test("MeterFormat.localDayBoundsMs validates calendar dates and computes exact bounds")
  func localDayBoundsValidation() {
    var cal = Calendar(identifier: .gregorian)
    cal.timeZone = TimeZone(secondsFromGMT: 8 * 3600)!
    let valid = MeterFormat.localDayBoundsMs(isoDay: "2026-12-18", calendar: cal)
    #expect(valid != nil)
    if let bounds = valid {
      #expect(abs((bounds.endMs - bounds.startMs + 1.0) - 86_400_000.0) < 0.5)
    }
    #expect(MeterFormat.localDayBoundsMs(isoDay: "2026-02-30", calendar: cal) == nil)
    #expect(MeterFormat.localDayBoundsMs(isoDay: "2026-13-01", calendar: cal) == nil)
    #expect(MeterFormat.localDayBoundsMs(isoDay: "bad-date", calendar: cal) == nil)
  }

  @Test("QuotaBurndownAnalyzer detects reset cycles, computes burn rate and ETA, and handles edge cases")
  func quotaBurndownAnalyzerCalculations() {
    let hourMs = 3_600_000.0
    let base = 1_700_000_000_000.0
    let pts: [QuotaHistoryPoint] = [
      QuotaHistoryPoint(capturedAtMs: base, remainingPct: 80.0, resetAtMs: base + 5 * hourMs),
      QuotaHistoryPoint(capturedAtMs: base + 1 * hourMs, remainingPct: 60.0, resetAtMs: base + 5 * hourMs),
      // Reset jump (+35% and new resetAtMs)
      QuotaHistoryPoint(capturedAtMs: base + 2 * hourMs, remainingPct: 95.0, resetAtMs: base + 10 * hourMs),
      QuotaHistoryPoint(capturedAtMs: base + 4 * hourMs, remainingPct: 75.0, resetAtMs: base + 10 * hourMs),
    ]
    let stats = QuotaBurndownAnalyzer.analyze(points: pts)
    #expect(stats.resetIndices == [2])
    #expect(stats.burnRatePerHour != nil)
    #expect(stats.estimatedExhaustionHours != nil)
    if let rate = stats.burnRatePerHour, let eta = stats.estimatedExhaustionHours {
      #expect(abs(rate - 10.0) < 0.01)
      #expect(abs(eta - 7.5) < 0.01)
    }

    // Flat series -> nil burn rate
    let flat = [
      QuotaHistoryPoint(capturedAtMs: base, remainingPct: 90.0),
      QuotaHistoryPoint(capturedAtMs: base + 2 * hourMs, remainingPct: 90.0),
    ]
    let flatStats = QuotaBurndownAnalyzer.analyze(points: flat)
    #expect(flatStats.burnRatePerHour == nil)
    #expect(flatStats.estimatedExhaustionHours == nil)

    // Single point -> nil burn rate
    let singleStats = QuotaBurndownAnalyzer.analyze(points: [QuotaHistoryPoint(capturedAtMs: base, remainingPct: 50.0)])
    #expect(singleStats.burnRatePerHour == nil)
    #expect(singleStats.resetIndices.isEmpty)
  }

  @Test("SessionsListResponse and MeterConfigPayload toolBudgets decode cleanly")
  func sessionsListAndToolBudgetsDecoding() throws {
    let sessionsJson = """
    {
      "sessions": [
        {
          "sessionId": "ses-42",
          "tool": "claude",
          "title": "Fix parser bug",
          "workspacePath": "/tmp/demo-repo",
          "model": "claude-sonnet-4-6",
          "modelCount": 2,
          "totalTokens": 18400,
          "avgTps": 72.4,
          "estimatedCostUsd": 0.42,
          "turnCount": 5,
          "lastActiveAtMs": 1700000000000,
          "isActive": true
        }
      ]
    }
    """
    let decodedSessions = try JSONDecoder().decode(SessionsListResponse.self, from: Data(sessionsJson.utf8))
    #expect(decodedSessions.sessions.count == 1)
    #expect(decodedSessions.sessions.first?.sessionId == "ses-42")
    #expect(decodedSessions.sessions.first?.isActive == true)
    #expect(decodedSessions.sessions.first?.turnCount == 5)

    let configJson = """
    {
      "enabled": true,
      "tools": { "codex": true, "claude": true },
      "toolBudgets": {
        "claude": { "dailyUsd": 5.0, "weeklyUsd": 25.0, "monthlyUsd": 80.0 },
        "codex": { "monthlyUsd": 120.0 }
      }
    }
    """
    let decodedConfig = try JSONDecoder().decode(MeterConfigPayload.self, from: Data(configJson.utf8))
    #expect(decodedConfig.toolBudgets?["claude"]?.dailyUsd == 5.0)
    #expect(decodedConfig.toolBudgets?["claude"]?.weeklyUsd == 25.0)
    #expect(decodedConfig.toolBudgets?["claude"]?.monthlyUsd == 80.0)
    #expect(decodedConfig.toolBudgets?["codex"]?.monthlyUsd == 120.0)
    #expect(decodedConfig.toolBudgets?["codex"]?.dailyUsd == nil)
  }

  @Test("BudgetConfigMerge supports all 9 built-in tools, clears empty managed entries, and preserves external keys")
  func budgetConfigMergePreservesUnmanagedKeys() {
    let managed = ProviderOrder.defaultBuiltIn
    #expect(managed.count == 9)
    #expect(managed.contains("codebuddy"))
    #expect(managed.contains("opencode"))
    #expect(managed.contains("gemini-cli"))
    #expect(managed.contains("cline"))

    let existingFees: [String: Double] = [
      "codex": 200,
      "opencode": 15,
      "openrouter": 50,
    ]
    let mergedFees = BudgetConfigMerge.mergePlanFees(
      existing: existingFees,
      editedTexts: [
        "codex": "20",
        "opencode": "",
        "gemini-cli": " 12.5 ",
        "cline": "0",
      ],
      managedKeys: managed
    )
    #expect(mergedFees["codex"] == 20)
    #expect(mergedFees["gemini-cli"] == 12.5)
    #expect(mergedFees["opencode"] == nil)
    #expect(mergedFees["cline"] == nil)
    #expect(mergedFees["openrouter"] == 50)

    let existingBudgets: [String: ToolBudgetConfig] = [
      "claude": ToolBudgetConfig(dailyUsd: 5, weeklyUsd: 20, monthlyUsd: 80),
      "opencode": ToolBudgetConfig(monthlyUsd: 30),
      "openrouter": ToolBudgetConfig(dailyUsd: 10, monthlyUsd: 100),
    ]
    let mergedBudgets = BudgetConfigMerge.mergeToolBudgets(
      existing: existingBudgets,
      editedTexts: [
        "claude": (daily: "", weekly: "25", monthly: ""),
        "opencode": (daily: "", weekly: "", monthly: ""),
        "cline": (daily: "2.5", weekly: "", monthly: "40"),
      ],
      managedKeys: managed
    )
    #expect(mergedBudgets["claude"] == ToolBudgetConfig(dailyUsd: nil, weeklyUsd: 25, monthlyUsd: nil))
    #expect(mergedBudgets["opencode"] == nil)
    #expect(mergedBudgets["cline"] == ToolBudgetConfig(dailyUsd: 2.5, weeklyUsd: nil, monthlyUsd: 40))
    #expect(mergedBudgets["openrouter"] == ToolBudgetConfig(dailyUsd: 10, weeklyUsd: nil, monthlyUsd: 100))
  }
}
