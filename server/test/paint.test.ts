/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：单页看板绘制的宿主测试：一页灰度帧的尺寸、边距、页脚带、设备时钟留白与越界报错。
 * 文本一律 ASCII，只依赖本机已装的字体，不联网、不碰设备。
 *
 * English: Host tests for single-page dashboard painting: frame size, margins, the footer band,
 * the device-clock blank and the overflow error. Text is ASCII only, the font comes from the
 * machine, and nothing touches the network or the device.
 */

import test from "node:test";
import assert from "node:assert/strict";

import { CANVAS_HEIGHT, CANVAS_WIDTH, grayTo1bpp } from "../src/render/bits.js";
import type { DashboardDocument } from "../src/render/document.js";
import { PaintError, paintPage } from "../src/render/paint.js";

// 灰度 < 128 记作暗像素，与 1bpp 抖动的黑白分界一致。
// A gray below 128 counts as a dark pixel, matching the 1bpp black/white split.
const DARK = 128;

// 取一个像素；越界直接失败，避免测试悄悄读到别处。
// Read one pixel; an out-of-canvas read fails instead of silently landing elsewhere.
function pixel(gray: Uint8Array, x: number, y: number): number {
  assert.ok(x >= 0 && x < CANVAS_WIDTH && y >= 0 && y < CANVAS_HEIGHT, `像素越界 / out of canvas: ${x},${y}`);
  return gray[y * CANVAS_WIDTH + x]!;
}

// 矩形内是否有暗像素。/ Whether the rectangle holds any dark pixel.
function hasDark(gray: Uint8Array, left: number, top: number, width: number, height: number): boolean {
  for (let y = top; y < top + height; y += 1) {
    for (let x = left; x < left + width; x += 1) {
      if (pixel(gray, x, y) < DARK) return true;
    }
  }
  return false;
}

// 列区间在整页高度上是否全白。/ Whether a column range is pure white over the whole height.
function columnsWhite(gray: Uint8Array, fromX: number, toX: number): boolean {
  for (let y = 0; y < CANVAS_HEIGHT; y += 1) {
    for (let x = fromX; x <= toX; x += 1) {
      if (pixel(gray, x, y) !== 255) return false;
    }
  }
  return true;
}

// 最小文档：标题 + 一个正文块。/ The smallest document: a title and one text block.
function minimal(): DashboardDocument {
  return {
    title: "Sprint Board",
    fontSize: "standard",
    blocks: [{ type: "text", body: "Hello dashboard" }],
  };
}

test("最小文档：一页 684×1216 灰度帧，标题带出现暗像素", () => {
  const gray = paintPage(minimal());
  assert.equal(gray.length, CANVAS_WIDTH * CANVAS_HEIGHT);
  assert.equal(gray.length, 684 * 1216);
  assert.ok(hasDark(gray, 0, 40, CANVAS_WIDTH, 50), "标题带没有暗像素 / no dark pixel in the title band");
});

test("左右边距：x ∈ [0,43] 与 x ∈ [640,683] 整页全白", () => {
  const doc: DashboardDocument = {
    title: "Sprint Board",
    subtitle: "Week 12",
    updated: "updated 09:30",
    footer: "generated on the server",
    fontSize: "standard",
    blocks: [
      { type: "text", heading: "Notes", body: "Margin must stay clear on both sides." },
      {
        type: "list",
        heading: "Tasks",
        items: [
          { text: "Ship the painter", detail: "today", done: true },
          { text: "Wire the scheduler", status: "later" },
        ],
      },
      { type: "cards", heading: "Projects", items: [{ text: "Server render", detail: "Skia", status: "new" }] },
    ],
  };
  const gray = paintPage(doc);
  assert.ok(columnsWhite(gray, 0, 43), "左边距不干净 / left margin is not clean");
  assert.ok(columnsWhite(gray, 640, CANVAS_WIDTH - 1), "右边距不干净 / right margin is not clean");
});

test("页脚：给了 footer 时该带出现暗像素，不给时整带全白", () => {
  const withFooter = paintPage({
    title: "Board",
    footer: "generated at 09:30",
    fontSize: "standard",
    blocks: [],
  });
  assert.ok(hasDark(withFooter, 0, CANVAS_HEIGHT - 46, CANVAS_WIDTH, 20), "页脚带没有暗像素 / footer band is blank");

  const withoutFooter = paintPage({ title: "Board", fontSize: "standard", blocks: [] });
  assert.equal(
    hasDark(withoutFooter, 0, CANVAS_HEIGHT - 46, CANVAS_WIDTH, 20),
    false,
    "没有 footer 时页脚带应全白 / the band must stay white without a footer",
  );
});

test("deviceClock：矩形内所有像素恰为 255", () => {
  const gray = paintPage({
    title: "Board",
    fontSize: "standard",
    blocks: [{ type: "text", body: "Clock area stays blank." }],
    deviceClock: { rect: { x: 300, y: 30, width: 260, height: 160 }, timePx: 72, datePx: 20, dateGap: 6 },
  });
  for (let y = 30; y < 190; y += 1) {
    for (let x = 300; x < 560; x += 1) {
      assert.equal(pixel(gray, x, y), 255, `时钟矩形内有墨 / ink inside the clock rect at ${x},${y}`);
    }
  }
});

test("空文档（title + blocks: []）不抛错", () => {
  const gray = paintPage({ title: "Empty", fontSize: "standard", blocks: [] });
  assert.equal(gray.length, CANVAS_WIDTH * CANVAS_HEIGHT);
});

test("超长内容抛 PaintError，code === overflow", () => {
  const body = Array.from({ length: 400 }, (_unused, index) => `Line ${index}`).join("\n");
  assert.throws(
    () => paintPage({ title: "Too long", fontSize: "standard", blocks: [{ type: "text", body }] }),
    (error: unknown) => {
      assert.ok(error instanceof PaintError, "不是 PaintError / not a PaintError");
      assert.equal(error.code, "overflow");
      return true;
    },
  );
});

test("端到端：paintPage → grayTo1bpp 恰 104576 字节", () => {
  const bits = grayTo1bpp(paintPage(minimal()));
  assert.equal(bits.length, 104576);
});

test("另外自测：list 与 cards 两种区块都画得出暗像素", () => {
  const gray = paintPage({
    title: "Board",
    fontSize: "standard",
    blocks: [
      { type: "list", items: [{ text: "Row one", detail: "today" }, { text: "Row two", done: true }] },
      { type: "cards", items: [{ text: "Card one", detail: "detail line", status: "new" }] },
    ],
  });
  assert.ok(hasDark(gray, 0, 40, CANVAS_WIDTH, CANVAS_HEIGHT - 40), "list/cards 没有画出东西 / neither block drew ink");
});

test("另外自测：subtitle 为空串与 deviceClock 无 font 字段都不影响出图", () => {
  const gray = paintPage({
    title: "Board",
    subtitle: "",
    fontSize: "small",
    blocks: [{ type: "text", body: "Small scale still fits." }],
    deviceClock: { rect: { x: 20, y: 20, width: 120, height: 80 }, timePx: 40, datePx: 14, dateGap: 4 },
  });
  assert.equal(gray.length, CANVAS_WIDTH * CANVAS_HEIGHT);
  assert.ok(hasDark(gray, 0, 100, CANVAS_WIDTH, CANVAS_HEIGHT - 400), "正文没有画出来 / the body did not draw");
});
