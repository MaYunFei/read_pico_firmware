/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：听书协议 v1。定义章节二进制正文、WebSocket 小消息、状态对象与上限，
 * 与 docs/PROTOCOL.md 第 7 节一致。编码只做校验和拼字节，不联网。
 *
 * English: Listen protocol v1. Defines the chapter binary body, WebSocket small
 * messages, status object and limits, matching section 7 of docs/PROTOCOL.md.
 * Encoding only validates and assembles bytes; it does not use the network.
 *
 * 冻结：常量只在这里定义；改字段布局必须升版本并同步固件与文档。
 * Frozen: Constants live here only; changing the layout bumps the version and updates firmware and docs.
 */

import Foundation

public enum ListenProtocol {
    public static let version = 1
    public static let chapterPath = "/listen/chapter"
    public static let socketPath = "/listen"
    public static let contentType = "application/x-readpico-listen-chapter"
    public static let protocolHeader = "X-Listen-Protocol"
    public static let chapterSeqHeader = "X-Listen-Chapter-Seq"
    public static let maxBytes = 256 * 1024
    public static let maxTextBytes = 128 * 1024
    public static let maxSentences = 4096
    public static let maxChapterIDBytes = 32
    public static let maxTitleBytes = 256
    public static let maxBookTitleBytes = 256
    public static let maxChapterIndex = 9999
    public static let maxFrameBytes = 4096
    /// 设备听书页字号范围与步进，单位 px / device font size range and step in px.
    public static let minFontPx = 32
    public static let maxFontPx = 64
    public static let fontPxStep = 4
    public static let defaultFontPx = 48
    /// 设备听书页行距范围与三档 / device line-spacing range and three levels.
    public static let minLineSpacing = 120
    public static let maxLineSpacing = 220
    public static let defaultLineSpacing = 150
    public static let compactLineSpacing = 130
    public static let wideLineSpacing = 175
    public static let wireMagic: UInt32 = 0x314c_5052   // "RPL1" little-endian.
    public static let wireHeaderBytes = 24

    /// 把主机地址转成 WebSocket 地址。/ Turn a host into its WebSocket URL.
    public static func socketURL(for host: String) throws -> URL {
        let http: URL
        do {
            http = try CanvasProtocol.url(for: host, path: socketPath)
        } catch {
            throw ListenError.invalidHost(host)
        }
        guard var components = URLComponents(url: http, resolvingAgainstBaseURL: false) else {
            throw ListenError.invalidHost(host)
        }
        components.scheme = components.scheme == "https" ? "wss" : "ws"
        guard let url = components.url else { throw ListenError.invalidHost(host) }
        return url
    }

    /// 编码一条 JSON 文本帧 / encode one JSON text frame.
    public static func text<T: Encodable>(_ value: T) throws -> String {
        let data: Data
        do {
            data = try JSONEncoder().encode(value)
        } catch {
            throw ListenError.encoding(error.localizedDescription)
        }
        guard let text = String(data: data, encoding: .utf8) else {
            throw ListenError.encoding("not UTF-8")
        }
        return text
    }

    /// 解码设备发来的事件；无法识别的类型返回 `.unknown`。
    /// Decode an event from the device; unrecognized types become `.unknown`.
    public static func event(from data: Data) throws -> ListenServerEvent {
        struct Envelope: Decodable { let t: String }
        let decoder = JSONDecoder()
        let type: String
        do {
            type = try decoder.decode(Envelope.self, from: data).t
        } catch {
            throw ListenError.decoding(error.localizedDescription)
        }
        do {
            switch type {
            case "hello": return .hello(try decoder.decode(ListenHello.self, from: data))
            case "ready": return .ready(try decoder.decode(ListenReady.self, from: data))
            case "error": return .error(try decoder.decode(ListenErrorMessage.self, from: data))
            case "pong": return .pong
            case "tap": return .tap(try decoder.decode(ListenTap.self, from: data))
            case "control": return .control(try decoder.decode(ListenControl.self, from: data))
            default: return .unknown(type)
            }
        } catch {
            throw ListenError.decoding("\(type): \(error.localizedDescription)")
        }
    }
}

/// 一章交给设备的内容；`sentenceStarts` 是 UTF-8 字节偏移。
/// One chapter sent to the device; `sentenceStarts` are UTF-8 byte offsets.
public struct ListenChapter: Equatable, Sendable {
    public let chapterID: String
    public let title: String
    public let bookTitle: String
    public let chapterIndex: Int
    public let chapterTotal: Int
    public let text: String
    public let sentenceStarts: [Int]

    public var sentenceCount: Int { sentenceStarts.count }

    public init(chapterID: String, title: String, bookTitle: String,
                chapterIndex: Int, chapterTotal: Int,
                text: String, sentenceStarts: [Int]) {
        self.chapterID = chapterID
        self.title = title
        self.bookTitle = bookTitle
        self.chapterIndex = chapterIndex
        self.chapterTotal = chapterTotal
        self.text = text
        self.sentenceStarts = sentenceStarts
    }
}

public enum ListenChapterEncoder {
    /// 校验并拼出 §7.2 的小端正文。/ Validate and assemble the little-endian body from §7.2.
    public static func encode(_ chapter: ListenChapter) throws -> Data {
        let body = try parts(chapter)
        var bytes: [UInt8] = []
        bytes.reserveCapacity(ListenProtocol.wireHeaderBytes + body.id.count + body.title.count
                              + body.bookTitle.count + body.starts.count * 4 + body.text.count)
        append32(&bytes, ListenProtocol.wireMagic)
        append16(&bytes, UInt16(ListenProtocol.version))
        append16(&bytes, 0)
        append16(&bytes, UInt16(chapter.chapterIndex))
        append16(&bytes, UInt16(chapter.chapterTotal))
        append16(&bytes, UInt16(chapter.sentenceStarts.count))
        append16(&bytes, UInt16(body.id.count))
        append16(&bytes, UInt16(body.title.count))
        append16(&bytes, UInt16(body.bookTitle.count))
        append32(&bytes, UInt32(body.text.count))
        bytes.append(contentsOf: body.id)
        bytes.append(contentsOf: body.title)
        bytes.append(contentsOf: body.bookTitle)
        for start in chapter.sentenceStarts { append32(&bytes, UInt32(start)) }
        bytes.append(contentsOf: body.text)
        guard bytes.count <= ListenProtocol.maxBytes else {
            throw ListenError.payloadTooLarge(bytes.count)
        }
        return Data(bytes)
    }

    private static func parts(_ chapter: ListenChapter)
        throws -> (id: [UInt8], title: [UInt8], bookTitle: [UInt8], text: [UInt8], starts: [Int]) {
        let id = Array(chapter.chapterID.utf8)
        let title = Array(chapter.title.utf8)
        let bookTitle = Array(chapter.bookTitle.utf8)
        let text = Array(chapter.text.utf8)
        let starts = chapter.sentenceStarts

        guard !id.isEmpty, id.count <= ListenProtocol.maxChapterIDBytes,
              chapter.chapterID.unicodeScalars.allSatisfy(isIDCharacter) else {
            throw ListenError.invalidChapter("chapter_id must be 1...32 of [A-Za-z0-9_-]")
        }
        guard title.count <= ListenProtocol.maxTitleBytes else {
            throw ListenError.invalidChapter("title exceeds \(ListenProtocol.maxTitleBytes) bytes")
        }
        guard bookTitle.count <= ListenProtocol.maxBookTitleBytes else {
            throw ListenError.invalidChapter("book_title exceeds \(ListenProtocol.maxBookTitleBytes) bytes")
        }
        guard !chapter.title.contains("\0"), !chapter.bookTitle.contains("\0") else {
            throw ListenError.invalidChapter("titles must not contain NUL")
        }
        guard chapter.chapterIndex >= 1, chapter.chapterIndex <= ListenProtocol.maxChapterIndex,
              chapter.chapterTotal >= 1, chapter.chapterTotal <= ListenProtocol.maxChapterIndex else {
            throw ListenError.invalidChapter("chapter index outside 1...\(ListenProtocol.maxChapterIndex)")
        }
        guard starts.count >= 1, starts.count <= ListenProtocol.maxSentences else {
            throw ListenError.invalidChapter("sentence count outside 1...\(ListenProtocol.maxSentences)")
        }
        guard !text.isEmpty, text.count <= ListenProtocol.maxTextBytes else {
            throw ListenError.invalidChapter("text must be 1...\(ListenProtocol.maxTextBytes) bytes")
        }
        guard starts[0] == 0 else {
            throw ListenError.invalidChapter("sentence_starts[0] must be 0")
        }
        for index in starts.indices {
            guard starts[index] >= 0, starts[index] < text.count else {
                throw ListenError.invalidChapter("sentence start \(starts[index]) outside the text")
            }
            guard text[starts[index]] & 0xC0 != 0x80 else {
                throw ListenError.invalidChapter("sentence start \(starts[index]) splits a code point")
            }
            if index > 0, starts[index] <= starts[index - 1] {
                throw ListenError.invalidChapter("sentence starts must strictly increase")
            }
        }
        let total = ListenProtocol.wireHeaderBytes + id.count + title.count + bookTitle.count
            + starts.count * 4 + text.count
        guard total <= ListenProtocol.maxBytes else { throw ListenError.payloadTooLarge(total) }
        return (id, title, bookTitle, text, starts)
    }

    private static func isIDCharacter(_ scalar: Unicode.Scalar) -> Bool {
        guard scalar.value >= 0x20 && scalar.value < 0x7f else { return false }
        let ch = Character(String(scalar))
        return ch.isASCII && (ch.isLetter || ch.isNumber || ch == "_" || ch == "-")
    }

    private static func append16(_ bytes: inout [UInt8], _ value: UInt16) {
        bytes.append(UInt8(value & 0xff))
        bytes.append(UInt8((value >> 8) & 0xff))
    }

    private static func append32(_ bytes: inout [UInt8], _ value: UInt32) {
        bytes.append(UInt8(value & 0xff))
        bytes.append(UInt8((value >> 8) & 0xff))
        bytes.append(UInt8((value >> 16) & 0xff))
        bytes.append(UInt8((value >> 24) & 0xff))
    }
}

/* ---- WebSocket 消息 / WebSocket messages ---- */

public struct ListenHello: Codable, Equatable, Sendable {
    public let t: String
    public let protocolVersion: Int?
    public let chapterID: String?
    public let chapterSeq: Int?
    public let textReady: Bool?
    public let sentences: Int?
    public let sentence: Int?
    public let playing: Bool?

    enum CodingKeys: String, CodingKey {
        case t
        case protocolVersion = "protocol"
        case chapterID = "chapter_id"
        case chapterSeq = "chapter_seq"
        case textReady = "text_ready"
        case sentences, sentence, playing
    }

    public init(t: String = "hello", protocolVersion: Int? = ListenProtocol.version,
                chapterID: String? = nil, chapterSeq: Int? = nil, textReady: Bool? = nil,
                sentences: Int? = nil, sentence: Int? = nil, playing: Bool? = nil) {
        self.t = t
        self.protocolVersion = protocolVersion
        self.chapterID = chapterID
        self.chapterSeq = chapterSeq
        self.textReady = textReady
        self.sentences = sentences
        self.sentence = sentence
        self.playing = playing
    }
}

public struct ListenStateMessage: Codable, Equatable, Sendable {
    public let t: String
    public let chapterID: String
    public let chapterSeq: Int?
    public let sentence: Int
    public let playing: Bool
    public let positionMs: Int?
    /// 播放倍速，省略时设备保留当前值 / playback rate; the device keeps its current value when nil.
    public let rate: Double?

    enum CodingKeys: String, CodingKey {
        case t
        case chapterID = "chapter_id"
        case chapterSeq = "chapter_seq"
        case sentence, playing
        case positionMs = "position_ms"
        case rate
    }

    public init(chapterID: String, chapterSeq: Int? = nil, sentence: Int,
                playing: Bool, positionMs: Int? = nil, rate: Double? = nil) {
        self.t = "state"
        self.chapterID = chapterID
        self.chapterSeq = chapterSeq
        self.sentence = sentence
        self.playing = playing
        self.positionMs = positionMs
        self.rate = rate
    }
}

public struct ListenPing: Codable, Equatable, Sendable {
    public let t: String
    public init() { t = "ping" }
}

/// 墨水屏排版调节；两个字段都可省略，设备忽略越界值。
/// E-ink layout change; both fields are optional and the device ignores out-of-range values.
public struct ListenLayoutMessage: Codable, Equatable, Sendable {
    public let t: String
    public let fontPx: Int?
    public let lineSpacing: Int?

    enum CodingKeys: String, CodingKey {
        case t
        case fontPx = "font_px"
        case lineSpacing = "line_spacing"
    }

    public init(t: String = "layout", fontPx: Int? = nil, lineSpacing: Int? = nil) {
        self.t = t
        self.fontPx = fontPx
        self.lineSpacing = lineSpacing
    }
}

public struct ListenPong: Codable, Equatable, Sendable {
    public let t: String
    public init() { t = "pong" }
}

public struct ListenTap: Codable, Equatable, Sendable {
    public let t: String
    public let chapterID: String
    public let sentence: Int

    enum CodingKeys: String, CodingKey {
        case t
        case chapterID = "chapter_id"
        case sentence
    }

    public init(t: String = "tap", chapterID: String, sentence: Int) {
        self.t = t
        self.chapterID = chapterID
        self.sentence = sentence
    }
}

public struct ListenControl: Codable, Equatable, Sendable {
    public let t: String
    public let chapterID: String
    public let action: String
    /// `set_rate` 的目标倍速，其它动作省略 / target rate for `set_rate`, nil for other actions.
    public let rate: Double?

    enum CodingKeys: String, CodingKey {
        case t
        case chapterID = "chapter_id"
        case action
        case rate
    }

    public init(t: String = "control", chapterID: String, action: String, rate: Double? = nil) {
        self.t = t
        self.chapterID = chapterID
        self.action = action
        self.rate = rate
    }
}

public struct ListenReady: Codable, Equatable, Sendable {
    public let t: String
    public let chapterID: String
    public let chapterSeq: Int
    public let sentences: Int

    enum CodingKeys: String, CodingKey {
        case t
        case chapterID = "chapter_id"
        case chapterSeq = "chapter_seq"
        case sentences
    }

    public init(t: String = "ready", chapterID: String, chapterSeq: Int, sentences: Int) {
        self.t = t
        self.chapterID = chapterID
        self.chapterSeq = chapterSeq
        self.sentences = sentences
    }
}

public struct ListenErrorMessage: Codable, Equatable, Sendable {
    public let t: String
    public let chapterSeq: Int
    public let code: String
    public let message: String

    enum CodingKeys: String, CodingKey {
        case t
        case chapterSeq = "chapter_seq"
        case code, message
    }

    public init(t: String = "error", chapterSeq: Int, code: String, message: String) {
        self.t = t
        self.chapterSeq = chapterSeq
        self.code = code
        self.message = message
    }
}

public enum ListenServerEvent: Equatable, Sendable {
    case hello(ListenHello)
    case ready(ListenReady)
    case error(ListenErrorMessage)
    case tap(ListenTap)
    case control(ListenControl)
    case pong
    case unknown(String)
    case disconnected(String)
}

/// GET /state 的 listen 对象。/ The listen object of GET /state.
public struct ListenStatus: Codable, Equatable, Sendable {
    public let connected: Bool
    public let chapterID: String
    public let chapterIndex: Int
    public let chapterTotal: Int
    public let chapterSeq: Int
    public let textReady: Bool
    public let sentence: Int
    public let sentences: Int
    public let playing: Bool

    enum CodingKeys: String, CodingKey {
        case connected
        case chapterID = "chapter_id"
        case chapterIndex = "chapter_index"
        case chapterTotal = "chapter_total"
        case chapterSeq = "chapter_seq"
        case textReady = "text_ready"
        case sentence, sentences, playing
    }

    public init(connected: Bool, chapterID: String, chapterIndex: Int, chapterTotal: Int,
                chapterSeq: Int, textReady: Bool, sentence: Int, sentences: Int, playing: Bool) {
        self.connected = connected
        self.chapterID = chapterID
        self.chapterIndex = chapterIndex
        self.chapterTotal = chapterTotal
        self.chapterSeq = chapterSeq
        self.textReady = textReady
        self.sentence = sentence
        self.sentences = sentences
        self.playing = playing
    }
}

public enum ListenErrorCode: String, Sendable {
    case invalidChapter = "invalid_chapter"
    case payloadTooLarge = "payload_too_large"
    case badStatus = "bad_status"
    case transport = "transport"
    case decoding = "decoding"
    case encoding = "encoding"
    case invalidHost = "invalid_host"
    case notConnected = "not_connected"
}

public enum ListenError: Error, Equatable, CustomStringConvertible {
    case invalidHost(String)
    case invalidChapter(String)
    case payloadTooLarge(Int)
    case badStatus(Int, String)
    case transport(String)
    case decoding(String)
    case encoding(String)
    case notConnected

    public var code: ListenErrorCode {
        switch self {
        case .invalidHost: return .invalidHost
        case .invalidChapter: return .invalidChapter
        case .payloadTooLarge: return .payloadTooLarge
        case .badStatus: return .badStatus
        case .transport: return .transport
        case .decoding: return .decoding
        case .encoding: return .encoding
        case .notConnected: return .notConnected
        }
    }

    public var description: String {
        switch self {
        case .invalidHost(let host):
            return "无法解析设备地址 / invalid device address: \(host)"
        case .invalidChapter(let reason):
            return "章节 payload 无效 / invalid chapter payload: \(reason)"
        case .payloadTooLarge(let bytes):
            return "payload \(bytes) 字节，超过 \(ListenProtocol.maxBytes) 字节上限 / payload too large"
        case .badStatus(let status, let body):
            return "设备返回 \(status) / device returned \(status): \(body)"
        case .transport(let reason):
            return "网络错误 / transport error: \(reason)"
        case .decoding(let reason):
            return "消息无法解析 / cannot decode message: \(reason)"
        case .encoding(let reason):
            return "消息无法编码 / cannot encode message: \(reason)"
        case .notConnected:
            return "WebSocket 未连接 / WebSocket is not connected"
        }
    }
}
