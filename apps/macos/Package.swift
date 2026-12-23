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

// The desktop app needs AppKit. Leaving it out elsewhere lets the shared core build and test anywhere.
#if os(macOS)
products.append(.executable(name: "RachelMac", targets: ["RachelMac"]))
targets.append(
    .executableTarget(
        name: "RachelMac",
        dependencies: ["RachelCore"],
        linkerSettings: [
            .linkedFramework("AppKit"),
            .linkedFramework("AVFoundation"),
            .linkedFramework("Carbon"),
            .linkedFramework("PDFKit"),
            .linkedFramework("UserNotifications"),
            .linkedFramework("WebKit"),
        ]
    )
)
#endif

let package = Package(
    name: "Rachel",
    // Phase 3 adds .iOS(.v18) here; RachelCore already avoids AppKit.
    platforms: [.macOS(.v15)],
    products: products,
    targets: targets,
    swiftLanguageModes: [.v6]
)
