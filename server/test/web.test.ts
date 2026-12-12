/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：网页壳与预览图的路由测试。验四件事：静态资源免鉴权且不被 JSON 内容类型钩子污染、
 * 预览图要过口令且回的是真 PNG、页码越界报 `page`、`/api/health` 不回归。全部走
 * `app.inject()`，不占端口、不连真机、不连网。
 *
 * English: Route tests for the page shell and the preview. Four things are checked: static assets
 * skip the password check and escape the JSON content-type hook, the preview passes the password
 * check and answers with a real PNG, an out-of-range page reports `page`, and `/api/health` does not
 * regress. Everything goes through `app.inject()`: no port, no device, no network.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { FastifyInstance } from "fastify";

import { buildApp } from "../src/server/routes.js";

/// 测试用的口令：设了口令，非回环地址不给口令就必须 401。
/// The test password: with one set, a non-loopback caller without it must get a 401.
const PASSWORD = "s3cret";

/// 非回环地址，模拟从内网另一台机器来的请求。
/// A non-loopback address, standing in for a request from another machine on the LAN.
const REMOTE_ADDRESS = "10.0.0.7";

/// 一个临时配置目录里的服务；跑完关服务并删目录，不留给下一个用例。
/// A service over a throwaway config directory; it is closed and the directory removed afterwards.
async function withApp(run: (app: FastifyInstance) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "readpico-web-"));
  const app = await buildApp({
    configPath: join(directory, "dashboard.json"),
    auth: { password: PASSWORD, trustLocalhost: false },
  });
  try {
    await run(app);
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
}

// `Basic readpico:<password>` 的头取值，与服务端的解码对称。
// The `Basic readpico:<password>` header value, the mirror of the server's decoding.
function basicAuth(password: string): string {
  return `Basic ${Buffer.from(`readpico:${password}`, "utf8").toString("base64")}`;
}

test("GET / 免鉴权，回来的是 HTML", async () => {
  await withApp(async (app) => {
    const response = await app.inject({ method: "GET", url: "/", remoteAddress: REMOTE_ADDRESS });

    assert.equal(response.statusCode, 200);
    assert.match(String(response.headers["content-type"]), /text\/html/);
    assert.match(response.body, /id="preview"/);
  });
});

test("GET /style.css 免鉴权，内容类型是 CSS 不是 JSON", async () => {
  await withApp(async (app) => {
    const response = await app.inject({
      method: "GET",
      url: "/style.css",
      remoteAddress: REMOTE_ADDRESS,
    });

    assert.equal(response.statusCode, 200);
    assert.match(String(response.headers["content-type"]), /text\/css/);
    assert.doesNotMatch(String(response.headers["content-type"]), /json/);
  });
});

test("GET /app.js 免鉴权，内容类型是 JS 不是 JSON", async () => {
  await withApp(async (app) => {
    const response = await app.inject({ method: "GET", url: "/app.js", remoteAddress: REMOTE_ADDRESS });

    assert.equal(response.statusCode, 200);
    assert.match(String(response.headers["content-type"]), /javascript/);
    assert.doesNotMatch(String(response.headers["content-type"]), /json/);
  });
});

test("GET /api/preview.png 未带口令 → 401；带正确 Basic → 200 且是真 PNG", async () => {
  await withApp(async (app) => {
    const refused = await app.inject({
      method: "GET",
      url: "/api/preview.png",
      remoteAddress: REMOTE_ADDRESS,
    });
    assert.equal(refused.statusCode, 401);

    const allowed = await app.inject({
      method: "GET",
      url: "/api/preview.png",
      remoteAddress: REMOTE_ADDRESS,
      headers: { authorization: basicAuth(PASSWORD) },
    });
    assert.equal(allowed.statusCode, 200);
    assert.match(String(allowed.headers["content-type"]), /image\/png/);
    assert.equal(String(allowed.headers["cache-control"]), "no-store");
    assert.deepEqual([...allowed.rawPayload.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
    assert.ok(allowed.rawPayload.length > 1000, `PNG 只有 ${allowed.rawPayload.length} 字节 / too small`);
  });
});

test("GET /api/preview.png?page=2 越界与 page=-1 不合法都报 page", async () => {
  await withApp(async (app) => {
    // 缺省看板是空 blocks，正好 1 页：第 2 页一定越界。
    // The default dashboard has empty blocks and paints exactly one page, so page 2 is out of range.
    const outOfRange = await app.inject({
      method: "GET",
      url: "/api/preview.png?page=2",
      remoteAddress: REMOTE_ADDRESS,
      headers: { authorization: basicAuth(PASSWORD) },
    });
    assert.equal(outOfRange.statusCode, 400);
    assert.equal((outOfRange.json() as { code: string }).code, "page");

    const negative = await app.inject({
      method: "GET",
      url: "/api/preview.png?page=-1",
      remoteAddress: REMOTE_ADDRESS,
      headers: { authorization: basicAuth(PASSWORD) },
    });
    assert.equal(negative.statusCode, 400);
    assert.equal((negative.json() as { code: string }).code, "page");
  });
});

test("GET /api/preview.png?mono=1 回黑白 PNG", async () => {
  await withApp(async (app) => {
    const response = await app.inject({
      method: "GET",
      url: "/api/preview.png?mono=1",
      remoteAddress: REMOTE_ADDRESS,
      headers: { authorization: basicAuth(PASSWORD) },
    });

    assert.equal(response.statusCode, 200);
    assert.match(String(response.headers["content-type"]), /image\/png/);
    assert.deepEqual([...response.rawPayload.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
    assert.ok(response.rawPayload.length > 1000, `PNG 只有 ${response.rawPayload.length} 字节 / too small`);
  });
});

test("GET /api/health 仍免鉴权 200（回归）", async () => {
  await withApp(async (app) => {
    const response = await app.inject({ method: "GET", url: "/api/health", remoteAddress: REMOTE_ADDRESS });

    assert.equal(response.statusCode, 200);
    assert.equal((response.json() as { ok: boolean }).ok, true);
  });
});
