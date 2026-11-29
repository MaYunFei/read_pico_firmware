/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：任务看板的解码与绘制测试。验证默认字段、画布尺寸、留白、像素有内容、
 * 1bpp 确定性与长内容缩档；不联网、不读设备。
 *
 * English: Decoding and rendering tests for the task board: defaults, canvas
 * size, white margins, actual ink, deterministic 1bpp output and scale-down for
 * long content; no network and no device.
 *
 * 冻结：只用于测试，不访问真实设备。
 * Frozen: Tests only; never touches a real device.
 */

import CoreGraphics
import Foundation
import ImageIO
import XCTest

@testable import ReadPicoKit

final class DashboardRendererTests: XCTestCase {
    private func shortDocument() -> DashboardDocument {
        DashboardDocument(
            title: "今日安排",
            subtitle: "11 月 28 日 · 周五",
            updated: "2026-11-28 09:30",
            footer: "任务看板",
            blocks: [
                DashboardDocument.Block(
                    type: "list",
                    heading: "今天",
                    items: [
                        DashboardDocument.Item(text: "回复邮件", detail: "14:00 前"),
                        DashboardDocument.Item(text: "整理书架", done: true),
                    ]
                ),
                DashboardDocument.Block(
                    type: "cards",
                    heading: "项目",
                    items: [
                        DashboardDocument.Item(
                            text: "M4 任务看板",
                            detail: "渲染卡片与列表",
                            status: "进行中"
                        )
                    ]
                ),
            ]
        )
    }

    private func longDocument() -> DashboardDocument {
        let items = (0..<40).map {
            DashboardDocument.Item(text: "第 \($0 + 1) 项待办", detail: "说明")
        }
        return DashboardDocument(
            title: "长清单",
            updated: "2026-11-28 09:30",
            blocks: [
                DashboardDocument.Block(type: "list", heading: "全部", items: items)
            ]
        )
    }

    /// 把 PNG 解回灰度像素。/ Decode a PNG back into grayscale pixels.
    private func decodeGray(_ data: Data) throws -> (pixels: [UInt8], width: Int, height: Int) {
        let source = try XCTUnwrap(CGImageSourceCreateWithData(data as CFData, nil))
        let image = try XCTUnwrap(CGImageSourceCreateImageAtIndex(source, 0, nil))
        return try decodeGray(image)
    }

    /// 把 CGImage 解回灰度像素。/ Decode a CGImage back into grayscale pixels.
    private func decodeGray(_ image: CGImage) throws -> (pixels: [UInt8], width: Int, height: Int) {
        let width = image.width
        let height = image.height
        let context = try XCTUnwrap(CGContext(
            data: nil,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: width,
            space: CGColorSpaceCreateDeviceGray(),
            bitmapInfo: CGImageAlphaInfo.none.rawValue
        ))
        context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        let pointer = try XCTUnwrap(context.data)
        let buffer = pointer.bindMemory(to: UInt8.self, capacity: width * height)
        return (Array(UnsafeBufferPointer(start: buffer, count: width * height)), width, height)
    }

    /* ---- 解码 / Decoding ---- */

    func testDecodesDefaultsForOptionalFields() throws {
        let json = """
        {
          "title": "看板",
          "blocks": [
            { "heading": "正文", "body": "内容" },
            { "type": "list", "items": [{ "text": "一项" }] }
          ]
        }
        """
        let document = try DashboardDocument.decode(Data(json.utf8))
        XCTAssertEqual(document.title, "看板")
        XCTAssertNil(document.subtitle)
        XCTAssertNil(document.updated)
        XCTAssertNil(document.footer)
        XCTAssertEqual(document.blocks.count, 2)
        XCTAssertEqual(document.blocks[0].type, "text")
        XCTAssertTrue(document.blocks[0].items.isEmpty)
        XCTAssertEqual(document.blocks[1].items.count, 1)
        XCTAssertFalse(document.blocks[1].items[0].done)
        XCTAssertNil(document.blocks[1].items[0].detail)
    }

    func testRejectsMalformedJSON() {
        XCTAssertThrowsError(try DashboardDocument.decode(Data("not json".utf8))) { error in
            guard case DashboardError.invalidDocument = error else {
                return XCTFail("unexpected error \(error)")
            }
        }
    }

    func testMissingTitleNamesTheField() {
        do {
            _ = try DashboardDocument.decode(Data(#"{"blocks":[]}"#.utf8))
            XCTFail("expected a decoding error")
        } catch let error as DashboardError {
            XCTAssertTrue(error.description.contains("title"), "error should name the missing field")
        } catch {
            XCTFail("unexpected error \(error)")
        }
    }

    func testRejectsItemWithoutText() {
        let json = """
        { "title": "看板", "blocks": [{ "type": "list", "items": [{ "done": true }] }] }
        """
        XCTAssertThrowsError(try DashboardDocument.decode(Data(json.utf8)))
    }

    func testTimestampIsReadable() {
        let label = DashboardDocument.timestamp()
        XCTAssertEqual(label.count, "2026-11-28 09:30".count)
        XCTAssertNotNil(label.range(of: #"^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$"#, options: .regularExpression))
    }

    func testDecodesFontSizeAndDefaultsToStandard() throws {
        let large = try DashboardDocument.decode(Data(#"{"title":"看板","font_size":"large"}"#.utf8))
        XCTAssertEqual(large.fontSize, .large)

        let missing = try DashboardDocument.decode(Data(#"{"title":"看板"}"#.utf8))
        XCTAssertEqual(missing.fontSize, .standard)

        let encoded = try JSONEncoder().encode(missing)
        let object = try XCTUnwrap(try JSONSerialization.jsonObject(with: encoded) as? [String: Any])
        XCTAssertEqual(object["font_size"] as? String, "standard")
    }

    /* ---- 绘制 / Rendering ---- */

    func testGrayOutputHasCanvasSizeAndWhiteMargins() throws {
        let pixels = try DashboardRenderer().renderGray(shortDocument())
        XCTAssertEqual(pixels.count, CanvasProtocol.width * CanvasProtocol.height)

        for y in stride(from: 0, to: CanvasProtocol.height, by: 37) {
            for x in 0..<20 {
                XCTAssertEqual(pixels[y * CanvasProtocol.width + x], 255, "left margin must stay white")
            }
        }
        for y in 0..<20 {
            for x in stride(from: 0, to: CanvasProtocol.width, by: 41) {
                XCTAssertEqual(pixels[y * CanvasProtocol.width + x], 255, "top margin must stay white")
            }
        }
    }

    func testGrayOutputContainsInk() throws {
        let pixels = try DashboardRenderer().renderGray(shortDocument())
        let dark = pixels.reduce(into: 0) { count, value in
            if value < 128 { count += 1 }
        }
        XCTAssertGreaterThan(dark, 2_000, "header, checklist and cards should draw visible ink")
    }

    func testBitmapIsCanvasSizedAndDeterministic() throws {
        let renderer = DashboardRenderer()
        // 首次渲染会初始化字体缓存；先预热再比较两次输出。
        // The first render initializes font caches; warm up, then compare two renders.
        _ = try renderer.renderBitmap(shortDocument())
        let first = try renderer.renderBitmap(shortDocument())
        let second = try renderer.renderBitmap(shortDocument())
        XCTAssertEqual(first.count, CanvasProtocol.bitmapBytes)
        XCTAssertEqual(first, second)

        var black = 0
        var white = 0
        for y in stride(from: 0, to: CanvasProtocol.height, by: 11) {
            for x in stride(from: 0, to: CanvasProtocol.width, by: 11) {
                let byte = first[y * CanvasProtocol.bitmapStride + (x >> 3)]
                if byte & (UInt8(0x80) >> UInt8(x & 7)) != 0 {
                    white += 1
                } else {
                    black += 1
                }
            }
        }
        XCTAssertGreaterThan(black, 0)
        XCTAssertGreaterThan(white, 0)
    }

    func testPNGIsCanvasSizedAndContainsInk() throws {
        let png = try DashboardRenderer().renderPNG(shortDocument())
        let decoded = try decodeGray(png)
        XCTAssertEqual(decoded.width, CanvasProtocol.width)
        XCTAssertEqual(decoded.height, CanvasProtocol.height)
        XCTAssertTrue(decoded.pixels.contains { $0 < 128 })
    }

    func testPreviewImageIsCanvasSizedAndContainsInk() throws {
        let image = try DashboardRenderer().renderImage(shortDocument())
        XCTAssertEqual(image.width, CanvasProtocol.width)
        XCTAssertEqual(image.height, CanvasProtocol.height)
        let decoded = try decodeGray(image)
        XCTAssertTrue(decoded.pixels.contains { $0 < 128 })
    }

    func testMonochromePreviewMatchesDirectFramePixels() throws {
        let document = shortDocument()
        let image = try DashboardRenderer().renderImage(document, monochrome: true)
        let decoded = try decodeGray(image)
        XCTAssertEqual(decoded.width, CanvasProtocol.width)
        XCTAssertEqual(decoded.height, CanvasProtocol.height)
        XCTAssertTrue(decoded.pixels.allSatisfy { $0 == 0 || $0 == 255 })

        // 预览的黑白像素必须和 1bpp 直传帧逐位一致。
        // Preview pixels must match the 1bpp direct frame bit for bit.
        let bits = try DashboardRenderer().renderBitmap(document)
        for y in stride(from: 0, to: CanvasProtocol.height, by: 17) {
            for x in stride(from: 0, to: CanvasProtocol.width, by: 19) {
                let white = bits[y * CanvasProtocol.bitmapStride + (x >> 3)]
                    & UInt8(0x80 >> (x & 7)) != 0
                let expected: UInt8 = white ? 255 : 0
                XCTAssertEqual(decoded.pixels[y * CanvasProtocol.width + x], expected)
            }
        }
    }

    func testEditorIdentityIsNotEncoded() throws {
        let document = shortDocument()
        let data = try JSONEncoder().encode(document)
        let object = try XCTUnwrap(
            try JSONSerialization.jsonObject(with: data) as? [String: Any]
        )
        XCTAssertNil(object["id"])
        let blocks = try XCTUnwrap(object["blocks"] as? [[String: Any]])
        XCTAssertNil(blocks.first?["id"])
        let items = try XCTUnwrap(blocks.first?["items"] as? [[String: Any]])
        XCTAssertNil(items.first?["id"])

        // 解码之后身份会重新生成，但内容仍相等。
        // Identity is regenerated after decoding, yet the content stays equal.
        XCTAssertEqual(try DashboardDocument.decode(data), document)
    }

    func testShortContentStaysOnOnePage() throws {
        let renderer = DashboardRenderer()
        XCTAssertEqual(renderer.pageCount(shortDocument()), 1)

        // 单页输出仍是完整画布，不会抛错或改尺寸。
        // A single page still paints a complete canvas without throwing or resizing.
        let pixels = try renderer.renderGray(shortDocument())
        XCTAssertEqual(pixels.count, CanvasProtocol.width * CanvasProtocol.height)
    }

    func testLongContentPaginatesWithInkOnEveryPage() throws {
        let renderer = DashboardRenderer()
        let document = longDocument()
        let pageCount = renderer.pageCount(document)
        XCTAssertGreaterThan(pageCount, 1)
        XCTAssertLessThanOrEqual(pageCount, CanvasProtocol.maxPages)

        for page in 0..<pageCount {
            let pixels = try renderer.renderGray(document, page: page)
            XCTAssertEqual(pixels.count, CanvasProtocol.width * CanvasProtocol.height)
            XCTAssertTrue(pixels.contains { $0 < 128 }, "page \(page + 1) should contain ink")
        }
    }

    func testLongBodyTextSplitsAcrossPages() throws {
        let body = String(repeating: "这是一段很长的正文，用来验证自动分页。", count: 200)
        let document = DashboardDocument(
            title: "长正文",
            blocks: [DashboardDocument.Block(type: "text", body: body)]
        )
        let renderer = DashboardRenderer()
        let pageCount = renderer.pageCount(document)
        XCTAssertGreaterThan(pageCount, 1)
        for page in 0..<pageCount {
            let pixels = try renderer.renderGray(document, page: page)
            XCTAssertTrue(pixels.contains { $0 < 128 })
        }
    }

    func testLongBodyWithHeadingFillsTheFirstPage() throws {
        let body = String(repeating: "这是一段很长的正文，用来验证自动分页。", count: 200)
        let document = DashboardDocument(
            title: "长正文",
            subtitle: "带小标题",
            blocks: [DashboardDocument.Block(type: "text", heading: "提醒", body: body)]
        )
        let pixels = try DashboardRenderer().renderGray(document, page: 0)
        // 首页页眉与区块标题之下必须还有正文，不能只剩页眉。
        // Body text must follow the header and section heading; a blank first page is the regression.
        var dark = 0
        for y in 600..<1100 {
            for x in 0..<CanvasProtocol.width where pixels[y * CanvasProtocol.width + x] < 128 {
                dark += 1
            }
        }
        XCTAssertGreaterThan(dark, 1000)
    }

    func testLargerTypeUsesAtLeastAsManyPages() {
        let document = longDocument()
        let renderer = DashboardRenderer()
        let small = renderer.pageCount(document, fontSize: .small)
        let standard = renderer.pageCount(document, fontSize: .standard)
        let large = renderer.pageCount(document, fontSize: .large)
        let xlarge = renderer.pageCount(document, fontSize: .xlarge)
        XCTAssertLessThanOrEqual(small, standard)
        XCTAssertLessThanOrEqual(standard, large)
        XCTAssertLessThanOrEqual(large, xlarge)
        XCTAssertGreaterThan(small, 0)
    }

    func testEveryPageKeepsTheFooterGapAndWhiteMargins() throws {
        let renderer = DashboardRenderer()
        let document = longDocument()
        let width = CanvasProtocol.width
        for page in 0..<renderer.pageCount(document) {
            let pixels = try renderer.renderGray(document, page: page)
            // 页脚线上方留 12 px 空白；内容不能越过这里。
            // Keep 12 px clear above the footer line; content must not cross it.
            for y in (CanvasProtocol.height - 56)..<(CanvasProtocol.height - 47) {
                for x in stride(from: 0, to: width, by: 13) {
                    XCTAssertEqual(pixels[y * width + x], 255, "footer gap must stay white on page \(page + 1), y=\(y)")
                }
            }
            for y in 0..<20 {
                for x in stride(from: 0, to: width, by: 41) {
                    XCTAssertEqual(pixels[y * width + x], 255, "top margin must stay white on page \(page + 1)")
                }
            }
        }
    }

    func testPageIndexIsClampedAndDeterministic() throws {
        let renderer = DashboardRenderer()
        let document = longDocument()
        let count = renderer.pageCount(document)
        let first = try renderer.renderBitmap(document, page: 0)
        XCTAssertEqual(first, try renderer.renderBitmap(document, page: 0))
        XCTAssertNotEqual(first, try renderer.renderBitmap(document, page: 1))
        // 越界页退回最后一页，而不是失败。/ Out-of-range pages clamp to the last page.
        XCTAssertEqual(try renderer.renderBitmap(document, page: count + 5),
                       try renderer.renderBitmap(document, page: count - 1))
    }

    func testUnknownBlockTypeFallsBackToBodyText() throws {
        let document = DashboardDocument(
            title: "兼容",
            updated: "2026-11-28 09:30",
            blocks: [
                DashboardDocument.Block(type: "unknown", body: "按正文处理")
            ]
        )
        let pixels = try DashboardRenderer().renderGray(document)
        XCTAssertTrue(pixels.contains { $0 < 128 })
    }
}
