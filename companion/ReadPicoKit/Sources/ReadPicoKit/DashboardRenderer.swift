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
    public init() {}

    /// 按字号档位排版后的总页数，至少 1。/ Total pages at the chosen type scale, at least 1.
    public func pageCount(
        _ document: DashboardDocument,
        fontSize: DashboardFontSize? = nil
    ) -> Int {
        paginate(document, metrics: metrics(for: document, fontSize: fontSize)).count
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
        let pixels = data.bindMemory(to: UInt8.self, capacity: Self.canvasWidth * Self.canvasHeight)
        return Array(UnsafeBufferPointer(start: pixels, count: Self.canvasWidth * Self.canvasHeight))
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
            width: Self.canvasWidth,
            height: Self.canvasHeight
        )
    }

    /* ---- 画布常量 / Canvas constants ---- */

    static let canvasWidth = CanvasProtocol.width
    static let canvasHeight = CanvasProtocol.height
    private static let margin: CGFloat = 44
    private static let topMargin: CGFloat = 40
    private static let contentWidth = CGFloat(canvasWidth) - margin * 2
    private static let footerLineTop = CGFloat(canvasHeight) - 46
    private static let contentBottom = footerLineTop - 12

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
            width: Self.canvasWidth,
            height: Self.canvasHeight,
            bitsPerComponent: 8,
            bytesPerRow: Self.canvasWidth,
            space: CGColorSpaceCreateDeviceGray(),
            bitmapInfo: CGImageAlphaInfo.none.rawValue
        ) else {
            throw DashboardError.rendering("无法创建画布 / cannot create canvas context")
        }
        context.setFillColor(gray: 1, alpha: 1)
        context.fill(CGRect(x: 0, y: 0, width: Self.canvasWidth, height: Self.canvasHeight))
        return context
    }

    /// 把 1bpp 直传帧展开成黑白 CGImage，预览与设备显示一致。
    /// Expand a 1bpp direct frame into a black-and-white CGImage matching the device.
    private func unpackImage(_ bits: Data) throws -> CGImage {
        let context = try makeContext()
        guard let data = context.data else {
            throw DashboardError.rendering("无法读取画布 / cannot read canvas")
        }
        let pixels = data.bindMemory(to: UInt8.self, capacity: Self.canvasWidth * Self.canvasHeight)
        bits.withUnsafeBytes { raw in
            guard let base = raw.baseAddress?.assumingMemoryBound(to: UInt8.self) else { return }
            for y in 0..<Self.canvasHeight {
                let row = y * CanvasProtocol.bitmapStride
                for x in 0..<Self.canvasWidth {
                    let white = base[row + (x >> 3)] & UInt8(0x80 >> (x & 7)) != 0
                    pixels[y * Self.canvasWidth + x] = white ? 255 : 0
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
        case spacer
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
        let pages = paginate(document, metrics: metrics)
        let index = min(max(page, 0), pages.count - 1)

        context.saveGState()
        context.clip(to: CGRect(
            x: 0,
            y: CGFloat(Self.canvasHeight) - Self.contentBottom,
            width: CGFloat(Self.canvasWidth),
            height: Self.contentBottom
        ))
        for placed in pages[index] {
            draw(placed.segment, top: placed.top, metrics: metrics, context: context)
        }
        context.restoreGState()

        drawFooter(document, page: index, pageCount: pages.count, context: context)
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
            top = Self.topMargin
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
            if case .spacer = item.segment {
                if placed.count > 1, top + itemHeight <= Self.contentBottom {
                    placed.append((item.segment, top))
                    top += itemHeight
                }
                continue
            }

            if top + itemHeight > Self.contentBottom && placed.count > 1 {
                endPage()
                beginPage()
                if let section = item.section, !section.isEmpty {
                    let heading = Segment.section(section)
                    let headingHeight = height(heading, metrics: metrics)
                    if top + headingHeight + itemHeight <= Self.contentBottom {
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
            default:
                if let body = block.body, !body.isEmpty {
                    // 同一区块的小标题会在断页后重复，所以正文片段的可用高度还要扣掉它。
                    // The block heading repeats after a break, so the chunk height must reserve it too.
                    let sectionReserve = section == nil ? 0 : sectionHeight(heading, metrics: metrics)
                    let maxTextHeight = max(
                        Self.contentBottom - Self.topMargin - headerReserve - sectionReserve - metrics.gap(6),
                        metrics.size(21)
                    )
                    // 长正文按可见行切成单页内放得下的块。/ Split long body text at visible lines.
                    for chunk in splitText(
                        body,
                        font: bodyFont,
                        lineSpacing: bodySpacing,
                        width: Self.contentWidth,
                        maxHeight: maxTextHeight
                    ) {
                        items.append(FlowItem(segment: .text(chunk), section: section))
                    }
                }
            }
            items.append(FlowItem(segment: .spacer, section: nil))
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
                width: Self.contentWidth
            )
        case let .listItem(item):
            let layout = listRowLayout(item, metrics: metrics)
            return layout.rowHeight + metrics.gap(5) + metrics.gap(10)
        case let .card(item):
            return cardLayout(item, metrics: metrics).height + metrics.gap(14)
        case .spacer:
            return metrics.gap(26)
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
                width: Self.contentWidth
            )
        }
        if let subtitle, !subtitle.isEmpty {
            height += metrics.gap(8) + measureParagraph(
                subtitle,
                font: font(size: metrics.size(22)),
                lineSpacing: 0,
                width: Self.contentWidth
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
            min(measureLine($0, font: detailFont), Self.contentWidth * 0.45) + metrics.gap(16)
        } ?? 0
        let textLeft = Self.margin + box + boxGap
        let textWidth = max(metrics.gap(120), Self.contentWidth - box - boxGap - detailWidth)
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
                  Self.contentWidth * 0.4) + metrics.gap(16)
        let titleWidth = max(metrics.gap(120), Self.contentWidth - padding * 2 - statusWidth)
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
                width: Self.contentWidth - padding * 2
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
                left: Self.margin,
                width: Self.contentWidth,
                top: top,
                context: context
            )
        case let .listItem(item):
            drawListItem(item, top: top, metrics: metrics, context: context)
        case let .card(item):
            drawCard(item, top: top, metrics: metrics, context: context)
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
                left: Self.margin,
                width: Self.contentWidth,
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
                left: Self.margin,
                width: Self.contentWidth,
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
                left: Self.margin,
                width: Self.contentWidth,
                top: y,
                context: context
            )
        }
        y += metrics.gap(18)
        drawLine(
            left: Self.margin,
            width: Self.contentWidth,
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
            left: Self.margin,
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
            left: Self.margin + bar + metrics.gap(10),
            width: Self.contentWidth - bar - metrics.gap(10),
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
            left: Self.margin,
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
                left: Self.margin,
                width: Self.contentWidth,
                top: top + (layout.rowHeight - lineHeight(detailFont)) / 2,
                context: context
            )
        }
        drawLine(
            left: Self.margin,
            width: Self.contentWidth,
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
            left: Self.margin,
            top: top,
            width: Self.contentWidth,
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
            left: Self.margin + layout.padding,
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
                left: Self.margin + layout.padding,
                width: Self.contentWidth - layout.padding * 2,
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
                left: Self.margin + layout.padding,
                width: Self.contentWidth - layout.padding * 2,
                top: top + layout.padding + metrics.gap(2),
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
            left: Self.margin,
            width: Self.contentWidth,
            top: Self.footerLineTop,
            thickness: 1,
            color: gray(0.70),
            context: context
        )
        let textTop = Self.footerLineTop + footerMetrics.gap(10)
        if let footer = document.footer, !footer.isEmpty {
            drawLineText(
                footer,
                font: font(size: footerMetrics.size(15)),
                color: gray(0.45),
                alignment: .left,
                left: Self.margin,
                width: Self.contentWidth * 0.72,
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
            left: Self.margin,
            width: Self.contentWidth,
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
                y: CGFloat(Self.canvasHeight) - top - height,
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
                y: CGFloat(Self.canvasHeight) - top - CTFontGetAscent(font)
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
        let y = CGFloat(Self.canvasHeight) - top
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
            y: CGFloat(Self.canvasHeight) - top - height,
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
            y: CGFloat(Self.canvasHeight) - top - height,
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
            y: CGFloat(Self.canvasHeight) - top - side,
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

    private func gray(_ value: CGFloat) -> CGColor {
        CGColor(gray: value, alpha: 1)
    }
}
