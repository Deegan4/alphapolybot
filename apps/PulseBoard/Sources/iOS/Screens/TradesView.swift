import SwiftUI

struct TradesView: View {
    enum Pane: String, CaseIterable { case positions = "POSITIONS", orders = "ORDERS", history = "HISTORY" }

    @Environment(BridgeClient.self) private var bridge
    @State private var pane: Pane = .positions
    @State private var confirmCloseAll = false
    @State private var confirmCancelAll = false
    @Namespace private var ns

    var body: some View {
        Screen(eyebrow: "EXECUTION", title: "Trades") {
            picker

            switch pane {
            case .positions: positions
            case .orders: orders
            case .history: history
            }
        }
        .confirmationDialog("Market-sell every open position?", isPresented: $confirmCloseAll, titleVisibility: .visible) {
            Button("Close all positions", role: .destructive) {
                Task { await bridge.send("position.closeAll", key: "closeAll", success: "Closing all positions") }
            }
        }
        .confirmationDialog("Cancel every resting order?", isPresented: $confirmCancelAll, titleVisibility: .visible) {
            Button("Cancel all orders", role: .destructive) {
                Task { await bridge.send("order.cancelAll", key: "cancelAll", success: "Orders cancelled") }
            }
        }
    }

    private var picker: some View {
        HStack(spacing: 0) {
            ForEach(Pane.allCases, id: \.self) { p in
                Button {
                    withAnimation(.snappy) { pane = p }
                } label: {
                    HStack(spacing: 5) {
                        Text(p.rawValue).font(.tag(10, .heavy)).tracking(1)
                        if let n = count(p) {
                            Text("\(n)").font(.tag(9, .heavy))
                                .padding(.horizontal, 5).padding(.vertical, 1)
                                .background((pane == p ? Color.black : Neon.cyan).opacity(0.25), in: Capsule())
                        }
                    }
                    .foregroundStyle(pane == p ? .black : Neon.dim)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 10)
                    .background {
                        if pane == p {
                            Capsule().fill(Neon.brand).matchedGeometryEffect(id: "pane", in: ns).neonGlow(Neon.cyan, radius: 8)
                        }
                    }
                }
                .buttonStyle(.plain)
            }
        }
        .padding(4)
        .background(Color.white.opacity(0.05), in: Capsule())
        .overlay(Capsule().strokeBorder(Neon.line))
        .sensoryFeedback(.selection, trigger: pane)
    }

    private func count(_ p: Pane) -> Int? {
        guard let s = bridge.snapshot else { return nil }
        switch p {
        case .positions: return s.positions.count
        case .orders: return s.orders.count
        case .history: return nil
        }
    }

    @ViewBuilder private var positions: some View {
        if let s = bridge.snapshot, bridge.link == .live {
            if s.positions.isEmpty {
                EmptyState(icon: "tray", title: "No open positions", detail: "Fills from any strategy show up here live.")
            } else {
                HStack {
                    Stat(label: "OPEN P&L", value: Money.signed(s.unrealizedPnl), color: Neon.money(s.unrealizedPnl), size: 22)
                    Spacer()
                    NeonButton(title: "CLOSE ALL", icon: "xmark", color: Neon.red, busy: bridge.busy.contains("closeAll")) {
                        confirmCloseAll = true
                    }
                    .frame(width: 140)
                }
                .glass(tint: Neon.money(s.unrealizedPnl))
                ForEach(s.positions) { PositionCard(position: $0) }
            }
        } else {
            OfflinePanel()
        }
    }

    @ViewBuilder private var orders: some View {
        if let s = bridge.snapshot, bridge.link == .live {
            if s.orders.isEmpty {
                EmptyState(icon: "clock.badge.checkmark", title: "No resting orders", detail: "Maker GTC/GTD orders waiting to fill appear here.")
            } else {
                HStack {
                    Stat(label: "RESERVED", value: Money.plain(s.reserved), size: 22)
                    Spacer()
                    NeonButton(title: "CANCEL ALL", icon: "xmark", color: Neon.red, busy: bridge.busy.contains("cancelAll")) {
                        confirmCancelAll = true
                    }
                    .frame(width: 150)
                }
                .glass(tint: Neon.violet)
                TimelineView(.periodic(from: .now, by: 1)) { ctx in
                    VStack(spacing: 14) {
                        ForEach(s.orders) { OrderCard(order: $0, now: ctx.date) }
                    }
                }
            }
        } else {
            OfflinePanel()
        }
    }

    @ViewBuilder private var history: some View {
        let trades = bridge.activity.filter(\.isTrade)
        if trades.isEmpty {
            EmptyState(icon: "list.bullet.rectangle", title: "No trades yet", detail: "Buys and sells from the bot stream in here.")
        } else {
            LiveFeed(items: Array(trades.prefix(60)))
        }
    }
}

private func outcomeLabel(_ outcome: String, slug: String) -> String {
    guard slug.contains("updown") || slug.contains("up-or-down") else { return outcome.uppercased() }
    return outcome == "yes" ? "UP" : "DOWN"
}

private struct PositionCard: View {
    @Environment(BridgeClient.self) private var bridge
    let position: PositionInfo
    @State private var confirm = false

    var body: some View {
        let pnl = position.pnlUsd ?? 0
        let color = Neon.money(pnl)
        let side = outcomeLabel(position.outcome, slug: position.marketSlug)
        VStack(alignment: .leading, spacing: 14) {
            HStack(alignment: .top) {
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 6) {
                        Chip(text: side, color: side == "DOWN" || side == "NO" ? Neon.red : Neon.green, filled: true)
                        if let st = position.strategy { Chip(text: st.uppercased(), color: Neon.violet) }
                        if position.sellFailed == true { Chip(text: "SELL FAILED", color: Neon.red) }
                        if position.isStale == true { Chip(text: "STALE", color: Neon.amber) }
                    }
                    Text(position.question).font(.ui(15, .bold)).lineLimit(2)
                }
                Spacer()
                VStack(alignment: .trailing, spacing: 2) {
                    Text(Money.signed(pnl)).font(.display(22, .black)).foregroundStyle(color).neonGlow(color, radius: 8)
                    Text(Money.pct(position.pnlPercent, signed: true)).font(.display(13, .bold)).foregroundStyle(color)
                }
            }

            HStack(spacing: 0) {
                Stat(label: "ENTRY", value: Money.cents(position.entryPrice), size: 15)
                Spacer()
                Stat(label: "NOW", value: Money.cents(position.currentPrice), color: color, size: 15)
                Spacer()
                Stat(label: "SHARES", value: String(format: "%.1f", position.size), size: 15)
                Spacer()
                Stat(label: "COST", value: Money.plain(position.costBasis), size: 15)
            }

            if let sl = position.stopLossPercent, let tp = position.takeProfitPercent {
                StopTargetBar(entry: position.entryPrice, current: position.currentPrice ?? position.entryPrice, sl: sl, tp: tp)
            }

            NeonButton(title: "CLOSE POSITION", icon: "arrow.uturn.left", color: Neon.red, busy: bridge.busy.contains(position.id)) {
                confirm = true
            }
        }
        .glass(tint: color == Neon.dim ? Neon.cyan : color)
        .confirmationDialog("Market-sell this position?", isPresented: $confirm, titleVisibility: .visible) {
            Button("Close \(side) · \(Money.plain(position.costBasis))", role: .destructive) {
                Task { await bridge.send("position.close", ["id": position.id], key: position.id, success: "Close order sent") }
            }
        } message: {
            Text(position.question)
        }
    }
}

private struct StopTargetBar: View {
    let entry: Double
    let current: Double
    let sl: Double
    let tp: Double

    var body: some View {
        let lo = entry * (1 - sl)
        let hi = min(1, entry * (1 + tp))
        let f = hi > lo ? min(max((current - lo) / (hi - lo), 0), 1) : 0.5
        let entryF = hi > lo ? (entry - lo) / (hi - lo) : 0.5
        VStack(spacing: 5) {
            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Capsule().fill(LinearGradient(colors: [Neon.red.opacity(0.5), Color.white.opacity(0.08), Neon.green.opacity(0.5)],
                                                  startPoint: .leading, endPoint: .trailing))
                        .frame(height: 4)
                    Rectangle().fill(Neon.faint).frame(width: 1.5, height: 12).offset(x: geo.size.width * entryF)
                    Circle().fill(.white).frame(width: 12, height: 12)
                        .neonGlow(.white, radius: 6)
                        .offset(x: geo.size.width * f - 6)
                        .animation(.snappy, value: f)
                }
                .frame(maxHeight: .infinity)
            }
            .frame(height: 14)
            HStack {
                Text("SL \(Money.cents(lo))").foregroundStyle(Neon.red)
                Spacer()
                Text("TP \(Money.cents(hi))").foregroundStyle(Neon.green)
            }
            .font(.tag(9, .bold))
        }
    }
}

private struct OrderCard: View {
    @Environment(BridgeClient.self) private var bridge
    let order: OrderInfo
    let now: Date

    var body: some View {
        let side = outcomeLabel(order.outcome, slug: order.marketSlug)
        let remaining = max(0, order.expiresAt / 1000 - now.timeIntervalSince1970)
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 6) {
                Chip(text: order.side, color: order.side == "BUY" ? Neon.green : Neon.cyan, filled: true)
                Chip(text: side, color: side == "DOWN" || side == "NO" ? Neon.red : Neon.green)
                if let st = order.strategy { Chip(text: st.uppercased(), color: Neon.violet) }
                Spacer()
                Text(remaining > 0 ? String(format: "%d:%02d", Int(remaining) / 60, Int(remaining) % 60) : "expiring")
                    .font(.display(14, .bold))
                    .foregroundStyle(remaining < 20 ? Neon.red : Neon.amber)
            }
            Text(order.question).font(.ui(15, .bold)).lineLimit(2)
            HStack(spacing: 0) {
                Stat(label: "LIMIT", value: Money.cents(order.price), size: 15)
                Spacer()
                Stat(label: "SHARES", value: String(format: "%.1f", order.size), size: 15)
                Spacer()
                Stat(label: "COST", value: Money.plain(order.costBasis), size: 15)
                Spacer()
                Button {
                    Task { await bridge.send("order.cancel", ["orderId": order.orderId], key: order.orderId, success: "Order cancelled") }
                } label: {
                    Group {
                        if bridge.busy.contains(order.orderId) {
                            ProgressView().controlSize(.small).tint(Neon.red)
                        } else {
                            Image(systemName: "xmark").font(.system(size: 14, weight: .heavy))
                        }
                    }
                    .frame(width: 44, height: 44)
                    .foregroundStyle(Neon.red)
                    .background(Neon.red.opacity(0.14), in: Circle())
                    .overlay(Circle().strokeBorder(Neon.red.opacity(0.45)))
                }
                .buttonStyle(PressScale())
            }
        }
        .glass(tint: Neon.violet)
    }
}
