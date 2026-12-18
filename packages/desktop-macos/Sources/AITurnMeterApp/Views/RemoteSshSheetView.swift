import AITurnMeterCore
import AppKit
import SwiftUI

struct RemoteSshSheetView: View {
  @ObservedObject var vm: MeterViewModel
  @State private var selectedTool: String = "all"
  @State private var toolSetup: RemoteSshInfoResponse? = nil

  private var previewText: String {
    guard let setup = toolSetup else { return vm.sshPreview }
    var parts: [String] = [
      "1) 本机 ~/.ssh/config 添加：",
      setup.sshConfigBlock,
    ]
    if selectedTool == "all" || selectedTool == "cursor", let c = setup.cursor {
      parts.append("\n2) [Cursor] 远端一键命令：\n\(c.oneLiner)")
    }
    if selectedTool == "all" || selectedTool == "claude", let cl = setup.claude {
      parts.append("\n3) [Claude Code] 合并到远端 \(cl.settingsPath)：\n\(cl.hooksSnippet)")
    }
    if selectedTool == "all" || selectedTool == "codex", let cx = setup.codex {
      parts.append("\n4) [Codex CLI] 远端同步命令：\n\(cx.syncCommand)")
    }
    return parts.joined(separator: "\n")
  }

  private func reloadToolSetup() {
    vm.generateSshSnippet()
    let host = vm.sshHost
    let tool = selectedTool
    Task {
      let info = await vm.fetchRemoteSshInfo(host: host, tool: tool)
      await MainActor.run {
        if self.selectedTool == tool {
          self.toolSetup = info
        }
      }
    }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack {
        Text("Remote-SSH 远端上报配置")
          .font(.headline)
        Spacer()
        Picker("工具", selection: $selectedTool) {
          Text("全部").tag("all")
          Text("Cursor").tag("cursor")
          Text("Claude Code").tag("claude")
          Text("Codex CLI").tag("codex")
        }
        .labelsHidden()
        .pickerStyle(.segmented)
        .frame(width: 260)
      }
      Text("通过 SSH RemoteForward 将远端 Cursor Hooks、Claude Code Stop Hook 与 Codex CLI 会话批处理上报到本机 Wick。")
        .font(.system(size: 12))
        .foregroundColor(.secondary)

      if !vm.knownSshHosts.isEmpty {
        ScrollView(.horizontal, showsIndicators: false) {
          HStack(spacing: 6) {
            Text("本机 Host:")
              .font(.system(size: 11))
              .foregroundColor(.secondary)
            ForEach(vm.knownSshHosts, id: \.self) { h in
              Button(PrivacyRedactor.redactText(h, enabled: vm.privacyMode)) {
                vm.sshHost = h
                vm.sshApplyStatus = nil
                reloadToolSetup()
              }
              .controlSize(.mini)
            }
          }
        }
      }

      HStack {
        TextField("远端 Host（如 dev-server.example.com）", text: $vm.sshHost)
          .textFieldStyle(.roundedBorder)
        Button("生成预览") { reloadToolSetup() }
      }

      if let status = vm.sshApplyStatus {
        HStack(spacing: 6) {
          Image(systemName: vm.sshApplyIsError ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
            .foregroundColor(vm.sshApplyIsError ? .red : .green)
          Text(status)
            .font(.system(size: 11.5))
            .fixedSize(horizontal: false, vertical: true)
        }
        .padding(8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background((vm.sshApplyIsError ? Color.red : Color.green).opacity(0.1))
        .clipShape(RoundedRectangle(cornerRadius: 7))
      }

      ScrollView {
        Text(PrivacyRedactor.redactText(previewText, enabled: vm.privacyMode))
          .font(.system(size: 11, design: .monospaced))
          .textSelection(.enabled)
          .frame(maxWidth: .infinity, alignment: .leading)
          .padding(10)
      }
      .frame(height: 195)
      .background(Color(nsColor: .textBackgroundColor))
      .clipShape(RoundedRectangle(cornerRadius: 8))

      HStack(spacing: 8) {
        Button("一键写入本机 ~/.ssh/config") {
          vm.applySshConfig(includeRemote: false)
        }
        .disabled(vm.sshApplying || vm.sshHost.trimmingCharacters(in: .whitespaces).isEmpty)

        Button("一键写入本机+远端 Cursor") {
          vm.applySshConfig(includeRemote: true)
        }
        .disabled(vm.sshApplying || vm.sshHost.trimmingCharacters(in: .whitespaces).isEmpty)

        if vm.sshApplying {
          ProgressView().controlSize(.small)
        }

        Spacer()

        if !vm.sshOneLiner.isEmpty {
          Button("复制预览") {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(previewText, forType: .string)
            vm.sshApplyIsError = false
            vm.sshApplyStatus = "已复制 Remote-SSH 配置内容"
          }
        }
        Button("完成") { vm.showSshSheet = false }
          .buttonStyle(.borderedProminent)
      }
      .controlSize(.small)
    }
    .padding(18)
    .frame(width: 630, height: 490)
    .onAppear { reloadToolSetup() }
    .onChange(of: selectedTool) { _ in reloadToolSetup() }
  }
}
