/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：听书客户端。HTTP 上传一章，WebSocket 收 hello/ready/error/pong 与反向
 * tap/control，并发送 state/ping/layout；可选指数退避自动重连、连接状态回调与最近一次
 * state 的补发。CLI（M5-A）与 Mac 播放器（M5-B）共用。
 *
 * English: Listen client. Uploads one chapter over HTTP, receives hello/ready/error/pong
 * and reverse tap/control over WebSocket, and sends state/ping/layout, with optional
 * exponential-backoff reconnection, connection callbacks and replay of the last state.
 * Shared by the CLI (M5-A) and the Mac player (M5-B).
 *
 * 冻结：不保存书籍、不解压音频、不重传章节；章节补发由调用方决定。
 * Frozen: Stores no books, extracts no audio and never re-uploads chapters; the caller owns chapter replay.
 */

import Foundation

/// 连接状态，供界面显示 / connection state for the UI.
public enum ListenConnectionState: Equatable, Sendable {
    /// 未连接 / no connection.
    case idle
    /// 正在打开 WebSocket / opening the WebSocket.
    case connecting
    /// 已连接 / connected.
    case connected
    /// 断开后等待第 attempt 次重连 / waiting for reconnect attempt number `attempt`.
    case reconnecting(attempt: Int, delay: TimeInterval)
    /// 已断开，附原因 / disconnected with a reason.
    case disconnected(String)
}

/// 断线重连策略 / reconnect policy.
public struct ListenReconnectPolicy: Equatable, Sendable {
    /// 是否启用自动重连 / whether automatic reconnection is enabled.
    public var isEnabled: Bool
    /// 第一次等待秒数 / delay before the first retry, in seconds.
    public var initialDelay: TimeInterval
    /// 单次等待上限秒数 / maximum delay per retry, in seconds.
    public var maxDelay: TimeInterval
    /// 最多重连次数；0 表示不限 / maximum attempts; 0 means unlimited.
    public var maxAttempts: Int

    public init(isEnabled: Bool = true, initialDelay: TimeInterval = 0.5,
                maxDelay: TimeInterval = 10, maxAttempts: Int = 0) {
        self.isEnabled = isEnabled
        self.initialDelay = max(0.01, initialDelay)
        self.maxDelay = max(self.initialDelay, maxDelay)
        self.maxAttempts = max(0, maxAttempts)
    }

    /// 不自动重连 / no automatic reconnection.
    public static let disabled = ListenReconnectPolicy(isEnabled: false)
    /// 播放器使用的默认策略 / the default policy used by the player.
    public static let standard = ListenReconnectPolicy()
}

/* ---- 传输层接缝 / Transport seam ---- */

/// 一帧收到的数据 / one received frame.
enum ListenSocketFrame: Sendable {
    case text(String)
    case data(Data)
}

/// WebSocket 的最小接口；测试用替身实现它。/ Minimal WebSocket interface; tests supply a stand-in.
protocol ListenSocketTransport: AnyObject, Sendable {
    func resume()
    func receive() async throws -> ListenSocketFrame
    func send(text: String) async throws
    func cancel()
}

/// 真机传输：包一层 URLSessionWebSocketTask。/ Real transport: wraps URLSessionWebSocketTask.
final class URLSessionListenTransport: ListenSocketTransport, @unchecked Sendable {
    private let task: URLSessionWebSocketTask

    init(task: URLSessionWebSocketTask) {
        self.task = task
    }

    func resume() {
        task.resume()
    }

    func receive() async throws -> ListenSocketFrame {
        switch try await task.receive() {
        case .string(let text):
            return .text(text)
        case .data(let data):
            return .data(data)
        @unknown default:
            return .text("")
        }
    }

    func send(text: String) async throws {
        try await task.send(.string(text))
    }

    func cancel() {
        task.cancel(with: .goingAway, reason: nil)
    }
}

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
    private let transportFactory: @Sendable (URL) -> ListenSocketTransport

    private var transport: ListenSocketTransport?
    private var receiver: Task<Void, Never>?
    private var reconnector: Task<Void, Never>?
    private var host: String?
    private var socketURLValue: URL?
    private var policy: ListenReconnectPolicy = .disabled
    private var attempt = 0
    private var intentionallyClosed = true
    private var generation = 0
    private var connection: ListenConnectionState = .idle
    private var lastState: ListenStateMessage?
    private var onEvent: (@Sendable (ListenServerEvent) -> Void)?
    private var onConnection: (@Sendable (ListenConnectionState) -> Void)?

    public init(session: URLSession = .shared, timeout: TimeInterval = 30) {
        self.session = session
        self.timeout = timeout
        self.transportFactory = { url in
            URLSessionListenTransport(task: session.webSocketTask(with: url))
        }
    }

    /// 测试用接缝：替换 WebSocket 传输。/ Test seam: replace the WebSocket transport.
    init(session: URLSession = .shared, timeout: TimeInterval = 30,
         transportFactory: @escaping @Sendable (URL) -> ListenSocketTransport) {
        self.session = session
        self.timeout = timeout
        self.transportFactory = transportFactory
    }

    public var isConnected: Bool {
        if case .connected = connection { return transport != nil }
        return false
    }

    /// 当前连接状态 / current connection state.
    public var connectionState: ListenConnectionState { connection }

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
    /// 提供 `reconnect` 时会按指数退避自动重连，靠 `onConnection` 报告状态。
    /// Connect the WebSocket; a background loop delivers events to `onEvent` and an
    /// immediate ping prompts hello. With `reconnect`, drops retry with exponential
    /// backoff and `onConnection` reports the state.
    public func connect(host: String,
                        reconnect: ListenReconnectPolicy = .disabled,
                        onConnection: (@Sendable (ListenConnectionState) -> Void)? = nil,
                        onEvent: @escaping @Sendable (ListenServerEvent) -> Void) async throws {
        let url = try ListenProtocol.socketURL(for: host)
        close()
        self.host = host
        self.socketURLValue = url
        self.policy = reconnect
        self.onEvent = onEvent
        self.onConnection = onConnection
        self.attempt = 0
        self.intentionallyClosed = false
        try await open(url: url)
    }

    public func send(state: ListenStateMessage) async throws {
        lastState = state
        try await writeState(state)
    }

    /// 发送墨水屏排版；两个字段都为 nil 时不发，未连接抛错。
    /// Send an e-ink layout change; nothing is sent when both fields are nil, and a closed socket throws.
    public func sendLayout(fontPx: Int? = nil, lineSpacing: Int? = nil) async throws {
        guard fontPx != nil || lineSpacing != nil else { return }
        guard isConnected, let socket = transport else { throw ListenError.notConnected }
        let text = try ListenProtocol.text(ListenLayoutMessage(fontPx: fontPx, lineSpacing: lineSpacing))
        do {
            try await socket.send(text: text)
        } catch {
            drop(socket: socket, reason: error.localizedDescription)
            throw ListenError.transport(error.localizedDescription)
        }
    }

    public func sendPing() async throws {
        guard isConnected, let socket = transport else { throw ListenError.notConnected }
        do {
            try await socket.send(text: ListenProtocol.text(ListenPing()))
        } catch {
            drop(socket: socket, reason: error.localizedDescription)
            throw ListenError.transport(error.localizedDescription)
        }
    }

    /// 跳过剩余退避，立刻重连一次。/ Skip the remaining backoff and retry immediately.
    public func reconnectNow() async {
        guard !intentionallyClosed, let url = socketURLValue else { return }
        reconnector?.cancel()
        reconnector = nil
        attempt = 0
        receiver?.cancel()
        receiver = nil
        transport?.cancel()
        transport = nil
        await openOrRetry(url: url)
    }

    public func close() {
        intentionallyClosed = true
        generation += 1
        reconnector?.cancel()
        reconnector = nil
        receiver?.cancel()
        receiver = nil
        transport?.cancel()
        transport = nil
        host = nil
        socketURLValue = nil
        attempt = 0
        lastState = nil
        setConnection(.idle)
    }

    /* ---- 连接生命周期 / Connection lifecycle ---- */

    private func open(url: URL) async throws {
        generation += 1
        let gen = generation
        let socket = transportFactory(url)
        setConnection(.connecting)
        socket.resume()
        transport = socket
        setConnection(.connected)
        receiver = Task { [weak self] in
            await self?.receiveLoop(socket: socket, generation: gen)
        }
        // 立即 ping 促发 hello；发送失败交给接收循环处理。
        // Ping at once to prompt hello; a failed send is handled by the receive loop.
        try? await socket.send(text: ListenProtocol.text(ListenPing()))
        // 重连成功后补发最近一次 state，设备可立即回到原句。
        // Replay the last state after reconnecting so the device returns to the same sentence.
        if let lastState {
            try? await writeState(lastState)
        }
    }

    /// 供重连路径使用：打开失败不抛出，交给接收循环与下一次退避。
    /// Used by reconnection: failures are left to the receive loop and the next backoff.
    private func openOrRetry(url: URL) async {
        do {
            try await open(url: url)
        } catch {
            scheduleReconnect(reason: error.localizedDescription)
        }
    }

    private func receiveLoop(socket: ListenSocketTransport, generation gen: Int) async {
        while !Task.isCancelled {
            do {
                let frame = try await socket.receive()
                guard gen == generation else { return }
                // 收到任何帧说明链路可用，退避从初始值重新开始。
                // Any frame proves the link works, so backoff restarts from the initial delay.
                attempt = 0
                let data: Data
                switch frame {
                case .text(let text):
                    data = Data(text.utf8)
                case .data(let raw):
                    data = raw
                }
                guard !data.isEmpty else { continue }
                let event = (try? ListenProtocol.event(from: data))
                    ?? .unknown("undecodable frame")
                onEvent?(event)
            } catch {
                guard gen == generation else { return }
                drop(socket: socket, reason: error.localizedDescription)
                return
            }
        }
    }

    private func writeState(_ state: ListenStateMessage) async throws {
        guard isConnected, let socket = transport else { throw ListenError.notConnected }
        let text = try ListenProtocol.text(state)
        do {
            try await socket.send(text: text)
        } catch {
            drop(socket: socket, reason: error.localizedDescription)
            throw ListenError.transport(error.localizedDescription)
        }
    }

    /// 当前连接断开：清理、通知、必要时排下一次重连。
    /// The live socket dropped: clean up, notify and schedule the next retry when enabled.
    private func drop(socket: ListenSocketTransport, reason: String) {
        guard socket === transport else { return }
        receiver?.cancel()
        receiver = nil
        transport?.cancel()
        transport = nil
        setConnection(.disconnected(reason))
        onEvent?(.disconnected(reason))
        scheduleReconnect(reason: reason)
    }

    private func scheduleReconnect(reason: String) {
        guard !intentionallyClosed, policy.isEnabled, let url = socketURLValue else { return }
        if policy.maxAttempts > 0, attempt >= policy.maxAttempts {
            setConnection(.disconnected(reason))
            return
        }
        attempt += 1
        let delay = min(policy.maxDelay,
                        policy.initialDelay * pow(2, Double(attempt - 1)))
        setConnection(.reconnecting(attempt: attempt, delay: delay))
        reconnector?.cancel()
        reconnector = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
            guard !Task.isCancelled else { return }
            await self?.retry(url: url)
        }
    }

    private func retry(url: URL) async {
        guard !intentionallyClosed else { return }
        reconnector = nil
        await openOrRetry(url: url)
    }

    private func setConnection(_ state: ListenConnectionState) {
        guard state != connection else { return }
        connection = state
        onConnection?(state)
    }
}
