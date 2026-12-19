import Foundation

/// Mirrors `BotBridge.buildSnapshot()` in src/services/bridge/BotBridge.ts.
struct BotSnapshot: Decodable {
    let ts: Double
    let dryRun: Bool
    let paperBalance: Double?
    let wallet: WalletInfo
    let risk: RiskInfo
    let combined: StatsInfo?
    let strategies: [StrategyInfo]
    let positions: [PositionInfo]
    let orders: [OrderInfo]
    let settings: [String: Double]
    let manualTradeMaxUsd: Double?

    var balance: Double? { dryRun ? paperBalance : wallet.balance }
    var armedCount: Int { strategies.filter(\.enabled).count }
    var openExposure: Double { positions.reduce(0) { $0 + $1.costBasis } }
    var unrealizedPnl: Double { positions.reduce(0) { $0 + ($1.pnlUsd ?? 0) } }
    var reserved: Double { orders.reduce(0) { $0 + $1.costBasis } }
}

struct WalletInfo: Decodable {
    let connected: Bool
    let address: String?
    let balance: Double?
    let buyingPower: Double?
}

struct RiskInfo: Decodable {
    let emergencyStopped: Bool
    let emergencyReason: String?
    let consecutiveFailures: Double
    let tradesLastHour: Double
    let pnlLast24h: Double
    let pnlLast7d: Double
    let dailyLossLimit: Double
    let weeklyLossLimit: Double
    let maxTradesPerHour: Double
    let consecutiveFailureLimit: Double
}

struct StatsInfo: Decodable {
    let totalTrades: Double?
    let winningTrades: Double?
    let losingTrades: Double?
    let totalPnl: Double?
    /// Fraction 0…1.
    let winRate: Double?
}

struct StrategyInfo: Decodable, Identifiable {
    let id: String
    let name: String
    let enabled: Bool
    let status: String
    let stats: StatsInfo
    let sizeKey: String?
    let size: Double?
}

struct PositionInfo: Decodable, Identifiable {
    let id: String
    let marketSlug: String
    let outcome: String
    let question: String
    let strategy: String?
    let entryPrice: Double
    let currentPrice: Double?
    let size: Double
    let costBasis: Double
    let pnlUsd: Double?
    /// Fraction: -1 = -100%.
    let pnlPercent: Double?
    let entryTime: Double
    let stopLossPercent: Double?
    let takeProfitPercent: Double?
    let isStale: Bool?
    let sellFailed: Bool?
}

struct OrderInfo: Decodable, Identifiable {
    let orderId: String
    let marketSlug: String
    let outcome: String
    let question: String
    let side: String
    let price: Double
    let size: Double
    let costBasis: Double
    let strategy: String?
    let placedAt: Double
    let expiresAt: Double
    let status: String

    var id: String { orderId }
}

struct ActivityInfo: Decodable, Identifiable, Equatable {
    let id: String
    let ts: Double
    let type: String
    let message: String

    var date: Date { Date(timeIntervalSince1970: ts / 1000) }
    var isTrade: Bool { type == "trade" || type == "sell" }
}
