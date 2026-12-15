/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：把横版 1216×684 灰度帧（每字节 0=黑、255=白）画成两栏：顶部通栏「日期 / 周几 / 农历 / 胶囊」、
 * 左栏「时间 / 天气」与右栏「名言 / 今日任务」，并给出设备端时钟矩形与字号。天气图标画矢量图形，
 * 不依赖字体字形。不联网、不改文字。
 *
 * English: Paints the landscape 1216x684 grayscale frame (0 = black, 255 = white per byte) with a
 * top bar (date / weekday / lunar / capsule), time and weather on the left, the quote and today's
 * tasks on the right. It also reports the device clock rectangle and sizes. The weather icon is
 * vector art, never a font glyph. No network, no text edits.
 *
 * 冻结：几何、字号与配色照 B-48 栅格（docs/local/ui-mock/B-48-em185.png）与本卡数值；
 * 取舍见 docs/adr/0005-clock-board-landscape.md 与 docs/adr/0012-clock-time-only-date-px-zero.md。
 * date_px = 0 表示设备只画时间，日期改由顶栏服务端画；不重新设计版式，不改 `paint.ts`。
 * Frozen: Geometry, type sizes and colours follow the B-48 grid (docs/local/ui-mock/B-48-em185.png)
 * and this task's numbers; trade-offs live in docs/adr/0005-clock-board-landscape.md and
 * docs/adr/0012-clock-time-only-date-px-zero.md. date_px = 0 means the device paints only the
 * time, and the date moves to the server-painted top bar; the layout is never redesigned and
 * `paint.ts` is never touched.
 */

import { createCanvas, type SKRSContext2D } from "@napi-rs/canvas";

import type { DashboardBlock } from "./document.js";
import { resolveFontFamily, resolveSerifFamily } from "./fonts.js";
import type { AlmanacSegment } from "./lunar.js";
import type { Quote } from "./quotes.js";
import type { WeatherSymbol } from "../weather.js";

/// 看板要画的天气：温度、当日区间、中文短句、符号与地名。
/// The weather the board paints: temperature, daily range, Chinese summary, symbol and place.
export interface ClockWeather {
  /// 当前温度（°C，整数）。/ Current temperature in whole °C.
  temperature: number;
  /// 当日最高（°C，整数）。/ Daily high in whole °C.
  high: number;
  /// 当日最低（°C，整数）。/ Daily low in whole °C.
  low: number;
  /// 中文短句，如「小雨」。/ Chinese summary such as 小雨.
  code: string;
  /// 图形名；渲染层按名字画矢量图形。/ The art name; the renderer draws the vector art from it.
  symbol: WeatherSymbol;
  /// 地名 / place name.
  place: string;
}

/// 画一帧横版时钟看板所需的输入。/ Everything one landscape clock-board frame needs.
export interface ClockBoardInput {
  /// 毫秒时间戳 / milliseconds since the epoch.
  now: number;
  /// 时区，固定传 "Asia/Shanghai" / the time zone, always "Asia/Shanghai".
  timezone: string;
  /// 天气；缺失时画「—」与「未知」，不抛错。/ Weather; null paints「—」and「未知」instead of raising.
  weather: ClockWeather | null;
  /// 名言；null 时整段按一行高度占位，不画字。/ The quote; null keeps one line's height, blank.
  quote: Quote | null;
  /// 今日任务计划；空计划画一行「今天没有到期的事」。/ Today's plan; an empty one still says so.
  plan: ClockTaskPlan;
  /// true = 把时间与日期画进矩形（预览用）；false = 该矩形留白，交给设备自走时。
  /// True paints the time and date into the rect (preview); false leaves it blank for the device.
  paintClock: boolean;
  /// 时钟矩形下方那一行农历与节日；缺省不画（与 M21 逐字节相同）。
  /// The lunar/festival line under the clock rectangle; absent paints nothing (M21 byte for byte).
  almanac?: readonly AlmanacSegment[];
}

/// 定稿常量，数值照 B-48 栅格。/ Finished constants, values from the B-48 grid.
export const CLOCK_BOARD: Readonly<{
  width: 1216;
  height: 684;
  margin: 40;
  leftWidth: 545;
  rightLeft: 622;
  timeSize: 185;
  topBarHeight: 64;
  topRule: 2;
  columnGap: 36;
  dateSize: 36;
  iconBox: 84;
  temperatureSize: 84;
  weatherSize: 30;
  rangeSize: 24;
  placeSize: 24;
  quoteSize: 34;
  authorSize: 20;
  taskHeadingSize: 20;
  taskSize: 26;
  taskBox: 20;
  dueSize: 20;
  minimumSize: 20;
  weatherRowGap: 18;
  weatherStackGap: 6;
  quoteLineSpacing: 10;
  quoteAuthorGap: 12;
  taskRowGap: 10;
  ruleGap: 14;
  headingGap: 12;
  dueWidth: 118;
}> = {
  width: 1216,
  height: 684,
  margin: 40,
  leftWidth: 545,
  rightLeft: 622,
  timeSize: 185,
  topBarHeight: 64,
  topRule: 2,
  columnGap: 36,
  // dateSize 保留给 T-087 / 旧输入；本帧 datePx = 0。
  // dateSize stays for T-087 / old input; this frame reports datePx = 0.
  dateSize: 36,
  iconBox: 84,
  temperatureSize: 84,
  weatherSize: 30,
  rangeSize: 24,
  placeSize: 24,
  quoteSize: 34,
  authorSize: 20,
  taskHeadingSize: 20,
  taskSize: 26,
  taskBox: 20,
  dueSize: 20,
  minimumSize: 20,
  weatherRowGap: 18,
  weatherStackGap: 6,
  quoteLineSpacing: 10,
  quoteAuthorGap: 12,
  taskRowGap: 10,
  ruleGap: 14,
  headingGap: 12,
  dueWidth: 118,
};

/// 设备端时钟矩形与字号（横版逻辑坐标，左上原点）。/ Device clock rect and sizes.
export interface ClockRect {
  x: number;
  y: number;
  width: number;
  height: number;
  timePx: number;
  datePx: number;
  dateGap: number;
}

// 天气右侧三行文字的左边界最多贴到这条线：左栏右边留 120 给它们。
// The weather stack's left edge never passes this line: the column keeps 120 for the three lines.
const STACK_RESERVE = 120;
// 三行文字的最小宽度，太窄时不再压缩。/ The stack never gets narrower than this.
const STACK_MIN_WIDTH = 90;
// 安全阀，不是排版依据：右栏能放几行由 `layout()` 按高度定，这里只防呆。
// A safety valve, never a layout rule: `layout()` decides by height, this only stops runaway input.
const TASK_LIMIT = 12;
// 一天的毫秒数；日序号按它换算。/ Milliseconds in a day, the unit of the day number.
const DAY_MS = 86_400_000;
const WHITE = "rgb(255, 255, 255)";

// 星期表，索引就是 getUTCDay() 的值。/ The weekday table, indexed by getUTCDay().
const WEEKDAYS: readonly string[] = ["日", "一", "二", "三", "四", "五", "六"];

// 0..1 的灰度转等值三通道颜色，与 paint.ts 的 shade() 同义：值越大越白。
// A 0..1 gray becomes an equal-channel colour, the same meaning as paint.ts's shade(): larger is whiter.
function shade(value: number): string {
  const level = Math.round(Math.min(1, Math.max(0, value)) * 255);
  return `rgb(${level}, ${level}, ${level})`;
}

/* ---- 字体与绘制原语 / Fonts and painting ---- */

// 中文避头：标点不放行首。/ Chinese line-start prohibition: these never open a line.
const NO_LINE_START = "。，、；：？！）》」』】·…—";

// 断点后若紧跟禁则字符，右移一位把它留在上一行（最多两次）。
// If the break lands right before a prohibited character, shift it one char right (twice at most).
export function shiftBreak(chars: readonly string[], breakAt: number): number {
  let at = breakAt;
  for (let step = 0; step < 2; step += 1) {
    const next = chars[at];
    if (next === undefined || !NO_LINE_START.includes(next)) break;
    at += 1;
  }
  return at;
}

// 一份字体家族的字体、度量与绘制；本帧只有一个档位，所以没有 scale 参数。
// Fonts, metrics and painting for one family; this frame has one type scale, so there is no scale.
class Painter {
  constructor(
    private readonly ctx: SKRSContext2D,
    private readonly family: string,
  ) {}

  // 天气图标直接下笔的画布句柄；图标不走字形，不需要字体度量。
  // The canvas handle the weather icons paint into; they use no glyph, so no font metrics.
  get context(): SKRSContext2D {
    return this.ctx;
  }
  // 拼一份 font 简写；家族名可能带空格，用引号包住。
  // Build a font shorthand; the family may contain spaces, so it is quoted.
  font(base: number, bold: boolean): string {
    return `${bold ? "700" : "400"} ${base.toFixed(2)}px "${this.family}"`;
  }

  // 行高取字体自身上下沿向上取整，与 Swift 的 lineHeight 同义。
  // The line height is the font's own extent, rounded up, as in Swift's lineHeight.
  lineHeight(base: number, bold: boolean): number {
    const { ascent, descent } = this.extent(base, bold);
    return Math.ceil(ascent + descent);
  }

  // 基线到行顶的距离；行内落字用。/ Distance from the line top to the baseline.
  ascent(base: number, bold: boolean): number {
    return this.extent(base, bold).ascent;
  }

  // 单行宽度；单行不做折行。/ Width of one line; single lines never wrap.
  width(base: number, bold: boolean, text: string): number {
    this.ctx.font = this.font(base, bold);
    return this.ctx.measureText(text).width;
  }

  // 单行真实墨迹框：基线度量缺省时回退到字体上沿与行高差。
  // The real ink box of one line; missing metrics fall back to the font's ascent and line height.
  inkMetrics(
    base: number,
    bold: boolean,
    text: string,
  ): { left: number; right: number; ascent: number; descent: number; width: number } {
    this.ctx.font = this.font(base, bold);
    const metrics = this.ctx.measureText(text);
    const ascent = Number.isFinite(metrics.actualBoundingBoxAscent)
      ? metrics.actualBoundingBoxAscent
      : this.ascent(base, bold);
    const descent = Number.isFinite(metrics.actualBoundingBoxDescent)
      ? metrics.actualBoundingBoxDescent
      : this.lineHeight(base, bold) - this.ascent(base, bold);
    const left = Number.isFinite(metrics.actualBoundingBoxLeft) ? metrics.actualBoundingBoxLeft : 0;
    const right = Number.isFinite(metrics.actualBoundingBoxRight) ? metrics.actualBoundingBoxRight : metrics.width;
    return { left, right, ascent, descent, width: right + left };
  }

  // 单行落字并返回行高；放不下就截断加省略号，与 paint.ts 的 lineText 同义。
  // Paints one line and returns its height; text that does not fit is truncated with an ellipsis,
  // the same rule as paint.ts's lineText.
  lineText(
    text: string,
    base: number,
    bold: boolean,
    color: string,
    left: number,
    top: number,
    width: number,
    align: "left" | "right",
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

  // 实心矩形；留白时钟矩形用它。/ A filled rectangle, used to blank the clock rectangle.
  box(left: number, top: number, width: number, height: number, color: string): void {
    this.ctx.fillStyle = color;
    this.ctx.fillRect(left, top, width, height);
  }

  // 圆角填充；顶部通栏右侧胶囊用它。/ A rounded filled box, used by the top bar capsule.
  roundedBox(left: number, top: number, width: number, height: number, radius: number, color: string): void {
    const ctx = this.ctx;
    const r = Math.min(radius, width / 2, height / 2);
    ctx.save();
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(left + r, top);
    ctx.lineTo(left + width - r, top);
    ctx.arcTo(left + width, top, left + width, top + r, r);
    ctx.lineTo(left + width, top + height - r);
    ctx.arcTo(left + width, top + height, left + width - r, top + height, r);
    ctx.lineTo(left + r, top + height);
    ctx.arcTo(left, top + height, left, top + height - r, r);
    ctx.lineTo(left, top + r);
    ctx.arcTo(left, top, left + r, top, r);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  // 空心方框；描边向内收，方框外沿仍落在 left..left+side 之间。radius > 0 时画圆角。
  // An outlined box; the stroke is inset so its outer edge stays within left..left+side.
  // A positive radius rounds its corners.
  strokeBox(left: number, top: number, side: number, color: string, lineWidth: number, radius = 0): void {
    const ctx = this.ctx;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = lineWidth;
    const inset = lineWidth / 2;
    const x = left + inset;
    const y = top + inset;
    const size = side - lineWidth;
    if (radius <= 0) {
      ctx.strokeRect(x, y, size, size);
    } else {
      const r = Math.min(radius, size / 2);
      ctx.beginPath();
      ctx.moveTo(x + r, y);
      ctx.lineTo(x + size - r, y);
      ctx.arcTo(x + size, y, x + size, y + r, r);
      ctx.lineTo(x + size, y + size - r);
      ctx.arcTo(x + size, y + size, x + size - r, y + size, r);
      ctx.lineTo(x + r, y + size);
      ctx.arcTo(x, y + size, x, y + size - r, r);
      ctx.lineTo(x, y + r);
      ctx.arcTo(x, y, x + r, y, r);
      ctx.closePath();
      ctx.stroke();
    }
    ctx.restore();
  }

  // 勾：沿方框内侧的对角线画两道短划。/ The tick: two short strokes along the box's diagonal.
  checkMark(left: number, top: number, side: number, color: string, lineWidth: number): void {
    const ctx = this.ctx;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = lineWidth;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.beginPath();
    ctx.moveTo(left + side * 0.22, top + side * 0.52);
    ctx.lineTo(left + side * 0.42, top + side * 0.76);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(left + side * 0.42, top + side * 0.76);
    ctx.lineTo(left + side * 0.8, top + side * 0.24);
    ctx.stroke();
    ctx.restore();
  }

  // 单行末尾强制加省略号并收进宽度：折行封顶后的最后一行用它。
  // Force a trailing ellipsis on one line and fit the width; used for the last line after the
  // row cap.
  ellipsis(base: number, bold: boolean, text: string, width: number): string {
    const ctx = this.ctx;
    ctx.font = this.font(base, bold);
    const chars = Array.from(text);
    let shown = `${chars.join("")}…`;
    while (chars.length > 0 && ctx.measureText(shown).width > width) {
      chars.pop();
      shown = `${chars.join("")}…`;
    }
    return shown;
  }

  // 按可用宽度累加字符折行：只在字符边界断，有空格时优先断在空格，与 paint.ts 的 lines 同义。
  // Wrap by accumulating character widths, breaking only between characters and preferring the
  // last space, the same rule as paint.ts's lines.
  lines(base: number, bold: boolean, text: string, maxWidth: number): string[] {
    if (text === "") return [];
    const ctx = this.ctx;
    const result: string[] = [];
    ctx.font = this.font(base, bold);
    for (const paragraph of text.split("\n")) {
      const chars = Array.from(paragraph);
      const widths = chars.map((ch) => ctx.measureText(ch).width);
      let start = 0;
      let used = 0;
      let lastSpace = -1;
      for (let index = 0; index < chars.length; index += 1) {
        if (used + widths[index]! > maxWidth && index > start) {
          const breakAt = lastSpace > start ? lastSpace : index;
          // 断点落在禁则字符前就右移，把这个标点留在上一行。
          // A break landing before a prohibited mark shifts right, keeping the mark on the previous line.
          const cut = shiftBreak(chars, breakAt);
          result.push(chars.slice(start, cut).join("").trimEnd());
          start = lastSpace > start ? breakAt + 1 : cut;
          used = 0;
          lastSpace = -1;
          // 右移带走的字符已经落在上一行，下一轮从它之后继续，别再累加它们。
          // The characters the shift took are already on the previous line; resume after them.
          if (cut > index) {
            index = cut - 1;
            continue;
          }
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
  blockHeight(base: number, bold: boolean, spacing: number, lines: readonly string[]): number {
    if (lines.length === 0) return 0;
    return lines.length * this.lineHeight(base, bold) + (lines.length - 1) * spacing;
  }

  // 把已经折好的行画出来，返回总高度。/ Paint pre-wrapped lines and return their height.
  paragraph(
    base: number,
    bold: boolean,
    spacing: number,
    left: number,
    top: number,
    color: string,
    lines: readonly string[],
  ): number {
    const ctx = this.ctx;
    const lineHeight = this.lineHeight(base, bold);
    const ascent = this.ascent(base, bold);
    const step = lineHeight + spacing;
    ctx.save();
    ctx.font = this.font(base, bold);
    ctx.fillStyle = color;
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
    lines.forEach((line, index) => {
      if (line === "") return;
      ctx.fillText(line, left, top + index * step + ascent);
    });
    ctx.restore();
    return this.blockHeight(base, bold, spacing, lines);
  }

  // 字体自身上下沿；量不到时按 0.8 / 0.2 的比例回退，排版不会因缺失度量而塌掉。
  // The font's own ascent and descent; a missing measurement falls back to 0.8 / 0.2 so the
  // layout never collapses.
  private extent(base: number, bold: boolean): { ascent: number; descent: number } {
    this.ctx.font = this.font(base, bold);
    const metrics = this.ctx.measureText("Hg中");
    const ascent = Number.isFinite(metrics.fontBoundingBoxAscent)
      ? metrics.fontBoundingBoxAscent
      : base * 0.8;
    const descent = Number.isFinite(metrics.fontBoundingBoxDescent)
      ? metrics.fontBoundingBoxDescent
      : base * 0.2;
    return { ascent, descent };
  }
}

/* ---- 时间与日期文案 / Time and date text ---- */

// 按给定时区把毫秒拆成字段；Intl 只供数字，文案在下面自己拼。
// Splits milliseconds into fields in the given zone; Intl supplies the numbers, the wording is
// assembled below.
function zoneFields(
  now: number,
  timezone: string,
): { year: number; month: number; day: number; hour: number; minute: number } {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const fields: Record<string, number> = {};
  for (const part of formatter.formatToParts(new Date(now))) {
    if (part.type === "literal") continue;
    fields[part.type] = Number(part.value);
  }
  return {
    year: fields.year ?? 0,
    month: fields.month ?? 0,
    day: fields.day ?? 0,
    hour: fields.hour ?? 0,
    minute: fields.minute ?? 0,
  };
}

// 两位数，缺位补零。/ Two digits, zero-padded.
function two(value: number): string {
  return String(value).padStart(2, "0");
}

/// `HH:MM`：24 小时、两位数，按 `timezone` 取，不看本机时区。
/// `HH:MM`: 24-hour and two digits, read in `timezone` rather than the host's zone.
export function clockTimeText(now: number, timezone: string): string {
  const fields = zoneFields(now, timezone);
  return `${two(fields.hour)}:${two(fields.minute)}`;
}

// 星期由当地年月日推出：把它当成 UTC 日期，取 UTCDay 就与当地星期对齐。
// The weekday comes from the local date: treat it as a UTC date, and getUTCDay matches it.
function localWeekday(fields: { year: number; month: number; day: number }): string {
  return WEEKDAYS[new Date(Date.UTC(fields.year, fields.month - 1, fields.day)).getUTCDay()] ?? "";
}

/// `2026 年 12 月 13 日 · 周日`，按 `timezone` 取。/ The date line, read in `timezone`.
export function clockDateText(now: number, timezone: string): string {
  const fields = zoneFields(now, timezone);
  return `${fields.year} 年 ${fields.month} 月 ${fields.day} 日 · 周${localWeekday(fields)}`;
}

/// `2026.12.14`，按 `timezone` 取。/ The compact date, read in `timezone`.
export function compactDateText(now: number, timezone: string): string {
  const fields = zoneFields(now, timezone);
  return `${fields.year}.${two(fields.month)}.${two(fields.day)}`;
}

/* ---- 今日任务 / Today's tasks ---- */

/// 某一条今日任务。/ One of today's tasks.
export interface ClockTask {
  text: string;
  done: boolean;
  /// 到期文案，已格式化（如「今天」「12-15」）；空串则不画。/ Already formatted; empty hides it.
  due: string;
}

/// 今日任务计划：标题、要画的行、其余计数；行数由排版按高度再砍。
/// Today's plan: the heading, the rows to paint and the count of the rest; the layout trims again.
export interface ClockTaskPlan {
  /// 小标题，如「今日 · 3 项」，项数是总数。/ The heading, for example「今日 · 3 项」; the count is the total.
  heading: string;
  /// 准备画的行；实际画几行由排版按高度定。
  /// The rows to paint; how many actually fit is the layout's decision.
  shown: ClockTask[];
  /// 超出的条数；0 表示没有。/ How many rows are left; 0 means none.
  remaining: number;
}

// 一个截止日：日序号与月、日（月与日直接进到期文案）。
// A deadline: its day number plus the month and day the due label needs.
interface DueDay {
  dayNumber: number;
  month: number;
  day: number;
}

// 按给定时区把毫秒归到当天，返回自 1970-01-01 起的日序号。
// Reduce milliseconds to the day in the given zone and return its day number since 1970-01-01.
function localDayNumber(now: number, timezone: string): number {
  const fields = zoneFields(now, timezone);
  return Math.floor(Date.UTC(fields.year, fields.month - 1, fields.day) / DAY_MS);
}

// 只认字串开头的日期部分（`yyyy-MM-dd`，也可带时间）；解析不出或日历回卷则视为没有截止日。
// Only the leading date part is read (`yyyy-MM-dd`, a time may follow); an unparseable or
// rolling-over date counts as no deadline.
function parseDueDay(raw: string | undefined): DueDay | null {
  if (raw === undefined) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})/u.exec(raw.trim());
  if (match === null) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const midnight = Date.UTC(year, month - 1, day);
  const rolled = new Date(midnight);
  // 2 月 31 日这类写法会被日历推到下个月，当作解析失败。
  // A date such as 31 February rolls into the next month, so it counts as unparseable.
  if (rolled.getUTCFullYear() !== year || rolled.getUTCMonth() !== month - 1 || rolled.getUTCDate() !== day) {
    return null;
  }
  return { dayNumber: Math.floor(midnight / DAY_MS), month, day };
}

/// 从看板文档挑今天的活：只看第一个清单区块，未完成且到期不晚于今天。
/// Pick today's work from the first checklist block: not done and due on or before today.
export function todayPlan(
  blocks: readonly DashboardBlock[],
  now: number,
  timezone: string,
): ClockTaskPlan {
  const block = blocks.find(
    (candidate): candidate is Extract<DashboardBlock, { type: "list" }> => candidate.type === "list",
  );
  if (block === undefined) {
    return { heading: "今日", shown: [], remaining: 0 };
  }
  const today = localDayNumber(now, timezone);
  const matched: Array<{ task: ClockTask; dayNumber: number; order: number }> = [];
  block.items.forEach((item, order) => {
    if (item.done === true) return;
    const due = parseDueDay(item.due);
    if (due === null || due.dayNumber > today) return;
    matched.push({
      task: {
        text: item.text,
        done: false,
        due: due.dayNumber === today ? "今天" : `${due.month}-${due.day}`,
      },
      dayNumber: due.dayNumber,
      order,
    });
  });
  // 到期早的在前；同一天沿用清单自己的顺序（order 已保证稳定）。
  // Earlier deadlines first; the same day keeps the checklist's own order (order keeps it stable).
  matched.sort((left, right) => (left.dayNumber === right.dayNumber ? left.order - right.order : left.dayNumber - right.dayNumber));
  const shown = matched.slice(0, TASK_LIMIT).map((row) => row.task);
  return {
    heading: `今日 · ${matched.length} 项`,
    shown,
    remaining: Math.max(matched.length - TASK_LIMIT, 0),
  };
}

/* ---- 左栏几何 / Left column geometry ---- */

// 天气段里右侧三行的高度：30 粗、24、24，行间各 6。
// The height of the weather stack: 30 bold, 24 and 24, with 6 between them.
function weatherStackHeight(painter: Painter): number {
  return (
    painter.lineHeight(CLOCK_BOARD.weatherSize, true) +
    CLOCK_BOARD.weatherStackGap +
    painter.lineHeight(CLOCK_BOARD.rangeSize, false) +
    CLOCK_BOARD.weatherStackGap +
    painter.lineHeight(CLOCK_BOARD.placeSize, false)
  );
}

// 天气段高度：图标方框、温度行与右侧三行里最高的一个。
// The weather segment height: the tallest of the icon box, the temperature line and the stack.
function weatherHeight(painter: Painter): number {
  return Math.max(
    CLOCK_BOARD.iconBox,
    painter.lineHeight(CLOCK_BOARD.temperatureSize, true),
    weatherStackHeight(painter),
  );
}

// 时间字号：宽度超出左栏就按 2 px 步进收到 minimumSize 为止，与 Swift 的 clockBoardSizes 同义。
// The time size: step 2 px down to minimumSize until it fits the left column, as clockBoardSizes does.
function fitTimeSize(painter: Painter, time: string): number {
  let size: number = CLOCK_BOARD.timeSize;
  while (size > CLOCK_BOARD.minimumSize && painter.width(size, true, time) > CLOCK_BOARD.leftWidth) {
    size -= 2;
  }
  return size;
}

// 顶部通栏的间距、胶囊尺寸与配色；数值照 B-48 栅格。
// Top bar gaps, capsule size and colours; values from the B-48 grid.
const TOP_SMALL_SIZE = 26;
const TOP_CAPSULE_SIZE = 24;
const TOP_TEXT_GAP = 12;
const TOP_CAPSULE_HEIGHT = 44;
const TOP_CAPSULE_RADIUS = 22;
const TOP_CAPSULE_PAD = 16;
const TOP_CAPSULE_GAP = 16;
const SEGMENT_SEPARATOR = " · ";
const TOP_DATE_COLOR = shade(0); // #000000
const TOP_WEEKDAY_COLOR = shade(68 / 255); // #444444
const TOP_LUNAR_COLOR = shade(102 / 255); // #666666
const TOP_RULE_COLOR = shade(34 / 255); // #222222
const TOP_CAPSULE_FILL = shade(234 / 255); // #EAEAEA
const TOP_CAPSULE_TEXT_COLOR = shade(34 / 255); // #222222

// 一帧的排版结果：矩形、文案与各段落点；绘制只读这一份。
// The layout of one frame: the rectangle, texts and segment tops; painting reads only this.
interface ClockLayout {
  rect: ClockRect;
  // 农历行基线保留字段；顶栏接管后恒为 null。/ Reserved almanac baseline; null once the top bar owns it.
  almanacBaseline: number | null;
  topRuleY: number;
  topBarBaseline: number;
  topDateText: string;
  topDateLeft: number;
  topDateWidth: number;
  topWeekdayText: string;
  topWeekdayLeft: number;
  topLunarText: string;
  topLunarLeft: number;
  topLunarWidth: number;
  topCapsuleText: string;
  topCapsuleLeft: number;
  topCapsuleTop: number;
  topCapsuleWidth: number;
  time: string;
  timeSize: number;
  weatherRuleY: number;
  weatherTop: number;
  quoteSize: number;
  quoteLines: string[];
  quoteTop: number;
  quoteAuthorTop: number;
  tasksRuleY: number;
  tasksTop: number;
  // 实际要画的任务计划：行数已在排版里按高度砍过。
  // The plan to paint: its row count has already been trimmed to the height here.
  plan: ClockTaskPlan;
}

// 顶栏用的农历段拆分：首段给左侧，其余用分隔符连成右侧胶囊。
// Split the almanac for the top bar: the first segment goes left, the rest join the right capsule.
function topBarAlmanac(segments: readonly AlmanacSegment[] | undefined): { lunar: string; capsule: string } {
  const texts = (segments ?? []).map((segment) => segment.text).filter((text) => text !== "");
  return { lunar: texts[0] ?? "", capsule: texts.slice(1).join(SEGMENT_SEPARATOR) };
}

// 按高度挑能放下的任务行数：从最长的计划往下试，取第一个放得下的。
// Pick the row count that fits: try the full plan downwards and take the first one that fits.
function fitTasks(
  painter: Painter,
  input: ClockBoardInput,
  heading: string,
  total: number,
  available: number,
): ClockTaskPlan {
  // 极限情况（连一行都放不下）也只用一份行数而不是原来的计划，免得越界。
  // The extreme case (not even one row fits) keeps this row-less plan instead of the input one.
  let chosen: ClockTaskPlan = { heading, shown: [], remaining: total };
  for (let fit = Math.min(input.plan.shown.length, TASK_ROWS_MAX); fit >= 0; fit -= 1) {
    const candidate: ClockTaskPlan = {
      heading,
      shown: input.plan.shown.slice(0, fit),
      remaining: total - fit,
    };
    if (tasksHeight(painter, candidate) <= available) {
      chosen = candidate;
      break;
    }
  }
  return chosen;
}

// 排版：固定分区同源，绘制时不再另算一套。
// Layout: fixed partitions from one pass, so painting never recomputes.
function layout(painter: Painter, input: ClockBoardInput, quotePainter: Painter = painter): ClockLayout {
  const time = clockTimeText(input.now, input.timezone);
  const timeSize = fitTimeSize(painter, time);
  const topRuleY = CLOCK_BOARD.margin + CLOCK_BOARD.topBarHeight;
  const bodyTop = topRuleY + CLOCK_BOARD.topRule;

  const rect: ClockRect = {
    x: CLOCK_BOARD.margin,
    y: bodyTop,
    width: CLOCK_BOARD.leftWidth,
    height: COMMON_RULE_Y - bodyTop,
    timePx: Math.round(timeSize),
    datePx: 0,
    dateGap: 0,
  };
  const weatherRuleY = COMMON_RULE_Y;
  const weatherTop = COMMON_RULE_Y + Math.max((BOTTOM - COMMON_RULE_Y - weatherHeight(painter)) / 2, 0);

  // 顶部通栏：左侧日期 / 周几 / 农历，右侧胶囊；基线与宽度都在这里算好。
  // Top bar: date / weekday / lunar on the left, capsule on the right; baseline and widths are
  // computed here.
  const fields = zoneFields(input.now, input.timezone);
  const topDateText = compactDateText(input.now, input.timezone);
  const topWeekdayText = `周${localWeekday(fields)}`;
  const { lunar, capsule } = topBarAlmanac(input.almanac);
  const topLunarText = lunar === "" ? "" : `· ${lunar}`;
  const dateTop = CLOCK_BOARD.margin + (CLOCK_BOARD.topBarHeight - painter.lineHeight(CLOCK_BOARD.dateSize, true)) / 2;
  const topBarBaseline = dateTop + painter.ascent(CLOCK_BOARD.dateSize, true);
  const topDateWidth = painter.width(CLOCK_BOARD.dateSize, true, topDateText);
  const weekdayWidth = painter.width(TOP_SMALL_SIZE, false, topWeekdayText);
  const lunarWidth = topLunarText === "" ? 0 : painter.width(TOP_SMALL_SIZE, false, topLunarText);
  const topDateLeft = CLOCK_BOARD.margin;
  const topWeekdayLeft = topDateLeft + topDateWidth + TOP_TEXT_GAP;
  const topLunarLeft = topWeekdayLeft + weekdayWidth + TOP_TEXT_GAP;
  const leftEnd = topLunarLeft + lunarWidth;
  const rightEdge = CLOCK_BOARD.width - CLOCK_BOARD.margin;
  const capsuleTextWidth = capsule === "" ? 0 : painter.width(TOP_CAPSULE_SIZE, false, capsule);
  const desiredCapsuleWidth = capsule === "" ? 0 : capsuleTextWidth + TOP_CAPSULE_PAD * 2;
  const maxCapsuleWidth = Math.max(rightEdge - leftEnd - TOP_CAPSULE_GAP, 0);
  const topCapsuleWidth = Math.min(desiredCapsuleWidth, maxCapsuleWidth);
  const topCapsuleLeft = rightEdge - topCapsuleWidth;
  const topCapsuleTop = CLOCK_BOARD.margin + (CLOCK_BOARD.topBarHeight - TOP_CAPSULE_HEIGHT) / 2;
  const topLunarWidth = Math.max(Math.min(lunarWidth, topCapsuleLeft - TOP_CAPSULE_GAP - topLunarLeft), 0);

  // 右栏：固定分区，名言与任务分别在自己区域内按高度缩排。
  // Right column: fixed regions; the quote and tasks shrink within their own areas.
  const quoteAuthorTop =
    COMMON_RULE_Y - QUOTE_AUTHOR_BOTTOM_GAP - painter.lineHeight(CLOCK_BOARD.authorSize, false);
  const quoteBodyAvailable = quoteAuthorTop - BODY_TOP - QUOTE_BODY_AUTHOR_GAP;
  const tasksRuleY = COMMON_RULE_Y;
  const tasksTop = TASKS_TOP;
  const tasksAvailable = Math.max(BOTTOM - tasksTop, 0);
  const total = input.plan.shown.length + input.plan.remaining;
  const heading = taskHeadingText(input.plan.heading);
  const tasks = fitTasks(painter, input, heading, total, tasksAvailable);
  let quoteSize: number = CLOCK_BOARD.quoteSize;
  let quoteLines = wrapQuote(quotePainter, input.quote, quoteSize);
  while (
    quoteSize > CLOCK_BOARD.minimumSize &&
    quotePainter.blockHeight(quoteSize, false, CLOCK_BOARD.quoteLineSpacing, quoteLines) > quoteBodyAvailable
  ) {
    quoteSize = Math.max(CLOCK_BOARD.minimumSize, quoteSize - 4);
    quoteLines = wrapQuote(quotePainter, input.quote, quoteSize);
  }
  const quoteBlockHeight = quotePainter.blockHeight(
    quoteSize,
    false,
    CLOCK_BOARD.quoteLineSpacing,
    quoteLines,
  );
  const quoteTop = BODY_TOP + Math.max((quoteBodyAvailable - quoteBlockHeight) / 2, 0);

  return {
    rect,
    almanacBaseline: null,
    topRuleY,
    topBarBaseline,
    topDateText,
    topDateLeft,
    topDateWidth,
    topWeekdayText,
    topWeekdayLeft,
    topLunarText,
    topLunarLeft,
    topLunarWidth,
    topCapsuleText: capsule,
    topCapsuleLeft,
    topCapsuleTop,
    topCapsuleWidth,
    time,
    timeSize,
    weatherRuleY,
    weatherTop,
    quoteSize,
    quoteLines,
    quoteTop,
    quoteAuthorTop,
    tasksRuleY,
    tasksTop,
    plan: tasks,
  };
}

/// 只算版式，不画。/ Layout only, no painting.
export function clockBoardRect(input: ClockBoardInput, fontFamily?: string): ClockRect {
  return layout(measurePainter(fontFamily), input).rect;
}

// 量布：只取字体度量，不落一笔。/ A measuring canvas: metrics only, nothing painted.
function measurePainter(fontFamily?: string): Painter {
  const ctx = createCanvas(CLOCK_BOARD.width, CLOCK_BOARD.height).getContext("2d");
  return new Painter(ctx, fontFamily ?? resolveFontFamily());
}

/* ---- 天气图标 / Weather icon ---- */
// 图标全部是矢量路径：容器只装了 fonts-noto-cjk，天气字形没有形状，落笔就是豆腐。
// Every icon is a vector path: the container only ships fonts-noto-cjk, so a weather glyph has no
// shape and lands as tofu.
// 几何照 DashboardRenderer.swift 的 drawWeatherIcon 与它的五个子函数，只把左下原点换成左上：
// Swift 里离方框底边 k 的点，在这里是 top + side - k。
// The geometry follows drawWeatherIcon and its five helpers in DashboardRenderer.swift, converting
// only the bottom-left origin: a point k above the box floor in Swift is top + side - k here.

// 实心圆；太阳圆盘、云团与雪花点都用它。/ A filled disc for the sun, the cloud discs and the snow dots.
function fillCircle(ctx: SKRSContext2D, x: number, y: number, radius: number): void {
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, Math.PI * 2);
  ctx.fill();
}

// 太阳：圆盘加上八道射线，与 Swift 的 drawSun 同比例。
// The sun: a disc plus eight rays, the same proportions as Swift's drawSun.
function drawSun(ctx: SKRSContext2D, x: number, y: number, radius: number, rays: boolean): void {
  fillCircle(ctx, x, y, radius);
  if (!rays) return;
  ctx.lineWidth = Math.max(2, radius * 0.36);
  ctx.lineCap = "round";
  ctx.beginPath();
  for (let step = 0; step < 8; step += 1) {
    const angle = (step * Math.PI) / 4;
    const inner = radius * 1.45;
    const outer = radius * 2.0;
    ctx.moveTo(x + Math.cos(angle) * inner, y - Math.sin(angle) * inner);
    ctx.lineTo(x + Math.cos(angle) * outer, y - Math.sin(angle) * outer);
  }
  ctx.stroke();
}

// 云：一条平底加三团圆，全部按方框等比定位；图形简单到不会画错。
// A cloud: one flat base plus three discs, all placed proportionally inside the box; simple
// enough that it cannot go wrong.
function drawCloud(
  ctx: SKRSContext2D,
  left: number,
  top: number,
  width: number,
  height: number,
): void {
  // 平底占方框宽 92%、高 42%，自 0.58h 起；三团圆以平底的左沿与顶边为准。
  // The flat base covers 92% of the width and 42% of the height from 0.58h; the three discs are
  // measured from its left edge and its top.
  const baseLeft = left + width * 0.04;
  const baseTop = top + height * 0.58;
  ctx.fillRect(baseLeft, baseTop, width * 0.92, height * 0.42);
  const small = height * 0.62;
  const large = height * 0.86;
  const right = height * 0.68;
  fillCircle(ctx, baseLeft + width * 0.02 + small / 2, baseTop - height * 0.12, small / 2);
  fillCircle(ctx, baseLeft + width * 0.26 + large / 2, baseTop - height * 0.16, large / 2);
  fillCircle(ctx, baseLeft + width * 0.6 + right / 2, baseTop - height * 0.08, right / 2);
}

// 雨或雪：云下三条实心竖条或三个实心方块，只用矩形，不用线。
// Rain or snow: three solid bars or three solid squares under the cloud, rectangles only, no lines.
function drawPrecipitation(
  ctx: SKRSContext2D,
  left: number,
  top: number,
  side: number,
  snow: boolean,
): void {
  const barTop = top + side * (snow ? 0.82 : 0.8);
  const size = side * (snow ? 0.08 : 0.05);
  const height = side * (snow ? 0.08 : 0.14);
  for (const offset of [0.3, 0.5, 0.7]) {
    ctx.fillRect(left + side * offset, barTop, size, height);
  }
}

// 闪电：云下两个错开的实心矩形，只用矩形，不用线。
// A bolt: two staggered solid rectangles under the cloud, rectangles only, no lines.
function drawBolt(ctx: SKRSContext2D, left: number, top: number, side: number): void {
  ctx.fillRect(left + side * 0.52, top + side * 0.78, side * 0.07, side * 0.1);
  ctx.fillRect(left + side * 0.45, top + side * 0.86, side * 0.07, side * 0.1);
}

// 雾：三条圆头横线，与 Swift 的 drawFog 同比例。
// Fog: three round-capped bars, the same proportions as Swift's drawFog.
function drawFog(ctx: SKRSContext2D, left: number, top: number, side: number): void {
  ctx.lineWidth = Math.max(3, side * 0.06);
  ctx.lineCap = "round";
  ctx.beginPath();
  for (let index = 0; index < 3; index += 1) {
    const y = top + side * 0.32 + index * side * 0.19;
    ctx.moveTo(left + side * 0.14, y);
    ctx.lineTo(left + side * 0.86, y);
  }
  ctx.stroke();
}

/// 天气图标：按图形名画矢量形状，不落任何字形。
/// The weather icon: vector shapes from the art name, never a glyph.
function drawWeatherIcon(
  symbol: WeatherSymbol | null,
  left: number,
  top: number,
  side: number,
  ctx: SKRSContext2D,
): void {
  ctx.save();
  ctx.fillStyle = shade(0);
  ctx.strokeStyle = shade(0);
  switch (symbol) {
    case "clear":
      drawSun(ctx, left + side * 0.5, top + side * 0.5, side * 0.24, true);
      break;
    case "partlyCloudy":
      // Swift: center y = box.maxY - side * 0.66，即离方框底边 0.34 side；左上原点下是 top + 0.66 side。
      // Swift puts the centre 0.34 * side above the box floor, which is top + 0.66 * side here.
      drawSun(ctx, left + side * 0.36, top + side * 0.66, side * 0.15, true);
      drawCloud(ctx, left + side * 0.06, top + side * 0.36, side * 0.88, side * 0.62);
      break;
    case "cloudy":
      drawCloud(ctx, left, top + side * 0.18, side, side * 0.72);
      break;
    case "fog":
      drawFog(ctx, left, top, side);
      break;
    case "rain":
      drawCloud(ctx, left, top + side * 0.14, side, side * 0.6);
      drawPrecipitation(ctx, left, top, side, false);
      break;
    case "snow":
      drawCloud(ctx, left, top + side * 0.14, side, side * 0.6);
      drawPrecipitation(ctx, left, top, side, true);
      break;
    case "thunder":
      drawCloud(ctx, left, top + side * 0.14, side, side * 0.6);
      drawBolt(ctx, left, top, side);
      break;
    case null:
      // 没有天气：一条圆头横线，与 Swift 的 `.none` 分支同长同粗。
      // No weather: one round-capped bar, the same length and weight as Swift's `.none`.
      ctx.lineWidth = Math.max(3, side * 0.06);
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(left + side * 0.16, top + side * 0.5);
      ctx.lineTo(left + side * 0.84, top + side * 0.5);
      ctx.stroke();
      break;
  }
  ctx.restore();
}

/* ---- 天气段 / Weather segment ---- */

/// 天气区间文案：`6° ~ 18°`，负数之间也只留 ` ~ `；没有天气时一个破折号。
/// The weather range text: `6° ~ 18°`, negatives also keep ` ~ `; a single dash with no weather.
export function weatherRangeText(weather: ClockWeather | null): string {
  return weather === null ? "—" : `${weather.low}° ~ ${weather.high}°`;
}

// 天气段：图标、大字温度，右侧自上而下天气 / 区间 / 地名。
// The weather segment: icon, large temperature, then summary / range / place on its right.
function drawWeather(painter: Painter, weather: ClockWeather | null, top: number): void {
  const rowHeight = weatherHeight(painter);
  const symbol = weather === null ? null : weather.symbol;
  const temperatureText = weather === null ? "—" : `${weather.temperature}°`;
  const code = weather === null ? "未知" : weather.code;
  const range = weatherRangeText(weather);
  const place = weather === null ? "" : weather.place;

  // 图标：画在方框里，纵向居中；没有天气时画一条横线。
  // The icon is painted inside the box and centred vertically; no weather paints one bar.
  drawWeatherIcon(
    symbol,
    CLOCK_BOARD.margin,
    top + (rowHeight - CLOCK_BOARD.iconBox) / 2,
    CLOCK_BOARD.iconBox,
    painter.context,
  );

  const temperatureLeft = CLOCK_BOARD.margin + CLOCK_BOARD.iconBox + CLOCK_BOARD.weatherRowGap;
  const temperatureWidth = painter.width(CLOCK_BOARD.temperatureSize, true, temperatureText);
  painter.lineText(
    temperatureText,
    CLOCK_BOARD.temperatureSize,
    true,
    shade(0),
    temperatureLeft,
    top + (rowHeight - painter.lineHeight(CLOCK_BOARD.temperatureSize, true)) / 2,
    CLOCK_BOARD.margin + CLOCK_BOARD.leftWidth - temperatureLeft,
    "left",
  );

  const stackLeft = Math.min(
    temperatureLeft + temperatureWidth + CLOCK_BOARD.weatherRowGap,
    CLOCK_BOARD.margin + CLOCK_BOARD.leftWidth - STACK_RESERVE,
  );
  const stackWidth = Math.max(CLOCK_BOARD.margin + CLOCK_BOARD.leftWidth - stackLeft, STACK_MIN_WIDTH);
  let y = top + (rowHeight - weatherStackHeight(painter)) / 2;
  y += painter.lineText(code, CLOCK_BOARD.weatherSize, true, shade(0.08), stackLeft, y, stackWidth, "left");
  y += CLOCK_BOARD.weatherStackGap;
  y += painter.lineText(range, CLOCK_BOARD.rangeSize, false, shade(0.16), stackLeft, y, stackWidth, "left"); // 加深：温度区间太浅。/ Darkened: the range read too faint.
  y += CLOCK_BOARD.weatherStackGap;
  painter.lineText(place, CLOCK_BOARD.placeSize, false, shade(0.30), stackLeft, y, stackWidth, "left"); // 加深：地址太浅。/ Darkened: the place read too faint.
}

/* ---- 右栏几何 / Right column geometry ---- */

// B-48 栅格的固定几何：排版与绘制共用同一份常量。
// Fixed geometry from the B-48 grid, shared by layout and painting.
const BODY_TOP = CLOCK_BOARD.margin + CLOCK_BOARD.topBarHeight + CLOCK_BOARD.topRule; // 106
const BOTTOM = CLOCK_BOARD.height - CLOCK_BOARD.margin; // 644
const RIGHT_RIGHT = CLOCK_BOARD.width - CLOCK_BOARD.margin; // 1176
const COLUMN_LINE_X = CLOCK_BOARD.margin + CLOCK_BOARD.leftWidth; // 585
const COMMON_RULE_Y = 315;
const QUOTE_MAX_LINES = 3;
const QUOTE_GUTTER = 72;
const BODY_X = CLOCK_BOARD.rightLeft + QUOTE_GUTTER; // 694
const QUOTE_MARK_SIZE = 100;
const QUOTE_MARK_COLOR = shade(221 / 255); // #DDDDDD
const QUOTE_MARK_GAP = 8;
const QUOTE_AUTHOR_BOTTOM_GAP = 16;
const QUOTE_BODY_AUTHOR_GAP = 8;
const TASKS_TOP = COMMON_RULE_Y + 14; // 329
const TASK_ROWS_MAX = 6;
const TASK_ROW_HEIGHT = 46;
const TASK_BOX_RADIUS = 4;
const TASK_DUE_GAP = 12;
const RULE_COLOR = shade(187 / 255); // #BBBBBB
const TASK_SEPARATOR_COLOR = shade(226 / 255); // #E2E2E2

// 右栏宽度：622 到右边界 40。/ The right column, from 622 to the 40 margin.
function rightWidth(): number {
  return CLOCK_BOARD.width - CLOCK_BOARD.margin - CLOCK_BOARD.rightLeft;
}

/// 待办标题：固定「今日待办」，输入标题带「（数据过期）」时保留后缀。
/// The task heading: always「今日待办」, keeping a「（数据过期）」suffix from the input heading.
export function taskHeadingText(heading: string): string {
  return heading.includes("（数据过期）") ? "今日待办（数据过期）" : "今日待办";
}

/// 右上角待办计数：两位数，不足补零。/ The task count: two digits, zero-padded.
export function taskCountText(total: number, shown: number): string {
  if (total <= TASK_ROWS_MAX) return String(total).padStart(2, "0");
  return `${String(shown).padStart(2, "0")}+${total - shown}`;
}

// 名言段要画的行；quote 为 null 时没有行，整段按一行高度占位。
// 超过三行只留前三行，第三行截断并以省略号收尾。
// The quote's wrapped lines; a null quote has none and takes one line's height instead.
// More than three lines keep the first three, with the third truncated and ellipsized.
function wrapQuote(painter: Painter, quote: Quote | null, size: number): string[] {
  if (quote === null) return [];
  const width = rightWidth() - QUOTE_GUTTER;
  const all = painter.lines(size, false, quote.text, width);
  if (all.length <= QUOTE_MAX_LINES) return all;
  const kept = all.slice(0, QUOTE_MAX_LINES);
  kept[QUOTE_MAX_LINES - 1] = painter.ellipsis(size, false, kept[QUOTE_MAX_LINES - 1]!, width);
  return kept;
}

// 任务段高度：长得下的任务行数用它挑，行高固定 46。
// Task segment height: used to pick how many rows fit; every row is 46 tall.
function tasksHeight(painter: Painter, plan: ClockTaskPlan): number {
  let height = painter.lineHeight(CLOCK_BOARD.taskHeadingSize, true) + CLOCK_BOARD.headingGap;
  if (plan.shown.length === 0) {
    height += painter.lineHeight(CLOCK_BOARD.taskHeadingSize, false);
  } else {
    height += plan.shown.length * TASK_ROW_HEIGHT;
  }
  return height;
}

/* ---- 右栏绘制 / Right column painting ---- */

// 名言段：装饰引号 + 折行引文（最多三行）+ 右对齐作者；quote 为 null 时一笔不画。
// The quote segment: decorative mark, wrapped text (three lines at most) and a right-aligned
// author; a null quote paints nothing.
function drawQuote(
  painter: Painter,
  authorPainter: Painter,
  quote: Quote | null,
  size: number,
  lines: readonly string[],
  top: number,
  authorTop: number,
): void {
  if (quote === null) return;
  // 装饰引号放左侧专用栏：按真实墨迹贴右沿，放不下就缩字号。
  // The mark lives in the left gutter: right-aligned by real ink, shrinking if it will not fit.
  let markSize = QUOTE_MARK_SIZE;
  let markMetrics = painter.inkMetrics(markSize, false, "“");
  const gutterWidth = BODY_X - QUOTE_MARK_GAP - CLOCK_BOARD.rightLeft;
  while (markSize > CLOCK_BOARD.minimumSize && markMetrics.width > gutterWidth) {
    markSize -= 2;
    markMetrics = painter.inkMetrics(markSize, false, "“");
  }
  const markLeft = BODY_X - QUOTE_MARK_GAP - markMetrics.right;
  const markInkTop = Math.max(top - 4, BODY_TOP + 2);
  const markBaseline = markInkTop + markMetrics.ascent;
  painter.lineText(
    "“",
    markSize,
    false,
    QUOTE_MARK_COLOR,
    markLeft,
    markBaseline - painter.ascent(markSize, false),
    rightWidth(),
    "left",
  );
  painter.paragraph(
    size,
    false,
    CLOCK_BOARD.quoteLineSpacing,
    BODY_X,
    top,
    shade(0.08),
    lines,
  );
  const author = quote.author;
  if (author === undefined || author === "") return;
  authorPainter.lineText(
    `—— ${author}`,
    CLOCK_BOARD.authorSize,
    false,
    shade(102 / 255),
    CLOCK_BOARD.rightLeft,
    authorTop,
    rightWidth(),
    "right",
  );
}

// 任务段：三条分隔线、`今日待办` 标题与计数、最多五行任务；超出只在计数里体现。
// The task segment: three rules, the `今日待办` heading and count, up to five rows; the rest
// shows in the count only.
function drawTasks(painter: Painter, plan: ClockTaskPlan, top: number): void {
  // 待办横线、天气横线与两栏竖线。
  // The tasks rule, the weather rule and the column divider.
  painter.box(CLOCK_BOARD.rightLeft, COMMON_RULE_Y, rightWidth(), 1, RULE_COLOR);
  painter.box(CLOCK_BOARD.margin, COMMON_RULE_Y, CLOCK_BOARD.leftWidth, 1, RULE_COLOR);
  painter.box(
    COLUMN_LINE_X,
    BODY_TOP,
    1,
    BOTTOM - BODY_TOP,
    RULE_COLOR,
  );

  const total = plan.shown.length + plan.remaining;
  const countText = taskCountText(total, plan.shown.length);
  const countWidth = painter.width(CLOCK_BOARD.taskHeadingSize, false, countText);
  const headingHeight = painter.lineText(
    taskHeadingText(plan.heading),
    CLOCK_BOARD.taskHeadingSize,
    true,
    shade(68 / 255),
    CLOCK_BOARD.rightLeft,
    top,
    Math.max(rightWidth() - countWidth - TASK_DUE_GAP, 0),
    "left",
  );
  painter.lineText(
    countText,
    CLOCK_BOARD.taskHeadingSize,
    false,
    shade(102 / 255),
    CLOCK_BOARD.rightLeft,
    top,
    rightWidth(),
    "right",
  );
  const rowTop = top + headingHeight + CLOCK_BOARD.headingGap;

  if (plan.shown.length === 0) {
    painter.lineText(
      "今天没有到期的事",
      CLOCK_BOARD.taskHeadingSize,
      false,
      shade(102 / 255),
      CLOCK_BOARD.rightLeft,
      rowTop,
      rightWidth(),
      "left",
    );
    return;
  }

  const taskLeft = CLOCK_BOARD.rightLeft + CLOCK_BOARD.taskBox + 16;
  plan.shown.forEach((task, index) => {
    const rowY = rowTop + index * TASK_ROW_HEIGHT;
    const boxTop = rowY + (TASK_ROW_HEIGHT - CLOCK_BOARD.taskBox) / 2;
    painter.strokeBox(CLOCK_BOARD.rightLeft, boxTop, CLOCK_BOARD.taskBox, shade(85 / 255), 2, TASK_BOX_RADIUS);
    if (task.done) {
      painter.checkMark(CLOCK_BOARD.rightLeft, boxTop, CLOCK_BOARD.taskBox, shade(0.08), 2);
    }
    const hasDue = task.due !== "";
    const textWidth = Math.max(
      RIGHT_RIGHT - taskLeft - (hasDue ? CLOCK_BOARD.dueWidth + TASK_DUE_GAP : 0),
      0,
    );
    painter.lineText(
      task.text,
      CLOCK_BOARD.taskSize,
      false,
      shade(17 / 255),
      taskLeft,
      rowY + (TASK_ROW_HEIGHT - painter.lineHeight(CLOCK_BOARD.taskSize, false)) / 2,
      textWidth,
      "left",
    );
    if (hasDue) {
      painter.lineText(
        task.due,
        CLOCK_BOARD.dueSize,
        false,
        shade(102 / 255),
        CLOCK_BOARD.rightLeft,
        rowY + (TASK_ROW_HEIGHT - painter.lineHeight(CLOCK_BOARD.dueSize, false)) / 2,
        rightWidth(),
        "right",
      );
    }
    // 行间细线，最后一行不画。/ A hairline between rows, never after the last one.
    if (index < plan.shown.length - 1) {
      painter.box(CLOCK_BOARD.rightLeft, rowY + TASK_ROW_HEIGHT - 1, rightWidth(), 1, TASK_SEPARATOR_COLOR);
    }
  });
}

/* ---- 顶部通栏 / Top bar ---- */

// 顶部通栏：左日期 / 周几 / 农历，右胶囊，底部 2 px 横线。
// The top bar: date / weekday / lunar on the left, the capsule on the right, a 2 px rule below.
function drawTopBar(painter: Painter, laid: ClockLayout): void {
  const dateTop = laid.topBarBaseline - painter.ascent(CLOCK_BOARD.dateSize, true);
  painter.lineText(
    laid.topDateText,
    CLOCK_BOARD.dateSize,
    true,
    TOP_DATE_COLOR,
    laid.topDateLeft,
    dateTop,
    laid.topWeekdayLeft - laid.topDateLeft,
    "left",
  );
  const smallTop = laid.topBarBaseline - painter.ascent(TOP_SMALL_SIZE, false);
  painter.lineText(
    laid.topWeekdayText,
    TOP_SMALL_SIZE,
    false,
    TOP_WEEKDAY_COLOR,
    laid.topWeekdayLeft,
    smallTop,
    laid.topLunarLeft - laid.topWeekdayLeft,
    "left",
  );
  if (laid.topLunarText !== "") {
    painter.lineText(
      laid.topLunarText,
      TOP_SMALL_SIZE,
      false,
      TOP_LUNAR_COLOR,
      laid.topLunarLeft,
      smallTop,
      laid.topLunarWidth,
      "left",
    );
  }
  if (laid.topCapsuleText !== "" && laid.topCapsuleWidth > 0) {
    painter.roundedBox(
      laid.topCapsuleLeft,
      laid.topCapsuleTop,
      laid.topCapsuleWidth,
      TOP_CAPSULE_HEIGHT,
      TOP_CAPSULE_RADIUS,
      TOP_CAPSULE_FILL,
    );
    const textTop = laid.topCapsuleTop + (TOP_CAPSULE_HEIGHT - painter.lineHeight(TOP_CAPSULE_SIZE, false)) / 2;
    painter.lineText(
      laid.topCapsuleText,
      TOP_CAPSULE_SIZE,
      false,
      TOP_CAPSULE_TEXT_COLOR,
      laid.topCapsuleLeft + TOP_CAPSULE_PAD,
      textTop,
      Math.max(laid.topCapsuleWidth - TOP_CAPSULE_PAD * 2, 0),
      "left",
    );
  }
  painter.box(
    CLOCK_BOARD.margin,
    laid.topRuleY,
    CLOCK_BOARD.width - CLOCK_BOARD.margin * 2,
    CLOCK_BOARD.topRule,
    TOP_RULE_COLOR,
  );
}

/* ---- 一帧 / One frame ---- */

// 把画布读成灰度帧：绘制只用等值三通道，红通道就是灰度。
// Read the canvas back as a gray frame: painting uses equal channels, so red is the gray level.
function readGray(ctx: SKRSContext2D): Uint8Array {
  const { data } = ctx.getImageData(0, 0, CLOCK_BOARD.width, CLOCK_BOARD.height);
  const gray = new Uint8Array(CLOCK_BOARD.width * CLOCK_BOARD.height);
  for (let index = 0; index < gray.length; index += 1) {
    gray[index] = data[index * 4]!;
  }
  return gray;
}

/// 画一帧 1216×684 灰度（0=黑，255=白）。/ Paint one 1216x684 gray frame.
export function paintClockBoard(input: ClockBoardInput, fontFamily?: string): Uint8Array {
  const family = fontFamily ?? resolveFontFamily();
  const quoteFamily = fontFamily ?? resolveSerifFamily();
  const ctx = createCanvas(CLOCK_BOARD.width, CLOCK_BOARD.height).getContext("2d");
  // 白底：与 paint.ts 的整屏填充同值。/ White ground, the same fill paint.ts uses.
  ctx.fillStyle = WHITE;
  ctx.fillRect(0, 0, CLOCK_BOARD.width, CLOCK_BOARD.height);

  const painter = new Painter(ctx, family);
  // 名言用衬线笔，和主画笔共用同一张画布。
  // The quote gets a serif painter sharing the same canvas.
  const quotePainter = new Painter(ctx, quoteFamily);
  const laid = layout(painter, input, quotePainter);

  if (input.paintClock) {
    // 时间按真实墨迹在矩形内垂直居中：墨迹上沿 = rect.y + (rect.height - inkH) / 2。
    // The time is centred by real ink inside the rect: ink top = rect.y + (rect.height - inkH) / 2.
    const metrics = painter.inkMetrics(laid.timeSize, true, laid.time);
    const inkHeight = metrics.ascent + metrics.descent;
    const inkTop = laid.rect.y + (laid.rect.height - inkHeight) / 2;
    const baseline = inkTop + metrics.ascent;
    painter.lineText(
      laid.time,
      laid.timeSize,
      true,
      shade(0),
      CLOCK_BOARD.margin,
      baseline - painter.ascent(laid.timeSize, true),
      CLOCK_BOARD.leftWidth,
      "left",
    );
  } else {
    // 有设备端时钟时整块留白：时间由设备自己画，矩形就是 clockBoardRect() 那一块。
    // With a device clock the block stays blank: the device paints the time itself, and the
    // rectangle is exactly the one clockBoardRect() reports.
    painter.box(laid.rect.x, laid.rect.y, laid.rect.width, laid.rect.height, shade(1));
  }

  drawTopBar(painter, laid);
  drawWeather(painter, input.weather, laid.weatherTop);
  drawQuote(
    quotePainter,
    painter,
    input.quote,
    laid.quoteSize,
    laid.quoteLines,
    laid.quoteTop,
    laid.quoteAuthorTop,
  );
  drawTasks(painter, laid.plan, laid.tasksTop);

  return readGray(ctx);
}
