/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：设备状态。把 GET /state 的 JSON 解成面板可直接展示的结构，并负责请求。
 * 与 docs/PROTOCOL.md 第 5 节保持一致。
 *
 * English: Device state. Decodes the GET /state JSON into what the panel shows and
 * performs the request. Kept in sync with section 5 of docs/PROTOCOL.md.
 *
 * 冻结：只读；不改变设备状态，不发送额外字段。
 * Frozen: Read-only; never changes device state and sends no extra fields.
 */

import Foundation

public struct CanvasState: Codable, Equatable, Sendable {
    /// 协议版本 / protocol version.
    public let protocolVersion: Int
    /// 当前页面，画布页为 `canvas` / current page, `canvas` on the canvas page.
    public let page: String
    /// `sta` 或 `ap` / `sta` or `ap`.
    public let mode: String
    /// 网络可用 / network usable.
    public let ready: Bool
    /// mDNS 已注册 / mDNS registered.
    public let mdns: Bool?
    /// 当前网络名；热点模式下是热点名 / current network name; the hotspot name in AP mode.
    public let ssid: String
    /// 点分地址；热点模式为空 / dotted address; empty in AP mode.
    public let ip: String
    /// 可直接访问的地址 / reachable base URL.
    public let url: String
    /// 逻辑画布宽高 / logical canvas size.
    public let width: Int
    public let height: Int
    /// 设备当前朝向；旧固件没有这个字段，按宽高回落。
    /// Current device orientation; older firmware omits it and the canvas size decides.
    public let orientation: CanvasOrientation?
    /// 多页组的页数与当前页索引（0 基）；旧固件没有这两个字段。
    /// Multi-page set size and zero-based current page; older firmware omits both.
    public let pageCount: Int?
    public let pageIndex: Int?
    /// 成功与失败的帧数 / accepted and rejected frame counts.
    public let frames: Int
    public let failures: Int
    /// 最近一次处理毫秒数，含请求的持久化写入 / last processing duration in ms, including a requested persist.
    public let lastMs: Int64
    /// 最近成功帧的开机毫秒数 / boot-relative ms of the last accepted frame.
    public let lastUploadMs: Int64
    /// 设备开机毫秒数 / device uptime in ms.
    public let uptimeMs: Int64
    /// 听书页专用的状态；画布页没有该对象 / listen-page status; absent on the canvas page.
    public let listen: ListenStatus?
    /// 设备端时钟**实际**用的字体名；未启用时钟为空串，旧固件没有这个字段。
    /// The font the device clock actually uses; empty while no clock runs, absent on older firmware.
    public let clockFont: String?
    /// 请求的时钟字体是否在设备上命中；旧固件没有这个字段。
    /// Whether the requested clock font matched on the device; absent on older firmware.
    public let clockFontOK: Bool?
    /// TF 卡剩余字节；无卡或旧固件没有这个字段。按 0 处理。
    /// Free bytes on the TF card; absent without a card or on older firmware. Read it as 0.
    public let sdFree: Int64?
    /// TF 卡总字节；无卡或旧固件没有这个字段。按 0 处理。
    /// Total bytes on the TF card; absent without a card or on older firmware. Read it as 0.
    public let sdTotal: Int64?

    public var isHotspot: Bool { mode == "ap" }

    /// 卡上剩余字节，缺字段按 0。需要区分「没报」时用可选的 `sdFree`。
    /// Card free bytes, 0 when the field is absent. Use the optional `sdFree` when "not
    /// reported" must be told apart from zero.
    public var sdFreeBytes: Int { Int(sdFree ?? 0) }

    /// 卡上总字节，缺字段按 0。/ Card total bytes, 0 when the field is absent.
    public var sdTotalBytes: Int { Int(sdTotal ?? 0) }

    /// 设备当前朝向，缺字段时按宽高推。/ Current orientation, derived from the canvas size when the field is absent.
    public var canvasOrientation: CanvasOrientation {
        orientation ?? CanvasOrientation.forSize(width: width, height: height)
    }

    /// 设备端时钟字体是否与请求的一致。设备没报这两个字段（旧固件）、本次没请求字体，
    /// 或设备报的是空串时返回 nil（无法判断），调用方因此不会在离线、旧固件或时钟没在走时误报。
    /// 空串只意味着「此刻没有设备端时钟」或「帧刚落地、还没到下一轮 tick 解析字体」，都不是不匹配。
    /// Whether the device clock font matches the request. Nil when the device reports neither
    /// field (older firmware), when no font was requested, or when the device names an empty
    /// font (nothing to judge), so callers never warn on an offline or older device.
    /// An empty name only means "no device clock right now" or "the frame just landed and the
    /// font is resolved on the next tick"; neither is a mismatch.
    public func clockFontMatches(requested: String?) -> Bool? {
        guard let requested, !requested.isEmpty else { return nil }
        guard let clockFont, !clockFont.isEmpty else { return nil }
        if let clockFontOK { return clockFontOK && clockFont == requested }
        return clockFont == requested
    }

    /// 除设备开机毫秒数外是否与另一状态一致；轮询用它避免每两秒的无意义刷新。
    /// Whether every field except device uptime matches; polling uses it to skip a redraw every two seconds.
    public func sameVisibleState(as other: CanvasState) -> Bool {
        withUptime(0) == other.withUptime(0)
    }

    /// 换一个开机毫秒数后比较；新增字段时成员初始化器会强制同步这里。
    /// Compare with uptime replaced; a new stored field forces this memberwise init to be updated.
    private func withUptime(_ uptimeMs: Int64) -> CanvasState {
        CanvasState(
            protocolVersion: protocolVersion,
            page: page,
            mode: mode,
            ready: ready,
            mdns: mdns,
            ssid: ssid,
            ip: ip,
            url: url,
            width: width,
            height: height,
            orientation: orientation,
            pageCount: pageCount,
            pageIndex: pageIndex,
            frames: frames,
            failures: failures,
            lastMs: lastMs,
            lastUploadMs: lastUploadMs,
            uptimeMs: uptimeMs,
            listen: listen,
            clockFont: clockFont,
            clockFontOK: clockFontOK,
            sdFree: sdFree,
            sdTotal: sdTotal
        )
    }

    enum CodingKeys: String, CodingKey {
        case protocolVersion = "protocol"
        case page, mode, ready, mdns, ssid, ip, url, width, height, frames, failures, orientation
        case pageCount = "page_count"
        case pageIndex = "page_index"
        case lastMs = "last_ms"
        case lastUploadMs = "last_upload_ms"
        case uptimeMs = "uptime_ms"
        case listen
        case clockFont = "clock_font"
        case clockFontOK = "clock_font_ok"
        case sdFree = "sd_free"
        case sdTotal = "sd_total"
    }
}

public struct StateClient {
    private let session: URLSession
    /// 状态轮询超时，比上传短。/ Status timeout, shorter than uploads.
    public let timeout: TimeInterval

    public init(session: URLSession = .shared, timeout: TimeInterval = 4) {
        self.session = session
        self.timeout = timeout
    }

    public func fetch(from host: String) async throws -> CanvasState {
        let url = try CanvasProtocol.url(for: host, path: CanvasProtocol.statePath)
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.timeoutInterval = timeout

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
        guard (200..<300).contains(http.statusCode) else {
            let body = String(data: data, encoding: .utf8) ?? ""
            throw CanvasError.badStatus(http.statusCode, body)
        }
        do {
            return try JSONDecoder().decode(CanvasState.self, from: data)
        } catch {
            throw CanvasError.stateDecoding(error.localizedDescription)
        }
    }
}
