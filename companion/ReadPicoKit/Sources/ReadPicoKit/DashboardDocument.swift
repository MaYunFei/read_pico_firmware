/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：任务看板的文字内容模型。JSON 描述标题、更新时间与文本/清单/卡片三类区块，
 * 由 DashboardRenderer 画成画布。字段缺省时给出可读的默认值。
 *
 * English: Text model for the task board. The JSON describes a title, an updated
 * label and text / list / card blocks, and DashboardRenderer paints them onto the
 * canvas. Missing optional fields fall back to readable defaults.
 *
 * 冻结：不联网、不读文件；只负责 JSON 结构与解码。
 * Frozen: No networking and no file access; JSON shape and decoding only.
 */

import Foundation

/// 看板字号档位。缩放同时作用于字号与间距，分页由渲染器处理。
/// Dashboard type scale. The factor drives both type and gaps; the renderer handles pagination.
public enum DashboardFontSize: String, Codable, CaseIterable, Sendable {
    case small
    case standard
    case large
    case xlarge

    /// 相对「标准」的缩放系数 / scale relative to standard.
    public var scale: CGFloat {
        switch self {
        case .small: return 0.86
        case .standard: return 1.0
        case .large: return 1.16
        case .xlarge: return 1.32
        }
    }
}

/// 设备端时钟：配套端把这块矩形留白，设备自己画时间与日期，每分钟只刷这一块。
/// 矩形与字号都由配套端下发，设备不推导布局；字段与 docs/PROTOCOL.md 的 `X-Canvas-Clock` 一一对应。
/// Device-side clock: the companion leaves this rectangle blank and the device paints the time
/// and date there, refreshing only that rectangle each minute. The rectangle and the sizes come
/// from the companion — the device never derives layout — and each field maps to one number in
/// the `X-Canvas-Clock` header of docs/PROTOCOL.md.
public struct DashboardDeviceClock: Codable, Equatable, Sendable {
    /// 设备绘制的矩形（横版逻辑坐标）/ the rectangle the device paints, in landscape logical coordinates.
    public struct Rect: Codable, Equatable, Sendable {
        /// 左边界 / left edge.
        public var x: Int
        /// 上边界 / top edge.
        public var y: Int
        /// 宽度 / width.
        public var width: Int
        /// 高度 / height.
        public var height: Int

        public init(x: Int, y: Int, width: Int, height: Int) {
            self.x = x
            self.y = y
            self.width = width
            self.height = height
        }

        /// JSON 里是四元数组 `[x, y, w, h]`。/ The JSON form is the four-element array `[x, y, w, h]`.
        public init(from decoder: Decoder) throws {
            var container = try decoder.unkeyedContainer()
            x = try container.decode(Int.self)
            y = try container.decode(Int.self)
            width = try container.decode(Int.self)
            height = try container.decode(Int.self)
        }

        /// 编码回四元数组 / encodes back to the four-element array.
        public func encode(to encoder: Encoder) throws {
            var container = encoder.unkeyedContainer()
            try container.encode(x)
            try container.encode(y)
            try container.encode(width)
            try container.encode(height)
        }
    }

    /// 设备绘制区域 / the region the device paints.
    public var rect: Rect
    /// `HH:MM` 的像素高 / pixel height of `HH:MM`.
    public var timePx: Int
    /// 日期行的像素高 / pixel height of the date line.
    public var datePx: Int
    /// 日期行与时间行底部之间的间距 / gap between the time line's bottom and the date line.
    public var dateGap: Int
    /// 可选：板载字体名（不含扩展名），缺省用当前阅读字体。
    /// Optional on-board font name without its extension; the current reading font when absent.
    public var font: String?

    public init(
        rect: Rect,
        timePx: Int,
        datePx: Int,
        dateGap: Int,
        font: String? = nil
    ) {
        self.rect = rect
        self.timePx = timePx
        self.datePx = datePx
        self.dateGap = dateGap
        self.font = font
    }

    /// 字段名与 docs/PROTOCOL.md 一致（下划线命名）。
    /// Field names follow docs/PROTOCOL.md's snake_case spelling.
    enum CodingKeys: String, CodingKey {
        case rect, font
        case timePx = "time_px"
        case datePx = "date_px"
        case dateGap = "date_gap"
    }

    /// 设备头部里的字段串：`x,y,w,h,time_px,date_px,date_gap,utc[,font]`。
    /// `utc` 是本次渲染的 UTC 秒，`0` 表示不对时。
    /// The header field string `x,y,w,h,time_px,date_px,date_gap,utc[,font]`, where `utc` is this
    /// render's UTC second and `0` means no clock sync.
    public func headerValue(utc: Int = 0) -> String {
        var value = "\(rect.x),\(rect.y),\(rect.width),\(rect.height),"
            + "\(timePx),\(datePx),\(dateGap),\(max(utc, 0))"
        if let font, !font.isEmpty { value += ",\(font)" }
        return value
    }
}

/// 看板文档 / a dashboard document.
public struct DashboardDocument: Codable, Equatable, Sendable {
    /// 标题，显示在最上方 / title shown at the top.
    public var title: String
    /// 副标题，可选 / optional subtitle.
    public var subtitle: String?
    /// 更新时间标签；为空时由调用方填入当前时间 / updated label; the caller fills the current time when empty.
    public var updated: String?
    /// 页脚文字，可选 / optional footer text.
    public var footer: String?
    /// 字号档位，随 JSON 保存；缺省为「标准」/ type scale stored in JSON; defaults to standard.
    public var fontSize: DashboardFontSize
    /// 区块顺序 / blocks in display order.
    public var blocks: [Block]
    /// 设备端时钟；存在时配套端把它的矩形留白，由设备自己画时间与日期。
    /// Device-side clock; when present the companion leaves its rectangle blank and the device
    /// paints the time and date itself.
    public var deviceClock: DashboardDeviceClock?

    public init(
        title: String,
        subtitle: String? = nil,
        updated: String? = nil,
        footer: String? = nil,
        fontSize: DashboardFontSize = .standard,
        blocks: [Block] = [],
        deviceClock: DashboardDeviceClock? = nil
    ) {
        self.title = title
        self.subtitle = subtitle
        self.updated = updated
        self.footer = footer
        self.fontSize = fontSize
        self.blocks = blocks
        self.deviceClock = deviceClock
    }

    /// 区块类型 / block kinds.
    public enum Kind: String, Codable, Sendable {
        /// 一段连续正文 / one block of body text.
        case text
        /// 勾选清单 / a checklist.
        case list
        /// 卡片列表 / a list of cards.
        case cards
        /// 特大数字时钟；时间取渲染时刻的系统本地时钟 / big clock card; the time is the render-time local clock.
        case clock
        /// 当月月历，今日反白方框 / current-month calendar with today in an inverted box.
        case calendar
        /// 每日名言，按日稳定轮换 / a daily quote that stays stable within one day.
        case quote
        /// 天气卡：图标、温度、天气文字、当日区间与地名 / weather card: icon, temperature, summary, range and place.
        case weather
    }

    /// 一个区块 / one block.
    public struct Block: Codable, Equatable, Identifiable, Sendable {
        /// 编辑期身份，不参与 JSON / editing identity; never encoded to JSON.
        public let id = UUID()
        /// 区块类型；未知值按 `text` 处理 / block kind; unknown values render as `text`.
        public var type: String
        /// 区块小标题，可选 / optional section heading.
        public var heading: String?
        /// `text` 区块的正文 / body of a `text` block.
        public var body: String?
        /// `quote` 区块的作者，留空则跟随内置库；其它类型忽略。
        /// Author of a `quote` block, following the library when empty; ignored by other kinds.
        public var author: String?
        /// `list` / `cards` 区块的条目 / entries of a `list` or `cards` block.
        public var items: [Item]
        /// `weather` 区块的地名；取数失败时也用它回落。/ place of a `weather` block; also the fallback label.
        public var place: String?
        /// `weather` 区块上次拿到的温度（℃），超时或失败时回落到它。
        /// Last temperature a `weather` block received, in °C; the fallback when a fetch fails or times out.
        public var temperature: Int?
        /// `weather` 区块上次拿到的当日最高温（℃）。/ Last daily high of a `weather` block, in °C.
        public var high: Int?
        /// `weather` 区块上次拿到的当日最低温（℃）。/ Last daily low of a `weather` block, in °C.
        public var low: Int?
        /// `weather` 区块上次拿到的 WMO 天气码。/ Last WMO weather code of a `weather` block.
        public var code: Int?

        public init(
            type: String = Kind.text.rawValue,
            heading: String? = nil,
            body: String? = nil,
            author: String? = nil,
            items: [Item] = [],
            place: String? = nil,
            temperature: Int? = nil,
            high: Int? = nil,
            low: Int? = nil,
            code: Int? = nil
        ) {
            self.type = type
            self.heading = heading
            self.body = body
            self.author = author
            self.items = items
            self.place = place
            self.temperature = temperature
            self.high = high
            self.low = low
            self.code = code
        }

        /// 身份只服务列表编辑；内容相等即相等。
        /// Identity exists for list editing; equality compares content only.
        public static func == (lhs: Block, rhs: Block) -> Bool {
            lhs.type == rhs.type
                && lhs.heading == rhs.heading
                && lhs.body == rhs.body
                && lhs.author == rhs.author
                && lhs.items == rhs.items
                && lhs.place == rhs.place
                && lhs.temperature == rhs.temperature
                && lhs.high == rhs.high
                && lhs.low == rhs.low
                && lhs.code == rhs.code
        }
    }

    /// 清单或卡片的一条 / one checklist row or card.
    public struct Item: Codable, Equatable, Identifiable, Sendable {
        /// 编辑期身份，不参与 JSON / editing identity; never encoded to JSON.
        public let id = UUID()
        /// 主文字 / primary text.
        public var text: String
        /// 次要说明，可选；清单里显示在右侧 / optional detail; shown on the right in lists.
        public var detail: String?
        /// 状态标签，可选；卡片里显示在右上角 / optional status tag; shown at a card's top right.
        public var status: String?
        /// 清单是否已勾选 / whether a checklist row is done.
        public var done: Bool
        /// 到期日（ISO 日期字符串，如 `2026-12-09` 或带时间的 ISO8601）；缺省表示没有截止日。
        /// Due date as an ISO date string such as `2026-12-09`, or an ISO8601 timestamp;
        /// absent means the row has no deadline.
        public var due: String?

        public init(
            text: String,
            detail: String? = nil,
            status: String? = nil,
            done: Bool = false,
            due: String? = nil
        ) {
            self.text = text
            self.detail = detail
            self.status = status
            self.done = done
            self.due = due
        }

        /// 身份只服务列表编辑；内容相等即相等。
        /// Identity exists for list editing; equality compares content only.
        public static func == (lhs: Item, rhs: Item) -> Bool {
            lhs.text == rhs.text
                && lhs.detail == rhs.detail
                && lhs.status == rhs.status
                && lhs.done == rhs.done
                && lhs.due == rhs.due
        }
    }

    /// 当前时间的默认更新时间标签 / default updated label for the current time.
    public static func timestamp(for date: Date = Date()) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "zh_CN")
        formatter.dateFormat = "yyyy-MM-dd HH:mm"
        return formatter.string(from: date)
    }

    /// 解码 JSON，并把语法错误包装成可读原因。
    /// Decode JSON and wrap syntax errors in a readable reason.
    public static func decode(_ data: Data) throws -> DashboardDocument {
        do {
            return try JSONDecoder().decode(DashboardDocument.self, from: data)
        } catch {
            throw DashboardError.invalidDocument(describe(error))
        }
    }

    private static func describe(_ error: Error) -> String {
        let path: (DecodingError.Context) -> String = { context in
            let keys = context.codingPath.map(\.stringValue).filter { !$0.isEmpty }
            return keys.isEmpty ? "" : " (\(keys.joined(separator: ".")))"
        }
        switch error {
        case let DecodingError.keyNotFound(key, context):
            return "缺少字段 / missing key `\(key.stringValue)`\(path(context))"
        case let DecodingError.typeMismatch(_, context):
            return "字段类型不对 / wrong field type\(path(context))"
        case let DecodingError.valueNotFound(_, context):
            return "字段为空 / missing value\(path(context))"
        case let DecodingError.dataCorrupted(context):
            return "JSON 格式错误 / malformed JSON\(path(context)): \(context.debugDescription)"
        default:
            return error.localizedDescription
        }
    }
}

// 缺省值放这里，避免旧描述缺字段时整页失败。
// Defaults live here so an older description with fewer fields still renders.
extension DashboardDocument {
    enum CodingKeys: String, CodingKey {
        case title, subtitle, updated, footer, blocks
        case fontSize = "font_size"
        case deviceClock = "device_clock"
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        title = try container.decode(String.self, forKey: .title)
        subtitle = try container.decodeIfPresent(String.self, forKey: .subtitle)
        updated = try container.decodeIfPresent(String.self, forKey: .updated)
        footer = try container.decodeIfPresent(String.self, forKey: .footer)
        fontSize = try container.decodeIfPresent(DashboardFontSize.self, forKey: .fontSize) ?? .standard
        blocks = try container.decodeIfPresent([Block].self, forKey: .blocks) ?? []
        // 缺省或字段不合法都当作没有设备时钟：旧 JSON 照旧整页推送。
        // Absent or malformed means no device clock, so an older JSON keeps the full-page path.
        deviceClock = try? container.decodeIfPresent(DashboardDeviceClock.self, forKey: .deviceClock)
    }
}

extension DashboardDocument.Block {
    enum CodingKeys: String, CodingKey {
        case type, heading, body, author, items
        case place, temperature, high, low, code
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        type = try container.decodeIfPresent(String.self, forKey: .type) ?? DashboardDocument.Kind.text.rawValue
        heading = try container.decodeIfPresent(String.self, forKey: .heading)
        body = try container.decodeIfPresent(String.self, forKey: .body)
        author = try container.decodeIfPresent(String.self, forKey: .author)
        items = try container.decodeIfPresent([DashboardDocument.Item].self, forKey: .items) ?? []
        // 天气值都是可选：旧 JSON 与手写的 weather 区块都能解，缺字段不算错。
        // Weather values are optional: old JSON and a hand-written weather block both decode, a missing key is not an error.
        place = try container.decodeIfPresent(String.self, forKey: .place)
        temperature = try container.decodeIfPresent(Int.self, forKey: .temperature)
        high = try container.decodeIfPresent(Int.self, forKey: .high)
        low = try container.decodeIfPresent(Int.self, forKey: .low)
        code = try container.decodeIfPresent(Int.self, forKey: .code)
    }
}

// 时钟看板的缺省排版只改区块结构，不碰时间、不联网。
// The clock board's default shape only edits block structure: no clock, no network.
extension DashboardDocument {
    /// 补齐时钟看板的三张卡：缺哪张补哪张，按「时钟 / 月历 / 名言」排在最前面；
    /// 已有同类型卡片保持原位置，其余区块顺序不变。重复调用没有副作用。
    /// Fill in the clock board's three cards: only the missing kinds, placed first in
    /// clock / calendar / quote order. A card that already exists keeps its position, the
    /// other blocks keep their order, and a second call changes nothing.
    public func addingClockCards() -> DashboardDocument {
        let order: [Kind] = [.clock, .calendar, .quote]
        let present = Set(blocks.map { $0.type.lowercased() })
        let missing = order
            .filter { !present.contains($0.rawValue) }
            .map { Block(type: $0.rawValue) }
        guard !missing.isEmpty else { return self }
        var output = self
        output.blocks.insert(contentsOf: missing, at: 0)
        return output
    }
}

extension DashboardDocument.Item {
    enum CodingKeys: String, CodingKey {
        case text, detail, status, done, due
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        text = try container.decode(String.self, forKey: .text)
        detail = try container.decodeIfPresent(String.self, forKey: .detail)
        status = try container.decodeIfPresent(String.self, forKey: .status)
        done = try container.decodeIfPresent(Bool.self, forKey: .done) ?? false
        due = try container.decodeIfPresent(String.self, forKey: .due)
    }
}

/// 看板解析或绘制错误 / dashboard parsing or rendering errors.
public enum DashboardError: Error, Equatable, CustomStringConvertible {
    case invalidDocument(String)
    case rendering(String)

    public var description: String {
        switch self {
        case .invalidDocument(let reason):
            return "看板 JSON 无法解析 / invalid dashboard JSON: \(reason)"
        case .rendering(let reason):
            return "看板绘制失败 / dashboard rendering failed: \(reason)"
        }
    }
}
