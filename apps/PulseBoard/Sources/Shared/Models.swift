import Foundation

enum Asset: String, CaseIterable, Identifiable {
    case btc = "BTC", eth = "ETH", sol = "SOL", xrp = "XRP"

    var id: String { rawValue }
    var slugPrefix: String { rawValue.lowercased() }
    var productId: String { "\(rawValue)-USD" }
    var priceDecimals: Int { self == .xrp ? 4 : 2 }
    var glyph: String {
        switch self {
        case .btc: return "₿"
        case .eth: return "Ξ"
        case .sol: return "◎"
        case .xrp: return "✕"
        }
    }
}

enum WindowLength: Int, CaseIterable, Identifiable {
    case fiveMin = 300, fifteenMin = 900

    var id: Int { rawValue }
    var label: String { self == .fiveMin ? "5m" : "15m" }
    func start(_ epoch: Int) -> Int { epoch / rawValue * rawValue }
}

struct CardKey: Hashable, Identifiable {
    let asset: Asset
    let length: WindowLength
    var id: String { "\(asset.rawValue)-\(length.label)" }
}

struct MarketWindow {
    let slug: String
    let title: String
    let startSec: Int
    let length: WindowLength
    let upToken: String
    let downToken: String
    let volume: Double

    var start: Date { Date(timeIntervalSince1970: TimeInterval(startSec)) }
    var end: Date { Date(timeIntervalSince1970: TimeInterval(startSec + length.rawValue)) }
}

struct Level: Hashable {
    let price: Double
    let size: Double
}

struct Book {
    /// Best first: bids descending, asks ascending.
    let bids: [Level]
    let asks: [Level]
    let lastTrade: Double?

    var bestBid: Double? { bids.first?.price }
    var bestAsk: Double? { asks.first?.price }
    var spread: Double? {
        guard let b = bestBid, let a = bestAsk else { return nil }
        return a - b
    }
    /// Polymarket's displayed price: midpoint, or last trade when the spread is wider than 10¢.
    var displayPrice: Double? {
        // One-sided books near resolution: trust the live side over a stale last trade.
        guard let b = bestBid, let a = bestAsk else { return bestBid ?? bestAsk ?? lastTrade }
        if a - b > 0.10, let lt = lastTrade { return lt }
        return (a + b) / 2
    }
}

struct PricePoint: Identifiable {
    let t: Date
    let v: Double
    var id: Date { t }
}

struct CardSnapshot {
    let key: CardKey
    let window: MarketWindow?
    let up: Book?
    let down: Book?
    let spot: Double?
    let open: Double?
    let now: Date
    let modelUp: Double?

    var isStale: Bool { window.map { $0.end <= now } ?? true }
    var remaining: TimeInterval { window.map { max(0, $0.end.timeIntervalSince(now)) } ?? 0 }
    var progress: Double {
        guard window != nil else { return 0 }
        return 1 - remaining / Double(key.length.rawValue)
    }
    var upPrice: Double? { up?.displayPrice }
    var combinedAsk: Double? {
        guard let a = up?.bestAsk, let b = down?.bestAsk else { return nil }
        return a + b
    }
    var deltaPct: Double? {
        guard let s = spot, let o = open, o > 0 else { return nil }
        return (s - o) / o * 100
    }
    var edge: Double? {
        guard let m = modelUp, let p = upPrice else { return nil }
        return m - p
    }
}
