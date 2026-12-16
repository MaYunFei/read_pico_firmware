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
import { PhotoError, photoToFrame, quantize16, sniffImageFormat, type PhotoOptions } from "../src/render/photo.js";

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

// 字符串 → ASCII 字节数组，构造最小魔数用。
// String to ASCII bytes, for building minimal magic headers.
function ascii(text: string): number[] {
  return Array.from(text, (char) => char.charCodeAt(0));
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

test("默认字节上限 50 MiB：8 MiB 以上不再 too_large，50 MiB 以上仍 too_large", async () => {
  const over = new Uint8Array(50 * 1024 * 1024 + 1);
  await assert.rejects(
    () => frame(over),
    (error: unknown) => error instanceof PhotoError && error.code === "too_large",
  );
  // 8 MiB + 1 已不再是上限，所以走解码失败而不是 too_large。
  // 8 MiB + 1 is no longer over the limit, so it fails decoding rather than too_large.
  const between = new Uint8Array(8 * 1024 * 1024 + 1);
  await assert.rejects(
    () => frame(between),
    (error: unknown) => error instanceof PhotoError && error.code === "decode",
  );
});

test("目标尺寸 width 1216 height 684：横版白帧 1216×684", async () => {
  const white = await frame(solid(100, 100, "#ffffff"), { width: 1216, height: 684 });
  assert.equal(white.length, 1216 * 684);
  for (let index = 0; index < white.length; index += 1) {
    assert.equal(white[index], 255, `第 ${index} 个像素不是 255 / pixel ${index} is not 255`);
  }

  // 横版画布下黑块居中、四角留白。
  // On the landscape canvas the black block is centred and the corners stay white.
  const dark = await frame(solid(100, 100, "#000000"), { width: 1216, height: 684 });
  assert.equal(dark.length, 1216 * 684);
  assert.equal(dark[(684 / 2) * 1216 + 1216 / 2], 0);
  assert.equal(dark[0], 255);
  assert.equal(dark[1216 * 684 - 1], 255);
});

test("非法目标尺寸报 decode", async () => {
  const bytes = solid(10, 10, "#ffffff");
  for (const options of [
    { width: 0 },
    { width: -10 },
    { width: 120.5 },
    { width: Number.NaN },
    { height: 0 },
    { height: -1 },
    { height: 10.5 },
  ]) {
    await assert.rejects(
      () => frame(bytes, options),
      (error: unknown) => error instanceof PhotoError && error.code === "decode",
      `options ${JSON.stringify(options)} 没报 decode / did not raise decode`,
    );
  }
});

test("maxPixels：超限报 too_large，恰好等于上限通过", async () => {
  const bytes = solid(100, 100, "#ffffff");
  await assert.rejects(
    () => frame(bytes, { maxPixels: 100 * 100 - 1 }),
    (error: unknown) => error instanceof PhotoError && error.code === "too_large",
  );
  const gray = await frame(bytes, { maxPixels: 100 * 100 });
  assert.equal(gray.length, PIXELS);
});

test("sniffImageFormat：六种格式的魔数与 unknown", () => {
  assert.equal(sniffImageFormat(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), "png");
  assert.equal(sniffImageFormat(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0])), "jpeg");
  assert.equal(sniffImageFormat(Uint8Array.from(ascii("GIF87a"))), "gif");
  assert.equal(sniffImageFormat(Uint8Array.from(ascii("GIF89a"))), "gif");
  assert.equal(sniffImageFormat(Uint8Array.from([...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WEBP")])), "webp");
  assert.equal(sniffImageFormat(Uint8Array.from(ascii("BM"))), "bmp");
  for (const brand of ["heic", "heix", "hevc", "hevx", "mif1", "msf1"]) {
    const header = Uint8Array.from([0, 0, 0, 0x18, ...ascii("ftyp"), ...ascii(brand)]);
    assert.equal(sniffImageFormat(header), "heic", `${brand} 没认成 heic / not sniffed as heic`);
  }

  // 长度不够或魔数不对 → unknown。
  // Too short or a wrong magic yields unknown.
  assert.equal(sniffImageFormat(new Uint8Array(0)), "unknown");
  assert.equal(sniffImageFormat(Uint8Array.from([0x89, 0x50])), "unknown");
  assert.equal(sniffImageFormat(Uint8Array.from([0xff, 0xd8])), "unknown");
  assert.equal(sniffImageFormat(Uint8Array.from(ascii("GIF80a"))), "unknown");
  assert.equal(sniffImageFormat(Uint8Array.from([...ascii("RIFF"), 0, 0, 0, 0])), "unknown");
  assert.equal(
    sniffImageFormat(Uint8Array.from([0, 0, 0, 0x18, ...ascii("ftyp"), ...ascii("avif")])),
    "unknown",
  );
});

test("坏 HEIC：嗅探成 heic 但解码失败报 decode", async () => {
  // 只有 ftyp/heic 文件头、后面是垃圾字节。
  // Just an ftyp/heic file header followed by garbage bytes.
  const broken = Uint8Array.from([0, 0, 0, 0x18, ...ascii("ftyp"), ...ascii("heic"), 0, 0, 0, 0x10]);
  assert.equal(sniffImageFormat(broken), "heic");
  await assert.rejects(
    () => frame(broken),
    (error: unknown) => error instanceof PhotoError && error.code === "decode",
  );
});

// 两帧必须逐字节相同，否则带上标签失败。
// Two frames must be byte-for-byte identical; fail with a label otherwise.
function assertSameFrame(actual: Uint8Array, expected: Uint8Array, label: string): void {
  assert.equal(actual.length, expected.length, `${label}：长度不同 / length differs`);
  assert.ok(
    Buffer.from(actual).equals(Buffer.from(expected)),
    `${label}：帧内容不同 / frame bytes differ`,
  );
}

test("竖图 60×120 + rotatePortrait: true → 与 rotate: 270 逐字节相同", async () => {
  const portrait = leftHalfBlack(60, 120);
  const automatic = await frame(portrait, { rotatePortrait: true });
  const explicit = await frame(portrait, { rotate: 270 });
  assertSameFrame(automatic, explicit, "rotatePortrait true vs rotate 270");
  // 逆时针转 90° 后黑色（原左边）落在中线下方。/ After 90° counterclockwise the black (left) sits below the middle.
  assert.equal(pixelAt(automatic, CANVAS_WIDTH / 2, CANVAS_HEIGHT / 2 - 100), 255);
  assert.equal(pixelAt(automatic, CANVAS_WIDTH / 2, CANVAS_HEIGHT / 2 + 100), 0);
});

test("竖图 rotatePortrait: false / 不传 → 与无旋转结果相同", async () => {
  const portrait = leftHalfBlack(60, 120);
  const baseline = await frame(portrait, { rotate: 0 });
  assertSameFrame(await frame(portrait, { rotatePortrait: false }), baseline, "rotatePortrait false");
  assertSameFrame(await frame(portrait), baseline, "rotatePortrait omitted");
});

test("横图与方形 + rotatePortrait: true → 与 rotate: 0 相同（不旋转）", async () => {
  const landscape = leftHalfBlack(120, 60);
  assertSameFrame(
    await frame(landscape, { rotatePortrait: true }),
    await frame(landscape, { rotate: 0 }),
    "landscape rotatePortrait true",
  );
  const square = leftHalfBlack(80, 80);
  assertSameFrame(
    await frame(square, { rotatePortrait: true }),
    await frame(square, { rotate: 0 }),
    "square rotatePortrait true",
  );
});

test("rotatePortrait 非布尔（\"true\"/1/null）报 decode", async () => {
  const bytes = solid(10, 10, "#ffffff");
  for (const value of ["true", 1, null] as unknown[]) {
    await assert.rejects(
      () => frame(bytes, { rotatePortrait: value as boolean }),
      (error: unknown) => error instanceof PhotoError && error.code === "decode",
      `rotatePortrait ${JSON.stringify(value)} 没报 decode / did not raise decode`,
    );
  }
});

test("竖图 rotatePortrait: true 且 rotate: 270 → 等效 180，与 rotate: 180 相同", async () => {
  const portrait = leftHalfBlack(60, 120);
  const wrapped = await frame(portrait, { rotatePortrait: true, rotate: 270 });
  assertSameFrame(wrapped, await frame(portrait, { rotate: 180 }), "270 + 270 wraps to 180");
});
