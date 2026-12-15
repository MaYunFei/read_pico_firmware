/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：`renderClockPreviewFrame` 的宿主测试：真 helper 出 ops，Skia 画成 1216×684 灰度帧；
 * 断言帧长、顶部日期区、y=315 两条横线、天气图标区、任务区行数与整体墨量，并验证非法 JSON
 * 与缺失 helper 路径都会抛错。
 *
 * English: Host tests for `renderClockPreviewFrame`: the real helper emits ops, Skia paints a
 * 1216x684 gray frame; asserts frame size, the top date area, both rules at y=315, the weather
 * icon area, task row count and overall ink, and checks invalid JSON or a missing helper path
 * both throw.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { renderClockPreviewFrame } from "../src/render/clock_preview.js";

// 中文：编译产物在 dist/test/，server 根目录向上两级。
// English: Compiled test lives in dist/test/, so the server root is two levels up.
const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const repoRoot = resolve(serverRoot, "..");
const helperPath = resolve(serverRoot, "dist", "native", "clock-layout-helper");
const testFontPath = resolve(repoRoot, "sdcard", "fonts", "ChillDuanSansVF.ttf");

const WIDTH = 1216;
const HEIGHT = 684;

// 中文：一份覆盖日期/农历/节日/天气/名言/六条任务的合法快照。
// English: A valid snapshot covering date, lunar, festival, weather, quote and six tasks.
const SAMPLE_PAYLOAD = {
  v: 1,
  utc: 1797338040,
  lunar: "冬月初七",
  festival: "冬至",
  weather: { symbol: "clear", temp: 12, low: -1, high: 15, summary: "晴好", place: "北京" },
  quote: { text: "岁月不居，时节如流。", author: "孔融" },
  tasks: {
    total: 7,
    items: [
      { text: "买菜", due: "12:00" },
      { text: "写周报" },
      { text: "跑步" },
      { text: "读书" },
      { text: "背单词" },
      { text: "早睡" },
    ],
  },
};

// 中文：2026-12-15 12:34 Asia/Shanghai（周二）。
// English: 2026-12-15 12:34 Asia/Shanghai (Tuesday).
const SAMPLE_NOW = Date.UTC(2026, 11, 15, 4, 34);

// 中文：统计矩形区域内非白像素个数；坐标越界自动裁剪。
// English: Count non-white pixels in a rectangle; out-of-range coordinates are clipped.
function countInk(frame: Uint8Array, left: number, top: number, right: number, bottom: number): number {
  let count = 0;
  const x0 = Math.max(0, left);
  const y0 = Math.max(0, top);
  const x1 = Math.min(WIDTH, right + 1);
  const y1 = Math.min(HEIGHT, bottom + 1);
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      if (frame[y * WIDTH + x]! !== 255) count += 1;
    }
  }
  return count;
}

// 中文：数一段区域内「有墨」的连续水平带，用来确认任务行数。
// English: Count contiguous horizontal bands that contain ink, to confirm task rows.
function countInkBands(frame: Uint8Array, left: number, top: number, right: number, bottom: number): number {
  let bands = 0;
  let inBand = false;
  for (let y = Math.max(0, top); y <= Math.min(HEIGHT - 1, bottom); y += 1) {
    let hasInk = false;
    for (let x = Math.max(0, left); x <= Math.min(WIDTH - 1, right); x += 1) {
      if (frame[y * WIDTH + x]! !== 255) {
        hasInk = true;
        break;
      }
    }
    if (hasInk && !inBand) bands += 1;
    inBand = hasInk;
  }
  return bands;
}

// 中文：按列统计区域内是否有墨，连续白列 ≤7px 视为同一块，返回墨块数。
// English: Count inked columns in a region, treating white runs of at most 7 columns as one block.
const INK_BLOCK_MAX_GAP = 7;
function countInkBlocks(
  frame: Uint8Array,
  left: number,
  top: number,
  right: number,
  bottom: number,
): number {
  let blocks = 0;
  let lastInk = -1;
  for (let x = Math.max(0, left); x <= Math.min(WIDTH - 1, right); x += 1) {
    let hasInk = false;
    for (let y = Math.max(0, top); y <= Math.min(HEIGHT - 1, bottom); y += 1) {
      if (frame[y * WIDTH + x]! !== 255) {
        hasInk = true;
        break;
      }
    }
    if (!hasInk) continue;
    if (lastInk < 0 || x - lastInk - 1 > INK_BLOCK_MAX_GAP) blocks += 1;
    lastInk = x;
  }
  return blocks;
}

// 中文：按列统计区域内是否有墨，连续白列 ≤7px 视为同一块，返回每块的 [左缘, 右缘]。
// English: Count inked columns in a region, treating white runs of at most 7 columns as one
// block, and return each block's [left, right] ink edges.
function inkBlockSpans(
  frame: Uint8Array,
  left: number,
  top: number,
  right: number,
  bottom: number,
): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  let lastInk = -1;
  for (let x = Math.max(0, left); x <= Math.min(WIDTH - 1, right); x += 1) {
    let hasInk = false;
    for (let y = Math.max(0, top); y <= Math.min(HEIGHT - 1, bottom); y += 1) {
      if (frame[y * WIDTH + x]! !== 255) {
        hasInk = true;
        break;
      }
    }
    if (!hasInk) continue;
    if (lastInk < 0 || x - lastInk - 1 > INK_BLOCK_MAX_GAP) {
      spans.push([x, x]);
    } else {
      spans[spans.length - 1]![1] = x;
    }
    lastInk = x;
  }
  return spans;
}

test("clock-preview: bold top banner keeps four separate ink blocks", async () => {
  assert.ok(
    existsSync(helperPath),
    `helper missing: ${helperPath}; 先跑 / run "npm run build:helper"`,
  );
  assert.ok(existsSync(testFontPath), `test font missing: ${testFontPath}`);

  const frame = await renderClockPreviewFrame(JSON.stringify(SAMPLE_PAYLOAD), SAMPLE_NOW, {
    helperPath,
    sansPath: testFontPath,
  });

  // 中文：顶部通栏 x=40..600, y=40..103（避开 y=104 的横线）里日期、周几、`·` 与农历各成一块。
  // English: In the top banner x=40..600, y=40..103 (above the y=104 rule) the date, weekday,
  // the `·` separator and the lunar text each form their own block.
  const blocks = countInkBlocks(frame, 40, 40, 600, 103);
  assert.equal(blocks, 4, `top banner has ${blocks} ink blocks, expected 4`);
});

test("clock-preview: default font keeps at least 8px gap between date and weekday", async (t) => {
  assert.ok(
    existsSync(helperPath),
    `helper missing: ${helperPath}; 先跑 / run "npm run build:helper"`,
  );

  // 中文：不传 sansPath，走生产默认字体（resolveFontFamily）；CI 没有默认 CJK 字体就跳过。
  // English: No sansPath, so the production default font (resolveFontFamily) is used; skip
  // when CI has no default CJK font.
  let frame: Uint8Array;
  try {
    frame = await renderClockPreviewFrame(JSON.stringify(SAMPLE_PAYLOAD), SAMPLE_NOW, { helperPath });
  } catch (error) {
    if (String(error).includes("找不到可画中文的字体")) {
      t.skip("环境缺少默认 CJK 字体 / no default CJK font available");
      return;
    }
    throw error;
  }

  // 中文：顶部通栏 x=40..600, y=40..103 按连续白列 ≤7px 合并，至少 4 个墨块；
  // 日期块（第一个）与周几块（第二个）之间的白隙至少 8px。
  // English: In the top banner x=40..600, y=40..103, merging white runs of at most 7px yields
  // at least four ink blocks; the white gap between the date (first) and weekday (second) block
  // is at least 8px.
  const blocks = inkBlockSpans(frame, 40, 40, 600, 103);
  assert.ok(blocks.length >= 4, `top banner has ${blocks.length} ink blocks, expected at least 4`);
  const date = blocks[0]!;
  const weekday = blocks[1]!;
  const gap = weekday[0] - date[1] - 1;
  assert.ok(
    gap >= 8,
    `date/weekday white gap is ${gap}px (date ends at x=${date[1]}, weekday starts at x=${weekday[0]}), expected at least 8px`,
  );
});

test("clock-preview: paints the snapshot ops into a 1216x684 gray frame", async () => {
  assert.ok(
    existsSync(helperPath),
    `helper missing: ${helperPath}; 先跑 / run "npm run build:helper"`,
  );
  assert.ok(existsSync(testFontPath), `test font missing: ${testFontPath}`);

  const frame = await renderClockPreviewFrame(JSON.stringify(SAMPLE_PAYLOAD), SAMPLE_NOW, {
    helperPath,
    sansPath: testFontPath,
  });

  // 中文：帧长严格等于 1216×684。
  // English: Frame length is exactly 1216x684.
  assert.equal(frame.length, WIDTH * HEIGHT, "frame length mismatch");

  // 中文：顶部日期区（x 40..400, y 40..104）有墨。
  // English: Top date area (x 40..400, y 40..104) has ink.
  assert.ok(
    countInk(frame, 40, 40, 400, 104) > 0,
    "top date area has no ink",
  );

  // 中文：y=315 左右两侧各有一条非白横线。
  // English: Both sides of y=315 carry a non-white rule.
  assert.ok(countInk(frame, 40, 315, 585, 315) >= 100, "left rule at y=315 missing");
  assert.ok(countInk(frame, 622, 315, 1176, 315) >= 100, "right rule at y=315 missing");

  // 中文：天气图标区（左栏 x 40..124）有墨。
  // English: Weather icon area (left column x 40..124) has ink.
  assert.ok(countInk(frame, 40, 320, 124, 680) > 0, "weather icon area has no ink");

  // 中文：任务区（右栏 x 658..1176）至少 6 行非白。
  // English: Task area (right column x 658..1176) has at least six inked rows.
  const taskBands = countInkBands(frame, 658, 329, 1176, 680);
  assert.ok(taskBands >= 6, `task area has ${taskBands} inked bands, expected at least 6`);

  // 中文：整帧非白像素数量在合理范围。
  // English: Overall non-white pixel count stays in a sane range.
  const totalInk = countInk(frame, 0, 0, WIDTH - 1, HEIGHT - 1);
  assert.ok(totalInk > 5000, `whole frame has only ${totalInk} non-white pixels`);
  assert.ok(totalInk < WIDTH * HEIGHT * 0.5, `whole frame is mostly ink: ${totalInk}`);
});

test("clock-preview: different utc in payload still renders the same frame", async () => {
  assert.ok(
    existsSync(helperPath),
    `helper missing: ${helperPath}; 先跑 / run "npm run build:helper"`,
  );
  const other = { ...SAMPLE_PAYLOAD, utc: SAMPLE_PAYLOAD.utc + 3600 };
  const first = await renderClockPreviewFrame(JSON.stringify(SAMPLE_PAYLOAD), SAMPLE_NOW, {
    helperPath,
    sansPath: testFontPath,
  });
  const second = await renderClockPreviewFrame(JSON.stringify(other), SAMPLE_NOW, {
    helperPath,
    sansPath: testFontPath,
  });
  assert.equal(first.length, WIDTH * HEIGHT);
  assert.equal(second.length, WIDTH * HEIGHT);
  assert.deepEqual(Buffer.from(first), Buffer.from(second), "payload utc must not change the frame");
});

test("clock-preview: throws on invalid JSON and on a missing helper path", async () => {
  assert.ok(
    existsSync(helperPath),
    `helper missing: ${helperPath}; 先跑 / run "npm run build:helper"`,
  );

  // 中文：非法 JSON 走 helper 退出码 3。
  // English: Invalid JSON maps to helper exit code 3.
  await assert.rejects(
    renderClockPreviewFrame("{not json", SAMPLE_NOW, {
      helperPath,
      sansPath: testFontPath,
    }),
    /status 3/,
    "invalid JSON must throw with helper status 3",
  );

  // 中文：helper 路径不存在直接抛错。
  // English: A missing helper path throws.
  await assert.rejects(
    renderClockPreviewFrame(JSON.stringify(SAMPLE_PAYLOAD), SAMPLE_NOW, {
      helperPath: resolve(serverRoot, "dist", "native", "does-not-exist"),
      sansPath: testFontPath,
    }),
    /not found/,
    "missing helper path must throw",
  );
});
