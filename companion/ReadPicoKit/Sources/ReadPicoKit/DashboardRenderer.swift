/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：把 DashboardDocument 画成 684×1216 画布，输出灰度像素、PNG 或预抖动 1bpp。
 * 排版自上而下，内容放不下时按档位缩小字号，仍放不下则裁切并提示。
 *
 * English: Paint a DashboardDocument onto the 684x1216 canvas and return gray
 * pixels, a PNG or a pre-dithered 1bpp frame. Layout runs top to bottom; when the
 * content is too tall the type scale steps down, and a notice covers the overflow.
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

    /// 画布灰度像素，长度 684×1216。/ Canvas gray pixels, 684x1216 bytes.
    public func renderGray(_ document: DashboardDocument) throws -> [UInt8] {
        let context = try makeContext()
        paint(document, context: context)
        guard let data = context.data else {
            throw DashboardError.rendering("无法读取画布 / cannot read canvas")
        }
        let pixels = data.bindMemory(to: UInt8.self, capacity: Self.canvasWidth * Self.canvasHeight)
        return Array(UnsafeBufferPointer(start: pixels, count: Self.canvasWidth * Self.canvasHeight))
    }

    /// 画布 8 位灰度 PNG。/ Canvas 8-bit grayscale PNG.
    public func renderPNG(_ document: DashboardDocument) throws -> Data {
        let context = try makeContext()
        paint(document, context: context)
        guard let image = context.makeImage() else {
            throw DashboardError.rendering("渲染失败 / cannot render canvas")
        }
        return try ImagePreparer().encodePNG(image)
    }

    /// 画布 CGImage，供 App 实时预览；`monochrome` 时输出 1bpp 直传的黑白像素。
    /// Canvas CGImage for in-app preview; `monochrome` returns the exact 1bpp direct-frame pixels.
    public func renderImage(
        _ document: DashboardDocument,
        monochrome: Bool = false
    ) throws -> CGImage {
        if monochrome {
            let bits = OneBitDither.pack(
                gray: try renderGray(document),
                width: Self.canvasWidth,
                height: Self.canvasHeight
            )
            return try unpackImage(bits)
        }
        let context = try makeContext()
        paint(document, context: context)
        guard let image = context.makeImage() else {
            throw DashboardError.rendering("渲染失败 / cannot render canvas")
        }
        return image
    }

    /// 画布预抖动 1bpp 直传帧。/ Canvas pre-dithered 1bpp direct frame.
    public func renderBitmap(_ document: DashboardDocument) throws -> Data {
        OneBitDither.pack(
            gray: try renderGray(document),
            width: Self.canvasWidth,
            height: Self.canvasHeight
        )
    }

    // 内容是否放得下由同一个布局过程判定；测试也用它确认长内容会缩档。
    // The same layout pass decides fit; tests use it to confirm long content steps down.
    func fittingScale(for document: DashboardDocument) -> CGFloat {
        for scale in Self.scales {
            let metrics = Metrics(scale: scale)
            if layout(document, metrics: metrics, context: nil) <= Self.contentBottom {
                return scale
            }
        }
        return Self.scales.last ?? 1
    }

    private func fittingMetrics(for document: DashboardDocument) -> Metrics {
        Metrics(scale: fittingScale(for: document))
    }

    /// 统一的绘制入口：排版、溢出提示与页脚。
    /// Single paint entry: layout, overflow notice and footer.
    private func paint(_ document: DashboardDocument, context: CGContext) {
        let metrics = fittingMetrics(for: document)
        let end = layoutClipped(document, metrics: metrics, context: context)
        if end > Self.contentBottom {
            drawOverflowNotice(metrics: metrics, context: context)
        }
        drawFooter(document, context: context)
    }

    /* ---- 画布常量 / Canvas constants ---- */

    static let canvasWidth = CanvasProtocol.width
    static let canvasHeight = CanvasProtocol.height
    private static let margin: CGFloat = 44
    private static let topMargin: CGFloat = 40
    private static let contentWidth = CGFloat(canvasWidth) - margin * 2
    private static let footerLineTop = CGFloat(canvasHeight) - 46
    private static let contentBottom = footerLineTop - 12
    private static let scales: [CGFloat] = [1, 0.94, 0.88, 0.82, 0.76, 0.72]

    /// 当前档位的字号与间距 / sizes and gaps for one scale.
    struct Metrics {
        let scale: CGFloat

        func size(_ base: CGFloat) -> CGFloat { base * scale }
        func gap(_ base: CGFloat) -> CGFloat { base * scale }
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

    /* ---- 布局 / Layout ---- */

    /// 内容区裁剪到页脚上方；溢出提示与页脚在裁剪外绘制。
    /// Clip content to the area above the footer; the overflow notice and footer draw outside it.
    private func layoutClipped(
        _ document: DashboardDocument,
        metrics: Metrics,
        context: CGContext
    ) -> CGFloat {
        context.saveGState()
        context.clip(to: CGRect(
            x: 0,
            y: CGFloat(Self.canvasHeight) - Self.contentBottom,
            width: CGFloat(Self.canvasWidth),
            height: Self.contentBottom
        ))
        let end = layout(document, metrics: metrics, context: context)
        context.restoreGState()
        return end
    }

    /// 返回内容结束的 y（自上而下）；`context` 为空时只测量。
    /// Return the content end y (top-down); with a nil context it only measures.
    private func layout(
        _ document: DashboardDocument,
        metrics: Metrics,
        context: CGContext?
    ) -> CGFloat {
        var y = Self.topMargin
        y = layoutHeader(document, metrics: metrics, top: y, context: context)
        for block in document.blocks {
            y = layoutBlock(block, metrics: metrics, top: y, context: context)
            y += metrics.gap(26)
        }
        return y
    }

    private func layoutHeader(
        _ document: DashboardDocument,
        metrics: Metrics,
        top: CGFloat,
        context: CGContext?
    ) -> CGFloat {
        var y = top
        if !document.title.isEmpty {
            y += drawParagraph(
                document.title,
                font: font(size: metrics.size(44), bold: true),
                color: gray(0),
                lineSpacing: 0,
                left: Self.margin,
                width: Self.contentWidth,
                top: y,
                context: context
            )
        }
        if let subtitle = document.subtitle, !subtitle.isEmpty {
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
        if let updated = document.updated, !updated.isEmpty {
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
        return y + metrics.gap(3) + metrics.gap(24)
    }

    private func layoutBlock(
        _ block: DashboardDocument.Block,
        metrics: Metrics,
        top: CGFloat,
        context: CGContext?
    ) -> CGFloat {
        var y = top
        if let heading = block.heading, !heading.isEmpty {
            let bar = metrics.gap(12)
            drawRect(
                left: Self.margin,
                top: y + metrics.gap(4),
                width: bar,
                height: bar,
                color: gray(0),
                context: context
            )
            let headingHeight = drawLineText(
                heading,
                font: font(size: metrics.size(24), bold: true),
                color: gray(0),
                alignment: .left,
                left: Self.margin + bar + metrics.gap(10),
                width: Self.contentWidth - bar - metrics.gap(10),
                top: y,
                context: context
            )
            y += max(headingHeight, bar) + metrics.gap(12)
        }

        switch block.type.lowercased() {
        case DashboardDocument.Kind.list.rawValue:
            y = layoutList(block.items, metrics: metrics, top: y, context: context)
        case DashboardDocument.Kind.cards.rawValue, "card":
            y = layoutCards(block.items, metrics: metrics, top: y, context: context)
        default:
            if let body = block.body, !body.isEmpty {
                y += drawParagraph(
                    body,
                    font: font(size: metrics.size(21)),
                    color: gray(0.12),
                    lineSpacing: metrics.gap(5),
                    left: Self.margin,
                    width: Self.contentWidth,
                    top: y,
                    context: context
                )
            }
        }
        return y
    }

    private func layoutList(
        _ items: [DashboardDocument.Item],
        metrics: Metrics,
        top: CGFloat,
        context: CGContext?
    ) -> CGFloat {
        var y = top
        let box = metrics.gap(24)
        let boxGap = metrics.gap(14)
        let detailFont = font(size: metrics.size(17))
        let textFont = font(size: metrics.size(21))

        for item in items {
            let detail = (item.detail ?? item.status).flatMap {
                $0.isEmpty ? nil : $0
            }
            let detailWidth = detail.map {
                min(measureLine($0, font: detailFont), Self.contentWidth * 0.45) + metrics.gap(16)
            } ?? 0
            let textLeft = Self.margin + box + boxGap
            let textWidth = max(metrics.gap(120), Self.contentWidth - box - boxGap - detailWidth)
            let textHeight = drawParagraph(
                item.text,
                font: textFont,
                color: gray(item.done ? 0.48 : 0.10),
                lineSpacing: metrics.gap(3),
                left: textLeft,
                width: textWidth,
                top: y,
                context: context
            )
            let rowHeight = max(textHeight, box)

            drawCheckbox(
                done: item.done,
                left: Self.margin,
                top: y + (rowHeight - box) / 2,
                side: box,
                metrics: metrics,
                context: context
            )
            if let detail {
                drawLineText(
                    detail,
                    font: detailFont,
                    color: gray(0.42),
                    alignment: .right,
                    left: Self.margin,
                    width: Self.contentWidth,
                    top: y + (rowHeight - lineHeight(detailFont)) / 2,
                    context: context
                )
            }

            y += rowHeight + metrics.gap(5)
            drawLine(
                left: Self.margin,
                width: Self.contentWidth,
                top: y,
                thickness: max(1, metrics.gap(1)),
                color: gray(0.76),
                context: context
            )
            y += metrics.gap(10)
        }
        return y
    }

    private func layoutCards(
        _ items: [DashboardDocument.Item],
        metrics: Metrics,
        top: CGFloat,
        context: CGContext?
    ) -> CGFloat {
        var y = top
        let padding = metrics.gap(18)
        let radius = metrics.gap(10)
        let titleFont = font(size: metrics.size(26), bold: true)
        let detailFont = font(size: metrics.size(20))
        let statusFont = font(size: metrics.size(17), bold: true)

        for item in items {
            let status = (item.status ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let statusWidth = status.isEmpty
                ? 0
                : min(measureLine(status, font: statusFont), Self.contentWidth * 0.4) + metrics.gap(16)
            let titleWidth = max(metrics.gap(120), Self.contentWidth - padding * 2 - statusWidth)
            let titleHeight = measureParagraph(
                item.text,
                font: titleFont,
                lineSpacing: metrics.gap(2),
                width: titleWidth
            )
            let detail = item.detail?.trimmingCharacters(in: .whitespacesAndNewlines)
            let detailHeight: CGFloat
            if let detail, !detail.isEmpty {
                detailHeight = measureParagraph(
                    detail,
                    font: detailFont,
                    lineSpacing: metrics.gap(3),
                    width: Self.contentWidth - padding * 2
                )
            } else {
                detailHeight = 0
            }
            let contentHeight = titleHeight + (detailHeight > 0 ? metrics.gap(8) + detailHeight : 0)
            let cardHeight = max(metrics.gap(72), contentHeight + padding * 2)

            if let context {
                fillRoundedRect(
                    left: Self.margin,
                    top: y,
                    width: Self.contentWidth,
                    height: cardHeight,
                    radius: radius,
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
                    left: Self.margin + padding,
                    width: titleWidth,
                    top: y + padding,
                    context: context
                )
                if let detail, !detail.isEmpty {
                    _ = drawParagraph(
                        detail,
                        font: detailFont,
                        color: gray(0.36),
                        lineSpacing: metrics.gap(3),
                        left: Self.margin + padding,
                        width: Self.contentWidth - padding * 2,
                        top: y + padding + titleHeight + metrics.gap(8),
                        context: context
                    )
                }
                if !status.isEmpty {
                    _ = drawLineText(
                        status,
                        font: statusFont,
                        color: gray(0.05),
                        alignment: .right,
                        left: Self.margin + padding,
                        width: Self.contentWidth - padding * 2,
                        top: y + padding + metrics.gap(2),
                        context: context
                    )
                }
            }
            y += cardHeight + metrics.gap(14)
        }
        return y
    }

    /// 页脚固定在画布底部，不参与内容缩放。/ The footer is fixed at the bottom and never scales with content.
    private func drawFooter(
        _ document: DashboardDocument,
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
        drawLineText(
            "小纸 Pico",
            font: font(size: footerMetrics.size(15)),
            color: gray(0.45),
            alignment: .right,
            left: Self.margin,
            width: Self.contentWidth,
            top: textTop,
            context: context
        )
    }

    private func drawOverflowNotice(metrics: Metrics, context: CGContext) {
        let height = metrics.gap(38)
        let top = Self.contentBottom - height
        fillRoundedRect(
            left: Self.margin,
            top: top,
            width: Self.contentWidth,
            height: height,
            radius: metrics.gap(8),
            fill: gray(1),
            stroke: gray(0),
            lineWidth: max(1, metrics.gap(2)),
            context: context
        )
        _ = drawLineText(
            "内容超出画布，请减少条目 / content clipped",
            font: font(size: metrics.size(15), bold: true),
            color: gray(0),
            alignment: .center,
            left: Self.margin + metrics.gap(12),
            width: Self.contentWidth - metrics.gap(24),
            top: top + metrics.gap(10),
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
