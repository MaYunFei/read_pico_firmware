/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：把横版 1216×684 灰度帧（每字节 0=黑、255=白）画成两栏：左栏「时间 / 日期 / 天气」，
 * 右栏「名言 / 今日任务」，并给出设备端时钟矩形与字号。天气图标画矢量图形，不依赖字体字形。
 * 左栏几何不动；不联网、不改文字。
 *
 * English: Paints the landscape 1216x684 grayscale frame (0 = black, 255 = white per byte) in
 * two columns: time / date / weather on the left, the quote and today's tasks on the right. It
 * also reports the device clock rectangle and sizes. The weather icon is vector art, never a font
 * glyph. The left column's geometry never moves; no network, no text edits.
 *
 * 冻结：几何、字号与配色照
 * companion/ReadPicoKit/Sources/ReadPicoKit/DashboardRenderer.swift 的 `ClockBoardLandscape`、
 * `spaceAround`、`deviceClock`、`drawClockBoardQuote` 与 `drawClockBoardTasks`；取舍见
 * docs/adr/0005-clock-board-landscape.md。上一版冻结的是「不画右栏」，本卡按该 ADR 把右栏补上，
 * 所以那一条按卡去掉；其余照旧：不重新设计版式，左栏几何不动，不改 `paint.ts`。
 * Frozen: Geometry, type sizes and colours follow `ClockBoardLandscape`, `spaceAround`,
 * `deviceClock`, `drawClockBoardQuote` and `drawClockBoardTasks` in DashboardRenderer.swift, with
 * the trade-offs recorded in docs/adr/0005-clock-board-landscape.md. The previous banner froze
 * "the right column is never painted"; this task paints it as that ADR decided, so that clause is
 * gone. Everything else stands: the layout is never redesigned, the left column's geometry never
 * moves and `paint.ts` is never touched.
 */

import { createCanvas, type SKRSContext2D } from "@napi-rs/canvas";

import type { DashboardBlock } from "./document.js";
import { resolveFontFamily } from "./fonts.js";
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

/// 定稿常量，数值照 `ClockBoardLandscape`。/ Finished constants, values from `ClockBoardLandscape`.
export const CLOCK_BOARD: Readonly<{
  width: 1216;
  height: 684;
  margin: 44;
  leftWidth: 530;
  rightLeft: 618;
  timeSize: 206;
  dateSize: 36;
  iconBox: 84;
  temperatureSize: 84;
  weatherSize: 30;
  rangeSize: 24;
  placeSize: 24;
  quoteSize: 40;
  authorSize: 20;
  taskHeadingSize: 20;
  taskSize: 31;
  taskBox: 26;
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
  margin: 44,
  leftWidth: 530,
  rightLeft: 618,
  timeSize: 206,
  // 设备按像素高度画字，31 px 只出 22 px 墨迹；36 才是与 27 px 农历行视觉等高。
  // The device paints by pixel height: 31 px yields 22 px of ink, so 36 matches the 27 px
  // almanac row visually.
  dateSize: 36,
  iconBox: 84,
  temperatureSize: 84,
  weatherSize: 30,
  rangeSize: 24,
  placeSize: 24,
  quoteSize: 40,
  authorSize: 20,
  taskHeadingSize: 20,
  taskSize: 31,
  taskBox: 26,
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
// 日期行底边离矩形底边的间距，设备据此把日期贴着矩形底往上挂。
// The date row's bottom keeps this far above the rectangle's bottom; the device hangs the date
// off that edge with the same number.
const DATE_BOTTOM_PAD = 6;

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

  // 空心方框；描边向内收，方框外沿仍落在 left..left+side 之间。
  // An outlined box; the stroke is inset so its outer edge stays within left..left+side.
  strokeBox(left: number, top: number, side: number, color: string, lineWidth: number): void {
    const ctx = this.ctx;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = lineWidth;
    const inset = lineWidth / 2;
    ctx.strokeRect(left + inset, top + inset, side - lineWidth, side - lineWidth);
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

/// `2026 年 12 月 13 日 · 周日`，按 `timezone` 取。/ The date line, read in `timezone`.
export function clockDateText(now: number, timezone: string): string {
  const fields = zoneFields(now, timezone);
  // 星期由当地年月日推出：把它当成 UTC 日期，取 UTCDay 就与当地星期对齐。
  // The weekday comes from the local date: treat it as a UTC date, and getUTCDay matches it.
  const weekday = WEEKDAYS[new Date(Date.UTC(fields.year, fields.month - 1, fields.day)).getUTCDay()] ?? "";
  return `${fields.year} 年 ${fields.month} 月 ${fields.day} 日 · 周${weekday}`;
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

// space-around：每段上下各半份空隙，段与段之间一整份。
// space-around: half a gap above and below each segment, a full gap between them.
function spaceAround(heights: readonly number[]): number[] {
  const available = CLOCK_BOARD.height - CLOCK_BOARD.margin * 2;
  const total = heights.reduce((sum, height) => sum + height, 0);
  const gap = Math.max((available - total) / Math.max(heights.length, 1), 0);
  let y = CLOCK_BOARD.margin + gap / 2;
  const tops: number[] = [];
  for (const height of heights) {
    tops.push(y);
    y += height + gap;
  }
  return tops;
}

// 一帧的排版结果：矩形、文案与两栏各段落点；绘制只读这一份。
// The layout of one frame: the rectangle, the texts and both columns' segment tops; painting
// reads only this.
interface ClockLayout {
  rect: ClockRect;
  // 农历行基线；没有农历时为 null。/ The almanac baseline, null when there is no almanac line.
  almanacBaseline: number | null;
  time: string;
  date: string;
  timeSize: number;
  timeTop: number;
  dateTop: number;
  weatherTop: number;
  quoteSize: number;
  quoteLines: string[];
  quoteTop: number;
  tasksTop: number;
  // 实际要画的任务计划：行数已在排版里按高度砍过。
  // The plan to paint: its row count has already been trimmed to the height here.
  plan: ClockTaskPlan;
}

// 是否有农历行：字段缺省或段全是空文本时都不占行。
// Whether there is an almanac line: an absent field or all-empty segments reserve no row.
function almanacPresent(segments: readonly AlmanacSegment[] | undefined): boolean {
  return segments !== undefined && segments.some((segment) => segment.text !== "");
}
// 按高度挑能放下的任务行数：从最长的计划往下试，取第一个连名言最小字号也放得下的。
// Pick the row count that fits: try the full plan downwards and take the first one where even the
// quote at its minimum size fits.
function fitTasks(
  painter: Painter,
  input: ClockBoardInput,
  heading: string,
  total: number,
  available: number,
): ClockTaskPlan {
  const reservedQuote = quoteHeight(
    painter,
    input.quote,
    wrapQuote(painter, input.quote, CLOCK_BOARD.minimumSize),
    CLOCK_BOARD.minimumSize,
  );
  // 极限情况（连一行都放不下）也只用一份行数而不是原来的计划，免得越界。
  // The extreme case (not even one row fits) keeps this row-less plan instead of the input one.
  let chosen: ClockTaskPlan = { heading, shown: [], remaining: total };
  for (let fit = input.plan.shown.length; fit >= 0; fit -= 1) {
    const candidate: ClockTaskPlan = {
      heading,
      shown: input.plan.shown.slice(0, fit),
      remaining: total - fit,
    };
    if (tasksHeight(painter, candidate) + reservedQuote <= available) {
      chosen = candidate;
      break;
    }
  }
  return chosen;
}

// 排版：矩形与各段落点同源，绘制时不再另算一套。
// Layout: the rectangle and the segment tops come from the same pass, so painting never recomputes.
function layout(painter: Painter, input: ClockBoardInput): ClockLayout {
  const time = clockTimeText(input.now, input.timezone);
  const date = clockDateText(input.now, input.timezone);
  const timeSize = fitTimeSize(painter, time);
  const timeHeight = painter.lineHeight(timeSize, true);
  const dateHeight = painter.lineHeight(CLOCK_BOARD.dateSize, true);
  // 有农历时纵向分配多一行，天气段随之下移；没有农历时行数组与改动前一模一样。
  // With an almanac the split reserves one more row and the weather moves down; without one the
  // row array is exactly the one from before.
  const weatherSegment = weatherHeight(painter);
  const hasAlmanac = almanacPresent(input.almanac);
  const tops = spaceAround(
    hasAlmanac
      ? [timeHeight, dateHeight, ALMANAC_ROW, weatherSegment]
      : [timeHeight, dateHeight, weatherSegment],
  );
  const top = Math.floor(tops[0]!);
  const bottom = Math.ceil(tops[1]! + dateHeight);
  const rect: ClockRect = {
    x: CLOCK_BOARD.margin,
    y: top,
    width: CLOCK_BOARD.leftWidth,
    height: Math.max(bottom - top, 1),
    timePx: Math.round(timeSize),
    datePx: CLOCK_BOARD.dateSize,
    dateGap: DATE_BOTTOM_PAD,
  };
  // 基线取预留行的底，但不许贴进矩形：矩形底再留 12 px。
  // The baseline is the reserved row's floor, kept clear of the rectangle: 12 px below its bottom
  // at the very least.
  const almanacBaseline = hasAlmanac
    ? Math.max(rect.y + rect.height + ALMANAC_MIN_BELOW_RECT, tops[2]! + ALMANAC_ROW)
    : null;

  // 右栏：先按高度定画几行任务，名言再用剩下的空间缩字号；两段用同一个 available。
  // Right column: the row count comes from the height first, then the quote shrinks into what is
  // left; both steps share one `available`.
  const available = CLOCK_BOARD.height - CLOCK_BOARD.margin * 2;
  const total = input.plan.shown.length + input.plan.remaining;
  const countHeading = total === 0 ? "今日" : `今日 · ${total} 项`;
  // 只重算标题里的项数，输入自带的「（数据过期）」后缀留着。
  // Only the count is rewritten in the heading, so a suffix such as（数据过期）survives.
  const heading = input.plan.heading.replace(/^今日(?: · \d+ 项)?/u, countHeading);
  const tasks = fitTasks(painter, input, heading, total, available);
  const taskHeight = tasksHeight(painter, tasks);
  let quoteSize: number = CLOCK_BOARD.quoteSize;
  let quoteLines = wrapQuote(painter, input.quote, quoteSize);
  while (
    quoteSize > CLOCK_BOARD.minimumSize &&
    quoteHeight(painter, input.quote, quoteLines, quoteSize) + taskHeight > available
  ) {
    quoteSize = Math.max(CLOCK_BOARD.minimumSize, quoteSize - 4);
    quoteLines = wrapQuote(painter, input.quote, quoteSize);
  }
  const rightTops = spaceAround([quoteHeight(painter, input.quote, quoteLines, quoteSize), taskHeight]);

  return {
    rect,
    almanacBaseline,
    time,
    date,
    timeSize,
    timeTop: tops[0]!,
    dateTop: tops[1]!,
    weatherTop: tops[hasAlmanac ? 3 : 2]!,
    quoteSize,
    quoteLines,
    quoteTop: rightTops[0]!,
    tasksTop: rightTops[1]!,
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

// 天气段：图标、大字温度，右侧自上而下天气 / 区间 / 地名。
// The weather segment: icon, large temperature, then summary / range / place on its right.
function drawWeather(painter: Painter, weather: ClockWeather | null, top: number): void {
  const rowHeight = weatherHeight(painter);
  const symbol = weather === null ? null : weather.symbol;
  const temperatureText = weather === null ? "—" : `${weather.temperature}°`;
  const code = weather === null ? "未知" : weather.code;
  const range = weather === null ? "—" : `${weather.low}°–${weather.high}°`;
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

// 右栏宽度：618 到右边界 44。/ The right column, from 618 to the 44 margin.
function rightWidth(): number {
  return CLOCK_BOARD.width - CLOCK_BOARD.margin - CLOCK_BOARD.rightLeft;
}

// 任务行高：框与正文取高的那个。/ A task row is as tall as the taller of the box and the text.
function taskRowHeight(painter: Painter): number {
  return Math.max(CLOCK_BOARD.taskBox, painter.lineHeight(CLOCK_BOARD.taskSize, false));
}

// 名言段要画的行；quote 为 null 时没有行，整段按一行高度占位。
// The quote's wrapped lines; a null quote has none and takes one line's height instead.
function wrapQuote(painter: Painter, quote: Quote | null, size: number): string[] {
  return quote === null ? [] : painter.lines(size, false, quote.text, rightWidth());
}

// 名言段高度：折行高度，有作者再加间隔与作者行。
// Quote segment height: the wrapped block, plus the gap and the author line when there is one.
function quoteHeight(painter: Painter, quote: Quote | null, lines: readonly string[], size: number): number {
  if (quote === null) return painter.lineHeight(size, false);
  let height = painter.blockHeight(size, false, CLOCK_BOARD.quoteLineSpacing, lines);
  const author = quote.author;
  if (author !== undefined && author !== "") {
    height += CLOCK_BOARD.quoteAuthorGap + painter.lineHeight(CLOCK_BOARD.authorSize, false);
  }
  return height;
}

// 任务段高度：细线、小标题、要画的任务行与溢出计数行。
// Task segment height: the hairline, the heading, the rows to paint and the overflow count.
function tasksHeight(painter: Painter, plan: ClockTaskPlan): number {
  let height =
    1 +
    CLOCK_BOARD.ruleGap +
    painter.lineHeight(CLOCK_BOARD.taskHeadingSize, true) +
    CLOCK_BOARD.headingGap;
  if (plan.shown.length === 0) {
    height += painter.lineHeight(CLOCK_BOARD.taskHeadingSize, false);
  } else {
    height += plan.shown.length * (taskRowHeight(painter) + CLOCK_BOARD.taskRowGap);
  }
  if (plan.remaining > 0) {
    height += painter.lineHeight(CLOCK_BOARD.taskHeadingSize, false) + CLOCK_BOARD.headingGap;
  }
  return height;
}

/* ---- 右栏绘制 / Right column painting ---- */

// 名言段：引文折行，作者右对齐；quote 为 null 时一笔不画。
// The quote segment: a wrapped quote with a right-aligned author; a null quote paints nothing.
function drawQuote(painter: Painter, quote: Quote | null, size: number, lines: readonly string[], top: number): void {
  if (quote === null) return;
  const height = painter.paragraph(
    size,
    false,
    CLOCK_BOARD.quoteLineSpacing,
    CLOCK_BOARD.rightLeft,
    top,
    shade(0.08),
    lines,
  );
  const author = quote.author;
  if (author === undefined || author === "") return;
  painter.lineText(
    `—— ${author}`,
    CLOCK_BOARD.authorSize,
    false,
    shade(0.4),
    CLOCK_BOARD.rightLeft,
    top + height + CLOCK_BOARD.quoteAuthorGap,
    rightWidth(),
    "right",
  );
}

// 任务段：细线、`今日 · N 项`、排好的到期任务，超出只报数字。
// The task segment: a hairline, `今日 · N 项`, the rows that fit and a count for the rest.
function drawTasks(painter: Painter, plan: ClockTaskPlan, top: number): void {
  painter.box(CLOCK_BOARD.rightLeft, top, rightWidth(), 1, shade(0.72));
  let y = top + CLOCK_BOARD.ruleGap;
  y += painter.lineText(
    plan.heading,
    CLOCK_BOARD.taskHeadingSize,
    true,
    shade(0.3),
    CLOCK_BOARD.rightLeft,
    y,
    rightWidth(),
    "left",
  );
  y += CLOCK_BOARD.headingGap;

  const rowHeight = taskRowHeight(painter);
  const taskLeft = CLOCK_BOARD.rightLeft + CLOCK_BOARD.taskBox + 14;
  const taskWidth = rightWidth() - CLOCK_BOARD.taskBox - 14 - CLOCK_BOARD.dueWidth;

  if (plan.shown.length === 0) {
    painter.lineText(
      "今天没有到期的事",
      CLOCK_BOARD.taskHeadingSize,
      false,
      shade(0.45),
      CLOCK_BOARD.rightLeft,
      y,
      rightWidth(),
      "left",
    );
    y += painter.lineHeight(CLOCK_BOARD.taskHeadingSize, false);
  } else {
    for (const task of plan.shown) {
      const boxTop = y + (rowHeight - CLOCK_BOARD.taskBox) / 2;
      painter.strokeBox(CLOCK_BOARD.rightLeft, boxTop, CLOCK_BOARD.taskBox, shade(0.72), 2);
      if (task.done) {
        painter.checkMark(CLOCK_BOARD.rightLeft, boxTop, CLOCK_BOARD.taskBox, shade(0.08), 2);
      }
      painter.lineText(
        task.text,
        CLOCK_BOARD.taskSize,
        false,
        shade(0.08),
        taskLeft,
        y + (rowHeight - painter.lineHeight(CLOCK_BOARD.taskSize, false)) / 2,
        taskWidth,
        "left",
      );
      if (task.due !== "") {
        painter.lineText(
          task.due,
          CLOCK_BOARD.dueSize,
          false,
          shade(0.36),
          CLOCK_BOARD.rightLeft,
          y + (rowHeight - painter.lineHeight(CLOCK_BOARD.dueSize, false)) / 2,
          rightWidth(),
          "right",
        );
      }
      y += rowHeight + CLOCK_BOARD.taskRowGap;
    }
  }

  if (plan.remaining > 0) {
    painter.lineText(
      `还有 ${plan.remaining} 项`,
      CLOCK_BOARD.taskHeadingSize,
      false,
      shade(0.45),
      CLOCK_BOARD.rightLeft,
      y,
      rightWidth(),
      "right",
    );
  }
}

/* ---- 农历行 / Almanac line ---- */

// 农历行的字号，也是纵向分配里给它预留的行高；降字号时预留行不跟着缩。
// The almanac size, which is also the row the vertical split reserves for it; that row never
// shrinks with the size.
const ALMANAC_ROW = 27;
// 字号档位：放不下就逐档往下降；最小档还超就丢末尾段。
// The size steps, tried in turn; at the smallest step trailing segments are dropped instead.
const ALMANAC_SIZES: readonly number[] = [ALMANAC_ROW, 25, 23, 22];
// 农历行墨迹离矩形底至少这么多，防止纵向分配把它贴进矩形。
// The almanac ink keeps at least this far below the rectangle, whatever the split does.
const ALMANAC_MIN_BELOW_RECT = 12;
// 段间分隔，两侧空格也算进宽度。/ The separator between segments; its spaces count too.
const ALMANAC_SEPARATOR = " · ";

// 已排好的农历行：一个字号档位加“段与分隔交替”的落笔序列。
// A laid-out almanac line: one size plus the parts (segments and separators alternating) to paint.
interface AlmanacLine {
  size: number;
  parts: readonly AlmanacSegment[];
}

// 段间插分隔，空段丢掉不做占位。/ Insert separators between segments; empty ones are dropped.
function almanacParts(segments: readonly AlmanacSegment[]): AlmanacSegment[] {
  const parts: AlmanacSegment[] = [];
  for (const segment of segments) {
    if (segment.text === "") continue;
    if (parts.length > 0) parts.push({ text: ALMANAC_SEPARATOR, bold: false });
    parts.push({ text: segment.text, bold: segment.bold });
  }
  return parts;
}

// 一行总宽；段字重不同，逐段量。
// The line's total width, measured part by part because the weights differ.
function almanacWidth(painter: Painter, parts: readonly AlmanacSegment[], size: number): number {
  return parts.reduce((sum, part) => sum + painter.width(size, part.bold, part.text), 0);
}

// 选字号：先逐档降字号，最小档仍超就从末尾按段丢；只剩首段还超则交给 lineText 截字补「…」。
// Pick the size: step down through the sizes, then drop trailing segments at the smallest one and
// leave truncation to lineText when even the first segment alone is too wide.
function fitAlmanac(painter: Painter, segments: readonly AlmanacSegment[] | undefined): AlmanacLine | null {
  if (segments === undefined) return null;
  const parts = almanacParts(segments);
  if (parts.length === 0) return null;
  for (const size of ALMANAC_SIZES) {
    if (almanacWidth(painter, parts, size) <= CLOCK_BOARD.leftWidth) return { size, parts };
  }
  const size = ALMANAC_SIZES[ALMANAC_SIZES.length - 1]!;
  // 每次丢“分隔 + 一段”，剩下的仍是合法交替序列。
  // Each drop removes a separator and a segment, so what remains is still a valid alternation.
  for (let count = parts.length - 2; count >= 1; count -= 2) {
    const trimmed = parts.slice(0, count);
    if (almanacWidth(painter, trimmed, size) <= CLOCK_BOARD.leftWidth) return { size, parts: trimmed };
  }
  return { size, parts: parts.slice(0, 1) };
}

// 农历行落在时钟矩形下方，左沿与日期行对齐；只画一层，不换行。
// baseline 由 layout 给出：预留行的底，并且已在矩形下方留出 12 px。
// The almanac line sits under the clock rectangle, left-aligned with the date line; one line only.
// `baseline` comes from the layout: the reserved row's floor, already 12 px clear of the rect.
function drawAlmanac(painter: Painter, line: AlmanacLine | null, baseline: number | null): void {
  if (line === null || baseline === null) return;
  const right = CLOCK_BOARD.margin + CLOCK_BOARD.leftWidth;
  let left = CLOCK_BOARD.margin;
  for (const part of line.parts) {
    const room = right - left;
    if (room <= 0) return;
    painter.lineText(
      part.text,
      line.size,
      part.bold,
      shade(0.16), // 加深：农历行太浅。/ Darkened: the almanac row read too faint.
      left,
      baseline - painter.ascent(line.size, part.bold),
      room,
      "left",
    );
    left += painter.width(line.size, part.bold, part.text);
  }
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
  const ctx = createCanvas(CLOCK_BOARD.width, CLOCK_BOARD.height).getContext("2d");
  // 白底：与 paint.ts 的整屏填充同值。/ White ground, the same fill paint.ts uses.
  ctx.fillStyle = WHITE;
  ctx.fillRect(0, 0, CLOCK_BOARD.width, CLOCK_BOARD.height);

  const painter = new Painter(ctx, family);
  const laid = layout(painter, input);

  if (input.paintClock) {
    painter.lineText(laid.time, laid.timeSize, true, shade(0), CLOCK_BOARD.margin, laid.timeTop, CLOCK_BOARD.leftWidth, "left");
    painter.lineText(
      laid.date,
      CLOCK_BOARD.dateSize,
      true,
      shade(0.38),
      CLOCK_BOARD.margin,
      laid.dateTop,
      CLOCK_BOARD.leftWidth,
      "left",
    );
  } else {
    // 有设备端时钟时整块留白：时间与日期由设备自己画，矩形就是 clockBoardRect() 那一块。
    // With a device clock the block stays blank: the device paints the time and date itself, and
    // the rectangle is exactly the one clockBoardRect() reports.
    painter.box(laid.rect.x, laid.rect.y, laid.rect.width, laid.rect.height, shade(1));
  }

  drawWeather(painter, input.weather, laid.weatherTop);

  drawAlmanac(painter, fitAlmanac(painter, input.almanac), laid.almanacBaseline);

  drawQuote(painter, input.quote, laid.quoteSize, laid.quoteLines, laid.quoteTop);
  drawTasks(painter, laid.plan, laid.tasksTop);

  return readGray(ctx);
}
