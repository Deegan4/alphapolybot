import SwiftUI

enum Neon {
    static let bg = Color(red: 0.012, green: 0.016, blue: 0.035)
    static let green = Color(red: 0.0, green: 1.0, blue: 0.6)
    static let cyan = Color(red: 0.0, green: 0.88, blue: 1.0)
    static let red = Color(red: 1.0, green: 0.2, blue: 0.42)
    static let amber = Color(red: 1.0, green: 0.74, blue: 0.1)
    static let violet = Color(red: 0.62, green: 0.42, blue: 1.0)
    static let dim = Color.white.opacity(0.58)
    static let faint = Color.white.opacity(0.3)
    static let line = Color.white.opacity(0.08)

    static let brand = LinearGradient(colors: [green, cyan], startPoint: .leading, endPoint: .trailing)

    static func money(_ v: Double?) -> Color {
        guard let v else { return dim }
        if v > 0.004 { return green }
        if v < -0.004 { return red }
        return dim
    }
}

extension Font {
    /// Rounded heavy display type with tabular digits for live numbers. Capped at 1.3× so hero numbers don't overflow.
    static func display(_ size: CGFloat, _ weight: Font.Weight = .heavy) -> Font {
        .system(size: scaled(size, cap: 1.3), weight: weight, design: .rounded).monospacedDigit()
    }

    static func ui(_ size: CGFloat = 15, _ weight: Font.Weight = .semibold) -> Font {
        .system(size: scaled(size, cap: 1.6), weight: weight, design: .rounded)
    }

    /// Small caps-style mono labels.
    static func tag(_ size: CGFloat = 10, _ weight: Font.Weight = .bold) -> Font {
        .system(size: scaled(size, cap: 1.6), weight: weight, design: .monospaced)
    }

    /// Scales a design size with the user's Dynamic Type setting via the closest text style.
    /// RootView re-identifies on `dynamicTypeSize` changes so these are re-evaluated.
    private static func scaled(_ size: CGFloat, cap: CGFloat) -> CGFloat {
        let style: UIFont.TextStyle = switch size {
        case ..<12: .caption2
        case ..<14: .footnote
        case ..<16: .subheadline
        case ..<18: .body
        case ..<23: .title3
        case ..<29: .title2
        default: .largeTitle
        }
        return min(UIFontMetrics(forTextStyle: style).scaledValue(for: size), size * cap)
    }
}

enum Money {
    static func signed(_ v: Double?) -> String {
        guard let v else { return "—" }
        let s = String(format: "$%.2f", abs(v))
        if v > 0.004 { return "+" + s }
        if v < -0.004 { return "−" + s }
        return s
    }

    static func plain(_ v: Double?) -> String {
        guard let v else { return "—" }
        // `+ 0` turns -0.0 into 0 so it never renders as "$-0.00".
        return String(format: "$%.2f", abs(v) < 0.005 ? 0 : v + 0)
    }

    static func pct(_ v: Double?, signed: Bool = false) -> String {
        guard let v else { return "—" }
        let s = String(format: "%.1f%%", abs(v) * 100)
        guard signed else { return String(format: "%.0f%%", v * 100) }
        return (v > 0 ? "+" : v < 0 ? "−" : "") + s
    }

    static func cents(_ v: Double?) -> String {
        guard let v else { return "—" }
        let c = v * 100
        return abs(c - c.rounded()) < 0.01 ? String(format: "%.0f¢", c) : String(format: "%.1f¢", c)
    }

    static func ago(_ date: Date, now: Date = Date()) -> String {
        let s = Int(now.timeIntervalSince(date))
        if s < 5 { return "now" }
        if s < 60 { return "\(s)s" }
        if s < 3600 { return "\(s / 60)m" }
        if s < 86400 { return "\(s / 3600)h" }
        return "\(s / 86400)d"
    }
}

// MARK: - Surfaces

struct GlassCard: ViewModifier {
    var tint: Color = Neon.cyan
    var glow = false
    var radius: CGFloat = 24
    var padding: CGFloat = 16

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
        content
            .padding(padding)
            .background {
                ZStack {
                    shape.fill(.ultraThinMaterial)
                    shape.fill(Color.black.opacity(0.35))
                    shape.fill(LinearGradient(colors: [tint.opacity(glow ? 0.18 : 0.08), .clear],
                                              startPoint: .topLeading, endPoint: .bottomTrailing))
                }
            }
            .overlay {
                shape.strokeBorder(
                    LinearGradient(colors: [.white.opacity(0.22), tint.opacity(glow ? 0.75 : 0.12), .white.opacity(0.03)],
                                   startPoint: .topLeading, endPoint: .bottomTrailing),
                    lineWidth: glow ? 1.3 : 1
                )
            }
            .shadow(color: glow ? tint.opacity(0.4) : .black.opacity(0.45), radius: glow ? 22 : 14, y: glow ? 0 : 8)
    }
}

extension View {
    func glass(tint: Color = Neon.cyan, glow: Bool = false, radius: CGFloat = 24, padding: CGFloat = 16) -> some View {
        modifier(GlassCard(tint: tint, glow: glow, radius: radius, padding: padding))
    }

    func neonGlow(_ color: Color, radius: CGFloat = 10) -> some View {
        shadow(color: color.opacity(0.7), radius: radius / 2).shadow(color: color.opacity(0.35), radius: radius)
    }
}

struct AuroraBackground: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var drift = false

    var body: some View {
        ZStack {
            Neon.bg
            Circle()
                .fill(Neon.cyan.opacity(0.22))
                .frame(width: 420, height: 420)
                .blur(radius: 120)
                .offset(x: drift ? 120 : -140, y: drift ? -300 : -220)
            Circle()
                .fill(Neon.green.opacity(0.16))
                .frame(width: 380, height: 380)
                .blur(radius: 120)
                .offset(x: drift ? -130 : 110, y: drift ? 120 : 260)
            Circle()
                .fill(Neon.violet.opacity(0.16))
                .frame(width: 340, height: 340)
                .blur(radius: 130)
                .offset(x: drift ? 150 : -60, y: drift ? 380 : 40)
            GridLines().opacity(0.6)
        }
        .onAppear {
            guard !reduceMotion else { return }
            withAnimation(.easeInOut(duration: 14).repeatForever(autoreverses: true)) { drift = true }
        }
    }
}

private struct GridLines: View {
    var body: some View {
        Canvas { ctx, size in
            var p = Path()
            let step: CGFloat = 28
            stride(from: 0, through: size.width, by: step).forEach { x in
                p.move(to: CGPoint(x: x, y: 0)); p.addLine(to: CGPoint(x: x, y: size.height))
            }
            stride(from: 0, through: size.height, by: step).forEach { y in
                p.move(to: CGPoint(x: 0, y: y)); p.addLine(to: CGPoint(x: size.width, y: y))
            }
            ctx.stroke(p, with: .color(.white.opacity(0.03)), lineWidth: 0.5)
        }
        .mask(LinearGradient(colors: [.white, .white.opacity(0.2)], startPoint: .top, endPoint: .bottom))
    }
}

// MARK: - Atoms

struct SectionLabel: View {
    let text: String
    var color: Color = Neon.cyan
    var trailing: String?

    var body: some View {
        HStack(spacing: 8) {
            Text(text).font(.tag(11, .heavy)).tracking(2.2).foregroundStyle(color)
            Rectangle()
                .fill(LinearGradient(colors: [color.opacity(0.45), .clear], startPoint: .leading, endPoint: .trailing))
                .frame(height: 1)
            if let trailing {
                Text(trailing).font(.tag(10)).foregroundStyle(Neon.faint)
            }
        }
    }
}

struct Chip: View {
    let text: String
    var color: Color = Neon.cyan
    var filled = false

    var body: some View {
        Text(text)
            .font(.tag(9, .heavy))
            .tracking(1)
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .foregroundStyle(filled ? .black : color)
            .background(filled ? AnyShapeStyle(color) : AnyShapeStyle(color.opacity(0.14)), in: Capsule())
            .overlay(Capsule().strokeBorder(color.opacity(filled ? 0 : 0.35)))
    }
}

struct PulseDot: View {
    let color: Color
    var size: CGFloat = 8
    var pulsing = true
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var on = false

    var body: some View {
        Circle()
            .fill(color)
            .frame(width: size, height: size)
            .neonGlow(color, radius: 6)
            .overlay {
                if pulsing && !reduceMotion {
                    Circle().stroke(color, lineWidth: 1.2)
                        .scaleEffect(on ? 2.6 : 1)
                        .opacity(on ? 0 : 0.9)
                }
            }
            .onAppear {
                withAnimation(.easeOut(duration: 1.5).repeatForever(autoreverses: false)) { on = true }
            }
    }
}

struct Stat: View {
    let label: String
    let value: String
    var color: Color = .white
    var size: CGFloat = 16

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(label).font(.tag(9)).tracking(1.2).foregroundStyle(Neon.faint)
            Text(value).font(.display(size, .bold)).foregroundStyle(color).lineLimit(1).minimumScaleFactor(0.7)
        }
        .accessibilityElement(children: .combine)
    }
}

struct Meter: View {
    let label: String
    let value: Double
    let limit: Double
    let display: String
    var warnAt = 0.6

    private var fraction: Double { limit > 0 ? min(max(value / limit, 0), 1) : 0 }
    private var color: Color { fraction >= 0.9 ? Neon.red : (fraction >= warnAt ? Neon.amber : Neon.green) }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(label).font(.tag(10)).tracking(1.2).foregroundStyle(Neon.dim)
                Spacer()
                Text(display).font(.display(13, .bold)).foregroundStyle(color)
            }
            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Capsule().fill(Color.white.opacity(0.07))
                    Capsule()
                        .fill(LinearGradient(colors: [color.opacity(0.6), color], startPoint: .leading, endPoint: .trailing))
                        .frame(width: max(6, geo.size.width * fraction))
                        .neonGlow(color, radius: 6)
                }
            }
            .frame(height: 6)
            .animation(.snappy, value: fraction)
            .accessibilityHidden(true)
        }
        .accessibilityElement(children: .combine)
    }
}

struct NeonSwitch: View {
    let isOn: Bool
    var label = ""
    var busy = false
    var color: Color = Neon.green
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            ZStack(alignment: isOn ? .trailing : .leading) {
                Capsule()
                    .fill(isOn ? color.opacity(0.28) : Color.white.opacity(0.08))
                    .overlay(Capsule().strokeBorder(isOn ? color.opacity(0.8) : Neon.line))
                    .frame(width: 54, height: 30)
                Circle()
                    .fill(isOn ? color : Color.white.opacity(0.5))
                    .frame(width: 24, height: 24)
                    .padding(3)
                    .neonGlow(isOn ? color : .clear, radius: 8)
                    .overlay {
                        if busy { ProgressView().controlSize(.mini).tint(.black) }
                    }
            }
            .animation(.spring(response: 0.3, dampingFraction: 0.7), value: isOn)
        }
        .buttonStyle(.plain)
        .disabled(busy)
        .accessibilityLabel(label)
        .accessibilityValue(busy ? "Updating" : (isOn ? "On" : "Off"))
        .accessibilityAddTraits(.isToggle)
    }
}

struct NeonButton: View {
    let title: String
    var icon: String?
    var color: Color = Neon.cyan
    var filled = false
    var busy = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                if busy {
                    ProgressView().controlSize(.small).tint(filled ? .black : color)
                } else if let icon {
                    Image(systemName: icon).font(.system(size: 12, weight: .bold))
                }
                Text(title).font(.tag(11, .heavy)).tracking(1.2)
            }
            .foregroundStyle(filled ? .black : color)
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity)
            .background(filled ? AnyShapeStyle(color) : AnyShapeStyle(color.opacity(0.12)), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(color.opacity(filled ? 0 : 0.45)))
            .neonGlow(filled ? color : .clear, radius: 10)
        }
        .buttonStyle(PressScale())
        .disabled(busy)
    }
}

struct PressScale: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.96 : 1)
            .animation(.spring(response: 0.25, dampingFraction: 0.6), value: configuration.isPressed)
    }
}

struct NeonStepper: View {
    let label: String
    let value: Double
    let step: Double
    let range: ClosedRange<Double>
    let format: (Double) -> String
    var busy = false
    let onChange: (Double) -> Void

    var body: some View {
        HStack {
            Text(label).font(.tag(10)).tracking(1.2).foregroundStyle(Neon.dim)
            Spacer()
            button("minus", value - step)
            Text(format(value))
                .font(.display(15, .bold))
                .frame(minWidth: 70)
                .opacity(busy ? 0.4 : 1)
            button("plus", value + step)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(label.capitalized)
        .accessibilityValue(format(value))
        .accessibilityAdjustableAction { direction in
            guard !busy else { return }
            let next = direction == .increment ? value + step : value - step
            let clamped = min(max(next, range.lowerBound), range.upperBound)
            if clamped != value { onChange((clamped * 100).rounded() / 100) }
        }
    }

    private func button(_ icon: String, _ next: Double) -> some View {
        let clamped = min(max(next, range.lowerBound), range.upperBound)
        let disabled = busy || clamped == value
        return Button {
            onChange((clamped * 100).rounded() / 100)
        } label: {
            Image(systemName: icon)
                .font(.system(size: 12, weight: .heavy))
                .frame(width: 32, height: 32)
                .background(Neon.cyan.opacity(disabled ? 0.04 : 0.14), in: Circle())
                .overlay(Circle().strokeBorder(Neon.cyan.opacity(disabled ? 0.1 : 0.4)))
                .foregroundStyle(disabled ? Neon.faint : Neon.cyan)
                .frame(width: 44, height: 44)
                .contentShape(Circle())
        }
        .buttonStyle(PressScale())
        .disabled(disabled)
    }
}

/// Fades scrolling content out under the status bar; these screens have no navigation bar to provide a scroll edge.
struct StatusBarScrim: View {
    var body: some View {
        // The reader starts below the status bar and reports its inset; shift the gradient up by that inset so it covers
        // the status bar plus a short fade. (.ignoresSafeArea() on the reader would zero the inset instead.)
        GeometryReader { geo in
            let inset = geo.safeAreaInsets.top
            let fade: CGFloat = 20
            LinearGradient(stops: [
                .init(color: Neon.bg, location: 0),
                .init(color: Neon.bg.opacity(0.92), location: inset / (inset + fade)),
                .init(color: Neon.bg.opacity(0), location: 1),
            ], startPoint: .top, endPoint: .bottom)
            .frame(height: inset + fade)
            .offset(y: -inset)
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

// MARK: - Liquid Glass (navigation layer only; content cards keep the neon material)

extension View {
    /// Floating tab bar: interactive Regular Liquid Glass on iOS 26+, the neon material capsule before that.
    @ViewBuilder func tabBarSurface() -> some View {
        if #available(iOS 26, *) {
            glassEffect(.regular.interactive(), in: .capsule)
        } else {
            background(.ultraThinMaterial, in: Capsule())
                .background(Color.black.opacity(0.4), in: Capsule())
                .overlay(Capsule().strokeBorder(LinearGradient(colors: [.white.opacity(0.25), .white.opacity(0.04)], startPoint: .top, endPoint: .bottom)))
                .shadow(color: .black.opacity(0.6), radius: 20, y: 10)
        }
    }

    /// Transient overlays (toasts): Regular glass with a light status tint on iOS 26+.
    @ViewBuilder func overlaySurface(tint: Color, radius: CGFloat) -> some View {
        if #available(iOS 26, *) {
            padding(14).glassEffect(.regular.tint(tint.opacity(0.25)), in: .rect(cornerRadius: radius))
        } else {
            glass(tint: tint, glow: true, radius: radius, padding: 14)
        }
    }

    /// Soft scroll edge where content passes under the floating tab bar. (The top has no bar, so StatusBarScrim covers it.)
    @ViewBuilder func softBottomScrollEdge() -> some View {
        if #available(iOS 26, *) {
            scrollEdgeEffectStyle(.soft, for: .bottom)
        } else {
            self
        }
    }
}
