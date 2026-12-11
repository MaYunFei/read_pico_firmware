/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：画布上传客户端。把 PNG 或 1bpp 直传帧送到 POST /image 并解释响应。
 *
 * English: Canvas upload client. Posts a PNG or a 1bpp direct frame to POST /image
 * and interprets the response.
 *
 * 冻结：请求头只使用 docs/PROTOCOL.md 定义的字段；状态码语义以 docs/PROTOCOL.md 为准。
 * Frozen: Request headers use only fields defined in docs/PROTOCOL.md; status semantics come from docs/PROTOCOL.md.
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

    /// 发送 PNG；`persist` 为真时请求设备重启后保留这一帧。
    /// 多页时传 `pageCount` 与 1 基的 `page`，单页保持不带头。
    /// Send a PNG; `persist` asks the device to keep the frame across reboots.
    /// For a multi-page set pass `pageCount` and a 1-based `page`; single frames send no headers.
    public func send(
        image: Data,
        to host: String,
        persist: Bool = false,
        clientID: String = "readpico-canvas/1",
        pageCount: Int = 1,
        page: Int = 1,
        clock: String? = nil
    ) async throws -> CanvasResponse {
        try await post(
            body: image,
            contentType: "image/png",
            to: host,
            persist: persist,
            clientID: clientID,
            pageCount: pageCount,
            page: page,
            clock: clock
        )
    }

    /// 发送预抖动 1bpp 直传帧；长度必须正好是竖版或横版画布的 1bpp 字节数。
    /// 帧尺寸就是朝向，所以不另带请求头。
    /// Send a pre-dithered 1bpp direct frame; its length must equal the portrait or landscape
    /// canvas 1bpp size. The size carries the orientation, so no extra header is sent.
    public func send(
        bitmap: Data,
        to host: String,
        persist: Bool = false,
        clientID: String = "readpico-canvas/1",
        pageCount: Int = 1,
        page: Int = 1,
        clock: String? = nil
    ) async throws -> CanvasResponse {
        guard bitmap.count == CanvasProtocol.bitmapBytes
            || bitmap.count == CanvasOrientation.landscape.bitmapBytes else {
            throw CanvasError.bitmapSize(bitmap.count)
        }
        return try await post(
            body: bitmap,
            contentType: CanvasProtocol.bitmapContentType,
            to: host,
            persist: persist,
            clientID: clientID,
            pageCount: pageCount,
            page: page,
            clock: clock
        )
    }

    private func post(
        body: Data,
        contentType: String,
        to host: String,
        persist: Bool,
        clientID: String,
        pageCount: Int,
        page: Int,
        clock: String?
    ) async throws -> CanvasResponse {
        guard body.count <= CanvasProtocol.maxBytes else {
            throw CanvasError.imageTooLarge(body.count)
        }
        guard pageCount >= 1 && pageCount <= CanvasProtocol.maxPages,
              page >= 1 && page <= pageCount else {
            throw CanvasError.pageRange("page \(page) of \(pageCount)")
        }
        let url = try CanvasProtocol.endpoint(for: host)
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = timeout
        request.setValue(contentType, forHTTPHeaderField: "Content-Type")
        request.setValue(clientID, forHTTPHeaderField: "X-Canvas-Client")
        if persist {
            request.setValue("1", forHTTPHeaderField: CanvasProtocol.persistHeader)
        }
        if pageCount > 1 {
            request.setValue(String(pageCount), forHTTPHeaderField: CanvasProtocol.pagesHeader)
            request.setValue(String(page), forHTTPHeaderField: CanvasProtocol.pageHeader)
        }
        // 设备端时钟：矩形与字号一起下发，设备只按这些数画，不推导布局。
        // Device-side clock: the rectangle and sizes go down together; the device paints by
        // these numbers and never derives layout.
        if let clock, !clock.isEmpty {
            request.setValue(clock, forHTTPHeaderField: CanvasProtocol.clockHeader)
        }
        request.httpBody = body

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
        let text = String(data: data, encoding: .utf8) ?? ""
        guard (200..<300).contains(http.statusCode) else {
            throw CanvasError.badStatus(http.statusCode, text)
        }
        let version = http.value(forHTTPHeaderField: "X-Canvas-Protocol").flatMap(Int.init)
        return CanvasResponse(status: http.statusCode, body: text, protocolVersion: version)
    }
}
