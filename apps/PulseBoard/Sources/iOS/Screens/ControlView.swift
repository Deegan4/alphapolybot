import SwiftUI

struct ControlView: View {
    @Environment(BridgeClient.self) private var bridge
    @State private var hostField = ""
    @State private var tokenField = ""
    @State private var showPairing = false
    @State private var confirmLive = false

    var body: some View {
        Screen(eyebrow: "SYSTEM", title: "Control") {
            connection

            if let s = bridge.snapshot, bridge.link == .live {
                mode(s)
                limits(s)
                danger
            }

            VStack(alignment: .leading, spacing: 6) {
                Text("PulseBoard · AlphaPolyBot bridge").font(.tag(10, .bold)).foregroundStyle(Neon.faint)
                Text("Commands run inside your bot tab and still pass through its RiskManager.")
                    .font(.ui(11, .medium)).foregroundStyle(Neon.faint)
            }
        }
        .onAppear {
            hostField = bridge.host
            showPairing = !bridge.isPaired
        }
        .confirmationDialog("Switch to LIVE trading?", isPresented: $confirmLive, titleVisibility: .visible) {
            Button("Go live with real USDC", role: .destructive) {
                Task { await bridge.send("settings.set", ["key": "dryRun", "value": false], key: "dryRun", success: "LIVE trading on") }
            }
        } message: {
            Text("Armed strategies and manual orders will spend real money.")
        }
    }

    private var connection: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                SectionLabel(text: "LINK")
                LinkBadge()
            }
            if bridge.isPaired {
                HStack {
                    Stat(label: "MAC", value: bridge.host, size: 15)
                    Spacer()
                    if let ts = bridge.snapshot?.ts {
                        Stat(label: "LAST UPDATE", value: Money.ago(Date(timeIntervalSince1970: ts / 1000)), size: 15)
                    }
                }
            }
            if showPairing {
                VStack(spacing: 10) {
                    field("Mac Tailscale IP:port", text: $hostField, secure: false)
                    field("Pairing token", text: $tokenField, secure: true)
                    HStack(spacing: 10) {
                        PasteButton(payloadType: String.self) { strings in
                            if let raw = strings.first { pasteCode(raw) }
                        }
                        .labelStyle(.iconOnly)
                        .buttonBorderShape(.capsule)
                        .tint(Neon.violet)
                        NeonButton(title: "CONNECT", icon: "link", color: Neon.cyan, filled: true) {
                            bridge.pair(host: hostField, token: tokenField)
                            tokenField = ""
                            showPairing = false
                        }
                        .disabled(hostField.isEmpty || tokenField.isEmpty)
                    }
                    Text("On your Mac run `npm run bridge` — it prints the host, token and a pulseboard://pair link.")
                        .font(.ui(11, .medium)).foregroundStyle(Neon.faint)
                }
            } else {
                HStack(spacing: 10) {
                    NeonButton(title: "RECONNECT", icon: "arrow.clockwise", color: Neon.cyan) { bridge.connect() }
                    NeonButton(title: "RE-PAIR", icon: "link.badge.plus", color: Neon.violet) { showPairing = true }
                }
            }
        }
        .glass(tint: Neon.cyan)
    }

    private func field(_ placeholder: String, text: Binding<String>, secure: Bool) -> some View {
        Group {
            if secure { SecureField(placeholder, text: text) } else { TextField(placeholder, text: text) }
        }
        .font(.ui(15, .semibold))
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled()
        .keyboardType(secure ? .default : .numbersAndPunctuation)
        .padding(12)
        .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Neon.line))
    }

    /// Accepts the relay's `pulseboard://pair?...` link or "host token".
    private func pasteCode(_ pasted: String) {
        let raw = pasted.trimmingCharacters(in: .whitespacesAndNewlines)
        if let url = URL(string: raw), url.scheme == "pulseboard", bridge.pair(url: url) {
            showPairing = false
            return
        }
        let parts = raw.split(whereSeparator: { $0 == " " || $0 == "\n" })
        if parts.count == 2 {
            hostField = String(parts[0])
            tokenField = String(parts[1])
        } else {
            bridge.show(.error, "Couldn't read pairing code", "Copy the pulseboard://pair link from the relay output")
        }
    }

    private func mode(_ s: BotSnapshot) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            SectionLabel(text: "TRADING MODE", color: s.dryRun ? Neon.amber : Neon.green)
            HStack(spacing: 10) {
                modeButton("PAPER", icon: "testtube.2", active: s.dryRun, color: Neon.amber) {
                    Task { await bridge.send("settings.set", ["key": "dryRun", "value": true], key: "dryRun", success: "Paper mode on") }
                }
                modeButton("LIVE", icon: "dollarsign.circle.fill", active: !s.dryRun, color: Neon.green) {
                    confirmLive = true
                }
            }
            HStack {
                Stat(label: "WALLET", value: s.wallet.connected ? short(s.wallet.address) : "not connected", size: 14)
                Spacer()
                Stat(label: s.dryRun ? "PAPER BAL" : "USDC.e", value: Money.plain(s.balance), size: 14)
            }
        }
        .glass(tint: s.dryRun ? Neon.amber : Neon.green, glow: !s.dryRun)
    }

    private func modeButton(_ title: String, icon: String, active: Bool, color: Color, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            VStack(spacing: 6) {
                Image(systemName: icon).font(.system(size: 22, weight: .bold))
                Text(title).font(.tag(12, .heavy)).tracking(2)
            }
            .foregroundStyle(active ? .black : color)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 16)
            .background(active ? AnyShapeStyle(color) : AnyShapeStyle(color.opacity(0.1)), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(color.opacity(active ? 0 : 0.4)))
            .neonGlow(active ? color : .clear, radius: 12)
        }
        .buttonStyle(PressScale())
        .disabled(active || bridge.busy.contains("dryRun"))
    }

    private func limits(_ s: BotSnapshot) -> some View {
        VStack(alignment: .leading, spacing: 16) {
            SectionLabel(text: "RISK LIMITS")
            stepper("DAILY LOSS", "dailyLossLimit", s.settings["dailyLossLimit"] ?? s.risk.dailyLossLimit, 0.5, 0.5...100)
            stepper("WEEKLY LOSS", "weeklyLossLimit", s.settings["weeklyLossLimit"] ?? s.risk.weeklyLossLimit, 1, 1...500)
            NeonStepper(label: "MAX TRADES / HR", value: s.settings["maxTradesPerHour"] ?? s.risk.maxTradesPerHour, step: 1, range: 1...60,
                        format: { "\(Int($0))" }, busy: bridge.busy.contains("maxTradesPerHour")) { v in
                Task { await bridge.send("settings.set", ["key": "maxTradesPerHour", "value": v], key: "maxTradesPerHour") }
            }
        }
        .glass()
    }

    private func stepper(_ label: String, _ key: String, _ value: Double, _ step: Double, _ range: ClosedRange<Double>) -> some View {
        NeonStepper(label: label, value: value, step: step, range: range, format: { Money.plain($0) }, busy: bridge.busy.contains(key)) { v in
            Task { await bridge.send("settings.set", ["key": key, "value": v], key: key) }
        }
    }

    @State private var dangerAction: DangerAction?

    private enum DangerAction: String, Identifiable {
        case stopAll, closeAll, cancelAll
        var id: String { rawValue }
    }

    private var danger: some View {
        VStack(alignment: .leading, spacing: 12) {
            SectionLabel(text: "DANGER ZONE", color: Neon.red)
            NeonButton(title: "STOP ALL STRATEGIES", icon: "stop.fill", color: Neon.red, busy: bridge.busy.contains("stopAll")) { dangerAction = .stopAll }
            NeonButton(title: "CLOSE ALL POSITIONS", icon: "arrow.uturn.left", color: Neon.red, busy: bridge.busy.contains("closeAll")) { dangerAction = .closeAll }
            NeonButton(title: "CANCEL ALL ORDERS", icon: "xmark.circle", color: Neon.red, busy: bridge.busy.contains("cancelAll")) { dangerAction = .cancelAll }
        }
        .glass(tint: Neon.red)
        .confirmationDialog("Are you sure?", isPresented: Binding(get: { dangerAction != nil }, set: { if !$0 { dangerAction = nil } }),
                            titleVisibility: .visible, presenting: dangerAction) { action in
            switch action {
            case .stopAll:
                Button("Stop all strategies", role: .destructive) {
                    Task { await bridge.send("strategy.stopAll", key: "stopAll", success: "All strategies stopped") }
                }
            case .closeAll:
                Button("Market-sell every position", role: .destructive) {
                    Task { await bridge.send("position.closeAll", key: "closeAll", success: "Closing all positions") }
                }
            case .cancelAll:
                Button("Cancel every resting order", role: .destructive) {
                    Task { await bridge.send("order.cancelAll", key: "cancelAll", success: "Orders cancelled") }
                }
            }
        }
    }

    private func short(_ address: String?) -> String {
        guard let a = address, a.count > 10 else { return address ?? "—" }
        return "\(a.prefix(6))…\(a.suffix(4))"
    }
}
