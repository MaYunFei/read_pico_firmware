/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：把 DashboardDocument 排成**最多 8 页**竖版 684×1216 灰度帧（每字节 0=黑、255=白）。
 * 分页、页脚页码与 deviceClock 保留区都在排版阶段定下来；超过 8 页才报 overflow，不缩字号、
 * 不丢内容。
 *
 * English: Lays a DashboardDocument out into **at most 8** portrait 684x1216 grayscale frames
 * (0 = black, 255 = white per byte). Pagination, the footer page number and the device-clock
 * reserved band are decided during layout; only more than 8 pages raises overflow, and the type
 * is never shrunk nor content dropped.
 *
 * 冻结：几何、字号与页脚页数写法照
 * companion/ReadPicoKit/Sources/ReadPicoKit/DashboardRenderer.swift（`paginate` /
 * `drawFooter`）；不改文档文字，不联网，不做横版、月历与时钟板。
 * 早先「只画一页、不分页、不画页码」的决策已作废：设备按整组分页推送，看板内容必须能跨页。
 * Frozen: Geometry, type sizes and the footer page-number wording follow DashboardRenderer.swift
 * (`paginate` / `drawFooter`); it never edits the document's text, never touches the network and
 * never does landscape, calendar or clock boards.
 * The earlier "one page only, no pagination, no page numbers" decision is void: the device takes a
 * whole page group, so a board has to be able to span pages.
 */

import { createCanvas, type SKRSContext2D } from "@napi-rs/canvas";

import { CANVAS_HEIGHT, CANVAS_WIDTH } from "./bits.js";
import type {
  DashboardDeviceClock,
  DashboardDocument,
  DashboardFontSize,
  DashboardItem,
} from "./document.js";
import { resolveFontFamily } from "./fonts.js";

/// 画一页的选项。/ Options for painting one page.
export interface PaintOptions {
  /// 字体家族名；不给就交给 resolveFontFamily()。/ Family name; resolveFontFamily() when absent.
  fontFamily?: string;
}

/// 画一页时的失败：`overflow` 表示一页放不下，`font` 表示找不到可用的字体。
/// A painting failure: `overflow` means the page cannot hold the content, `font` that no usable
/// font could be found.
export class PaintError extends Error {
  constructor(public code: "overflow" | "font", message: string) {
    super(message);
    this.name = "PaintError";
  }
}

/* ---- 几何与档位 / Geometry and type scale ---- */

// 左右边距、上边距、页脚基线，与 Swift 的实现同值。
// Side margin, top margin and the footer rule, matching the Swift renderer.
const MARGIN = 44;
const TOP_MARGIN = 40;
const CONTENT_WIDTH = CANVAS_WIDTH - MARGIN * 2;
const FOOTER_LINE_TOP = CANVAS_HEIGHT - 46;
const CONTENT_BOTTOM = FOOTER_LINE_TOP - 12;

// 设备一次最多接 8 页；超过就报 overflow，不静默丢内容。
// The device takes at most 8 pages; more raises overflow instead of dropping content silently.
const MAX_PAGES = 8;

// 浮点比较的容差：行高由字体度量算出，可能是小数。
// Tolerance for float comparisons: line heights come from font metrics and may be fractional.
const EPS = 0.001;

// 区块之间的块尾间距，与 Swift tailGap 的默认值一致。
// The block tail gap, matching Swift's default tailGap.
const BLOCK_TAIL_GAP = 26;

// 四档字号系数，与 DashboardDocument.swift 的 scale 一致。
// The four type scales, matching DashboardDocument.swift.
const SCALES: Record<DashboardFontSize, number> = {
  small: 0.86,
  standard: 1,
  large: 1.16,
  xlarge: 1.32,
};

const WHITE = "rgb(255, 255, 255)";

// 0..1 的灰度转等值三通道颜色；绘制只用灰度，读回时取红通道即可。
// A 0..1 gray becomes an equal-channel color; the frame is gray, so the red channel is enough.
function shade(value: number): string {
  const level = Math.round(Math.min(1, Math.max(0, value)) * 255);
  return `rgb(${level}, ${level}, ${level})`;
}

// 一段内容在任何一页上都放不下时抛 overflow：不缩小字号，也不静默截断。
// A segment that fits no page raises overflow; the type is never shrunk and content never cut.
function overflowSegment(top: number, height: number): PaintError {
  return new PaintError(
    "overflow",
    `内容单段就超出一页 / one segment does not fit a page: bottom ${Math.ceil(top + height)} > ${CONTENT_BOTTOM}`,
  );
}

/* ---- 排版原语 / Typography ---- */

// 一个档位下的字体、度量与绘制；只包 canvas 2D 上下文，不持有页面状态。
// Fonts, metrics and painting for one type scale; it wraps the canvas 2D context and holds no
// page state.
class Typography {
  constructor(
    readonly ctx: SKRSContext2D,
    private readonly family: string,
    private readonly scale: number,
  ) {}

  // 基准字号在当前档位下的像素值。/ A base size in pixels at the current scale.
  px(base: number): number {
    return base * this.scale;
  }

  // 间距同理；所有间距都跟着档位缩放。/ Gaps scale with the type as well.
  gap(base: number): number {
    return base * this.scale;
  }

  // 拼一份 font 简写；家族名可能带空格，用引号包住。
  // Build a font shorthand; the family may contain spaces, so it is quoted.
  font(base: number, bold = false): string {
    return `${bold ? "700" : "400"} ${this.px(base).toFixed(2)}px "${this.family}"`;
  }

  // 行高取字体自身上下沿向上取整，与 Swift 的 lineHeight 同义。
  // The line height is the font's own extent, rounded up, as in Swift's lineHeight.
  lineHeight(base: number, bold = false): number {
    const { ascent, descent } = this.extent(base, bold);
    return Math.ceil(ascent + descent);
  }

  // 基线到行顶的距离；行内落字用。/ Distance from the line top to the baseline.
  ascent(base: number, bold = false): number {
    return this.extent(base, bold).ascent;
  }

  // 单行宽度；单行不做折行。/ Width of one line; single lines never wrap.
  width(base: number, bold: boolean, text: string): number {
    this.ctx.font = this.font(base, bold);
    return this.ctx.measureText(text).width;
  }

  // 按可用宽度累加字符折行：只在字符边界断，有空格时优先断在空格。
  // Wrap by accumulating character widths, breaking only between characters and preferring the
  // last space. Existing newlines always start a new line.
  lines(base: number, bold: boolean, text: string, maxWidth: number): string[] {
    if (text === "") return [];
    const result: string[] = [];
    this.ctx.font = this.font(base, bold);
    for (const paragraph of text.split("\n")) {
      const chars = Array.from(paragraph);
      const widths = chars.map((ch) => this.ctx.measureText(ch).width);
      let start = 0;
      let used = 0;
      let lastSpace = -1;
      for (let index = 0; index < chars.length; index += 1) {
        if (used + widths[index]! > maxWidth && index > start) {
          const breakAt = lastSpace > start ? lastSpace : index;
          result.push(chars.slice(start, breakAt).join("").trimEnd());
          start = lastSpace > start ? breakAt + 1 : breakAt;
          used = 0;
          lastSpace = -1;
          for (let replay = start; replay < index; replay += 1) used += widths[replay]!;
        }
        used += widths[index]!;
        if (chars[index] === " ") lastSpace = index;
      }
      result.push(chars.slice(start).join(""));
    }
    return result;
  }

  // 若干行的总高度：行高 × 行数 + 行距 × (行数 - 1)。/ Total height of a line box stack.
  blockHeight(base: number, bold: boolean, spacingBase: number, lines: readonly string[]): number {
    if (lines.length === 0) return 0;
    return lines.length * this.lineHeight(base, bold) + (lines.length - 1) * this.gap(spacingBase);
  }

  // 把已经折好的行画出来，返回总高度。/ Paint pre-wrapped lines and return their height.
  paragraph(
    base: number,
    bold: boolean,
    spacingBase: number,
    left: number,
    top: number,
    color: string,
    lines: readonly string[],
  ): number {
    const height = this.lineHeight(base, bold);
    const ascent = this.ascent(base, bold);
    const step = height + this.gap(spacingBase);
    this.ctx.save();
    this.ctx.font = this.font(base, bold);
    this.ctx.fillStyle = color;
    this.ctx.textAlign = "left";
    this.ctx.textBaseline = "alphabetic";
    lines.forEach((line, index) => {
      if (line === "") return;
      this.ctx.fillText(line, left, top + index * step + ascent);
    });
    this.ctx.restore();
    return this.blockHeight(base, bold, spacingBase, lines);
  }

  // 单行文字：放不下就截断并加省略号，再按对齐方式落位。
  // One line of text: truncate with an ellipsis when it does not fit, then align it.
  lineText(
    base: number,
    bold: boolean,
    color: string,
    align: "left" | "right",
    left: number,
    width: number,
    top: number,
    text: string,
  ): number {
    const ctx = this.ctx;
    const font = this.font(base, bold);
    ctx.font = font;
    let shown = text;
    let used = ctx.measureText(shown).width;
    if (used > width) {
      const chars = Array.from(text);
      while (chars.length > 0) {
        chars.pop();
        shown = `${chars.join("")}…`;
        used = ctx.measureText(shown).width;
        if (used <= width) break;
      }
    }
    const x = align === "right" ? left + width - Math.min(used, width) : left;
    ctx.save();
    ctx.font = font;
    ctx.fillStyle = color;
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
    ctx.fillText(shown, x, top + this.ascent(base, bold));
    ctx.restore();
    return this.lineHeight(base, bold);
  }

  // 一条水平线，线宽以线心为准上下各一半。/ A horizontal rule centred on the given y.
  rule(left: number, width: number, top: number, thickness: number, color: string): void {
    const ctx = this.ctx;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = thickness;
    ctx.beginPath();
    ctx.moveTo(left, top);
    ctx.lineTo(left + width, top);
    ctx.stroke();
    ctx.restore();
  }

  // 实心矩形。/ A filled rectangle.
  box(left: number, top: number, width: number, height: number, color: string): void {
    this.ctx.fillStyle = color;
    this.ctx.fillRect(left, top, width, height);
  }

  // 圆角矩形：白底黑边，描边内缩半个线宽，外沿落在给定边界上而不越界。
  // A rounded frame: white fill, black border, with the stroke inset by half its width so the
  // outer edge lands exactly on the given bounds.
  frame(left: number, top: number, width: number, height: number, radius: number, lineWidth: number): void {
    const ctx = this.ctx;
    const inset = lineWidth / 2;
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(left + inset, top + inset, width - lineWidth, height - lineWidth, radius);
    ctx.fillStyle = WHITE;
    ctx.fill();
    ctx.strokeStyle = shade(0);
    ctx.lineWidth = lineWidth;
    ctx.stroke();
    ctx.restore();
  }

  // 清单勾选框：未勾选画方框，已勾选先填黑再画白勾（比例照 Swift drawCheckbox）。
  // The checklist box: an outline when not done; filled black with a white tick when done,
  // using the ratios from Swift's drawCheckbox.
  checkbox(done: boolean, left: number, top: number, side: number): void {
    const ctx = this.ctx;
    ctx.save();
    if (done) {
      ctx.fillStyle = shade(0);
      ctx.fillRect(left, top, side, side);
      ctx.strokeStyle = WHITE;
      ctx.lineWidth = Math.max(1.5, this.gap(2.4));
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.beginPath();
      ctx.moveTo(left + side * 0.22, top + side * 0.5);
      ctx.lineTo(left + side * 0.42, top + side * 0.78);
      ctx.lineTo(left + side * 0.8, top + side * 0.2);
      ctx.stroke();
    } else {
      // 描边内缩半个线宽，外沿正好落在给定边界上，不压到页边距。
      // The stroke is inset by half its width so the outer edge lands on the bounds.
      const lineWidth = Math.max(1, this.gap(1.8));
      ctx.strokeStyle = shade(0);
      ctx.lineWidth = lineWidth;
      ctx.strokeRect(left + lineWidth / 2, top + lineWidth / 2, side - lineWidth, side - lineWidth);
    }
    ctx.restore();
  }

  // 字体自身上下沿；量不到时按 0.8 / 0.2 的比例回退，保证排版不会因缺失度量而塌掉。
  // The font's own ascent and descent; a missing measurement falls back to 0.8 / 0.2 so the
  // layout never collapses.
  private extent(base: number, bold: boolean): { ascent: number; descent: number } {
    this.ctx.font = this.font(base, bold);
    const metrics = this.ctx.measureText("Hg中");
    const ascent = Number.isFinite(metrics.fontBoundingBoxAscent)
      ? metrics.fontBoundingBoxAscent
      : this.px(base) * 0.8;
    const descent = Number.isFinite(metrics.fontBoundingBoxDescent)
      ? metrics.fontBoundingBoxDescent
      : this.px(base) * 0.2;
    return { ascent, descent };
  }
}

/* ---- 页眉 / Header ---- */

// 页眉的排版结果：各行的高度与相对行顶的偏移，页码与绘制共用一份。
// The header layout: each band's height and its offset from the header top, shared by
// measurement and painting.
interface HeaderLayout {
  titleLines: string[];
  subtitleTop: number | undefined;
  subtitleLines: string[];
  updatedTop: number | undefined;
  ruleTop: number;
  thickness: number;
  height: number;
}

// 页眉排版：标题、可选副标题、可选 updated、分隔线；只有第一页带后两项。
// The header layout: title, optional subtitle, optional updated label and the rule; only the
// first page carries the latter two.
function headerLayout(t: Typography, doc: DashboardDocument, first: boolean): HeaderLayout {
  const titleLines = t.lines(44, true, doc.title, CONTENT_WIDTH);
  let y = t.blockHeight(44, true, 0, titleLines);

  let subtitleTop: number | undefined;
  let subtitleLines: string[] = [];
  if (first && doc.subtitle !== undefined && doc.subtitle !== "") {
    y += t.gap(8);
    subtitleTop = y;
    subtitleLines = t.lines(22, false, doc.subtitle, CONTENT_WIDTH);
    y += t.blockHeight(22, false, 0, subtitleLines);
  }

  let updatedTop: number | undefined;
  if (first && doc.updated !== undefined && doc.updated !== "") {
    y += t.gap(6);
    updatedTop = y;
    y += t.lineHeight(17, false);
  }

  y += t.gap(18);
  const thickness = t.gap(3);
  const ruleTop = y;
  return {
    titleLines,
    subtitleTop,
    subtitleLines,
    updatedTop,
    ruleTop,
    thickness,
    height: y + thickness / 2 + t.gap(24),
  };
}

// 把一个页眉排版画在 top 处。/ Paint one header layout at top.
function drawHeader(t: Typography, doc: DashboardDocument, layout: HeaderLayout, top: number): void {
  if (layout.titleLines.length > 0) {
    t.paragraph(44, true, 0, MARGIN, top, shade(0), layout.titleLines);
  }
  if (layout.subtitleTop !== undefined) {
    t.paragraph(22, false, 0, MARGIN, top + layout.subtitleTop, shade(0.3), layout.subtitleLines);
  }
  if (layout.updatedTop !== undefined && doc.updated !== undefined) {
    t.lineText(17, false, shade(0.45), "right", MARGIN, CONTENT_WIDTH, top + layout.updatedTop, doc.updated);
  }
  t.rule(MARGIN, CONTENT_WIDTH, top + layout.ruleTop, layout.thickness, shade(0));
}

/* ---- 区块 / Blocks ---- */

// 区块小标题的高度：左侧小方块与粗体标题取高者，下面再留一段间距。
// The section heading's height: the taller of the small square and the bold line, plus its gap.
function sectionHeight(t: Typography): number {
  return Math.max(t.lineHeight(24, true), t.gap(12)) + t.gap(12);
}

// 区块小标题：左侧小黑块 + 粗体标题。/ Block heading: a small black square plus bold text.
function drawSection(t: Typography, heading: string, top: number): void {
  const bar = t.gap(12);
  t.box(MARGIN, top + t.gap(4), bar, bar, shade(0));
  t.lineText(24, true, shade(0), "left", MARGIN + bar + t.gap(10), CONTENT_WIDTH - bar - t.gap(10), top, heading);
}

// 正文的一行：已经折好行，行距由上一条排版单元的高度给出。
// One already-wrapped body line; the line spacing comes from the previous segment's height.
function drawBodyLine(t: Typography, line: string, top: number): void {
  if (line === "") return;
  t.paragraph(21, false, 5, MARGIN, top, shade(0.12), [line]);
}

// 清单一行的排版：勾选框、主文字、右侧 detail 与行间细线共用的度量。
// One checklist row's layout, shared by measurement and painting.
interface ListRowLayout {
  box: number;
  detail: string | undefined;
  lines: string[];
  textLeft: number;
  rowHeight: number;
  height: number;
}

function listRowLayout(t: Typography, item: DashboardItem): ListRowLayout {
  const box = t.gap(24);
  const boxGap = t.gap(14);
  const raw = item.detail ?? item.status;
  const detail = raw === undefined || raw === "" ? undefined : raw;
  const detailWidth =
    detail === undefined ? 0 : Math.min(t.width(17, false, detail), CONTENT_WIDTH * 0.45) + t.gap(16);
  const textLeft = MARGIN + box + boxGap;
  const textWidth = Math.max(t.gap(120), CONTENT_WIDTH - box - boxGap - detailWidth);
  const lines = t.lines(21, false, item.text, textWidth);
  const textHeight = t.blockHeight(21, false, 3, lines);
  const rowHeight = Math.max(textHeight, box);
  return { box, detail, lines, textLeft, rowHeight, height: rowHeight + t.gap(5) + t.gap(10) };
}

// 清单一行：勾选框、主文字、右侧 detail 与行间细线。/ One checklist row.
function drawListRow(t: Typography, item: DashboardItem, layout: ListRowLayout, top: number): void {
  const { box, detail, lines, rowHeight, textLeft } = layout;
  t.paragraph(21, false, 3, textLeft, top, shade(item.done === true ? 0.48 : 0.1), lines);
  t.checkbox(item.done === true, MARGIN, top + (rowHeight - box) / 2, box);
  if (detail !== undefined) {
    const detailHeight = t.lineHeight(17, false);
    t.lineText(17, false, shade(0.42), "right", MARGIN, CONTENT_WIDTH, top + (rowHeight - detailHeight) / 2, detail);
  }
  t.rule(MARGIN, CONTENT_WIDTH, top + rowHeight + t.gap(5), Math.max(1, t.gap(1)), shade(0.76));
}

// 卡片的排版：白底黑边圆角块，标题 + 可选说明 + 右上角状态标签。
// One card's layout: a rounded frame with a title, an optional detail and a status tag.
interface CardLayout {
  padding: number;
  radius: number;
  lineWidth: number;
  status: string;
  titleLines: string[];
  titleHeight: number;
  detailLines: string[];
  cardHeight: number;
  height: number;
}

function cardLayout(t: Typography, item: DashboardItem): CardLayout {
  const padding = t.gap(18);
  const radius = t.gap(10);
  const lineWidth = Math.max(1, t.gap(2));
  const status = (item.status ?? "").trim();
  const statusWidth =
    status === "" ? 0 : Math.min(t.width(17, true, status), CONTENT_WIDTH * 0.4) + t.gap(16);
  const titleWidth = Math.max(t.gap(120), CONTENT_WIDTH - padding * 2 - statusWidth);
  const titleLines = t.lines(26, true, item.text, titleWidth);
  const titleHeight = t.blockHeight(26, true, 2, titleLines);
  const detail = (item.detail ?? "").trim();
  const detailLines = detail === "" ? [] : t.lines(20, false, detail, CONTENT_WIDTH - padding * 2);
  const detailHeight = t.blockHeight(20, false, 3, detailLines);
  const cardHeight = Math.max(t.gap(72), titleHeight + (detailHeight > 0 ? t.gap(8) + detailHeight : 0) + padding * 2);
  return {
    padding,
    radius,
    lineWidth,
    status,
    titleLines,
    titleHeight,
    detailLines,
    cardHeight,
    height: cardHeight + t.gap(14),
  };
}

// 卡片：白底黑边圆角块，标题 + 可选说明 + 右上角状态标签。/ One card.
function drawCard(t: Typography, item: DashboardItem, layout: CardLayout, top: number): void {
  const { padding, radius, lineWidth, status, titleLines, titleHeight, detailLines, cardHeight } = layout;
  t.frame(MARGIN, top, CONTENT_WIDTH, cardHeight, radius, lineWidth);
  t.paragraph(26, true, 2, MARGIN + padding, top + padding, shade(0.05), titleLines);
  if (detailLines.length > 0) {
    t.paragraph(
      20,
      false,
      3,
      MARGIN + padding,
      top + padding + titleHeight + t.gap(8),
      shade(0.36),
      detailLines,
    );
  }
  if (status !== "") {
    t.lineText(
      17,
      true,
      shade(0.05),
      "right",
      MARGIN + padding,
      CONTENT_WIDTH - padding * 2,
      top + padding + t.gap(2),
      status,
    );
  }
}

/* ---- 段落流 / Flow ---- */

// 一个排版单元：高度在排版时就定下，绘制只是把它画在给定的 y。
// One layout unit: its height is fixed at layout time and painting only puts it at a given y.
interface Segment {
  /// 这一段占的高度。/ Height this segment takes.
  readonly height: number;
  /// 断页后要重复的小标题。/ Heading to repeat after a page break.
  readonly section?: string;
  /// 块尾间距：不在页顶落地，也不单独开页。/ Tail gap: never opens a page, never sits at a page top.
  readonly spacer?: boolean;
  paint(t: Typography, top: number): void;
}

// 页眉单元；只有第一页带副标题与 updated。
// The header segment; only the first page carries the subtitle and the updated label.
function headerSegment(t: Typography, doc: DashboardDocument, first: boolean): Segment {
  const layout = headerLayout(t, doc, first);
  return {
    height: layout.height,
    paint: (typed, top) => {
      drawHeader(typed, doc, layout, top);
    },
  };
}

// 区块小标题单元，断页后靠它重画。/ A section heading segment; a page break repaints it.
function sectionSegment(t: Typography, heading: string): Segment {
  return {
    height: sectionHeight(t),
    paint: (typed, top) => {
      drawSection(typed, heading, top);
    },
  };
}

// 文档到排版单元的顺序流：正文一行一段，清单 / 卡片一条一段，块尾一段间距。
// The document as an ordered flow: one segment per body line, per list row or card, plus a tail gap.
function buildFlow(t: Typography, doc: DashboardDocument): Segment[] {
  const flow: Segment[] = [];
  for (const block of doc.blocks) {
    const heading = (block.heading ?? "").trim();
    if (heading !== "") flow.push(sectionSegment(t, heading));
    const section = heading === "" ? undefined : heading;

    switch (block.type) {
      case "text": {
        // 长正文按可见行切段：每行一段，行间间距计入前一行的高度。
        // Long bodies split at visible lines: one segment per line, spacing in the previous one's height.
        const lines = t.lines(21, false, block.body, CONTENT_WIDTH);
        const height = t.lineHeight(21, false);
        const step = height + t.gap(5);
        lines.forEach((line, index) => {
          flow.push({
            height: index === lines.length - 1 ? height : step,
            section,
            paint: (typed, top) => {
              drawBodyLine(typed, line, top);
            },
          });
        });
        break;
      }
      case "list": {
        // 清单在条目之间断页，一条不会被拆到两页。
        // Lists break between rows, so a row never spans two pages.
        for (const item of block.items) {
          const layout = listRowLayout(t, item);
          flow.push({
            height: layout.height,
            section,
            paint: (typed, top) => {
              drawListRow(typed, item, layout, top);
            },
          });
        }
        break;
      }
      case "cards": {
        for (const item of block.items) {
          const layout = cardLayout(t, item);
          flow.push({
            height: layout.height,
            section,
            paint: (typed, top) => {
              drawCard(typed, item, layout, top);
            },
          });
        }
        break;
      }
      default:
        break;
    }

    flow.push({ height: t.gap(BLOCK_TAIL_GAP), spacer: true, paint: () => {} });
  }
  return flow;
}

/* ---- 分页 / Pagination ---- */

// 保留区：deviceClock 矩形裁到画布内，正文不得与之相交。
// A reserved area: the device-clock rectangle clipped to the canvas; body content stays out of it.
interface ReservedBand {
  top: number;
  bottom: number;
}

// 取保留带；压在内容栏之外的矩形不参与避让。
// The reserved band; a rectangle outside the content column takes no part in avoiding.
function clockBand(clock: DashboardDeviceClock | undefined): ReservedBand | undefined {
  if (clock === undefined) return undefined;
  const left = Math.max(0, Math.round(clock.rect.x));
  const top = Math.max(0, Math.round(clock.rect.y));
  const right = Math.min(CANVAS_WIDTH, Math.round(clock.rect.x + clock.rect.width));
  const bottom = Math.min(CANVAS_HEIGHT, Math.round(clock.rect.y + clock.rect.height));
  if (right <= left || bottom <= top) return undefined;
  if (right <= MARGIN || left >= MARGIN + CONTENT_WIDTH) return undefined;
  return { top, bottom };
}

// 落进保留带的行整段挪到带下方；带外不受影响。
// A row that would land on the band moves below it; rows outside the band stay put.
function avoidBand(band: ReservedBand | undefined, top: number, height: number): number {
  if (band === undefined || height <= 0) return top;
  if (top < band.bottom && top + height > band.top) return Math.max(top, band.bottom);
  return top;
}

// 已定位的一段：单元 + 它在本页的 y。/ A placed segment: the unit and its y on the page.
interface Placed {
  segment: Segment;
  top: number;
}

// 把文档拆成页；页眉只在第一页带副标题与更新时间，断页后小标题重复一次。
// Split the document into pages; only the first page carries subtitle and updated label, and a
// section heading repeats once after a page break.
function paginate(t: Typography, doc: DashboardDocument, band: ReservedBand | undefined): Placed[][] {
  const flow = buildFlow(t, doc);
  const pages: Placed[][] = [];
  let placed: Placed[] = [];
  let top = 0;
  let pageIndex = 0;

  const beginPage = (): void => {
    const header = headerSegment(t, doc, pageIndex === 0);
    placed = [];
    top = TOP_MARGIN;
    placed.push({ segment: header, top });
    top += header.height;
  };
  const endPage = (): void => {
    pages.push(placed);
    pageIndex += 1;
  };

  beginPage();
  for (const segment of flow) {
    // 块尾间距：不落地就不算，也不单独开一页。
    // A tail gap is dropped when it does not fit and never opens a page on its own.
    if (segment.spacer === true) {
      const at = avoidBand(band, top, segment.height);
      if (placed.length > 1 && at + segment.height <= CONTENT_BOTTOM + EPS) {
        placed.push({ segment, top: at });
        top = at + segment.height;
      }
      continue;
    }

    let at = avoidBand(band, top, segment.height);
    if (at + segment.height > CONTENT_BOTTOM + EPS) {
      if (placed.length <= 1) throw overflowSegment(at, segment.height);
      endPage();
      beginPage();
      if (segment.section !== undefined) {
        const heading = sectionSegment(t, segment.section);
        const headingTop = avoidBand(band, top, heading.height);
        const itemTop = avoidBand(band, headingTop + heading.height, segment.height);
        if (itemTop + segment.height > CONTENT_BOTTOM + EPS) throw overflowSegment(itemTop, segment.height);
        placed.push({ segment: heading, top: headingTop });
        top = headingTop + heading.height;
      }
      at = avoidBand(band, top, segment.height);
      if (at + segment.height > CONTENT_BOTTOM + EPS) throw overflowSegment(at, segment.height);
    }

    placed.push({ segment, top: at });
    top = at + segment.height;
  }
  endPage();
  return pages;
}

/* ---- 页脚与时钟 / Footer and clock ---- */

// 页脚无条件画分隔线与品牌标签，多页时标签带上页码；左侧文案只有给了才画。
// 字号 15、gray 0.45，不随档位缩放。
// The footer always paints the rule and the brand label, with the page number when there are
// several pages; the left text appears only when present. Size 15 and gray 0.45, never scaled.
function drawFooter(t: Typography, footer: string, page: number, totalPages: number): void {
  t.rule(MARGIN, CONTENT_WIDTH, FOOTER_LINE_TOP, 1, shade(0.7));
  const textTop = FOOTER_LINE_TOP + t.gap(10);
  if (footer !== "") {
    t.lineText(15, false, shade(0.45), "left", MARGIN, CONTENT_WIDTH * 0.72, textTop, footer);
  }
  const label = totalPages > 1 ? `小纸 Pico · ${page + 1} / ${totalPages}` : "小纸 Pico";
  t.lineText(15, false, shade(0.45), "right", MARGIN, CONTENT_WIDTH, textTop, label);
}

// 设备时钟矩形最后整块刷白：设备自己在那里画时间与日期。
// The device clock rectangle is flooded white last; the device paints time and date there.
function blankClock(t: Typography, clock: DashboardDeviceClock): void {
  const left = Math.max(0, Math.round(clock.rect.x));
  const top = Math.max(0, Math.round(clock.rect.y));
  const right = Math.min(CANVAS_WIDTH, Math.round(clock.rect.x + clock.rect.width));
  const bottom = Math.min(CANVAS_HEIGHT, Math.round(clock.rect.y + clock.rect.height));
  if (right <= left || bottom <= top) return;
  t.box(left, top, right - left, bottom - top, WHITE);
}

/* ---- 入口 / Entry ---- */

/// 把文档画成 1..8 页竖版灰度帧：每页自带页眉、页脚与页码，deviceClock 矩形在排版阶段避开。
/// 超过 8 页仍放不下时抛 `PaintError("overflow")`，不缩字号、不丢内容。
/// Paint the document into 1..8 portrait gray frames. Each page carries its own header, footer
/// and page number, and the deviceClock rectangle is avoided during layout. More than 8 pages
/// raises `PaintError("overflow")`; the type is never shrunk and content never dropped.
export function paintPages(doc: DashboardDocument, opts: PaintOptions = {}): Uint8Array[] {
  const family = opts.fontFamily ?? familyOrThrow();
  const scale = SCALES[doc.fontSize] ?? 1;
  const band = clockBand(doc.deviceClock);

  // 先用一块量布把页数定下来；绘制阶段复用同一套排版结果，不重复折行。
  // Measure on one canvas first; the drawing pass reuses the layout instead of wrapping again.
  const measureCtx = createCanvas(CANVAS_WIDTH, CANVAS_HEIGHT).getContext("2d");
  const pages = paginate(new Typography(measureCtx, family, scale), doc, band);
  if (pages.length > MAX_PAGES) {
    throw new PaintError(
      "overflow",
      `需要 ${pages.length} 页，上限 ${MAX_PAGES} / needs ${pages.length} pages, limit ${MAX_PAGES}`,
    );
  }

  return pages.map((placed, index) => {
    const ctx = createCanvas(CANVAS_WIDTH, CANVAS_HEIGHT).getContext("2d");
    // 白底：与 Swift makeContext 的整屏填充一致。/ White ground, as Swift's makeContext fills it.
    ctx.fillStyle = WHITE;
    ctx.fillRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);

    const typed = new Typography(ctx, family, scale);
    // 页脚不随档位缩放，因此用一份 scale 为 1 的排版器。
    // The footer never scales, so it paints through a scale-1 typesetter.
    const fixed = new Typography(ctx, family, 1);

    for (const item of placed) item.segment.paint(typed, item.top);
    drawFooter(fixed, doc.footer ?? "", index, pages.length);
    // 避让是排版阶段的事，这里只作防御：设备自己在那块矩形里画时间与日期。
    // Avoiding is layout's job; this is only a guard, since the device paints the clock itself.
    if (doc.deviceClock !== undefined) blankClock(fixed, doc.deviceClock);

    return readGray(ctx);
  });
}

/// 画第 1 页，语义是 `paintPages(doc)[0]`。/ Paint page 1; shorthand for `paintPages(doc)[0]`.
export function paintPage(doc: DashboardDocument, opts: PaintOptions = {}): Uint8Array {
  return paintPages(doc, opts)[0]!;
}

// 找字体；失败统一包成 PaintError("font")，让调用方只需认一种错误。
// Resolve the font; a failure becomes PaintError("font") so callers handle one error type.
function familyOrThrow(): string {
  try {
    return resolveFontFamily();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new PaintError("font", `字体查找失败 / font lookup failed: ${message}`);
  }
}

// 把画布读成灰度帧：绘制只用等值三通道，红通道就是灰度。
// Read the canvas back as a gray frame: painting uses equal channels, so red is the gray level.
function readGray(ctx: SKRSContext2D): Uint8Array {
  const { data } = ctx.getImageData(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
  const gray = new Uint8Array(CANVAS_WIDTH * CANVAS_HEIGHT);
  for (let index = 0; index < gray.length; index += 1) {
    gray[index] = data[index * 4]!;
  }
  return gray;
}
