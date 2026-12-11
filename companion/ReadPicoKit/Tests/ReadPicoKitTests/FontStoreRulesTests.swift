/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：字体入库规则与状态字段测试。名字白名单、超限与空间不足的判定与设备端
 * `font_store_policy.h` 同一套规则；`/state` 的 `sd_free` / `sd_total` 缺字段按 0。
 *
 * English: Tests for the font-intake rules and the new state fields. The name whitelist,
 * the size cap and the free-space verdict follow the same rules as the device's
 * `font_store_policy.h`; `/state`'s `sd_free` / `sd_total` read as 0 when absent.
 *
 * 冻结：只测纯函数与解码；不发请求。
 * Frozen: Pure functions and decoding only; no requests are made.
 */

import XCTest
@testable import ReadPicoKit

final class FontStoreRulesTests: XCTestCase {
    func testFontNameIsTheStem() {
        XCTAssertEqual(FontStoreRules.fontName(for: URL(fileURLWithPath: "/tmp/SourceHanSans.ttf")), "SourceHanSans")
        XCTAssertEqual(FontStoreRules.fontName(for: URL(fileURLWithPath: "/tmp/My Font 2.otf")), "My Font 2")
    }

    func testLegalNamesPass() {
        for name in ["a.ttf", "SourceHanSans.ttf", "SOURCEHAN.TTF", "font.otf", "字体.ttf", "My Font 2.otf"] {
            XCTAssertTrue(FontStoreRules.checkName(name), name)
        }
    }

    func testIllegalNamesFail() {
        for name in ["", "a", "font", "font.ttf.part", "font.woff", ".ttf", ".hidden.ttf",
                     "../font.ttf", "fonts/font.ttf", "fonts\\font.ttf", "a..ttf", "..", "font.ttf.",
                     "font\".ttf", "font*.ttf", "font?.ttf", "font|.ttf", "font<.ttf", "font:a.ttf"] {
            XCTAssertFalse(FontStoreRules.checkName(name), name)
        }
    }

    func testLengthBoundary() {
        let ok = String(repeating: "a", count: 116) + ".ttf"   // 120 字节 / 120 bytes
        XCTAssertTrue(FontStoreRules.checkName(ok))
        let long = String(repeating: "a", count: 117) + ".ttf"  // 121 字节 / 121 bytes
        XCTAssertFalse(FontStoreRules.checkName(long))
    }

    func testSizeVerdicts() {
        let name = "font.ttf"
        XCTAssertEqual(FontStoreRules.check(name: name, size: 0, free: 1 << 30), .tooLarge(0))
        XCTAssertEqual(FontStoreRules.check(name: name, size: FontStoreRules.maxBytes + 1, free: 1 << 30),
                       .tooLarge(FontStoreRules.maxBytes + 1))
        XCTAssertEqual(FontStoreRules.check(name: name, size: FontStoreRules.maxBytes, free: 1 << 30), .ok)
        XCTAssertEqual(FontStoreRules.check(name: "../font.ttf", size: 1000, free: 1 << 30),
                       .badName("../font.ttf"))
    }

    func testSpaceVerdicts() {
        let name = "font.ttf"
        let size = 16 * 1024 * 1024
        let needed = size + FontStoreRules.marginBytes
        // 够用 / enough
        XCTAssertEqual(FontStoreRules.check(name: name, size: size, free: needed), .ok)
        // 差一个字节 / one byte short
        XCTAssertEqual(FontStoreRules.check(name: name, size: size, free: needed - 1),
                       .noSpace(needed: needed, free: needed - 1))
        // 无卡 / no card
        XCTAssertEqual(FontStoreRules.check(name: name, size: size, free: 0),
                       .noSpace(needed: needed, free: 0))
        // 设备没报空间（旧固件）：跳过空间判断 / no space reported (older firmware): the check is skipped
        XCTAssertEqual(FontStoreRules.check(name: name, size: size, free: nil), .ok)
    }

    func testQueryEncoding() {
        // 设备端只按百分号解码，空格与 '+' 都必须转义。/ The device only percent-decodes, so spaces and '+' must be escaped.
        XCTAssertEqual(FontStoreClient.percentEncoded("My Font.ttf"), "My%20Font.ttf")
        XCTAssertEqual(FontStoreClient.percentEncoded("a+b.ttf"), "a%2Bb.ttf")
        XCTAssertEqual(FontStoreClient.percentEncoded("SourceHanSans.ttf"), "SourceHanSans.ttf")
        XCTAssertEqual(FontStoreClient.percentEncoded("100%.ttf"), "100%25.ttf")
        XCTAssertEqual(FontStoreClient.percentEncoded("字体.ttf"), "%E5%AD%97%E4%BD%93.ttf")
    }
}

final class CanvasStateFontFieldsTests: XCTestCase {
    private func decode(_ json: String) throws -> CanvasState {
        try JSONDecoder().decode(CanvasState.self, from: Data(json.utf8))
    }

    private static let base = """
    {"protocol":1,"page":"canvas","mode":"sta","ready":true,"mdns":true,"ssid":"Home",
     "ip":"192.168.1.50","url":"http://192.168.1.50","width":684,"height":1216,
     "frames":1,"failures":0,"last_ms":10,"last_upload_ms":1000,"uptime_ms":2000
    """

    func testCardSpaceDecodes() throws {
        let state = try decode(Self.base + ",\"sd_free\":123456789,\"sd_total\":16000000000}")
        XCTAssertEqual(state.sdFree, 123_456_789)
        XCTAssertEqual(state.sdTotal, 16_000_000_000)
        XCTAssertEqual(state.sdFreeBytes, 123_456_789)
        XCTAssertEqual(state.sdTotalBytes, 16_000_000_000)
    }

    func testCardSpaceDefaultsToZero() throws {
        let state = try decode(Self.base + "}")
        XCTAssertNil(state.sdFree)
        XCTAssertNil(state.sdTotal)
        XCTAssertEqual(state.sdFreeBytes, 0)
        XCTAssertEqual(state.sdTotalBytes, 0)
    }

    func testUptimeIsTheOnlyDifference() throws {
        let one = try decode(Self.base + ",\"sd_free\":100,\"sd_total\":200,\"uptime_ms\":10}")
        let two = try decode(Self.base + ",\"sd_free\":100,\"sd_total\":200,\"uptime_ms\":99}")
        XCTAssertTrue(one.sameVisibleState(as: two))
        let three = try decode(Self.base + ",\"sd_free\":101,\"sd_total\":200,\"uptime_ms\":10}")
        XCTAssertFalse(one.sameVisibleState(as: three))
    }
}
