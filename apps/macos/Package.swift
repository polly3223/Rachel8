// swift-tools-version: 6.0
import PackageDescription

var products: [Product] = [
    .library(name: "RachelCore", targets: ["RachelCore"])
]

var targets: [Target] = [
    .target(name: "RachelCore"),
    .testTarget(
        name: "RachelCoreTests", dependencies: ["RachelCore"], resources: [.copy("Fixtures")]),
]

// The rest needs Apple frameworks. Leaving it out elsewhere lets the shared core build and test anywhere.
#if os(macOS)
products.append(.library(name: "RachelBrand", targets: ["RachelBrand"]))
products.append(.executable(name: "RachelMac", targets: ["RachelMac"]))
targets.append(contentsOf: [
    // The logo and typefaces, without AppKit, so an iPhone app can use the same ones.
    .target(name: "RachelBrand", resources: [.copy("Assets")]),
    .testTarget(name: "RachelBrandTests", dependencies: ["RachelBrand"]),
    .executableTarget(
        name: "RachelMac",
        dependencies: ["RachelBrand", "RachelCore"],
        linkerSettings: [
            .linkedFramework("AppKit"),
            .linkedFramework("AVFoundation"),
            .linkedFramework("Carbon"),
            .linkedFramework("PDFKit"),
            .linkedFramework("UserNotifications"),
            .linkedFramework("WebKit"),
        ]
    ),
])
#endif

let package = Package(
    name: "Rachel",
    // Phase 3 adds .iOS(.v18) here; RachelCore already avoids AppKit.
    platforms: [.macOS(.v15)],
    products: products,
    targets: targets,
    swiftLanguageModes: [.v6]
)
