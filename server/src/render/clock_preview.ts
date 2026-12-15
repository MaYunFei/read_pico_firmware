/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：把原生时钟布局 helper 输出的绘制操作，用 Skia 画成 1216×684 的 8 位灰度帧。只做
 * 「快照 JSON 进、灰度帧出」：不发 PNG、不联网、不写盘。
 *
 * English: Paints the draw ops emitted by the native clock layout helper into a 1216x684
 * 8-bit gray frame with Skia. A snapshot JSON in, a gray frame out: no PNG, no network, no disk.
 *
 * 冻结：帧尺寸与灰度取值以 clock.ts 为准（0=黑，255=白）；helper 的二进制格式见 T-099，
 * 每条 op 固定 36 字节，pool 紧凑不补零。
 * Frozen: Frame size and gray levels follow clock.ts (0 = black, 255 = white); the helper's
 * binary format is T-099's — 36 bytes per op, compact pool with no padding.
 */

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createCanvas, type SKRSContext2D } from "@napi-rs/canvas";
import { clockTimeText } from "./clock.js";
import { registerFontPath, resolveFontFamily, resolveFontFilePath, resolveSerifFamily } from "./fonts.js";

/* ---- 常量 / Constants ---- */

// 中文：看板帧尺寸，与共享头文件 CLOCK_BOARD_W/H 一致。
// English: Board frame size, matching CLOCK_BOARD_W/H in the shared header.
const BOARD_WIDTH = 1216;
const BOARD_HEIGHT = 684;
const BOARD_TIMEZONE = "Asia/Shanghai";

// 中文：helper 每次的 op 记录固定 36 字节，小端。
// English: Every helper op record is 36 bytes, little-endian.
const OP_RECORD_BYTES = 36;

// 中文：op 类型枚举值，与 clock_board_layout.h 对齐。
// English: Op type enum values aligned with clock_board_layout.h.
const OP_TEXT = 0;
const OP_RECT = 1;
const OP_RULE = 2;
const OP_BOX = 3;
const OP_ICON = 4;
const OP_CLOCK = 5;

// 中文：helper 输出上限，足够装下一帧与 16MB JSON 的错误回显。
// English: Helper output cap, enough for a frame and error text from a 16MB JSON input.
const HELPER_MAX_BUFFER = 64 * 1024 * 1024;

/// 预览渲染选项：helper 与字体路径都可显式覆盖。
/// Preview render options: both the helper and the font paths can be overridden.
export interface ClockPreviewOptions {
  /// helper 路径；默认 READPICO_CLOCK_HELPER → /app/clock-layout-helper → <cwd>/dist/native/... 等。
  /// Helper path; defaults to READPICO_CLOCK_HELPER, /app/clock-layout-helper, <cwd>/dist/native/...
  helperPath?: string;
  /// 无衬线字体文件路径；默认 resolveFontFilePath()。
  /// Sans font file path; defaults to resolveFontFilePath().
  sansPath?: string;
  /// 衬线家族名；默认 resolveSerifFamily()。
  /// Serif family name; defaults to resolveSerifFamily().
  serifFamily?: string;
}

// 中文：解码后的一条绘制操作，字段名与 C 结构体一一对应。
// English: One decoded draw op, one-to-one with the C struct fields.
interface PreviewOp {
  type: number;
  font: number;
  bold: boolean;
  level: number;
  radius: number;
  lineWidth: number;
  icon: number;
  x: number;
  y: number;
  w: number;
  h: number;
  emPx: number;
  text: string;
}

/* ---- helper 定位与调用 / Helper lookup and invocation ---- */

// 按优先级找 helper：显式覆写 → 环境变量 → /app/clock-layout-helper → cwd 下的 dist/native。
// Look the helper up in priority order: explicit override, env var, /app/clock-layout-helper,
// then dist/native under the working directory.
function resolveHelperPath(explicit?: string): string {
  if (explicit !== undefined && explicit !== "") {
    if (!existsSync(explicit)) {
      throw new Error(`找不到时钟布局 helper / clock layout helper not found: ${explicit}`);
    }
    return explicit;
  }
  const candidates: string[] = [];
  const fromEnv = process.env.READPICO_CLOCK_HELPER?.trim();
  if (fromEnv !== undefined && fromEnv !== "") {
    candidates.push(fromEnv);
  }
  candidates.push("/app/clock-layout-helper");
  candidates.push(resolve(process.cwd(), "dist", "native", "clock-layout-helper"));
  candidates.push(resolve(process.cwd(), "..", "dist", "native", "clock-layout-helper"));
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    "找不到时钟布局 helper / clock layout helper not found: tried " +
      candidates.join(", ") +
      ' ; 先跑 / run "npm run build:helper"',
  );
}

// 把毫秒时间按 Asia/Shanghai 拆成 helper 需要的六个字段，星期 0=周日。
// Split milliseconds into the six fields the helper expects in Asia/Shanghai, weekday 0 = Sunday.
function shanghaiFields(now: number): {
  year: number;
  month: number;
  day: number;
  weekday: number;
  hour: number;
  minute: number;
} {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: BOARD_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const parts: Record<string, number> = {};
  for (const part of formatter.formatToParts(new Date(now))) {
    if (part.type === "literal") continue;
    parts[part.type] = Number(part.value);
  }
  const year = parts.year ?? 0;
  const month = parts.month ?? 0;
  const day = parts.day ?? 0;
  // 中文：把当地年月日当作 UTC 日期取星期，与当地星期对齐。
  // English: Treat the local date as a UTC date to get the matching weekday.
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return {
    year,
    month,
    day,
    weekday,
    hour: parts.hour ?? 0,
    minute: parts.minute ?? 0,
  };
}

// 打包 helper 的 stdin：6 个 int32 时间 + uint32 json_len + JSON 字节（全小端）。
// Pack helper stdin: six int32 time fields + uint32 json_len + JSON bytes, little-endian.
function packHelperInput(
  time: { year: number; month: number; day: number; weekday: number; hour: number; minute: number },
  payloadJson: string,
): Buffer {
  const json = Buffer.from(payloadJson, "utf8");
  const buf = Buffer.alloc(28 + json.length);
  buf.writeInt32LE(time.year, 0);
  buf.writeInt32LE(time.month, 4);
  buf.writeInt32LE(time.day, 8);
  buf.writeInt32LE(time.weekday, 12);
  buf.writeInt32LE(time.hour, 16);
  buf.writeInt32LE(time.minute, 20);
  buf.writeUInt32LE(json.length, 24);
  json.copy(buf, 28);
  return buf;
}

// 跑 helper 并返回 stdout；非零退出码带 stderr 抛错。
// Run the helper and return stdout; a non-zero exit throws with stderr attached.
function runHelper(helperPath: string, sansPath: string, input: Buffer): Buffer {
  try {
    return execFileSync(helperPath, [sansPath, sansPath], {
      input,
      maxBuffer: HELPER_MAX_BUFFER,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (error) {
    const detail = error as { status?: number | null; stderr?: Buffer | string; message?: string };
    const stderr = detail.stderr === undefined ? "" : detail.stderr.toString().trim();
    const status = detail.status ?? null;
    const reason = stderr !== "" ? stderr : (detail.message ?? "unknown error");
    throw new Error(
      `clock layout helper failed (status ${status === null ? "unknown" : String(status)}): ${reason}`,
    );
  }
}

// 解 helper 的二进制输出：两个 u32 头 + 固定记录 + 紧凑 pool。
// Decode helper stdout: two u32 header fields + fixed records + compact pool.
function decodeOps(out: Buffer): PreviewOp[] {
  if (out.length < 8) {
    throw new Error(`clock layout helper output too short: ${out.length} bytes`);
  }
  const opCount = out.readUInt32LE(0);
  const poolSize = out.readUInt32LE(4);
  const poolOffset = 8 + opCount * OP_RECORD_BYTES;
  if (out.length < poolOffset + poolSize) {
    throw new Error(
      `clock layout helper output truncated: ${out.length} bytes, expected ${poolOffset + poolSize}`,
    );
  }
  const pool = out.subarray(poolOffset, poolOffset + poolSize);
  const ops: PreviewOp[] = [];
  for (let index = 0; index < opCount; index += 1) {
    const base = 8 + index * OP_RECORD_BYTES;
    const textOff = out.readUInt32LE(base + 28);
    const textLen = out.readUInt32LE(base + 32);
    const text = textLen > 0 ? pool.toString("utf8", textOff, textOff + textLen) : "";
    ops.push({
      type: out.readUInt8(base),
      font: out.readUInt8(base + 1),
      bold: out.readUInt8(base + 2) !== 0,
      level: out.readUInt8(base + 3),
      radius: out.readUInt8(base + 4),
      lineWidth: out.readUInt8(base + 5),
      icon: out.readUInt8(base + 6),
      x: out.readInt32LE(base + 8),
      y: out.readInt32LE(base + 12),
      w: out.readInt32LE(base + 16),
      h: out.readInt32LE(base + 20),
      emPx: out.readInt32LE(base + 24),
      text,
    });
  }
  return ops;
}

/* ---- 绘制 / Painting ---- */

// 灰阶 level 0..15 转 CSS 颜色：0=黑，15=白。
// Turn gray level 0..15 into a CSS colour: 0 = black, 15 = white.
function levelColor(level: number): string {
  const value = Math.max(0, Math.min(15, level)) * 17;
  return `rgb(${value}, ${value}, ${value})`;
}

// 画太阳：圆盘描边加八道射线。
// Draw a sun: a stroked disc plus eight rays.
function strokeSun(ctx: SKRSContext2D, cx: number, cy: number, radius: number): void {
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.stroke();
  for (let step = 0; step < 8; step += 1) {
    const angle = (step * Math.PI) / 4;
    const inner = radius * 1.45;
    const outer = radius * 1.95;
    ctx.beginPath();
    ctx.moveTo(cx + Math.cos(angle) * inner, cy + Math.sin(angle) * inner);
    ctx.lineTo(cx + Math.cos(angle) * outer, cy + Math.sin(angle) * outer);
    ctx.stroke();
  }
}

// 画云的线性轮廓：平底加三段圆弧。
// Draw a linear cloud outline: a flat base plus three arcs.
function strokeCloud(ctx: SKRSContext2D, left: number, top: number, side: number): void {
  const baseY = top + side * 0.72;
  ctx.beginPath();
  ctx.moveTo(left + side * 0.2, baseY);
  ctx.lineTo(left + side * 0.7, baseY);
  ctx.arc(left + side * 0.7, baseY - side * 0.14, side * 0.14, Math.PI / 2, -Math.PI / 2, true);
  ctx.arc(left + side * 0.48, baseY - side * 0.28, side * 0.22, 0, -Math.PI, true);
  ctx.arc(left + side * 0.24, baseY - side * 0.16, side * 0.14, -Math.PI / 2, Math.PI / 2, true);
  ctx.closePath();
  ctx.stroke();
}

// 画天气符号：简化线性矢量，线宽约 side*0.06，颜色由 level 决定。
// Draw a weather symbol as simplified line art, stroke width about side*0.06, coloured by level.
function drawIcon(ctx: SKRSContext2D, op: PreviewOp, color: string): void {
  const side = Math.min(op.w, op.h);
  const left = op.x + (op.w - side) / 2;
  const top = op.y + (op.h - side) / 2;
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = Math.max(2, side * 0.06);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  switch (op.icon) {
    case 0:
      // 未知：一条横线。/ Unknown: a single bar.
      ctx.beginPath();
      ctx.moveTo(left + side * 0.16, top + side * 0.5);
      ctx.lineTo(left + side * 0.84, top + side * 0.5);
      ctx.stroke();
      break;
    case 1:
      strokeSun(ctx, left + side * 0.5, top + side * 0.5, side * 0.22);
      break;
    case 2:
      strokeSun(ctx, left + side * 0.34, top + side * 0.34, side * 0.13);
      strokeCloud(ctx, left + side * 0.06, top + side * 0.14, side * 0.88);
      break;
    case 3:
      strokeCloud(ctx, left, top, side);
      break;
    case 4:
      // 雾：三条圆头横线。/ Fog: three round-capped bars.
      for (let index = 0; index < 3; index += 1) {
        const y = top + side * (0.32 + index * 0.18);
        ctx.beginPath();
        ctx.moveTo(left + side * 0.14, y);
        ctx.lineTo(left + side * 0.86, y);
        ctx.stroke();
      }
      break;
    case 5:
      // 雨：云下三条短竖线。/ Rain: three short vertical bars under the cloud.
      strokeCloud(ctx, left, top - side * 0.06, side * 0.92);
      for (const offset of [0.3, 0.5, 0.7]) {
        ctx.beginPath();
        ctx.moveTo(left + side * offset, top + side * 0.82);
        ctx.lineTo(left + side * offset, top + side * 0.94);
        ctx.stroke();
      }
      break;
    case 6:
      // 雪：云下三个小十字。/ Snow: three small crosses under the cloud.
      strokeCloud(ctx, left, top - side * 0.06, side * 0.92);
      for (const offset of [0.3, 0.5, 0.7]) {
        const cx = left + side * offset;
        const cy = top + side * 0.86;
        const arm = side * 0.06;
        ctx.beginPath();
        ctx.moveTo(cx - arm, cy);
        ctx.lineTo(cx + arm, cy);
        ctx.moveTo(cx, cy - arm);
        ctx.lineTo(cx, cy + arm);
        ctx.stroke();
      }
      break;
    case 7:
      // 闪电：云下一条折线。/ Thunder: a zigzag polyline under the cloud.
      strokeCloud(ctx, left, top - side * 0.06, side * 0.92);
      ctx.beginPath();
      ctx.moveTo(left + side * 0.54, top + side * 0.76);
      ctx.lineTo(left + side * 0.44, top + side * 0.86);
      ctx.lineTo(left + side * 0.54, top + side * 0.86);
      ctx.lineTo(left + side * 0.44, top + side * 0.96);
      ctx.stroke();
      break;
    default:
      break;
  }
  ctx.restore();
}

// 画一条 op：形状、图标、文字或时钟。
// Paint one op: a shape, an icon, text or the clock.
function drawOp(
  ctx: SKRSContext2D,
  op: PreviewOp,
  now: number,
  sansFamily: string,
  serifFamily: string,
): void {
  const color = levelColor(op.level);
  switch (op.type) {
    case OP_RECT: {
      ctx.save();
      ctx.fillStyle = color;
      if (op.radius > 0) {
        ctx.beginPath();
        ctx.roundRect(op.x, op.y, op.w, op.h, op.radius);
        ctx.fill();
      } else {
        ctx.fillRect(op.x, op.y, op.w, op.h);
      }
      ctx.restore();
      break;
    }
    case OP_RULE: {
      ctx.save();
      ctx.fillStyle = color;
      ctx.fillRect(op.x, op.y, op.w, op.h);
      ctx.restore();
      break;
    }
    case OP_BOX: {
      const lineWidth = Math.max(1, op.lineWidth);
      const inset = lineWidth / 2;
      ctx.save();
      ctx.beginPath();
      ctx.roundRect(op.x + inset, op.y + inset, op.w - lineWidth, op.h - lineWidth, op.radius);
      ctx.strokeStyle = color;
      ctx.lineWidth = lineWidth;
      ctx.stroke();
      ctx.restore();
      break;
    }
    case OP_ICON:
      drawIcon(ctx, op, color);
      break;
    case OP_TEXT: {
      if (op.text === "") break;
      const family = op.font === 1 ? serifFamily : sansFamily;
      ctx.save();
      // 中文：一律用 400 字重绘制，与 helper 的常规字重量宽一致。
      // English: Always paint at weight 400 so widths match the helper's regular advance.
      ctx.font = `400 ${op.emPx}px "${family}"`;
      ctx.fillStyle = color;
      ctx.textAlign = "left";
      ctx.textBaseline = "alphabetic";
      const metrics = ctx.measureText(op.text);
      const skiaWidth = Number.isFinite(metrics.width) ? metrics.width : 0;
      if (op.w > 0 && skiaWidth > 0) {
        // 中文：按 helper 量得的文本宽度横向缩放 Skia 实测宽度，消除字体宽度差。
        // English: Scale Skia's measured width horizontally to the helper-measured width,
        // removing the width gap between fonts.
        ctx.translate(op.x, op.y);
        ctx.scale(op.w / skiaWidth, 1);
        ctx.fillText(op.text, 0, 0);
        if (op.bold) {
          // 中文：粗体用同坐标描边加粗，不改 x/y 与字距。
          // English: Bold comes from a same-position stroke, leaving x/y and advances untouched.
          ctx.strokeStyle = color;
          ctx.lineJoin = "round";
          ctx.lineWidth = Math.max(1, op.emPx * 0.025);
          ctx.strokeText(op.text, 0, 0);
        }
      } else {
        // 中文：Skia 部分字形有负左边距（如 NotoSansSC 的 `周`），设备 stb 以笔位为墨迹左沿；
        // 不补偿会让预览的字与字贴住。用 actualBoundingBoxLeft 把墨迹左沿推到 op.x。
        // English: Some Skia glyphs carry a negative left side bearing (e.g. `周` in NotoSansSC),
        // while device-side stb treats the pen position as the ink left edge; without the offset
        // preview glyphs stick together. Use actualBoundingBoxLeft to put the ink edge at op.x.
        const left = Number.isFinite(metrics.actualBoundingBoxLeft) ? metrics.actualBoundingBoxLeft : 0;
        const drawX = op.x + left;
        ctx.fillText(op.text, drawX, op.y);
        if (op.bold) {
          // 中文：粗体用同坐标描边加粗，不改 x/y 与字距。
          // English: Bold comes from a same-position stroke, leaving x/y and advances untouched.
          ctx.strokeStyle = color;
          ctx.lineJoin = "round";
          ctx.lineWidth = Math.max(1, op.emPx * 0.025);
          ctx.strokeText(op.text, drawX, op.y);
        }
      }
      ctx.restore();
      break;
    }
    case OP_CLOCK: {
      const time = clockTimeText(now, BOARD_TIMEZONE);
      ctx.save();
      ctx.font = `700 ${op.emPx}px "${sansFamily}"`;
      ctx.fillStyle = "#000";
      ctx.textAlign = "left";
      ctx.textBaseline = "alphabetic";
      const metrics = ctx.measureText(time);
      const ascent = Number.isFinite(metrics.actualBoundingBoxAscent)
        ? metrics.actualBoundingBoxAscent
        : op.emPx * 0.8;
      const descent = Number.isFinite(metrics.actualBoundingBoxDescent)
        ? metrics.actualBoundingBoxDescent
        : op.emPx * 0.2;
      const inkHeight = ascent + descent;
      // 中文：时间按真实墨迹在矩形内垂直居中：墨迹上沿 = rect.y + (rect.h - inkH) / 2。
      // English: Centre the time by real ink inside the rect: ink top = rect.y + (rect.h - inkH)/2.
      const inkTop = op.y + (op.h - inkHeight) / 2;
      ctx.fillText(time, op.x, inkTop + ascent);
      ctx.restore();
      break;
    }
    default:
      break;
  }
}

/* ---- 入口 / Entry ---- */

/// 把快照 JSON 与时间画成一帧 1216×684 的 8 位灰度（0=黑，255=白）。
/// Paint the snapshot JSON and the time into one 1216x684 8-bit gray frame (0 = black, 255 = white).
export async function renderClockPreviewFrame(
  payloadJson: string,
  now: number,
  opts: ClockPreviewOptions = {},
): Promise<Uint8Array> {
  const helperPath = resolveHelperPath(opts.helperPath);
  const sansPath = opts.sansPath ?? resolveFontFilePath();
  // 中文：显式传了 sansPath 就用同一份文件注册 Skia 家族，免得与 helper 量宽字体不一致。
  // English: An explicit sansPath registers the same file for Skia, so its metrics match the helper.
  const sansFamily = opts.sansPath === undefined ? resolveFontFamily() : registerFontPath(opts.sansPath);
  const serifFamily = opts.serifFamily ?? resolveSerifFamily();

  const time = shanghaiFields(now);
  const input = packHelperInput(time, payloadJson);
  const output = runHelper(helperPath, sansPath, input);
  const ops = decodeOps(output);

  const ctx = createCanvas(BOARD_WIDTH, BOARD_HEIGHT).getContext("2d");
  // 白底，与 clock.ts 的整屏填充同值。/ White ground, the same fill clock.ts uses.
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, BOARD_WIDTH, BOARD_HEIGHT);
  for (const op of ops) {
    drawOp(ctx, op, now, sansFamily, serifFamily);
  }

  const { data } = ctx.getImageData(0, 0, BOARD_WIDTH, BOARD_HEIGHT);
  const gray = new Uint8Array(BOARD_WIDTH * BOARD_HEIGHT);
  for (let index = 0; index < gray.length; index += 1) {
    gray[index] = data[index * 4]!;
  }
  return gray;
}
