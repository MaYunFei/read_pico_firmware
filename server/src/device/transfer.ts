/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：设备传书页的 HTTP 客户端——探活 `GET /info`，列书 `GET /books`，再把一本书按 `PUT /upload` 推进设备的 TF 卡。
 * 网络与设备侧的失败都折成可判定的原因返回，不抛异常；只有调用方写错（例如传 0 字节）才抛。
 * 不管书库存储、不管对账调度、不重试、不打日志，何时再来由调用方决定。
 *
 * English: HTTP client for the device's Transfer page: probes `GET /info`, lists books with
 * `GET /books`, then pushes one book onto the device's card with `PUT /upload`. Network and
 * device-side failures come back as a decidable reason instead of an exception; only caller
 * mistakes (zero bytes, say) throw. It stores no books, schedules no reconciliation, retries
 * nothing and logs nothing — when to come back is the caller's decision.
 *
 * 冻结：路由、查询参数与状态码取自传书页固件 `components/read_pico_transfer/read_pico_transfer.c`，
 * 不在此自行扩展；`/info` 404 表示设备不在传书页，是正常情况而不是错误。
 * Frozen: routes, query parameters and status codes come from the Transfer page firmware
 * `components/read_pico_transfer/read_pico_transfer.c` and are never extended here; a 404 on
 * `/info` means the device is not on the Transfer page, which is normal, not an error.
 */

/// 设备端口默认值（明文 HTTP）。/ Default device port (plain HTTP).
const DEFAULT_PORT = 80;
/// 探活的默认超时，与 `client.ts` 的 `GET /state` 一致。/ Default probe timeout, same as `GET /state` in `client.ts`.
const DEFAULT_PROBE_TIMEOUT_MS = 3000;
/// 列书的默认超时；设备要扫一遍目录，比探活松一些。/ Default book-list timeout; the device scans a directory, so it is looser than the probe.
const DEFAULT_LIST_TIMEOUT_MS = 5000;
/// 上传的默认超时：一本几十 MB 的书在弱网下很慢。/ Default upload timeout: a book of tens of MB is slow on a weak link.
const DEFAULT_UPLOAD_TIMEOUT_MS = 120000;

/// 设备地址：主机名（或点分地址）加端口。/ Device address: host name (or dotted address) plus port.
export interface TransferTarget {
  /// 主机名或点分地址。/ Host name or dotted address.
  host: string;
  /// 端口，默认 80。/ Port, 80 by default.
  port?: number;
}

/// 传书页的失败原因，全部可判定，不需要读异常文本。/ Every Transfer-page failure is decidable without reading an exception.
export type TransferFailure =
  /// 连不上、超时，或设备回了个读不懂的响应。/ Refused, timed out, or answered with something unreadable.
  | "unreachable"
  /// 设备在线，但当前页面不是传书页（`/info` 404）。/ The device is up but is not on the Transfer page (`/info` 404).
  | "not_transfer"
  /// 文件超过设备的单文件上限，一个字节都没发。/ The file tops the device's per-file limit, so nothing was sent.
  | "too_large"
  /// 设备正在上传或切网（409）。/ The device is uploading or switching networks (409).
  | "busy"
  /// 设备回了别的非 200。/ The device answered with some other non-200.
  | "http_error";

/// `GET /info` 的探活结果。/ Result of the `GET /info` probe.
export type ProbeResult =
  | {
      ok: true;
      /// 目标存储剩余字节。/ Free bytes on the destination store.
      freeBytes: number;
      /// 单文件上限字节。/ Per-file byte limit.
      fileLimit: number;
      /// 书根目录，设备上的绝对路径。/ Book root, an absolute path on the device.
      root: string;
      /// 热点模式还是已接入已有 WiFi。/ Access-point mode or joined existing WiFi.
      mode: "ap" | "sta";
    }
  | { ok: false; reason: "unreachable" | "not_transfer" };

/// `GET /books` 的一页结果。/ One page of `GET /books`.
export type BookListResult =
  | {
      ok: true;
      /// 本页的书，设备上的文件名与字节数。/ This page's books: the on-device file name and byte count.
      items: { name: string; size: number }[];
      /// 匹配到的总条数。/ Total matches.
      total: number;
      /// 总页数，每页 16 条。/ Total pages, 16 entries each.
      pages: number;
    }
  | { ok: false; reason: TransferFailure; status?: number };

/// `PUT /upload` 的结果。/ Result of a `PUT /upload`.
export type UploadResult =
  | { ok: true; status: number }
  | { ok: false; reason: TransferFailure; status?: number; message?: string };

// 设备基地址，端口缺省 80。
// The device base URL, port defaulting to 80.
function baseUrl(target: TransferTarget): string {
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

// JSON 正文必须是对象，数组与标量都读不出字段。
// A JSON body must be an object; arrays and scalars carry no fields to read.
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// 计数类字段缺失或不是有限数时按 0 处理，不让缺字段把整页判成坏响应。
// Counting fields fall back to 0 when missing or not finite, so a missing field does not spoil the page.
function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/// 探活：`GET /info` 一次。404 表示设备不在传书页；连不上、超时或别的状态码按 `unreachable`。
/// Probe: one `GET /info`. A 404 means the device is not on the Transfer page; a dead link, a
/// timeout or any other status folds into `unreachable`.
export async function probeTransfer(
  target: TransferTarget,
  timeoutMs: number = DEFAULT_PROBE_TIMEOUT_MS,
): Promise<ProbeResult> {
  let body: unknown;
  try {
    const response = await fetch(`${baseUrl(target)}/info`, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    // 画布页没有 `/info`：404 就是「设备不在传书页」，最常见的正常情况。
    // The Canvas page has no `/info`: a 404 is "device is not on the Transfer page", the most common normal case.
    if (response.status === 404) return { ok: false, reason: "not_transfer" };
    if (response.status !== 200) return { ok: false, reason: "unreachable" };
    body = await response.json();
  } catch {
    return { ok: false, reason: "unreachable" };
  }
  if (!isRecord(body)) return { ok: false, reason: "unreachable" };
  const { free_bytes: freeBytes, file_limit: fileLimit, root, mode } = body;
  // `file_limit` 是「能不能发」的唯一依据，`root` 与 `mode` 是给人看的状态；
  // 任一读不出来就说明这不是传书页的 `/info`，按读不到状态处理。
  // `file_limit` is the only basis for "may I send", `root` and `mode` are status for a human; if
  // any of them is unreadable this is not the Transfer page's `/info`, so the state is unreadable.
  if (typeof freeBytes !== "number" || !Number.isFinite(freeBytes)) return { ok: false, reason: "unreachable" };
  if (typeof fileLimit !== "number" || !Number.isFinite(fileLimit)) return { ok: false, reason: "unreachable" };
  if (typeof root !== "string") return { ok: false, reason: "unreachable" };
  if (mode !== "ap" && mode !== "sta") return { ok: false, reason: "unreachable" };
  return { ok: true, freeBytes, fileLimit, root, mode };
}

/// 列书：`GET /books?page=N`，`q` 非空时再带上搜索词。
/// List books: `GET /books?page=N`, plus the search term when `q` is non-empty.
export async function listBooks(
  target: TransferTarget,
  options: { page?: number; q?: string; timeoutMs?: number } = {},
): Promise<BookListResult> {
  const page = options.page ?? 0;
  const timeoutMs = options.timeoutMs ?? DEFAULT_LIST_TIMEOUT_MS;
  // 查询串手工拼：设备按 `encodeURIComponent` 的 `%XX` 解码，空格不能变成 `+`。
  // The query is built by hand: the device decodes `%XX` as `encodeURIComponent` writes it, so a
  // space must never become `+`.
  const search = options.q === undefined || options.q === "" ? "" : `&q=${encodeURIComponent(options.q)}`;
  const url = `${baseUrl(target)}/books?page=${page}${search}`;

  let body: unknown;
  try {
    const response = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    // 404 与探活同义：这条路由只在传书页注册。
    // A 404 means the same as the probe: this route is registered on the Transfer page only.
    if (response.status === 404) return { ok: false, reason: "not_transfer", status: 404 };
    if (response.status !== 200) return { ok: false, reason: "http_error", status: response.status };
    body = await response.json();
  } catch {
    return { ok: false, reason: "unreachable" };
  }

  // 没有 `items` 数组就读不出这一页，按坏响应处理；`total` / `pages` 缺失下面按 0 兜底。
  // Without an `items` array there is no page to read, so the response is bad; `total` / `pages`
  // fall back to 0 below when missing.
  if (!isRecord(body) || !Array.isArray(body.items)) return { ok: false, reason: "http_error" };
  const items: { name: string; size: number }[] = [];
  for (const entry of body.items) {
    if (!isRecord(entry) || typeof entry.name !== "string") return { ok: false, reason: "http_error" };
    const size = entry.size;
    if (typeof size !== "number" || !Number.isFinite(size)) return { ok: false, reason: "http_error" };
    items.push({ name: entry.name, size });
  }
  return { ok: true, items, total: count(body.total), pages: count(body.pages) };
}

/// 推一本书：先探活，再按单文件上限校验，最后 `PUT /upload?name=&overwrite=`。
/// Push one book: probe first, check the per-file limit, then `PUT /upload?name=&overwrite=`.
///
/// `overwrite` 默认 `true`：服务器是书的来源，同名书以服务器版本为准，设备上的旧副本没有独立价值；
/// 传 `false` 时设备对同名文件回 409，由调用方决定是改名还是覆盖。
/// `overwrite` defaults to `true`: the server is the source of books, so a same-name book follows
/// the server's version and the device's old copy has no separate value; with `false` the device
/// answers 409 for an existing name and the caller decides between renaming and overwriting.
export async function uploadBook(
  target: TransferTarget,
  name: string,
  bytes: Uint8Array,
  options: { overwrite?: boolean; timeoutMs?: number } = {},
): Promise<UploadResult> {
  // 空文件是调用方的错误，不是设备的失败：直接抛，别让设备白建一个 0 字节的书。
  // An empty file is a caller mistake rather than a device failure: throw instead of letting the
  // device create a zero-byte book.
  if (bytes.length === 0) throw new Error("uploadBook needs a non-empty file");
  const overwrite = options.overwrite ?? true;
  const timeoutMs = options.timeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS;

  // 先探活：设备不在传书页、或者上限读不到时，一个字节都不发。
  // Probe first: when the device is off the Transfer page or the limit is unreadable, nothing is sent.
  const probe = await probeTransfer(target);
  if (!probe.ok) return { ok: false, reason: probe.reason };
  if (bytes.length > probe.fileLimit) {
    return {
      ok: false,
      reason: "too_large",
      message: `${bytes.length} bytes, device limit is ${probe.fileLimit}`,
    };
  }

  const url = `${baseUrl(target)}/upload?name=${encodeURIComponent(name)}&overwrite=${overwrite ? "1" : "0"}`;
  let response: Response;
  try {
    response = await fetch(url, {
      method: "PUT",
      headers: {
        // Content-Length 由 fetch 按正文字节数填，不手动设置。
        // Content-Length comes from fetch's own body length, never set by hand.
        "Content-Type": "application/octet-stream",
      },
      body: bytes,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return { ok: false, reason: "unreachable", message: describe(error) };
  }
  // 409：设备正在上传或切网，等它闲下来再来。
  // 409: the device is uploading or switching networks, so come back when it is idle.
  if (response.status === 409) return { ok: false, reason: "busy", status: 409 };
  if (response.status !== 200) {
    // 拒绝正文是给人看的短句，读失败不影响状态码这个结论。
    // The rejection body is a short human sentence; a failed read does not change the status verdict.
    const detail = await response.text().catch(() => "");
    return {
      ok: false,
      reason: "http_error",
      status: response.status,
      message: detail === "" ? `PUT /upload: ${response.status}` : `PUT /upload: ${response.status} ${detail.trim()}`,
    };
  }
  return { ok: true, status: response.status };
}
