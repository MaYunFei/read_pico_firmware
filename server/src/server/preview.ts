/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：把渲染好的 684×1216 灰度帧编成浏览器能看的 PNG。给人看的那一份保留灰阶；`mono` 走
 * 设备同一条阈值与位序，再展开成黑白，让网页与实际推上去的那一帧对得上。编码本身交给
 * `pngGray.ts`：出的是设备也认的 8 位灰度 PNG，网页与真机因此是同一份字节。只做「字节数组进、
 * PNG 出」：不排版、不选字体、不联网、不写盘。
 *
 * English: Encodes a painted 684x1216 gray frame into a browser-viewable PNG. The human copy keeps
 * the gray levels; `mono` runs the device's own threshold and bit order and expands the result back
 * to black and white, so the page matches the frame actually pushed. The encoding itself lives in
 * `pngGray.ts`, which emits the 8-bit gray PNG the device also accepts, so the page and the panel
 * get the same bytes. A byte array in, a PNG out — no layout, no font choice, no network, no disk.
 *
 * 冻结：尺寸与 1bpp 布局以 render/bits.ts 为准，这里不另写一套阈值、位序或行尾补零规则；
 * 也不用 `canvas.encode("png")`（RGBA，真机 422）。
 * Frozen: Size and the 1bpp layout come from render/bits.ts; no second threshold, bit order or row
 * padding rule lives here, and no `canvas.encode("png")` (RGBA; the device answers 422).
 */

import { CANVAS_HEIGHT, CANVAS_WIDTH, grayTo1bpp } from "../render/bits.js";
import { encodeGrayPng } from "./pngGray.js";

/// 预览图的取色方式：`gray` 保留灰阶，`mono` 按设备阈值压成黑白。
/// How the preview takes its levels: `gray` keeps them, `mono` splits them at the device threshold.
export type PreviewMode = "gray" | "mono";

/// 灰度帧 → PNG 字节。长度不符是调用方的编程错误，直接抛，不画半张图。
/// Gray frame to PNG bytes. A wrong length is a caller bug and throws instead of painting half a
/// frame.
export async function frameToPng(
  frame: Uint8Array,
  mode: PreviewMode = "gray",
  width: number = CANVAS_WIDTH,
  height: number = CANVAS_HEIGHT,
): Promise<Buffer> {
  if (frame.length !== width * height) {
    throw new Error(`gray frame is ${frame.length} bytes, expected ${width * height} (${width}x${height})`);
  }
  const levels = mode === "mono" ? expand1bpp(grayTo1bpp(frame, width, height), width, height) : frame;
  return Buffer.from(encodeGrayPng(levels, width, height));
}

// 1bpp 再展开成 0/255：位序与行尾补零都按 bits.ts，取白位得 255、黑位得 0。
// Expand 1bpp back to 0/255: bit order and row padding follow bits.ts, a white bit reads 255 and a
// black one 0.
function expand1bpp(bits: Uint8Array, width: number, height: number): Uint8Array {
  const stride = Math.ceil(width / 8);
  if (bits.length !== stride * height) {
    throw new Error(`1bpp frame is ${bits.length} bytes, expected ${stride * height} (${width}x${height})`);
  }
  const levels = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * stride;
    for (let x = 0; x < width; x += 1) {
      const white = (bits[row + (x >> 3)]! & (0x80 >> (x & 7))) !== 0;
      levels[y * width + x] = white ? 255 : 0;
    }
  }
  return levels;
}
