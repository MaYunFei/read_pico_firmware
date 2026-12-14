/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：任务快照：Mac 采集器投递的「提醒事项」先过这里校验，再原子落盘到配置文件旁边的
 * `tasks.json`；调度器后来把它交给 `todayPlan()` 筛今日任务。只管结构与字段，不排版、不绘图、
 * 不联网、不读时钟。
 *
 * English: The task snapshot: what the Mac collector posts is validated here and stored atomically as
 * `tasks.json` beside the config file; the scheduler later hands it to `todayPlan()` for today's
 * tasks. Structure and fields only; no layout, no drawing, no network, no clock.
 *
 * 冻结：快照只是一份缓存，坏文件当没有（读出一律 null），一份坏快照不得拖垮推送。
 * Frozen: The snapshot is only a cache; a broken file counts as none (a read answers null) so one bad
 * snapshot never takes the push down with it.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/// 单次最多条目。/ At most this many rows in one snapshot.
export const TASK_LIMIT = 200;

/// 单条文本上限。/ The longest one row's text may be.
export const TEXT_MAX = 200;

/// 快照过期阈值：超过这么久没更新，看板标题标「数据过期」。
/// How long a snapshot stays fresh: past this the board's heading gains the stale suffix.
export const STALE_MS = 30 * 60 * 1000;

/// 一份任务快照：什么时候采的、来自哪个清单、条目。/ One snapshot: when it was taken, which list, the rows.
export interface TaskSnapshot {
  /// 采集时刻，毫秒。/ When it was collected, in milliseconds.
  collectedAt: number;
  /// 清单名；null 表示采集器没给。/ The list's name; null when the collector leaves it out.
  listName: string | null;
  /// 条目，可能为空（今天一条都没有）。/ The rows, possibly empty (nothing is due today).
  items: Array<{ text: string; due: string | null; allDay: boolean; done: boolean }>;
}

// 一条任务的形状，从上面那份快照里取，不另起名字。
// One row's shape, taken from the snapshot above instead of being named twice.
type TaskItem = TaskSnapshot["items"][number];

/// 快照体不合法；`code` 指出哪个位置出的问题（`collectedAt`、`items[3].due` …）。
/// Invalid snapshot body; `code` names the failing spot (`collectedAt`, `items[3].due`, …).
export class TaskBodyError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "TaskBodyError";
  }
}

// 与 config.ts 同一条判定：只有普通对象才算「一层」。
// The same test as config.ts: only a plain object counts as a layer.
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// 只认字串开头的日期部分，与 todayPlan 的 parseDueDay 同一形状。
// Only the leading date part of a string is read, the shape todayPlan's parseDueDay takes.
const DUE_PREFIX = /^\d{4}-\d{2}-\d{2}/u;

// 采集时刻：数字当毫秒；字串交给 Date.parse。其余一律不认。
// The collection moment: a number is milliseconds, a string goes through Date.parse, the rest fail.
function parseCollectedAt(raw: unknown): number {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) {
      throw new TaskBodyError("collectedAt", "collectedAt must be a finite number of milliseconds");
    }
    return raw;
  }
  if (typeof raw === "string") {
    const parsed = Date.parse(raw);
    if (Number.isNaN(parsed)) {
      throw new TaskBodyError("collectedAt", `collectedAt is not a parseable date: ${raw}`);
    }
    return parsed;
  }
  throw new TaskBodyError("collectedAt", "collectedAt must be milliseconds or a date string");
}

// 一条：正文必填且 trim 后非空、不超长；due 可为空；allDay 缺省 false，没有 due 时恒为 false；
// done 缺省 false。多余字段丢掉。
// One row: the text is required, trimmed and bounded; the due date is optional; allDay defaults
// false and stays false without a due date; done defaults false. Surplus fields are dropped.
function parseItem(raw: unknown, path: string): TaskItem {
  if (!isRecord(raw)) throw new TaskBodyError(path, `${path} must be an object`);

  const text = raw.text;
  if (typeof text !== "string") throw new TaskBodyError(`${path}.text`, `${path}.text must be a string`);
  const trimmed = text.trim();
  if (trimmed === "") throw new TaskBodyError(`${path}.text`, `${path}.text must not be empty`);
  if (trimmed.length > TEXT_MAX) {
    throw new TaskBodyError(`${path}.text`, `${path}.text is longer than ${TEXT_MAX} characters`);
  }

  const due = raw.due;
  let dueText: string | null = null;
  if (due !== undefined && due !== null) {
    if (typeof due !== "string") throw new TaskBodyError(`${path}.due`, `${path}.due must be a string or null`);
    const trimmedDue = due.trim();
    if (!DUE_PREFIX.test(trimmedDue)) {
      throw new TaskBodyError(`${path}.due`, `${path}.due must start with YYYY-MM-DD: ${due}`);
    }
    dueText = trimmedDue;
  }

  const allDay = raw.allDay;
  if (allDay !== undefined && typeof allDay !== "boolean") {
    throw new TaskBodyError(`${path}.allDay`, `${path}.allDay must be a boolean`);
  }

  const done = raw.done;
  if (done !== undefined && typeof done !== "boolean") {
    throw new TaskBodyError(`${path}.done`, `${path}.done must be a boolean`);
  }

  // 没有到期日的条目谈不上全天，一律归 false。
  // A row without a due date cannot be all-day, so the flag always falls back to false.
  return { text: trimmed, due: dueText, allDay: dueText !== null && allDay === true, done: done === true };
}

/// 校验一份快照体；不合法抛 `TaskBodyError`，`code` 指到出问题的位置。
/// Validates a snapshot body; an invalid one throws `TaskBodyError` with the failing spot in `code`.
export function parseTaskSnapshot(raw: unknown): TaskSnapshot {
  if (!isRecord(raw)) throw new TaskBodyError("body", "the body must be a JSON object");

  const collectedAt = parseCollectedAt(raw.collectedAt);

  const items = raw.items;
  if (!Array.isArray(items)) throw new TaskBodyError("items", "items must be an array");
  if (items.length > TASK_LIMIT) {
    throw new TaskBodyError("items", `items holds ${items.length} rows, at most ${TASK_LIMIT} are accepted`);
  }
  const parsed = items.map((entry, index) => parseItem(entry, `items[${index}]`));

  const listName = raw.listName;
  // null 与缺省同义：writeTasks 存的就是 `listName: null`，读回来必须还能过。
  // null means the same as absent: writeTasks stores `listName: null`, so a read has to pass.
  if (listName !== undefined && listName !== null && typeof listName !== "string") {
    throw new TaskBodyError("listName", "listName must be a string");
  }
  return {
    collectedAt,
    listName: typeof listName === "string" ? listName.trim() : null,
    items: parsed,
  };
}

/// 快照放哪：与 `config.json` 同目录的 `tasks.json`。
/// Where the snapshot lives: `tasks.json` in the same directory as `config.json`.
export function tasksPath(configPath: string): string {
  return join(dirname(configPath), "tasks.json");
}

// 只有 ENOENT 算「还没有快照」；权限、目录之类的错误照样往上抛。
// Only ENOENT means "no snapshot yet"; permission and directory errors go up.
function isNotFound(error: unknown): boolean {
  return isRecord(error) && error.code === "ENOENT";
}

/// 读快照：没有文件、坏 JSON、体不合法都返回 null；其余读盘错误上抛。
/// Reads the snapshot: a missing file, broken JSON or an invalid body all answer null; other disk
/// errors go up.
export async function readTasks(configPath: string): Promise<TaskSnapshot | null> {
  let text: string;
  try {
    text = await readFile(tasksPath(configPath), "utf8");
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch {
    return null;
  }
  try {
    return parseTaskSnapshot(raw);
  } catch (error) {
    if (error instanceof TaskBodyError) return null;
    throw error;
  }
}

/// 原子落盘：写到 `tasks.json.tmp` 再 rename，父目录不存在就建。
/// Atomic write: `tasks.json.tmp` then rename, creating the parent directory when missing.
export async function writeTasks(configPath: string, snap: TaskSnapshot): Promise<void> {
  const path = tasksPath(configPath);
  const temp = `${path}.tmp`;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(temp, `${JSON.stringify(snap)}\n`, "utf8");
  await rename(temp, path);
}
