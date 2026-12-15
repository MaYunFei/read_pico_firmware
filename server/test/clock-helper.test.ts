// SPDX-FileCopyrightText: 2026 mindreset
// SPDX-License-Identifier: Apache-2.0
//
// 中文：校验 server/native 的时钟布局 helper：共享副本不漂移、二进制输出格式与布局几何、
// 输入错误退出码。Node 侧解码器与预览绘制由后续卡片负责，这里只验证 helper 本身。
// English: Checks the server/native clock layout helper: shared copies do not drift,
// the binary output format and layout geometry, and input-failure exit codes. The Node
// decoder and preview painting belong to a later card; this file only checks the helper itself.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// 中文：编译产物在 dist/test/，server 根目录向上两级。
// English: Compiled test lives in dist/test/, so the server root is two levels up.
const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const repoRoot = resolve(serverRoot, "..");
const sharedDir = resolve(serverRoot, "native", "shared");
const helperSource = resolve(serverRoot, "native", "clock_layout_helper.c");
const testFontPath = resolve(repoRoot, "sdcard", "fonts", "ChillDuanSansVF.ttf");

// 中文：共享副本的源路径与目标文件名，必须与同步脚本一致。
// English: Shared copy source paths and target names, matching the sync script.
const SHARED_FILES: ReadonlyArray<readonly [string, string]> = [
  ["main/canvas/clock_board_layout.c", "clock_board_layout.c"],
  ["main/canvas/clock_board_layout.h", "clock_board_layout.h"],
  ["components/read_pico_clock/clock_payload.c", "clock_payload.c"],
  ["components/read_pico_clock/include/clock_payload.h", "clock_payload.h"],
  ["main/font/stb_truetype.h", "stb_truetype.h"],
  ["managed_components/espressif__cjson/cJSON/cJSON.h", "cJSON.h"],
  ["managed_components/espressif__cjson/cJSON/cJSON.c", "cJSON.c"],
];

// 中文：op 记录按架构师拍板固定 36 字节。
// English: Op records are fixed at 36 bytes per the architect's ruling.
const OP_RECORD_BYTES = 36;

// 中文：页面 op 类型枚举值，与 clock_board_layout.h 对齐。
// English: Op type enum values aligned with clock_board_layout.h.
const OP_TEXT = 0;
const OP_RULE = 2;
const OP_CLOCK = 5;

type ClockOp = {
  type: number;
  font: number;
  bold: number;
  level: number;
  radius: number;
  lineWidth: number;
  icon: number;
  pad: number;
  x: number;
  y: number;
  w: number;
  h: number;
  em: number;
  textOff: number;
  textLen: number;
  text: string;
};

type HelperOutput = {
  opCount: number;
  poolSize: number;
  pool: Buffer;
  ops: ClockOp[];
};

// 中文：打包 helper 的 stdin：6 个 int32 时间 + uint32 json_len + JSON 字节（全小端）。
// English: Pack helper stdin: six int32 time fields + uint32 json_len + JSON bytes, little-endian.
function packInput(
  time: { year: number; month: number; day: number; weekday: number; hour: number; minute: number },
  json: Buffer,
): Buffer {
  const buf = Buffer.alloc(28 + json.length);
  buf.writeInt32LE(time.year, 0);
  buf.writeInt32LE(time.month, 4);
  buf.writeInt32LE(time.day, 8);
  buf.writeInt32LE(time.weekday, 12);
  buf.writeInt32LE(time.hour, 16);
  buf.writeInt32LE(time.minute, 20);
  buf.writeUInt32LE(json.length, 24);
  json.copy(buf, 28);
  return buf;
}

// 中文：解析 helper 的二进制输出：两个 u32 头 + 固定记录 + 紧凑 pool。
// English: Decode helper stdout: two u32 header fields + fixed records + compact pool.
function decodeOutput(out: Buffer): HelperOutput {
  assert.ok(out.length >= 8, `output shorter than header: ${out.length} bytes`);
  const opCount = out.readUInt32LE(0);
  const poolSize = out.readUInt32LE(4);
  const poolOffset = 8 + opCount * OP_RECORD_BYTES;
  assert.equal(
    out.length,
    poolOffset + poolSize,
    "output length must equal 8 + opCount*36 + poolSize",
  );
  const pool = out.subarray(poolOffset);
  const ops: ClockOp[] = [];
  for (let i = 0; i < opCount; i++) {
    const o = 8 + i * OP_RECORD_BYTES;
    const textOff = out.readUInt32LE(o + 28);
    const textLen = out.readUInt32LE(o + 32);
    let text = "";
    if (textLen > 0) {
      assert.ok(
        textOff + textLen < poolSize,
        `op ${i} text range out of pool: off=${textOff} len=${textLen} pool=${poolSize}`,
      );
      assert.equal(pool[textOff + textLen], 0, `op ${i} text is not NUL-terminated`);
      text = pool.subarray(textOff, textOff + textLen).toString("utf8");
    } else {
      assert.equal(textLen, 0);
    }
    ops.push({
      type: out.readUInt8(o),
      font: out.readUInt8(o + 1),
      bold: out.readUInt8(o + 2),
      level: out.readUInt8(o + 3),
      radius: out.readUInt8(o + 4),
      lineWidth: out.readUInt8(o + 5),
      icon: out.readUInt8(o + 6),
      pad: out.readUInt8(o + 7),
      x: out.readInt32LE(o + 8),
      y: out.readInt32LE(o + 12),
      w: out.readInt32LE(o + 16),
      h: out.readInt32LE(o + 20),
      em: out.readInt32LE(o + 24),
      textOff,
      textLen,
      text,
    });
  }
  return { opCount, poolSize, pool, ops };
}

let built: { dir: string; binary: string } | null = null;

// 中文：用系统 cc 把 helper 和共享源码编出来；失败时带出完整编译信息。
// English: Build helper and shared sources with the system cc; on failure surface the full compiler output.
function buildHelper(): string {
  if (built !== null) {
    return built.binary;
  }
  const dir = mkdtempSync(join(tmpdir(), "clock-helper-"));
  const binary = join(dir, "clock_layout_helper");
  const args = [
    helperSource,
    join(sharedDir, "clock_board_layout.c"),
    join(sharedDir, "clock_payload.c"),
    join(sharedDir, "cJSON.c"),
    "-I", sharedDir,
    "-I", resolve(serverRoot, "native"),
    "-lm",
    "-o", binary,
  ];
  const cc = spawnSync("cc", args, { cwd: serverRoot, encoding: "utf8" });
  if (cc.error !== undefined) {
    rmSync(dir, { recursive: true, force: true });
    assert.fail(`failed to spawn cc: ${cc.error.message}`);
  }
  if (cc.status !== 0) {
    rmSync(dir, { recursive: true, force: true });
    assert.fail(
      `cc failed (status ${cc.status}): ${args.join(" ")}\n${cc.stderr}\n${cc.stdout}`,
    );
  }
  built = { dir, binary };
  return binary;
}

// 中文：跑 helper 并把 stdout/stderr/退出码一起返回给用例断言。
// English: Run the helper and return stdout/stderr/exit status for assertions.
function runHelper(input: Buffer): { status: number | null; stdout: Buffer; stderr: string } {
  const binary = buildHelper();
  assert.ok(existsSync(testFontPath), `test font missing: ${testFontPath}`);
  const res = spawnSync(binary, [testFontPath, testFontPath], {
    input,
    maxBuffer: 1 << 20,
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr.toString("utf8") };
}

// 中文：一份覆盖日期/农历/节日/天气/名言/六条任务的合法快照。
// English: A valid snapshot covering date, lunar, festival, weather, quote and six tasks.
const SAMPLE_PAYLOAD = {
  v: 1,
  utc: 1797338040,
  lunar: "冬月初七",
  festival: "冬至",
  weather: { symbol: "clear", temp: 12, low: -1, high: 15, summary: "晴好", place: "北京" },
  quote: { text: "岁月不居，时节如流。", author: "孔融" },
  tasks: {
    total: 7,
    items: [
      { text: "买菜", due: "12:00" },
      { text: "写周报" },
      { text: "跑步" },
      { text: "读书" },
      { text: "背单词" },
      { text: "早睡" },
    ],
  },
};

const SAMPLE_TIME = { year: 2026, month: 12, day: 15, weekday: 2, hour: 12, minute: 34 };

after(() => {
  if (built !== null) {
    rmSync(built.dir, { recursive: true, force: true });
  }
});

test("clock-helper: shared copies stay byte-identical to device sources", () => {
  const sync = spawnSync(process.execPath, ["tools/sync-clock-shared.mjs"], {
    cwd: serverRoot,
    encoding: "utf8",
  });
  assert.equal(sync.status, 0, `sync script failed: ${sync.stderr}\n${sync.stdout}`);
  for (const [sourceRel, targetName] of SHARED_FILES) {
    const source = readFileSync(resolve(repoRoot, sourceRel));
    const targetPath = resolve(sharedDir, targetName);
    assert.ok(existsSync(targetPath), `shared copy missing: ${targetName}`);
    const target = readFileSync(targetPath);
    assert.ok(
      source.equals(target),
      `shared copy drifted from ${sourceRel}: ${targetName}`,
    );
  }
});

test("clock-helper: emits clock board ops and compact pool", () => {
  const json = Buffer.from(JSON.stringify(SAMPLE_PAYLOAD), "utf8");
  const res = runHelper(packInput(SAMPLE_TIME, json));
  assert.equal(res.status, 0, `helper exited ${res.status}: ${res.stderr}`);
  assert.ok(res.stdout.length > 8, "helper produced no binary output");

  const decoded = decodeOutput(res.stdout);
  assert.ok(decoded.opCount > 0, "opCount must be positive");
  assert.ok(decoded.poolSize > 0, "poolSize must be positive");
  for (const [i, op] of decoded.ops.entries()) {
    assert.ok(op.type >= 0 && op.type <= 5, `op ${i} has unknown type ${op.type}`);
    assert.ok(op.font === 0 || op.font === 1, `op ${i} has unknown font ${op.font}`);
    assert.equal(op.pad, 0, `op ${i} pad must be zero`);
  }

  const clockOps = decoded.ops.filter((op) => op.type === OP_CLOCK);
  assert.equal(clockOps.length, 1, "exactly one CLOCK op expected");
  const clock = clockOps[0];
  assert.deepEqual(
    { x: clock.x, y: clock.y, w: clock.w, h: clock.h, em: clock.em },
    { x: 40, y: 106, w: 545, h: 209, em: 185 },
    "CLOCK op geometry/em mismatch",
  );

  const rulesAt315 = decoded.ops.filter((op) => op.type === OP_RULE && op.y === 315);
  assert.equal(rulesAt315.length, 2, "two rules expected at y=315");
  for (const rule of rulesAt315) {
    assert.equal(rule.h, 1, "y=315 rule must be 1px tall");
  }
  const leftRule = rulesAt315.find((op) => op.x === 40);
  const rightRule = rulesAt315.find((op) => op.x === 586);
  assert.ok(leftRule !== undefined, "left rule at x=40 missing");
  assert.ok(rightRule !== undefined, "right rule at x=586 missing");
  assert.equal(leftRule.w, 545, "left rule width mismatch");
  assert.equal(rightRule.w, 590, "right rule width mismatch");

  const columnRule = decoded.ops.find((op) => op.type === OP_RULE && op.x === 585);
  assert.ok(columnRule !== undefined, "vertical rule at x=585 missing");
  assert.equal(columnRule.w, 1, "vertical rule must be 1px wide");

  // 中文：任务正文行固定在 TASK_LEFT=658、正文 em=30，共 6 条。
  // English: Task body lines sit at TASK_LEFT=658 with em=30, six in total.
  const taskTexts = decoded.ops.filter(
    (op) => op.type === OP_TEXT && op.x === 658 && op.em === 30,
  );
  assert.equal(taskTexts.length, 6, "six task text ops expected");
  assert.deepEqual(
    taskTexts.map((op) => op.text),
    SAMPLE_PAYLOAD.tasks.items.map((item) => item.text),
    "task texts must match the payload in order",
  );

  // 中文：total=7 但只有 6 条，计数文本应为 06+1。
  // English: total=7 with only six items yields the count text 06+1.
  assert.ok(
    decoded.ops.some((op) => op.type === OP_TEXT && op.text === "06+1"),
    "task count text 06+1 missing",
  );

  // 中文：serif 文本（名言记号、正文、作者）使用 font=1。
  // English: Serif texts (quote mark, body, author) use font=1.
  const serifTexts = decoded.ops.filter((op) => op.type === OP_TEXT && op.font === 1);
  assert.ok(serifTexts.length > 0, "at least one serif text op expected");
  assert.ok(
    serifTexts.some((op) => op.text.includes("岁月不居")),
    "serif quote body text missing",
  );
});

test("clock-helper: rejects bad input with documented exit codes", () => {
  // 中文：非法 JSON 走 3。/ Invalid JSON maps to 3.
  const badJson = runHelper(packInput(SAMPLE_TIME, Buffer.from("{not json", "utf8")));
  assert.equal(badJson.status, 3, `invalid JSON should exit 3, stderr=${badJson.stderr}`);

  // 中文：输入短于 28 字节头走 2。/ Input shorter than the 28-byte header maps to 2.
  const shortInput = runHelper(Buffer.alloc(12, 1));
  assert.equal(shortInput.status, 2, `short input should exit 2, stderr=${shortInput.stderr}`);

  // 中文：头部声明的 JSON 长度没读满也走 2。/ A header length that is not fully delivered maps to 2.
  const truncated = Buffer.alloc(28 + 5);
  truncated.writeInt32LE(2026, 0);
  truncated.writeInt32LE(12, 4);
  truncated.writeInt32LE(15, 8);
  truncated.writeInt32LE(2, 12);
  truncated.writeInt32LE(12, 16);
  truncated.writeInt32LE(34, 20);
  truncated.writeUInt32LE(100, 24);
  Buffer.from("{\"v\":1", "utf8").copy(truncated, 28);
  const truncatedRun = runHelper(truncated);
  assert.equal(
    truncatedRun.status,
    2,
    `truncated JSON body should exit 2, stderr=${truncatedRun.stderr}`,
  );
});
