/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：任务快照的宿主测试：解析的正常与各类非法、落盘再读回、坏文件当没有、覆盖旧快照，以及
 * `POST` / `GET /api/tasks` 两条路由。不联网、不碰设备、不碰真定时器。
 *
 * English: Host tests for the task snapshot: parsing (a good body and every way of being bad), a
 * write read back, a broken file counting as none, replacing an old snapshot, and the two
 * `/api/tasks` routes. No network, no device, no real timer.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { TaskSnapshot } from "../src/app/tasks.js";
import {
  parseTaskSnapshot,
  readTasks,
  STALE_MS,
  TASK_LIMIT,
  TaskBodyError,
  tasksPath,
  TEXT_MAX,
  writeTasks,
} from "../src/app/tasks.js";
import { buildApp } from "../src/server/routes.js";

// 采集器投递的那一份时刻：固定值，断言里直接照抄。
// The moment the collector reports: a fixed value the assertions spell out.
const COLLECTED_AT = Date.UTC(2026, 0, 15, 3, 4, 5);

// 一份合法体；用例只改自己关心的那一段。
// A valid body; each case changes only the section it is about.
function goodBody(): Record<string, unknown> {
  return {
    collectedAt: COLLECTED_AT,
    listName: "提醒事项",
    items: [{ text: "交报告", due: "2026-01-15", done: false }],
  };
}

// 一个还没建好父目录的 config.json 路径：落盘要自己把目录建出来。
// A config.json path whose parent does not exist yet, so a write has to create it.
async function tempConfigPath(): Promise<string> {
  return join(await mkdtemp(join(tmpdir(), "readpico-tasks-")), "data", "config.json");
}

// 断言抛的是 TaskBodyError 并交出它的 code。
// Asserts a TaskBodyError was thrown and hands back its code.
function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    assert.ok(
      error instanceof TaskBodyError,
      `应是 TaskBodyError / expected a TaskBodyError: ${String(error)}`,
    );
    return error.code;
  }
  assert.fail("应当抛错 / should have thrown");
}

test("parseTaskSnapshot：合法体照收，trim 过并只留三个字段", () => {
  const snapshot = parseTaskSnapshot({
    collectedAt: "2026-01-15T03:04:05Z",
    listName: "  提醒事项  ",
    items: [
      { text: "  交报告  ", due: " 2026-01-15 09:00 ", done: true, detail: "多余字段" },
      { text: "买牛奶", due: null, done: false },
      { text: "还书" },
    ],
    多余字段: { nested: true },
  });
  assert.deepEqual(snapshot, {
    collectedAt: COLLECTED_AT,
    listName: "提醒事项",
    items: [
      { text: "交报告", due: "2026-01-15 09:00", allDay: false, done: true },
      { text: "买牛奶", due: null, allDay: false, done: false },
      { text: "还书", due: null, allDay: false, done: false },
    ],
  });
  // 体不是对象。/ The body is not an object.
  assert.equal(codeOf(() => parseTaskSnapshot(null)), "body");
  assert.equal(codeOf(() => parseTaskSnapshot([goodBody()])), "body");
});

test("parseTaskSnapshot：collectedAt 认毫秒与日期串，其余报 collectedAt", () => {
  assert.equal(parseTaskSnapshot({ ...goodBody(), collectedAt: 1_767_000_000_000 }).collectedAt, 1_767_000_000_000);
  assert.equal(parseTaskSnapshot({ ...goodBody(), collectedAt: "2026-01-15T03:04:05Z" }).collectedAt, COLLECTED_AT);
  for (const bad of [undefined, null, "昨天", "2026-13-45", {}, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(
      codeOf(() => parseTaskSnapshot({ ...goodBody(), collectedAt: bad })),
      "collectedAt",
      `collectedAt 应被拒 / collectedAt should be rejected: ${String(bad)}`,
    );
  }
});

test("parseTaskSnapshot：items 必须是数组，空数组合法，超限报 items", () => {
  assert.deepEqual(parseTaskSnapshot({ collectedAt: COLLECTED_AT, items: [] }), {
    collectedAt: COLLECTED_AT,
    listName: null,
    items: [],
  });
  for (const bad of [undefined, null, {}, "三行"]) {
    assert.equal(codeOf(() => parseTaskSnapshot({ collectedAt: COLLECTED_AT, items: bad })), "items");
  }
  const full = Array.from({ length: TASK_LIMIT }, (_unused, index) => ({ text: `第 ${index} 条` }));
  assert.equal(parseTaskSnapshot({ collectedAt: COLLECTED_AT, items: full }).items.length, TASK_LIMIT);
  assert.equal(
    codeOf(() => parseTaskSnapshot({ collectedAt: COLLECTED_AT, items: [...full, { text: "多一条" }] })),
    "items",
  );
});

test("parseTaskSnapshot：坏条目报到 items[i].text / .due / .done", () => {
  const one = (item: unknown): string => codeOf(() => parseTaskSnapshot({ collectedAt: COLLECTED_AT, items: [item] }));
  assert.equal(one("不是对象"), "items[0]");
  assert.equal(one({ text: 42 }), "items[0].text");
  assert.equal(one({ text: "   " }), "items[0].text");
  assert.equal(one({ text: "x".repeat(TEXT_MAX + 1) }), "items[0].text");
  assert.equal(parseTaskSnapshot({ collectedAt: COLLECTED_AT, items: [{ text: "x".repeat(TEXT_MAX) }] }).items[0]!.text.length, TEXT_MAX);
  assert.equal(one({ text: "好", due: 20260115 }), "items[0].due");
  assert.equal(one({ text: "好", due: "2026/01/15" }), "items[0].due");
  assert.equal(one({ text: "好", due: "明天" }), "items[0].due");
  assert.equal(one({ text: "好", done: "yes" }), "items[0].done");
  // 位置照条目序号报，不是永远 items[0]。
  // The position follows the row's index rather than always reading items[0].
  assert.equal(
    codeOf(() =>
      parseTaskSnapshot({
        collectedAt: COLLECTED_AT,
        items: [{ text: "好" }, { text: "也行" }, { text: "坏了", due: "明天" }],
      }),
    ),
    "items[2].due",
  );
});

test("parseTaskSnapshot：listName 缺省 null，给了必须是字符串", () => {
  assert.equal(parseTaskSnapshot({ collectedAt: COLLECTED_AT, items: [] }).listName, null);
  assert.equal(parseTaskSnapshot({ collectedAt: COLLECTED_AT, items: [], listName: null }).listName, null);
  assert.equal(codeOf(() => parseTaskSnapshot({ collectedAt: COLLECTED_AT, items: [], listName: 7 })), "listName");
});

// 全天 / 带时刻标记：缺省 false、非布尔报位置、没有到期日一律 false。
// The all-day flag: absent means false, a non-boolean names its spot, and no due date is always false.
test("parseTaskSnapshot：allDay 缺省 false，给了必须是布尔", () => {
  const itemsOf = (item: Record<string, unknown>): TaskSnapshot["items"][number] =>
    parseTaskSnapshot({ collectedAt: COLLECTED_AT, items: [item] }).items[0]!;

  // 没有 allDay 的旧快照读成带时刻。/ An old snapshot without allDay reads as timed.
  assert.deepEqual(itemsOf({ text: "交报告", due: "2026-01-15" }), {
    text: "交报告",
    due: "2026-01-15",
    allDay: false,
    done: false,
  });
  // 全天条目照收。/ An all-day row is accepted as given.
  assert.equal(itemsOf({ text: "交报告", due: "2026-01-15", allDay: true }).allDay, true);
  // 没有到期日就谈不上全天，allDay 写成 true 也归 false。
  // Without a due date all-day is meaningless, so a true allDay still falls back to false.
  assert.equal(itemsOf({ text: "想起来", due: null, allDay: true }).allDay, false);
  assert.equal(itemsOf({ text: "想起来", allDay: true }).allDay, false);
  // allDay 位置与 done 分开报。/ The allDay spot is reported apart from done.
  const one = (item: unknown): string => codeOf(() => parseTaskSnapshot({ collectedAt: COLLECTED_AT, items: [item] }));
  assert.equal(one({ text: "好", allDay: "yes" }), "items[0].allDay");
  assert.equal(one({ text: "好", allDay: 1 }), "items[0].allDay");
  assert.equal(one({ text: "好", allDay: null }), "items[0].allDay");
});

test("readTasks / writeTasks：落盘再读回一致，父目录自动建", async () => {
  const configPath = await tempConfigPath();
  const snapshot: TaskSnapshot = {
    collectedAt: COLLECTED_AT,
    listName: "提醒事项",
    items: [
      { text: "交报告", due: "2026-01-15", allDay: false, done: false },
      { text: "买牛奶", due: null, allDay: false, done: false },
    ],
  };
  await writeTasks(configPath, snapshot);

  // 落在 config.json 旁边，盘上就是那份快照的 JSON。
  // It lands beside config.json, and the file is that snapshot's JSON.
  assert.equal(tasksPath(configPath), join(dirname(configPath), "tasks.json"));
  assert.deepEqual(JSON.parse(await readFile(tasksPath(configPath), "utf8")), snapshot);
  assert.deepEqual(await readTasks(configPath), snapshot);

  // 原子写不改名就留下 .tmp：这里一个都不该有。
  // An atomic write that never renamed would leave a .tmp behind; none may be there.
  await assert.rejects(readFile(`${tasksPath(configPath)}.tmp`, "utf8"), /ENOENT/);
});

test("readTasks：没有文件、坏 JSON、体不合法都返回 null", async () => {
  const configPath = await tempConfigPath();
  assert.equal(await readTasks(configPath), null);

  await mkdir(dirname(tasksPath(configPath)), { recursive: true });
  await writeFile(tasksPath(configPath), "{ 这不是 JSON", "utf8");
  assert.equal(await readTasks(configPath), null);

  // 解析得过但过不了校验：同样当没有。/ Parses but fails the checks: none again.
  await writeFile(
    tasksPath(configPath),
    JSON.stringify({ collectedAt: COLLECTED_AT, items: [{ text: "好", due: "明天" }] }),
    "utf8",
  );
  assert.equal(await readTasks(configPath), null);
});

test("writeTasks：覆盖旧快照，旧条目一条不剩", async () => {
  const configPath = await tempConfigPath();
  const first: TaskSnapshot = {
    collectedAt: COLLECTED_AT,
    listName: "提醒事项",
    items: [{ text: "旧的一条", due: "2026-01-15", allDay: false, done: false }],
  };
  const second: TaskSnapshot = {
    collectedAt: COLLECTED_AT + STALE_MS,
    // 采集器没报清单名时存的就是 null，读回来必须还是 null，不是错误。
    // A collector that names no list stores null, and reading it back has to yield null, not an error.
    listName: null,
    items: [{ text: "新的一条", due: "2026-01-16", allDay: true, done: true }],
  };
  await writeTasks(configPath, first);
  await writeTasks(configPath, second);
  assert.deepEqual(await readTasks(configPath), second);
});

test("POST /api/tasks：合法体 204 且 GET 读回；非法体 400 且不覆盖旧快照；没投过是 404", async () => {
  const configPath = await tempConfigPath();
  const app = await buildApp({
    configPath,
    auth: { password: null, trustLocalhost: true, trustLan: false },
  });
  try {
    const before = await app.inject({ method: "GET", url: "/api/tasks" });
    assert.equal(before.statusCode, 404);
    assert.deepEqual(before.json(), { error: "no_snapshot" });

    const body = {
      collectedAt: COLLECTED_AT,
      listName: "提醒事项",
      items: [{ text: "交报告", due: "2026-01-15", allDay: false, done: false }],
    };
    const posted = await app.inject({ method: "POST", url: "/api/tasks", payload: body });
    assert.equal(posted.statusCode, 204);
    assert.equal(posted.body, "");

    const read = await app.inject({ method: "GET", url: "/api/tasks" });
    assert.equal(read.statusCode, 200);
    assert.deepEqual(read.json(), body);
    assert.deepEqual(await readTasks(configPath), body);

    // 坏体：400 带出问题的位置，盘上那份原样不动。
    // A bad body: 400 naming the failing spot, with the stored snapshot untouched.
    const rejected = await app.inject({
      method: "POST",
      url: "/api/tasks",
      payload: { collectedAt: COLLECTED_AT, items: [{ text: "坏的", due: "明天" }] },
    });
    assert.equal(rejected.statusCode, 400);
    assert.equal((rejected.json() as { error: string }).error, "items[0].due");
    assert.deepEqual(await readTasks(configPath), body);
    assert.deepEqual((await app.inject({ method: "GET", url: "/api/tasks" })).json(), body);
  } finally {
    await app.close();
  }
});
