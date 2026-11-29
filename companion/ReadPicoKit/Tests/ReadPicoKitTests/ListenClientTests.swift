/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：听书客户端的上传契约测试。用 URLProtocol 替身检查路径、头、二进制正文
 * 与章节序号解析；WebSocket 行为留给真机与 M5-B。
 *
 * English: Upload contract tests for the listen client. A URLProtocol stub checks the
 * path, headers, binary body and chapter sequence; WebSocket behaviour is left to
 * the device and M5-B.
 *
 * 冻结：替身只按协议返回响应；不发真实网络请求。
 * Frozen: The stub returns protocol responses only; no real network requests.
 */

import Foundation
import XCTest

@testable import ReadPicoKit

final class ListenClientTests: XCTestCase {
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

    private func chapter() -> ListenChapter {
        ListenChapter(chapterID: "ch01", title: "第一章", bookTitle: "测试书",
                      chapterIndex: 1, chapterTotal: 2,
                      text: "Hello World", sentenceStarts: [0, 6])
    }

    private func body(of request: URLRequest) -> Data? {
        if let body = request.httpBody { return body }
        guard let stream = request.httpBodyStream else { return nil }
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while stream.hasBytesAvailable {
            let count = stream.read(&buffer, maxLength: buffer.count)
            if count <= 0 { break }
            data.append(contentsOf: buffer[0..<count])
        }
        return data
    }

    func testUploadPostsBinaryBodyAndParsesSequence() async throws {
        StubURLProtocol.handler = { _ in
            (200, ["X-Listen-Protocol": "1", "X-Listen-Chapter-Seq": "3"],
             Data("ok 11 2 accepted\n".utf8))
        }
        let response = try await ListenClient(session: session).upload(chapter: chapter(), to: "192.168.1.5")
        XCTAssertEqual(response.status, 200)
        XCTAssertEqual(response.sequence, 3)
        XCTAssertEqual(response.body.trimmingCharacters(in: .whitespacesAndNewlines), "ok 11 2 accepted")

        let request = try XCTUnwrap(StubURLProtocol.lastRequest)
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(request.url?.absoluteString, "http://192.168.1.5/listen/chapter")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"),
                       ListenProtocol.contentType)
        XCTAssertEqual(request.value(forHTTPHeaderField: ListenProtocol.protocolHeader), "1")
        let body = try XCTUnwrap(body(of: request))
        XCTAssertEqual(body, try ListenChapterEncoder.encode(chapter()))
    }

    func testUploadSurfacesBadStatus() async {
        StubURLProtocol.handler = { _ in
            (422, [:], Data("422 Unprocessable Content".utf8))
        }
        do {
            _ = try await ListenClient(session: session).upload(chapter: chapter(), to: "host")
            XCTFail("expected a bad status error")
        } catch let error as ListenError {
            XCTAssertEqual(error.code, .badStatus)
        } catch {
            XCTFail("unexpected error \(error)")
        }
    }

    func testUploadRejectsInvalidChapterBeforeNetworking() async {
        StubURLProtocol.handler = { _ in
            XCTFail("the encoder should reject this chapter first")
            return (200, [:], Data())
        }
        let bad = ListenChapter(chapterID: "bad id", title: "", bookTitle: "",
                                chapterIndex: 1, chapterTotal: 1,
                                text: "A", sentenceStarts: [0])
        do {
            _ = try await ListenClient(session: session).upload(chapter: bad, to: "host")
            XCTFail("expected an invalid chapter error")
        } catch let error as ListenError {
            XCTAssertEqual(error.code, .invalidChapter)
        } catch {
            XCTFail("unexpected error \(error)")
        }
    }

    func testSendBeforeConnectThrows() async {
        do {
            try await ListenClient(session: session).sendPing()
            XCTFail("expected a not-connected error")
        } catch let error as ListenError {
            XCTAssertEqual(error, .notConnected)
        } catch {
            XCTFail("unexpected error \(error)")
        }
    }
}
