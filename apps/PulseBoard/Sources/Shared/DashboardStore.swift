import Foundation
import Observation

@MainActor
@Observable
final class DashboardStore {
    static let keys: [CardKey] = WindowLength.allCases.flatMap { l in
        Asset.allCases.map { CardKey(asset: $0, length: l) }
    }

    private(set) var windows: [CardKey: MarketWindow] = [:]
    private(set) var books: [String: Book] = [:]
    private(set) var opens: [CardKey: Double] = [:]
    private(set) var spot: [Asset: Double] = [:]
    private(set) var spotHistory: [Asset: [PricePoint]] = [:]
    private(set) var upHistory: [CardKey: [PricePoint]] = [:]
    private(set) var feedLive = false
    private(set) var clobLive = false
    private(set) var lastBookAt: Date?
    private(set) var now = Date()

    @ObservationIgnored private let feed = CoinbaseFeed()
    @ObservationIgnored private var windowAttempt: [CardKey: Date] = [:]
    @ObservationIgnored private var openAttempt: [CardKey: Date] = [:]
    @ObservationIgnored private var lastSpotSet: [Asset: Date] = [:]
    @ObservationIgnored private var lastSpotSample: [Asset: Date] = [:]
    @ObservationIgnored private var lastVolumeRefresh = Date.distantPast
    @ObservationIgnored private var booksInFlight = false
    @ObservationIgnored private var started = false

    func start() {
        guard !started else { return }
        started = true

        feed.onTick = { [weak self] asset, price in self?.ingest(asset, price) }
        feed.onStatus = { [weak self] ok in
            guard let self, self.feedLive != ok else { return }
            self.feedLive = ok
        }
        feed.connect()

        Task { await seedSpotHistory() }
        Task {
            while true {
                await tick()
                try? await Task.sleep(nanoseconds: 1_000_000_000)
            }
        }
    }

    /// iOS suspends sockets in the background; reopen the feed on return.
    func resume() {
        guard started else { return start() }
        feed.connect()
        Task { await tick() }
    }

    // MARK: - Derived

    func snapshot(_ key: CardKey) -> CardSnapshot {
        let w = windows[key]
        return CardSnapshot(
            key: key,
            window: w,
            up: w.flatMap { books[$0.upToken] },
            down: w.flatMap { books[$0.downToken] },
            spot: spot[key.asset],
            open: opens[key],
            now: now,
            modelUp: modelProbability(key)
        )
    }

    func spotPoints(_ key: CardKey) -> [PricePoint] {
        guard let start = windows[key]?.start else { return [] }
        let pts = spotHistory[key.asset] ?? []
        // Keep the last pre-window sample so the line starts at the window edge.
        if let firstIdx = pts.firstIndex(where: { $0.t >= start }) {
            return Array(pts[max(0, firstIdx - 1)...])
        }
        return pts.suffix(1)
    }

    /// Driftless lognormal: P(close > open) = Φ(ln(S/O) / (σ√τ)), σ from realized per-second variance.
    private func modelProbability(_ key: CardKey) -> Double? {
        guard let w = windows[key], let s = spot[key.asset], let o = opens[key] else { return nil }
        let tau = w.end.timeIntervalSince(now)
        guard tau > 0 else { return s >= o ? 1 : 0 }

        let pts = (spotHistory[key.asset] ?? []).suffix(600)
        guard pts.count > 20 else { return nil }
        var sum = 0.0, n = 0.0
        for (a, b) in zip(pts, pts.dropFirst()) {
            let dt = b.t.timeIntervalSince(a.t)
            guard dt > 0.2, a.v > 0 else { continue }
            let r = log(b.v / a.v)
            sum += r * r / dt
            n += 1
        }
        guard n > 10, sum > 0 else { return nil }
        let sigma = sqrt(sum / n)
        let z = log(s / o) / (sigma * sqrt(tau))
        return 0.5 * erfc(-z / 2.0.squareRoot())
    }

    // MARK: - Loop

    private func tick() async {
        now = Date()
        let epoch = Int(now.timeIntervalSince1970)

        for key in Self.keys {
            let start = key.length.start(epoch)
            if windows[key]?.startSec != start {
                if throttled(&windowAttempt, key, 3) { continue }
                Task { await loadWindow(key, start: start) }
            } else if opens[key] == nil, !throttled(&openAttempt, key, 4) {
                Task { await loadOpen(key, start: start) }
            }
        }

        if now.timeIntervalSince(lastVolumeRefresh) > 20 {
            lastVolumeRefresh = now
            for (key, w) in windows where w.end > now {
                Task { await loadWindow(key, start: w.startSec) }
            }
        }

        await refreshBooks()
        recordUpHistory()
    }

    private func throttled(_ table: inout [CardKey: Date], _ key: CardKey, _ seconds: TimeInterval) -> Bool {
        if let last = table[key], now.timeIntervalSince(last) < seconds { return true }
        table[key] = now
        return false
    }

    private func loadWindow(_ key: CardKey, start: Int) async {
        guard let w = try? await PolymarketAPI.fetchWindow(key, start: start) else { return }
        let current = key.length.start(Int(Date().timeIntervalSince1970))
        guard w.startSec == current else { return }
        if windows[key]?.startSec != w.startSec {
            opens[key] = nil
            upHistory[key] = []
        }
        windows[key] = w
        if opens[key] == nil { await loadOpen(key, start: start) }
    }

    private func loadOpen(_ key: CardKey, start: Int) async {
        let g = key.length.rawValue
        // Coinbase omits the in-progress candle when `end` is in the future.
        let end = min(start + g, Int(Date().timeIntervalSince1970))
        guard let candles = try? await CoinbaseAPI.candles(key.asset, granularity: g, start: start, end: end),
              let c = candles.first(where: { $0.t == start }),
              windows[key]?.startSec == start else { return }
        opens[key] = c.open
    }

    private func refreshBooks() async {
        let tokens = windows.values.filter { $0.end > now }.flatMap { [$0.upToken, $0.downToken] }
        guard !tokens.isEmpty, !booksInFlight else { return }
        booksInFlight = true
        defer { booksInFlight = false }
        do {
            let fresh = try await PolymarketAPI.fetchBooks(tokens)
            let live = Set(windows.values.flatMap { [$0.upToken, $0.downToken] })
            books = books.filter { live.contains($0.key) }.merging(fresh) { $1 }
            clobLive = true
            lastBookAt = Date()
        } catch {
            clobLive = false
        }
    }

    private func recordUpHistory() {
        for (key, w) in windows where w.end > now {
            guard let p = books[w.upToken]?.displayPrice else { continue }
            var pts = upHistory[key] ?? []
            pts.append(PricePoint(t: now, v: p))
            upHistory[key] = pts.filter { $0.t >= w.start }
        }
    }

    // MARK: - Spot

    private func ingest(_ asset: Asset, _ price: Double) {
        let t = Date()
        // ~5 Hz UI updates; 1 Hz history samples.
        if let last = lastSpotSet[asset], t.timeIntervalSince(last) < 0.2 { return }
        lastSpotSet[asset] = t
        spot[asset] = price

        if let last = lastSpotSample[asset], t.timeIntervalSince(last) < 1 { return }
        lastSpotSample[asset] = t
        var pts = spotHistory[asset] ?? []
        pts.append(PricePoint(t: t, v: price))
        let cutoff = t.addingTimeInterval(-20 * 60)
        if let first = pts.first, first.t < cutoff { pts.removeAll { $0.t < cutoff } }
        spotHistory[asset] = pts
    }

    private func seedSpotHistory() async {
        let end = Int(Date().timeIntervalSince1970)
        for asset in Asset.allCases {
            guard let candles = try? await CoinbaseAPI.candles(asset, granularity: 60, start: end - 20 * 60, end: end) else { continue }
            let seeded = candles
                .map { PricePoint(t: Date(timeIntervalSince1970: TimeInterval($0.t + 60)), v: $0.close) }
                .filter { $0.t.timeIntervalSince1970 <= Double(end) }
                .sorted { $0.t < $1.t }
            let live = spotHistory[asset] ?? []
            let cutoff = live.first?.t ?? .distantFuture
            spotHistory[asset] = seeded.filter { $0.t < cutoff } + live
            if spot[asset] == nil, let last = seeded.last { spot[asset] = last.v }
        }
    }
}
