import Charts
import SwiftUI

struct MarketCard: View {
    let snap: CardSnapshot
    let points: [PricePoint]

    private var asset: Asset { snap.key.asset }
    private var trendColor: Color {
        guard let d = snap.deltaPct else { return Theme.dim }
        return d >= 0 ? Theme.up : Theme.down
    }
    private var isArb: Bool { (snap.combinedAsk ?? 2) < 1.0 }
    private var bigEdge: Bool { abs(snap.edge ?? 0) >= 0.10 }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            header
            spotRow
            SpotChart(points: points, open: snap.open, window: snap.window, color: trendColor)
                .frame(height: 74)
            ProbBar(up: snap.upPrice)
            HStack(spacing: 8) {
                SideBox(title: "UP", book: snap.up, color: Theme.up)
                SideBox(title: "DOWN", book: snap.down, color: Theme.down)
            }
            footer
        }
        .padding(14)
        .panel(glow: isArb ? Theme.up : (bigEdge ? Theme.amber : nil))
        .overlay(alignment: .topTrailing) {
            if isArb { badge("ARB", Theme.up) } else if bigEdge { badge("EDGE", Theme.amber) }
        }
        .opacity(snap.isStale ? 0.55 : 1)
        .contentShape(Rectangle())
    }

    private var header: some View {
        HStack(spacing: 10) {
            ZStack {
                Circle().fill(Theme.assetColor(asset).opacity(0.18))
                Text(asset.glyph).font(.system(size: 15, weight: .bold)).foregroundStyle(Theme.assetColor(asset))
            }
            .frame(width: 30, height: 30)

            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(asset.rawValue).font(Theme.mono(15, .bold))
                    Text(snap.key.length.label)
                        .font(Theme.mono(10, .bold))
                        .padding(.horizontal, 5).padding(.vertical, 1)
                        .background(Theme.accent.opacity(0.15), in: Capsule())
                        .foregroundStyle(Theme.accent)
                }
                Text(windowLabel).font(Theme.mono(10)).foregroundStyle(Theme.dim)
            }
            Spacer()
            CountdownRing(progress: snap.progress, remaining: snap.remaining, stale: snap.isStale)
        }
    }

    private var windowLabel: String {
        guard let w = snap.window else { return "discovering…" }
        if snap.isStale { return "rolling to next window…" }
        return "\(Fmt.etTime.string(from: w.start))–\(Fmt.etTime.string(from: w.end)) ET"
    }

    private var spotRow: some View {
        HStack(alignment: .firstTextBaseline) {
            Text(Fmt.price(snap.spot, asset.priceDecimals))
                .font(Theme.mono(24, .semibold))
                .contentTransition(.numericText())
                .animation(.snappy, value: snap.spot)
            if let d = snap.deltaPct {
                Text(String(format: "%@%.3f%%", d >= 0 ? "▲ " : "▼ ", abs(d)))
                    .font(Theme.mono(12, .semibold))
                    .foregroundStyle(trendColor)
            }
            Spacer()
            VStack(alignment: .trailing, spacing: 1) {
                Text("TO BEAT").font(Theme.mono(8, .bold)).foregroundStyle(Theme.faint)
                Text(Fmt.price(snap.open, asset.priceDecimals)).font(Theme.mono(11)).foregroundStyle(Theme.dim)
            }
        }
    }

    private var footer: some View {
        HStack(spacing: 0) {
            stat("Σ ASK", snap.combinedAsk.map { String(format: "%.3f", $0) } ?? "—",
                 color: isArb ? Theme.up : ((snap.combinedAsk ?? 2) < 1.01 ? Theme.amber : .white))
            Spacer()
            stat("MODEL", Fmt.pct(snap.modelUp), color: Theme.accent)
            Spacer()
            stat("EDGE", snap.edge.map { String(format: "%+.1f", $0 * 100) } ?? "—",
                 color: (snap.edge ?? 0) >= 0 ? Theme.up : Theme.down)
            Spacer()
            stat("VOL", snap.window.map { Fmt.compact($0.volume) } ?? "—", color: .white)
        }
        .padding(.top, 2)
    }

    private func stat(_ label: String, _ value: String, color: Color) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label).font(Theme.mono(8, .bold)).foregroundStyle(Theme.faint)
            Text(value).font(Theme.mono(12, .semibold)).foregroundStyle(color)
        }
    }

    private func badge(_ text: String, _ color: Color) -> some View {
        Text(text)
            .font(Theme.mono(9, .heavy))
            .padding(.horizontal, 7).padding(.vertical, 3)
            .background(color, in: Capsule())
            .foregroundStyle(.black)
            .offset(x: -10, y: -8)
    }
}

struct CountdownRing: View {
    let progress: Double
    let remaining: TimeInterval
    let stale: Bool

    private var color: Color {
        if stale { return Theme.faint }
        if remaining < 30 { return Theme.down }
        if remaining < 90 { return Theme.amber }
        return Theme.accent
    }

    var body: some View {
        ZStack {
            Circle().stroke(Theme.stroke, lineWidth: 3)
            Circle()
                .trim(from: 0, to: max(0.001, 1 - progress))
                .stroke(color, style: StrokeStyle(lineWidth: 3, lineCap: .round))
                .rotationEffect(.degrees(-90))
                .shadow(color: color.opacity(0.6), radius: 4)
                .animation(.linear(duration: 1), value: progress)
            Text(stale ? "--:--" : Fmt.countdown(remaining))
                .font(Theme.mono(10, .bold))
                .foregroundStyle(color)
        }
        .frame(width: 46, height: 46)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Time left in window")
        .accessibilityValue(stale ? "Rolling to next window" : "\(Int(remaining) / 60) minutes \(Int(remaining) % 60) seconds")
    }
}

struct SpotChart: View {
    let points: [PricePoint]
    let open: Double?
    let window: MarketWindow?
    let color: Color
    var showAxis = false

    private var yDomain: ClosedRange<Double> {
        var vals = points.map(\.v)
        if let open { vals.append(open) }
        guard let lo = vals.min(), let hi = vals.max() else { return 0...1 }
        let pad = max((hi - lo) * 0.15, hi * 0.00005)
        return (lo - pad)...(hi + pad)
    }

    var body: some View {
        Chart {
            if let open {
                RuleMark(y: .value("Open", open))
                    .foregroundStyle(Theme.faint)
                    .lineStyle(StrokeStyle(lineWidth: 1, dash: [3, 3]))
            }
            ForEach(points) { p in
                AreaMark(x: .value("t", p.t), yStart: .value("lo", yDomain.lowerBound), yEnd: .value("v", p.v))
                    .foregroundStyle(LinearGradient(colors: [color.opacity(0.28), color.opacity(0)], startPoint: .top, endPoint: .bottom))
                    .interpolationMethod(.monotone)
                LineMark(x: .value("t", p.t), y: .value("v", p.v))
                    .foregroundStyle(color)
                    .lineStyle(StrokeStyle(lineWidth: 1.6))
                    .interpolationMethod(.monotone)
            }
            if let last = points.last {
                PointMark(x: .value("t", last.t), y: .value("v", last.v))
                    .foregroundStyle(color)
                    .symbolSize(28)
            }
        }
        .chartXScale(domain: (window?.start ?? Date())...(window?.end ?? Date().addingTimeInterval(300)))
        .chartYScale(domain: yDomain)
        .chartXAxis(showAxis ? .automatic : .hidden)
        .chartYAxis(showAxis ? .automatic : .hidden)
        .chartPlotStyle { $0.clipped() }
    }
}

struct ProbBar: View {
    let up: Double?

    var body: some View {
        let p = min(max(up ?? 0.5, 0), 1)
        VStack(spacing: 4) {
            HStack {
                Text("UP \(Fmt.pct(up))").foregroundStyle(Theme.up)
                Spacer()
                Text("\(Fmt.pct(up.map { 1 - $0 })) DOWN").foregroundStyle(Theme.down)
            }
            .font(Theme.mono(11, .bold))
            GeometryReader { geo in
                HStack(spacing: 2) {
                    Capsule().fill(LinearGradient(colors: [Theme.up.opacity(0.6), Theme.up], startPoint: .leading, endPoint: .trailing))
                        .frame(width: max(4, (geo.size.width - 2) * p))
                    Capsule().fill(LinearGradient(colors: [Theme.down, Theme.down.opacity(0.6)], startPoint: .leading, endPoint: .trailing))
                }
                .animation(.snappy, value: p)
            }
            .frame(height: 6)
        }
    }
}

struct SideBox: View {
    let title: String
    let book: Book?
    let color: Color

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title).font(Theme.mono(9, .heavy)).foregroundStyle(color)
            HStack {
                quote("BID", book?.bestBid, book?.bids.first?.size)
                Spacer()
                quote("ASK", book?.bestAsk, book?.asks.first?.size, trailing: true)
            }
        }
        .padding(8)
        .frame(maxWidth: .infinity)
        .background(color.opacity(0.06), in: RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(color.opacity(0.18)))
    }

    private func quote(_ label: String, _ p: Double?, _ size: Double?, trailing: Bool = false) -> some View {
        VStack(alignment: trailing ? .trailing : .leading, spacing: 1) {
            Text(Fmt.cents(p)).font(Theme.mono(14, .semibold))
            Text("\(label) \(size.map(Fmt.size) ?? "—")").font(Theme.mono(8)).foregroundStyle(Theme.dim)
        }
    }
}
