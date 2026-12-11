/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：字体入库客户端与判定规则。设备停在「无线屏幕」时也能换字体：`PUT /fonts`
 * 把 TTF / OTF 写进 TF 卡的 `fonts/`，`GET /state` 的 `sd_free` / `sd_total` 给出卡上空间。
 * 规则与设备端 `components/read_pico_font_store` 一致，先把明显的错误在本地拦住。
 *
 * English: Font intake client and its rules. A font can be replaced while the device sits on
 * the Wireless screen: `PUT /fonts` writes a TTF / OTF into the card's `fonts/`, and
 * `GET /state`'s `sd_free` / `sd_total` report the card space. The rules match the device's
 * `components/read_pico_font_store`, so obvious mistakes are caught locally first.
 *
 * 冻结：只上传与读状态；不改设备上的其它文件，也不替用户改名。
 * Frozen: Uploads and reads state only; it never touches other files on the device and never
 * renames the user's file.
 */

import Foundation

/// 字体入库的本地规则，与设备端 `font_store_policy.h` 保持一致。
/// Local font-intake rules, kept in step with the device's `font_store_policy.h`.
public enum FontStoreRules {
    /// 单次上传上限，与设备端 32 MiB 一致。/ Per-upload cap, matching the device's 32 MiB.
    public static let maxBytes = 32 * 1024 * 1024
    /// 设备落盘前预留的余量。/ Head room the device keeps free before writing.
    public static let marginBytes = 64 * 1024

    /// 本地判定结果。/ Local verdict.
    public enum Verdict: Equatable {
        /// 可以上传 / ready to upload
        case ok
        /// 文件名过不了设备白名单 / the file name fails the device whitelist
        case badName(String)
        /// 超过单次上限 / over the per-upload cap
        case tooLarge(Int)
        /// 卡上空间不足 / not enough room on the card
        case noSpace(needed: Int, free: Int)
    }

    /// 字体名 = 文件名去掉扩展名，正是设备端时钟报回的名字。
    /// Font name = the file name without its extension, exactly what the device clock reports.
    public static func fontName(for url: URL) -> String {
        url.deletingPathExtension().lastPathComponent
    }

    /// 设备只收一层名字、扩展名 `.ttf` / `.otf`（大小写不敏感），并拒绝路径字符与前导点。
    /// The device takes one flat name with a `.ttf` / `.otf` suffix (case-insensitive) and
    /// refuses path characters and a leading dot.
    public static func checkName(_ name: String) -> Bool {
        guard name.utf8.count >= 5, name.utf8.count <= 120 else { return false }
        guard !name.hasPrefix("."), !name.contains("..") else { return false }
        for scalar in name.unicodeScalars {
            if scalar.value < 0x20 || scalar.value == 0x7f { return false }
            if "/\\:*?\"<>|".unicodeScalars.contains(scalar) { return false }
        }
        let lower = name.lowercased()
        return lower.hasSuffix(".ttf") || lower.hasSuffix(".otf")
    }

    /// 上传前的整体判断。`free` 为 nil 表示设备没报卡上空间（旧固件或无卡），此时跳过空间判断。
    /// Whole check before an upload. A nil `free` means the device reported no card space
    /// (older firmware or no card), so the space verdict is skipped.
    public static func check(name: String, size: Int, free: Int?) -> Verdict {
        guard checkName(name) else { return .badName(name) }
        guard size > 0, size <= maxBytes else { return .tooLarge(size) }
        if let free {
            let needed = size + marginBytes
            guard free >= needed else { return .noSpace(needed: needed, free: free) }
        }
        return .ok
    }
}

/// `PUT /fonts` 客户端。/ Client for `PUT /fonts`.
public struct FontStoreClient {
    private let session: URLSession
    /// 上传超时；32 MiB 在慢速热点下也能收完。/ Upload timeout, generous enough for a 32 MiB body on a slow hotspot.
    public let timeout: TimeInterval

    public init(session: URLSession = .shared, timeout: TimeInterval = 300) {
        self.session = session
        self.timeout = timeout
    }

    /// 上传一份字体。`name` 必须是本地文件名（含扩展名）；`overwrite` 才允许替换卡上同名文件。
    /// Upload one font. `name` is the local file name including its extension; only
    /// `overwrite` replaces a same-named file on the card.
    public func upload(
        font: Data,
        name: String,
        to host: String,
        overwrite: Bool = false,
        clientID: String = "readpico-canvas/1"
    ) async throws -> CanvasResponse {
        guard FontStoreRules.checkName(name) else {
            throw CanvasError.fontName(name)
        }
        guard font.count > 0, font.count <= FontStoreRules.maxBytes else {
            throw CanvasError.imageTooLarge(font.count)
        }
        let base = try CanvasProtocol.url(for: host, path: CanvasProtocol.fontPath)
        guard var components = URLComponents(url: base, resolvingAgainstBaseURL: false) else {
            throw CanvasError.invalidHost(host)
        }
        // 自己编码查询串：设备端只按百分号解码，不做 '+' 到空格的处理。
        // Encode the query here: the device only percent-decodes and never maps '+' to a space.
        var query = "name=" + Self.percentEncoded(name)
        if overwrite { query += "&overwrite=1" }
        components.percentEncodedQuery = query
        guard let url = components.url else { throw CanvasError.invalidHost(host) }

        var request = URLRequest(url: url)
        request.httpMethod = "PUT"
        request.timeoutInterval = timeout
        request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        request.setValue(clientID, forHTTPHeaderField: "X-Canvas-Client")
        request.httpBody = font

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

    /// RFC 3986 的 unreserved 集合；留给其它字符百分号转义。
    /// RFC 3986's unreserved set; everything else is percent-escaped.
    static func percentEncoded(_ value: String) -> String {
        var allowed = CharacterSet()
        allowed.insert(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
    }
}
