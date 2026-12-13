/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：看板天气取数。Open-Meteo 单次请求取当前温度、WMO 码与当日区间，WMO 码映射成中文短句
 * 与图形名；缓存保留上次成功的读数。只产出数据，不画图、不接线、不写文档。
 *
 * English: Dashboard weather data. One Open-Meteo request yields the current temperature, the WMO
 * code and the daily range; the WMO code maps to Chinese text and an art name. The cache keeps the
 * last good reading. It only produces data: no painting, no wiring, no document writing.
 *
 * 接口演进：`WeatherNow.symbol` 原来是 BMP 字形（U+2600 等），现在是固定的内部图形名，由渲染层
 * 按名字画矢量图。容器里没有这些字形的字体，字形已不再是可依赖的契约。
 * Interface evolution: `WeatherNow.symbol` used to be a BMP glyph (U+2600 and friends). It is now a
 * stable internal art name that the renderer turns into vector art; the container ships no font for
 * those glyphs, so a glyph is no longer a contract anyone can rely on.
 *
 * 冻结：只发一次 GET、只解析一个响应；时区固定东八区，不读环境变量；
 * 测试必须注入 fetchImpl，不得真联网。
 * Frozen: Exactly one GET and one parsed response; the timezone is fixed to UTC+8 and no
 * environment variable is read; tests must inject fetchImpl and never touch the network.
 */

/* ---- 城市与快照 / City and snapshot ---- */

/// 取数城市：显示名加坐标。默认保定·徐水。
/// A fetch city: display name plus coordinates. The default is 保定·徐水.
export interface WeatherCity {
  /// 显示名，出现在看板左栏的最底行。/ Shown on the board's bottom-left line.
  name: string;
  latitude: number;
  longitude: number;
}

/// 默认城市：保定·徐水，与 Swift 实现同坐标。
/// Default city: 保定·徐水, same coordinates as the Swift implementation.
export const DEFAULT_CITY: WeatherCity = { name: "保定·徐水", latitude: 39.02, longitude: 115.66 };

/// 天气图形名；渲染层按它画矢量图形，不依赖字体字形。
/// The weather glyph family name; the renderer draws vector art from it, never a font glyph.
export type WeatherSymbol =
  | "clear"
  | "partlyCloudy"
  | "cloudy"
  | "fog"
  | "rain"
  | "snow"
  | "thunder";
/// 全部图形名，顺序稳定：晴、晴间多云、阴、雾、雨、雪、雷。
/// Every art name in a stable order: clear, partly cloudy, cloudy, fog, rain, snow, thunder.
export const SYMBOLS: readonly WeatherSymbol[] = [
  "clear",
  "partlyCloudy",
  "cloudy",
  "fog",
  "rain",
  "snow",
  "thunder",
];
/// 一份已解析的读数；四端俱在，缺一个就是失败。
/// One parsed reading; all four values are present, since a missing one is a failure.
export interface WeatherNow {
  /// 来自 `WeatherCity.name`。/ Comes from `WeatherCity.name`.
  place: string;
  /// 整数 °C，四舍五入。/ Whole °C, rounded.
  temperature: number;
  /// 当日最高，整数。/ Daily high, whole °C.
  high: number;
  /// 当日最低，整数。/ Daily low, whole °C.
  low: number;
  /// 中文短句，如「晴」/「小雨」。/ Chinese text such as 晴 or 小雨.
  code: string;
  /// 图形名，如「rain」。/ The art name, such as rain.
  symbol: WeatherSymbol;
  /// 取数时刻（ms）。/ When the reading was taken, in ms.
  fetchedAt: number;
}

/// 注入用；默认用全局 fetch。/ For injection; global fetch by default.
export type FetchLike = (url: string) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

/// 取数失败：HTTP 不 ok、响应读不出、字段缺失或不是数字。
/// A failed fetch: HTTP not ok, unreadable response, or a missing or non-numeric field.
export class WeatherError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WeatherError";
  }
}

/* ---- 请求地址 / Request URL ---- */

// 端点与时区固定，与 Swift 的 `WeatherService.endpoint` 一致。
// The endpoint and timezone are fixed, matching the Swift `WeatherService.endpoint`.
const ENDPOINT = "https://api.open-meteo.com/v1/forecast";
const TIMEZONE = "Asia%2FShanghai";

// 坐标按四位小数拼，与 Swift 的 `%.4f` 同形。
// Coordinates are formatted to four decimals, the same shape as Swift's `%.4f`.
function weatherUrl(city: WeatherCity): string {
  const params = [
    `latitude=${city.latitude.toFixed(4)}`,
    `longitude=${city.longitude.toFixed(4)}`,
    "current=temperature_2m,weather_code",
    "daily=temperature_2m_max,temperature_2m_min",
    `timezone=${TIMEZONE}`,
    "forecast_days=1",
  ];
  return `${ENDPOINT}?${params.join("&")}`;
}

/* ---- WMO 码映射 / WMO code mapping ---- */

// 图形名与 Swift 的 `WeatherSymbol` 一一对应，但只是名字：渲染层照名字画矢量图形，不经字体。
// The art names mirror Swift's `WeatherSymbol`, but they are only names: the renderer draws vector
// art from them and never goes through a font.

// 表外的码给中性值，不抛错，看板照常画；图形名只有七个，所以中性值取阴天。
// A code outside the table yields a neutral value instead of raising, so the board still draws; the
// name union holds seven entries, so the neutral value is the cloudy one.
const UNKNOWN_SUMMARY: { text: string; symbol: WeatherSymbol } = { text: "未知", symbol: "cloudy" };

// 映射表照 `DashboardWeather.swift` 的 `summary(for:)` 与 `symbol(forCode:)` 合并。
// The table merges `summary(for:)` and `symbol(forCode:)` from `DashboardWeather.swift`.
const WMO: ReadonlyMap<number, { text: string; symbol: WeatherSymbol }> = new Map([
  [0, { text: "晴", symbol: "clear" }],
  [1, { text: "晴间多云", symbol: "partlyCloudy" }],
  [2, { text: "多云", symbol: "partlyCloudy" }],
  [3, { text: "阴", symbol: "cloudy" }],
  [45, { text: "雾", symbol: "fog" }],
  [48, { text: "雾", symbol: "fog" }],
  [51, { text: "毛毛雨", symbol: "rain" }],
  [53, { text: "毛毛雨", symbol: "rain" }],
  [55, { text: "毛毛雨", symbol: "rain" }],
  [56, { text: "冻雨", symbol: "rain" }],
  [57, { text: "冻雨", symbol: "rain" }],
  [61, { text: "小雨", symbol: "rain" }],
  [63, { text: "中雨", symbol: "rain" }],
  [65, { text: "大雨", symbol: "rain" }],
  [66, { text: "冻雨", symbol: "rain" }],
  [67, { text: "冻雨", symbol: "rain" }],
  [71, { text: "小雪", symbol: "snow" }],
  [73, { text: "中雪", symbol: "snow" }],
  [75, { text: "大雪", symbol: "snow" }],
  [77, { text: "米雪", symbol: "snow" }],
  [80, { text: "阵雨", symbol: "rain" }],
  [81, { text: "阵雨", symbol: "rain" }],
  [82, { text: "暴雨", symbol: "rain" }],
  [85, { text: "阵雪", symbol: "snow" }],
  [86, { text: "阵雪", symbol: "snow" }],
  [95, { text: "雷阵雨", symbol: "thunder" }],
  [96, { text: "雷暴冰雹", symbol: "thunder" }],
  [99, { text: "雷暴冰雹", symbol: "thunder" }],
]);

/// WMO 码 → 中文 + 图形名；表外的码给中性值，不抛错。
/// WMO code to Chinese text plus art name; a code outside the table yields a neutral value.
export function wmoSummary(code: number): { text: string; symbol: WeatherSymbol } {
  const entry = WMO.get(Math.round(code));
  return entry === undefined ? { ...UNKNOWN_SUMMARY } : { ...entry };
}

/* ---- 解析 / Decoding ---- */

// 把一个字段读成对象；缺失、数组、null 都算失败。
// Read one field as an object; missing, array and null all count as failure.
function asRecord(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new WeatherError(`${path} 缺失或不是对象 / missing or not an object`);
  }
  return value as Record<string, unknown>;
}

// 把一个字段读成有限数字；不做默认值，缺了就是失败。
// Read one field as a finite number; no default is applied, so a missing one is a failure.
function requireNumber(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new WeatherError(`${path} 不是数字 / is not a finite number: ${String(JSON.stringify(value))}`);
  }
  return value;
}

// 读数组首元素成数字；`daily` 的两端都只取第一项（`forecast_days=1`）。
// Read the first array element as a number; both daily ends take only the first item.
function firstNumber(value: unknown, path: string): number {
  if (!Array.isArray(value) || value.length === 0) {
    throw new WeatherError(`${path} 缺失或不是非空数组 / missing or not a non-empty array`);
  }
  return requireNumber(value[0], `${path}[0]`);
}

/* ---- 单次取数 / One fetch ---- */

/// 单次取数，失败抛 WeatherError。/ One fetch; raises WeatherError on failure.
export async function fetchWeather(
  city: WeatherCity,
  fetchImpl?: FetchLike,
  now: () => number = Date.now,
): Promise<WeatherNow> {
  // 默认走全局 fetch；延迟到调用时取，测试注入永远优先。
  // The default is the global fetch, resolved at call time so an injected one always wins.
  const impl: FetchLike = fetchImpl ?? ((url) => globalThis.fetch(url));

  let response: Awaited<ReturnType<FetchLike>>;
  try {
    response = await impl(weatherUrl(city));
  } catch (cause) {
    throw new WeatherError(`请求失败 / request failed: ${String(cause)}`);
  }

  if (!response.ok) {
    throw new WeatherError(`HTTP ${response.status} / 取数被拒`);
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch (cause) {
    throw new WeatherError(`响应不是 JSON / response is not JSON: ${String(cause)}`);
  }

  const root = asRecord(payload, "响应体 / response body");
  const current = asRecord(root.current, "current");
  const daily = asRecord(root.daily, "daily");

  const temperature = Math.round(requireNumber(current.temperature_2m, "current.temperature_2m"));
  const high = Math.round(firstNumber(daily.temperature_2m_max, "daily.temperature_2m_max"));
  const low = Math.round(firstNumber(daily.temperature_2m_min, "daily.temperature_2m_min"));
  const summary = wmoSummary(requireNumber(current.weather_code, "current.weather_code"));

  return {
    place: city.name,
    temperature,
    high,
    low,
    code: summary.text,
    symbol: summary.symbol,
    fetchedAt: now(),
  };
}

/* ---- 缓存 / Cache ---- */

/// 带「上次成功值」的缓存；`get()` 永不上抛。
/// Cache that keeps the last good reading; `get()` never raises.
export function makeWeatherCache(opts: {
  /// 有效期，默认一小时；`<= 0` 视为每次都请求。/ Lifetime, one hour by default; `<= 0` fetches every time.
  ttlMs?: number;
  fetchImpl?: FetchLike;
  now?: () => number;
} = {}): {
  /// 永不上抛：失败且没有旧值返回 null。/ Never raises: null when nothing has succeeded yet.
  get(city: WeatherCity): Promise<WeatherNow | null>;
  /// 不改状态地看一眼。/ Look without touching the cache.
  peek(): WeatherNow | null;
} {
  const ttlMs = opts.ttlMs ?? 3_600_000;
  const fetchImpl = opts.fetchImpl;
  const now = opts.now ?? Date.now;

  // 只存最近一次成功；失败从不写这里，所以后来的失败清不掉先前的成功值。
  // Only the latest success is kept; failures never write here, so a later failure cannot
  // clear an earlier success.
  let last: WeatherNow | null = null;

  async function get(city: WeatherCity): Promise<WeatherNow | null> {
    if (last !== null && ttlMs > 0 && now() - last.fetchedAt < ttlMs) return last;
    try {
      last = await fetchWeather(city, fetchImpl, now);
      return last;
    } catch {
      // 过期后失败保留旧值；从没有成功过则返回 null。
      // A failure after expiry keeps the old value; with no success yet it returns null.
      return last;
    }
  }

  function peek(): WeatherNow | null {
    return last;
  }

  return { get, peek };
}
