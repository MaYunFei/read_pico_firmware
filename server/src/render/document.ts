/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：任务看板 JSON 的解析与内部文档模型。只做结构与字段校验，不排版、不绘图、不联网。
 *
 * English: Parses the task-board JSON into the internal document model. Structure and field
 * checks only; no layout, no drawing, no networking.
 *
 * 冻结：字段名与默认值照 companion/ReadPicoKit/Sources/ReadPicoKit/DashboardDocument.swift；
 * 不校验业务语义（done 与 due 的互斥、日期格式等）。
 * Frozen: Key names and defaults follow DashboardDocument.swift; business semantics
 * (done versus due, date formats and the like) are not validated here.
 */

/// 看板字号档位，字符串与 JSON 一致。/ Dashboard type scale, spelled as in JSON.
export type DashboardFontSize = "small" | "standard" | "large" | "xlarge";

/// 清单或卡片的一条。/ One checklist row or card.
export interface DashboardItem {
  /// 主文字 / primary text.
  text: string;
  /// 次要说明，可选；清单里显示在右侧。/ Optional detail; shown on the right in lists.
  detail?: string;
  /// 状态标签，可选；卡片里显示在右上角。/ Optional status tag; shown at a card's top right.
  status?: string;
  /// 清单是否已勾选，缺省视为未勾选。/ Whether a row is done; absent means not done.
  done?: boolean;
  /// 到期日（ISO 日期或时间戳），可选。/ Optional due date as an ISO date or timestamp.
  due?: string;
}

/// 设备端时钟的矩形（横版逻辑坐标）。/ The device-clock rectangle in landscape logical coordinates.
export interface DashboardClockRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/// 设备端时钟：配套端留白，设备自己画时间与日期。/ Device-side clock: the client leaves it blank.
export interface DashboardDeviceClock {
  /// 设备绘制的矩形 / the rectangle the device paints.
  rect: DashboardClockRect;
  /// `HH:MM` 的像素高 / pixel height of `HH:MM`.
  timePx: number;
  /// 日期行的像素高 / pixel height of the date line.
  datePx: number;
  /// 时间行底部与日期行之间的间距 / gap between the time line's bottom and the date line.
  dateGap: number;
  /// 可选：板载字体名（不含扩展名）。/ Optional on-board font name without its suffix.
  font?: string;
}

/// 一个区块；三种类型共用 `heading`。/ One block; all three kinds share `heading`.
export type DashboardBlock =
  | { type: "text"; heading?: string; body: string }
  | { type: "list"; heading?: string; items: DashboardItem[] }
  | { type: "cards"; heading?: string; items: DashboardItem[] };

/// 看板文档 / a dashboard document.
export interface DashboardDocument {
  /// 标题，显示在最上方 / title shown at the top.
  title: string;
  /// 副标题，可选 / optional subtitle.
  subtitle?: string;
  /// 更新时间标签，可选 / optional updated label.
  updated?: string;
  /// 页脚文字，可选 / optional footer text.
  footer?: string;
  /// 字号档位，缺省 `standard` / type scale, `standard` when absent.
  fontSize: DashboardFontSize;
  /// 区块顺序 / blocks in display order.
  blocks: DashboardBlock[];
  /// 设备端时钟，可选 / optional device-side clock.
  deviceClock?: DashboardDeviceClock;
}

/// 看板 JSON 不合法；`code` 指出哪一层出的问题。/ Invalid dashboard JSON; `code` names the layer.
export class DashboardError extends Error {
  constructor(public code: string, message: string) {
    super(message);
    this.name = "DashboardError";
  }
}

/* ---- 解析 / Parsing ---- */

// 三种区块类型；不在这里的类型一律报错，不静默降级成 text。
// The three block kinds; anything else is an error rather than a silent fallback to text.
const BLOCK_TYPES = ["text", "list", "cards"] as const;

// 四档字号，顺序与 Swift 的 DashboardFontSize 一致。
// The four type scales, in the same order as the Swift DashboardFontSize.
const FONT_SIZES: readonly DashboardFontSize[] = ["small", "standard", "large", "xlarge"];

// 缺省字号 / the default type scale.
const DEFAULT_FONT_SIZE: DashboardFontSize = "standard";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// 只接受字符串；其它类型当作没给，字段本身不报错。
// Only strings are accepted; other types count as absent and never raise on their own.
function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

// 可选字段：有值才写进对象，避免出现值为 undefined 的键。
// Optional fields: only present keys are written, so no key holds undefined.
function withOptional<T extends object, K extends string>(base: T, key: K, value: string | undefined): T {
  return value === undefined ? base : { ...base, [key]: value };
}

function parseFontSize(raw: unknown): DashboardFontSize {
  if (raw === undefined) return DEFAULT_FONT_SIZE;
  if (typeof raw === "string" && (FONT_SIZES as readonly string[]).includes(raw)) {
    return raw as DashboardFontSize;
  }
  throw new DashboardError("font_size", `font_size must be one of ${FONT_SIZES.join("|")}`);
}

function parseItem(raw: unknown, path: string): DashboardItem {
  if (!isRecord(raw)) {
    throw new DashboardError("block.item", `${path} must be an object`);
  }
  // 文字缺省成空串：条目结构对就照收，不因一个字段挡住整页。
  // Missing text becomes an empty string: a well-formed row is kept rather than failing the page.
  const item: DashboardItem = { text: optionalString(raw.text) ?? "" };
  const detail = optionalString(raw.detail);
  const status = optionalString(raw.status);
  const due = optionalString(raw.due);
  const done = typeof raw.done === "boolean" ? raw.done : undefined;
  if (detail !== undefined) item.detail = detail;
  if (status !== undefined) item.status = status;
  if (due !== undefined) item.due = due;
  if (done !== undefined) item.done = done;
  return item;
}

function parseItems(raw: unknown, path: string): DashboardItem[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new DashboardError("block.items", `${path}.items must be an array`);
  }
  return raw.map((entry, index) => parseItem(entry, `${path}.items[${index}]`));
}

function parseBlock(raw: unknown, index: number): DashboardBlock {
  const path = `blocks[${index}]`;
  if (!isRecord(raw)) {
    throw new DashboardError("block.type", `${path} must be an object with a known type`);
  }
  const type = raw.type;
  if (typeof type !== "string" || !(BLOCK_TYPES as readonly string[]).includes(type)) {
    throw new DashboardError("block.type", `${path}.type must be one of ${BLOCK_TYPES.join("|")}`);
  }
  const heading = optionalString(raw.heading);
  if (type === "text") {
    const body = optionalString(raw.body) ?? "";
    return withOptional({ type: "text" as const, body }, "heading", heading);
  }
  const items = parseItems(raw.items, path);
  return withOptional({ type: type as "list" | "cards", items }, "heading", heading);
}

function parseBlocks(raw: unknown): DashboardBlock[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new DashboardError("blocks", "blocks must be an array");
  }
  return raw.map((entry, index) => parseBlock(entry, index));
}

function parseDeviceClock(raw: unknown): DashboardDeviceClock | undefined {
  // 缺省或字段不合法都当作没有设备时钟：旧 JSON 照旧整页推送。
  // Absent or malformed means no device clock, so an older JSON keeps the full-page path.
  if (!isRecord(raw)) return undefined;
  const rect = raw.rect;
  if (!Array.isArray(rect) || rect.length !== 4 || !rect.every((n) => typeof n === "number")) {
    return undefined;
  }
  const numeric: Array<number | undefined> = [
    raw.time_px as number | undefined,
    raw.date_px as number | undefined,
    raw.date_gap as number | undefined,
  ].map((n) => (typeof n === "number" ? n : undefined));
  const [timePx, datePx, dateGap] = numeric;
  if (timePx === undefined || datePx === undefined || dateGap === undefined) return undefined;
  const font = optionalString(raw.font);
  const clock: DashboardDeviceClock = {
    rect: { x: rect[0] as number, y: rect[1] as number, width: rect[2] as number, height: rect[3] as number },
    timePx,
    datePx,
    dateGap,
  };
  return withOptional(clock, "font", font);
}

/// 解析任意 JSON（对象）。未知字段忽略；缺 title 或 blocks 类型错 → 抛 DashboardError。
/// Parse any decoded JSON object. Unknown keys are ignored; a missing title or a malformed
/// blocks array raises DashboardError.
export function parseDashboard(input: unknown): DashboardDocument {
  if (!isRecord(input)) {
    throw new DashboardError("document", "dashboard JSON must be an object");
  }
  if (typeof input.title !== "string") {
    throw new DashboardError("title", "title must be a string");
  }
  // 字段名是 JSON 的 snake_case，模型里是 camelCase。
  // JSON keys stay snake_case; the model uses camelCase.
  const document: DashboardDocument = {
    title: input.title,
    fontSize: parseFontSize(input.font_size),
    blocks: parseBlocks(input.blocks),
  };
  const subtitle = optionalString(input.subtitle);
  const updated = optionalString(input.updated);
  const footer = optionalString(input.footer);
  if (subtitle !== undefined) document.subtitle = subtitle;
  if (updated !== undefined) document.updated = updated;
  if (footer !== undefined) document.footer = footer;
  const clock = parseDeviceClock(input.device_clock);
  if (clock !== undefined) document.deviceClock = clock;
  return document;
}
