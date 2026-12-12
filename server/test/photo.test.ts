/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：photoToFrame 与 quantize16 的宿主测试。测试图全部用 @napi-rs/canvas 现画，不读仓库外的图片文件。
 *
 * English: Host tests for photoToFrame and quantize16. Every fixture is painted with
 * @napi-rs/canvas in-process; no image file outside the repo is read.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createCanvas } from "@napi-rs/canvas";
import { CANVAS_HEIGHT, CANVAS_WIDTH, grayTo1bpp } from "../src/render/bits.js";
import { PhotoError, photoToFrame, quantize16, type PhotoOptions } from "../src/render/photo.js";

const PIXELS = CANVAS_WIDTH * CANVAS_HEIGHT;
// 判黑白的分界；测试只关心纯黑/纯白，边缘抗锯齿不算在内。
// The black/white split; the tests only care about solid black and white, not edge antialiasing.
const BLACK_MAX = 32;

// 现画一张纯色图并编成 PNG 字节。/ Paint a solid fixture and encode it to PNG bytes.
function solid(width: number, height: number, color: string): Uint8Array {
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, width, height);
  return canvas.toBuffer("image/png");
}

// 左黑右白的不对称图。/ An asymmetric fixture: black on the left, white on the right.
function leftHalfBlack(width: number, height: number): Uint8Array {
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = "#000000";
  ctx.fillRect(0, 0, width / 2, height);
  return canvas.toBuffer("image/png");
}

function pixelAt(gray: Uint8Array, x: number, y: number): number {
  return gray[y * CANVAS_WIDTH + x]!;
}

// 深色像素的包围盒，用来断言 contain 的等比。/ Bounding box of the dark pixels, for contain's aspect.
function darkBox(gray: Uint8Array): { width: number; height: number } {
  let left = CANVAS_WIDTH;
  let right = -1;
  let top = CANVAS_HEIGHT;
  let bottom = -1;
  for (let y = 0; y < CANVAS_HEIGHT; y += 1) {
    for (let x = 0; x < CANVAS_WIDTH; x += 1) {
      if (gray[y * CANVAS_WIDTH + x]! > BLACK_MAX) continue;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      if (y > bottom) bottom = y;
    }
  }
  return { width: right - left + 1, height: bottom - top + 1 };
}

function frame(bytes: Uint8Array, options?: PhotoOptions): Promise<Uint8Array> {
  return photoToFrame(bytes, options);
}

test("全白 100×100 contain → 整帧 255", async () => {
  const gray = await frame(solid(100, 100, "#ffffff"));
  assert.equal(gray.length, PIXELS);
  for (let index = 0; index < gray.length; index += 1) {
    assert.equal(gray[index], 255, `第 ${index} 个像素不是 255 / pixel ${index} is not 255`);
  }
});

test("全黑 100×100 contain → 居中黑块，四边留白，宽高比 1:1", async () => {
  const gray = await frame(solid(100, 100, "#000000"));
  assert.equal(gray.length, PIXELS);
  assert.equal(pixelAt(gray, CANVAS_WIDTH / 2, CANVAS_HEIGHT / 2), 0);
  assert.equal(pixelAt(gray, 0, 0), 255);
  assert.equal(pixelAt(gray, CANVAS_WIDTH - 1, 0), 255);
  assert.equal(pixelAt(gray, 0, CANVAS_HEIGHT - 1), 255);
  assert.equal(pixelAt(gray, CANVAS_WIDTH - 1, CANVAS_HEIGHT - 1), 255);
  const box = darkBox(gray);
  assert.ok(Math.abs(box.width - box.height) <= 2, `黑块是 ${box.width}×${box.height}，不是 1:1`);
  assert.ok(box.width >= CANVAS_WIDTH - 2, `黑块宽 ${box.width}，没铺满画布宽`);
});

test("全黑 2000×500 cover → 撑满整帧，四角也是黑", async () => {
  const gray = await frame(solid(2000, 500, "#000000"), { fit: "cover" });
  assert.equal(gray.length, PIXELS);
  assert.equal(pixelAt(gray, CANVAS_WIDTH / 2, CANVAS_HEIGHT / 2), 0);
  assert.equal(pixelAt(gray, 0, 0), 0);
  assert.equal(pixelAt(gray, CANVAS_WIDTH - 1, 0), 0);
  assert.equal(pixelAt(gray, 0, CANVAS_HEIGHT - 1), 0);
  assert.equal(pixelAt(gray, CANVAS_WIDTH - 1, CANVAS_HEIGHT - 1), 0);
});

test("左黑右白 400×200 转 90/180/270 → 黑白落在对应一侧", async () => {
  const bytes = leftHalfBlack(400, 200);

  // 0°：黑在左。/ 0°: black on the left.
  const upright = await frame(bytes);
  assert.equal(pixelAt(upright, CANVAS_WIDTH / 4, CANVAS_HEIGHT / 2), 0);
  assert.equal(pixelAt(upright, (CANVAS_WIDTH * 3) / 4, CANVAS_HEIGHT / 2), 255);

  // 90°：左边（黑）转到上边。/ 90°: the left (black) side becomes the top.
  const turned90 = await frame(bytes, { rotate: 90 });
  assert.equal(pixelAt(turned90, CANVAS_WIDTH / 2, CANVAS_HEIGHT / 4), 0);
  assert.equal(pixelAt(turned90, CANVAS_WIDTH / 2, (CANVAS_HEIGHT * 3) / 4), 255);

  // 180°：左边（黑）转到右边。/ 180°: the left (black) side becomes the right.
  const turned180 = await frame(bytes, { rotate: 180 });
  assert.equal(pixelAt(turned180, CANVAS_WIDTH / 4, CANVAS_HEIGHT / 2), 255);
  assert.equal(pixelAt(turned180, (CANVAS_WIDTH * 3) / 4, CANVAS_HEIGHT / 2), 0);

  // 270°：左边（黑）转到下边。/ 270°: the left (black) side becomes the bottom.
  const turned270 = await frame(bytes, { rotate: 270 });
  assert.equal(pixelAt(turned270, CANVAS_WIDTH / 2, CANVAS_HEIGHT / 4), 255);
  assert.equal(pixelAt(turned270, CANVAS_WIDTH / 2, (CANVAS_HEIGHT * 3) / 4), 0);
});

test("尺寸与字节上限的三种失败", async () => {
  await assert.rejects(
    () => frame(new Uint8Array(0)),
    (error: unknown) => error instanceof PhotoError && error.code === "empty",
  );
  await assert.rejects(
    () => frame(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16])),
    (error: unknown) => error instanceof PhotoError && error.code === "decode",
  );
  const tiny = solid(10, 10, "#ffffff");
  assert.ok(tiny.length > 10);
  await assert.rejects(
    () => frame(tiny, { maxBytes: 10 }),
    (error: unknown) => error instanceof PhotoError && error.code === "too_large",
  );
});

test("端到端：photoToFrame → grayTo1bpp 恰 104576 字节", async () => {
  const gray = await frame(solid(400, 300, "#ffffff"), { fit: "cover" });
  const bits = grayTo1bpp(gray);
  assert.equal(bits.length, Math.ceil(CANVAS_WIDTH / 8) * CANVAS_HEIGHT);
  assert.equal(bits.length, 104576);
});

test("quantize16：落 17 的倍数，0→0、255→255、128→136", () => {
  const input = new Uint8Array(256);
  for (let value = 0; value < 256; value += 1) input[value] = value;
  const levels = quantize16(input);

  assert.equal(levels.length, input.length);
  for (let value = 0; value < 256; value += 1) {
    assert.equal(levels[value]! % 17, 0, `${value} 量化成 ${levels[value]}，不是 17 的倍数`);
  }
  assert.equal(levels[0], 0);
  assert.equal(levels[255], 255);
  assert.equal(levels[128], 136);
});

test("quantize16 的帧与 photoToFrame 同尺寸，可直接交给 frameToPng", async () => {
  const gray = await frame(solid(200, 200, "#808080"));
  const levels = quantize16(gray);
  assert.equal(levels.length, PIXELS);
  for (let index = 0; index < levels.length; index += 1) {
    assert.equal(levels[index]! % 17, 0, `第 ${index} 个像素不是 17 的倍数 / pixel ${index} is off the grid`);
  }
});
