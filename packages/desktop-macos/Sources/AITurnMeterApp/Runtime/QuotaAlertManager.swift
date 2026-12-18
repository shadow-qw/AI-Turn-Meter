import AITurnMeterCore
import Foundation
import UserNotifications

private final class ForegroundNotificationDelegate: NSObject, UNUserNotificationCenterDelegate {
  var suppressBanner: Bool = false
  func userNotificationCenter(
    _ center: UNUserNotificationCenter,
    willPresent notification: UNNotification,
    withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
  ) {
    completionHandler(suppressBanner ? [] : [.banner, .sound])
  }
}

@MainActor
final class QuotaAlertManager {
  static let enabledPrefKey = "atm.alertsEnabled.v1"

  var onDeliveryErrorChanged: ((String?) -> Void)?

  private(set) var lastDeliveryError: String? = nil {
    didSet {
      if oldValue != lastDeliveryError {
        onDeliveryErrorChanged?(lastDeliveryError)
      }
    }
  }

  var enabled: Bool {
    didSet {
      UserDefaults.standard.set(enabled, forKey: Self.enabledPrefKey)
      if enabled && !oldValue {
        evaluator.reset()
        lastDeliveryError = nil
        requestPermissionIfNeeded()
      } else if enabled {
        requestPermissionIfNeeded()
      } else {
        lastDeliveryError = nil
      }
    }
  }

  @MainActor
  private final class DeliveryBatchResult {
    var remaining: Int
    var firstError: String?
    init(remaining: Int) { self.remaining = remaining }
  }

  var alertConfig: QuotaAlertConfig {
    get { evaluator.config }
    set { evaluator.config = newValue }
  }

  var privacyMode: Bool = false {
    didSet {
      notificationDelegate.suppressBanner = privacyMode
    }
  }

  private var evaluator: QuotaAlertEvaluator
  private var didRequestAuthPrompt = false
  private var deliveryBatchSeq: UInt64 = 0
  private let notificationDelegate = ForegroundNotificationDelegate()

  init(
    enabled: Bool? = nil,
    cooldownSeconds: TimeInterval = 30 * 60,
    maxLongContextTurnAgeSeconds: TimeInterval = 10 * 60
  ) {
    let resolvedEnabled: Bool
    if let explicit = enabled {
      resolvedEnabled = explicit
    } else if let stored = UserDefaults.standard.object(forKey: Self.enabledPrefKey) as? Bool {
      resolvedEnabled = stored
    } else {
      resolvedEnabled = true
    }
    self.enabled = resolvedEnabled
    self.evaluator = QuotaAlertEvaluator(
      cooldownSeconds: cooldownSeconds,
      maxLongContextTurnAgeSeconds: maxLongContextTurnAgeSeconds
    )
  }

  private var supportsUserNotifications: Bool {
    guard let bundleId = Bundle.main.bundleIdentifier, !bundleId.isEmpty else {
      return false
    }
    return Bundle.main.bundleURL.pathExtension == "app"
  }

  func refreshPermissionStatus() {
    checkAndRequestPermission(allowPrompt: false)
  }

  func requestPermissionIfNeeded() {
    checkAndRequestPermission(allowPrompt: true)
  }

  private func checkAndRequestPermission(allowPrompt: Bool) {
    guard enabled, supportsUserNotifications else {
      if !enabled { lastDeliveryError = nil }
      return
    }
    let center = UNUserNotificationCenter.current()
    if center.delegate == nil {
      center.delegate = notificationDelegate
    }
    center.getNotificationSettings { [weak self] settings in
      let status = settings.authorizationStatus
      Task { @MainActor [weak self] in
        guard let self = self, self.enabled else { return }
        switch status {
        case .denied:
          self.lastDeliveryError = "系统通知权限已关闭"
        case .authorized, .provisional:
          self.lastDeliveryError = nil
        case .notDetermined:
          guard allowPrompt, !self.didRequestAuthPrompt else { return }
          self.didRequestAuthPrompt = true
          do {
            let granted = try await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])
            self.lastDeliveryError = granted ? nil : "用户拒绝了通知权限"
          } catch {
            self.lastDeliveryError = error.localizedDescription
          }
        @unknown default:
          break
        }
      }
    }
  }

  func evaluate(
    usage: UsageSummaryResponse?,
    apps: [String: StatusAppEntry],
    displayNames: [String: String] = [:],
    masterEnabled: Bool = true,
    enabledTools: Set<String>? = nil
  ) {
    guard enabled else { return }
    let now = Date()
    let events = evaluator.evaluate(
      usage: usage,
      apps: apps,
      displayNames: displayNames,
      now: now,
      masterEnabled: masterEnabled,
      enabledTools: enabledTools
    )
    guard !events.isEmpty, supportsUserNotifications else { return }
    requestPermissionIfNeeded()
    deliveryBatchSeq &+= 1
    let seq = deliveryBatchSeq
    let batchResult = DeliveryBatchResult(remaining: events.count)
    let center = UNUserNotificationCenter.current()
    for event in events {
      let content = UNMutableNotificationContent()
      content.title = event.title
      content.body = privacyMode ? "详情已由隐私模式隐藏" : event.body
      content.sound = .default
      let identifier = Self.notificationIdentifier(for: event.dedupeKey)
      let request = UNNotificationRequest(identifier: identifier, content: content, trigger: nil)
      center.add(request) { [weak self] error in
        Task { @MainActor [weak self] in
          guard let self = self, self.deliveryBatchSeq == seq else { return }
          if let error = error, batchResult.firstError == nil {
            batchResult.firstError = error.localizedDescription
          }
          batchResult.remaining -= 1
          if batchResult.remaining == 0 {
            self.lastDeliveryError = batchResult.firstError
          }
        }
      }
    }
  }

  /// Deliver a one-off notification (e.g. cost budget exceeded), deduplicated by key.
  func postAdHoc(title: String, body: String, dedupeKey: String) {
    guard enabled, supportsUserNotifications else { return }
    requestPermissionIfNeeded()
    let content = UNMutableNotificationContent()
    content.title = title
    content.body = privacyMode ? "详情已由隐私模式隐藏" : body
    content.sound = .default
    let request = UNNotificationRequest(identifier: Self.notificationIdentifier(for: dedupeKey), content: content, trigger: nil)
    UNUserNotificationCenter.current().add(request) { [weak self] error in
      Task { @MainActor [weak self] in
        if let error { self?.lastDeliveryError = error.localizedDescription }
      }
    }
  }

  func resetState() {
    evaluator.reset()
    lastDeliveryError = nil
  }

  private static func notificationIdentifier(for dedupeKey: String) -> String {
    let safe = dedupeKey
      .replacingOccurrences(of: ":", with: ".")
      .replacingOccurrences(of: " ", with: "_")
    return "atm.alert.\(safe)"
  }
}
