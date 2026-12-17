import AITurnMeterCore
import SwiftUI

struct SessionTimelineSheetView: View {
  let selection: SessionTimelineSelection
  @ObservedObject var viewModel: MeterViewModel
  @Environment(\.dismiss) private var dismiss

  @State private var timeline: SessionTimelineResponse? = nil
  @State private var loading: Bool = true
  @State private var errorText: String? = nil

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(alignment: .center, spacing: 10) {
        ToolGlyph.iconView(for: selection.tool, size: 18)
          .foregroundColor(viewModel.toolAccentColor(for: selection.tool))
        VStack(alignment: .leading, spacing: 2) {
          Text(PrivacyRedactor.redactText(selection.title, enabled: viewModel.privacyMode))
            .font(.headline)
            .lineLimit(1)
          Text("\(viewModel.displayTitle(for: selection.tool)) · 会话 \(PrivacyRedactor.redactPath(selection.sessionId, enabled: viewModel.privacyMode))")
            .font(.caption)
            .foregroundColor(.secondary)
            .lineLimit(1)
        }
        Spacer()
        Button("关闭") { dismiss() }
          .keyboardShortcut(.cancelAction)
      }

      if let summary = timeline?.summary {
        HStack(spacing: 14) {
          summaryBadge(label: "轮次", value: "\(summary.turnCount)")
          summaryBadge(label: "峰值上下文", value: PrivacyRedactor.redactTokens(MeterFormat.tokens(summary.peakInputTokens), enabled: viewModel.privacyMode))
          summaryBadge(label: "累计估算费用", value: PrivacyRedactor.redactCost(MeterFormat.usd(summary.totalCostUsd), enabled: viewModel.privacyMode))
          summaryBadge(
            label: "5m TTL 掉落",
            value: "\(summary.ttlDropCount) 次",
            highlight: summary.ttlDropCount > 0
          )
        }
      }

      Divider()

      if loading {
        VStack {
          ProgressView()
          Text("正在加载会话时间轴…")
            .font(.caption)
            .foregroundColor(.secondary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
      } else if let errorText {
        Text(errorText)
          .font(.callout)
          .foregroundColor(.red)
          .frame(maxWidth: .infinity, maxHeight: .infinity)
      } else if let turns = timeline?.turns, !turns.isEmpty {
        ScrollView {
          LazyVStack(alignment: .leading, spacing: 8) {
            ForEach(turns) { turn in
              turnRow(turn)
            }
          }
          .padding(.vertical, 4)
        }
      } else {
        Text("暂无该会话的详细轮次记录")
          .font(.callout)
          .foregroundColor(.secondary)
          .frame(maxWidth: .infinity, maxHeight: .infinity)
      }
    }
    .padding(18)
    .frame(minWidth: 640, idealWidth: 720, minHeight: 460, idealHeight: 540)
    .task(id: selection.id) {
      loading = true
      errorText = nil
      let res = await viewModel.fetchSessionTurns(tool: selection.tool, sessionId: selection.sessionId)
      await MainActor.run {
        loading = false
        if let res {
          timeline = res
        } else {
          errorText = "加载会话明细失败"
        }
      }
    }
  }

  @ViewBuilder
  private func summaryBadge(label: String, value: String, highlight: Bool = false) -> some View {
    VStack(alignment: .leading, spacing: 2) {
      Text(label)
        .font(.caption2)
        .foregroundColor(.secondary)
      Text(value)
        .font(.callout.weight(.semibold).monospacedDigit())
        .foregroundColor(highlight ? .orange : .primary)
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 6)
    .background(
      RoundedRectangle(cornerRadius: 7, style: .continuous)
        .fill(highlight ? Color.orange.opacity(0.12) : Color.secondary.opacity(0.08))
    )
  }

  @ViewBuilder
  private func turnRow(_ turn: SessionTimelineTurn) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      HStack(spacing: 8) {
        Text("#\(turn.index)")
          .font(.caption.weight(.bold).monospacedDigit())
          .foregroundColor(.secondary)
        Text(turn.model ?? "unknown")
          .font(.caption.weight(.medium))
        if let ms = turn.completedAtMs {
          Text(MeterFormat.timeText(ms))
            .font(.caption2.monospacedDigit())
            .foregroundColor(.secondary)
        }
        if turn.cacheTtlSuspected == true {
          HStack(spacing: 3) {
            Image(systemName: "exclamationmark.triangle.fill")
              .font(.caption2)
            let gapMin = Int(((turn.gapFromPrevMs ?? 0) / 60_000).rounded())
            let dropStr = turn.cacheDropPct.map { " (-\(Int($0.rounded()))%)" } ?? ""
            Text("间隔 \(gapMin)m 缓存疑似失效\(dropStr)")
              .font(.caption2.weight(.medium))
          }
          .padding(.horizontal, 6)
          .padding(.vertical, 2)
          .background(Capsule().fill(Color.orange.opacity(0.16)))
          .foregroundColor(.orange)
        }
        Spacer()
        if let cumCost = turn.cumulativeCostUsd {
          Text("累计 \(PrivacyRedactor.redactCost(MeterFormat.usd(cumCost), enabled: viewModel.privacyMode))")
            .font(.caption2.monospacedDigit())
            .foregroundColor(.secondary)
        }
      }

      HStack(spacing: 12) {
        Text("输入 \(PrivacyRedactor.redactTokens(MeterFormat.tokens(turn.totalInputTokens), enabled: viewModel.privacyMode))")
        if let cachePct = turn.cacheRatePct {
          Text("缓存 \(MeterFormat.pct(cachePct))")
        }
        Text("输出 \(PrivacyRedactor.redactTokens(MeterFormat.tokens(turn.outputTokens), enabled: viewModel.privacyMode))")
        if let ratio = turn.thinkingRatioPct, ratio > 0 {
          Text("思考占比 \(MeterFormat.pct(ratio))")
        }
        if let tps = turn.tps {
          Text(MeterFormat.tps(tps))
        }
        if let cost = turn.estimatedCostUsd {
          Text(PrivacyRedactor.redactCost(MeterFormat.usd(cost), enabled: viewModel.privacyMode))
        }
      }
      .font(.caption.monospacedDigit())
      .foregroundColor(.secondary)

      if let reply = turn.replyPreview, !reply.isEmpty {
        Text(PrivacyRedactor.redactText(reply, enabled: viewModel.privacyMode))
          .font(.caption2)
          .foregroundColor(.secondary.opacity(0.85))
          .lineLimit(2)
      }
    }
    .padding(10)
    .background(
      RoundedRectangle(cornerRadius: 8, style: .continuous)
        .fill(turn.cacheTtlSuspected == true ? Color.orange.opacity(0.06) : Color.secondary.opacity(0.05))
    )
  }
}
