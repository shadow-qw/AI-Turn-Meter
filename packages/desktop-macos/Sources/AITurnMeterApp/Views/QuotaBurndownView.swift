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
          seriesCard(series)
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

  @ViewBuilder
  private func seriesCard(_ series: QuotaHistorySeries) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      HStack {
        Text(series.windowTitle)
          .font(.caption.weight(.medium))
        if accountOptions.count > 1 && selectedAccount.isEmpty {
          Text(PrivacyRedactor.redactEmail(series.accountKey, enabled: viewModel.privacyMode))
            .font(.caption2)
            .foregroundColor(.secondary)
        }
        Spacer()
        if let last = series.points.last {
          Text("最新 \(MeterFormat.pct(last.remainingPct))")
            .font(.caption2.monospacedDigit())
            .foregroundColor(.secondary)
        }
      }

      Canvas { context, size in
        let pts = series.points
        guard !pts.isEmpty, size.width > 8, size.height > 8 else { return }
        let minT = pts.first!.capturedAtMs
        let maxT = max(pts.last!.capturedAtMs, minT + 1)

        // Warning reference lines at 20% and 5%
        for (pct, color) in [(20.0, Color.orange.opacity(0.45)), (5.0, Color.red.opacity(0.45))] {
          let y = size.height * (1.0 - CGFloat(pct / 100.0))
          var refPath = Path()
          refPath.move(to: CGPoint(x: 0, y: y))
          refPath.addLine(to: CGPoint(x: size.width, y: y))
          context.stroke(refPath, with: .color(color), style: StrokeStyle(lineWidth: 1, dash: [4, 3]))
        }

        // Remaining % line path
        var line = Path()
        for (idx, pt) in pts.enumerated() {
          let x = pts.count == 1 ? size.width * 0.5 : CGFloat((pt.capturedAtMs - minT) / (maxT - minT)) * size.width
          let clamped = max(0, min(100, pt.remainingPct))
          let y = size.height * (1.0 - CGFloat(clamped / 100.0))
          let cgPt = CGPoint(x: x, y: y)
          if idx == 0 { line.move(to: cgPt) } else { line.addLine(to: cgPt) }
        }
        context.stroke(line, with: .color(viewModel.toolAccentColor(for: tool)), style: StrokeStyle(lineWidth: 1.75, lineCap: .round, lineJoin: .round))

        if pts.count <= 24 {
          for pt in pts {
            let x = pts.count == 1 ? size.width * 0.5 : CGFloat((pt.capturedAtMs - minT) / (maxT - minT)) * size.width
            let y = size.height * (1.0 - CGFloat(max(0, min(100, pt.remainingPct)) / 100.0))
            context.fill(Path(ellipseIn: CGRect(x: x - 2, y: y - 2, width: 4, height: 4)), with: .color(viewModel.toolAccentColor(for: tool)))
          }
        }
      }
      .frame(height: 68)
      .background(
        RoundedRectangle(cornerRadius: 6, style: .continuous)
          .fill(Color.secondary.opacity(0.06))
      )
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
