import AppKit
import SwiftUI

enum WickPalette {
  private static func dynamic(light: NSColor, dark: NSColor) -> Color {
    Color(nsColor: NSColor(name: nil) { appearance in
      appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? dark : light
    })
  }

  private static func srgb(_ r: CGFloat, _ g: CGFloat, _ b: CGFloat, _ a: CGFloat = 1.0) -> NSColor {
    NSColor(srgbRed: r, green: g, blue: b, alpha: a)
  }

  /// Brand foreground accent (warm Wick amber-copper)
  static let accent = dynamic(
    light: srgb(0.769, 0.318, 0.039), // #C4510A
    dark: srgb(0.969, 0.631, 0.231)   // #F7A13B
  )

  /// Solid brand fill suitable behind `.white` text
  static let accentFill = dynamic(
    light: srgb(0.831, 0.353, 0.051), // #D45A0D
    dark: srgb(0.788, 0.322, 0.043)   // #C9520B
  )

  /// Popover hover card top gradient stop
  static let cardTop = dynamic(
    light: srgb(0.855, 0.388, 0.082), // #DA6315
    dark: srgb(0.761, 0.314, 0.051)   // #C2500D
  )

  /// Popover hover card bottom gradient stop
  static let cardBottom = dynamic(
    light: srgb(0.659, 0.235, 0.035), // #A83C09
    dark: srgb(0.545, 0.180, 0.024)   // #8B2E06
  )

  /// Daily & hourly usage bars
  static let chartBar = dynamic(
    light: srgb(0.839, 0.463, 0.157), // #D67628
    dark: srgb(0.898, 0.573, 0.243)   // #E5923E
  )

  /// Normal quota progress fill (cool teal, distinct from amber warning)
  static let quotaNormal = dynamic(
    light: srgb(0.118, 0.494, 0.549), // #1E7E8C
    dark: srgb(0.231, 0.718, 0.780)   // #3BB7C7
  )

  /// Healthy / pace indicator green
  static let paceGreen = dynamic(
    light: srgb(0.090, 0.533, 0.286), // #178849
    dark: srgb(0.220, 0.839, 0.490)   // #38D67D
  )

  /// Warning semantic color
  static let warning = dynamic(
    light: srgb(0.788, 0.416, 0.035), // #C96A09
    dark: srgb(0.961, 0.620, 0.176)   // #F59E2D
  )

  /// Critical semantic color
  static let critical = dynamic(
    light: srgb(0.808, 0.169, 0.169), // #CE2B2B
    dark: srgb(0.949, 0.361, 0.361)   // #F25C5C
  )

  /// Reasoning token accent purple
  static let thinkingPurple = dynamic(
    light: srgb(0.427, 0.259, 0.851), // #6D42D9
    dark: srgb(0.639, 0.494, 0.980)   // #A37EFA
  )

  /// Card background surface
  static let surfaceCard = dynamic(
    light: NSColor.controlBackgroundColor,
    dark: srgb(0.133, 0.141, 0.161)   // #222429
  )

  /// Right detail pane canvas background
  static let surfaceCanvas = dynamic(
    light: srgb(0.961, 0.961, 0.969), // #F5F5F7
    dark: srgb(0.086, 0.090, 0.106)   // #16171B
  )

  /// Card border stroke
  static let surfaceBorder = dynamic(
    light: NSColor.black.withAlphaComponent(0.08),
    dark: NSColor.white.withAlphaComponent(0.11)
  )

  /// Subtle inset / pill background
  static let surfaceSubtle = dynamic(
    light: NSColor.black.withAlphaComponent(0.045),
    dark: NSColor.white.withAlphaComponent(0.075)
  )

  /// Progress bar track background
  static let trackBackground = dynamic(
    light: NSColor.black.withAlphaComponent(0.09),
    dark: NSColor.white.withAlphaComponent(0.14)
  )

  /// Sidebar selected row background
  static let sidebarSelected = dynamic(
    light: srgb(0.769, 0.318, 0.039, 0.12),
    dark: srgb(0.969, 0.631, 0.231, 0.18)
  )

  /// Empty heatmap cell background
  static let heatmapEmpty = dynamic(
    light: NSColor.black.withAlphaComponent(0.06),
    dark: NSColor.white.withAlphaComponent(0.08)
  )

  static func heatmapColor(level: Double) -> Color {
    let clamped = min(1.0, max(0.0, level))
    if clamped <= 0 { return heatmapEmpty }
    let alpha = 0.24 + 0.76 * clamped
    return dynamic(
      light: srgb(0.831, 0.353, 0.051, alpha),
      dark: srgb(0.969, 0.610, 0.210, alpha)
    )
  }

  static func color(hex: String?) -> Color? {
    guard var s = hex?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty else { return nil }
    if s.hasPrefix("#") { s.removeFirst() }
    if s.count == 3 {
      s = s.map { "\($0)\($0)" }.joined()
    }
    guard s.count == 6, let value = UInt64(s, radix: 16) else { return nil }
    let r = Double((value >> 16) & 0xFF) / 255.0
    let g = Double((value >> 8) & 0xFF) / 255.0
    let b = Double(value & 0xFF) / 255.0
    return Color(red: r, green: g, blue: b)
  }
}
