/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：weather.ts 的宿主测试。取数全部注入 fetchImpl 与时钟，不联网、不依赖真实时间。
 *
 * English: Host tests for weather.ts. Every fetch and clock is injected, so the tests neither
 * touch the network nor depend on the real time.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_CITY,
  SYMBOLS,
  WeatherError,
  fetchWeather,
  makeWeatherCache,
  wmoSummary,
  type FetchLike,
  type WeatherCity,
} from "../src/weather.js";

// 期望的请求地址：坐标四位小数，时区固定东八区。
// The expected request URL: four-decimal coordinates and a fixed UTC+8 timezone.
const EXPECTED_URL =
  "https://api.open-meteo.com/v1/forecast?latitude=39.0200&longitude=115.6600" +
  "&current=temperature_2m,weather_code&daily=temperature_2m_max,temperature_2m_min" +
  "&timezone=Asia%2FShanghai&forecast_days=1";

// 一份形状与 Open-Meteo 相同的响应体，可按需替换其中一个字段。
// A response body shaped like Open-Meteo's, with any single field overridable.
function payload(over: Record<string, unknown> = {}): unknown {
  return {
    current: { temperature_2m: 12.6, weather_code: 61, ...(over.current as object | undefined) },
    daily: { temperature_2m_max: [18.4], temperature_2m_min: [5.5], ...(over.daily as object | undefined) },
  };
}

// 返回固定响应体的假 fetch；记录每次请求到的地址。
// A stub fetch returning a fixed body; it records every requested URL.
function stub(body: unknown, status = 200): { fetch: FetchLike; urls: string[] } {
  const urls: string[] = [];
  const fetch: FetchLike = async (url) => {
    urls.push(url);
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  return { fetch, urls };
}

// 固定时钟，取数时刻可预期。/ A frozen clock so fetchedAt is predictable.
const fixedNow = () => 1_700_000_000_000;

/* ---- fetchWeather ---- */

test("fetchWeather：解析当前温度、当日区间与符号", async () => {
  const { fetch } = stub(payload());
  const weather = await fetchWeather(DEFAULT_CITY, fetch, fixedNow);
  assert.deepEqual(weather, {
    place: "保定·徐水",
    temperature: 13,
    high: 18,
    low: 6,
    code: "小雨",
    symbol: "rain",
    fetchedAt: 1_700_000_000_000,
  });
});

test("fetchWeather：地址与 Swift 实现同形", async () => {
  const { fetch, urls } = stub(payload());
  await fetchWeather(DEFAULT_CITY, fetch, fixedNow);
  assert.deepEqual(urls, [EXPECTED_URL]);
});

test("fetchWeather：非默认城市按自己的坐标与名字取数", async () => {
  const city: WeatherCity = { name: "北京", latitude: 39.9, longitude: 116.41 };
  const { fetch, urls } = stub(payload());
  const weather = await fetchWeather(city, fetch, fixedNow);
  assert.equal(weather.place, "北京");
  assert.match(urls[0], /latitude=39\.9000&longitude=116\.4100/);
});

test("fetchWeather：ok 为 false 抛 WeatherError", async () => {
  const { fetch } = stub(payload(), 500);
  await assert.rejects(async () => fetchWeather(DEFAULT_CITY, fetch, fixedNow), WeatherError);
});

test("fetchWeather：json() 抛错包成 WeatherError", async () => {
  const broken: FetchLike = async () => ({
    ok: true,
    status: 200,
    json: async () => {
      throw new SyntaxError("Unexpected token <");
    },
  });
  await assert.rejects(async () => fetchWeather(DEFAULT_CITY, broken, fixedNow), WeatherError);
});

test("fetchWeather：fetch 自身抛错包成 WeatherError", async () => {
  const offline: FetchLike = async () => {
    throw new Error("getaddrinfo ENOTFOUND");
  };
  await assert.rejects(async () => fetchWeather(DEFAULT_CITY, offline, fixedNow), WeatherError);
});

test("fetchWeather：缺字段抛 WeatherError", async () => {
  const cases: unknown[] = [
    {},
    { current: { temperature_2m: 12.6 } },
    { current: { temperature_2m: 12.6, weather_code: 61 }, daily: {} },
    { current: { temperature_2m: 12.6, weather_code: 61 }, daily: { temperature_2m_max: [] } },
    { current: { temperature_2m: 12.6, weather_code: 61 }, daily: { temperature_2m_max: [18], temperature_2m_min: [] } },
  ];
  for (const body of cases) {
    const { fetch } = stub(body);
    await assert.rejects(async () => fetchWeather(DEFAULT_CITY, fetch, fixedNow), WeatherError);
  }
});

test("fetchWeather：字段不是数字抛 WeatherError", async () => {
  const cases: unknown[] = [
    payload({ current: { temperature_2m: "12.6" } }),
    payload({ current: { weather_code: null } }),
    payload({ daily: { temperature_2m_max: ["18"] } }),
    payload({ daily: { temperature_2m_min: [null] } }),
  ];
  for (const body of cases) {
    const { fetch } = stub(body);
    await assert.rejects(async () => fetchWeather(DEFAULT_CITY, fetch, fixedNow), WeatherError);
  }
});

/* ---- wmoSummary ---- */

test("wmoSummary：映射表抽样", () => {
  assert.deepEqual(wmoSummary(0), { text: "晴", symbol: "clear" });
  assert.deepEqual(wmoSummary(1), { text: "晴间多云", symbol: "partlyCloudy" });
  assert.deepEqual(wmoSummary(3), { text: "阴", symbol: "cloudy" });
  assert.deepEqual(wmoSummary(45), { text: "雾", symbol: "fog" });
  assert.deepEqual(wmoSummary(61), { text: "小雨", symbol: "rain" });
  assert.deepEqual(wmoSummary(77), { text: "米雪", symbol: "snow" });
  assert.deepEqual(wmoSummary(95), { text: "雷阵雨", symbol: "thunder" });
  assert.deepEqual(wmoSummary(99), { text: "雷暴冰雹", symbol: "thunder" });
});

test("SYMBOLS：七个图形名，顺序稳定且无重复", () => {
  assert.equal(SYMBOLS.length, 7);
  assert.equal(new Set(SYMBOLS).size, 7);
});

test("wmoSummary：每个图形名都落在 SYMBOLS 里", () => {
  const known = new Set(SYMBOLS);
  for (let code = 0; code <= 99; code += 1) {
    const symbol = wmoSummary(code).symbol;
    assert.ok(known.has(symbol), `码 ${code} 的图形名「${symbol}」不在 SYMBOLS 里 / not in SYMBOLS`);
  }
});

test("wmoSummary：表外码给中性值，不抛错", () => {
  assert.deepEqual(wmoSummary(7), { text: "未知", symbol: "cloudy" });
  assert.deepEqual(wmoSummary(-1), { text: "未知", symbol: "cloudy" });
  assert.deepEqual(wmoSummary(12.4), { text: "未知", symbol: "cloudy" });
});

/* ---- makeWeatherCache ---- */

// 可控时钟：`advance` 推进毫秒，取数时刻可预期。
// A controllable clock: `advance` moves it forward so fetchedAt stays predictable.
function clock(): { now: () => number; advance: (ms: number) => void } {
  let current = 0;
  return { now: () => current, advance: (ms) => void (current += ms) };
}

test("makeWeatherCache：ttl 内不再请求", async () => {
  const { fetch, urls } = stub(payload());
  const time = clock();
  const cache = makeWeatherCache({ ttlMs: 1000, fetchImpl: fetch, now: time.now });
  const first = await cache.get(DEFAULT_CITY);
  time.advance(999);
  const second = await cache.get(DEFAULT_CITY);
  assert.equal(urls.length, 1);
  assert.equal(second, first);
});

test("makeWeatherCache：过期后成功替换旧值", async () => {
  let temperature = 10;
  const fetch: FetchLike = async () => ({
    ok: true,
    status: 200,
    json: async () => payload({ current: { temperature_2m: temperature } }),
  });
  const time = clock();
  const cache = makeWeatherCache({ ttlMs: 1000, fetchImpl: fetch, now: time.now });
  assert.equal((await cache.get(DEFAULT_CITY))?.temperature, 10);
  temperature = 20;
  time.advance(1000);
  assert.equal((await cache.get(DEFAULT_CITY))?.temperature, 20);
  assert.equal(cache.peek()?.temperature, 20);
});

test("makeWeatherCache：过期后失败保留旧值", async () => {
  let failing = false;
  const fetch: FetchLike = async () => {
    if (failing) throw new Error("offline");
    return { ok: true, status: 200, json: async () => payload() };
  };
  const time = clock();
  const cache = makeWeatherCache({ ttlMs: 1000, fetchImpl: fetch, now: time.now });
  const first = await cache.get(DEFAULT_CITY);
  failing = true;
  time.advance(5000);
  const second = await cache.get(DEFAULT_CITY);
  assert.deepEqual(second, first);
  assert.deepEqual(cache.peek(), first);
});

test("makeWeatherCache：首次失败返回 null，peek 仍为空", async () => {
  const fetch: FetchLike = async () => {
    throw new Error("offline");
  };
  const cache = makeWeatherCache({ ttlMs: 1000, fetchImpl: fetch, now: clock().now });
  assert.equal(await cache.get(DEFAULT_CITY), null);
  assert.equal(cache.peek(), null);
});

test("makeWeatherCache：ttlMs <= 0 视为每次都请求", async () => {
  for (const ttlMs of [0, -1]) {
    const { fetch, urls } = stub(payload());
    const time = clock();
    const cache = makeWeatherCache({ ttlMs, fetchImpl: fetch, now: time.now });
    await cache.get(DEFAULT_CITY);
    await cache.get(DEFAULT_CITY);
    assert.equal(urls.length, 2);
  }
});

test("makeWeatherCache：并发的失败清不掉先前的成功值", async () => {
  let calls = 0;
  const fetch: FetchLike = async () => {
    calls += 1;
    if (calls === 2) throw new Error("offline");
    // 第一个请求慢一点，让第二个（失败的）先落地。
    // The first request settles late so the failing second one lands first.
    await new Promise((resolve) => setTimeout(resolve, 5));
    return { ok: true, status: 200, json: async () => payload() };
  };
  const time = clock();
  const cache = makeWeatherCache({ ttlMs: 0, fetchImpl: fetch, now: time.now });
  const [a, b] = await Promise.all([cache.get(DEFAULT_CITY), cache.get(DEFAULT_CITY)]);
  assert.equal(a?.temperature, 13);
  assert.equal(b, null);
  assert.equal(cache.peek()?.temperature, 13);
  assert.equal((await cache.get(DEFAULT_CITY))?.temperature, 13);
});

test("makeWeatherCache：peek 不改状态", async () => {
  const { fetch, urls } = stub(payload());
  const time = clock();
  const cache = makeWeatherCache({ ttlMs: 1000, fetchImpl: fetch, now: time.now });
  assert.equal(cache.peek(), null);
  await cache.get(DEFAULT_CITY);
  time.advance(5000);
  assert.notEqual(cache.peek(), null);
  assert.equal(urls.length, 1);
});
