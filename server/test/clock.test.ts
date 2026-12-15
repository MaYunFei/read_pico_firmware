/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：clock.ts 的宿主测试：帧尺寸、左栏结构（含设备时钟矩形留白）、设备端时钟矩形、
 * 天气缺失、时区、天气图标的矢量落墨，以及本卡新增的今日任务筛选、名言按日轮换、右栏绘制
 * 与折行避头。不联网，全部在进程内画。
 *
 * English: Host tests for clock.ts: frame size, left-column structure (including the blanked
 * device clock rectangle), the device clock rect, missing weather, the time zone, the vector ink of
 * the weather icons, and this task's additions — today's task filter, the daily quote rotation,
 * the right column's painting and the line-start prohibition when wrapping. No network, everything
 * is painted in-process.
 *
 * 农历行另有三条：矩形仍然全白、墨迹落在矩形外且与天气块隔开 ≥ 24 px、缺省与空数组逐字节相同；
 * 过长时降字号也在这里。
 * The almanac line adds three more: the rect stays white, its ink stays outside the rect at least
 * 24 px clear of the weather block, and the default matches an empty array byte for byte; the size
 * stepping for over-long lines lives here too.
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  CLOCK_BOARD,
  clockBoardRect,
  clockDateText,
  clockTimeText,
  compactDateText,
  paintClockBoard,
  shiftBreak,
  taskCountText,
  taskHeadingText,
  todayPlan,
  weatherRangeText,
  type ClockBoardInput,
  type ClockTask,
  type ClockTaskPlan,
  type ClockWeather,
} from "../src/render/clock.js";
import type { DashboardBlock } from "../src/render/document.js";
import type { AlmanacSegment } from "../src/render/lunar.js";
import { QUOTES, quoteOfDay } from "../src/render/quotes.js";
import { SYMBOLS, type WeatherSymbol } from "../src/weather.js";

const WIDTH = CLOCK_BOARD.width;
const HEIGHT = CLOCK_BOARD.height;
const PIXELS = WIDTH * HEIGHT;
// 顶栏横线以下的正文起点：等于 margin + topBarHeight + topRule = 106。
// The body's top below the top bar rule: margin + topBarHeight + topRule = 106.
const BODY_TOP = CLOCK_BOARD.margin + CLOCK_BOARD.topBarHeight + CLOCK_BOARD.topRule;
// 公共分割线 y=315，正文底 644，竖线 x=585，右边界 x=1176。
// The common rule y=315, body bottom 644, column divider x=585, right edge x=1176.
const COMMON_RULE_Y = 315;
const BODY_BOTTOM = HEIGHT - CLOCK_BOARD.margin; // 644
const WEATHER_RULE_Y = COMMON_RULE_Y;
const COLUMN_LINE_X = CLOCK_BOARD.margin + CLOCK_BOARD.leftWidth;
const RIGHT_RIGHT = WIDTH - CLOCK_BOARD.margin;

// 2026-12-13 12:30 上海 / 同日 04:30 UTC。/ 2026-12-13 12:30 in Shanghai, 04:30 the same day in UTC.
const NOW = Date.UTC(2026, 11, 13, 4, 30, 0);
const ZONE = "Asia/Shanghai";

const WEATHER: ClockWeather = {
  temperature: 13,
  high: 18,
  low: 6,
  code: "小雨",
  symbol: "rain",
  place: "保定·徐水",
};

const EMPTY_PLAN: ClockTaskPlan = { heading: "今日", shown: [], remaining: 0 };

function input(overrides: Partial<ClockBoardInput> = {}): ClockBoardInput {
  return {
    now: NOW,
    timezone: ZONE,
    weather: WEATHER,
    quote: null,
    plan: EMPTY_PLAN,
    paintClock: true,
    ...overrides,
  };
}

// 一条任务；due 已格式化，不经过筛选。/ One task with an already-formatted due label.
function task(text: string, due: string, done = false): ClockTask {
  return { text, done, due };
}

// 手搭一个计划，用来直接测绘制。/ Hand-build a plan to drive painting.
function plan(shown: ClockTask[], remaining = 0): ClockTaskPlan {
  return { heading: `今日 · ${shown.length + remaining} 项`, shown, remaining };
}

function pixelAt(gray: Uint8Array, x: number, y: number): number {
  return gray[y * WIDTH + x]!;
}

// 区域内是否有不是纯白的像素。/ Whether the area holds any pixel that is not pure white.
function hasInk(gray: Uint8Array, left: number, top: number, width: number, height: number): boolean {
  for (let y = top; y < top + height; y += 1) {
    for (let x = left; x < left + width; x += 1) {
      if (pixelAt(gray, x, y) !== 255) return true;
    }
  }
  return false;
}

// 图标区域：左栏最左的 iconBox 宽，纵向从时钟矩形下方到页脚留白；这段只有天气段落笔。
// The icon area: the leftmost iconBox columns, from below the clock rectangle to the footer margin.
// Only the weather segment paints there, so it holds the icon and nothing else.
function iconArea(): { left: number; top: number; width: number; height: number } {
  const rect = clockBoardRect(input());
  // 跳过公共分割线，只扫天气格内部。/ Skip the common rule and scan only the weather cell.
  const top = rect.y + rect.height + 1;
  return {
    left: CLOCK_BOARD.margin,
    top,
    width: CLOCK_BOARD.iconBox,
    height: HEIGHT - CLOCK_BOARD.margin - top,
  };
}
// 区域里的灰度切片；两个图形名不该切出同一张。
// A slice of the area's gray levels; no two art names may cut the same one.
function iconSlice(gray: Uint8Array): number[] {
  const area = iconArea();
  const slice: number[] = [];
  for (let y = area.top; y < area.top + area.height; y += 1) {
    for (let x = area.left; x < area.left + area.width; x += 1) slice.push(pixelAt(gray, x, y));
  }
  return slice;
}
// 指定图标（或没有图标）的一帧。/ One frame with the named icon, or with none.
function weatherFrame(symbol: WeatherSymbol | null): Uint8Array {
  return paintClockBoard(input({ weather: symbol === null ? null : { ...WEATHER, symbol } }));
}
// 断言区域整块纯白；失败时报出第一个越界像素。
// Asserts the area is pure white, naming the first offending pixel on failure.
function assertAllWhite(gray: Uint8Array, left: number, top: number, width: number, height: number): void {
  for (let y = top; y < top + height; y += 1) {
    for (let x = left; x < left + width; x += 1) {
      if (pixelAt(gray, x, y) !== 255) {
        assert.fail(`(${x}, ${y}) = ${pixelAt(gray, x, y)}，应为纯白 / should be pure white`);
      }
    }
  }
}

// 一行里有墨的像素数。/ How many pixels on one row carry ink.
function rowInk(gray: Uint8Array, y: number, left: number, width: number): number {
  let count = 0;
  for (let x = left; x < left + width; x += 1) if (pixelAt(gray, x, y) !== 255) count += 1;
  return count;
}

// 把区域内的墨按行切成互不相连的条带，返回每条带的 [起始行, 结束行再减一]。
// Split the area's ink into row-contiguous bands and return each band's first and last row.
function inkBands(gray: Uint8Array, left: number, width: number): Array<[number, number]> {
  return bandScan(gray, left, width, BODY_TOP, HEIGHT, 255);
}

// 区域里黑墨（灰度 < 128）按行切成的条带；抗锯齿灰阶不算。
// Row-contiguous bands of black ink (gray < 128); antialias grays do not count.
function darkBands(
  gray: Uint8Array,
  left: number,
  width: number,
  top: number = BODY_TOP,
  bottom: number = HEIGHT,
): Array<[number, number]> {
  return bandScan(gray, left, width, top, bottom, 128);
}

// 按行扫墨：灰度低于 threshold 的像素算墨，连续若干行合成一条带。
// Scan ink by row: a pixel below threshold counts as ink, and contiguous rows form one band.
function bandScan(
  gray: Uint8Array,
  left: number,
  width: number,
  top: number,
  bottom: number,
  threshold: number,
): Array<[number, number]> {
  const bands: Array<[number, number]> = [];
  let start = -1;
  for (let y = top; y < bottom; y += 1) {
    let inked = false;
    for (let x = left; x < left + width; x += 1) {
      if (pixelAt(gray, x, y) < threshold) {
        inked = true;
        break;
      }
    }
    if (inked && start < 0) start = y;
    if (!inked && start >= 0) {
      bands.push([start, y - 1]);
      start = -1;
    }
  }
  if (start >= 0) bands.push([start, bottom - 1]);
  return bands;
}

// 右栏一切内容都落在 x < 1176、y < 644 之内。/ Everything in the right column stays inside that box.
function assertRightColumnInside(gray: Uint8Array): void {
  const rightEdge = WIDTH - CLOCK_BOARD.margin;
  const bottom = HEIGHT - CLOCK_BOARD.margin;
  for (let y = 0; y < HEIGHT; y += 1) {
    for (let x = CLOCK_BOARD.rightLeft; x < WIDTH; x += 1) {
      if (pixelAt(gray, x, y) === 255) continue;
      assert.ok(x < rightEdge, `右栏越界：(${x}, ${y}) 越过了 ${rightEdge} / past the right edge`);
      assert.ok(y < bottom, `右栏越界：(${x}, ${y}) 越过了 ${bottom} / past the bottom edge`);
    }
  }
}

test("paintClockBoard：一帧 1216×684 灰度字节", () => {
  const gray = paintClockBoard(input());
  assert.equal(gray.length, PIXELS);
  assert.equal(PIXELS, 831744);
});

test("天气段：在 315–644 内上下居中（留白差 ≤2 px）", () => {
  const gray = paintClockBoard(input());
  let top: number = HEIGHT;
  let bottom = -1;
  for (let y = COMMON_RULE_Y + 1; y < BODY_BOTTOM; y += 1) {
    if (!hasInk(gray, CLOCK_BOARD.margin, y, CLOCK_BOARD.leftWidth, 1)) continue;
    if (top === HEIGHT) top = y;
    bottom = y;
  }
  assert.ok(top > COMMON_RULE_Y, "天气格没有墨 / no ink in the weather cell");
  const topSpace = top - (COMMON_RULE_Y + 1);
  const bottomSpace = BODY_BOTTOM - 1 - bottom;
  assert.ok(
    Math.abs(topSpace - bottomSpace) <= 2,
    `天气上下留白不等：${topSpace} vs ${bottomSpace} / weather is off-centre`,
  );
});

test("静止帧：左栏有墨、设备时钟矩形按 paintClock 留白", () => {
  const rect = clockBoardRect(input());

  const blank = paintClockBoard(input({ paintClock: false }));
  assertAllWhite(blank, rect.x, rect.y, rect.width, rect.height);
  // 时间矩形下方仍是天气段，说明留白只吃掉时间与日期两行。
  // Below the time rectangle sits the weather segment, so the blank covers those two lines only.
  assert.ok(hasInk(blank, CLOCK_BOARD.margin, rect.y + rect.height, CLOCK_BOARD.leftWidth, HEIGHT - rect.y - rect.height));

  const clock = paintClockBoard(input({ paintClock: true }));
  assert.ok(hasInk(clock, rect.x, rect.y, rect.width, rect.height));
});

test("clockBoardRect：B-48 栅格的矩形与字号", () => {
  const rect = clockBoardRect(input());
  assert.equal(rect.x, 40);
  assert.equal(rect.y, 106);
  assert.equal(rect.width, 545);
  assert.equal(rect.height, 209);
  assert.equal(rect.timePx, 185);
  assert.equal(rect.timePx, CLOCK_BOARD.timeSize);
  assert.equal(rect.datePx, 0);
  assert.equal(rect.dateGap, 0);
  assert.ok(rect.x + rect.width <= CLOCK_BOARD.rightLeft - CLOCK_BOARD.columnGap);
  assert.equal(rect.y + rect.height, COMMON_RULE_Y);
  assert.ok(rect.y + rect.height <= HEIGHT - CLOCK_BOARD.margin);
});

test("时钟预览：时间墨迹在 106–315 内上下居中（留白差 ≤2 px）", () => {
  const rect = clockBoardRect(input());
  const gray = paintClockBoard(input({ paintClock: true }));
  let top: number = HEIGHT;
  let bottom = -1;
  for (let y = rect.y; y < rect.y + rect.height; y += 1) {
    if (!hasInk(gray, rect.x, y, rect.width, 1)) continue;
    if (top === HEIGHT) top = y;
    bottom = y;
  }
  assert.ok(top >= rect.y, "时间墨迹早于矩形顶 / time ink above the rect");
  assert.ok(bottom < rect.y + rect.height, "时间墨迹越过矩形底 / time ink below the rect");
  const topSpace = top - rect.y;
  const bottomSpace = rect.y + rect.height - 1 - bottom;
  assert.ok(
    Math.abs(topSpace - bottomSpace) <= 2,
    `时间上下留白不等：${topSpace} vs ${bottomSpace} / time ink is off-centre`,
  );
});

/* ---- 阳历字号 / Date line size ---- */

// 阳历行最宽的日期：两位数的月份加 31 日。/ The widest date line: a two-digit month and the 31st.
const WIDEST_DATE = Date.UTC(2026, 11, 31, 4, 30, 0);

// 时钟矩形里按行切出的墨迹条带，从时间的行往下排；日期行是其中的后几条。
// The ink bands inside the clock rectangle, split by row and ordered from the time row down; the
// date row is the last of them.
function rectBands(gray: Uint8Array, rect: { y: number; height: number }): Array<[number, number]> {
  return inkBands(gray, CLOCK_BOARD.margin, CLOCK_BOARD.leftWidth).filter(
    ([top, bottom]) => top >= rect.y && bottom < rect.y + rect.height,
  );
}

test("compactDateText：YYYY.MM.DD，按给定时区取", () => {
  assert.equal(compactDateText(NOW, ZONE), "2026.12.13");
  assert.equal(compactDateText(WIDEST_DATE, ZONE), "2026.12.31");
  // 04:30 UTC 是上海同日，换到 UTC 日期仍是 2026.12.13。
  // 04:30 UTC is the same day in Shanghai, and UTC still reads 2026.12.13.
  assert.equal(compactDateText(NOW, "UTC"), "2026.12.13");
});

test("datePx：本帧恒为 0，日期改由顶栏画", () => {
  assert.equal(clockBoardRect(input()).datePx, 0);
  assert.equal(clockBoardRect(input({ now: WIDEST_DATE })).datePx, 0);
});

test("时钟矩形：只画时间，不再画日期行", () => {
  const now = WIDEST_DATE;
  const gray = paintClockBoard(input({ now }));
  const rect = clockBoardRect(input({ now }));
  const bands = rectBands(gray, rect);
  assert.equal(bands.length, 1, `矩形里出现了 ${bands.length} 条墨迹带 / expected only the time band`);
  const inkRight = rightmostInk(gray, bands[0]![0], bands[0]![1]);
  assert.ok(inkRight >= CLOCK_BOARD.margin, "时间行没有墨 / no ink in the time row");
  assert.ok(inkRight <= CLOCK_BOARD.margin + CLOCK_BOARD.leftWidth, "时间行越出左栏 / time runs past the column");
});

test("顶部日期：最宽的日期仍在顶栏里，不撞右侧胶囊", () => {
  const now = WIDEST_DATE;
  assert.equal(compactDateText(now, ZONE), "2026.12.31");
  assert.equal(clockDateText(now, ZONE), "2026 年 12 月 31 日 · 周四");
  const gray = paintClockBoard(input({ now, almanac: ALMANAC }));
  assert.ok(hasInk(gray, CLOCK_BOARD.margin, CLOCK_BOARD.margin, CLOCK_BOARD.leftWidth, CLOCK_BOARD.topBarHeight));
  // 顶栏墨迹不越过右边界。
  // Top bar ink never crosses the right margin.
  for (let y = 0; y < BODY_TOP; y += 1) {
    assert.equal(rowInk(gray, y, WIDTH - CLOCK_BOARD.margin, CLOCK_BOARD.margin), 0, `顶栏越出右边界：y=${y}`);
  }
  // 右上角仍然是白底（胶囊右边缘不越过 margin）。
  // The top-right corner stays white (the capsule stops at the margin).
  assert.equal(pixelAt(gray, WIDTH - CLOCK_BOARD.margin, 72), 255);
});

test("超长地名：折在左栏里", () => {
  const place = "内蒙古自治区呼伦贝尔市额尔古纳市恩和俄罗斯族民族乡上库力街道办事处";
  const long = paintClockBoard(input({ weather: { ...WEATHER, place } }));
  assertRightColumnInside(long);
  // 矩形不随文字变：几何只由字号与字体决定。
  // The rectangle never follows the text: geometry comes from sizes and the font alone.
  assert.deepEqual(clockBoardRect(input({ weather: { ...WEATHER, place } })), clockBoardRect(input()));
});

test("天气缺失：不抛错，左栏仍有墨", () => {
  const gray = paintClockBoard(input({ weather: null }));
  assert.equal(gray.length, PIXELS);
  // 天气段里的「未知」与「—」仍然落笔，所以左栏不是空白。
  // 未知 and — are still painted in the weather segment, so the left column is not empty.
  assert.ok(hasInk(gray, CLOCK_BOARD.margin, 0, CLOCK_BOARD.leftWidth, HEIGHT));
});

test("时区：同一 now 在 Asia/Shanghai 与 UTC 出不同 HH:MM", () => {
  const shanghai = clockTimeText(NOW, "Asia/Shanghai");
  const utc = clockTimeText(NOW, "UTC");
  assert.equal(shanghai, "12:30");
  assert.equal(utc, "04:30");
  assert.notEqual(shanghai, utc);
  assert.match(clockDateText(NOW, "Asia/Shanghai"), /^2026 年 12 月 13 日 · 周日$/);
  assert.match(clockDateText(NOW, "UTC"), /^2026 年 12 月 13 日 · 周日$/);
});

test("天气图标：七个图形名都在图标区域落墨", () => {
  const area = iconArea();
  for (const symbol of SYMBOLS) {
    const gray = weatherFrame(symbol);
    assert.ok(
      hasInk(gray, area.left, area.top, area.width, area.height),
      `图标「${symbol}」没有墨 / no ink in the icon area`,
    );
  }
});

// 两种图标的墨迹差异：切片里灰度不同的像素数。/ Ink difference: how many slice entries differ.
function iconDiff(left: Uint8Array, right: Uint8Array): number {
  const a = iconSlice(left);
  const b = iconSlice(right);
  let diff = 0;
  for (let index = 0; index < a.length; index += 1) if (a[index] !== b[index]) diff += 1;
  return diff;
}

// 图标方框的顶：没有天气时那条横线画在方框正中（top + side * 0.5），所以顶 = 横线中心 - side / 2。
// The icon box's top: the no-weather bar sits at the box's middle (top + side * 0.5), so the top is
// that bar's centre minus half a side.
function iconBoxTop(): number {
  const area = iconArea();
  const gray = paintClockBoard(input({ weather: null }));
  let first = -1;
  let last = -1;
  for (let y = area.top; y < area.top + area.height; y += 1) {
    if (rowInk(gray, y, area.left, area.width) === 0) continue;
    if (first < 0) first = y;
    last = y;
  }
  assert.ok(first >= 0, "没有天气时图标区域没有墨 / no ink for the no-weather bar");
  return Math.round((first + last) / 2 - CLOCK_BOARD.iconBox / 2);
}

// 只把黑墨（灰度 < 128）算作墨迹，抗锯齿灰阶（>= 128）不算。/ Only black ink (gray < 128) counts.
const BLACK_INK = 128;

// 天气段的黑墨外接框；没有黑墨时返回 null。纵向限于图标区域，横向一直扫到温度那一列之前，
// 所以溢进图标与温度之间空隙的墨也能被量到。
// The bounding box of the weather segment's black ink, or null. Vertically it stays inside the icon
// area; horizontally it reaches up to the temperature column, so ink in the gap is measured too.
function inkBounds(gray: Uint8Array): { left: number; top: number; right: number; bottom: number } | null {
  const area = iconArea();
  const limitX = area.left + CLOCK_BOARD.iconBox + CLOCK_BOARD.weatherRowGap; // 温度左边界
  let left = Number.POSITIVE_INFINITY;
  let top = Number.POSITIVE_INFINITY;
  let right = -1;
  let bottom = -1;
  for (let y = area.top; y < area.top + area.height; y += 1) {
    for (let x = area.left; x < limitX; x += 1) {
      if (pixelAt(gray, x, y) >= BLACK_INK) continue;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      if (y > bottom) bottom = y;
    }
  }
  return right < 0 ? null : { left, top, right, bottom };
}

// 降水必须与纯云明显不同：实测 1475~1583 px，取 1000 px 下限。
// Precipitation must differ clearly from a plain cloud: measured 1475~1583 px, floor 1000 px.
test("天气图标：降水与多云差得足够多", () => {
  const cloud = weatherFrame("cloudy");
  for (const symbol of ["rain", "snow", "thunder"] as const) {
    const diff = iconDiff(weatherFrame(symbol), cloud);
    assert.ok(diff >= 1000, `${symbol} 与 cloudy 太像：只差 ${diff} px / too alike`);
  }
});

// 三种降水彼此也要可分：实测 110~180 px，取 50 px 下限。
// The three kinds of precipitation must also separate: measured 110~180 px, floor 50 px.
test("天气图标：三种降水两两可分", () => {
  const pairs: Array<[WeatherSymbol, WeatherSymbol]> = [
    ["rain", "snow"],
    ["rain", "thunder"],
    ["snow", "thunder"],
  ];
  for (const [left, right] of pairs) {
    const diff = iconDiff(weatherFrame(left), weatherFrame(right));
    assert.ok(diff >= 50, `${left} 与 ${right} 太像：只差 ${diff} px / too alike`);
  }
});

// 不压字：横向允许溢进图标与温度之间的 18 px 空隙（cloudy 的右圆会到 x=138），
// 但黑墨绝不能碰到温度那一列（温度左边界 = margin + iconBox + weatherRowGap = 146）。
// 纵向仍需落在天气段（由 iconArea() 的 y 范围给）。
// No clash with the text: ink may spill into the 18 px gap between icon and temperature (cloudy's
// right circle reaches x=138), but black ink must never touch the temperature column (its left edge is
// margin + iconBox + weatherRowGap = 146). Vertically it still stays in the weather segment.
test("天气图标：黑墨不压到温度文字", () => {
  const limitX = CLOCK_BOARD.margin + CLOCK_BOARD.iconBox + CLOCK_BOARD.weatherRowGap - 2;
  for (const symbol of SYMBOLS) {
    const box = inkBounds(weatherFrame(symbol)); // 只扫 < 128 的像素 / only pixels below 128
    assert.ok(box !== null, `${symbol} 没有黑墨 / no black ink`);
    assert.ok(box.right <= limitX, `${symbol} 横向压到温度: right=${box.right} > ${limitX}`);
    assert.ok(box.left >= 0, `${symbol} 越出左边界`);
  }
});

// 降水确实在云下：方框顶 + 0.76 × 84 到方框底这段里的墨迹像素数不少于 80。
// Precipitation sits under the cloud: the band from box top + 0.76 x 84 down to the box bottom holds
// at least 80 inked pixels.
test("天气图标：降水画在云底以下", () => {
  const area = iconArea();
  const from = Math.ceil(iconBoxTop() + 0.76 * CLOCK_BOARD.iconBox);
  const to = iconBoxTop() + CLOCK_BOARD.iconBox;
  for (const symbol of ["rain", "snow", "thunder"] as const) {
    const gray = weatherFrame(symbol);
    let ink = 0;
    for (let y = from; y < to; y += 1) {
      for (let x = area.left; x < area.left + area.width; x += 1) {
        if (pixelAt(gray, x, y) !== 255) ink += 1;
      }
    }
    assert.ok(ink >= 80, `「${symbol}」云底以下只有 ${ink} 个墨点 / too few ink dots under the cloud`);
  }
});

test("天气图标：没有天气时仍落一条横线，不抛错", () => {
  const area = iconArea();
  const gray = paintClockBoard(input({ weather: null }));
  assert.equal(gray.length, PIXELS);
  assert.ok(hasInk(gray, area.left, area.top, area.width, area.height));
});

test("todayPlan：混合清单只留第一个清单区块里今天到期的未完成项", () => {
  const blocks: DashboardBlock[] = [
    { type: "text", heading: "开头", body: "这段文字里没有任务。" },
    {
      type: "list",
      heading: "清单",
      items: [
        { text: "已完成的事", done: true, due: "2026-12-13" },
        { text: "没有截止日" },
        { text: "下个月", due: "2027-01-05" },
        { text: "今天到期", due: "2026-12-13" },
        { text: "昨天逾期", due: "2026-12-12" },
        { text: "上周", due: "2026-12-06" },
        { text: "坏日期", due: "下周三" },
        { text: "月末", due: "2026-11-30" },
      ],
    },
    {
      type: "list",
      heading: "第二个清单",
      items: [{ text: "第二个清单的任务", due: "2026-11-01" }],
    },
  ];

  const today = todayPlan(blocks, NOW, ZONE);
  assert.equal(today.heading, "今日 · 4 项");
  // 行数上限已经放宽，四条全进计划；筛选与排序规则不变。
  // The row cap is gone, so all four rows make the plan; the filter and the order are unchanged.
  assert.equal(today.remaining, 0);
  assert.deepEqual(
    today.shown.map((row) => row.text),
    ["月末", "上周", "昨天逾期", "今天到期"],
  );
  assert.deepEqual(
    today.shown.map((row) => row.due),
    ["11-30", "12-6", "12-12", "今天"],
  );
  assert.ok(today.shown.every((row) => !row.done));

  // 今天到期那条显示「今天」；清单里的顺序在同一天内保持。
  // Today's own deadline reads 今天, and the checklist's order holds within one day.
  const sameDayBlocks: DashboardBlock[] = [
    {
      type: "list",
      items: [
        { text: "昨天", due: "2026-12-12" },
        { text: "今天", due: "2026-12-13" },
        { text: "今天也算", due: "2026-12-13T23:00:00+08:00" },
      ],
    },
  ];
  const sameDay = todayPlan(sameDayBlocks, NOW, ZONE);
  assert.equal(sameDay.heading, "今日 · 3 项");
  assert.deepEqual(
    sameDay.shown.map((row) => row.text),
    ["昨天", "今天", "今天也算"],
  );
  assert.deepEqual(
    sameDay.shown.map((row) => row.due),
    ["12-12", "今天", "今天"],
  );
  assert.equal(sameDay.remaining, 0);
});

test("todayPlan：没有清单区块时是空计划，不抛错", () => {
  const empty = todayPlan([], NOW, ZONE);
  assert.deepEqual(empty, { heading: "今日", shown: [], remaining: 0 });

  const onlyText = todayPlan([{ type: "text", body: "只有一段话。" }], NOW, ZONE);
  assert.deepEqual(onlyText, { heading: "今日", shown: [], remaining: 0 });
});

test("quoteOfDay：同一天恒定、相邻两天不同、池子至少 30 条", () => {
  assert.ok(QUOTES.length >= 30);

  const morning = quoteOfDay(Date.UTC(2026, 11, 13, 0, 5, 0), ZONE);
  const evening = quoteOfDay(Date.UTC(2026, 11, 13, 15, 50, 0), ZONE);
  assert.deepEqual(morning, evening);

  const nextDay = quoteOfDay(Date.UTC(2026, 11, 14, 4, 30, 0), ZONE);
  assert.notEqual(morning.text, nextDay.text);

  // 每条都有正文；作者可有可无，本库都有。
  // Every entry has text; the author is optional and this library always fills it in.
  for (const quote of QUOTES) {
    assert.ok(quote.text.length > 0);
  }
});

test("右栏：x >= rightLeft 现在有墨，且不越过右边界与下边界", () => {
  const withContent = paintClockBoard(
    input({
      quote: { text: "学而时习之，不亦说乎。", author: "孔子" },
      plan: plan([task("写验收命令", "今天"), task("读一遍 ADR", "12-12")]),
    }),
  );
  assert.ok(hasInk(withContent, CLOCK_BOARD.rightLeft, 0, WIDTH - CLOCK_BOARD.rightLeft, HEIGHT));
  assertRightColumnInside(withContent);
});

test("右栏：quote 为 null 且计划为空时仍有细线与「今天没有到期的事」", () => {
  const gray = paintClockBoard(input({ quote: null, plan: EMPTY_PLAN }));
  assert.ok(hasInk(gray, CLOCK_BOARD.rightLeft, 0, WIDTH - CLOCK_BOARD.rightLeft, HEIGHT));

  const bands = inkBands(gray, CLOCK_BOARD.rightLeft, WIDTH - CLOCK_BOARD.rightLeft);
  // 上段是名言段，但 quote 为 null 时一笔不画，所以第一条带就是那条 1 px 细线。
  // The top segment is the quote, and a null quote paints nothing, so the first band is the hairline.
  const [first, second, third] = bands;
  assert.ok(first !== undefined && second !== undefined && third !== undefined, `带数不足 / too few bands: ${bands.length}`);
  assert.ok(first[0] >= CLOCK_BOARD.margin);
  assert.ok(first[1] - first[0] <= 1, `细线不是 1 px：${first[1] - first[0] + 1}`);
  assert.ok(rowInk(gray, first[0], CLOCK_BOARD.rightLeft, WIDTH - CLOCK_BOARD.rightLeft) >= 500);
  // 后面两条带分别是小标题与「今天没有到期的事」。
  // The next two bands are the heading and the empty-plan line.
  assert.equal(bands.length, 3);
  assertRightColumnInside(gray);
});

test("右栏：3 条任务 + 2 条溢出合计 5 条时计数写 05，溢出不再单独成行", () => {
  const shown = [task("第一条", "今天"), task("第二条", "12-12", true), task("第三条", "11-30")];
  const five = paintClockBoard(input({ quote: null, plan: plan(shown, 2) }));
  const bands = inkBands(five, CLOCK_BOARD.rightLeft, WIDTH - CLOCK_BOARD.rightLeft);
  // 任务横线 + 标题 + 3 行 + 2 条行间细线 = 7 条带，没有旧的「还有 N 项」行。
  // Tasks rule + heading + 3 rows + 2 hairlines = 7 bands; no old overflow line.
  assert.equal(bands.length, 7);
  assert.equal(taskCountText(5, shown.length), "05");
  assertRightColumnInside(five);
});

// 右栏里最低的有墨行；整栏空白时返回 -1。
// The lowest row carrying ink in the right column; -1 when the column is blank.
function rightColumnLowestInk(gray: Uint8Array): number {
  const width = WIDTH - CLOCK_BOARD.rightLeft;
  for (let y = HEIGHT - 1; y >= 0; y -= 1) {
    if (rowInk(gray, y, CLOCK_BOARD.rightLeft, width) > 0) return y;
  }
  return -1;
}

// 右栏里的一切墨迹都不许踩到下边界（高度减两个 margin）。
// No ink in the right column may cross the bottom boundary (the height minus both margins).
function assertRightColumnAboveBottom(gray: Uint8Array): void {
  const lowest = rightColumnLowestInk(gray);
  assert.ok(lowest >= 0, "右栏没有墨 / no ink in the right column");
  const bottom = HEIGHT - CLOCK_BOARD.margin;
  assert.ok(lowest <= bottom, `右栏墨迹踩到 y=${lowest}，超过 ${bottom} / the right column runs past ${bottom}`);
}

// 七条计划的行文本，每天只变序号。/ Seven task rows; only the number changes per row.
function taskRows(count: number): ClockTask[] {
  return Array.from({ length: count }, (_, index) => task(`第 ${index + 1} 条任务`, "今天"));
}

test("右栏：7 条计划 + 名言 + 农历仍落在下边界以内", () => {
  const gray = paintClockBoard(
    input({
      quote: { text: "学而时习之，不亦说乎。", author: "孔子" },
      plan: plan(taskRows(7)),
      almanac: ALMANAC,
    }),
  );
  // 任务行数按新的固定任务区高度截断，墨迹仍不越过下边界。
  // Rows are trimmed to the new fixed task area, and ink still stays above the bottom boundary.
  assertRightColumnAboveBottom(gray);
  assertRightColumnInside(gray);
});

test("右栏：6 条计划完整显示 6 行，计数写 06", () => {
  const rows = taskRows(6);
  const six = paintClockBoard(input({ quote: null, plan: plan(rows) }));
  const bands = inkBands(six, CLOCK_BOARD.rightLeft, WIDTH - CLOCK_BOARD.rightLeft);
  // 任务横线 + 标题 + 6 行 + 5 条行间细线 = 13 条带。
  // Tasks rule + heading + 6 rows + 5 hairlines = 13 bands.
  assert.equal(bands.length, 13);
  assert.equal(taskCountText(6, 6), "06");
  assertRightColumnAboveBottom(six);
  assertRightColumnInside(six);
});

test("右栏：7 条计划只画 6 行，计数写 06+1", () => {
  const rows = taskRows(7);
  const seven = paintClockBoard(input({ quote: null, plan: plan(rows) }));
  const sixPlusOne = paintClockBoard(input({ quote: null, plan: plan(rows.slice(0, 6), 1) }));
  const sixOnly = paintClockBoard(input({ quote: null, plan: plan(rows.slice(0, 6)) }));
  // 七条只画前六行，第七条仅在计数里体现：与「六条 + 溢出 1」逐像素相同。
  // Seven rows paint only the first six, row 7 shows in the count only: same as 6 rows + 1 left.
  assert.deepEqual(seven, sixPlusOne);
  assert.notDeepEqual(seven, sixOnly);
  const bands = inkBands(seven, CLOCK_BOARD.rightLeft, WIDTH - CLOCK_BOARD.rightLeft);
  assert.equal(bands.length, 13);
  assert.equal(taskCountText(7, 6), "06+1");
  assertRightColumnAboveBottom(seven);
  assertRightColumnInside(seven);
});

test("右栏：13 条计划也只画 6 行，计数写 06+7", () => {
  const rows = taskRows(13);
  const gray = paintClockBoard(input({ quote: null, plan: plan(rows) }));
  const bands = inkBands(gray, CLOCK_BOARD.rightLeft, WIDTH - CLOCK_BOARD.rightLeft);
  assert.equal(bands.length, 13);
  assert.equal(taskCountText(13, 6), "06+7");
  assertRightColumnAboveBottom(gray);
  assertRightColumnInside(gray);
});

test("右栏：待办标题顶距公共分割线 14 px", () => {
  const gray = paintClockBoard(input({ quote: null, plan: EMPTY_PLAN }));
  const bands = darkBands(gray, CLOCK_BOARD.rightLeft, WIDTH - CLOCK_BOARD.rightLeft, COMMON_RULE_Y + 1, HEIGHT);
  assert.ok(bands.length > 0, "待办区没有黑墨 / no dark ink in the task area");
  assert.ok(
    Math.abs(bands[0]![0] - (COMMON_RULE_Y + 14)) <= 1,
    `标题顶距分割线 ${bands[0]![0] - COMMON_RULE_Y} px，应为 14 / heading is off the 14 px gap`,
  );
});

test("右栏：标题里的「（数据过期）」后缀留着，写成 今日待办（数据过期）", () => {
  assert.equal(taskHeadingText("今日 · 3 项"), "今日待办");
  assert.equal(taskHeadingText("今日 · 3 项（数据过期）"), "今日待办（数据过期）");
  const rows = taskRows(3);
  const plain = paintClockBoard(input({ quote: null, plan: plan(rows) }));
  const stale = paintClockBoard(input({ quote: null, plan: { ...plan(rows), heading: "今日 · 3 项（数据过期）" } }));
  // 排版只换标题文案，后缀要活到落笔。
  // The layout swaps the heading text, so the suffix has to reach the canvas.
  assert.notDeepEqual(stale, plain);
});

test("右栏：待办标题 今日待办、计数补零到两位", () => {
  assert.equal(taskCountText(0, 0), "00");
  assert.equal(taskCountText(5, 5), "05");
  assert.equal(taskCountText(6, 6), "06");
  assert.equal(taskCountText(7, 6), "06+1");
  assert.equal(taskCountText(13, 6), "06+7");
  const five = paintClockBoard(input({ quote: null, plan: plan(taskRows(5)) }));
  const headingBand = darkBands(five, CLOCK_BOARD.rightLeft, WIDTH - CLOCK_BOARD.rightLeft, 300, 350)[0]!;
  // 标题行右端有计数墨（05 靠右边界）。
  // The right end of the heading row carries the count (05 sits at the right margin).
  assert.ok(
    hasInk(five, RIGHT_RIGHT - 60, headingBand[0], 60, headingBand[1] - headingBand[0] + 1),
    "标题行右端没有计数墨 / no count ink at the heading row's right end",
  );
});

test("右栏：任务行高 46、复选框 20 px、行间细线最后一行不画", () => {
  assert.equal(CLOCK_BOARD.taskBox, 20);
  assert.equal(CLOCK_BOARD.taskSize, 26);
  const rows = [task("第一条", "今天"), task("第二条", "")];
  const gray = paintClockBoard(input({ quote: null, plan: plan(rows) }));
  const bands = darkBands(gray, CLOCK_BOARD.rightLeft, WIDTH - CLOCK_BOARD.rightLeft, 360, HEIGHT);
  assert.equal(bands.length, 2, `应恰好画 2 行任务 / expected exactly two task rows`);
  assert.equal(bands[1]![0] - bands[0]![0], 46, "行高应为 46 / the row pitch should be 46");
  // 两行之间画 1 px #E2E2E2 细线（灰度 226），最后一行之后不画。
  // Between the two rows sits one 1 px #E2E2E2 hairline (gray 226), none after the last row.
  const separators: number[] = [];
  for (let y = 350; y < HEIGHT; y += 1) {
    if (pixelAt(gray, 900, y) === 226) separators.push(y);
  }
  assert.equal(separators.length, 1);
  assert.ok(separators[0]! > bands[0]![1] && separators[0]! < bands[1]![0]);
  // 复选框边框 #555555（灰度 85）落在第 1 行左边。
  // The checkbox border #555555 (gray 85) sits at the left of row 1.
  assert.ok(
    hasInk(gray, CLOCK_BOARD.rightLeft, bands[0]![0], CLOCK_BOARD.taskBox, bands[0]![1] - bands[0]![0] + 1),
  );
});

test("右栏与左栏：任务横线、天气横线与竖线都落 #BBBBBB", () => {
  const gray = paintClockBoard(input({ quote: null, plan: EMPTY_PLAN }));
  // 待办横线：y=315，从 rightLeft 到 rightRight。
  // Tasks rule: y=315, from rightLeft to rightRight.
  for (const x of [CLOCK_BOARD.rightLeft, 900, RIGHT_RIGHT - 1]) {
    assert.equal(pixelAt(gray, x, 315), 187, `待办横线 ${x},315 不是 #BBBBBB`);
  }
  assert.equal(pixelAt(gray, CLOCK_BOARD.rightLeft - 1, 315), 255);
  assert.equal(pixelAt(gray, RIGHT_RIGHT, 315), 255);
  // 天气横线：y=315，从左栏左边到 margin + leftWidth (585)。
  // Weather rule: y=315, from the left column's left edge to margin + leftWidth (585).
  for (const x of [CLOCK_BOARD.margin, 300, COLUMN_LINE_X - 1]) {
    assert.equal(pixelAt(gray, x, WEATHER_RULE_Y), 187, `天气横线 ${x},${WEATHER_RULE_Y} 不是 #BBBBBB`);
  }
  assert.equal(pixelAt(gray, COLUMN_LINE_X + 1, WEATHER_RULE_Y), 255);
  // 竖线：x=585，从 BODY_TOP (106) 到 height - margin (644)，不含 644。
  // Column divider: x=585, from BODY_TOP (106) to height - margin (644), excluding 644.
  for (const y of [BODY_TOP, 400, HEIGHT - CLOCK_BOARD.margin - 1]) {
    assert.equal(pixelAt(gray, COLUMN_LINE_X, y), 187, `竖线 ${COLUMN_LINE_X},${y} 不是 #BBBBBB`);
  }
  assert.equal(pixelAt(gray, COLUMN_LINE_X, HEIGHT - CLOCK_BOARD.margin), 255);
});

test("右栏：名言用 34 px 衬线，最多 3 行，作者右对齐", () => {
  assert.equal(CLOCK_BOARD.quoteSize, 34);
  const longQuote = {
    text: "君子坦荡荡，小人长戚戚。学而时习之，不亦说乎。有朋自远方来，不亦乐乎。人不知而不愠，不亦君子乎？",
    author: "孔子",
  };
  const gray = paintClockBoard(input({ quote: longQuote }));
  // 名言区正文（x >= 正文左沿 694）的黑墨条带 = 最多 3 行正文 + 1 行作者。
  // Dark-ink bands right of the body edge (694) = at most 3 body lines plus 1 author line.
  const bands = darkBands(
    gray,
    CLOCK_BOARD.rightLeft + 72,
    RIGHT_RIGHT - (CLOCK_BOARD.rightLeft + 72),
    106,
    315,
  );
  assert.equal(bands.length, 4, `名言区有 ${bands.length} 条黑墨带 / expected 3 lines plus author`);
  const authorBand = bands[3]!;
  // 作者右对齐到右边界（1176 前 80 px 内有墨）。
  // The author is right-aligned to the margin (ink within 80 px left of 1176).
  assert.ok(
    hasInk(gray, RIGHT_RIGHT - 80, authorBand[0], 80, authorBand[1] - authorBand[0] + 1),
    "作者不在右栏右侧 / author is not on the right side",
  );
  // 装饰引号：左侧专用栏里有 #DDDDDD 浅灰墨。
  // Decorative mark: light gray #DDDDDD ink in the left gutter.
  let markInk = 0;
  for (let y = 106; y < COMMON_RULE_Y; y += 1) {
    for (let x = CLOCK_BOARD.rightLeft; x < CLOCK_BOARD.rightLeft + 72; x += 1) {
      const value = pixelAt(gray, x, y);
      if (value >= 210 && value <= 235) markInk += 1;
    }
  }
  assert.ok(markInk > 50, `装饰引号没墨：${markInk} px / no decorative mark ink`);
});

test("名言：引号不压正文（间距 ≥8 px）、正文居中、作者行底距 315 为 16 px", () => {
  const quote = { text: "学而时习之，不亦说乎。", author: "孔子" };
  const gray = paintClockBoard(input({ quote }));
  // 装饰引号 bbox：左侧专用栏内的 #DDDDDD 墨迹。
  // Decorative mark bbox: #DDDDDD ink inside the left gutter.
  let markLeft: number = WIDTH;
  let markRight = -1;
  let markTop: number = HEIGHT;
  let markInk = 0;
  for (let y = BODY_TOP; y < COMMON_RULE_Y; y += 1) {
    for (let x = CLOCK_BOARD.rightLeft; x < CLOCK_BOARD.rightLeft + 72; x += 1) {
      const value = pixelAt(gray, x, y);
      if (value < 210 || value > 235) continue;
      markInk += 1;
      markLeft = Math.min(markLeft, x);
      markRight = Math.max(markRight, x);
      markTop = Math.min(markTop, y);
    }
  }
  assert.ok(markInk > 50, `装饰引号没墨：${markInk} px / no decorative mark ink`);
  assert.ok(markLeft >= CLOCK_BOARD.rightLeft, "引号越出专用栏左边 / mark past the gutter's left edge");
  assert.ok(markRight < CLOCK_BOARD.rightLeft + 72, "引号越出专用栏右边 / mark past the gutter's right edge");
  assert.ok(markTop >= BODY_TOP + 2, `引号上沿太靠上：${markTop} / mark top too high`);

  const bands = darkBands(gray, CLOCK_BOARD.rightLeft + 72, RIGHT_RIGHT - (CLOCK_BOARD.rightLeft + 72), 106, 315);
  assert.equal(bands.length, 2, `应有一条正文加一条作者 / expected one body line plus author`);
  const body = bands[0]!;
  const author = bands[1]!;
  // 正文墨迹左沿与引号右沿的水平间距。
  // Horizontal gap between the body's ink left edge and the mark's ink right edge.
  let bodyLeft: number = WIDTH;
  for (let y = body[0]; y <= body[1]; y += 1) {
    for (let x = CLOCK_BOARD.rightLeft + 72; x < RIGHT_RIGHT; x += 1) {
      if (pixelAt(gray, x, y) < 128) bodyLeft = Math.min(bodyLeft, x);
    }
  }
  assert.ok(bodyLeft - markRight >= 8, `引号压到正文：间距 ${bodyLeft - markRight} px / mark clashes with body`);
  // 正文在正文可用区（BODY_TOP 到作者行顶上方 8 px）内大致垂直居中。
  // The body sits roughly centred in its available area (BODY_TOP to 8 px above the author line).
  const authorTop = COMMON_RULE_Y - 16 - CLOCK_BOARD.authorSize;
  const topSpace = body[0] - BODY_TOP;
  const bottomSpace = authorTop - 8 - 1 - body[1];
  assert.ok(
    Math.abs(topSpace - bottomSpace) <= 4,
    `正文上下留白差 ${Math.abs(topSpace - bottomSpace)} px / body is off-centre`,
  );
  // 作者行底距公共分割线 16 px（±1）。
  // The author line's bottom sits 16 px above the common rule (+/-1).
  const authorGap = COMMON_RULE_Y - (author[1] + 1);
  assert.ok(Math.abs(authorGap - 16) <= 1, `作者行底距 ${authorGap} px / author bottom gap`);
});

test("天气区间文案：负温也用「 ~ 」，没有天气时一个破折号", () => {
  assert.equal(weatherRangeText(WEATHER), "6° ~ 18°");
  assert.equal(weatherRangeText({ ...WEATHER, low: -7, high: -2 }), "-7° ~ -2°");
  assert.equal(weatherRangeText({ ...WEATHER, low: -3, high: 5 }), "-3° ~ 5°");
  assert.equal(weatherRangeText(null), "—");
});

/* ---- 折行避头 / Line-start prohibition ---- */

test("避头：断点落在标点前时把它留在上一行", () => {
  const chars = Array.from("学而不思则罔，思而不学则殆。");
  const pause = chars.indexOf("，");
  assert.equal(shiftBreak(chars, pause), pause + 1, "逗号不该落到下一行行首 / a comma never opens a line");
  const full = chars.indexOf("。");
  assert.equal(shiftBreak(chars, full), full + 1, "句号不该落到下一行行首 / a full stop never opens a line");
});

test("避头：连续两个禁则字符一起留在上一行", () => {
  const chars = Array.from("所见即所得。）");
  const at = chars.length - 2;
  assert.equal(chars[at], "。");
  assert.equal(shiftBreak(chars, at), at + 2, "。」要一起留在上一行 / both marks stay on the previous line");
});

test("避头：最多右移两次，三个连排标点不会整段搬走", () => {
  const chars = Array.from("？！」后");
  assert.equal(shiftBreak(chars, 0), 2, "最多右移两次 / at most two shifts");
});

test("避头：断点在行尾、普通字或英文空格前时原样返回", () => {
  const chars = Array.from("今天没有到期的事");
  assert.equal(shiftBreak(chars, chars.length), chars.length, "断点在行尾原样返回 / an end-of-line break stays put");
  assert.equal(shiftBreak(chars, 2), 2, "普通字不打乱断点 / an ordinary character keeps the break");
  const ascii = Array.from("Read Pico is here");
  assert.equal(shiftBreak(ascii, 4), 4, "英文空格断行不回归 / a break at a space is unchanged");
});

/* ---- 农历行 / Almanac line ---- */

const ALMANAC: readonly AlmanacSegment[] = [
  { text: "冬月初五", bold: false },
  { text: "大雪", bold: true },
  { text: "距圣诞节 12 天", bold: false },
];

// 左栏从某一行往下、每一行是否有墨的连续段（上下沿都含）；矩形下方只有农历行与天气块两段。
// The left column's inked rows from a given row down, as contiguous runs (both edges inclusive);
// below the rect there are only the almanac line and the weather block.
function inkRuns(gray: Uint8Array, from: number): Array<{ top: number; bottom: number }> {
  const runs: Array<{ top: number; bottom: number }> = [];
  for (let y = from; y < HEIGHT; y += 1) {
    if (!hasInk(gray, CLOCK_BOARD.margin, y, CLOCK_BOARD.leftWidth, 1)) continue;
    const last = runs[runs.length - 1];
    if (last !== undefined && last.bottom === y - 1) last.bottom = y;
    else runs.push({ top: y, bottom: y });
  }
  return runs;
}

// 这几行里最右一个非白像素的 x；没有墨返回 -1。/ The rightmost inked x in these rows, or -1.
function rightmostInk(gray: Uint8Array, top: number, bottom: number): number {
  for (let x = CLOCK_BOARD.margin + CLOCK_BOARD.leftWidth - 1; x >= CLOCK_BOARD.margin; x -= 1) {
    for (let y = top; y <= bottom; y += 1) {
      if (pixelAt(gray, x, y) !== 255) return x;
    }
  }
  return -1;
}

test("农历：设备时钟矩形仍然全白", () => {
  const rect = clockBoardRect(input({ almanac: ALMANAC }));
  const gray = paintClockBoard(input({ paintClock: false, almanac: ALMANAC }));
  assertAllWhite(gray, rect.x, rect.y, rect.width, rect.height);
});

test("农历：移到顶部通栏，矩形下方只留天气", () => {
  const rect = clockBoardRect(input({ almanac: ALMANAC }));
  const withAlmanac = paintClockBoard(input({ paintClock: false, almanac: ALMANAC }));
  const without = paintClockBoard(input({ paintClock: false, almanac: [] }));
  assert.notDeepEqual(withAlmanac, without);
  // 两帧只在顶栏不同：正文起点以下逐像素相同。
  // The frames differ only in the top bar: identical pixel for pixel from the body top down.
  for (let y = BODY_TOP; y < HEIGHT; y += 1) {
    for (let x = 0; x < WIDTH; x += 1) {
      assert.equal(pixelAt(withAlmanac, x, y), pixelAt(without, x, y), `顶栏外被农历改动：(${x}, ${y})`);
    }
  }
  // 矩形下方是 1 px 天气横线（与矩形底共线）与居中的天气段。
  // Below the rect sit the 1 px weather rule (flush with the rect bottom) and the centred weather run.
  const runs = inkRuns(withAlmanac, rect.y + rect.height);
  assert.equal(runs.length, 2, `矩形下方有 ${runs.length} 段墨 / expected the weather rule and the weather run`);
  assert.deepEqual([runs[0]!.top, runs[0]!.bottom], [WEATHER_RULE_Y, WEATHER_RULE_Y]);
  assert.ok(runs[1]!.top > COMMON_RULE_Y, `天气墨迹早于 ${COMMON_RULE_Y + 1}：${runs[1]!.top}`);
});

test("农历：看板仍能画全（天气、名言、任务都在）", () => {
  const rect = clockBoardRect(input({ almanac: ALMANAC }));
  const gray = paintClockBoard({
    ...input({ paintClock: false, almanac: ALMANAC }),
    quote: quoteOfDay(NOW, ZONE),
    plan: plan([task("回邮件", "今天")], 2),
  });
  const runs = inkRuns(gray, rect.y + rect.height + 1);
  assert.ok(runs.length >= 1, `矩形下方没有墨 / no ink below the rect`);
  const weather = runs.find((run) => run.top > COMMON_RULE_Y);
  assert.ok(weather !== undefined, "矩形下方没有天气段 / no weather run below the rect");
  assert.ok(
    hasInk(gray, CLOCK_BOARD.margin, weather.top, CLOCK_BOARD.iconBox, weather.bottom - weather.top + 1),
    "天气图标没墨 / no ink in the weather icon",
  );
  assert.ok(
    hasInk(gray, CLOCK_BOARD.rightLeft, 0, WIDTH - CLOCK_BOARD.rightLeft, HEIGHT),
    "右栏没墨 / no ink in the right column",
  );
});

test("dateGap：恒为 0，带不带农历都一样", () => {
  assert.equal(clockBoardRect(input()).dateGap, 0);
  assert.equal(clockBoardRect(input({ almanac: ALMANAC })).dateGap, 0);
  assert.equal(clockBoardRect(input({ almanac: [] })).dateGap, 0);
});

test("农历：不给字段与给空数组逐字节相同", () => {
  const without = paintClockBoard(input());
  assert.deepEqual(paintClockBoard({ ...input(), almanac: [] }), without);
  // 段全是空串时同样一笔不画。/ All-empty segments paint nothing either.
  const blanks: readonly AlmanacSegment[] = [
    { text: "", bold: true },
    { text: "", bold: false },
  ];
  assert.deepEqual(paintClockBoard({ ...input(), almanac: blanks }), without);
  // 矩形仍由固定分区给出，与农历有无无关。
  // The rect comes from the fixed partitions, independent of the almanac.
  const rect = clockBoardRect(input());
  assert.deepEqual(clockBoardRect({ ...input(), almanac: [] }), rect);
  assert.deepEqual(clockBoardRect({ ...input(), almanac: blanks }), rect);
  assert.equal(rect.x, 40);
  assert.equal(rect.width, 545);
  assert.equal(rect.datePx, 0);
  assert.equal(rect.dateGap, 0);
});

test("农历：过长时截字，顶栏墨迹不越出右边界", () => {
  const right = WIDTH - CLOCK_BOARD.margin;
  // 顶栏里最右的一个墨点；横线与胶囊都不得越过 margin。
  // The rightmost ink in the top bar; neither rule nor capsule may cross the margin.
  function topInkRight(segments: readonly AlmanacSegment[]): number {
    const gray = paintClockBoard(input({ paintClock: false, almanac: segments }));
    let last = -1;
    for (let y = 0; y < BODY_TOP; y += 1) {
      for (let x = WIDTH - 1; x >= 0; x -= 1) {
        if (pixelAt(gray, x, y) !== 255) {
          if (x > last) last = x;
          break;
        }
      }
    }
    return last;
  }
  const long: readonly AlmanacSegment[] = [
    { text: "冬月廿九", bold: false },
    { text: "冰雪节、腊八节、小年、除夕", bold: true },
    { text: "距春节 62 天", bold: false },
  ];
  const last = topInkRight(long);
  assert.ok(last >= 0, "顶栏没有墨 / no ink in the top bar");
  assert.ok(last < right, `墨迹越出右边界：${last} >= ${right} / ink past the right margin`);
  const enormous: readonly AlmanacSegment[] = [{ text: "冬月廿九".repeat(20), bold: false }];
  const cutLast = topInkRight(enormous);
  assert.ok(cutLast >= 0, "截字后顶栏没有墨 / no ink after truncation");
  assert.ok(cutLast < right, `截字后越出右边界：${cutLast} >= ${right} / truncated ink past the right margin`);
});

test("顶部通栏：2 px 横线与右侧胶囊", () => {
  const gray = paintClockBoard(input({ almanac: ALMANAC }));
  const ruleY = CLOCK_BOARD.margin + CLOCK_BOARD.topBarHeight;
  assert.equal(ruleY, 104);
  assert.equal(CLOCK_BOARD.topRule, 2);
  for (const y of [ruleY, ruleY + 1]) {
    for (const x of [CLOCK_BOARD.margin, 600, WIDTH - CLOCK_BOARD.margin - 1]) {
      assert.equal(pixelAt(gray, x, y), 34, `横线 ${x},${y} 不是 #222222`);
    }
    assert.equal(pixelAt(gray, CLOCK_BOARD.margin - 1, y), 255, "横线越到左边距外");
    assert.equal(pixelAt(gray, WIDTH - CLOCK_BOARD.margin, y), 255, "横线越到右边距外");
  }
  // 胶囊底 #EAEAEA，右侧 16 px 内边距处只有底色。
  // The capsule fill is #EAEAEA; inside the right 16 px padding only the fill shows.
  assert.equal(pixelAt(gray, WIDTH - CLOCK_BOARD.margin - 8, 72), 234);
  assert.equal(pixelAt(gray, WIDTH - CLOCK_BOARD.margin, 72), 255);
  // 顶栏上方与左右边距全白。
  // Above the top bar and in both side margins everything stays white.
  assertAllWhite(gray, 0, 0, WIDTH, CLOCK_BOARD.margin);
  assertAllWhite(gray, 0, CLOCK_BOARD.margin, CLOCK_BOARD.margin, CLOCK_BOARD.topBarHeight);
});

test("固定分区：公共分割线 315，名言在 106–315 内，待办从 329 起", () => {
  const quoteGray = paintClockBoard(
    input({ quote: { text: "学而时习之，不亦说乎。", author: "孔子" }, plan: plan([task("写验收命令", "今天")]) }),
  );
  const quoteBands = darkBands(
    quoteGray,
    CLOCK_BOARD.rightLeft + 72,
    RIGHT_RIGHT - (CLOCK_BOARD.rightLeft + 72),
    106,
    315,
  );
  // 整段名言落在 106–315 之内。
  // The whole quote stays inside 106-315.
  assert.ok(quoteBands[0]![0] >= BODY_TOP, `名言早于正文顶：${quoteBands[0]![0]}`);
  assert.ok(quoteBands[quoteBands.length - 1]![1] < 315, `名言越过公共分割线：${quoteBands[quoteBands.length - 1]![1]}`);
  // quote 为 null 时右栏第一条带就是公共横线，固定落在 315。
  // With a null quote the first right-column band is the common rule, fixed at 315.
  const noQuote = paintClockBoard(input({ quote: null, plan: EMPTY_PLAN }));
  const bands = inkBands(noQuote, CLOCK_BOARD.rightLeft, WIDTH - CLOCK_BOARD.rightLeft);
  assert.deepEqual(bands[0], [COMMON_RULE_Y, COMMON_RULE_Y]);
});
