/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：听书客户端重连测试。用替身 WebSocket 驱动断开、指数退避、立即重连与
 * state 补发，不碰真实网络。
 *
 * English: Listen client reconnection tests. A stand-in WebSocket drives drops,
 * exponential backoff, immediate retry and state replay without touching the network.
 *
 * 冻结：替身只按设定断开或保持；不发起真实 HTTP 或 WebSocket 请求。
 * Frozen: The stand-ins only drop or hold as configured; no real HTTP or WebSocket traffic.
 */

import Foundation
import XCTest

@testable import ReadPicoKit

final class ListenClientReconnectTests: XCTestCase {
    /// 线程安全的记录器，回调可能来自任意线程。/ Thread-safe recorder; callbacks may arrive from any thread.
    private final class Recorder<T>: @unchecked Sendable {
        private let lock = NSLock()
        private var value: T

        init(_ value: T) {
            self.value = value
        }

        func mutate(_ body: (inout T) -> Void) {
            lock.lock()
            defer { lock.unlock() }
            body(&value)
        }

        var current: T {
            lock.lock()
            defer { lock.unlock() }
            return value
        }
    }

    private final class FakeSocket: ListenSocketTransport, @unchecked Sendable {
        enum Mode {
            case dropSoon
            case hold
        }

        private let mode: Mode
        private let sent: Recorder<[String]>

        init(mode: Mode, sent: Recorder<[String]>) {
            self.mode = mode
            self.sent = sent
        }

        func resume() {}

        func receive() async throws -> ListenSocketFrame {
            switch mode {
            case .dropSoon:
                try? await Task.sleep(nanoseconds: 3_000_000)
                throw URLError(.cannotConnectToHost)
            case .hold:
                try await Task.sleep(nanoseconds: 30_000_000_000)
                throw URLError(.timedOut)
            }
        }

        func send(text: String) async throws {
            sent.mutate { $0.append(text) }
        }

        func cancel() {}
    }

    private final class SocketFactory: @unchecked Sendable {
        let mode: FakeSocket.Mode
        let sent = Recorder<[String]>([])
        private let lock = NSLock()
        private var made = 0

        init(mode: FakeSocket.Mode) {
            self.mode = mode
        }

        func make() -> ListenSocketTransport {
            lock.lock()
            made += 1
            lock.unlock()
            return FakeSocket(mode: mode, sent: sent)
        }

        var count: Int {
            lock.lock()
            defer { lock.unlock() }
            return made
        }
    }

    private func waitUntil(timeout: TimeInterval = 2,
                           _ condition: @escaping @Sendable () -> Bool) async {
        let deadline = Date().addingTimeInterval(timeout)
        while !condition() {
            if Date() >= deadline {
                XCTFail("condition not met within \(timeout)s")
                return
            }
            try? await Task.sleep(nanoseconds: 5_000_000)
        }
    }

    func testDropsReconnectWithBackoff() async throws {
        let factory = SocketFactory(mode: .dropSoon)
        let states = Recorder<[ListenConnectionState]>([])
        let client = ListenClient(transportFactory: { _ in factory.make() })

        try await client.connect(
            host: "127.0.0.1:9",
            reconnect: ListenReconnectPolicy(initialDelay: 0.01, maxDelay: 0.02),
            onConnection: { state in states.mutate { $0.append(state) } },
            onEvent: { _ in }
        )
        await waitUntil { factory.count >= 2 }
        await client.close()

        let seen = states.current
        XCTAssertTrue(seen.contains(.connecting))
        XCTAssertTrue(seen.contains(.connected))
        XCTAssertTrue(seen.contains { if case .reconnecting = $0 { return true }; return false })
    }

    func testNoReconnectWhenDisabled() async throws {
        let factory = SocketFactory(mode: .dropSoon)
        let states = Recorder<[ListenConnectionState]>([])
        let client = ListenClient(transportFactory: { _ in factory.make() })

        try await client.connect(
            host: "127.0.0.1:9",
            reconnect: .disabled,
            onConnection: { state in states.mutate { $0.append(state) } },
            onEvent: { _ in }
        )
        await waitUntil { states.current.contains { if case .disconnected = $0 { return true }; return false } }
        try await Task.sleep(nanoseconds: 100_000_000)
        await client.close()

        XCTAssertEqual(factory.count, 1)
        XCTAssertFalse(states.current.contains { if case .reconnecting = $0 { return true }; return false })
    }

    func testReconnectNowSkipsLongBackoff() async throws {
        let factory = SocketFactory(mode: .hold)
        let client = ListenClient(transportFactory: { _ in factory.make() })

        try await client.connect(
            host: "127.0.0.1:9",
            reconnect: ListenReconnectPolicy(initialDelay: 10, maxDelay: 10),
            onEvent: { _ in }
        )
        XCTAssertEqual(factory.count, 1)
        await client.reconnectNow()
        XCTAssertEqual(factory.count, 2)
        await client.close()
    }

    func testLastStateIsReplayedAfterReconnect() async throws {
        let factory = SocketFactory(mode: .hold)
        let client = ListenClient(transportFactory: { _ in factory.make() })

        try await client.connect(host: "127.0.0.1:9", reconnect: .standard, onEvent: { _ in })
        try await client.send(state: ListenStateMessage(
            chapterID: "ch01", chapterSeq: 3, sentence: 7, playing: true, positionMs: 1_234
        ))
        await client.reconnectNow()
        await waitUntil {
            factory.sent.current.filter { $0.contains("\"t\":\"state\"") }.count >= 2
        }
        await client.close()

        let states = factory.sent.current.filter { $0.contains("\"t\":\"state\"") }
        XCTAssertEqual(states.count, 2)
        XCTAssertTrue(states.allSatisfy { $0.contains("\"chapter_id\":\"ch01\"") })
        XCTAssertTrue(states.allSatisfy { $0.contains("\"sentence\":7") })
    }

    func testSendLayoutWritesOneContractFrame() async throws {
        let factory = SocketFactory(mode: .hold)
        let client = ListenClient(transportFactory: { _ in factory.make() })
        try await client.connect(host: "127.0.0.1:9", reconnect: .disabled, onEvent: { _ in })

        try await client.sendLayout(fontPx: 52, lineSpacing: 175)
        // 两个字段都为空时什么也不发。/ Nothing is sent when both fields are nil.
        try await client.sendLayout()
        await client.close()

        let frames = factory.sent.current.filter { $0.contains("\"t\":\"layout\"") }
        XCTAssertEqual(frames.count, 1)
        let object = try XCTUnwrap(
            JSONSerialization.jsonObject(with: Data(try XCTUnwrap(frames.first).utf8)) as? [String: Any]
        )
        XCTAssertEqual(object["font_px"] as? Int, 52)
        XCTAssertEqual(object["line_spacing"] as? Int, 175)
    }

    func testInvalidHostThrows() async {
        let client = ListenClient(transportFactory: { _ in
            XCTFail("no socket should be created for an invalid host")
            return FakeSocket(mode: .hold, sent: Recorder<[String]>([]))
        })
        do {
            try await client.connect(host: "   ", onEvent: { _ in })
            XCTFail("expected an invalid host error")
        } catch let error as ListenError {
            XCTAssertEqual(error, .invalidHost("   "))
        } catch {
            XCTFail("unexpected error \(error)")
        }
    }
}
