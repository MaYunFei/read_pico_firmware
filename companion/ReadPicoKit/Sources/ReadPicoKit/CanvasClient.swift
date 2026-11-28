/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：画布上传客户端。只负责把 PNG 送到 POST /image 并解释响应。
 *
 * English: Canvas upload client. It only posts the PNG to POST /image and interprets the response.
 *
 * 冻结：不在请求里塞额外字段；状态码语义以 docs/PROTOCOL.md 为准。
 * Frozen: No extra request fields; status semantics come from docs/PROTOCOL.md.
 */

import Foundation

public struct CanvasResponse: Equatable {
    public let status: Int
    public let body: String
    public let protocolVersion: Int?
}

public struct CanvasClient {
    private let session: URLSession
    /// 单次请求超时；整屏解码约 0.3 s，留足余量。/ Request timeout; full-screen decode takes about 0.3 s.
    public let timeout: TimeInterval

    public init(session: URLSession = .shared, timeout: TimeInterval = 30) {
        self.session = session
        self.timeout = timeout
    }

    public func send(
        image: Data,
        to host: String,
        clientID: String = "readpico-canvas/1"
    ) async throws -> CanvasResponse {
        guard image.count <= CanvasProtocol.maxBytes else {
            throw CanvasError.imageTooLarge(image.count)
        }
        let url = try CanvasProtocol.endpoint(for: host)
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = timeout
        request.setValue("image/png", forHTTPHeaderField: "Content-Type")
        request.setValue(clientID, forHTTPHeaderField: "X-Canvas-Client")
        request.httpBody = image

        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch {
            throw CanvasError.transport(error.localizedDescription)
        }
        guard let http = response as? HTTPURLResponse else {
            throw CanvasError.transport("响应不是 HTTP / response is not HTTP")
        }
        let body = String(data: data, encoding: .utf8) ?? ""
        guard (200..<300).contains(http.statusCode) else {
            throw CanvasError.badStatus(http.statusCode, body)
        }
        let version = http.value(forHTTPHeaderField: "X-Canvas-Protocol").flatMap(Int.init)
        return CanvasResponse(status: http.statusCode, body: body, protocolVersion: version)
    }
}
