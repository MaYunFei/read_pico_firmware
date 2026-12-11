/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：把 DashboardDocument 画成**一页**竖版 684×1216 灰度帧（每字节 0=黑、255=白）。
 * 只做单页排版与绘制；越界就报 overflow，不分页、不缩字号、不画页码。
 *
 * English: Paints a DashboardDocument into **one** portrait 684x1216 grayscale frame
 * (0 = black, 255 = white per byte). Single-page layout and drawing only; overflow raises an
 * error instead of paginating, shrinking the type or adding page numbers.
 *
 * 冻结：几何与字号照 companion/ReadPicoKit/Sources/ReadPicoKit/DashboardRenderer.swift；
 * 不改文档文字，不联网，不做横版、月历与时钟板。
 * Frozen: Geometry and type sizes follow DashboardRenderer.swift; it never edits the document's
 * text, never touches the network and never does landscape, calendar or clock boards.
 */

import { createCanvas, type SKRSContext2D } from "@napi-rs/canvas";

import { CANVAS_HEIGHT, CANVAS_WIDTH } from "./bits.js";
import type {
  DashboardBlock,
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

// 一页放不下就抛 overflow：不缩小字号，也不静默截断。
// Overflow raises instead of shrinking the type or silently truncating.
function ensureFits(top: number, height: number): void {
  if (top + height > CONTENT_BOTTOM + 0.001) {
    throw new PaintError(
      "overflow",
      `内容超出一页 / content does not fit one page: bottom ${Math.ceil(top + height)} > ${CONTENT_BOTTOM}`,
    );
  }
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

// 标题、副标题、updated、分隔线；返回下一块内容的起始 y。
// Title, subtitle, updated label and the rule; returns the y where content starts.
function drawHeader(t: Typography, doc: DashboardDocument, top: number): number {
  let y = top;
  if (doc.title !== "") {
    const lines = t.lines(44, true, doc.title, CONTENT_WIDTH);
    y += t.paragraph(44, true, 0, MARGIN, y, shade(0), lines);
  }
  if (doc.subtitle !== undefined && doc.subtitle !== "") {
    y += t.gap(8);
    const lines = t.lines(22, false, doc.subtitle, CONTENT_WIDTH);
    y += t.paragraph(22, false, 0, MARGIN, y, shade(0.3), lines);
  }
  if (doc.updated !== undefined && doc.updated !== "") {
    y += t.gap(6);
    y += t.lineText(17, false, shade(0.45), "right", MARGIN, CONTENT_WIDTH, y, doc.updated);
  }
  y += t.gap(18);
  const thickness = t.gap(3);
  ensureFits(y - thickness / 2, thickness);
  t.rule(MARGIN, CONTENT_WIDTH, y, thickness, shade(0));
  return y + thickness / 2 + t.gap(24);
}

/* ---- 区块 / Blocks ---- */

// 区块小标题：左侧小黑块 + 粗体标题。/ Block heading: a small black square plus bold text.
function drawSection(t: Typography, heading: string, top: number): number {
  const bar = t.gap(12);
  const height = Math.max(t.lineHeight(24, true), bar) + t.gap(12);
  ensureFits(top, height);
  t.box(MARGIN, top + t.gap(4), bar, bar, shade(0));
  t.lineText(24, true, shade(0), "left", MARGIN + bar + t.gap(10), CONTENT_WIDTH - bar - t.gap(10), top, heading);
  return top + height;
}

// 正文区块：按内容宽度折行。/ A text block, wrapped to the content width.
function drawText(t: Typography, body: string, top: number): number {
  const lines = t.lines(21, false, body, CONTENT_WIDTH);
  const height = t.blockHeight(21, false, 5, lines);
  ensureFits(top, height);
  return top + t.paragraph(21, false, 5, MARGIN, top, shade(0.12), lines);
}

// 清单一行：勾选框、主文字、右侧 detail 与行间细线。/ One checklist row.
function drawListRow(t: Typography, item: DashboardItem, top: number): number {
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
  const height = rowHeight + t.gap(5) + t.gap(10);
  ensureFits(top, height);

  t.paragraph(21, false, 3, textLeft, top, shade(item.done === true ? 0.48 : 0.1), lines);
  t.checkbox(item.done === true, MARGIN, top + (rowHeight - box) / 2, box);
  if (detail !== undefined) {
    const detailHeight = t.lineHeight(17, false);
    t.lineText(17, false, shade(0.42), "right", MARGIN, CONTENT_WIDTH, top + (rowHeight - detailHeight) / 2, detail);
  }
  t.rule(MARGIN, CONTENT_WIDTH, top + rowHeight + t.gap(5), Math.max(1, t.gap(1)), shade(0.76));
  return top + height;
}

// 卡片：白底黑边圆角块，标题 + 可选说明 + 右上角状态标签。/ One card.
function drawCard(t: Typography, item: DashboardItem, top: number): number {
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
  const height = cardHeight + t.gap(14);
  ensureFits(top, height);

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
  return top + height;
}

// 一个区块：可选小标题 + 本体，返回下一块的起始 y。
// One block: an optional heading plus its body; returns where the next block starts.
function drawBlock(t: Typography, block: DashboardBlock, top: number): number {
  let y = top;
  const heading = (block.heading ?? "").trim();
  if (heading !== "") y = drawSection(t, heading, y);
  switch (block.type) {
    case "text":
      return drawText(t, block.body, y);
    case "list":
      for (const item of block.items) y = drawListRow(t, item, y);
      return y;
    case "cards":
      for (const item of block.items) y = drawCard(t, item, y);
      return y;
    default:
      return y;
  }
}

/* ---- 页脚与时钟 / Footer and clock ---- */

// 页脚贴在 footerLineTop 上，不随档位缩放；没有页脚文字时整条带保持空白。
// The footer sits on footerLineTop and never scales; without footer text the whole band stays blank.
function drawFooter(t: Typography, footer: string): void {
  t.rule(MARGIN, CONTENT_WIDTH, FOOTER_LINE_TOP, 1, shade(0.7));
  const textTop = FOOTER_LINE_TOP + t.gap(10);
  t.lineText(15, false, shade(0.45), "left", MARGIN, CONTENT_WIDTH * 0.72, textTop, footer);
  t.lineText(15, false, shade(0.45), "right", MARGIN, CONTENT_WIDTH, textTop, "小纸 Pico");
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

/// 画一页（本卡只支持第 1 页）：标题 / 副标题 / updated / 各区块 / 页脚文字。
/// 内容画到 contentBottom 以下放不下时抛 PaintError("overflow")。
/// Paint one page (page 1 only in this card): title, subtitle, updated label, the blocks in
/// order and the footer text. Content that would pass contentBottom raises PaintError("overflow").
export function paintPage(doc: DashboardDocument, opts: PaintOptions = {}): Uint8Array {
  const family = opts.fontFamily ?? familyOrThrow();
  const scale = SCALES[doc.fontSize] ?? 1;

  const canvas = createCanvas(CANVAS_WIDTH, CANVAS_HEIGHT);
  const ctx = canvas.getContext("2d");
  // 白底：与 Swift makeContext 的整屏填充一致。/ White ground, as Swift's makeContext fills it.
  ctx.fillStyle = WHITE;
  ctx.fillRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);

  const typed = new Typography(ctx, family, scale);
  // 页脚不随档位缩放，因此用一份 scale 为 1 的排版器。
  // The footer never scales, so it paints through a scale-1 typesetter.
  const fixed = new Typography(ctx, family, 1);

  let top = drawHeader(typed, doc, TOP_MARGIN);
  doc.blocks.forEach((block, index) => {
    // 块尾间距在下一块之前补上，文档末尾不留空档。
    // The tail gap goes before the next block, so the document never ends with a gap.
    if (index > 0) top += typed.gap(BLOCK_TAIL_GAP);
    top = drawBlock(typed, block, top);
  });
  if (doc.footer !== undefined && doc.footer !== "") drawFooter(fixed, doc.footer);
  if (doc.deviceClock !== undefined) blankClock(fixed, doc.deviceClock);

  return readGray(ctx);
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
