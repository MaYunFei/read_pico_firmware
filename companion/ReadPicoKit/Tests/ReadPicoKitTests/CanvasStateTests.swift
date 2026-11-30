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
}
