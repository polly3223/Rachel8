import CoreText
import Foundation
import Testing

@testable import RachelBrand

@Suite struct BrandTests {
    @Test func everyFontLoads() {
        #expect(BrandFont.available == Set(BrandFont.allCases))
    }

    @Test func theFamiliesAreGeist() throws {
        // Reading this registers the fonts, which the app always does first.
        try #require(!BrandFont.available.isEmpty)
        let families = BrandFont.allCases.map {
            CTFontCopyFamilyName(CTFontCreateWithName($0.rawValue as CFString, 12, nil)) as String
        }
        #expect(Set(families) == ["Geist", "Geist Mono"])
        let text = try #require(Typography.platformText(14))
        #expect(CTFontCopyPostScriptName(text) as String == "Geist-Regular")
    }

    @Test(arguments: ["logo.svg", "logo-mono.svg", "favicon.svg", "Fonts/OFL.txt"])
    func theFilesAreBundled(_ name: String) throws {
        let url = try #require(BrandAssets.file(name))
        #expect(try !Data(contentsOf: url).isEmpty)
    }
}
