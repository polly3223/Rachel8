import AppKit
import RachelBrand
import SwiftUI

/// The whole visual language in one place: cool neutrals and the blue of the ribbon, used sparingly.
enum Theme {
    // Blue. The full color fills buttons and switches; text and thin lines need a lighter one on dark.
    static let accent = Color(light: 0x0077D6, dark: 0x0086EE)
    static let accentHover = Color(light: 0x0086EE, dark: 0x289CF6)
    static let accentText = Color(light: 0x0077D6, dark: 0x3BA4F7)
    /// Sound: the played part of a waveform and the level while recording.
    static let waveform = Color(light: 0x0086EE, dark: 0x4FB3FF)
    /// Text and symbols drawn on top of the accent.
    static let onAccent = Color.white
    /// Selected rows and tabs, and the bubbles of the person using the app.
    static let wash = Color(light: 0x0086EE, 0.10, dark: 0x0086EE, 0.16)
    static let washLine = Color(light: 0x0086EE, 0.22, dark: 0x0086EE, 0.35)

    static let ink = Color(light: 0x0A0B0E, dark: 0xFFFFFF)
    static let secondary = Color(light: 0x4B5563, dark: 0xD1D5DB)
    /// Timestamps and other details that should be readable, but never first.
    static let faint = Color(light: 0x6B7280, dark: 0x9CA3AF)

    static let canvas = Color(light: 0xFFFFFF, dark: 0x08090C)
    static let pane = Color(light: 0xF5F7FA, dark: 0x0F1116)
    static let raised = Color(light: 0xFFFFFF, dark: 0x13161D)
    static let bubble = Color(light: 0xF5F7FA, dark: 0x13161D)
    /// Code sits below the bubble it belongs to.
    static let well = Color(light: 0xFFFFFF, dark: 0x07080B)

    static let hairline = Color(light: 0x0F172A, 0.09, dark: 0xFFFFFF, 0.10)
    /// The edge of things that float above the page.
    static let outline = Color(light: 0x0F172A, 0.13, dark: 0xFFFFFF, 0.16)
    static let fill = Color(light: 0x0F172A, 0.05, dark: 0xFFFFFF, 0.06)
    static let hover = Color(light: 0x0F172A, 0.045, dark: 0xFFFFFF, 0.06)
    static let pressed = Color(light: 0x0F172A, 0.10, dark: 0xFFFFFF, 0.12)
    /// The empty part of a meter or waveform.
    static let track = Color(light: 0x0F172A, 0.12, dark: 0xFFFFFF, 0.16)
    /// Dims the window behind something that wants all the attention.
    static let scrim = Color(light: 0x0F172A, 0.14, dark: 0x000000, 0.45)

    // The light versions are darker, so small text and symbols stay readable on white.
    static let positive = Color(light: 0x059669, dark: 0x34D399)
    static let caution = Color(light: 0xB45309, dark: 0xF59E0B)
    static let negative = Color(light: 0xDC2626, dark: 0xEF4444)
    /// Meters are large enough for the plain colors.
    static let cautionFill = Color(light: 0xF59E0B, dark: 0xF59E0B)
    static let negativeFill = Color(light: 0xEF4444, dark: 0xEF4444)

    static let codeInk = Color(light: 0x1F2937, dark: 0xE5E7EB)
    static let codeKeyword = Color(light: 0x7C3AED, dark: 0xB7A6FF)
    static let codeString = Color(light: 0x047857, dark: 0x7DDDB4)
    static let codeNumber = Color(light: 0xB45309, dark: 0xF3C077)
    static let codeType = Color(light: 0x0077D6, dark: 0x4FB3FF)

    static let message = Typography.text(14)
    static let row = Typography.text(13)
    static let rowMedium = Typography.text(13, .medium)
    static let rowStrong = Typography.text(13, .semibold)
    static let detail = Typography.text(11.5)
    static let sectionTitle = Typography.text(11.5, .semibold)
    /// Times, counts and percentages.
    static let number = Typography.mono(11)
    static let code = Typography.mono(12.5)

    static let headerHeight: CGFloat = 52
    static let readingWidth: CGFloat = 760
    static let resize = Animation.smooth(duration: 0.28)
}

extension Color {
    fileprivate init(light: UInt32, _ lightAlpha: Double = 1, dark: UInt32, _ darkAlpha: Double = 1) {
        self.init(
            nsColor: NSColor(name: nil) { appearance in
                let isDark = appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
                let value = isDark ? dark : light
                return NSColor(
                    srgbRed: CGFloat((value >> 16) & 0xFF) / 255,
                    green: CGFloat((value >> 8) & 0xFF) / 255, blue: CGFloat(value & 0xFF) / 255,
                    alpha: isDark ? darkAlpha : lightAlpha)
            })
    }
}

extension View {
    /// What every window starts from. Quieter text names `Theme.secondary` or `Theme.faint`, because
    /// SwiftUI's own `.secondary` is a plain gray.
    func rachelStyle() -> some View {
        font(Theme.row)
            .foregroundStyle(Theme.ink)
            .tint(Theme.accent)
    }
}

/// A plain text field with its hint in the app's own color. The system draws a prompt in a gray
/// that no style can change, and that is hard to read on white.
struct HintedField: View {
    let title: String
    let hint: String
    @Binding var text: String
    var axis = Axis.horizontal

    var body: some View {
        TextField(title, text: $text, prompt: Text(verbatim: ""), axis: axis)
            .textFieldStyle(.plain)
            .accessibilityHint(hint)
            .overlay(alignment: .leading) {
                if text.isEmpty {
                    Text(hint)
                        .foregroundStyle(Theme.faint)
                        .lineLimit(1)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                }
            }
    }
}

/// The ribbon, drawn from the vector file at any size.
struct RibbonMark: View {
    let size: CGFloat

    private static let image = BrandAssets.logo.flatMap(NSImage.init(contentsOf:))

    var body: some View {
        if let image = Self.image {
            Image(nsImage: image).resizable().frame(width: size, height: size).accessibilityHidden(true)
        }
    }
}

/// System vibrancy, which SwiftUI materials do not offer for content behind the window.
struct VisualEffect: NSViewRepresentable {
    let material: NSVisualEffectView.Material
    var blending = NSVisualEffectView.BlendingMode.behindWindow

    func makeNSView(context: Context) -> NSVisualEffectView {
        let view = NSVisualEffectView()
        view.material = material
        view.blendingMode = blending
        view.state = .followsWindowActiveState
        return view
    }

    func updateNSView(_ view: NSVisualEffectView, context: Context) {}
}

/// The page color easing in, so scrolled content disappears instead of being cut by an edge.
struct EdgeFade: View {
    /// The side where nothing shows through any more.
    let solid: UnitPoint

    var body: some View {
        LinearGradient(
            stops: (0...8).map { step in
                let t = Double(step) / 8
                return .init(color: Theme.canvas.opacity(t * t * (3 - 2 * t)), location: t)
            }, startPoint: solid == .top ? .bottom : .top, endPoint: solid)
    }
}

struct Hairline: View {
    var body: some View { Rectangle().fill(Theme.hairline).frame(height: 1) }
}

// MARK: - Buttons

/// A borderless symbol that only shows its shape under the pointer.
struct IconButtonStyle: ButtonStyle {
    var size: CGFloat = 28
    var isActive = false

    func makeBody(configuration: Configuration) -> some View {
        Content(configuration: configuration, size: size, isActive: isActive)
    }

    private struct Content: View {
        let configuration: Configuration
        let size: CGFloat
        let isActive: Bool
        @Environment(\.isEnabled) private var isEnabled
        @State private var isHovering = false

        var body: some View {
            configuration.label
                .labelStyle(.iconOnly)
                .font(Typography.symbol(size * 0.5, .medium))
                .foregroundStyle(foreground)
                .frame(width: size, height: size)
                .background(background, in: .rect(cornerRadius: size * 0.28))
                .contentShape(.rect)
                .opacity(isEnabled ? 1 : 0.4)
                .onHover { isHovering = $0 }
                .animation(.easeOut(duration: 0.12), value: isHovering)
        }

        private var foreground: Color {
            isActive ? Theme.accentText : isHovering ? Theme.ink : Theme.faint
        }

        private var background: Color {
            if configuration.isPressed { return Theme.pressed }
            return isActive ? Theme.wash : isHovering ? Theme.hover : .clear
        }
    }
}

/// The filled circle used for the one main action in a bar.
struct RoundButtonStyle: ButtonStyle {
    var size: CGFloat = 28
    var isProminent = true

    func makeBody(configuration: Configuration) -> some View {
        Hovering { isHovering in
            configuration.label
                .labelStyle(.iconOnly)
                .font(Typography.symbol(size * 0.46, .bold))
                .foregroundStyle(isProminent ? Theme.onAccent : Theme.ink)
                .frame(width: size, height: size)
                .background(
                    isProminent ? (isHovering ? Theme.accentHover : Theme.accent) : Theme.pressed,
                    in: .circle
                )
                .contentShape(.circle)
                .opacity(configuration.isPressed ? 0.75 : 1)
        }
    }
}

/// The one action of a whole screen. `.plain` would fade it when disabled until it cannot be read.
struct WideButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        Hovering { isHovering in
            configuration.label
                .font(Typography.text(14, .semibold))
                .foregroundStyle(isEnabled ? Theme.onAccent : Theme.faint)
                .frame(maxWidth: .infinity)
                .frame(height: 38)
                .background(
                    !isEnabled ? Theme.fill : isHovering ? Theme.accentHover : Theme.accent,
                    in: .rect(cornerRadius: 10)
                )
                .contentShape(.rect)
                .opacity(configuration.isPressed ? 0.8 : 1)
        }
    }
}

/// Tells its content whether the pointer is over it. Button styles cannot keep state themselves.
struct Hovering<Content: View>: View {
    @ViewBuilder let content: (Bool) -> Content
    @Environment(\.isEnabled) private var isEnabled
    @State private var isHovering = false

    var body: some View { content(isHovering && isEnabled).onHover { isHovering = $0 } }
}

/// A small round button that floats over the page. The whole circle takes the click: a frame or
/// background added outside the button would only look clickable.
struct FloatingButtonStyle: ButtonStyle {
    let size: CGFloat

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .labelStyle(.iconOnly)
            .font(Typography.symbol(12, .semibold))
            .foregroundStyle(configuration.isPressed ? Theme.ink : Theme.secondary)
            .frame(width: size, height: size)
            .background(Theme.raised, in: .circle)
            .floating(cornerRadius: size / 2, shadow: 0.12)
            .contentShape(.circle)
    }
}

struct QuietButtonStyle: ButtonStyle {
    enum Role { case normal, prominent, destructive }
    var role = Role.normal

    func makeBody(configuration: Configuration) -> some View {
        Content(configuration: configuration, role: role)
    }

    private struct Content: View {
        let configuration: Configuration
        let role: Role
        @Environment(\.isEnabled) private var isEnabled
        @State private var isHovering = false

        var body: some View {
            configuration.label
                .font(Typography.text(12, .medium))
                .lineLimit(1)
                .foregroundStyle(foreground)
                .padding(.horizontal, 10)
                .frame(height: 24)
                .background(background, in: .rect(cornerRadius: 7))
                .contentShape(.rect)
                .opacity(configuration.isPressed ? 0.7 : 1)
                .onHover { isHovering = $0 }
        }

        private var foreground: Color {
            guard isEnabled else { return Theme.faint }
            return switch role {
            case .normal: Theme.ink
            case .prominent: Theme.onAccent
            case .destructive: Theme.negative
            }
        }

        private var background: Color {
            if role == .prominent && isEnabled { return isHovering ? Theme.accentHover : Theme.accent }
            return isHovering && isEnabled ? Theme.pressed : Theme.fill
        }
    }
}

extension ButtonStyle where Self == IconButtonStyle {
    static var icon: IconButtonStyle { IconButtonStyle() }
    static func icon(size: CGFloat = 28, isActive: Bool = false) -> IconButtonStyle {
        IconButtonStyle(size: size, isActive: isActive)
    }
}

extension ButtonStyle where Self == QuietButtonStyle {
    static var quiet: QuietButtonStyle { QuietButtonStyle() }
    static func quiet(_ role: QuietButtonStyle.Role) -> QuietButtonStyle { QuietButtonStyle(role: role) }
}

// MARK: - Panels

/// A titled group. Space separates it from its neighbors, not lines or boxes.
struct PaneSection<Content: View, Accessory: View>: View {
    let title: String
    @ViewBuilder let content: Content
    @ViewBuilder let accessory: Accessory

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Text(title).font(Theme.sectionTitle).foregroundStyle(Theme.faint)
                    .accessibilityAddTraits(.isHeader)
                Spacer(minLength: 0)
                accessory
            }
            .padding(.horizontal, 10)
            .frame(minHeight: 22)
            content
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

extension PaneSection where Accessory == EmptyView {
    init(title: String, @ViewBuilder content: () -> Content) {
        self.init(title: title, content: content) { EmptyView() }
    }
}

/// Insets a row and highlights it under the pointer.
struct RowBackground: ViewModifier {
    var isHighlighted = false
    var verticalPadding: CGFloat = 7
    @State private var isHovering = false

    func body(content: Content) -> some View {
        content
            .padding(.horizontal, 10)
            .padding(.vertical, verticalPadding)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                isHighlighted ? Theme.wash : isHovering ? Theme.hover : .clear,
                in: .rect(cornerRadius: 8)
            )
            .contentShape(.rect)
            .onHover { isHovering = $0 }
    }
}

extension View {
    func paneRow(isHighlighted: Bool = false, verticalPadding: CGFloat = 7) -> some View {
        modifier(RowBackground(isHighlighted: isHighlighted, verticalPadding: verticalPadding))
    }

    /// Something that floats above the page: the composer, menus, banners.
    func floating(cornerRadius: CGFloat, shadow: Double = 0.08) -> some View {
        overlay {
            RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                .strokeBorder(Theme.outline)
        }
        .shadow(color: .black.opacity(shadow), radius: 14, y: 5)
    }
}

/// Breathes while something is running, and holds still when motion is reduced.
struct ActivityDot: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        BreathingDot(isMoving: !reduceMotion).frame(width: 7, height: 7).accessibilityHidden(true)
    }
}

/// Core Animation runs this outside the app. A SwiftUI effect that repeats redraws the window on every
/// frame, which costs a quarter of a processor core for as long as the work takes.
private struct BreathingDot: NSViewRepresentable {
    let isMoving: Bool

    func makeNSView(context: Context) -> DotView { DotView() }
    func updateNSView(_ view: DotView, context: Context) { view.isMoving = isMoving }

    final class DotView: NSView {
        var isMoving = false { didSet { if isMoving != oldValue { restart() } } }

        override var wantsUpdateLayer: Bool { true }

        override init(frame: NSRect) {
            super.init(frame: frame)
            wantsLayer = true
        }

        required init?(coder: NSCoder) { nil }

        /// Runs again when the appearance changes, with the right version of the color.
        override func updateLayer() {
            layer?.backgroundColor = NSColor(Theme.accentText).cgColor
            layer?.cornerRadius = bounds.height / 2
        }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            restart()
        }

        private func restart() {
            layer?.removeAllAnimations()
            guard isMoving, window != nil else { return }
            let breath = CABasicAnimation(keyPath: "opacity")
            breath.fromValue = 1
            breath.toValue = 0.35
            breath.duration = 1
            breath.autoreverses = true
            breath.repeatCount = .infinity
            breath.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
            breath.isRemovedOnCompletion = false
            layer?.add(breath, forKey: "breath")
        }
    }
}

/// Time since something started, ticking once a second.
struct ElapsedTime: View {
    let since: Int
    var size: CGFloat = 11

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            Text(context.date.timeIntervalSince(since.millisecondsDate).elapsed).font(Typography.mono(size))
        }
    }
}
