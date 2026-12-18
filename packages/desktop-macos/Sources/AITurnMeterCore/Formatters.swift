import CryptoKit
import Foundation

public enum MeterFormat {
  private static let posixLocale = Locale(identifier: "en_US_POSIX")
  private static let timeFmtLock = NSLock()
  private static let todayTimeFormatter: DateFormatter = {
    let f = DateFormatter()
    f.calendar = Calendar(identifier: .gregorian)
    f.locale = posixLocale
    f.dateFormat = "HH:mm"
    return f
  }()
  private static let pastDateTimeFormatter: DateFormatter = {
    let f = DateFormatter()
    f.calendar = Calendar(identifier: .gregorian)
    f.locale = posixLocale
    f.dateFormat = "MM-dd HH:mm"
    return f
  }()

  private static func trimFixedDecimal(_ raw: String) -> String {
    var trimmed = raw
    while trimmed.contains(".") && (trimmed.hasSuffix("0") || trimmed.hasSuffix(".")) {
      trimmed.removeLast()
    }
    return trimmed
  }

  public static func tokens(_ n: Int?) -> String {
    guard let n = n, n >= 0 else { return "N/A" }
    if n < 1000 { return "\(n)" }
    if n < 999_950 {
      return String(format: "%.1fk", locale: posixLocale, Double(n) / 1000.0).replacingOccurrences(of: ".0k", with: "k")
    }
    if n < 999_995_000 {
      return trimFixedDecimal(String(format: "%.2f", locale: posixLocale, Double(n) / 1_000_000.0)) + "M"
    }
    return trimFixedDecimal(String(format: "%.2f", locale: posixLocale, Double(n) / 1_000_000_000.0)) + "B"
  }

  public static func bytes(_ count: Int64) -> String {
    if count <= 0 { return "0 B" }
    if count < 1024 { return "\(count) B" }
    let kb = Double(count) / 1024.0
    if count < 1024 * 1024 {
      return trimFixedDecimal(String(format: "%.1f", locale: posixLocale, kb)) + " KB"
    }
    let mb = kb / 1024.0
    if count < 1024 * 1024 * 1024 {
      return trimFixedDecimal(String(format: "%.1f", locale: posixLocale, mb)) + " MB"
    }
    let gb = mb / 1024.0
    return trimFixedDecimal(String(format: "%.2f", locale: posixLocale, gb)) + " GB"
  }

  public static func byteRate(_ bytesPerSec: Double) -> String {
    guard bytesPerSec.isFinite, bytesPerSec > 0 else { return "" }
    let rounded = Int64(bytesPerSec.rounded())
    guard rounded > 0 else { return "" }
    return "\(bytes(rounded))/s"
  }

  public static func eta(_ seconds: Double) -> String {
    guard seconds.isFinite, seconds >= 1 else { return "" }
    if seconds < 60 {
      return "剩余约 \(Int(seconds.rounded())) 秒"
    }
    if seconds < 3600 {
      return "剩余约 \(Int((seconds / 60.0).rounded())) 分钟"
    }
    return ""
  }

  public static func money(_ val: Double?, symbol: String = "$") -> String {
    guard let val = val, val.isFinite else { return "--" }
    let sym = symbol.isEmpty ? "$" : symbol
    if val <= 0 { return "\(sym)0.00" }
    if val < 0.01 { return "\(sym)\(String(format: "%.4f", locale: posixLocale, val))" }
    return "\(sym)\(String(format: "%.2f", locale: posixLocale, val))"
  }

  public static func compactMoney(_ val: Double?, symbol: String = "$") -> String {
    guard let val = val, val.isFinite else { return "--" }
    let sym = symbol.isEmpty ? "$" : symbol
    if val >= 10 { return "\(sym)\(Int(val.rounded()))" }
    return money(val, symbol: sym)
  }

  public static func usd(_ val: Double?) -> String {
    money(val, symbol: "$")
  }

  public static func tps(_ val: Double?) -> String {
    guard let val = val, val.isFinite, val > 0 else { return "N/A" }
    let str = val >= 100
      ? String(Int(val.rounded()))
      : String(format: "%.1f", locale: posixLocale, val).replacingOccurrences(of: ".0", with: "")
    return "\(str) tok/s"
  }

  public static func pct(_ val: Double?) -> String {
    guard let val = val, val.isFinite else { return "--" }
    let str = String(format: "%.1f", locale: posixLocale, val).replacingOccurrences(of: ".0", with: "")
    return "\(str)%"
  }

  public static func timeText(_ ms: Double?) -> String {
    guard let ms = ms, ms.isFinite, ms > 0 else { return "" }
    let date = Date(timeIntervalSince1970: ms / 1000.0)
    let isToday = Calendar.current.isDateInToday(date)
    timeFmtLock.lock()
    defer { timeFmtLock.unlock() }
    let fmt = isToday ? todayTimeFormatter : pastDateTimeFormatter
    fmt.timeZone = TimeZone.current
    return fmt.string(from: date)
  }

  public static func shortDate(_ ymd: String) -> String {
    let parts = ymd.split(separator: "-")
    if parts.count == 3 { return "\(parts[1])/\(parts[2])" }
    return ymd
  }

  private static let isoDayLock = NSLock()
  private static let cachedIsoDayFormatter = makeIsoDayFormatter()

  public static func isoDayString(from date: Date = Date()) -> String {
    isoDayLock.lock()
    defer { isoDayLock.unlock() }
    let tz = TimeZone.current
    if cachedIsoDayFormatter.timeZone != tz {
      cachedIsoDayFormatter.timeZone = tz
    }
    return cachedIsoDayFormatter.string(from: date)
  }

  public static func makeIsoDayFormatter() -> DateFormatter {
    let f = DateFormatter()
    f.calendar = Calendar(identifier: .gregorian)
    f.locale = Locale(identifier: "en_US_POSIX")
    f.timeZone = TimeZone.current
    f.dateFormat = "yyyy-MM-dd"
    return f
  }

  public static func localDayBoundsMs(
    isoDay: String,
    calendar: Calendar = .current
  ) -> (startMs: Double, endMs: Double)? {
    let trimmed = isoDay.trimmingCharacters(in: .whitespacesAndNewlines)
    let parts = trimmed.split(separator: "-", omittingEmptySubsequences: false)
    guard parts.count == 3,
          parts[0].count == 4, parts[1].count == 2, parts[2].count == 2,
          let year = Int(parts[0]), let month = Int(parts[1]), let day = Int(parts[2]),
          (1970...2100).contains(year), (1...12).contains(month), (1...31).contains(day) else {
      return nil
    }
    var comps = DateComponents()
    comps.calendar = calendar
    comps.timeZone = calendar.timeZone
    comps.year = year
    comps.month = month
    comps.day = day
    comps.hour = 0
    comps.minute = 0
    comps.second = 0
    guard let start = calendar.date(from: comps) else { return nil }
    let verify = calendar.dateComponents([.year, .month, .day], from: start)
    guard verify.year == year, verify.month == month, verify.day == day else { return nil }
    guard let nextDay = calendar.date(byAdding: .day, value: 1, to: start) else { return nil }
    return (
      startMs: start.timeIntervalSince1970 * 1000.0,
      endMs: nextDay.timeIntervalSince1970 * 1000.0 - 1.0
    )
  }
}

public enum CookieUtils {
  public static func hostMatches(_ rawHost: String, domain: String) -> Bool {
    let host = rawHost.trimmingCharacters(in: CharacterSet(charactersIn: ". \t\r\n")).lowercased()
    let dom = domain.trimmingCharacters(in: CharacterSet(charactersIn: ". \t\r\n")).lowercased()
    guard !host.isEmpty, !dom.isEmpty else { return false }
    return host == dom || host.hasSuffix("." + dom)
  }

  public static func sortCookiesBySpecificity(_ cookies: [HTTPCookie]) -> [HTTPCookie] {
    cookies.sorted { a, b in
      if a.domain.count != b.domain.count { return a.domain.count < b.domain.count }
      if a.path.count != b.path.count { return a.path.count < b.path.count }
      if a.domain != b.domain { return a.domain < b.domain }
      if a.path != b.path { return a.path < b.path }
      return a.name < b.name
    }
  }

  public static func sanitizedDmgFilename(urlLastPathComponent: String, version: String) -> String {
    let candidate = urlLastPathComponent.trimmingCharacters(in: .whitespacesAndNewlines)
    let isSafeName: (String) -> Bool = { s in
      !s.isEmpty &&
      !s.hasPrefix(".") &&
      !s.contains("/") &&
      !s.contains("\\") &&
      !s.contains("..") &&
      !s.contains("\0") &&
      s.unicodeScalars.allSatisfy { $0.value >= 0x20 }
    }
    if isSafeName(candidate) && candidate.lowercased().hasSuffix(".dmg") {
      return candidate
    }
    let cleanVer = String(version.unicodeScalars.filter { scalar in
      let v = scalar.value
      return (v >= 0x30 && v <= 0x39) || (v >= 0x41 && v <= 0x5A) || (v >= 0x61 && v <= 0x7A) || v == 0x2E || v == 0x2D || v == 0x5F
    }).trimmingCharacters(in: CharacterSet(charactersIn: ".-_"))
    if !cleanVer.isEmpty && !cleanVer.contains("..") {
      return "Wick-\(cleanVer).dmg"
    }
    return "Wick-update.dmg"
  }

  public static func isAllowedExternalUrl(_ url: URL) -> Bool {
    guard let scheme = url.scheme?.lowercased() else { return false }
    if scheme == "https" { return true }
    if scheme == "http" {
      let h = (url.host ?? "").lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
      return h == "127.0.0.1" || h == "localhost" || h == "::1"
    }
    return false
  }

  public static func deterministicUUID(for input: String) -> UUID {
    let digest = Array(SHA256.hash(data: Data(input.utf8)))
    var bytes = Array(digest.prefix(16))
    bytes[6] = (bytes[6] & 0x0F) | 0x40
    bytes[8] = (bytes[8] & 0x3F) | 0x80
    return UUID(uuid: (
      bytes[0], bytes[1], bytes[2], bytes[3],
      bytes[4], bytes[5], bytes[6], bytes[7],
      bytes[8], bytes[9], bytes[10], bytes[11],
      bytes[12], bytes[13], bytes[14], bytes[15]
    ))
  }
}

public enum PrivacyRedactor {
  public static func redactCost(_ text: String, enabled: Bool) -> String {
    guard enabled else { return text }
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty || trimmed == "--" || trimmed == "N/A" { return text }
    if trimmed.hasPrefix("¥") { return "¥••" }
    return "$••"
  }

  public static func redactTokens(_ text: String, enabled: Bool) -> String {
    guard enabled else { return text }
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty || trimmed == "--" || trimmed == "N/A" { return text }
    return "•••"
  }

  public static func redactEmail(_ email: String?, enabled: Bool) -> String {
    guard let email = email, !email.isEmpty else { return "" }
    guard enabled else { return email }
    guard let atIdx = email.firstIndex(of: "@") else {
      return email.prefix(1) + "•••"
    }
    let local = email[..<atIdx]
    let lead = local.isEmpty ? "" : String(local.prefix(1))
    return "\(lead)•••@•••"
  }

  public static func redactPath(_ path: String?, enabled: Bool) -> String {
    guard let path = path, !path.isEmpty else { return "" }
    return enabled ? "•••/••••" : path
  }

  public static func redactText(_ text: String, enabled: Bool) -> String {
    guard enabled, !text.isEmpty else { return text }
    return "•••"
  }
}
