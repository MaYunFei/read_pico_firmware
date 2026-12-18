/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：调度器的宿主测试：到点判定、跑一次的四种结局、到点才推、重入保护、stop 之后不再跑、
 * 定时器的注册与停止、按内容源分支（照片 → PNG，其余 → `pushClock` 的一份 JSON 快照），
 * 以及内容指纹门控（快照去掉 utc 后的内容进指纹，不变不推、六小时兜底、重启补偿、探活失败），
 * 另有推送健康度（连续失败与最后成功时刻的记账规则、`isDegraded` 的阈值与边界）。
 * 天气、读图与推送都是假实现，不联网、不碰真机、不碰真定时器。
 *
 * English: Host tests for the scheduler: the due check, the four ways one run can end, pushing
 * only when due, the reentry guard, no run after stop, the timer's registration and stop, the
 * branch by content source (photo to PNG, everything else to one JSON snapshot through
 * `pushClock`), and the fingerprint gate (the snapshot without utc is hashed, unchanged skips, the
 * six-hour backstop, the reboot compensation and a failing probe), plus push health (how the failed
 * run and the last success move, and the thresholds and edges of `isDegraded`). Weather,
 * image loading and pushing are fakes; nothing touches the network, the device or a real timer.
 */

import test from "node:test";
import assert from "node:assert/strict";

import { createCanvas } from "@napi-rs/canvas";

import type { AppConfig } from "../src/app/config.js";
import { defaultConfig } from "../src/app/config.js";
import type { PushGate, PushHealth, RunDeps, RunOutcome } from "../src/app/scheduler.js";
import { applyOutcome, buildClockSnapshot, createScheduler, isDegraded, isDue, newPushGate, runOnce } from "../src/app/scheduler.js";
import type { TaskSnapshot } from "../src/app/tasks.js";
import { STALE_MS } from "../src/app/tasks.js";
import { taskPlan } from "../src/app/taskplan.js";
import type { DeviceTarget, PushFrame, PushOptions, PushResult, StateRead } from "../src/device/client.js";
import type { ClockTaskPlan, ClockWeather } from "../src/render/clock.js";
import { almanacFor, almanacSegments } from "../src/render/lunar.js";
import { quoteOfDay } from "../src/render/quotes.js";
import { DEFAULT_CITY, type WeatherCity } from "../src/weather.js";

// 一次推送的入参，测试用它数调用次数并核对传下去的 persist / minIntervalMs。
// One push call's arguments; tests count calls through it and check the forwarded persist and
// minIntervalMs.
interface PushCall {
  target: DeviceTarget;
  pages: readonly (Uint8Array | PushFrame)[];
  opts?: PushOptions;
}

// 假推送：记下每次入参，结果由调用方给。
// Fake push: records every call, with the result supplied by the test.
function pushWith(result: () => Promise<PushResult>): { push: RunDeps["push"]; calls: PushCall[] } {
  const calls: PushCall[] = [];
  const push: RunDeps["push"] = (target, pages, opts) => {
    calls.push({ target, pages, opts });
    return result();
  };
  return { push, calls };
}

// 配置：缺省值之上只改需要的字段。
// Config: the defaults with only the fields a case needs changed.
function testConfig(
  overrides: {
    host?: string;
    intervalMs?: number;
    persist?: boolean;
    source?: "image" | "clock";
    image?: string | null;
    order?: "sequential" | "shuffle";
    slideshowSeconds?: number;
    photoFit?: "contain" | "cover";
    rotatePortrait?: boolean;
  } = {},
): AppConfig {
  const config = defaultConfig();
  config.device.host = overrides.host ?? config.device.host;
  config.push.intervalMs = overrides.intervalMs ?? config.push.intervalMs;
  config.push.persist = overrides.persist ?? config.push.persist;
  config.push.source = overrides.source ?? config.push.source;
  config.push.image = overrides.image ?? config.push.image;
  config.push.order = overrides.order ?? config.push.order;
  config.push.slideshowSeconds = overrides.slideshowSeconds ?? config.push.slideshowSeconds;
  config.push.photoFit = overrides.photoFit ?? config.push.photoFit;
  config.push.rotatePortrait = overrides.rotatePortrait ?? config.push.rotatePortrait;
  return config;
}

// 现画一张 40×40 纯白图，编成 PNG 字节；photoToFrame 只认真图。
// Paint a 40x40 white fixture and encode it; photoToFrame only takes a real image.
function whitePng(): Uint8Array {
  const canvas = createCanvas(40, 40);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, 40, 40);
  return canvas.toBuffer("image/png");
}

// 现画一张 60×120 竖版带色块图；裁切/留白与竖图旋转都会改变输出像素。
// Paint a 60x120 portrait with an inner block; cropping/letterboxing and portrait rotation both
// move output pixels.
function portraitPng(): Uint8Array {
  const canvas = createCanvas(60, 120);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, 60, 120);
  ctx.fillStyle = "#2a3b8f";
  ctx.fillRect(0, 0, 30, 120);
  return canvas.toBuffer("image/png");
}

const OK_ONE_PAGE = { ok: true, pages: 1, elapsedMs: 5 } as const;

// 让出一轮事件循环，给定时器回调里的 promise 链一个跑完的机会。
// Yields one event-loop turn so the promise chain inside a timer callback can finish.
function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

test("isDue：首拍、差 1 ms、刚好等于", () => {
  assert.equal(isDue(1_000_000, 0, 300000), true);
  assert.equal(isDue(1_000_000, 1_000_000 - 299_999, 300000), false);
  assert.equal(isDue(1_000_000, 1_000_000 - 300_000, 300000), true);
});

test("runOnce 成功 → pushed，且 persist / minIntervalMs 与配置一致", async () => {
  const config = testConfig({
    host: "10.0.0.7",
    intervalMs: 600000,
    persist: true,
    source: "image",
    image: "sunset.png",
  });
  const { push, calls } = pushWith(async () => OK_ONE_PAGE);
  const outcome = await runOnce({
    config,
    push,
    loadImage: async () => whitePng(),
    listImages: async () => ["sunset.png"],
  });

  assert.deepEqual(outcome, { status: "pushed", pages: 1 });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.target, { host: "10.0.0.7", port: 80 });
  assert.equal(calls[0]!.opts?.persist, true);
  assert.equal(calls[0]!.opts?.minIntervalMs, 600000);
  assert.equal(calls[0]!.pages.length, 1);
});

test("runOnce 遇到 unreachable → skipped:unreachable", async () => {
  const config = testConfig({ source: "clock" });
  const { pushClock } = clockPushWith(async () => ({ ok: false, reason: "unreachable" }));
  const outcome = await runOnce(clockDeps(config, pushClock));
  assert.deepEqual(outcome, { status: "skipped", reason: "unreachable" });
});

test("runOnce 遇到 http_error → push_failed", async () => {
  const config = testConfig({ source: "clock" });
  const { pushClock } = clockPushWith(async () => ({ ok: false, reason: "http_error", status: 500, message: "HTTP 500" }));
  const outcome = await runOnce(clockDeps(config, pushClock));
  assert.deepEqual(outcome, { status: "push_failed", reason: "http_error", message: "HTTP 500" });
});

test("source=image：读图、推的是一页 PNG", async () => {
  const config = testConfig({ source: "image", image: "sunset.png" });
  const { push, calls } = pushWith(async () => OK_ONE_PAGE);
  const names: string[] = [];
  const outcome = await runOnce({
    config,
    push,
    loadImage: async (name) => {
      names.push(name);
      return whitePng();
    },
    listImages: async () => ["sunset.png"],
  });

  assert.deepEqual(outcome, { status: "pushed", pages: 1 });
  assert.deepEqual(names, ["sunset.png"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.pages.length, 1);
  const only = calls[0]!.pages[0]!;
  assert.ok(!(only instanceof Uint8Array), "帧应带 contentType / the frame should carry a contentType");
  const frame = only as PushFrame;
  assert.equal(frame.contentType, "image/png");
  const magic = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  assert.deepEqual([...frame.bytes.subarray(0, 8)], magic);
});

test("source=image：photoFit cover 与 contain 的帧字节与指纹都不同", async () => {
  const run = async (photoFit: "cover" | "contain"): Promise<{ bytes: Uint8Array; fingerprint: string | null }> => {
    const config = testConfig({ source: "image", image: "p.png", photoFit });
    const gate = newPushGate();
    const { push, calls } = pushWith(async () => OK_ONE_PAGE);
    const outcome = await runOnce(
      {
        config,
        push,
        loadImage: async () => portraitPng(),
        listImages: async () => ["p.png"],
      },
      gate,
    );
    assert.deepEqual(outcome, { status: "pushed", pages: 1 });
    const frame = calls[0]!.pages[0]! as PushFrame;
    return { bytes: frame.bytes, fingerprint: gate.fingerprint };
  };

  const cover = await run("cover");
  const contain = await run("contain");
  assert.notDeepEqual(cover.bytes, contain.bytes);
  assert.ok(cover.fingerprint !== null && contain.fingerprint !== null);
  assert.notEqual(cover.fingerprint, contain.fingerprint);
});

test("source=image：rotatePortrait true 与 false 的帧字节与指纹都不同", async () => {
  const run = async (rotatePortrait: boolean): Promise<{ bytes: Uint8Array; fingerprint: string | null }> => {
    const config = testConfig({ source: "image", image: "p.png", rotatePortrait });
    const gate = newPushGate();
    const { push, calls } = pushWith(async () => OK_ONE_PAGE);
    const outcome = await runOnce(
      {
        config,
        push,
        loadImage: async () => portraitPng(),
        listImages: async () => ["p.png"],
      },
      gate,
    );
    assert.deepEqual(outcome, { status: "pushed", pages: 1 });
    const frame = calls[0]!.pages[0]! as PushFrame;
    return { bytes: frame.bytes, fingerprint: gate.fingerprint };
  };

  const rotated = await run(true);
  const plain = await run(false);
  assert.notDeepEqual(rotated.bytes, plain.bytes);
  assert.ok(rotated.fingerprint !== null && plain.fingerprint !== null);
  assert.notEqual(rotated.fingerprint, plain.fingerprint);
});

test("source=image：loadImage 抛错 → render_failed 且不推", async () => {
  const config = testConfig({ source: "image", image: "missing.png" });
  const { push, calls } = pushWith(async () => OK_ONE_PAGE);
  const outcome = await runOnce({
    config,
    push,
    loadImage: async () => {
      throw new Error("ENOENT: missing.png");
    },
    listImages: async () => ["missing.png"],
  });

  assert.equal(outcome.status, "render_failed");
  assert.match(outcome.status === "render_failed" ? outcome.message : "", /ENOENT/);
  assert.equal(calls.length, 0);
});

test("source=image 但没注入 loadImage → render_failed，不崩", async () => {
  const config = testConfig({ source: "image", image: "sunset.png" });
  const { push, calls } = pushWith(async () => OK_ONE_PAGE);
  const outcome = await runOnce({ config, push });

  assert.equal(outcome.status, "render_failed");
  assert.match(outcome.status === "render_failed" ? outcome.message : "", /loadImage/);
  assert.equal(calls.length, 0);
});

test("source=image 但没注入 listImages → render_failed，不崩", async () => {
  const config = testConfig({ source: "image", image: "sunset.png" });
  const { push, calls } = pushWith(async () => OK_ONE_PAGE);
  const outcome = await runOnce({ config, push, loadImage: async () => whitePng() });

  assert.equal(outcome.status, "render_failed");
  assert.match(outcome.status === "render_failed" ? outcome.message : "", /listImages/);
  assert.equal(calls.length, 0);
});

test("source=image：空照片池 → render_failed 且不推", async () => {
  const config = testConfig({ source: "image", image: "sunset.png" });
  const { push, calls } = pushWith(async () => OK_ONE_PAGE);
  const outcome = await runOnce({
    config,
    push,
    loadImage: async () => whitePng(),
    listImages: async () => [],
  });

  assert.equal(outcome.status, "render_failed");
  assert.match(outcome.status === "render_failed" ? outcome.message : "", /没有照片/);
  assert.equal(calls.length, 0);
});

// 推上去的 PNG 的 IHDR 宽高：签名 8 字节 + 长度 4 + 类型 4，随后是大端 32 位的宽与高。
// The pushed PNG's IHDR size: 8 signature bytes + 4 length + 4 type, then big-endian 32-bit
// width and height.
function pushedPngSize(page: Uint8Array | PushFrame): { width: number; height: number } {
  const png = Buffer.from((page as PushFrame).bytes);
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

test("source=image：池 10 张顺序取组，第一拍 8 页且成功后推进游标，第二拍下一组", async () => {
  const pool = Array.from({ length: 10 }, (_, index) => `photo-${index}.png`);
  const config = testConfig({ source: "image", image: pool[0]! });
  const gate = newPushGate();
  const names: string[] = [];
  const { push, calls } = pushWith(async () => ({ ok: true, pages: 8, elapsedMs: 5 }));
  const deps: RunDeps = {
    config,
    push,
    loadImage: async (name) => {
      names.push(name);
      return whitePng();
    },
    listImages: async () => [...pool],
  };

  assert.deepEqual(await runOnce(deps, gate), { status: "pushed", pages: 8 });
  assert.deepEqual(names, pool.slice(0, 8));
  assert.equal(calls[0]!.pages.length, 8);
  assert.equal(gate.imageCursor, 1);

  names.length = 0;
  assert.deepEqual(await runOnce(deps, gate), { status: "pushed", pages: 8 });
  assert.deepEqual(names, [...pool.slice(8), ...pool.slice(0, 6)]);
  assert.equal(calls[1]!.pages.length, 8);
  assert.equal(gate.imageCursor, 2);
});

test("source=image：池 3 张取 3 页；同组内容不变第二拍跳过且不推进游标", async () => {
  const pool = ["a.png", "b.png", "c.png"];
  const config = testConfig({ source: "image", image: pool[0]! });
  const gate = newPushGate();
  const names: string[] = [];
  const { push, calls } = pushWith(async () => ({ ok: true, pages: 3, elapsedMs: 5 }));
  const deps: RunDeps = {
    config,
    push,
    loadImage: async (name) => {
      names.push(name);
      return whitePng();
    },
    listImages: async () => [...pool],
  };

  assert.deepEqual(await runOnce(deps, gate), { status: "pushed", pages: 3 });
  assert.deepEqual(names, pool);
  assert.equal(gate.imageCursor, 1);

  names.length = 0;
  assert.deepEqual(await runOnce(deps, gate), { status: "skipped", reason: "unchanged" });
  assert.equal(calls.length, 1);
  assert.equal(gate.imageCursor, 1);
});

test("source=image：shuffle 同池同游标结果稳定，且与顺序不同", async () => {
  const pool = Array.from({ length: 10 }, (_, index) => `p-${index}.png`);
  const runGroup = async (order: "sequential" | "shuffle"): Promise<string[]> => {
    const config = testConfig({ source: "image", image: pool[0]!, order });
    const names: string[] = [];
    const outcome = await runOnce(
      {
        config,
        push: async () => OK_ONE_PAGE,
        loadImage: async (name) => {
          names.push(name);
          return whitePng();
        },
        listImages: async () => [...pool],
      },
      newPushGate(),
    );
    assert.equal(outcome.status, "pushed");
    return names;
  };

  const first = await runGroup("shuffle");
  const second = await runGroup("shuffle");
  const sequential = await runGroup("sequential");
  assert.equal(first.length, 8);
  assert.deepEqual(first, second);
  assert.notDeepEqual(first, sequential);
});

test("source=image：多页组透传 slideshowSeconds，配置为 0 时 undefined", async () => {
  const pool = ["a.png", "b.png"];
  for (const [seconds, expected] of [
    [300, 300],
    [0, undefined],
  ] as const) {
    const config = testConfig({ source: "image", image: pool[0]!, slideshowSeconds: seconds });
    const { push, calls } = pushWith(async () => ({ ok: true, pages: 2, elapsedMs: 5 }));
    const outcome = await runOnce({
      config,
      push,
      loadImage: async () => whitePng(),
      listImages: async () => [...pool],
    });
    assert.deepEqual(outcome, { status: "pushed", pages: 2 });
    assert.equal(calls[0]!.opts?.slideshowSeconds, expected);
  }
});

test("source=image：probe 报 portrait 生成 684×1216，其余生成 1216×684", async () => {
  const pool = ["a.png"];
  const cases: { probe: RunDeps["probe"]; size: { width: number; height: number } }[] = [
    { probe: async () => ({ ...PROBED_WITH_FRAMES, orientation: "portrait" }), size: { width: 684, height: 1216 } },
    { probe: async () => ({ ...PROBED_WITH_FRAMES, orientation: "landscape" }), size: { width: 1216, height: 684 } },
    { probe: async () => ({ ...PROBED_WITH_FRAMES, orientation: null }), size: { width: 1216, height: 684 } },
    {
      probe: async () => {
        throw new Error("offline");
      },
      size: { width: 1216, height: 684 },
    },
    { probe: undefined, size: { width: 1216, height: 684 } },
  ];
  for (const item of cases) {
    const config = testConfig({ source: "image", image: pool[0]! });
    const { push, calls } = pushWith(async () => OK_ONE_PAGE);
    const outcome = await runOnce({
      config,
      push,
      loadImage: async () => whitePng(),
      listImages: async () => [...pool],
      probe: item.probe,
    });
    assert.deepEqual(outcome, { status: "pushed", pages: 1 });
    assert.deepEqual(pushedPngSize(calls[0]!.pages[0]!), item.size);
  }
});

test("source=image：推送失败不推进游标，下一拍仍是第一组", async () => {
  const pool = Array.from({ length: 10 }, (_, index) => `p-${index}.png`);
  const config = testConfig({ source: "image", image: pool[0]! });
  const gate = newPushGate();
  const names: string[] = [];
  const failed = await runOnce(
    {
      config,
      push: async () => ({ ok: false, reason: "http_error", status: 500, message: "HTTP 500" }),
      loadImage: async (name) => {
        names.push(name);
        return whitePng();
      },
      listImages: async () => [...pool],
    },
    gate,
  );
  assert.equal(failed.status, "push_failed");
  assert.equal(gate.imageCursor, 0);

  names.length = 0;
  const retried = await runOnce(
    {
      config,
      push: async () => OK_ONE_PAGE,
      loadImage: async (name) => {
        names.push(name);
        return whitePng();
      },
      listImages: async () => [...pool],
    },
    gate,
  );
  assert.equal(retried.status, "pushed");
  assert.deepEqual(names, pool.slice(0, 8));
  assert.equal(gate.imageCursor, 1);
});

test("source=image 锚点：池 5 张顺序模式整池一组，首张始终是锚点", async () => {
  const pool = ["a.png", "b.png", "c.png", "d.png", "e.png"];
  const config = testConfig({ source: "image", image: "c.png", order: "sequential" });
  const gate = newPushGate();
  const names: string[] = [];
  const { push } = pushWith(async () => ({ ok: true, pages: 5, elapsedMs: 5 }));
  const deps: RunDeps = {
    config,
    push,
    loadImage: async (name) => {
      names.push(name);
      return whitePng();
    },
    listImages: async () => [...pool],
  };

  assert.deepEqual(await runOnce(deps, gate), { status: "pushed", pages: 5 });
  assert.deepEqual(names, ["c.png", "d.png", "e.png", "a.png", "b.png"]);
  assert.equal(gate.imageCursor, 1);
  assert.equal(gate.imageAnchor, "c.png");

  names.length = 0;
  assert.deepEqual(await runOnce(deps, gate, { force: true }), { status: "pushed", pages: 5 });
  assert.equal(names[0], "c.png");
  assert.deepEqual(names, ["c.png", "d.png", "e.png", "a.png", "b.png"]);
  assert.equal(gate.imageAnchor, "c.png");
});

test("source=image 锚点：池 10 张顺序模式从锚点起取 8 张，下一组按游标绕过", async () => {
  const pool = ["a.png", "b.png", "c.png", "d.png", "e.png", "f.png", "g.png", "h.png", "i.png", "j.png"];
  const config = testConfig({ source: "image", image: "j.png", order: "sequential" });
  const gate = newPushGate();
  const names: string[] = [];
  const { push } = pushWith(async () => ({ ok: true, pages: 8, elapsedMs: 5 }));
  const deps: RunDeps = {
    config,
    push,
    loadImage: async (name) => {
      names.push(name);
      return whitePng();
    },
    listImages: async () => [...pool],
  };

  assert.deepEqual(await runOnce(deps, gate), { status: "pushed", pages: 8 });
  assert.deepEqual(names, ["j.png", "a.png", "b.png", "c.png", "d.png", "e.png", "f.png", "g.png"]);
  assert.equal(gate.imageCursor, 1);
  assert.equal(gate.imageAnchor, "j.png");

  names.length = 0;
  assert.deepEqual(await runOnce(deps, gate), { status: "pushed", pages: 8 });
  assert.deepEqual(names, ["h.png", "i.png", "j.png", "a.png", "b.png", "c.png", "d.png", "e.png"]);
  assert.equal(gate.imageCursor, 2);

  // 失败不推进游标与锚点：从新门重新开始，锚点仍是全新选择。
  // Failure advances neither cursor nor anchor: a fresh gate keeps the anchor a fresh pick.
  const freshGate = newPushGate();
  const failed = await runOnce(
    {
      config,
      push: async () => ({ ok: false, reason: "http_error", status: 500, message: "HTTP 500" }),
      loadImage: async () => whitePng(),
      listImages: async () => [...pool],
    },
    freshGate,
  );
  assert.equal(failed.status, "push_failed");
  assert.equal(freshGate.imageCursor, 0);
  assert.equal(freshGate.imageAnchor, "");
  const retryNames: string[] = [];
  const retried = await runOnce(
    {
      config,
      push: async () => ({ ok: true, pages: 8, elapsedMs: 5 }),
      loadImage: async (name) => {
        retryNames.push(name);
        return whitePng();
      },
      listImages: async () => [...pool],
    },
    freshGate,
  );
  assert.equal(retried.status, "pushed");
  assert.equal(retryNames[0], "j.png");
  assert.equal(freshGate.imageCursor, 1);
  assert.equal(freshGate.imageAnchor, "j.png");
});

test("source=image 锚点：shuffle 新锚点第一拍锚点首位，第二拍回到游标洗牌", async () => {
  const pool = ["a.png", "b.png", "c.png", "d.png", "e.png", "f.png", "g.png", "h.png", "i.png", "j.png"];
  const config = testConfig({ source: "image", image: "c.png", order: "shuffle" });
  const gate = newPushGate();
  const names: string[] = [];
  const { push } = pushWith(async () => ({ ok: true, pages: 8, elapsedMs: 5 }));
  const deps: RunDeps = {
    config,
    push,
    loadImage: async (name) => {
      names.push(name);
      return whitePng();
    },
    listImages: async () => [...pool],
  };

  assert.deepEqual(await runOnce(deps, gate), { status: "pushed", pages: 8 });
  assert.deepEqual(names, [
    "c.png",
    "d.png",
    "i.png",
    "a.png",
    "b.png",
    "e.png",
    "h.png",
    "g.png",
  ]);
  assert.equal(gate.imageCursor, 1);
  assert.equal(gate.imageAnchor, "c.png");

  names.length = 0;
  assert.deepEqual(await runOnce(deps, gate), { status: "pushed", pages: 8 });
  assert.deepEqual(names, [
    "f.png",
    "i.png",
    "e.png",
    "h.png",
    "d.png",
    "g.png",
    "b.png",
    "c.png",
  ]);
  assert.notEqual(names[0], "c.png");
  assert.equal(gate.imageCursor, 2);
});

test("source=image 锚点：未选图或锚点不在池里时与旧行为一致", async () => {
  const pool = ["a.png", "b.png", "c.png", "d.png", "e.png", "f.png", "g.png", "h.png", "i.png", "j.png"];
  const runGroup = async (image: string, order: "sequential" | "shuffle"): Promise<string[]> => {
    const config = testConfig({ source: "image", image, order });
    const names: string[] = [];
    const outcome = await runOnce(
      {
        config,
        push: async () => ({ ok: true, pages: 8, elapsedMs: 5 }),
        loadImage: async (name) => {
          names.push(name);
          return whitePng();
        },
        listImages: async () => [...pool],
      },
      newPushGate(),
    );
    assert.equal(outcome.status, "pushed");
    return names;
  };

  assert.deepEqual(await runGroup("", "sequential"), pool.slice(0, 8));
  assert.deepEqual(await runGroup("missing.png", "sequential"), pool.slice(0, 8));
  assert.deepEqual(await runGroup("", "shuffle"), [
    "d.png",
    "i.png",
    "c.png",
    "a.png",
    "b.png",
    "e.png",
    "h.png",
    "g.png",
  ]);
  assert.deepEqual(await runGroup("missing.png", "shuffle"), [
    "d.png",
    "i.png",
    "c.png",
    "a.png",
    "b.png",
    "e.png",
    "h.png",
    "g.png",
  ]);
});

test("createScheduler：到点才推，间隔前进后才推第三拍", async () => {
  const now = 5_000_000;
  const clock = { value: now };
  const config = testConfig({ intervalMs: 300000, source: "clock" });
  config.clock.quote = FIXED_QUOTE;
  const { pushClock, calls } = clockPushWith();
  // 内容每拍换一份名言，否则指纹门控会把第三拍挡掉，这里要看的是到点判定。
  // Each tick switches the quote, or the fingerprint gate would stop the third tick; the due
  // check is what this case is about.
  let ink = 0;
  const scheduler = createScheduler({
    config,
    push: () => assert.fail("push 不该被调用 / push must not be called"),
    pushClock,
    now: () => clock.value,
  });

  assert.deepEqual(await scheduler.tick(), { status: "pushed", pages: 1 });
  assert.deepEqual(await scheduler.tick(), { status: "skipped", reason: "too_soon" });
  assert.equal(calls.length, 1);
  assert.equal(scheduler.lastAttemptAt(), now);

  clock.value = now + 300000;
  ink += 1;
  config.clock.quote = { text: `名言 ${ink}`, author: "测试" };
  assert.deepEqual(await scheduler.tick(), { status: "pushed", pages: 1 });
  assert.equal(calls.length, 2);
  assert.equal(scheduler.lastAttemptAt(), now + 300000);
});

test("createScheduler：tick(true) 不受 intervalMs 到点限制，普通 tick() 仍被 too_soon 拦截", async () => {
  const clock = { value: 5_000_000 };
  const { pushClock, calls } = clockPushWith();
  const scheduler = createScheduler({
    config: testConfig({ intervalMs: 300000, source: "clock" }),
    push: () => assert.fail("push 不该被调用 / push must not be called"),
    pushClock,
    now: () => clock.value,
  });

  assert.deepEqual(await scheduler.tick(), { status: "pushed", pages: 1 });
  assert.deepEqual(await scheduler.tick(), { status: "skipped", reason: "too_soon" });
  assert.deepEqual(await scheduler.tick(true), { status: "pushed", pages: 1 });
  assert.equal(calls.length, 2);
  assert.equal(calls[1]!.opts?.minIntervalMs, 0);
  assert.equal(scheduler.lastAttemptAt(), clock.value);
});

test("createScheduler：上一拍还在跑时再 tick 不产生第二次推送", async () => {
  let release: (result: PushResult) => void = () => undefined;
  const gate = new Promise<PushResult>((resolve) => {
    release = resolve;
  });
  const { pushClock, calls } = clockPushWith(() => gate);
  const scheduler = createScheduler({
    config: testConfig({ source: "clock" }),
    push: () => assert.fail("push 不该被调用 / push must not be called"),
    pushClock,
    now: () => 7_000_000,
  });

  const first = scheduler.tick();
  // 时钟快照组装有一个 await，让出一轮事件循环才会走到 pushClock。
  // Building the clock snapshot has one await, so yield a turn before pushClock is reached.
  await flush();
  assert.equal(calls.length, 1);
  assert.deepEqual(await scheduler.tick(), { status: "skipped", reason: "too_soon" });
  assert.equal(calls.length, 1);

  release({ ok: true, pages: 1, elapsedMs: 5 });
  assert.deepEqual(await first, { status: "pushed", pages: 1 });
  assert.equal(calls.length, 1);
});

test("createScheduler：stop() 之后 tick 不再跑", async () => {
  const { pushClock, calls } = clockPushWith();
  const scheduler = createScheduler({
    config: testConfig({ source: "clock" }),
    push: () => assert.fail("push 不该被调用 / push must not be called"),
    pushClock,
    now: () => 0,
  });
  scheduler.stop();

  assert.deepEqual(await scheduler.tick(), { status: "skipped", reason: "too_soon" });
  assert.equal(calls.length, 0);
});

test("createScheduler：start 注册 15 s 定时器，回调推一次，stop 调停止函数", async () => {
  const outcomes: RunOutcome[] = [];
  const { pushClock, calls } = clockPushWith();
  let registered: { fn: () => void; ms: number } | null = null;
  let stops = 0;
  const scheduler = createScheduler(
    {
      config: testConfig({ source: "clock" }),
      push: () => assert.fail("push 不该被调用 / push must not be called"),
      pushClock,
      now: () => 9_000_000,
      setInterval: (fn, ms) => {
        registered = { fn, ms };
        return () => {
          stops += 1;
        };
      },
      onOutcome: (outcome) => outcomes.push(outcome),
    },
    15000,
  );

  scheduler.start();
  assert.equal(registered!.ms, 15000);
  registered!.fn();
  await flush();
  assert.equal(calls.length, 1);
  assert.deepEqual(outcomes, [{ status: "pushed", pages: 1 }]);

  // 同一个静态时钟下再敲一次：不到点，不再推。
  // Ringing again on the same static clock is not due and pushes nothing.
  registered!.fn();
  await flush();
  assert.equal(calls.length, 1);

  scheduler.stop();
  assert.equal(stops, 1);
});
/* ---- 推送健康度 / Push health ---- */
// 健康度现在是纯函数：调度器不再持有它，由宿主（routes.ts）跨重建保留并调 applyOutcome 更新。
// Health is a pure function now: the scheduler no longer holds it; the host (routes.ts) keeps it
// across rebuilds and moves it with applyOutcome.
test("applyOutcome：推成功归零，并记下此刻", () => {
  const before: PushHealth = { consecutiveFailures: 4, lastInSyncAt: 1_000_000 };
  const after = applyOutcome(before, { status: "pushed", pages: 1 }, 2_000_000);
  assert.deepEqual(after, { consecutiveFailures: 0, lastInSyncAt: 2_000_000 });
  // 从零开始时同样只记时刻，失败数仍是 0。
  // Starting from zero only stamps the time too, with the failure run still at zero.
  assert.deepEqual(applyOutcome({ consecutiveFailures: 0, lastInSyncAt: 0 }, { status: "pushed", pages: 2 }, 5_000_000), {
    consecutiveFailures: 0,
    lastInSyncAt: 5_000_000,
  });
});
test("applyOutcome：push_failed 与 render_failed 各加一，最后同步时刻不动", () => {
  const before: PushHealth = { consecutiveFailures: 1, lastInSyncAt: 1_000_000 };
  const pushFailed = applyOutcome(
    before,
    { status: "push_failed", reason: "http_error", message: "page 1: 400 400 Bad Request" },
    2_000_000,
  );
  assert.deepEqual(pushFailed, { consecutiveFailures: 2, lastInSyncAt: 1_000_000 });
  const renderFailed = applyOutcome(
    { consecutiveFailures: 0, lastInSyncAt: 0 },
    { status: "render_failed", message: "字体缺失 / missing font" },
    3_000_000,
  );
  assert.deepEqual(renderFailed, { consecutiveFailures: 1, lastInSyncAt: 0 });
});
test("applyOutcome：skipped 的 unreachable / not_canvas 各加一", () => {
  const at = 1_000_000;
  const first = applyOutcome({ consecutiveFailures: 0, lastInSyncAt: at }, { status: "skipped", reason: "unreachable" }, 2_000_000);
  assert.deepEqual(first, { consecutiveFailures: 1, lastInSyncAt: at });
  const second = applyOutcome(first, { status: "skipped", reason: "not_canvas" }, 3_000_000);
  assert.deepEqual(second, { consecutiveFailures: 2, lastInSyncAt: at });
});
test("applyOutcome：skipped 的 unchanged 归零并记下此刻", () => {
  // `unchanged` 之前已经探活成功（设备可读、在画布页），所以它与一次推送一样解除降级。
  // An `unchanged` tick already passed the probe (readable, on the canvas page), so it clears the run
  // just like a push does.
  const before: PushHealth = { consecutiveFailures: 6, lastInSyncAt: 1_000_000 };
  const after = applyOutcome(before, { status: "skipped", reason: "unchanged" }, 2_000_000);
  assert.deepEqual(after, { consecutiveFailures: 0, lastInSyncAt: 2_000_000 });
});
test("applyOutcome：skipped 的 too_soon 既不加也不归零（那一拍没接触设备）", () => {
  const before: PushHealth = { consecutiveFailures: 2, lastInSyncAt: 1_000_000 };
  assert.deepEqual(applyOutcome(before, { status: "skipped", reason: "too_soon" }, 2_000_000), before);
});
test("applyOutcome：失败 3 次后一拍 unchanged 就能解除降级", () => {
  const interval = 60_000;
  let health: PushHealth = { consecutiveFailures: 0, lastInSyncAt: 1_000_000 };
  for (let i = 0; i < 3; i += 1) {
    health = applyOutcome(health, { status: "skipped", reason: "unreachable" }, 1_100_000 + i);
  }
  assert.equal(health.consecutiveFailures, 3);
  assert.equal(isDegraded(health, 1_200_000, interval), true);
  // 设备恢复、内容没变：一拍 unchanged 就归零，降级自己消失。
  // The device comes back with unchanged content: one `unchanged` tick clears it and the degraded
  // state goes away on its own.
  health = applyOutcome(health, { status: "skipped", reason: "unchanged" }, 1_200_000);
  assert.deepEqual(health, { consecutiveFailures: 0, lastInSyncAt: 1_200_000 });
  assert.equal(isDegraded(health, 1_200_000, interval), false);
});
test("applyOutcome：不改入参", () => {
  const before: PushHealth = { consecutiveFailures: 1, lastInSyncAt: 1_000_000 };
  const snapshot = { ...before };
  applyOutcome(before, { status: "pushed", pages: 1 }, 9_000_000);
  applyOutcome(before, { status: "push_failed", reason: "http_error" }, 9_000_000);
  applyOutcome(before, { status: "skipped", reason: "unreachable" }, 9_000_000);
  applyOutcome(before, { status: "skipped", reason: "too_soon" }, 9_000_000);
  assert.deepEqual(before, snapshot);
});
test("createScheduler：跑完的一拍交给 onOutcome，间隔内那拍连回调都不进", async () => {
  const clock = { value: 3_000_000 };
  const config = testConfig({ intervalMs: 300_000, source: "clock" });
  config.clock.quote = FIXED_QUOTE;
  const { pushClock, calls } = clockPushWith();
  const seen: RunOutcome[] = [];
  const scheduler = createScheduler({
    config,
    // 每拍同一份内容：到点的第二拍走指纹门控，结局是 skipped:unchanged。
    // The same content every tick: the second due tick hits the fingerprint gate and ends unchanged.
    push: () => assert.fail("push 不该被调用 / push must not be called"),
    pushClock,
    probe: async () => PROBED_WITH_FRAMES,
    now: () => clock.value,
    onOutcome: (outcome) => seen.push(outcome),
  });
  assert.deepEqual(await scheduler.tick(), { status: "pushed", pages: 1 });
  // 间隔内再敲：调度器自己拦下，连 onOutcome 都不进——健康度因此不会被 `too_soon` 碰到。
  // Ringing inside the interval is stopped by the scheduler itself and never reaches onOutcome, so
  // `too_soon` cannot touch the health.
  assert.deepEqual(await scheduler.tick(), { status: "skipped", reason: "too_soon" });
  clock.value += 300_000;
  assert.deepEqual(await scheduler.tick(), { status: "skipped", reason: "unchanged" });
  assert.equal(calls.length, 1);
  assert.deepEqual(seen, [
    { status: "pushed", pages: 1 },
    { status: "skipped", reason: "unchanged" },
  ]);
});
test("isDegraded：连续失败到阈值算降级，差一个不算，阈值可换", () => {
  const now = 10_000_000;
  const at = now;
  assert.equal(isDegraded({ consecutiveFailures: 2, lastInSyncAt: at }, now, 60_000), false);
  assert.equal(isDegraded({ consecutiveFailures: 3, lastInSyncAt: at }, now, 60_000), true);
  assert.equal(isDegraded({ consecutiveFailures: 3, lastInSyncAt: at }, now, 60_000, 5), false);
  assert.equal(isDegraded({ consecutiveFailures: 5, lastInSyncAt: at }, now, 60_000, 5), true);
});
test("isDegraded：刚起来还没同步过，只看失败数", () => {
  const health: PushHealth = { consecutiveFailures: 0, lastInSyncAt: 0 };
  assert.equal(isDegraded(health, 10_000_000, 60_000), false);
  assert.equal(isDegraded({ consecutiveFailures: 2, lastInSyncAt: 0 }, 10_000_000, 60_000), false);
  assert.equal(isDegraded({ consecutiveFailures: 3, lastInSyncAt: 0 }, 10_000_000, 60_000), true);
});
test("isDegraded：久到五个间隔算降级，差 1 ms 不算；间隔不成立只看失败数", () => {
  const now = 10_000_000;
  const interval = 60_000;
  const stale = now - interval * 5;
  assert.equal(isDegraded({ consecutiveFailures: 0, lastInSyncAt: stale + 1 }, now, interval), false);
  assert.equal(isDegraded({ consecutiveFailures: 0, lastInSyncAt: stale }, now, interval), true);
  // staleFactor 可换：两个间隔就报。
  // staleFactor is settable: two intervals already report.
  assert.equal(isDegraded({ consecutiveFailures: 0, lastInSyncAt: now - interval * 2 }, now, interval, 3, 2), true);
  // 间隔 <= 0 时没有「太久」可谈。
  // With a non-positive interval there is no "too long".
  assert.equal(isDegraded({ consecutiveFailures: 0, lastInSyncAt: 1 }, now, 0), false);
  assert.equal(isDegraded({ consecutiveFailures: 2, lastInSyncAt: 1 }, now, -1), false);
});

/* ---- 横版时钟快照 / Landscape clock snapshot ---- */

// 固定时刻：东八区 2026-01-15 11:04:05，快照里的 utc 与农历由此而定。
// A fixed moment: 2026-01-15 11:04:05 in UTC+8, which fixes utc and the lunar line in the snapshot.
const CLOCK_NOW = Date.UTC(2026, 0, 15, 3, 4, 5);

const FAKE_WEATHER: ClockWeather = {
  temperature: 3,
  high: 7,
  low: -4,
  code: "晴",
  symbol: "clear",
  place: DEFAULT_CITY.name,
};

// 一次时钟快照推送的入参，测试用它数调用次数并核对 JSON 正文与限频选项。
// One clock push call's arguments; tests count calls through it and check the JSON body and options.
interface ClockCall {
  target: DeviceTarget;
  payload: string;
  opts?: { minIntervalMs?: number; now?: () => number };
}

// 假时钟推送：记下每次入参，结果由调用方给。
// Fake clock push: records every call, with the result supplied by the test.
function clockPushWith(result: () => Promise<PushResult> = async () => OK_ONE_PAGE): {
  pushClock: NonNullable<RunDeps["pushClock"]>;
  calls: ClockCall[];
} {
  const calls: ClockCall[] = [];
  const pushClock: NonNullable<RunDeps["pushClock"]> = (target, payload, opts) => {
    calls.push({ target, payload, opts });
    return result();
  };
  return { pushClock, calls };
}

// 解析一拍推送的 JSON 正文。
// Parses one tick's pushed JSON body.
function bodyOf(call: ClockCall): Record<string, unknown> {
  return JSON.parse(call.payload) as Record<string, unknown>;
}

// 时钟源的缺省 deps：push 不该被调用；测试按需覆盖 weather / tasks / probe / now。
// Default deps for a clock source: push may not be called; cases override weather / tasks / probe /
// now as needed.
function clockDeps(
  config: AppConfig,
  pushClock: NonNullable<RunDeps["pushClock"]>,
  overrides: Partial<RunDeps> = {},
): RunDeps {
  return {
    config,
    push: () => assert.fail("push 不该被调用 / push must not be called"),
    pushClock,
    now: () => CLOCK_NOW,
    ...overrides,
  };
}

test("source=clock：取一次天气、推一份 JSON 快照，字段顺序与内容齐全", async () => {
  const config = testConfig({ source: "clock" });
  const { pushClock, calls } = clockPushWith();
  const cities: WeatherCity[] = [];
  const outcome = await runOnce(
    clockDeps(config, pushClock, {
      weather: async (city) => {
        cities.push(city);
        return FAKE_WEATHER;
      },
    }),
  );
  assert.deepEqual(outcome, { status: "pushed", pages: 1 });
  assert.deepEqual(cities, [DEFAULT_CITY]);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.target, { host: config.device.host, port: config.device.port });
  // 选项：intervalMs 透传，now 注入同一个时钟。
  // Options: intervalMs is forwarded and now is the one injected clock.
  assert.equal(calls[0]!.opts?.minIntervalMs, config.push.intervalMs);
  assert.equal(calls[0]!.opts?.now?.(), CLOCK_NOW);

  const body = bodyOf(calls[0]!);
  // 字段顺序固定：v、utc、lunar、festival、font、weather、quote、tasks。
  // Field order is fixed: v, utc, lunar, festival, font, weather, quote, tasks.
  assert.deepEqual(Object.keys(body), ["v", "utc", "lunar", "festival", "font", "weather", "quote", "tasks"]);
  assert.equal(body.font, "");
  assert.equal(body.v, 1);
  assert.equal(body.utc, Math.floor(CLOCK_NOW / 1000));
  const almanac = almanacSegments(almanacFor(2026, 1, 15));
  assert.equal(body.lunar, almanac[0]?.text ?? "");
  assert.equal(body.festival, almanac.slice(1).map((segment) => segment.text).join(" · "));
  const weather = body.weather as Record<string, unknown>;
  assert.deepEqual(Object.keys(weather), ["symbol", "temp", "low", "high", "summary", "place"]);
  assert.deepEqual(weather, {
    symbol: FAKE_WEATHER.symbol,
    temp: FAKE_WEATHER.temperature,
    low: FAKE_WEATHER.low,
    high: FAKE_WEATHER.high,
    summary: FAKE_WEATHER.code,
    place: FAKE_WEATHER.place,
  });
  const quote = body.quote as Record<string, unknown>;
  assert.deepEqual(Object.keys(quote), ["text", "author"]);
  const expectedQuote = quoteOfDay(CLOCK_NOW, "Asia/Shanghai")!;
  assert.deepEqual(quote, { text: expectedQuote.text, author: expectedQuote.author ?? "" });
  const tasks = body.tasks as Record<string, unknown>;
  assert.deepEqual(Object.keys(tasks), ["total", "items"]);
  // 没有任务快照时今日待办为空。
  // Without a task snapshot nothing is due today.
  assert.equal(tasks.total, 0);
  assert.deepEqual(tasks.items, []);
});

test("source=clock：天气抛错 → weather 为 null，仍 pushed", async () => {
  const config = testConfig({ source: "clock" });
  const { pushClock, calls } = clockPushWith();
  const outcome = await runOnce(
    clockDeps(config, pushClock, {
      weather: async () => {
        throw new Error("EAI_AGAIN: 断网 / offline");
      },
    }),
  );
  assert.deepEqual(outcome, { status: "pushed", pages: 1 });
  assert.equal(calls.length, 1);
  assert.equal(bodyOf(calls[0]!).weather, null);
});

test("source=clock：没接 weather → weather 为 null，仍推送", async () => {
  const config = testConfig({ source: "clock" });
  const { pushClock, calls } = clockPushWith();
  const outcome = await runOnce(clockDeps(config, pushClock));
  assert.deepEqual(outcome, { status: "pushed", pages: 1 });
  assert.equal(calls.length, 1);
  assert.equal(bodyOf(calls[0]!).weather, null);
});

test("source=clock：clock.deviceFont 进快照，null 时写空串", async () => {
  const withFont = testConfig({ source: "clock" });
  withFont.clock.deviceFont = "NotoSansSC-VF";
  const first = clockPushWith();
  assert.deepEqual(
    await runOnce(clockDeps(withFont, first.pushClock, { weather: async () => FAKE_WEATHER })),
    { status: "pushed", pages: 1 },
  );
  assert.equal(bodyOf(first.calls[0]!).font, "NotoSansSC-VF");
  const second = clockPushWith();
  assert.deepEqual(
    await runOnce(clockDeps(testConfig({ source: "clock" }), second.pushClock, { weather: async () => FAKE_WEATHER })),
    { status: "pushed", pages: 1 },
  );
  assert.equal(bodyOf(second.calls[0]!).font, "");
});

test("source=clock：只改 clock.deviceFont → 指纹不同，门控再推", async () => {
  const withFont = testConfig({ source: "clock" });
  withFont.clock.deviceFont = "SourceHanSansSC";
  const gate = newPushGate();
  const first = clockPushWith();
  assert.deepEqual(
    await runOnce(clockDeps(withFont, first.pushClock, { weather: async () => FAKE_WEATHER }), gate),
    { status: "pushed", pages: 1 },
  );
  // 同字体、同内容：指纹不变，第二拍跳过。
  // Same font and same content: the fingerprint is unchanged, so the second tick is skipped.
  const repeat = clockPushWith();
  assert.deepEqual(
    await runOnce(clockDeps(withFont, repeat.pushClock, { weather: async () => FAKE_WEATHER }), gate),
    { status: "skipped", reason: "unchanged" },
  );
  assert.equal(repeat.calls.length, 0);
  // 只改 deviceFont，其余内容相同：font 在指纹里，必须再推一次。
  // Only deviceFont changes and everything else stays: font is in the fingerprint, so it must push again.
  const withoutFont = clockPushWith();
  assert.deepEqual(
    await runOnce(clockDeps(testConfig({ source: "clock" }), withoutFont.pushClock, { weather: async () => FAKE_WEATHER }), gate),
    { status: "pushed", pages: 1 },
  );
  assert.equal(withoutFont.calls.length, 1);
  assert.equal(bodyOf(withoutFont.calls[0]!).font, "");
});

test("source=clock：pushClock 未接线 → render_failed，push 不被调用", async () => {
  const config = testConfig({ source: "clock" });
  const outcome = await runOnce({
    config,
    push: () => assert.fail("push 不该被调用 / push must not be called"),
    now: () => CLOCK_NOW,
  });
  assert.equal(outcome.status, "render_failed");
  assert.match(outcome.status === "render_failed" ? outcome.message : "", /pushClock/);
});

test("source=clock：pushClock 成功统一记 1 页", async () => {
  const config = testConfig({ source: "clock" });
  const { pushClock } = clockPushWith(async () => ({ ok: true, pages: 3, elapsedMs: 2 }));
  const outcome = await runOnce(clockDeps(config, pushClock));
  assert.deepEqual(outcome, { status: "pushed", pages: 1 });
});

test("source=clock：pushClock 返回 bad_payload → push_failed，指纹不记账", async () => {
  const gate = newPushGate();
  const { pushClock, calls } = clockPushWith(async () => ({
    ok: false,
    reason: "bad_payload",
    status: 400,
    message: "bad json",
  }));
  const deps = clockDeps(testConfig({ source: "clock" }), pushClock, {
    weather: async () => FAKE_WEATHER,
    probe: async () => PROBED_WITH_FRAMES,
  });
  assert.deepEqual(await runOnce(deps, gate), {
    status: "push_failed",
    reason: "bad_payload",
    message: "bad json",
  });
  assert.equal(gate.pushedAt, 0);
  assert.equal(calls.length, 1);
  // 失败不记指纹：下一拍仍会推同一份内容。
  // A failure records no fingerprint: the next tick pushes the same content again.
  assert.deepEqual(await runOnce(deps, gate), {
    status: "push_failed",
    reason: "bad_payload",
    message: "bad json",
  });
  assert.equal(calls.length, 2);
});

/* ---- 指纹门控 / Fingerprint gate ---- */

// 假探活的缺省应答：在线、画布页、已经收到过帧与时钟快照。
// The default answer of the fake probe: online, on the Canvas page, frames and clock snapshots
// already received.
const PROBED_WITH_FRAMES: StateRead = {
  ok: true,
  page: "canvas",
  onUsb: false,
  chargeState: "",
  frames: 5,
  clockFrames: 3,
  orientation: null,
  width: 684,
  height: 1216,
};

// 一块可变的时钟 + 假天气 + 假探活：cases 用同一个 gate 连跑两拍。
// A mutable clock plus fake weather and probe: cases run two ticks against one gate.
function gateRig(probed: StateRead = PROBED_WITH_FRAMES) {
  const clock = { value: CLOCK_NOW };
  let probes = 0;
  const config = testConfig({ source: "clock" });
  const { pushClock, calls } = clockPushWith();
  const deps = clockDeps(config, pushClock, {
    now: () => clock.value,
    weather: async () => FAKE_WEATHER,
    probe: async () => {
      probes += 1;
      return probed;
    },
  });
  return { clock, config, deps, calls, probes: () => probes };
}

test("指纹门控：内容没变，第二拍不推且只探活一次", async () => {
  const gate: PushGate = newPushGate();
  const rig = gateRig();

  assert.deepEqual(await runOnce(rig.deps, gate), { status: "pushed", pages: 1 });
  rig.clock.value += 60_000;
  assert.deepEqual(await runOnce(rig.deps, gate), { status: "skipped", reason: "unchanged" });
  assert.equal(rig.calls.length, 1);
  assert.equal(rig.probes(), 1);
});

test("立即推送 force：内容指纹未变仍推送，且不走探活跳过分支", async () => {
  const gate: PushGate = newPushGate();
  const rig = gateRig();
  rig.config.clock.quote = FIXED_QUOTE;

  assert.deepEqual(await runOnce(rig.deps, gate), { status: "pushed", pages: 1 });
  assert.deepEqual(await runOnce(rig.deps, gate), { status: "skipped", reason: "unchanged" });
  assert.equal(rig.calls.length, 1);
  assert.equal(rig.probes(), 1);

  assert.deepEqual(await runOnce(rig.deps, gate, { force: true }), { status: "pushed", pages: 1 });
  assert.equal(rig.calls.length, 2);
  assert.equal(rig.probes(), 1);
});

test("立即推送 force：push 的 minIntervalMs 改为 0", async () => {
  const config = testConfig({ intervalMs: 600000, persist: true, source: "image", image: "sunset.png" });
  const { push, calls } = pushWith(async () => OK_ONE_PAGE);
  const outcome = await runOnce(
    { config, push, loadImage: async () => whitePng(), listImages: async () => ["sunset.png"], now: () => CLOCK_NOW },
    newPushGate(),
    { force: true },
  );
  assert.deepEqual(outcome, { status: "pushed", pages: 1 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.opts?.minIntervalMs, 0);
});

test("source=clock：force 时 pushClock 收到 minIntervalMs 0 与当前 utc", async () => {
  const gate = newPushGate();
  const rig = gateRig();

  assert.deepEqual(await runOnce(rig.deps, gate), { status: "pushed", pages: 1 });
  assert.equal(bodyOf(rig.calls[0]!).utc, Math.floor(CLOCK_NOW / 1000));

  rig.clock.value += 60_000;
  assert.deepEqual(await runOnce(rig.deps, gate, { force: true }), { status: "pushed", pages: 1 });
  assert.equal(rig.calls.length, 2);
  assert.equal(rig.calls[1]!.opts?.minIntervalMs, 0);
  assert.equal(bodyOf(rig.calls[1]!).utc, Math.floor((CLOCK_NOW + 60_000) / 1000));
});

test("指纹门控：内容一变就推", async () => {
  const gate = newPushGate();
  const rig = gateRig();

  assert.deepEqual(await runOnce(rig.deps, gate), { status: "pushed", pages: 1 });
  rig.clock.value += 60_000;
  rig.config.clock.quote = { text: "慢慢来，比较快", author: "手写" };
  assert.deepEqual(await runOnce(rig.deps, gate), { status: "pushed", pages: 1 });
  assert.equal(rig.calls.length, 2);
});

test("指纹门控：两拍 utc 不同但内容相同 → 指纹不变，仍跳过", async () => {
  const gate = newPushGate();
  const rig = gateRig();
  rig.config.clock.quote = FIXED_QUOTE;

  assert.deepEqual(await runOnce(rig.deps, gate), { status: "pushed", pages: 1 });
  const firstFingerprint = gate.fingerprint;

  // 同一秒再跑一拍：快照逐字相同，指纹相同。
  // The same second again: the snapshot is identical to the character, so is the fingerprint.
  assert.deepEqual(await runOnce(rig.deps, gate), { status: "skipped", reason: "unchanged" });

  // 60 s 后：正文只有 utc 秒变了，指纹不动 → 仍跳过。
  // 60 s later only the body's utc second moved: the fingerprint holds, so the tick skips.
  rig.clock.value += 60_000;
  assert.deepEqual(await runOnce(rig.deps, gate), { status: "skipped", reason: "unchanged" });
  assert.equal(rig.calls.length, 1);
  assert.equal(gate.fingerprint, firstFingerprint);
  assert.equal(bodyOf(rig.calls[0]!).utc, Math.floor(CLOCK_NOW / 1000));
});

test("指纹门控：内容不变也是 6 h 兜底推一次", async () => {
  const gate = newPushGate();
  const rig = gateRig();

  assert.deepEqual(await runOnce(rig.deps, gate), { status: "pushed", pages: 1 });
  rig.clock.value = CLOCK_NOW + 6 * 60 * 60 * 1000 + 60_000;
  assert.deepEqual(await runOnce(rig.deps, gate), { status: "pushed", pages: 1 });
  assert.equal(rig.calls.length, 2);
  assert.equal(rig.probes(), 0);
});

test("指纹门控：设备重启（frames 与 clockFrames 都为 0）时内容不变也补推", async () => {
  const gate = newPushGate();
  const rig = gateRig({ ...PROBED_WITH_FRAMES, frames: 0, clockFrames: 0 });

  assert.deepEqual(await runOnce(rig.deps, gate), { status: "pushed", pages: 1 });
  rig.clock.value += 60_000;
  assert.deepEqual(await runOnce(rig.deps, gate), { status: "pushed", pages: 1 });
  assert.equal(rig.calls.length, 2);
  assert.equal(rig.probes(), 1);
});

test("指纹门控：frames 或 clockFrames 有一个非 0 → unchanged 跳过", async () => {
  for (const [frames, clockFrames] of [
    [5, 0],
    [0, 2],
  ] as const) {
    const gate = newPushGate();
    const rig = gateRig({ ...PROBED_WITH_FRAMES, frames, clockFrames });

    assert.deepEqual(await runOnce(rig.deps, gate), { status: "pushed", pages: 1 });
    rig.clock.value += 60_000;
    assert.deepEqual(await runOnce(rig.deps, gate), { status: "skipped", reason: "unchanged" });
    assert.equal(rig.calls.length, 1);
    assert.equal(rig.probes(), 1);
  }
});

test("指纹门控：探活不可达 → skipped:unreachable，不推", async () => {
  const gate = newPushGate();
  const rig = gateRig({ ok: false, reason: "unreachable" });

  assert.deepEqual(await runOnce(rig.deps, gate), { status: "pushed", pages: 1 });
  rig.clock.value += 60_000;
  assert.deepEqual(await runOnce(rig.deps, gate), { status: "skipped", reason: "unreachable" });
  assert.equal(rig.calls.length, 1);
  assert.equal(rig.probes(), 1);
});

test("指纹门控：没接 probe 就按「不变不推」，不崩", async () => {
  const gate = newPushGate();
  const rig = gateRig();
  const { probe: _probe, ...withoutProbe } = rig.deps;

  assert.deepEqual(await runOnce(withoutProbe, gate), { status: "pushed", pages: 1 });
  rig.clock.value += 60_000;
  assert.deepEqual(await runOnce(withoutProbe, gate), { status: "skipped", reason: "unchanged" });
  assert.equal(rig.calls.length, 1);
});

test("指纹门控：推失败不记账，下一拍再推同一份内容", async () => {
  const gate = newPushGate();
  const clock = { value: CLOCK_NOW };
  let attempt = 0;
  const results: PushResult[] = [
    { ok: false, reason: "unreachable" },
    { ok: true, pages: 1, elapsedMs: 3 },
  ];
  const { pushClock, calls } = clockPushWith(async () => results[attempt++]!);
  const deps = clockDeps(testConfig({ source: "clock" }), pushClock, {
    now: () => clock.value,
    weather: async () => FAKE_WEATHER,
    probe: async () => PROBED_WITH_FRAMES,
  });

  assert.deepEqual(await runOnce(deps, gate), { status: "skipped", reason: "unreachable" });
  clock.value += 60_000;
  assert.deepEqual(await runOnce(deps, gate), { status: "pushed", pages: 1 });
  assert.equal(calls.length, 2);
});

/* ---- 农历行 / The almanac line ---- */

// 一天。/ One day.
const DAY_MS = 24 * 60 * 60 * 1000;

// 跨日两拍用的固定名言：名言按天换，锁住它才能保证「其余不变」。
// The fixed quote for the two-tick day-boundary case: quotes change per day, so pin it to keep
// everything but the date equal.
const FIXED_QUOTE = { text: "慢慢来，比较快", author: "手写" };

test("农历行：跨日快照内容变了，第二拍照推", async () => {
  const gate = newPushGate();
  const rig = gateRig();
  rig.config.clock.quote = FIXED_QUOTE;

  assert.deepEqual(await runOnce(rig.deps, gate), { status: "pushed", pages: 1 });
  const firstFingerprint = gate.fingerprint;
  rig.clock.value += DAY_MS;
  assert.deepEqual(await runOnce(rig.deps, gate), { status: "pushed", pages: 1 });
  assert.equal(rig.calls.length, 2);

  // 证明变化来自农历那一行：正文里的 lunar 与指纹都变了，不是 6 h 兜底在顶。
  // Prove the change comes from the lunar line: both the body's lunar and the fingerprint move, so
  // it is not the six-hour backstop pushing.
  const before = bodyOf(rig.calls[0]!);
  const after = bodyOf(rig.calls[1]!);
  assert.notEqual(after.lunar, before.lunar);
  assert.notEqual(gate.fingerprint, firstFingerprint);
});

test("农历行：同一天 60 s 后内容不变，不推", async () => {
  const gate = newPushGate();
  const rig = gateRig();
  rig.config.clock.quote = FIXED_QUOTE;

  assert.deepEqual(await runOnce(rig.deps, gate), { status: "pushed", pages: 1 });
  rig.clock.value += 60_000;
  assert.deepEqual(await runOnce(rig.deps, gate), { status: "skipped", reason: "unchanged" });
  assert.equal(rig.calls.length, 1);
  assert.equal(rig.probes(), 1);
});

test("农历行：超出 1900–2100 时 lunar 与 festival 都是空串", async () => {
  // 2101 年找一个农历、节日、节气、倒数都不命中的日子：段为空，两个字段都是空串。
  // A 2101 day that hits no lunar date, festival, term or countdown: the segments stay empty and
  // both fields are empty strings.
  let probe: { year: number; month: number; day: number } | null = null;
  for (let month = 1; month <= 12 && probe === null; month += 1) {
    for (let day = 1; day <= 28 && probe === null; day += 1) {
      if (almanacSegments(almanacFor(2101, month, day)).length === 0) probe = { year: 2101, month, day };
    }
  }
  assert.ok(probe !== null, "2101 年应存在一个没有农历文案的日子 / 2101 should have a day with no line");

  const config = testConfig({ source: "clock" });
  config.clock.quote = FIXED_QUOTE;
  const now = Date.UTC(probe!.year, probe!.month - 1, probe!.day, 3, 4, 5);
  const { pushClock, calls } = clockPushWith();
  const outcome = await runOnce(
    clockDeps(config, pushClock, {
      now: () => now,
      weather: async () => FAKE_WEATHER,
    }),
  );
  assert.deepEqual(outcome, { status: "pushed", pages: 1 });
  const body = bodyOf(calls[0]!);
  assert.equal(body.lunar, "");
  assert.equal(body.festival, "");
});

/* ---- 任务快照 / The task snapshot ---- */

// 快照里的两条：一条到期今天（字串只有日期，按本地 0 点算作带时刻），一条到期昨天；
// 只有到期今天那条落在 taskPlan 的窗口里，昨天那条跨天逾期已经不显示。
// The snapshot's two rows: one due today (a date-only string, so its deadline is local midnight)
// and one due yesterday; only today's falls inside taskPlan's window, yesterday's expired.
const SNAPSHOT_ITEMS: TaskSnapshot["items"] = [
  { text: "交报告", due: "2026-01-15", allDay: false, done: false },
  { text: "还书", due: "2026-01-14", allDay: false, done: false },
];

// 一份快照：条目固定，采集时刻由用例给。
// One snapshot: fixed rows, with the collection moment supplied by the case.
function snapshotAt(collectedAt: number): TaskSnapshot {
  return {
    collectedAt,
    listName: "提醒事项",
    items: SNAPSHOT_ITEMS.map((item) => ({ ...item })),
  };
}

// 快照条目该被筛出来的那份计划：直接把同一批条目交给 taskPlan，与调度器同一条规则。
// The plan the snapshot rows should yield: the same rows go to taskPlan, the same rule the
// scheduler uses.
function snapshotPlan(): ReturnType<typeof taskPlan> {
  return taskPlan(SNAPSHOT_ITEMS, CLOCK_NOW, "Asia/Shanghai");
}

test("任务快照：有快照时快照条目进 tasks", async () => {
  const config = testConfig({ source: "clock" });
  config.clock.quote = FIXED_QUOTE;

  const { pushClock, calls } = clockPushWith();
  const outcome = await runOnce(
    clockDeps(config, pushClock, {
      weather: async () => FAKE_WEATHER,
      tasks: async () => snapshotAt(CLOCK_NOW),
    }),
  );
  assert.deepEqual(outcome, { status: "pushed", pages: 1 });
  assert.equal(calls.length, 1);

  const plan = snapshotPlan();
  assert.equal(plan.heading, "今日 · 1 项");
  assert.deepEqual(
    plan.shown.map((row) => row.text),
    ["交报告"],
  );
  const tasks = bodyOf(calls[0]!).tasks as { total: number; items: unknown[] };
  assert.equal(tasks.total, plan.shown.length + plan.remaining);
  assert.deepEqual(
    tasks.items,
    plan.shown.slice(0, 12).map((task) => ({
      text: task.text,
      due: task.due,
      done: task.done,
      ...(task.state === undefined ? {} : { state: task.state }),
    })),
  );
});

test("任务快照：collectedAt 过期只影响画板标题，快照 tasks 不变", async () => {
  const plan = snapshotPlan();
  const bodies: string[] = [];
  for (const age of [10 * 60 * 1000, STALE_MS + 1]) {
    const { pushClock, calls } = clockPushWith();
    const outcome = await runOnce(
      clockDeps(testConfig({ source: "clock" }), pushClock, {
        weather: async () => FAKE_WEATHER,
        tasks: async () => snapshotAt(CLOCK_NOW - age),
      }),
    );
    assert.deepEqual(outcome, { status: "pushed", pages: 1 });
    const tasks = bodyOf(calls[0]!).tasks as { total: number; items: unknown[] };
    assert.equal(tasks.total, plan.shown.length + plan.remaining);
    bodies.push(JSON.stringify(tasks));
  }
  assert.equal(bodies[0], bodies[1]);
});

test("任务快照：tasks 抛错、返回 null 或未注入时今日待办为空", async () => {
  const config = testConfig({ source: "clock" });
  config.clock.quote = FIXED_QUOTE;

  const injected: Array<RunDeps["tasks"]> = [
    async () => {
      throw new Error("EACCES: 读不了 / unreadable");
    },
    async () => null,
    undefined,
  ];
  for (const tasks of injected) {
    const { pushClock, calls } = clockPushWith();
    const outcome = await runOnce(
      clockDeps(config, pushClock, { weather: async () => FAKE_WEATHER, tasks }),
    );
    assert.deepEqual(outcome, { status: "pushed", pages: 1 });
    const payloadTasks = bodyOf(calls[0]!).tasks as { total: number; items: unknown[] };
    assert.equal(payloadTasks.total, 0);
    assert.deepEqual(payloadTasks.items, []);
  }
});

test("任务快照：超过 12 条时 items 截到 12 条，total 仍记全部", async () => {
  const items: TaskSnapshot["items"] = Array.from({ length: 14 }, (_, index) => ({
    text: `任务 ${index + 1}`,
    due: "2026-01-15",
    allDay: true,
    done: false,
  }));
  const config = testConfig({ source: "clock" });
  config.clock.quote = FIXED_QUOTE;
  const { pushClock, calls } = clockPushWith();
  const outcome = await runOnce(
    clockDeps(config, pushClock, {
      weather: async () => FAKE_WEATHER,
      tasks: async () => ({ collectedAt: CLOCK_NOW, listName: "提醒事项", items }),
    }),
  );
  assert.deepEqual(outcome, { status: "pushed", pages: 1 });
  const tasks = bodyOf(calls[0]!).tasks as { total: number; items: unknown[] };
  assert.equal(tasks.total, 14);
  assert.equal(tasks.items.length, 12);
});

test("任务快照：soon/overdue 带 state 进 tasks，普通行不带 state 键", () => {
  const base = { weather: null, quote: null, almanac: [], now: CLOCK_NOW, font: null };
  const soonPlan: ClockTaskPlan = {
    heading: "今日 · 3 项",
    shown: [
      { text: "吃药", done: false, due: "19:00", state: "soon" },
      { text: "交报告", done: false, due: "09:00", state: "overdue" },
      { text: "买牛奶", done: false, due: "今天" },
    ],
    remaining: 0,
  };
  const soon = buildClockSnapshot({ ...base, plan: soonPlan });
  assert.deepEqual(
    (soon.payload.tasks as { items: unknown[] }).items,
    [
      { text: "吃药", due: "19:00", done: false, state: "soon" },
      { text: "交报告", due: "09:00", done: false, state: "overdue" },
      { text: "买牛奶", due: "今天", done: false },
    ],
  );
  const normal = (soon.payload.tasks as { items: Array<Record<string, unknown>> }).items[2]!;
  assert.equal("state" in normal, false);
});

test("任务快照：state 从 soon 变 overdue 时 contentJson 不同", () => {
  const base = { weather: null, quote: null, almanac: [], now: CLOCK_NOW, font: null };
  const soonPlan: ClockTaskPlan = {
    heading: "今日 · 3 项",
    shown: [
      { text: "吃药", done: false, due: "19:00", state: "soon" },
      { text: "交报告", done: false, due: "09:00", state: "overdue" },
      { text: "买牛奶", done: false, due: "今天" },
    ],
    remaining: 0,
  };
  const soon = buildClockSnapshot({ ...base, plan: soonPlan });
  const overduePlan: ClockTaskPlan = {
    ...soonPlan,
    shown: soonPlan.shown.map((task) =>
      task.text === "吃药" ? { ...task, state: "overdue" as const } : task,
    ),
  };
  const overdue = buildClockSnapshot({ ...base, plan: overduePlan });
  assert.notEqual(overdue.contentJson, soon.contentJson);
});
