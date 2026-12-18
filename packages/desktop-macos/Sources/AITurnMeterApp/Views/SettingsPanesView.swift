import AITurnMeterCore
import AppKit
import SwiftUI

struct RemoteHooksSettingsPaneView: View {
  @ObservedObject var vm: MeterViewModel

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 18) {
        SettingsGroupCard {
          settingsControlRow(title: "Cursor Remote-SSH") {
            Button("配置…") {
              vm.knownSshHosts = MeterRuntime.readSshConfigHosts()
              if vm.sshHost.isEmpty, let first = vm.knownSshHosts.first {
                vm.sshHost = first
              }
              vm.sshApplyStatus = nil
              vm.generateSshSnippet()
              vm.showSshSheet = true
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
          }
        }

        SettingsGroupCard {
          settingsKVRow(title: "守护进程", value: vm.daemonOnline ? "127.0.0.1:\(vm.daemonPort)" : "未运行")
          Divider().padding(.leading, 14)
          settingsKVRow(title: "LaunchAgent", value: vm.launchAgentLoaded ? "已加载" : (vm.launchAgentExists ? "未加载" : "未注册"))
          ForEach(["cursor", "codebuddy"], id: \.self) { key in
            if let ver = vm.vsixVersions[key] {
              Divider().padding(.leading, 14)
              settingsKVRow(title: "\(vm.displayTitle(for: key)) 扩展", value: "v\(ver)")
            }
          }
        }
      }
      .padding(24)
    }
  }
}

struct AboutSettingsPaneView: View {
  @ObservedObject var vm: MeterViewModel
  @State private var showChangelog: Bool = false

  var body: some View {
    VStack(spacing: 12) {
      Spacer()
      Image(nsImage: NSApplication.shared.applicationIconImage)
        .resizable()
        .aspectRatio(contentMode: .fit)
        .frame(width: 56, height: 56)
      Text("Wick")
        .font(.system(size: 16, weight: .semibold))
      Text("v\(vm.version)")
        .font(.system(size: 12))
        .foregroundColor(.secondary)

      HStack(spacing: 12) {
        Button("检查更新") {
          vm.checkForUpdates()
        }
        .buttonStyle(.bordered)
        .controlSize(.small)

        Button("更新日志") {
          showChangelog = true
        }
        .buttonStyle(.bordered)
        .controlSize(.small)

        if let url = URL(string: "https://github.com/shadow-qw/wick") {
          Link("GitHub", destination: url)
            .font(.system(size: 12))
        }
      }
      .padding(.top, 4)
      Spacer()
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .padding(24)
    .sheet(isPresented: $showChangelog) {
      ChangelogSheetView(runtimeDir: vm.runtime.runtimeDir, version: vm.version)
    }
  }
}

private struct ChangelogSheetView: View {
  let runtimeDir: String
  let version: String
  @Environment(\.dismiss) private var dismiss

  private var changelogText: String? {
    let candidates = [
      URL(fileURLWithPath: runtimeDir).appendingPathComponent("CHANGELOG.md"),
      URL(fileURLWithPath: FileManager.default.currentDirectoryPath).appendingPathComponent("CHANGELOG.md"),
    ]
    for url in candidates {
      if let text = try? String(contentsOf: url, encoding: .utf8),
         !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        return text
      }
    }
    return nil
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 8) {
        Text("更新日志")
          .font(.headline)
        Text("当前 v\(version)")
          .font(.caption.monospacedDigit())
          .foregroundColor(.secondary)
          .padding(.horizontal, 7)
          .padding(.vertical, 2)
          .background(Capsule().fill(Color.secondary.opacity(0.12)))
        Spacer()
        if let url = URL(string: "https://github.com/shadow-qw/wick/releases") {
          Link("GitHub Releases ↗", destination: url)
            .font(.system(size: 12))
        }
        Button("关闭") { dismiss() }
          .keyboardShortcut(.cancelAction)
      }

      if let notes = changelogText {
        ScrollView {
          ReleaseNotesMarkdownView(notes: notes)
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
            .textSelection(.enabled)
        }
        .background(Color(nsColor: .textBackgroundColor))
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        .overlay(
          RoundedRectangle(cornerRadius: 8, style: .continuous)
            .stroke(Color.primary.opacity(0.08), lineWidth: 1)
        )
      } else {
        VStack(spacing: 10) {
          Spacer()
          Text("未在当前安装包内找到 CHANGELOG.md")
            .font(.callout)
            .foregroundColor(.secondary)
          if let url = URL(string: "https://github.com/shadow-qw/wick/releases") {
            Link("前往 GitHub Releases 查看更新记录 ↗", destination: url)
          }
          Spacer()
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
      }
    }
    .padding(18)
    .frame(minWidth: 580, idealWidth: 640, minHeight: 440, idealHeight: 520)
  }
}
