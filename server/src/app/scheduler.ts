/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：推送调度：「到点没有」的纯判定、跑一次的编排、内容指纹门控、以及可 start/stop 的定时器。
 * 指纹没变就不推，每 6 h 兜底一次；读图与推送都由调用方注入，本文件不联网、不启动 HTTP
 * 服务、除注入的 now 之外不读时钟。
 *
 * English: Push scheduling: the due check, the once-through orchestration, content fingerprint
 * gating and a start/stop timer. An unchanged fingerprint pushes nothing, with a six-hour
 * backstop. Image loading and pushing are injected; this file does no networking, starts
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
import type { ClockTaskPlan, ClockWeather } from "../render/clock.js";
import { almanacFor, almanacSegments } from "../render/lunar.js";
import type { AlmanacSegment } from "../render/lunar.js";
import { photoToFrame, quantize16 } from "../render/photo.js";
import { quoteOfDay } from "../render/quotes.js";
import type { Quote } from "../render/quotes.js";
import { frameToPng } from "../server/preview.js";
import type { WeatherCity } from "../weather.js";
import type { AppConfig } from "./config.js";
import { planFromSnapshot } from "./taskplan.js";
import type { TaskSnapshot } from "./tasks.js";

/// 定时器缺省 15 s 看一次表。/ The timer looks at the clock every 15 s by default.
const DEFAULT_TICK_MS = 15000;
/// 时钟看板的时区，与 weather.ts 一致。/ The clock board's time zone, the same as weather.ts.
const CLOCK_TZ = "Asia/Shanghai";
/// 单次快照下发的任务条数上限，与设备 `CLOCK_PAYLOAD_MAX_TASKS` 一致。
/// How many task rows one snapshot carries, equal to the device's `CLOCK_PAYLOAD_MAX_TASKS`.
const CLOCK_PAYLOAD_MAX_TASKS = 12;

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
  /// 照片轮播的下一组游标；成功推送一组后才推进。
  /// Cursor of the next photo slideshow group; advances only after a successful push.
  imageCursor: number;
  /// 上一拍成功时用的照片锚点；锚点变化即视为刚重新选图。
  /// The photo anchor used by the last successful push; a changed anchor means a fresh pick.
  imageAnchor: string;
}

export function newPushGate(): PushGate {
  return { fingerprint: "", pushedAt: 0, imageCursor: 0, imageAnchor: "" };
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
  /// 注入 pushPages，测试里换成假的。/ Injected pushPages; a fake in tests.
  push: (
    target: DeviceTarget,
    pages: readonly (Uint8Array | PushFrame)[],
    opts?: PushOptions,
  ) => Promise<PushResult>;
  /// 注入 pushClock，测试里换成假的；source === "clock" 时必须接线。
  /// Injected pushClock, a fake in tests; must be wired when source is clock.
  pushClock?: (
    target: DeviceTarget,
    payload: string,
    opts?: { minIntervalMs?: number; now?: () => number },
  ) => Promise<PushResult>;
  /// source === "image" 时用来读图；测试注入假的。/ Reads the image when source is image; a fake in tests.
  loadImage?: (name: string) => Promise<Uint8Array>;
  /// source === "image" 时列出全部照片 id（新的在前）；测试注入假的。
  /// Lists every photo id when source is image (newest first); a fake in tests.
  listImages?: () => Promise<string[]>;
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

// 一组帧的内容指纹：把每页字节依次拼进同一个 sha1。
// The content fingerprint of a set: every page's bytes fed into one sha1 in order.
function fingerprintOf(pages: readonly Uint8Array[]): string {
  const hash = createHash("sha1");
  for (const page of pages) hash.update(page);
  return hash.digest("hex");
}

// 这一拍准备好的东西：帧或时钟快照与内容指纹。
// What one tick prepared: the frames or the clock snapshot, and the content fingerprint.
interface Prepared {
  pages: PushFrame[];
  /// 只有时钟源有：`POST /clock` 的 JSON 快照正文。
  /// Only the clock source has it: the JSON snapshot body for `POST /clock`.
  clockPayload?: string;
  /// 内容指纹：帧字节的 sha1（时钟源：快照去掉 utc 后的 JSON 的 sha1），不含时间。
  /// The content fingerprint: the frame bytes' sha1 (clock source: the snapshot JSON without utc),
  /// with no time in it.
  fingerprint: string;
  /// 照片组的多页自动翻页间隔；配置为 0 时缺省。
  /// Auto-paging interval of a photo set; omitted when configured as 0.
  slideshowSeconds?: number;
  /// 照片组成功推送后写回的下一组游标。
  /// The next group's cursor written back after a photo set is pushed successfully.
  nextCursor?: number;
  /// 照片组成功推送后写回的锚点。
  /// The photo anchor written back after a photo set is pushed successfully.
  nextAnchor?: string;
}

// 单组照片最多 8 页，与设备一组的页数上限一致。
// A photo group carries at most 8 pages, matching the device's per-set page limit.
const SLIDESHOW_MAX_PAGES = 8;
// 照片帧的横向与竖向尺寸：朝向取自设备 /state 的 orientation。
// Photo frame sizes for landscape and portrait; orientation comes from device /state.
const LANDSCAPE_FRAME = { width: 1216, height: 684 } as const;
const PORTRAIT_FRAME = { width: 684, height: 1216 } as const;

// 确定性 32 位种子伪随机数：shuffle 顺序只由 cursor 与池大小决定，便于指纹与测试。
// Deterministic 32-bit seeded PRNG: the shuffle order depends only on cursor and pool size, which
// keeps fingerprints and tests stable.
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

// 取一组照片 id：顺序按 cursor 切段，随机则按 cursor 的种子洗牌后取前 count 张。
// 锚点在池里时把它作为组基准：随机模式刚选中后的第一拍把锚点放首位。
// Picks one group of photo ids: sequential slices by cursor, shuffle deterministically seeds a
// Fisher-Yates copy from cursor and takes the first count. When the anchor is pooled it becomes
// the group's base; on the fresh tick of a shuffle pick the anchor leads the group.
function pickPhotoGroup(
  pool: readonly string[],
  cursor: number,
  order: "sequential" | "shuffle",
  anchor?: string,
  fresh = false,
): string[] {
  const count = Math.min(SLIDESHOW_MAX_PAGES, pool.length);
  const pooled = anchor !== undefined && anchor !== "" && pool.includes(anchor);
  if (order === "sequential") {
    const base = pooled ? pool.indexOf(anchor!) : 0;
    const start = (base + cursor * count) % pool.length;
    return Array.from({ length: count }, (_, i) => pool[(start + i) % pool.length]!);
  }
  const random = mulberry32((((cursor + 1) * 2654435761) >>> 0) ^ pool.length);
  const shuffled = [...pool];
  for (let i = shuffled.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    const swap = shuffled[i]!;
    shuffled[i] = shuffled[j]!;
    shuffled[j] = swap;
  }
  if (pooled && fresh) {
    return [anchor!, ...shuffled.filter((id) => id !== anchor).slice(0, count - 1)];
  }
  return shuffled.slice(0, count);
}

// source 是 image 时的一组：按游标取最多 8 张 → 逐张读图、换算、量化、编 PNG。
// 任何一步失败都往上报，由 runOnce 折成 render_failed，一页都不推。
// One group when source is image: pick up to 8 photos by cursor, then read, convert, quantise and
// encode each as PNG. A failing step goes up and runOnce folds it into render_failed, pushing
// nothing at all.
async function imagePage(deps: RunDeps, gate: PushGate): Promise<Prepared> {
  const loadImage = deps.loadImage;
  const listImages = deps.listImages;
  if (loadImage === undefined || listImages === undefined) {
    throw new Error(
      "push.source 是 image，但 loadImage / listImages 未接线 / push.source is image but loadImage / listImages is not wired",
    );
  }
  const pool = await listImages();
  if (pool.length === 0) {
    throw new Error("没有照片 / no photos");
  }
  const order = deps.config.push.order;
  // 锚点取自当前配置；只有它在池里才参与组选择，刚选中后的第一拍重置游标。
  // The anchor comes from the live config; only a pooled anchor steers group selection and a
  // freshly picked anchor resets the cursor for its first tick.
  const anchor = deps.config.push.image ?? "";
  const pooled = anchor !== "" && pool.includes(anchor);
  const fresh = pooled && gate.imageAnchor !== anchor;
  const cursor = pooled && fresh ? 0 : gate.imageCursor;
  const ids = pickPhotoGroup(pool, cursor, order, anchor, fresh);
  const target = { host: deps.config.device.host, port: deps.config.device.port };
  let state: StateRead | null = null;
  if (deps.probe !== undefined) {
    // 探活自己抛错按「读不到朝向」处理，回落横版，不让异常漏出 imagePage。
    // A throwing probe counts as an unreadable orientation and falls back to landscape instead
    // of escaping imagePage.
    state = await deps.probe(target).catch(() => null);
  }
  const portrait = state !== null && state.ok && state.orientation === "portrait";
  const { width, height } = portrait ? PORTRAIT_FRAME : LANDSCAPE_FRAME;
  const frames: Uint8Array[] = [];
  const photoFit = deps.config.push.photoFit;
  const rotatePortrait = deps.config.push.rotatePortrait;
  for (const id of ids) {
    const bytes = await loadImage(id);
    const gray = quantize16(
      await photoToFrame(bytes, { width, height, fit: photoFit, rotatePortrait }),
    );
    const png = await frameToPng(gray, "gray", width, height);
    frames.push(new Uint8Array(png));
  }
  const slideshow = deps.config.push.slideshowSeconds;
  // 图组、顺序、翻页间隔、朝向或适配/竖图旋转任一变化都会改变指纹，从而触发下一拍推送。
  // Any change in the group, order, slideshow interval, orientation or fit/portrait rotation moves
  // the fingerprint, so the next tick pushes.
  const meta = new TextEncoder().encode(
    `${ids.join(",")}|${order}|${slideshow}|${width}x${height}|${photoFit}|${rotatePortrait ? 1 : 0}`,
  );
  return {
    pages: frames.map((bytes) => ({ bytes, contentType: "image/png" as const })),
    fingerprint: fingerprintOf([...frames, meta]),
    slideshowSeconds: slideshow > 0 ? slideshow : undefined,
    nextCursor: cursor + 1,
    nextAnchor: anchor,
  };
}

/// 组装一份时钟快照所需的外部件：天气、名言、今日计划、农历段与当前时间。
/// The outside pieces one clock snapshot needs: weather, quote, today's plan, almanac and the time.
export interface ClockSnapshotParts {
  /// 天气；null 表示这次没有。/ Weather; null means none this time.
  weather: ClockWeather | null;
  /// 当日名言；null 表示没有。/ The day's quote; null means none.
  quote: Quote | null;
  /// 今日任务计划。/ Today's task plan.
  plan: ClockTaskPlan;
  /// 当日农历段：首段为农历行，其余连成节日字段。
  /// The day's almanac segments: the first is the lunar line, the rest join into the festival field.
  almanac: readonly AlmanacSegment[];
  /// 当前毫秒时间。/ Current time in milliseconds.
  now: number;
  /// 设备按名加载的卡上字体；null 或未给时快照写空串。
  /// On-card font the device loads by name; null or omitted writes an empty string.
  font?: string | null;
}

/// 组装时钟快照：payload 对象、送给设备的 JSON，以及去掉 utc 的指纹输入。
/// Assemble the clock snapshot: the payload object, the device JSON and the utc-free fingerprint input.
export function buildClockSnapshot(parts: ClockSnapshotParts): {
  payload: Record<string, unknown>;
  json: string;
  contentJson: string;
} {
  const { weather, quote, plan, almanac, now, font } = parts;
  // 农历段单独出一个字段，其余段（节日、节气、倒数）用「 · 」连成节日字段。
  // The lunar segment gets its own field; the rest (festivals, terms, countdowns) join into the
  // festival field with " · ".
  const lunar = almanac[0]?.text ?? "";
  const festival = almanac
    .slice(1)
    .map((segment) => segment.text)
    .join(" · ");
  const payload: Record<string, unknown> = {
    v: 1,
    utc: Math.floor(now / 1000),
    lunar,
    festival,
    font: font ?? "",
    weather:
      weather === null
        ? null
        : {
            symbol: weather.symbol,
            temp: weather.temperature,
            low: weather.low,
            high: weather.high,
            summary: weather.code,
            place: weather.place,
          },
    quote: quote === null ? null : { text: quote.text, author: quote.author ?? "" },
    tasks: {
      total: plan.shown.length + plan.remaining,
      items: plan.shown.slice(0, CLOCK_PAYLOAD_MAX_TASKS).map((task) => ({
        text: task.text,
        due: task.due,
        done: task.done,
        ...(task.state === undefined ? {} : { state: task.state }),
      })),
    },
  };
  // 指纹吃去掉 utc 后的整份内容：utc 每拍都走，喂进去门控就每拍必推，设备每 15 s 重画一次。
  // The fingerprint takes the whole content without utc: utc moves every tick, so hashing it would
  // push every tick and repaint the screen every 15 s.
  const { utc: _utc, ...content } = payload;
  return { payload, json: JSON.stringify(payload), contentJson: JSON.stringify(content) };
}

// source 是 clock 时的一份快照：取天气（可缺）→ 定名言 → 算今日计划 → 组装 JSON。
// 时间与日期不进快照正文之外；天气抛错当没有 weather，不算失败。
// One snapshot when source is clock: optional weather, then the quote, today's plan and the JSON
// body. Time and date live outside the snapshot body besides utc; a throwing weather fetch counts
// as no weather rather than a failure.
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
  // 任务快照：注入了就取一次，取不到或抛错当空快照（今日待办为空）。
  // The task snapshot: one fetch when injected, and a null or a throw counts as an empty snapshot
  // (no tasks due today).
  let snapshot: TaskSnapshot | null = null;
  if (deps.tasks !== undefined) {
    try {
      snapshot = await deps.tasks();
    } catch {
      snapshot = null;
    }
  }
  // 有快照走 taskPlan 的三类窗口，没有就按空快照算，今日待办为空。
  // A snapshot goes through taskPlan's three windows; without one an empty snapshot is used, so
  // nothing is due today.
  const plan = planFromSnapshot(
    snapshot ?? { collectedAt: now, listName: null, items: [] },
    now,
    CLOCK_TZ,
  );
  // 农历行按东八区的那一天算；它变了快照内容就变，指纹门控因此在跨日那一拍自然推送。
  // The lunar line follows the UTC+8 day; when it changes the snapshot content changes, so the
  // fingerprint gate pushes on the day boundary on its own.
  const today = clockDay(now);
  const almanac = almanacSegments(almanacFor(today.year, today.month, today.day));
  const { json, contentJson } = buildClockSnapshot({
    weather,
    quote,
    plan,
    almanac,
    now,
    font: deps.config.clock.deviceFont,
  });
  // 指纹吃去掉 utc 后的整份内容：utc 每拍都走，喂进去门控就每拍必推，设备每 15 s 重画一次。
  // The fingerprint takes the whole content without utc: utc moves every tick, so hashing it would
  // push every tick and repaint the screen every 15 s.
  const fingerprint = createHash("sha1").update(contentJson).digest("hex");
  return {
    pages: [],
    clockPayload: json,
    fingerprint,
  };
}

/// 跑一次：按内容源准备一页 → 指纹门控 → 推送，把三种失败都折成 outcome，绝不抛。
/// 两路：image 走照片 → PNG，其余（含 dashboard）走时钟快照。
/// 指纹没变就不推（只探活一次）；距上次成功推送满 6 h 或从未推过时必推。
/// 手动立即推送（`force`）会绕过指纹门控与客户端限频，重发当前快照并用当前 `utc` 校时。
/// One run: prepare one page by content source, gate on the fingerprint, then push, folding the
/// three kinds of failure into outcomes and never throwing. Two paths: image goes photo to PNG,
/// everything else (dashboard included) goes clock snapshot. An unchanged fingerprint pushes
/// nothing (it only probes once); six hours since the last success, or no success at all, always
/// pushes. A manual immediate push (`force`) bypasses the fingerprint gate and the client rate
/// limit, resending the current snapshot so the device calibrates its clock with the current `utc`.
export async function runOnce(
  deps: RunDeps,
  gate: PushGate = newPushGate(),
  opts?: { force?: boolean },
): Promise<RunOutcome> {
  let prepared: Prepared;
  try {
    const source = deps.config.push.source;
    prepared = source === "image" ? await imagePage(deps, gate) : await clockPage(deps);
  } catch (error) {
    return { status: "render_failed", message: describe(error) };
  }

  const now = (deps.now ?? Date.now)();
  const force = opts?.force === true;
  const forced = force || gate.pushedAt === 0 || now - gate.pushedAt >= CALIBRATE_MS;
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
    // 设备刚重启：帧数与时钟快照数都为 0（缺字段按 0）才补推，任一种有就认为屏上有内容。
    // A freshly rebooted device has neither frames nor clock snapshots (a missing field counts as
    // 0); either kind present means the screen has content.
    const restored = probed === null ? 0 : (probed.frames ?? 0) + (probed.clockFrames ?? 0);
    if (probed === null || restored > 0) return { status: "skipped", reason: "unchanged" };
  }

  const target = { host: deps.config.device.host, port: deps.config.device.port };
  const isClock = prepared.clockPayload !== undefined;
  let result: PushResult;
  try {
    if (prepared.clockPayload !== undefined) {
      if (deps.pushClock === undefined) {
        return {
          status: "render_failed",
          message:
            "push.source 是 clock，但 pushClock 未接线 / push.source is clock but pushClock is not wired",
        };
      }
      result = await deps.pushClock(target, prepared.clockPayload, {
        // 手动强制推送绕过客户端限频，立即送达当前快照。
        // A manual forced push bypasses the client rate limit to deliver the current snapshot now.
        minIntervalMs: force ? 0 : deps.config.push.intervalMs,
        now: deps.now ?? Date.now,
      });
    } else {
      result = await deps.push(target, prepared.pages, {
        // 手动强制推送绕过客户端限频，立即送达当前快照。
        // A manual forced push bypasses the client rate limit to deliver the current snapshot now.
        minIntervalMs: force ? 0 : deps.config.push.intervalMs,
        persist: deps.config.push.persist,
        slideshowSeconds: prepared.slideshowSeconds,
      });
    }
  } catch (error) {
    // push 实现本身不抛；注入的实现抛了也折成失败，不让异常漏给定时器。
    // The push implementations do not throw; a throwing injection still becomes a failure instead of an escaping exception.
    return { status: "push_failed", reason: "threw", message: describe(error) };
  }

  if (result.ok) {
    // 推成功才记账：失败时指纹不落，下一拍还能再试同一份内容。
    // Only a success is recorded: a failure keeps the gate so the next tick retries the same content.
    gate.fingerprint = prepared.fingerprint;
    gate.pushedAt = now;
    // 照片组只有推送成功才推进游标；失败或跳过时下一拍还是同一组。
    // A photo group advances the cursor only after a successful push; a failed or skipped tick
    // keeps the same group for the next one.
    if (prepared.nextCursor !== undefined) gate.imageCursor = prepared.nextCursor;
    // 锚点跟着一起回写；未池化时也照写，使后续锚点变化仍能被识别为重新选图。
    // The anchor is written back too; even an unpooled anchor is stored so a later anchor change
    // is still recognised as a fresh pick.
    gate.imageAnchor = prepared.nextAnchor ?? gate.imageAnchor;
    // 时钟快照一次只发一份，成功统一记 1 页。/ A clock snapshot goes out as one body, so a success reports one page.
    return { status: "pushed", pages: isClock ? 1 : result.pages };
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
  /// 跑一拍；`force` 跳过到点检查并强制重发当前快照。
  /// Runs one tick; `force` skips the due check and forces a resend of the current snapshot.
  tick(force?: boolean): Promise<RunOutcome>;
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

  async function tick(force?: boolean): Promise<RunOutcome> {
    // 停过或上一拍还在跑：这一拍什么都不做，`too_soon` 只表示「本次没跑」。
    // Stopped, or the previous tick is still running: this tick does nothing; `too_soon` only means "did not run".
    if (stopped || running) return skipped();
    // 手动立即推送跳过到点检查；定时拍的 `tick()` 仍按间隔到点才跑。
    // A manual immediate push skips the due check; the timer's `tick()` still runs only when due.
    if (force !== true && !isDue(now(), lastAttempt, deps.config.push.intervalMs)) return skipped();

    running = true;
    // 成败都记这一次尝试，避免弱网时每 15 s 打一次设备。
    // The attempt counts either way, so a weak link is not hit every 15 s.
    let outcome: RunOutcome = skipped();
    try {
      outcome = await runOnce(deps, gate, { force: force === true });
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
