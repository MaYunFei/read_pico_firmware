/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：上传客户端的契约测试。用 URLProtocol 替身，不访问真实设备。
 *
 * English: Contract tests for the upload client using a URLProtocol stub; no real device.
 *
 * 冻结：替身只按协议返回状态码和正文。
 * Frozen: The stub returns only protocol status codes and bodies.
 */

import Foundation
import XCTest

@testable import ReadPicoKit

final class StubURLProtocol: URLProtocol {
    static var handler: ((URLRequest) -> (Int, [String: String], Data))?
    static var lastRequest: URLRequest?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        Self.lastRequest = request
        guard let handler = Self.handler, let url = request.url else {
            client?.urlProtocol(self, didFailWithError: CanvasError.transport("no stub"))
            return
        }
        let (status, headers, data) = handler(request)
        let response = HTTPURLResponse(
            url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers
        )!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

final class CanvasClientTests: XCTestCase {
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

    func testSuccess() async throws {
        StubURLProtocol.handler = { _ in
            (200, ["X-Canvas-Protocol": "1", "Content-Type": "text/plain"], Data("ok 684x1216 238ms\n".utf8))
        }
        let response = try await CanvasClient(session: session)
            .send(image: Data(count: 1024), to: "192.168.1.50")
        XCTAssertEqual(response.status, 200)
        XCTAssertEqual(response.body, "ok 684x1216 238ms\n")
        XCTAssertEqual(response.protocolVersion, 1)

        let request = try XCTUnwrap(StubURLProtocol.lastRequest)
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(request.url?.absoluteString, "http://192.168.1.50/image")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "image/png")
        XCTAssertEqual(request.value(forHTTPHeaderField: "X-Canvas-Client"), "readpico-canvas/1")
    }

    func testHostWithSchemeAndPort() throws {
        XCTAssertEqual(
            try CanvasProtocol.endpoint(for: "http://192.168.1.50:8080").absoluteString,
            "http://192.168.1.50:8080/image"
        )
        XCTAssertEqual(
            try CanvasProtocol.endpoint(for: " readpico.local ").absoluteString,
            "http://readpico.local/image"
        )
        XCTAssertThrowsError(try CanvasProtocol.endpoint(for: ""))
        XCTAssertThrowsError(try CanvasProtocol.endpoint(for: "ftp://host"))
    }

    func testDeviceRejectionSurfacesStatusAndBody() async {
        StubURLProtocol.handler = { _ in (413, [:], Data("413 Content Too Large".utf8)) }
        do {
            _ = try await CanvasClient(session: session).send(image: Data(count: 8), to: "host")
            XCTFail("expected a bad status error")
        } catch let error as CanvasError {
            XCTAssertEqual(error, .badStatus(413, "413 Content Too Large"))
        } catch {
            XCTFail("unexpected error \(error)")
        }
    }

    func testOversizedImageIsRejectedBeforeTransfer() async {
        let tooLarge = Data(count: CanvasProtocol.maxBytes + 1)
        do {
            _ = try await CanvasClient(session: session).send(image: tooLarge, to: "host")
            XCTFail("expected imageTooLarge")
        } catch let error as CanvasError {
            XCTAssertEqual(error, .imageTooLarge(CanvasProtocol.maxBytes + 1))
        } catch {
            XCTFail("unexpected error \(error)")
        }
        XCTAssertNil(StubURLProtocol.lastRequest)
    }

    func testBitmapRequestUsesDirectContentTypeAndPersistHeader() async throws {
        StubURLProtocol.handler = { _ in
            (200, ["X-Canvas-Protocol": "1", "Content-Type": "text/plain"], Data("ok 684x1216 24ms\n".utf8))
        }
        let bitmap = Data(count: CanvasProtocol.bitmapBytes)
        let response = try await CanvasClient(session: session)
            .send(bitmap: bitmap, to: "192.168.1.50", persist: true)
        XCTAssertEqual(response.status, 200)

        let request = try XCTUnwrap(StubURLProtocol.lastRequest)
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), CanvasProtocol.bitmapContentType)
        XCTAssertEqual(request.value(forHTTPHeaderField: CanvasProtocol.persistHeader), "1")
    }

    func testPersistHeaderIsOmittedByDefault() async throws {
        StubURLProtocol.handler = { _ in (200, [:], Data("ok\n".utf8)) }
        _ = try await CanvasClient(session: session).send(image: Data(count: 16), to: "host")
        let request = try XCTUnwrap(StubURLProtocol.lastRequest)
        XCTAssertNil(request.value(forHTTPHeaderField: CanvasProtocol.persistHeader))
    }

    func testMultiPageHeadersAreOneBasedAndOmittedForSinglePage() async throws {
        StubURLProtocol.handler = { _ in (200, [:], Data("ok\n".utf8)) }
        let client = CanvasClient(session: session)
        _ = try await client.send(image: Data(count: 16), to: "host", pageCount: 3, page: 2)
        var request = try XCTUnwrap(StubURLProtocol.lastRequest)
        XCTAssertEqual(request.value(forHTTPHeaderField: CanvasProtocol.pagesHeader), "3")
        XCTAssertEqual(request.value(forHTTPHeaderField: CanvasProtocol.pageHeader), "2")

        _ = try await client.send(image: Data(count: 16), to: "host")
        request = try XCTUnwrap(StubURLProtocol.lastRequest)
        XCTAssertNil(request.value(forHTTPHeaderField: CanvasProtocol.pagesHeader))
        XCTAssertNil(request.value(forHTTPHeaderField: CanvasProtocol.pageHeader))
    }

    func testPageRangeIsValidatedBeforeTransfer() async {
        do {
            _ = try await CanvasClient(session: session)
                .send(image: Data(count: 16), to: "host", pageCount: 3, page: 4)
            XCTFail("expected pageRange")
        } catch let error as CanvasError {
            guard case .pageRange = error else { return XCTFail("unexpected error \(error)") }
        } catch {
            XCTFail("unexpected error \(error)")
        }
        XCTAssertNil(StubURLProtocol.lastRequest)
    }

    func testBitmapLengthIsValidatedBeforeTransfer() async {
        do {
            _ = try await CanvasClient(session: session)
                .send(bitmap: Data(count: CanvasProtocol.bitmapBytes - 1), to: "host")
            XCTFail("expected bitmapSize")
        } catch let error as CanvasError {
            XCTAssertEqual(error, .bitmapSize(CanvasProtocol.bitmapBytes - 1))
        } catch {
            XCTFail("unexpected error \(error)")
        }
        XCTAssertNil(StubURLProtocol.lastRequest)
    }
}
