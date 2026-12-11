/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：灰度帧到竖版 1bpp 直传帧的抖动与打包。纯函数，只吃字节数组、只吐字节数组。
 *
 * English: Dithers a grayscale frame into the portrait 1bpp direct payload and packs it.
 * Pure functions: a byte array in, a byte array out.
 *
 * 冻结：布局是 docs/PROTOCOL.md 的「1bpp 布局」——逐行从上到下、从左到右，每字节 MSB 先，
 * 1 为白、0 为黑，每行末尾补零；与 Swift 的 OneBitDither.pack 一致。
 * Frozen: The layout is docs/PROTOCOL.md's "1bpp layout" — rows top to bottom, MSB first,
 * 1 = white and 0 = black, each row zero-padded; identical to the Swift OneBitDither.pack.
 */

/// 逻辑画布宽度（竖版）。/ Logical canvas width (portrait).
export const CANVAS_WIDTH = 684;
/// 逻辑画布高度（竖版）。/ Logical canvas height (portrait).
export const CANVAS_HEIGHT = 1216;
/// 竖版 1bpp 总字节数：`ceil(684/8) × 1216`。/ Portrait 1bpp payload bytes.
export const BITMAP_BYTES = Math.ceil(CANVAS_WIDTH / 8) * CANVAS_HEIGHT;

// 灰色转黑白的分界；等于阈值算白，与 Swift 的 `value >= 128` 一致。
// The gray/black split; a value equal to it counts as white, matching Swift's `value >= 128`.
const WHITE_THRESHOLD = 128;

// 每行字节数 / bytes per row.
function strideFor(width: number): number {
  return Math.ceil(width / 8);
}

function clampByte(value: number): number {
  if (value < 0) return 0;
  if (value > 255) return 255;
  return value;
}

/// 灰度帧（684×1216，每字节 0=黑 255=白）→ 竖版 1bpp 直传帧。
/// Grayscale frame (684x1216, 0 = black, 255 = white) to the portrait 1bpp payload.
export function grayTo1bpp(gray: Uint8Array, width = CANVAS_WIDTH, height = CANVAS_HEIGHT): Uint8Array {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`invalid canvas size ${width}x${height}`);
  }
  if (gray.length !== width * height) {
    throw new Error(`gray frame is ${gray.length} bytes, expected ${width * height} (${width}x${height})`);
  }
  const stride = strideFor(width);
  const bits = new Uint8Array(stride * height);
  // 误差缓冲多两格，左右各留一格给越界丢弃。
  // The error buffers carry one spare cell on each side for the out-of-bounds discard.
  let current = new Float64Array(width + 2);
  let next = new Float64Array(width + 2);

  for (let y = 0; y < height; y += 1) {
    const rowBase = y * stride;
    for (let x = 0; x < width; x += 1) {
      const value = clampByte(gray[y * width + x]! + current[x + 1]!);
      const white = value >= WHITE_THRESHOLD;
      if (white) {
        bits[rowBase + (x >> 3)]! |= 0x80 >> (x & 7);
      }
      const error = value - (white ? 255 : 0);
      // 7/16 右、3/16 左下、5/16 下、1/16 右下；越界丢弃。
      // 7/16 right, 3/16 down-left, 5/16 down, 1/16 down-right; out of bounds is discarded.
      if (x + 1 < width) current[x + 2]! += (error * 7) / 16;
      if (y + 1 < height) {
        if (x > 0) next[x]! += (error * 3) / 16;
        next[x + 1]! += (error * 5) / 16;
        if (x + 1 < width) next[x + 2]! += (error * 1) / 16;
      }
    }
    const swap = current;
    current = next;
    next = swap;
    next.fill(0);
  }

  if (bits.length !== stride * height) {
    throw new Error(`1bpp payload is ${bits.length} bytes, expected ${stride * height} (${width}x${height})`);
  }
  return bits;
}

/// 测试辅助：1bpp 帧 → 每像素布尔（true = 白），方便断言。
/// Test helper: 1bpp payload to one boolean per pixel (true = white), for assertions.
export function bitsToPixels(bits: Uint8Array, width = CANVAS_WIDTH, height = CANVAS_HEIGHT): boolean[] {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`invalid canvas size ${width}x${height}`);
  }
  const stride = strideFor(width);
  if (bits.length !== stride * height) {
    throw new Error(`1bpp payload is ${bits.length} bytes, expected ${stride * height} (${width}x${height})`);
  }
  const pixels = new Array<boolean>(width * height);
  for (let y = 0; y < height; y += 1) {
    const rowBase = y * stride;
    for (let x = 0; x < width; x += 1) {
      pixels[y * width + x] = (bits[rowBase + (x >> 3)]! & (0x80 >> (x & 7))) !== 0;
    }
  }
  return pixels;
}
