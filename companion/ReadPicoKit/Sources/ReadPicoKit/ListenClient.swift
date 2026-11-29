/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：听书客户端。HTTP 上传一章，WebSocket 收 hello/ready/error/pong 与反向
 * tap/control，并发送 state/ping。CLI（M5-A）与 Mac 播放器（M5-B）共用。
 *
 * English: Listen client. Uploads one chapter over HTTP, receives hello/ready/error/pong
 * and reverse tap/control over WebSocket, and sends state/ping. Shared by the CLI
 * (M5-A) and the Mac player (M5-B).
 *
 * 冻结：不保存书籍、不解压音频、不重传；自动重连留给 M5-B。
 * Frozen: Stores no books, extracts no audio and does not retry; automatic reconnection is M5-B.
 */

import Foundation

public struct ListenUploadResponse: Equatable, Sendable {
    public let status: Int
    public let sequence: Int?
    public let body: String

    public init(status: Int, sequence: Int?, body: String) {
        self.status = status
        self.sequence = sequence
        self.body = body
    }
}

public actor ListenClient {
    private let session: URLSession
    public let timeout: TimeInterval
    private var socket: URLSessionWebSocketTask?
    private var receiver: Task<Void, Never>?
    private var connected = false

    public init(session: URLSession = .shared, timeout: TimeInterval = 30) {
        self.session = session
        self.timeout = timeout
    }

    public var isConnected: Bool { connected }

    /// 上传一章并返回设备分配的 `chapter_seq`。/ Upload a chapter and return the device-assigned sequence.
    public func upload(chapter: ListenChapter, to host: String) async throws -> ListenUploadResponse {
        let body = try ListenChapterEncoder.encode(chapter)
        let url = try CanvasProtocol.url(for: host, path: ListenProtocol.chapterPath)
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = timeout
        request.setValue(ListenProtocol.contentType, forHTTPHeaderField: "Content-Type")
        request.setValue(String(ListenProtocol.version), forHTTPHeaderField: ListenProtocol.protocolHeader)
        request.httpBody = body

        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch {
            throw ListenError.transport(error.localizedDescription)
        }
        guard let http = response as? HTTPURLResponse else {
            throw ListenError.transport("响应不是 HTTP / response is not HTTP")
        }
        let text = String(data: data, encoding: .utf8) ?? ""
        guard (200..<300).contains(http.statusCode) else {
            throw ListenError.badStatus(http.statusCode, text)
        }
        let sequence = http.value(forHTTPHeaderField: ListenProtocol.chapterSeqHeader).flatMap(Int.init)
        return ListenUploadResponse(status: http.statusCode, sequence: sequence, body: text)
    }

    /// 连接 WebSocket；后台循环把事件交给 `onEvent`，立即发一次 ping 促发 hello。
    /// Connect the WebSocket; a background loop delivers events to `onEvent` and an immediate ping prompts hello.
    public func connect(host: String,
                        onEvent: @escaping @Sendable (ListenServerEvent) -> Void) async throws {
        close()
        let url = try ListenProtocol.socketURL(for: host)
        let task = session.webSocketTask(with: url)
        socket = task
        task.resume()
        connected = true

        receiver = Task { [weak self] in
            while !Task.isCancelled {
                do {
                    let message = try await task.receive()
                    let data: Data
                    switch message {
                    case .string(let text): data = Data(text.utf8)
                    case .data(let raw): data = raw
                    @unknown default: continue
                    }
                    guard !data.isEmpty else { continue }
                    let event = (try? ListenProtocol.event(from: data))
                        ?? .unknown("undecodable frame")
                    onEvent(event)
                } catch {
                    onEvent(.disconnected(error.localizedDescription))
                    await self?.markDisconnected()
                    return
                }
            }
        }
        try await sendPing()
    }

    public func send(state: ListenStateMessage) async throws {
        guard connected, let socket else { throw ListenError.notConnected }
        let text = try ListenProtocol.text(state)
        do {
            try await socket.send(.string(text))
        } catch {
            throw ListenError.transport(error.localizedDescription)
        }
    }

    public func sendPing() async throws {
        guard connected, let socket else { throw ListenError.notConnected }
        let text = try ListenProtocol.text(ListenPing())
        do {
            try await socket.send(.string(text))
        } catch {
            throw ListenError.transport(error.localizedDescription)
        }
    }

    public func close() {
        receiver?.cancel()
        receiver = nil
        socket?.cancel(with: .goingAway, reason: nil)
        socket = nil
        connected = false
    }

    private func markDisconnected() {
        receiver = nil
        socket = nil
        connected = false
    }
}
