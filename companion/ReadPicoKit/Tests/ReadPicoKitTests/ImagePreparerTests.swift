/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：图片预处理的宿主测试。验证尺寸、留白和灰度输出。
 *
 * English: Host tests for image preparation: size, letterboxing and grayscale output.
 *
 * 冻结：只用于测试，不联网。
 * Frozen: Tests only; never touches the network.
 */

import CoreGraphics
import ImageIO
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
}
