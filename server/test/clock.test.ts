/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：clock.ts 的宿主测试：帧尺寸、左栏结构（含设备时钟矩形留白）、设备端时钟矩形、
 * 天气缺失、时区、天气符号全在 BMP 段，以及本卡新增的今日任务筛选、名言按日轮换与右栏绘制。
 * 不联网，全部在进程内画。
 *
 * English: Host tests for clock.ts: frame size, left-column structure (including the blanked
 * device clock rectangle), the device clock rect, missing weather, the time zone, the BMP-only
 * weather symbols, and this task's additions — today's task filter, the daily quote rotation and
 * the right column's painting. No network, everything is painted in-process.
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  CLOCK_BOARD,
  clockBoardRect,
  clockDateText,
  clockTimeText,
  paintClockBoard,
  todayPlan,
  type ClockBoardInput,
  type ClockTask,
  type ClockTaskPlan,
  type ClockWeather,
} from "../src/render/clock.js";
import type { DashboardBlock } from "../src/render/document.js";
import { QUOTES, quoteOfDay } from "../src/render/quotes.js";
import { wmoSummary } from "../src/weather.js";

const WIDTH = CLOCK_BOARD.width;
const HEIGHT = CLOCK_BOARD.height;
const PIXELS = WIDTH * HEIGHT;

// 2026-12-13 12:30 上海 / 同日 04:30 UTC。/ 2026-12-13 12:30 in Shanghai, 04:30 the same day in UTC.
const NOW = Date.UTC(2026, 11, 13, 4, 30, 0);
const ZONE = "Asia/Shanghai";

const WEATHER: ClockWeather = {
  temperature: 13,
  high: 18,
  low: 6,
  code: "小雨",
  symbol: "☂",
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
  const bands: Array<[number, number]> = [];
  let start = -1;
  for (let y = 0; y < HEIGHT; y += 1) {
    const inked = rowInk(gray, y, left, width) > 0;
    if (inked && start < 0) start = y;
    if (!inked && start >= 0) {
      bands.push([start, y - 1]);
      start = -1;
    }
  }
  if (start >= 0) bands.push([start, HEIGHT - 1]);
  return bands;
}

// 右栏一切内容都落在 x < 1172、y < 640 之内。/ Everything in the right column stays inside that box.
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

test("clockBoardRect：矩形与字号落在左栏内", () => {
  const rect = clockBoardRect(input());
  assert.equal(rect.x, 44);
  assert.equal(rect.width, 530);
  assert.ok(rect.height > 0);
  assert.ok(rect.timePx <= CLOCK_BOARD.timeSize);
  assert.ok(rect.timePx >= CLOCK_BOARD.minimumSize);
  assert.equal(rect.datePx, 31);
  assert.ok(rect.dateGap >= 0);
  assert.ok(rect.x + rect.width <= 574);
  assert.ok(rect.y >= CLOCK_BOARD.margin);
  assert.ok(rect.y + rect.height <= HEIGHT - CLOCK_BOARD.margin);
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

test("天气符号全在 BMP 段", () => {
  const symbols = new Set<string>();
  for (let code = 0; code <= 99; code += 1) symbols.add(wmoSummary(code).symbol);
  assert.ok(symbols.size >= 7);
  for (const symbol of symbols) {
    for (const character of Array.from(symbol)) {
      const point = character.codePointAt(0)!;
      assert.ok(point < 0x10000, `符号「${symbol}」的码点 U+${point.toString(16)} 不在 BMP / not in the BMP`);
    }
  }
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
  assert.equal(today.remaining, 1);
  assert.deepEqual(
    today.shown.map((row) => row.text),
    ["月末", "上周", "昨天逾期"],
  );
  assert.deepEqual(
    today.shown.map((row) => row.due),
    ["11-30", "12-6", "12-12"],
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

test("右栏：x >= 618 现在有墨，且不越过 1172 / 640", () => {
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

test("右栏：3 条任务 + 2 条溢出时多出「还有 2 项」那一行", () => {
  const shown = [task("第一条", "今天"), task("第二条", "12-12", true), task("第三条", "11-30")];
  const three = paintClockBoard(input({ quote: null, plan: plan(shown, 0) }));
  const five = paintClockBoard(input({ quote: null, plan: plan(shown, 2) }));

  const threeBands = inkBands(three, CLOCK_BOARD.rightLeft, WIDTH - CLOCK_BOARD.rightLeft);
  const fiveBands = inkBands(five, CLOCK_BOARD.rightLeft, WIDTH - CLOCK_BOARD.rightLeft);
  // 细线 + 小标题 + 3 行 = 5 条带；有溢出时多一条在最后。
  // Hairline + heading + 3 rows = 5 bands; the overflow adds exactly one more, at the end.
  assert.equal(threeBands.length, 5);
  assert.equal(fiveBands.length, 6);
  const lastThree = threeBands.at(-1)!;
  const lastFive = fiveBands.at(-1)!;
  assert.ok(lastFive[0] > lastThree[0], "溢出那一行应画在任务行下面 / the overflow line sits below the rows");
  assert.ok(rowInk(five, lastFive[0], CLOCK_BOARD.rightLeft, WIDTH - CLOCK_BOARD.rightLeft) > 0);
  assertRightColumnInside(five);
});
