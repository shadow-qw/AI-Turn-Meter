import AITurnMeterCore
import SwiftUI

struct UsageAnalyticsSectionView: View {
  let analytics: UsageAnalyticsResponse?
  let roi: SubscriptionRoiSnapshot?
  let privacyMode: Bool

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      if let roi {
        roiCard(roi)
      }

      if let analytics {
        codingActivityCard(analytics)
      }
    }
  }

  @ViewBuilder
  private func roiCard(_ roi: SubscriptionRoiSnapshot) -> some View {
    SettingsGroupCard {
      VStack(alignment: .leading, spacing: 10) {
        HStack {
          Label("订阅回本 / ROI 估算（本月）", systemImage: "chart.line.uptrend.xyaxis")
            .font(.subheadline.weight(.semibold))
          Spacer()
          if let mult = roi.total.multiplier {
            Text(privacyMode ? "••x" : String(format: "%.2fx", mult))
              .font(.title3.weight(.bold).monospacedDigit())
              .foregroundColor(mult >= 1.0 ? WickPalette.paceGreen : WickPalette.warning)
          }
        }

        WrapFlowLayout(spacing: 14, lineSpacing: 8) {
          kpi("月费合计", PrivacyRedactor.redactCost(MeterFormat.usd(roi.total.planFeeUsd), enabled: privacyMode))
          kpi("等效 API 价值", PrivacyRedactor.redactCost(MeterFormat.usd(roi.total.apiCostUsd), enabled: privacyMode))
          kpi(
            roi.total.netSavingsUsd >= 0 ? "净省" : "未回本",
            PrivacyRedactor.redactCost(MeterFormat.usd(abs(roi.total.netSavingsUsd)), enabled: privacyMode),
            color: roi.total.netSavingsUsd >= 0 ? WickPalette.paceGreen : WickPalette.warning
          )
        }

        if !roi.byTool.isEmpty {
          WrapFlowLayout(spacing: 6, lineSpacing: 6) {
            ForEach(roi.byTool.keys.sorted(), id: \.self) { tk in
              if let item = roi.byTool[tk] {
                let multText = privacyMode ? "••x" : (item.multiplier.map { String(format: "%.1fx", $0) } ?? "--")
                Text("\(tk): \(multText)")
                  .font(.caption2.monospacedDigit())
                  .padding(.horizontal, 7)
                  .padding(.vertical, 3)
                  .background(Capsule().fill(WickPalette.surfaceSubtle))
              }
            }
          }
        }
      }
      .padding(14)
    }
  }

  @ViewBuilder
  private func codingActivityCard(_ a: UsageAnalyticsResponse) -> some View {
    SettingsGroupCard {
      VStack(alignment: .leading, spacing: 10) {
        HStack {
          Label("活跃编码时长与 24h 时段分布", systemImage: "clock.badge.checkmark")
            .font(.subheadline.weight(.semibold))
          Spacer()
          if let cachePct = a.cacheDiagnostics.avgCacheRatePct {
            Text("平均缓存命中 \(MeterFormat.pct(cachePct))")
              .font(.caption.monospacedDigit())
              .foregroundColor(.secondary)
          }
        }

        WrapFlowLayout(spacing: 14, lineSpacing: 8) {
          kpi("累计活跃", String(format: "%.1fh", a.activeHours))
          kpi("活跃天数", "\(a.activeDays) 天")
          kpi("日均活跃", String(format: "%.0fm", a.avgMinutesPerActiveDay))
          kpi("最长会话", String(format: "%.0fm", a.longestSessionMinutes))
          if a.cacheDiagnostics.ttlDropCount > 0 {
            kpi("5m 缓存掉落", "\(a.cacheDiagnostics.ttlDropCount) 次", color: WickPalette.warning)
          }
        }

        let maxMin = max(1.0, a.hourly.map(\.activeMinutes).max() ?? 1.0)
        HStack(alignment: .bottom, spacing: 3) {
          ForEach(a.hourly) { bucket in
            let ratio = min(1.0, max(0.04, bucket.activeMinutes / maxMin))
            VStack(spacing: 2) {
              RoundedRectangle(cornerRadius: 2, style: .continuous)
                .fill(bucket.activeMinutes > 0 ? WickPalette.chartBar : WickPalette.surfaceSubtle)
                .frame(height: max(3, CGFloat(ratio) * 44))
              Text(bucket.hour % 6 == 0 ? "\(bucket.hour)" : "")
                .font(.system(size: 9).monospacedDigit())
                .foregroundColor(.secondary)
                .frame(height: 11)
            }
            .frame(maxWidth: .infinity)
            .help("\(String(format: "%02d:00", bucket.hour)) · \(bucket.turnCount) 轮 · \(Int(bucket.activeMinutes.rounded())) 分钟")
          }
        }
        .frame(height: 58)
      }
      .padding(14)
    }
  }

  @ViewBuilder
  private func kpi(_ title: String, _ value: String, color: Color = .primary) -> some View {
    VStack(alignment: .leading, spacing: 2) {
      Text(title)
        .font(.caption2)
        .foregroundColor(.secondary)
      Text(value)
        .font(.callout.weight(.semibold).monospacedDigit())
        .foregroundColor(color)
    }
  }
}
