/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：把 DashboardDocument 按所选字号画成 684×1216 画布，内容超出一页时自动
 * 分页；页脚右侧显示 `当前页 / 总页数`。输出灰度像素、PNG 或预抖动 1bpp。
 * 排版自上而下，清单与卡片按条目断页，长正文按可见行断页。
 *
 * English: Paint a DashboardDocument at the selected type scale onto the 684x1216
 * canvas and paginate automatically when it overflows; the footer shows
 * `page / total`. Output gray pixels, a PNG or a pre-dithered 1bpp frame. Layout
 * runs top to bottom; lists and cards break between entries and long body text
 * breaks at visible lines.
 *
 * 冻结：只用 CoreGraphics/CoreText，不 import AppKit，保持 iOS 可复用；
 * 不改变文档文字，不联网。
 * Frozen: CoreGraphics and CoreText only, never AppKit, so iOS can reuse it;
 * it never edits the document's text and never touches the network.
 */

import CoreGraphics
import CoreText
import Foundation
import ImageIO

public struct DashboardRenderer {
    /// 朝向只影响画布宽高与由它推出来的分页；页脚始终沿底部长边。
    /// `now` 与 `calendar` 是时钟看板的取数来源：渲染时刻的系统本地时间，
    /// 定时任务每次运行重渲染，时钟自然走字；测试可注入固定日期。
    /// `weather` 是本次取到的天气快照；为 nil 时回落到看板 JSON 里存的上一次值。
    /// The orientation only changes the canvas size and the pagination derived from it;
    /// the footer always runs along the bottom long edge. `now` and `calendar` feed the clock
    /// board: the local clock at render time, which a scheduled run refreshes each time, and
    /// a fixed date can be injected for tests. `weather` is the snapshot fetched for this run;
    /// when it is nil the values stored in the dashboard JSON take over.
    public init(
        orientation: CanvasOrientation = .portrait,
        now: Date = Date(),
        calendar: Calendar = .current,
        weather: DashboardWeather? = nil,
        clockFontURL: URL? = nil
    ) {
        self.orientation = orientation
        self.now = now
        self.calendar = calendar
        self.weather = weather
        self.clockFontURL = clockFontURL
        self.clockBaseFont = clockFontURL.flatMap(Self.loadClockFont)
    }

    /// 从 TTF 建一个基字重字体；读不到或不是有效字体时返回 nil，调用方回落到系统字体。
    /// Build a base-weight font from a TTF; nil when the file cannot be read or is not a font,
    /// so the caller falls back to the system font.
    private static func loadClockFont(_ url: URL) -> CTFont? {
        guard let data = try? Data(contentsOf: url),
              let provider = CGDataProvider(data: data as CFData),
              let graphics = CGFont(provider) else { return nil }
        return CTFontCreateWithGraphicsFont(graphics, 12, nil, nil)
    }

    /// 按字号档位排版后的总页数，至少 1。
    /// 横版时钟看板是定稿单页，不参与分页。
    /// Total pages at the chosen type scale, at least 1. The landscape clock board is a
    /// fixed single page and never paginates.
    public func pageCount(
        _ document: DashboardDocument,
        fontSize: DashboardFontSize? = nil
    ) -> Int {
        if orientation == .landscape, isClockBoard(document) { return 1 }
        return paginate(document, metrics: metrics(for: document, fontSize: fontSize)).count
    }

    /// 指定页的灰度像素，长度 684×1216。/ Gray pixels of one page, 684x1216 bytes.
    public func renderGray(
        _ document: DashboardDocument,
        fontSize: DashboardFontSize? = nil,
        page: Int = 0
    ) throws -> [UInt8] {
        let context = try makeContext()
        paint(document, fontSize: fontSize, page: page, context: context)
        guard let data = context.data else {
            throw DashboardError.rendering("无法读取画布 / cannot read canvas")
        }
        let pixels = data.bindMemory(to: UInt8.self, capacity: canvasWidth * canvasHeight)
        return Array(UnsafeBufferPointer(start: pixels, count: canvasWidth * canvasHeight))
    }

    /// 指定页的 8 位灰度 PNG。/ 8-bit grayscale PNG of one page.
    public func renderPNG(
        _ document: DashboardDocument,
        fontSize: DashboardFontSize? = nil,
        page: Int = 0
    ) throws -> Data {
        let context = try makeContext()
        paint(document, fontSize: fontSize, page: page, context: context)
        guard let image = context.makeImage() else {
            throw DashboardError.rendering("渲染失败 / cannot render canvas")
        }
        return try ImagePreparer().encodePNG(image)
    }

    /// 指定页的 CGImage，供 App 实时预览；`monochrome` 时输出 1bpp 直传的黑白像素。
    /// Canvas CGImage of one page for in-app preview; `monochrome` returns the exact 1bpp direct-frame pixels.
    public func renderImage(
        _ document: DashboardDocument,
        fontSize: DashboardFontSize? = nil,
        page: Int = 0,
        monochrome: Bool = false
    ) throws -> CGImage {
        if monochrome {
            let bits = try renderBitmap(document, fontSize: fontSize, page: page)
            return try unpackImage(bits)
        }
        let context = try makeContext()
        paint(document, fontSize: fontSize, page: page, context: context)
        guard let image = context.makeImage() else {
            throw DashboardError.rendering("渲染失败 / cannot render canvas")
        }
        return image
    }

    /// 指定页的预抖动 1bpp 直传帧。/ Pre-dithered 1bpp direct frame of one page.
    public func renderBitmap(
        _ document: DashboardDocument,
        fontSize: DashboardFontSize? = nil,
        page: Int = 0
    ) throws -> Data {
        OneBitDither.pack(
            gray: try renderGray(document, fontSize: fontSize, page: page),
            width: canvasWidth,
            height: canvasHeight
        )
    }

    /* ---- 画布常量 / Canvas constants ---- */

    /// 该渲染器的画布朝向；默认竖版 684×1216，传 .landscape 得 1216×684。
    /// Canvas orientation of this renderer; portrait 684x1216 by default, 1216x684 with .landscape.
    public let orientation: CanvasOrientation
    /// 时钟看板的取数时刻 / the instant the clock board reads.
    private let now: Date
    /// 时钟看板的日历与周首日 / the clock board's calendar and its first weekday.
    private let calendar: Calendar
    /// 本次取到的天气快照；nil 表示用看板里存的旧值。
    /// The weather snapshot of this run; nil means the values stored in the board are used.
    private let weather: DashboardWeather?
    /// 设备端时钟的字体文件；nil 时用系统字体。两侧同一份 TTF 才画得出同一套字形。
    /// Font file for the device-side clock; nil falls back to the system font. Both sides need
    /// the same TTF to produce the same glyphs.
    private let clockFontURL: URL?
    /// 从字体文件建好的基字重字体，按文件只读一次。
    /// The base font built from the file; the file is read once.
    private let clockBaseFont: CTFont?
    var canvasWidth: Int { orientation.width }
    var canvasHeight: Int { orientation.height }
    private var margin: CGFloat { 44 }
    private var topMargin: CGFloat { 40 }
    private var contentWidth: CGFloat { CGFloat(canvasWidth) - margin * 2 }
    private var footerLineTop: CGFloat { CGFloat(canvasHeight) - 46 }
    private var contentBottom: CGFloat { footerLineTop - 12 }

    /// 当前档位的字号与间距 / sizes and gaps for one scale.
    struct Metrics {
        let scale: CGFloat

        func size(_ base: CGFloat) -> CGFloat { base * scale }
        func gap(_ base: CGFloat) -> CGFloat { base * scale }
    }

    private func metrics(for document: DashboardDocument, fontSize: DashboardFontSize?) -> Metrics {
        Metrics(scale: (fontSize ?? document.fontSize).scale)
    }

    /* ---- 画布 / Canvas ---- */

    private func makeContext() throws -> CGContext {
        guard let context = CGContext(
            data: nil,
            width: canvasWidth,
            height: canvasHeight,
            bitsPerComponent: 8,
            bytesPerRow: canvasWidth,
            space: CGColorSpaceCreateDeviceGray(),
            bitmapInfo: CGImageAlphaInfo.none.rawValue
        ) else {
            throw DashboardError.rendering("无法创建画布 / cannot create canvas context")
        }
        context.setFillColor(gray: 1, alpha: 1)
        context.fill(CGRect(x: 0, y: 0, width: canvasWidth, height: canvasHeight))
        return context
    }

    /// 把 1bpp 直传帧展开成黑白 CGImage，预览与设备显示一致。
    /// Expand a 1bpp direct frame into a black-and-white CGImage matching the device.
    private func unpackImage(_ bits: Data) throws -> CGImage {
        let context = try makeContext()
        guard let data = context.data else {
            throw DashboardError.rendering("无法读取画布 / cannot read canvas")
        }
        let pixels = data.bindMemory(to: UInt8.self, capacity: canvasWidth * canvasHeight)
        bits.withUnsafeBytes { raw in
            guard let base = raw.baseAddress?.assumingMemoryBound(to: UInt8.self) else { return }
            for y in 0..<canvasHeight {
                let row = y * CanvasProtocol.bitmapStride
                for x in 0..<canvasWidth {
                    let white = base[row + (x >> 3)] & UInt8(0x80 >> (x & 7)) != 0
                    pixels[y * canvasWidth + x] = white ? 255 : 0
                }
            }
        }
        guard let image = context.makeImage() else {
            throw DashboardError.rendering("渲染失败 / cannot render canvas")
        }
        return image
    }

    /* ---- 分页 / Pagination ---- */

    /// 一块可以独立断页的绘制单元 / one drawable unit that can start a new page.
    private enum Segment {
        case header(title: String, subtitle: String?, updated: String?)
        case section(String)
        case text(String)
        case listItem(DashboardDocument.Item)
        case card(DashboardDocument.Item)
        /// 时钟卡：`HH:MM` 与日期行 / clock card: `HH:MM` and the date line.
        case clock(time: String, date: String)
        /// 月历卡：月份标题与按周分组的格子 / calendar card: the month title and week rows.
        case calendar(title: String, weeks: [[DashboardClockBoard.Day]])
        /// 名言卡：引文与作者 / quote card: the line and its author.
        case quote(text: String, author: String?)
        case spacer(CGFloat)
    }

    /// 流里的一个单元；`section` 用于断页后重复区块小标题。
    /// One flow entry; `section` repeats the block heading after a page break.
    private struct FlowItem {
        let segment: Segment
        let section: String?
    }

    private typealias Placed = (segment: Segment, top: CGFloat)

    /// 统一入口：排版、绘制当前页与页脚。/ Single entry: layout, paint one page and the footer.
    private func paint(
        _ document: DashboardDocument,
        fontSize: DashboardFontSize?,
        page: Int,
        context: CGContext
    ) {
        let metrics = metrics(for: document, fontSize: fontSize)

        // 横版时钟看板走定稿两栏单页，没有页眉页脚，也不分页。
        // The landscape clock board takes the finished two-column single page: no header, no footer.
        if orientation == .landscape, isClockBoard(document) {
            drawLandscapeClockBoard(document, context: context)
            quantize(context)
            return
        }

        let pages = paginate(document, metrics: metrics)
        let index = min(max(page, 0), pages.count - 1)

        context.saveGState()
        context.clip(to: CGRect(
            x: 0,
            y: CGFloat(canvasHeight) - contentBottom,
            width: CGFloat(canvasWidth),
            height: contentBottom
        ))
        for placed in pages[index] {
            draw(placed.segment, top: placed.top, metrics: metrics, context: context)
        }
        context.restoreGState()

        drawFooter(document, page: index, pageCount: pages.count, context: context)
        quantize(context)
    }

    /// 把文档拆成页；页眉只在第一页带副标题与更新时间。
    /// Split the document into pages; only the first page carries subtitle and updated label.
    private func paginate(_ document: DashboardDocument, metrics: Metrics) -> [[Placed]] {
        var pages: [[Placed]] = []
        var placed: [Placed] = []
        var top: CGFloat = 0
        var pageIndex = 0

        func beginPage() {
            let first = pageIndex == 0
            let header = Segment.header(
                title: document.title,
                subtitle: first ? document.subtitle : nil,
                updated: first ? document.updated : nil
            )
            placed = []
            top = topMargin
            placed.append((header, top))
            top += height(header, metrics: metrics)
        }

        func endPage() {
            pages.append(placed)
            pageIndex += 1
        }

        beginPage()
        for item in flow(document, metrics: metrics) {
            let itemHeight = height(item.segment, metrics: metrics)

            // 块尾间距不单独开页，也不占新页的第一行。
            // Block tails never open a page and never sit at the very top of a fresh one.
            if case .spacer(_) = item.segment {
                if placed.count > 1, top + itemHeight <= contentBottom {
                    placed.append((item.segment, top))
                    top += itemHeight
                }
                continue
            }

            if top + itemHeight > contentBottom && placed.count > 1 {
                endPage()
                beginPage()
                if let section = item.section, !section.isEmpty {
                    let heading = Segment.section(section)
                    let headingHeight = height(heading, metrics: metrics)
                    if top + headingHeight + itemHeight <= contentBottom {
                        placed.append((heading, top))
                        top += headingHeight
                    }
                }
            }

            placed.append((item.segment, top))
            top += itemHeight
        }
        endPage()
        return pages
    }

    /// 文档到绘制单元的顺序流。/ Ordered flow of drawable units for the document.
    private func flow(_ document: DashboardDocument, metrics: Metrics) -> [FlowItem] {
        var items: [FlowItem] = []
        let bodyFont = font(size: metrics.size(21))
        let bodySpacing = metrics.gap(5)
        // 正文片段要能放在“页眉 + 区块小标题”之下；页眉取最高的首页版本，断页后小标题会重复。
        // Body chunks must fit below a header and the section heading; the header uses the tallest
        // first-page version because the heading repeats after a page break.
        let headerReserve = headerHeight(
            title: document.title,
            subtitle: document.subtitle,
            updated: document.updated,
            metrics: metrics
        )

        for block in document.blocks {
            let heading = block.heading?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let section = heading.isEmpty ? nil : heading
            if !heading.isEmpty {
                items.append(FlowItem(segment: .section(heading), section: nil))
            }

            switch block.type.lowercased() {
            case DashboardDocument.Kind.list.rawValue:
                for item in block.items {
                    items.append(FlowItem(segment: .listItem(item), section: section))
                }
            case DashboardDocument.Kind.cards.rawValue, "card":
                for item in block.items {
                    items.append(FlowItem(segment: .card(item), section: section))
                }
            case DashboardDocument.Kind.clock.rawValue:
                items.append(FlowItem(
                    segment: .clock(
                        time: DashboardClockBoard.clockText(now: now, calendar: calendar),
                        date: DashboardClockBoard.dateLine(now: now, calendar: calendar)
                    ),
                    section: section
                ))
            case DashboardDocument.Kind.calendar.rawValue:
                items.append(FlowItem(
                    segment: .calendar(
                        title: DashboardClockBoard.monthTitle(now: now, calendar: calendar),
                        weeks: DashboardClockBoard.weeks(now: now, calendar: calendar)
                    ),
                    section: section
                ))
            case DashboardDocument.Kind.quote.rawValue:
                items.append(FlowItem(segment: quoteSegment(block), section: section))
            default:
                if let body = block.body, !body.isEmpty {
                    // 同一区块的小标题会在断页后重复，所以正文片段的可用高度还要扣掉它。
                    // The block heading repeats after a break, so the chunk height must reserve it too.
                    let sectionReserve = section == nil ? 0 : sectionHeight(heading, metrics: metrics)
                    let maxTextHeight = max(
                        contentBottom - topMargin - headerReserve - sectionReserve - metrics.gap(6),
                        metrics.size(21)
                    )
                    // 长正文按可见行切成单页内放得下的块。/ Split long body text at visible lines.
                    for chunk in splitText(
                        body,
                        font: bodyFont,
                        lineSpacing: bodySpacing,
                        width: contentWidth,
                        maxHeight: maxTextHeight
                    ) {
                        items.append(FlowItem(segment: .text(chunk), section: section))
                    }
                }
            }
            items.append(FlowItem(segment: .spacer(tailGap(for: block)), section: nil))
        }
        return items
    }

    /// 把一段文字切成每块最多 `maxHeight` 高的片段。/ Split text into chunks no taller than `maxHeight`.
    private func splitText(
        _ text: String,
        font: CTFont,
        lineSpacing: CGFloat,
        width: CGFloat,
        maxHeight: CGFloat
    ) -> [String] {
        guard !text.isEmpty, maxHeight > 0 else { return text.isEmpty ? [] : [text] }
        var remaining = text
        var chunks: [String] = []
        while !remaining.isEmpty {
            let framesetter = CTFramesetterCreateWithAttributedString(
                attributed(remaining, font: font, color: gray(0), lineSpacing: lineSpacing)
            )
            let path = CGPath(
                rect: CGRect(x: 0, y: 0, width: width, height: maxHeight),
                transform: nil
            )
            let frame = CTFramesetterCreateFrame(
                framesetter,
                CFRange(location: 0, length: 0),
                path,
                nil
            )
            var count = CTFrameGetVisibleStringRange(frame).length
            if count <= 0 {
                // 至少前进一个字符，避免死循环。/ Always advance one character.
                count = 1
            }
            let end = utf16Index(in: remaining, offset: count)
            chunks.append(String(remaining[..<end]))
            remaining = String(remaining[end...])
        }
        return chunks
    }

    /// 把 CTFrame 返回的 UTF-16 长度换成安全的下标，必要时向前退到字符边界。
    /// Turn the UTF-16 length from CTFrame into a safe index, backing up to a character boundary.
    private func utf16Index(in text: String, offset: Int) -> String.Index {
        let utf16 = text.utf16
        var remaining = min(max(offset, 1), utf16.count)
        while remaining > 0 {
            let candidate = utf16.index(utf16.startIndex, offsetBy: remaining)
            if let index = String.Index(candidate, within: text) {
                return index
            }
            remaining -= 1
        }
        // 退化到一个完整字符，保证每次切分都前进。/ Degrade to one whole character so each split advances.
        return text.index(after: text.startIndex)
    }

    /* ---- 测量 / Measurement ---- */

    private func height(_ segment: Segment, metrics: Metrics) -> CGFloat {
        switch segment {
        case let .header(title, subtitle, updated):
            return headerHeight(title: title, subtitle: subtitle, updated: updated, metrics: metrics)
        case let .section(heading):
            return sectionHeight(heading, metrics: metrics)
        case let .text(body):
            return measureParagraph(
                body,
                font: font(size: metrics.size(21)),
                lineSpacing: metrics.gap(5),
                width: contentWidth
            )
        case let .listItem(item):
            let layout = listRowLayout(item, metrics: metrics)
            return layout.rowHeight + metrics.gap(5) + metrics.gap(10)
        case let .card(item):
            return cardLayout(item, metrics: metrics).height + metrics.gap(14)
        case let .clock(time, _):
            return clockHeight(time, metrics: metrics)
        case let .calendar(_, weeks):
            return calendarHeight(weeks, metrics: metrics)
        case let .quote(text, author):
            return quoteHeight(text, author: author, metrics: metrics)
        case let .spacer(base):
            return metrics.gap(base)
        }
    }

    private func headerHeight(
        title: String,
        subtitle: String?,
        updated: String?,
        metrics: Metrics
    ) -> CGFloat {
        var height: CGFloat = 0
        if !title.isEmpty {
            height += measureParagraph(
                title,
                font: font(size: metrics.size(44), bold: true),
                lineSpacing: 0,
                width: contentWidth
            )
        }
        if let subtitle, !subtitle.isEmpty {
            height += metrics.gap(8) + measureParagraph(
                subtitle,
                font: font(size: metrics.size(22)),
                lineSpacing: 0,
                width: contentWidth
            )
        }
        if let updated, !updated.isEmpty {
            height += metrics.gap(6) + lineHeight(font(size: metrics.size(17)))
        }
        return height + metrics.gap(18) + metrics.gap(3) + metrics.gap(24)
    }

    private func sectionHeight(_ heading: String, metrics: Metrics) -> CGFloat {
        let bar = metrics.gap(12)
        let text = lineHeight(font(size: metrics.size(24), bold: true))
        return max(text, bar) + metrics.gap(12)
    }

    private struct ListRowLayout {
        let box: CGFloat
        let boxGap: CGFloat
        let textLeft: CGFloat
        let textWidth: CGFloat
        let detail: String?
        let rowHeight: CGFloat
    }

    private func listRowLayout(_ item: DashboardDocument.Item, metrics: Metrics) -> ListRowLayout {
        let box = metrics.gap(24)
        let boxGap = metrics.gap(14)
        let detail = (item.detail ?? item.status).flatMap { $0.isEmpty ? nil : $0 }
        let detailFont = font(size: metrics.size(17))
        let detailWidth = detail.map {
            min(measureLine($0, font: detailFont), contentWidth * 0.45) + metrics.gap(16)
        } ?? 0
        let textLeft = margin + box + boxGap
        let textWidth = max(metrics.gap(120), contentWidth - box - boxGap - detailWidth)
        let textHeight = measureParagraph(
            item.text,
            font: font(size: metrics.size(21)),
            lineSpacing: metrics.gap(3),
            width: textWidth
        )
        return ListRowLayout(
            box: box,
            boxGap: boxGap,
            textLeft: textLeft,
            textWidth: textWidth,
            detail: detail,
            rowHeight: max(textHeight, box)
        )
    }

    private struct CardLayout {
        let padding: CGFloat
        let radius: CGFloat
        let titleWidth: CGFloat
        let titleHeight: CGFloat
        let detail: String?
        let detailHeight: CGFloat
        let sideGap: CGFloat
        let height: CGFloat
    }

    private func cardLayout(_ item: DashboardDocument.Item, metrics: Metrics) -> CardLayout {
        let padding = metrics.gap(18)
        let radius = metrics.gap(10)
        let status = (item.status ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let statusWidth = status.isEmpty
            ? 0
            : min(measureLine(status, font: font(size: metrics.size(17), bold: true)),
                  contentWidth * 0.4) + metrics.gap(16)
        let titleWidth = max(metrics.gap(120), contentWidth - padding * 2 - statusWidth)
        let titleHeight = measureParagraph(
            item.text,
            font: font(size: metrics.size(26), bold: true),
            lineSpacing: metrics.gap(2),
            width: titleWidth
        )
        let detail = item.detail?.trimmingCharacters(in: .whitespacesAndNewlines)
        let detailHeight: CGFloat
        if let detail, !detail.isEmpty {
            detailHeight = measureParagraph(
                detail,
                font: font(size: metrics.size(20)),
                lineSpacing: metrics.gap(3),
                width: contentWidth - padding * 2
            )
        } else {
            detailHeight = 0
        }
        let contentHeight = titleHeight + (detailHeight > 0 ? metrics.gap(8) + detailHeight : 0)
        return CardLayout(
            padding: padding,
            radius: radius,
            titleWidth: titleWidth,
            titleHeight: titleHeight,
            detail: detail,
            detailHeight: detailHeight,
            sideGap: metrics.gap(8),
            height: max(metrics.gap(72), contentHeight + padding * 2)
        )
    }

    /* ---- 绘制单元 / Drawable units ---- */

    private func draw(_ segment: Segment, top: CGFloat, metrics: Metrics, context: CGContext) {
        switch segment {
        case let .header(title, subtitle, updated):
            drawHeader(title: title, subtitle: subtitle, updated: updated,
                       top: top, metrics: metrics, context: context)
        case let .section(heading):
            drawSection(heading, top: top, metrics: metrics, context: context)
        case let .text(body):
            _ = drawParagraph(
                body,
                font: font(size: metrics.size(21)),
                color: gray(0.12),
                lineSpacing: metrics.gap(5),
                left: margin,
                width: contentWidth,
                top: top,
                context: context
            )
        case let .listItem(item):
            drawListItem(item, top: top, metrics: metrics, context: context)
        case let .card(item):
            drawCard(item, top: top, metrics: metrics, context: context)
        case let .clock(time, date):
            drawClockCard(time: time, date: date, top: top, metrics: metrics, context: context)
        case let .calendar(title, weeks):
            drawCalendarCard(title: title, weeks: weeks, top: top, metrics: metrics, context: context)
        case let .quote(text, author):
            drawQuoteCard(text: text, author: author, top: top, metrics: metrics, context: context)
        case .spacer:
            break
        }
    }

    private func drawHeader(
        title: String,
        subtitle: String?,
        updated: String?,
        top: CGFloat,
        metrics: Metrics,
        context: CGContext
    ) {
        var y = top
        if !title.isEmpty {
            y += drawParagraph(
                title,
                font: font(size: metrics.size(44), bold: true),
                color: gray(0),
                lineSpacing: 0,
                left: margin,
                width: contentWidth,
                top: y,
                context: context
            )
        }
        if let subtitle, !subtitle.isEmpty {
            y += metrics.gap(8)
            y += drawParagraph(
                subtitle,
                font: font(size: metrics.size(22)),
                color: gray(0.30),
                lineSpacing: 0,
                left: margin,
                width: contentWidth,
                top: y,
                context: context
            )
        }
        if let updated, !updated.isEmpty {
            y += metrics.gap(6)
            y += drawLineText(
                updated,
                font: font(size: metrics.size(17)),
                color: gray(0.45),
                alignment: .right,
                left: margin,
                width: contentWidth,
                top: y,
                context: context
            )
        }
        y += metrics.gap(18)
        drawLine(
            left: margin,
            width: contentWidth,
            top: y,
            thickness: metrics.gap(3),
            color: gray(0),
            context: context
        )
    }

    private func drawSection(
        _ heading: String,
        top: CGFloat,
        metrics: Metrics,
        context: CGContext
    ) {
        let bar = metrics.gap(12)
        drawRect(
            left: margin,
            top: top + metrics.gap(4),
            width: bar,
            height: bar,
            color: gray(0),
            context: context
        )
        _ = drawLineText(
            heading,
            font: font(size: metrics.size(24), bold: true),
            color: gray(0),
            alignment: .left,
            left: margin + bar + metrics.gap(10),
            width: contentWidth - bar - metrics.gap(10),
            top: top,
            context: context
        )
    }

    private func drawListItem(
        _ item: DashboardDocument.Item,
        top: CGFloat,
        metrics: Metrics,
        context: CGContext
    ) {
        let layout = listRowLayout(item, metrics: metrics)
        _ = drawParagraph(
            item.text,
            font: font(size: metrics.size(21)),
            color: gray(item.done ? 0.48 : 0.10),
            lineSpacing: metrics.gap(3),
            left: layout.textLeft,
            width: layout.textWidth,
            top: top,
            context: context
        )
        drawCheckbox(
            done: item.done,
            left: margin,
            top: top + (layout.rowHeight - layout.box) / 2,
            side: layout.box,
            metrics: metrics,
            context: context
        )
        if let detail = layout.detail {
            let detailFont = font(size: metrics.size(17))
            drawLineText(
                detail,
                font: detailFont,
                color: gray(0.42),
                alignment: .right,
                left: margin,
                width: contentWidth,
                top: top + (layout.rowHeight - lineHeight(detailFont)) / 2,
                context: context
            )
        }
        drawLine(
            left: margin,
            width: contentWidth,
            top: top + layout.rowHeight + metrics.gap(5),
            thickness: max(1, metrics.gap(1)),
            color: gray(0.76),
            context: context
        )
    }

    private func drawCard(
        _ item: DashboardDocument.Item,
        top: CGFloat,
        metrics: Metrics,
        context: CGContext
    ) {
        let layout = cardLayout(item, metrics: metrics)
        let status = (item.status ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let titleFont = font(size: metrics.size(26), bold: true)
        let detailFont = font(size: metrics.size(20))
        let statusFont = font(size: metrics.size(17), bold: true)

        fillRoundedRect(
            left: margin,
            top: top,
            width: contentWidth,
            height: layout.height,
            radius: layout.radius,
            fill: gray(1),
            stroke: gray(0),
            lineWidth: max(1, metrics.gap(2)),
            context: context
        )
        _ = drawParagraph(
            item.text,
            font: titleFont,
            color: gray(0.05),
            lineSpacing: metrics.gap(2),
            left: margin + layout.padding,
            width: layout.titleWidth,
            top: top + layout.padding,
            context: context
        )
        if let detail = layout.detail, !detail.isEmpty {
            _ = drawParagraph(
                detail,
                font: detailFont,
                color: gray(0.36),
                lineSpacing: metrics.gap(3),
                left: margin + layout.padding,
                width: contentWidth - layout.padding * 2,
                top: top + layout.padding + layout.titleHeight + layout.sideGap,
                context: context
            )
        }
        if !status.isEmpty {
            _ = drawLineText(
                status,
                font: statusFont,
                color: gray(0.05),
                alignment: .right,
                left: margin + layout.padding,
                width: contentWidth - layout.padding * 2,
                top: top + layout.padding + metrics.gap(2),
                context: context
            )
        }
    }

    /* ---- 时钟看板 / Clock board ---- */

    /// 时钟、月历、名言三张卡的排版常量；只在这里定义一次。
    /// Layout constants for the clock, calendar and quote cards; defined once here.
    private enum ClockBoard {
        /// 卡片内边距与圆角、描边 / padding, corner radius and border width of a card.
        static let cardPadding: CGFloat = 9
        static let radius: CGFloat = 10
        static let borderWidth: CGFloat = 2
        /// 三张卡的块尾间距，比普通区块小。/ Tail gap after these cards, tighter than an ordinary block.
        static let blockGap: CGFloat = 8
        /// 时钟数字的放大上限、缩到的下限与页面高度占比。
        /// 实际字号取「撑满内宽」与「不超过页面高度份额」里较小的一个：竖版能撑到接近两侧，
        /// 横版不会把一页撑爆。
        /// Upper bound, lower bound and page-height share of the clock digits. The size used is
        /// the smaller of what fills the inner width and what the height share allows, so
        /// portrait can reach both edges while landscape never overflows a page.
        static let clockMaximumSize: CGFloat = 200
        static let clockMinimumSize: CGFloat = 30
        static let clockHeightShare: CGFloat = 0.17
        /// 时钟数字与日期行之间 / between the clock digits and the date line.
        static let clockGap: CGFloat = 2
        static let dateSize: CGFloat = 15
        /// 月历的月份标题、周首行、日号与行高 / the calendar's month title, week header, day number and row height.
        static let calendarTitleSize: CGFloat = 16
        static let calendarWeekSize: CGFloat = 11
        static let calendarDaySize: CGFloat = 15
        static let calendarCellHeight: CGFloat = 18
        static let calendarGap: CGFloat = 3
        /// 名言正文、行距与作者 / the quote text, its line spacing and the author.
        static let quoteSize: CGFloat = 17
        static let quoteLineSpacing: CGFloat = 4
        static let quoteAuthorSize: CGFloat = 13
    }

    /// 三张卡共用的圆角边框 / the rounded border shared by the three cards.
    private func drawClockCardFrame(
        top: CGFloat,
        height: CGFloat,
        metrics: Metrics,
        context: CGContext
    ) {
        fillRoundedRect(
            left: margin,
            top: top,
            width: contentWidth,
            height: height,
            radius: metrics.gap(ClockBoard.radius),
            fill: gray(1),
            stroke: gray(0),
            lineWidth: max(1, metrics.gap(ClockBoard.borderWidth)),
            context: context
        )
    }

    /// 时钟数字缩到内宽放得下、且不超过页面高度份额为止。
    /// Shrink the clock digits until they fit the inner width and the page-height share.
    private func clockTextSize(_ time: String, metrics: Metrics) -> CGFloat {
        let inner = contentWidth - metrics.gap(ClockBoard.cardPadding) * 2
        let minimum = metrics.size(ClockBoard.clockMinimumSize)
        let heightCap = (contentBottom - topMargin) * ClockBoard.clockHeightShare
        var size = metrics.size(ClockBoard.clockMaximumSize)
        while size > minimum {
            let font = clockFont(size: size)
            if measureLine(time, font: font) <= inner, lineHeight(font) <= heightCap {
                return size
            }
            size -= 2
        }
        return minimum
    }

    /// 时钟数字用等宽数字，分钟一变整行也不左右跳。
    /// Clock digits use tabular figures, so a new minute does not shift the line sideways.
    private func clockFont(size: CGFloat) -> CTFont {
        let base = font(size: size, bold: true)
        let features: [[String: Any]] = [[
            kCTFontFeatureTypeIdentifierKey as String: 6,
            kCTFontFeatureSelectorIdentifierKey as String: 0,
        ]]
        let descriptor = CTFontDescriptorCreateWithAttributes([
            kCTFontFeatureSettingsAttribute as String: features,
        ] as CFDictionary)
        return CTFontCreateCopyWithAttributes(base, size, nil, descriptor)
    }

    private func clockHeight(_ time: String, metrics: Metrics) -> CGFloat {
        let padding = metrics.gap(ClockBoard.cardPadding)
        return padding * 2
            + lineHeight(clockFont(size: clockTextSize(time, metrics: metrics)))
            + metrics.gap(ClockBoard.clockGap)
            + lineHeight(font(size: metrics.size(ClockBoard.dateSize)))
    }

    /// 月历格高至少放得下一个日号 / a calendar row is at least as tall as one day number.
    private func calendarCellHeight(metrics: Metrics) -> CGFloat {
        max(
            metrics.gap(ClockBoard.calendarCellHeight),
            lineHeight(font(size: metrics.size(ClockBoard.calendarDaySize)))
        )
    }

    private func calendarHeight(_ weeks: [[DashboardClockBoard.Day]], metrics: Metrics) -> CGFloat {
        let padding = metrics.gap(ClockBoard.cardPadding)
        let title = lineHeight(font(size: metrics.size(ClockBoard.calendarTitleSize), bold: true))
        let week = lineHeight(font(size: metrics.size(ClockBoard.calendarWeekSize)))
        return padding * 2
            + title
            + metrics.gap(ClockBoard.calendarGap)
            + week
            + CGFloat(weeks.count) * calendarCellHeight(metrics: metrics)
    }

    private func quoteHeight(_ text: String, author: String?, metrics: Metrics) -> CGFloat {
        let padding = metrics.gap(ClockBoard.cardPadding)
        let inner = contentWidth - padding * 2
        var height = padding * 2 + measureParagraph(
            text,
            font: font(size: metrics.size(ClockBoard.quoteSize)),
            lineSpacing: metrics.gap(ClockBoard.quoteLineSpacing),
            width: inner
        )
        if let author, !author.isEmpty {
            height += metrics.gap(ClockBoard.calendarGap)
                + lineHeight(font(size: metrics.size(ClockBoard.quoteAuthorSize)))
        }
        return height
    }

    /// 名言卡的取数：JSON 写了引文就用它，否则按渲染日期从内置库取；作者同理。
    /// Quote-card data: an explicit line in the JSON wins, otherwise the built-in library picks
    /// by date; the author follows the same rule.
    private func quoteSegment(_ block: DashboardDocument.Block) -> Segment {
        let text = block.body?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let author = block.author?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard text.isEmpty else {
            return .quote(text: text, author: author.isEmpty ? nil : author)
        }
        let picked = DashboardQuotes.quote(for: now, calendar: calendar)
        return .quote(text: picked.text, author: author.isEmpty ? picked.author : author)
    }

    /// 三张时钟卡后面的间距比普通区块小，省下一屏的高度。
    /// The three clock cards sit closer together than ordinary blocks, saving vertical room.
    private func tailGap(for block: DashboardDocument.Block) -> CGFloat {
        switch block.type.lowercased() {
        case DashboardDocument.Kind.clock.rawValue,
             DashboardDocument.Kind.calendar.rawValue,
             DashboardDocument.Kind.quote.rawValue:
            return ClockBoard.blockGap
        default:
            return 26
        }
    }

    private func drawClockCard(
        time: String,
        date: String,
        top: CGFloat,
        metrics: Metrics,
        context: CGContext
    ) {
        let padding = metrics.gap(ClockBoard.cardPadding)
        drawClockCardFrame(
            top: top,
            height: clockHeight(time, metrics: metrics),
            metrics: metrics,
            context: context
        )
        let inner = contentWidth - padding * 2
        let timeHeight = drawLineText(
            time,
            font: clockFont(size: clockTextSize(time, metrics: metrics)),
            color: gray(0),
            alignment: .center,
            left: margin + padding,
            width: inner,
            top: top + padding,
            context: context
        )
        _ = drawLineText(
            date,
            font: font(size: metrics.size(ClockBoard.dateSize)),
            color: gray(0.38),
            alignment: .center,
            left: margin + padding,
            width: inner,
            top: top + padding + timeHeight + metrics.gap(ClockBoard.clockGap),
            context: context
        )
    }

    private func drawCalendarCard(
        title: String,
        weeks: [[DashboardClockBoard.Day]],
        top: CGFloat,
        metrics: Metrics,
        context: CGContext
    ) {
        let padding = metrics.gap(ClockBoard.cardPadding)
        drawClockCardFrame(
            top: top,
            height: calendarHeight(weeks, metrics: metrics),
            metrics: metrics,
            context: context
        )
        let innerLeft = margin + padding
        let inner = contentWidth - padding * 2
        let titleFont = font(size: metrics.size(ClockBoard.calendarTitleSize), bold: true)
        let weekFont = font(size: metrics.size(ClockBoard.calendarWeekSize))
        let dayFont = font(size: metrics.size(ClockBoard.calendarDaySize))
        var y = top + padding
        y += drawLineText(
            title,
            font: titleFont,
            color: gray(0),
            alignment: .left,
            left: innerLeft,
            width: inner,
            top: y,
            context: context
        )
        y += metrics.gap(ClockBoard.calendarGap)
        let cellWidth = inner / 7
        let cellHeight = calendarCellHeight(metrics: metrics)
        for (column, label) in DashboardClockBoard.weekdays.enumerated() {
            _ = drawLineText(
                label,
                font: weekFont,
                color: gray(0.45),
                alignment: .center,
                left: innerLeft + CGFloat(column) * cellWidth,
                width: cellWidth,
                top: y,
                context: context
            )
        }
        y += lineHeight(weekFont)
        let dayHeight = lineHeight(dayFont)
        for row in weeks {
            for (column, day) in row.enumerated() where !day.label.isEmpty {
                let left = innerLeft + CGFloat(column) * cellWidth
                let dayTop = y + (cellHeight - dayHeight) / 2
                if day.isToday {
                    // 今日反白方框：黑底白字，和纸面反色一致。
                    // Today is an inverted box: white on black, matching paper inversion.
                    let side = min(cellWidth, cellHeight) - metrics.gap(4)
                    drawRect(
                        left: left + (cellWidth - side) / 2,
                        top: y + (cellHeight - side) / 2,
                        width: side,
                        height: side,
                        color: gray(0),
                        context: context
                    )
                }
                _ = drawLineText(
                    day.label,
                    font: dayFont,
                    color: day.isToday ? gray(1) : gray(0.15),
                    alignment: .center,
                    left: left,
                    width: cellWidth,
                    top: dayTop,
                    context: context
                )
            }
            y += cellHeight
        }
    }

    private func drawQuoteCard(
        text: String,
        author: String?,
        top: CGFloat,
        metrics: Metrics,
        context: CGContext
    ) {
        let padding = metrics.gap(ClockBoard.cardPadding)
        drawClockCardFrame(
            top: top,
            height: quoteHeight(text, author: author, metrics: metrics),
            metrics: metrics,
            context: context
        )
        let inner = contentWidth - padding * 2
        let textHeight = drawParagraph(
            text,
            font: font(size: metrics.size(ClockBoard.quoteSize)),
            color: gray(0.10),
            lineSpacing: metrics.gap(ClockBoard.quoteLineSpacing),
            left: margin + padding,
            width: inner,
            top: top + padding,
            context: context
        )
        if let author, !author.isEmpty {
            _ = drawLineText(
                "—— \(author)",
                font: font(size: metrics.size(ClockBoard.quoteAuthorSize)),
                color: gray(0.42),
                alignment: .right,
                left: margin + padding,
                width: inner,
                top: top + padding + textHeight + metrics.gap(ClockBoard.calendarGap),
                context: context
            )
        }
    }

    /// 页脚固定在画布底部，不参与内容缩放。/ The footer is fixed at the bottom and never scales with content.
    private func drawFooter(
        _ document: DashboardDocument,
        page: Int,
        pageCount: Int,
        context: CGContext
    ) {
        let footerMetrics = Metrics(scale: 1)
        drawLine(
            left: margin,
            width: contentWidth,
            top: footerLineTop,
            thickness: 1,
            color: gray(0.70),
            context: context
        )
        let textTop = footerLineTop + footerMetrics.gap(10)
        if let footer = document.footer, !footer.isEmpty {
            drawLineText(
                footer,
                font: font(size: footerMetrics.size(15)),
                color: gray(0.45),
                alignment: .left,
                left: margin,
                width: contentWidth * 0.72,
                top: textTop,
                context: context
            )
        }
        // 多页时右侧显示 `当前页 / 总页数`；单页保持原文案。
        // Multi-page adds `page / total`; a single page keeps the original label.
        let label = pageCount > 1 ? "小纸 Pico · \(page + 1) / \(pageCount)" : "小纸 Pico"
        drawLineText(
            label,
            font: font(size: footerMetrics.size(15)),
            color: gray(0.45),
            alignment: .right,
            left: margin,
            width: contentWidth,
            top: textTop,
            context: context
        )
    }

    /* ---- 绘制原语 / Drawing primitives ---- */

    private func font(size: CGFloat, bold: Bool = false) -> CTFont {
        let type: CTFontUIFontType = bold ? .emphasizedSystem : .system
        if let font = CTFontCreateUIFontForLanguage(type, size, "zh-Hans" as CFString) {
            return font
        }
        return CTFontCreateWithName("Helvetica" as CFString, size, nil)
    }

    private func attributed(
        _ text: String,
        font: CTFont,
        color: CGColor,
        alignment: CTTextAlignment = .left,
        lineSpacing: CGFloat = 0
    ) -> NSAttributedString {
        var alignment = alignment
        var spacing = lineSpacing
        return withUnsafePointer(to: &alignment) { alignmentPointer in
            withUnsafePointer(to: &spacing) { spacingPointer in
                let settings = [
                    CTParagraphStyleSetting(
                        spec: .alignment,
                        valueSize: MemoryLayout<CTTextAlignment>.size,
                        value: alignmentPointer
                    ),
                    CTParagraphStyleSetting(
                        spec: .lineSpacingAdjustment,
                        valueSize: MemoryLayout<CGFloat>.size,
                        value: spacingPointer
                    ),
                ]
                let style = CTParagraphStyleCreate(settings, settings.count)
                return NSAttributedString(string: text, attributes: [
                    NSAttributedString.Key(kCTFontAttributeName as String): font,
                    NSAttributedString.Key(kCTForegroundColorAttributeName as String): color,
                    NSAttributedString.Key(kCTParagraphStyleAttributeName as String): style,
                ])
            }
        }
    }

    private func lineHeight(_ font: CTFont) -> CGFloat {
        ceil(CTFontGetAscent(font) + CTFontGetDescent(font) + CTFontGetLeading(font))
    }

    private func measureLine(_ text: String, font: CTFont) -> CGFloat {
        let line = CTLineCreateWithAttributedString(
            attributed(text, font: font, color: gray(0))
        )
        return ceil(CGFloat(CTLineGetTypographicBounds(line, nil, nil, nil)))
    }

    private func measureParagraph(
        _ text: String,
        font: CTFont,
        lineSpacing: CGFloat,
        width: CGFloat
    ) -> CGFloat {
        guard !text.isEmpty else { return 0 }
        let framesetter = CTFramesetterCreateWithAttributedString(
            attributed(text, font: font, color: gray(0), lineSpacing: lineSpacing)
        )
        var fit = CFRange()
        let measured = CTFramesetterSuggestFrameSizeWithConstraints(
            framesetter,
            CFRange(location: 0, length: 0),
            nil,
            CGSize(width: width, height: CGFloat.greatestFiniteMagnitude),
            &fit
        )
        return ceil(measured.height)
    }

    @discardableResult
    private func drawParagraph(
        _ text: String,
        font: CTFont,
        color: CGColor,
        lineSpacing: CGFloat,
        left: CGFloat,
        width: CGFloat,
        top: CGFloat,
        context: CGContext?
    ) -> CGFloat {
        guard !text.isEmpty else { return 0 }
        let framesetter = CTFramesetterCreateWithAttributedString(
            attributed(text, font: font, color: color, lineSpacing: lineSpacing)
        )
        var fit = CFRange()
        let measured = CTFramesetterSuggestFrameSizeWithConstraints(
            framesetter,
            CFRange(location: 0, length: 0),
            nil,
            CGSize(width: width, height: CGFloat.greatestFiniteMagnitude),
            &fit
        )
        let height = ceil(measured.height)
        guard height > 0 else { return 0 }

        if let context {
            let rect = CGRect(
                x: left,
                y: CGFloat(canvasHeight) - top - height,
                width: width,
                height: height
            )
            let path = CGPath(rect: rect, transform: nil)
            let frame = CTFramesetterCreateFrame(
                framesetter,
                CFRange(location: 0, length: 0),
                path,
                nil
            )
            context.saveGState()
            context.textMatrix = .identity
            CTFrameDraw(frame, context)
            context.restoreGState()
        }
        return height
    }

    @discardableResult
    private func drawLineText(
        _ text: String,
        font: CTFont,
        color: CGColor,
        alignment: CTTextAlignment,
        left: CGFloat,
        width: CGFloat,
        top: CGFloat,
        context: CGContext?
    ) -> CGFloat {
        guard !text.isEmpty else { return 0 }
        let line = CTLineCreateWithAttributedString(
            attributed(text, font: font, color: color, alignment: alignment)
        )
        let natural = CGFloat(CTLineGetTypographicBounds(line, nil, nil, nil))
        let drawLine: CTLine
        if natural > width {
            let ellipsis = CTLineCreateWithAttributedString(
                attributed("…", font: font, color: color)
            )
            drawLine = CTLineCreateTruncatedLine(line, Double(width), .end, ellipsis) ?? line
        } else {
            drawLine = line
        }

        if let context {
            let used = min(natural, width)
            let x: CGFloat
            switch alignment {
            case .right: x = left + width - used
            case .center: x = left + (width - used) / 2
            default: x = left
            }
            context.saveGState()
            context.textPosition = CGPoint(
                x: x,
                y: CGFloat(canvasHeight) - top - CTFontGetAscent(font)
            )
            CTLineDraw(drawLine, context)
            context.restoreGState()
        }
        return lineHeight(font)
    }

    private func drawLine(
        left: CGFloat,
        width: CGFloat,
        top: CGFloat,
        thickness: CGFloat,
        color: CGColor,
        context: CGContext?
    ) {
        guard let context else { return }
        let y = CGFloat(canvasHeight) - top
        context.saveGState()
        context.setStrokeColor(color)
        context.setLineWidth(thickness)
        context.move(to: CGPoint(x: left, y: y))
        context.addLine(to: CGPoint(x: left + width, y: y))
        context.strokePath()
        context.restoreGState()
    }

    private func drawRect(
        left: CGFloat,
        top: CGFloat,
        width: CGFloat,
        height: CGFloat,
        color: CGColor,
        context: CGContext?
    ) {
        guard let context else { return }
        context.saveGState()
        context.setFillColor(color)
        context.fill(CGRect(
            x: left,
            y: CGFloat(canvasHeight) - top - height,
            width: width,
            height: height
        ))
        context.restoreGState()
    }

    /// 用自上而下的矩形铺一块纯色；坐标与正文排版一致。/ Flood a top-down rectangle with one color, using the layout's coordinates.
    private func fillRect(
        left: CGFloat,
        top: CGFloat,
        width: CGFloat,
        height: CGFloat,
        color: CGColor,
        context: CGContext
    ) {
        context.saveGState()
        context.setFillColor(color)
        context.fill(CGRect(
            x: left,
            y: CGFloat(canvasHeight) - top - height,
            width: width,
            height: height
        ))
        context.restoreGState()
    }

    private func fillRoundedRect(
        left: CGFloat,
        top: CGFloat,
        width: CGFloat,
        height: CGFloat,
        radius: CGFloat,
        fill: CGColor,
        stroke: CGColor,
        lineWidth: CGFloat,
        context: CGContext
    ) {
        let rect = CGRect(
            x: left,
            y: CGFloat(canvasHeight) - top - height,
            width: width,
            height: height
        )
        let path = CGPath(
            roundedRect: rect,
            cornerWidth: radius,
            cornerHeight: radius,
            transform: nil
        )
        context.saveGState()
        context.addPath(path)
        context.setFillColor(fill)
        context.fillPath()
        context.addPath(path)
        context.setStrokeColor(stroke)
        context.setLineWidth(lineWidth)
        context.strokePath()
        context.restoreGState()
    }

    private func drawCheckbox(
        done: Bool,
        left: CGFloat,
        top: CGFloat,
        side: CGFloat,
        metrics: Metrics,
        context: CGContext?
    ) {
        guard let context else { return }
        let box = CGRect(
            x: left,
            y: CGFloat(canvasHeight) - top - side,
            width: side,
            height: side
        )
        context.saveGState()
        if done {
            context.setFillColor(gray(0))
            context.fill(box)
            context.setStrokeColor(gray(1))
            context.setLineWidth(max(1.5, metrics.gap(2.4)))
            context.setLineCap(.round)
            context.setLineJoin(.round)
            context.move(to: CGPoint(x: box.minX + side * 0.22, y: box.midY))
            context.addLine(to: CGPoint(x: box.minX + side * 0.42, y: box.minY + side * 0.22))
            context.addLine(to: CGPoint(x: box.maxX - side * 0.20, y: box.maxY - side * 0.20))
            context.strokePath()
        } else {
            context.setStrokeColor(gray(0))
            context.setLineWidth(max(1, metrics.gap(1.8)))
            context.stroke(box)
        }
        context.restoreGState()
    }

    /* ---- 横版时钟看板 / Landscape clock board ---- */

    /// 横版时钟看板的定稿常量：边距 44、左栏宽 530、右栏从 618 到右边界 44。
    /// 这些数值只在这里定义一次，最小字号常量是 20。
    /// Finished constants of the landscape clock board: margin 44, left column 530 wide, the
    /// right column running from 618 to the 44 margin. They are defined once here, and 20 is
    /// the minimum-size constant.
    private enum ClockBoardLandscape {
        /// 画布边距 / canvas margin.
        static let margin: CGFloat = 44
        /// 左栏宽度（从 44 起）/ left column width, starting at 44.
        static let leftWidth: CGFloat = 530
        /// 右栏左边界；右边界固定为 margin。/ right column's left edge; its right edge is the margin.
        static let rightLeft: CGFloat = 618
        /// 时间 206、日期 31 / time 206, date 31.
        static let timeSize: CGFloat = 206
        static let dateSize: CGFloat = 31
        /// 天气：图标 84、温度 84、天气 30、区间 24、地名 24。
        /// Weather: icon box 84, temperature 84, summary 30, range 24, place 24.
        static let iconBox: CGFloat = 84
        static let temperatureSize: CGFloat = 84
        static let weatherSize: CGFloat = 30
        static let rangeSize: CGFloat = 24
        static let placeSize: CGFloat = 24
        /// 名言 40、作者 20 / quote 40, author 20.
        static let quoteSize: CGFloat = 40
        static let authorSize: CGFloat = 20
        /// 任务：小标题 20、正文 31、框 26、到期 20。
        /// Tasks: heading 20, body 31, checkbox 26, due 20.
        static let taskHeadingSize: CGFloat = 20
        static let taskSize: CGFloat = 31
        static let taskBox: CGFloat = 26
        static let dueSize: CGFloat = 20
        /// 任何字号都不低于它 / no size ever goes below this.
        static let minimumSize: CGFloat = 20
        /// 列内间距 / gaps inside a column.
        static let quoteLineSpacing: CGFloat = 10
        static let quoteAuthorGap: CGFloat = 12
        static let weatherRowGap: CGFloat = 18
        static let weatherStackGap: CGFloat = 6
        static let taskRowGap: CGFloat = 10
        static let ruleGap: CGFloat = 14
        static let headingGap: CGFloat = 12
        /// 任务行右侧留给到期标签的宽度 / width reserved for a task's due label.
        static let dueWidth: CGFloat = 118
    }

    /// 文档里有 clock 区块时，横版才走定稿两栏。
    /// Only a document with a clock block takes the finished two-column landscape page.
    private func isClockBoard(_ document: DashboardDocument) -> Bool {
        document.blocks.contains { $0.type.lowercased() == DashboardDocument.Kind.clock.rawValue }
    }

    /// 天气取数：本次快照优先，其次区块里存的上一次值，都没有就画「—」。
    /// Weather data: this run's snapshot wins, then the values stored in the block, else「—」.
    private func clockBoardWeather(_ document: DashboardDocument) -> DashboardWeather {
        if let weather { return weather }
        guard let block = document.weatherBlock else {
            return DashboardWeather(place: WeatherCity.defaultCity.name)
        }
        return DashboardWeather(block: block, fallbackPlace: WeatherCity.defaultCity.name)
    }

    /// 右栏名言：JSON 写了就用它，否则按渲染日期从内置库取（与分页路径同一规则）。
    /// The right column's quote: an explicit line in the JSON wins, otherwise the built-in
    /// library picks by render date, the same rule as the paginated path.
    private func clockBoardQuote(_ document: DashboardDocument) -> (text: String, author: String?) {
        let block = document.blocks.first {
            $0.type.lowercased() == DashboardDocument.Kind.quote.rawValue
        } ?? DashboardDocument.Block(type: DashboardDocument.Kind.quote.rawValue)
        guard case let .quote(text, author) = quoteSegment(block) else { return ("", nil) }
        return (text, author)
    }

    /// 今日任务取第一条清单区块，筛选交给 DashboardTodayPlan。
    /// Today's tasks come from the first checklist block; DashboardTodayPlan does the filtering.
    private func clockBoardTaskPlan(_ document: DashboardDocument) -> DashboardTodayPlan {
        let block = document.blocks.first {
            $0.type.lowercased() == DashboardDocument.Kind.list.rawValue
        }
        return DashboardTodayPlan.make(from: block?.items ?? [], now: now, calendar: calendar)
    }

    /// 输出前量化到 16 级：round(v / 17) * 17。像素因此都是 17 的整数倍，
    /// 设备端 4bpp 抖动退化为「取最近一级」，不再重新分配误差。
    /// Quantize to 16 levels before output: round(v / 17) * 17. Every pixel is then a multiple
    /// of 17, so the device's 4bpp dithering collapses to "take the nearest level".
    private func quantize(_ context: CGContext) {
        guard let data = context.data else { return }
        let pixels = data.bindMemory(to: UInt8.self, capacity: canvasWidth * canvasHeight)
        for index in 0..<(canvasWidth * canvasHeight) {
            let level = min((Int(pixels[index]) + 8) / 17, 15)
            pixels[index] = UInt8(level * 17)
        }
    }

    /// 右栏宽度：618 到右边界 44 / the right column, from 618 to the 44 margin.
    private var clockBoardRightWidth: CGFloat {
        CGFloat(canvasWidth) - ClockBoardLandscape.rightLeft - ClockBoardLandscape.margin
    }

    /// 右栏任务行高：框与正文取高的那个 / a task row is as tall as the taller of box and text.
    private func clockBoardTaskRowHeight() -> CGFloat {
        max(ClockBoardLandscape.taskBox, lineHeight(font(size: ClockBoardLandscape.taskSize)))
    }

    /// 左栏天气那一段的高度：图标、温度与右侧三行文字中最高的一项。
    /// Height of the weather segment: the tallest of the icon, the temperature and the three text lines.
    private func clockBoardWeatherHeight(temperatureSize: CGFloat) -> CGFloat {
        let space = ClockBoardLandscape.self
        let stack = lineHeight(font(size: space.weatherSize))
            + space.weatherStackGap + lineHeight(font(size: space.rangeSize))
            + space.weatherStackGap + lineHeight(font(size: space.placeSize))
        return max(space.iconBox, max(lineHeight(clockFont(size: temperatureSize)), stack))
    }

    /// 右栏上段：引文折行加作者行 / the right column's top segment: wrapped quote plus author.
    private func clockBoardQuoteHeight(_ quote: (text: String, author: String?), size: CGFloat) -> CGFloat {
        let space = ClockBoardLandscape.self
        var height = measureParagraph(
            quote.text,
            font: font(size: size),
            lineSpacing: space.quoteLineSpacing,
            width: clockBoardRightWidth
        )
        if let author = quote.author, !author.isEmpty {
            height += space.quoteAuthorGap + lineHeight(font(size: space.authorSize))
        }
        return height
    }

    /// 右栏下段：细线、小标题、任务行与溢出行 / the right column's bottom segment.
    private func clockBoardTasksHeight(_ plan: DashboardTodayPlan) -> CGFloat {
        let space = ClockBoardLandscape.self
        var height = 1
            + space.ruleGap
            + lineHeight(font(size: space.taskHeadingSize, bold: true))
            + space.headingGap
        if plan.shown.isEmpty {
            height += lineHeight(font(size: space.taskHeadingSize))
        } else {
            height += CGFloat(plan.shown.count) * (clockBoardTaskRowHeight() + space.taskRowGap)
        }
        if plan.remaining > 0 {
            height += lineHeight(font(size: space.taskHeadingSize)) + space.headingGap
        }
        return height
    }

    /// 定稿字号：时间先收到左栏宽度，再与名言、温度一起收到可用高度；下限 20。
    /// Finished sizes: the time first fits the left column's width, then the time, quote and
    /// temperature shrink to the available height; 20 is the floor.
    private func clockBoardSizes(
        time: String,
        quote: (text: String, author: String?),
        plan: DashboardTodayPlan
    ) -> (time: CGFloat, quote: CGFloat, temperature: CGFloat) {
        let space = ClockBoardLandscape.self
        let available = CGFloat(canvasHeight) - space.margin * 2
        var timeSize = space.timeSize
        var quoteSize = space.quoteSize
        var temperatureSize = space.temperatureSize

        // 时间行按真正落笔的字体收宽度：注入了 TTF 时，用系统字体的量法会算出装不下的字号。
        // The time line is measured with the font actually drawn: with an injected TTF the system
        // font's widths would pick a size that cannot fit.
        while timeSize > space.minimumSize,
              measureLine(time, font: clockBoardDisplayFont(size: timeSize)) > space.leftWidth {
            timeSize -= 2
        }

        for _ in 0..<400 {
            let left = lineHeight(clockBoardDisplayFont(size: timeSize))
                + lineHeight(font(size: space.dateSize))
                + clockBoardWeatherHeight(temperatureSize: temperatureSize)
            let right = clockBoardQuoteHeight(quote, size: quoteSize) + clockBoardTasksHeight(plan)
            if left <= available, right <= available { break }
            if left > available, timeSize > space.minimumSize {
                timeSize = max(space.minimumSize, timeSize - 4)
                continue
            }
            if left > available, temperatureSize > space.minimumSize {
                temperatureSize = max(space.minimumSize, temperatureSize - 4)
                continue
            }
            if right > available, quoteSize > space.minimumSize {
                quoteSize = max(space.minimumSize, quoteSize - 4)
                continue
            }
            break
        }
        return (timeSize, quoteSize, temperatureSize)
    }

    /// 定稿时钟面的字重；设备端用同一轴值，两侧字形才一致。
    /// Weight of the finished clock face; the device uses the same axis value so both sides agree.
    private static let clockBoardWeight = 700
    /// 可变字体的 `wght` 轴标签 / the `wght` axis tag of a variable font.
    private static let wghtTag = 0x77676874

    /// 时钟面用的字体：注入了 TTF 就用它的 wght=700，否则用系统粗体。
    /// 排版量仍取系统字体的行高，定稿几何因此不因换字体而移动，只有绘制换字面。
    /// The clock face's font: the injected TTF at wght=700, or the system bold font without one.
    /// Layout metrics stay on the system font so the settled geometry never moves; only drawing
    /// switches faces.
    private func clockBoardDisplayFont(size: CGFloat) -> CTFont {
        guard let base = clockBaseFont else { return clockFont(size: size) }
        let variation = [NSNumber(value: Self.wghtTag): NSNumber(value: Self.clockBoardWeight)]
        let descriptor = CTFontDescriptorCreateWithAttributes(
            [kCTFontVariationAttribute as String: variation] as CFDictionary
        )
        return CTFontCreateCopyWithAttributes(base, size, nil, descriptor)
    }

    /// 定稿两栏里时间行与日期行占的矩形及其字号；`--device-clock` 用它生成字段。
    /// 设备按同一矩形与字号绘制，两侧字形才落在同一位置。
    /// The rectangle and sizes the finished two-column layout gives the time and date lines;
    /// `--device-clock` writes the fields from it. The device paints the same rectangle and
    /// sizes, so both sides land on the same pixels. Nil outside the landscape clock board.
    public func deviceClock(
        _ document: DashboardDocument,
        fontName: String? = nil
    ) -> DashboardDeviceClock? {
        guard orientation == .landscape, isClockBoard(document) else { return nil }
        let space = ClockBoardLandscape.self
        let time = DashboardClockBoard.clockText(now: now, calendar: calendar)
        let quote = clockBoardQuote(document)
        let plan = clockBoardTaskPlan(document)
        let sizes = clockBoardSizes(time: time, quote: quote, plan: plan)
        let timed = clockBoardDisplayFont(size: sizes.time)
        let dateHeight = lineHeight(clockBoardDisplayFont(size: space.dateSize))
        let leftTops = spaceAround([
            lineHeight(timed),
            dateHeight,
            clockBoardWeatherHeight(temperatureSize: sizes.temperature),
        ])
        let top = leftTops[0].rounded(.down)
        let bottom = (leftTops[1] + dateHeight).rounded(.up)
        let gap = leftTops[1] - leftTops[0] - lineHeight(timed)
        return DashboardDeviceClock(
            rect: DashboardDeviceClock.Rect(
                x: Int(space.margin),
                y: Int(top),
                width: Int(space.leftWidth),
                height: max(Int(bottom - top), 1)
            ),
            timePx: max(Int(sizes.time.rounded()), 8),
            datePx: max(Int(space.dateSize.rounded()), 8),
            dateGap: max(Int(gap.rounded()), 0),
            font: fontName
        )
    }

    /// space-around：每段上下各半份空隙，段与段之间一整份。
    /// space-around: half a gap above and below each segment, a full gap between them.
    private func spaceAround(_ heights: [CGFloat]) -> [CGFloat] {
        let available = CGFloat(canvasHeight) - ClockBoardLandscape.margin * 2
        let total = heights.reduce(0, +)
        let gap = max((available - total) / CGFloat(max(heights.count, 1)), 0)
        var tops: [CGFloat] = []
        var y = ClockBoardLandscape.margin + gap / 2
        for height in heights {
            tops.append(y)
            y += height + gap
        }
        return tops
    }

    /// 定稿两栏：左栏时间 / 日期 / 天气三段，右栏名言 / 今日任务两段，都不画页眉页脚。
    /// The finished two columns: time / date / weather on the left, quote / today's tasks on the
    /// right, with no header and no footer.
    private func drawLandscapeClockBoard(_ document: DashboardDocument, context: CGContext) {
        let space = ClockBoardLandscape.self
        let weather = clockBoardWeather(document)
        let quote = clockBoardQuote(document)
        let plan = clockBoardTaskPlan(document)
        let time = DashboardClockBoard.clockText(now: now, calendar: calendar)
        let date = DashboardClockBoard.dateLine(now: now, calendar: calendar)
        let sizes = clockBoardSizes(time: time, quote: quote, plan: plan)
        let timeFont = clockBoardDisplayFont(size: sizes.time)

        let leftTops = spaceAround([
            lineHeight(timeFont),
            lineHeight(clockBoardDisplayFont(size: space.dateSize)),
            clockBoardWeatherHeight(temperatureSize: sizes.temperature),
        ])
        // 有设备端时钟时，矩形整块留白：时间和日期由设备自己画，其余排版与定稿一致。
        // With a device clock the rectangle is left blank: the device paints the time and date
        // itself, and the rest of the layout stays the finished one.
        if let clock = document.deviceClock {
            fillRect(
                left: CGFloat(clock.rect.x),
                top: CGFloat(clock.rect.y),
                width: CGFloat(clock.rect.width),
                height: CGFloat(clock.rect.height),
                color: gray(1),
                context: context
            )
        } else {
            _ = drawLineText(
                time,
                font: clockBoardDisplayFont(size: sizes.time),
                color: gray(0),
                alignment: .left,
                left: space.margin,
                width: space.leftWidth,
                top: leftTops[0],
                context: context
            )
            _ = drawLineText(
                date,
                font: clockBoardDisplayFont(size: space.dateSize),
                color: gray(0.38),
                alignment: .left,
                left: space.margin,
                width: space.leftWidth,
                top: leftTops[1],
                context: context
            )
        }
        drawClockBoardWeather(weather, temperatureSize: sizes.temperature, top: leftTops[2], context: context)

        let rightTops = spaceAround([
            clockBoardQuoteHeight(quote, size: sizes.quote),
            clockBoardTasksHeight(plan),
        ])
        drawClockBoardQuote(quote, size: sizes.quote, top: rightTops[0], context: context)
        drawClockBoardTasks(plan, top: rightTops[1], context: context)
    }

    /// 天气段：图标、大字温度，右侧自上而下天气 / 区间 / 地名。
    /// The weather segment: icon, large temperature, then summary / range / place on its right.
    private func drawClockBoardWeather(
        _ weather: DashboardWeather,
        temperatureSize: CGFloat,
        top: CGFloat,
        context: CGContext
    ) {
        let space = ClockBoardLandscape.self
        let rowHeight = clockBoardWeatherHeight(temperatureSize: temperatureSize)
        drawWeatherIcon(
            weather.symbol,
            left: space.margin,
            top: top + (rowHeight - space.iconBox) / 2,
            side: space.iconBox,
            context: context
        )

        let temperatureFont = clockFont(size: temperatureSize)
        let temperatureText = weather.temperatureText
        let temperatureWidth = measureLine(temperatureText, font: temperatureFont)
        let temperatureLeft = space.margin + space.iconBox + space.weatherRowGap
        _ = drawLineText(
            temperatureText,
            font: temperatureFont,
            color: gray(0),
            alignment: .left,
            left: temperatureLeft,
            width: space.margin + space.leftWidth - temperatureLeft,
            top: top + (rowHeight - lineHeight(temperatureFont)) / 2,
            context: context
        )

        let stackLeft = min(
            temperatureLeft + temperatureWidth + space.weatherRowGap,
            space.margin + space.leftWidth - 120
        )
        let stackWidth = max(space.margin + space.leftWidth - stackLeft, 90)
        let stackHeight = lineHeight(font(size: space.weatherSize))
            + space.weatherStackGap + lineHeight(font(size: space.rangeSize))
            + space.weatherStackGap + lineHeight(font(size: space.placeSize))
        var y = top + (rowHeight - stackHeight) / 2
        y += drawLineText(
            weather.summary,
            font: font(size: space.weatherSize, bold: true),
            color: gray(0.08),
            alignment: .left,
            left: stackLeft,
            width: stackWidth,
            top: y,
            context: context
        )
        y += space.weatherStackGap
        y += drawLineText(
            weather.rangeText,
            font: font(size: space.rangeSize),
            color: gray(0.32),
            alignment: .left,
            left: stackLeft,
            width: stackWidth,
            top: y,
            context: context
        )
        y += space.weatherStackGap
        _ = drawLineText(
            weather.place,
            font: font(size: space.placeSize),
            color: gray(0.48),
            alignment: .left,
            left: stackLeft,
            width: stackWidth,
            top: y,
            context: context
        )
    }

    /// 名言段：引文折行，作者右对齐 / the quote segment: a wrapped line, right-aligned author.
    private func drawClockBoardQuote(
        _ quote: (text: String, author: String?),
        size: CGFloat,
        top: CGFloat,
        context: CGContext
    ) {
        let space = ClockBoardLandscape.self
        let height = drawParagraph(
            quote.text,
            font: font(size: size),
            color: gray(0.08),
            lineSpacing: space.quoteLineSpacing,
            left: space.rightLeft,
            width: clockBoardRightWidth,
            top: top,
            context: context
        )
        if let author = quote.author, !author.isEmpty {
            _ = drawLineText(
                "—— \(author)",
                font: font(size: space.authorSize),
                color: gray(0.40),
                alignment: .right,
                left: space.rightLeft,
                width: clockBoardRightWidth,
                top: top + height + space.quoteAuthorGap,
                context: context
            )
        }
    }

    /// 任务段：细线、`今日 · N 项`、最多三条到期任务，超出只报数字。
    /// The task segment: a hairline, `今日 · N 项`, at most three due tasks and a count for the rest.
    private func drawClockBoardTasks(
        _ plan: DashboardTodayPlan,
        top: CGFloat,
        context: CGContext
    ) {
        let space = ClockBoardLandscape.self
        drawLine(
            left: space.rightLeft,
            width: clockBoardRightWidth,
            top: top,
            thickness: 1,
            color: gray(0.72),
            context: context
        )

        var y = top + space.ruleGap
        y += drawLineText(
            plan.heading,
            font: font(size: space.taskHeadingSize, bold: true),
            color: gray(0.30),
            alignment: .left,
            left: space.rightLeft,
            width: clockBoardRightWidth,
            top: y,
            context: context
        )
        y += space.headingGap

        let rowHeight = clockBoardTaskRowHeight()
        let taskFont = font(size: space.taskSize)
        let taskLeft = space.rightLeft + space.taskBox + 14
        let taskWidth = clockBoardRightWidth - space.taskBox - 14 - space.dueWidth
        let dueFont = font(size: space.dueSize)

        if plan.shown.isEmpty {
            _ = drawLineText(
                "今天没有到期的事",
                font: font(size: space.taskHeadingSize),
                color: gray(0.45),
                alignment: .left,
                left: space.rightLeft,
                width: clockBoardRightWidth,
                top: y,
                context: context
            )
            y += lineHeight(font(size: space.taskHeadingSize))
        } else {
            for row in plan.shown {
                drawCheckbox(
                    done: row.done,
                    left: space.rightLeft,
                    top: y + (rowHeight - space.taskBox) / 2,
                    side: space.taskBox,
                    metrics: Metrics(scale: 1),
                    context: context
                )
                _ = drawLineText(
                    row.text,
                    font: taskFont,
                    color: gray(0.08),
                    alignment: .left,
                    left: taskLeft,
                    width: taskWidth,
                    top: y + (rowHeight - lineHeight(taskFont)) / 2,
                    context: context
                )
                if let due = row.dueLabel {
                    _ = drawLineText(
                        due,
                        font: dueFont,
                        color: gray(0.42),
                        alignment: .right,
                        left: space.rightLeft,
                        width: clockBoardRightWidth,
                        top: y + (rowHeight - lineHeight(dueFont)) / 2,
                        context: context
                    )
                }
                y += rowHeight + space.taskRowGap
            }
        }

        if plan.remaining > 0 {
            _ = drawLineText(
                plan.overflowText,
                font: font(size: space.taskHeadingSize),
                color: gray(0.45),
                alignment: .right,
                left: space.rightLeft,
                width: clockBoardRightWidth,
                top: y,
                context: context
            )
        }
    }

    /* ---- 天气图标 / Weather icons ---- */

    /// 矢量天气图标：灰阶画布上比 emoji 可靠；没有天气码时只画一道横线。
    /// Vector weather icons are more reliable than emoji on a grayscale canvas; without a
    /// weather code it draws a single dash.
    private func drawWeatherIcon(
        _ symbol: WeatherSymbol?,
        left: CGFloat,
        top: CGFloat,
        side: CGFloat,
        context: CGContext
    ) {
        let box = CGRect(
            x: left,
            y: CGFloat(canvasHeight) - top - side,
            width: side,
            height: side
        )
        context.saveGState()
        context.setFillColor(gray(0))
        context.setStrokeColor(gray(0))

        switch symbol {
        case .clear:
            drawSun(center: CGPoint(x: box.midX, y: box.midY), radius: side * 0.24, rays: true, context: context)
        case .partlyCloudy:
            drawSun(
                center: CGPoint(x: box.minX + side * 0.36, y: box.maxY - side * 0.66),
                radius: side * 0.15,
                rays: true,
                context: context
            )
            drawCloud(in: CGRect(
                x: box.minX + side * 0.06,
                y: box.minY + side * 0.02,
                width: side * 0.88,
                height: side * 0.62
            ), context: context)
        case .cloudy:
            drawCloud(in: CGRect(
                x: box.minX,
                y: box.minY + side * 0.10,
                width: side,
                height: side * 0.72
            ), context: context)
        case .fog:
            drawFog(in: box, context: context)
        case .rain:
            drawCloud(in: CGRect(
                x: box.minX,
                y: box.minY + side * 0.26,
                width: side,
                height: side * 0.60
            ), context: context)
            drawPrecipitation(in: box, snow: false, context: context)
        case .snow:
            drawCloud(in: CGRect(
                x: box.minX,
                y: box.minY + side * 0.26,
                width: side,
                height: side * 0.60
            ), context: context)
            drawPrecipitation(in: box, snow: true, context: context)
        case .thunder:
            drawCloud(in: CGRect(
                x: box.minX,
                y: box.minY + side * 0.26,
                width: side,
                height: side * 0.60
            ), context: context)
            drawBolt(in: box, context: context)
        case .none:
            context.setLineWidth(max(3, side * 0.06))
            context.setLineCap(.round)
            context.move(to: CGPoint(x: box.minX + side * 0.16, y: box.midY))
            context.addLine(to: CGPoint(x: box.maxX - side * 0.16, y: box.midY))
            context.strokePath()
        }

        context.restoreGState()
    }

    /// 太阳：圆盘加八道射线 / the sun: a disc plus eight rays.
    private func drawSun(center: CGPoint, radius: CGFloat, rays: Bool, context: CGContext) {
        context.fillEllipse(in: CGRect(
            x: center.x - radius,
            y: center.y - radius,
            width: radius * 2,
            height: radius * 2
        ))
        guard rays else { return }
        context.setLineWidth(max(2, radius * 0.36))
        context.setLineCap(.round)
        for step in 0..<8 {
            let angle = CGFloat(step) * .pi / 4
            let inner = radius * 1.45
            let outer = radius * 2.0
            context.move(to: CGPoint(
                x: center.x + cos(angle) * inner,
                y: center.y + sin(angle) * inner
            ))
            context.addLine(to: CGPoint(
                x: center.x + cos(angle) * outer,
                y: center.y + sin(angle) * outer
            ))
        }
        context.strokePath()
    }

    /// 云：两团圆压一条平底，墨水屏上够用的剪影。
    /// A cloud: two discs over a flat base, a silhouette that reads well on e-ink.
    private func drawCloud(in rect: CGRect, context: CGContext) {
        let height = rect.height
        let base = CGRect(
            x: rect.minX + rect.width * 0.04,
            y: rect.minY,
            width: rect.width * 0.92,
            height: height * 0.42
        )
        context.fill(base)
        let small = height * 0.62
        let large = height * 0.86
        context.fillEllipse(in: CGRect(
            x: base.minX + rect.width * 0.02,
            y: base.midY - small * 0.42,
            width: small,
            height: small
        ))
        context.fillEllipse(in: CGRect(
            x: base.minX + rect.width * 0.26,
            y: base.maxY - large,
            width: large,
            height: large
        ))
        context.fillEllipse(in: CGRect(
            x: base.minX + rect.width * 0.60,
            y: base.midY - small * 0.58,
            width: small * 1.1,
            height: small * 1.1
        ))
    }

    /// 雨或雪：云下三道斜线或三个点 / rain or snow: three slanted strokes or three dots under the cloud.
    private func drawPrecipitation(in box: CGRect, snow: Bool, context: CGContext) {
        let side = box.width
        let top = box.minY + side * 0.24
        let step = side * 0.26
        for index in 0..<3 {
            let x = box.minX + side * 0.26 + CGFloat(index) * step
            if snow {
                let dot = side * 0.07
                context.fillEllipse(in: CGRect(x: x - dot / 2, y: top - dot / 2, width: dot, height: dot))
            } else {
                context.setLineWidth(max(2, side * 0.05))
                context.setLineCap(.round)
                context.move(to: CGPoint(x: x, y: top + side * 0.05))
                context.addLine(to: CGPoint(x: x - side * 0.04, y: top - side * 0.05))
                context.strokePath()
            }
        }
    }

    /// 雷电：云下一道折线箭头 / thunder: a zig-zag bolt under the cloud.
    private func drawBolt(in box: CGRect, context: CGContext) {
        let side = box.width
        let x = box.midX
        let top = box.minY + side * 0.24
        let points = [
            CGPoint(x: x + side * 0.06, y: top),
            CGPoint(x: x - side * 0.07, y: top - side * 0.13),
            CGPoint(x: x + side * 0.01, y: top - side * 0.13),
            CGPoint(x: x - side * 0.05, y: top - side * 0.26),
            CGPoint(x: x + side * 0.08, y: top - side * 0.10),
            CGPoint(x: x, y: top - side * 0.10),
        ]
        context.addLines(between: points)
        context.closePath()
        context.fillPath()
    }

    /// 雾：三条横线 / fog: three horizontal bars.
    private func drawFog(in box: CGRect, context: CGContext) {
        let side = box.width
        context.setLineWidth(max(3, side * 0.06))
        context.setLineCap(.round)
        for index in 0..<3 {
            let y = box.midY + side * 0.18 - CGFloat(index) * side * 0.19
            context.move(to: CGPoint(x: box.minX + side * 0.14, y: y))
            context.addLine(to: CGPoint(x: box.maxX - side * 0.14, y: y))
        }
        context.strokePath()
    }

    private func gray(_ value: CGFloat) -> CGColor {
        CGColor(gray: value, alpha: 1)
    }
}

/* ---- 时钟看板的取数 / Clock-board derivation ---- */

/// 时钟看板的取数：`HH:MM`、日期行、月份标题与当月网格。只读注入的日期与日历，
/// 不碰系统状态，渲染与测试共用。
/// Clock-board derivation: `HH:MM`, the date line, the month title and the current-month
/// grid. It reads only the injected date and calendar, never system state, and the renderer
/// and the tests share it.
enum DashboardClockBoard {
    /// 月历里的一格；空白格 `label` 为空串。/ One calendar cell; a blank cell has an empty `label`.
    struct Day: Equatable, Sendable {
        /// 日号，空白格为空 / the day number, empty for a blank cell.
        let label: String
        /// 是否今日 / whether the cell is today.
        let isToday: Bool
    }

    /// 周首行的列序，周一起首 / the week header, starting on Monday.
    static let weekdays = ["一", "二", "三", "四", "五", "六", "日"]

    /// 星期名，下标 0 是周日 / weekday names; index 0 is Sunday.
    private static let weekdayNames = ["日", "一", "二", "三", "四", "五", "六"]

    /// 24 小时制 `HH:MM` / 24-hour `HH:MM`.
    static func clockText(now: Date, calendar: Calendar) -> String {
        let parts = calendar.dateComponents([.hour, .minute], from: now)
        return String(format: "%02d:%02d", parts.hour ?? 0, parts.minute ?? 0)
    }

    /// 日期行，例如「2026 年 12 月 8 日 · 周二」。
    /// The date line, for example「2026 年 12 月 8 日 · 周二」.
    static func dateLine(now: Date, calendar: Calendar) -> String {
        let parts = calendar.dateComponents([.year, .month, .day, .weekday], from: now)
        let index = min(max((parts.weekday ?? 1) - 1, 0), weekdayNames.count - 1)
        return String(
            format: "%d 年 %d 月 %d 日 · 周%@",
            parts.year ?? 0,
            parts.month ?? 0,
            parts.day ?? 0,
            weekdayNames[index]
        )
    }

    /// 月份标题，例如「2026 年 12 月」/ the month title, for example「2026 年 12 月」.
    static func monthTitle(now: Date, calendar: Calendar) -> String {
        let parts = calendar.dateComponents([.year, .month], from: now)
        return String(format: "%d 年 %d 月", parts.year ?? 0, parts.month ?? 0)
    }

    /// 当月网格，每行 7 格、周一为首列；首尾不足的格留空，今日那格 `isToday` 为真。
    /// The current-month grid, seven cells per row starting on Monday; the head and tail stay
    /// blank and today's cell sets `isToday`.
    static func weeks(now: Date, calendar: Calendar) -> [[Day]] {
        let parts = calendar.dateComponents([.year, .month], from: now)
        let year = parts.year ?? 1
        let month = parts.month ?? 1
        var first = DateComponents()
        first.year = year
        first.month = month
        first.day = 1
        guard let firstDate = calendar.date(from: first),
              let days = calendar.range(of: .day, in: .month, for: firstDate) else {
            return []
        }
        // 周一起首：周日排在第 6 列。/ Monday first, so Sunday lands in column 6.
        let leading = (calendar.component(.weekday, from: firstDate) + 5) % 7
        let today = calendar.dateComponents([.year, .month, .day], from: now)
        let inThisMonth = today.year == year && today.month == month
        var cells = Array(repeating: Day(label: "", isToday: false), count: leading)
        for day in days {
            cells.append(Day(label: String(day), isToday: inThisMonth && today.day == day))
        }
        while cells.count % 7 != 0 {
            cells.append(Day(label: "", isToday: false))
        }
        return stride(from: 0, to: cells.count, by: 7).map { start in
            Array(cells[start..<min(start + 7, cells.count)])
        }
    }
}
