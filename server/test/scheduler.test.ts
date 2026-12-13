/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：调度器的宿主测试：到点判定、跑一次的四种结局、到点才推、重入保护、stop 之后不再跑、
 * 定时器的注册与停止，以及按内容源分支（看板 → 1bpp，照片 → PNG，时钟 → 横版 PNG + `X-Canvas-Clock`）。
 * 渲染、天气、读图与推送都是假实现，不联网、不碰真机、不碰真定时器。
 *
 * English: Host tests for the scheduler: the due check, the four ways one run can end, pushing
 * only when due, the reentry guard, no run after stop, the timer's registration and stop, and the
 * branch by content source (dashboard to 1bpp, photo to PNG, clock to a landscape PNG plus
 * `X-Canvas-Clock`). Rendering, weather, image loading and pushing are fakes; nothing touches the
 * network, the device or a real timer.
 */

import test from "node:test";
import assert from "node:assert/strict";

import { createCanvas } from "@napi-rs/canvas";

import type { AppConfig } from "../src/app/config.js";
import { defaultConfig } from "../src/app/config.js";
import type { RunDeps, RunOutcome } from "../src/app/scheduler.js";
import { createScheduler, isDue, runOnce } from "../src/app/scheduler.js";
import type { DeviceTarget, PushFrame, PushOptions, PushResult } from "../src/device/client.js";
import type { ClockWeather } from "../src/render/clock.js";
import { PaintError } from "../src/render/paint.js";
import { DEFAULT_CITY, type WeatherCity } from "../src/weather.js";

// 一次推送的入参，测试用它数调用次数并核对传下去的 persist / minIntervalMs。
// One push call's arguments; tests count calls through it and check the forwarded persist and
// minIntervalMs.
interface PushCall {
  target: DeviceTarget;
  pages: readonly (Uint8Array | PushFrame)[];
  opts?: PushOptions;
}

// 假渲染：给几页就返回几页，内容无所谓。
// Fake render: as many pages as asked for, contents irrelevant.
function renderPages(count: number): RunDeps["render"] {
  return () => Array.from({ length: count }, () => new Uint8Array(4));
}

// 假推送：记下每次入参，结果由调用方给。
// Fake push: records every call, with the result supplied by the test.
function pushWith(result: () => Promise<PushResult>): { push: RunDeps["push"]; calls: PushCall[] } {
  const calls: PushCall[] = [];
  const push: RunDeps["push"] = (target, pages, opts) => {
    calls.push({ target, pages, opts });
    return result();
  };
  return { push, calls };
}

// 配置：缺省值之上只改需要的字段。
// Config: the defaults with only the fields a case needs changed.
function testConfig(
  overrides: {
    host?: string;
    intervalMs?: number;
    persist?: boolean;
    source?: "dashboard" | "image" | "clock";
    image?: string | null;
  } = {},
): AppConfig {
  const config = defaultConfig();
  config.device.host = overrides.host ?? config.device.host;
  config.push.intervalMs = overrides.intervalMs ?? config.push.intervalMs;
  config.push.persist = overrides.persist ?? config.push.persist;
  config.push.source = overrides.source ?? config.push.source;
  config.push.image = overrides.image ?? config.push.image;
  return config;
}

// 现画一张 40×40 纯白图，编成 PNG 字节；photoToFrame 只认真图。
// Paint a 40x40 white fixture and encode it; photoToFrame only takes a real image.
function whitePng(): Uint8Array {
  const canvas = createCanvas(40, 40);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, 40, 40);
  return canvas.toBuffer("image/png");
}

const OK_ONE_PAGE = { ok: true, pages: 1, elapsedMs: 5 } as const;

// 让出一轮事件循环，给定时器回调里的 promise 链一个跑完的机会。
// Yields one event-loop turn so the promise chain inside a timer callback can finish.
function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

test("isDue：首拍、差 1 ms、刚好等于", () => {
  assert.equal(isDue(1_000_000, 0, 300000), true);
  assert.equal(isDue(1_000_000, 1_000_000 - 299_999, 300000), false);
  assert.equal(isDue(1_000_000, 1_000_000 - 300_000, 300000), true);
});

test("runOnce 成功 → pushed，且 persist / minIntervalMs 与配置一致", async () => {
  const config = testConfig({ host: "10.0.0.7", intervalMs: 600000, persist: true });
  const { push, calls } = pushWith(async () => ({ ok: true, pages: 2, elapsedMs: 9 }));
  const outcome = await runOnce({ config, render: renderPages(2), push });

  assert.deepEqual(outcome, { status: "pushed", pages: 2 });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.target, { host: "10.0.0.7", port: 80 });
  assert.equal(calls[0]!.opts?.persist, true);
  assert.equal(calls[0]!.opts?.minIntervalMs, 600000);
  assert.equal(calls[0]!.pages.length, 2);
});

test("runOnce 遇到 unreachable → skipped:unreachable", async () => {
  const { push } = pushWith(async () => ({ ok: false, reason: "unreachable" }));
  const outcome = await runOnce({ config: testConfig(), render: renderPages(1), push });
  assert.deepEqual(outcome, { status: "skipped", reason: "unreachable" });
});

test("runOnce 渲染溢出 → render_failed，push 一次都没被调用", async () => {
  const { push, calls } = pushWith(async () => OK_ONE_PAGE);
  const render: RunDeps["render"] = () => {
    throw new PaintError("overflow", "需要 9 页，上限 8 / needs 9 pages, limit 8");
  };
  const outcome = await runOnce({ config: testConfig(), render, push });

  assert.equal(outcome.status, "render_failed");
  assert.match(outcome.status === "render_failed" ? outcome.message : "", /overflow|9 页/);
  assert.equal(calls.length, 0);
});

test("runOnce 遇到 http_error → push_failed", async () => {
  const { push } = pushWith(async () => ({ ok: false, reason: "http_error", status: 500, message: "HTTP 500" }));
  const outcome = await runOnce({ config: testConfig(), render: renderPages(1), push });
  assert.deepEqual(outcome, { status: "push_failed", reason: "http_error", message: "HTTP 500" });
});

test("source=image：读图、推的是一页 PNG", async () => {
  const config = testConfig({ source: "image", image: "sunset.png" });
  const { push, calls } = pushWith(async () => OK_ONE_PAGE);
  const names: string[] = [];
  const outcome = await runOnce({
    config,
    // 渲染不该被碰：source 是 image 时走的是 loadImage。
    // Rendering must stay untouched: source image goes through loadImage.
    render: () => assert.fail("render 不该被调用 / render must not be called"),
    push,
    loadImage: async (name) => {
      names.push(name);
      return whitePng();
    },
  });

  assert.deepEqual(outcome, { status: "pushed", pages: 1 });
  assert.deepEqual(names, ["sunset.png"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.pages.length, 1);
  const only = calls[0]!.pages[0]!;
  assert.ok(!(only instanceof Uint8Array), "帧应带 contentType / the frame should carry a contentType");
  const frame = only as PushFrame;
  assert.equal(frame.contentType, "image/png");
  const magic = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  assert.deepEqual([...frame.bytes.subarray(0, 8)], magic);
});

test("source=image：loadImage 抛错 → render_failed 且不推", async () => {
  const config = testConfig({ source: "image", image: "missing.png" });
  const { push, calls } = pushWith(async () => OK_ONE_PAGE);
  const outcome = await runOnce({
    config,
    render: renderPages(1),
    push,
    loadImage: async () => {
      throw new Error("ENOENT: missing.png");
    },
  });

  assert.equal(outcome.status, "render_failed");
  assert.match(outcome.status === "render_failed" ? outcome.message : "", /ENOENT/);
  assert.equal(calls.length, 0);
});

test("source=image 但没注入 loadImage → render_failed，不崩", async () => {
  const config = testConfig({ source: "image", image: "sunset.png" });
  const { push, calls } = pushWith(async () => OK_ONE_PAGE);
  const outcome = await runOnce({ config, render: renderPages(1), push });

  assert.equal(outcome.status, "render_failed");
  assert.match(outcome.status === "render_failed" ? outcome.message : "", /loadImage/);
  assert.equal(calls.length, 0);
});

test("createScheduler：到点才推，间隔前进后才推第三拍", async () => {
  const now = 5_000_000;
  const clock = { value: now };
  const { push, calls } = pushWith(async () => OK_ONE_PAGE);
  const scheduler = createScheduler({
    config: testConfig({ intervalMs: 300000 }),
    render: renderPages(1),
    push,
    now: () => clock.value,
  });

  assert.deepEqual(await scheduler.tick(), { status: "pushed", pages: 1 });
  assert.deepEqual(await scheduler.tick(), { status: "skipped", reason: "too_soon" });
  assert.equal(calls.length, 1);
  assert.equal(scheduler.lastAttemptAt(), now);

  clock.value = now + 300000;
  assert.deepEqual(await scheduler.tick(), { status: "pushed", pages: 1 });
  assert.equal(calls.length, 2);
  assert.equal(scheduler.lastAttemptAt(), now + 300000);
});

test("createScheduler：上一拍还在跑时再 tick 不产生第二次推送", async () => {
  let release: (result: PushResult) => void = () => undefined;
  const gate = new Promise<PushResult>((resolve) => {
    release = resolve;
  });
  const { push, calls } = pushWith(() => gate);
  const scheduler = createScheduler({
    config: testConfig(),
    render: renderPages(1),
    push,
    now: () => 7_000_000,
  });

  const first = scheduler.tick();
  assert.equal(calls.length, 1);
  assert.deepEqual(await scheduler.tick(), { status: "skipped", reason: "too_soon" });
  assert.equal(calls.length, 1);

  release({ ok: true, pages: 1, elapsedMs: 5 });
  assert.deepEqual(await first, { status: "pushed", pages: 1 });
  assert.equal(calls.length, 1);
});

test("createScheduler：stop() 之后 tick 不再跑", async () => {
  const { push, calls } = pushWith(async () => OK_ONE_PAGE);
  const scheduler = createScheduler({
    config: testConfig(),
    render: renderPages(1),
    push,
    now: () => 0,
  });
  scheduler.stop();

  assert.deepEqual(await scheduler.tick(), { status: "skipped", reason: "too_soon" });
  assert.equal(calls.length, 0);
});

test("createScheduler：start 注册 15 s 定时器，回调推一次，stop 调停止函数", async () => {
  const outcomes: RunOutcome[] = [];
  const { push, calls } = pushWith(async () => OK_ONE_PAGE);
  let registered: { fn: () => void; ms: number } | null = null;
  let stops = 0;
  const scheduler = createScheduler(
    {
      config: testConfig(),
      render: renderPages(1),
      push,
      now: () => 9_000_000,
      setInterval: (fn, ms) => {
        registered = { fn, ms };
        return () => {
          stops += 1;
        };
      },
      onOutcome: (outcome) => outcomes.push(outcome),
    },
    15000,
  );

  scheduler.start();
  assert.equal(registered!.ms, 15000);
  registered!.fn();
  await flush();
  assert.equal(calls.length, 1);
  assert.deepEqual(outcomes, [{ status: "pushed", pages: 1 }]);

  // 同一个静态时钟下再敲一次：不到点，不再推。
  // Ringing again on the same static clock is not due and pushes nothing.
  registered!.fn();
  await flush();
  assert.equal(calls.length, 1);

  scheduler.stop();
  assert.equal(stops, 1);
});

/* ---- 横版时钟 / Landscape clock ---- */

// 固定时刻：东八区 2026-01-15 11:04:05，所以头里末段 utc 可以算出来。
// A fixed moment, 2026-01-15 11:04:05 in UTC+8, so the header's last field is arithmetic.
const CLOCK_NOW = Date.UTC(2026, 0, 15, 3, 4, 5);

const FAKE_WEATHER: ClockWeather = {
  temperature: 3,
  high: 7,
  low: -4,
  code: "晴",
  symbol: "clear",
  place: DEFAULT_CITY.name,
};

// 时钟头的 8 段：拆成数字并逐段校验范围。
// The header's eight fields, parsed and range-checked one by one.
function clockFields(raw: string): number[] {
  const parts = raw.split(",");
  assert.equal(parts.length, 8, `时钟头应有 8 段 / the clock header should have 8 fields: ${raw}`);
  return parts.map(Number);
}

test("source=clock：取一次天气、推一页 1216×684 的 PNG，并带 8 段 X-Canvas-Clock", async () => {
  const config = testConfig({ source: "clock" });
  const { push, calls } = pushWith(async () => OK_ONE_PAGE);
  const cities: WeatherCity[] = [];
  const outcome = await runOnce({
    config,
    render: () => assert.fail("render 不该被调用 / render must not be called"),
    push,
    now: () => CLOCK_NOW,
    weather: async (city) => {
      cities.push(city);
      return FAKE_WEATHER;
    },
  });
  assert.deepEqual(outcome, { status: "pushed", pages: 1 });
  assert.deepEqual(cities, [DEFAULT_CITY]);
  assert.equal(calls.length, 1);
  const frame = calls[0]!.pages[0] as PushFrame;
  assert.equal(frame.contentType, "image/png");
  // IHDR 的宽高就在 16..23 字节：横版写错成 684×1216 不抛错，只能在这里看出来。
  // The IHDR width and height sit at bytes 16..23: a portrait frame in a landscape slot never throws.
  const view = new DataView(frame.bytes.buffer, frame.bytes.byteOffset, frame.bytes.byteLength);
  assert.equal(view.getUint32(16), 1216);
  assert.equal(view.getUint32(20), 684);
  const fields = clockFields(calls[0]!.opts?.clock ?? "");
  const [x, y, width, height, timePx, datePx, dateGap, utc] = fields as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  // 设备只会在矩形里画字，矩形必须整块落在横版帧内。
  // The device paints inside the rect only, so it has to lie inside the landscape frame.
  assert.ok(x >= 0 && y >= 0 && width > 0 && height > 0, `rect ${x},${y},${width},${height}`);
  assert.ok(x + width <= 1216 && y + height <= 684, `rect ${x},${y},${width},${height}`);
  assert.ok(timePx >= 8 && timePx <= 255, `timePx ${timePx}`);
  assert.ok(datePx >= 8 && datePx <= 255, `datePx ${datePx}`);
  assert.ok(dateGap >= 0 && dateGap <= 255, `dateGap ${dateGap}`);
  assert.equal(utc, Math.floor(CLOCK_NOW / 1000));
});

test("source=clock：天气抛错 → 仍 pushed，时钟头照常", async () => {
  const config = testConfig({ source: "clock" });
  const { push, calls } = pushWith(async () => OK_ONE_PAGE);
  const outcome = await runOnce({
    config,
    render: () => assert.fail("render 不该被调用 / render must not be called"),
    push,
    now: () => CLOCK_NOW,
    weather: async () => {
      throw new Error("EAI_AGAIN: 断网 / offline");
    },
  });
  assert.deepEqual(outcome, { status: "pushed", pages: 1 });
  assert.equal(calls.length, 1);
  const fields = clockFields(calls[0]!.opts?.clock ?? "");
  assert.equal(fields[7], Math.floor(CLOCK_NOW / 1000));
});

test("source=clock：没接 weather → 仍推送，时钟头照常", async () => {
  const config = testConfig({ source: "clock" });
  const { push, calls } = pushWith(async () => OK_ONE_PAGE);
  const outcome = await runOnce({
    config,
    render: () => assert.fail("render 不该被调用 / render must not be called"),
    push,
    now: () => CLOCK_NOW,
  });
  assert.deepEqual(outcome, { status: "pushed", pages: 1 });
  assert.equal(calls.length, 1);
  const fields = clockFields(calls[0]!.opts?.clock ?? "");
  assert.equal(fields[7], Math.floor(CLOCK_NOW / 1000));
});

test("source=dashboard / image 不发时钟头（回归）", async () => {
  for (const source of ["dashboard", "image"] as const) {
    const config = testConfig({ source, image: source === "image" ? "sunset.png" : null });
    const { push, calls } = pushWith(async () => OK_ONE_PAGE);
    const outcome = await runOnce({
      config,
      render: renderPages(1),
      push,
      loadImage: async () => whitePng(),
      now: () => CLOCK_NOW,
    });
    assert.deepEqual(outcome, { status: "pushed", pages: 1 });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.opts?.clock, undefined, `source ${source} 不该带时钟头 / must not send the clock header`);
  }
});
