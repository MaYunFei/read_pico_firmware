/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：配置读写的宿主测试：缺省值、往返相等与临时文件清理、区间与字段校验、文件不存在，
 * 以及 `push.source` / `push.image` 与 `clock` 段的缺省与校验。只碰临时目录，不联网、不读真机。
 *
 * English: Host tests for config reading and writing: the defaults, a roundtrip with no temp
 * file left behind, the interval and field validation, a missing file, and the defaults and
 * validation of `push.source` / `push.image` and of the `clock` section. Temp directories only;
 * nothing touches the network or the device.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AppConfig } from "../src/app/config.js";
import { ConfigError, defaultConfig, loadConfig, parseConfig, saveConfig } from "../src/app/config.js";
import { DEFAULT_CITY } from "../src/weather.js";

// 一份把可选字段全填上的配置：clock 段的城市、名言与字体都要参与往返。
// A config with every optional field filled in: the clock city, quote and font all roundtrip.
function fullConfig(): AppConfig {
  return {
    device: { host: "192.168.1.20", port: 8080 },
    push: {
      intervalMs: 600000,
      persist: true,
      source: "image",
      image: "sunset.png",
      slideshowSeconds: 120,
      order: "shuffle",
      photoFit: "contain",
      rotatePortrait: true,
    },
    clock: {
      city: { name: "上海", latitude: 31.23, longitude: 121.47 },
      quote: { text: "学而时习之。", author: "孔子" },
      deviceFont: "SourceHanSansSC",
    },
  };
}

// 每个用例一个临时目录，用完整路径区分「配置不存在」与「目录不存在」。
// One temp dir per case, with the full path separating "config missing" from "dir missing".
async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "readpico-config-"));
}

// 一份时钟段齐全的原始配置：clock 用例在它上面只换要测的那一个字段。
// A raw config with a whole clock section; the clock cases swap just the field under test.
function rawWithClock(clock: unknown): unknown {
  return {
    device: { host: "127.0.0.1", port: 80 },
    push: { intervalMs: 300000, persist: false, source: "clock" },
    clock,
  };
}
test("缺省配置：intervalMs 300000、port 80、persist false", () => {
  const config = defaultConfig();
  assert.equal(config.push.intervalMs, 300000);
  assert.equal(config.device.port, 80);
  assert.equal(config.push.persist, false);
  assert.equal(config.device.host, "127.0.0.1");
  assert.equal(config.push.source, "clock");
  assert.equal(config.push.image, null);
  assert.equal(config.push.slideshowSeconds, 300);
  assert.equal(config.push.order, "sequential");
  assert.equal(config.push.photoFit, "cover");
  assert.equal(config.push.rotatePortrait, false);
});

test("缺省配置带 clock：保定·徐水与按日轮换的名言", () => {
  const config = defaultConfig();
  assert.deepEqual(config.clock.city, DEFAULT_CITY);
  assert.equal(config.clock.quote, null);
});
test("push.source 可以是 clock，但 clocks 报 push.source", () => {
  const ok = parseConfig({
    device: { host: "127.0.0.1", port: 80 },
    push: { intervalMs: 300000, persist: false, source: "clock" },
  });
  assert.equal(ok.push.source, "clock");
  assert.deepEqual(ok.clock.city, DEFAULT_CITY);
  const raw = {
    device: { host: "127.0.0.1", port: 80 },
    push: { intervalMs: 300000, persist: false, source: "clocks" },
  };
  assert.throws(
    () => parseConfig(raw),
    (error: unknown) => error instanceof ConfigError && error.code === "push.source",
  );
});
test("clock.city 纬度越界 / 经度越界 / 名字为空 / 不是数字 → ConfigError clock.city", () => {
  const bad = [
    { name: "徐水", latitude: 91, longitude: 115.66 },
    { name: "徐水", latitude: 39.02, longitude: 181 },
    { name: "  ", latitude: 39.02, longitude: 115.66 },
    { name: "徐水", latitude: Number.NaN, longitude: 115.66 },
    { name: "徐水", latitude: 39.02, longitude: Number.POSITIVE_INFINITY },
  ];
  for (const city of bad) {
    assert.throws(
      () => parseConfig(rawWithClock({ city })),
      (error: unknown) => error instanceof ConfigError && error.code === "clock.city",
      `city ${JSON.stringify(city)} should be rejected`,
    );
  }
});
test("clock.quote.text 空 / author 非字符串 → ConfigError clock.quote", () => {
  for (const quote of [{ text: "   " }, { text: "学而时习之。", author: 1 }]) {
    assert.throws(
      () => parseConfig(rawWithClock({ quote })),
      (error: unknown) => error instanceof ConfigError && error.code === "clock.quote",
      `quote ${JSON.stringify(quote)} should be rejected`,
    );
  }
});
test("clock 段写回后不丢：城市三字段与固定名言原样往返", async () => {
  const dir = await tempDir();
  try {
    const path = join(dir, "config.json");
    const config = parseConfig(rawWithClock({ city: { name: "上海", latitude: 31.23, longitude: 121.47 } }));
    config.clock.quote = { text: "温故而知新。", author: undefined };
    await saveConfig(path, config);
    assert.deepEqual((await loadConfig(path)).clock, {
      city: { name: "上海", latitude: 31.23, longitude: 121.47 },
      quote: { text: "温故而知新。" },
      deviceFont: null,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("clock.deviceFont 缺省为 null，且写回时不出现在文件里", async () => {
  const dir = await tempDir();
  try {
    const path = join(dir, "config.json");
    const config = parseConfig(rawWithClock({}));
    assert.equal(config.clock.deviceFont, null);
    await saveConfig(path, config);
    const saved = JSON.parse(await readFile(path, "utf8")) as { clock: Record<string, unknown> };
    assert.equal(
      "deviceFont" in saved.clock,
      false,
      `缺省的 deviceFont 不该写回 / a default deviceFont must not be written: ${JSON.stringify(saved.clock)}`,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("clock.deviceFont 往返：两端空白被 trim，读回与写前相等", async () => {
  const dir = await tempDir();
  try {
    const path = join(dir, "config.json");
    const config = parseConfig(rawWithClock({ deviceFont: "  SourceHanSansSC  " }));
    assert.equal(config.clock.deviceFont, "SourceHanSansSC");
    await saveConfig(path, config);
    assert.deepEqual((await loadConfig(path)).clock, {
      city: DEFAULT_CITY,
      quote: null,
      deviceFont: "SourceHanSansSC",
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("clock.deviceFont 空串 / 纯空格 / 含逗号 / 32 字符 / 非字符串 → ConfigError clock.deviceFont", () => {
  const bad: unknown[] = ["", "   ", "Song,ti", "a".repeat(32), 1, {}];
  for (const deviceFont of bad) {
    assert.throws(
      () => parseConfig(rawWithClock({ deviceFont })),
      (error: unknown) => error instanceof ConfigError && error.code === "clock.deviceFont",
      `deviceFont ${JSON.stringify(deviceFont)} should be rejected`,
    );
  }
});
test("saveConfig → loadConfig 往返相等，且父目录被创建、没有 .tmp 残留", async () => {
  const dir = await tempDir();
  try {
    // 指向尚未存在的子目录，顺带验证 mkdir -p。
    // Points into a subdirectory that does not exist yet, which also covers mkdir -p.
    const path = join(dir, "nested", "config.json");
    const config = fullConfig();
    await saveConfig(path, config);
    assert.deepEqual(await loadConfig(path), config);
    assert.deepEqual(await readdir(join(dir, "nested")), ["config.json"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("intervalMs 59999 → ConfigError，code push.intervalMs", () => {
  const raw = {
    device: { host: "127.0.0.1", port: 80 },
    push: { intervalMs: 59999, persist: false },
  };
  assert.throws(
    () => parseConfig(raw),
    (error: unknown) => error instanceof ConfigError && error.code === "push.intervalMs",
  );
});

test("文件不存在 → 得到缺省配置，不抛", async () => {
  const dir = await tempDir();
  try {
    assert.deepEqual(await loadConfig(join(dir, "config.json")), defaultConfig());
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("device.host 空串 → ConfigError，code device.host", () => {
  const raw = { device: { host: "  ", port: 80 } };
  assert.throws(
    () => parseConfig(raw),
    (error: unknown) => error instanceof ConfigError && error.code === "device.host",
  );
});

test("device.port 0 或 70000 → ConfigError，code device.port", () => {
  for (const port of [0, 70000, 1.5]) {
    const raw = { device: { host: "127.0.0.1", port } };
    assert.throws(
      () => parseConfig(raw),
      (error: unknown) => error instanceof ConfigError && error.code === "device.port",
      `port ${port} should be rejected`,
    );
  }
});

test("旧配置顶层多出 dashboard 键 → 被忽略，缺省的 push 段补齐", () => {
  const config = parseConfig({
    device: { host: "127.0.0.1" },
    dashboard: { title: "旧板", blocks: [{ type: "text", heading: "x", body: "y" }] },
  });
  assert.equal(config.device.port, 80);
  assert.equal(config.push.intervalMs, 300000);
  assert.equal(config.push.persist, false);
  assert.equal(config.push.source, "clock");
  assert.equal("dashboard" in config, false);
});

test("旧配置没有 source / image → clock / null", () => {
  const config = parseConfig({
    device: { host: "127.0.0.1", port: 80 },
    push: { intervalMs: 300000, persist: false },
  });
  assert.equal(config.push.source, "clock");
  assert.equal(config.push.image, null);
  assert.equal(config.push.slideshowSeconds, 300);
  assert.equal(config.push.order, "sequential");
  assert.equal(config.push.photoFit, "cover");
  assert.equal(config.push.rotatePortrait, false);
});

test("无 push 段或旧 push 缺新字段 → slideshowSeconds 300、order sequential", () => {
  const noPush = parseConfig({ device: { host: "127.0.0.1", port: 80 } });
  assert.equal(noPush.push.slideshowSeconds, 300);
  assert.equal(noPush.push.order, "sequential");
  assert.equal(noPush.push.photoFit, "cover");
  assert.equal(noPush.push.rotatePortrait, false);
  const oldPush = parseConfig({
    device: { host: "127.0.0.1", port: 80 },
    push: { intervalMs: 300000, persist: false, source: "clock" },
  });
  assert.equal(oldPush.push.slideshowSeconds, 300);
  assert.equal(oldPush.push.order, "sequential");
  assert.equal(oldPush.push.photoFit, "cover");
  assert.equal(oldPush.push.rotatePortrait, false);
});

test("photoFit / rotatePortrait 合法值通过并存盘读回", async () => {
  for (const photoFit of ["cover", "contain"] as const) {
    for (const rotatePortrait of [true, false]) {
      const config = parseConfig({
        device: { host: "127.0.0.1", port: 80 },
        push: { intervalMs: 300000, persist: false, photoFit, rotatePortrait },
      });
      assert.equal(config.push.photoFit, photoFit);
      assert.equal(config.push.rotatePortrait, rotatePortrait);
      const dir = await tempDir();
      try {
        const path = join(dir, "config.json");
        await saveConfig(path, config);
        const back = await loadConfig(path);
        assert.equal(back.push.photoFit, photoFit);
        assert.equal(back.push.rotatePortrait, rotatePortrait);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  }
});

test("photoFit 非法值 → ConfigError push.photoFit", () => {
  for (const photoFit of ["fill", "", null, 1]) {
    const raw = {
      device: { host: "127.0.0.1", port: 80 },
      push: { intervalMs: 300000, persist: false, photoFit },
    };
    assert.throws(
      () => parseConfig(raw),
      (error: unknown) => error instanceof ConfigError && error.code === "push.photoFit",
      `photoFit ${String(photoFit)} should be rejected`,
    );
  }
});

test("rotatePortrait 非法值 → ConfigError push.rotatePortrait", () => {
  for (const rotatePortrait of ["true", 1, null]) {
    const raw = {
      device: { host: "127.0.0.1", port: 80 },
      push: { intervalMs: 300000, persist: false, rotatePortrait },
    };
    assert.throws(
      () => parseConfig(raw),
      (error: unknown) => error instanceof ConfigError && error.code === "push.rotatePortrait",
      `rotatePortrait ${String(rotatePortrait)} should be rejected`,
    );
  }
});

test("slideshowSeconds 合法值 0 / 60 / 300 / 86400 与 order shuffle 通过并往返保持", async () => {
  for (const slideshowSeconds of [0, 60, 300, 86400]) {
    const config = parseConfig({
      device: { host: "127.0.0.1", port: 80 },
      push: { intervalMs: 300000, persist: false, slideshowSeconds, order: "shuffle" },
    });
    assert.equal(config.push.slideshowSeconds, slideshowSeconds);
    assert.equal(config.push.order, "shuffle");
    const dir = await tempDir();
    try {
      const path = join(dir, "config.json");
      await saveConfig(path, config);
      const back = await loadConfig(path);
      assert.equal(back.push.slideshowSeconds, slideshowSeconds);
      assert.equal(back.push.order, "shuffle");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test("slideshowSeconds 非法值 → ConfigError push.slideshowSeconds", () => {
  for (const slideshowSeconds of [-1, 1, 59, 86401, 1.5, "300"]) {
    const raw = {
      device: { host: "127.0.0.1", port: 80 },
      push: { intervalMs: 300000, persist: false, slideshowSeconds },
    };
    assert.throws(
      () => parseConfig(raw),
      (error: unknown) => error instanceof ConfigError && error.code === "push.slideshowSeconds",
      `slideshowSeconds ${String(slideshowSeconds)} should be rejected`,
    );
  }
});

test("order 非法值 → ConfigError push.order", () => {
  for (const order of ["random", "", null, 1]) {
    const raw = {
      device: { host: "127.0.0.1", port: 80 },
      push: { intervalMs: 300000, persist: false, order },
    };
    assert.throws(
      () => parseConfig(raw),
      (error: unknown) => error instanceof ConfigError && error.code === "push.order",
      `order ${String(order)} should be rejected`,
    );
  }
});

test("旧值 source=dashboard 迁移成 clock", () => {
  const config = parseConfig({
    device: { host: "127.0.0.1", port: 80 },
    push: { intervalMs: 300000, persist: false, source: "dashboard" },
  });
  assert.equal(config.push.source, "clock");
});

test("push.source 不是 clock / image → ConfigError push.source", () => {
  for (const source of ["video", "", null, 1]) {
    const raw = {
      device: { host: "127.0.0.1", port: 80 },
      push: { intervalMs: 300000, persist: false, source },
    };
    assert.throws(
      () => parseConfig(raw),
      (error: unknown) => error instanceof ConfigError && error.code === "push.source",
      `source ${String(source)} should be rejected`,
    );
  }
});

test("source=image 且 image 缺失 / null / 空串 → 通过，原值保留", () => {
  const cases: { input: string | undefined | null; expected: string | null }[] = [
    { input: undefined, expected: null },
    { input: null, expected: null },
    { input: "", expected: "" },
    { input: "   ", expected: "   " },
  ];
  for (const { input, expected } of cases) {
    const raw = {
      device: { host: "127.0.0.1", port: 80 },
      push: { intervalMs: 300000, persist: false, source: "image", image: input },
    };
    const config = parseConfig(raw);
    assert.equal(config.push.source, "image");
    assert.equal(config.push.image, expected);
  }
});

test("image 不是 string / null → ConfigError push.image", () => {
  for (const image of [1, true, {}, []]) {
    const raw = {
      device: { host: "127.0.0.1", port: 80 },
      push: { intervalMs: 300000, persist: false, source: "clock", image },
    };
    assert.throws(
      () => parseConfig(raw),
      (error: unknown) => error instanceof ConfigError && error.code === "push.image",
      `image ${String(image)} should be rejected`,
    );
  }
});
