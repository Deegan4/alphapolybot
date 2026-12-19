import SwiftUI

struct CockpitView: View {
    @Environment(BridgeClient.self) private var bridge
    @Binding var tab: AppTab

    var body: some View {
        Screen(eyebrow: "ALPHAPOLYBOT", title: "Cockpit") {
            if let s = bridge.snapshot, bridge.link == .live {
                PnLHero(s: s)
                ReactorCard(s: s)
                RiskCard(risk: s.risk)
                ExposureRow(s: s) { tab = .trades }
                LiveFeed(items: Array(bridge.activity.prefix(12)))
            } else {
                OfflinePanel { tab = .control }
                if !bridge.activity.isEmpty {
                    LiveFeed(items: Array(bridge.activity.prefix(8)))
                }
            }
        }
    }
}

private struct PnLHero: View {
    let s: BotSnapshot

    var body: some View {
        let pnl = s.risk.pnlLast24h
        let color = Neon.money(pnl)
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text("24H P&L").font(.tag(11, .heavy)).tracking(2).foregroundStyle(Neon.dim)
                Spacer()
                Chip(text: s.dryRun ? "PAPER" : "LIVE $", color: s.dryRun ? Neon.amber : Neon.green, filled: !s.dryRun)
            }
            Text(Money.signed(pnl))
                .font(.display(58, .black))
                .foregroundStyle(color)
                .neonGlow(color, radius: 18)
                .contentTransition(.numericText(value: pnl))
                .animation(.snappy, value: pnl)
                .lineLimit(1)
                .minimumScaleFactor(0.5)
            HStack(spacing: 0) {
                Stat(label: "7D", value: Money.signed(s.risk.pnlLast7d), color: Neon.money(s.risk.pnlLast7d))
                Spacer()
                Stat(label: "BALANCE", value: Money.plain(s.balance))
                Spacer()
                Stat(label: "OPEN P&L", value: Money.signed(s.unrealizedPnl), color: Neon.money(s.unrealizedPnl))
                Spacer()
                Stat(label: "WIN", value: Money.pct(s.combined?.winRate), color: Neon.cyan)
            }
        }
        .glass(tint: color == Neon.dim ? Neon.cyan : color, glow: true)
    }
}

private struct ReactorCard: View {
    @Environment(BridgeClient.self) private var bridge
    let s: BotSnapshot

    private var halted: Bool { s.risk.emergencyStopped }
    private var state: (String, Color) {
        if halted { return ("HALTED", Neon.red) }
        if s.armedCount == 0 { return ("IDLE", Neon.amber) }
        return ("ARMED", Neon.green)
    }

    var body: some View {
        let (label, color) = state
        HStack(spacing: 18) {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    PulseDot(color: color, size: 10, pulsing: !halted && s.armedCount > 0)
                    Text(label).font(.display(26, .black)).foregroundStyle(color).neonGlow(color, radius: 10)
                }
                Text(halted ? (s.risk.emergencyReason ?? "Emergency stop active") : "\(s.armedCount) of \(s.strategies.count) strategies armed")
                    .font(.ui(13, .medium))
                    .foregroundStyle(Neon.dim)
                    .lineLimit(3)
                HStack(spacing: 6) {
                    ForEach(s.strategies) { st in
                        Capsule()
                            .fill(st.enabled ? (st.status == "error" ? Neon.red : Neon.green) : Color.white.opacity(0.12))
                            .frame(width: 10, height: 18)
                            .neonGlow(st.enabled ? Neon.green : .clear, radius: 4)
                    }
                }
            }
            Spacer(minLength: 0)
            if halted {
                HoldButton(title: "RE-ARM", subtitle: "hold 1.3s", icon: "power", color: Neon.green) {
                    Task { await bridge.send("risk.reset", success: "Emergency stop cleared") }
                }
            } else {
                HoldButton(title: "KILL", subtitle: "hold 1.3s", icon: "bolt.slash.fill", color: Neon.red) {
                    Task { await bridge.send("risk.emergencyStop", ["reason": "Kill switch from phone"], success: "Bot halted") }
                }
            }
        }
        .glass(tint: color, glow: halted)
    }
}

private struct RiskCard: View {
    let risk: RiskInfo

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            SectionLabel(text: "RISK LIMITS")
            Meter(label: "DAILY LOSS",
                  value: max(0, -risk.pnlLast24h), limit: risk.dailyLossLimit,
                  display: "\(Money.plain(max(0, -risk.pnlLast24h))) / \(Money.plain(risk.dailyLossLimit))")
            Meter(label: "WEEKLY LOSS",
                  value: max(0, -risk.pnlLast7d), limit: risk.weeklyLossLimit,
                  display: "\(Money.plain(max(0, -risk.pnlLast7d))) / \(Money.plain(risk.weeklyLossLimit))")
            Meter(label: "TRADES / HR",
                  value: risk.tradesLastHour, limit: risk.maxTradesPerHour,
                  display: "\(Int(risk.tradesLastHour)) / \(Int(risk.maxTradesPerHour))", warnAt: 0.75)
            Meter(label: "FAIL STREAK",
                  value: risk.consecutiveFailures, limit: risk.consecutiveFailureLimit,
                  display: "\(Int(risk.consecutiveFailures)) / \(Int(risk.consecutiveFailureLimit))", warnAt: 0.5)
        }
        .glass()
    }
}

private struct ExposureRow: View {
    let s: BotSnapshot
    let onTap: () -> Void

    var body: some View {
        HStack(spacing: 12) {
            Button(action: onTap) {
                tile("POSITIONS", "\(s.positions.count)", Money.plain(s.openExposure) + " in", Neon.cyan)
            }
            Button(action: onTap) {
                tile("ORDERS", "\(s.orders.count)", Money.plain(s.reserved) + " reserved", Neon.violet)
            }
        }
        .buttonStyle(PressScale())
        .accessibilityHint("Opens Trades")
    }

    private func tile(_ label: String, _ big: String, _ sub: String, _ color: Color) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(label).font(.tag(10, .heavy)).tracking(1.5).foregroundStyle(color)
            Text(big).font(.display(34, .black))
            Text(sub).font(.ui(12, .medium)).foregroundStyle(Neon.dim)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .glass(tint: color)
    }
}

struct LiveFeed: View {
    let items: [ActivityInfo]

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            SectionLabel(text: "LIVE FEED", trailing: "\(items.count)")
            if items.isEmpty {
                Text("Waiting for bot activity…").font(.ui(13)).foregroundStyle(Neon.faint)
            }
            TimelineView(.periodic(from: .now, by: 5)) { ctx in
                VStack(spacing: 0) {
                    ForEach(items) { a in
                        ActivityRow(item: a, now: ctx.date)
                            .transition(.asymmetric(insertion: .move(edge: .top).combined(with: .opacity), removal: .opacity))
                        if a.id != items.last?.id { Divider().overlay(Neon.line) }
                    }
                }
                .animation(.snappy, value: items)
            }
        }
        .glass()
    }
}

struct ActivityRow: View {
    let item: ActivityInfo
    let now: Date

    private var style: (String, Color) {
        switch item.type {
        case "trade": return ("bolt.fill", Neon.green)
        case "sell": return ("arrow.up.right.circle.fill", Neon.cyan)
        case "error": return ("xmark.octagon.fill", Neon.red)
        case "warning": return ("exclamationmark.triangle.fill", Neon.amber)
        case "scan": return ("dot.radiowaves.left.and.right", Neon.violet)
        case "analysis": return ("brain.head.profile", Neon.violet)
        default: return ("circle.grid.cross.fill", Neon.faint)
        }
    }

    var body: some View {
        let (icon, color) = style
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: icon)
                .font(.system(size: 12, weight: .bold))
                .foregroundStyle(color)
                .frame(width: 26, height: 26)
                .background(color.opacity(0.14), in: Circle())
            Text(item.message)
                .font(.ui(13, item.isTrade ? .bold : .medium))
                .foregroundStyle(item.isTrade ? .white : Color.white.opacity(0.8))
                .lineLimit(3)
                .frame(maxWidth: .infinity, alignment: .leading)
            Text(Money.ago(item.date, now: now))
                .font(.tag(10))
                .foregroundStyle(Neon.faint)
        }
        .padding(.vertical, 8)
    }
}
