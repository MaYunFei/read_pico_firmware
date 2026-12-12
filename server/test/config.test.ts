/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：配置读写的宿主测试：缺省值、往返相等与临时文件清理、区间与字段校验、文件不存在，
 * 以及 `push.source` / `push.image` 的缺省与校验。只碰临时目录，不联网、不读真机。
 *
 * English: Host tests for config reading and writing: the defaults, a roundtrip with no temp
 * file left behind, the interval and field validation, a missing file, and the defaults and
 * validation of `push.source` / `push.image`. Temp directories only; nothing touches the network
 * or the device.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AppConfig } from "../src/app/config.js";
import { ConfigError, defaultConfig, loadConfig, parseConfig, saveConfig } from "../src/app/config.js";
import type { DashboardDocument } from "../src/render/document.js";

// 一份把可选字段全填上的配置：往返测试要覆盖 font_size / device_clock 这些换名的键。
// A config with every optional field filled in: the roundtrip covers the renamed keys such as
// font_size and device_clock.
function fullConfig(): AppConfig {
  const dashboard: DashboardDocument = {
    title: "小纸 Pico",
    subtitle: "今日",
    updated: "09:30",
    footer: "mindreset",
    fontSize: "large",
    blocks: [
      { type: "text", heading: "备注", body: "今天只看两章。" },
      {
        type: "list",
        heading: "待办",
        items: [
          { text: "回邮件", done: true, detail: "10:00", status: "done", due: "2026-12-12" },
          { text: "写周报" },
        ],
      },
      { type: "cards", items: [{ text: "买咖啡豆", detail: "半磅", status: "todo" }] },
    ],
    deviceClock: {
      rect: { x: 44, y: 200, width: 300, height: 160 },
      timePx: 96,
      datePx: 32,
      dateGap: 8,
      font: "clock",
    },
  };
  return {
    device: { host: "192.168.1.20", port: 8080 },
    push: { intervalMs: 600000, persist: true, source: "image", image: "sunset.png" },
    dashboard,
  };
}

// 每个用例一个临时目录，用完整路径区分「配置不存在」与「目录不存在」。
// One temp dir per case, with the full path separating "config missing" from "dir missing".
async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "readpico-config-"));
}

test("缺省配置：intervalMs 300000、port 80、persist false", () => {
  const config = defaultConfig();
  assert.equal(config.push.intervalMs, 300000);
  assert.equal(config.device.port, 80);
  assert.equal(config.push.persist, false);
  assert.equal(config.device.host, "127.0.0.1");
  assert.deepEqual(config.dashboard, { title: "小纸 Pico", fontSize: "standard", blocks: [] });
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
    dashboard: { title: "x", blocks: [] },
  };
  assert.throws(
    () => parseConfig(raw),
    (error: unknown) => error instanceof ConfigError && error.code === "push.intervalMs",
  );
});

test("dashboard.title 缺失 → ConfigError，code title", () => {
  const raw = { device: { host: "127.0.0.1", port: 80 }, dashboard: { blocks: [] } };
  assert.throws(
    () => parseConfig(raw),
    (error: unknown) => error instanceof ConfigError && error.code === "title",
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
  const raw = { device: { host: "  ", port: 80 }, dashboard: { title: "x", blocks: [] } };
  assert.throws(
    () => parseConfig(raw),
    (error: unknown) => error instanceof ConfigError && error.code === "device.host",
  );
});

test("device.port 0 或 70000 → ConfigError，code device.port", () => {
  for (const port of [0, 70000, 1.5]) {
    const raw = { device: { host: "127.0.0.1", port }, dashboard: { title: "x", blocks: [] } };
    assert.throws(
      () => parseConfig(raw),
      (error: unknown) => error instanceof ConfigError && error.code === "device.port",
      `port ${port} should be rejected`,
    );
  }
});

test("dashboard.blocks 为空数组 → 通过，缺省的 push 段补齐", () => {
  const config = parseConfig({ device: { host: "127.0.0.1" }, dashboard: { title: "空板", blocks: [] } });
  assert.equal(config.device.port, 80);
  assert.equal(config.push.intervalMs, 300000);
  assert.equal(config.push.persist, false);
  assert.deepEqual(config.dashboard.blocks, []);
});

test("旧配置没有 source / image → dashboard / null", () => {
  const config = parseConfig({
    device: { host: "127.0.0.1", port: 80 },
    push: { intervalMs: 300000, persist: false },
    dashboard: { title: "旧板", blocks: [] },
  });
  assert.equal(config.push.source, "dashboard");
  assert.equal(config.push.image, null);
});

test("push.source 不是 dashboard / image → ConfigError push.source", () => {
  for (const source of ["video", "", null, 1]) {
    const raw = {
      device: { host: "127.0.0.1", port: 80 },
      push: { intervalMs: 300000, persist: false, source },
      dashboard: { title: "x", blocks: [] },
    };
    assert.throws(
      () => parseConfig(raw),
      (error: unknown) => error instanceof ConfigError && error.code === "push.source",
      `source ${String(source)} should be rejected`,
    );
  }
});

test("source=image 但 image 空串或缺失 → ConfigError push.image", () => {
  for (const image of ["", "   ", undefined]) {
    const raw = {
      device: { host: "127.0.0.1", port: 80 },
      push: { intervalMs: 300000, persist: false, source: "image", image },
      dashboard: { title: "x", blocks: [] },
    };
    assert.throws(
      () => parseConfig(raw),
      (error: unknown) => error instanceof ConfigError && error.code === "push.image",
      `image ${String(image)} should be rejected`,
    );
  }
});
