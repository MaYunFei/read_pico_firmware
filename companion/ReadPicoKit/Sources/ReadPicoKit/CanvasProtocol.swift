/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：画布协议常量与错误。与 docs/PROTOCOL.md 保持一致。
 *
 * English: Canvas protocol constants and errors, kept in sync with docs/PROTOCOL.md.
 *
 * 冻结：尺寸与上限只在这里定义；其它文件引用而不是复制。
 * Frozen: Sizes and limits live here only; other files reference them.
 */

import Foundation

public enum CanvasProtocol {
    /// 协议版本，与响应的 X-Canvas-Protocol 对应。/ Protocol version, matching X-Canvas-Protocol.
    public static let version = 1
    /// 逻辑画布宽度（竖版）。/ Logical canvas width (portrait).
    public static let width = 684
    /// 逻辑画布高度（竖版）。/ Logical canvas height (portrait).
    public static let height = 1216
    /// 逻辑画布宽度（横版）。/ Logical canvas width (landscape).
    public static let landscapeWidth = 1216
    /// 逻辑画布高度（横版）。/ Logical canvas height (landscape).
    public static let landscapeHeight = 684
    /// 单次上传上限。/ Per-upload limit.
    public static let maxBytes = 2 * 1024 * 1024
    /// 设备留给一组多页帧的最大页数。/ Maximum pages a device keeps for one multi-page set.
    public static let maxPages = 8
    /// 面板真实物理尺寸，毫米；物理 1:1 预览使用。/ Panel physical size in millimetres; used by the physical 1:1 preview.
    public static let physicalWidthMillimeters = 58.5
    public static let physicalHeightMillimeters = 104.0
    /// 1bpp 直传的媒体类型。/ Media type for the 1bpp direct payload.
    public static let bitmapContentType = "image/x-readpico-1bpp"
    /// 1bpp 行字节数；行首对齐，末字节高位有效。/ 1bpp row bytes; row-aligned with valid top bits.
    public static let bitmapStride = (width + 7) / 8
    /// 1bpp 总字节数。/ Total 1bpp payload bytes.
    public static let bitmapBytes = bitmapStride * height
    /// 请求持久化的可选头；值为 `1`。/ Optional persist header; value `1`.
    public static let persistHeader = "X-Canvas-Persist"
    /// 多页组的页数（1–8）与当前页序号（1 基）。/ Multi-page set size (1–8) and 1-based page number.
    public static let pagesHeader = "X-Canvas-Pages"
    public static let pageHeader = "X-Canvas-Page"
    /// 设备端时钟：`x,y,w,h,time_px,date_px,date_gap,utc[,font]`。
    /// Device-side clock: `x,y,w,h,time_px,date_px,date_gap,utc[,font]`.
    public static let clockHeader = "X-Canvas-Clock"
    /// 上传路径。/ Upload path.
    public static let path = "/image"
    /// 状态路径。/ Status path.
    public static let statePath = "/state"
    /// 字体入库路径（`PUT`）。/ Font intake path (`PUT`).
    public static let fontPath = "/fonts"
    /// mDNS 主机名；完整名为 readpico.local。/ mDNS host label; the full name is readpico.local.
    public static let mdnsHost = "readpico.local"
    /// 服务发现类型。/ Service discovery type.
    public static let serviceType = "_readpico._tcp"
    /// HTTP 端口。/ HTTP port.
    public static let port = 80

    /// 把 `192.168.1.5`、`host:8080`、`http://host` 统一成指定路径的地址。
    /// Normalizes `192.168.1.5`, `host:8080` and `http://host` into a URL for the given path.
    public static func url(for host: String, path: String) throws -> URL {
        var raw = host.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !raw.isEmpty else { throw CanvasError.invalidHost(host) }
        if !raw.contains("://") { raw = "http://" + raw }
        guard var components = URLComponents(string: raw),
              let scheme = components.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              components.host?.isEmpty == false else {
            throw CanvasError.invalidHost(host)
        }
        components.path = path
        components.query = nil
        components.fragment = nil
        guard let url = components.url else { throw CanvasError.invalidHost(host) }
        return url
    }

    /// 把主机地址统一成上传地址。/ Normalizes a host into the upload URL.
    public static func endpoint(for host: String) throws -> URL {
        try url(for: host, path: path)
    }
}

/// 画布朝向。帧尺寸就是朝向，所以两种朝向的 1bpp 字节数不同。
/// Canvas orientation. The frame size carries the orientation, so the two orientations differ in 1bpp bytes.
public enum CanvasOrientation: String, Codable, Sendable, CaseIterable {
    case portrait
    case landscape

    /// 逻辑宽 / logical width.
    public var width: Int {
        self == .landscape ? CanvasProtocol.landscapeWidth : CanvasProtocol.width
    }

    /// 逻辑高 / logical height.
    public var height: Int {
        self == .landscape ? CanvasProtocol.landscapeHeight : CanvasProtocol.height
    }

    /// 1bpp 行字节数 / 1bpp row bytes.
    public var bitmapStride: Int { (width + 7) / 8 }

    /// 1bpp 总字节数 / total 1bpp payload bytes.
    public var bitmapBytes: Int { bitmapStride * height }

    /// 竖版是默认；无法识别时回落到竖版，和旧固件的行为一致。
    /// Portrait is the default; an unknown value falls back to portrait, matching older firmware.
    public static func parse(_ raw: String?) -> CanvasOrientation {
        guard let raw else { return .portrait }
        return CanvasOrientation(rawValue: raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
            ?? .portrait
    }

    /// 按宽高推朝向；只有 1216×684 算横版。
    /// Orientation from a canvas size; only 1216x684 counts as landscape.
    public static func forSize(width: Int, height: Int) -> CanvasOrientation {
        width == CanvasProtocol.landscapeWidth && height == CanvasProtocol.landscapeHeight
            ? .landscape : .portrait
    }
}

public enum CanvasError: Error, Equatable, CustomStringConvertible {
    case invalidHost(String)
    case imageTooLarge(Int)
    case bitmapSize(Int)
    case pageRange(String)
    case imagePreparation(String)
    case fontName(String)
    case fontTooLarge(Int)
    case badStatus(Int, String)
    case transport(String)
    case stateDecoding(String)

    public var description: String {
        switch self {
        case .invalidHost(let host):
            return "无法解析设备地址 / invalid device address: \(host)"
        case .imageTooLarge(let bytes):
            return "编码后 \(bytes) 字节，超过 \(CanvasProtocol.maxBytes) 字节上限 / encoded image too large: \(bytes) bytes"
        case .bitmapSize(let bytes):
            return "1bpp 长度 \(bytes) 字节，应为 \(CanvasProtocol.bitmapBytes)（竖版）或 \(CanvasOrientation.landscape.bitmapBytes)（横版）字节 / invalid 1bpp length: \(bytes) bytes"
        case .pageRange(let reason):
            return "页码无效 / invalid page range: \(reason)"
        case .imagePreparation(let reason):
            return "图片转换失败 / image preparation failed: \(reason)"
        case .fontName(let name):
            return "字体名 \(name) 设备不接受：要一层名字，扩展名 .ttf 或 .otf / the device refuses the font name \(name): one flat name with a .ttf or .otf suffix"
        case .fontTooLarge(let bytes):
            return "字体 \(bytes) 字节，超过 \(FontStoreRules.maxBytes) 字节上限 / font too large: \(bytes) bytes"
        case .badStatus(let status, let body):
            return "设备返回 \(status) / device returned \(status): \(body)"
        case .transport(let reason):
            return "网络错误 / transport error: \(reason)"
        case .stateDecoding(let reason):
            return "设备状态无法解析 / invalid device state: \(reason)"
        }
    }
}
