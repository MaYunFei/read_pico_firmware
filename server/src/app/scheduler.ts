/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：推送调度：「到点没有」的纯判定、跑一次的编排、以及可 start/stop 的定时器。
 * 渲染、读图与推送都由调用方注入，本文件不联网、不启动 HTTP 服务、除注入的 now 之外不读时钟。
 *
 * English: Push scheduling: the due check, the once-through orchestration and a start/stop
 * timer. Rendering, image loading and pushing are injected; this file does no networking, starts
 * no HTTP server, and reads no clock but the injected one.
 *
 * 冻结：失败也更新 lastAttemptAt，弱网时不会每一拍都去打设备；改这个取舍就是改调度语义。
 * Frozen: A failed attempt still moves lastAttemptAt so a weak link is not hammered every tick;
 * changing that trade-off changes what the scheduler means.
 */

import type { DeviceTarget, PushFrame, PushOptions, PushResult } from "../device/client.js";
import type { DashboardDocument } from "../render/document.js";
import {
  CLOCK_BOARD,
  clockBoardRect,
  paintClockBoard,
  todayPlan,
  type ClockWeather,
} from "../render/clock.js";
import { photoToFrame, quantize16 } from "../render/photo.js";
import { quoteOfDay } from "../render/quotes.js";
import { frameToPng } from "../server/preview.js";
import type { WeatherCity } from "../weather.js";
import type { AppConfig } from "./config.js";

/// 定时器缺省 15 s 看一次表。/ The timer looks at the clock every 15 s by default.
const DEFAULT_TICK_MS = 15000;
/// 时钟看板的时区，与 weather.ts 一致。/ The clock board's time zone, the same as weather.ts.
const CLOCK_TZ = "Asia/Shanghai";

/// 到点没有：首次（lastAttemptAt === 0）也算到点。
export function isDue(now: number, lastAttemptAt: number, intervalMs: number): boolean {
  if (lastAttemptAt <= 0) return true;
  return now - lastAttemptAt >= intervalMs;
}

/// 跑一拍要用到的注入点。/ The injection points one run needs.
export interface RunDeps {
  /// 当前配置：设备地址、节奏与看板文档。/ Current config: address, cadence and document.
  config: AppConfig;
  /// 注入 paintPages，测试里换成假的。/ Injected paintPages; a fake in tests.
  render: (doc: DashboardDocument, opts?: { fontFamily?: string }) => Uint8Array[];
  /// 注入 pushPages，测试里换成假的。/ Injected pushPages; a fake in tests.
  push: (
    target: DeviceTarget,
    pages: readonly (Uint8Array | PushFrame)[],
    opts?: PushOptions,
  ) => Promise<PushResult>;
  /// source === "image" 时用来读图；测试注入假的。/ Reads the image when source is image; a fake in tests.
  loadImage?: (name: string) => Promise<Uint8Array>;
  /// 取天气；返回 null 表示这次没有。抛错由调度器吞掉当 null。
  /// Fetches weather; null means nothing this time. Throws are swallowed into null.
  weather?: (city: WeatherCity) => Promise<ClockWeather | null>;
  /// 当前时间，默认 Date.now。/ Current time, Date.now by default.
  now?: () => number;
}

/// 一拍的结果。`skipped` 不算失败，下一拍再来。/ One tick's outcome; `skipped` is not a failure.
export type RunOutcome =
  | { status: "pushed"; pages: number }
  | { status: "skipped"; reason: "too_soon" | "unreachable" | "not_canvas" }
  | { status: "render_failed"; message: string }
  | { status: "push_failed"; reason: string; message?: string };

// 设备或链路的原因，下一拍照样重试，不记成错误。
// Device or link reasons: the next tick retries, so they are not errors.
const RETRYABLE = ["too_soon", "unreachable", "not_canvas"] as const;

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// 这一拍什么都没做。/ This tick did nothing.
function skipped(): RunOutcome {
  return { status: "skipped", reason: "too_soon" };
}

// source 是 image 时的一页：读图 → 换算成帧 → 量化到 16 级 → 编成 PNG。
// 任何一步失败都往上报，由 runOnce 折成 render_failed，一页都不推。
// One page when source is image: read the file, convert it to a frame, quantise to 16 levels,
// then encode a PNG. A failing step goes up and runOnce folds it into render_failed, pushing
// nothing at all.
async function imagePage(deps: RunDeps): Promise<PushFrame[]> {
  const loadImage = deps.loadImage;
  if (loadImage === undefined) {
    throw new Error(
      "push.source 是 image，但 loadImage 未接线 / push.source is image but loadImage is not wired",
    );
  }
  const name = deps.config.push.image;
  if (name === null || name === "") {
    throw new Error("push.source 是 image，但 push.image 为空 / push.source is image but push.image is empty");
  }
  const bytes = await loadImage(name);
  const gray = quantize16(await photoToFrame(bytes));
  const png = await frameToPng(gray);
  return [{ bytes: new Uint8Array(png), contentType: "image/png" }];
}
// 把字号限进设备头能接的范围；小数一律截掉。
// Clamp a size into what the device header accepts, dropping any fraction.
function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, Math.trunc(value)));
}
// source 是 clock 时的一页：取天气（可缺）→ 定名言 → 算今日计划 → 画横版帧 → 编 PNG，
// 并把设备自走时要的矩形、字号与对时秒缆成 X-Canvas-Clock。天气抛错当没有 weather，不算失败。
// One page when source is clock: optional weather, then the quote, today's plan, the landscape
// frame and its PNG, plus the rect, sizes and UTC second the device needs for its own clock.
// A throwing weather fetch counts as no weather rather than a failure.
async function clockPage(deps: RunDeps): Promise<{ pages: PushFrame[]; clock: string }> {
  const now = (deps.now ?? Date.now)();
  let weather: ClockWeather | null = null;
  if (deps.weather !== undefined) {
    try {
      weather = await deps.weather(deps.config.clock.city);
    } catch {
      weather = null;
    }
  }
  const quote = deps.config.clock.quote ?? quoteOfDay(now, CLOCK_TZ);
  const plan = todayPlan(deps.config.dashboard.blocks, now, CLOCK_TZ);
  const input = { now, timezone: CLOCK_TZ, weather, quote, plan, paintClock: false };
  const frame = paintClockBoard(input);
  // 横版与竖版的像素总数相同（1216×684 == 684×1216），宽高写错不会抛错，只会编出一张花屏。
  // Landscape and portrait share the same pixel count, so a wrong size here never throws.
  const png = await frameToPng(frame, "gray", CLOCK_BOARD.width, CLOCK_BOARD.height);
  const rect = clockBoardRect(input);
  const clock = [
    rect.x,
    rect.y,
    rect.width,
    rect.height,
    clamp(rect.timePx, 8, 255),
    clamp(rect.datePx, 8, 255),
    clamp(rect.dateGap, 0, 255),
    Math.floor(now / 1000),
  ].join(",");
  return { pages: [{ bytes: new Uint8Array(png), contentType: "image/png" }], clock };
}

/// 跑一次：按内容源出帧 → 推送，把三种失败都折成 outcome，绝不抛。
export async function runOnce(deps: RunDeps): Promise<RunOutcome> {
  let pages: readonly (Uint8Array | PushFrame)[];
  let clock: string | undefined;
  try {
    const source = deps.config.push.source;
    if (source === "image") {
      pages = await imagePage(deps);
    } else if (source === "clock") {
      const made = await clockPage(deps);
      pages = made.pages;
      clock = made.clock;
    } else {
      pages = deps.render(deps.config.dashboard);
    }
  } catch (error) {
    return { status: "render_failed", message: describe(error) };
  }

  let result: PushResult;
  try {
    result = await deps.push(
      { host: deps.config.device.host, port: deps.config.device.port },
      pages,
      { minIntervalMs: deps.config.push.intervalMs, persist: deps.config.push.persist, clock },
    );
  } catch (error) {
    // pushPages 本身不抛；注入的实现抛了也折成失败，不让异常漏给定时器。
    // pushPages does not throw; a throwing injection still becomes a failure instead of an escaping exception.
    return { status: "push_failed", reason: "threw", message: describe(error) };
  }

  if (result.ok) return { status: "pushed", pages: result.pages };
  const reason = result.reason;
  if ((RETRYABLE as readonly string[]).includes(reason)) {
    return { status: "skipped", reason: reason as "too_soon" | "unreachable" | "not_canvas" };
  }
  return result.message === undefined
    ? { status: "push_failed", reason }
    : { status: "push_failed", reason, message: result.message };
}

/// 定时器的注入点：在 RunDeps 之上加定时器与结果回调（`now` 在 RunDeps 上）。
/// The timer's injection points: RunDeps plus the timer and the outcome callback; `now` lives on
/// RunDeps.
export interface SchedulerDeps extends RunDeps {
  /// 实际起定时器；返回停止函数。/ Really starts a timer; returns its stop function.
  setInterval?: (fn: () => void, ms: number) => () => void;
  onOutcome?: (outcome: RunOutcome) => void;
}

/// 可 start/stop 的调度器。/ A scheduler that can be started and stopped.
export interface Scheduler {
  tick(): Promise<RunOutcome>;
  start(): void;
  stop(): void;
  lastAttemptAt(): number;
}

// 宿主定时器：返回值就是停止函数，与注入的约定一致。
// The host timer, whose returned handle is the stop function the injection promises.
function hostInterval(fn: () => void, ms: number): () => void {
  const handle = setInterval(fn, ms);
  return () => clearInterval(handle);
}

/// 定时器本身：到点才跑，跑的时候不重入（上一拍还在跑就跳过这一拍）。
export function createScheduler(deps: SchedulerDeps, tickMs: number = DEFAULT_TICK_MS): Scheduler {
  const now = deps.now ?? Date.now;
  const every = deps.setInterval ?? hostInterval;
  // 上次尝试时间；0 表示还没跑过，因此首拍一定到点。
  // Last attempt time; 0 means never ran, so the first tick is always due.
  let lastAttempt = 0;
  let running = false;
  let stopped = false;
  let stopTimer: (() => void) | null = null;

  async function tick(): Promise<RunOutcome> {
    // 停过或上一拍还在跑：这一拍什么都不做，`too_soon` 只表示「本次没跑」。
    // Stopped, or the previous tick is still running: this tick does nothing; `too_soon` only means "did not run".
    if (stopped || running) return skipped();
    if (!isDue(now(), lastAttempt, deps.config.push.intervalMs)) return skipped();

    running = true;
    // 成败都记这一次尝试，避免弱网时每 15 s 打一次设备。
    // The attempt counts either way, so a weak link is not hit every 15 s.
    const outcome = await runOnce(deps).finally(() => {
      running = false;
      lastAttempt = now();
    });
    deps.onOutcome?.(outcome);
    return outcome;
  }

  function onTimer(): void {
    // 定时器路径不能有未处理的拒绝；tick 已把渲染与推送的失败折成 outcome，
    // 走到这里说明 onOutcome 自己抛了，丢掉它，别让回调把进程带崩。
    // The timer path must not leave a rejection unhandled: tick already folds render and push
    // failures into outcomes, so reaching here means onOutcome threw; drop it rather than let
    // a callback take the process down.
    void tick().catch(() => undefined);
  }

  return {
    tick,
    start(): void {
      if (stopped || stopTimer !== null) return;
      stopTimer = every(onTimer, tickMs);
    },
    stop(): void {
      stopped = true;
      if (stopTimer === null) return;
      stopTimer();
      stopTimer = null;
    },
    lastAttemptAt(): number {
      return lastAttempt;
    },
  };
}
