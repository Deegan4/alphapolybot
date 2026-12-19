import SwiftUI

/// Press and hold to fire. Used for the kill switch so it can't be hit by accident.
struct HoldButton: View {
    let title: String
    let subtitle: String
    let icon: String
    let color: Color
    var duration: Double = 1.3
    let action: () -> Void

    @State private var progress: Double = 0
    @State private var holding = false

    var body: some View {
        ZStack {
            Circle()
                .fill(color.opacity(holding ? 0.3 : 0.14))
                .overlay(Circle().strokeBorder(color.opacity(0.4), lineWidth: 1))
            Circle()
                .trim(from: 0, to: progress)
                .stroke(color, style: StrokeStyle(lineWidth: 5, lineCap: .round))
                .rotationEffect(.degrees(-90))
                .padding(4)
                .neonGlow(color, radius: 10)
            VStack(spacing: 4) {
                Image(systemName: icon).font(.system(size: 26, weight: .black))
                Text(title).font(.tag(10, .heavy)).tracking(1.5)
                Text(subtitle).font(.tag(8)).foregroundStyle(color.opacity(0.7))
            }
            .foregroundStyle(color)
        }
        .frame(width: 128, height: 128)
        .scaleEffect(holding ? 0.94 : 1)
        .animation(.spring(response: 0.3, dampingFraction: 0.6), value: holding)
        .contentShape(Circle())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(title.capitalized)
        .accessibilityHint("Press and hold to confirm.")
        .accessibilityAddTraits(.isButton)
        .accessibilityAction(named: title.capitalized) {
            UINotificationFeedbackGenerator().notificationOccurred(.warning)
            action()
        }
        .onLongPressGesture(minimumDuration: duration, maximumDistance: 40) {
            UINotificationFeedbackGenerator().notificationOccurred(.warning)
            withAnimation(.easeOut(duration: 0.3)) { progress = 0 }
            holding = false
            action()
        } onPressingChanged: { pressing in
            holding = pressing
            if pressing {
                UIImpactFeedbackGenerator(style: .rigid).impactOccurred()
                withAnimation(.linear(duration: duration)) { progress = 1 }
            } else {
                withAnimation(.easeOut(duration: 0.25)) { progress = 0 }
            }
        }
    }
}

/// Drag the knob to the end to confirm. Used for manual trades.
struct SlideToConfirm: View {
    let title: String
    let color: Color
    var disabled = false
    let action: () -> Void

    @State private var offset: CGFloat = 0
    @State private var fired = false
    private let knob: CGFloat = 56

    var body: some View {
        GeometryReader { geo in
            let maxX = geo.size.width - knob - 8
            ZStack(alignment: .leading) {
                Capsule()
                    .fill(color.opacity(disabled ? 0.06 : 0.14))
                    .overlay(Capsule().strokeBorder(color.opacity(disabled ? 0.15 : 0.5)))
                Capsule()
                    .fill(color.opacity(0.35))
                    .frame(width: offset + knob + 8)
                Text(title)
                    .font(.tag(12, .heavy))
                    .tracking(2)
                    .foregroundStyle(color.opacity(disabled ? 0.3 : 0.9))
                    .frame(maxWidth: .infinity)
                    .opacity(1 - Double(offset / max(maxX, 1)) * 0.8)
                Circle()
                    .fill(disabled ? Color.white.opacity(0.15) : color)
                    .frame(width: knob, height: knob)
                    .overlay(Image(systemName: fired ? "checkmark" : "chevron.right.2").font(.system(size: 18, weight: .black)).foregroundStyle(.black))
                    .neonGlow(disabled ? .clear : color, radius: 12)
                    .padding(4)
                    .offset(x: offset)
                    .gesture(
                        DragGesture()
                            .onChanged { v in
                                guard !disabled, !fired else { return }
                                offset = min(max(0, v.translation.width), maxX)
                            }
                            .onEnded { _ in
                                guard !disabled, !fired else { return }
                                if offset > maxX * 0.88 {
                                    fire(maxX)
                                } else {
                                    withAnimation(.spring(response: 0.35, dampingFraction: 0.7)) { offset = 0 }
                                }
                            }
                    )
            }
        }
        .frame(height: 64)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(title.capitalized)
        .accessibilityAddTraits(.isButton)
        .accessibilityHint(disabled ? "Unavailable." : "Double-tap to confirm.")
        .accessibilityAction {
            guard !disabled, !fired else { return }
            fire(nil)
        }
    }

    private func fire(_ maxX: CGFloat?) {
        fired = true
        if let maxX { withAnimation(.spring) { offset = maxX } }
        UINotificationFeedbackGenerator().notificationOccurred(.success)
        action()
    }
}

struct ToastView: View {
    let toast: BridgeClient.Toast

    private var color: Color {
        switch toast.kind {
        case .trade: return Neon.cyan
        case .success: return Neon.green
        case .error: return Neon.red
        case .info: return Neon.violet
        }
    }

    private var icon: String {
        switch toast.kind {
        case .trade: return "bolt.fill"
        case .success: return "checkmark.circle.fill"
        case .error: return "exclamationmark.triangle.fill"
        case .info: return "info.circle.fill"
        }
    }

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: icon)
                .font(.system(size: 18, weight: .bold))
                .foregroundStyle(color)
                .neonGlow(color, radius: 8)
            VStack(alignment: .leading, spacing: 2) {
                Text(toast.title).font(.ui(14, .heavy))
                if let d = toast.detail {
                    Text(d).font(.ui(12, .medium)).foregroundStyle(Neon.dim).lineLimit(2)
                }
            }
            Spacer(minLength: 0)
        }
        .overlaySurface(tint: color, radius: 18)
        .padding(.horizontal, 16)
    }
}

struct EmptyState: View {
    let icon: String
    let title: String
    let detail: String

    var body: some View {
        VStack(spacing: 10) {
            Image(systemName: icon)
                .font(.system(size: 34, weight: .light))
                .foregroundStyle(Neon.cyan.opacity(0.7))
                .neonGlow(Neon.cyan, radius: 10)
            Text(title).font(.ui(16, .bold))
            Text(detail).font(.ui(13, .medium)).foregroundStyle(Neon.dim).multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 30)
        .glass()
    }
}
