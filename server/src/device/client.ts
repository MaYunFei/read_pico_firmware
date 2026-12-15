/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：设备 HTTP 客户端——探活 `GET /state`，把一组帧（1bpp 直传或 PNG）按 `POST /image` 整组推给
 * 设备，另读一次 `GET /screen` 的位图（要 4bpp，老固件回 1bpp）与远程切朝向的 `PUT /orientation`。
 * 网络与设备侧的失败都折成可判定的原因返回，不抛异常；只有调用方写错（例如传 0 页）才抛。
 * 不管调度、不重试、不打日志，何时再来由调用方决定。
 *
 * English: Device HTTP client: probes `GET /state`, pushes a set of frames (1bpp direct or PNG) to
 * the device through `POST /image`, and also reads the bitmap of `GET /screen` (4bpp asked for, 1bpp
 * from older firmware) and sets the gear through `PUT /orientation`. Network and device-side failures
 * come back as a decidable reason
 * instead of an exception; only caller mistakes (0 pages, say) throw. No scheduling, retry or
 * logging — when to come back is the caller's decision.
 *
 * 冻结：`X-Canvas-Persist: 1` 只在 `opts.persist === true` 时发，且只挂在整组最后一页；
 * 头名与取值取自 docs/PROTOCOL.md 第 3 节，不在此自行扩展。
 * Frozen: `X-Canvas-Persist: 1` goes out only when `opts.persist === true`, and only on the last
 * page of a set; header names and values come from docs/PROTOCOL.md section 3 and are never
 * extended here.
 */

import { BITMAP_BYTES } from "../render/bits.js";

/// 设备端口默认值（明文 HTTP）。/ Default device port (plain HTTP).
const DEFAULT_PORT = 80;
/// 探活的默认超时。/ Default probe timeout.
const DEFAULT_STATE_TIMEOUT_MS = 3000;
/// 读画面的默认超时：一帧 4bpp 约 416 KB，弱网下要比状态读取等更久。
/// Default screen timeout: a 4bpp frame is about 416 KB, and device screen transfer needs longer
/// than state reads on a weak link.
const SCREEN_TIMEOUT_MS = 10000;
/// 推送单页的默认超时。/ Default per-page push timeout.
const DEFAULT_PUSH_TIMEOUT_MS = 8000;
/// 距上次成功推送的最小间隔，取插电限频 CHARGE_PRESENT_MIN_MS。/ Minimum gap since the last accepted set, equal to CHARGE_PRESENT_MIN_MS.
const DEFAULT_MIN_INTERVAL_MS = 60000;
/// 一组最多 8 页。/ At most 8 pages per set.
const MAX_PAGES = 8;
/// PNG 帧的 8 字节文件头。/ The eight-byte PNG file signature.
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
/// PNG 帧的字节上限 2 MiB，与 docs/PROTOCOL.md 的正文上限一致。/ PNG byte cap of 2 MiB, the body limit in docs/PROTOCOL.md.
const MAX_PNG_BYTES = 2 * 1024 * 1024;
/// 时钟快照被拒时，抄进 message 的响应正文上限（字符）。
/// How many characters of a rejected clock snapshot's response text go into the message.
const CLOCK_REJECT_MAX_CHARS = 200;

/// 一页的帧：字节加它自己的 Content-Type。/ One page's frame: bytes plus its own Content-Type.
export interface PushFrame {
  /// 该页正文。/ The page body.
  bytes: Uint8Array;
  /// 该页的 Content-Type；1bpp 直传或 PNG。/ That page's Content-Type: the 1bpp direct payload or PNG.
  contentType: "image/x-readpico-1bpp" | "image/png";
}

/// 设备地址：主机名（或点分地址）加端口。/ Device address: host name (or dotted address) plus port.
export interface DeviceTarget {
  /// 主机名或点分地址。/ Host name or dotted address.
  host: string;
  /// 端口，默认 80。/ Port, 80 by default.
  port?: number;
}

/// 推送失败的原因，全部可判定，不需要读异常文本。/ Every push failure is decidable without reading an exception.
export type PushFailure =
  /// 探活失败：超时、连接被拒，或 `/state` 非 200。/ Probe failed: timeout, refused connection, or a non-200 `/state`.
  | "unreachable"
  /// 设备在线，但当前页面不是画布页。/ The device is up but is not on the Canvas page.
  | "not_canvas"
  /// 距上次成功推送不足 `minIntervalMs`。/ Less than `minIntervalMs` since the last accepted set.
  | "too_soon"
  /// 1bpp 帧不是 104576 字节、PNG 缺文件头或超过 2 MiB，或页数不在 1..8。
  /// A 1bpp frame is not 104576 bytes, a PNG lacks the signature or tops 2 MiB, or the count is
  /// outside 1..8.
  | "bad_payload"
  /// `/image` 返回非 200。/ `/image` answered with something other than 200.
  | "http_error";

/// `GET /state` 的探活结果。/ Result of the `GET /state` probe.
export type StateRead =
  | {
      ok: true;
      /// 当前活跃模式，画布页为 `canvas`。/ Active mode, `canvas` on the Canvas page.
      page: string;
      /// 是否接着 USB 电源。/ Whether USB power is present.
      onUsb: boolean;
      /// 充电态；设备未提供时为空串。/ Charge state; empty when the device does not supply it.
      chargeState: string;
      /// 成功接收的帧数。/ Accepted frames.
      frames: number;
      /// 成功接收的时钟快照数。/ Accepted clock snapshots.
      clockFrames: number;
      /// 设备报的朝向；旧固件缺字段或非法值按 null。
      /// The orientation the device reports; null when older firmware omits it or the value is invalid.
      orientation: "portrait" | "landscape" | null;
      /// 设备当前画布宽（像素）；缺字段或非法值按 0。
      /// Current canvas width in pixels; 0 when the field is missing or invalid.
      width: number;
      /// 设备当前画布高（像素）；缺字段或非法值按 0。
      /// Current canvas height in pixels; 0 when the field is missing or invalid.
      height: number;
    }
  | { ok: false; reason: "unreachable" };

/// 整组推送的选项。/ Options for a whole-set push.
export interface PushOptions {
  /// 是否要求掉电保留；默认 false，定时任务不写闪存。/ Whether a flash write is wanted; false by default.
  persist?: boolean;
  /// 透传 `X-Canvas-Clock`，默认不发。/ Passes `X-Canvas-Clock` through; omitted by default.
  clock?: string;
  /// 多页自动翻页间隔秒（1..86400）；多页组每页都带，单页忽略。
  /// Auto-paging interval in seconds (1..86400); every page of a multi-page set carries it, a
  /// single page ignores it.
  slideshowSeconds?: number;
  /// 距上次成功推送的最小间隔，默认 60000。/ Minimum gap since the last accepted set, 60000 by default.
  minIntervalMs?: number;
  /// 单页推送超时，默认 8000。/ Per-page push timeout, 8000 by default.
  timeoutMs?: number;
  /// 时钟注入点，默认 `Date.now`。/ Clock injection point, `Date.now` by default.
  now?: () => number;
}

/// 整组推送的结果。/ Result of a whole-set push.
export type PushResult =
  | { ok: true; pages: number; elapsedMs: number }
  | { ok: false; reason: PushFailure; status?: number; message?: string };

// 上次整组全部成功的时间戳；null 表示还没有过一次成功。中途失败不更新，下一拍可以立刻重试。
// Timestamp of the last fully accepted set; null until one succeeds. A mid-set failure leaves it
// alone so the next tick may retry at once.
let lastSuccessAt: number | null = null;

// 设备基地址，端口缺省 80。
// The device base URL, port defaulting to 80.
function baseUrl(target: DeviceTarget): string {
  return `http://${target.host}:${target.port ?? DEFAULT_PORT}`;
}

// 错误对象转成一行短文本，放进 message 字段。
// Turns an error into one short line for the message field.
function describe(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") return "timeout";
    return error.message;
  }
  return String(error);
}

/// 探活：`GET /state` 一次，失败一律折成 `unreachable`。
/// Probe: one `GET /state`; any failure folds into `unreachable`.
export async function readState(
  target: DeviceTarget,
  timeoutMs: number = DEFAULT_STATE_TIMEOUT_MS,
): Promise<StateRead> {
  const url = `${baseUrl(target)}/state`;
  let body: unknown;
  try {
    const response = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status !== 200) return { ok: false, reason: "unreachable" };
    body = await response.json();
  } catch {
    return { ok: false, reason: "unreachable" };
  }
  if (typeof body !== "object" || body === null) return { ok: false, reason: "unreachable" };
  const state = body as Record<string, unknown>;
  // 没有 `page` 就读不出设备处在哪个模式，按读不到状态处理。
  // Without `page` the mode is unreadable, which counts as an unreadable state.
  if (typeof state.page !== "string") return { ok: false, reason: "unreachable" };
  return {
    ok: true,
    page: state.page,
    // 旧固件没有 `on_usb` / `charge_state`；缺字段与 false、空串同义。
    // Older firmware omits `on_usb` / `charge_state`; a missing field means false and empty.
    onUsb: state.on_usb === true,
    chargeState: typeof state.charge_state === "string" ? state.charge_state : "",
    frames: typeof state.frames === "number" && Number.isFinite(state.frames) ? state.frames : 0,
    // 旧固件没有 `clock_frames`；缺字段、非数字与负数都按 0，与「没收到过快照」同义。
    // Older firmware omits `clock_frames`; a missing, non-numeric or negative value counts as 0,
    // the same as "no snapshot accepted".
    clockFrames:
      typeof state.clock_frames === "number" &&
      Number.isFinite(state.clock_frames) &&
      state.clock_frames >= 0
        ? state.clock_frames
        : 0,
    // 旧固件没有 `orientation`；只有严格的 portrait / landscape 才取，其余按 null。
    // Older firmware omits `orientation`; only an exact portrait / landscape is taken, else null.
    orientation:
      state.orientation === "portrait" || state.orientation === "landscape"
        ? state.orientation
        : null,
    // 旧固件没有 `width` / `height`；只有正有限整数才取，其余按 0。
    // Older firmware omits `width` / `height`; only a positive finite integer is taken, else 0.
    width:
      typeof state.width === "number" && Number.isInteger(state.width) && state.width > 0
        ? state.width
        : 0,
    height:
      typeof state.height === "number" && Number.isInteger(state.height) && state.height > 0
        ? state.height
        : 0,
  };
}

/// 远程可切的朝向档，取值与设备 `PUT /orientation` 的正文一致。
/// The gears that can be set remotely, matching the body of the device's `PUT /orientation`.
export type Gear = "portrait" | "landscape" | "auto";

/// 设备当前物理帧：面板 1bpp（MSB 先、1 = 白、行尾补零）或面板原生 4bpp（偶数 x 在低半字节），
/// 加尺寸、位深与朝向提示。
/// The device's current physical frame: panel 1bpp (MSB first, 1 = white, rows zero-padded) or the
/// panel's native 4bpp (even x in the low nibble), plus its size, depth and orientation hint.
export interface ScreenFrame {
  /// 帧字节，位序与位深见 `bpp`。/ The frame's bytes; `bpp` says how they are packed.
  bits: Uint8Array;
  /// 物理帧宽（像素）。/ The physical frame's width in pixels.
  width: number;
  /// 物理帧高（像素）。/ The physical frame's height in pixels.
  height: number;
  /// 实际拿到的位深：1（老固件或缺省）或 4。/ The depth actually received: 1 (older firmware or the
  /// default) or 4.
  bpp: 1 | 4;
  /// 设备报的朝向提示。/ The orientation hint the device reports.
  orientation: "portrait" | "landscape";
}

/// 读设备画面的结果。/ Result of reading the device's screen.
export type ScreenRead =
  | ({ ok: true } & ScreenFrame)
  | { ok: false; reason: "unreachable" | "not_canvas" | "bad_frame" };

/// 远程切朝向的结果。/ Result of setting the gear remotely.
export type GearWrite =
  | { ok: true; gear: Gear }
  | { ok: false; reason: "unreachable" | "not_canvas" | "rejected" };

// 响应头里的尺寸必须是正整数；缺头、空串、非数字、0 与负数都算读不出。
// A size header must be a positive integer; a missing, empty, non-numeric, zero or negative value
// is unreadable.
function positiveInt(value: string | null): number | null {
  if (value === null || value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

/// 读设备当前画面：`GET /screen` 一次。老固件、半包（长度不符）都折成 `bad_frame`，不抛。
/// Read the device's current screen: one `GET /screen`. Older firmware and a half-read body (wrong
/// length) both fold into `bad_frame` instead of throwing.
export async function readScreen(
  target: DeviceTarget,
  timeoutMs: number = SCREEN_TIMEOUT_MS,
): Promise<ScreenRead> {
  let response: Response;
  try {
    // 主动要 4bpp：面板原生的 16 级灰，镜像才不碎；老固件不认查询串，会如实回 1bpp。
    // Ask for 4bpp outright: the panel's native 16 levels keep a mirror from crushing them, and
    // older firmware ignores the query string and truthfully answers 1bpp.
    response = await fetch(`${baseUrl(target)}/screen?bpp=4`, {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return { ok: false, reason: "unreachable" };
  }
  // 设备不在画布页时 `/screen` 不存在，与 `not_canvas` 同义。
  // The route is absent off the Canvas page, which means the same as `not_canvas`.
  if (response.status === 404) return { ok: false, reason: "not_canvas" };
  if (response.status !== 200) return { ok: false, reason: "unreachable" };

  const width = positiveInt(response.headers.get("x-screen-width"));
  const height = positiveInt(response.headers.get("x-screen-height"));
  const orientation = response.headers.get("x-screen-orientation");
  if (width === null || height === null) return { ok: false, reason: "bad_frame" };
  if (orientation !== "portrait" && orientation !== "landscape") {
    return { ok: false, reason: "bad_frame" };
  }
  // 位深头缺失就是老固件的 1bpp；`3` 这种既非 1 也非 4 的值不猜，直接判坏帧。
  // A missing depth header is older firmware's 1bpp; a value that is neither 1 nor 4 is not guessed
  // at and counts as a bad frame.
  const depth = response.headers.get("x-screen-bpp");
  if (depth !== null && depth !== "1" && depth !== "4") return { ok: false, reason: "bad_frame" };
  const bpp: 1 | 4 = depth === "4" ? 4 : 1;

  let bits: Uint8Array;
  try {
    bits = new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    // 超时或主动中止算读不到设备；其余读到一半断开与长度不符同归 `bad_frame`。
    // A timeout or an abort means the device could not be read; any other break mid-read folds into
    // `bad_frame`, the same as a wrong length.
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      return { ok: false, reason: "unreachable" };
    }
    return { ok: false, reason: "bad_frame" };
  }
  // 长度按位深算；`width * height` 为奇数时 `w*h/2` 不是整数，长度天然对不上即 `bad_frame`。
  // The length follows the depth; an odd `width * height` makes `w*h/2` non-integral, so the length
  // cannot match and the frame is `bad_frame` without a special case.
  const expected = bpp === 4 ? (width * height) / 2 : Math.ceil(width / 8) * height;
  if (bits.length !== expected) return { ok: false, reason: "bad_frame" };
  return { ok: true, bits, width, height, bpp, orientation };
}

/// 远程切朝向：`PUT /orientation` 一次，正文就是档位名。200 只表示受理，不表示已经生效。
/// Set the gear remotely: one `PUT /orientation` whose body is the gear name. A 200 means accepted,
/// not applied.
export async function writeOrientation(
  target: DeviceTarget,
  gear: Gear,
  timeoutMs: number = DEFAULT_STATE_TIMEOUT_MS,
): Promise<GearWrite> {
  let response: Response;
  try {
    response = await fetch(`${baseUrl(target)}/orientation`, {
      method: "PUT",
      headers: { "Content-Type": "text/plain" },
      body: gear,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return { ok: false, reason: "unreachable" };
  }
  if (response.status === 200) return { ok: true, gear };
  if (response.status === 404) return { ok: false, reason: "not_canvas" };
  // 400 / 408 / 422 都是设备拒收，对调用方而言是同一件事。
  // 400 / 408 / 422 are all a refusal by the device, one and the same to the caller.
  return { ok: false, reason: "rejected" };
}

// 把调用方给的「字节或带 Content-Type 的帧」统一成页面列表；裸 `Uint8Array` 一律视作 1bpp 直传。
// Normalises "bare bytes or a frame with its Content-Type"; a bare `Uint8Array` is the 1bpp payload.
function normalizeFrames(pages: readonly (Uint8Array | PushFrame)[]): PushFrame[] {
  return pages.map((entry) =>
    entry instanceof Uint8Array ? { bytes: entry, contentType: "image/x-readpico-1bpp" } : entry,
  );
}

// PNG 只认文件头：正文由设备解码，这里不解码也不重编码。
// A PNG is recognised by its signature alone: the device decodes the body, nothing is decoded or
// re-encoded here.
function hasPngMagic(bytes: Uint8Array): boolean {
  if (bytes.length < PNG_MAGIC.length) return false;
  for (let index = 0; index < PNG_MAGIC.length; index += 1) {
    if (bytes[index] !== PNG_MAGIC[index]) return false;
  }
  return true;
}

/// 整组推送：先探活，再按 1..N 逐页 POST；任一页失败立刻停止并返回失败原因。
/// 每页按自己的 `contentType` 发头；裸 `Uint8Array` 视作 1bpp 帧，旧调用照旧可用。
/// Push a whole set: probe first, then POST page 1..N in order; the first failing page stops the set.
/// Each page sends its own `contentType`; a bare `Uint8Array` is a 1bpp frame, so old calls still work.
export async function pushPages(
  target: DeviceTarget,
  frames: readonly (Uint8Array | PushFrame)[],
  opts: PushOptions = {},
): Promise<PushResult> {
  if (frames.length === 0) throw new Error("pushPages needs at least one page");
  const pages = normalizeFrames(frames);
  const now = opts.now ?? Date.now;
  const minIntervalMs = opts.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_PUSH_TIMEOUT_MS;

  // 自动翻页间隔必须是 1..86400 的整数秒，写错在发任何请求前就抛。
  // The auto-paging interval must be an integer between 1 and 86400 seconds; a bad value throws
  // before any request goes out.
  if (
    opts.slideshowSeconds !== undefined &&
    (typeof opts.slideshowSeconds !== "number" ||
      !Number.isInteger(opts.slideshowSeconds) ||
      opts.slideshowSeconds < 1 ||
      opts.slideshowSeconds > 86400)
  ) {
    throw new Error(
      `slideshowSeconds must be an integer between 1 and 86400, got ${String(opts.slideshowSeconds)} / 自动翻页间隔必须是 1..86400 的整数秒`,
    );
  }

  // 载荷先校验：长度或页数不对时一个请求都不发，探活也不发。
  // Validate the payload first: a wrong length or count sends nothing at all, probe included.
  if (pages.length > MAX_PAGES) {
    return { ok: false, reason: "bad_payload", message: `${pages.length} pages, at most ${MAX_PAGES}` };
  }
  for (let index = 0; index < pages.length; index += 1) {
    const { bytes, contentType } = pages[index]!;
    if (contentType === "image/x-readpico-1bpp") {
      if (bytes.length !== BITMAP_BYTES) {
        return {
          ok: false,
          reason: "bad_payload",
          message: `page ${index + 1} is ${bytes.length} bytes, expected ${BITMAP_BYTES}`,
        };
      }
      continue;
    }
    if (!hasPngMagic(bytes)) {
      return { ok: false, reason: "bad_payload", message: `page ${index + 1} is not a PNG` };
    }
    if (bytes.length > MAX_PNG_BYTES) {
      return {
        ok: false,
        reason: "bad_payload",
        message: `page ${index + 1} is ${bytes.length} bytes, PNG limit is ${MAX_PNG_BYTES}`,
      };
    }
  }

  const startedAt = now();
  // 限频不 sleep：返回 too_soon，交给调度器下一拍。
  // Rate limiting never sleeps: it returns too_soon and leaves the next tick to the scheduler.
  if (lastSuccessAt !== null && startedAt - lastSuccessAt < minIntervalMs) {
    return {
      ok: false,
      reason: "too_soon",
      message: `${startedAt - lastSuccessAt} ms since the last accepted set, minimum is ${minIntervalMs}`,
    };
  }

  const state = await readState(target);
  if (!state.ok) return { ok: false, reason: "unreachable", message: "GET /state failed" };
  // 设备停在别的页面是正常表现，不是异常。
  // The device sitting on another page is normal, not an error.
  if (state.page !== "canvas") {
    return { ok: false, reason: "not_canvas", message: `device page is ${state.page}` };
  }

  const url = `${baseUrl(target)}/image`;
  for (let index = 0; index < pages.length; index += 1) {
    const page = index + 1;
    const headers: Record<string, string> = {
      // Content-Length 由 fetch 按正文字节数填，不手动设置。
      // Content-Length comes from fetch's own body length, never set by hand.
      "Content-Type": pages[index]!.contentType,
      "X-Canvas-Pages": String(pages.length),
      "X-Canvas-Page": String(page),
    };
    // 持久化只挂最后一页：写闪存要几百毫秒，挂首页会拖慢整组；重启恢复的正是屏幕留着的最后一页。
    // Persist rides the last page only: a flash write costs hundreds of ms and would slow the whole
    // set down on the first page, and the last page is the one left on screen for a reboot.
    if (opts.persist === true && page === pages.length) headers["X-Canvas-Persist"] = "1";
    if (opts.clock !== undefined && opts.clock !== "") headers["X-Canvas-Clock"] = opts.clock;
    // 自动翻页间隔只对多页组有效，单页忽略。
    // Auto-paging applies to multi-page sets only; a single page ignores it.
    if (opts.slideshowSeconds !== undefined && pages.length > 1) {
      headers["X-Canvas-Slideshow"] = String(opts.slideshowSeconds);
    }

    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers,
        body: pages[index]!.bytes,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      return { ok: false, reason: "unreachable", message: `page ${page}: ${describe(error)}` };
    }
    if (response.status !== 200) {
      // 拒绝正文是给人看的短句，读失败不影响状态码这个结论。
      // The rejection body is a short human sentence; a failed read does not change the status verdict.
      const detail = await response.text().catch(() => "");
      return {
        ok: false,
        reason: "http_error",
        status: response.status,
        message: `page ${page}: ${response.status}${detail === "" ? "" : ` ${detail.trim()}`}`,
      };
    }
  }

  lastSuccessAt = now();
  return { ok: true, pages: pages.length, elapsedMs: lastSuccessAt - startedAt };
}

/// 推送一份时钟快照：先限频、再探活，然后 `POST /clock` 发 JSON 正文。
/// 与整组推送共用同一个成功时刻与失败归类；这里不画不编，正文由调度器组装。
/// Push one clock snapshot: rate limit, probe, then `POST /clock` with a JSON body. Shares the one
/// success timestamp and the failure classification with whole-set pushes; nothing is painted or
/// encoded here, the scheduler assembles the body.
export async function pushClock(
  target: DeviceTarget,
  payload: string,
  opts: { minIntervalMs?: number; timeoutMs?: number; now?: () => number } = {},
): Promise<PushResult> {
  const now = opts.now ?? Date.now;
  const minIntervalMs = opts.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_PUSH_TIMEOUT_MS;

  const startedAt = now();
  // 限频不 sleep：返回 too_soon，交给调度器下一拍。
  // Rate limiting never sleeps: it returns too_soon and leaves the next tick to the scheduler.
  if (lastSuccessAt !== null && startedAt - lastSuccessAt < minIntervalMs) {
    return {
      ok: false,
      reason: "too_soon",
      message: `${startedAt - lastSuccessAt} ms since the last accepted push, minimum is ${minIntervalMs}`,
    };
  }

  const state = await readState(target);
  if (!state.ok) return { ok: false, reason: "unreachable", message: "GET /state failed" };
  // 设备停在别的页面是正常表现，不是异常。
  // The device sitting on another page is normal, not an error.
  if (state.page !== "canvas") {
    return { ok: false, reason: "not_canvas", message: `device page is ${state.page}` };
  }

  let response: Response;
  try {
    response = await fetch(`${baseUrl(target)}/clock`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: payload,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    // 超时、连接被拒都归不可达。/ Timeouts and refused connections both fold into unreachable.
    return { ok: false, reason: "unreachable", message: `clock: ${describe(error)}` };
  }

  if (response.status === 200) {
    lastSuccessAt = now();
    return { ok: true, pages: 1, elapsedMs: lastSuccessAt - startedAt };
  }
  // 503 表示设备在线但暂时不能收（例如正在刷新），与链路不通同义，下一拍再试。
  // A 503 means the device is up but cannot take it for now (mid refresh, say), the same as a dead
  // link: retry next tick.
  if (response.status === 503) {
    return { ok: false, reason: "unreachable", status: 503, message: "clock: 503" };
  }
  // 拒绝正文是给人看的短句，读失败不影响状态码这个结论。
  // The rejection body is a short human sentence; a failed read does not change the status verdict.
  const detail = (await response.text().catch(() => "")).trim();
  // 400/413：设备嫌正文不合法或太大，响应文本截到 200 字放进 message。
  // 400/413: the device rejects the body as malformed or too large; the response text is cut to
  // 200 characters for the message.
  if (response.status === 400 || response.status === 413) {
    const short = detail.slice(0, CLOCK_REJECT_MAX_CHARS);
    return {
      ok: false,
      reason: "bad_payload",
      status: response.status,
      message: short === "" ? `clock: ${response.status}` : short,
    };
  }
  // 其余非 200 是设备侧错误，不猜语义。/ Any other non-200 is a device-side error, not guessed at.
  return {
    ok: false,
    reason: "http_error",
    status: response.status,
    message: `clock: ${response.status}${detail === "" ? "" : ` ${detail.slice(0, CLOCK_REJECT_MAX_CHARS)}`}`,
  };
}
