/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：横版时钟看板（M16 定稿两栏）与配套取数的测试：16 级量化、边距不越界、
 * 今日任务筛选、天气注入与回落、旧 JSON 兼容。全部用注入日期，不联网。
 *
 * English: Tests for the landscape clock board (the M16 two-column layout) and the data
 * behind it: 16-level quantization, margins, today's task filter, weather injection and
 * fallback, and old-JSON compatibility. Every test injects the date and none goes online.
 *
 * 冻结：只测纯函数与本地渲染；不发请求、不读设备。
 * Frozen: Pure functions and local rendering only; no requests and no device access.
 */

import CoreGraphics
import Foundation
import XCTest

@testable import ReadPicoKit

final class DashboardClockBoardLayoutTests: XCTestCase {
    private let width = 1216
    private let height = 684
    /// 定稿边距；墨迹不该越过它太多。/ The finished margin; ink must not cross it.
    private let margin: CGFloat = 44

    private var calendar: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Asia/Shanghai") ?? .current
        return calendar
    }

    private var fixedNow: Date {
        calendar.date(from: DateComponents(year: 2026, month: 12, day: 10, hour: 16, minute: 7)) ?? Date()
    }

    private var injectedWeather: DashboardWeather {
        DashboardWeather(place: "保定·徐水", temperature: -1, high: 0, low: -5, code: 0)
    }

    /* ---- 夹具 / Fixtures ---- */

    private func item(_ text: String, due: String? = nil, done: Bool = false) -> DashboardDocument.Item {
        DashboardDocument.Item(text: text, done: done, due: due)
    }

    private func clockDocument(items: [DashboardDocument.Item]? = nil,
                              weather: DashboardDocument.Block? = nil) -> DashboardDocument {
        var blocks: [DashboardDocument.Block] = [
            DashboardDocument.Block(type: DashboardDocument.Kind.clock.rawValue),
        ]
        if let weather { blocks.append(weather) }
        blocks.append(DashboardDocument.Block(
            type: DashboardDocument.Kind.quote.rawValue,
            body: "精诚所至，金石为开。",
            author: "《后汉书》"
        ))
        blocks.append(DashboardDocument.Block(
            type: DashboardDocument.Kind.list.rawValue,
            items: items ?? [
                item("回复邮件", due: "2026-12-10"),
                item("整理书架", due: "2026-12-09"),
                item("给父母打电话", due: "2026-12-06"),
                item("交电费", due: "2026-12-10"),
            ]
        ))
        return DashboardDocument(title: "今天", blocks: blocks)
    }

    private func storedWeatherBlock() -> DashboardDocument.Block {
        DashboardDocument.Block(
            type: DashboardDocument.Kind.weather.rawValue,
            place: "保定·徐水",
            temperature: -1,
            high: 0,
            low: -5,
            code: 0
        )
    }

    private func renderer(weather: DashboardWeather?) -> DashboardRenderer {
        DashboardRenderer(
            orientation: .landscape,
            now: fixedNow,
            calendar: calendar,
            weather: weather
        )
    }

    /// 墨迹包围盒；阈值取 200，量化后灰阶里除白 255 外的层级都算墨。
    /// Ink bounding box; the 200 threshold catches every quantized level below white.
    private func inkBounds(_ gray: [UInt8]) -> (minX: Int, maxX: Int, minY: Int, maxY: Int) {
        var minX = width
        var maxX = -1
        var minY = height
        var maxY = -1
        for y in 0..<height {
            for x in 0..<width where gray[y * width + x] < 200 {
                minX = min(minX, x)
                maxX = max(maxX, x)
                minY = min(minY, y)
                maxY = max(maxY, y)
            }
        }
        return (minX, maxX, minY, maxY)
    }

    /* ---- 定稿布局 / Finished layout ---- */

    func testLandscapeClockBoardIsASinglePageThatStaysInsideTheMargins() throws {
        let document = clockDocument(weather: storedWeatherBlock())
        let renderer = renderer(weather: injectedWeather)
        XCTAssertEqual(renderer.pageCount(document), 1)

        let gray = try renderer.renderGray(document)
        XCTAssertEqual(gray.count, width * height)

        let bounds = inkBounds(gray)
        XCTAssertGreaterThanOrEqual(bounds.minX, Int(margin) - 8)
        XCTAssertLessThanOrEqual(bounds.maxX, width - Int(margin) + 8)
        XCTAssertGreaterThanOrEqual(bounds.minY, Int(margin) - 8)
        XCTAssertLessThanOrEqual(bounds.maxY, height - Int(margin) + 8)
    }

    func testLandscapeClockBoardPutsTimeLeftAndTasksRight() throws {
        let gray = try renderer(weather: injectedWeather).renderGray(clockDocument(weather: storedWeatherBlock()))

        // 左栏与右栏各自都要有墨，中间那条带子是空的。
        // Both columns carry ink and the gap between them stays empty.
        func hasInk(xRange: Range<Int>, yRange: Range<Int>) -> Bool {
            for y in yRange {
                for x in xRange where gray[y * width + x] < 200 { return true }
            }
            return false
        }
        XCTAssertTrue(hasInk(xRange: 44..<574, yRange: 44..<300), "左栏应有时间（left column holds the time）")
        XCTAssertTrue(hasInk(xRange: 618..<1172, yRange: 44..<250), "右栏应有名言（right column holds the quote）")
        XCTAssertTrue(hasInk(xRange: 618..<1172, yRange: 300..<640), "右栏应有今日任务（right column holds the tasks）")
        XCTAssertFalse(hasInk(xRange: 576..<616, yRange: 0..<height), "两栏之间不该有内容（the gutter stays empty）")
    }

    func testLandscapeClockBoardHasNoHeaderOrFooter() throws {
        let gray = try renderer(weather: injectedWeather).renderGray(clockDocument(weather: storedWeatherBlock()))
        // 页脚在 684 底边往上 46 px 处；定稿版这里必须是白的。
        // The paginated footer sits 46 px above the bottom edge; the finished layout keeps it white.
        var ink = 0
        for y in (height - 60)..<height {
            for x in 0..<width where gray[y * width + x] < 200 { ink += 1 }
        }
        XCTAssertEqual(ink, 0)
    }

    func testLandscapeClockBoardShrinksLongQuotesInsteadOfOverflowing() throws {
        var document = clockDocument(weather: storedWeatherBlock())
        document.blocks[2].body = String(repeating: "长风破浪会有时，直挂云帆济沧海。", count: 6)
        let renderer = renderer(weather: injectedWeather)
        XCTAssertEqual(renderer.pageCount(document), 1)
        let gray = try renderer.renderGray(document)
        let bounds = inkBounds(gray)
        XCTAssertLessThanOrEqual(bounds.maxY, height - Int(margin) + 8)
    }

    /* ---- 今日任务 / Today's tasks ---- */

    func testOnlyTodayAndOverdueUndoneTasksAreDrawn() throws {
        let clean = clockDocument(items: [
            item("回复邮件", due: "2026-12-10"),
            item("整理书架", due: "2026-12-09"),
            item("给父母打电话", due: "2026-12-06"),
        ], weather: storedWeatherBlock())
        let noisy = clockDocument(items: [
            item("回复邮件", due: "2026-12-10"),
            item("下周再说", due: "2026-12-20"),
            item("整理书架", due: "2026-12-09"),
            item("浇花", due: "2026-12-10", done: true),
            item("没写截止日"),
            item("给父母打电话", due: "2026-12-06"),
        ], weather: storedWeatherBlock())

        let renderer = renderer(weather: injectedWeather)
        XCTAssertEqual(try renderer.renderGray(clean), try renderer.renderGray(noisy))
    }

    func testOverflowTasksOnlyChangeTheCountLine() throws {
        let three = clockDocument(items: (0..<3).map { item("第 \($0 + 1) 项", due: "2026-12-10") },
                                  weather: storedWeatherBlock())
        let five = clockDocument(items: (0..<5).map { item("第 \($0 + 1) 项", due: "2026-12-10") },
                                 weather: storedWeatherBlock())
        let renderer = renderer(weather: injectedWeather)
        // 第 4、5 项不画，只把「还有 2 项」写出来：两页必须不同。
        // Rows four and five are never drawn, only the count line changes, so the pages differ.
        XCTAssertNotEqual(try renderer.renderGray(three), try renderer.renderGray(five))
    }

    /* ---- 天气 / Weather ---- */

    func testInjectedWeatherMatchesTheStoredValuesOfTheSameReading() throws {
        let document = clockDocument(weather: storedWeatherBlock())
        let injected = try renderer(weather: injectedWeather).renderGray(document)
        let stored = try renderer(weather: nil).renderGray(document)
        XCTAssertEqual(injected, stored)
    }

    func testADifferentReadingChangesTheWeatherSegment() throws {
        let document = clockDocument(weather: storedWeatherBlock())
        let warmer = DashboardWeather(place: "保定·徐水", temperature: 18, high: 21, low: 9, code: 61)
        XCTAssertNotEqual(
            try renderer(weather: injectedWeather).renderGray(document),
            try renderer(weather: warmer).renderGray(document)
        )
    }

    func testMissingWeatherFallsBackToPlaceholders() throws {
        let document = clockDocument()
        XCTAssertNil(document.weatherBlock)
        let gray = try renderer(weather: nil).renderGray(document)
        let bounds = inkBounds(gray)
        XCTAssertGreaterThanOrEqual(bounds.minX, Int(margin) - 8)
        XCTAssertLessThanOrEqual(bounds.maxY, height - Int(margin) + 8)
    }

    /* ---- 量化 / Quantization ---- */

    func testRenderedPixelsAreQuantizedToSixteenLevels() throws {
        let gray = try renderer(weather: injectedWeather).renderGray(clockDocument(weather: storedWeatherBlock()))
        let values = Set(gray)
        XCTAssertTrue(values.allSatisfy { $0 % 17 == 0 }, "所有像素都应是 17 的整数倍（every pixel is a multiple of 17）")
        XCTAssertLessThanOrEqual(values.count, 16)
        XCTAssertTrue(values.contains(255))
    }

    func testPortraitPagesAreQuantizedToo() throws {
        let document = clockDocument(weather: storedWeatherBlock())
        let gray = try DashboardRenderer(orientation: .portrait, now: fixedNow, calendar: calendar)
            .renderGray(document)
        XCTAssertTrue(Set(gray).allSatisfy { $0 % 17 == 0 })
    }

    /* ---- 兼容 / Compatibility ---- */

    func testOldJSONWithoutDueOrWeatherStillRendersTheClockBoard() throws {
        let json = """
        {"title":"今天","blocks":[{"type":"clock"},{"type":"list","items":[{"text":"回复邮件"}]}]}
        """
        let document = try DashboardDocument.decode(Data(json.utf8))
        XCTAssertNil(document.weatherBlock)
        XCTAssertNil(document.blocks[1].items.first?.due)
        let renderer = renderer(weather: nil)
        XCTAssertEqual(renderer.pageCount(document), 1)
        XCTAssertFalse(try renderer.renderGray(document).allSatisfy { $0 == 255 })
    }

    func testPortraitWithAClockBlockStillPaginates() {
        let document = clockDocument(weather: storedWeatherBlock())
        let portrait = DashboardRenderer(orientation: .portrait, now: fixedNow, calendar: calendar)
        XCTAssertGreaterThanOrEqual(portrait.pageCount(document), 1)
        // 横版定稿是单页，竖版仍走分页流，两个朝向的输出必须不同。
        // Landscape is one fixed page while portrait keeps the flow, so the outputs differ.
        let landscape = renderer(weather: injectedWeather)
        XCTAssertNotEqual(try? portrait.renderGray(document), try? landscape.renderGray(document))
    }
}
