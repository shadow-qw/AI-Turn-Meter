import AITurnMeterCore
import AppKit
import SwiftUI

struct RecentTurnsTabView: View {
  @ObservedObject var vm: MeterViewModel
  @State private var hoveredTurnChip: String? = nil
  @State private var hideCursorCloud: Bool = false
  @State private var viewMode: Int = 0 // 0: 轮次, 1: 会话

  private var isSearching: Bool {
    !vm.recentTurnsSearch.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
      !(vm.recentTurnsDateFilter?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
  }

  private var filteredTurns: [TurnSummary] {
    if isSearching {
      let base = vm.searchResults
      return hideCursorCloud ? base.filter { $0.host != "cursor-cloud" } : base
    }
    let base = hideCursorCloud
      ? vm.recentTurns.filter { $0.host != "cursor-cloud" }
      : vm.recentTurns
    return base
  }

  var body: some View {
    VStack(spacing: 10) {
      Color.clear.frame(width: 0, height: 0)
        .onChange(of: vm.recentTurnsSearch) { _ in vm.scheduleServerSearch() }
        .onChange(of: vm.recentTurnsFilterTool) { _ in vm.scheduleServerSearch() }
        .onChange(of: vm.recentTurnsDateFilter) { _ in vm.scheduleServerSearch() }
      HStack(spacing: 8) {
        Picker("", selection: $viewMode) {
          Text("轮次").tag(0)
          Text("会话").tag(1)
        }
        .pickerStyle(.segmented)
        .labelsHidden()
        .frame(width: 96)
        .onChange(of: viewMode) { next in
          if next == 1 {
            vm.fetchRecentSessions()
          }
        }

        ScrollView(.horizontal, showsIndicators: false) {
          HStack(spacing: 4) {
            turnToolChip(key: "all", label: "全部")
            ForEach(vm.orderedKeys, id: \.self) { k in
              turnToolChip(key: k, label: vm.toolShortTitle(for: k))
            }
          }
        }

        if viewMode == 0 && (vm.recentTurnsFilterTool == "all" || vm.recentTurnsFilterTool == "cursor") {
          Button {
            hideCursorCloud.toggle()
          } label: {
            Text(hideCursorCloud ? "已隐云端" : "隐藏云端")
              .font(.system(size: 11, weight: hideCursorCloud ? .semibold : .regular))
              .foregroundColor(hideCursorCloud ? .white : .secondary)
              .padding(.horizontal, 8)
              .padding(.vertical, 4.5)
              .background(hideCursorCloud ? WickPalette.accentFill : WickPalette.surfaceSubtle)
              .clipShape(Capsule())
          }
          .buttonStyle(.plain)
          .help("隐藏 Cursor Cloud API 同步的云端摘要记录")
        }

        if viewMode == 0 {
          HStack(spacing: 5) {
            Image(systemName: "magnifyingglass")
              .font(.system(size: 11))
              .foregroundColor(.secondary)
            TextField("搜索模型 / 目录 / 回复摘要…", text: $vm.recentTurnsSearch)
              .textFieldStyle(.plain)
              .font(.system(size: 11.5))
              .accessibilityLabel("搜索历史轮次")
            if !vm.recentTurnsSearch.isEmpty {
              Button {
                vm.recentTurnsSearch = ""
              } label: {
                Image(systemName: "xmark.circle.fill")
                  .font(.system(size: 11))
                  .foregroundColor(.secondary)
              }
              .buttonStyle(.plain)
              .accessibilityLabel("清除搜索")
            }
          }
          .padding(.horizontal, 9)
          .padding(.vertical, 5)
          .frame(width: 195)
          .background(Color(nsColor: .controlBackgroundColor))
          .clipShape(Capsule())
          .overlay(Capsule().stroke(Color.primary.opacity(0.08), lineWidth: 1))
        }

        if (viewMode == 0 && vm.recentTurnsLoading) || (viewMode == 1 && vm.recentSessionsLoading) {
          ProgressView().controlSize(.small)
        } else {
          Button {
            if viewMode == 1 {
              vm.fetchRecentSessions(refresh: true)
            } else {
              vm.fetchRecentTurns()
            }
          } label: {
            Image(systemName: "arrow.clockwise")
              .font(.system(size: 12))
              .foregroundColor(.secondary)
          }
          .buttonStyle(.borderless)
          .help(viewMode == 1 ? "刷新最近会话" : "刷新最近轮次")
          .accessibilityLabel(viewMode == 1 ? "刷新最近会话" : "刷新最近轮次")
        }
      }

      if viewMode == 1 {
        if vm.recentSessionsList.isEmpty {
          Spacer()
          VStack(spacing: 6) {
            Image(systemName: "rectangle.stack")
              .font(.system(size: 24))
              .foregroundColor(.secondary.opacity(0.55))
            Text(vm.recentSessionsLoading ? "正在读取最近会话…" : "暂无匹配的会话记录")
              .font(.system(size: 12.5))
              .foregroundColor(.secondary)
          }
          Spacer()
        } else {
          ScrollView {
            LazyVStack(spacing: 8) {
              ForEach(vm.recentSessionsList) { s in
                sessionCard(s)
              }
            }
            .padding(.bottom, 4)
          }
        }
      } else {
        if isSearching {
          HStack(spacing: 6) {
            Text("全历史搜索")
              .font(.system(size: 10.5, weight: .medium))
              .foregroundColor(.secondary)
            if let day = vm.recentTurnsDateFilter, !day.isEmpty {
              HStack(spacing: 4) {
                Text("日期: \(day)")
                  .font(.system(size: 10.5, weight: .medium).monospacedDigit())
                  .foregroundColor(WickPalette.accent)
                Button {
                  vm.recentTurnsDateFilter = nil
                } label: {
                  Image(systemName: "xmark.circle.fill")
                    .font(.system(size: 10.5))
                    .foregroundColor(WickPalette.accent.opacity(0.8))
                }
                .buttonStyle(.plain)
                .accessibilityLabel("清除日期筛选")
              }
              .padding(.horizontal, 7)
              .padding(.vertical, 2)
              .background(WickPalette.accent.opacity(0.12))
              .clipShape(Capsule())
            }
            if vm.searchLoading {
              ProgressView().controlSize(.mini)
            }
            Spacer()
          }
        }

        if filteredTurns.isEmpty {
          Spacer()
          VStack(spacing: 6) {
            Image(systemName: "tray")
              .font(.system(size: 24))
              .foregroundColor(.secondary.opacity(0.55))
            Text(vm.recentTurnsLoading ? "正在读取历史轮次…" : "暂无匹配的轮次记录")
              .font(.system(size: 12.5))
              .foregroundColor(.secondary)
          }
          Spacer()
        } else {
          ScrollView {
            LazyVStack(spacing: 8) {
              ForEach(filteredTurns) { t in
                turnCard(t)
              }
              if isSearching, vm.searchNextCursor != nil {
                Button {
                  vm.performServerSearch(cursor: vm.searchNextCursor)
                } label: {
                  HStack(spacing: 5) {
                    if vm.searchLoading {
                      ProgressView().controlSize(.mini)
                    }
                    Text("加载更多历史结果")
                      .font(.system(size: 11.5, weight: .medium))
                  }
                  .frame(maxWidth: .infinity)
                  .padding(.vertical, 7)
                }
                .buttonStyle(.plain)
                .foregroundColor(.accentColor)
                .background(Color.accentColor.opacity(0.08))
                .clipShape(RoundedRectangle(cornerRadius: 8))
              }
            }
            .padding(.bottom, 4)
          }
        }
      }
    }
  }

  private func turnToolChip(key: String, label: String) -> some View {
    let active = vm.recentTurnsFilterTool == key
    let hovered = hoveredTurnChip == key
    let color = vm.toolAccentColor(for: key)
    return Button {
      vm.recentTurnsFilterTool = key
      if viewMode == 1 {
        vm.fetchRecentSessions()
      } else {
        vm.fetchRecentTurns()
      }
    } label: {
      HStack(spacing: 4) {
        if key != "all" {
          Circle().fill(hovered ? Color.white : color).frame(width: 6, height: 6)
        }
        Text(label)
          .font(.system(size: 11, weight: active ? .semibold : .medium))
      }
      .foregroundColor(hovered ? .white : (active ? .primary : .primary.opacity(0.82)))
      .padding(.horizontal, 9)
      .padding(.vertical, 4.5)
      .background(hovered ? color : (active ? Color.primary.opacity(0.10) : Color.primary.opacity(0.05)))
      .clipShape(Capsule())
    }
    .buttonStyle(.plain)
    .onHover { inside in
      if inside { hoveredTurnChip = key }
      else if hoveredTurnChip == key { hoveredTurnChip = nil }
    }
  }

  private func openWorkspacePath(_ path: String) {
    var isDir: ObjCBool = false
    if FileManager.default.fileExists(atPath: path, isDirectory: &isDir) {
      if isDir.boolValue {
        NSWorkspace.shared.open(URL(fileURLWithPath: path))
      } else {
        NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
      }
    } else {
      vm.bannerIsError = true
      vm.statusBanner = "目录不存在或已被移动：\(path)"
    }
  }

  private func costBreakdownText(_ t: TurnSummary) -> String? {
    guard let b = t.costBreakdown else { return nil }
    var parts: [String] = []
    if let v = b.uncachedInputUsd, v > 0 { parts.append("输入 \(MeterFormat.usd(v))") }
    if let v = b.cacheReadUsd, v > 0 { parts.append("缓存读 \(MeterFormat.usd(v))") }
    if let v = b.cacheWriteUsd, v > 0 { parts.append("缓存写 \(MeterFormat.usd(v))") }
    if let v = b.outputUsd, v > 0 { parts.append("输出 \(MeterFormat.usd(v))") }
    guard !parts.isEmpty else { return nil }
    var text = "成本拆解: " + parts.joined(separator: " · ")
    if b.partial == true { text += "（部分模型未定价）" }
    return text
  }

  private func turnCard(_ t: TurnSummary) -> some View {
    let toolKey = t.tool ?? ""
    let accent = vm.toolAccentColor(for: toolKey)
    let toolName = t.toolLabel ?? vm.displayTitle(for: toolKey)
    let modelName = (t.model != nil && t.model != "unknown") ? t.model! : toolName
    let workspacePath = t.workspacePath?.trimmingCharacters(in: .whitespacesAndNewlines)
    let hasWorkspacePath = !(workspacePath ?? "").isEmpty
    let wsName = workspacePath.map { ($0 as NSString).lastPathComponent }
    let appPath = vm.apps[toolKey]?.appPath

    return HStack(spacing: 0) {
      RoundedRectangle(cornerRadius: 2)
        .fill(accent)
        .frame(width: 3.5)
        .padding(.vertical, 8)
        .padding(.leading, 6)

      VStack(alignment: .leading, spacing: 6) {
        HStack(spacing: 6) {
          Text(toolName)
            .font(.system(size: 10.5, weight: .semibold))
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(accent.opacity(0.14))
            .foregroundColor(accent)
            .clipShape(Capsule())

          Text(modelName)
            .font(.system(size: 12, weight: .semibold))
            .lineLimit(1)

          if let ws = wsName, !ws.isEmpty {
            HStack(spacing: 3) {
              Image(systemName: "folder")
                .font(.system(size: 9.5))
              Text(PrivacyRedactor.redactPath(ws, enabled: vm.privacyMode))
                .lineLimit(1)
            }
            .font(.system(size: 10.5))
            .foregroundColor(.secondary)
          }

          Spacer()

          if let cost = t.estimatedCostUsd {
            Text(PrivacyRedactor.redactCost(MeterFormat.usd(cost), enabled: vm.privacyMode))
              .font(.system(size: 11, weight: .semibold))
              .monospacedDigit()
              .foregroundColor(WickPalette.accent)
              .padding(.horizontal, 6)
              .padding(.vertical, 1.5)
              .background(WickPalette.accent.opacity(0.12))
              .clipShape(Capsule())
              .help(vm.privacyMode ? "隐私模式" : (costBreakdownText(t) ?? "估算成本"))
          }

          Text(MeterFormat.timeText(t.completedAtMs))
            .font(.system(size: 10.5))
            .monospacedDigit()
            .foregroundColor(.secondary)
        }

        if let inTok = t.totalInputTokens, let outTok = t.outputTokens {
          HStack(spacing: 6) {
            metricPill(
              "输入 \(PrivacyRedactor.redactTokens(MeterFormat.tokens(inTok), enabled: vm.privacyMode))" +
              (t.cacheRatePct != nil ? " (\(MeterFormat.pct(t.cacheRatePct)))" : "")
            )
            metricPill("输出 \(PrivacyRedactor.redactTokens(MeterFormat.tokens(outTok), enabled: vm.privacyMode))")
            if let tps = t.tps, tps > 0 {
              metricPill(MeterFormat.tps(tps))
            }
            if let saved = t.cacheSavingsUsd, saved > 0 {
              metricPill("省 \(PrivacyRedactor.redactCost(MeterFormat.usd(saved), enabled: vm.privacyMode))")
            }
          }
        } else if let inline = t.inlineText {
          Text(PrivacyRedactor.redactText(inline, enabled: vm.privacyMode))
            .font(.system(size: 11.5))
            .monospacedDigit()
        }

        if let preview = t.replyPreview, !preview.isEmpty {
          Text(PrivacyRedactor.redactText(preview, enabled: vm.privacyMode))
            .font(.system(size: 11))
            .foregroundColor(.secondary)
            .lineLimit(2)
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.primary.opacity(0.035))
            .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
        }

        if hasWorkspacePath || appPath != nil || (t.sessionId?.isEmpty == false) {
          HStack(spacing: 8) {
            Spacer()
            if let sid = t.sessionId, !sid.isEmpty, !toolKey.isEmpty {
              Button {
                vm.selectedSessionForTimeline = SessionTimelineSelection(
                  tool: toolKey,
                  sessionId: sid,
                  title: wsName ?? modelName
                )
              } label: {
                Label("时间轴", systemImage: "list.bullet.below.rectangle")
                  .font(.system(size: 10.5))
              }
              .buttonStyle(.bordered)
              .controlSize(.mini)
            }
            if let ws = workspacePath, !ws.isEmpty {
              Button {
                openWorkspacePath(ws)
              } label: {
                Label("打开目录", systemImage: "folder")
                  .font(.system(size: 10.5))
              }
              .buttonStyle(.bordered)
              .controlSize(.mini)
            }
            if appPath != nil {
              Button {
                vm.openClientApp(toolKey)
              } label: {
                Label("打开 \(toolName)", systemImage: "arrow.up.forward.app")
                  .font(.system(size: 10.5))
              }
              .buttonStyle(.bordered)
              .controlSize(.mini)
              .disabled(vm.busy)
            }
          }
        }
      }
      .padding(.horizontal, 10)
      .padding(.vertical, 9)
    }
    .background(WickPalette.surfaceCard)
    .clipShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 11, style: .continuous)
        .stroke(WickPalette.surfaceBorder, lineWidth: 1)
    )
  }

  private func sessionCard(_ s: CardSessionSummary) -> some View {
    let accent = vm.toolAccentColor(for: s.tool)
    let toolName = vm.displayTitle(for: s.tool)
    let wsPath = s.workspacePath?.trimmingCharacters(in: .whitespacesAndNewlines)
    let wsName = wsPath.flatMap { $0.isEmpty ? nil : ($0 as NSString).lastPathComponent }
    let titleText = PrivacyRedactor.redactText(s.title, enabled: vm.privacyMode)

    return HStack(spacing: 0) {
      RoundedRectangle(cornerRadius: 2)
        .fill(accent)
        .frame(width: 3.5)
        .padding(.vertical, 8)
        .padding(.leading, 6)

      VStack(alignment: .leading, spacing: 6) {
        HStack(spacing: 6) {
          Text(toolName)
            .font(.system(size: 10.5, weight: .semibold))
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(accent.opacity(0.14))
            .foregroundColor(accent)
            .clipShape(Capsule())

          if s.isActive == true {
            Text("进行中")
              .font(.system(size: 10, weight: .semibold))
              .foregroundColor(.green)
              .padding(.horizontal, 6)
              .padding(.vertical, 1.5)
              .background(Color.green.opacity(0.14))
              .clipShape(Capsule())
          }

          Text(titleText)
            .font(.system(size: 12, weight: .semibold))
            .lineLimit(1)

          if let ws = wsName, !ws.isEmpty {
            HStack(spacing: 3) {
              Image(systemName: "folder")
                .font(.system(size: 9.5))
              Text(PrivacyRedactor.redactPath(ws, enabled: vm.privacyMode))
                .lineLimit(1)
            }
            .font(.system(size: 10.5))
            .foregroundColor(.secondary)
          }

          Spacer()

          if let cost = s.estimatedCostUsd {
            Text(PrivacyRedactor.redactCost(MeterFormat.usd(cost), enabled: vm.privacyMode))
              .font(.system(size: 11, weight: .semibold))
              .monospacedDigit()
              .foregroundColor(WickPalette.accent)
              .padding(.horizontal, 6)
              .padding(.vertical, 1.5)
              .background(WickPalette.accent.opacity(0.12))
              .clipShape(Capsule())
          }

          if let lastMs = s.lastActiveAtMs {
            Text(MeterFormat.timeText(lastMs))
              .font(.system(size: 10.5))
              .monospacedDigit()
              .foregroundColor(.secondary)
          }
        }

        HStack(spacing: 6) {
          if let model = s.model, !model.isEmpty, model != "unknown" {
            metricPill(model + ((s.modelCount ?? 1) > 1 ? " +\((s.modelCount ?? 1) - 1)" : ""))
          }
          if let turns = s.turnCount {
            metricPill("\(turns) 轮")
          }
          metricPill(PrivacyRedactor.redactTokens(MeterFormat.tokens(s.totalTokens), enabled: vm.privacyMode))
          if let tps = s.avgTps, tps > 0 {
            metricPill(MeterFormat.tps(tps))
          }
          Spacer()
          Button {
            vm.selectedSessionForTimeline = SessionTimelineSelection(
              tool: s.tool,
              sessionId: s.sessionId,
              title: wsName ?? s.title
            )
          } label: {
            Label("时间轴", systemImage: "list.bullet.below.rectangle")
              .font(.system(size: 10.5))
          }
          .buttonStyle(.bordered)
          .controlSize(.mini)

          if let ws = wsPath, !ws.isEmpty {
            Button {
              openWorkspacePath(ws)
            } label: {
              Label("打开目录", systemImage: "folder")
                .font(.system(size: 10.5))
            }
            .buttonStyle(.bordered)
            .controlSize(.mini)
          }
        }
      }
      .padding(.horizontal, 10)
      .padding(.vertical, 9)
    }
    .background(WickPalette.surfaceCard)
    .clipShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 11, style: .continuous)
        .stroke(WickPalette.surfaceBorder, lineWidth: 1)
    )
  }

  private func metricPill(_ text: String) -> some View {
    Text(text)
      .font(.system(size: 10.5, weight: .medium))
      .monospacedDigit()
      .foregroundColor(.primary.opacity(0.85))
      .padding(.horizontal, 7)
      .padding(.vertical, 2.5)
      .background(WickPalette.surfaceSubtle)
      .clipShape(Capsule())
  }
}
