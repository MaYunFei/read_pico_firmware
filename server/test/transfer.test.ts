/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：传书页客户端的宿主测试：用 `node:http` 起一个假设备，验证 `/info` 探活与 404 的
 * `not_transfer` 归类、掉线不抛、`/books` 的分页与搜索词编码、`PUT /upload` 的名字编码与正文原样、
 * 超上限时一个上传都不发、409 归 `busy`、500 带 `status`，以及调用方写错时的抛出。
 * 不联网、不碰真机，假设备只认 `/info`、`/books`、`/upload` 三个地址。
 *
 * English: Host tests for the Transfer-page client: a fake device on `node:http` checks the
 * `/info` probe and the 404-to-`not_transfer` classification, a dead device not throwing, the
 * paging and search encoding of `/books`, the name encoding and byte-exact body of `PUT /upload`,
 * that an over-limit file sends no upload at all, that 409 folds into `busy` and 500 carries its
 * `status`, and the throw for a caller mistake. Nothing touches the network or the device; the
 * fake serves only `/info`, `/books` and `/upload`.
 */

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";

import type { BookListResult, ProbeResult, UploadResult } from "../src/device/transfer.js";
import { listBooks, probeTransfer, uploadBook } from "../src/device/transfer.js";

// 假设备在传书页上的正常 `/info`，字段名取自传书页固件的 `info_handler`。
// The fake device's healthy `/info` on the Transfer page, with field names taken from the firmware's `info_handler`.
const INFO = {
  is_flash: true,
  free_bytes: 12_345_678,
  file_limit: 100_000_000,
  mode: "sta",
  wifi_configured: true,
  wifi_ssid: "home-2g",
  root: "/sdcard/books",
  fonts_enabled: true,
  font_root: "/sdcard/fonts",
  font_limit: 20_000_000,
} as const;

// 假设备的一页书目，与固件 `books_handler` 的字段一致。
// One page of books as the firmware's `books_handler` writes it.
const BOOKS = {
  root: "/sdcard/books",
  root_label: "TF 卡",
  page: 2,
  total: 21,
  pages: 2,
  items: [
    { name: "三体 第一部.txt", size: 4096 },
    { name: "三体 第二部.epub", size: 8192 },
  ],
} as const;

interface CapturedRequest {
  method: string;
  /// 原始请求行里的目标，用来断言线上的编码形态。/ The raw request target, to assert the on-wire encoding.
  raw: string;
  path: string;
  query: URLSearchParams;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

interface FakeDeviceOptions {
  /// `/info` 的状态码，默认 200。/ `/info` status, 200 by default.
  infoStatus?: number;
  /// `/info` 的正文，默认是 `INFO` 的 JSON；给了字符串就原样发（用来造坏 JSON）。/ `/info` body; a string is sent verbatim to fake a broken JSON.
  infoBody?: string;
  /// `/books` 的状态码，默认 200。/ `/books` status, 200 by default.
  booksStatus?: number;
  /// `/books` 的正文对象，默认是 `BOOKS`。/ `/books` body object, `BOOKS` by default.
  books?: unknown;
  /// `/upload` 的状态码，默认 200。/ `/upload` status, 200 by default.
  uploadStatus?: number;
}

interface FakeDevice {
  port: number;
  requests: CapturedRequest[];
  uploadRequests(): CapturedRequest[];
  close(): Promise<void>;
}

// Node 把请求头名统一成小写，数组值拼成一行。
// Node lowercases header names and joins array values into one line.
function header(headers: http.IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name.toLowerCase()];
  return Array.isArray(value) ? value.join(", ") : value;
}

async function startFakeDevice(options: FakeDeviceOptions = {}): Promise<FakeDevice> {
  const requests: CapturedRequest[] = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      const url = new URL(request.url ?? "/", "http://fake");
      requests.push({
        method: request.method ?? "",
        raw: request.url ?? "/",
        path: url.pathname,
        query: url.searchParams,
        headers: request.headers,
        body: Buffer.concat(chunks),
      });
      const reply = (status: number, payload: string) => {
        response.writeHead(status, {
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(payload)),
        });
        response.end(payload);
      };
      if (url.pathname === "/info") {
        reply(options.infoStatus ?? 200, options.infoBody ?? JSON.stringify(INFO));
        return;
      }
      if (url.pathname === "/books") {
        reply(options.booksStatus ?? 200, JSON.stringify(options.books ?? BOOKS));
        return;
      }
      if (url.pathname === "/upload") {
        const status = options.uploadStatus ?? 200;
        reply(status, status === 200 ? "{\"ok\":true}" : "{\"error\":\"正在上传或切换网络，请稍后重试\"}");
        return;
      }
      reply(404, "no such endpoint");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    requests,
    uploadRequests: () => requests.filter((entry) => entry.path === "/upload"),
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

// 断言失败并取出原因，省掉每个用例里重复的类型窄化。
// Asserts a failure and narrows it, sparing every case the same type narrowing.
function expectProbeFailure(result: ProbeResult): Extract<ProbeResult, { ok: false }> {
  assert.equal(result.ok, false);
  return result as Extract<ProbeResult, { ok: false }>;
}

function expectProbeSuccess(result: ProbeResult): Extract<ProbeResult, { ok: true }> {
  assert.equal(result.ok, true);
  return result as Extract<ProbeResult, { ok: true }>;
}

function expectListFailure(result: BookListResult): Extract<BookListResult, { ok: false }> {
  assert.equal(result.ok, false);
  return result as Extract<BookListResult, { ok: false }>;
}

function expectUploadFailure(result: UploadResult): Extract<UploadResult, { ok: false }> {
  assert.equal(result.ok, false);
  return result as Extract<UploadResult, { ok: false }>;
}

test("`/info` 200：读出 freeBytes、fileLimit、root、mode / a 200 `/info` yields the four fields", async () => {
  const device = await startFakeDevice();
  try {
    const probe = expectProbeSuccess(await probeTransfer({ host: "127.0.0.1", port: device.port }));
    assert.equal(probe.freeBytes, INFO.free_bytes);
    assert.equal(probe.fileLimit, INFO.file_limit);
    assert.equal(probe.root, INFO.root);
    assert.equal(probe.mode, "sta");
    assert.equal(device.requests.length, 1);
    assert.equal(device.requests[0]!.method, "GET");
    assert.equal(device.requests[0]!.path, "/info");
  } finally {
    await device.close();
  }
});

test("`/info` 404：not_transfer / a 404 `/info` is not_transfer", async () => {
  const device = await startFakeDevice({ infoStatus: 404 });
  try {
    const probe = expectProbeFailure(await probeTransfer({ host: "127.0.0.1", port: device.port }));
    assert.equal(probe.reason, "not_transfer");
  } finally {
    await device.close();
  }
});

test("端口无人监听：unreachable，不抛异常 / a dead port answers unreachable without throwing", async () => {
  const device = await startFakeDevice();
  const port = device.port;
  await device.close();
  const probe = expectProbeFailure(await probeTransfer({ host: "127.0.0.1", port }));
  assert.equal(probe.reason, "unreachable");
});

test("`/info` 200 但 JSON 缺字段：unreachable / a 200 `/info` missing fields is unreachable", async () => {
  const device = await startFakeDevice({ infoBody: JSON.stringify({ root: "/sdcard/books", mode: "sta" }) });
  try {
    const probe = expectProbeFailure(await probeTransfer({ host: "127.0.0.1", port: device.port }));
    assert.equal(probe.reason, "unreachable");
  } finally {
    await device.close();
  }
});

test("listBooks：page 与 q 编码正确，total/pages 解析正确 / listBooks encodes page and q and parses counts", async () => {
  const device = await startFakeDevice();
  try {
    const listed = await listBooks({ host: "127.0.0.1", port: device.port }, { page: 2, q: "三体" });
    assert.equal(listed.ok, true);
    if (!listed.ok) return;
    assert.equal(listed.total, 21);
    assert.equal(listed.pages, 2);
    assert.deepEqual(listed.items, [
      { name: "三体 第一部.txt", size: 4096 },
      { name: "三体 第二部.epub", size: 8192 },
    ]);

    assert.equal(device.requests.length, 1);
    const books = device.requests[0]!;
    assert.equal(books.method, "GET");
    assert.equal(books.path, "/books");
    assert.equal(books.query.get("page"), "2");
    // 搜索词按 `encodeURIComponent` 送：解码回来仍是原串，且线上不是 `+`。
    // The search term goes out `encodeURIComponent`-encoded: it decodes back to the original and never uses `+`.
    assert.equal(books.query.get("q"), "三体");
    assert.ok(books.raw.includes(`q=${encodeURIComponent("三体")}`));
  } finally {
    await device.close();
  }
});

test("listBooks：缺 items 视为 http_error / a page without items is http_error", async () => {
  const device = await startFakeDevice({ books: { root: "/sdcard/books", total: 0, pages: 0 } });
  try {
    const listed = expectListFailure(await listBooks({ host: "127.0.0.1", port: device.port }));
    assert.equal(listed.reason, "http_error");
  } finally {
    await device.close();
  }
});

test("uploadBook：名字解码回原名，overwrite=1，正文原样 / uploadBook keeps the name, sets overwrite=1 and sends the bytes verbatim", async () => {
  const device = await startFakeDevice();
  try {
    const name = "三体 第一部/上.txt";
    const bytes = new Uint8Array([0x00, 0xff, 0x10, 0x20, 0x42]);
    const uploaded = await uploadBook({ host: "127.0.0.1", port: device.port }, name, bytes);
    assert.equal(uploaded.ok, true);
    if (!uploaded.ok) return;
    assert.equal(uploaded.status, 200);

    const uploads = device.uploadRequests();
    assert.equal(uploads.length, 1);
    const upload = uploads[0]!;
    assert.equal(upload.method, "PUT");
    assert.equal(upload.query.get("name"), name);
    // `/` 也必须编码，否则设备侧会把它当成路径分隔符。
    // `/` needs encoding too, or the device reads it as a path separator.
    assert.ok(upload.raw.includes(`name=${encodeURIComponent(name)}`));
    assert.equal(upload.query.get("overwrite"), "1");
    assert.equal(header(upload.headers, "content-type"), "application/octet-stream");
    assert.equal(header(upload.headers, "content-length"), String(bytes.length));
    assert.deepEqual(new Uint8Array(upload.body), bytes);
  } finally {
    await device.close();
  }
});

test("uploadBook：overwrite=false 送 0 / overwrite=false sends 0", async () => {
  const device = await startFakeDevice();
  try {
    const uploaded = await uploadBook({ host: "127.0.0.1", port: device.port }, "book.txt", new Uint8Array([1, 2, 3]), {
      overwrite: false,
    });
    assert.equal(uploaded.ok, true);
    assert.equal(device.uploadRequests()[0]!.query.get("overwrite"), "0");
  } finally {
    await device.close();
  }
});

test("超上限：too_large 且不发上传 / an over-limit file sends no upload", async () => {
  const device = await startFakeDevice({
    infoBody: JSON.stringify({ ...INFO, file_limit: 1000 }),
  });
  try {
    const uploaded = expectUploadFailure(
      await uploadBook({ host: "127.0.0.1", port: device.port }, "big.txt", new Uint8Array(2000)),
    );
    assert.equal(uploaded.reason, "too_large");
    // 上限只有探活才知道，所以 `/info` 一定发过；一个 `/upload` 都不能有。
    // The limit is only known from the probe, so `/info` did go out; not one `/upload` may follow.
    assert.equal(device.uploadRequests().length, 0);
    assert.deepEqual(
      device.requests.map((entry) => entry.path),
      ["/info"],
    );
  } finally {
    await device.close();
  }
});

test("设备不在传书页：探活失败即不发上传 / a device off the Transfer page gets no upload", async () => {
  const device = await startFakeDevice({ infoStatus: 404 });
  try {
    const uploaded = expectUploadFailure(
      await uploadBook({ host: "127.0.0.1", port: device.port }, "book.txt", new Uint8Array([1])),
    );
    assert.equal(uploaded.reason, "not_transfer");
    assert.equal(device.uploadRequests().length, 0);
  } finally {
    await device.close();
  }
});

test("`/upload` 409：busy / a 409 on `/upload` is busy", async () => {
  const device = await startFakeDevice({ uploadStatus: 409 });
  try {
    const uploaded = expectUploadFailure(
      await uploadBook({ host: "127.0.0.1", port: device.port }, "book.txt", new Uint8Array([1, 2])),
    );
    assert.equal(uploaded.reason, "busy");
    assert.equal(uploaded.status, 409);
  } finally {
    await device.close();
  }
});

test("`/upload` 500：http_error 且带 status / a 500 on `/upload` is http_error with its status", async () => {
  const device = await startFakeDevice({ uploadStatus: 500 });
  try {
    const uploaded = expectUploadFailure(
      await uploadBook({ host: "127.0.0.1", port: device.port }, "book.txt", new Uint8Array([1, 2])),
    );
    assert.equal(uploaded.reason, "http_error");
    assert.equal(uploaded.status, 500);
    assert.ok((uploaded.message ?? "").startsWith("PUT /upload: 500"));
  } finally {
    await device.close();
  }
});

test("空字节：调用方错误直接抛 / empty bytes throw as a caller mistake", async () => {
  const device = await startFakeDevice();
  try {
    await assert.rejects(
      () => uploadBook({ host: "127.0.0.1", port: device.port }, "empty.txt", new Uint8Array(0)),
      /non-empty/,
    );
    // 甚至不探活。/ Not even the probe goes out.
    assert.equal(device.requests.length, 0);
  } finally {
    await device.close();
  }
});
