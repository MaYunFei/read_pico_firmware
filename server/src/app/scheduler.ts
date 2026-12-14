/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：推送调度：「到点没有」的纯判定、跑一次的编排、内容指纹门控、以及可 start/stop 的定时器。
 * 指纹没变就不推，每 6 h 兜底一次；渲染、读图与推送都由调用方注入，本文件不联网、不启动 HTTP
 * 服务、除注入的 now 之外不读时钟。
 *
 * English: Push scheduling: the due check, the once-through orchestration, content fingerprint
 * gating and a start/stop timer. An unchanged fingerprint pushes nothing, with a six-hour
 * backstop. Rendering, image loading and pushing are injected; this file does no networking, starts
 * no HTTP server, and reads no clock but the injected one.
 *
 * 冻结：失败也更新 lastAttemptAt，弱网时不会每一拍都去打设备；改这个取舍就是改调度语义。
 * Frozen: A failed attempt still moves lastAttemptAt so a weak link is not hammered every tick;
 * changing that trade-off changes what the scheduler means.
 */

import { createHash } from "node:crypto";

import type {
  DeviceTarget,
  PushFrame,
  PushOptions,
  PushResult,
  StateRead,
} from "../device/client.js";
import type { DashboardDocument } from "../render/document.js";
import {
  CLOCK_BOARD,
  clockBoardRect,
  paintClockBoard,
  todayPlan,
  type ClockWeather,
} from "../render/clock.js";
import { almanacFor, almanacSegments } from "../render/lunar.js";
import { photoToFrame, quantize16 } from "../render/photo.js";
import { quoteOfDay } from "../render/quotes.js";
import { frameToPng } from "../server/preview.js";
import type { WeatherCity } from "../weather.js";
import type { AppConfig } from "./config.js";
import { planFromSnapshot } from "./taskplan.js";
import type { TaskSnapshot } from "./tasks.js";

/// 定时器缺省 15 s 看一次表。/ The timer looks at the clock every 15 s by default.
const DEFAULT_TICK_MS = 15000;
/// 时钟看板的时区，与 weather.ts 一致。/ The clock board's time zone, the same as weather.ts.
const CLOCK_TZ = "Asia/Shanghai";

// 东八区的日历日：农历与节日按日算，跨时区时不能拿 UTC 的日子。
// The UTC+8 calendar day: the lunar line is per day, so UTC's day would be wrong.
function clockDay(now: number): { year: number; month: number; day: number } {
  const text = new Intl.DateTimeFormat("en-CA", {
    timeZone: CLOCK_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(now));
  const [year, month, day] = text.split("-").map((part) => Number(part));
  return { year: year!, month: month!, day: day! };
}

/// 内容没变也至少这么久推一次：设备的 RTC 靠推送里的 utc 校准，太稀疏就会漂。
/// Even unchanged content is pushed this often: the device's RTC is calibrated by the pushed utc.
const CALIBRATE_MS = 6 * 60 * 60 * 1000;

/// 跨拍保留的门控状态：上一次推送的内容指纹与成功时间。
/// The gate's keepsake across ticks: the last pushed fingerprint and when it succeeded.
export interface PushGate {
  fingerprint: string;
  pushedAt: number;
}

export function newPushGate(): PushGate {
  return { fingerprint: "", pushedAt: 0 };
}

/// 到点没有：首次（lastAttemptAt === 0）也算到点。
export function isDue(now: number, lastAttemptAt: number, intervalMs: number): boolean {
  if (lastAttemptAt <= 0) return true;
  return now - lastAttemptAt >= intervalMs;
}

/// 推送健康度：连续失败拍数与最后一次「确认与设备内容一致」的时刻。
/// Push health: the run of failed ticks and when the content was last confirmed in sync.
export interface PushHealth {
  /// 连续失败了几拍；推成功一次或探活确认一次 `unchanged` 就归零。
  /// How many ticks failed in a row; one successful push or one `unchanged` probe clears it.
  consecutiveFailures: number;
  /// 最后一次确认与设备内容一致的时刻（`pushed` 与 `skipped: unchanged` 都算）；
  /// 0 表示进程起来后还没确认过。`skipped: too_soon` 不算，那一拍没接触设备。
  /// When the content was last confirmed in sync (both `pushed` and `skipped: unchanged` count);
  /// 0 means nothing has been confirmed since start. `skipped: too_soon` does not count, that tick
  /// never touched the device.
  lastInSyncAt: number;
}
/// 连续失败多少拍算降级。/ How many failures in a row count as degraded.
const DEGRADED_FAILURES = 3;
/// 距上次确认同步多少倍间隔算太久没更新。/ How many intervals since the last confirmed sync count as stale.
const DEGRADED_STALE_FACTOR = 5;
/// 是否该在网页上报降级：连续失败够多，或太久没与设备确认同步。
/// Whether the page should report degraded: enough failures in a row, or too long since the last sync.
export function isDegraded(
  health: PushHealth,
  now: number,
  intervalMs: number,
  failureThreshold: number = DEGRADED_FAILURES,
  staleFactor: number = DEGRADED_STALE_FACTOR,
): boolean {
  if (health.consecutiveFailures >= failureThreshold) return true;
  // 刚开机还没确认过不算降级；间隔不成立时也没有「太久」可谈，两者都只看失败数。
  // A process that has confirmed nothing yet is not degraded, and without an interval there is no
  // "too long", so both cases rest on the failure count alone.
  if (health.lastInSyncAt <= 0) return false;
  if (intervalMs <= 0) return false;
  return now - health.lastInSyncAt >= intervalMs * staleFactor;
}

/// 把一拍的结果记到健康度上，返回新的健康度；不改入参。
/// Applies one tick's outcome to the health and returns the new value; the input is not mutated.
// 按结局记账：推成功与「内容没变的探活成功」都证明设备在线且内容一致，归零并记时刻；真失败与
// 「设备/链路不可达」各加一；`too_soon` 说明这一拍根本没接触设备，既不算失败也不证明同步，故不动。
// Records one outcome: a successful push and a successful `unchanged` probe both prove the device is
// online with the content in sync, so they clear the run and stamp the time; a real failure and an
// unreachable device or link each add one; `too_soon` never touched the device, so it neither counts
// as a failure nor proves a sync, and changes nothing.
export function applyOutcome(health: PushHealth, outcome: RunOutcome, now: number): PushHealth {
  if (outcome.status === "pushed") return { consecutiveFailures: 0, lastInSyncAt: now };
  if (outcome.status === "skipped") {
    // `unchanged` 之前已经探活成功（设备可读、在画布页），所以它是一份接触成功的证据。
    // An `unchanged` tick already passed the probe (the device is readable and on the canvas page),
    // so it is evidence of a successful contact.
    if (outcome.reason === "unchanged") return { consecutiveFailures: 0, lastInSyncAt: now };
    if (outcome.reason === "unreachable" || outcome.reason === "not_canvas") {
      return { consecutiveFailures: health.consecutiveFailures + 1, lastInSyncAt: health.lastInSyncAt };
    }
    // 这一拍不改健康度（`too_soon`），原样返回。
    // This tick changes nothing (`too_soon`), so the input comes back as is.
    return health;
  }
  return { consecutiveFailures: health.consecutiveFailures + 1, lastInSyncAt: health.lastInSyncAt };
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
  /// 取任务快照；null 表示没有快照。抛错由调度器吞成 null。
  /// Fetches the task snapshot; null means none. Throws are swallowed into null.
  tasks?: () => Promise<TaskSnapshot | null>;
  /// 探活：只在跳过推送的那一拍用，找「设备重启后没帧」与离线状态。
  /// Probe, used only on a skipped tick: catches a freshly rebooted device and reports offline.
  probe?: (target: DeviceTarget) => Promise<StateRead>;
  /// 当前时间，默认 Date.now。/ Current time, Date.now by default.
  now?: () => number;
}

/// 一拍的结果。`skipped` 不算失败，下一拍再来。/ One tick's outcome; `skipped` is not a failure.
export type RunOutcome =
  | { status: "pushed"; pages: number }
  | { status: "skipped"; reason: "too_soon" | "unreachable" | "not_canvas" | "unchanged" }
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

// 一组帧的内容指纹：先把头部内容拼进去（没有就是空串，不增一个字节，其余来源的指纹与以前逐位相同），
// 再把每页字节依次拼进同一个 sha1。时钟头里的几何量与字体名进不了帧，只能靠这里让指纹跟着变。
// The content fingerprint of a set: the header content first (empty when there is none, which adds
// no byte and leaves every other source's fingerprint bit-identical), then every page's bytes fed
// into one sha1 in order. The clock header's geometry and font name never enter a frame, so only
// this makes the fingerprint follow them.
function fingerprintOf(pages: readonly Uint8Array[], header?: string): string {
  const hash = createHash("sha1");
  hash.update(header ?? "");
  for (const page of pages) hash.update(page);
  return hash.digest("hex");
}

// 这一拍准备好的东西：帧、可选的时钟头与内容指纹。
// What one tick prepared: the frames, an optional clock header and the content fingerprint.
interface Prepared {
  pages: PushFrame[];
  /// 只有时钟源有：`x,y,w,h,time_px,date_px,date_gap,utc[,font]`。
  /// Only the clock source has it: `x,y,w,h,time_px,date_px,date_gap,utc[,font]`.
  clock?: string;
  /// 内容指纹（时钟头的几何量与字体名 + 出帧字节的 sha1）：不含时间，因为时间已不画进帧，
  /// 头部里的 utc 秒也不进指纹。
  /// The content fingerprint (the clock header's geometry and font name plus the frame bytes' sha1):
  /// the time is not in it, because the time is no longer painted into the frame, and neither is
  /// the header's utc second.
  fingerprint: string;
}

// source 是 image 时的一页：读图 → 换算成帧 → 量化到 16 级 → 编成 PNG。
// 任何一步失败都往上报，由 runOnce 折成 render_failed，一页都不推。
// One page when source is image: read the file, convert it to a frame, quantise to 16 levels,
// then encode a PNG. A failing step goes up and runOnce folds it into render_failed, pushing
// nothing at all.
async function imagePage(deps: RunDeps): Promise<Prepared> {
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
  const frame = new Uint8Array(png);
  return {
    pages: [{ bytes: frame, contentType: "image/png" }],
    fingerprint: fingerprintOf([frame]),
  };
}

// source 是 clock 时的一页：取天气（可缺）→ 定名言 → 算今日计划 → 画横版帧 → 编 PNG。
// 时间与日期不画进帧（矩形留白），改为下发 X-Canvas-Clock，由设备自走时；天气抛错当没有
// weather，不算失败。
// One page when source is clock: optional weather, then the quote, today's plan, the landscape
// frame and its PNG. The time and date are not painted (the rectangle stays blank); they go down
// as X-Canvas-Clock for the device to run itself. A throwing weather fetch counts as no weather
// rather than a failure.
async function clockPage(deps: RunDeps): Promise<Prepared> {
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
  // 任务快照优先：注入了就取一次，取不到或抛错当没有，退回配置里的看板区块（旧行为不变）。
  // The task snapshot wins: one fetch when injected, and a null or a throw falls back to the
  // configured blocks, which is the old behaviour.
  let snapshot: TaskSnapshot | null = null;
  if (deps.tasks !== undefined) {
    try {
      snapshot = await deps.tasks();
    } catch {
      snapshot = null;
    }
  }
  // 有快照走 taskPlan 的三类窗口，没有就退回手填看板的 todayPlan，行为不变；两者共用一个提过的函数。
  // A snapshot goes through taskPlan's three windows, without one the hand-filled board keeps
  // todayPlan so the old behaviour stands; both share the one extracted helper.
  const plan =
    snapshot === null
      ? todayPlan(deps.config.dashboard.blocks, now, CLOCK_TZ)
      : planFromSnapshot(snapshot, now, CLOCK_TZ);
  // 时间与日期留给设备自己画：帧里那块矩形留白，七个几何量加 utc 走 X-Canvas-Clock。
  // 配置了 clock.deviceFont 就在后面追加第九段字体名，没配就不发，设备用当前阅读字体。
  // The time and date are left to the device: the rect stays blank in the frame and its seven
  // geometry numbers plus the utc travel in X-Canvas-Clock. A configured clock.deviceFont appends
  // the font name as a ninth segment; without one nothing is appended and the device keeps using
  // the reading font it already has.
  // 农历行按东八区的那一天算；它变了帧字节就变，指纹门控因此在跨日那一拍自然推送。
  // The lunar line follows the UTC+8 day; when it changes the frame bytes change, so the fingerprint
  // gate pushes on the day boundary on its own.
  const today = clockDay(now);
  const almanac = almanacSegments(almanacFor(today.year, today.month, today.day));
  const input = { now, timezone: CLOCK_TZ, weather, quote, plan, paintClock: false, almanac };
  const rect = clockBoardRect(input);
  const clockFields: (string | number)[] = [
    rect.x,
    rect.y,
    rect.width,
    rect.height,
    rect.timePx,
    rect.datePx,
    rect.dateGap,
    Math.floor(now / 1000),
  ];
  if (deps.config.clock.deviceFont !== null) clockFields.push(deps.config.clock.deviceFont);
  const clock = clockFields.join(",");
  // 指纹只吃内容（七段几何量 + 可选字体名），不吃第 8 段的 utc 秒：那一秒每拍都变，喂进去
  // 门控就每拍必推，设备每 15 s 刷一次整屏。字体名只出现在头部，不喂它改了配置指纹不变。
  // The fingerprint takes the content (the seven geometry numbers plus the optional font name) and
  // not segment 8's utc second: it moves every tick, so hashing it would push every tick and refresh
  // the whole screen every 15 s. The font name lives only in the header, so hashing it is what makes
  // a config change show up on the device.
  const utcAt = 7;
  const clockContent = clockFields.filter((_, at) => at !== utcAt).join(",");
  const frame = paintClockBoard(input);
  // 横版与竖版的像素总数相同（1216×684 == 684×1216），宽高写错不会抛错，只会编出一张花屏。
  // Landscape and portrait share the same pixel count, so a wrong size here never throws.
  const png = await frameToPng(frame, "gray", CLOCK_BOARD.width, CLOCK_BOARD.height);
  return {
    pages: [{ bytes: new Uint8Array(png), contentType: "image/png" }],
    clock,
    // 时钟头的内容也进指纹：字体名只出现在这里，不喂它就改了配置指纹不变、设备不换字体。
    // The clock header's content joins the fingerprint: the font name lives only here, and without
    // it a config change leaves the fingerprint alone and the device keeps the old font.
    fingerprint: fingerprintOf([frame], clockContent),
  };
}

/// 跑一次：按内容源出帧 → 指纹门控 → 推送，把三种失败都折成 outcome，绝不抛。
/// 指纹没变就不推（只探活一次）；距上次成功推送满 6 h 或从未推过时必推。
/// One run: render by content source, gate on the fingerprint, then push, folding the three kinds
/// of failure into outcomes and never throwing. An unchanged fingerprint pushes nothing (it only
/// probes once); six hours since the last success, or no success at all, always pushes.
export async function runOnce(deps: RunDeps, gate: PushGate = newPushGate()): Promise<RunOutcome> {
  let prepared: Prepared;
  try {
    const source = deps.config.push.source;
    if (source === "image") {
      prepared = await imagePage(deps);
    } else if (source === "clock") {
      prepared = await clockPage(deps);
    } else {
      const gray = deps.render(deps.config.dashboard);
      prepared = {
        pages: gray.map((bytes) => ({ bytes, contentType: "image/x-readpico-1bpp" })),
        fingerprint: fingerprintOf(gray),
      };
    }
  } catch (error) {
    return { status: "render_failed", message: describe(error) };
  }

  const now = (deps.now ?? Date.now)();
  const forced = gate.pushedAt === 0 || now - gate.pushedAt >= CALIBRATE_MS;
  if (!forced && prepared.fingerprint === gate.fingerprint) {
    // 内容没变：只探活一次，看设备是不是刚重启（重启后屏上还是状态页，得马上补一帧）。
    // Nothing changed: probe once to catch a just-rebooted device, whose screen is still the status view.
    const target = { host: deps.config.device.host, port: deps.config.device.port };
    let probed: StateRead | null = null;
    if (deps.probe !== undefined) {
      // 探活自己抛错按「没探到」处理，不让异常从 runOnce 漏出去。
      // A throwing probe counts as no probe, so no exception escapes runOnce.
      try {
        probed = await deps.probe(target);
      } catch {
        probed = null;
      }
    }
    if (probed !== null && !probed.ok) return { status: "skipped", reason: "unreachable" };
    if (probed === null || probed.frames !== 0) return { status: "skipped", reason: "unchanged" };
  }

  let result: PushResult;
  try {
    result = await deps.push(
      { host: deps.config.device.host, port: deps.config.device.port },
      prepared.pages,
      {
        minIntervalMs: deps.config.push.intervalMs,
        persist: deps.config.push.persist,
        clock: prepared.clock,
      },
    );
  } catch (error) {
    // pushPages 本身不抛；注入的实现抛了也折成失败，不让异常漏给定时器。
    // pushPages does not throw; a throwing injection still becomes a failure instead of an escaping exception.
    return { status: "push_failed", reason: "threw", message: describe(error) };
  }

  if (result.ok) {
    // 推成功才记账：失败时指纹不落，下一拍还能再试同一份内容。
    // Only a success is recorded: a failure keeps the gate so the next tick retries the same content.
    gate.fingerprint = prepared.fingerprint;
    gate.pushedAt = now;
    return { status: "pushed", pages: result.pages };
  }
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
  // 内容指纹门控跨拍保留；进程重启后归零，因此开机立刻推一次。
  // The content gate survives ticks; it starts empty on process start, so boot pushes at once.
  const gate = newPushGate();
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
    let outcome: RunOutcome = skipped();
    try {
      outcome = await runOnce(deps, gate);
    } finally {
      running = false;
      lastAttempt = now();
    }
    // 健康度不在这里记：它由宿主跨调度器保留，注入的回调自己用 applyOutcome 更新。
    // Health is not recorded here: the host keeps it across schedulers and its callback moves it
    // with applyOutcome.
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
