/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：`frameToPng` / `encodeGrayPng` 的宿主测试。断言的核心是「真机也认」：IHDR 必须是
 * bitdepth 8、colortype 0、无交错，解回来的像素与输入灰度逐点一致，且比原来的 RGBA 编码更小。
 *
 * English: Host tests for `frameToPng` / `encodeGrayPng`. The point is what the device accepts:
 * IHDR must be bitdepth 8, colortype 0, no interlace; decoding back must reproduce the input gray;
 * and the bytes must be smaller than the previous RGBA encoding.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { CANVAS_HEIGHT, CANVAS_WIDTH, grayTo1bpp } from "../src/render/bits.js";
import { frameToPng } from "../src/server/preview.js";
import { encodeGrayPng } from "../src/server/pngGray.js";

const PIXELS = CANVAS_WIDTH * CANVAS_HEIGHT;

// IHDR 里各字段的偏移：签名 8 + 长度 4 + 类型 4 + 宽高 8。
// Byte offsets inside IHDR: signature 8 + length 4 + type 4 + width/height 8.
const IHDR_BIT_DEPTH = 24;
const IHDR_COLOR_TYPE = 25;
const IHDR_INTERLACE = 28;

// 横向灰度渐变：既不会一秒就压完，也不像噪声那样不可压，用来比较编码体积。
// A horizontal gray ramp: neither trivially compressible nor noise, so sizes are comparable.
function ramp(): Uint8Array {
  const frame = new Uint8Array(PIXELS);
  for (let y = 0; y < CANVAS_HEIGHT; y += 1) {
    for (let x = 0; x < CANVAS_WIDTH; x += 1) {
      frame[y * CANVAS_WIDTH + x] = (x * 255) / (CANVAS_WIDTH - 1);
    }
  }
  return frame;
}

// 旧的 RGBA 编码路径，只在测试里重建，用来证明灰度 PNG 确实更小。
// The old RGBA encoding path, rebuilt in the test only, to prove the gray PNG is smaller.
async function rgbaPng(frame: Uint8Array): Promise<Buffer> {
  const canvas = createCanvas(CANVAS_WIDTH, CANVAS_HEIGHT);
  const ctx = canvas.getContext("2d");
  const image = ctx.createImageData(CANVAS_WIDTH, CANVAS_HEIGHT);
  for (let index = 0; index < frame.length; index += 1) {
    const value = frame[index]!;
    const at = index * 4;
    image.data[at] = value;
    image.data[at + 1] = value;
    image.data[at + 2] = value;
    image.data[at + 3] = 255;
  }
  ctx.putImageData(image, 0, 0);
  return canvas.encode("png");
}

// 把 PNG 字节解回灰度数组；解码器不吃 alpha，所以按 RGB 三通道均等取样。
// Decode PNG bytes back to gray; the decoder's RGB channels all carry the same level here.
async function decodeGray(png: Uint8Array): Promise<Uint8Array> {
  const image = await loadImage(Buffer.from(png));
  assert.equal(image.width, CANVAS_WIDTH);
  assert.equal(image.height, CANVAS_HEIGHT);
  const canvas = createCanvas(CANVAS_WIDTH, CANVAS_HEIGHT);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(image, 0, 0);
  const data = ctx.getImageData(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT).data;
  const gray = new Uint8Array(PIXELS);
  for (let index = 0; index < PIXELS; index += 1) {
    const at = index * 4;
    assert.equal(data[at], data[at + 1], `RGB channels disagree at pixel ${index}`);
    assert.equal(data[at], data[at + 2], `RGB channels disagree at pixel ${index}`);
    gray[index] = data[at]!;
  }
  return gray;
}

test("encodeGrayPng：IHDR 是 8 位灰度、无交错，签名正确", async () => {
  const png = await frameToPng(ramp());
  assert.deepEqual(
    Array.from(png.subarray(0, 8)),
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    "PNG signature",
  );
  assert.equal(png.subarray(12, 16).toString("latin1"), "IHDR", "first chunk is IHDR");
  assert.equal(png[IHDR_BIT_DEPTH], 8, "bit depth 8");
  assert.equal(png[IHDR_COLOR_TYPE], 0, "color type 0 (grayscale)");
  assert.equal(png[IHDR_INTERLACE], 0, "interlace 0");
  assert.equal(png.readUInt32BE(16), CANVAS_WIDTH, "IHDR width");
  assert.equal(png.readUInt32BE(20), CANVAS_HEIGHT, "IHDR height");
});

test("encodeGrayPng：解回来与输入灰度逐点一致（抽样）", async () => {
  const frame = ramp();
  const decoded = await decodeGray(await frameToPng(frame));
  for (let y = 0; y < CANVAS_HEIGHT; y += 53) {
    for (let x = 0; x < CANVAS_WIDTH; x += 41) {
      const at = y * CANVAS_WIDTH + x;
      assert.equal(decoded[at], frame[at], `pixel (${x},${y})`);
    }
  }
});

test("encodeGrayPng：长度不符直接抛，不产半张图", () => {
  assert.throws(() => encodeGrayPng(new Uint8Array(PIXELS - 1)), /expected 831744/);
});

test("frameToPng：同一帧的灰度 PNG 比原 RGBA 版本小", async () => {
  const frame = ramp();
  const grayPng = await frameToPng(frame);
  const oldRgbaPng = await rgbaPng(frame);
  assert.ok(
    grayPng.length < oldRgbaPng.length,
    `gray PNG ${grayPng.length} B should be smaller than RGBA ${oldRgbaPng.length} B`,
  );
  // 684×1216 的 8 位灰度底数就 831744 B，压缩后远低于它；再卡一个宽松上界防止回退。
  // 831744 B is the raw 8-bit gray size; compressed must sit well under it.
  assert.ok(grayPng.length < PIXELS, `gray PNG ${grayPng.length} B should be below the raw ${PIXELS} B`);
});

test("frameToPng：mono 分支只留 0/255，且仍是灰度 PNG", async () => {
  const frame = ramp();
  const png = await frameToPng(frame, "mono");
  assert.equal(png[IHDR_COLOR_TYPE], 0, "color type 0 (grayscale)");
  const decoded = await decodeGray(png);
  const expected = grayTo1bpp(frame);
  const stride = Math.ceil(CANVAS_WIDTH / 8);
  for (let y = 0; y < CANVAS_HEIGHT; y += 37) {
    for (let x = 0; x < CANVAS_WIDTH; x += 29) {
      const level = decoded[y * CANVAS_WIDTH + x]!;
      assert.ok(level === 0 || level === 255, `mono pixel (${x},${y}) is ${level}`);
      const white = (expected[y * stride + (x >> 3)]! & (0x80 >> (x & 7))) !== 0;
      assert.equal(level, white ? 255 : 0, `mono pixel (${x},${y}) matches grayTo1bpp`);
    }
  }
});

test("frameToPng：长度不符仍然抛（旧行为不变）", async () => {
  await assert.rejects(async () => frameToPng(new Uint8Array(10)), /expected 831744/);
});
