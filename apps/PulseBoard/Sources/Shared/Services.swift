import Foundation

private let session: URLSession = {
    let cfg = URLSessionConfiguration.default
    cfg.timeoutIntervalForRequest = 8
    cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
    return URLSession(configuration: cfg)
}()

private func number(_ v: Any?) -> Double? {
    if let n = v as? NSNumber { return n.doubleValue }
    if let s = v as? String { return Double(s) }
    return nil
}

/// Gamma encodes some arrays as JSON strings (`"[\"Up\", \"Down\"]"`).
private func stringArray(_ v: Any?) -> [String] {
    if let a = v as? [String] { return a }
    if let s = v as? String, let d = s.data(using: .utf8),
       let a = try? JSONSerialization.jsonObject(with: d) as? [String] { return a }
    return []
}

enum PolymarketAPI {
    static func fetchWindow(_ key: CardKey, start: Int) async throws -> MarketWindow? {
        let slug = "\(key.asset.slugPrefix)-updown-\(key.length.label)-\(start)"
        var comps = URLComponents(string: "https://gamma-api.polymarket.com/events")!
        comps.queryItems = [URLQueryItem(name: "slug", value: slug)]
        let (data, _) = try await session.data(from: comps.url!)
        guard let events = try JSONSerialization.jsonObject(with: data) as? [[String: Any]],
              let event = events.first,
              let market = (event["markets"] as? [[String: Any]])?.first else { return nil }

        let tokens = stringArray(market["clobTokenIds"])
        guard tokens.count == 2 else { return nil }
        let outcomes = stringArray(market["outcomes"])
        let upIdx = outcomes.firstIndex { $0.lowercased() == "up" } ?? 0

        return MarketWindow(
            slug: slug,
            title: event["title"] as? String ?? slug,
            startSec: start,
            length: key.length,
            upToken: tokens[upIdx],
            downToken: tokens[1 - upIdx],
            volume: number(market["volume"]) ?? 0
        )
    }

    static func fetchBooks(_ tokens: [String]) async throws -> [String: Book] {
        var req = URLRequest(url: URL(string: "https://clob.polymarket.com/books")!)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: tokens.map { ["token_id": $0] })
        let (data, resp) = try await session.data(for: req)
        guard (resp as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }

        let raw = try JSONSerialization.jsonObject(with: data) as? [[String: Any]] ?? []
        var out: [String: Book] = [:]
        for b in raw {
            guard let id = b["asset_id"] as? String else { continue }
            out[id] = Book(
                bids: levels(b["bids"]).sorted { $0.price > $1.price },
                asks: levels(b["asks"]).sorted { $0.price < $1.price },
                lastTrade: number(b["last_trade_price"])
            )
        }
        return out
    }

    private static func levels(_ v: Any?) -> [Level] {
        (v as? [[String: Any]] ?? []).compactMap { l in
            guard let p = number(l["price"]), let s = number(l["size"]) else { return nil }
            return Level(price: p, size: s)
        }
    }
}

struct Candle {
    let t: Int
    let open: Double
    let close: Double
}

enum CoinbaseAPI {
    private static let iso = ISO8601DateFormatter()

    static func candles(_ asset: Asset, granularity: Int, start: Int, end: Int) async throws -> [Candle] {
        let s = iso.string(from: Date(timeIntervalSince1970: TimeInterval(start)))
        let e = iso.string(from: Date(timeIntervalSince1970: TimeInterval(end)))
        var comps = URLComponents(string: "https://api.exchange.coinbase.com/products/\(asset.productId)/candles")!
        comps.queryItems = [
            URLQueryItem(name: "granularity", value: String(granularity)),
            URLQueryItem(name: "start", value: s),
            URLQueryItem(name: "end", value: e),
        ]
        let (data, _) = try await session.data(from: comps.url!)
        // Rows are [time, low, high, open, close, volume], newest first.
        let rows = try JSONSerialization.jsonObject(with: data) as? [[NSNumber]] ?? []
        return rows.compactMap { r in
            guard r.count >= 5 else { return nil }
            return Candle(t: r[0].intValue, open: r[3].doubleValue, close: r[4].doubleValue)
        }
    }
}

@MainActor
final class CoinbaseFeed {
    var onTick: ((Asset, Double) -> Void)?
    var onStatus: ((Bool) -> Void)?

    private var task: URLSessionWebSocketTask?
    private var generation = 0

    func connect() {
        generation += 1
        let gen = generation
        task?.cancel(with: .goingAway, reason: nil)

        let t = URLSession.shared.webSocketTask(with: URL(string: "wss://ws-feed.exchange.coinbase.com")!)
        task = t
        t.resume()

        let sub: [String: Any] = [
            "type": "subscribe",
            "product_ids": Asset.allCases.map(\.productId),
            "channels": ["ticker"],
        ]
        if let data = try? JSONSerialization.data(withJSONObject: sub) {
            t.send(.string(String(decoding: data, as: UTF8.self))) { _ in }
        }
        Task { await receive(t, gen: gen) }
    }

    private func receive(_ t: URLSessionWebSocketTask, gen: Int) async {
        while gen == generation {
            do {
                let msg = try await t.receive()
                guard case .string(let text) = msg,
                      let d = text.data(using: .utf8),
                      let obj = try? JSONSerialization.jsonObject(with: d) as? [String: Any],
                      obj["type"] as? String == "ticker",
                      let pid = obj["product_id"] as? String,
                      let price = number(obj["price"]),
                      let asset = Asset.allCases.first(where: { $0.productId == pid }) else { continue }
                onStatus?(true)
                onTick?(asset, price)
            } catch {
                onStatus?(false)
                try? await Task.sleep(nanoseconds: 2_000_000_000)
                if gen == generation { connect() }
                return
            }
        }
    }
}
