import Foundation

/// The files every Rachel app shares: the logo and the typefaces.
public enum BrandAssets {
    /// The full color ribbon, for light and dark backgrounds.
    public static var logo: URL? { file("logo.svg") }
    /// The ribbon as a single shape, for places that color it themselves such as the menu bar.
    public static var monochromeLogo: URL? { file("logo-mono.svg") }

    /// Looked up by hand, because the generated `Bundle.module` stops the app when the files are
    /// missing. Losing a typeface is no reason to quit.
    static func file(_ path: String) -> URL? { folder?.appendingPathComponent(path) }

    private final class Marker {}
    private static let folder: URL? = {
        let places = [
            Bundle.main.resourceURL,  // an installed app
            Bundle.main.bundleURL,  // `swift run`
            Bundle(for: Marker.self).bundleURL.deletingLastPathComponent(),  // `swift test`
        ]
        return places.compactMap { $0?.appendingPathComponent("Rachel_RachelBrand.bundle/Assets") }
            .first { FileManager.default.fileExists(atPath: $0.path) }
    }()
}
