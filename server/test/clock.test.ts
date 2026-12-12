/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：clock.ts 的宿主测试：帧尺寸、左栏结构（含设备时钟矩形留白与右栏全白）、
 * 设备端时钟矩形、天气缺失、时区，以及天气符号全在 BMP 段。不联网，全部在进程内画。
 *
 * English: Host tests for clock.ts: frame size, left-column structure (including the blanked
 * device clock rectangle and the all-white right column), the device clock rect, missing weather,
 * the time zone and the BMP-only weather symbols. No network, everything is painted in-process.
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  CLOCK_BOARD,
  clockBoardRect,
  clockDateText,
  clockTimeText,
  paintClockBoard,
  type ClockBoardInput,
  type ClockWeather,
} from "../src/render/clock.js";
import { wmoSummary } from "../src/weather.js";

const WIDTH = CLOCK_BOARD.width;
const HEIGHT = CLOCK_BOARD.height;
const PIXELS = WIDTH * HEIGHT;

// 2026-12-13 12:30 上海 / 同日 04:30 UTC。/ 2026-12-13 12:30 in Shanghai, 04:30 the same day in UTC.
const NOW = Date.UTC(2026, 11, 13, 4, 30, 0);

const WEATHER: ClockWeather = {
  temperature: 13,
  high: 18,
  low: 6,
  code: "小雨",
  symbol: "☂",
  place: "保定·徐水",
};

function input(overrides: Partial<ClockBoardInput> = {}): ClockBoardInput {
  return {
    now: NOW,
    timezone: "Asia/Shanghai",
    weather: WEATHER,
    quote: null,
    tasks: [],
    paintClock: true,
    ...overrides,
  };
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

test("paintClockBoard：一帧 1216×684 灰度字节", () => {
  const gray = paintClockBoard(input());
  assert.equal(gray.length, PIXELS);
  assert.equal(PIXELS, 831744);
});

test("静止帧：左栏有墨、设备时钟矩形按 paintClock 留白、右栏整列全白", () => {
  const rect = clockBoardRect(input());

  const blank = paintClockBoard(input({ paintClock: false }));
  assertAllWhite(blank, rect.x, rect.y, rect.width, rect.height);
  // 时间矩形下方仍是天气段，说明留白只吃掉时间与日期两行。
  // Below the time rectangle sits the weather segment, so the blank covers those two lines only.
  assert.ok(hasInk(blank, CLOCK_BOARD.margin, rect.y + rect.height, CLOCK_BOARD.leftWidth, HEIGHT - rect.y - rect.height));

  const clock = paintClockBoard(input({ paintClock: true }));
  assert.ok(hasInk(clock, rect.x, rect.y, rect.width, rect.height));

  // 右栏 618 起整列留白：本卡不画名言与今日任务。
  // Everything from x = 618 stays white: this task does not paint the quote or the tasks.
  for (const gray of [blank, clock]) assertAllWhite(gray, CLOCK_BOARD.rightLeft, 0, WIDTH - CLOCK_BOARD.rightLeft, HEIGHT);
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

test("超长地名：折在左栏里，右栏仍然全白", () => {
  const place = "内蒙古自治区呼伦贝尔市额尔古纳市恩和俄罗斯族民族乡上库力街道办事处";
  const long = paintClockBoard(input({ weather: { ...WEATHER, place } }));
  assertAllWhite(long, CLOCK_BOARD.rightLeft, 0, WIDTH - CLOCK_BOARD.rightLeft, HEIGHT);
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
  assertAllWhite(gray, CLOCK_BOARD.rightLeft, 0, WIDTH - CLOCK_BOARD.rightLeft, HEIGHT);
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
