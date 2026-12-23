import CoreText
import SwiftUI

/// One font file of the brand typefaces, named by its PostScript name.
public enum BrandFont: String, CaseIterable, Sendable {
    case regular = "Geist-Regular"
    case italic = "Geist-Italic"
    case medium = "Geist-Medium"
    case semibold = "Geist-SemiBold"
    case bold = "Geist-Bold"
    case mono = "GeistMono-Regular"
    case monoMedium = "GeistMono-Medium"

    /// The fonts that really loaded. Reading this the first time registers them for this app only,
    /// nothing is installed on the device.
    public static let available: Set<BrandFont> = Set(allCases.filter { $0.register() })

    private func register() -> Bool {
        guard let url = BrandAssets.file("Fonts/\(rawValue).ttf") else { return false }
        // This also fails when the font is registered already, so ask for the font itself.
        CTFontManagerRegisterFontsForURL(url as CFURL, .process, nil)
        return CTFontCopyPostScriptName(CTFontCreateWithName(rawValue as CFString, 12, nil)) as String
            == rawValue
    }
}

/// Every font in the app: Geist for reading, Geist Mono for code, keys, times and numbers. Without the
/// font files each of them becomes the matching system font.
public enum Typography {
    public static func text(_ size: CGFloat, _ weight: Font.Weight = .regular) -> Font {
        let font: BrandFont =
            switch weight {
            case .medium: .medium
            case .semibold: .semibold
            case .bold: .bold
            default: .regular
            }
        return custom(font, size) ?? .system(size: size, weight: weight)
    }

    /// All characters have the same width, so changing numbers never move what is beside them.
    public static func mono(_ size: CGFloat, _ weight: Font.Weight = .regular) -> Font {
        custom(weight == .regular ? .mono : .monoMedium, size)
            ?? .system(size: size, weight: weight, design: .monospaced)
    }

    public static func math(_ size: CGFloat) -> Font { .system(size: size, design: .serif) }

    /// System symbols are drawn in the system font whatever surrounds them.
    public static func symbol(_ size: CGFloat, _ weight: Font.Weight = .regular) -> Font {
        .system(size: size, weight: weight)
    }

    /// For text views outside SwiftUI.
    public static func platformText(_ size: CGFloat) -> CTFont? {
        guard BrandFont.available.contains(.regular) else { return nil }
        return CTFontCreateWithName(BrandFont.regular.rawValue as CFString, size, nil)
    }

    private static func custom(_ font: BrandFont, _ size: CGFloat) -> Font? {
        BrandFont.available.contains(font) ? .custom(font.rawValue, fixedSize: size) : nil
    }
}

extension View {
    /// A title or heading. Large letters need a little less space between them.
    public func titleFont(_ size: CGFloat) -> some View {
        font(Typography.text(size, .semibold)).tracking(size * -0.018)
    }
}
