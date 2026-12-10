/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：天气取数与今日任务筛选的单元测试：WMO 码映射、Open-Meteo 响应解析、
 * 城市解析、due 解析与「今天 / 逾期 N 天」标签、三条上限与溢出计数。
 * 全部离线，用固定的响应样本与固定日期。
 *
 * English: Unit tests for the weather fetch and the today-task filter: WMO mapping,
 * Open-Meteo response decoding, city resolution, due parsing with the 今天 / 逾期 N 天
 * labels, the three-row cap and the overflow count. Everything is offline, using a fixed
 * response sample and a fixed date.
 *
 * 冻结：不发网络请求；HTTP 取数只测注入的替身。
 * Frozen: No network requests; the HTTP path is only tested through an injected stand-in.
 */

import Foundation
import XCTest

@testable import ReadPicoKit

final class DashboardWeatherTests: XCTestCase {
    private var calendar: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Asia/Shanghai") ?? .current
        return calendar
    }

    private var today: Date {
        calendar.date(from: DateComponents(year: 2026, month: 12, day: 10, hour: 9, minute: 30)) ?? Date()
    }

    /* ---- WMO 码 / WMO codes ---- */

    func testWeatherCodeMappingCoversTheCommonWMOValues() {
        XCTAssertEqual(DashboardWeather.summary(for: 0), "晴")
        XCTAssertEqual(DashboardWeather.summary(for: 3), "阴")
        XCTAssertEqual(DashboardWeather.summary(for: 45), "雾")
        XCTAssertEqual(DashboardWeather.summary(for: 63), "中雨")
        XCTAssertEqual(DashboardWeather.summary(for: 75), "大雪")
        XCTAssertEqual(DashboardWeather.summary(for: 95), "雷阵雨")
        XCTAssertEqual(DashboardWeather.summary(for: 999), "—")
        XCTAssertEqual(DashboardWeather.summary(for: nil), "—")

        XCTAssertEqual(DashboardWeather.symbol(forCode: 0), .clear)
        XCTAssertEqual(DashboardWeather.symbol(forCode: 2), .partlyCloudy)
        XCTAssertEqual(DashboardWeather.symbol(forCode: 45), .fog)
        XCTAssertEqual(DashboardWeather.symbol(forCode: 61), .rain)
        XCTAssertEqual(DashboardWeather.symbol(forCode: 71), .snow)
        XCTAssertEqual(DashboardWeather.symbol(forCode: 96), .thunder)
    }

    func testTemperatureAndRangeTextFallBackToDashes() {
        let warm = DashboardWeather(place: "保定·徐水", temperature: 12, high: 18, low: 6, code: 1)
        XCTAssertEqual(warm.temperatureText, "12°")
        XCTAssertEqual(warm.rangeText, "18° / 6°")
        XCTAssertTrue(warm.hasReading)

        let empty = DashboardWeather(place: "保定·徐水")
        XCTAssertEqual(empty.temperatureText, "—")
        XCTAssertEqual(empty.rangeText, "—")
        XCTAssertEqual(empty.summary, "—")
        XCTAssertNil(empty.symbol)
        XCTAssertFalse(empty.hasReading)
    }

    /* ---- 城市 / Cities ---- */

    func testCityResolutionKeepsTheTypedNameAndTheDefaultCoordinates() {
        XCTAssertEqual(WeatherCity.named("保定·徐水"), WeatherCity.defaultCity)
        let unknown = WeatherCity.named(" 某个小镇 ")
        XCTAssertEqual(unknown.name, "某个小镇")
        XCTAssertEqual(unknown.latitude, WeatherCity.defaultCity.latitude)
        XCTAssertEqual(unknown.longitude, WeatherCity.defaultCity.longitude)
        XCTAssertEqual(WeatherCity.named("   "), WeatherCity.defaultCity)
    }

    func testRequestURLAsksForTheCurrentReadingAndTodaysRange() {
        let url = try? XCTUnwrap(WeatherService.url(for: .defaultCity))
        let text = url?.absoluteString ?? ""
        XCTAssertTrue(text.contains("latitude=39.0200"))
        XCTAssertTrue(text.contains("longitude=115.6600"))
        XCTAssertTrue(text.contains("current=temperature_2m,weather_code"))
        XCTAssertTrue(text.contains("daily=temperature_2m_max,temperature_2m_min"))
        XCTAssertTrue(text.contains("timezone=Asia/Shanghai"))
    }

    /* ---- 响应解析 / Response decoding ---- */

    private var sampleResponse: Data {
        Data("""
        {
          "latitude": 39.02,
          "longitude": 115.66,
          "timezone": "Asia/Shanghai",
          "current": { "time": "2026-12-10T09:30", "interval": 900, "temperature_2m": -1.4, "weather_code": 0 },
          "daily": {
            "time": ["2026-12-10"],
            "temperature_2m_max": [0.6],
            "temperature_2m_min": [-5.2]
          }
        }
        """.utf8)
    }

    func testDecodingAnOpenMeteoResponseRoundsToWholeDegrees() throws {
        let weather = try XCTUnwrap(WeatherService.decode(sampleResponse, place: "保定·徐水"))
        XCTAssertEqual(weather.place, "保定·徐水")
        XCTAssertEqual(weather.temperature, -1)
        XCTAssertEqual(weather.high, 1)
        XCTAssertEqual(weather.low, -5)
        XCTAssertEqual(weather.code, 0)
        XCTAssertEqual(weather.summary, "晴")
    }

    func testDecodingRejectsPayloadsWithoutAnyReading() {
        let empty = Data(#"{"current":{},"daily":{}}"#.utf8)
        XCTAssertNil(WeatherService.decode(empty, place: "保定·徐水"))
        XCTAssertNil(WeatherService.decode(Data("not json".utf8), place: "保定·徐水"))
    }

    func testFetchFailureReturnsNilSoTheBoardCanFallBack() async {
        let service = WeatherService(fetch: { _ in throw URLError(.timedOut) })
        let weather = await service.current(city: .defaultCity)
        XCTAssertNil(weather)

        let succeeding = WeatherService(fetch: { request in
            (Data("""
            {"current":{"temperature_2m":5.0,"weather_code":3},"daily":{"temperature_2m_max":[9.0],"temperature_2m_min":[1.0]}}
            """.utf8), HTTPURLResponse(
                url: request.url ?? URL(string: "https://example.invalid")!,
                statusCode: 200,
                httpVersion: nil,
                headerFields: nil
            )!)
        })
        let fetched = await succeeding.current(city: .defaultCity)
        XCTAssertEqual(fetched?.temperature, 5)
        XCTAssertEqual(fetched?.code, 3)
        XCTAssertEqual(fetched?.place, "保定·徐水")
    }

    /* ---- 写回区块 / Recording into the block ---- */

    func testRecordingWeatherFillsAnExistingBlockAndAppendsWhenAbsent() {
        let snapshot = DashboardWeather(place: "保定·徐水", temperature: 2, high: 6, low: -3, code: 71)
        let bare = DashboardDocument(title: "今天")
        let recorded = bare.recordingWeather(snapshot)
        XCTAssertEqual(recorded.blocks.count, 1)
        XCTAssertEqual(recorded.blocks[0].type, DashboardDocument.Kind.weather.rawValue)
        XCTAssertEqual(recorded.blocks[0].temperature, 2)
        XCTAssertEqual(recorded.blocks[0].code, 71)

        let again = recorded.recordingWeather(DashboardWeather(place: "北京", temperature: 9, code: 0))
        XCTAssertEqual(again.blocks.count, 1)
        XCTAssertEqual(again.blocks[0].place, "北京")
        XCTAssertEqual(again.blocks[0].temperature, 9)
        XCTAssertEqual(again.blocks[0].high, 6)
        XCTAssertEqual(again.blocks[0].low, -3)
    }

    /* ---- 今日任务 / Today's plan ---- */

    func testPlanKeepsOnlyTodayAndOverdueUndoneRows() {
        let items = [
            DashboardDocument.Item(text: "今天到期", due: "2026-12-10"),
            DashboardDocument.Item(text: "昨天到期", due: "2026-12-09"),
            DashboardDocument.Item(text: "明天到期", due: "2026-12-11"),
            DashboardDocument.Item(text: "已完成", done: true, due: "2026-12-10"),
            DashboardDocument.Item(text: "没有截止日"),
            DashboardDocument.Item(text: "坏日期", due: "下周三"),
        ]
        let plan = DashboardTodayPlan.make(from: items, now: today, calendar: calendar)
        XCTAssertEqual(plan.total, 2)
        XCTAssertEqual(plan.shown.map(\.text), ["今天到期", "昨天到期"])
        XCTAssertEqual(plan.shown.map(\.dueLabel), ["今天", "逾期 1 天"])
        XCTAssertEqual(plan.remaining, 0)
        XCTAssertEqual(plan.heading, "今日 · 2 项")
    }

    func testPlanShowsAtMostThreeAndCountsTheRest() {
        let items = (0..<5).map {
            DashboardDocument.Item(text: "第 \($0 + 1) 项", due: "2026-12-10")
        }
        let plan = DashboardTodayPlan.make(from: items, now: today, calendar: calendar)
        XCTAssertEqual(plan.total, 5)
        XCTAssertEqual(plan.shown.count, 3)
        XCTAssertEqual(plan.remaining, 2)
        XCTAssertEqual(plan.overflowText, "还有 2 项")
    }

    func testPlanIsEmptyWithoutDueDates() {
        let items = [DashboardDocument.Item(text: "没有截止日")]
        let plan = DashboardTodayPlan.make(from: items, now: today, calendar: calendar)
        XCTAssertEqual(plan.total, 0)
        XCTAssertTrue(plan.shown.isEmpty)
        XCTAssertEqual(plan.heading, "今日 · 0 项")
    }

    func testDueParsingAcceptsPlainDatesAndISOTimestamps() {
        let plain = DashboardDueDate.parse("2026-12-09", calendar: calendar)
        XCTAssertNotNil(plain)
        let stamped = DashboardDueDate.parse("2026-12-09T08:30:00+08:00", calendar: calendar)
        XCTAssertNotNil(stamped)
        XCTAssertEqual(
            calendar.dateComponents([.day], from: plain ?? Date(), to: stamped ?? Date()).day,
            0
        )
        // 不是日期也不是时间戳就是「没写」；斜杠分隔的写法系统解析器容忍，不当错。
        // Anything that is neither a date nor a timestamp counts as absent; the system parser
        // tolerates slash separators, which is not an error.
        XCTAssertNil(DashboardDueDate.parse("下周三", calendar: calendar))
        XCTAssertNil(DashboardDueDate.parse("", calendar: calendar))
        XCTAssertNil(DashboardDueDate.parse(nil, calendar: calendar))
    }

    /* ---- 解码兼容 / Decoding compatibility ---- */

    func testDecodingAcceptsWeatherValuesAndDueWithoutBreakingOldJSON() throws {
        let json = """
        {
          "title": "今天",
          "blocks": [
            { "type": "weather", "place": "保定·徐水", "temperature": 3, "high": 7, "low": -4, "code": 1 },
            { "type": "list", "items": [ { "text": "回复邮件", "due": "2026-12-10" } ] }
          ]
        }
        """
        let document = try DashboardDocument.decode(Data(json.utf8))
        let weather = try XCTUnwrap(document.weatherBlock)
        XCTAssertEqual(weather.temperature, 3)
        XCTAssertEqual(weather.high, 7)
        XCTAssertEqual(weather.low, -4)
        XCTAssertEqual(weather.code, 1)
        XCTAssertEqual(weather.place, "保定·徐水")
        XCTAssertEqual(document.blocks[1].items.first?.due, "2026-12-10")

        let old = """
        {"title":"旧看板","blocks":[{"type":"list","items":[{"text":"回复邮件"}]}]}
        """
        let oldDocument = try DashboardDocument.decode(Data(old.utf8))
        XCTAssertNil(oldDocument.weatherBlock)
        XCTAssertNil(oldDocument.blocks[0].items.first?.due)
    }

    func testRoundTripKeepsTheWeatherBlock() throws {
        let document = DashboardDocument(
            title: "今天",
            blocks: [DashboardDocument.Block(
                type: DashboardDocument.Kind.weather.rawValue,
                place: "保定·徐水",
                temperature: 3,
                high: 7,
                low: -4,
                code: 1
            )]
        )
        let data = try JSONEncoder().encode(document)
        let decoded = try DashboardDocument.decode(data)
        XCTAssertEqual(decoded.weatherBlock?.temperature, 3)
        XCTAssertEqual(decoded.weatherBlock?.code, 1)
        XCTAssertEqual(decoded.weatherBlock?.place, "保定·徐水")
    }
}
