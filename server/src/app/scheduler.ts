/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：推送调度：「到点没有」的纯判定、跑一次的编排、以及可 start/stop 的定时器。
 * 渲染与推送都由调用方注入，本文件不联网、不启动 HTTP 服务、除注入的 now 之外不读时钟。
 *
 * English: Push scheduling: the due check, the once-through orchestration and a start/stop
 * timer. Rendering and pushing are injected; this file does no networking, starts no HTTP
 * server, and reads no clock but the injected one.
 *
 * 冻结：失败也更新 lastAttemptAt，弱网时不会每一拍都去打设备；改这个取舍就是改调度语义。
 * Frozen: A failed attempt still moves lastAttemptAt so a weak link is not hammered every tick;
 * changing that trade-off changes what the scheduler means.
 */

import type { DeviceTarget, PushOptions, PushResult } from "../device/client.js";
import type { DashboardDocument } from "../render/document.js";
import type { AppConfig } from "./config.js";

/// 定时器缺省 15 s 看一次表。/ The timer looks at the clock every 15 s by default.
const DEFAULT_TICK_MS = 15000;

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
  push: (target: DeviceTarget, pages: Uint8Array[], opts?: PushOptions) => Promise<PushResult>;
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

/// 跑一次：渲染 → 推送，把三种失败都折成 outcome，绝不抛。
export async function runOnce(deps: RunDeps): Promise<RunOutcome> {
  let pages: Uint8Array[];
  try {
    pages = deps.render(deps.config.dashboard);
  } catch (error) {
    return { status: "render_failed", message: describe(error) };
  }

  let result: PushResult;
  try {
    result = await deps.push(
      { host: deps.config.device.host, port: deps.config.device.port },
      pages,
      { minIntervalMs: deps.config.push.intervalMs, persist: deps.config.push.persist },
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

/// 定时器的注入点：在 RunDeps 之上加时钟、定时器与结果回调。
/// The timer's injection points: RunDeps plus the clock, the timer and the outcome callback.
export interface SchedulerDeps extends RunDeps {
  now?: () => number;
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
