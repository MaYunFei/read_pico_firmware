/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：调度器的宿主测试：到点判定、跑一次的四种结局、到点才推、重入保护、stop 之后不再跑、
 * 定时器的注册与停止、按内容源分支（看板 → 1bpp，照片 → PNG，时钟 → 横版 PNG 且矩形留白并下发
 * 时钟头），以及内容指纹门控（不变不推、六小时兜底、重启补偿、探活失败）。
 * 渲染、天气、读图与推送都是假实现，不联网、不碰真机、不碰真定时器。
 *
 * English: Host tests for the scheduler: the due check, the four ways one run can end, pushing
 * only when due, the reentry guard, no run after stop, the timer's registration and stop, the
 * branch by content source (dashboard to 1bpp, photo to PNG, clock to a landscape PNG whose clock
 * rectangle stays blank with the clock header sent), and the fingerprint gate (unchanged skips,
 * the six-hour backstop, the reboot compensation and a failing probe). Rendering, weather, image
 * loading and pushing are fakes; nothing touches the network, the device or a real timer.
 */

import test from "node:test";
import assert from "node:assert/strict";

import { createCanvas, loadImage } from "@napi-rs/canvas";

import type { AppConfig } from "../src/app/config.js";
import { defaultConfig } from "../src/app/config.js";
import type { PushGate, RunDeps, RunOutcome } from "../src/app/scheduler.js";
import { createScheduler, isDue, newPushGate, runOnce } from "../src/app/scheduler.js";
import type { DeviceTarget, PushFrame, PushOptions, PushResult, StateRead } from "../src/device/client.js";
import type { ClockWeather } from "../src/render/clock.js";
import { CLOCK_BOARD, clockBoardRect, paintClockBoard, todayPlan } from "../src/render/clock.js";
import { PaintError } from "../src/render/paint.js";
import { quoteOfDay } from "../src/render/quotes.js";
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
  // 内容每拍变一份，否则指纹门控会把第三拍挡掉，这里要看的是到点判定。
  // Every tick renders different bytes, or the fingerprint gate would stop the third tick; the due
  // check is what this case is about.
  let ink = 0;
  const render: RunDeps["render"] = () => {
    ink += 1;
    return [new Uint8Array([ink])];
  };
  const scheduler = createScheduler({
    config: testConfig({ intervalMs: 300000 }),
    render,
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

// 固定时刻：东八区 2026-01-15 11:04:05，帧里的时间与日期由此而定。
// A fixed moment, 2026-01-15 11:04:05 in UTC+8, which fixes the time and date in the frame.
const CLOCK_NOW = Date.UTC(2026, 0, 15, 3, 4, 5);

const FAKE_WEATHER: ClockWeather = {
  temperature: 3,
  high: 7,
  low: -4,
  code: "晴",
  symbol: "clear",
  place: DEFAULT_CITY.name,
};

// 一帧横版 PNG 的宽度、高度与字节数：IHDR 的宽高在 16..23 字节，写错成 684×1216 不抛错，
// 只能在这里看出来；字节数下限用来证明帧里确实有墨（天气、名言、计划都画上了）。
// The width, height and byte count of one landscape PNG: IHDR's size sits at bytes 16..23, so a
// portrait frame never throws and only shows up here; the lower byte bound proves the frame has
// ink in it (weather, quote and plan all painted).
function assertLandscapePng(frame: PushFrame): void {
  assert.equal(frame.contentType, "image/png");
  assert.deepEqual([...frame.bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  const view = new DataView(frame.bytes.buffer, frame.bytes.byteOffset, frame.bytes.byteLength);
  assert.equal(view.getUint32(16), 1216);
  assert.equal(view.getUint32(20), 684);
  assert.ok(
    frame.bytes.length > 5000,
    `帧里应该有墨 / the frame should carry ink: ${frame.bytes.length} bytes`,
  );
}

// 时钟头的七个几何量：与 clockBoardRect() 同源，外加 utc 秒。
// The seven geometry numbers of the clock header: the same source as clockBoardRect(), plus the
// utc in seconds.
function clockSegments(clock: string | undefined): string[] {
  assert.equal(
    typeof clock,
    "string",
    `应下发时钟头 / the clock header should be sent: ${String(clock)}`,
  );
  const segments = (clock as string).split(",");
  assert.equal(segments.length, 8, `时钟头应为 8 段 / the clock header takes 8 segments: ${String(clock)}`);
  for (const segment of segments) assert.match(segment, /^\d+$/);
  return segments;
}

// 服务端喂给 paintClockBoard 的那份输入；矩形与字号都由它定。
// The input the server feeds paintClockBoard; the rectangle and type sizes come from it.
function clockInput(config: AppConfig, now: number, weather: ClockWeather | null) {
  return {
    now,
    timezone: "Asia/Shanghai",
    weather,
    quote: config.clock.quote ?? quoteOfDay(now, "Asia/Shanghai"),
    plan: todayPlan(config.dashboard.blocks, now, "Asia/Shanghai"),
    paintClock: false,
  };
}

test("source=clock：取一次天气、推一页 1216×684 的 PNG，矩形留白并下发时钟头", async () => {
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
  assertLandscapePng(frame);

  // 时钟头：七个几何量与 clockBoardRect() 一致，最后一段是 utc 秒。
  // The clock header: the seven geometry numbers match clockBoardRect(), the last segment is the utc
  // in seconds.
  const segments = clockSegments(calls[0]!.opts?.clock);
  const rect = clockBoardRect(clockInput(config, CLOCK_NOW, FAKE_WEATHER));
  assert.deepEqual(
    segments.slice(0, 7),
    [rect.x, rect.y, rect.width, rect.height, rect.timePx, rect.datePx, rect.dateGap].map(String),
  );
  assert.equal(segments[7], String(Math.floor(CLOCK_NOW / 1000)));

  // 帧里那块矩形是留白（灰度为白），交给设备自己画时间与日期。
  // The rectangle stays blank in the frame (white in grayscale), left for the device to paint the
  // time and date into.
  const image = await loadImage(Buffer.from(frame.bytes));
  const canvas = createCanvas(CLOCK_BOARD.width, CLOCK_BOARD.height);
  const context = canvas.getContext("2d");
  context.drawImage(image, 0, 0);
  const { data } = context.getImageData(rect.x, rect.y, rect.width, rect.height);
  let darkest = 255;
  for (let at = 0; at < data.length; at += 4) {
    darkest = Math.min(darkest, data[at]!, data[at + 1]!, data[at + 2]!, data[at + 3]!);
  }
  assert.equal(
    darkest,
    255,
    `时钟矩形应全白 / the clock rectangle should be white: darkest ${darkest}`,
  );
});

test("source=clock：天气抛错 → 仍 pushed，一页 PNG，时钟头照旧下发", async () => {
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
  assertLandscapePng(calls[0]!.pages[0] as PushFrame);
  const segments = clockSegments(calls[0]!.opts?.clock);
  const rect = clockBoardRect(clockInput(config, CLOCK_NOW, null));
  assert.deepEqual(segments.slice(0, 7), [rect.x, rect.y, rect.width, rect.height, rect.timePx, rect.datePx, rect.dateGap].map(String));
});

test("source=clock：没接 weather → 仍推送，一页 PNG，时钟头照旧下发", async () => {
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
  assertLandscapePng(calls[0]!.pages[0] as PushFrame);
  const segments = clockSegments(calls[0]!.opts?.clock);
  const rect = clockBoardRect(clockInput(config, CLOCK_NOW, null));
  assert.deepEqual(segments.slice(0, 7), [rect.x, rect.y, rect.width, rect.height, rect.timePx, rect.datePx, rect.dateGap].map(String));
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

/* ---- 指纹门控 / Fingerprint gate ---- */

// 假探活的缺省应答：在线、画布页、已经收到过帧。
// The default answer of the fake probe: online, on the Canvas page, frames already received.
const PROBED_WITH_FRAMES: StateRead = {
  ok: true,
  page: "canvas",
  onUsb: false,
  chargeState: "",
  frames: 5,
};

// 一块可变的时钟 + 假天气 + 假探活：cases 用同一个 gate 连跑两拍。
// A mutable clock plus fake weather and probe: cases run two ticks against one gate.
function gateRig(probed: StateRead = PROBED_WITH_FRAMES) {
  const clock = { value: CLOCK_NOW };
  let probes = 0;
  const config = testConfig({ source: "clock" });
  const { push, calls } = pushWith(async () => OK_ONE_PAGE);
  const deps: RunDeps = {
    config,
    render: () => assert.fail("render 不该被调用 / render must not be called"),
    push,
    now: () => clock.value,
    weather: async () => FAKE_WEATHER,
    probe: async () => {
      probes += 1;
      return probed;
    },
  };
  return { clock, config, deps, calls, probes: () => probes };
}

test("指纹门控：内容没变，第二拍不推且只探活一次", async () => {
  const gate: PushGate = newPushGate();
  const rig = gateRig();

  assert.deepEqual(await runOnce(rig.deps, gate), { status: "pushed", pages: 1 });
  rig.clock.value += 60_000;
  assert.deepEqual(await runOnce(rig.deps, gate), { status: "skipped", reason: "unchanged" });
  assert.equal(rig.calls.length, 1);
  assert.equal(rig.probes(), 1);
});

test("指纹门控：内容一变就推", async () => {
  const gate = newPushGate();
  const rig = gateRig();

  assert.deepEqual(await runOnce(rig.deps, gate), { status: "pushed", pages: 1 });
  rig.clock.value += 60_000;
  rig.config.clock.quote = { text: "慢慢来，比较快", author: "手写" };
  assert.deepEqual(await runOnce(rig.deps, gate), { status: "pushed", pages: 1 });
  assert.equal(rig.calls.length, 2);
});

test("指纹门控：内容不变也是 6 h 兜底推一次", async () => {
  const gate = newPushGate();
  const rig = gateRig();

  assert.deepEqual(await runOnce(rig.deps, gate), { status: "pushed", pages: 1 });
  rig.clock.value = CLOCK_NOW + 6 * 60 * 60 * 1000 + 60_000;
  assert.deepEqual(await runOnce(rig.deps, gate), { status: "pushed", pages: 1 });
  assert.equal(rig.calls.length, 2);
  assert.equal(rig.probes(), 0);
});

test("指纹门控：设备重启（frames 为 0）时内容不变也补推", async () => {
  const gate = newPushGate();
  const rig = gateRig({ ...PROBED_WITH_FRAMES, frames: 0 });

  assert.deepEqual(await runOnce(rig.deps, gate), { status: "pushed", pages: 1 });
  rig.clock.value += 60_000;
  assert.deepEqual(await runOnce(rig.deps, gate), { status: "pushed", pages: 1 });
  assert.equal(rig.calls.length, 2);
  assert.equal(rig.probes(), 1);
});

test("指纹门控：探活不可达 → skipped:unreachable，不推", async () => {
  const gate = newPushGate();
  const rig = gateRig({ ok: false, reason: "unreachable" });

  assert.deepEqual(await runOnce(rig.deps, gate), { status: "pushed", pages: 1 });
  rig.clock.value += 60_000;
  assert.deepEqual(await runOnce(rig.deps, gate), { status: "skipped", reason: "unreachable" });
  assert.equal(rig.calls.length, 1);
  assert.equal(rig.probes(), 1);
});

test("指纹门控：没接 probe 就按「不变不推」，不崩", async () => {
  const gate = newPushGate();
  const rig = gateRig();
  const { probe: _probe, ...withoutProbe } = rig.deps;

  assert.deepEqual(await runOnce(withoutProbe, gate), { status: "pushed", pages: 1 });
  rig.clock.value += 60_000;
  assert.deepEqual(await runOnce(withoutProbe, gate), { status: "skipped", reason: "unchanged" });
  assert.equal(rig.calls.length, 1);
});

test("指纹门控：推失败不记账，下一拍再推同一份内容", async () => {
  const gate = newPushGate();
  const clock = { value: CLOCK_NOW };
  let attempt = 0;
  const results: PushResult[] = [
    { ok: false, reason: "unreachable" },
    { ok: true, pages: 1, elapsedMs: 3 },
  ];
  const { push, calls } = pushWith(async () => results[attempt++]!);
  const deps: RunDeps = {
    config: testConfig({ source: "clock" }),
    render: () => assert.fail("render 不该被调用 / render must not be called"),
    push,
    now: () => clock.value,
    weather: async () => FAKE_WEATHER,
    probe: async () => PROBED_WITH_FRAMES,
  };

  assert.deepEqual(await runOnce(deps, gate), { status: "skipped", reason: "unreachable" });
  clock.value += 60_000;
  assert.deepEqual(await runOnce(deps, gate), { status: "pushed", pages: 1 });
  assert.equal(calls.length, 2);
});
