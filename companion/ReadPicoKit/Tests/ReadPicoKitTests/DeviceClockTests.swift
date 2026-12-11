/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：M17 设备端时钟的单元测试：`device_clock` 字段的解码与编码、定稿版式给出的矩形、
 * 留白渲染与不带该字段的渲染除矩形外逐像素相同、头部字段串，以及天气快照的一小时缓存。
 * 全部离线，日期与时钟都可注入。
 *
 * English: Unit tests for the M17 device-side clock: decoding and encoding `device_clock`, the
 * rectangle the finished layout hands over, a blanked render that differs from the plain one
 * only inside that rectangle, the header field string, and the weather snapshot's hourly cache.
 * Everything is offline, with an injectable date and clock.
 *
 * 冻结：不发网络请求；渲染用注入的固定日期，不读系统时钟。
 * Frozen: No network requests; rendering uses an injected date and never reads the system clock.
 */

import CoreGraphics
import Foundation
import XCTest

@testable import ReadPicoKit

final class DeviceClockTests: XCTestCase {
    private let landscapeWidth = CanvasProtocol.landscapeWidth
    private let landscapeHeight = CanvasProtocol.landscapeHeight

    private var calendar: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Asia/Shanghai") ?? .current
        return calendar
    }

    private var moment: Date {
        calendar.date(from: DateComponents(year: 2026, month: 12, day: 10, hour: 9, minute: 5)) ?? Date()
    }

    /// 定稿时钟看板：时钟 / 月历 / 名言 / 一条清单。
    /// The finished clock board: clock, calendar, quote and one checklist.
    private var board: DashboardDocument {
        DashboardDocument(
            title: "今天",
            blocks: [
                DashboardDocument.Block(type: "clock"),
                DashboardDocument.Block(type: "calendar"),
                DashboardDocument.Block(type: "quote"),
                DashboardDocument.Block(
                    type: "list",
                    items: [DashboardDocument.Item(text: "回复邮件", detail: "14:00 前")]
                ),
            ]
        )
    }

    private func renderer(font: URL? = nil) -> DashboardRenderer {
        DashboardRenderer(
            orientation: .landscape,
            now: moment,
            calendar: calendar,
            clockFontURL: font
        )
    }

    /* ---- JSON 字段 / The JSON field ---- */

    func testDecodesDeviceClockFromJSON() throws {
        let json = """
        {
          "title": "看板",
          "blocks": [{ "type": "clock" }],
          "device_clock": {
            "rect": [44, 82, 530, 336],
            "time_px": 186,
            "date_px": 31,
            "date_gap": 78,
            "font": "ChillDuanSansVF"
          }
        }
        """
        let document = try DashboardDocument.decode(Data(json.utf8))
        let clock = try XCTUnwrap(document.deviceClock)
        XCTAssertEqual(clock.rect, DashboardDeviceClock.Rect(x: 44, y: 82, width: 530, height: 336))
        XCTAssertEqual(clock.timePx, 186)
        XCTAssertEqual(clock.datePx, 31)
        XCTAssertEqual(clock.dateGap, 78)
        XCTAssertEqual(clock.font, "ChillDuanSansVF")
    }

    func testOlderJSONWithoutDeviceClockStillDecodes() throws {
        let document = try DashboardDocument.decode(Data(#"{"title":"旧","blocks":[{"type":"clock"}]}"#.utf8))
        XCTAssertNil(document.deviceClock)
    }

    func testMalformedDeviceClockIsIgnoredInsteadOfFailing() throws {
        let json = """
        {"title": "坏", "blocks": [{"type": "clock"}], "device_clock": {"rect": "nope"}}
        """
        let document = try DashboardDocument.decode(Data(json.utf8))
        XCTAssertNil(document.deviceClock, "字段不合法时按没有设备时钟处理 / a bad field means no device clock")
    }

    func testDeviceClockRoundTripsThroughJSON() throws {
        let clock = DashboardDeviceClock(
            rect: DashboardDeviceClock.Rect(x: 44, y: 82, width: 530, height: 336),
            timePx: 186,
            datePx: 31,
            dateGap: 78,
            font: "ChillDuanSansVF"
        )
        var document = board
        document.deviceClock = clock
        let encoded = try JSONEncoder().encode(document)
        let decoded = try DashboardDocument.decode(encoded)
        XCTAssertEqual(decoded.deviceClock, clock)
    }

    func testHeaderValueCarriesGeometryAndUTC() {
        let clock = DashboardDeviceClock(
            rect: DashboardDeviceClock.Rect(x: 44, y: 82, width: 530, height: 336),
            timePx: 186,
            datePx: 31,
            dateGap: 78,
            font: "ChillDuanSansVF"
        )
        XCTAssertEqual(clock.headerValue(utc: 1_797_000_000), "44,82,530,336,186,31,78,1797000000,ChillDuanSansVF")
        XCTAssertEqual(clock.headerValue(), "44,82,530,336,186,31,78,0,ChillDuanSansVF")
        var plain = clock
        plain.font = nil
        XCTAssertEqual(plain.headerValue(), "44,82,530,336,186,31,78,0")
    }

    /* ---- 矩形 / The rectangle ---- */

    func testDeviceClockRectSitsInsideTheLandscapeCanvas() throws {
        let clock = try XCTUnwrap(renderer().deviceClock(board))
        XCTAssertGreaterThanOrEqual(clock.rect.x, 0)
        XCTAssertGreaterThanOrEqual(clock.rect.y, 0)
        XCTAssertLessThanOrEqual(clock.rect.x + clock.rect.width, landscapeWidth)
        XCTAssertLessThanOrEqual(clock.rect.y + clock.rect.height, landscapeHeight)
        XCTAssertEqual(clock.rect.x, 44)
        XCTAssertEqual(clock.rect.width, 530)
        XCTAssertEqual(clock.datePx, 31)
        XCTAssertGreaterThan(clock.timePx, clock.datePx)
    }

    func testDeviceClockOnlyExistsForTheLandscapeClockBoard() {
        XCTAssertNil(
            DashboardRenderer(orientation: .portrait, now: moment, calendar: calendar).deviceClock(board)
        )
        let plain = DashboardDocument(title: "普通", blocks: [DashboardDocument.Block(type: "list")])
        XCTAssertNil(renderer().deviceClock(plain))
    }

    /* ---- 留白渲染 / The blanked render ---- */

    func testDeviceClockBlankedRenderDiffersOnlyInsideItsRect() throws {
        let clock = try XCTUnwrap(renderer().deviceClock(board))
        let plain = try renderer().renderGray(board)
        var blankedDocument = board
        blankedDocument.deviceClock = clock
        let blanked = try renderer().renderGray(blankedDocument)

        XCTAssertEqual(plain.count, blanked.count)
        var differencesOutside = 0
        var inkInside = 0
        for y in 0..<landscapeHeight {
            for x in 0..<landscapeWidth {
                let index = y * landscapeWidth + x
                let inside = x >= clock.rect.x && x < clock.rect.x + clock.rect.width
                    && y >= clock.rect.y && y < clock.rect.y + clock.rect.height
                if inside {
                    if blanked[index] < 250 { inkInside += 1 }
                } else if plain[index] != blanked[index] {
                    differencesOutside += 1
                }
            }
        }
        XCTAssertEqual(differencesOutside, 0, "矩形外不该有任何变化 / nothing may change outside the rect")
        XCTAssertEqual(inkInside, 0, "矩形必须是留白 / the rect must be blank")
        // 不带设备时钟时矩形里确实有时间与日期，说明留白清掉的是真实内容。
        // Without a device clock the rect really holds the time and date, so the blanking removed content.
        var plainInkInside = 0
        for y in clock.rect.y..<(clock.rect.y + clock.rect.height) {
            for x in clock.rect.x..<(clock.rect.x + clock.rect.width) where plain[y * landscapeWidth + x] < 128 {
                plainInkInside += 1
            }
        }
        XCTAssertGreaterThan(plainInkInside, 100)
    }

    func testBlankedRenderKeepsTheQuantizedSixteenLevels() throws {
        var document = board
        document.deviceClock = try XCTUnwrap(renderer().deviceClock(board))
        let pixels = try renderer().renderGray(document)
        XCTAssertTrue(pixels.allSatisfy { $0 % 17 == 0 })
        XCTAssertEqual(renderer().pageCount(document), 1)
    }

    /* ---- 天气缓存 / Weather cache ---- */

    func testWeatherSnapshotIsReusedForAnHour() async {
        final class Counter: @unchecked Sendable {
            var calls = 0
        }
        let counter = Counter()
        let service = WeatherService(fetch: { request in
            counter.calls += 1
            let body = Data("""
            {"current":{"temperature_2m":5.0,"weather_code":3},
             "daily":{"temperature_2m_max":[9.0],"temperature_2m_min":[1.0]}}
            """.utf8)
            return (body, HTTPURLResponse(
                url: request.url ?? URL(string: "https://example.invalid")!,
                statusCode: 200,
                httpVersion: nil,
                headerFields: nil
            )!)
        })
        let start = Date(timeIntervalSince1970: 1_797_000_000)
        let held = HeldClock(start)
        let cache = WeatherSnapshotCache(service: service, now: { held.value })

        let first = await cache.current(city: .defaultCity)
        let second = await cache.current(city: .defaultCity)
        XCTAssertEqual(first?.temperature, 5)
        XCTAssertEqual(second?.temperature, 5)
        XCTAssertEqual(counter.calls, 1, "一小时内只取一次 / one fetch inside the hour")

        held.value = start.addingTimeInterval(WeatherSnapshotCache.lifetime + 60)
        _ = await cache.current(city: .defaultCity)
        XCTAssertEqual(counter.calls, 2, "过期后重新取数 / a fetch after the lifetime")
    }

    func testWeatherFailureIsNotCached() async {
        final class Flag: @unchecked Sendable {
            var fail = true
            var calls = 0
        }
        let flag = Flag()
        let service = WeatherService(fetch: { request in
            flag.calls += 1
            if flag.fail { throw URLError(.timedOut) }
            let body = Data(#"{"current":{"temperature_2m":7.0,"weather_code":0}}"#.utf8)
            return (body, HTTPURLResponse(
                url: request.url ?? URL(string: "https://example.invalid")!,
                statusCode: 200,
                httpVersion: nil,
                headerFields: nil
            )!)
        })
        let cache = WeatherSnapshotCache(service: service, now: { Date(timeIntervalSince1970: 1_797_000_000) })
        let failed = await cache.current(city: .defaultCity)
        XCTAssertNil(failed)
        flag.fail = false
        let recovered = await cache.current(city: .defaultCity)
        XCTAssertEqual(recovered?.temperature, 7)
        XCTAssertEqual(flag.calls, 2)
    }
}

/// 可改的注入时钟：缓存测试要跨越一小时。/ A mutable injected clock, so the cache can cross an hour.
private final class HeldClock: @unchecked Sendable {
    var value: Date

    init(_ value: Date) {
        self.value = value
    }
}
