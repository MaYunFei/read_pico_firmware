/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：设备 HTTP 客户端——探活 `GET /state`，再把一组帧（1bpp 直传或 PNG）按 `POST /image` 整组推给设备。
 * 网络与设备侧的失败都折成可判定的原因返回，不抛异常；只有调用方写错（例如传 0 页）才抛。
 * 不管调度、不重试、不打日志，何时再来由调用方决定。
 *
 * English: Device HTTP client: probes `GET /state`, then pushes a set of frames (1bpp direct or
 * PNG) to the device through `POST /image`. Network and device-side failures come back as a
 * decidable reason instead of an exception; only caller mistakes (0 pages, say) throw. No
 * scheduling, retry or logging — when to come back is the caller's decision.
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
    }
  | { ok: false; reason: "unreachable" };

/// 整组推送的选项。/ Options for a whole-set push.
export interface PushOptions {
  /// 是否要求掉电保留；默认 false，定时任务不写闪存。/ Whether a flash write is wanted; false by default.
  persist?: boolean;
  /// 透传 `X-Canvas-Clock`，默认不发。/ Passes `X-Canvas-Clock` through; omitted by default.
  clock?: string;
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
  };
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
