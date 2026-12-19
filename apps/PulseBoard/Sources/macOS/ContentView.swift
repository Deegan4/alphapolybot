import SwiftUI

enum LengthFilter: String, CaseIterable, Identifiable {
    case all = "ALL", five = "5M", fifteen = "15M"
    var id: String { rawValue }
    var lengths: [WindowLength] {
        switch self {
        case .all: return WindowLength.allCases
        case .five: return [.fiveMin]
        case .fifteen: return [.fifteenMin]
        }
    }
}

struct ContentView: View {
    @Environment(DashboardStore.self) private var store
    @State private var filter: LengthFilter = .all
    @State private var selected: CardKey?

    private let columns = [GridItem(.adaptive(minimum: 320, maximum: 480), spacing: 14)]

    var body: some View {
        ZStack {
            Theme.bg.ignoresSafeArea()
            GridBackdrop().ignoresSafeArea()

            VStack(spacing: 0) {
                HeaderBar(filter: $filter)
                ScrollView {
                    VStack(alignment: .leading, spacing: 22) {
                        ForEach(filter.lengths) { length in
                            section(length)
                        }
                    }
                    .padding(20)
                }
                ScannerStrip(lengths: filter.lengths) { selected = $0 }
            }
        }
        .foregroundStyle(.white)
        .sheet(item: $selected) { key in
            DetailView(key: key).environment(store)
        }
    }

    private func section(_ length: WindowLength) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                Text("\(length.label.uppercased()) WINDOWS")
                    .font(Theme.mono(12, .heavy))
                    .tracking(2)
                    .foregroundStyle(Theme.accent)
                Rectangle().fill(LinearGradient(colors: [Theme.accent.opacity(0.4), .clear], startPoint: .leading, endPoint: .trailing))
                    .frame(height: 1)
                Text("tap a card for the full book")
                    .font(Theme.mono(9))
                    .foregroundStyle(Theme.faint)
            }
            LazyVGrid(columns: columns, spacing: 14) {
                ForEach(Asset.allCases) { asset in
                    let key = CardKey(asset: asset, length: length)
                    Button { selected = key } label: {
                        MarketCard(snap: store.snapshot(key), points: store.spotPoints(key))
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }
}

struct HeaderBar: View {
    @Environment(DashboardStore.self) private var store
    @Binding var filter: LengthFilter

    var body: some View {
        HStack(spacing: 20) {
            VStack(alignment: .leading, spacing: 2) {
                Text("PULSEBOARD")
                    .font(Theme.mono(20, .black))
                    .tracking(3)
                    .foregroundStyle(LinearGradient(colors: [Theme.up, Theme.accent], startPoint: .leading, endPoint: .trailing))
                Text("POLYMARKET CRYPTO UP/DOWN")
                    .font(Theme.mono(9, .semibold))
                    .tracking(1.5)
                    .foregroundStyle(Theme.dim)
            }

            Divider().frame(height: 30).overlay(Theme.stroke)

            HStack(spacing: 18) {
                ForEach(Asset.allCases) { a in
                    VStack(alignment: .leading, spacing: 1) {
                        Text(a.rawValue).font(Theme.mono(9, .bold)).foregroundStyle(Theme.assetColor(a))
                        Text(Fmt.price(store.spot[a], a.priceDecimals))
                            .font(Theme.mono(13, .semibold))
                            .contentTransition(.numericText())
                    }
                }
            }

            Spacer()

            Picker("", selection: $filter) {
                ForEach(LengthFilter.allCases) { Text($0.rawValue).tag($0) }
            }
            .pickerStyle(.segmented)
            .frame(width: 180)

            HStack(spacing: 14) {
                status("CLOB", store.clobLive)
                status("SPOT", store.feedLive)
            }

            Text(Fmt.etClock.string(from: store.now) + " ET")
                .font(Theme.mono(12, .semibold))
                .foregroundStyle(Theme.dim)
                .frame(width: 120, alignment: .trailing)
        }
        .padding(.horizontal, 20)
        .padding(.top, 30)
        .padding(.bottom, 14)
        .background(
            LinearGradient(colors: [Color.black.opacity(0.5), .clear], startPoint: .top, endPoint: .bottom)
        )
        .overlay(alignment: .bottom) { Rectangle().fill(Theme.stroke).frame(height: 1) }
    }

    private func status(_ label: String, _ live: Bool) -> some View {
        HStack(spacing: 6) {
            LiveDot(live: live)
            Text(label).font(Theme.mono(10, .bold)).foregroundStyle(live ? .white : Theme.down)
        }
    }
}

struct ScannerStrip: View {
    @Environment(DashboardStore.self) private var store
    let lengths: [WindowLength]
    let onSelect: (CardKey) -> Void

    private var ranked: [CardSnapshot] {
        DashboardStore.keys
            .filter { lengths.contains($0.length) }
            .map(store.snapshot)
            .filter { !$0.isStale && $0.combinedAsk != nil }
            .sorted { ($0.combinedAsk ?? 9) < ($1.combinedAsk ?? 9) }
    }

    var body: some View {
        HStack(spacing: 12) {
            Text("SCANNER")
                .font(Theme.mono(10, .heavy))
                .tracking(2)
                .foregroundStyle(Theme.accent)
            Text("Σ ask ↑").font(Theme.mono(9)).foregroundStyle(Theme.faint)
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(ranked, id: \.key) { s in
                        Button { onSelect(s.key) } label: { chip(s) }
                            .buttonStyle(.plain)
                    }
                }
            }
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 10)
        .background(Color.black.opacity(0.45))
        .overlay(alignment: .top) { Rectangle().fill(Theme.stroke).frame(height: 1) }
    }

    private func chip(_ s: CardSnapshot) -> some View {
        let sum = s.combinedAsk ?? 9
        let color = sum < 1 ? Theme.up : (sum < 1.01 ? Theme.amber : Theme.dim)
        return HStack(spacing: 6) {
            Text("\(s.key.asset.rawValue) \(s.key.length.label)").font(Theme.mono(10, .bold))
            Text(String(format: "%.3f", sum)).font(Theme.mono(10, .semibold)).foregroundStyle(color)
            if let e = s.edge {
                Text(String(format: "%+.0f", e * 100))
                    .font(Theme.mono(9, .semibold))
                    .foregroundStyle(e >= 0 ? Theme.up : Theme.down)
            }
            Text(Fmt.countdown(s.remaining)).font(Theme.mono(9)).foregroundStyle(Theme.faint)
        }
        .padding(.horizontal, 10).padding(.vertical, 5)
        .background(color.opacity(0.08), in: Capsule())
        .overlay(Capsule().strokeBorder(color.opacity(0.3)))
    }
}
