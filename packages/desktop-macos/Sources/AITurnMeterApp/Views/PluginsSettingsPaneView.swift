import AITurnMeterCore
import AppKit
import SwiftUI
import UniformTypeIdentifiers

struct PluginsSettingsPaneView: View {
  @ObservedObject var vm: MeterViewModel
  @State private var isDropTargeted: Bool = false
  @State private var pendingRemove: ExternalProviderMeta? = nil

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 18) {
        // Drop Zone + Quick Import Actions
        VStack(spacing: 12) {
          Image(systemName: isDropTargeted ? "arrow.down.doc.fill" : "puzzlepiece.extension")
            .font(.system(size: 28, weight: .light))
            .foregroundColor(isDropTargeted ? WickPalette.accent : .secondary)

          VStack(spacing: 3) {
            Text(isDropTargeted ? "松开即可校验并导入插件" : "拖拽 .mjs 插件文件到这里导入")
              .font(.system(size: 13.5, weight: .semibold))
              .foregroundColor(isDropTargeted ? WickPalette.accent : .primary)
            Text("插件自动校验语法后保存在本机用户目录，软件升级不会覆盖，也不会写入公开仓库")
              .font(.system(size: 11.5))
              .foregroundColor(.secondary)
              .multilineTextAlignment(.center)
          }

          HStack(spacing: 10) {
            Button {
              vm.pickAndImportPluginFiles()
            } label: {
              Label("选择 .mjs 文件导入…", systemImage: "folder.badge.plus")
            }
            .buttonStyle(.borderedProminent)
            .tint(WickPalette.accentFill)
            .controlSize(.regular)
            .disabled(vm.pluginImportBusy)

            Button {
              vm.showPluginCodeSheet = true
            } label: {
              Label("粘贴代码导入…", systemImage: "doc.on.clipboard")
            }
            .buttonStyle(.bordered)
            .controlSize(.regular)
            .disabled(vm.pluginImportBusy)
          }

          HStack(spacing: 14) {
            Button("复制示例模板") {
              vm.copySamplePluginTemplate()
            }
            .buttonStyle(.borderless)
            .font(.system(size: 11.5))
            .foregroundColor(WickPalette.accent)

            Text("·")
              .foregroundColor(.secondary.opacity(0.5))

            Button("在 Finder 中打开插件目录") {
              vm.openProvidersFolder()
            }
            .buttonStyle(.borderless)
            .font(.system(size: 11.5))
            .foregroundColor(.secondary)

            Text("·")
              .foregroundColor(.secondary.opacity(0.5))

            Button("重新扫描") {
              vm.reloadExternalProviders()
            }
            .buttonStyle(.borderless)
            .font(.system(size: 11.5))
            .foregroundColor(.secondary)
          }
          .padding(.top, 2)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 24)
        .padding(.horizontal, 18)
        .background(
          RoundedRectangle(cornerRadius: 12, style: .continuous)
            .fill(
              isDropTargeted
                ? WickPalette.accent.opacity(0.08)
                : WickPalette.surfaceCard
            )
        )
        .overlay(
          RoundedRectangle(cornerRadius: 12, style: .continuous)
            .strokeBorder(
              isDropTargeted ? WickPalette.accent : Color.primary.opacity(0.14),
              style: StrokeStyle(lineWidth: isDropTargeted ? 1.5 : 1, dash: [5, 4])
            )
        )
        .onDrop(of: [.fileURL], isTargeted: $isDropTargeted) { providers in
          handleFileDrop(providers)
        }

        OfficialTemplatesSection(vm: vm)

        // Installed Plugins List
        VStack(alignment: .leading, spacing: 8) {
          HStack {
            Text("已导入的外部插件（\(vm.externalProviders.count)）")
              .font(.system(size: 12.5, weight: .semibold))
              .foregroundColor(.secondary)
            Spacer()
            Text(PrivacyRedactor.redactPath(vm.providersDir, enabled: vm.privacyMode))
              .font(.system(size: 10.5, design: .monospaced))
              .foregroundColor(.secondary.opacity(0.8))
              .lineLimit(1)
              .truncationMode(.middle)
          }
          .padding(.horizontal, 2)

          SettingsGroupCard {
            if vm.externalProviders.isEmpty {
              VStack(spacing: 6) {
                Text("暂无已导入插件")
                  .font(.system(size: 13, weight: .medium))
                  .foregroundColor(.secondary)
                Text("拖入或选择任意符合协议的 .mjs 文件后，即可在顶部菜单栏与「用量」页查看该数据源的额度与账单。")
                  .font(.system(size: 11.5))
                  .foregroundColor(.secondary.opacity(0.85))
                  .multilineTextAlignment(.center)
              }
              .frame(maxWidth: .infinity)
              .padding(.vertical, 26)
              .padding(.horizontal, 18)
            } else {
              ForEach(Array(vm.externalProviders.enumerated()), id: \.element.id) { idx, meta in
                if idx > 0 { Divider().padding(.leading, 14) }
                let enabled = vm.isToolEnabled(meta.key)
                let card = vm.usageData?.cards?[meta.key]
                let sym = card?.resolvedCurrencySymbol ?? meta.currencySymbol ?? "$"
                let firstWin = card?.quotaWindows?.first

                HStack(spacing: 10) {
                  ToolGlyph.iconView(for: meta.key, sfSymbolOverride: meta.icon, size: 18)
                    .foregroundColor(enabled ? vm.toolAccentColor(for: meta.key) : .secondary)
                    .frame(width: 24, height: 24)

                  VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                      Text(meta.name)
                        .font(.system(size: 13, weight: .medium))
                        .foregroundColor(enabled ? .primary : .secondary)
                      if let cur = meta.currency, !cur.isEmpty {
                        Text(cur)
                          .font(.system(size: 9.5, weight: .medium))
                          .foregroundColor(.secondary)
                          .padding(.horizontal, 5)
                          .padding(.vertical, 1)
                          .background(Color.primary.opacity(0.06))
                          .clipShape(RoundedRectangle(cornerRadius: 4, style: .continuous))
                      }
                      if meta.ok == false {
                        Text("异常")
                          .font(.system(size: 9.5, weight: .medium))
                          .foregroundColor(.orange)
                      }
                      if let caps = meta.capabilities, !caps.isEmpty {
                        Text("高权限")
                          .font(.system(size: 9.5, weight: .medium))
                          .foregroundColor(.orange)
                          .padding(.horizontal, 5)
                          .padding(.vertical, 1)
                          .background(Color.orange.opacity(0.12))
                          .clipShape(RoundedRectangle(cornerRadius: 4, style: .continuous))
                          .help("插件声明使用敏感能力: \(caps.joined(separator: ", "))。插件以完整本地权限运行，请仅安装可信来源。")
                      }
                    }

                    let subText: String = {
                      if let err = meta.error, !err.isEmpty { return err }
                      if let win = firstWin {
                        let pct = Int(vm.quotaDisplayMode.displayPct(fromRemaining: win.remainingPct).rounded())
                        let costStr = (card?.billingSummary?.periodCost ?? card?.days30.costUsd)
                          .map { " · \(PrivacyRedactor.redactCost(MeterFormat.money($0, symbol: sym), enabled: vm.privacyMode))" } ?? ""
                        return "\(win.title) \(vm.quotaDisplayMode.verbLabel) \(pct)%\(costStr)"
                      }
                      return meta.fileName ?? meta.key
                    }()
                    Text(subText)
                      .font(.system(size: 11))
                      .foregroundColor(meta.ok == false ? .orange : .secondary)
                      .lineLimit(1)
                      .truncationMode(.tail)
                  }

                  Spacer(minLength: 8)

                  Button("详情") {
                    vm.openSettingsPane(.provider(meta.key))
                  }
                  .buttonStyle(.bordered)
                  .controlSize(.mini)

                  if let fileName = meta.fileName {
                    Button("替换") {
                      vm.pickAndImportPluginFiles(targetFileName: fileName)
                    }
                    .buttonStyle(.borderless)
                    .font(.system(size: 11.5))
                    .foregroundColor(WickPalette.accent)
                  }

                  Button {
                    pendingRemove = meta
                  } label: {
                    Image(systemName: "trash")
                      .font(.system(size: 11.5))
                      .foregroundColor(.secondary)
                  }
                  .buttonStyle(.borderless)
                  .help("移除插件")

                  Toggle("", isOn: Binding(
                    get: { enabled && vm.isActiveOverall },
                    set: { vm.setToolEnabled(meta.key, enabled: $0) }
                  ))
                  .toggleStyle(.switch)
                  .labelsHidden()
                  .controlSize(.small)
                  .disabled(vm.busy || vm.runtime.runningFromDmg)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
              }
            }
          }
        }
      }
      .padding(24)
    }
    .alert(
      "确认移除插件？",
      isPresented: Binding(
        get: { pendingRemove != nil },
        set: { if !$0 { pendingRemove = nil } }
      )
    ) {
      Button("取消", role: .cancel) { pendingRemove = nil }
      Button("移除", role: .destructive) {
        if let meta = pendingRemove {
          vm.removeExternalPlugin(meta)
        }
        pendingRemove = nil
      }
    } message: {
      Text("将从本机插件目录删除 \(pendingRemove?.fileName ?? "")，可随时重新导入。")
    }
  }

  private func handleFileDrop(_ providers: [NSItemProvider]) -> Bool {
    var matchedAny = false
    let group = DispatchGroup()
    var urls: [URL] = []
    let lock = NSLock()

    for item in providers where item.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
      matchedAny = true
      group.enter()
      item.loadItem(forTypeIdentifier: UTType.fileURL.identifier, options: nil) { data, _ in
        defer { group.leave() }
        var resolved: URL? = nil
        if let urlData = data as? Data {
          resolved = URL(dataRepresentation: urlData, relativeTo: nil)
        } else if let url = data as? URL {
          resolved = url
        } else if let str = data as? String {
          resolved = URL(string: str)
        }
        if let u = resolved, u.isFileURL {
          lock.lock()
          urls.append(u)
          lock.unlock()
        }
      }
    }

    if matchedAny {
      group.notify(queue: .main) {
        vm.importPluginFileURLs(urls)
      }
    }
    return matchedAny
  }
}

struct PluginCodeImportSheetView: View {
  @ObservedObject var vm: MeterViewModel
  @State private var fileName: String = "my-provider.mjs"
  @State private var sourceCode: String = ""
  @State private var errorMsg: String? = nil

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack {
        Text("粘贴代码导入外部插件")
          .font(.headline)
        Spacer()
        Button("从剪贴板粘贴") {
          if let text = NSPasteboard.general.string(forType: .string), !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            sourceCode = text
            errorMsg = nil
          }
        }
        .controlSize(.small)
        Button("填入示例模板") {
          sourceCode = MeterViewModel.samplePluginTemplate
          errorMsg = nil
        }
        .controlSize(.small)
      }

      HStack(spacing: 8) {
        Text("文件名")
          .font(.system(size: 12.5))
          .foregroundColor(.secondary)
        TextField("my-provider.mjs", text: $fileName)
          .textFieldStyle(.roundedBorder)
          .font(.system(size: 12, design: .monospaced))
      }

      TextEditor(text: $sourceCode)
        .font(.system(size: 11.5, design: .monospaced))
        .frame(height: 260)
        .padding(4)
        .background(Color(nsColor: .textBackgroundColor))
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        .overlay(
          RoundedRectangle(cornerRadius: 8, style: .continuous)
            .stroke(Color.primary.opacity(0.12), lineWidth: 1)
        )

      if let err = errorMsg, !err.isEmpty {
        HStack(spacing: 6) {
          Image(systemName: "exclamationmark.triangle.fill")
            .foregroundColor(.orange)
            .font(.system(size: 11.5))
          Text(err)
            .font(.system(size: 11.5))
            .foregroundColor(.orange)
            .fixedSize(horizontal: false, vertical: true)
        }
      }

      HStack {
        Text("导入前会自动检查 ESM 语法与 fetch(ctx) 导出")
          .font(.system(size: 11))
          .foregroundColor(.secondary)
        Spacer()
        Button("取消") {
          vm.showPluginCodeSheet = false
        }
        Button(vm.pluginImportBusy ? "校验中…" : "校验并导入") {
          errorMsg = nil
          vm.importPlugin(fileName: fileName, content: sourceCode, navigateToImported: true) { ok, err in
            if ok {
              vm.showPluginCodeSheet = false
            } else {
              errorMsg = err ?? "导入失败"
            }
          }
        }
        .buttonStyle(.borderedProminent)
        .tint(WickPalette.accentFill)
        .disabled(
          vm.pluginImportBusy ||
          fileName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
          sourceCode.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        )
      }
    }
    .padding(18)
    .frame(width: 560)
  }
}

private struct OfficialTemplatesSection: View {
  @ObservedObject var vm: MeterViewModel

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack {
        Text("官方插件模板库（\(vm.providerTemplates.count)）")
          .font(.system(size: 12.5, weight: .semibold))
          .foregroundColor(.secondary)
        Spacer()
        Button("刷新模板") { vm.fetchProviderTemplates() }
          .buttonStyle(.borderless)
          .font(.system(size: 11))
      }
      .padding(.horizontal, 2)

      SettingsGroupCard {
        if vm.providerTemplates.isEmpty {
          Text("正在加载官方插件模板…")
            .font(.system(size: 12))
            .foregroundColor(.secondary)
            .padding(14)
        } else {
          VStack(spacing: 0) {
            ForEach(Array(vm.providerTemplates.enumerated()), id: \.element.id) { idx, tpl in
              if idx > 0 { Divider().padding(.leading, 14) }
              let installed = vm.externalProviders.contains { $0.fileName == tpl.fileName }
              HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                  HStack(spacing: 6) {
                    Text(tpl.name)
                      .font(.system(size: 12.5, weight: .semibold))
                    Text(tpl.fileName)
                      .font(.system(size: 10.5, design: .monospaced))
                      .foregroundColor(.secondary)
                  }
                  if let desc = tpl.description, !desc.isEmpty {
                    Text(desc)
                      .font(.system(size: 11))
                      .foregroundColor(.secondary)
                      .lineLimit(2)
                  }
                }
                Spacer(minLength: 8)
                Button(installed ? "已安装" : "一键安装") {
                  vm.installProviderTemplate(fileName: tpl.fileName)
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(installed || vm.pluginImportBusy)
              }
              .padding(.horizontal, 14)
              .padding(.vertical, 9)
            }
          }
        }
      }
    }
    .onAppear { vm.fetchProviderTemplates() }
  }
}

