import SwiftUI

enum Theme {
    static let bg = Color(red: 0.016, green: 0.024, blue: 0.035)
    static let panel = Color.white.opacity(0.035)
    static let panelHi = Color.white.opacity(0.06)
    static let stroke = Color.white.opacity(0.08)
    static let up = Color(red: 0.0, green: 1.0, blue: 0.62)
    static let down = Color(red: 1.0, green: 0.25, blue: 0.43)
    static let accent = Color(red: 0.0, green: 0.88, blue: 1.0)
    static let amber = Color(red: 1.0, green: 0.76, blue: 0.22)
    static let dim = Color.white.opacity(0.45)
    static let faint = Color.white.opacity(0.22)

    static func mono(_ size: CGFloat, _ weight: Font.Weight = .regular) -> Font {
        .system(size: size, weight: weight, design: .monospaced)
    }

    static func assetColor(_ a: Asset) -> Color {
        switch a {
        case .btc: return Color(red: 1.0, green: 0.6, blue: 0.1)
        case .eth: return Color(red: 0.55, green: 0.6, blue: 1.0)
        case .sol: return Color(red: 0.75, green: 0.35, blue: 1.0)
        case .xrp: return Color(red: 0.3, green: 0.8, blue: 1.0)
        }
    }
}

enum Fmt {
    static let etTime: DateFormatter = {
        let f = DateFormatter()
        f.timeZone = TimeZone(identifier: "America/New_York")
        f.dateFormat = "h:mm"
        return f
    }()

    static let etClock: DateFormatter = {
        let f = DateFormatter()
        f.timeZone = TimeZone(identifier: "America/New_York")
        f.dateFormat = "h:mm:ss a"
        return f
    }()

    static func price(_ v: Double?, _ decimals: Int) -> String {
        guard let v else { return "—" }
        return v.formatted(.number.precision(.fractionLength(decimals)))
    }

    static func cents(_ v: Double?) -> String {
        guard let v else { return "—" }
        let c = v * 100
        return abs(c - c.rounded()) < 0.01 ? String(format: "%.0f¢", c) : String(format: "%.1f¢", c)
    }

    static func pct(_ v: Double?, digits: Int = 0, signed: Bool = false) -> String {
        guard let v else { return "—" }
        let s = String(format: "%.\(digits)f%%", v * 100)
        return signed && v > 0 ? "+" + s : s
    }

    static func countdown(_ t: TimeInterval) -> String {
        let s = Int(t.rounded(.up))
        return String(format: "%d:%02d", s / 60, s % 60)
    }

    static func compact(_ v: Double) -> String {
        if v >= 1_000_000 { return String(format: "$%.1fM", v / 1_000_000) }
        if v >= 1_000 { return String(format: "$%.1fK", v / 1_000) }
        return String(format: "$%.0f", v)
    }

    static func size(_ v: Double) -> String {
        v >= 1000 ? String(format: "%.1fk", v / 1000) : String(format: "%.0f", v)
    }
}

struct Panel: ViewModifier {
    var glow: Color?

    func body(content: Content) -> some View {
        content
            .background(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .fill(Theme.panel)
                    .background(.ultraThinMaterial.opacity(0.25), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .strokeBorder(glow?.opacity(0.7) ?? Theme.stroke, lineWidth: glow == nil ? 1 : 1.5)
            )
            .shadow(color: glow?.opacity(0.35) ?? .clear, radius: 14)
    }
}

extension View {
    func panel(glow: Color? = nil) -> some View { modifier(Panel(glow: glow)) }
}

struct GridBackdrop: View {
    var body: some View {
        Canvas { ctx, size in
            let step: CGFloat = 32
            var path = Path()
            stride(from: 0, through: size.width, by: step).forEach { x in
                path.move(to: CGPoint(x: x, y: 0)); path.addLine(to: CGPoint(x: x, y: size.height))
            }
            stride(from: 0, through: size.height, by: step).forEach { y in
                path.move(to: CGPoint(x: 0, y: y)); path.addLine(to: CGPoint(x: size.width, y: y))
            }
            ctx.stroke(path, with: .color(.white.opacity(0.025)), lineWidth: 0.5)
        }
        .overlay(
            RadialGradient(colors: [Theme.accent.opacity(0.10), .clear], center: .topLeading, startRadius: 0, endRadius: 700)
        )
        .overlay(
            RadialGradient(colors: [Theme.up.opacity(0.06), .clear], center: .bottomTrailing, startRadius: 0, endRadius: 800)
        )
    }
}

struct LiveDot: View {
    let live: Bool
    @State private var pulse = false

    var body: some View {
        Circle()
            .fill(live ? Theme.up : Theme.down)
            .frame(width: 7, height: 7)
            .overlay(
                Circle().stroke(live ? Theme.up : Theme.down, lineWidth: 1)
                    .scaleEffect(pulse ? 2.4 : 1)
                    .opacity(pulse ? 0 : 0.8)
            )
            .onAppear {
                withAnimation(.easeOut(duration: 1.4).repeatForever(autoreverses: false)) { pulse = true }
            }
    }
}
