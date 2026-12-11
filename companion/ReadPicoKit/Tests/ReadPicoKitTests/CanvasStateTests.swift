/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：GET /state 的契约测试。用 URLProtocol 替身，字段与 docs/PROTOCOL.md 一致。
 *
 * English: Contract tests for GET /state using a URLProtocol stub, with fields matching
 * docs/PROTOCOL.md.
 *
 * 冻结：替身只按协议返回 JSON 与状态码。
 * Frozen: The stub returns only protocol JSON and status codes.
 */

import Foundation
import XCTest

@testable import ReadPicoKit

final class CanvasStateTests: XCTestCase {
    private var session: URLSession!

    override func setUp() {
        super.setUp()
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StubURLProtocol.self]
        session = URLSession(configuration: configuration)
        StubURLProtocol.handler = nil
        StubURLProtocol.lastRequest = nil
    }

    override func tearDown() {
        StubURLProtocol.handler = nil
        StubURLProtocol.lastRequest = nil
        session.invalidateAndCancel()
        super.tearDown()
    }

    private static let stateJSON = """
    {
      "protocol": 1,
      "page": "canvas",
      "mode": "sta",
      "ready": true,
      "mdns": true,
      "ssid": "Home",
      "ip": "192.168.1.50",
      "url": "http://192.168.1.50",
      "width": 684,
      "height": 1216,
      "frames": 3,
      "failures": 1,
      "last_ms": 238,
      "last_upload_ms": 120000,
      "uptime_ms": 500000
    }
    """

    func testStateParsesAndUsesGet() async throws {
        StubURLProtocol.handler = { _ in
            (200, ["Content-Type": "application/json"], Data(Self.stateJSON.utf8))
        }
        let state = try await StateClient(session: session).fetch(from: "192.168.1.50")
        XCTAssertEqual(state.protocolVersion, CanvasProtocol.version)
        XCTAssertEqual(state.page, "canvas")
        XCTAssertEqual(state.mode, "sta")
        XCTAssertTrue(state.ready)
        XCTAssertEqual(state.mdns, true)
        XCTAssertEqual(state.ssid, "Home")
        XCTAssertEqual(state.ip, "192.168.1.50")
        XCTAssertEqual(state.width, CanvasProtocol.width)
        XCTAssertEqual(state.height, CanvasProtocol.height)
        XCTAssertEqual(state.frames, 3)
        XCTAssertEqual(state.failures, 1)
        XCTAssertEqual(state.lastMs, 238)
        XCTAssertEqual(state.lastUploadMs, 120000)
        XCTAssertEqual(state.uptimeMs, 500000)
        XCTAssertNil(state.pageCount)
        XCTAssertNil(state.pageIndex)
        XCTAssertFalse(state.isHotspot)

        let request = try XCTUnwrap(StubURLProtocol.lastRequest)
        XCTAssertEqual(request.httpMethod, "GET")
        XCTAssertEqual(request.url?.absoluteString, "http://192.168.1.50/state")
    }

    func testHotspotState() async throws {
        let body = Self.stateJSON
            .replacingOccurrences(of: "\"mode\": \"sta\"", with: "\"mode\": \"ap\"")
            .replacingOccurrences(of: "\"ip\": \"192.168.1.50\"", with: "\"ip\": \"\"")
        StubURLProtocol.handler = { _ in (200, [:], Data(body.utf8)) }
        let state = try await StateClient(session: session).fetch(from: "readpico-ab12.local")
        XCTAssertTrue(state.isHotspot)
        XCTAssertEqual(state.ip, "")
    }

    func testMultiPageStateParses() async throws {
        let body = Self.stateJSON.replacingOccurrences(
            of: "\"uptime_ms\": 500000",
            with: "\"uptime_ms\": 500000, \"page_count\": 3, \"page_index\": 1"
        )
        StubURLProtocol.handler = { _ in (200, [:], Data(body.utf8)) }
        let state = try await StateClient(session: session).fetch(from: "host")
        XCTAssertEqual(state.pageCount, 3)
        XCTAssertEqual(state.pageIndex, 1)
    }

    /// 仅开机毫秒数变化时，可见状态对比应视为相同，且整体 Equatable 仍不同。
    /// An uptime-only change compares as the same visible state while `Equatable` still differs.
    func testSameVisibleStateIgnoresUptimeOnlyChange() async throws {
        let first = try await fetch(Self.stateJSON)
        let later = try await fetch(Self.stateJSON.replacingOccurrences(
            of: "\"uptime_ms\": 500000",
            with: "\"uptime_ms\": 900000"
        ))

        XCTAssertNotEqual(first, later)
        XCTAssertTrue(first.sameVisibleState(as: later))
        XCTAssertTrue(later.sameVisibleState(as: first))
    }

    /// 任意可见字段变化都必须被识别 / any visible field change must be detected.
    func testSameVisibleStateDetectsVisibleChanges() async throws {
        let first = try await fetch(Self.stateJSON)

        let frameChange = try await fetch(Self.stateJSON.replacingOccurrences(
            of: "\"frames\": 3",
            with: "\"frames\": 4"
        ))
        XCTAssertFalse(first.sameVisibleState(as: frameChange))

        let pageChange = try await fetch(Self.stateJSON.replacingOccurrences(
            of: "\"uptime_ms\": 500000",
            with: "\"uptime_ms\": 500000, \"page_count\": 3, \"page_index\": 1"
        ))
        XCTAssertFalse(first.sameVisibleState(as: pageChange))

        let lastUploadChange = try await fetch(Self.stateJSON.replacingOccurrences(
            of: "\"last_upload_ms\": 120000",
            with: "\"last_upload_ms\": 222000"
        ))
        XCTAssertFalse(first.sameVisibleState(as: lastUploadChange))
    }

    private func fetch(_ body: String) async throws -> CanvasState {
        StubURLProtocol.handler = { _ in (200, [:], Data(body.utf8)) }
        return try await StateClient(session: session).fetch(from: "host")
    }

    func testBadStatusSurfacesBody() async {
        StubURLProtocol.handler = { _ in (503, [:], Data("503 Service Unavailable".utf8)) }
        do {
            _ = try await StateClient(session: session).fetch(from: "host")
            XCTFail("expected a bad status error")
        } catch let error as CanvasError {
            XCTAssertEqual(error, .badStatus(503, "503 Service Unavailable"))
        } catch {
            XCTFail("unexpected error \(error)")
        }
    }

    func testInvalidJSONIsReported() async {
        StubURLProtocol.handler = { _ in (200, [:], Data("not json".utf8)) }
        do {
            _ = try await StateClient(session: session).fetch(from: "host")
            XCTFail("expected a decoding error")
        } catch let error as CanvasError {
            guard case .stateDecoding = error else {
                return XCTFail("unexpected error \(error)")
            }
        } catch {
            XCTFail("unexpected error \(error)")
        }
    }

    func testServiceTypeAndHostConstants() {
        XCTAssertEqual(CanvasProtocol.serviceType, "_readpico._tcp")
        XCTAssertEqual(CanvasProtocol.mdnsHost, "readpico.local")
        XCTAssertEqual(try CanvasProtocol.url(for: "host", path: CanvasProtocol.statePath).absoluteString,
                       "http://host/state")
    }

    /* ---- 设备端时钟字体 / Device clock font ---- */

    /// `/state` 里的 `clock_font` / `clock_font_ok` 必须能解出来，并在编码时用同一组键名。
    /// `clock_font` / `clock_font_ok` in `/state` must decode, and encode back under the same keys.
    func testStateParsesClockFontFields() async throws {
        let body = Self.stateJSON.replacingOccurrences(
            of: "\"frames\": 3",
            with: "\"clock_font\": \"ChillDuanSansVF\", \"clock_font_ok\": true, \"frames\": 3"
        )
        StubURLProtocol.handler = { _ in (200, [:], Data(body.utf8)) }
        let state = try await StateClient(session: session).fetch(from: "host")
        XCTAssertEqual(state.clockFont, "ChillDuanSansVF")
        XCTAssertEqual(state.clockFontOK, true)
        XCTAssertEqual(state.clockFontMatches(requested: "ChillDuanSansVF"), true)

        let encoded = try JSONEncoder().encode(state)
        let text = String(decoding: encoded, as: UTF8.self)
        XCTAssertTrue(text.contains("\"clock_font\""))
        XCTAssertTrue(text.contains("\"clock_font_ok\""))
        let decoded = try JSONDecoder().decode(CanvasState.self, from: encoded)
        XCTAssertEqual(decoded.clockFont, state.clockFont)
        XCTAssertEqual(decoded.clockFontOK, state.clockFontOK)
    }

    /// 缺字体的设备、没请求字体、旧固件这三种情况都不能被当成一致。
    /// A device without the font, no request at all and older firmware must never read as a match.
    func testClockFontMismatchAndUnknownCases() async throws {
        let missing = Self.stateJSON.replacingOccurrences(
            of: "\"frames\": 3",
            with: "\"clock_font\": \"ArialUnicode\", \"clock_font_ok\": false, \"frames\": 3"
        )
        StubURLProtocol.handler = { _ in (200, [:], Data(missing.utf8)) }
        let state = try await StateClient(session: session).fetch(from: "host")
        XCTAssertEqual(state.clockFontMatches(requested: "ChillDuanSansVF"), false)
        XCTAssertNil(state.clockFontMatches(requested: nil), "没请求字体就不判断 / no request, no verdict")
        XCTAssertNil(state.clockFontMatches(requested: ""), "空字体名不判断 / an empty name is no request")

        // 旧固件：两个字段都缺，无法判断。/ Older firmware: both fields absent, nothing to judge.
        StubURLProtocol.handler = { _ in (200, [:], Data(Self.stateJSON.utf8)) }
        let old = try await StateClient(session: session).fetch(from: "host")
        XCTAssertNil(old.clockFont)
        XCTAssertNil(old.clockFontOK)
        XCTAssertNil(old.clockFontMatches(requested: "ChillDuanSansVF"))
    }

    /// 名字对上了但设备报没命中：字形解析失败，仍是不一致。
    /// The name matches but the device reports no hit: the glyphs failed to parse, still a mismatch.
    func testMatchingNameWithoutHitIsMismatch() async throws {
        let broken = Self.stateJSON.replacingOccurrences(
            of: "\"frames\": 3",
            with: "\"clock_font\": \"ChillDuanSansVF\", \"clock_font_ok\": false, \"frames\": 3"
        )
        StubURLProtocol.handler = { _ in (200, [:], Data(broken.utf8)) }
        let state = try await StateClient(session: session).fetch(from: "host")
        XCTAssertEqual(state.clockFont, "ChillDuanSansVF")
        XCTAssertEqual(state.clockFontOK, false)
        XCTAssertEqual(state.clockFontMatches(requested: "ChillDuanSansVF"), false)
    }

    /// 时钟没在走时设备报空串：这是「未知」而不是不一致——帧刚落地、还没到下一轮 tick 解析字体，
    /// 或此刻根本没有设备端时钟。判成不一致会让 CLI 第一次轮询就 exit 1、App 立刻红字。
    /// 原名 testInactiveClockReportsEmptyFontAsMismatch；M17.1 起空串按未知处理。
    /// An inactive clock reports an empty name, which is unknown rather than a mismatch: the frame
    /// may have just landed before the next tick resolved the font, or no device clock is running.
    /// Reading it as a mismatch made the CLI exit 1 on its first poll and the app show red text.
    /// Formerly testInactiveClockReportsEmptyFontAsMismatch; empty counts as unknown since M17.1.
    func testInactiveClockReportsEmptyFontAsUnknown() async throws {
        let inactive = Self.stateJSON.replacingOccurrences(
            of: "\"frames\": 3",
            with: "\"clock_font\": \"\", \"clock_font_ok\": false, \"frames\": 3"
        )
        StubURLProtocol.handler = { _ in (200, [:], Data(inactive.utf8)) }
        let state = try await StateClient(session: session).fetch(from: "host")
        XCTAssertEqual(state.clockFont, "")
        XCTAssertNil(state.clockFontMatches(requested: "ChillDuanSansVF"))
    }

    /* ---- 朝向 / Orientation ---- */

    func testLandscapeStateParsesOrientation() async throws {
        let body = Self.stateJSON
            .replacingOccurrences(of: "\"width\": 684", with: "\"width\": 1216")
            .replacingOccurrences(of: "\"height\": 1216", with: "\"height\": 684")
            .replacingOccurrences(of: "\"frames\": 3", with: "\"orientation\": \"landscape\", \"frames\": 3")
        StubURLProtocol.handler = { _ in (200, [:], Data(body.utf8)) }
        let state = try await StateClient(session: session).fetch(from: "host")
        XCTAssertEqual(state.orientation, .landscape)
        XCTAssertEqual(state.canvasOrientation, .landscape)
        XCTAssertEqual(state.width, CanvasProtocol.landscapeWidth)
        XCTAssertEqual(state.height, CanvasProtocol.landscapeHeight)
    }

    func testOldFirmwareWithoutOrientationFallsBackToPortrait() async throws {
        StubURLProtocol.handler = { _ in (200, [:], Data(Self.stateJSON.utf8)) }
        let state = try await StateClient(session: session).fetch(from: "host")
        XCTAssertNil(state.orientation)
        XCTAssertEqual(state.canvasOrientation, .portrait)
    }

    func testOrientationDerivesFromCanvasSizeWhenMissing() {
        // 没有 orientation 字段时按宽高推：1216×684 才算横版。
        // Without the orientation field the canvas size decides: only 1216x684 is landscape.
        XCTAssertEqual(CanvasOrientation.forSize(width: 1216, height: 684), .landscape)
        XCTAssertEqual(CanvasOrientation.forSize(width: 684, height: 1216), .portrait)
        XCTAssertEqual(CanvasOrientation.forSize(width: 800, height: 600), .portrait)
        XCTAssertEqual(CanvasOrientation.parse(nil), .portrait)
        XCTAssertEqual(CanvasOrientation.parse("LAndscape"), .landscape)
        XCTAssertEqual(CanvasOrientation.parse("sideways"), .portrait)

        // 两种朝向的 1bpp 长度不同，设备靠长度就能认出朝向。
        // The two orientations differ in 1bpp length, so the device can tell them apart by size alone.
        XCTAssertEqual(CanvasOrientation.landscape.bitmapBytes, 152 * 684)
        XCTAssertEqual(CanvasProtocol.bitmapBytes, 86 * 1216)
    }
}
