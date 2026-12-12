/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：把一张用户上传的图片字节（PNG/JPEG）解成竖版 684×1216 灰度帧（每字节 0=黑、255=白），
 * 外加把灰度帧量化到设备支持的 16 级。只做大小校验、旋转、等比适配、取灰与量化，是纯计算：
 * 不联网、不写盘、不改像素语义。
 *
 * English: Decodes uploaded image bytes (PNG/JPEG) into a portrait 684x1216 grayscale frame
 * (0 = black, 255 = white per byte), plus quantising a gray frame onto the device's 16 levels.
 * Size checks, rotation, aspect-preserving fitting, a gray read-back and quantising only: no
 * network, no disk writes, no change to the pixel meaning.
 *
 * 冻结：输出恒为逻辑画布尺寸；contain 的留白是白（255），cover 的超出部分居中裁掉；
 * 旋转在缩放之前应用。不自动反色、不智能裁剪、不做人脸检测。
 * Frozen: The output is always the logical canvas size; contain letterboxes white (255) and cover
 * crops the overflow from the centre; rotation happens before scaling. Never auto-invert, never
 * smart-crop, never detect faces.
 */
import { createCanvas, loadImage, type SKRSContext2D } from "@napi-rs/canvas";
import { CANVAS_HEIGHT, CANVAS_WIDTH } from "./bits.js";

/// 适配方式：`contain` 等比留白，`cover` 等比裁切。
/// Fitting: `contain` letterboxes, `cover` crops.
export type PhotoFit = "contain" | "cover";

/// 图片解码的失败：`decode` 解不开、`too_large` 超过字节上限、`empty` 没有字节。
/// A decoding failure: `decode` cannot be decoded, `too_large` exceeds the byte limit and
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
  /// 字节上限，默认 8 MiB；超出抛 `too_large`。/ Byte limit, 8 MiB by default; over it raises `too_large`.
  maxBytes?: number;
  /// 顺时针旋转角度，只接受 0/90/180/270；手机拍照方向纠正用，默认 0。
  /// Clockwise rotation in degrees, only 0/90/180/270, for phone-camera orientation; 0 by default.
  rotate?: 0 | 90 | 180 | 270;
}

// 默认上限与画布底白：留白用纯白，与 paint.ts 的白底同值。
// Default limit and the white ground: letterboxing uses pure white, as paint.ts does.
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
const WHITE = "#ffffff";
const ROTATIONS: readonly number[] = [0, 90, 180, 270];

/// 图片字节 → 684×1216 灰度帧。/ Image bytes to a 684x1216 gray frame.
export async function photoToFrame(bytes: Uint8Array, options: PhotoOptions = {}): Promise<Uint8Array> {
  const fit: PhotoFit = options.fit ?? "contain";
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const rotate = options.rotate ?? 0;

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

  let image: Awaited<ReturnType<typeof loadImage>>;
  try {
    image = await loadImage(bytes);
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

  // 90/270 先把宽高换过来，再按旋转后的占位算缩放。
  // For 90/270 swap the sides first, then scale against the rotated footprint.
  const quarterTurn = rotate === 90 || rotate === 270;
  const uprightWidth = quarterTurn ? sourceHeight : sourceWidth;
  const uprightHeight = quarterTurn ? sourceWidth : sourceHeight;
  const fitScale = fit === "cover"
    ? Math.max(CANVAS_WIDTH / uprightWidth, CANVAS_HEIGHT / uprightHeight)
    : Math.min(CANVAS_WIDTH / uprightWidth, CANVAS_HEIGHT / uprightHeight);
  const drawWidth = sourceWidth * fitScale;
  const drawHeight = sourceHeight * fitScale;

  const ctx = createCanvas(CANVAS_WIDTH, CANVAS_HEIGHT).getContext("2d");
  ctx.fillStyle = WHITE;
  ctx.fillRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
  // 两种适配都以画布中心为基准：contain 是居中留白，cover 是居中裁切。
  // Both fits centre on the canvas: contain letterboxes around the middle, cover crops there.
  ctx.translate(CANVAS_WIDTH / 2, CANVAS_HEIGHT / 2);
  ctx.rotate((rotate * Math.PI) / 180);
  ctx.drawImage(image, -drawWidth / 2, -drawHeight / 2, drawWidth, drawHeight);

  return readGray(ctx);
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
function readGray(ctx: SKRSContext2D): Uint8Array {
  const { data } = ctx.getImageData(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
  const gray = new Uint8Array(CANVAS_WIDTH * CANVAS_HEIGHT);
  for (let index = 0; index < gray.length; index += 1) {
    gray[index] = data[index * 4]!;
  }
  return gray;
}
