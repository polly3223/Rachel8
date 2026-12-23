// Draws the app icon from the shared logo, so there is no second artwork to keep in sync.
// Usage: swift make-icon.swift <logo.svg> <output.iconset>
import AppKit
import SwiftUI

func color(_ hex: UInt32, _ alpha: CGFloat = 1) -> CGColor {
    CGColor(
        srgbRed: CGFloat((hex >> 16) & 0xFF) / 255, green: CGFloat((hex >> 8) & 0xFF) / 255,
        blue: CGFloat(hex & 0xFF) / 255, alpha: alpha)
}

/// The ribbon on an obsidian tile, on the 1024 point grid Apple uses for Mac icons.
func draw(_ logo: NSImage, in context: CGContext, pixels: Int) {
    let area = CGRect(x: 100, y: 100, width: 824, height: 824)
    let tile = RoundedRectangle(cornerRadius: 186, style: .continuous).path(in: area).cgPath
    context.saveGState()
    context.setShadow(
        offset: CGSize(width: 0, height: -10 * CGFloat(pixels) / 1024),
        blur: 24 * CGFloat(pixels) / 1024, color: color(0x000000, 0.3))
    context.addPath(tile)
    context.setFillColor(color(0x08090C))
    context.fillPath()
    context.restoreGState()

    context.saveGState()
    context.addPath(tile)
    context.clip()
    let light = CGGradient(
        colorsSpace: CGColorSpace(name: CGColorSpace.sRGB),
        colors: [color(0x1B202B), color(0x08090C)] as CFArray, locations: [0, 1])!
    context.drawLinearGradient(
        light, start: CGPoint(x: 512, y: 924), end: CGPoint(x: 512, y: 260),
        options: [.drawsAfterEndLocation])
    // Half of the line falls outside the tile and is clipped away.
    context.addPath(tile)
    context.setStrokeColor(color(0xFFFFFF, 0.16))
    context.setLineWidth(pixels == 64 ? 32 : 14)
    context.strokePath()
    context.restoreGState()

    // Small icons all come from the 64 pixel image and need a larger mark to stay readable.
    let side: CGFloat = pixels == 64 ? 690 : 610
    logo.draw(in: CGRect(x: 512 - side / 2, y: 512 - side / 2, width: side, height: side))
}

guard CommandLine.arguments.count == 3, let logo = NSImage(contentsOfFile: CommandLine.arguments[1])
else {
    FileHandle.standardError.write(Data("usage: make-icon.swift <logo.svg> <output.iconset>\n".utf8))
    exit(64)
}
let folder = URL(fileURLWithPath: CommandLine.arguments[2])
try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
for points in [16, 32, 128, 256, 512] {
    for scale in [1, 2] {
        let pixels = points * scale
        // macOS 26 does not recognize the tile in 16 and 32 pixel images and puts them on a gray plate.
        // Without them it scales the 64 pixel image down.
        if pixels < 64 { continue }
        guard
            let context = CGContext(
                data: nil, width: pixels, height: pixels, bitsPerComponent: 8, bytesPerRow: 0,
                space: CGColorSpace(name: CGColorSpace.sRGB)!,
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
        else { fatalError("Could not create a \(pixels) pixel image") }
        context.scaleBy(x: CGFloat(pixels) / 1024, y: CGFloat(pixels) / 1024)
        NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: false)
        draw(logo, in: context, pixels: pixels)
        let image = NSBitmapImageRep(cgImage: context.makeImage()!)
        let name = "icon_\(points)x\(points)\(scale == 2 ? "@2x" : "").png"
        try image.representation(using: .png, properties: [:])!
            .write(to: folder.appendingPathComponent(name))
    }
}
