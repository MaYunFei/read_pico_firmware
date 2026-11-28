/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：把任意图片等比缩放、白底留白并编码成画布 PNG。
 *
 * English: Scale any image preserving aspect ratio onto a white canvas and encode PNG.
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

    /// 读取文件数据并输出 684×1216 的 8 位灰度 PNG。
    /// Read encoded image data and produce a 684x1216 8-bit grayscale PNG.
    public func prepare(data: Data) throws -> Data {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else {
            throw CanvasError.imagePreparation("无法识别的图片格式 / unrecognized image data")
        }
        // 先按 EXIF 方向转正，同时把过大的图降采样到画布最长边。
        // Apply EXIF orientation and downsample oversized images to the canvas long edge.
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: max(CanvasProtocol.width, CanvasProtocol.height),
            kCGImageSourceShouldCacheImmediately: true,
        ]
        let thumbnail = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
        guard let image = thumbnail ?? CGImageSourceCreateImageAtIndex(source, 0, nil) else {
            throw CanvasError.imagePreparation("解码失败 / decode failed")
        }
        return try renderPNG(image)
    }

    /// 等比放进画布，四周填白，输出灰度 PNG。
    /// Fit into the canvas with white margins and encode as grayscale PNG.
    func renderPNG(_ image: CGImage) throws -> Data {
        let width = CanvasProtocol.width
        let height = CanvasProtocol.height
        guard let context = CGContext(
            data: nil,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: CGColorSpaceCreateDeviceGray(),
            bitmapInfo: CGImageAlphaInfo.none.rawValue
        ) else {
            throw CanvasError.imagePreparation("无法创建画布 / cannot create canvas context")
        }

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

        guard let output = context.makeImage() else {
            throw CanvasError.imagePreparation("渲染失败 / cannot render canvas")
        }
        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(
            data, UTType.png.identifier as CFString, 1, nil
        ) else {
            throw CanvasError.imagePreparation("无法创建 PNG 编码器 / cannot create PNG encoder")
        }
        CGImageDestinationAddImage(destination, output, nil)
        guard CGImageDestinationFinalize(destination) else {
            throw CanvasError.imagePreparation("PNG 编码失败 / PNG encoding failed")
        }
        return data as Data
    }
}
