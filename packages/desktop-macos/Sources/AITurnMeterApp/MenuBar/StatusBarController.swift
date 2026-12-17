import AITurnMeterCore
import AppKit
import SwiftUI

@MainActor
final class StatusBarController: NSObject, NSPopoverDelegate {
  private struct IconCacheKey: Equatable {
    let style: MenuBarIconStyle
    let provider: String
    let quotaMode: QuotaDisplayMode
    let active: Bool
    let stale: Bool
    let primaryTenths: Int?
    let secondaryTenths: Int?
  }

  private struct AppearanceSignature: Equatable {
    let appearsDisabled: Bool
    let privacyMode: Bool
    let title: String
    let imagePositionRaw: UInt
    let iconId: ObjectIdentifier?
    let tooltip: String
  }

  private static let statusTitleFont = NSFont.monospacedDigitSystemFont(ofSize: 12, weight: .medium)

  private let vm: MeterViewModel
  private let onOpenMainTab: (MainTab?) -> Void
  private let onCheckUpdates: () -> Void
  private var statusItem: NSStatusItem?
  private lazy var gaugeTemplateIcon: NSImage = Self.makeGaugeTemplateIcon()
  private lazy var privacyEyeTemplateIcon: NSImage? = {
    let img = NSImage(systemSymbolName: "eye.slash", accessibilityDescription: "隐私模式")
    img?.isTemplate = true
    return img
  }()
  private var cachedIconKey: IconCacheKey?
  private var cachedIconImage: NSImage?
  private var lastAppearanceSig: AppearanceSignature?
  private var lastPopoverHeight: CGFloat = 0
  private var lastPopoverClosedAt: TimeInterval = 0
  private var didCreatePopover: Bool = false
  private var statusWindowObservers: [NSObjectProtocol] = []
  private var isRepositioningPopover: Bool = false
  private var lockedStatusLength: CGFloat? = nil
  private var repositionWorkItem: DispatchWorkItem? = nil
  private lazy var popover: NSPopover = {
    didCreatePopover = true
    let pop = NSPopover()
    pop.behavior = .transient
    pop.animates = true
    pop.delegate = self
    let hosting = NSHostingController(rootView: MenuBarPopoverView(
      vm: vm,
      onOpenMainTab: { [weak self] tab in
        self?.onOpenMainTab(tab)
      },
      onCheckUpdates: { [weak self] in
        self?.onCheckUpdates()
      },
      onClosePopover: { [weak self] in
        self?.closePopover()
      },
      onContentHeightChanged: { [weak self] height in
        self?.updatePopoverHeight(height)
      }
    ))
    hosting.sizingOptions = []
    pop.contentViewController = hosting
    CostHistoryFlyoutController.shared.anchorPopover = pop
    return pop
  }()

  private func updatePopoverHeight(_ rawHeight: CGFloat) {
    guard rawHeight.isFinite, rawHeight > 80 else { return }
    let screenH = (statusItem?.button?.window?.screen ?? NSScreen.main)?.visibleFrame.height ?? 900
    let maxH = max(420, screenH - 36)
    let targetH = min(maxH, ceil(rawHeight))
    lastPopoverHeight = targetH
    let targetSize = NSSize(width: 310, height: targetH)
    if abs(popover.contentSize.height - targetSize.height) < 0.5 &&
       abs(popover.contentSize.width - targetSize.width) < 0.5 {
      return
    }
    let wasAnimates = popover.animates
    popover.animates = false
    NSAnimationContext.runAnimationGroup { ctx in
      ctx.duration = 0
      ctx.allowsImplicitAnimation = false
      popover.contentSize = targetSize
    }
    popover.animates = wasAnimates
  }

  func popoverWillClose(_ notification: Notification) {
    CostHistoryFlyoutController.shared.hideImmediately()
    if !vm.busy { vm.inlineReconnectFeedback = nil }
  }

  func popoverDidClose(_ notification: Notification) {
    lastPopoverClosedAt = ProcessInfo.processInfo.systemUptime
    repositionWorkItem?.cancel()
    repositionWorkItem = nil
    stopObservingStatusWindow()
    if lockedStatusLength != nil {
      lockedStatusLength = nil
      statusItem?.length = NSStatusItem.variableLength
    }
  }

  private func startObservingStatusWindow(_ window: NSWindow?) {
    stopObservingStatusWindow()
    guard let window else { return }
    let nc = NotificationCenter.default
    let moveObs = nc.addObserver(
      forName: NSWindow.didMoveNotification,
      object: window,
      queue: .main
    ) { [weak self] _ in
      Task { @MainActor [weak self] in
        self?.schedulePopoverReposition()
      }
    }
    let resizeObs = nc.addObserver(
      forName: NSWindow.didResizeNotification,
      object: window,
      queue: .main
    ) { [weak self] _ in
      Task { @MainActor [weak self] in
        self?.schedulePopoverReposition()
      }
    }
    statusWindowObservers = [moveObs, resizeObs]
  }

  private func stopObservingStatusWindow() {
    for obs in statusWindowObservers {
      NotificationCenter.default.removeObserver(obs)
    }
    statusWindowObservers.removeAll()
  }

  private func schedulePopoverReposition() {
    guard lockedStatusLength == nil else { return }
    repositionWorkItem?.cancel()
    let item = DispatchWorkItem { [weak self] in
      MainActor.assumeIsolated {
        self?.repositionPopoverIfNeeded()
      }
    }
    repositionWorkItem = item
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.02, execute: item)
  }

  private func repositionPopoverIfNeeded() {
    guard lockedStatusLength == nil,
          !isRepositioningPopover,
          didCreatePopover,
          popover.isShown,
          let btn = statusItem?.button else {
      return
    }
    if let popWin = popover.contentViewController?.view.window,
       let barWin = btn.window {
      let btnRectInBar = btn.convert(btn.bounds, to: nil)
      let btnScreenRect = barWin.convertToScreen(btnRectInBar)
      if abs(popWin.frame.midX - btnScreenRect.midX) < 1.0 {
        return
      }
    }
    isRepositioningPopover = true
    let wasAnimates = popover.animates
    popover.animates = false
    popover.show(relativeTo: btn.bounds, of: btn, preferredEdge: .minY)
    popover.animates = wasAnimates
    isRepositioningPopover = false
  }

  init(
    vm: MeterViewModel,
    onOpenMainTab: @escaping (MainTab?) -> Void,
    onCheckUpdates: @escaping () -> Void
  ) {
    self.vm = vm
    self.onOpenMainTab = onOpenMainTab
    self.onCheckUpdates = onCheckUpdates
    super.init()
  }

  func syncVisibilityAndAppearance() {
    if vm.showMenuBarExtra {
      if statusItem == nil {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let btn = item.button {
          btn.target = self
          btn.action = #selector(togglePopover(_:))
          btn.sendAction(on: [.leftMouseUp, .rightMouseUp])
        }
        statusItem = item
      }
      updateButtonAppearance()
    } else {
      closePopover()
      if let existing = statusItem {
        NSStatusBar.system.removeStatusItem(existing)
        statusItem = nil
      }
    }
  }

  var isPopoverShown: Bool {
    didCreatePopover && popover.isShown
  }

  @objc private func togglePopover(_ sender: AnyObject?) {
    if NSApp.currentEvent?.type == .rightMouseUp, let btn = statusItem?.button {
      if popover.isShown { closePopover() }
      showStatusMenu(from: btn)
      return
    }
    if popover.isShown {
      closePopover()
      return
    }
    if ProcessInfo.processInfo.systemUptime - lastPopoverClosedAt < 0.25 {
      return
    }
    guard let btn = statusItem?.button else { return }
    vm.fetchAppsStatusHttp(forceRefresh: true)
    vm.fetchUsageSummary(silent: true)
    if lastPopoverHeight > 80 {
      popover.contentSize = NSSize(width: 310, height: lastPopoverHeight)
    } else if let view = popover.contentViewController?.view {
      view.frame = NSRect(x: 0, y: 0, width: 310, height: 480)
      view.layoutSubtreeIfNeeded()
      let fitH = view.fittingSize.height
      if fitH > 80 {
        updatePopoverHeight(fitH)
      }
    }
    popover.show(relativeTo: btn.bounds, of: btn, preferredEdge: .minY)
    startObservingStatusWindow(btn.window)
    NSApp.activate(ignoringOtherApps: true)
    popover.contentViewController?.view.window?.makeKey()
  }

  private func showStatusMenu(from btn: NSStatusBarButton) {
    let menu = NSMenu()
    let privacyItem = NSMenuItem(
      title: "隐私 / 录屏模式",
      action: #selector(menuTogglePrivacyMode),
      keyEquivalent: "P"
    )
    privacyItem.keyEquivalentModifierMask = [.command, .shift]
    privacyItem.target = self
    privacyItem.state = vm.privacyMode ? .on : .off
    menu.addItem(privacyItem)
    menu.addItem(NSMenuItem.separator())
    let settingsItem = NSMenuItem(title: "打开设置…", action: #selector(menuOpenSettings), keyEquivalent: "")
    settingsItem.target = self
    menu.addItem(settingsItem)
    let quitItem = NSMenuItem(title: "退出 AI Turn Meter", action: #selector(menuQuitApp), keyEquivalent: "q")
    quitItem.target = self
    menu.addItem(quitItem)
    statusItem?.menu = menu
    btn.performClick(nil)
    statusItem?.menu = nil
  }

  @objc private func menuTogglePrivacyMode() {
    vm.privacyMode.toggle()
  }

  @objc private func menuOpenSettings() {
    onOpenMainTab(nil)
  }

  @objc private func menuQuitApp() {
    NSApp.terminate(nil)
  }

  func closePopover() {
    CostHistoryFlyoutController.shared.hideImmediately()
    if didCreatePopover && popover.isShown {
      popover.performClose(nil)
    }
  }

  func updateButtonAppearance() {
    guard let btn = statusItem?.button else { return }
    let selected = vm.menuBarConfig.selectedProviders
    let usesGlobalOnly =
      vm.menuBarIconStyle == .none &&
      !vm.menuBarConfig.items.isEmpty &&
      vm.menuBarConfig.items.allSatisfy(\.usesUsageScope) &&
      vm.menuBarUsageScope == .all
    let allSelectedPaused = !selected.isEmpty && selected.allSatisfy { !vm.isToolEnabled($0) }
    let pinnedPaused = !usesGlobalOnly && allSelectedPaused
    let appearsDisabled = !vm.isActiveOverall || pinnedPaused
    let summary = vm.formattedMenuBarTitle(useSampleFallback: false)
    let nextImage: NSImage?
    let nextTitle: String
    let nextPos: NSControl.ImagePosition
    let privacyEyeImage = vm.privacyMode ? privacyEyeTemplateIcon : nil
    if vm.menuBarIconStyle == .none && !summary.isEmpty {
      nextImage = privacyEyeImage
      nextTitle = summary
      nextPos = privacyEyeImage != nil ? .imageLeft : .noImage
    } else if summary.isEmpty {
      nextImage = privacyEyeImage ?? resolvedMenuBarIcon()
      nextTitle = ""
      nextPos = .imageOnly
    } else {
      nextImage = privacyEyeImage ?? resolvedMenuBarIcon()
      nextTitle = " \(summary)"
      nextPos = .imageLeft
    }
    let nextTooltip = vm.privacyMode ? "AI Turn Meter（隐私模式）" : buildTooltip()
    let sig = AppearanceSignature(
      appearsDisabled: appearsDisabled,
      privacyMode: vm.privacyMode,
      title: nextTitle,
      imagePositionRaw: nextPos.rawValue,
      iconId: nextImage.map(ObjectIdentifier.init),
      tooltip: nextTooltip
    )
    if lastAppearanceSig == sig { return }
    let prevSig = lastAppearanceSig
    lastAppearanceSig = sig

    let popoverVisible = didCreatePopover && popover.isShown
    if popoverVisible, let prevSig, prevSig.privacyMode != vm.privacyMode, vm.privacyMode {
      let currentWidth = btn.window?.frame.width ?? btn.frame.width
      if currentWidth > 0 {
        let nextLock = max(lockedStatusLength ?? 0, currentWidth)
        lockedStatusLength = nextLock
        statusItem?.length = nextLock
      }
    }

    btn.appearsDisabled = appearsDisabled
    btn.imageHugsTitle = false
    btn.image = nextImage
    btn.title = nextTitle
    btn.imagePosition = nextPos
    if nextPos != .imageOnly {
      btn.font = Self.statusTitleFont
    }
    btn.toolTip = nextTooltip

    if popoverVisible && !vm.privacyMode, let locked = lockedStatusLength {
      let needed = ceil(btn.fittingSize.width) + 4
      if needed > locked + 1 {
        lockedStatusLength = nil
        statusItem?.length = NSStatusItem.variableLength
      }
    }

    if popoverVisible && lockedStatusLength == nil &&
        (prevSig?.title != nextTitle || prevSig?.imagePositionRaw != nextPos.rawValue || prevSig?.privacyMode != vm.privacyMode) {
      btn.superview?.layoutSubtreeIfNeeded()
      schedulePopoverReposition()
    }
  }

  private func resolvedIconQuotaPair() -> (primary: Double?, secondary: Double?, stale: Bool) {
    guard vm.isActiveOverall else {
      return (nil, nil, true)
    }
    let selected = vm.menuBarConfig.selectedProviders
    let candidateKeys: [String]
    if !selected.isEmpty {
      candidateKeys = selected.filter { vm.isToolEnabled($0) }
      if candidateKeys.isEmpty {
        return (nil, nil, true)
      }
    } else if vm.popoverSelection != "all", vm.isToolEnabled(vm.popoverSelection) {
      candidateKeys = [vm.popoverSelection] + vm.allQuotaProviderKeys.filter { $0 != vm.popoverSelection }
    } else {
      candidateKeys = vm.allQuotaProviderKeys
    }
    for key in candidateKeys {
      guard vm.isToolEnabled(key) else { continue }
      if let windows = vm.usageData?.cards?[key]?.quotaWindows, !windows.isEmpty {
        let primary = vm.quotaDisplayMode.displayPct(fromRemaining: windows[0].remainingPct)
        let secondary = windows.count > 1 ? vm.quotaDisplayMode.displayPct(fromRemaining: windows[1].remainingPct) : nil
        return (primary, secondary, !vm.daemonOnline)
      }
    }
    return (nil, nil, !vm.daemonOnline)
  }

  private func resolvedMenuBarIcon() -> NSImage {
    if vm.menuBarIconStyle == .gauge {
      return gaugeTemplateIcon
    }
    let (primary, secondary, stale) = resolvedIconQuotaPair()
    let pTenths = primary.map { Int((min(100.0, max(0.0, $0)) * 10.0).rounded()) }
    let sTenths = secondary.map { Int((min(100.0, max(0.0, $0)) * 10.0).rounded()) }
    let providerKeyForCache = vm.menuBarConfig.selectedProviders.isEmpty
      ? vm.popoverSelection
      : vm.menuBarConfig.selectedProviders.joined(separator: ",")
    let key = IconCacheKey(
      style: vm.menuBarIconStyle,
      provider: providerKeyForCache,
      quotaMode: vm.quotaDisplayMode,
      active: vm.isActiveOverall,
      stale: stale,
      primaryTenths: pTenths,
      secondaryTenths: sTenths
    )
    if cachedIconKey == key, let img = cachedIconImage {
      return img
    }
    let img = Self.makeQuotaBarTemplateIcon(
      primaryPct: primary,
      secondaryPct: secondary,
      stale: stale || !vm.isActiveOverall
    )
    cachedIconKey = key
    cachedIconImage = img
    return img
  }

  private func resolvedBillingAmount(for card: CodexBarCardSnapshot) -> Double? {
    guard let b = card.billingSummary else { return nil }
    if vm.quotaDisplayMode == .used {
      if let cost = b.periodCost { return cost }
      if let limit = b.periodLimit, let rem = b.periodRemaining {
        return max(0, limit - rem)
      }
      return nil
    }
    return b.periodRemaining
  }

  private func buildTooltip() -> String {
    var lines = ["AI Turn Meter v\(vm.version)"]
    for key in vm.orderedAllProviderKeys {
      if vm.isExternalProvider(key) {
        guard let meta = vm.externalProviderMeta(for: key), vm.isToolEnabled(key) else { continue }
        if !vm.isActiveOverall {
          lines.append("\(meta.name): 已暂停")
        } else if let card = vm.usageData?.cards?[meta.key] {
          let sym = card.resolvedCurrencySymbol
          if let firstWin = card.quotaWindows?.first {
            let pct = Int(vm.quotaDisplayMode.displayPct(fromRemaining: firstWin.remainingPct).rounded())
            let costPart: String = {
              if vm.quotaDisplayMode == .used {
                if let used = resolvedBillingAmount(for: card) ?? card.days30.costUsd {
                  return " · \(MeterFormat.money(used, symbol: sym))"
                }
                return ""
              } else {
                if let rem = card.billingSummary?.periodRemaining {
                  return " · \(MeterFormat.money(rem, symbol: sym))"
                }
                if let used = card.billingSummary?.periodCost ?? card.days30.costUsd {
                  return " · 已用 \(MeterFormat.money(used, symbol: sym))"
                }
                return ""
              }
            }()
            lines.append("\(meta.name): \(firstWin.title) \(vm.quotaDisplayMode.verbLabel)\(pct)%\(costPart)")
          } else if let hint = card.quotaHint {
            lines.append("\(meta.name): \(hint)")
          } else {
            lines.append("\(meta.name): \(card.statusText ?? "已同步")")
          }
        }
      } else {
        guard let entry = vm.apps[key], (entry.installed || entry.latestTurn != nil) else { continue }
        let title = vm.displayTitle(for: key)
        if !vm.isActiveOverall || !vm.isToolEnabled(key) {
          lines.append("\(title): 已暂停")
        } else if let inline = entry.latestTurn?.inlineText {
          lines.append("\(title): \(inline)")
        } else {
          lines.append("\(title): 等待新对话")
        }
      }
    }
    return lines.joined(separator: "\n")
  }

  private static func makeQuotaBarTemplateIcon(
    primaryPct: Double?,
    secondaryPct: Double?,
    stale: Bool
  ) -> NSImage {
    let size = NSSize(width: 18, height: 18)
    let img = NSImage(size: size, flipped: false) { _ in
      let hasPrimary = primaryPct != nil
      let hasSecondary = secondaryPct != nil

      // Match CodexBar IconRenderer (#3154): when a provider exposes only one quota window
      // (e.g. Codex Pro weekly-only or single-pool Cursor), collapse to a single prominent bar
      // instead of reserving an empty second lane.
      if hasPrimary != hasSecondary {
        let singleRect = NSRect(x: 1.5, y: 5.0, width: 15.0, height: 8.0)
        Self.drawQuotaBar(
          rect: singleRect,
          remainingPct: primaryPct ?? secondaryPct,
          stale: stale,
          dimmed: false
        )
        return true
      }

      let topRect = NSRect(x: 1.5, y: 9.5, width: 15.0, height: 6.0)
      let bottomRect = NSRect(x: 1.5, y: 2.5, width: 15.0, height: 4.0)

      Self.drawQuotaBar(
        rect: topRect,
        remainingPct: primaryPct,
        stale: stale,
        dimmed: false
      )
      Self.drawQuotaBar(
        rect: bottomRect,
        remainingPct: secondaryPct,
        stale: stale,
        dimmed: !hasPrimary && !hasSecondary
      )
      return true
    }
    img.isTemplate = true
    return img
  }

  private static func drawQuotaBar(
    rect: NSRect,
    remainingPct: Double?,
    stale: Bool,
    dimmed: Bool
  ) {
    let radius = rect.height * 0.5
    let trackPath = NSBezierPath(roundedRect: rect, xRadius: radius, yRadius: radius)

    let fillTrackAlpha: CGFloat = dimmed ? 0.14 : (stale ? 0.18 : 0.28)
    let strokeTrackAlpha: CGFloat = dimmed ? 0.26 : (stale ? 0.28 : 0.44)

    NSColor.black.withAlphaComponent(fillTrackAlpha).setFill()
    trackPath.fill()

    let strokeRect = rect.insetBy(dx: 0.5, dy: 0.5)
    let strokePath = NSBezierPath(
      roundedRect: strokeRect,
      xRadius: strokeRect.height * 0.5,
      yRadius: strokeRect.height * 0.5
    )
    strokePath.lineWidth = 1.0
    NSColor.black.withAlphaComponent(strokeTrackAlpha).setStroke()
    strokePath.stroke()

    guard let pct = remainingPct else { return }
    let clamped = min(100.0, max(0.0, pct)) / 100.0
    guard clamped > 0.0 else { return }

    var fillW = rect.width * CGFloat(clamped)
    fillW = (fillW * 2.0).rounded() / 2.0
    if fillW < 1.5 { fillW = 1.5 }

    let fillAlpha: CGFloat = dimmed ? 0.45 : (stale ? 0.55 : 1.0)
    NSGraphicsContext.saveGraphicsState()
    trackPath.addClip()
    NSColor.black.withAlphaComponent(fillAlpha).setFill()
    NSBezierPath(rect: NSRect(x: rect.minX, y: rect.minY, width: fillW, height: rect.height)).fill()
    NSGraphicsContext.restoreGraphicsState()
  }

  private static func makeGaugeTemplateIcon() -> NSImage {
    let size = NSSize(width: 18, height: 18)
    let img = NSImage(size: size, flipped: false) { _ in
      let cx: CGFloat = 9.0
      let cy: CGFloat = 8.4
      let radius: CGFloat = 6.2

      NSColor.black.setStroke()
      NSColor.black.setFill()

      let arc = NSBezierPath()
      arc.lineWidth = 1.65
      arc.lineCapStyle = .round
      arc.appendArc(
        withCenter: NSPoint(x: cx, y: cy),
        radius: radius,
        startAngle: 205,
        endAngle: -25,
        clockwise: true
      )
      arc.stroke()

      let dotR: CGFloat = 1.45
      let dot = NSBezierPath(ovalIn: NSRect(x: cx - dotR, y: cy - dotR, width: dotR * 2, height: dotR * 2))
      dot.fill()

      let angle = CGFloat.pi * 0.22
      let needle = NSBezierPath()
      needle.lineWidth = 1.55
      needle.lineCapStyle = .round
      needle.move(to: NSPoint(x: cx, y: cy))
      needle.line(to: NSPoint(x: cx + cos(angle) * radius * 0.82, y: cy + sin(angle) * radius * 0.82))
      needle.stroke()

      return true
    }
    img.isTemplate = true
    return img
  }
}
