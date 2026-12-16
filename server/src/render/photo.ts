/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：把一张用户上传的图片字节（PNG/JPEG/WebP/GIF/BMP/HEIC）解成目标画布尺寸（默认竖版
 * 684×1216，也可横版 1216×684）的灰度帧（每字节 0=黑、255=白），外加把灰度帧量化到设备支持的
 * 16 级与按魔数嗅探图片格式。只做大小与像素上限校验、HEIC 转码、旋转、等比适配、取灰与量化，
 * 是纯计算：不联网、不写盘、不改像素语义。
 *
 * English: Decodes uploaded image bytes (PNG/JPEG/WebP/GIF/BMP/HEIC) into a grayscale frame at the
 * requested canvas size (684x1216 portrait by default, or 1216x684 landscape)
 * (0 = black, 255 = white per byte), plus quantising a gray frame onto the device's 16 levels and
 * magic-byte format sniffing. Size and pixel-limit checks, HEIC transcoding, rotation,
 * aspect-preserving fitting, a gray read-back and quantising only: no network, no disk writes, no
 * change to the pixel meaning.
 *
 * 冻结：输出恒为目标画布尺寸（默认 684×1216）；contain 的留白是白（255），cover 的超出部分居中
 * 裁掉；旋转在缩放之前应用；rotatePortrait 只在源图高大于宽时把等效旋转角加 270°（逆时针 90°），
 * 横图与方形不变；单张默认上限 50 MiB、解码像素默认上限 50,000,000。不自动反色、
 * 不智能裁剪、不做人脸检测。
 * Frozen: The output is always the target canvas size (684x1216 by default); contain letterboxes
 * white (255) and cover crops the overflow from the centre; rotation happens before scaling;
 * rotatePortrait adds 270 degrees (90 degrees counterclockwise) to the effective rotation only when the source is
 * taller than wide, leaving landscape and square sources unchanged; the defaults are 50 MiB per
 * image and 50,000,000 decoded pixels. Never auto-invert, never smart-crop, never detect faces.
 */
import { createRequire } from "node:module";
import { createCanvas, loadImage, type SKRSContext2D } from "@napi-rs/canvas";
import { CANVAS_HEIGHT, CANVAS_WIDTH } from "./bits.js";

/// 适配方式：`contain` 等比留白，`cover` 等比裁切。
/// Fitting: `contain` letterboxes, `cover` crops.
export type PhotoFit = "contain" | "cover";

/// 图片解码的失败：`decode` 解不开、`too_large` 超过字节上限或像素上限、`empty` 没有字节。
/// A decoding failure: `decode` cannot be decoded, `too_large` exceeds the byte or pixel limit and
/// `empty` carries no bytes.
export class PhotoError extends Error {
  constructor(public code: "decode" | "too_large" | "empty", message: string) {
    super(message);
    this.name = "PhotoError";
  }
}

/// 换算一帧的选项。/ Options for one frame conversion.
export interface PhotoOptions {
  /// 适配方式，默认 `contain`。/ How to fit; `contain` by default.
  fit?: PhotoFit;
  /// 字节上限，默认 50 MiB；超出抛 `too_large`。/ Byte limit, 50 MiB by default; over it raises `too_large`.
  maxBytes?: number;
  /// 解码像素上限（宽×高），默认 50,000,000；超出抛 `too_large`。
  /// Decoded pixel limit (width x height), 50,000,000 by default; over it raises `too_large`.
  maxPixels?: number;
  /// 顺时针旋转角度，只接受 0/90/180/270；手机拍照方向纠正用，默认 0。
  /// Clockwise rotation in degrees, only 0/90/180/270, for phone-camera orientation; 0 by default.
  rotate?: 0 | 90 | 180 | 270;
  /// 默认 `false`；为 `true` 且解码出的源图高>宽时，等效旋转角再加逆时针 90°（等效 +270°）。
  /// `false` by default; when `true` and the decoded source is taller than wide, add another
  /// 90 degrees counterclockwise (equivalent to +270 degrees) to the effective rotation.
  rotatePortrait?: boolean;
  /// 目标画布宽，正整数，默认 `CANVAS_WIDTH` 684。/ Target canvas width, a positive integer, 684 by default.
  width?: number;
  /// 目标画布高，正整数，默认 `CANVAS_HEIGHT` 1216。/ Target canvas height, a positive integer, 1216 by default.
  height?: number;
}

// 默认上限与画布底白：留白用纯白，与 paint.ts 的白底同值。
// Default limits and the white ground: letterboxing uses pure white, as paint.ts does.
const DEFAULT_MAX_BYTES = 50 * 1024 * 1024;
const DEFAULT_MAX_PIXELS = 50_000_000;
const WHITE = "#ffffff";
const ROTATIONS: readonly number[] = [0, 90, 180, 270];
const HEIC_BRANDS: readonly string[] = ["heic", "heix", "hevc", "hevx", "mif1", "msf1"];
const PNG_MAGIC: readonly number[] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/// 图片格式嗅探的结果。/ The result of sniffing an image format.
export type ImageFormat = "png" | "jpeg" | "webp" | "gif" | "bmp" | "heic" | "unknown";

// 偏移处是否放得下这段字节，且逐字节相等。
// Whether the bytes at the offset fit and match byte for byte.
function hasBytes(bytes: Uint8Array, offset: number, magic: readonly number[]): boolean {
  if (bytes.length < offset + magic.length) return false;
  for (let index = 0; index < magic.length; index += 1) {
    if (bytes[offset + index] !== magic[index]) return false;
  }
  return true;
}

// 偏移处是否放得下这段 ASCII，且逐字节相等。
// Whether the ASCII text at the offset fits and matches byte for byte.
function matchesAscii(bytes: Uint8Array, offset: number, text: string): boolean {
  if (bytes.length < offset + text.length) return false;
  for (let index = 0; index < text.length; index += 1) {
    if (bytes[offset + index] !== text.charCodeAt(index)) return false;
  }
  return true;
}

/// 按魔数嗅探图片格式；字节不够或认不出返回 `unknown`。
/// Sniffs an image format by magic bytes; too short or unrecognised yields `unknown`.
export function sniffImageFormat(bytes: Uint8Array): ImageFormat {
  if (hasBytes(bytes, 0, PNG_MAGIC)) return "png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpeg";
  if (matchesAscii(bytes, 0, "GIF87a") || matchesAscii(bytes, 0, "GIF89a")) return "gif";
  if (matchesAscii(bytes, 0, "RIFF") && matchesAscii(bytes, 8, "WEBP")) return "webp";
  if (matchesAscii(bytes, 0, "BM")) return "bmp";
  if (matchesAscii(bytes, 4, "ftyp") && HEIC_BRANDS.some((brand) => matchesAscii(bytes, 8, brand))) {
    return "heic";
  }
  return "unknown";
}

// heic-convert 的函数形状；该包没有类型声明，在本地声明这里用到的部分。
// The shape of heic-convert's function; the package ships no types, so declare the part used here.
type HeicConvert = (options: {
  buffer: Uint8Array;
  format: "JPEG";
  quality?: number;
}) => Promise<Uint8Array>;

// 按 CJS 动态加载 heic-convert，兼容 default 导出。
// Load heic-convert dynamically as CJS, accepting a default export as well.
function loadHeicConvert(): HeicConvert {
  const nodeRequire = createRequire(import.meta.url);
  const loaded = nodeRequire("heic-convert") as HeicConvert | { default?: HeicConvert };
  if (typeof loaded === "function") return loaded;
  if (loaded.default !== undefined) return loaded.default;
  throw new Error("heic-convert 没有可调用的导出 / heic-convert has no callable export");
}

// HEIC 走 libheif 转成 JPEG 字节，失败一律归为 decode。
// HEIC goes through libheif into JPEG bytes; any failure is a decode error.
async function heicToJpeg(bytes: Uint8Array): Promise<Uint8Array> {
  try {
    const convert = loadHeicConvert();
    // 传副本给库，免得它改写调用方的字节。
    // Hand the library a copy so it cannot rewrite the caller's bytes.
    return await convert({ buffer: Buffer.from(bytes), format: "JPEG", quality: 0.9 });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new PhotoError("decode", `HEIC 解码失败 / HEIC decode failed: ${message}`);
  }
}

/// 图片字节 → 目标画布尺寸（默认 684×1216）的灰度帧。
/// Image bytes to a gray frame at the requested canvas size (684x1216 by default).
export async function photoToFrame(bytes: Uint8Array, options: PhotoOptions = {}): Promise<Uint8Array> {
  const fit: PhotoFit = options.fit ?? "contain";
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxPixels = options.maxPixels ?? DEFAULT_MAX_PIXELS;
  const rotate = options.rotate ?? 0;
  const rotatePortrait = options.rotatePortrait;
  const targetWidth = options.width ?? CANVAS_WIDTH;
  const targetHeight = options.height ?? CANVAS_HEIGHT;

  // 先判大小再解码，别让超大输入把内存吃满。
  // Check the size before decoding so an oversized input cannot eat the memory.
  if (bytes.length === 0) {
    throw new PhotoError("empty", "图片字节为空 / image bytes are empty");
  }
  if (bytes.length > maxBytes) {
    throw new PhotoError(
      "too_large",
      `图片 ${bytes.length} 字节，上限 ${maxBytes} 字节 / image is ${bytes.length} bytes, limit ${maxBytes}`,
    );
  }
  if (!ROTATIONS.includes(rotate)) {
    throw new PhotoError(
      "decode",
      `rotate 只接受 0/90/180/270，收到 ${rotate} / rotate must be 0, 90, 180 or 270, got ${rotate}`,
    );
  }
  if (rotatePortrait !== undefined && typeof rotatePortrait !== "boolean") {
    throw new PhotoError(
      "decode",
      `rotatePortrait 必须是布尔值 / rotatePortrait must be a boolean, got ${String(rotatePortrait)}`,
    );
  }
  // 目标画布两条边都必须是正整数，否则建不出画布。
  // Both target sides must be positive integers; otherwise no canvas can be built.
  if (!Number.isInteger(targetWidth) || targetWidth <= 0) {
    throw new PhotoError(
      "decode",
      `width 必须是正整数，收到 ${String(options.width)} / width must be a positive integer, got ${String(options.width)}`,
    );
  }
  if (!Number.isInteger(targetHeight) || targetHeight <= 0) {
    throw new PhotoError(
      "decode",
      `height 必须是正整数，收到 ${String(options.height)} / height must be a positive integer, got ${String(options.height)}`,
    );
  }

  // HEIC 先转成 JPEG 字节；其它格式原样交给 loadImage。
  // HEIC is transcoded to JPEG bytes first; other formats go to loadImage as they are.
  const source = sniffImageFormat(bytes) === "heic" ? await heicToJpeg(bytes) : bytes;
  let image: Awaited<ReturnType<typeof loadImage>>;
  try {
    image = await loadImage(source);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new PhotoError("decode", `图片解码失败 / image decode failed: ${message}`);
  }
  const sourceWidth = image.width;
  const sourceHeight = image.height;
  if (!(sourceWidth > 0) || !(sourceHeight > 0)) {
    throw new PhotoError(
      "decode",
      `图片尺寸无效 ${sourceWidth}x${sourceHeight} / invalid image size ${sourceWidth}x${sourceHeight}`,
    );
  }
  const sourcePixels = sourceWidth * sourceHeight;
  if (sourcePixels > maxPixels) {
    throw new PhotoError(
      "too_large",
      `图片 ${sourceWidth}x${sourceHeight} 共 ${sourcePixels} 像素，上限 ${maxPixels} 像素 / image has ${sourcePixels} pixels, limit ${maxPixels}`,
    );
  }

  // 竖图且开启 rotatePortrait 时等效角加 270°（逆时针 90°）；横图与方形保持原角。
  // With rotatePortrait on and a portrait source, add 270 degrees (90 degrees counterclockwise);
  // landscape and square keep it.
  const effectiveRotate: number = rotatePortrait === true && sourceHeight > sourceWidth
    ? (rotate + 270) % 360
    : rotate;

  // 90/270 先把宽高换过来，再按旋转后的占位算缩放。
  // For 90/270 swap the sides first, then scale against the rotated footprint.
  const quarterTurn = effectiveRotate === 90 || effectiveRotate === 270;
  const uprightWidth = quarterTurn ? sourceHeight : sourceWidth;
  const uprightHeight = quarterTurn ? sourceWidth : sourceHeight;
  const fitScale = fit === "cover"
    ? Math.max(targetWidth / uprightWidth, targetHeight / uprightHeight)
    : Math.min(targetWidth / uprightWidth, targetHeight / uprightHeight);
  const drawWidth = sourceWidth * fitScale;
  const drawHeight = sourceHeight * fitScale;

  const ctx = createCanvas(targetWidth, targetHeight).getContext("2d");
  ctx.fillStyle = WHITE;
  ctx.fillRect(0, 0, targetWidth, targetHeight);
  // 两种适配都以画布中心为基准：contain 是居中留白，cover 是居中裁切。
  // Both fits centre on the canvas: contain letterboxes around the middle, cover crops there.
  ctx.translate(targetWidth / 2, targetHeight / 2);
  ctx.rotate((effectiveRotate * Math.PI) / 180);
  ctx.drawImage(image, -drawWidth / 2, -drawHeight / 2, drawWidth, drawHeight);

  return readGray(ctx, targetWidth, targetHeight);
}

/// 把任意支持的图片缩成最长边不超过 `maxEdge` 的 JPEG 预览（白底、不裁切、不放大）。
/// Scales any supported image down to a JPEG preview whose longest edge fits `maxEdge`
/// (white ground, no cropping, no upscaling).
export async function imageToJpegPreview(bytes: Uint8Array, maxEdge: number): Promise<Buffer> {
  if (!Number.isInteger(maxEdge) || maxEdge <= 0) {
    throw new PhotoError(
      "decode",
      `maxEdge 必须是正整数，收到 ${String(maxEdge)} / maxEdge must be a positive integer, got ${String(maxEdge)}`,
    );
  }
  if (bytes.length === 0) {
    throw new PhotoError("empty", "图片字节为空 / image bytes are empty");
  }

  // HEIC 先转成 JPEG 字节；其它格式原样交给 loadImage。
  // HEIC is transcoded to JPEG bytes first; other formats go to loadImage as they are.
  const source = sniffImageFormat(bytes) === "heic" ? await heicToJpeg(bytes) : bytes;
  let image: Awaited<ReturnType<typeof loadImage>>;
  try {
    image = await loadImage(source);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new PhotoError("decode", `图片解码失败 / image decode failed: ${message}`);
  }
  const sourceWidth = image.width;
  const sourceHeight = image.height;
  if (!(sourceWidth > 0) || !(sourceHeight > 0)) {
    throw new PhotoError(
      "decode",
      `图片尺寸无效 ${sourceWidth}x${sourceHeight} / invalid image size ${sourceWidth}x${sourceHeight}`,
    );
  }

  // 最长边超过 maxEdge 才缩，否则保持原尺寸；白底、不裁切。
  // Only shrink when the longest edge exceeds maxEdge; otherwise keep the size, on white, uncropped.
  const scale = Math.min(1, maxEdge / Math.max(sourceWidth, sourceHeight));
  const targetWidth = Math.max(1, Math.round(sourceWidth * scale));
  const targetHeight = Math.max(1, Math.round(sourceHeight * scale));
  try {
    const canvas = createCanvas(targetWidth, targetHeight);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = WHITE;
    ctx.fillRect(0, 0, targetWidth, targetHeight);
    ctx.drawImage(image, 0, 0, targetWidth, targetHeight);
    return canvas.toBuffer("image/jpeg", 80);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new PhotoError("decode", `JPEG 预览生成失败 / JPEG preview failed: ${message}`);
  }
}

// 设备只认 16 级灰；量化到 17 的倍数，让服务端预览与设备显示完全一致。
// The device takes 16 levels only; quantising onto multiples of 17 makes the server preview and
// the device show exactly the same image.
/// 把灰度帧量化到设备支持的 16 级（0,17,…,255）帧。
/// Quantises a gray frame onto the device's 16 levels (0, 17, …, 255).
export function quantize16(gray: Uint8Array): Uint8Array {
  const levels = new Uint8Array(gray.length);
  for (let index = 0; index < gray.length; index += 1) {
    // 0..255 除以 17 得 0..15，就近取整再乘回去；255 落回 255，0 落回 0。
    // 0..255 over 17 gives 0..15; round to the nearest step and scale back, so 255 stays 255 and
    // 0 stays 0.
    levels[index] = Math.round(gray[index]! / 17) * 17;
  }
  return levels;
}

// 把画布读成灰度帧：绘制只用等值三通道，红通道就是灰度，与 paint.ts 的取法一致。
// Read the canvas back as a gray frame: painting uses equal channels, so red is the gray level,
// the same read-back as paint.ts.
function readGray(ctx: SKRSContext2D, width: number, height: number): Uint8Array {
  const { data } = ctx.getImageData(0, 0, width, height);
  const gray = new Uint8Array(width * height);
  for (let index = 0; index < gray.length; index += 1) {
    gray[index] = data[index * 4]!;
  }
  return gray;
}
