/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：设备客户端的宿主测试：用 `node:http` 起一个假设备，验证整组推送的请求头与顺序、
 * 持久化落点、页数/长度校验、页面不对与掉线的原因归类、单页、`/state` 缺字段、
 * 极短超时与限频，PNG 帧的 Content-Type、混发与文件头／长度校验，以及时钟快照推送
 * `POST /clock` 的成功与各失败归类、`clock_frames` 解析、`orientation`/`width`/`height` 解析
 * 与 `X-Canvas-Slideshow` 的下发与校验。
 * 不联网、不碰真机，假设备只认 `/state`、`/image` 与 `/clock` 三个地址。
 *
 * English: Host tests for the device client: a fake device on `node:http` checks the header set
 * and order of a whole-set push, where persist lands, the page-count and length guards, the
 * reason classification for a wrong page and a dead device, a single page, a `/state` with
 * missing fields, a tiny timeout, the rate limit, a PNG frame's Content-Type, mixed sets and
 * its signature and length guards, plus the clock snapshot push `POST /clock` with its outcomes
 * and the `clock_frames` parse, the `orientation`/`width`/`height` parse and the
 * `X-Canvas-Slideshow` header with its guard. Nothing touches the network or the device; the fake serves
 * only `/state`, `/image` and `/clock`.
 */

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";

import { BITMAP_BYTES } from "../src/render/bits.js";
import type { PushResult } from "../src/device/client.js";
import { pushClock, pushPages, readState } from "../src/device/client.js";

// 假设备在画布页上的正常状态，字段取自 docs/PROTOCOL.md 第 4 节。
// The fake device's healthy canvas state, with fields taken from docs/PROTOCOL.md section 4.
const CANVAS_STATE = {
  protocol: 1,
  page: "canvas",
  mode: "sta",
  ready: true,
  frames: 3,
  charge_state: "idle",
  on_usb: true,
};

// 除限频用例外都关掉限频，免得同一进程里前一拍的推送把后一个用例挡住。
// Rate limiting is off outside its own case, so an earlier push in this process cannot block the next.
const NO_LIMIT = { minIntervalMs: 0 } as const;

interface CapturedRequest {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

interface FakeDeviceOptions {
  state?: unknown;
  stateStatus?: number;
  imageStatus?: (page: number) => number;
  imageDelayMs?: number;
  clockStatus?: number;
  clockBody?: string;
  clockDelayMs?: number;
}

interface FakeDevice {
  port: number;
  requests: CapturedRequest[];
  imageRequests(): CapturedRequest[];
  clockRequests(): CapturedRequest[];
  close(): Promise<void>;
}

// 1bpp 帧：全白或全黑，够用来验长度与顺序。
// A 1bpp frame: all white or all black, enough to check length and order.
function frame(fill = 0xff): Uint8Array {
  return new Uint8Array(BITMAP_BYTES).fill(fill);
}

// 客户端只看 PNG 的 8 字节文件头，所以这里不必是一张能解码的图。
// The client only reads a PNG's eight-byte signature, so this need not decode to a real image.
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const PNG_LIMIT_BYTES = 2 * 1024 * 1024;

function png(size = 256, magic: readonly number[] = PNG_MAGIC): Uint8Array {
  const bytes = new Uint8Array(size).fill(0x11);
  bytes.set(magic, 0);
  return bytes;
}

// 读一个请求头；Node 把请求头名统一成小写，数组值拼成一行。
// Reads one request header; Node lowercases header names and arrays are joined into one line.
function header(headers: http.IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name.toLowerCase()];
  return Array.isArray(value) ? value.join(", ") : value;
}

async function startFakeDevice(options: FakeDeviceOptions = {}): Promise<FakeDevice> {
  const state = options.state ?? CANVAS_STATE;
  const requests: CapturedRequest[] = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      const body = Buffer.concat(chunks);
      const path = request.url ?? "";
      requests.push({ method: request.method ?? "", path, headers: request.headers, body });
      const reply = (status: number, payload: string) => {
        response.writeHead(status, {
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(payload)),
        });
        response.end(payload);
      };
      if (path === "/state") {
        reply(options.stateStatus ?? 200, JSON.stringify(state));
        return;
      }
      if (path === "/image") {
        const pageNumber = Number(header(request.headers, "x-canvas-page") ?? "1");
        const status = options.imageStatus ? options.imageStatus(pageNumber) : 200;
        const answer = () => reply(status, status === 200 ? "ok" : `page ${pageNumber} rejected`);
        if (options.imageDelayMs !== undefined) setTimeout(answer, options.imageDelayMs);
        else answer();
        return;
      }
      if (path === "/clock") {
        const status = options.clockStatus ?? 200;
        const body = options.clockBody ?? (status === 200 ? "ok" : `clock rejected: ${status}`);
        const answer = () => reply(status, body);
        if (options.clockDelayMs !== undefined) setTimeout(answer, options.clockDelayMs);
        else answer();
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
    imageRequests: () => requests.filter((entry) => entry.path === "/image"),
    clockRequests: () => requests.filter((entry) => entry.path === "/clock"),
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
function expectFailure(result: PushResult): Extract<PushResult, { ok: false }> {
  assert.equal(result.ok, false);
  return result as Extract<PushResult, { ok: false }>;
}

function expectSuccess(result: PushResult): Extract<PushResult, { ok: true }> {
  assert.equal(result.ok, true);
  return result as Extract<PushResult, { ok: true }>;
}

test("两页整组：头、顺序、长度 / two-page set: headers, order and length", async () => {
  const device = await startFakeDevice();
  try {
    const pushed = expectSuccess(
      await pushPages({ host: "127.0.0.1", port: device.port }, [frame(0xff), frame(0x00)], NO_LIMIT),
    );
    assert.equal(pushed.pages, 2);
    assert.ok(pushed.elapsedMs >= 0);

    const images = device.imageRequests();
    assert.equal(images.length, 2);
    for (const [index, image] of images.entries()) {
      assert.equal(header(image.headers, "content-type"), "image/x-readpico-1bpp");
      assert.equal(header(image.headers, "content-length"), String(BITMAP_BYTES));
      assert.equal(header(image.headers, "x-canvas-pages"), "2");
      assert.equal(header(image.headers, "x-canvas-page"), String(index + 1));
      // 默认不写闪存，也不带时钟。/ No flash write and no clock by default.
      assert.equal(header(image.headers, "x-canvas-persist"), undefined);
      assert.equal(header(image.headers, "x-canvas-clock"), undefined);
      assert.equal(image.body.length, BITMAP_BYTES);
    }
    // 顺序 1→N：第一页全白、第二页全黑。/ Sends 1→N: the first page all white, the second all black.
    assert.equal(images[0]!.body[0], 0xff);
    assert.equal(images[1]!.body[0], 0x00);
  } finally {
    await device.close();
  }
});

test("persist 只挂在最后一页 / persist rides the last page", async () => {
  const device = await startFakeDevice();
  try {
    const pushed = expectSuccess(
      await pushPages({ host: "127.0.0.1", port: device.port }, [frame(), frame()], {
        ...NO_LIMIT,
        persist: true,
        clock: "12,60,600,180,96,36,10,0",
      }),
    );
    assert.equal(pushed.pages, 2);
    const images = device.imageRequests();
    assert.equal(images.length, 2);
    assert.equal(header(images[0]!.headers, "x-canvas-persist"), undefined);
    assert.equal(header(images[1]!.headers, "x-canvas-persist"), "1");
    // 时钟段透传到每一页。/ The clock segment goes down on every page.
    for (const image of images) assert.equal(header(image.headers, "x-canvas-clock"), "12,60,600,180,96,36,10,0");
  } finally {
    await device.close();
  }
});

test("多页带 slideshowSeconds：每一页都带 X-Canvas-Slideshow", async () => {
  const device = await startFakeDevice();
  try {
    const pushed = expectSuccess(
      await pushPages({ host: "127.0.0.1", port: device.port }, [frame(), frame()], {
        ...NO_LIMIT,
        slideshowSeconds: 120,
      }),
    );
    assert.equal(pushed.pages, 2);
    const images = device.imageRequests();
    assert.equal(images.length, 2);
    for (const image of images) {
      assert.equal(header(image.headers, "x-canvas-slideshow"), "120");
      // 既有头行为不变。/ The existing headers stay unchanged.
      assert.equal(header(image.headers, "x-canvas-pages"), "2");
    }
  } finally {
    await device.close();
  }
});

test("单页带 slideshowSeconds：不发 X-Canvas-Slideshow", async () => {
  const device = await startFakeDevice();
  try {
    const pushed = expectSuccess(
      await pushPages({ host: "127.0.0.1", port: device.port }, [frame()], {
        ...NO_LIMIT,
        slideshowSeconds: 120,
      }),
    );
    assert.equal(pushed.pages, 1);
    const images = device.imageRequests();
    assert.equal(images.length, 1);
    assert.equal(header(images[0]!.headers, "x-canvas-slideshow"), undefined);
  } finally {
    await device.close();
  }
});

test("slideshowSeconds 非法：发请求前抛错，设备一个请求都没收到", async () => {
  const device = await startFakeDevice();
  try {
    for (const bad of [0, 86401, 1.5, "120"] as const) {
      await assert.rejects(
        pushPages({ host: "127.0.0.1", port: device.port }, [frame(), frame()], {
          ...NO_LIMIT,
          slideshowSeconds: bad as unknown as number,
        }),
        /slideshowSeconds.*1.*86400/,
        `slideshowSeconds=${String(bad)}`,
      );
      assert.equal(device.requests.length, 0, `slideshowSeconds=${String(bad)}`);
    }
  } finally {
    await device.close();
  }
});

test("设备停在别的页面：not_canvas 且不发 /image / not on the canvas page sends no frame", async () => {
  const device = await startFakeDevice({ state: { ...CANVAS_STATE, page: "home" } });
  try {
    const failure = expectFailure(await pushPages({ host: "127.0.0.1", port: device.port }, [frame()], NO_LIMIT));
    assert.equal(failure.reason, "not_canvas");
    assert.equal(device.imageRequests().length, 0);
    assert.equal(device.requests.length, 1);
    assert.equal(device.requests[0]!.path, "/state");
  } finally {
    await device.close();
  }
});

test("端口无人监听：unreachable，不抛异常 / a dead port answers unreachable without throwing", async () => {
  const device = await startFakeDevice();
  const port = device.port;
  await device.close();
  const failure = expectFailure(await pushPages({ host: "127.0.0.1", port }, [frame()], NO_LIMIT));
  assert.equal(failure.reason, "unreachable");
});

test("帧长度错：bad_payload 且一个请求都不发 / a wrong length sends nothing", async () => {
  const device = await startFakeDevice();
  try {
    const failure = expectFailure(
      await pushPages({ host: "127.0.0.1", port: device.port }, [new Uint8Array(BITMAP_BYTES - 1)], NO_LIMIT),
    );
    assert.equal(failure.reason, "bad_payload");
    assert.equal(device.requests.length, 0);
  } finally {
    await device.close();
  }
});

test("第 2 页 500：http_error 且第 3 页不发 / a 500 on page 2 stops before page 3", async () => {
  const device = await startFakeDevice({ imageStatus: (page) => (page === 2 ? 500 : 200) });
  try {
    const failure = expectFailure(
      await pushPages({ host: "127.0.0.1", port: device.port }, [frame(), frame(), frame()], NO_LIMIT),
    );
    assert.equal(failure.reason, "http_error");
    assert.equal(failure.status, 500);
    const images = device.imageRequests();
    assert.equal(images.length, 2);
    assert.equal(header(images[1]!.headers, "x-canvas-page"), "2");
  } finally {
    await device.close();
  }
});

test("单页成功 / a single page succeeds", async () => {
  const device = await startFakeDevice();
  try {
    const pushed = expectSuccess(await pushPages({ host: "127.0.0.1", port: device.port }, [frame()], NO_LIMIT));
    assert.equal(pushed.pages, 1);
    const images = device.imageRequests();
    assert.equal(images.length, 1);
    assert.equal(header(images[0]!.headers, "x-canvas-pages"), "1");
    assert.equal(header(images[0]!.headers, "x-canvas-page"), "1");
  } finally {
    await device.close();
  }
});

test("旧的 Uint8Array[] 调用仍是 1bpp（回归）/ a bare Uint8Array[] is still 1bpp", async () => {
  const device = await startFakeDevice();
  try {
    expectSuccess(await pushPages({ host: "127.0.0.1", port: device.port }, [frame()], NO_LIMIT));
    const images = device.imageRequests();
    assert.equal(images.length, 1);
    assert.equal(header(images[0]!.headers, "content-type"), "image/x-readpico-1bpp");
    assert.equal(header(images[0]!.headers, "content-length"), String(BITMAP_BYTES));
  } finally {
    await device.close();
  }
});

test("PNG 帧的 Content-Type 与 Content-Length / a PNG frame sends its own type and length", async () => {
  const device = await startFakeDevice();
  try {
    const bytes = png(512);
    const pushed = expectSuccess(
      await pushPages({ host: "127.0.0.1", port: device.port }, [{ bytes, contentType: "image/png" }], NO_LIMIT),
    );
    assert.equal(pushed.pages, 1);
    const images = device.imageRequests();
    assert.equal(images.length, 1);
    assert.equal(header(images[0]!.headers, "content-type"), "image/png");
    assert.equal(header(images[0]!.headers, "content-length"), "512");
    assert.equal(images[0]!.body.length, 512);
    assert.deepEqual([...images[0]!.body.subarray(0, 8)], [...PNG_MAGIC]);
  } finally {
    await device.close();
  }
});

test("混发：第 1 页 1bpp、第 2 页 PNG，每页头正确", async () => {
  const device = await startFakeDevice();
  try {
    const bytes = png(300);
    expectSuccess(
      await pushPages(
        { host: "127.0.0.1", port: device.port },
        [frame(), { bytes, contentType: "image/png" }],
        NO_LIMIT,
      ),
    );
    const images = device.imageRequests();
    assert.equal(images.length, 2);
    assert.equal(header(images[0]!.headers, "content-type"), "image/x-readpico-1bpp");
    assert.equal(header(images[0]!.headers, "content-length"), String(BITMAP_BYTES));
    assert.equal(header(images[0]!.headers, "x-canvas-page"), "1");
    assert.equal(header(images[1]!.headers, "content-type"), "image/png");
    assert.equal(header(images[1]!.headers, "content-length"), "300");
    assert.equal(header(images[1]!.headers, "x-canvas-page"), "2");
  } finally {
    await device.close();
  }
});

test("PNG 超 2 MiB：bad_payload 且一个请求都不发 / an oversize PNG sends nothing", async () => {
  const device = await startFakeDevice();
  try {
    const tooBig = png(PNG_LIMIT_BYTES + 1);
    const failure = expectFailure(
      await pushPages({ host: "127.0.0.1", port: device.port }, [{ bytes: tooBig, contentType: "image/png" }], NO_LIMIT),
    );
    assert.equal(failure.reason, "bad_payload");
    assert.equal(device.requests.length, 0);
  } finally {
    await device.close();
  }
});

test("假 PNG（文件头不对）：bad_payload 且一个请求都不发 / a bogus PNG sends nothing", async () => {
  const device = await startFakeDevice();
  try {
    const bogus = png(256, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x00]);
    const failure = expectFailure(
      await pushPages({ host: "127.0.0.1", port: device.port }, [{ bytes: bogus, contentType: "image/png" }], NO_LIMIT),
    );
    assert.equal(failure.reason, "bad_payload");
    assert.equal(device.requests.length, 0);
  } finally {
    await device.close();
  }
});

test("/state 200 但缺字段 / a 200 state with missing fields", async () => {
  // 有 page、缺可选项：可判定为画布页，缺的字段按 false / 空串 / 0 读。
  // With page present and the optional fields missing, it reads as the canvas page with false / empty / 0.
  const bare = await startFakeDevice({ state: { page: "canvas" } });
  try {
    const state = await readState({ host: "127.0.0.1", port: bare.port });
    assert.equal(state.ok, true);
    assert.equal(state.ok === true && state.page, "canvas");
    assert.equal(state.ok === true && state.onUsb, false);
    assert.equal(state.ok === true && state.chargeState, "");
    assert.equal(state.ok === true && state.frames, 0);
    // 缺 `clock_frames` 与 `frames` 一样按 0。
    // A missing `clock_frames` counts as 0 just like `frames`.
    assert.equal(state.ok === true && state.clockFrames, 0);
  } finally {
    await bare.close();
  }
  // 连 page 都没有：读不出模式，按读不到状态处理。
  // Without even page the mode is unreadable, which counts as an unreadable state.
  const empty = await startFakeDevice({ state: {} });
  try {
    const state = await readState({ host: "127.0.0.1", port: empty.port });
    assert.equal(state.ok, false);
    // 非 200 与连接失败同义。/ A non-200 means the same as a failed connection.
    const refused = await startFakeDevice({ stateStatus: 500 });
    try {
      assert.equal((await readState({ host: "127.0.0.1", port: refused.port })).ok, false);
    } finally {
      await refused.close();
    }
  } finally {
    await empty.close();
  }
});

test("极短 timeoutMs：unreachable / a tiny timeout answers unreachable", async () => {
  const device = await startFakeDevice({ imageDelayMs: 200 });
  try {
    const failure = expectFailure(
      await pushPages({ host: "127.0.0.1", port: device.port }, [frame()], { ...NO_LIMIT, timeoutMs: 20 }),
    );
    assert.equal(failure.reason, "unreachable");
  } finally {
    await device.close();
  }
});

test("readState 解析 clock_frames：有值取用，缺字段/非数字/负数按 0", async () => {
  for (const [value, expected] of [
    [4, 4],
    ["3", 0],
    [-1, 0],
    [undefined, 0],
  ] as const) {
    const state: Record<string, unknown> = { ...CANVAS_STATE };
    delete state.clock_frames;
    if (value !== undefined) state.clock_frames = value;
    const device = await startFakeDevice({ state });
    try {
      const read = await readState({ host: "127.0.0.1", port: device.port });
      assert.equal(read.ok, true);
      assert.equal(read.ok === true && read.clockFrames, expected, `clock_frames=${String(value)}`);
      // 既有字段不受影响。/ The existing fields stay untouched.
      assert.equal(read.ok === true && read.frames, CANVAS_STATE.frames);
    } finally {
      await device.close();
    }
  }
});

test("readState 解析 orientation/width/height：合法取用，缺字段与非法值回 null/0", async () => {
  // 合法值：朝向只认两个字符串，宽高只认正有限整数。
  // Valid values: only the two orientation strings count, and only positive finite integers for size.
  const valid = await startFakeDevice({
    state: { ...CANVAS_STATE, orientation: "landscape", width: 1216, height: 684 },
  });
  try {
    const read = await readState({ host: "127.0.0.1", port: valid.port });
    assert.equal(read.ok, true);
    assert.equal(read.ok === true && read.orientation, "landscape");
    assert.equal(read.ok === true && read.width, 1216);
    assert.equal(read.ok === true && read.height, 684);
  } finally {
    await valid.close();
  }
  // 缺字段与非法值：朝向回 null，宽高回 0。
  // Missing fields and invalid values: orientation falls back to null, width/height to 0.
  const cases: readonly [
    Record<string, unknown>,
    "portrait" | "landscape" | null,
    number,
    number,
  ][] = [
    [{}, null, 0, 0],
    [{ orientation: "portrait", width: 684, height: 1216 }, "portrait", 684, 1216],
    [{ orientation: "auto", width: 0, height: -1 }, null, 0, 0],
    [{ orientation: "LANDSCAPE", width: 1.5, height: "684" }, null, 0, 0],
    [{ orientation: 1, width: null, height: Number.POSITIVE_INFINITY }, null, 0, 0],
  ];
  for (const [extra, expectedOrientation, expectedWidth, expectedHeight] of cases) {
    const device = await startFakeDevice({ state: { ...CANVAS_STATE, ...extra } });
    try {
      const read = await readState({ host: "127.0.0.1", port: device.port });
      assert.equal(read.ok, true);
      assert.equal(read.ok === true && read.orientation, expectedOrientation, JSON.stringify(extra));
      assert.equal(read.ok === true && read.width, expectedWidth, JSON.stringify(extra));
      assert.equal(read.ok === true && read.height, expectedHeight, JSON.stringify(extra));
    } finally {
      await device.close();
    }
  }
});

test("pushClock 200：探活后 POST /clock，JSON 正文与头正确", async () => {
  const device = await startFakeDevice();
  try {
    const payload = JSON.stringify({
      v: 1,
      utc: 1768455845,
      lunar: "腊月廿六",
      festival: "",
      weather: null,
      quote: null,
      tasks: { total: 0, items: [] },
    });
    const pushed = expectSuccess(await pushClock({ host: "127.0.0.1", port: device.port }, payload, NO_LIMIT));
    assert.equal(pushed.pages, 1);
    assert.ok(pushed.elapsedMs >= 0);
    const clocks = device.clockRequests();
    assert.equal(clocks.length, 1);
    assert.equal(clocks[0]!.method, "POST");
    assert.equal(header(clocks[0]!.headers, "content-type"), "application/json");
    assert.equal(header(clocks[0]!.headers, "content-length"), String(Buffer.byteLength(payload)));
    assert.equal(clocks[0]!.body.toString("utf8"), payload);
    // 先探活再推。/ Probes first, then pushes.
    assert.equal(device.requests[0]!.path, "/state");
    assert.equal(device.requests[1]!.path, "/clock");
  } finally {
    await device.close();
  }
});

test("pushClock 400 → bad_payload + status + 响应文本", async () => {
  const device = await startFakeDevice({ clockStatus: 400, clockBody: "bad json: missing v" });
  try {
    const failure = expectFailure(await pushClock({ host: "127.0.0.1", port: device.port }, "{}", NO_LIMIT));
    assert.equal(failure.reason, "bad_payload");
    assert.equal(failure.status, 400);
    assert.equal(failure.message, "bad json: missing v");
  } finally {
    await device.close();
  }
});

test("pushClock 413 → bad_payload，响应文本截到 200 字", async () => {
  const long = "x".repeat(400);
  const device = await startFakeDevice({ clockStatus: 413, clockBody: long });
  try {
    const failure = expectFailure(await pushClock({ host: "127.0.0.1", port: device.port }, "{}", NO_LIMIT));
    assert.equal(failure.reason, "bad_payload");
    assert.equal(failure.status, 413);
    assert.equal(failure.message?.length, 200);
  } finally {
    await device.close();
  }
});

test("pushClock 503 → unreachable", async () => {
  const device = await startFakeDevice({ clockStatus: 503 });
  try {
    const failure = expectFailure(await pushClock({ host: "127.0.0.1", port: device.port }, "{}", NO_LIMIT));
    assert.equal(failure.reason, "unreachable");
    assert.equal(failure.status, 503);
  } finally {
    await device.close();
  }
});

test("pushClock 500 → http_error + status", async () => {
  const device = await startFakeDevice({ clockStatus: 500 });
  try {
    const failure = expectFailure(await pushClock({ host: "127.0.0.1", port: device.port }, "{}", NO_LIMIT));
    assert.equal(failure.reason, "http_error");
    assert.equal(failure.status, 500);
    assert.match(failure.message ?? "", /500/);
  } finally {
    await device.close();
  }
});

test("pushClock 设备停在别的页面：not_canvas 且不发 /clock", async () => {
  const device = await startFakeDevice({ state: { ...CANVAS_STATE, page: "home" } });
  try {
    const failure = expectFailure(await pushClock({ host: "127.0.0.1", port: device.port }, "{}", NO_LIMIT));
    assert.equal(failure.reason, "not_canvas");
    assert.equal(device.clockRequests().length, 0);
    assert.equal(device.requests.length, 1);
    assert.equal(device.requests[0]!.path, "/state");
  } finally {
    await device.close();
  }
});

test("pushClock 端口无人监听：unreachable，不抛异常", async () => {
  const device = await startFakeDevice();
  const port = device.port;
  await device.close();
  const failure = expectFailure(await pushClock({ host: "127.0.0.1", port }, "{}", NO_LIMIT));
  assert.equal(failure.reason, "unreachable");
});

test("pushClock 极短 timeoutMs：unreachable", async () => {
  const device = await startFakeDevice({ clockDelayMs: 200 });
  try {
    const failure = expectFailure(
      await pushClock({ host: "127.0.0.1", port: device.port }, "{}", { ...NO_LIMIT, timeoutMs: 20 }),
    );
    assert.equal(failure.reason, "unreachable");
  } finally {
    await device.close();
  }
});

// 限频用例放最后：它把模块里的「上次成功时间」推到注入时钟上。
// The rate-limit case runs last: it moves the module's last-accepted timestamp onto the injected clock.
test("限频：同一时钟下第二次 too_soon，拨 61 s 后成功 / rate limit: too_soon, then fine 61 s later", async () => {
  const device = await startFakeDevice();
  try {
    const target = { host: "127.0.0.1", port: device.port };
    const base = Date.now() + 3_600_000;
    let current = base;
    const now = () => current;

    expectSuccess(await pushPages(target, [frame()], { now }));
    const sent = device.imageRequests().length;
    assert.equal(sent, 1);

    const tooSoon = expectFailure(await pushPages(target, [frame()], { now }));
    assert.equal(tooSoon.reason, "too_soon");
    // 限频不 sleep 也不发请求。/ Rate limiting neither sleeps nor sends.
    assert.equal(device.imageRequests().length, sent);

    current = base + 61_000;
    expectSuccess(await pushPages(target, [frame()], { now }));
    assert.equal(device.imageRequests().length, sent + 1);
  } finally {
    await device.close();
  }
});

test("限频：pushPages 与 pushClock 共用上次成功时刻", async () => {
  const device = await startFakeDevice();
  try {
    const target = { host: "127.0.0.1", port: device.port };
    const base = Date.now() + 7_200_000;
    let current = base;
    const now = () => current;

    expectSuccess(await pushClock(target, "{}", { now }));
    assert.equal(device.clockRequests().length, 1);

    // 刚推完快照：整组推送在同一个时钟下被限频。
    // Right after a snapshot push, a whole-set push is rate limited on the same clock.
    const tooSoon = expectFailure(await pushPages(target, [frame()], { now }));
    assert.equal(tooSoon.reason, "too_soon");
    assert.equal(device.imageRequests().length, 0);

    current = base + 61_000;
    expectSuccess(await pushClock(target, "{}", { now }));
    assert.equal(device.clockRequests().length, 2);
  } finally {
    await device.close();
  }
});
