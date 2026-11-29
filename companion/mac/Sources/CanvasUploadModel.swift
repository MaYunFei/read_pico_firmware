/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：画布上传状态机。把图片准备、发送和错误整理成面板可直接展示的状态，
 * 并记住设备地址与“重启后保留”开关。网络与图像处理都走 ReadPicoKit。
 *
 * English: Canvas upload state machine. It turns image preparation, sending and
 * errors into states the panel can show directly, and remembers the device
 * address and the keep-across-reboots switch. Networking and image work go
 * through ReadPicoKit.
 *
 * 冻结：不自己拼请求；协议细节只在 ReadPicoKit。不在代码里写死地址或凭据。
 * Frozen: It never builds requests itself; protocol details stay in ReadPicoKit.
 * No hardcoded addresses or credentials.
 */

import Foundation
import ReadPicoKit

@MainActor
final class CanvasUploadModel: ObservableObject {
    /// 面板状态 / panel state.
    enum Phase: Equatable {
        case idle
        case busy(String)
        case sent(Summary)
        case failed(String)
    }

    /// 一次成功发送的结果 / result of one successful send.
    struct Summary: Equatable {
        /// 设备响应正文，例如 `ok 684x1216 628ms`。/ Device body, e.g. `ok 684x1216 628ms`.
        let body: String
        /// 实际发出的字节数 / uploaded bytes.
        let bytes: Int
        /// 请求往返毫秒数 / request round trip in milliseconds.
        let milliseconds: Int
        /// 图片来源，文件名或“剪贴板” / image source: file name or “剪贴板”.
        let source: String
        /// 本次发送的页数 / pages sent in this update.
        let pages: Int
    }

    /// 菜单栏图标的四种状态 / the four menu bar symbol states.
    enum IconState {
        case idle
        case busy
        case success
        case failure

        var symbolName: String {
            switch self {
            case .idle: return "photo.on.rectangle.angled"
            case .busy: return "arrow.up.circle"
            case .success: return "checkmark.circle"
            case .failure: return "exclamationmark.triangle"
            }
        }
    }

    /// 一页已完成准备的负载 / one page prepared for the wire.
    private struct PreparedPage: Sendable {
        /// PNG 或 1bpp 直传帧 / PNG bytes or a 1bpp direct frame.
        let payload: Data
        /// `payload` 是否为 1bpp 直传帧 / whether `payload` is a 1bpp direct frame.
        let isBitmap: Bool
    }

    /// 一次已完成准备的上传；多页按顺序发送。/ one prepared upload; multi-page sets send in order.
    private struct PreparedUpload: Sendable {
        let pages: [PreparedPage]
        /// 设备只接受 PNG 时的整组回退负载 / all-page fallback used when the device only accepts PNG.
        let fallbackPNG: (@Sendable () throws -> [Data])?
    }

    private static let hostKey = "canvas.deviceHost"
    private static let persistKey = "canvas.persist"
    private static let fastMonoKey = "canvas.fastMono1bpp"
    /// 成功或失败后图标停留多久再复原 / how long a result symbol stays before reverting.
    private static let iconHoldSeconds: Double = 6

    @Published private(set) var phase: Phase = .idle
    @Published private(set) var iconState: IconState = .idle
    /// mDNS 发现到的设备 / devices found over mDNS.
    @Published private(set) var devices: [DiscoveredDevice] = []
    /// 最近一次 GET /state 结果 / latest GET /state result.
    @Published private(set) var deviceState: CanvasState?
    /// 状态请求失败的原因 / why the status request failed.
    @Published private(set) var stateError: String?
    /// 是否正在请求状态 / whether a status request is in flight.
    @Published private(set) var isProbing = false
    /// 发送时请求设备重启后保留这一帧 / ask the device to keep sent frames across reboots.
    @Published var persist: Bool {
        didSet { UserDefaults.standard.set(persist, forKey: Self.persistKey) }
    }
    /// 使用极速纯黑白 1bpp 直传（默认关闭，使用 16 级灰阶 PNG 保证清晰度）。
    /// Use fast 1bpp monochrome direct upload (off by default; 16-level grayscale PNG gives better photo quality).
    @Published var fastMono: Bool {
        didSet { UserDefaults.standard.set(fastMono, forKey: Self.fastMonoKey) }
    }
    @Published var host: String {
        didSet {
            UserDefaults.standard.set(host, forKey: Self.hostKey)
            deviceState = nil
            stateError = nil
            refreshState()
        }
    }

    private let client: CanvasClient
    private let stateClient: StateClient
    private var sendTask: Task<Void, Never>?
    private var iconResetTask: Task<Void, Never>?
    private var pollTask: Task<Void, Never>?
    private var probeTask: Task<Void, Never>?
    private var discovery: DeviceDiscovery?

    init(client: CanvasClient = CanvasClient(), stateClient: StateClient = StateClient()) {
        self.client = client
        self.stateClient = stateClient
        persist = UserDefaults.standard.bool(forKey: Self.persistKey)
        fastMono = UserDefaults.standard.bool(forKey: Self.fastMonoKey)
        host = UserDefaults.standard.string(forKey: Self.hostKey) ?? ""
        startDiscovery()
        startPolling()
    }

    deinit {
        pollTask?.cancel()
        probeTask?.cancel()
        discovery?.stop()
    }

    /// 选一个发现到的设备，填进地址栏。/ Pick a discovered device into the address field.
    func selectDevice(_ device: DiscoveredDevice) {
        host = device.port == CanvasProtocol.port ? device.host : "\(device.host):\(device.port)"
    }

    /// 立刻刷新一次设备状态，发送成功后也调用。/ Refresh device status now; also runs after a send.
    func refreshState() {
        probeTask?.cancel()
        probeTask = Task { await probe() }
    }

    private func startDiscovery() {
        let discovery = DeviceDiscovery { [weak self] devices in
            Task { @MainActor in self?.devices = devices }
        }
        discovery.start()
        self.discovery = discovery
    }

    /// 每两秒轮询，设备离线时也能尽早恢复。/ Poll every two seconds so recovery shows up quickly.
    private func startPolling() {
        pollTask?.cancel()
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                await self?.probe()
                try? await Task.sleep(nanoseconds: 2_000_000_000)
            }
        }
    }

    private func probe() async {
        let target = host.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !target.isEmpty else {
            deviceState = nil
            stateError = nil
            return
        }
        isProbing = true
        defer { isProbing = false }
        do {
            let next = try await stateClient.fetch(from: target)
            guard target == host.trimmingCharacters(in: .whitespacesAndNewlines) else { return }
            deviceState = next
            stateError = nil
        } catch {
            guard !Task.isCancelled else { return }
            deviceState = nil
            stateError = Self.describe(error)
        }
    }

    var isBusy: Bool {
        if case .busy = phase { return true }
        return false
    }

    /// 发送本地图片文件。/ Send a local image file.
    func sendFile(at url: URL) {
        let data: Data
        do {
            data = try Data(contentsOf: url)
        } catch {
            fail("读不到这个文件：\(error.localizedDescription)")
            return
        }
        send(data: data, source: url.lastPathComponent)
    }

    /// 发送剪贴板里的图片，或 Finder 里复制的图片文件。
    /// Send the clipboard image, or an image file copied in Finder.
    func sendClipboard() {
        guard !isBusy else { return }
        if let data = ClipboardImage.pngData() {
            send(data: data, source: "剪贴板")
        } else if let url = ClipboardImage.fileURL() {
            sendFile(at: url)
        } else {
            fail("剪贴板里没有图片")
        }
    }

    /// 读取看板 JSON，渲染成 16 级灰阶 PNG 后发送；与编辑器共用渲染路径。
    /// Read a dashboard JSON, render it as a 16-level grayscale PNG, and send it; shares the editor path.
    func sendDashboard(at url: URL) {
        guard !isBusy else { return }
        do {
            let document = try DashboardDocument.decode(Data(contentsOf: url))
            sendDashboardDocument(document, bitmap: false, source: "看板 \(url.lastPathComponent)")
        } catch {
            fail(Self.describe(error))
        }
    }

    /// 发送编辑器里的看板；`bitmap` 为真时走 1bpp 直传。内容超出一页时按顺序发送整组页。
    /// Send the editor's dashboard; `bitmap` selects the 1bpp direct frame. Overflowing content sends the whole page set in order.
    func sendDashboardDocument(_ document: DashboardDocument, bitmap: Bool, source: String) {
        var stamped = document
        if stamped.updated?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true {
            stamped.updated = DashboardDocument.timestamp()
        }
        let output = stamped
        upload(source: source) {
            let renderer = DashboardRenderer()
            let pages = renderer.pageCount(output)
            guard pages <= CanvasProtocol.maxPages else {
                throw CanvasError.pageRange(
                    "看板需要 \(pages) 页，设备最多 \(CanvasProtocol.maxPages) 页 / board needs \(pages) pages, device limit \(CanvasProtocol.maxPages)"
                )
            }
            if bitmap {
                return PreparedUpload(
                    pages: try (0..<pages).map { page in
                        PreparedPage(payload: try renderer.renderBitmap(output, page: page), isBitmap: true)
                    },
                    fallbackPNG: {
                        try (0..<pages).map { page in
                            try renderer.renderPNG(output, page: page)
                        }
                    }
                )
            }
            return PreparedUpload(
                pages: try (0..<pages).map { page in
                    PreparedPage(payload: try renderer.renderPNG(output, page: page), isBitmap: false)
                },
                fallbackPNG: nil
            )
        }
    }

    /// 发送内存里的图片数据，拖拽入口用；图片永远是单页。/ Send in-memory image data; images are always one page.
    func send(data: Data, source: String) {
        let fastMono = self.fastMono
        upload(source: source) {
            if fastMono {
                // 极速黑白模式：预抖动 1bpp 直传，旧固件不支持时回退 PNG。
                // Fast monochrome mode: pre-dithered 1bpp direct upload, falling back to PNG on older firmware.
                return PreparedUpload(
                    pages: [PreparedPage(
                        payload: try ImagePreparer().prepareBitmap(data: data),
                        isBitmap: true
                    )],
                    fallbackPNG: { [try ImagePreparer().prepare(data: data)] }
                )
            }
            // 默认 16 级灰阶 PNG：保留完整灰阶层次，照片清晰无白点。
            // Default 16-level grayscale PNG: preserves full grayscale tones without coarse dots.
            return PreparedUpload(
                pages: [PreparedPage(
                    payload: try ImagePreparer().prepare(data: data),
                    isBitmap: false
                )],
                fallbackPNG: nil
            )
        }
    }

    /// 一次发送的公共流程：准备、逐页上传、415 回退、结果与图标。
    /// Shared send flow: prepare, upload page by page, 415 fallback, result and icon.
    private func upload(
        source: String,
        prepare: @escaping @Sendable () throws -> PreparedUpload
    ) {
        guard !isBusy else { return }
        let target = host.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !target.isEmpty else {
            fail("先填写设备 IP，在设备「画布」页可以看到")
            return
        }

        phase = .busy("正在准备 \(source)…")
        setIcon(.busy)
        let client = self.client
        let persist = self.persist
        sendTask = Task { [weak self] in
            do {
                let started = Date()
                let prepared = try await Task.detached(priority: .userInitiated) {
                    try prepare()
                }.value
                guard !Task.isCancelled else { return }

                /// 逐页发送；单页不带页头，多页带 `X-Canvas-Pages` / `X-Canvas-Page`。
                @MainActor
                func sendPages(_ pages: [PreparedPage]) async throws -> CanvasResponse {
                    var last: CanvasResponse?
                    for (index, page) in pages.enumerated() {
                        guard !Task.isCancelled else { throw CancellationError() }
                        if pages.count > 1 {
                            self?.phase = .busy("正在发送第 \(index + 1)/\(pages.count) 页…")
                        } else {
                            self?.phase = .busy("正在发送 \(Self.sizeText(byteCount: page.payload.count))…")
                        }
                        if page.isBitmap {
                            last = try await client.send(
                                bitmap: page.payload,
                                to: target,
                                persist: persist,
                                pageCount: pages.count,
                                page: index + 1
                            )
                        } else {
                            last = try await client.send(
                                image: page.payload,
                                to: target,
                                persist: persist,
                                pageCount: pages.count,
                                page: index + 1
                            )
                        }
                    }
                    guard let last else { throw CanvasError.transport("空发送 / empty upload") }
                    return last
                }

                var pages = prepared.pages
                var response: CanvasResponse
                if pages.first?.isBitmap == true {
                    do {
                        response = try await sendPages(pages)
                    } catch CanvasError.badStatus(415, _) {
                        // 旧固件只接受 PNG：用同一份内容重新渲染整组页。
                        // Older firmware only accepts PNG: re-render the whole page set.
                        guard let fallback = prepared.fallbackPNG else {
                            throw CanvasError.badStatus(415, "device rejected 1bpp")
                        }
                        self?.phase = .busy("设备只接受 PNG，正在改用 PNG…")
                        let png = try await Task.detached(priority: .userInitiated) {
                            try fallback()
                        }.value
                        pages = png.map { PreparedPage(payload: $0, isBitmap: false) }
                        response = try await sendPages(pages)
                    }
                } else {
                    response = try await sendPages(pages)
                }

                let milliseconds = Int(Date().timeIntervalSince(started) * 1000)
                let bytes = pages.reduce(0) { $0 + $1.payload.count }
                guard !Task.isCancelled else { return }
                self?.phase = .sent(Summary(
                    body: response.body.trimmingCharacters(in: .whitespacesAndNewlines),
                    bytes: bytes,
                    milliseconds: milliseconds,
                    source: source,
                    pages: pages.count
                ))
                self?.setIcon(.success, revertAfter: Self.iconHoldSeconds)
                self?.refreshState()
            } catch {
                guard !Task.isCancelled else { return }
                self?.fail(Self.describe(error))
            }
        }
    }

    /// 取消正在进行的发送。/ Cancel the send in flight.
    func cancel() {
        sendTask?.cancel()
        sendTask = nil
        phase = .idle
        setIcon(.idle)
    }

    /// 把 123456 写成可读体积 / render a byte count for the panel.
    static func sizeText(byteCount: Int) -> String {
        ByteCountFormatter.string(fromByteCount: Int64(byteCount), countStyle: .file)
    }

    private func fail(_ message: String) {
        phase = .failed(message)
        setIcon(.failure, revertAfter: Self.iconHoldSeconds)
    }

    private func setIcon(_ state: IconState, revertAfter seconds: Double? = nil) {
        iconResetTask?.cancel()
        iconState = state
        guard let seconds else { return }
        iconResetTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
            guard !Task.isCancelled else { return }
            self?.iconState = .idle
        }
    }

    private static func describe(_ error: Error) -> String {
        if let canvas = error as? CanvasError {
            return canvas.description
        }
        if let dashboard = error as? DashboardError {
            return dashboard.description
        }
        return error.localizedDescription
    }
}
