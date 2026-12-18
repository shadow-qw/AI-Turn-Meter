import AITurnMeterCore
import SwiftUI

struct QuotaBurndownView: View {
  let tool: String
  let accounts: [ProviderAccountSnapshot]?
  @ObservedObject var viewModel: MeterViewModel

  @State private var hours: Int = 168
  @State private var selectedAccount: String = ""
  @State private var history: QuotaHistoryResponse? = nil
  @State private var loading: Bool = false

  private var accountOptions: [String] {
    var set = Set<String>()
    for acc in accounts ?? [] {
      let key = (acc.accountEmail ?? acc.id).lowercased()
      if !key.isEmpty { set.insert(key) }
    }
    for s in history?.series ?? [] where !s.accountKey.isEmpty {
      set.insert(s.accountKey)
    }
    return Array(set).sorted()
  }

  private var filteredSeries: [QuotaHistorySeries] {
    let all = history?.series ?? []
    if selectedAccount.isEmpty { return all }
    return all.filter { $0.accountKey.lowercased() == selectedAccount.lowercased() }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 8) {
        Text("配额燃尽趋势")
          .font(.subheadline.weight(.semibold))
        Spacer()
        if accountOptions.count > 1 {
          Picker("账号", selection: $selectedAccount) {
            Text("全部账号").tag("")
            ForEach(accountOptions, id: \.self) { acc in
              Text(PrivacyRedactor.redactEmail(acc, enabled: viewModel.privacyMode)).tag(acc)
            }
          }
          .labelsHidden()
          .pickerStyle(.menu)
          .frame(maxWidth: 160)
        }
        Picker("范围", selection: $hours) {
          Text("24h").tag(24)
          Text("7d").tag(168)
          Text("30d").tag(720)
        }
        .labelsHidden()
        .pickerStyle(.segmented)
        .frame(width: 150)
      }

      if loading && history == nil {
        HStack(spacing: 6) {
          ProgressView().controlSize(.small)
          Text("正在加载配额历史…")
            .font(.caption)
            .foregroundColor(.secondary)
        }
        .frame(maxWidth: .infinity, minHeight: 96)
      } else if filteredSeries.isEmpty || filteredSeries.allSatisfy({ $0.points.isEmpty }) {
        Text("暂无足够的历史配额采样点（每轮后台探针会自动持久化保存）")
          .font(.caption)
          .foregroundColor(.secondary)
          .padding(.vertical, 12)
      } else {
        ForEach(filteredSeries.prefix(4)) { series in
          QuotaBurndownSeriesCard(
            series: series,
            hours: hours,
            accentColor: viewModel.toolAccentColor(for: tool),
            showAccount: accountOptions.count > 1 && selectedAccount.isEmpty,
            privacyMode: viewModel.privacyMode
          )
        }

        if let cycles = history?.cycles, !cycles.isEmpty {
          VStack(alignment: .leading, spacing: 4) {
            Text("历史重置周期")
              .font(.caption.weight(.medium))
              .foregroundColor(.secondary)
            ForEach(cycles.prefix(5)) { cycle in
              HStack(spacing: 8) {
                Text(cycle.windowTitle)
                  .font(.caption)
                  .lineLimit(1)
                Spacer()
                Text("最低 \(MeterFormat.pct(cycle.minRemainingPct)) · \(cycle.pointCount) 次采样")
                  .font(.caption.monospacedDigit())
                  .foregroundColor(.secondary)
              }
            }
          }
          .padding(.top, 4)
        }
      }
    }
    .onAppear {
      reloadHistory()
    }
    .onChange(of: tool) { _ in
      selectedAccount = ""
      reloadHistory()
    }
    .onChange(of: hours) { _ in
      reloadHistory()
    }
  }

  private func reloadHistory() {
    loading = true
    let currentTool = tool
    let currentHours = hours
    Task {
      let res = await viewModel.fetchQuotaHistory(tool: currentTool, hours: currentHours)
      await MainActor.run {
        if self.tool == currentTool && self.hours == currentHours {
          self.history = res
          self.loading = false
        }
      }
    }
  }
}

private struct QuotaBurndownSeriesCard: View {
  private static let fmtLock = NSLock()
  private static let hoverDateFormatter: DateFormatter = {
    let f = DateFormatter()
    f.calendar = Calendar(identifier: .gregorian)
    f.locale = Locale(identifier: "en_US_POSIX")
    f.dateFormat = "MM-dd HH:mm"
    return f
  }()
  private static let axisHourFormatter: DateFormatter = {
    let f = DateFormatter()
    f.calendar = Calendar(identifier: .gregorian)
    f.locale = Locale(identifier: "en_US_POSIX")
    f.dateFormat = "HH:mm"
    return f
  }()
  private static let axisDayFormatter: DateFormatter = {
    let f = DateFormatter()
    f.calendar = Calendar(identifier: .gregorian)
    f.locale = Locale(identifier: "en_US_POSIX")
    f.dateFormat = "M/d"
    return f
  }()

  let series: QuotaHistorySeries
  let hours: Int
  let accentColor: Color
  let showAccount: Bool
  let privacyMode: Bool

  @State private var hoveredIndex: Int? = nil

  private let leftGutter: CGFloat = 28
  private let rightPad: CGFloat = 6
  private let topPad: CGFloat = 6
  private let bottomPad: CGFloat = 6

  private func formatHoverTime(_ ms: Double) -> String {
    let d = Date(timeIntervalSince1970: ms / 1000.0)
    Self.fmtLock.lock()
    defer { Self.fmtLock.unlock() }
    Self.hoverDateFormatter.timeZone = TimeZone.current
    return Self.hoverDateFormatter.string(from: d)
  }

  private func formatAxisTime(_ ms: Double) -> String {
    let d = Date(timeIntervalSince1970: ms / 1000.0)
    Self.fmtLock.lock()
    defer { Self.fmtLock.unlock() }
    let f = hours <= 24 ? Self.axisHourFormatter : Self.axisDayFormatter
    f.timeZone = TimeZone.current
    return f.string(from: d)
  }

  var body: some View {
    let pts = series.points
    let stats = QuotaBurndownAnalyzer.analyze(points: pts)
    let activeHoverIndex = hoveredIndex.flatMap { ($0 >= 0 && $0 < pts.count) ? $0 : nil }

    VStack(alignment: .leading, spacing: 5) {
      HStack(spacing: 6) {
        Text(series.windowTitle)
          .font(.caption.weight(.medium))
        if showAccount {
          Text(PrivacyRedactor.redactEmail(series.accountKey, enabled: privacyMode))
            .font(.caption2)
            .foregroundColor(.secondary)
            .lineLimit(1)
        }
        Spacer()
        if let idx = activeHoverIndex {
          let pt = pts[idx]
          let paceStr = pt.pacePct.map { " · 节奏 \(MeterFormat.pct($0))" } ?? ""
          Text("\(formatHoverTime(pt.capturedAtMs)) · 剩余 \(MeterFormat.pct(pt.remainingPct))\(paceStr)")
            .font(.caption2.weight(.medium).monospacedDigit())
            .foregroundColor(.primary)
            .lineLimit(1)
        } else {
          if let rate = stats.burnRatePerHour, let eta = stats.estimatedExhaustionHours, eta <= 72 {
            Text(String(format: "约 %.1f%%/h · ~%.1fh", rate, eta))
              .font(.caption2.monospacedDigit())
              .foregroundColor(eta <= 2.0 ? WickPalette.warning : .secondary)
              .padding(.horizontal, 6)
              .padding(.vertical, 1.5)
              .background(Capsule().fill(WickPalette.surfaceSubtle))
          } else if let rate = stats.burnRatePerHour {
            Text(String(format: "约 %.1f%%/h", rate))
              .font(.caption2.monospacedDigit())
              .foregroundColor(.secondary)
              .padding(.horizontal, 6)
              .padding(.vertical, 1.5)
              .background(Capsule().fill(WickPalette.surfaceSubtle))
          }
          if let last = pts.last {
            Text("最新 \(MeterFormat.pct(last.remainingPct))")
              .font(.caption2.monospacedDigit())
              .foregroundColor(.secondary)
          }
        }
      }

      ZStack(alignment: .topLeading) {
        Canvas { context, size in
          let plotW = max(8, size.width - leftGutter - rightPad)
          let plotH = max(8, size.height - topPad - bottomPad)
          guard !pts.isEmpty else { return }

          let minT = pts.first!.capturedAtMs
          let maxT = max(pts.last!.capturedAtMs, minT + 1)
          let yForPct: (Double) -> CGFloat = { pct in
            let clamped = max(0, min(100, pct))
            return topPad + plotH * (1.0 - CGFloat(clamped / 100.0))
          }
          let xForPoint: (QuotaHistoryPoint) -> CGFloat = { pt in
            if pts.count == 1 { return leftGutter + plotW * 0.5 }
            return leftGutter + CGFloat((pt.capturedAtMs - minT) / (maxT - minT)) * plotW
          }

          // Grid reference lines: 100%, 50%, 20% warning, 5% critical
          let gridRefs: [(Double, Color, [CGFloat])] = [
            (100.0, Color.secondary.opacity(0.18), []),
            (50.0, Color.secondary.opacity(0.18), [2, 3]),
            (20.0, WickPalette.warning.opacity(0.55), [4, 3]),
            (5.0, WickPalette.critical.opacity(0.55), [4, 3]),
          ]
          for (pct, col, dash) in gridRefs {
            let y = yForPct(pct)
            var p = Path()
            p.move(to: CGPoint(x: leftGutter, y: y))
            p.addLine(to: CGPoint(x: leftGutter + plotW, y: y))
            context.stroke(
              p,
              with: .color(col),
              style: dash.isEmpty ? StrokeStyle(lineWidth: 0.75) : StrokeStyle(lineWidth: 1, dash: dash)
            )
          }

          // Split into contiguous cycle segments at resetIndices
          var segments: [[CGPoint]] = []
          var currentSeg: [CGPoint] = []
          for (idx, pt) in pts.enumerated() {
            let cgPt = CGPoint(x: xForPoint(pt), y: yForPct(pt.remainingPct))
            if stats.resetIndices.contains(idx) {
              if !currentSeg.isEmpty {
                segments.append(currentSeg)
                currentSeg = []
              }
              var resetPath = Path()
              resetPath.move(to: CGPoint(x: cgPt.x, y: topPad))
              resetPath.addLine(to: CGPoint(x: cgPt.x, y: topPad + plotH))
              context.stroke(
                resetPath,
                with: .color(WickPalette.paceGreen.opacity(0.55)),
                style: StrokeStyle(lineWidth: 1, dash: [3, 3])
              )
            }
            currentSeg.append(cgPt)
          }
          if !currentSeg.isEmpty {
            segments.append(currentSeg)
          }

          let bottomY = topPad + plotH
          for seg in segments {
            guard let firstPt = seg.first, let lastPt = seg.last else { continue }
            if seg.count >= 2 {
              var area = Path()
              area.move(to: CGPoint(x: firstPt.x, y: bottomY))
              for p in seg { area.addLine(to: p) }
              area.addLine(to: CGPoint(x: lastPt.x, y: bottomY))
              area.closeSubpath()
              context.fill(
                area,
                with: .linearGradient(
                  Gradient(colors: [accentColor.opacity(0.22), accentColor.opacity(0.01)]),
                  startPoint: CGPoint(x: 0, y: topPad),
                  endPoint: CGPoint(x: 0, y: bottomY)
                )
              )

              var line = Path()
              line.move(to: firstPt)
              for p in seg.dropFirst() { line.addLine(to: p) }
              context.stroke(
                line,
                with: .color(accentColor),
                style: StrokeStyle(lineWidth: 2.0, lineCap: .round, lineJoin: .round)
              )
            } else {
              context.fill(
                Path(ellipseIn: CGRect(x: firstPt.x - 2.5, y: firstPt.y - 2.5, width: 5, height: 5)),
                with: .color(accentColor)
              )
            }
          }

          if pts.count <= 24 {
            for pt in pts {
              let cx = xForPoint(pt)
              let cy = yForPct(pt.remainingPct)
              context.fill(
                Path(ellipseIn: CGRect(x: cx - 2, y: cy - 2, width: 4, height: 4)),
                with: .color(accentColor)
              )
            }
          }

          if let hIdx = activeHoverIndex {
            let hPt = pts[hIdx]
            let hx = xForPoint(hPt)
            let hy = yForPct(hPt.remainingPct)

            var cross = Path()
            cross.move(to: CGPoint(x: hx, y: topPad))
            cross.addLine(to: CGPoint(x: hx, y: bottomY))
            context.stroke(
              cross,
              with: .color(Color.primary.opacity(0.30)),
              style: StrokeStyle(lineWidth: 1, dash: [3, 2])
            )

            context.fill(
              Path(ellipseIn: CGRect(x: hx - 6, y: hy - 6, width: 12, height: 12)),
              with: .color(accentColor.opacity(0.24))
            )
            context.fill(
              Path(ellipseIn: CGRect(x: hx - 3.5, y: hy - 3.5, width: 7, height: 7)),
              with: .color(.white)
            )
            context.stroke(
              Path(ellipseIn: CGRect(x: hx - 3.5, y: hy - 3.5, width: 7, height: 7)),
              with: .color(accentColor),
              style: StrokeStyle(lineWidth: 2)
            )
          }
        }
        .frame(height: 92)
        .overlay {
          GeometryReader { geo in
            Color.clear
              .contentShape(Rectangle())
              .onContinuousHover { phase in
                switch phase {
                case .active(let loc):
                  guard !pts.isEmpty else { return }
                  let plotW = max(1, geo.size.width - leftGutter - rightPad)
                  let clampedX = min(plotW, max(0, loc.x - leftGutter))
                  let frac = Double(clampedX / plotW)
                  let minT = pts.first!.capturedAtMs
                  let maxT = max(pts.last!.capturedAtMs, minT + 1)
                  let targetMs = minT + frac * (maxT - minT)
                  var bestIdx = 0
                  var bestDist = abs(pts[0].capturedAtMs - targetMs)
                  for i in 1..<pts.count {
                    let dist = abs(pts[i].capturedAtMs - targetMs)
                    if dist < bestDist {
                      bestDist = dist
                      bestIdx = i
                    }
                  }
                  if hoveredIndex != bestIdx { hoveredIndex = bestIdx }
                case .ended:
                  hoveredIndex = nil
                }
              }
          }
        }

        // Left Y-axis percentage labels
        VStack(alignment: .trailing, spacing: 0) {
          Text("100%")
          Spacer()
          Text("50%")
          Spacer()
          Text("20%")
            .foregroundColor(WickPalette.warning.opacity(0.85))
          Spacer()
          Text("0%")
        }
        .font(.system(size: 8.5, design: .monospaced))
        .foregroundColor(.secondary.opacity(0.75))
        .frame(width: leftGutter - 4, height: 84, alignment: .trailing)
        .padding(.top, 4)
        .allowsHitTesting(false)
      }
      .background(
        RoundedRectangle(cornerRadius: 7, style: .continuous)
          .fill(WickPalette.surfaceSubtle)
      )

      if let first = pts.first, let last = pts.last {
        HStack {
          Text(formatAxisTime(first.capturedAtMs))
          Spacer()
          if pts.count >= 3 {
            let midMs = (first.capturedAtMs + last.capturedAtMs) * 0.5
            Text(formatAxisTime(midMs))
            Spacer()
          }
          Text(formatAxisTime(last.capturedAtMs))
        }
        .font(.system(size: 9.5, design: .monospaced))
        .foregroundColor(.secondary.opacity(0.75))
        .padding(.leading, leftGutter)
        .padding(.trailing, rightPad)
      }
    }
  }
}
