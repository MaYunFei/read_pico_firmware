/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：推送服务的持久配置：一个 JSON 文件，读时校验、写时原子替换。只管 device / push /
 * dashboard / clock 四段；不联网、不读环境变量、不读时钟。
 *
 * English: The push service's persisted config: one JSON file, validated on read and replaced
 * atomically on write. It owns the device / push / dashboard / clock sections only; no network,
 * no environment, no clock.
 *
 * 冻结：dashboard 段沿用 dashboard.json 的键名（snake_case），与 parseDashboard 的输入同形，
 * 所以存盘时要把模型里的 fontSize / deviceClock 转回 font_size / device_clock。
 * Frozen: The dashboard section keeps dashboard.json's key names (snake_case) so it matches
 * parseDashboard's input; saving maps fontSize / deviceClock back to font_size / device_clock.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import type {
  DashboardBlock,
  DashboardDeviceClock,
  DashboardDocument,
  DashboardItem,
} from "../render/document.js";
import { DashboardError, parseDashboard } from "../render/document.js";
import type { Quote } from "../render/quotes.js";
import { DEFAULT_CITY, type WeatherCity } from "../weather.js";

/// 配置里缺省不写的设备端口。/ The device port written when the config leaves it out.
const DEFAULT_PORT = 80;
/// 两拍之间最短 60 s，与设备插电时的整屏限频一致。/ At least 60 s between ticks, matching the device's plugged-in screen limit.
const MIN_INTERVAL_MS = 60000;
/// 缺省 5 分钟一拍。/ One tick every 5 minutes by default.
const DEFAULT_INTERVAL_MS = 300000;
/// 缺省设备地址：本机。/ Default device address: this host.
const DEFAULT_HOST = "127.0.0.1";
/// 缺省看板标题，同时也是对外产品名。/ The default dashboard title, which is also the product name.
const DEFAULT_TITLE = "小纸 Pico";

/// 一份完整配置：设备地址、推送节奏、看板文档本体。
/// One whole config: device address, push cadence and the dashboard document itself.
export interface AppConfig {
  /// 设备地址与端口。/ Device address and port.
  device: { host: string; port: number };
  /// 推送节奏、持久化开关与内容源。/ Push cadence, the persist switch and what to push.
  push: {
    /// 两拍之间的间隔毫秒。/ Milliseconds between ticks.
    intervalMs: number;
    /// 是否要求掉电保留。/ Whether a flash write is wanted.
    persist: boolean;
    /// 内容源：看板、照片或横版时钟看板。/ What to push: the dashboard, a photo or the clock board.
    source: "dashboard" | "image" | "clock";
    /// `source` 为 image 时要读的文件名，相对 `data/images/`；否则 null。
    /// The file to read when `source` is image, relative to `data/images/`; null otherwise.
    image: string | null;
  };
  /// 看板文档，直接用渲染层的模型。/ The dashboard document, straight from the render model.
  dashboard: DashboardDocument;
  /// 横版时钟看板的设置。/ Landscape clock board settings.
  clock: {
    /// 取天气的城市。/ The city weather is fetched for.
    city: WeatherCity;
    /// 固定名言；null 表示按日轮换内置池。/ A fixed quote; null rotates the built-in pool.
    quote: Quote | null;
    /// 设备画时钟时该用的卡上字体名（不含 .ttf）；null 表示不发字体段，设备用当前阅读字体。
    /// The card font name (without .ttf) the device paints the clock with; null sends no font segment
    /// and the device uses its current reading font.
    deviceFont: string | null;
  };
}

/// 配置不合法；`code` 指出哪一段出的问题（`device.host`、`push.intervalMs`、`title` …）。
/// Invalid config; `code` names the failing section (`device.host`, `push.intervalMs`, `title`, …).
export class ConfigError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
    this.name = "ConfigError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// 错误对象转成一行短文本，放进 ConfigError 的 message。
// Turns an error into one short line for a ConfigError message.
function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// 只有 ENOENT 才算「还没配过」；权限、目录之类的错误照样往上抛。
// Only ENOENT means "never configured"; permission and directory errors go up.
function isNotFound(error: unknown): boolean {
  return isRecord(error) && error.code === "ENOENT";
}

/* ---- 缺省与校验 / Defaults and validation ---- */

/// 缺省内容源：看板。/ The default source: the dashboard.
const DEFAULT_PUSH_SOURCE = "dashboard";

/// 缺省配置：device 127.0.0.1:80、intervalMs 300000（5 分钟）、persist false、
/// source dashboard、image null、dashboard 用 `{ title: "小纸 Pico", blocks: [] }`、
/// clock 用保定·徐水与按日轮换的名言。
export function defaultConfig(): AppConfig {
  return {
    device: { host: DEFAULT_HOST, port: DEFAULT_PORT },
    push: { intervalMs: DEFAULT_INTERVAL_MS, persist: false, source: DEFAULT_PUSH_SOURCE, image: null },
    dashboard: parseDashboard({ title: DEFAULT_TITLE, blocks: [] }),
    clock: { city: DEFAULT_CITY, quote: null, deviceFont: null },
  };
}

// device 段：host 必填非空，port 缺省 80。
// The device section: host is required and non-empty, port defaults to 80.
function parseDevice(raw: unknown): AppConfig["device"] {
  if (!isRecord(raw)) throw new ConfigError("device", "device must be an object");
  const host = raw.host;
  if (typeof host !== "string" || host.trim() === "") {
    throw new ConfigError("device.host", "device.host must be a non-empty string");
  }
  const port = raw.port === undefined ? DEFAULT_PORT : raw.port;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError("device.port", "device.port must be an integer in 1..65535");
  }
  return { host, port };
}

// push 段：intervalMs 不足 60 s 或不是整数就报错，persist 缺省 false，
// source 缺省 dashboard，image 缺省 null；source 为 image 时 image 必须是非空字符串。
// The push section: a non-integer or sub-60 s intervalMs is an error, persist defaults to false,
// source to dashboard and image to null; with source image the image must be a non-empty string.
function parsePush(raw: unknown): AppConfig["push"] {
  if (raw === undefined) {
    return {
      intervalMs: DEFAULT_INTERVAL_MS,
      persist: false,
      source: DEFAULT_PUSH_SOURCE,
      image: null,
    };
  }
  if (!isRecord(raw)) throw new ConfigError("push", "push must be an object");
  const intervalMs = raw.intervalMs === undefined ? DEFAULT_INTERVAL_MS : raw.intervalMs;
  if (typeof intervalMs !== "number" || !Number.isInteger(intervalMs) || intervalMs < MIN_INTERVAL_MS) {
    throw new ConfigError("push.intervalMs", `push.intervalMs must be an integer >= ${MIN_INTERVAL_MS}`);
  }
  const persist = raw.persist === undefined ? false : raw.persist;
  if (typeof persist !== "boolean") {
    throw new ConfigError("push.persist", "push.persist must be a boolean");
  }
  const source = raw.source === undefined ? DEFAULT_PUSH_SOURCE : raw.source;
  if (source !== "dashboard" && source !== "image" && source !== "clock") {
    throw new ConfigError("push.source", 'push.source must be "dashboard", "image" or "clock"');
  }
  const image = raw.image === undefined ? null : raw.image;
  if (image !== null && typeof image !== "string") {
    throw new ConfigError("push.image", "push.image must be a string or null");
  }
  if (source === "image" && (image === null || image.trim() === "")) {
    throw new ConfigError("push.image", "push.image must name a file when push.source is image");
  }
  return { intervalMs, persist, source, image };
}

// clock 段：city 缺省保定·徐水，quote 缺省 null，deviceFont 缺省 null；
// 给了就必须是形状正确的对象。
// The clock section: city defaults to 保定·徐水, quote and deviceFont to null; when given they
// must be well-shaped objects.
function parseClock(raw: unknown): AppConfig["clock"] {
  if (raw === undefined) return { city: DEFAULT_CITY, quote: null, deviceFont: null };
  if (!isRecord(raw)) throw new ConfigError("clock", "clock must be an object");
  return {
    city: parseClockCity(raw.city),
    quote: parseClockQuote(raw.quote),
    deviceFont: parseClockDeviceFont(raw.deviceFont),
  };
}
// deviceFont 缺省 null；给了就要求是 trim 后非空的卡上字体名，不含分段用的半角逗号，
// 最长 31 个字符（设备的 READ_PICO_CANVAS_FONT_MAX 是 32，含结尾的 0）。
// deviceFont defaults to null; when given it must be a non-empty after trim on-card font name
// without the comma that splits segments, at most 31 characters (the device's
// READ_PICO_CANVAS_FONT_MAX is 32 including the trailing NUL).
function parseClockDeviceFont(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new ConfigError("clock.deviceFont", "clock.deviceFont must be a non-empty string");
  }
  const name = raw.trim();
  if (name.includes(",")) {
    throw new ConfigError("clock.deviceFont", "clock.deviceFont must not contain a comma");
  }
  if (name.length > 31) {
    throw new ConfigError("clock.deviceFont", "clock.deviceFont must be at most 31 characters");
  }
  return name;
}
// city 缺省 DEFAULT_CITY；给了就要求名字非空、经纬度落在合法区间且都是有限数字。
// City defaults to DEFAULT_CITY; when given, the name must be non-empty and both coordinates
// finite and inside their ranges.
function parseClockCity(raw: unknown): WeatherCity {
  if (raw === undefined) return DEFAULT_CITY;
  if (!isRecord(raw)) throw new ConfigError("clock.city", "clock.city must be an object");
  const name = raw.name;
  if (typeof name !== "string" || name.trim() === "") {
    throw new ConfigError("clock.city", "clock.city.name must be a non-empty string");
  }
  const latitude = raw.latitude;
  if (typeof latitude !== "number" || !Number.isFinite(latitude) || latitude < -90 || latitude > 90) {
    throw new ConfigError("clock.city", "clock.city.latitude must be a number in -90..90");
  }
  const longitude = raw.longitude;
  if (typeof longitude !== "number" || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    throw new ConfigError("clock.city", "clock.city.longitude must be a number in -180..180");
  }
  return { name, latitude, longitude };
}
// quote 缺省 null；给了就要求正文非空，作者若有必须是字符串。
// The quote defaults to null; when given its text must be non-empty and an author, if present,
// must be a string.
function parseClockQuote(raw: unknown): Quote | null {
  if (raw === undefined || raw === null) return null;
  if (!isRecord(raw)) throw new ConfigError("clock.quote", "clock.quote must be an object or null");
  const text = raw.text;
  if (typeof text !== "string" || text.trim() === "") {
    throw new ConfigError("clock.quote", "clock.quote.text must be a non-empty string");
  }
  const author = raw.author;
  if (author !== undefined && typeof author !== "string") {
    throw new ConfigError("clock.quote", "clock.quote.author must be a string");
  }
  return author === undefined ? { text } : { text, author };
}
// dashboard 段交给渲染层解析；调用方只需要认 ConfigError 一种错误。
// The dashboard section is handed to the render layer; callers only handle ConfigError.
function parseDashboardSection(raw: unknown): DashboardDocument {
  try {
    return parseDashboard(raw);
  } catch (error) {
    if (error instanceof DashboardError) {
      throw new ConfigError(error.code, `dashboard: ${error.message}`);
    }
    throw error;
  }
}

/// 校验单个未知对象，供 loadConfig 与将来的 HTTP PUT 复用。
export function parseConfig(input: unknown): AppConfig {
  if (!isRecord(input)) throw new ConfigError("config", "config must be a JSON object");
  return {
    device: parseDevice(input.device),
    push: parsePush(input.push),
    dashboard: parseDashboardSection(input.dashboard),
    clock: parseClock(input.clock),
  };
}

/* ---- 读写 / Reading and writing ---- */

/// 读文件并校验；文件不存在 → 返回 defaultConfig()。JSON 坏 / intervalMs < 60000 / device.host 空 → ConfigError。
export async function loadConfig(path: string): Promise<AppConfig> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (isNotFound(error)) return defaultConfig();
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch (error) {
    throw new ConfigError("json", `${path} is not valid JSON: ${describe(error)}`);
  }
  return parseConfig(raw);
}

/// 原子写：写到 `<path>.tmp` 再 rename；父目录不存在就建。
export async function saveConfig(path: string, config: AppConfig): Promise<void> {
  const text = `${JSON.stringify(toJson(config), null, 2)}\n`;
  const temp = `${path}.tmp`;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(temp, text, "utf8");
  await rename(temp, path);
}

/* ---- 模型回写 JSON / Model back to JSON ---- */

// 模型 → dashboard.json 的键名。与 parseDashboard 对称：两边改一个就必须改另一个。
// Model to dashboard.json key names, the mirror of parseDashboard; both change together.
function dashboardToJson(doc: DashboardDocument): Record<string, unknown> {
  return {
    title: doc.title,
    font_size: doc.fontSize,
    blocks: doc.blocks.map(blockToJson),
    subtitle: doc.subtitle,
    updated: doc.updated,
    footer: doc.footer,
    device_clock: doc.deviceClock === undefined ? undefined : clockToJson(doc.deviceClock),
  };
}

// 未定义的可选字段由 JSON.stringify 直接丢掉，这里不做取舍。
// JSON.stringify drops undefined optional fields, so no pick-and-choose happens here.
function blockToJson(block: DashboardBlock): Record<string, unknown> {
  return block.type === "text"
    ? { type: block.type, heading: block.heading, body: block.body }
    : { type: block.type, heading: block.heading, items: block.items.map(itemToJson) };
}

function itemToJson(item: DashboardItem): Record<string, unknown> {
  return { text: item.text, detail: item.detail, status: item.status, done: item.done, due: item.due };
}

// clock 段回写键名与 parseClock 对称：city 的三个字段都写，quote 原样写；
// deviceFont 为 null 时写 undefined，让 JSON.stringify 直接省掉这个键，老文件形状不变。
// The clock section mirrors parseClock: city writes all three fields and quote goes out as is;
// a null deviceFont goes out as undefined so JSON.stringify drops the key and old files keep
// their shape.
function clockSectionToJson(clock: AppConfig["clock"]): Record<string, unknown> {
  return {
    city: { name: clock.city.name, latitude: clock.city.latitude, longitude: clock.city.longitude },
    quote: clock.quote === null ? null : { text: clock.quote.text, author: clock.quote.author },
    deviceFont: clock.deviceFont === null ? undefined : clock.deviceFont,
  };
}
function clockToJson(clock: DashboardDeviceClock): Record<string, unknown> {
  return {
    rect: [clock.rect.x, clock.rect.y, clock.rect.width, clock.rect.height],
    time_px: clock.timePx,
    date_px: clock.datePx,
    date_gap: clock.dateGap,
    font: clock.font,
  };
}

function toJson(config: AppConfig): Record<string, unknown> {
  return {
    device: { host: config.device.host, port: config.device.port },
    push: {
      intervalMs: config.push.intervalMs,
      persist: config.push.persist,
      source: config.push.source,
      image: config.push.image,
    },
    dashboard: dashboardToJson(config.dashboard),
    clock: clockSectionToJson(config.clock),
  };
}
