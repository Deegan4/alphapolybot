import SwiftUI

struct BotsView: View {
    @Environment(BridgeClient.self) private var bridge
    @State private var confirmStopAll = false

    var body: some View {
        Screen(eyebrow: "STRATEGIES", title: "Bots") {
            if let s = bridge.snapshot, bridge.link == .live {
                HStack(spacing: 12) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("\(s.armedCount)/\(s.strategies.count)").font(.display(30, .black)).foregroundStyle(Neon.green)
                        Text("ARMED").font(.tag(10, .heavy)).tracking(1.5).foregroundStyle(Neon.dim)
                    }
                    Spacer()
                    NeonButton(title: "STOP ALL", icon: "stop.fill", color: Neon.red, busy: bridge.busy.contains("stopAll")) {
                        confirmStopAll = true
                    }
                    .frame(width: 150)
                }
                .glass(tint: Neon.green)

                ForEach(sorted(s.strategies)) { st in
                    BotCard(strategy: st)
                }
            } else {
                OfflinePanel()
            }
        }
        .confirmationDialog("Stop every strategy?", isPresented: $confirmStopAll, titleVisibility: .visible) {
            Button("Stop all strategies", role: .destructive) {
                Task { await bridge.send("strategy.stopAll", key: "stopAll", success: "All strategies stopped") }
            }
        } message: {
            Text("Resting orders for each strategy are cancelled. Open positions stay open.")
        }
    }

    private func sorted(_ list: [StrategyInfo]) -> [StrategyInfo] {
        list.sorted { a, b in
            if a.enabled != b.enabled { return a.enabled }
            return (a.stats.totalPnl ?? 0) > (b.stats.totalPnl ?? 0)
        }
    }
}

private struct BotCard: View {
    @Environment(BridgeClient.self) private var bridge
    let strategy: StrategyInfo

    private var statusColor: Color {
        switch strategy.status {
        case "running": return Neon.green
        case "error": return Neon.red
        case "paused": return Neon.amber
        default: return strategy.enabled ? Neon.cyan : Neon.faint
        }
    }

    var body: some View {
        let pnl = strategy.stats.totalPnl ?? 0
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 12) {
                ZStack {
                    Circle().fill(statusColor.opacity(0.14))
                    Image(systemName: icon).font(.system(size: 17, weight: .bold)).foregroundStyle(statusColor)
                }
                .frame(width: 42, height: 42)
                .neonGlow(strategy.enabled ? statusColor : .clear, radius: 8)

                VStack(alignment: .leading, spacing: 4) {
                    Text(strategy.name).font(.ui(17, .heavy)).lineLimit(1)
                    HStack(spacing: 6) {
                        Chip(text: strategy.status.uppercased(), color: statusColor)
                        Text(strategy.id).font(.tag(9)).foregroundStyle(Neon.faint)
                    }
                }
                Spacer()
                NeonSwitch(isOn: strategy.enabled, label: strategy.name, busy: bridge.busy.contains(strategy.id)) {
                    let cmd = strategy.enabled ? "strategy.disable" : "strategy.enable"
                    Task {
                        await bridge.send(cmd, ["id": strategy.id], key: strategy.id,
                                          success: "\(strategy.name) \(strategy.enabled ? "disarmed" : "armed")")
                    }
                }
            }

            HStack(spacing: 0) {
                Stat(label: "TRADES", value: "\(Int(strategy.stats.totalTrades ?? 0))", size: 15)
                Spacer()
                Stat(label: "WIN", value: Money.pct(strategy.stats.winRate), color: Neon.cyan, size: 15)
                Spacer()
                Stat(label: "P&L", value: Money.signed(pnl), color: Neon.money(pnl), size: 15)
            }

            if let key = strategy.sizeKey, let size = strategy.size {
                Divider().overlay(Neon.line)
                NeonStepper(label: "SIZE / TRADE", value: size, step: 0.5, range: 1...25,
                            format: { Money.plain($0) }, busy: bridge.busy.contains(key)) { v in
                    Task { await bridge.send("settings.set", ["key": key, "value": v], key: key) }
                }
            }
        }
        .glass(tint: statusColor, glow: strategy.enabled && strategy.status == "running")
        .opacity(strategy.enabled ? 1 : 0.78)
    }

    private var icon: String {
        switch strategy.id {
        case "llm-prediction": return "brain.head.profile"
        case "dip-arb": return "arrow.down.right.circle"
        case "project-fw": return "function"
        case "btc-updown": return "bitcoinsign.circle"
        case "gabagool": return "square.stack.3d.up"
        case "dual-side": return "arrow.left.and.right.circle"
        case "impulse-sniper": return "scope"
        case "liquidation-momentum": return "flame"
        case "copy-trading": return "person.2.wave.2"
        case "fade-impulse": return "waveform.path.ecg"
        default: return "cpu"
        }
    }
}
