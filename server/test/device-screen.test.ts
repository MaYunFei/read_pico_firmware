/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：设备画面与远程切朝向的宿主测试：`readScreen` 的三个 `X-Screen-*` 头与长度判定、
 * `writeOrientation` 的请求形状与状态归类，以及服务端两条 `/api` 路由（画面转 PNG、档位转发）
 * 走 `app.inject()` 的整链。不联网、不碰真机：假设备是本机回环上的一个 `http.Server`，
 * 只认 `/screen` 与 `/orientation` 两个地址。
 *
 * English: Host tests for the device screen and the remote gear: the three `X-Screen-*` headers and
 * the length verdicts in `readScreen`, the request shape and status classification in
 * `writeOrientation`, and the two `/api` routes (screen to PNG, gear relay) end to end through
 * `app.inject()`. Nothing touches the network or the device: the fake is a loopback `http.Server`
 * serving only `/screen` and `/orientation`.
 */

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { FastifyInstance } from "fastify";

import type { GearWrite, ScreenRead } from "../src/device/client.js";
import { readScreen, writeOrientation } from "../src/device/client.js";
import type { AuthOptions } from "../src/server/auth.js";
import { buildApp } from "../src/server/routes.js";

/// 没设口令：只放行回环。/ No password: loopback only.
const NO_PASSWORD: AuthOptions = { password: null, trustLocalhost: true, trustLan: false };
/// JSON 请求头，两条 PUT 都要带。/ The JSON header both PUTs need.
const JSON_HEADERS = { "content-type": "application/json" };
/// PNG 文件头的前四个字节，够认出「这是 PNG」。/ The PNG signature's first four bytes, enough to recognise one.
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47] as const;

interface CapturedRequest {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

interface FakeDeviceOptions {
  /// 报给主机的宽高，须与 `body` 的长度自洽（或故意不自洽）。/ Width and height reported; must agree with `body`, or deliberately not.
  width?: number;
  height?: number;
  /// `X-Screen-Orientation` 的取值，可以是不合法的串。/ The `X-Screen-Orientation` value, which may be illegal.
  orientation?: string;
  /// `/screen` 的正文；缺省按宽高生成一份。/ The `/screen` body; generated from the size when omitted.
  body?: Uint8Array;
  /// `/screen` 的状态码。/ The `/screen` status code.
  screenStatus?: number;
  /// `/orientation` 的状态码。/ The `/orientation` status code.
  orientationStatus?: number;
}

interface FakeDevice {
  port: number;
  requests: CapturedRequest[];
  close(): Promise<void>;
}

// 面板 1bpp 的一行：MSB 先、1 = 白、行尾补零；这里只要字节序列可复现。
// One panel 1bpp row: MSB first, 1 = white, zero-padded at the end; here only the byte sequence matters.
function panelBytes(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(Math.ceil(width / 8) * height);
  for (let index = 0; index < bytes.length; index += 1) bytes[index] = (0x5a + index * 7) & 0xff;
  return bytes;
}

// 读一个请求头；Node 把请求头名统一成小写，数组值拼成一行。
// Reads one request header; Node lowercases header names and arrays are joined into one line.
function header(headers: http.IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name.toLowerCase()];
  return Array.isArray(value) ? value.join(", ") : value;
}

async function startFakeDevice(options: FakeDeviceOptions = {}): Promise<FakeDevice> {
  const width = options.width ?? 16;
  const height = options.height ?? 8;
  const bytes = options.body ?? panelBytes(width, height);
  const requests: CapturedRequest[] = [];
  const server: Server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      const body = Buffer.concat(chunks);
      const path = request.url ?? "";
      requests.push({ method: request.method ?? "", path, headers: request.headers, body });

      if (request.method === "GET" && path === "/screen") {
        response.writeHead(options.screenStatus ?? 200, {
          "content-type": "application/octet-stream",
          "content-length": String(bytes.length),
          "x-screen-width": String(width),
          "x-screen-height": String(height),
          "x-screen-orientation": options.orientation ?? "landscape",
        });
        response.end(Buffer.from(bytes));
        return;
      }

      if (request.method === "PUT" && path === "/orientation") {
        const status = options.orientationStatus ?? 200;
        const payload = status === 200 ? '{"ok":true}' : '{"code":"gear"}';
        response.writeHead(status, {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(payload)),
        });
        response.end(payload);
        return;
      }

      response.writeHead(404, { "content-length": "0" });
      response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    requests,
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
function expectScreen(result: ScreenRead): Extract<ScreenRead, { ok: true }> {
  assert.equal(result.ok, true);
  return result as Extract<ScreenRead, { ok: true }>;
}

function expectScreenFailure(result: ScreenRead): Extract<ScreenRead, { ok: false }> {
  assert.equal(result.ok, false);
  return result as Extract<ScreenRead, { ok: false }>;
}

function expectGearWrite(result: GearWrite): Extract<GearWrite, { ok: true }> {
  assert.equal(result.ok, true);
  return result as Extract<GearWrite, { ok: true }>;
}

function expectGearFailure(result: GearWrite): Extract<GearWrite, { ok: false }> {
  assert.equal(result.ok, false);
  return result as Extract<GearWrite, { ok: false }>;
}

// 一页放得下的最小看板，字段与 server.test.ts 的同名用例一致。
// The smallest dashboard that fits one page, with the fields server.test.ts uses.
function dashboardBody(): Record<string, unknown> {
  return { title: "小纸 Pico", blocks: [{ type: "text", heading: "备注", body: "今天只看两章。" }] };
}

// 一份合法配置，设备指向本机、端口由调用方给。
// A valid config whose device points at this host, with the port supplied by the caller.
function configBody(port: number): Record<string, unknown> {
  return {
    device: { host: "127.0.0.1", port },
    push: { intervalMs: 60000, persist: false },
    dashboard: dashboardBody(),
  };
}

// 一个临时目录 + 一个已建好的服务；配置先写成指向假设备，退出时删目录并关服务。
// One temp dir and one built service; the config is pointed at the fake device first, and the dir is
// removed and the app closed on exit.
async function withApp(
  port: number,
  run: (ctx: { app: FastifyInstance }) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "readpico-screen-"));
  const app = await buildApp({ auth: NO_PASSWORD, configPath: join(dir, "data", "config.json") });
  try {
    const written = await app.inject({
      method: "PUT",
      url: "/api/config",
      headers: JSON_HEADERS,
      payload: JSON.stringify(configBody(port)),
    });
    assert.equal(written.statusCode, 200);
    await run({ app });
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
}

/* ---- 设备客户端 / Device client ---- */

test("readScreen：三个 X-Screen-* 头与裸 1bpp 原样返回 / headers and raw 1bpp come back untouched", async () => {
  const expected = panelBytes(16, 8);
  const device = await startFakeDevice({ width: 16, height: 8, orientation: "landscape", body: expected });
  try {
    const screen = expectScreen(await readScreen({ host: "127.0.0.1", port: device.port }));
    assert.equal(screen.width, 16);
    assert.equal(screen.height, 8);
    assert.equal(screen.orientation, "landscape");
    assert.deepEqual(screen.bits, expected);

    // 一次 `GET /screen`，不多打一个请求。/ One `GET /screen`, no extra request.
    assert.equal(device.requests.length, 1);
    assert.equal(device.requests[0]!.method, "GET");
    assert.equal(device.requests[0]!.path, "/screen");
  } finally {
    await device.close();
  }
});

test("readScreen：长度差一字节即 bad_frame / a frame off by one byte is bad_frame", async () => {
  const exact = panelBytes(16, 8);
  for (const delta of [-1, 1]) {
    const body = delta < 0 ? exact.slice(0, exact.length + delta) : new Uint8Array([...exact, 0]);
    const device = await startFakeDevice({ width: 16, height: 8, body });
    try {
      const failed = expectScreenFailure(await readScreen({ host: "127.0.0.1", port: device.port }));
      assert.equal(failed.reason, "bad_frame");
    } finally {
      await device.close();
    }
  }
});

test("readScreen：朝向头的取值不合法即 bad_frame / an illegal orientation header is bad_frame", async () => {
  const device = await startFakeDevice({ orientation: "sideways" });
  try {
    const failed = expectScreenFailure(await readScreen({ host: "127.0.0.1", port: device.port }));
    assert.equal(failed.reason, "bad_frame");
  } finally {
    await device.close();
  }
});

test("readScreen：404 是 not_canvas，连接被拒是 unreachable / 404 is not_canvas, a refused port is unreachable", async () => {
  const device = await startFakeDevice({ screenStatus: 404 });
  try {
    const failed = expectScreenFailure(await readScreen({ host: "127.0.0.1", port: device.port }));
    assert.equal(failed.reason, "not_canvas");
  } finally {
    await device.close();
  }

  // 端口 1 上没有任何东西在听，连接会被立刻拒掉。
  // Nothing listens on port 1, so the connection is refused at once.
  const refused = expectScreenFailure(await readScreen({ host: "127.0.0.1", port: 1 }));
  assert.equal(refused.reason, "unreachable");
});

test("writeOrientation：PUT + text/plain + 档位正文 / PUT, text/plain and the gear body", async () => {
  const device = await startFakeDevice();
  try {
    const written = expectGearWrite(
      await writeOrientation({ host: "127.0.0.1", port: device.port }, "landscape"),
    );
    assert.equal(written.gear, "landscape");

    assert.equal(device.requests.length, 1);
    const request = device.requests[0]!;
    assert.equal(request.method, "PUT");
    assert.equal(request.path, "/orientation");
    assert.equal(header(request.headers, "content-type"), "text/plain");
    assert.equal(request.body.toString("utf8"), "landscape");
  } finally {
    await device.close();
  }
});

test("writeOrientation：422 是 rejected，404 是 not_canvas / 422 is rejected, 404 is not_canvas", async () => {
  for (const [status, reason] of [
    [422, "rejected"],
    [404, "not_canvas"],
  ] as const) {
    const device = await startFakeDevice({ orientationStatus: status });
    try {
      const failed = expectGearFailure(
        await writeOrientation({ host: "127.0.0.1", port: device.port }, "portrait"),
      );
      assert.equal(failed.reason, reason);
    } finally {
      await device.close();
    }
  }
});

/* ---- 路由 / Routes ---- */

test("GET /api/device/screen.png：PNG 签名、image/png 与朝向头 / PNG signature, image/png and the orientation header", async () => {
  const device = await startFakeDevice({ orientation: "landscape" });
  try {
    await withApp(device.port, async ({ app }) => {
      const response = await app.inject({ method: "GET", url: "/api/device/screen.png" });
      assert.equal(response.statusCode, 200);
      assert.match(String(response.headers["content-type"]), /image\/png/);
      assert.deepEqual([...response.rawPayload.subarray(0, PNG_MAGIC.length)], [...PNG_MAGIC]);
      assert.equal(response.headers["x-device-orientation"], "landscape");
      // 一转一读，画面一律现取，不缓存。/ One read per request; the screen is never cached.
      assert.equal(response.headers["cache-control"], "no-store");
      assert.equal(device.requests.filter((entry) => entry.path === "/screen").length, 1);
    });
  } finally {
    await device.close();
  }
});

test("GET /api/device/screen.png：不在画布页是 409 / off the Canvas page is 409", async () => {
  const device = await startFakeDevice({ screenStatus: 404 });
  try {
    await withApp(device.port, async ({ app }) => {
      const response = await app.inject({ method: "GET", url: "/api/device/screen.png" });
      assert.equal(response.statusCode, 409);
      assert.deepEqual(response.json(), { code: "device", message: "not_canvas" });
    });
  } finally {
    await device.close();
  }
});

test("PUT /api/device/orientation：转发档位，坏档位 400 且不发 / relays the gear, a bogus one is 400 and sends nothing", async () => {
  const device = await startFakeDevice();
  try {
    await withApp(device.port, async ({ app }) => {
      const accepted = await app.inject({
        method: "PUT",
        url: "/api/device/orientation",
        headers: JSON_HEADERS,
        payload: JSON.stringify({ gear: "landscape" }),
      });
      assert.equal(accepted.statusCode, 200);
      assert.deepEqual(accepted.json(), { ok: true, gear: "landscape" });
      const forwarded = device.requests.filter((entry) => entry.path === "/orientation");
      assert.equal(forwarded.length, 1);
      assert.equal(forwarded[0]!.body.toString("utf8"), "landscape");

      const rejected = await app.inject({
        method: "PUT",
        url: "/api/device/orientation",
        headers: JSON_HEADERS,
        payload: JSON.stringify({ gear: "square" }),
      });
      assert.equal(rejected.statusCode, 400);
      assert.equal((rejected.json() as { code: string }).code, "gear");
      // 坏档位不该往设备发一个请求。/ A bogus gear sends not one request to the device.
      assert.equal(device.requests.filter((entry) => entry.path === "/orientation").length, 1);
    });
  } finally {
    await device.close();
  }
});

test("PUT /api/device/orientation：设备拒收是 502 / a device refusal is 502", async () => {
  const device = await startFakeDevice({ orientationStatus: 422 });
  try {
    await withApp(device.port, async ({ app }) => {
      const response = await app.inject({
        method: "PUT",
        url: "/api/device/orientation",
        headers: JSON_HEADERS,
        payload: JSON.stringify({ gear: "auto" }),
      });
      assert.equal(response.statusCode, 502);
      assert.deepEqual(response.json(), { code: "device", message: "rejected" });
    });
  } finally {
    await device.close();
  }
});
