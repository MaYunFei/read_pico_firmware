/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：HTTP 服务骨架的宿主测试：口令与回环默认、配置读写与落盘、改配置后调度器重建、
 * 设备不可达、请求体上限、并发推一拍。全部走 `app.inject()`，不占端口、不连真机；
 * 假设备是本机回环上的一个 http.Server，配置写在临时目录里。
 *
 * English: Host tests for the HTTP service skeleton: the password and the loopback default, config
 * read/write and persistence, the scheduler rebuilt after a config change, an unreachable device,
 * the body cap and two concurrent pushes. Everything goes through `app.inject()` — no listening
 * port, no real device; the fake device is a loopback http.Server and the config lives in a temp
 * directory.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createCanvas, loadImage } from "@napi-rs/canvas";
import type { FastifyInstance } from "fastify";

import { loadConfig, parseConfig } from "../src/app/config.js";
import { PHOTO_MAX_BYTES, PhotoStoreError, storePhoto } from "../src/app/photo_store.js";
import { buildClockSnapshot } from "../src/app/scheduler.js";
import { planFromSnapshot } from "../src/app/taskplan.js";
import { renderClockPreviewFrame } from "../src/render/clock_preview.js";
import { almanacFor, almanacSegments } from "../src/render/lunar.js";
import { quoteOfDay } from "../src/render/quotes.js";
import type { AuthOptions } from "../src/server/auth.js";
import { buildApp } from "../src/server/routes.js";
import type { ServerDeps } from "../src/server/routes.js";

/// 没设口令：只放行回环。/ No password: loopback only.
const NO_PASSWORD: AuthOptions = { password: null, trustLocalhost: true, trustLan: false };
/// 设了口令：只看 Basic。/ A password is set: Basic decides.
const WITH_PASSWORD: AuthOptions = { password: "s3cret", trustLocalhost: false, trustLan: false };
/// JSON 请求头，PUT 都要带。/ The JSON header every PUT needs.
const JSON_HEADERS = { "content-type": "application/json" };
/// 一个回环之外的地址，用来撞默认拒绝。/ An address off loopback, used to hit the default refusal.
const REMOTE_LAN = "192.168.1.9";

// 全文件共用的假时钟：client 的限频是模块级状态，跨用例共用一块表才不会被上一个用例踩。
// One fake clock for the whole file: the client's rate limit is module-level state, so sharing a
// single clock keeps one case from tripping over the previous one.
let clock = 1_700_000_000_000;
const clockNow = (): number => clock;
function advance(ms: number): void {
  clock += ms;
}

// 一页放得下的最小看板：文案与字段取自真实看板。
// The smallest dashboard that fits one page, with real-world copy and fields.
function dashboardBody(): Record<string, unknown> {
  return { title: "小纸 Pico", blocks: [{ type: "text", heading: "备注", body: "今天只看两章。" }] };
}

// 一份合法配置；device 指向本机，端口由调用方给。
// A valid config whose device points at this host, with the port supplied by the caller.
function configBody(intervalMs: number, port = 80): Record<string, unknown> {
  return {
    device: { host: "127.0.0.1", port },
    push: { intervalMs, persist: false },
    dashboard: dashboardBody(),
  };
}

function basicHeader(user: string, password: string): string {
  return `Basic ${Buffer.from(`${user}:${password}`, "utf8").toString("base64")}`;
}

/// 现画一张 PNG（可指定内块颜色）：仓库里不放测试图片。
/// Paints a PNG (with an optional inner colour): no test image sits in the repo.
function samplePng(width = 240, height = 320, fill = "#2a3b8f"): Buffer {
  const canvas = createCanvas(width, height);
  const context = canvas.getContext("2d");
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, width, height);
  context.fillStyle = fill;
  context.fillRect(10, 10, width - 20, height - 20);
  return canvas.toBuffer("image/png");
}

/// 现画一张 JPEG。/ Paints a JPEG on the spot.
function sampleJpeg(width = 240, height = 320): Buffer {
  const canvas = createCanvas(width, height);
  const context = canvas.getContext("2d");
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, width, height);
  context.fillStyle = "#2a3b8f";
  context.fillRect(10, 10, width - 20, height - 20);
  return canvas.toBuffer("image/jpeg", 80);
}

/// multipart 的一段：字段或文件。/ One multipart part: a field or a file.
interface MultipartPart {
  name: string;
  value: Buffer | string;
  filename?: string;
  type?: string;
}

/// 手工拼一个 multipart 体，字段顺序由调用方给。
/// Builds a multipart body by hand, with the field order the caller asks for.
function multipartPayload(parts: readonly MultipartPart[]): { payload: Buffer; headers: Record<string, string> } {
  const boundary = `----readpico${Math.random().toString(16).slice(2)}`;
  const chunks: Buffer[] = [];
  for (const part of parts) {
    const filename = part.filename === undefined ? "" : `; filename="${part.filename}"`;
    const head = [`--${boundary}`, `Content-Disposition: form-data; name="${part.name}"${filename}`];
    if (part.type !== undefined) head.push(`Content-Type: ${part.type}`);
    chunks.push(Buffer.from(`${head.join("\r\n")}\r\n\r\n`, "utf8"));
    chunks.push(Buffer.isBuffer(part.value) ? part.value : Buffer.from(part.value, "utf8"));
    chunks.push(Buffer.from("\r\n", "utf8"));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, "utf8"));
  return {
    payload: Buffer.concat(chunks),
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
  };
}

// 照片目录跟着配置文件走：`data/config.json` 旁边就是 `data/images/`。
// The photo directory follows the config file: `data/images/` sits beside `data/config.json`.
function imagesDirOf(configPath: string): string {
  return join(dirname(configPath), "images");
}

// 一张 image/png 的请求体，供多个用例复用。
// One image/png request body, shared by several cases.
function pngUpload(name = "file"): { payload: Buffer; headers: Record<string, string> } {
  return multipartPayload([
    { name: "fit", value: "contain" },
    { name: "rotate", value: "90" },
    { name, filename: "photo.png", type: "image/png", value: samplePng() },
  ]);
}

// 内容源是照片的一份配置。
// A config whose content source is a photo.
function imageConfigBody(image: string, port = 80, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    device: { host: "127.0.0.1", port },
    push: { intervalMs: 300000, persist: false, source: "image", image, ...extra },
    dashboard: dashboardBody(),
  };
}

// 每个用例一个临时目录 + 一个已建好的服务，退出时删目录并关服务。
// One temp dir and one built service per case; the dir is removed and the app closed on exit.
async function withApp(
  deps: Omit<ServerDeps, "configPath">,
  run: (ctx: { app: FastifyInstance; configPath: string }) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "readpico-server-"));
  const configPath = join(dir, "data", "config.json");
  const app = await buildApp({ ...deps, configPath });
  try {
    await run({ app, configPath });
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
}

/// 本机假设备：`/state` 报画布页，`/image` 与 `/clock` 收下并计数。不记内容，只看整组是否到齐。
/// A loopback fake device: `/state` reports the canvas page and `/image` and `/clock` count
/// accepted sets.
interface FakeDevice {
  port: number;
  /// 到过的帧数（含时钟快照）。/ Frames that reached the device (clock snapshots included).
  frames(): number;
  close(): Promise<void>;
}

async function startFakeDevice(options: { orientation?: "portrait" | "landscape" } = {}): Promise<FakeDevice> {
  let frames = 0;
  const server: Server = createServer((request, response) => {
    if (request.method === "GET" && request.url === "/state") {
      response.writeHead(200, { "content-type": "application/json" });
      // 可选朝向：不传就按旧固件省略字段，预览回落到横版。
      // Optional orientation: omitting it matches older firmware and makes the preview fall back
      // to landscape.
      const state: Record<string, unknown> = { page: "canvas", on_usb: true, charge_state: "", frames };
      if (options.orientation !== undefined) state.orientation = options.orientation;
      response.end(JSON.stringify(state));
      return;
    }
    if (request.method === "POST" && request.url === "/image") {
      // 帧体是二进制，读空它再回应，否则连接不会正常收尾。
      // A frame is binary, so drain it before answering or the connection never finishes.
      request.resume();
      request.on("end", () => {
        frames += 1;
        response.writeHead(200, { "content-type": "application/json" });
        response.end("{}");
      });
      return;
    }
    if (request.method === "POST" && request.url === "/clock") {
      // 快照正文是 JSON，读空它再回应，计数与 /image 相同。
      // The snapshot body is JSON, so drain it before answering; it counts like /image.
      request.resume();
      request.on("end", () => {
        frames += 1;
        response.writeHead(200, { "content-type": "application/json" });
        response.end("{}");
      });
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    port,
    frames: () => frames,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
}

/* ---- 鉴权 / Auth ---- */

test("GET /api/health 免鉴权，两种模式都 200", async () => {
  for (const auth of [NO_PASSWORD, WITH_PASSWORD]) {
    await withApp({ auth }, async ({ app }) => {
      const response = await app.inject({ method: "GET", url: "/api/health" });
      assert.equal(response.statusCode, 200);
      assert.equal(response.headers["content-type"], "application/json; charset=utf-8");
      const body = response.json() as { ok: boolean; version: unknown };
      assert.equal(body.ok, true);
      assert.equal(typeof body.version, "string");
    });
  }
});

test("没设口令：回环放行，非回环 401 且带 WWW-Authenticate", async () => {
  await withApp({ auth: NO_PASSWORD }, async ({ app }) => {
    const local = await app.inject({ method: "GET", url: "/api/config" });
    assert.equal(local.statusCode, 200);

    const remote = await app.inject({ method: "GET", url: "/api/config", remoteAddress: REMOTE_LAN });
    assert.equal(remote.statusCode, 401);
    assert.equal(remote.headers["www-authenticate"], 'Basic realm="Read Pico"');
    assert.equal(remote.headers["content-type"], "application/json; charset=utf-8");
    assert.equal((remote.json() as { code: string }).code, "unauthorized");
  });
});

test("设了口令：正确的 Basic 放行，口令错或用户名错都 401", async () => {
  await withApp({ auth: WITH_PASSWORD }, async ({ app }) => {
    const ok = await app.inject({
      method: "GET",
      url: "/api/config",
      headers: { authorization: basicHeader("readpico", "s3cret") },
    });
    assert.equal(ok.statusCode, 200);

    const wrongPassword = await app.inject({
      method: "GET",
      url: "/api/config",
      headers: { authorization: basicHeader("readpico", "nope") },
    });
    assert.equal(wrongPassword.statusCode, 401);
    assert.equal(wrongPassword.headers["www-authenticate"], 'Basic realm="Read Pico"');

    const wrongUser = await app.inject({
      method: "GET",
      url: "/api/config",
      headers: { authorization: basicHeader("admin", "s3cret") },
    });
    assert.equal(wrongUser.statusCode, 401);

    // 回环也不因地址放行：设了口令就只有口令。
    // Loopback is not trusted either: with a password set only the password counts.
    const loopbackNoHeader = await app.inject({ method: "GET", url: "/api/config" });
    assert.equal(loopbackNoHeader.statusCode, 401);
  });
});

test("没设口令：回环 + 反代头 → 401；设了口令 + 同样的头 + 正确 Basic → 200", async () => {
  // 隧道 / 反代转来的请求 socket 地址也是 127.0.0.1，所以看头不能只看地址。
  // A tunneled or proxied request also has a 127.0.0.1 socket, so the headers decide.
  const proxyHeaders: readonly (readonly [string, string])[] = [
    ["x-forwarded-for", "203.0.113.7"],
    ["forwarded", "for=203.0.113.7"],
    ["cf-connecting-ip", "203.0.113.7"],
    ["x-real-ip", "203.0.113.7"],
  ];

  await withApp({ auth: NO_PASSWORD }, async ({ app }) => {
    for (const [name, value] of proxyHeaders) {
      const response = await app.inject({
        method: "GET",
        url: "/api/config",
        remoteAddress: "127.0.0.1",
        headers: { [name]: value },
      });
      assert.equal(response.statusCode, 401, `${name} 必须拒绝 / must be refused`);
      assert.equal(response.headers["www-authenticate"], 'Basic realm="Read Pico"');
    }

    // 不带反代头的本机直连仍然放行，证明不是一刀切。
    // A direct local request without proxy headers still passes, so it is not a blanket refusal.
    const direct = await app.inject({ method: "GET", url: "/api/config", remoteAddress: "127.0.0.1" });
    assert.equal(direct.statusCode, 200);
  });

  await withApp({ auth: WITH_PASSWORD }, async ({ app }) => {
    const response = await app.inject({
      method: "GET",
      url: "/api/config",
      remoteAddress: "127.0.0.1",
      headers: { "x-forwarded-for": "203.0.113.7", authorization: basicHeader("readpico", "s3cret") },
    });
    assert.equal(response.statusCode, 200);
  });
});

/* ---- 配置 / Config ---- */

test("首次启动落一份缺省配置：GET /api/config 能直接读到 snake_case 形状", async () => {
  await withApp({ auth: NO_PASSWORD }, async ({ app, configPath }) => {
    // 配置目录都不存在时启动：服务自己建目录并写文件。
    // Booted with no config directory at all; the service creates the dir and the file.
    await access(configPath);
    const response = await app.inject({ method: "GET", url: "/api/config" });
    assert.equal(response.statusCode, 200);
    const body = response.json() as { device: { host: string }; push: { intervalMs: number; source: string } };
    assert.equal(body.device.host, "127.0.0.1");
    assert.equal(body.push.intervalMs, 300000);
    assert.equal(body.push.source, "clock");
  });
});

test("PUT /api/config：intervalMs 太小 400 且 code 指到那一段", async () => {
  await withApp({ auth: NO_PASSWORD }, async ({ app }) => {
    const response = await app.inject({
      method: "PUT",
      url: "/api/config",
      headers: JSON_HEADERS,
      payload: JSON.stringify(configBody(30000)),
    });
    assert.equal(response.statusCode, 400);
    assert.equal((response.json() as { code: string }).code, "push.intervalMs");
    assert.equal(response.headers["content-type"], "application/json; charset=utf-8");
  });
});

test("PUT /api/config 合法：200、已落盘，重新 loadConfig 读回相等", async () => {
  await withApp({ auth: NO_PASSWORD }, async ({ app, configPath }) => {
    const payload = configBody(600000);
    const response = await app.inject({
      method: "PUT",
      url: "/api/config",
      headers: JSON_HEADERS,
      payload: JSON.stringify(payload),
    });
    assert.equal(response.statusCode, 200);
    // 应答是盘上那份 JSON，不是内存模型；模型再读回应与它相等，默认 source 是 clock。
    // The answer is the JSON on disk, not the model; reading it back must match the model, and
    // the default source is clock.
    assert.equal((response.json() as { push: { source: string } }).push.source, "clock");
    assert.deepEqual(await loadConfig(configPath), parseConfig(payload));
  });
});

/* ---- 调度与设备 / Scheduling and device ---- */

test("改 push.intervalMs 会重建调度器；POST /api/push 强制重发当前快照并绕过限频", async () => {
  const device = await startFakeDevice();
  try {
    await withApp({ auth: NO_PASSWORD, now: clockNow }, async ({ app }) => {
      const first = await app.inject({
        method: "PUT",
        url: "/api/config",
        headers: JSON_HEADERS,
        payload: JSON.stringify(configBody(60000, device.port)),
      });
      assert.equal(first.statusCode, 200);

      const pushed = await app.inject({ method: "POST", url: "/api/push" });
      assert.equal(pushed.statusCode, 200);
      assert.deepEqual(pushed.json(), { status: "pushed", pages: 1 });
      assert.equal(device.frames(), 1);

      // 同一时刻内容未变再推：手动立即推送绕过节拍、指纹与客户端限频，设备再收一帧。
      // Pushing unchanged content at the same instant: a manual immediate push bypasses the due
      // check, the fingerprint and the client rate limit, so another frame lands.
      const forced = await app.inject({ method: "POST", url: "/api/push" });
      assert.deepEqual(forced.json(), { status: "pushed", pages: 1 });
      assert.equal(device.frames(), 2);

      const changed = await app.inject({
        method: "PUT",
        url: "/api/config",
        headers: JSON_HEADERS,
        payload: JSON.stringify(configBody(300000, device.port)),
      });
      assert.equal(changed.statusCode, 200);

      // 新调度器没有历史（lastAttemptAt 归零），这是重建的直接证据。
      // A fresh scheduler has no history (lastAttemptAt back to 0), which is the direct evidence.
      const state = await app.inject({ method: "GET", url: "/api/device" });
      const body = state.json() as { ok: boolean; lastAttemptAt: number; lastOutcome: unknown };
      assert.equal(body.ok, true);
      assert.equal(body.lastAttemptAt, 0);
      // 改配置不跑一拍，lastOutcome 留下的还是上一次真正的推送。
      // A config change runs no tick, so lastOutcome still holds the last real push.
      assert.deepEqual(body.lastOutcome, { status: "pushed", pages: 1 });

      // 新配置下再手动立即推：仍能立即送达，设备再收一帧。
      // A manual immediate push under the new config still delivers at once, adding one more frame.
      advance(300000);
      const again = await app.inject({ method: "POST", url: "/api/push" });
      assert.deepEqual(again.json(), { status: "pushed", pages: 1 });
      assert.equal(device.frames(), 3);
    });
  } finally {
    await device.close();
  }
});

test("健康度跨调度器重建保留：失败 2 次 → 改配置 → 再失败 1 次，仍是 3 且降级", async () => {
  await withApp({ auth: NO_PASSWORD, now: clockNow }, async ({ app }) => {
    // 端口 1 上没有人听：每一拍都是 skipped:unreachable，正好算一次失败。
    // Nothing listens on port 1, so every tick is skipped:unreachable, which counts as one failure.
    const save = (intervalMs: number) =>
      app.inject({
        method: "PUT",
        url: "/api/config",
        headers: JSON_HEADERS,
        payload: JSON.stringify(configBody(intervalMs, 1)),
      });
    assert.equal((await save(60000)).statusCode, 200);

    // 每拍先跨过 client 的 60 s 限频窗口：上一用例的成功推送会把模块级限频表推到现在。
    // Each tick first steps past the client's 60 s rate-limit window: the previous case's successful
    // push left the module-level table at the current clock.
    const tick = async (): Promise<unknown> => {
      advance(60000);
      return (await app.inject({ method: "POST", url: "/api/push" })).json();
    };
    assert.deepEqual(await tick(), { status: "skipped", reason: "unreachable" });
    assert.deepEqual(await tick(), { status: "skipped", reason: "unreachable" });

    type DeviceBody = {
      health: { consecutiveFailures: number; lastInSyncAt: number };
      degraded: boolean;
    };
    const before = (await app.inject({ method: "GET", url: "/api/device" })).json() as DeviceBody;
    assert.equal(before.health.consecutiveFailures, 2);
    assert.equal(before.degraded, false);

    // 改一格配置就会重建调度器；健康度不该跟着清零，这是本用例的核心。
    // One changed setting rebuilds the scheduler; health must not be cleared with it, which is what
    // this case is about.
    assert.equal((await save(120000)).statusCode, 200);
    assert.deepEqual(await tick(), { status: "skipped", reason: "unreachable" });

    const after = (await app.inject({ method: "GET", url: "/api/device" })).json() as DeviceBody;
    assert.equal(after.health.consecutiveFailures, 3);
    // 一次都没成功过，所以只知道失败拍数，不知道上次成功时刻。
    // Nothing has ever succeeded, so only the failure run is known, not a last success time.
    assert.equal(after.health.lastInSyncAt, 0);
    assert.equal(after.degraded, true);
  });
});

test("并发两次 POST /api/push：一拍在跑，另一拍直接跳过", async () => {
  const device = await startFakeDevice();
  try {
    await withApp({ auth: NO_PASSWORD, now: clockNow }, async ({ app }) => {
      await app.inject({
        method: "PUT",
        url: "/api/config",
        headers: JSON_HEADERS,
        payload: JSON.stringify(configBody(60000, device.port)),
      });

      // 先跨过上一拍留下的限频窗口，两个并发请求才都不会被 client 挡住。
      // Step past the window the previous case left behind so neither concurrent request is held
      // back by the client's rate limit.
      advance(60000);
      const [left, right] = await Promise.all([
        app.inject({ method: "POST", url: "/api/push" }),
        app.inject({ method: "POST", url: "/api/push" }),
      ]);
      const statuses = [left.json() as { status: string }, right.json() as { status: string }].map(
        (body) => body.status,
      );
      assert.deepEqual(statuses.sort(), ["pushed", "skipped"]);
      assert.equal(device.frames(), 1);
    });
  } finally {
    await device.close();
  }
});

test("GET /api/device：设备不可达仍是 200 + unreachable", async () => {
  await withApp({ auth: NO_PASSWORD }, async ({ app }) => {
    // 端口 1 上没有任何东西在听，连接会被立刻拒掉。
    // Nothing listens on port 1, so the connection is refused at once.
    await app.inject({
      method: "PUT",
      url: "/api/config",
      headers: JSON_HEADERS,
      payload: JSON.stringify(configBody(60000, 1)),
    });
    const response = await app.inject({ method: "GET", url: "/api/device" });
    assert.equal(response.statusCode, 200);
    // 离线分支也带健康度、降级与最后一次真实结果：设备读不到时网页恰恰最需要「已经多久没更新」，
    // 而原因不能再退成「还没有推送记录」。
    // The offline branch carries health, degraded and the last real outcome too: an unreadable device
    // is exactly when the page needs "how long since an update", and the reason must not fall back to
    // "nothing pushed yet".
    const body = response.json() as {
      ok: boolean;
      reason: string;
      degraded: boolean;
      lastOutcome: unknown;
      health: { consecutiveFailures: number; lastInSyncAt: number };
    };
    assert.equal(body.ok, false);
    assert.equal(body.reason, "unreachable");
    assert.equal(body.degraded, false);
    assert.equal(body.health.consecutiveFailures, 0);
    assert.ok("lastOutcome" in body);

    // 推一拍失败后再看：离线分支带的是那一次的结果，不是 undefined。
    // After one failing tick the offline branch carries that outcome, not undefined.
    assert.deepEqual((await app.inject({ method: "POST", url: "/api/push" })).json(), {
      status: "skipped",
      reason: "unreachable",
    });
    const again = (await app.inject({ method: "GET", url: "/api/device" })).json() as typeof body;
    assert.deepEqual(again.lastOutcome, { status: "skipped", reason: "unreachable" });
  });
});

/* ---- 请求体上限 / Body cap ---- */

test("请求体超过 64 KiB → 413", async () => {
  await withApp({ auth: NO_PASSWORD }, async ({ app }) => {
    const payload = JSON.stringify({
      ...configBody(60000),
      dashboard: { title: "x", blocks: [{ type: "text", body: "a".repeat(70 * 1024) }] },
    });
    const response = await app.inject({
      method: "PUT",
      url: "/api/config",
      headers: JSON_HEADERS,
      payload,
    });
    assert.equal(response.statusCode, 413);
    assert.equal(response.headers["content-type"], "application/json; charset=utf-8");
  });
});

/* ---- 照片 / Photos ---- */

test("POST /api/image：合法 PNG 200，id 存在，文件真的在 data/images/ 里", async () => {
  await withApp({ auth: NO_PASSWORD }, async ({ app, configPath }) => {
    const upload = pngUpload();
    const response = await app.inject({ method: "POST", url: "/api/image", headers: upload.headers, payload: upload.payload });

    assert.equal(response.statusCode, 200);
    const answer = response.json() as { id: string; bytes: number; width: number; height: number };
    assert.match(answer.id, /^[0-9a-f]{12}\.png$/);
    assert.equal(answer.width, 684);
    assert.equal(answer.height, 1216);
    assert.ok(answer.bytes > 100, `只有 ${answer.bytes} 字节 / too small`);
    assert.deepEqual(Object.keys(answer).sort(), ["bytes", "height", "id", "width"]);

    // 落盘检查：目录与文件都真的在，字节数与应答一致。
    // The write check: directory and file both exist and the size matches the answer.
    const info = await stat(join(imagesDirOf(configPath), answer.id));
    assert.equal(info.size, answer.bytes);
  });
});

test("POST /api/image：同一张图再传一次回到同一个 id，目录里只有一份", async () => {
  await withApp({ auth: NO_PASSWORD }, async ({ app, configPath }) => {
    const upload = pngUpload();
    const first = await app.inject({ method: "POST", url: "/api/image", headers: upload.headers, payload: upload.payload });
    const second = await app.inject({ method: "POST", url: "/api/image", headers: upload.headers, payload: upload.payload });

    assert.equal(first.statusCode, 200);
    assert.equal(second.statusCode, 200);
    const firstId = (first.json() as { id: string }).id;
    assert.equal((second.json() as { id: string }).id, firstId);

    const listing = await app.inject({ method: "GET", url: "/api/images" });
    const images = (listing.json() as { images: { id: string }[] }).images;
    assert.deepEqual(
      images.map((row) => row.id),
      [firstId],
    );
    assert.equal((await stat(join(imagesDirOf(configPath), firstId))).isFile(), true);
  });
});

test("POST /api/image：按内容嗅探，非图片字节 415 type 且不落盘；PNG 字节配 octet-stream 成功", async () => {
  await withApp({ auth: NO_PASSWORD }, async ({ app, configPath }) => {
    const garbage = multipartPayload([
      { name: "file", filename: "photo.png", type: "image/png", value: Buffer.from("not an image at all", "utf8") },
    ]);
    const refused = await app.inject({
      method: "POST",
      url: "/api/image",
      headers: garbage.headers,
      payload: garbage.payload,
    });
    assert.equal(refused.statusCode, 415);
    assert.equal((refused.json() as { code: string }).code, "type");
    await assert.rejects(stat(imagesDirOf(configPath)));

    const sniffed = multipartPayload([
      { name: "file", filename: "photo.bin", type: "application/octet-stream", value: samplePng() },
    ]);
    const accepted = await app.inject({
      method: "POST",
      url: "/api/image",
      headers: sniffed.headers,
      payload: sniffed.payload,
    });
    assert.equal(accepted.statusCode, 200);
    assert.match((accepted.json() as { id: string }).id, /^[0-9a-f]{12}\.png$/);
  });
});

test("POST /api/image：PNG 魔数但内容解不开 → 422 decode 且不落盘", async () => {
  await withApp({ auth: NO_PASSWORD }, async ({ app, configPath }) => {
    const corrupt = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("broken", "utf8")]);
    const upload = multipartPayload([{ name: "file", filename: "bad.png", type: "image/png", value: corrupt }]);
    const response = await app.inject({
      method: "POST",
      url: "/api/image",
      headers: upload.headers,
      payload: upload.payload,
    });
    assert.equal(response.statusCode, 422);
    assert.equal((response.json() as { code: string }).code, "decode");
    await assert.rejects(stat(imagesDirOf(configPath)));
  });
});

test("POST /api/image：超过 50 MiB → 413", async () => {
  await withApp({ auth: NO_PASSWORD }, async ({ app }) => {
    const oversize = multipartPayload([
      { name: "file", filename: "huge.png", type: "image/png", value: Buffer.alloc(PHOTO_MAX_BYTES + 1, 0x41) },
    ]);
    const response = await app.inject({
      method: "POST",
      url: "/api/image",
      headers: oversize.headers,
      payload: oversize.payload,
    });
    assert.equal(response.statusCode, 413);
    assert.equal((response.json() as { code: string }).code, "too_large");
  });
});

test("GET /api/images：目录不存在时空数组，传一张后有一条", async () => {
  await withApp({ auth: NO_PASSWORD }, async ({ app }) => {
    const empty = await app.inject({ method: "GET", url: "/api/images" });
    assert.equal(empty.statusCode, 200);
    assert.deepEqual(empty.json(), { images: [] });

    const upload = pngUpload();
    const created = await app.inject({ method: "POST", url: "/api/image", headers: upload.headers, payload: upload.payload });
    const id = (created.json() as { id: string }).id;

    const listing = await app.inject({ method: "GET", url: "/api/images" });
    const body = listing.json() as { images: { id: string; bytes: number; modified: number }[] };
    assert.equal(body.images.length, 1);
    assert.equal(body.images[0]!.id, id);
    assert.equal(typeof body.images[0]!.bytes, "number");
    assert.equal(typeof body.images[0]!.modified, "number");
  });
});

test("GET /api/images：超过旧 100 条上限，返回全部且最多 1000 条", async () => {
  await withApp({ auth: NO_PASSWORD }, async ({ app, configPath }) => {
    const dir = imagesDirOf(configPath);
    await mkdir(dir, { recursive: true });
    const written: string[] = [];
    for (let index = 0; index < 1005; index += 1) {
      const id = `${index.toString(16).padStart(12, "0")}.png`;
      written.push(id);
      await writeFile(join(dir, id), Buffer.from("x"));
    }
    const listing = await app.inject({ method: "GET", url: "/api/images" });
    assert.equal(listing.statusCode, 200);
    const images = (listing.json() as { images: { id: string }[] }).images;
    assert.equal(images.length, 1000);
    assert.equal(new Set(images.map((row) => row.id)).size, 1000);
    const known = new Set(written);
    for (const row of images) assert.equal(known.has(row.id), true);
  });
});

test("push.source=image：PUT 配置后预览回那张照片的 PNG", async () => {
  await withApp({ auth: NO_PASSWORD }, async ({ app }) => {
    const upload = pngUpload();
    const created = await app.inject({ method: "POST", url: "/api/image", headers: upload.headers, payload: upload.payload });
    const id = (created.json() as { id: string }).id;

    const saved = await app.inject({
      method: "PUT",
      url: "/api/config",
      headers: JSON_HEADERS,
      payload: JSON.stringify(imageConfigBody(id)),
    });
    assert.equal(saved.statusCode, 200);

    // 预览是单张当前图：页码参数被忽略，page=2 也照样出图；设备不可读时按横版 1216×684。
    // The preview is the single current photo: page is ignored and page=2 still paints; an
    // unreadable device falls back to landscape 1216x684.
    const preview = await app.inject({ method: "GET", url: "/api/preview.png?page=2" });
    assert.equal(preview.statusCode, 200);
    assert.match(String(preview.headers["content-type"]), /image\/png/);
    assert.deepEqual([...preview.rawPayload.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
    assert.deepEqual(pngSize(preview.rawPayload), { width: 1216, height: 684 });
  });
});

test("push.source=image：预览按设备 /state 朝向出横版或竖版 PNG", async () => {
  for (const [deviceOrientation, expected] of [
    [undefined, { width: 1216, height: 684 }],
    ["portrait", { width: 684, height: 1216 }],
  ] as const) {
    const device = await startFakeDevice(
      deviceOrientation === undefined ? {} : { orientation: deviceOrientation },
    );
    try {
      await withApp({ auth: NO_PASSWORD }, async ({ app }) => {
        const upload = pngUpload();
        const created = await app.inject({
          method: "POST",
          url: "/api/image",
          headers: upload.headers,
          payload: upload.payload,
        });
        const id = (created.json() as { id: string }).id;
        const saved = await app.inject({
          method: "PUT",
          url: "/api/config",
          headers: JSON_HEADERS,
          payload: JSON.stringify(imageConfigBody(id, device.port)),
        });
        assert.equal(saved.statusCode, 200);
        const preview = await app.inject({ method: "GET", url: "/api/preview.png" });
        assert.equal(preview.statusCode, 200);
        assert.match(String(preview.headers["content-type"]), /image\/png/);
        assert.deepEqual(pngSize(preview.rawPayload), expected);
      });
    } finally {
      await device.close();
    }
  }
});

test("push.source=image：预览按配置 photoFit 与 rotatePortrait 出不同 PNG", async () => {
  await withApp({ auth: NO_PASSWORD }, async ({ app }) => {
    const upload = multipartPayload([
      { name: "file", filename: "portrait.png", type: "image/png", value: samplePng(60, 120) },
    ]);
    const created = await app.inject({
      method: "POST",
      url: "/api/image",
      headers: upload.headers,
      payload: upload.payload,
    });
    const id = (created.json() as { id: string }).id;

    const previewWith = async (extra: Record<string, unknown>): Promise<Buffer> => {
      const saved = await app.inject({
        method: "PUT",
        url: "/api/config",
        headers: JSON_HEADERS,
        payload: JSON.stringify(imageConfigBody(id, 80, extra)),
      });
      assert.equal(saved.statusCode, 200);
      const preview = await app.inject({ method: "GET", url: "/api/preview.png" });
      assert.equal(preview.statusCode, 200);
      assert.match(String(preview.headers["content-type"]), /image\/png/);
      assert.deepEqual(pngSize(preview.rawPayload), { width: 1216, height: 684 });
      return preview.rawPayload;
    };

    const cover = await previewWith({ photoFit: "cover" });
    const contain = await previewWith({ photoFit: "contain" });
    assert.ok(Buffer.compare(cover, contain) !== 0);

    const rotated = await previewWith({ photoFit: "cover", rotatePortrait: true });
    assert.ok(Buffer.compare(cover, rotated) !== 0);
  });
});

test("push.source=image：POST /api/push 推照片组，多页分别送达假设备", async () => {
  const device = await startFakeDevice();
  try {
    await withApp({ auth: NO_PASSWORD, now: clockNow }, async ({ app }) => {
      const firstUpload = multipartPayload([
        { name: "file", filename: "a.png", type: "image/png", value: samplePng(240, 320, "#2a3b8f") },
      ]);
      const first = await app.inject({
        method: "POST",
        url: "/api/image",
        headers: firstUpload.headers,
        payload: firstUpload.payload,
      });
      const firstId = (first.json() as { id: string }).id;
      const secondUpload = multipartPayload([
        { name: "file", filename: "b.png", type: "image/png", value: samplePng(240, 320, "#b83b2a") },
      ]);
      const second = await app.inject({
        method: "POST",
        url: "/api/image",
        headers: secondUpload.headers,
        payload: secondUpload.payload,
      });
      const secondId = (second.json() as { id: string }).id;

      const saved = await app.inject({
        method: "PUT",
        url: "/api/config",
        headers: JSON_HEADERS,
        payload: JSON.stringify(imageConfigBody(firstId, device.port)),
      });
      assert.equal(saved.statusCode, 200);

      const pushed = await app.inject({ method: "POST", url: "/api/push" });
      assert.equal(pushed.statusCode, 200);
      assert.deepEqual(pushed.json(), { status: "pushed", pages: 2 });
      assert.equal(device.frames(), 2);
      assert.ok(secondId.length > 0);
    });
  } finally {
    await device.close();
  }
});

test("push.source=image 但文件不存在：预览 500 且 code 是 image", async () => {
  await withApp({ auth: NO_PASSWORD }, async ({ app }) => {
    await app.inject({
      method: "PUT",
      url: "/api/config",
      headers: JSON_HEADERS,
      payload: JSON.stringify(imageConfigBody("0123456789ab.png")),
    });
    const preview = await app.inject({ method: "GET", url: "/api/preview.png" });
    assert.equal(preview.statusCode, 500);
    assert.equal((preview.json() as { code: string }).code, "image");
  });
});

test("push.image 带 ../ 走不出图片目录：预览 500 且 code 是 image", async () => {
  await withApp({ auth: NO_PASSWORD }, async ({ app }) => {
    await app.inject({
      method: "PUT",
      url: "/api/config",
      headers: JSON_HEADERS,
      payload: JSON.stringify(imageConfigBody("../../config.json")),
    });
    const preview = await app.inject({ method: "GET", url: "/api/preview.png" });
    assert.equal(preview.statusCode, 500);
    assert.equal((preview.json() as { code: string }).code, "image");
  });
});

test("上传照片但内容源仍是默认 clock：预览是横版时钟，不是照片", async () => {
  await withApp({ auth: NO_PASSWORD, weather: NO_WEATHER }, async ({ app }) => {
    const upload = pngUpload();
    const created = await app.inject({ method: "POST", url: "/api/image", headers: upload.headers, payload: upload.payload });
    assert.equal(created.statusCode, 200);

    const config = await app.inject({ method: "GET", url: "/api/config" });
    assert.equal((config.json() as { push: { source: string } }).push.source, "clock");

    // 默认源是横版时钟：page 参数被忽略，仍是 1216×684 的时钟预览。
    // The default source is the landscape clock: page is ignored and the preview stays 1216x684.
    const preview = await app.inject({ method: "GET", url: "/api/preview.png?page=2" });
    assert.equal(preview.statusCode, 200);
    assert.deepEqual(pngSize(preview.rawPayload), { width: 1216, height: 684 });
  });
});

test("照片路由都在口令后面：设了口令后不带 Basic 一律 401", async () => {
  await withApp({ auth: WITH_PASSWORD }, async ({ app }) => {
    const listing = await app.inject({ method: "GET", url: "/api/images" });
    assert.equal(listing.statusCode, 401);

    const upload = pngUpload();
    const refused = await app.inject({
      method: "POST",
      url: "/api/image",
      headers: upload.headers,
      payload: upload.payload,
    });
    assert.equal(refused.statusCode, 401);

    const thumbRefused = await app.inject({ method: "GET", url: "/api/image/0123456789ab.png/thumb" });
    assert.equal(thumbRefused.statusCode, 401);
    const deleteRefused = await app.inject({ method: "DELETE", url: "/api/image/0123456789ab.png" });
    assert.equal(deleteRefused.statusCode, 401);

    const allowed = await app.inject({
      method: "GET",
      url: "/api/images",
      headers: { authorization: basicHeader("readpico", "s3cret") },
    });
    assert.equal(allowed.statusCode, 200);
  });
});

test("POST /api/image：fit / rotate 写在文件之后也认，且真的改变解码结果", async () => {
  await withApp({ auth: NO_PASSWORD }, async ({ app }) => {
    const upload = multipartPayload([
      { name: "file", filename: "../../evil.png", type: "image/png", value: samplePng(200, 900) },
      { name: "fit", value: "cover" },
      { name: "rotate", value: "180" },
    ]);
    const response = await app.inject({
      method: "POST",
      url: "/api/image",
      headers: upload.headers,
      payload: upload.payload,
    });

    // 上传时给的文件名不参与命名：id 只由内容决定，`../` 因此带不出去。
    // The client's file name plays no part: the id comes from the content only, so `../` goes nowhere.
    assert.equal(response.statusCode, 200);
    assert.match((response.json() as { id: string }).id, /^[0-9a-f]{12}\.png$/);
  });
});

test("POST /api/image：多文件一次传 2 张得到 results 两条 ok", async () => {
  await withApp({ auth: NO_PASSWORD }, async ({ app }) => {
    const upload = multipartPayload([
      { name: "file", filename: "a.png", type: "image/png", value: samplePng(240, 320, "#2a3b8f") },
      { name: "file", filename: "b.png", type: "image/png", value: samplePng(240, 320, "#b83b2a") },
    ]);
    const response = await app.inject({
      method: "POST",
      url: "/api/image",
      headers: upload.headers,
      payload: upload.payload,
    });
    assert.equal(response.statusCode, 200);
    const body = response.json() as {
      results: { file: string; ok: boolean; id: string; bytes: number; width: number; height: number }[];
    };
    assert.equal(body.results.length, 2);
    assert.deepEqual(
      body.results.map((row) => [row.file, row.ok, row.width, row.height]),
      [
        ["a.png", true, 684, 1216],
        ["b.png", true, 684, 1216],
      ],
    );
    assert.match(body.results[0]!.id, /^[0-9a-f]{12}\.png$/);
    assert.match(body.results[1]!.id, /^[0-9a-f]{12}\.png$/);
    assert.notEqual(body.results[0]!.id, body.results[1]!.id);
  });
});

test("POST /api/image：多文件里一个坏字节不影响另一张，200 且一 ok 一失败", async () => {
  await withApp({ auth: NO_PASSWORD }, async ({ app }) => {
    const upload = multipartPayload([
      { name: "file", filename: "good.png", type: "image/png", value: samplePng() },
      { name: "file", filename: "bad.txt", type: "text/plain", value: Buffer.from("nope", "utf8") },
    ]);
    const response = await app.inject({
      method: "POST",
      url: "/api/image",
      headers: upload.headers,
      payload: upload.payload,
    });
    assert.equal(response.statusCode, 200);
    const body = response.json() as {
      results: (
        | { file: string; ok: true; id: string; bytes: number; width: number; height: number }
        | { file: string; ok: false; status: number; code: string; message: string }
      )[];
    };
    assert.equal(body.results.length, 2);
    assert.equal(body.results[0]!.file, "good.png");
    assert.equal(body.results[0]!.ok, true);
    assert.equal(body.results[1]!.file, "bad.txt");
    assert.equal(body.results[1]!.ok, false);
    const failed = body.results[1] as { status: number; code: string; message: string };
    assert.equal(failed.status, 415);
    assert.equal(failed.code, "type");
    assert.equal(typeof failed.message, "string");
  });
});

test("POST /api/image：超过 20 个文件 → 422 too_many", async () => {
  await withApp({ auth: NO_PASSWORD }, async ({ app }) => {
    const png = samplePng();
    const parts = Array.from({ length: 21 }, (_, index) => ({
      name: "file",
      filename: `photo-${index}.png`,
      type: "image/png",
      value: png,
    }));
    const upload = multipartPayload(parts);
    const response = await app.inject({
      method: "POST",
      url: "/api/image",
      headers: upload.headers,
      payload: upload.payload,
    });
    assert.equal(response.statusCode, 422);
    assert.equal((response.json() as { code: string }).code, "too_many");
  });
});

test("POST /api/image：JPEG 嗅探为 jpg，原图 Content-Type 是 image/jpeg", async () => {
  await withApp({ auth: NO_PASSWORD }, async ({ app }) => {
    const jpeg = sampleJpeg();
    const upload = multipartPayload([
      { name: "file", filename: "photo.bin", type: "application/octet-stream", value: jpeg },
    ]);
    const created = await app.inject({
      method: "POST",
      url: "/api/image",
      headers: upload.headers,
      payload: upload.payload,
    });
    assert.equal(created.statusCode, 200);
    const id = (created.json() as { id: string }).id;
    assert.match(id, /^[0-9a-f]{12}\.jpg$/);

    const original = await app.inject({ method: "GET", url: `/api/image/${id}` });
    assert.equal(original.statusCode, 200);
    assert.match(String(original.headers["content-type"]), /^image\/jpeg/);
    assert.ok(original.rawPayload.equals(jpeg));
  });
});

test("DELETE /api/image/:id：删除成功文件消失，不存在 404 not_found", async () => {
  await withApp({ auth: NO_PASSWORD }, async ({ app, configPath }) => {
    const upload = pngUpload();
    const created = await app.inject({ method: "POST", url: "/api/image", headers: upload.headers, payload: upload.payload });
    const id = (created.json() as { id: string }).id;

    const removed = await app.inject({ method: "DELETE", url: `/api/image/${id}` });
    assert.equal(removed.statusCode, 200);
    assert.deepEqual(removed.json(), { deleted: id, image: null });
    await assert.rejects(stat(join(imagesDirOf(configPath), id)));

    const again = await app.inject({ method: "DELETE", url: `/api/image/${id}` });
    assert.equal(again.statusCode, 404);
    assert.equal((again.json() as { code: string }).code, "not_found");
  });
});

test("DELETE /api/image/:id：删当前源自动换最新剩余，删最后一张变 null", async () => {
  await withApp({ auth: NO_PASSWORD }, async ({ app, configPath }) => {
    const firstUpload = multipartPayload([
      { name: "file", filename: "a.png", type: "image/png", value: samplePng(240, 320, "#2a3b8f") },
    ]);
    const first = await app.inject({ method: "POST", url: "/api/image", headers: firstUpload.headers, payload: firstUpload.payload });
    const firstId = (first.json() as { id: string }).id;
    const secondUpload = multipartPayload([
      { name: "file", filename: "b.png", type: "image/png", value: samplePng(240, 320, "#b83b2a") },
    ]);
    const second = await app.inject({ method: "POST", url: "/api/image", headers: secondUpload.headers, payload: secondUpload.payload });
    const secondId = (second.json() as { id: string }).id;

    // 明确让 second 的修改时间更新。/ Make the second photo clearly the newest.
    const nowSec = Date.now() / 1000;
    await utimes(join(imagesDirOf(configPath), firstId), nowSec - 100, nowSec - 100);
    await utimes(join(imagesDirOf(configPath), secondId), nowSec, nowSec);

    const saved = await app.inject({
      method: "PUT",
      url: "/api/config",
      headers: JSON_HEADERS,
      payload: JSON.stringify(imageConfigBody(firstId)),
    });
    assert.equal(saved.statusCode, 200);

    const removedFirst = await app.inject({ method: "DELETE", url: `/api/image/${firstId}` });
    assert.equal(removedFirst.statusCode, 200);
    assert.deepEqual(removedFirst.json(), { deleted: firstId, image: secondId });
    const configAfter = await app.inject({ method: "GET", url: "/api/config" });
    assert.equal((configAfter.json() as { push: { image: string | null } }).push.image, secondId);

    const removedLast = await app.inject({ method: "DELETE", url: `/api/image/${secondId}` });
    assert.equal(removedLast.statusCode, 200);
    assert.deepEqual(removedLast.json(), { deleted: secondId, image: null });
    const configLast = await app.inject({ method: "GET", url: "/api/config" });
    assert.equal((configLast.json() as { push: { image: string | null } }).push.image, null);
  });
});

test("GET /api/image/:id 原图类型正确，thumb 与 view 都是 JPEG 且缩略图小于大图", async () => {
  await withApp({ auth: NO_PASSWORD }, async ({ app }) => {
    const pixels = samplePng(1200, 1600);
    const upload = multipartPayload([{ name: "file", filename: "big.png", type: "image/png", value: pixels }]);
    const created = await app.inject({
      method: "POST",
      url: "/api/image",
      headers: upload.headers,
      payload: upload.payload,
    });
    assert.equal(created.statusCode, 200);
    const id = (created.json() as { id: string }).id;

    const original = await app.inject({ method: "GET", url: `/api/image/${id}` });
    assert.equal(original.statusCode, 200);
    assert.match(String(original.headers["content-type"]), /^image\/png/);
    assert.ok(original.rawPayload.equals(pixels));

    const thumb = await app.inject({ method: "GET", url: `/api/image/${id}/thumb` });
    assert.equal(thumb.statusCode, 200);
    assert.match(String(thumb.headers["content-type"]), /^image\/jpeg/);
    assert.equal(thumb.headers["cache-control"], "public, max-age=3600");
    assert.deepEqual([...thumb.rawPayload.subarray(0, 3)], [0xff, 0xd8, 0xff]);
    const thumbImage = await loadImage(thumb.rawPayload);
    assert.equal(Math.max(thumbImage.width, thumbImage.height), 320);

    const view = await app.inject({ method: "GET", url: `/api/image/${id}/view` });
    assert.equal(view.statusCode, 200);
    assert.match(String(view.headers["content-type"]), /^image\/jpeg/);
    assert.equal(view.headers["cache-control"], "public, max-age=3600");
    assert.deepEqual([...view.rawPayload.subarray(0, 3)], [0xff, 0xd8, 0xff]);
    const viewImage = await loadImage(view.rawPayload);
    assert.equal(Math.max(viewImage.width, viewImage.height), 1600);
    assert.ok(thumb.rawPayload.length < view.rawPayload.length, "缩略图应小于大图 / thumbnail should be smaller than view");
  });
});

test("照片按 id 取/删/预览：非法 id 400，合法但不存在的 id 404", async () => {
  await withApp({ auth: NO_PASSWORD }, async ({ app }) => {
    const bad = await app.inject({ method: "GET", url: "/api/image/zzz.png" });
    assert.equal(bad.statusCode, 400);
    assert.equal((bad.json() as { code: string }).code, "id");

    const traversal = await app.inject({ method: "GET", url: "/api/image/..%2Fx/thumb" });
    assert.equal(traversal.statusCode, 400);
    assert.equal((traversal.json() as { code: string }).code, "id");

    const missing = await app.inject({ method: "GET", url: "/api/image/0123456789ab.png" });
    assert.equal(missing.statusCode, 404);
    assert.equal((missing.json() as { code: string }).code, "not_found");

    const deleteBad = await app.inject({ method: "DELETE", url: "/api/image/zzz.png" });
    assert.equal(deleteBad.statusCode, 400);
    assert.equal((deleteBad.json() as { code: string }).code, "id");

    const viewBad = await app.inject({ method: "GET", url: "/api/image/zzz.png/view" });
    assert.equal(viewBad.statusCode, 400);
    assert.equal((viewBad.json() as { code: string }).code, "id");
  });
});

test("storePhoto：假 HEIC 只过嗅探不过解码 → 422 decode 且不落盘", async () => {
  const dir = await mkdtemp(join(tmpdir(), "readpico-photo-store-"));
  const configPath = join(dir, "data", "config.json");
  try {
    const fakeHeic = Buffer.alloc(64, 0);
    fakeHeic.write("ftyp", 4, "ascii");
    fakeHeic.write("heic", 8, "ascii");
    await assert.rejects(
      storePhoto(configPath, fakeHeic),
      (error: unknown) =>
        error instanceof PhotoStoreError && error.code === "decode" && error.status === 422,
    );
    await assert.rejects(stat(imagesDirOf(configPath)));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/* ---- 书库 / Books ---- */

// 书库目录跟着配置文件走：`data/books/` 就在 `data/config.json` 旁边。
// The book directory follows the config file: `data/books/` sits beside `data/config.json`.
function booksDirOf(configPath: string): string {
  return join(dirname(configPath), "books");
}

// 一本书的 multipart 体：文件名决定落盘名字与扩展名。
// One book's multipart body; the file name decides the stored name and the extension.
function bookPayload(filename: string, value: Buffer | string): { payload: Buffer; headers: Record<string, string> } {
  return multipartPayload([{ name: "file", filename, type: "text/plain", value }]);
}

// 设备的 `/books` 一页 16 条，与固件一致。
// The device's `/books` answers 16 entries a page, like the firmware.
const DEVICE_PAGE_SIZE = 16;

/// 假传书页的开关：不在传书页、设备上的书、某一页故意报错。
/// The fake Transfer page's switches: off the page, the device's books, one page answering 500.
interface FakeTransferDeviceOptions {
  /// true 时 `/info` 与 `/books` 都 404，即设备不在传书页。/ True makes `/info` and `/books` 404, i.e. the device is off the page.
  notTransfer?: boolean;
  /// 设备上的书目，每次上传都会真的加进去，好让第二次同步看到它。/ The device's books; every upload really adds one so a second sync sees it.
  books?: readonly { name: string; size: number }[];
  /// 这一页（0 基）回 500，用来造「翻页中途失败」。/ This page (0-based) answers 500, faking a mid-walk failure.
  failPage?: number;
}

/// 一台本机假传书页：`/info`、`/books`、`/upload` 三个地址，其余 404。
/// A loopback fake Transfer page serving `/info`, `/books` and `/upload`; everything else is 404.
interface FakeTransferDevice {
  port: number;
  /// 收到的 `PUT /upload`，按到达顺序。/ The `PUT /upload` calls that arrived, in order.
  uploads: { name: string; bytes: number }[];
  close(): Promise<void>;
}

async function startFakeTransferDevice(options: FakeTransferDeviceOptions = {}): Promise<FakeTransferDevice> {
  const books: { name: string; size: number }[] = [...(options.books ?? [])];
  const uploads: { name: string; bytes: number }[] = [];
  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://fake");
    const json = (status: number, body: unknown): void => {
      const payload = JSON.stringify(body);
      response.writeHead(status, {
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(payload)),
      });
      response.end(payload);
    };

    if (url.pathname === "/info") {
      if (options.notTransfer === true) {
        json(404, { code: "not_found" });
        return;
      }
      json(200, { free_bytes: 8_388_608, file_limit: 100_000_000, mode: "sta", root: "/sdcard/books" });
      return;
    }

    if (url.pathname === "/books") {
      if (options.notTransfer === true) {
        json(404, { code: "not_found" });
        return;
      }
      const page = Number(url.searchParams.get("page") ?? "0");
      if (options.failPage === page) {
        json(500, { code: "boom" });
        return;
      }
      json(200, {
        root: "/sdcard/books",
        total: books.length,
        pages: Math.max(1, Math.ceil(books.length / DEVICE_PAGE_SIZE)),
        items: books.slice(page * DEVICE_PAGE_SIZE, (page + 1) * DEVICE_PAGE_SIZE),
      });
      return;
    }

    if (url.pathname === "/upload") {
      // 正文是书本身，读空它再回应，否则连接不会正常收尾；上传真的落进书目，第二次同步才看得见。
      // The body is the book, so it is drained before answering; the upload really joins the listing
      // so a second sync can see it.
      const chunks: Buffer[] = [];
      request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      request.on("end", () => {
        const name = url.searchParams.get("name") ?? "";
        const size = Buffer.concat(chunks).length;
        uploads.push({ name, bytes: size });
        books.push({ name, size });
        json(200, { ok: true });
      });
      return;
    }

    json(404, { code: "not_found" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    port,
    uploads,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    },
  };
}

// 把设备指到假设备上：与调度用例同一套写法。
// Points the device at the fake, the same way the scheduling cases do.
async function pointAtDevice(app: FastifyInstance, port: number): Promise<void> {
  const response = await app.inject({
    method: "PUT",
    url: "/api/config",
    headers: JSON_HEADERS,
    payload: JSON.stringify(configBody(60000, port)),
  });
  assert.equal(response.statusCode, 200);
}

test("POST /api/book：.txt 落在 data/books/ 里，同名同大小再传仍只有一份", async () => {
  await withApp({ auth: NO_PASSWORD }, async ({ app, configPath }) => {
    const upload = bookPayload("三体 第一部.txt", "第一章\n");
    const first = await app.inject({ method: "POST", url: "/api/book", headers: upload.headers, payload: upload.payload });

    assert.equal(first.statusCode, 200);
    const answer = first.json() as { name: string; bytes: number };
    assert.equal(answer.name, "三体 第一部.txt");
    assert.equal((await stat(join(booksDirOf(configPath), answer.name))).size, answer.bytes);

    const second = await app.inject({ method: "POST", url: "/api/book", headers: upload.headers, payload: upload.payload });
    assert.equal(second.statusCode, 200);
    assert.deepEqual(second.json(), answer);
    // 目录里只有一份：同名同大小是幂等，不是又写了一遍。
    // One copy on disk only: a same-name file of the same size is idempotent, not a second write.
    assert.deepEqual(await readdir(booksDirOf(configPath)), ["三体 第一部.txt"]);
  });
});

test("POST /api/book：.pdf 415 且不落盘；名字带 ../ 被清洗到 books/ 之内", async () => {
  await withApp({ auth: NO_PASSWORD }, async ({ app, configPath }) => {
    const pdf = bookPayload("三体.pdf", "%PDF-1.7");
    const refused = await app.inject({ method: "POST", url: "/api/book", headers: pdf.headers, payload: pdf.payload });
    assert.equal(refused.statusCode, 415);
    assert.equal((refused.json() as { code: string }).code, "type");
    // 拒绝时一个字节都不写：目录根本不存在。
    // A refusal writes nothing at all: the directory is not even there.
    await assert.rejects(stat(booksDirOf(configPath)));

    const sneaky = bookPayload("../../etc/三体:第一部?.txt", "第一章\n");
    const accepted = await app.inject({ method: "POST", url: "/api/book", headers: sneaky.headers, payload: sneaky.payload });
    assert.equal(accepted.statusCode, 200);
    const name = (accepted.json() as { name: string }).name;
    // 落盘的名字只剩一段路径：没有 `/`，没有目录出去，不认的字符都成了 `_`。
    // The stored name is one path segment: no `/`, nothing escapes, unrecognised characters became `_`.
    assert.equal(name, "三体_第一部_.txt");
    assert.equal(await readFile(join(booksDirOf(configPath), name), "utf8"), "第一章\n");
    assert.deepEqual(await readdir(booksDirOf(configPath)), [name]);
  });
});

test("POST /api/book：超过 64 MiB → 413 且不落盘", async () => {
  await withApp({ auth: NO_PASSWORD }, async ({ app, configPath }) => {
    const oversize = bookPayload("大部头.txt", Buffer.alloc(65 * 1024 * 1024, 0x41));
    const response = await app.inject({
      method: "POST",
      url: "/api/book",
      headers: oversize.headers,
      payload: oversize.payload,
    });

    assert.equal(response.statusCode, 413);
    assert.equal((response.json() as { code: string }).code, "too_large");
    await assert.rejects(stat(booksDirOf(configPath)));
  });
});

test("GET /api/books：设备不在传书页 → HTTP 200，device 段 ok=false 且 reason=not_transfer", async () => {
  const device = await startFakeTransferDevice({ notTransfer: true });
  try {
    await withApp({ auth: NO_PASSWORD }, async ({ app }) => {
      await pointAtDevice(app, device.port);
      const response = await app.inject({ method: "GET", url: "/api/books" });

      assert.equal(response.statusCode, 200);
      const body = response.json() as { server: unknown[]; device: { ok: boolean; reason: string } };
      assert.deepEqual(body.server, []);
      assert.deepEqual(body.device, { ok: false, reason: "not_transfer" });
    });
  } finally {
    await device.close();
  }
});

test("GET /api/books：设备 17 本分 2 页 → 回来 17 条（真的翻了页）", async () => {
  const many = Array.from({ length: 17 }, (_, index) => ({ name: `book-${index}.txt`, size: index + 1 }));
  const device = await startFakeTransferDevice({ books: many });
  try {
    await withApp({ auth: NO_PASSWORD }, async ({ app }) => {
      await pointAtDevice(app, device.port);
      const response = await app.inject({ method: "GET", url: "/api/books" });

      assert.equal(response.statusCode, 200);
      const body = response.json() as { device: { ok: boolean; freeBytes: number; items: { name: string; size: number }[] } };
      assert.equal(body.device.ok, true);
      assert.equal(body.device.freeBytes, 8_388_608);
      assert.equal(body.device.items.length, 17);
      assert.deepEqual(
        body.device.items.map((item) => item.name).sort(),
        many.map((item) => item.name).sort(),
      );
    });
  } finally {
    await device.close();
  }
});

test("POST /api/books/sync：缺 2 本 + 大小不同 1 本 → 推 3 本；再同步一次全部 skipped", async () => {
  const device = await startFakeTransferDevice({ books: [{ name: "旧版本.txt", size: 1 }] });
  try {
    await withApp({ auth: NO_PASSWORD }, async ({ app }) => {
      await pointAtDevice(app, device.port);
      for (const [name, text] of [
        ["新书甲.txt", "甲\n".repeat(20)],
        ["新书乙.epub", "乙".repeat(300)],
        ["旧版本.txt", "这一份比设备上的长\n"],
      ] as const) {
        const upload = bookPayload(name, text);
        const created = await app.inject({ method: "POST", url: "/api/book", headers: upload.headers, payload: upload.payload });
        assert.equal(created.statusCode, 200);
      }

      const first = await app.inject({ method: "POST", url: "/api/books/sync" });
      assert.equal(first.statusCode, 200);
      const firstBody = first.json() as {
        ok: boolean;
        pushed: string[];
        skipped: string[];
        failed: { name: string; reason: string }[];
        remaining: number;
      };
      assert.equal(firstBody.ok, true);
      assert.deepEqual(firstBody.pushed.sort(), ["新书乙.epub", "新书甲.txt", "旧版本.txt"].sort());
      assert.deepEqual(firstBody.skipped, []);
      assert.deepEqual(firstBody.failed, []);
      assert.equal(firstBody.remaining, 0);
      // 串行一本一次请求：三次上传，名字都编好码。
      // Serial, one request a book: three uploads with their names encoded.
      assert.deepEqual(device.uploads.map((entry) => entry.name).sort(), ["新书乙.epub", "新书甲.txt", "旧版本.txt"].sort());

      const second = await app.inject({ method: "POST", url: "/api/books/sync" });
      const secondBody = second.json() as { ok: boolean; pushed: string[]; skipped: string[]; remaining: number };
      assert.equal(secondBody.ok, true);
      assert.deepEqual(secondBody.pushed, []);
      assert.equal(secondBody.skipped.length, 3);
      assert.equal(secondBody.remaining, 0);
      assert.equal(device.uploads.length, 3);
    });
  } finally {
    await device.close();
  }
});

test("POST /api/books/sync：设备不在传书页 → 200、ok=false、带 hint，且一个 /upload 都没有", async () => {
  const device = await startFakeTransferDevice({ notTransfer: true });
  try {
    await withApp({ auth: NO_PASSWORD }, async ({ app }) => {
      await pointAtDevice(app, device.port);
      const upload = bookPayload("等着推.txt", "一章\n");
      const created = await app.inject({ method: "POST", url: "/api/book", headers: upload.headers, payload: upload.payload });
      assert.equal(created.statusCode, 200);

      const response = await app.inject({ method: "POST", url: "/api/books/sync" });
      assert.equal(response.statusCode, 200);
      const body = response.json() as { ok: boolean; reason: string; hint: string };
      assert.equal(body.ok, false);
      assert.equal(body.reason, "not_transfer");
      assert.equal(body.hint, "请把设备切到传书页");
      assert.deepEqual(device.uploads, []);
    });
  } finally {
    await device.close();
  }
});

test("DELETE /api/book：删掉的从列表里消失，删不存在的 404", async () => {
  await withApp({ auth: NO_PASSWORD }, async ({ app }) => {
    // 设备指到没人听的端口上：这条用例只关心服务器那一份。
    // The device points at a dead port: this case is about the server's own copy only.
    await pointAtDevice(app, 1);
    for (const name of ["留着.txt", "删掉.epub"]) {
      const upload = bookPayload(name, `${name}\n`);
      const created = await app.inject({ method: "POST", url: "/api/book", headers: upload.headers, payload: upload.payload });
      assert.equal(created.statusCode, 200);
    }

    const removed = await app.inject({ method: "DELETE", url: `/api/book?name=${encodeURIComponent("删掉.epub")}` });
    assert.equal(removed.statusCode, 200);
    assert.deepEqual(removed.json(), { ok: true, name: "删掉.epub" });

    const listing = await app.inject({ method: "GET", url: "/api/books" });
    const body = listing.json() as { server: { name: string }[]; device: { ok: boolean; reason: string } };
    assert.deepEqual(
      body.server.map((row) => row.name),
      ["留着.txt"],
    );
    assert.deepEqual(body.device, { ok: false, reason: "unreachable" });

    const missing = await app.inject({ method: "DELETE", url: `/api/book?name=${encodeURIComponent("删掉.epub")}` });
    assert.equal(missing.statusCode, 404);
    assert.equal((missing.json() as { code: string }).code, "missing");
  });
});

test("书库四条路由也在口令后面：设了口令后不带 Basic 一律 401", async () => {
  await withApp({ auth: WITH_PASSWORD }, async ({ app }) => {
    const upload = bookPayload("口令后面.txt", "一章\n");
    const requests = [
      { method: "GET" as const, url: "/api/books" },
      { method: "POST" as const, url: "/api/book", headers: upload.headers, payload: upload.payload },
      { method: "DELETE" as const, url: "/api/book?name=a.txt" },
      { method: "POST" as const, url: "/api/books/sync" },
    ];
    for (const request of requests) {
      const refused = await app.inject({ ...request, remoteAddress: REMOTE_LAN });
      assert.equal(refused.statusCode, 401, `${request.method} ${request.url} 没有被拦住 / was not refused`);
    }

    const allowed = await app.inject({
      method: "GET",
      url: "/api/books",
      remoteAddress: REMOTE_LAN,
      headers: { authorization: basicHeader("readpico", "s3cret") },
    });
    assert.equal(allowed.statusCode, 200);
  });
});

test("静态回归：/、/app.js、/api/health 仍正常且带书库卡", async () => {
  await withApp({ auth: NO_PASSWORD }, async ({ app }) => {
    const page = await app.inject({ method: "GET", url: "/" });
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /id="book-file"/);
    assert.match(page.body, /id="book-list"/);

    const script = await app.inject({ method: "GET", url: "/app.js" });
    assert.equal(script.statusCode, 200);
    assert.match(String(script.headers["content-type"]), /javascript/);

    const health = await app.inject({ method: "GET", url: "/api/health" });
    assert.equal(health.statusCode, 200);
    assert.equal((health.json() as { ok: boolean }).ok, true);
  });
});

/* ---- 书库边界 / Book boundaries ---- */

test("POST /api/book：同名不同大小以新的一份为准", async () => {
  await withApp({ auth: NO_PASSWORD }, async ({ app, configPath }) => {
    const short = bookPayload("同一本.txt", "短的\n");
    const long = bookPayload("同一本.txt", "长得多的一章\n");
    const first = await app.inject({ method: "POST", url: "/api/book", headers: short.headers, payload: short.payload });
    const second = await app.inject({ method: "POST", url: "/api/book", headers: long.headers, payload: long.payload });

    assert.equal(first.statusCode, 200);
    assert.equal(second.statusCode, 200);
    assert.ok((second.json() as { bytes: number }).bytes > (first.json() as { bytes: number }).bytes);
    assert.equal(await readFile(join(booksDirOf(configPath), "同一本.txt"), "utf8"), "长得多的一章\n");
    assert.deepEqual(await readdir(booksDirOf(configPath)), ["同一本.txt"]);
  });
});

test("设备书目翻页中途失败：GET 只说读不到，同步一本都不发", async () => {
  const many = Array.from({ length: 17 }, (_, index) => ({ name: `page-book-${index}.txt`, size: index + 1 }));
  const device = await startFakeTransferDevice({ books: many, failPage: 1 });
  try {
    await withApp({ auth: NO_PASSWORD }, async ({ app }) => {
      await pointAtDevice(app, device.port);
      const upload = bookPayload("要推的.txt", "一章\n");
      await app.inject({ method: "POST", url: "/api/book", headers: upload.headers, payload: upload.payload });

      // 第 0 页读到了、第 1 页 500：整份书目按读不到算，不拿半份去对账。
      // Page 0 read fine and page 1 answered 500, so the whole listing counts as unreadable rather
      // than reconciling against half of it.
      const listing = await app.inject({ method: "GET", url: "/api/books" });
      const body = listing.json() as { server: { name: string }[]; device: { ok: boolean; reason: string } };
      assert.equal(listing.statusCode, 200);
      assert.deepEqual(
        body.server.map((row) => row.name),
        ["要推的.txt"],
      );
      assert.deepEqual(body.device, { ok: false, reason: "http_error" });

      const sync = await app.inject({ method: "POST", url: "/api/books/sync" });
      const syncBody = sync.json() as { ok: boolean; reason: string; hint: string };
      assert.equal(sync.statusCode, 200);
      assert.equal(syncBody.ok, false);
      assert.equal(syncBody.reason, "http_error");
      assert.equal(typeof syncBody.hint, "string");
      assert.deepEqual(device.uploads, []);
    });
  } finally {
    await device.close();
  }
});

test("POST /api/books/sync：一次最多 10 本，剩下的报 remaining，下一次推完", async () => {
  const device = await startFakeTransferDevice({ books: [] });
  try {
    await withApp({ auth: NO_PASSWORD }, async ({ app }) => {
      await pointAtDevice(app, device.port);
      for (let index = 0; index < 12; index += 1) {
        const upload = bookPayload(`批量-${String(index).padStart(2, "0")}.txt`, `第 ${index} 本\n`);
        const created = await app.inject({ method: "POST", url: "/api/book", headers: upload.headers, payload: upload.payload });
        assert.equal(created.statusCode, 200);
      }

      const first = await app.inject({ method: "POST", url: "/api/books/sync" });
      const firstBody = first.json() as { ok: boolean; pushed: string[]; skipped: string[]; remaining: number };
      assert.equal(firstBody.pushed.length, 10);
      assert.equal(firstBody.skipped.length, 0);
      assert.equal(firstBody.remaining, 2);
      assert.equal(device.uploads.length, 10);

      const second = await app.inject({ method: "POST", url: "/api/books/sync" });
      const secondBody = second.json() as { ok: boolean; pushed: string[]; skipped: string[]; remaining: number };
      assert.equal(secondBody.pushed.length, 2);
      assert.equal(secondBody.skipped.length, 10);
      assert.equal(secondBody.remaining, 0);
      assert.equal(device.uploads.length, 12);
    });
  } finally {
    await device.close();
  }
});

/* ---- 横版时钟看板的预览 / Clock-board preview ---- */

// 内容源是 clock 的一份配置：clock 段走缺省（保定·徐水、按日轮换），只换字体。
// A config whose content source is clock: the clock section keeps its defaults (保定·徐水, the
// rotating quote) and only the font is overridden.
function clockConfigBody(): Record<string, unknown> {
  return {
    device: { host: "127.0.0.1", port: 80 },
    push: { intervalMs: 300000, persist: false, source: "clock" },
    clock: { deviceFont: "SourceHanSansSC" },
  };
}

// PNG 的 IHDR 宽高：签名 8 字节 + 长度 4 + 类型 4，随后就是宽与高，大端 32 位。
// The PNG's IHDR size: 8 signature bytes + 4 length + 4 type, then width and height as big-endian 32-bit.
function pngSize(png: Buffer): { width: number; height: number } {
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

// 测试不联网：注入的取数一律回 null，看板画「—」。
// Tests stay offline: every injected fetch answers null, so the board paints「—」.
const NO_WEATHER = async (): Promise<null> => null;

test("push.source=clock：预览是横版 1216×684 的 PNG，page/mode 不参与", async () => {
  await withApp({ auth: NO_PASSWORD, weather: NO_WEATHER }, async ({ app }) => {
    const saved = await app.inject({
      method: "PUT",
      url: "/api/config",
      headers: JSON_HEADERS,
      payload: JSON.stringify(clockConfigBody()),
    });
    assert.equal(saved.statusCode, 200);

    const preview = await app.inject({ method: "GET", url: "/api/preview.png" });
    assert.equal(preview.statusCode, 200);
    assert.match(String(preview.headers["content-type"]), /image\/png/);
    assert.deepEqual([...preview.rawPayload.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
    assert.deepEqual(pngSize(preview.rawPayload), { width: 1216, height: 684 });

    // 横版只有一页：多余的参数直接忽略，不报 400。
    // There is one landscape page, so extra parameters are ignored instead of answering 400.
    const extra = await app.inject({ method: "GET", url: "/api/preview.png?page=2&mono=1" });
    assert.equal(extra.statusCode, 200);
    assert.deepEqual(pngSize(extra.rawPayload), { width: 1216, height: 684 });
  });
});

test("PUT 切源 clock ↔ image：预览立刻在横版时钟与照片间切换", async () => {
  await withApp({ auth: NO_PASSWORD, weather: NO_WEATHER }, async ({ app }) => {
    const before = await app.inject({ method: "GET", url: "/api/preview.png" });
    assert.equal(before.statusCode, 200);
    assert.deepEqual(pngSize(before.rawPayload), { width: 1216, height: 684 });

    const upload = pngUpload();
    const created = await app.inject({ method: "POST", url: "/api/image", headers: upload.headers, payload: upload.payload });
    const id = (created.json() as { id: string }).id;
    const saved = await app.inject({
      method: "PUT",
      url: "/api/config",
      headers: JSON_HEADERS,
      payload: JSON.stringify(imageConfigBody(id)),
    });
    assert.equal(saved.statusCode, 200);

    // 不重启、不建新 app：同一实例上立刻切成照片预览。
    // No restart and no second app: the same instance switches to the photo preview at once.
    const photo = await app.inject({ method: "GET", url: "/api/preview.png" });
    assert.equal(photo.statusCode, 200);
    assert.match(String(photo.headers["content-type"]), /image\/png/);
    assert.deepEqual([...photo.rawPayload.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);

    const restored = await app.inject({
      method: "PUT",
      url: "/api/config",
      headers: JSON_HEADERS,
      payload: JSON.stringify(clockConfigBody()),
    });
    assert.equal(restored.statusCode, 200);
    const after = await app.inject({ method: "GET", url: "/api/preview.png" });
    assert.equal(after.statusCode, 200);
    assert.deepEqual(pngSize(after.rawPayload), { width: 1216, height: 684 });

    const config = await app.inject({ method: "GET", url: "/api/config" });
    const body = config.json() as { push: { source: string }; clock: { city: { name: string } } };
    assert.equal(body.push.source, "clock");
    assert.equal(typeof body.clock.city.name, "string");
  });
});

test("push.source=clock 但天气取数抛错：预览仍 200，画「—」", async () => {
  // 注入一个必抛的取数，等价于上游网络挂了：预览不能因此 500。
  // A fetch that always throws stands in for a dead upstream: the preview must not answer 500.
  const broken = async (): Promise<null> => {
    throw new Error("weather is down");
  };
  await withApp({ auth: NO_PASSWORD, weather: broken }, async ({ app }) => {
    await app.inject({
      method: "PUT",
      url: "/api/config",
      headers: JSON_HEADERS,
      payload: JSON.stringify(clockConfigBody()),
    });
    const preview = await app.inject({ method: "GET", url: "/api/preview.png" });
    assert.equal(preview.statusCode, 200);
    assert.match(String(preview.headers["content-type"]), /image\/png/);
    assert.deepEqual(pngSize(preview.rawPayload), { width: 1216, height: 684 });
  });
});

// 时钟看板预览的时区，与 routes.ts / scheduler.ts 一致。
// The clock board's time zone, the same as routes.ts and scheduler.ts.
const CLOCK_TZ = "Asia/Shanghai";
// 编译产物在 dist/test/，server 根目录向上两级。
// The compiled test lives in dist/test/, so the server root is two levels up.
const SERVER_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

// 把 PNG 解成 1216×684 的 8 位灰度（0=黑，255=白），供逐字节比对。
// Decode a PNG into a 1216x684 8-bit gray frame (0 = black, 255 = white) for byte comparison.
async function decodeGrayPng(png: Buffer): Promise<Uint8Array> {
  const image = await loadImage(png);
  const ctx = createCanvas(1216, 684).getContext("2d");
  ctx.drawImage(image, 0, 0, 1216, 684);
  const { data } = ctx.getImageData(0, 0, 1216, 684);
  const gray = new Uint8Array(1216 * 684);
  for (let index = 0; index < gray.length; index += 1) gray[index] = data[index * 4]!;
  return gray;
}

// 矩形区域内的非白像素数，坐标越界自动裁剪。
// Count non-white pixels in a rectangle, clipping out-of-range coordinates.
function inkIn(gray: Uint8Array, left: number, top: number, right: number, bottom: number): number {
  let count = 0;
  for (let y = Math.max(0, top); y <= Math.min(683, bottom); y += 1) {
    for (let x = Math.max(0, left); x <= Math.min(1215, right); x += 1) {
      if (gray[y * 1216 + x]! !== 255) count += 1;
    }
  }
  return count;
}

// 东八区的日历日：农历行按日算。
// The UTC+8 calendar day: the lunar line is per day.
function shanghaiDay(now: number): { year: number; month: number; day: number } {
  const text = new Intl.DateTimeFormat("en-CA", {
    timeZone: CLOCK_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(now));
  const [year, month, day] = text.split("-").map((part) => Number(part));
  return { year: year!, month: month!, day: day! };
}

test("push.source=clock：预览帧与共享 helper 直出的灰度逐字节一致，且顶部与任务区有墨", async () => {
  await withApp({ auth: NO_PASSWORD, weather: NO_WEATHER, now: clockNow }, async ({ app, configPath }) => {
    const saved = await app.inject({
      method: "PUT",
      url: "/api/config",
      headers: JSON_HEADERS,
      payload: JSON.stringify(clockConfigBody()),
    });
    assert.equal(saved.statusCode, 200);

    const preview = await app.inject({ method: "GET", url: "/api/preview.png" });
    assert.equal(preview.statusCode, 200);
    assert.equal(preview.headers["cache-control"], "no-store");
    assert.match(String(preview.headers["content-type"]), /image\/png/);
    assert.deepEqual(pngSize(preview.rawPayload), { width: 1216, height: 684 });

    // 路由出的帧就是「同一份快照组装 + 同一个 helper」直出的灰度。
    // The route's frame is exactly the gray the same snapshot assembly and helper produce directly.
    const now = clockNow();
    const config = await loadConfig(configPath);
    const quote = config.clock.quote ?? quoteOfDay(now, CLOCK_TZ);
    const plan = planFromSnapshot({ collectedAt: now, listName: null, items: [] }, now, CLOCK_TZ);
    const today = shanghaiDay(now);
    const almanac = almanacSegments(almanacFor(today.year, today.month, today.day));
    // 预览与推送共用快照里的 font 字段：路由带 config.clock.deviceFont，期望值同源。
    // Preview and push share the snapshot's font field: the route forwards
    // config.clock.deviceFont, and the expected value comes from the same source.
    assert.equal(config.clock.deviceFont, "SourceHanSansSC");
    const { json } = buildClockSnapshot({
      weather: null,
      quote,
      plan,
      almanac,
      now,
      font: config.clock.deviceFont,
    });
    const expected = await renderClockPreviewFrame(json, now);

    const actual = await decodeGrayPng(preview.rawPayload);
    assert.equal(actual.length, 1216 * 684);
    assert.deepEqual(Buffer.from(actual), Buffer.from(expected), "PNG gray must match helper render");

    // 顶部日期区与任务区都有墨，证明不是一张空白帧。
    // Both the top date area and the task area carry ink, so the frame is not blank.
    assert.ok(inkIn(actual, 40, 40, 400, 104) > 0, "top date area has no ink");
    assert.ok(inkIn(actual, 658, 329, 1176, 680) > 0, "task area has no ink");
    assert.ok(inkIn(actual, 0, 0, 1215, 683) > 5000, "whole frame has too little ink");
  });
});

test("push.source=clock 但 helper 不可用：预览 500 且 code=paint，恢复后正常", async () => {
  await withApp({ auth: NO_PASSWORD, weather: NO_WEATHER }, async ({ app }) => {
    const saved = await app.inject({
      method: "PUT",
      url: "/api/config",
      headers: JSON_HEADERS,
      payload: JSON.stringify(clockConfigBody()),
    });
    assert.equal(saved.statusCode, 200);

    // 指向一个存在但不可执行的普通文件：路径检查过关，跑 helper 时失败，折成 paint 500。
    // Point at an existing non-executable file: the path check passes but running the helper
    // fails, which must fold into a paint 500.
    const previous = process.env.READPICO_CLOCK_HELPER;
    process.env.READPICO_CLOCK_HELPER = join(SERVER_ROOT, "package.json");
    try {
      const broken = await app.inject({ method: "GET", url: "/api/preview.png" });
      assert.equal(broken.statusCode, 500);
      assert.equal((broken.json() as { code: string }).code, "paint");
      assert.match(String((broken.json() as { message: string }).message), /helper/);
    } finally {
      if (previous === undefined) delete process.env.READPICO_CLOCK_HELPER;
      else process.env.READPICO_CLOCK_HELPER = previous;
    }

    const restored = await app.inject({ method: "GET", url: "/api/preview.png" });
    assert.equal(restored.statusCode, 200);
    assert.match(String(restored.headers["content-type"]), /image\/png/);
    assert.deepEqual(pngSize(restored.rawPayload), { width: 1216, height: 684 });
  });
});
