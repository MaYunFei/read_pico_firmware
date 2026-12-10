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

    /* ---- 横版 / Landscape ---- */

    func testLandscapeRendererUsesLandscapeCanvas() throws {
        let renderer = DashboardRenderer(orientation: .landscape)
        let width = CanvasProtocol.landscapeWidth
        let height = CanvasProtocol.landscapeHeight
        let pixels = try renderer.renderGray(shortDocument())
        XCTAssertEqual(pixels.count, width * height)

        // 页脚沿底部长边：页脚线以上的 12 px 留白同样存在。
        // The footer runs along the bottom long edge, so the same 12 px gap above it stays white.
        for y in (height - 56)..<(height - 47) {
            for x in stride(from: 0, to: width, by: 13) {
                XCTAssertEqual(pixels[y * width + x], 255, "footer gap must stay white at y=\(y)")
            }
        }
        XCTAssertTrue(pixels.contains { $0 < 128 })
    }

    func testLandscapeBitmapMatchesLandscapeCanvas() throws {
        let renderer = DashboardRenderer(orientation: .landscape)
        let bits = try renderer.renderBitmap(shortDocument())
        XCTAssertEqual(bits.count, CanvasOrientation.landscape.bitmapBytes)
        XCTAssertNotEqual(bits.count, CanvasProtocol.bitmapBytes)

        let png = try renderer.renderPNG(shortDocument())
        let decoded = try decodeGray(png)
        XCTAssertEqual(decoded.width, CanvasProtocol.landscapeWidth)
        XCTAssertEqual(decoded.height, CanvasProtocol.landscapeHeight)
    }

    func testLandscapePaginatesLongerContent() throws {
        let document = longDocument()
        let portrait = DashboardRenderer()
        let landscape = DashboardRenderer(orientation: .landscape)
        // 横版可见高度不到竖版一半，同样的内容不可能分得更少页。
        // Landscape shows less than half the rows, so the same content cannot need fewer pages.
        XCTAssertGreaterThanOrEqual(
            landscape.pageCount(document),
            portrait.pageCount(document)
        )
        for page in 0..<landscape.pageCount(document) {
            let pixels = try landscape.renderGray(document, page: page)
            XCTAssertEqual(pixels.count, CanvasProtocol.landscapeWidth * CanvasProtocol.landscapeHeight)
        }
    }

    func testPortraitRendererStaysTheDefault() throws {
        let pixels = try DashboardRenderer().renderGray(shortDocument())
        XCTAssertEqual(pixels.count, CanvasProtocol.width * CanvasProtocol.height)
        XCTAssertEqual(DashboardRenderer().orientation, .portrait)
    }

    /* ---- 时钟看板 / Clock board ---- */

    /// 固定时区的格里历，保证日期断言与机器时区无关。
    /// A fixed-zone Gregorian calendar so the date assertions never depend on the machine's zone.
    private func gregorianCalendar() -> Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Asia/Shanghai") ?? .current
        calendar.locale = Locale(identifier: "zh_CN")
        return calendar
    }

    private func moment(_ string: String) -> Date {
        let formatter = DateFormatter()
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(identifier: "Asia/Shanghai")
        formatter.dateFormat = "yyyy-MM-dd HH:mm"
        return formatter.date(from: string) ?? Date()
    }

    /// 与 examples/dashboard-clock.json 同形：时钟 + 月历 + 名言 + 两条任务。
    /// The same shape as examples/dashboard-clock.json: clock, calendar, quote and two tasks.
    private func clockBoardDocument() -> DashboardDocument {
        DashboardDocument(
            title: "今天",
            footer: "时钟看板",
            blocks: [
                DashboardDocument.Block(type: "clock"),
                DashboardDocument.Block(type: "calendar"),
                DashboardDocument.Block(type: "quote"),
                DashboardDocument.Block(
                    type: "list",
                    items: [
                        DashboardDocument.Item(text: "回复邮件", detail: "14:00 前"),
                        DashboardDocument.Item(text: "整理书架"),
                    ]
                ),
            ]
        )
    }

    func testDecodesClockCalendarAndQuoteBlocks() throws {
        let json = """
        {
          "title": "时钟",
          "blocks": [
            { "type": "clock" },
            { "type": "calendar", "heading": "本月" },
            { "type": "quote", "body": "路漫漫其修远兮。", "author": "屈原" },
            { "type": "list", "items": [{ "text": "一项" }] }
          ]
        }
        """
        let document = try DashboardDocument.decode(Data(json.utf8))
        XCTAssertEqual(document.blocks.map(\.type), ["clock", "calendar", "quote", "list"])
        XCTAssertEqual(document.blocks[1].heading, "本月")
        XCTAssertEqual(document.blocks[2].body, "路漫漫其修远兮。")
        XCTAssertEqual(document.blocks[2].author, "屈原")
        XCTAssertNil(document.blocks[0].author)
        XCTAssertTrue(document.blocks[0].items.isEmpty)
        // 旧 JSON 没有 author 也照旧解码。/ Older JSON without `author` still decodes.
        let legacy = try DashboardDocument.decode(Data(
            #"{"title":"旧","blocks":[{"type":"list","items":[{"text":"a"}]}]}"#.utf8
        ))
        XCTAssertNil(legacy.blocks[0].author)
        XCTAssertEqual(legacy.blocks[0].type, "list")
    }

    func testClockTextUsesTheInjectedDate() {
        let calendar = gregorianCalendar()
        let moment = moment("2026-08-08 09:05")
        XCTAssertEqual(DashboardClockBoard.clockText(now: moment, calendar: calendar), "09:05")
        XCTAssertEqual(
            DashboardClockBoard.dateLine(now: moment, calendar: calendar),
            "2026 年 8 月 8 日 · 周六"
        )
        XCTAssertEqual(
            DashboardClockBoard.monthTitle(now: moment, calendar: calendar),
            "2026 年 8 月"
        )
    }

    func testCalendarGridStartsOnMondayAndMarksOnlyToday() {
        let calendar = gregorianCalendar()
        let weeks = DashboardClockBoard.weeks(now: moment("2026-08-08 09:05"), calendar: calendar)
        XCTAssertEqual(weeks.count, 6)
        XCTAssertTrue(weeks.allSatisfy { $0.count == 7 })
        let marked = weeks.flatMap { $0 }.filter(\.isToday)
        XCTAssertEqual(marked.count, 1)
        XCTAssertEqual(marked.first?.label, "8")
        // 周一起首：1 号是周六，落在第 5 列。
        // Monday first: the 1st is a Saturday, so it lands in column 5.
        XCTAssertEqual(weeks[0][0].label, "")
        XCTAssertEqual(weeks[0][5].label, "1")
        XCTAssertEqual(DashboardClockBoard.weekdays.count, 7)
    }

    func testQuoteIsStableWithinADayAndRotatesAcrossDays() {
        let calendar = gregorianCalendar()
        let morning = DashboardQuotes.quote(for: moment("2026-08-08 07:00"), calendar: calendar)
        let evening = DashboardQuotes.quote(for: moment("2026-08-08 23:59"), calendar: calendar)
        XCTAssertEqual(morning, evening)
        let tomorrow = DashboardQuotes.quote(for: moment("2026-08-09 07:00"), calendar: calendar)
        XCTAssertNotEqual(morning.text, tomorrow.text)
        XCTAssertGreaterThanOrEqual(DashboardQuotes.all.count, 60)
        for quote in DashboardQuotes.all {
            XCTAssertFalse(quote.text.isEmpty)
            XCTAssertFalse(quote.author.isEmpty)
        }
    }

    func testAddingClockCardsFillsOnlyTheMissingKinds() {
        let document = DashboardDocument(
            title: "看板",
            blocks: [
                DashboardDocument.Block(type: "list", items: [DashboardDocument.Item(text: "一件")]),
                DashboardDocument.Block(type: "quote", body: "手写引文", author: "某人"),
            ]
        )
        let filled = document.addingClockCards()
        XCTAssertEqual(filled.blocks.map(\.type), ["clock", "calendar", "list", "quote"])
        XCTAssertEqual(filled.blocks[3].body, "手写引文")
        // 再跑一次不添东西。/ A second pass adds nothing.
        XCTAssertEqual(filled.addingClockCards(), filled)
    }

    func testClockBoardFitsOnePageInBothOrientations() throws {
        let document = clockBoardDocument()
        let calendar = gregorianCalendar()
        let at = moment("2026-08-08 09:05")
        let portrait = DashboardRenderer(now: at, calendar: calendar)
        let landscape = DashboardRenderer(orientation: .landscape, now: at, calendar: calendar)
        // 8 月是 6 行的月历，最占高度。/ August needs six calendar rows, the tallest case.
        XCTAssertEqual(portrait.pageCount(document), 1)
        XCTAssertEqual(landscape.pageCount(document), 1)
        // 同一日期与时刻重复渲染逐字节一致。/ The same date and time render byte for byte the same.
        XCTAssertEqual(
            try landscape.renderBitmap(document),
            try landscape.renderBitmap(document)
        )
        let pixels = try landscape.renderGray(document)
        XCTAssertEqual(pixels.count, CanvasProtocol.landscapeWidth * CanvasProtocol.landscapeHeight)
        XCTAssertTrue(pixels.contains { $0 < 128 })
    }

    func testClockDigitsAreCentred() throws {
        let renderer = DashboardRenderer(
            orientation: .landscape,
            now: moment("2026-08-08 09:05"),
            calendar: gregorianCalendar()
        )
        let pixels = try renderer.renderGray(clockBoardDocument())
        let width = CanvasProtocol.landscapeWidth
        let height = CanvasProtocol.landscapeHeight
        // 左栏（44 起，宽 530）里墨量最大的一行就是时钟数字；数字的墨迹应在左栏内居中。
        // 右栏文字可能与这一行同高，所以取行和量墨迹都只在左栏范围内做。
        // Inside the left column (starting at 44, 530 wide) the row with the most ink is the clock
        // digits, and that ink should be centred in the column. Right-column text can share the
        // row, so both the search and the measurement stay inside the left column.
        let columnLeft = 44
        let columnWidth = 530
        var bestRow = 0
        var bestCount = 0
        for y in 0..<height {
            var count = 0
            for x in columnLeft..<(columnLeft + columnWidth) where pixels[y * width + x] < 128 {
                count += 1
            }
            if count > bestCount {
                bestCount = count
                bestRow = y
            }
        }
        XCTAssertGreaterThan(bestCount, 100)
        var left = width
        var right = 0
        for x in columnLeft..<(columnLeft + columnWidth) where pixels[bestRow * width + x] < 128 {
            left = min(left, x)
            right = max(right, x)
        }
        XCTAssertEqual(
            Double(left + right) / 2,
            Double(columnLeft) + Double(columnWidth) / 2,
            accuracy: 12
        )
    }

    func testTodayCellIsAnInvertedBox() throws {        let document = clockBoardDocument()
        let renderer = DashboardRenderer(
            orientation: .landscape,
            now: moment("2026-08-08 09:05"),
            calendar: gregorianCalendar()
        )
        let pixels = try renderer.renderGray(document)
        let width = CanvasProtocol.landscapeWidth
        let height = CanvasProtocol.landscapeHeight
        // 今日反白格是一块黑底白字的方块：找一块大部分黑、里面又有白像素的小窗。
        // 纯黑方块（区块小标题的方点）没有白像素，空心方框（清单勾选框）黑得不够多。
        // Today's inverted cell is a black tile with white digits: look for a small window that
        // is mostly black yet still holds white pixels. A solid bar has no white inside, and the
        // hollow checklist box is nowhere near that dark.
        let side = 14
        let area = side * side
        var found = false
        for y in stride(from: 0, through: height - side, by: 1) where !found {
            for x in stride(from: 0, through: width - side, by: 1) where !found {
                var black = 0
                var white = 0
                for dy in 0..<side {
                    for dx in 0..<side {
                        let value = pixels[(y + dy) * width + x + dx]
                        if value < 32 { black += 1 }
                        if value > 224 { white += 1 }
                    }
                }
                found = black * 100 >= area * 55 && white >= 2
            }
        }
        XCTAssertTrue(found, "today should be an inverted black box")
    }

    func testLongQuoteWrapsToMoreLines() throws {
        let renderer = DashboardRenderer(now: moment("2026-08-08 09:05"), calendar: gregorianCalendar())
        func inkBottom(_ text: String) throws -> Int {
            let document = DashboardDocument(
                title: "名言",
                blocks: [DashboardDocument.Block(type: "quote", body: text, author: "某人")]
            )
            let pixels = try renderer.renderGray(document)
            var bottom = 0
            for y in 0..<CanvasProtocol.height {
                for x in stride(from: 0, to: CanvasProtocol.width, by: 2)
                where pixels[y * CanvasProtocol.width + x] < 128 {
                    bottom = max(bottom, y)
                }
            }
            return bottom
        }
        let short = try inkBottom("短句。")
        let long = try inkBottom(String(repeating: "这是一段用来验证名言折行的长句子，", count: 8))
        // 折行越多，作者行被推得越低。/ More wrapped lines push the author line further down.
        XCTAssertGreaterThan(long, short + 40)
    }
}
