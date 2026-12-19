import Charts
import SwiftUI

struct DetailView: View {
    @Environment(DashboardStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let key: CardKey

    var body: some View {
        let snap = store.snapshot(key)
        VStack(alignment: .leading, spacing: 16) {
            HStack {
                VStack(alignment: .leading, spacing: 3) {
                    Text("\(key.asset.rawValue) · \(key.length.label)").font(Theme.mono(20, .black))
                    Text(snap.window?.title ?? "—").font(Theme.mono(11)).foregroundStyle(Theme.dim)
                }
                Spacer()
                CountdownRing(progress: snap.progress, remaining: snap.remaining, stale: snap.isStale)
                Button { dismiss() } label: {
                    Image(systemName: "xmark").font(.system(size: 12, weight: .bold)).padding(8)
                }
                .buttonStyle(.plain)
                .background(Theme.panelHi, in: Circle())
                .keyboardShortcut(.cancelAction)
            }

            HStack(spacing: 14) {
                metric("SPOT", Fmt.price(snap.spot, key.asset.priceDecimals), .white)
                metric("TO BEAT", Fmt.price(snap.open, key.asset.priceDecimals), Theme.dim)
                metric("Δ", snap.deltaPct.map { String(format: "%+.3f%%", $0) } ?? "—",
                       (snap.deltaPct ?? 0) >= 0 ? Theme.up : Theme.down)
                metric("UP", Fmt.pct(snap.upPrice, digits: 1), Theme.up)
                metric("MODEL", Fmt.pct(snap.modelUp, digits: 1), Theme.accent)
                metric("Σ ASK", snap.combinedAsk.map { String(format: "%.3f", $0) } ?? "—",
                       (snap.combinedAsk ?? 2) < 1 ? Theme.up : .white)
                metric("VOL", snap.window.map { Fmt.compact($0.volume) } ?? "—", .white)
            }

            HStack(spacing: 14) {
                chartPanel("SPOT VS. OPEN") {
                    SpotChart(points: store.spotPoints(key), open: snap.open, window: snap.window,
                              color: (snap.deltaPct ?? 0) >= 0 ? Theme.up : Theme.down, showAxis: true)
                }
                chartPanel("UP PROBABILITY") {
                    ProbChart(points: store.upHistory[key] ?? [], window: snap.window)
                }
            }
            .frame(height: 200)

            HStack(alignment: .top, spacing: 14) {
                Ladder(title: "UP", book: snap.up, color: Theme.up)
                Ladder(title: "DOWN", book: snap.down, color: Theme.down)
            }
        }
        .padding(22)
        .frame(minWidth: 920, minHeight: 720)
        .background(Theme.bg)
        .foregroundStyle(.white)
    }

    private func metric(_ label: String, _ value: String, _ color: Color) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(label).font(Theme.mono(9, .bold)).foregroundStyle(Theme.faint)
            Text(value).font(Theme.mono(15, .semibold)).foregroundStyle(color)
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .panel()
    }

    private func chartPanel<C: View>(_ title: String, @ViewBuilder _ content: () -> C) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title).font(Theme.mono(10, .heavy)).tracking(1.5).foregroundStyle(Theme.accent)
            content()
        }
        .padding(12)
        .panel()
    }
}
