/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：调度器的宿主测试：到点判定、跑一次的四种结局、到点才推、重入保护、stop 之后不再跑、
 * 定时器的注册与停止、按内容源分支（看板 → 1bpp，照片 → PNG，时钟 → 横版 PNG 且矩形留白并下发
 * 时钟头），以及内容指纹门控（时钟头与帧字节一起进指纹，不变不推、六小时兜底、重启补偿、
 * 探活失败），另有推送健康度（连续失败与最后成功时刻的记账规则、`isDegraded` 的阈值与边界）。
 * 渲染、天气、读图与推送都是假实现，不联网、不碰真机、不碰真定时器。
 *
 * English: Host tests for the scheduler: the due check, the four ways one run can end, pushing
 * only when due, the reentry guard, no run after stop, the timer's registration and stop, the
 * branch by content source (dashboard to 1bpp, photo to PNG, clock to a landscape PNG whose clock
 * rectangle stays blank with the clock header sent), and the fingerprint gate (the clock header hashed
 * together with the frame bytes, unchanged skips, the six-hour backstop, the reboot compensation and
 * a failing probe), plus push health (how the failed run and the last success move, and the
 * thresholds and edges of `isDegraded`). Rendering, weather, image loading and pushing are fakes;
 * nothing touches the network, the device or a real timer.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createCanvas, loadImage } from "@napi-rs/canvas";

import type { AppConfig } from "../src/app/config.js";
import { defaultConfig, saveConfig } from "../src/app/config.js";
import type { PushGate, PushHealth, RunDeps, RunOutcome } from "../src/app/scheduler.js";
import { applyOutcome, createScheduler, isDegraded, isDue, newPushGate, runOnce } from "../src/app/scheduler.js";
import type { TaskSnapshot } from "../src/app/tasks.js";
import { STALE_MS } from "../src/app/tasks.js";
import { taskPlan } from "../src/app/taskplan.js";
import type { DeviceTarget, PushFrame, PushOptions, PushResult, StateRead } from "../src/device/client.js";
import type { ClockWeather } from "../src/render/clock.js";
import { CLOCK_BOARD, clockBoardRect, paintClockBoard, todayPlan } from "../src/render/clock.js";
import { almanacFor, almanacSegments } from "../src/render/lunar.js";
import { PaintError } from "../src/render/paint.js";
import { quoteOfDay } from "../src/render/quotes.js";
import { buildApp } from "../src/server/routes.js";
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
/* ---- 推送健康度 / Push health ---- */
// 健康度现在是纯函数：调度器不再持有它，由宿主（routes.ts）跨重建保留并调 applyOutcome 更新。
// Health is a pure function now: the scheduler no longer holds it; the host (routes.ts) keeps it
// across rebuilds and moves it with applyOutcome.
test("applyOutcome：推成功归零，并记下此刻", () => {
  const before: PushHealth = { consecutiveFailures: 4, lastInSyncAt: 1_000_000 };
  const after = applyOutcome(before, { status: "pushed", pages: 1 }, 2_000_000);
  assert.deepEqual(after, { consecutiveFailures: 0, lastInSyncAt: 2_000_000 });
  // 从零开始时同样只记时刻，失败数仍是 0。
  // Starting from zero only stamps the time too, with the failure run still at zero.
  assert.deepEqual(applyOutcome({ consecutiveFailures: 0, lastInSyncAt: 0 }, { status: "pushed", pages: 2 }, 5_000_000), {
    consecutiveFailures: 0,
    lastInSyncAt: 5_000_000,
  });
});
test("applyOutcome：push_failed 与 render_failed 各加一，最后同步时刻不动", () => {
  const before: PushHealth = { consecutiveFailures: 1, lastInSyncAt: 1_000_000 };
  const pushFailed = applyOutcome(
    before,
    { status: "push_failed", reason: "http_error", message: "page 1: 400 400 Bad Request" },
    2_000_000,
  );
  assert.deepEqual(pushFailed, { consecutiveFailures: 2, lastInSyncAt: 1_000_000 });
  const renderFailed = applyOutcome(
    { consecutiveFailures: 0, lastInSyncAt: 0 },
    { status: "render_failed", message: "字体缺失 / missing font" },
    3_000_000,
  );
  assert.deepEqual(renderFailed, { consecutiveFailures: 1, lastInSyncAt: 0 });
});
test("applyOutcome：skipped 的 unreachable / not_canvas 各加一", () => {
  const at = 1_000_000;
  const first = applyOutcome({ consecutiveFailures: 0, lastInSyncAt: at }, { status: "skipped", reason: "unreachable" }, 2_000_000);
  assert.deepEqual(first, { consecutiveFailures: 1, lastInSyncAt: at });
  const second = applyOutcome(first, { status: "skipped", reason: "not_canvas" }, 3_000_000);
  assert.deepEqual(second, { consecutiveFailures: 2, lastInSyncAt: at });
});
test("applyOutcome：skipped 的 unchanged 归零并记下此刻", () => {
  // `unchanged` 之前已经探活成功（设备可读、在画布页），所以它与一次推送一样解除降级。
  // An `unchanged` tick already passed the probe (readable, on the canvas page), so it clears the run
  // just like a push does.
  const before: PushHealth = { consecutiveFailures: 6, lastInSyncAt: 1_000_000 };
  const after = applyOutcome(before, { status: "skipped", reason: "unchanged" }, 2_000_000);
  assert.deepEqual(after, { consecutiveFailures: 0, lastInSyncAt: 2_000_000 });
});
test("applyOutcome：skipped 的 too_soon 既不加也不归零（那一拍没接触设备）", () => {
  const before: PushHealth = { consecutiveFailures: 2, lastInSyncAt: 1_000_000 };
  assert.deepEqual(applyOutcome(before, { status: "skipped", reason: "too_soon" }, 2_000_000), before);
});
test("applyOutcome：失败 3 次后一拍 unchanged 就能解除降级", () => {
  const interval = 60_000;
  let health: PushHealth = { consecutiveFailures: 0, lastInSyncAt: 1_000_000 };
  for (let i = 0; i < 3; i += 1) {
    health = applyOutcome(health, { status: "skipped", reason: "unreachable" }, 1_100_000 + i);
  }
  assert.equal(health.consecutiveFailures, 3);
  assert.equal(isDegraded(health, 1_200_000, interval), true);
  // 设备恢复、内容没变：一拍 unchanged 就归零，降级自己消失。
  // The device comes back with unchanged content: one `unchanged` tick clears it and the degraded
  // state goes away on its own.
  health = applyOutcome(health, { status: "skipped", reason: "unchanged" }, 1_200_000);
  assert.deepEqual(health, { consecutiveFailures: 0, lastInSyncAt: 1_200_000 });
  assert.equal(isDegraded(health, 1_200_000, interval), false);
});
test("applyOutcome：不改入参", () => {
  const before: PushHealth = { consecutiveFailures: 1, lastInSyncAt: 1_000_000 };
  const snapshot = { ...before };
  applyOutcome(before, { status: "pushed", pages: 1 }, 9_000_000);
  applyOutcome(before, { status: "push_failed", reason: "http_error" }, 9_000_000);
  applyOutcome(before, { status: "skipped", reason: "unreachable" }, 9_000_000);
  applyOutcome(before, { status: "skipped", reason: "too_soon" }, 9_000_000);
  assert.deepEqual(before, snapshot);
});
test("createScheduler：跑完的一拍交给 onOutcome，间隔内那拍连回调都不进", async () => {
  const clock = { value: 3_000_000 };
  const { push, calls } = pushWith(async () => OK_ONE_PAGE);
  const seen: RunOutcome[] = [];
  const scheduler = createScheduler({
    config: testConfig({ intervalMs: 300_000 }),
    // 每拍画同一份内容：到点的第二拍走指纹门控，结局是 skipped:unchanged。
    // The same bytes every tick: the second due tick hits the fingerprint gate and ends unchanged.
    render: () => [new Uint8Array([7])],
    push,
    probe: async () => PROBED_WITH_FRAMES,
    now: () => clock.value,
    onOutcome: (outcome) => seen.push(outcome),
  });
  assert.deepEqual(await scheduler.tick(), { status: "pushed", pages: 1 });
  // 间隔内再敲：调度器自己拦下，连 onOutcome 都不进——健康度因此不会被 `too_soon` 碰到。
  // Ringing inside the interval is stopped by the scheduler itself and never reaches onOutcome, so
  // `too_soon` cannot touch the health.
  assert.deepEqual(await scheduler.tick(), { status: "skipped", reason: "too_soon" });
  clock.value += 300_000;
  assert.deepEqual(await scheduler.tick(), { status: "skipped", reason: "unchanged" });
  assert.equal(calls.length, 1);
  assert.deepEqual(seen, [
    { status: "pushed", pages: 1 },
    { status: "skipped", reason: "unchanged" },
  ]);
});
test("isDegraded：连续失败到阈值算降级，差一个不算，阈值可换", () => {
  const now = 10_000_000;
  const at = now;
  assert.equal(isDegraded({ consecutiveFailures: 2, lastInSyncAt: at }, now, 60_000), false);
  assert.equal(isDegraded({ consecutiveFailures: 3, lastInSyncAt: at }, now, 60_000), true);
  assert.equal(isDegraded({ consecutiveFailures: 3, lastInSyncAt: at }, now, 60_000, 5), false);
  assert.equal(isDegraded({ consecutiveFailures: 5, lastInSyncAt: at }, now, 60_000, 5), true);
});
test("isDegraded：刚起来还没同步过，只看失败数", () => {
  const health: PushHealth = { consecutiveFailures: 0, lastInSyncAt: 0 };
  assert.equal(isDegraded(health, 10_000_000, 60_000), false);
  assert.equal(isDegraded({ consecutiveFailures: 2, lastInSyncAt: 0 }, 10_000_000, 60_000), false);
  assert.equal(isDegraded({ consecutiveFailures: 3, lastInSyncAt: 0 }, 10_000_000, 60_000), true);
});
test("isDegraded：久到五个间隔算降级，差 1 ms 不算；间隔不成立只看失败数", () => {
  const now = 10_000_000;
  const interval = 60_000;
  const stale = now - interval * 5;
  assert.equal(isDegraded({ consecutiveFailures: 0, lastInSyncAt: stale + 1 }, now, interval), false);
  assert.equal(isDegraded({ consecutiveFailures: 0, lastInSyncAt: stale }, now, interval), true);
  // staleFactor 可换：两个间隔就报。
  // staleFactor is settable: two intervals already report.
  assert.equal(isDegraded({ consecutiveFailures: 0, lastInSyncAt: now - interval * 2 }, now, interval, 3, 2), true);
  // 间隔 <= 0 时没有「太久」可谈。
  // With a non-positive interval there is no "too long".
  assert.equal(isDegraded({ consecutiveFailures: 0, lastInSyncAt: 1 }, now, 0), false);
  assert.equal(isDegraded({ consecutiveFailures: 2, lastInSyncAt: 1 }, now, -1), false);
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
  // 农历行按东八区那一天算，与 scheduler.ts 的 clockDay() 同源：夹具是真实接线的复刻，它也带农历。
  // The lunar line follows the UTC+8 day, the same source as scheduler.ts's clockDay(): the
  // fixture replicates the real wiring, so it carries the line too.
  const [year, month, day] = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  })
    .format(new Date(now))
    .split("-")
    .map((part) => Number(part));
  return {
    now,
    timezone: "Asia/Shanghai",
    weather,
    quote: config.clock.quote ?? quoteOfDay(now, "Asia/Shanghai"),
    plan: todayPlan(config.dashboard.blocks, now, "Asia/Shanghai"),
    paintClock: false,
    almanac: almanacSegments(almanacFor(year!, month!, day!)),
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

test("source=clock：配了 clock.deviceFont → 时钟头 9 段，最后一段是该字体名", async () => {
  const config = testConfig({ source: "clock" });
  config.clock.deviceFont = "SourceHanSansSC";
  const { push, calls } = pushWith(async () => OK_ONE_PAGE);
  const outcome = await runOnce({
    config,
    render: () => assert.fail("render 不该被调用 / render must not be called"),
    push,
    now: () => CLOCK_NOW,
    weather: async () => FAKE_WEATHER,
  });
  assert.deepEqual(outcome, { status: "pushed", pages: 1 });
  assert.equal(calls.length, 1);
  const header = calls[0]!.opts?.clock;
  assert.equal(typeof header, "string");
  const segments = (header as string).split(",");
  assert.equal(
    segments.length,
    9,
    `带上字体时时钟头应为 9 段 / a font takes the clock header to 9 segments: ${String(header)}`,
  );
  const rect = clockBoardRect(clockInput(config, CLOCK_NOW, FAKE_WEATHER));
  assert.deepEqual(
    segments.slice(0, 7),
    [rect.x, rect.y, rect.width, rect.height, rect.timePx, rect.datePx, rect.dateGap].map(String),
  );
  assert.equal(segments[7], String(Math.floor(CLOCK_NOW / 1000)));
  assert.equal(segments[8], "SourceHanSansSC");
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

test("指纹门控：帧字节不变、只改时钟头第九段字体名 → 指纹不同，要推", async () => {
  const gate = newPushGate();
  const rig = gateRig();

  assert.deepEqual(await runOnce(rig.deps, gate), { status: "pushed", pages: 1 });
  rig.clock.value += 60_000;
  // 只动 clock.deviceFont：字体名只进时钟头，不进帧。
  // Only clock.deviceFont moves: the font name goes into the clock header, never into the frame.
  rig.config.clock.deviceFont = "NotoSansSC-VF";
  assert.deepEqual(await runOnce(rig.deps, gate), { status: "pushed", pages: 1 });
  assert.equal(rig.calls.length, 2);

  // 两拍的帧字节完全相同，变的只有时钟头：指纹必须靠头部才能看出差别。
  // The two frames are byte-identical and only the header moved, so the header is the only thing
  // that can make the fingerprints differ.
  const first = rig.calls[0]!.pages[0] as PushFrame;
  const second = rig.calls[1]!.pages[0] as PushFrame;
  assert.deepEqual(first.bytes, second.bytes);
  const before = String(rig.calls[0]!.opts?.clock).split(",");
  const after = String(rig.calls[1]!.opts?.clock).split(",");
  assert.equal(before.length, 8, `没配字体时时钟头 8 段 / 8 segments without a font: ${before.length}`);
  assert.equal(after.length, 9, `配上字体后时钟头 9 段 / 9 segments with a font: ${after.length}`);
  // 前七段几何量不变，只有末尾多了字体段；第 8 段是各自那拍的 utc 秒。
  // The seven geometry segments hold and only the font segment is appended; segment 8 is each
  // tick's own utc second.
  assert.deepEqual(after.slice(0, 7), before.slice(0, 7));
  assert.equal(after[8], "NotoSansSC-VF");
});

test("指纹门控：时钟头完全相同 → 指纹相同，仍跳过（utc 秒不进指纹）", async () => {
  const gate = newPushGate();
  const rig = gateRig();
  rig.config.clock.deviceFont = "NotoSansSC-VF";

  assert.deepEqual(await runOnce(rig.deps, gate), { status: "pushed", pages: 1 });
  assert.equal(String(rig.calls[0]!.opts?.clock).split(",")[8], "NotoSansSC-VF");

  // 同一秒再跑一拍：时钟头逐字相同，指纹相同。
  // The same second again: the header is identical to the character, so the fingerprint is too.
  assert.deepEqual(await runOnce(rig.deps, gate), { status: "skipped", reason: "unchanged" });

  // 60 s 后：头部只有第 8 段的 utc 秒变了，那是时间基准不是内容，指纹不动 → 仍跳过。
  // 60 s later only segment 8's utc second moved: that is the time base, not content, so the
  // fingerprint holds and the tick still skips.
  rig.clock.value += 60_000;
  assert.deepEqual(await runOnce(rig.deps, gate), { status: "skipped", reason: "unchanged" });
  assert.equal(rig.calls.length, 1);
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

/* ---- 农历行 / The almanac line ---- */

// 一天。/ One day.
const DAY_MS = 24 * 60 * 60 * 1000;

// 农历带的高度：从时钟矩形底往下取这么高，足够罩住整行字。
// 4 行分配后农历行基线在矩形底 + 93 上下，墨迹落在 66–93 px，所以取 120。
// The almanac band's height, measured down from the clock rectangle's bottom: enough for the line.
// After the four-row split the baseline sits about 93 px below the rect and the ink spans 66–93,
// so the band takes 120.
const ALMANAC_BAND_HEIGHT = 120;

// 跨日两拍用的固定名言：名言按天换，锁住它才能保证「其余不变」。
// The fixed quote for the two-tick day-boundary case: quotes change per day, so pin it to keep
// everything but the date equal.
const FIXED_QUOTE = { text: "慢慢来，比较快", author: "手写" };

// 解一帧 PNG 成 RGBA 像素，供截带与逐像素比对用。
// Decode one frame PNG into RGBA pixels for band and per-pixel comparisons.
async function pixelsOf(bytes: Uint8Array): Promise<Uint8ClampedArray> {
  const image = await loadImage(Buffer.from(bytes));
  const canvas = createCanvas(CLOCK_BOARD.width, CLOCK_BOARD.height);
  const context = canvas.getContext("2d");
  context.drawImage(image, 0, 0);
  return context.getImageData(0, 0, CLOCK_BOARD.width, CLOCK_BOARD.height).data;
}

// 一块矩形里最暗的通道值；255 表示整块全白。/ The darkest channel value in a rectangle; 255 is all white.
function darkestIn(data: Uint8ClampedArray, x: number, y: number, width: number, height: number): number {
  let darkest = 255;
  for (let row = y; row < y + height; row += 1) {
    for (let column = x; column < x + width; column += 1) {
      const at = (row * CLOCK_BOARD.width + column) * 4;
      darkest = Math.min(darkest, data[at]!, data[at + 1]!, data[at + 2]!, data[at + 3]!);
    }
  }
  return darkest;
}

test("农历行：跨日帧变了，第二拍照推", async () => {
  const gate = newPushGate();
  const rig = gateRig();
  rig.config.clock.quote = FIXED_QUOTE;

  assert.deepEqual(await runOnce(rig.deps, gate), { status: "pushed", pages: 1 });
  const firstFingerprint = gate.fingerprint;
  rig.clock.value += DAY_MS;
  assert.deepEqual(await runOnce(rig.deps, gate), { status: "pushed", pages: 1 });
  assert.equal(rig.calls.length, 2);

  // 证明变化来自农历那一行：帧字节与指纹都变了，不是 6 h 兜底在顶。
  // Prove the change comes from the lunar line: both the frame bytes and the fingerprint move,
  // so it is not the six-hour backstop pushing.
  const before = (rig.calls[0]!.pages[0] as PushFrame).bytes;
  const after = (rig.calls[1]!.pages[0] as PushFrame).bytes;
  assert.notDeepEqual([...after], [...before]);
  assert.notEqual(gate.fingerprint, firstFingerprint);
});

test("农历行：同一天 60 s 后内容不变，不推", async () => {
  const gate = newPushGate();
  const rig = gateRig();
  rig.config.clock.quote = FIXED_QUOTE;

  assert.deepEqual(await runOnce(rig.deps, gate), { status: "pushed", pages: 1 });
  rig.clock.value += 60_000;
  assert.deepEqual(await runOnce(rig.deps, gate), { status: "skipped", reason: "unchanged" });
  assert.equal(rig.calls.length, 1);
  assert.equal(rig.probes(), 1);
});

test("农历行：帧里左栏那块真有农历，去掉 almanac 就全白", async () => {
  const config = testConfig({ source: "clock" });
  config.clock.quote = FIXED_QUOTE;
  const { push, calls } = pushWith(async () => OK_ONE_PAGE);
  const outcome = await runOnce({
    config,
    render: () => assert.fail("render 不该被调用 / render must not be called"),
    push,
    now: () => CLOCK_NOW,
    weather: async () => FAKE_WEATHER,
  });
  assert.deepEqual(outcome, { status: "pushed", pages: 1 });

  const rect = clockBoardRect(clockInput(config, CLOCK_NOW, FAKE_WEATHER));
  const bandTop = rect.y + rect.height;

  // 推送帧：矩形下方那条带里有墨。/ The pushed frame carries ink in the band under the rectangle.
  const painted = await pixelsOf((calls[0]!.pages[0] as PushFrame).bytes);
  const darkest = darkestIn(painted, rect.x, bandTop, CLOCK_BOARD.leftWidth, ALMANAC_BAND_HEIGHT);
  assert.ok(
    darkest < 255,
    `农历带里应该有字 / the almanac band should carry glyphs: darkest ${darkest}`,
  );

  // 同一份输入把农历清空：那块全白，证明墨确实来自农历行。
  // 空数组与完全不传逐字节相同（clock.test.ts 有这一条），所以拿空数组当对照合法。
  // The same input with the lunar line cleared: the band stays white, which proves the ink is it.
  // An empty array paints byte for byte what an absent field does (clock.test.ts says so), so the
  // empty array is a valid contrast here.
  const bare = paintClockBoard({ ...clockInput(config, CLOCK_NOW, FAKE_WEATHER), almanac: [] });
  let bareDarkest = 255;
  for (let row = bandTop; row < bandTop + ALMANAC_BAND_HEIGHT; row += 1) {
    for (let column = rect.x; column < rect.x + CLOCK_BOARD.leftWidth; column += 1) {
      bareDarkest = Math.min(bareDarkest, bare[row * CLOCK_BOARD.width + column]!);
    }
  }
  assert.equal(bareDarkest, 255, `不带农历时那块应全白 / the band should be white without it: ${bareDarkest}`);
});

test("农历行：预览与推送帧除时钟矩形外逐字节相同", async () => {
  const config = defaultConfig();
  config.push.source = "clock";
  config.clock.quote = FIXED_QUOTE;
  const dir = await mkdtemp(join(tmpdir(), "readpico-almanac-"));
  const configPath = join(dir, "dashboard.json");
  await saveConfig(configPath, config);

  const app = await buildApp({
    configPath,
    auth: { password: null, trustLocalhost: true, trustLan: false },
    now: () => CLOCK_NOW,
    weather: async () => FAKE_WEATHER,
  });
  try {
    const preview = await app.inject({ method: "GET", url: "/api/preview.png" });
    assert.equal(preview.statusCode, 200);

    const { push, calls } = pushWith(async () => OK_ONE_PAGE);
    const outcome = await runOnce({
      config,
      render: () => assert.fail("render 不该被调用 / render must not be called"),
      push,
      now: () => CLOCK_NOW,
      weather: async () => FAKE_WEATHER,
    });
    assert.deepEqual(outcome, { status: "pushed", pages: 1 });

    const previewPixels = await pixelsOf(new Uint8Array(preview.rawPayload));
    const pushPixels = await pixelsOf((calls[0]!.pages[0] as PushFrame).bytes);
    const rect = clockBoardRect(clockInput(config, CLOCK_NOW, FAKE_WEATHER));

    // 只有时钟矩形不同（预览画了时间，推送帧留白），矩形之外逐像素比。
    // Only the clock rectangle differs (the preview paints the time, the pushed frame leaves it
    // blank), so every pixel outside it has to match.
    let compared = 0;
    for (let row = 0; row < CLOCK_BOARD.height; row += 1) {
      const insideRows = row >= rect.y && row < rect.y + rect.height;
      for (let column = 0; column < CLOCK_BOARD.width; column += 1) {
        const inside = insideRows && column >= rect.x && column < rect.x + rect.width;
        if (inside) continue;
        const at = (row * CLOCK_BOARD.width + column) * 4;
        if (
          previewPixels[at] !== pushPixels[at] ||
          previewPixels[at + 1] !== pushPixels[at + 1] ||
          previewPixels[at + 2] !== pushPixels[at + 2]
        ) {
          assert.fail(
            `预览与推送帧在 (${column},${row}) 不同 / preview and push differ at ${column},${row}`,
          );
        }
        compared += 1;
      }
    }
    assert.ok(compared > 0, "矩形之外应当真的比过像素 / pixels outside the rectangle were compared");
  } finally {
    await app.close();
  }
});

test("农历行：超出 1900–2100 时没有段可画，帧与不传 almanac 一致", async () => {
  // 2101 年找一个农历、节日、节气、倒数都不命中的日子：段为空，框里什么都不画。
  // A 2101 day that hits no lunar date, festival, term or countdown: the segments stay empty and
  // nothing is painted.
  let probe: { year: number; month: number; day: number } | null = null;
  for (let month = 1; month <= 12 && probe === null; month += 1) {
    for (let day = 1; day <= 28 && probe === null; day += 1) {
      if (almanacSegments(almanacFor(2101, month, day)).length === 0) probe = { year: 2101, month, day };
    }
  }
  assert.ok(probe !== null, "2101 年应存在一个没有农历文案的日子 / 2101 should have a day with no line");

  const config = testConfig({ source: "clock" });
  config.clock.quote = FIXED_QUOTE;
  const now = Date.UTC(probe!.year, probe!.month - 1, probe!.day, 3, 4, 5);
  const { push, calls } = pushWith(async () => OK_ONE_PAGE);
  const outcome = await runOnce({
    config,
    render: () => assert.fail("render 不该被调用 / render must not be called"),
    push,
    now: () => now,
    weather: async () => FAKE_WEATHER,
  });
  assert.deepEqual(outcome, { status: "pushed", pages: 1 });

  // 推送帧与「不传 almanac」的同一帧逐像素相同：没有可画的段，画面与之前一致。
  // The pushed frame matches the same frame rendered without almanac pixel for pixel: nothing to
  // paint, so the picture is what it was before.
  const painted = await pixelsOf((calls[0]!.pages[0] as PushFrame).bytes);
  const bare = paintClockBoard(clockInput(config, now, FAKE_WEATHER));
  for (let row = 0; row < CLOCK_BOARD.height; row += 1) {
    for (let column = 0; column < CLOCK_BOARD.width; column += 1) {
      const at = (row * CLOCK_BOARD.width + column) * 4;
      if (painted[at] !== bare[row * CLOCK_BOARD.width + column]!) {
        assert.fail(`第 ${row} 行第 ${column} 列不同 / differs at ${column},${row}`);
      }
    }
  }
});

/* ---- 任务快照 / The task snapshot ---- */

// 快照里的两条：一条到期今天（字串只有日期，按本地 0 点算作带时刻），一条到期昨天；
// 只有到期今天那条落在 taskPlan 的窗口里，昨天那条跨天逾期已经不显示。
// The snapshot's two rows: one due today (a date-only string, so its deadline is local midnight)
// and one due yesterday; only today's falls inside taskPlan's window, yesterday's expired.
const SNAPSHOT_ITEMS: TaskSnapshot["items"] = [
  { text: "交报告", due: "2026-01-15", allDay: false, done: false },
  { text: "还书", due: "2026-01-14", allDay: false, done: false },
];

// 一份快照：条目固定，采集时刻由用例给。
// One snapshot: fixed rows, with the collection moment supplied by the case.
function snapshotAt(collectedAt: number): TaskSnapshot {
  return {
    collectedAt,
    listName: "提醒事项",
    items: SNAPSHOT_ITEMS.map((item) => ({ ...item })),
  };
}

// 快照条目该被筛出来的那份计划：直接把同一批条目交给 taskPlan，与调度器同一条规则。
// The plan the snapshot rows should yield: the same rows go to taskPlan, the same rule the
// scheduler uses.
function snapshotPlan(): ReturnType<typeof taskPlan> {
  return taskPlan(SNAPSHOT_ITEMS, CLOCK_NOW, "Asia/Shanghai");
}

// 推送帧解成灰度，与 paintClockBoard 的输出同尺寸，便于逐像素比。
// Decodes a pushed frame into gray at paintClockBoard's size, so pixels can be compared.
async function grayOfBytes(bytes: Uint8Array): Promise<Uint8Array> {
  const data = await pixelsOf(bytes);
  const gray = new Uint8Array(CLOCK_BOARD.width * CLOCK_BOARD.height);
  for (let at = 0; at < gray.length; at += 1) gray[at] = data[at * 4]!;
  return gray;
}

// 两张灰度帧里不同的像素数：0 表示逐像素相同。
// How many pixels differ between two gray frames; 0 means they match pixel for pixel.
function differingPixels(left: Uint8Array, right: Uint8Array): number {
  let count = 0;
  for (let at = 0; at < left.length; at += 1) if (left[at] !== right[at]) count += 1;
  return count;
}

// 断言推送帧与「同一份输入 + 这份 plan」画出来的一帧逐像素相同：标题与任务行因此被锁住。
// Asserts the pushed frame matches the frame painted from the same input with this plan, which pins
// the heading and the task rows.
async function assertPlanPainted(frame: PushFrame, config: AppConfig, plan: ReturnType<typeof todayPlan>): Promise<void> {
  const expected = paintClockBoard({ ...clockInput(config, CLOCK_NOW, FAKE_WEATHER), plan });
  const actual = await grayOfBytes(frame.bytes);
  assert.equal(
    differingPixels(actual, expected),
    0,
    "帧应与期望的计划逐像素相同 / the frame should match the expected plan pixel for pixel",
  );
}

test("任务快照：有快照时看板用快照条目，不看 config.dashboard", async () => {
  const config = testConfig({ source: "clock" });
  config.clock.quote = FIXED_QUOTE;
  // 配置里放一份不相干的清单：帧里的计划若来自它，下面的逐像素比对就过不了。
  // The config carries an unrelated checklist: a plan taken from it would fail the comparison below.
  config.dashboard.blocks = [{ type: "list", items: [{ text: "配置里的活", due: "2026-01-15" }] }];

  const { push, calls } = pushWith(async () => OK_ONE_PAGE);
  const outcome = await runOnce({
    config,
    render: () => assert.fail("render 不该被调用 / render must not be called"),
    push,
    now: () => CLOCK_NOW,
    weather: async () => FAKE_WEATHER,
    tasks: async () => snapshotAt(CLOCK_NOW),
  });
  assert.deepEqual(outcome, { status: "pushed", pages: 1 });
  assert.equal(calls.length, 1);

  const plan = snapshotPlan();
  assert.equal(plan.heading, "今日 · 1 项");
  assert.deepEqual(
    plan.shown.map((row) => row.text),
    ["交报告"],
  );
  await assertPlanPainted(calls[0]!.pages[0] as PushFrame, config, plan);
});

test("任务快照：collectedAt 超 30 min 标题带「数据过期」，未超不带", async () => {
  const config = testConfig({ source: "clock" });
  config.clock.quote = FIXED_QUOTE;
  const plan = snapshotPlan();

  for (const [age, isStale] of [
    [10 * 60 * 1000, false],
    [STALE_MS, false],
    [STALE_MS + 1, true],
  ] as const) {
    const { push, calls } = pushWith(async () => OK_ONE_PAGE);
    const outcome = await runOnce({
      config,
      render: () => assert.fail("render 不该被调用 / render must not be called"),
      push,
      now: () => CLOCK_NOW,
      weather: async () => FAKE_WEATHER,
      tasks: async () => snapshotAt(CLOCK_NOW - age),
    });
    assert.deepEqual(outcome, { status: "pushed", pages: 1 });

    // 只追加后缀，前缀仍是 taskPlan 自己那一句。
    // Only the suffix is appended; the prefix stays taskPlan's own line.
    const expected = isStale ? { ...plan, heading: `${plan.heading}（数据过期）` } : plan;
    await assertPlanPainted(calls[0]!.pages[0] as PushFrame, config, expected);
  }
});

test("任务快照：tasks 抛错、返回 null 或未注入时退回 config.dashboard", async () => {
  const config = testConfig({ source: "clock" });
  config.clock.quote = FIXED_QUOTE;
  config.dashboard.blocks = [{ type: "list", items: [{ text: "配置里的活", due: "2026-01-15", done: false }] }];
  const plan = todayPlan(config.dashboard.blocks, CLOCK_NOW, "Asia/Shanghai");
  assert.equal(plan.heading, "今日 · 1 项");

  const injected: Array<RunDeps["tasks"]> = [
    async () => {
      throw new Error("EACCES: 读不了 / unreadable");
    },
    async () => null,
    undefined,
  ];
  for (const tasks of injected) {
    const { push, calls } = pushWith(async () => OK_ONE_PAGE);
    const outcome = await runOnce({
      config,
      render: () => assert.fail("render 不该被调用 / render must not be called"),
      push,
      now: () => CLOCK_NOW,
      weather: async () => FAKE_WEATHER,
      tasks,
    });
    assert.deepEqual(outcome, { status: "pushed", pages: 1 });
    await assertPlanPainted(calls[0]!.pages[0] as PushFrame, config, plan);
  }
});
