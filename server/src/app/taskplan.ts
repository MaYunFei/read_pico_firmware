/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：看板右栏的筛选与排序：快照条目分成「带时刻 / 全天 / 无到期日」三类窗口决定什么时候上
 * 看板，再按时时刻 → 全天 → 无日期排；行数不在这里按版面砍，只有一个防呆上限，放几行由排版
 * 按高度定。只管规则，不排版、不绘图、不联网、不读系统时钟。
 *
 * English: The board's right column: snapshot rows fall into three windows (timed, all-day,
 * undated) that decide when they show up, then they sort timed → all-day → undated; the row count
 * is not cut for the page here, only a sanity cap applies and the layout picks how many fit.
 * Rules only; no layout, no drawing, no network, no system clock.
 *
 * 冻结：`now` 与 `timezone` 只从调用方来，本文件不取系统时间；日历日与时刻一律按 `timezone`
 * 求，不得用 `getHours()` 或 `toISOString().slice()`——服务器跑在 UTC 容器里。
 * Frozen: `now` and `timezone` come from the caller only, this file never reads the system clock,
 * and every calendar day and clock time is taken in `timezone`; `getHours()` and
 * `toISOString().slice()` are off limits because the server runs in a UTC container.
 */

import type { ClockTask, ClockTaskPlan } from "../render/clock.js";
import { STALE_MS, type TaskSnapshot } from "./tasks.js";

/// 带时刻的任务提前多久出现。/ How early a timed task shows up.
export const LEAD_MS = 10 * 60 * 1000;

// 只是安全阀，不是排版依据：正常放几行由 `clock.ts` 的排版按右栏高度定。
// A safety valve only, never a layout rule: how many rows fit is decided by height in `clock.ts`.
const PLAN_ROW_LIMIT = 12;

// 到期字串开头的日历日；采集器校验过这个形状，这里只取用不重复校验。
// The calendar day at the head of a due string; the collector already validated that shape.
const DUE_DAY = /^(\d{4}-\d{2}-\d{2})/u;

// 带时刻的候选：排序键是到期毫秒。/ A timed candidate; the sort key is its deadline in ms.
interface Timed {
  dueMs: number;
  order: number;
  task: ClockTask;
}

// 全天候选：排序键是到期字串（同一形状可字典序排）。/ An all-day candidate; the key is its due string.
interface Dated {
  due: string;
  order: number;
  task: ClockTask;
}

// 无到期日的候选：只记原始次序。/ An undated candidate; only its original position is kept.
interface Undated {
  order: number;
  task: ClockTask;
}

// 排序用：先比键，键相同保持原始次序。/ Sort helper: keys first, ties keep the original order.
function byKey<K>(leftKey: K, rightKey: K, leftOrder: number, rightOrder: number): number {
  if (leftKey === rightKey) return leftOrder - rightOrder;
  return leftKey < rightKey ? -1 : 1;
}

/// 快照条目转成看板右栏的计划。规则见 docs/spec.md 的 M23 修订段。
/// Turns snapshot rows into the board's plan; the rules live in the M23 revision of the spec.
export function taskPlan(
  items: readonly { text: string; due: string | null; allDay: boolean; done: boolean }[],
  now: number,
  timezone: string,
): ClockTaskPlan {
  const dayFormat = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }); // → "2026-12-14"
  const hmFormat = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
  }); // → "19:00"
  const dayOf = (at: number): string => dayFormat.format(new Date(at));
  const today = dayOf(now);

  const timed: Timed[] = [];
  const allDay: Dated[] = [];
  // 无日期的候选按条目顺序收，天然是「原顺序」，不必再排。
  // Undated candidates are collected in row order, which is the original order; no sort needed.
  const undated: Undated[] = [];

  items.forEach((item, order) => {
    if (item.done) return;
    if (item.due === null) {
      undated.push({ order, task: { text: item.text, done: false, due: "" } });
      return;
    }
    if (item.allDay) {
      // 全天项只认字串里的日历日：它本来就是一个「哪天」而不是一个时刻。
      // An all-day row only knows the calendar day in its string, never an instant.
      const day = DUE_DAY.exec(item.due)?.[1];
      if (day !== today) return;
      allDay.push({ order, due: item.due, task: { text: item.text, done: false, due: "今天" } });
      return;
    }
    const dueMs = Date.parse(item.due);
    // 解析不出的到期时刻按无到期日处理：宁可常显，也不让一条静默消失。
    // An unparseable deadline counts as undated: better always shown than silently gone.
    if (Number.isNaN(dueMs)) {
      undated.push({ order, task: { text: item.text, done: false, due: "" } });
      return;
    }
    // 未来日与跨天逾期都不出现：只留到期日当天，且过了提前量那一刻才上。
    // Future days and deadlines expired on an earlier day stay out: the due day only, once past
    // the lead time.
    if (dayOf(dueMs) !== today) return;
    if (now < dueMs - LEAD_MS) return;
    timed.push({
      dueMs,
      order,
      task: {
        text: item.text,
        done: false,
        due: hmFormat.format(new Date(dueMs)),
        state: now < dueMs ? "soon" : "overdue",
      },
    });
  });

  timed.sort((left, right) => left.dueMs - right.dueMs || left.order - right.order);
  allDay.sort((left, right) => byKey(left.due, right.due, left.order, right.order));

  const rows = [
    ...timed.map((row) => row.task),
    ...allDay.map((row) => row.task),
    ...undated.map((row) => row.task),
  ];
  const shown = rows.slice(0, PLAN_ROW_LIMIT);
  if (rows.length === 0) return { heading: "今日", shown: [], remaining: 0 };
  // 标题写总数，不是写出来几行：看得见几行是排版的事。
  // The heading counts every row, not the painted ones: how many show is the layout's business.
  return {
    heading: `今日 · ${rows.length} 项`,
    shown,
    remaining: Math.max(rows.length - shown.length, 0),
  };
}

/// 快照 → 看板计划；超过 STALE_MS 未更新时标题追加「数据过期」。
/// Snapshot to the board plan; a snapshot older than STALE_MS gets the stale suffix.
export function planFromSnapshot(snapshot: TaskSnapshot, now: number, timezone: string): ClockTaskPlan {
  const plan = taskPlan(snapshot.items, now, timezone);
  // 只追加后缀，前缀仍是 taskPlan 给的那一句；边界那一刻算新。
  // Only the suffix is appended and the prefix stays taskPlan's own; the boundary moment counts as fresh.
  if (now - snapshot.collectedAt > STALE_MS) {
    return { ...plan, heading: `${plan.heading}（数据过期）` };
  }
  return plan;
}
