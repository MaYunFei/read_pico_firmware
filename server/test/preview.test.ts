/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：`frameToPng` / `encodeGrayPng` 的宿主测试，外加 `GET /api/preview.png` 的整链测试。断言的核心
 * 是「真机也认」：IHDR 必须是 bitdepth 8、colortype 0、无交错，解回来的像素与输入灰度逐点一致，且比
 * 原来的 RGBA 编码更小；预览那两条则钉住「与设备同一份任务数据」——有快照走快照，没有才退回配置看板，
 * 断言方式是与 `buildClockSnapshot` + `renderClockPreviewFrame` 直出的结果逐字节相同。
 *
 * English: Host tests for `frameToPng` / `encodeGrayPng`, plus the whole chain of `GET /api/preview.png`.
 * The point is what the device accepts: IHDR must be bitdepth 8, colortype 0, no interlace; decoding
 * back must reproduce the input gray; and the bytes must be smaller than the previous RGBA encoding.
 * The two preview cases pin down "the same task data the device gets" — a snapshot wins, the
 * configured board only stands in without one — by comparing bytes with a direct
 * `buildClockSnapshot` + `renderClockPreviewFrame` render.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { CANVAS_HEIGHT, CANVAS_WIDTH, grayTo1bpp } from "../src/render/bits.js";
import { frameToPng } from "../src/server/preview.js";
import { encodeGrayPng } from "../src/server/pngGray.js";
import { planFromSnapshot } from "../src/app/taskplan.js";
import { buildClockSnapshot } from "../src/app/scheduler.js";
import { writeTasks } from "../src/app/tasks.js";
import type { TaskSnapshot } from "../src/app/tasks.js";
import { CLOCK_BOARD, todayPlan } from "../src/render/clock.js";
import type { ClockTaskPlan } from "../src/render/clock.js";
import { renderClockPreviewFrame } from "../src/render/clock_preview.js";
import { almanacFor, almanacSegments } from "../src/render/lunar.js";
import { quoteOfDay } from "../src/render/quotes.js";
import { buildApp } from "../src/server/routes.js";

const PIXELS = CANVAS_WIDTH * CANVAS_HEIGHT;

// IHDR 里各字段的偏移：签名 8 + 长度 4 + 类型 4 + 宽高 8。
// Byte offsets inside IHDR: signature 8 + length 4 + type 4 + width/height 8.
const IHDR_BIT_DEPTH = 24;
const IHDR_COLOR_TYPE = 25;
const IHDR_INTERLACE = 28;

// 横向灰度渐变：既不会一秒就压完，也不像噪声那样不可压，用来比较编码体积。
// A horizontal gray ramp: neither trivially compressible nor noise, so sizes are comparable.
function ramp(): Uint8Array {
  const frame = new Uint8Array(PIXELS);
  for (let y = 0; y < CANVAS_HEIGHT; y += 1) {
    for (let x = 0; x < CANVAS_WIDTH; x += 1) {
      frame[y * CANVAS_WIDTH + x] = (x * 255) / (CANVAS_WIDTH - 1);
    }
  }
  return frame;
}

// 旧的 RGBA 编码路径，只在测试里重建，用来证明灰度 PNG 确实更小。
// The old RGBA encoding path, rebuilt in the test only, to prove the gray PNG is smaller.
async function rgbaPng(frame: Uint8Array): Promise<Buffer> {
  const canvas = createCanvas(CANVAS_WIDTH, CANVAS_HEIGHT);
  const ctx = canvas.getContext("2d");
  const image = ctx.createImageData(CANVAS_WIDTH, CANVAS_HEIGHT);
  for (let index = 0; index < frame.length; index += 1) {
    const value = frame[index]!;
    const at = index * 4;
    image.data[at] = value;
    image.data[at + 1] = value;
    image.data[at + 2] = value;
    image.data[at + 3] = 255;
  }
  ctx.putImageData(image, 0, 0);
  return canvas.encode("png");
}

// 把 PNG 字节解回灰度数组；解码器不吃 alpha，所以按 RGB 三通道均等取样。
// Decode PNG bytes back to gray; the decoder's RGB channels all carry the same level here.
async function decodeGray(png: Uint8Array): Promise<Uint8Array> {
  const image = await loadImage(Buffer.from(png));
  assert.equal(image.width, CANVAS_WIDTH);
  assert.equal(image.height, CANVAS_HEIGHT);
  const canvas = createCanvas(CANVAS_WIDTH, CANVAS_HEIGHT);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(image, 0, 0);
  const data = ctx.getImageData(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT).data;
  const gray = new Uint8Array(PIXELS);
  for (let index = 0; index < PIXELS; index += 1) {
    const at = index * 4;
    assert.equal(data[at], data[at + 1], `RGB channels disagree at pixel ${index}`);
    assert.equal(data[at], data[at + 2], `RGB channels disagree at pixel ${index}`);
    gray[index] = data[at]!;
  }
  return gray;
}

test("encodeGrayPng：IHDR 是 8 位灰度、无交错，签名正确", async () => {
  const png = await frameToPng(ramp());
  assert.deepEqual(
    Array.from(png.subarray(0, 8)),
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    "PNG signature",
  );
  assert.equal(png.subarray(12, 16).toString("latin1"), "IHDR", "first chunk is IHDR");
  assert.equal(png[IHDR_BIT_DEPTH], 8, "bit depth 8");
  assert.equal(png[IHDR_COLOR_TYPE], 0, "color type 0 (grayscale)");
  assert.equal(png[IHDR_INTERLACE], 0, "interlace 0");
  assert.equal(png.readUInt32BE(16), CANVAS_WIDTH, "IHDR width");
  assert.equal(png.readUInt32BE(20), CANVAS_HEIGHT, "IHDR height");
});

test("encodeGrayPng：解回来与输入灰度逐点一致（抽样）", async () => {
  const frame = ramp();
  const decoded = await decodeGray(await frameToPng(frame));
  for (let y = 0; y < CANVAS_HEIGHT; y += 53) {
    for (let x = 0; x < CANVAS_WIDTH; x += 41) {
      const at = y * CANVAS_WIDTH + x;
      assert.equal(decoded[at], frame[at], `pixel (${x},${y})`);
    }
  }
});

test("encodeGrayPng：长度不符直接抛，不产半张图", () => {
  assert.throws(() => encodeGrayPng(new Uint8Array(PIXELS - 1)), /expected 831744/);
});

test("frameToPng：同一帧的灰度 PNG 比原 RGBA 版本小", async () => {
  const frame = ramp();
  const grayPng = await frameToPng(frame);
  const oldRgbaPng = await rgbaPng(frame);
  assert.ok(
    grayPng.length < oldRgbaPng.length,
    `gray PNG ${grayPng.length} B should be smaller than RGBA ${oldRgbaPng.length} B`,
  );
  // 684×1216 的 8 位灰度底数就 831744 B，压缩后远低于它；再卡一个宽松上界防止回退。
  // 831744 B is the raw 8-bit gray size; compressed must sit well under it.
  assert.ok(grayPng.length < PIXELS, `gray PNG ${grayPng.length} B should be below the raw ${PIXELS} B`);
});

test("frameToPng：mono 分支只留 0/255，且仍是灰度 PNG", async () => {
  const frame = ramp();
  const png = await frameToPng(frame, "mono");
  assert.equal(png[IHDR_COLOR_TYPE], 0, "color type 0 (grayscale)");
  const decoded = await decodeGray(png);
  const expected = grayTo1bpp(frame);
  const stride = Math.ceil(CANVAS_WIDTH / 8);
  for (let y = 0; y < CANVAS_HEIGHT; y += 37) {
    for (let x = 0; x < CANVAS_WIDTH; x += 29) {
      const level = decoded[y * CANVAS_WIDTH + x]!;
      assert.ok(level === 0 || level === 255, `mono pixel (${x},${y}) is ${level}`);
      const white = (expected[y * stride + (x >> 3)]! & (0x80 >> (x & 7))) !== 0;
      assert.equal(level, white ? 255 : 0, `mono pixel (${x},${y}) matches grayTo1bpp`);
    }
  }
});

test("frameToPng：长度不符仍然抛（旧行为不变）", async () => {
  await assert.rejects(async () => frameToPng(new Uint8Array(10)), /expected 831744/);
});

/* ---- GET /api/preview.png：与设备同一份任务数据 / The preview reads the same task data ---- */

// 东八区，与调度器 / 路由同一份。/ The board's zone, the one the scheduler and the routes use.
const CLOCK_TZ = "Asia/Shanghai";

// 固定一刻：东八区 2026-12-14 18:00，`now` 由注入点给，测试不读系统时钟。
// One fixed moment, 2026-12-14 18:00 in UTC+8; `now` comes from the injection point, never the clock.
const NOW = Date.UTC(2026, 11, 14, 10, 0);

// 手填看板：无快照时预览就画它。/ The hand-filled board, which the preview paints without a snapshot.
type Blocks = Parameters<typeof todayPlan>[0];
const BLOCKS: Blocks = [{ type: "list", heading: "今日任务", items: [{ text: "手填甲", due: "2026-12-14" }] }];

// 设备字体名：预览与推送共用快照里的 font 字段，路由要把 config.clock.deviceFont 带进来。
// The device font name: preview and push share the snapshot's font field, so the route must
// forward config.clock.deviceFont.
const DEVICE_FONT = "SourceHanSansSC";

// 落盘的那份配置：只给解析必填的几层，其余走缺省。
// The config on disk: only the layers parsing requires, the rest falls back to the defaults.
const CONFIG = {
  device: { host: "127.0.0.1" },
  push: { source: "clock" },
  clock: { deviceFont: DEVICE_FONT },
  dashboard: { title: "看板", blocks: BLOCKS },
};

// 口令：`checkAuth` 的用户名恒为 readpico。/ The password; `checkAuth`'s user name is always readpico.
const PASSWORD = "preview-pass";

function authorization(): string {
  return `Basic ${Buffer.from(`readpico:${PASSWORD}`).toString("base64")}`;
}

// 东八区的日历日，与路由里的 clockDay 同一算法（农历按日算）。
// The UTC+8 calendar day, the same computation as the route's clockDay (the lunar line is per day).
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

// 期望的预览字节：用同一份快照组装函数与 helper 直出灰度帧，同一串参数编 PNG，与路由只有入口不同。
// The expected preview bytes: the gray frame from the same snapshot assembler and helper, encoded
// with the same arguments; only the entry point differs from the route.
async function expectedPreview(plan: ClockTaskPlan): Promise<Buffer> {
  const today = clockDay(NOW);
  const { json } = buildClockSnapshot({
    weather: null,
    quote: quoteOfDay(NOW, CLOCK_TZ),
    plan,
    almanac: almanacSegments(almanacFor(today.year, today.month, today.day)),
    now: NOW,
    font: DEVICE_FONT,
  });
  const gray = await renderClockPreviewFrame(json, NOW);
  return frameToPng(gray, "gray", CLOCK_BOARD.width, CLOCK_BOARD.height);
}

// 建一个临时目录 + 配置 + 可选快照，跑一段，再收干净。
// One temp dir with the config and an optional snapshot, then a run and cleanup.
async function withApp(
  snapshot: TaskSnapshot | null,
  run: (preview: () => Promise<Buffer>) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "readpico-preview-"));
  try {
    const configPath = join(dir, "dashboard.json");
    await writeFile(configPath, `${JSON.stringify(CONFIG)}\n`, "utf8");
    if (snapshot !== null) await writeTasks(configPath, snapshot);
    // 天气注入成 null：预览这一测不碰网络。/ The weather is injected as null: this test stays offline.
    const app = await buildApp({
      configPath,
      auth: { password: PASSWORD, trustLocalhost: false, trustLan: false },
      now: () => NOW,
      weather: async () => null,
    });
    try {
      await run(async () => {
        const reply = await app.inject({
          method: "GET",
          url: "/api/preview.png",
          headers: { authorization: authorization() },
        });
        assert.equal(reply.statusCode, 200, reply.body);
        assert.equal(reply.headers["content-type"], "image/png");
        return reply.rawPayload;
      });
    } finally {
      await app.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("预览：有快照时与 taskPlan 画的同一帧逐字节相同", async () => {
  const snapshot: TaskSnapshot = {
    collectedAt: NOW - 60 * 1000,
    listName: "提醒事项",
    items: [{ text: "买牛奶", due: "2026-12-14T19:00:00+08:00", allDay: false, done: false }],
  };
  const expected = await expectedPreview(planFromSnapshot(snapshot, NOW, CLOCK_TZ));
  await withApp(snapshot, async (preview) => {
    assert.deepEqual(await preview(), expected);
  });
});

test("预览：无快照时与 config.dashboard 画的同一帧逐字节相同", async () => {
  const expected = await expectedPreview(todayPlan(BLOCKS, NOW, CLOCK_TZ));
  await withApp(null, async (preview) => {
    assert.deepEqual(await preview(), expected);
  });
});
