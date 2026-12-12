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
import { access, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { FastifyInstance } from "fastify";

import { loadConfig, parseConfig } from "../src/app/config.js";
import type { AuthOptions } from "../src/server/auth.js";
import { buildApp } from "../src/server/routes.js";
import type { ServerDeps } from "../src/server/routes.js";

/// 没设口令：只放行回环。/ No password: loopback only.
const NO_PASSWORD: AuthOptions = { password: null, trustLocalhost: true };
/// 设了口令：只看 Basic。/ A password is set: Basic decides.
const WITH_PASSWORD: AuthOptions = { password: "s3cret", trustLocalhost: false };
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

/// 本机假设备：`/state` 报画布页，`/image` 收下并计数。不记内容，只看整组是否到齐。
/// A loopback fake device: `/state` reports the canvas page and `/image` counts accepted sets.
interface FakeDevice {
  port: number;
  /// 到过的帧数。/ Frames that reached the device.
  frames(): number;
  close(): Promise<void>;
}

async function startFakeDevice(): Promise<FakeDevice> {
  let frames = 0;
  const server: Server = createServer((request, response) => {
    if (request.method === "GET" && request.url === "/state") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ page: "canvas", on_usb: true, charge_state: "", frames }));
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
    const body = response.json() as { device: { host: string }; push: { intervalMs: number }; dashboard: { font_size: string } };
    assert.equal(body.device.host, "127.0.0.1");
    assert.equal(body.push.intervalMs, 300000);
    assert.equal(body.dashboard.font_size, "standard");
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
    // 应答是盘上那份 JSON（snake_case），不是内存模型；模型再读回应与它相等。
    // The answer is the JSON on disk (snake_case), not the model; reading it back must match the model.
    assert.equal((response.json() as { dashboard: { font_size: string } }).dashboard.font_size, "standard");
    assert.deepEqual(await loadConfig(configPath), parseConfig(payload));
  });
});

test("PUT /api/dashboard：合法则只换 dashboard 段，非法 JSON 形状 400", async () => {
  await withApp({ auth: NO_PASSWORD }, async ({ app, configPath }) => {
    const before = await loadConfig(configPath);

    const bad = await app.inject({
      method: "PUT",
      url: "/api/dashboard",
      headers: JSON_HEADERS,
      payload: JSON.stringify({ title: 5 }),
    });
    assert.equal(bad.statusCode, 400);
    assert.equal((bad.json() as { code: string }).code, "title");

    // 设备段必须原地不动：网页编辑器不该顺手改掉地址。
    // The device section must stay untouched: a web editor never rewrites the address.
    const good = await app.inject({
      method: "PUT",
      url: "/api/dashboard",
      headers: JSON_HEADERS,
      payload: JSON.stringify({ title: "本周", font_size: "large", blocks: [] }),
    });
    assert.equal(good.statusCode, 200);
    const after = await loadConfig(configPath);
    assert.deepEqual(after.device, before.device);
    assert.deepEqual(after.push, before.push);
    assert.equal(after.dashboard.title, "本周");
    assert.equal(after.dashboard.fontSize, "large");
  });
});

/* ---- 调度与设备 / Scheduling and device ---- */

test("改 push.intervalMs 会重建调度器：紧接着推一拍成功，然后立刻再推是 too_soon", async () => {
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

      // 同一时刻再推：调度器按间隔跳过，设备一帧也不该再收。
      // Pushing again at the same instant is skipped by the interval, so no extra frame lands.
      const skipped = await app.inject({ method: "POST", url: "/api/push" });
      assert.deepEqual(skipped.json(), { status: "skipped", reason: "too_soon" });
      assert.equal(device.frames(), 1);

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
      // 被跳过的那一拍不跑 runOnce，所以 lastOutcome 留下的还是上一次真正的推送。
      // A skipped tick never runs runOnce, so lastOutcome still holds the last real push.
      assert.deepEqual(body.lastOutcome, { status: "pushed", pages: 1 });

      // 推满新间隔后再推：到点且过了 client 的限频，走的是新配置里的 300000。
      // One new interval later the tick is due and the client's rate limit has passed too, on the
      // new config's 300000.
      advance(300000);
      const again = await app.inject({ method: "POST", url: "/api/push" });
      assert.deepEqual(again.json(), { status: "pushed", pages: 1 });
      assert.equal(device.frames(), 2);
    });
  } finally {
    await device.close();
  }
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
    assert.deepEqual(response.json(), { ok: false, reason: "unreachable" });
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
