#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 mindreset
// SPDX-License-Identifier: Apache-2.0
//
// 中文：把设备端共享的时钟布局与快照解析源码复制到 server/native/shared，保证服务器与固件同源。
// English: Copies the device-shared clock layout and snapshot parse sources into
// server/native/shared so the server and the firmware stay on the same code.
//
// 冻结：只做逐字节复制并打印文件名；不改写源稿，不生成中间文件。
// Frozen: Byte copies and file names only; it never rewrites the sources or emits build files.
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const serverDir = resolve(scriptDir, "..");
// 中文：以 server/package.json 定位仓库根，避免依赖当前工作目录。
// English: Locate the repo root from server/package.json so the cwd does not matter.
if (!existsSync(join(serverDir, "package.json"))) {
  console.error(`server/package.json not found next to ${scriptDir}`);
  process.exit(1);
}
const repoRoot = resolve(serverDir, "..");
const sharedDir = resolve(serverDir, "native", "shared");

// 源路径（相对仓库根）→ 目标文件名（相对 server/native/shared）。
// Source path (relative to repo root) -> target file name (relative to server/native/shared).
const FILES = [
  ["main/canvas/clock_board_layout.c", "clock_board_layout.c"],
  ["main/canvas/clock_board_layout.h", "clock_board_layout.h"],
  ["components/read_pico_clock/clock_payload.c", "clock_payload.c"],
  ["components/read_pico_clock/include/clock_payload.h", "clock_payload.h"],
  ["main/font/stb_truetype.h", "stb_truetype.h"],
  ["managed_components/espressif__cjson/cJSON/cJSON.h", "cJSON.h"],
  ["managed_components/espressif__cjson/cJSON/cJSON.c", "cJSON.c"],
];

mkdirSync(sharedDir, { recursive: true });
for (const [source, target] of FILES) {
  const from = resolve(repoRoot, source);
  const to = resolve(sharedDir, target);
  copyFileSync(from, to);
  console.log(relative(serverDir, to));
}
