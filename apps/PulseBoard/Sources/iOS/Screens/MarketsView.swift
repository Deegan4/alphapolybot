import SwiftUI

struct MarketsView: View {
    @Environment(DashboardStore.self) private var store
    @State private var length: WindowLength = .fiveMin
    @State private var ticket: TicketRequest?
    @Namespace private var ns

    var body: some View {
        Screen(eyebrow: "UP / DOWN", title: "Markets") {
            HStack(spacing: 0) {
                ForEach(WindowLength.allCases) { l in
                    Button {
                        withAnimation(.snappy) { length = l }
                    } label: {
                        Text("\(l.label.uppercased()) WINDOWS")
                            .font(.tag(11, .heavy))
                            .tracking(1.5)
                            .foregroundStyle(length == l ? .black : Neon.dim)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 11)
                            .background {
                                if length == l {
                                    Capsule().fill(Neon.brand).matchedGeometryEffect(id: "len", in: ns).neonGlow(Neon.cyan, radius: 8)
                                }
                            }
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(4)
            .background(Color.white.opacity(0.05), in: Capsule())
            .overlay(Capsule().strokeBorder(Neon.line))
            .sensoryFeedback(.selection, trigger: length)

            ForEach(Asset.allCases) { a in
                let key = CardKey(asset: a, length: length)
                MarketTile(snap: store.snapshot(key), points: store.spotPoints(key)) { side in
                    ticket = TicketRequest(key: key, side: side)
                }
            }

            Text("Spot from Coinbase · books from Polymarket CLOB · settles on Chainlink")
                .font(.tag(9))
                .foregroundStyle(Neon.faint)
                .frame(maxWidth: .infinity)
        }
        .sheet(item: $ticket) { req in
            TradeTicket(request: req)
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
                .presentationBackground(Neon.bg)
                .presentationCornerRadius(32)
        }
    }
}

struct TicketRequest: Identifiable {
    let key: CardKey
    let side: Side
    var id: String { key.id + side.rawValue }

    enum Side: String { case up, down }
}

private struct MarketTile: View {
    let snap: CardSnapshot
    let points: [PricePoint]
    let onBuy: (TicketRequest.Side) -> Void

    private var asset: Asset { snap.key.asset }
    private var trend: Color { (snap.deltaPct ?? 0) >= 0 ? Neon.green : Neon.red }
    private var isArb: Bool { !snap.isStale && (snap.combinedAsk ?? 2) < 1 }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 12) {
                ZStack {
                    Circle().fill(Theme.assetColor(asset).opacity(0.18))
                    Text(asset.glyph).font(.system(size: 18, weight: .black)).foregroundStyle(Theme.assetColor(asset))
                }
                .frame(width: 40, height: 40)
                .neonGlow(Theme.assetColor(asset), radius: 6)

                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(asset.rawValue).font(.ui(18, .black))
                        if isArb { Chip(text: "ARB", color: Neon.green, filled: true) }
                    }
                    Text(windowLabel).font(.tag(10)).foregroundStyle(Neon.dim)
                }
                Spacer()
                CountdownRing(progress: snap.progress, remaining: snap.remaining, stale: snap.isStale)
            }

            HStack(alignment: .lastTextBaseline) {
                Text(Fmt.price(snap.spot, asset.priceDecimals))
                    .font(.display(30, .black))
                    .contentTransition(.numericText())
                    .animation(.snappy, value: snap.spot)
                    .lineLimit(1)
                    .minimumScaleFactor(0.6)
                if let d = snap.deltaPct {
                    Text(String(format: "%@%.3f%%", d >= 0 ? "▲ " : "▼ ", abs(d)))
                        .font(.display(13, .bold))
                        .foregroundStyle(trend)
                }
                Spacer()
                VStack(alignment: .trailing, spacing: 1) {
                    Text("TO BEAT").font(.tag(8)).foregroundStyle(Neon.faint)
                    Text(Fmt.price(snap.open, asset.priceDecimals)).font(.display(12, .semibold)).foregroundStyle(Neon.dim)
                }
            }

            SpotChart(points: points, open: snap.open, window: snap.window, color: trend)
                .frame(height: 70)

            HStack(spacing: 10) {
                buyButton(.up, price: snap.up?.bestAsk, prob: snap.upPrice, color: Neon.green)
                buyButton(.down, price: snap.down?.bestAsk, prob: snap.upPrice.map { 1 - $0 }, color: Neon.red)
            }

            HStack(spacing: 0) {
                Stat(label: "Σ ASK", value: snap.combinedAsk.map { String(format: "%.3f", $0) } ?? "—",
                     color: isArb ? Neon.green : ((snap.combinedAsk ?? 2) < 1.01 ? Neon.amber : .white), size: 13)
                Spacer()
                Stat(label: "MODEL UP", value: Fmt.pct(snap.modelUp), color: Neon.cyan, size: 13)
                Spacer()
                Stat(label: "EDGE", value: snap.edge.map { String(format: "%+.1f", $0 * 100) } ?? "—",
                     color: Neon.money(snap.edge), size: 13)
                Spacer()
                Stat(label: "VOL", value: snap.window.map { Fmt.compact($0.volume) } ?? "—", size: 13)
            }
        }
        .glass(tint: isArb ? Neon.green : Theme.assetColor(asset), glow: isArb)
        .opacity(snap.isStale ? 0.55 : 1)
    }

    private var windowLabel: String {
        guard let w = snap.window else { return "discovering…" }
        if snap.isStale { return "rolling to next window…" }
        return "\(Fmt.etTime.string(from: w.start))–\(Fmt.etTime.string(from: w.end)) ET"
    }

    private func buyButton(_ side: TicketRequest.Side, price: Double?, prob: Double?, color: Color) -> some View {
        Button { onBuy(side) } label: {
            VStack(spacing: 2) {
                Text("BUY \(side.rawValue.uppercased())").font(.tag(11, .heavy)).tracking(1.2)
                Text(Money.cents(price)).font(.display(20, .black))
                Text(Fmt.pct(prob)).font(.tag(9, .bold)).opacity(0.7)
            }
            .foregroundStyle(color)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 10)
            .background(color.opacity(0.12), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(color.opacity(0.5)))
        }
        .buttonStyle(PressScale())
        .disabled(snap.isStale || price == nil)
    }
}

struct TradeTicket: View {
    @Environment(BridgeClient.self) private var bridge
    @Environment(DashboardStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let request: TicketRequest

    @State private var amount: Double = 1
    @State private var limit: Double?
    @State private var sending = false

    private var color: Color { request.side == .up ? Neon.green : Neon.red }

    var body: some View {
        let snap = store.snapshot(request.key)
        let book = request.side == .up ? snap.up : snap.down
        let ask = book?.bestAsk
        let price = limit ?? ask ?? 0.5
        let shares = price > 0 ? amount / price : 0
        let profit = shares - amount
        let maxUsd = bridge.snapshot?.manualTradeMaxUsd ?? 25
        let dry = bridge.snapshot?.dryRun ?? true

        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                HStack {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("MANUAL ORDER").font(.tag(11, .heavy)).tracking(3).foregroundStyle(Neon.brand)
                        Text("Buy \(request.side.rawValue.capitalized)").font(.display(34, .black)).foregroundStyle(color).neonGlow(color, radius: 12)
                        Text(snap.window?.title ?? request.key.id).font(.ui(13, .medium)).foregroundStyle(Neon.dim)
                    }
                    Spacer()
                    CountdownRing(progress: snap.progress, remaining: snap.remaining, stale: snap.isStale)
                }

                HStack(spacing: 0) {
                    Stat(label: "BEST BID", value: Money.cents(book?.bestBid), size: 18)
                    Spacer()
                    Stat(label: "BEST ASK", value: Money.cents(ask), color: color, size: 18)
                    Spacer()
                    Stat(label: "SPOT Δ", value: snap.deltaPct.map { String(format: "%+.3f%%", $0) } ?? "—",
                         color: Neon.money(snap.deltaPct), size: 18)
                }
                .glass(tint: color)

                VStack(alignment: .leading, spacing: 14) {
                    SectionLabel(text: "SIZE", color: color)
                    Text(Money.plain(amount))
                        .font(.display(52, .black))
                        .contentTransition(.numericText(value: amount))
                        .frame(maxWidth: .infinity)
                    HStack(spacing: 8) {
                        ForEach([1.0, 2, 5, 10], id: \.self) { v in
                            Button {
                                withAnimation(.snappy) { amount = min(v, maxUsd) }
                            } label: {
                                Text("$\(Int(v))")
                                    .font(.ui(15, .heavy))
                                    .frame(maxWidth: .infinity)
                                    .padding(.vertical, 10)
                                    .foregroundStyle(amount == v ? .black : color)
                                    .background(amount == v ? AnyShapeStyle(color) : AnyShapeStyle(color.opacity(0.12)), in: Capsule())
                            }
                            .buttonStyle(PressScale())
                        }
                    }
                    NeonStepper(label: "FINE TUNE", value: amount, step: 0.5, range: 1...maxUsd, format: { Money.plain($0) }) {
                        amount = $0
                    }
                    Divider().overlay(Neon.line)
                    NeonStepper(label: "LIMIT PRICE", value: price, step: 0.01, range: 0.01...0.99, format: { Money.cents($0) }) {
                        limit = $0
                    }
                    if limit != nil {
                        Button("Reset to best ask") { limit = nil }
                            .font(.ui(12, .bold))
                            .foregroundStyle(Neon.cyan)
                    }
                }
                .glass(tint: color)

                HStack(spacing: 0) {
                    Stat(label: "SHARES", value: String(format: "%.2f", shares), size: 18)
                    Spacer()
                    Stat(label: "PAYOUT IF WIN", value: Money.plain(shares), color: Neon.green, size: 18)
                    Spacer()
                    Stat(label: "PROFIT", value: Money.signed(profit), color: Neon.money(profit), size: 18)
                }
                .glass()

                HStack(spacing: 8) {
                    Image(systemName: dry ? "testtube.2" : "exclamationmark.triangle.fill")
                    Text(dry ? "Paper mode — no real money moves." : "LIVE — this spends real USDC. 60s GTD limit order, risk manager still applies.")
                        .font(.ui(12, .semibold))
                }
                .foregroundStyle(dry ? Neon.amber : Neon.red)

                SlideToConfirm(title: "SLIDE TO BUY \(request.side.rawValue.uppercased())", color: color,
                               disabled: sending || !bridge.botOnline || snap.window == nil || snap.isStale) {
                    guard let slug = snap.window?.slug else { return }
                    sending = true
                    Task {
                        let ok = await bridge.send("trade.manual",
                                                   ["slug": slug, "side": request.side.rawValue,
                                                    "amount": amount, "limitPrice": (price * 100).rounded() / 100],
                                                   success: "Order sent · \(Money.plain(amount)) \(request.side.rawValue.uppercased())")
                        sending = false
                        if ok { dismiss() }
                    }
                }
                if !bridge.botOnline {
                    Text("Bot is offline — pair and open the bot tab to trade.")
                        .font(.ui(12, .medium))
                        .foregroundStyle(Neon.red)
                }
            }
            .padding(20)
            .padding(.top, 10)
        }
        .foregroundStyle(.white)
    }
}
