import Foundation

public struct ReceiptTotals: Decodable {
  public let turnCount: Int
  public let callCount: Int
  public let totalInputTokens: Int
  public let uncachedInputTokens: Int
  public let cacheReadTokens: Int
  public let cacheWriteTokens: Int
  public let outputTokens: Int
  public let thinkingTokens: Int
  public let totalTokens: Int
  public let cacheRatePct: Double?
  public let avgTps: Double?
  public let estimatedCostUsd: Double?
  public let cacheSavingsUsd: Double?
  public let grossCostUsd: Double?
  public let pricedTurnCount: Int
  public let unpricedTurnCount: Int
}

public struct ReceiptItemRow: Decodable, Identifiable {
  public let id: String
  public let label: String
  public let sublabel: String?
  public let tool: String?
  public let priced: Bool
  public let sharePct: Double
  public let turnCount: Int
  public let callCount: Int
  public let totalInputTokens: Int
  public let outputTokens: Int
  public let totalTokens: Int
  public let cacheRatePct: Double?
  public let avgTps: Double?
  public let estimatedCostUsd: Double?
  public let cacheSavingsUsd: Double?
  public let grossCostUsd: Double?
}

public struct ReceiptTopProject: Decodable {
  public let name: String
  public let path: String
  public let costUsd: Double?
  public let totalTokens: Int
}

public struct ReceiptTopModel: Decodable {
  public let model: String
  public let costUsd: Double?
  public let totalTokens: Int
}

public struct ReceiptHighlights: Decodable {
  public let firstTurnAtMs: Double?
  public let lastTurnAtMs: Double?
  public let peakHour: String?
  public let hourlyCounts: [Int]?
  public let topProject: ReceiptTopProject?
  public let topModel: ReceiptTopModel?
}

public struct ReceiptAvailableDate: Decodable, Identifiable {
  public var id: String { date }
  public let date: String
  public let turnCount: Int
  public let totalInputTokens: Int
  public let outputTokens: Int
  public let totalTokens: Int
  public let estimatedCostUsd: Double?
  public let cacheSavingsUsd: Double?
}

public struct ReceiptAgentModelRow: Decodable, Identifiable {
  public var id: String { model }
  public let model: String
  public let label: String
  public let priced: Bool
  public let turnCount: Int
  public let callCount: Int
  public let totalTokens: Int
  public let estimatedCostUsd: Double?
}

public struct ReceiptAgentGroup: Decodable, Identifiable {
  public var id: String { tool }
  public let tool: String
  public let label: String
  public let priced: Bool
  public let turnCount: Int
  public let callCount: Int
  public let totalTokens: Int
  public let estimatedCostUsd: Double?
  public let models: [ReceiptAgentModelRow]
}

public struct ReceiptDataResponse: Decodable {
  public let receiptNo: String
  public let scope: String
  public let date: String
  public let startDate: String
  public let weekdayLabel: String
  public let rangeLabel: String
  public let groupBy: String
  public let toolFilter: String
  public let generatedAtMs: Double
  public let activeTools: [String]
  public let streakDays: Int?
  public let vsDailyAvgRatio: Double?
  public let totals: ReceiptTotals
  public let items: [ReceiptItemRow]
  public let agentBreakdown: [ReceiptAgentGroup]?
  public let highlights: ReceiptHighlights?
  public let availableDates: [ReceiptAvailableDate]
  public let barcodeSeed: String
  public let punchlines: [String]
  public let roi: RoiEntrySnapshot?
}

public struct CodexConfigSummary: Decodable {
  public let configured: Bool
  public let authMode: String
  public let model: String
  public let modelProvider: String
  public let baseUrl: String
  public let wireApi: String
  public let hasAccessToken: Bool
  public let hasApiKey: Bool
}

public struct ClaudeApiConfigSummary: Decodable {
  public let configured: Bool
  public let authMode: String
  public let model: String?
  public let baseUrl: String?
  public let hasApiKey: Bool?
  public let cliPath: String?
}

public struct LocalCliTargetSummary: Decodable {
  public let configured: Bool
  public let authMode: String
  public let model: String?
  public let cliPath: String?
}

public struct LmfpdEngineSummary: Decodable {
  public let name: String
  public let url: String
  public let roundsPerCheck: Int
  public let bankCached: Bool
  public let bankBuiltAt: String?
  public let bankModelCount: Int?
}

public struct FingerprintEndpointItem: Decodable, Identifiable {
  public let id: String
  public let name: String
  public let protocolType: String
  public let baseUrl: String
  public let model: String
  public let hasApiKey: Bool
  public let apiKeyPreview: String
  public let createdAtMs: Double

  enum CodingKeys: String, CodingKey {
    case id, name, baseUrl, model, hasApiKey, apiKeyPreview, createdAtMs
    case protocolType = "protocol"
  }
}

public struct LmfpdCandidateItem: Decodable, Identifiable {
  public var id: String { model }
  public let model: String
  public let displayName: String
  public let family: String?
  public let familyName: String?
  public let score: Double?
  public let probability: Double?
}

public struct LmfpdRoundItem: Decodable, Identifiable {
  public var id: Int { index }
  public let index: Int
  public let ok: Bool
  public let parsedCount: Int
  public let expectedCount: Int
  public let latencyMs: Int?
  public let responseModel: String?
  public let error: String?
}

public struct FingerprintRunDetails: Decodable {
  public let prediction: String?
  public let predictionName: String?
  public let familyPrediction: String?
  public let familyPredictionName: String?
  public let probability: Double?
  public let decision: String?
  public let usedOutputs: Int?
  public let inReferenceBank: Bool?
  public let modelMismatch: Bool?
  public let avgLatencyMs: Int?
  public let bankBuiltAt: String?
  public let bankModelCount: Int?
  public let candidates: [LmfpdCandidateItem]?
  public let rounds: [LmfpdRoundItem]?
  public let error: String?
}

public struct FingerprintRunItem: Decodable, Identifiable {
  public let id: String
  public let createdAtMs: Double
  public let targetType: String
  public let targetName: String
  public let tool: String?
  public let requestedModel: String?
  public let responseModel: String?
  public let mode: String
  public let verdict: String
  public let score: Int?
  public let jsDistance: Double?
  public let summary: String
  public let details: FingerprintRunDetails?

  private enum CodingKeys: String, CodingKey {
    case id, createdAtMs, targetType, targetName, tool, requestedModel, responseModel
    case mode, verdict, score, jsDistance, summary, details
  }

  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let rawId = try c.decodeIfPresent(String.self, forKey: .id)?
      .trimmingCharacters(in: .whitespacesAndNewlines)
    self.id = (rawId?.isEmpty == false) ? rawId! : UUID().uuidString
    self.createdAtMs = try c.decodeIfPresent(Double.self, forKey: .createdAtMs) ?? 0
    self.targetType = try c.decode(String.self, forKey: .targetType)
    self.targetName = try c.decode(String.self, forKey: .targetName)
    self.tool = try c.decodeIfPresent(String.self, forKey: .tool)
    self.requestedModel = try c.decodeIfPresent(String.self, forKey: .requestedModel)
    self.responseModel = try c.decodeIfPresent(String.self, forKey: .responseModel)
    self.mode = try c.decode(String.self, forKey: .mode)
    self.verdict = try c.decode(String.self, forKey: .verdict)
    self.score = try c.decodeIfPresent(Int.self, forKey: .score)
    self.jsDistance = try c.decodeIfPresent(Double.self, forKey: .jsDistance)
    self.summary = try c.decode(String.self, forKey: .summary)
    self.details = try c.decodeIfPresent(FingerprintRunDetails.self, forKey: .details)
  }
}

public struct FingerprintOverviewResponse: Decodable {
  public let codex: CodexConfigSummary
  public let claude: ClaudeApiConfigSummary?
  public let codebuddy: LocalCliTargetSummary?
  public let cursor: LocalCliTargetSummary?
  public let endpoints: [FingerprintEndpointItem]
  public let runs: [FingerprintRunItem]
  public let incidents: [String: ProviderIncidentStatus]?
  public let engine: LmfpdEngineSummary?
}

public struct FingerprintRunResponse: Decodable {
  public let ok: Bool
  public let mode: String?
  public let error: String?
  public let run: FingerprintRunItem?
}
