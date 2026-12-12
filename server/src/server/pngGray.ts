/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：手写的 8 位灰度 PNG 编码器，零第三方依赖（只用 `node:zlib` 的 deflate）。输出
 * bitdepth 8 / colortype 0 / 无交错，是设备 `/image` 唯一稳定接受的 PNG 形态；给人看的预览也用它，
 * 这样网页上那一张与真机上那一张是同一份字节。只做「灰度帧进、PNG 字节出」，不排版、不联网、不写盘。
 *
 * English: A hand-written 8-bit gray PNG encoder with no third-party dependency (only `node:zlib`
 * deflate). It emits bitdepth 8 / colortype 0 / no interlace — the one PNG shape the device's
 * `/image` accepts reliably; the human preview uses it too, so the page and the panel get the same
 * bytes. A gray frame in, PNG bytes out: no layout, no network, no disk.
 *
 * 冻结：不用 `canvas.encode("png")`（出的是 RGBA，真机 422），不加调色板/RGB/alpha 分支，
 * 不改尺寸来源（仍是 render/bits.ts）。
 * Frozen: No `canvas.encode("png")` (it emits RGBA and the device answers 422), no palette/RGB/alpha
 * branch, and no second size source (still render/bits.ts).
 */

import { deflateSync } from "node:zlib";

import { CANVAS_HEIGHT, CANVAS_WIDTH } from "../render/bits.js";

// PNG 签名；解码器靠它认出这是 PNG。
// PNG signature; decoders identify the format by it.
const SIGNATURE = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// 8 位灰度、无调色板、无 alpha：设备端 stb_image 的 req_comp=1 只吃这种。
// 8-bit gray, no palette, no alpha: the device's stb_image (req_comp=1) eats only this.
const BIT_DEPTH = 8;
const COLOR_TYPE_GRAY = 0;
const COMPRESSION_DEFLATE = 0;
const FILTER_ADAPTIVE = 0;
const INTERLACE_NONE = 0;

/// 灰度帧 → 8 位灰度 PNG 字节。长度不符是调用方的编程错误，直接抛。
/// Gray frame to 8-bit gray PNG bytes. A wrong length is a caller bug and throws.
export function encodeGrayPng(
  gray: Uint8Array,
  width: number = CANVAS_WIDTH,
  height: number = CANVAS_HEIGHT,
): Uint8Array {
  if (gray.length !== width * height) {
    throw new Error(`gray frame is ${gray.length} bytes, expected ${width * height} (${width}x${height})`);
  }
  const ihdr = new Uint8Array(13);
  writeU32(ihdr, 0, width);
  writeU32(ihdr, 4, height);
  ihdr[8] = BIT_DEPTH;
  ihdr[9] = COLOR_TYPE_GRAY;
  ihdr[10] = COMPRESSION_DEFLATE;
  ihdr[11] = FILTER_ADAPTIVE;
  ihdr[12] = INTERLACE_NONE;
  const idat = deflateSync(filterZero(gray, width, height), { level: 9 });
  return concat([
    SIGNATURE,
    chunk("IHDR", ihdr),
    chunk("IDAT", new Uint8Array(idat)),
    chunk("IEND", new Uint8Array(0)),
  ]);
}

// 每行前面补一个 filter 字节 0（None），这是 PNG 扫描行的定式。
// Prefix each scanline with filter byte 0 (None), the plain PNG scanline form.
function filterZero(gray: Uint8Array, width: number, height: number): Uint8Array {
  const rowBytes = width + 1;
  const raw = new Uint8Array(rowBytes * height);
  for (let y = 0; y < height; y += 1) {
    const at = y * rowBytes;
    raw[at] = 0;
    raw.set(gray.subarray(y * width, (y + 1) * width), at + 1);
  }
  return raw;
}

// 一个 PNG chunk：长度(4) + 类型(4) + 数据 + CRC32(4)。
// One PNG chunk: length(4) + type(4) + data + CRC32(4).
function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  writeU32(out, 0, data.length);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  writeU32(out, 8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

// 大端写 32 位无符号数，PNG 的所有整数都是大端。
// Write a 32-bit unsigned big-endian, which is what every PNG integer uses.
function writeU32(out: Uint8Array, at: number, value: number): void {
  out[at] = (value >>> 24) & 0xff;
  out[at + 1] = (value >>> 16) & 0xff;
  out[at + 2] = (value >>> 8) & 0xff;
  out[at + 3] = value & 0xff;
}

// CRC32（PNG 用的 IEEE 802.3 反射多项式 0xEDB88320），表在首次调用时建好。
// CRC32 (the reflected IEEE 802.3 polynomial 0xEDB88320 that PNG uses); the table is built once.
let crcTable: Uint32Array | null = null;

function crc32(bytes: Uint8Array): number {
  const table = crcTable ?? (crcTable = buildCrcTable());
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = table[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildCrcTable(): Uint32Array {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
}
