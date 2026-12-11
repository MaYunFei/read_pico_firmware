/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：1bpp 抖动、打包与看板 JSON 解析的宿主测试。不联网、不碰设备。
 *
 * English: Host tests for the 1bpp dither/pack kernel and dashboard JSON parsing.
 * No network, no device.
 */

import test from "node:test";
import assert from "node:assert/strict";

import { BITMAP_BYTES, CANVAS_HEIGHT, CANVAS_WIDTH, bitsToPixels, grayTo1bpp } from "../src/render/bits.js";
import { DashboardError, parseDashboard } from "../src/render/document.js";

// 一帧指定灰度的灰度像素 / a gray frame filled with one level.
function filled(level: number, width = CANVAS_WIDTH, height = CANVAS_HEIGHT): Uint8Array {
  return new Uint8Array(width * height).fill(level);
}

// 每行字节数，与实现同一公式；684 → 86，行尾 4 位补零。
// Row bytes, same formula as the implementation; 684 -> 86, with four padding bits per row.
const STRIDE = Math.ceil(CANVAS_WIDTH / 8);

test("全白帧：长度 104576，非补零字节全为 0xFF，末字节只留高 4 位", () => {
  const bits = grayTo1bpp(filled(255));
  assert.equal(bits.length, 104576);
  assert.equal(BITMAP_BYTES, 104576);
  assert.equal(STRIDE, 86);
  for (let y = 0; y < CANVAS_HEIGHT; y += 1) {
    const rowBase: number = y * STRIDE;
    for (let x = 0; x < STRIDE - 1; x += 1) {
      assert.equal(bits[rowBase + x], 0xff, `row ${y} byte ${x}`);
    }
    // 684 像素占 85 字节整 + 1 字节的高 4 位；低 4 位是补零，按协议必须是 0。
    // 684 pixels fill 85 whole bytes plus the top 4 bits of the next; the low 4 bits are
    // the row padding and must be 0 per the protocol.
    assert.equal(bits[rowBase + STRIDE - 1], 0xf0, `row ${y} padding bits`);
  }
});

test("全黑帧：每字节 0x00", () => {
  const bits = grayTo1bpp(filled(0));
  assert.equal(bits.length, 104576);
  for (let index = 0; index < bits.length; index += 1) {
    assert.equal(bits[index], 0x00, `byte ${index}`);
  }
});

test("50% 竖条纹：白像素占比 45%–55%，逐行仍为 684", () => {
  // 每 2 px 一黑一白：偶数列白、奇数列黑。
  // One black and one white per 2 px: even columns white, odd columns black.
  const gray = new Uint8Array(CANVAS_WIDTH * CANVAS_HEIGHT);
  for (let y = 0; y < CANVAS_HEIGHT; y += 1) {
    for (let x = 0; x < CANVAS_WIDTH; x += 1) {
      gray[y * CANVAS_WIDTH + x] = x % 2 === 0 ? 255 : 0;
    }
  }
  const bits = grayTo1bpp(gray);
  const pixels = bitsToPixels(bits);
  assert.equal(pixels.length, CANVAS_WIDTH * CANVAS_HEIGHT);
  const white = pixels.filter((pixel) => pixel).length;
  const ratio = white / pixels.length;
  assert.ok(ratio >= 0.45 && ratio <= 0.55, `white ratio ${ratio}`);
  // 往返后每行仍是 684 像素；列 0 白、列 1 黑、列 683 黑（奇数）。
  // Each row is still 684 pixels after the round trip; column 0 white, 1 black, 683 black.
  for (let y = 0; y < CANVAS_HEIGHT; y += 1) {
    const row = pixels.slice(y * CANVAS_WIDTH, (y + 1) * CANVAS_WIDTH);
    assert.equal(row.length, 684);
    assert.equal(row[0], true, `row ${y} column 0`);
    assert.equal(row[1], false, `row ${y} column 1`);
    assert.equal(row[683], false, `row ${y} column 683`);
  }
});

test("16 级灰阶梯：每级白像素比例随灰度单调不减", () => {
  const ratios: number[] = [];
  for (let level = 0; level < 16; level += 1) {
    const value = level * 17;
    const pixels = bitsToPixels(grayTo1bpp(filled(value)));
    ratios.push(pixels.filter((pixel) => pixel).length / pixels.length);
  }
  for (let level = 1; level < 16; level += 1) {
    assert.ok(
      ratios[level]! >= ratios[level - 1]!,
      `level ${level} ratio ${ratios[level]} < level ${level - 1} ratio ${ratios[level - 1]}`,
    );
  }
  assert.equal(ratios[0], 0, "level 0 is all black");
  assert.ok(ratios[15]! > 0.99, "level 15 is nearly all white");
});

test("parseDashboard：最小文档给默认字号与空区块，坏字段抛 DashboardError", () => {
  const minimal = parseDashboard({ title: "x" });
  assert.equal(minimal.title, "x");
  assert.equal(minimal.fontSize, "standard");
  assert.deepEqual(minimal.blocks, []);

  assert.throws(() => parseDashboard({ title: "x", font_size: "huge" }), DashboardError);
  assert.throws(() => parseDashboard({ title: "x", blocks: [{ type: "chart" }] }), DashboardError);
  assert.throws(() => parseDashboard({ blocks: [] }), DashboardError);
  assert.throws(() => parseDashboard({ title: "x", blocks: {} }), DashboardError);
  assert.throws(() => parseDashboard([]), DashboardError);
  // 错误码要指名哪一层。/ The error code names the failing layer.
  try {
    parseDashboard({ title: "x", blocks: [{ type: "chart" }] });
    assert.fail("expected DashboardError");
  } catch (error) {
    assert.ok(error instanceof DashboardError);
    assert.equal(error.code, "block.type");
  }
});

test("parseDashboard：真实样本的 text / list / cards 三块与条目字段", () => {
  const document = parseDashboard({
    title: "今日安排",
    subtitle: "11 月 28 日 · 周五",
    footer: "任务看板",
    font_size: "standard",
    blocks: [
      {
        type: "text",
        heading: "提醒",
        body: "上午 10:00 项目同步。把本周完成项和下周计划各写三条，会上过一遍。",
      },
      {
        type: "list",
        heading: "今天",
        items: [
          { text: "回复邮件", detail: "14:00 前" },
          { text: "整理书架", done: true },
          { text: "准备 M4 验收", detail: "晚上" },
        ],
      },
      {
        type: "cards",
        heading: "项目",
        items: [
          { text: "M4 任务看板", detail: "Mac 端渲染卡片与列表，支持定时推送", status: "进行中" },
          { text: "M5 听书同步", detail: "离线音文对齐与字节偏移高亮", status: "计划" },
        ],
      },
    ],
  });

  assert.equal(document.title, "今日安排");
  assert.equal(document.subtitle, "11 月 28 日 · 周五");
  assert.equal(document.footer, "任务看板");
  assert.equal(document.fontSize, "standard");
  assert.equal(document.blocks.length, 3);

  const [text, list, cards] = document.blocks;
  assert.equal(text?.type, "text");
  assert.deepEqual(text, { type: "text", heading: "提醒", body: "上午 10:00 项目同步。把本周完成项和下周计划各写三条，会上过一遍。" });

  assert.equal(list?.type, "list");
  assert.deepEqual(list, {
    type: "list",
    heading: "今天",
    items: [{ text: "回复邮件", detail: "14:00 前" }, { text: "整理书架", done: true }, { text: "准备 M4 验收", detail: "晚上" }],
  });

  assert.equal(cards?.type, "cards");
  assert.deepEqual(cards, {
    type: "cards",
    heading: "项目",
    items: [
      { text: "M4 任务看板", detail: "Mac 端渲染卡片与列表，支持定时推送", status: "进行中" },
      { text: "M5 听书同步", detail: "离线音文对齐与字节偏移高亮", status: "计划" },
    ],
  });
});

test("parseDashboard：字号四档与未知字段忽略、device_clock 解析", () => {
  for (const size of ["small", "standard", "large", "xlarge"] as const) {
    assert.equal(parseDashboard({ title: "x", font_size: size }).fontSize, size);
  }
  const document = parseDashboard({
    title: "x",
    未知字段: { nested: true },
    device_clock: { rect: [10, 20, 300, 90], time_px: 60, date_px: 24, date_gap: 8, font: "NotoSansSC" },
    blocks: [{ type: "text", body: "正文", 未知: 1 }],
  });
  assert.deepEqual(document.deviceClock, {
    rect: { x: 10, y: 20, width: 300, height: 90 },
    timePx: 60,
    datePx: 24,
    dateGap: 8,
    font: "NotoSansSC",
  });
  assert.deepEqual(document.blocks, [{ type: "text", body: "正文" }]);
  // 不合法的 device_clock 当作没有，不挡整页。/ A malformed device_clock counts as absent.
  assert.equal(parseDashboard({ title: "x", device_clock: { rect: "bad" } }).deviceClock, undefined);
});

test("grayTo1bpp：尺寸不符与宽高非法都抛错", () => {
  assert.throws(() => grayTo1bpp(new Uint8Array(1000)), /gray frame/);
  assert.throws(() => grayTo1bpp(new Uint8Array(CANVAS_WIDTH * CANVAS_HEIGHT), CANVAS_WIDTH, CANVAS_WIDTH), /gray frame/);
  assert.throws(() => grayTo1bpp(new Uint8Array(0), 0, 0), /invalid canvas size/);
  assert.throws(() => bitsToPixels(new Uint8Array(10)), /1bpp payload/);
});
