import Charts
import SwiftUI

struct ProbChart: View {
    let points: [PricePoint]
    let window: MarketWindow?

    var body: some View {
        Chart {
            RuleMark(y: .value("Even", 0.5))
                .foregroundStyle(Theme.faint)
                .lineStyle(StrokeStyle(lineWidth: 1, dash: [3, 3]))
            ForEach(points) { p in
                LineMark(x: .value("t", p.t), y: .value("p", p.v))
                    .foregroundStyle(Theme.accent)
                    .interpolationMethod(.stepEnd)
            }
        }
        .chartYScale(domain: 0...1)
        .chartXScale(domain: (window?.start ?? Date())...(window?.end ?? Date().addingTimeInterval(300)))
        .chartYAxis {
            AxisMarks(values: [0, 0.25, 0.5, 0.75, 1]) { v in
                AxisGridLine().foregroundStyle(Theme.stroke)
                AxisValueLabel { Text(Fmt.pct(v.as(Double.self))).font(Theme.mono(9)) }
            }
        }
    }
}

struct Ladder: View {
    let title: String
    let book: Book?
    let color: Color
    private let depth = 10

    var body: some View {
        let asks = Array((book?.asks ?? []).prefix(depth))
        let bids = Array((book?.bids ?? []).prefix(depth))
        let maxSize = (asks + bids).map(\.size).max() ?? 1

        VStack(spacing: 2) {
            HStack {
                Text(title).font(Theme.mono(11, .heavy)).foregroundStyle(color)
                Spacer()
                Text("PRICE").frame(width: 60, alignment: .trailing)
                Text("SIZE").frame(width: 80, alignment: .trailing)
            }
            .font(Theme.mono(9, .bold))
            .foregroundStyle(Theme.faint)
            .padding(.bottom, 4)

            ForEach(asks.reversed(), id: \.price) { row($0, maxSize, Theme.down) }
            HStack {
                Text("SPREAD").font(Theme.mono(9, .bold)).foregroundStyle(Theme.faint)
                Spacer()
                Text(Fmt.cents(book?.spread)).font(Theme.mono(10, .semibold)).foregroundStyle(Theme.amber)
            }
            .padding(.vertical, 5)
            ForEach(bids, id: \.price) { row($0, maxSize, Theme.up) }
        }
        .padding(12)
        .frame(maxWidth: .infinity)
        .panel()
    }

    private func row(_ l: Level, _ maxSize: Double, _ tint: Color) -> some View {
        HStack {
            Spacer()
            Text(Fmt.cents(l.price)).foregroundStyle(tint).frame(width: 60, alignment: .trailing)
            Text(Fmt.size(l.size)).frame(width: 80, alignment: .trailing)
        }
        .font(Theme.mono(11))
        .padding(.vertical, 2)
        .background(alignment: .trailing) {
            GeometryReader { geo in
                Rectangle()
                    .fill(tint.opacity(0.14))
                    .frame(width: geo.size.width * min(1, l.size / maxSize))
                    .frame(maxWidth: .infinity, alignment: .trailing)
            }
        }
    }
}
