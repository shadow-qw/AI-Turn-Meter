import AITurnMeterCore
import SwiftUI

struct FingerprintTabView: View {
  private static let tsFmtLock = NSLock()
  private static let tsFormatter: DateFormatter = {
    let f = DateFormatter()
    f.calendar = Calendar(identifier: .gregorian)
    f.locale = Locale(identifier: "en_US_POSIX")
    f.dateFormat = "MM-dd HH:mm"
    return f
  }()

  @ObservedObject var vm: MeterViewModel

  @State private var showAddEndpointSheet: Bool = false
  @State private var epName: String = ""
  @State private var epProtocol: String = "openai"
  @State private var epBaseUrl: String = ""
  @State private var epModel: String = ""
  @State private var epApiKey: String = ""

  @State private var showAllRuns: Bool = false
  @State private var expandedRunId: String? = nil
  @State private var pendingDeleteEndpoint: FingerprintEndpointItem? = nil

  private func verdictColor(_ verdict: String) -> Color {
    switch verdict {
    case "healthy", "pass":
      return WickPalette.paceGreen
    case "warning", "uncertain", "insufficient_data", "unavailable":
      return .orange
    case "degraded", "suspected_swap", "error":
      return .red
    default:
      return .secondary
    }
  }

  private func verdictLabel(_ verdict: String) -> String {
    switch verdict {
    case "healthy", "pass": return "一致"
    case "warning": return "存在偏差"
    case "suspected_swap", "degraded": return "疑似换模"
    case "uncertain", "insufficient_data": return "样本不足"
    case "unavailable": return "未配置"
    case "error": return "检测失败"
    default: return verdict
    }
  }

  private func protocolBadge(_ proto: String) -> String {
    switch proto {
    case "responses": return "OpenAI Responses"
    case "anthropic": return "Anthropic"
    case "gemini": return "Gemini"
    default: return "OpenAI Chat"
    }
  }

  private func formatTimestamp(_ ms: Double) -> String {
    guard ms.isFinite, ms > 0 else { return "" }
    let d = Date(timeIntervalSince1970: ms / 1000.0)
    Self.tsFmtLock.lock()
    defer { Self.tsFmtLock.unlock() }
    Self.tsFormatter.timeZone = TimeZone.current
    return Self.tsFormatter.string(from: d)
  }

  @ViewBuilder
  private func targetActionButton(target: String, actionId: String, prominent: Bool = false) -> some View {
    if vm.fingerprintRunningTarget == target {
      HStack(spacing: 6) {
        ProgressView().controlSize(.small)
        Text("发送 3 次测试中…")
          .font(.system(size: 11.5))
          .foregroundColor(.secondary)
      }
    } else if prominent {
      Button("检测") {
        vm.runFingerprintCheck(target: target, actionId: actionId)
      }
      .buttonStyle(.borderedProminent)
      .controlSize(.small)
      .disabled(vm.fingerprintRunningAction != nil)
    } else {
      Button("检测") {
        vm.runFingerprintCheck(target: target, actionId: actionId)
      }
      .buttonStyle(.bordered)
      .controlSize(.small)
      .disabled(vm.fingerprintRunningAction != nil)
    }
  }

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 14) {
        // 0. Official Provider Status Strip
        let incMap = (vm.fingerprintOverview?.incidents ?? [:]).merging(vm.incidents) { _, newer in newer }
        SettingsGroupCard {
          VStack(alignment: .leading, spacing: 8) {
            HStack {
              Label("官方服务状态", systemImage: "antenna.radiowaves.left.and.right")
                .font(.system(size: 12.5, weight: .semibold))
              Spacer()
              Button {
                vm.fetchIncidents(refresh: true)
              } label: {
                Image(systemName: "arrow.clockwise")
                  .font(.system(size: 11))
              }
              .buttonStyle(.borderless)
              .help("刷新官方 Statuspage 状态")
            }
            HStack(spacing: 10) {
              ForEach(["codex", "claude", "cursor", "devin", "google"], id: \.self) { src in
                let st = incMap[src] ?? (src == "google" ? (incMap["antigravity"] ?? incMap["gemini-cli"]) : nil)
                let ind = st?.indicator ?? "unknown"
                let dotColor: Color = ind == "none"
                  ? .green
                  : (ind == "minor" || ind == "maintenance" ? .orange : (ind == "major" || ind == "critical" ? .red : .secondary.opacity(0.4)))
                let label = src == "codex" ? "OpenAI" : (src == "google" ? "Gemini/GCP" : src.capitalized)
                HStack(spacing: 4) {
                  Circle().fill(dotColor).frame(width: 6.5, height: 6.5)
                  if let rawUrl = st?.url, let link = URL(string: rawUrl), CookieUtils.isAllowedExternalUrl(link) {
                    Link(label, destination: link)
                      .font(.system(size: 11, weight: .medium))
                  } else {
                    Text(label)
                      .font(.system(size: 11, weight: .medium))
                  }
                }
                .padding(.horizontal, 7)
                .padding(.vertical, 3)
                .background(Capsule().fill(Color.primary.opacity(0.05)))
                .help(st?.description ?? "等待检测")
              }
            }
          }
          .padding(.horizontal, 14)
          .padding(.vertical, 10)
        }

        // 1. Model Verification Targets Card
        SettingsGroupCard {
          VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .center, spacing: 10) {
              VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                  Text("模型真伪检测")
                    .font(.system(size: 13.5, weight: .semibold))
                  if let engine = vm.fingerprintOverview?.engine,
                     engine.bankCached,
                     let count = engine.bankModelCount {
                    Text("参考库 \(count) 模型")
                      .font(.system(size: 10, design: .monospaced))
                      .foregroundColor(.secondary)
                      .padding(.horizontal, 6)
                      .padding(.vertical, 2)
                      .background(Color.primary.opacity(0.06))
                      .clipShape(RoundedRectangle(cornerRadius: 4, style: .continuous))
                  }
                }
                HStack(spacing: 4) {
                  Text("基于")
                    .font(.system(size: 11))
                    .foregroundColor(.secondary)
                  if let url = URL(string: vm.fingerprintOverview?.engine?.url ?? "https://lm.ikale.io/") {
                    Link("lm.ikale.io", destination: url)
                      .font(.system(size: 11, weight: .medium))
                  }
                  Text("指纹引擎，点击一次自动发送 3 次测试识别真实模型")
                    .font(.system(size: 11))
                    .foregroundColor(.secondary)
                }
              }

              Spacer(minLength: 8)

              Button {
                epName = ""
                epProtocol = "openai"
                epBaseUrl = ""
                epModel = ""
                epApiKey = ""
                showAddEndpointSheet = true
              } label: {
                Label("添加 API", systemImage: "plus")
              }
              .buttonStyle(.bordered)
              .controlSize(.small)
            }
            .padding(14)

            let codex = vm.fingerprintOverview?.codex
            let claude = vm.fingerprintOverview?.claude
            let codebuddy = vm.fingerprintOverview?.codebuddy
            let cursor = vm.fingerprintOverview?.cursor
            let endpoints = vm.fingerprintOverview?.endpoints ?? []
            let hasCodex = codex?.configured == true
            let hasClaude = claude?.configured == true
            let hasCodeBuddy = codebuddy?.configured == true
            let hasCursor = cursor?.configured == true
            let hasAnyTarget = hasCodex || hasClaude || hasCodeBuddy || hasCursor || !endpoints.isEmpty

            if hasAnyTarget {
              Divider()

              if hasCodex, let codex = codex {
                HStack(spacing: 10) {
                  ToolGlyph.iconView(for: "codex", size: 15)
                    .frame(width: 20)

                  VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                      Text("Codex")
                        .font(.system(size: 12.5, weight: .medium))
                      Text(codex.model)
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundColor(.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    }
                    Text("\(codex.modelProvider) · \(PrivacyRedactor.redactText(codex.baseUrl, enabled: vm.privacyMode))")
                      .font(.system(size: 10, design: .monospaced))
                      .foregroundColor(.secondary)
                      .lineLimit(1)
                      .truncationMode(.middle)
                  }

                  Spacer()

                  targetActionButton(target: "codex", actionId: "正在检测 Codex…")
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
              }

              if hasClaude, let claude = claude {
                if hasCodex { Divider().padding(.leading, 44) }
                let isCli = claude.authMode == "cli"
                HStack(spacing: 10) {
                  ToolGlyph.iconView(for: "claude", size: 15)
                    .frame(width: 20)

                  VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                      Text(isCli ? "Claude CLI" : "Claude API")
                        .font(.system(size: 12.5, weight: .medium))
                      Text(claude.model ?? (isCli ? "default" : "claude-sonnet-4-6"))
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundColor(.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    }
                    let claudeTarget = isCli ? PrivacyRedactor.redactPath(claude.cliPath ?? "claude CLI", enabled: vm.privacyMode) : PrivacyRedactor.redactText(claude.baseUrl ?? "https://api.anthropic.com", enabled: vm.privacyMode)
                    Text(claudeTarget)
                      .font(.system(size: 10, design: .monospaced))
                      .foregroundColor(.secondary)
                      .lineLimit(1)
                      .truncationMode(.middle)
                  }

                  Spacer()

                  targetActionButton(target: "claude", actionId: "正在检测 Claude…")
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
              }

              if hasCodeBuddy, let codebuddy = codebuddy {
                if hasCodex || hasClaude { Divider().padding(.leading, 44) }
                HStack(spacing: 10) {
                  ToolGlyph.iconView(for: "codebuddy", size: 15)
                    .frame(width: 20)

                  VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                      Text("CodeBuddy")
                        .font(.system(size: 12.5, weight: .medium))
                      Text(codebuddy.model ?? "default")
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundColor(.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    }
                    Text(PrivacyRedactor.redactPath(codebuddy.cliPath ?? "codebuddy CLI", enabled: vm.privacyMode))
                      .font(.system(size: 10, design: .monospaced))
                      .foregroundColor(.secondary)
                      .lineLimit(1)
                      .truncationMode(.middle)
                  }

                  Spacer()

                  targetActionButton(target: "codebuddy", actionId: "正在检测 CodeBuddy…")
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
              }

              if hasCursor, let cursor = cursor {
                if hasCodex || hasClaude || hasCodeBuddy { Divider().padding(.leading, 44) }
                HStack(spacing: 10) {
                  ToolGlyph.iconView(for: "cursor", size: 15)
                    .frame(width: 20)

                  VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                      Text("Cursor CLI")
                        .font(.system(size: 12.5, weight: .medium))
                      Text(cursor.model ?? "auto")
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundColor(.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    }
                    Text(PrivacyRedactor.redactPath(cursor.cliPath ?? "cursor-agent CLI", enabled: vm.privacyMode))
                      .font(.system(size: 10, design: .monospaced))
                      .foregroundColor(.secondary)
                      .lineLimit(1)
                      .truncationMode(.middle)
                  }

                  Spacer()

                  targetActionButton(target: "cursor", actionId: "正在检测 Cursor CLI…")
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
              }

              ForEach(Array(endpoints.enumerated()), id: \.element.id) { idx, ep in
                if hasCodex || hasClaude || hasCodeBuddy || hasCursor || idx > 0 {
                  Divider().padding(.leading, 44)
                }
                HStack(spacing: 10) {
                  Image(systemName: "server.rack")
                    .font(.system(size: 13))
                    .foregroundColor(.secondary)
                    .frame(width: 20)

                  VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                      Text(ep.name)
                        .font(.system(size: 12.5, weight: .medium))
                      Text(ep.model)
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundColor(.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    }
                    Text("\(protocolBadge(ep.protocolType)) · \(PrivacyRedactor.redactText(ep.baseUrl, enabled: vm.privacyMode))")
                      .font(.system(size: 10, design: .monospaced))
                      .foregroundColor(.secondary)
                      .lineLimit(1)
                      .truncationMode(.middle)
                  }

                  Spacer()

                  targetActionButton(target: ep.id, actionId: "正在检测 \(ep.name)…", prominent: true)

                  Menu {
                    Button("删除此端点", role: .destructive) {
                      pendingDeleteEndpoint = ep
                    }
                  } label: {
                    Image(systemName: "ellipsis.circle")
                      .font(.system(size: 14))
                      .foregroundColor(.secondary)
                  }
                  .menuStyle(.borderlessButton)
                  .fixedSize()
                  .disabled(vm.fingerprintRunningAction != nil)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
              }
            } else {
              Divider()
              HStack(spacing: 10) {
                Image(systemName: "plus.circle")
                  .font(.system(size: 14))
                  .foregroundColor(.secondary)
                Text("暂无可自动测试的 API 端点，请点击右上角「添加 API」配置中转站或模型接口")
                  .font(.system(size: 11.5))
                  .foregroundColor(.secondary)
                Spacer()
              }
              .padding(14)
            }

            Divider()
            Text("Antigravity 及未安装 CLI 的桌面客户端暂不支持自动发包；中转站或自定义模型请点击右上角「添加 API」。")
              .font(.system(size: 10.5))
              .foregroundColor(.secondary)
              .padding(.horizontal, 14)
              .padding(.vertical, 8)
          }
        }

        // 2. Recent Check History Card
        let runs = vm.fingerprintOverview?.runs ?? []
        if !runs.isEmpty {
          SettingsGroupCard {
            VStack(alignment: .leading, spacing: 8) {
              HStack {
                Text("最近检测记录")
                  .font(.system(size: 13, weight: .semibold))
                Spacer()
                if runs.count > 5 {
                  Button(showAllRuns ? "收起" : "查看全部 (\(runs.count))") {
                    showAllRuns.toggle()
                  }
                  .buttonStyle(.plain)
                  .font(.system(size: 11))
                  .foregroundColor(WickPalette.accent)
                }
              }

              Divider()

              let visibleRuns = showAllRuns ? Array(runs.prefix(20)) : Array(runs.prefix(5))
              ForEach(Array(visibleRuns.enumerated()), id: \.element.id) { idx, run in
                if idx > 0 { Divider() }
                let isExpanded = expandedRunId == run.id
                VStack(alignment: .leading, spacing: 6) {
                  Button {
                    expandedRunId = isExpanded ? nil : run.id
                  } label: {
                    HStack(spacing: 8) {
                      Text(verdictLabel(run.verdict))
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundColor(.white)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(verdictColor(run.verdict))
                        .clipShape(RoundedRectangle(cornerRadius: 4, style: .continuous))

                      VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 6) {
                          Text(run.targetName)
                            .font(.system(size: 12, weight: .medium))
                            .foregroundColor(.primary)
                          if let req = run.requestedModel, !req.isEmpty {
                            Text(req)
                              .font(.system(size: 10, design: .monospaced))
                              .foregroundColor(.secondary)
                          }
                        }
                        Text(run.summary)
                          .font(.system(size: 11))
                          .foregroundColor(.secondary)
                          .lineLimit(isExpanded ? 4 : 1)
                      }

                      Spacer()

                      if let score = run.score {
                        Text("\(score)%")
                          .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                          .foregroundColor(verdictColor(run.verdict))
                      }
                      Text(formatTimestamp(run.createdAtMs))
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundColor(.secondary)
                      Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                        .font(.system(size: 10))
                        .foregroundColor(.secondary)
                    }
                    .contentShape(Rectangle())
                  }
                  .buttonStyle(.plain)

                  if isExpanded, let d = run.details {
                    VStack(alignment: .leading, spacing: 8) {
                      if let pred = d.predictionName ?? d.prediction {
                        HStack(spacing: 8) {
                          Text("指纹预测：\(pred)")
                            .font(.system(size: 11, weight: .medium))
                          if let fam = d.familyPredictionName ?? d.familyPrediction, !fam.isEmpty {
                            Text("(\(fam))")
                              .font(.system(size: 10.5))
                              .foregroundColor(.secondary)
                          }
                          Spacer()
                          if let avgMs = d.avgLatencyMs {
                            Text("均延 \(avgMs)ms")
                              .font(.system(size: 10, design: .monospaced))
                              .foregroundColor(.secondary)
                          }
                        }
                      }

                      if let rm = run.responseModel, !rm.isEmpty {
                        Text("接口返回模型：\(rm)")
                          .font(.system(size: 10.5, design: .monospaced))
                          .foregroundColor(.secondary)
                      }

                      if let candidates = d.candidates, !candidates.isEmpty {
                        VStack(alignment: .leading, spacing: 4) {
                          Text("Top 候选排名")
                            .font(.system(size: 10.5, weight: .medium))
                            .foregroundColor(.secondary)
                          ForEach(Array(candidates.prefix(5).enumerated()), id: \.element.id) { cIdx, cand in
                            HStack(spacing: 8) {
                              Text("\(cIdx + 1).")
                                .font(.system(size: 10, design: .monospaced))
                                .foregroundColor(.secondary)
                                .frame(width: 16, alignment: .trailing)
                              Text(cand.displayName)
                                .font(.system(size: 11, design: .monospaced))
                                .lineLimit(1)
                              Spacer()
                              if let p = cand.probability {
                                GeometryReader { geo in
                                  ZStack(alignment: .leading) {
                                    RoundedRectangle(cornerRadius: 2)
                                      .fill(Color.primary.opacity(0.08))
                                    RoundedRectangle(cornerRadius: 2)
                                      .fill(cIdx == 0 ? verdictColor(run.verdict) : Color.secondary.opacity(0.5))
                                      .frame(width: max(2, geo.size.width * min(1, max(0, p))))
                                  }
                                }
                                .frame(width: 68, height: 6)
                                Text("\(Int((p * 100).rounded()))%")
                                  .font(.system(size: 10.5, design: .monospaced))
                                  .foregroundColor(.secondary)
                                  .frame(width: 34, alignment: .trailing)
                              }
                            }
                          }
                        }
                      }

                      if let rounds = d.rounds, !rounds.isEmpty {
                        VStack(alignment: .leading, spacing: 3) {
                          Text("3 次测试明细")
                            .font(.system(size: 10.5, weight: .medium))
                            .foregroundColor(.secondary)
                          ForEach(rounds) { rd in
                            HStack(spacing: 6) {
                              Image(systemName: rd.ok ? "checkmark.circle.fill" : "xmark.circle.fill")
                                .font(.system(size: 10))
                                .foregroundColor(rd.ok ? WickPalette.paceGreen : WickPalette.critical)
                              Text("第 \(rd.index) 次")
                                .font(.system(size: 10.5, weight: .medium))
                              if rd.ok {
                                Text("提取 \(rd.parsedCount)/\(rd.expectedCount) 个整数")
                                  .font(.system(size: 10.5, design: .monospaced))
                                  .foregroundColor(.secondary)
                                if let ms = rd.latencyMs {
                                  Text(String(format: "· %.1fs", Double(ms) / 1000.0))
                                    .font(.system(size: 10.5, design: .monospaced))
                                    .foregroundColor(.secondary)
                                }
                              } else {
                                Text(rd.error ?? "请求失败")
                                  .font(.system(size: 10.5))
                                  .foregroundColor(.red)
                                  .lineLimit(1)
                              }
                              Spacer()
                            }
                          }
                        }
                      }
                    }
                    .padding(10)
                    .background(Color.primary.opacity(0.03))
                    .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                  }
                }
                .padding(.vertical, 2)
              }
            }
            .padding(14)
          }
        }
      }
      .padding(.bottom, 10)
    }
    .onAppear {
      vm.fetchFingerprintOverview(silent: vm.fingerprintOverview != nil)
    }
    .onChange(of: vm.fingerprintLastCompletedRunId) { newId in
      if let newId = newId {
        expandedRunId = newId
      }
    }
    // Add Custom API Sheet
    .sheet(isPresented: $showAddEndpointSheet) {
      VStack(alignment: .leading, spacing: 12) {
        Text("添加自定义 API / 中转站")
          .font(.headline)
        Text("API Key 仅保存在本机 config.json 中，点击检测时直接由本机向接口发 3 次测试。")
          .font(.system(size: 11.5))
          .foregroundColor(.secondary)

        VStack(alignment: .leading, spacing: 8) {
          HStack {
            Text("名称").font(.system(size: 12)).frame(width: 68, alignment: .leading)
            TextField("例如：中转站 Opus / 官方直连", text: $epName).textFieldStyle(.roundedBorder)
          }
          HStack {
            Text("接口类型").font(.system(size: 12)).frame(width: 68, alignment: .leading)
            Picker("", selection: $epProtocol) {
              Text("OpenAI Chat").tag("openai")
              Text("Responses").tag("responses")
              Text("Anthropic").tag("anthropic")
              Text("Gemini").tag("gemini")
            }
            .pickerStyle(.segmented)
            .labelsHidden()
          }
          HStack {
            Text("Base URL").font(.system(size: 12)).frame(width: 68, alignment: .leading)
            TextField("https://api.example.com/v1", text: $epBaseUrl)
              .textFieldStyle(.roundedBorder)
              .font(.system(size: 11.5, design: .monospaced))
          }
          HStack {
            Text("模型名").font(.system(size: 12)).frame(width: 68, alignment: .leading)
            TextField("claude-opus-4-6 / gpt-5.4", text: $epModel)
              .textFieldStyle(.roundedBorder)
              .font(.system(size: 11.5, design: .monospaced))
          }
          HStack {
            Text("API Key").font(.system(size: 12)).frame(width: 68, alignment: .leading)
            SecureField("sk-...", text: $epApiKey)
              .textFieldStyle(.roundedBorder)
              .font(.system(size: 11.5, design: .monospaced))
          }
        }

        HStack {
          Spacer()
          Button("取消") { showAddEndpointSheet = false }
          Button("保存") {
            let n = epName.trimmingCharacters(in: .whitespacesAndNewlines)
            let b = epBaseUrl.trimmingCharacters(in: .whitespacesAndNewlines)
            let m = epModel.trimmingCharacters(in: .whitespacesAndNewlines)
            let k = epApiKey.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !b.isEmpty, !m.isEmpty, !k.isEmpty else { return }
            showAddEndpointSheet = false
            vm.saveFingerprintEndpoint(name: n.isEmpty ? m : n, protocolType: epProtocol, baseUrl: b, model: m, apiKey: k)
          }
          .buttonStyle(.borderedProminent)
          .disabled(
            epBaseUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
            epModel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
            epApiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
          )
        }
      }
      .padding(18)
      .frame(width: 480)
    }
    .alert("确认删除检测端点？", isPresented: Binding(
      get: { pendingDeleteEndpoint != nil },
      set: { if !$0 { pendingDeleteEndpoint = nil } }
    )) {
      Button("取消", role: .cancel) { pendingDeleteEndpoint = nil }
      Button("删除", role: .destructive) {
        if let ep = pendingDeleteEndpoint {
          pendingDeleteEndpoint = nil
          vm.deleteFingerprintEndpoint(id: ep.id)
        }
      }
    } message: {
      Text("将移除自定义端点「\(pendingDeleteEndpoint?.name ?? "")」及其 API 配置。")
    }
  }
}
