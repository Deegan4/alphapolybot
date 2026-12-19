import SwiftUI

@main
struct PulseBoardiOSApp: App {
    @State private var bridge = BridgeClient()
    @State private var markets = DashboardStore()
    @State private var wasBackgrounded = false
    @Environment(\.scenePhase) private var phase

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(bridge)
                .environment(markets)
                .preferredColorScheme(.dark)
                .task {
                    bridge.connect()
                    markets.start()
                }
                .onOpenURL { url in
                    if url.host == "pair" { bridge.pair(url: url) }
                }
                .onChange(of: phase) { _, p in
                    UIApplication.shared.isIdleTimerDisabled = p == .active
                    if p == .background { wasBackgrounded = true }
                    if p == .active, wasBackgrounded {
                        wasBackgrounded = false
                        bridge.connect()
                        markets.resume()
                    }
                }
        }
    }
}

enum AppTab: String, CaseIterable, Identifiable {
    case cockpit, bots, trades, markets, control

    var id: String { rawValue }
    var title: String {
        switch self {
        case .cockpit: return "Cockpit"
        case .bots: return "Bots"
        case .trades: return "Trades"
        case .markets: return "Markets"
        case .control: return "Control"
        }
    }
    var icon: String {
        switch self {
        case .cockpit: return "gauge.with.dots.needle.67percent"
        case .bots: return "cpu"
        case .trades: return "arrow.left.arrow.right"
        case .markets: return "chart.xyaxis.line"
        case .control: return "slider.horizontal.3"
        }
    }
}

struct RootView: View {
    @Environment(BridgeClient.self) private var bridge
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @SceneStorage("selectedTab") private var tab: AppTab = .cockpit
    @State private var keyboardUp = false

    var body: some View {
        ZStack(alignment: .bottom) {
            AuroraBackground().ignoresSafeArea()

            Group {
                switch tab {
                case .cockpit: CockpitView(tab: $tab)
                case .bots: BotsView()
                case .trades: TradesView()
                case .markets: MarketsView()
                case .control: ControlView()
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .transition(.opacity)

            StatusBarScrim()

            if !keyboardUp {
                NeonTabBar(tab: $tab)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .animation(.snappy, value: keyboardUp)
        // The floating tab bar would otherwise ride up on the keyboard and cover the field being edited.
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in keyboardUp = true }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in keyboardUp = false }
        .foregroundStyle(.white)
        .overlay(alignment: .top) {
            if let toast = bridge.toast {
                Button {
                    withAnimation(.snappy) { bridge.toast = nil }
                } label: {
                    ToastView(toast: toast)
                }
                .buttonStyle(.plain)
                .accessibilityHint("Dismisses")
                .transition(.move(edge: .top).combined(with: .opacity))
                .id(toast.id)
                .task(id: toast.id) {
                    try? await Task.sleep(nanoseconds: 3_200_000_000)
                    withAnimation(.snappy) { if bridge.toast?.id == toast.id { bridge.toast = nil } }
                }
            }
        }
        .animation(.snappy, value: bridge.toast)
        .sensoryFeedback(.selection, trigger: tab)
        // Font helpers read UIFontMetrics, so rebuild the tree when the text size changes.
        .id(dynamicTypeSize)
    }
}

struct NeonTabBar: View {
    @Binding var tab: AppTab
    @Namespace private var ns

    var body: some View {
        HStack(spacing: 2) {
            ForEach(AppTab.allCases) { t in
                let selected = t == tab
                Button {
                    withAnimation(.spring(response: 0.35, dampingFraction: 0.75)) { tab = t }
                } label: {
                    VStack(spacing: 3) {
                        Image(systemName: t.icon)
                            .font(.system(size: 18, weight: selected ? .bold : .regular))
                            .neonGlow(selected ? Neon.cyan : .clear, radius: 8)
                        Text(t.title).font(.ui(10, selected ? .heavy : .medium))
                    }
                    .foregroundStyle(selected ? Neon.cyan : Neon.dim)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 9)
                    .background {
                        if selected {
                            Capsule()
                                .fill(Neon.cyan.opacity(0.14))
                                .overlay(Capsule().strokeBorder(Neon.cyan.opacity(0.35)))
                                .matchedGeometryEffect(id: "tab", in: ns)
                        }
                    }
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(selected ? .isSelected : [])
            }
        }
        .padding(6)
        .tabBarSurface()
        .padding(.horizontal, 14)
        .padding(.bottom, 2)
    }
}

/// Shared screen scaffold: title header + scrolling content cleared above the tab bar.
struct Screen<Content: View, Trailing: View>: View {
    let eyebrow: String
    let title: String
    @ViewBuilder var trailing: () -> Trailing
    @ViewBuilder var content: () -> Content

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                HStack(alignment: .bottom) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(eyebrow)
                            .font(.tag(11, .heavy))
                            .tracking(4)
                            .foregroundStyle(Neon.brand)
                        Text(title).font(.display(32, .black))
                    }
                    Spacer()
                    trailing()
                }
                .padding(.top, 8)
                content()
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 120)
        }
        .scrollIndicators(.hidden)
        .softBottomScrollEdge()
    }
}

extension Screen where Trailing == LinkBadge {
    init(eyebrow: String, title: String, @ViewBuilder content: @escaping () -> Content) {
        self.eyebrow = eyebrow
        self.title = title
        self.trailing = { LinkBadge() }
        self.content = content
    }
}

struct LinkBadge: View {
    @Environment(BridgeClient.self) private var bridge

    var body: some View {
        let (label, color): (String, Color) = {
            switch bridge.link {
            case .live: return (bridge.snapshot?.dryRun == true ? "PAPER" : "LIVE", bridge.snapshot?.dryRun == true ? Neon.amber : Neon.green)
            case .relayOnly: return ("BOT OFFLINE", Neon.amber)
            case .connecting: return ("LINKING", Neon.cyan)
            case .unpaired: return ("UNPAIRED", Neon.faint)
            case .failed: return ("NO LINK", Neon.red)
            }
        }()
        HStack(spacing: 7) {
            PulseDot(color: color, size: 7, pulsing: bridge.link == .live || bridge.link == .connecting)
            Text(label).font(.tag(10, .heavy)).tracking(1.2).foregroundStyle(color)
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 7)
        .background(color.opacity(0.1), in: Capsule())
        .overlay(Capsule().strokeBorder(color.opacity(0.35)))
    }
}

/// Shown on bot-driven screens when there's no live snapshot.
struct OfflinePanel: View {
    @Environment(BridgeClient.self) private var bridge
    var onPair: (() -> Void)?

    var body: some View {
        VStack(spacing: 14) {
            Image(systemName: icon)
                .font(.system(size: 40, weight: .light))
                .foregroundStyle(color)
                .neonGlow(color, radius: 14)
            Text(title).font(.ui(18, .heavy))
            Text(detail)
                .font(.ui(13, .medium))
                .foregroundStyle(Neon.dim)
                .multilineTextAlignment(.center)
            if bridge.link == .unpaired, let onPair {
                NeonButton(title: "PAIR WITH YOUR MAC", icon: "link", color: Neon.cyan, filled: true, action: onPair)
                    .padding(.top, 4)
            } else if case .failed = bridge.link {
                NeonButton(title: "RETRY", icon: "arrow.clockwise", color: Neon.cyan) { bridge.connect() }
                    .padding(.top, 4)
            }
        }
        .padding(.vertical, 28)
        .frame(maxWidth: .infinity)
        .glass(tint: color, glow: true)
    }

    private var color: Color {
        switch bridge.link {
        case .relayOnly: return Neon.amber
        case .failed: return Neon.red
        default: return Neon.cyan
        }
    }

    private var icon: String {
        switch bridge.link {
        case .unpaired: return "link.badge.plus"
        case .relayOnly: return "macwindow.badge.plus"
        case .failed: return "wifi.exclamationmark"
        default: return "antenna.radiowaves.left.and.right"
        }
    }

    private var title: String {
        switch bridge.link {
        case .unpaired: return "Not paired"
        case .relayOnly: return "Bot tab is offline"
        case .failed: return "Can't reach your Mac"
        default: return "Linking to bot…"
        }
    }

    private var detail: String {
        switch bridge.link {
        case .unpaired: return "Run `npm run bridge` on your Mac, then pair from the Control tab."
        case .relayOnly: return "The relay is up. Open the bot at localhost:4000 on your Mac."
        case .failed(let why): return "Check Tailscale is on and `npm run bridge` is running.\n\(why)"
        default: return "Connecting over Tailscale."
        }
    }
}
