/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：图片预处理的宿主测试。验证尺寸、留白、灰度输出与 1bpp 打包。
 *
 * English: Host tests for image preparation: size, letterboxing, grayscale output and 1bpp packing.
 *
 * 冻结：只用于测试，不联网。
 * Frozen: Tests only; never touches the network.
 */

import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers
import XCTest

@testable import ReadPicoKit

final class ImagePreparerTests: XCTestCase {
    /// 生成一张纯色 RGB 图片。/ Build a solid-color RGB image.
    private func solidImage(width: Int, height: Int, gray: CGFloat) throws -> CGImage {
        let context = try XCTUnwrap(CGContext(
            data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
            space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ))
        context.setFillColor(CGColor(gray: gray, alpha: 1))
        context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        return try XCTUnwrap(context.makeImage())
    }

    /// 把 PNG 解回灰度像素。/ Decode the PNG back into grayscale pixels.
    private func decodeGray(_ data: Data) throws -> (pixels: [UInt8], width: Int, height: Int) {
        let source = try XCTUnwrap(CGImageSourceCreateWithData(data as CFData, nil))
        let image = try XCTUnwrap(CGImageSourceCreateImageAtIndex(source, 0, nil))
        let width = image.width
        let height = image.height
        let context = try XCTUnwrap(CGContext(
            data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width,
            space: CGColorSpaceCreateDeviceGray(),
            bitmapInfo: CGImageAlphaInfo.none.rawValue
        ))
        context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        let pointer = try XCTUnwrap(context.data)
        let buffer = pointer.bindMemory(to: UInt8.self, capacity: width * height)
        return (Array(UnsafeBufferPointer(start: buffer, count: width * height)), width, height)
    }

    func testOutputMatchesCanvasSize() throws {
        let source = try solidImage(width: 40, height: 20, gray: 0)
        let png = try ImagePreparer().renderPNG(source)
        let decoded = try decodeGray(png)
        XCTAssertEqual(decoded.width, CanvasProtocol.width)
        XCTAssertEqual(decoded.height, CanvasProtocol.height)
    }

    func testLetterboxIsWhiteAndContentIsDark() throws {
        let source = try solidImage(width: 40, height: 20, gray: 0)
        let png = try ImagePreparer().renderPNG(source)
        let decoded = try decodeGray(png)
        let width = decoded.width
        // 40:20 铺满宽度后高 342，上下各留 437 行白边。/ 40:20 fills the width at 342 tall, leaving white bands.
        for y in 0..<100 {
            for x in stride(from: 0, to: width, by: 97) {
                XCTAssertEqual(decoded.pixels[y * width + x], 255, "top band must be white")
            }
        }
        let centerY = decoded.height / 2
        for x in stride(from: 0, to: width, by: 97) {
            XCTAssertLessThan(decoded.pixels[centerY * width + x], 32, "center must stay dark")
        }
        for y in (decoded.height - 100)..<decoded.height {
            for x in stride(from: 0, to: width, by: 97) {
                XCTAssertEqual(decoded.pixels[y * width + x], 255, "bottom band must be white")
            }
        }
    }

    func testPrepareRejectsGarbage() {
        XCTAssertThrowsError(try ImagePreparer().prepare(data: Data([0x00, 0x01, 0x02])))
    }

    /* ---- 横版 / Landscape ---- */

    func testLandscapeFitUsesLandscapeCanvas() throws {
        let source = try solidImage(width: 40, height: 20, gray: 0)
        let png = try ImagePreparer().renderPNG(source, orientation: .landscape)
        let decoded = try decodeGray(png)
        XCTAssertEqual(decoded.width, CanvasProtocol.landscapeWidth)
        XCTAssertEqual(decoded.height, CanvasProtocol.landscapeHeight)
        let width = decoded.width
        let height = decoded.height

        // 40:20 铺满宽度后高 608，上下各留 38 行白边。
        // 40:20 fills the width at 608 tall, leaving a 38-row white band on each side.
        for y in 0..<20 {
            for x in stride(from: 0, to: width, by: 97) {
                XCTAssertEqual(decoded.pixels[y * width + x], 255, "top band must be white")
            }
        }
        for x in stride(from: 0, to: width, by: 97) {
            XCTAssertLessThan(decoded.pixels[(height / 2) * width + x], 32, "center must stay dark")
        }
        for y in (height - 20)..<height {
            for x in stride(from: 0, to: width, by: 97) {
                XCTAssertEqual(decoded.pixels[y * width + x], 255, "bottom band must be white")
            }
        }
    }

    func testLandscapeBitmapHasLandscapeBytes() throws {
        let source = try solidImage(width: 1216, height: 684, gray: 1)
        let png = try ImagePreparer().encodePNG(source)
        let bitmap = try ImagePreparer().prepareBitmap(data: png, orientation: .landscape)
        XCTAssertEqual(bitmap.count, CanvasOrientation.landscape.bitmapBytes)
        // 纯白图每一个采样位都应是白。
        // A pure white image must read as white at every sampled bit.
        let rowBytes = CanvasOrientation.landscape.bitmapStride
        for y in stride(from: 0, to: CanvasProtocol.landscapeHeight, by: 29) {
            for x in stride(from: 0, to: CanvasProtocol.landscapeWidth, by: 31) {
                let byte = bitmap[y * rowBytes + (x >> 3)]
                XCTAssertNotEqual(byte & (UInt8(0x80) >> UInt8(x & 7)), 0, "white stays white")
            }
        }
    }

    /// 读取 1bpp 帧的一位；越界坐标不应调用。
    /// Read one bit from a 1bpp frame; callers stay inside the canvas.
    private func bit(_ data: Data, x: Int, y: Int) -> Bool {
        let byte = data[y * CanvasProtocol.bitmapStride + (x >> 3)]
        return (byte & (UInt8(0x80) >> UInt8(x & 7))) != 0
    }

    func testBitmapHasCanvasSizeAndPacking() throws {
        let source = try solidImage(width: 40, height: 20, gray: 0)
        let bitmap = try ImagePreparer().prepareBitmap(data: encodePNG(source))
        XCTAssertEqual(bitmap.count, CanvasProtocol.bitmapBytes)

        // 与 PNG 相同的留白：上下白边，中间内容为黑。
        // Same letterbox as PNG: white bands and a dark center.
        for y in 0..<100 {
            for x in stride(from: 0, to: CanvasProtocol.width, by: 97) {
                XCTAssertTrue(bit(bitmap, x: x, y: y), "top band must be white")
            }
        }
        let centerY = CanvasProtocol.height / 2
        for x in stride(from: 0, to: CanvasProtocol.width, by: 97) {
            XCTAssertFalse(bit(bitmap, x: x, y: centerY), "center must stay dark")
        }
        for y in (CanvasProtocol.height - 100)..<CanvasProtocol.height {
            for x in stride(from: 0, to: CanvasProtocol.width, by: 97) {
                XCTAssertTrue(bit(bitmap, x: x, y: y), "bottom band must be white")
            }
        }
    }

    func testBitmapIsDeterministic() throws {
        let source = try solidImage(width: 120, height: 90, gray: 0.5)
        let data = encodePNG(source)
        let first = try ImagePreparer().prepareBitmap(data: data)
        let second = try ImagePreparer().prepareBitmap(data: data)
        XCTAssertEqual(first, second)
    }

    func testDitherUsesBothLevels() {
        let count = CanvasProtocol.width * CanvasProtocol.height
        let gray = (0..<count).map { UInt8($0 % 256) }
        let bitmap = OneBitDither.pack(gray: gray, width: CanvasProtocol.width, height: CanvasProtocol.height)
        XCTAssertEqual(bitmap.count, CanvasProtocol.bitmapBytes)

        var black = 0
        var white = 0
        for y in stride(from: 0, to: CanvasProtocol.height, by: 7) {
            for x in stride(from: 0, to: CanvasProtocol.width, by: 7) {
                if bit(bitmap, x: x, y: y) { white += 1 } else { black += 1 }
            }
        }
        XCTAssertGreaterThan(black, 0)
        XCTAssertGreaterThan(white, 0)
    }

    /// 重编码为 PNG，走和 `prepare` 相同的输入路径。/ Re-encode as PNG to use the same input path as `prepare`.
    private func encodePNG(_ image: CGImage) -> Data {
        let data = NSMutableData()
        let destination = CGImageDestinationCreateWithData(
            data, UTType.png.identifier as CFString, 1, nil
        )!
        CGImageDestinationAddImage(destination, image, nil)
        XCTAssertTrue(CGImageDestinationFinalize(destination))
        return data as Data
    }
}
