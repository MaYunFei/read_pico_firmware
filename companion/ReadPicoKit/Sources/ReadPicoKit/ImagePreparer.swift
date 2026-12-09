/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：把任意图片等比缩放、白底留白，编码成画布 PNG 或预抖动 1bpp 直传帧。
 * 画布默认竖版 684×1216，传 orientation 即换成横版 1216×684。
 *
 * English: Scale any image preserving aspect ratio onto a white canvas, then encode
 * it as a canvas PNG or a pre-dithered 1bpp direct frame. The canvas is portrait
 * 684x1216 by default; pass an orientation for landscape 1216x684.
 *
 * 冻结：不调整方向以外的内容；不使用 AppKit，保持 iOS 可复用。
 * Frozen: Change nothing but orientation; no AppKit so iOS can reuse this.
 */

import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

public struct ImagePreparer {
    public init() {}

    /// 读取文件数据并输出画布尺寸的 8 位灰度 PNG。
    /// Read encoded image data and produce an 8-bit grayscale PNG of the canvas size.
    public func prepare(data: Data, orientation: CanvasOrientation = .portrait) throws -> Data {
        try renderPNG(loadImage(data, orientation: orientation), orientation: orientation)
    }

    /// 读取文件数据并输出 1bpp 直传帧（MSB 先，1 为白）。
    /// Read encoded image data and produce a 1bpp direct frame (MSB first, 1 = white).
    public func prepareBitmap(data: Data, orientation: CanvasOrientation = .portrait) throws -> Data {
        let gray = try renderGray(loadImage(data, orientation: orientation), orientation: orientation)
        return OneBitDither.pack(
            gray: gray,
            width: orientation.width,
            height: orientation.height
        )
    }

    /// 先按 EXIF 方向转正，同时把过大的图降采样到画布最长边。
    /// Apply EXIF orientation and downsample oversized images to the canvas long edge.
    private func loadImage(_ data: Data, orientation: CanvasOrientation) throws -> CGImage {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else {
            throw CanvasError.imagePreparation("无法识别的图片格式 / unrecognized image data")
        }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: max(orientation.width, orientation.height),
            kCGImageSourceShouldCacheImmediately: true,
        ]
        let thumbnail = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
        guard let image = thumbnail ?? CGImageSourceCreateImageAtIndex(source, 0, nil) else {
            throw CanvasError.imagePreparation("解码失败 / decode failed")
        }
        return image
    }

    /// 等比放进画布，四周填白，输出灰度 PNG。
    /// Fit into the canvas with white margins and encode as grayscale PNG.
    func renderPNG(_ image: CGImage, orientation: CanvasOrientation = .portrait) throws -> Data {
        let context = try makePageContext(orientation)
        drawFit(image, into: context, orientation: orientation)
        guard let output = context.makeImage() else {
            throw CanvasError.imagePreparation("渲染失败 / cannot render canvas")
        }
        return try encodePNG(output)
    }

    /// 把已经画好的画布图像编码成 PNG；看板渲染复用这一段。
    /// Encode an already-painted canvas image as PNG; the dashboard renderer reuses this.
    func encodePNG(_ image: CGImage) throws -> Data {
        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(
            data, UTType.png.identifier as CFString, 1, nil
        ) else {
            throw CanvasError.imagePreparation("无法创建 PNG 编码器 / cannot create PNG encoder")
        }
        CGImageDestinationAddImage(destination, image, nil)
        guard CGImageDestinationFinalize(destination) else {
            throw CanvasError.imagePreparation("PNG 编码失败 / PNG encoding failed")
        }
        return data as Data
    }

    /// 等比放进画布，四周填白，输出画布尺寸的 8 位灰度。
    /// Fit into the canvas with white margins and return 8-bit gray of the canvas size.
    func renderGray(_ image: CGImage, orientation: CanvasOrientation = .portrait) throws -> [UInt8] {
        let context = try makePageContext(orientation)
        drawFit(image, into: context, orientation: orientation)
        guard let data = context.data else {
            throw CanvasError.imagePreparation("渲染失败 / cannot read canvas")
        }
        let pixels = data.bindMemory(to: UInt8.self, capacity: orientation.width * orientation.height)
        return Array(UnsafeBufferPointer(start: pixels, count: orientation.width * orientation.height))
    }

    /// 画布上下文；bytesPerRow 显式等于宽度，保证像素连续。
    /// Page context; bytesPerRow is exactly the width so pixels stay contiguous.
    private func makePageContext(_ orientation: CanvasOrientation) throws -> CGContext {
        let width = orientation.width
        let height = orientation.height
        guard let context = CGContext(
            data: nil,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: width,
            space: CGColorSpaceCreateDeviceGray(),
            bitmapInfo: CGImageAlphaInfo.none.rawValue
        ) else {
            throw CanvasError.imagePreparation("无法创建画布 / cannot create canvas context")
        }
        return context
    }

    private func drawFit(_ image: CGImage, into context: CGContext, orientation: CanvasOrientation) {
        let width = orientation.width
        let height = orientation.height
        context.setFillColor(gray: 1, alpha: 1)
        context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        context.interpolationQuality = .high

        let scale = min(Double(width) / Double(image.width), Double(height) / Double(image.height))
        let drawWidth = Double(image.width) * scale
        let drawHeight = Double(image.height) * scale
        let rect = CGRect(
            x: (Double(width) - drawWidth) / 2,
            y: (Double(height) - drawHeight) / 2,
            width: drawWidth,
            height: drawHeight
        )
        context.draw(image, in: rect)
    }
}

/// 2 级蛇形 Floyd–Steinberg。输出行首对齐，MSB 先，1 为白。
/// Two-level serpentine Floyd–Steinberg. Row-aligned output, MSB first, 1 = white.
enum OneBitDither {
    static func pack(gray: [UInt8], width: Int, height: Int) -> Data {
        guard width > 0, height > 0, gray.count >= width * height else { return Data() }
        let stride = (width + 7) / 8
        var bits = [UInt8](repeating: 0, count: stride * height)
        var current = [Int](repeating: 0, count: width + 2)
        var next = [Int](repeating: 0, count: width + 2)

        for y in 0..<height {
            let forward = y & 1 == 0
            for step in 0..<width {
                let x = forward ? step : width - 1 - step
                let value = min(255, max(0, Int(gray[y * width + x]) + current[x + 1]))
                let white = value >= 128
                if white {
                    bits[y * stride + (x >> 3)] |= UInt8(0x80 >> (x & 7))
                }
                let error = value - (white ? 255 : 0)
                let ahead = forward ? 1 : -1
                current[x + 1 + ahead] += error * 7 / 16
                next[x + 1 - ahead] += error * 3 / 16
                next[x + 1] += error * 5 / 16
                next[x + 1 + ahead] += error * 1 / 16
            }
            swap(&current, &next)
            for index in next.indices { next[index] = 0 }
        }
        return Data(bits)
    }
}
