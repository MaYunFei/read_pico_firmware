/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：`taskPlan()` 的宿主测试：三类窗口（带时刻提前 10 分钟、全天当天 0 点、无日期常显）、
 * 跨天逾期消失、已完成项被丢掉、排序与截断、空输入。`now` 全是固定值、时区固定东八区，
 * 既不依赖容器的时区，也不依赖真机时间。
 *
 * English: Host tests for `taskPlan()`: the three windows (a timed row ten minutes early, an
 * all-day row at local midnight, an undated row always), cross-day expiry, done rows dropped,
 * sorting with truncation, and the empty plan. Every `now` is fixed and the zone is UTC+8, so
 * neither the container's zone nor the wall clock can matter.
 */

import test from "node:test";
import assert from "node:assert/strict";

import { planFromSnapshot, taskPlan } from "../src/app/taskplan.js";
import { STALE_MS } from "../src/app/tasks.js";
import type { TaskSnapshot } from "../src/app/tasks.js";

// 东八区。/ The board's zone.
const TZ = "Asia/Shanghai";

// 一条快照条目的形状，与 `TaskSnapshot.items` 同形。/ One row, the shape the snapshot holds.
type Row = { text: string; due: string | null; allDay: boolean; done: boolean };

// 东八区的某一刻：UTC 减八小时算出来，容器时区不参与。
// One moment in UTC+8, computed by subtracting eight hours from UTC so the container's zone stays out.
function at(month: number, day: number, hour: number, minute: number): number {
  return Date.UTC(2026, month - 1, day, hour - 8, minute);
}

// 带时刻的一条；到期写法自带偏移，`Date.parse` 不必猜时区。
// A timed row; the offset in its due string keeps `Date.parse` from guessing a zone.
function timed(text: string, due: string): Row {
  return { text, due, allDay: false, done: false };
}

test("带时刻：提前 10 分钟才出现，当天 23:59 仍在，次日消失", () => {
  const rows: Row[] = [timed("吃藥", "2026-12-14T19:00:00+08:00")];

  // 18:49 还没到提前量：一条都没有，标题不带项数。
  // 18:49 is still ahead of the lead time, so nothing shows and the heading carries no count.
  assert.deepEqual(taskPlan(rows, at(12, 14, 18, 49), TZ), { heading: "今日", shown: [], remaining: 0 });

  // 18:50 恰好是提前量那一刻，算出现，文案是该时区的 HH:mm。
  // 18:50 is exactly the lead time, so it shows with the zone's own HH:mm.
  const edge = taskPlan(rows, at(12, 14, 18, 50), TZ);
  assert.deepEqual(edge.shown, [{ text: "吃藥", done: false, due: "19:00", state: "soon" }]);
  assert.equal(edge.heading, "今日 · 1 项");
  assert.equal(edge.remaining, 0);

  // 18:59 到期前一分钟仍为 soon；19:00 整到点即 overdue。
  // At 18:59 it is still before the deadline (soon); at 19:00 sharp it turns overdue.
  assert.deepEqual(taskPlan(rows, at(12, 14, 18, 59), TZ).shown, [{ text: "吃藥", done: false, due: "19:00", state: "soon" }]);
  assert.deepEqual(taskPlan(rows, at(12, 14, 19, 0), TZ).shown, [{ text: "吃藥", done: false, due: "19:00", state: "overdue" }]);

  // 当天逾期继续显示，一直到 23:59。/ Late on the due day it stays, right up to 23:59.
  assert.deepEqual(taskPlan(rows, at(12, 14, 23, 59), TZ).shown, [{ text: "吃藥", done: false, due: "19:00", state: "overdue" }]);

  // 跨天逾期自动消失。/ Expired on an earlier day, gone.
  assert.deepEqual(taskPlan(rows, at(12, 15, 0, 0), TZ), { heading: "今日", shown: [], remaining: 0 });
});

test("全天：当天 0 点出现，前一天 23:59 不出现，文案是「今天」", () => {
  const rows: Row[] = [{ text: "交房租", due: "2026-12-14", allDay: true, done: false }];

  assert.deepEqual(taskPlan(rows, at(12, 13, 23, 59), TZ), { heading: "今日", shown: [], remaining: 0 });

  const midnight = taskPlan(rows, at(12, 14, 0, 0), TZ);
  assert.deepEqual(midnight.shown, [{ text: "交房租", done: false, due: "今天" }]);
  assert.equal("state" in midnight.shown[0]!, false);
  assert.equal(midnight.heading, "今日 · 1 项");

  // 当天结束前一直在；次日 0 点就不在了。全天项是「哪天」，不是「那一刻」。
  // It stays until the day ends and is gone at the next midnight: an all-day row is a day, not a moment.
  assert.equal(taskPlan(rows, at(12, 14, 23, 59), TZ).shown.length, 1);
  assert.equal(taskPlan(rows, at(12, 15, 0, 0), TZ).shown.length, 0);
});

test("无日期：任何时刻都在，到期文案为空", () => {
  const rows: Row[] = [{ text: "想想办法", due: null, allDay: false, done: false }];

  for (const now of [at(12, 14, 0, 0), at(12, 14, 12, 0), at(12, 15, 23, 59)]) {
    assert.deepEqual(taskPlan(rows, now, TZ).shown, [{ text: "想想办法", done: false, due: "" }]);
    assert.equal("state" in taskPlan(rows, now, TZ).shown[0]!, false);
  }
});

test("已完成：勾掉的不进计划", () => {
  const rows: Row[] = [
    { text: "已勾", due: null, allDay: false, done: true },
    timed("没勾", "2026-12-14T19:00:00+08:00"),
  ];

  const plan = taskPlan(rows, at(12, 14, 19, 0), TZ);
  assert.deepEqual(
    plan.shown.map((row) => row.text),
    ["没勾"],
  );
  assert.equal(plan.remaining, 0);

  // 全勾掉就等于一条都没有。/ Everything ticked is the same as no rows at all.
  assert.deepEqual(taskPlan([rows[0]!], at(12, 14, 19, 0), TZ), { heading: "今日", shown: [], remaining: 0 });
});

test("排序：时刻升序 → 全天 → 无日期，五条全显示", () => {
  // 五条：两条时刻（故意倒着给）、一条全天、两条无日期。
  // Five rows: two timed ones given in reverse, one all-day and two without a date.
  const rows: Row[] = [
    { text: "无日期甲", due: null, allDay: false, done: false },
    timed("晚八", "2026-12-14T20:00:00+08:00"),
    { text: "全天", due: "2026-12-14", allDay: true, done: false },
    timed("早八", "2026-12-14T08:00:00+08:00"),
    { text: "无日期乙", due: null, allDay: false, done: false },
  ];

  const plan = taskPlan(rows, at(12, 14, 21, 0), TZ);
  assert.deepEqual(
    plan.shown.map((row) => row.text),
    ["早八", "晚八", "全天", "无日期甲", "无日期乙"],
  );
  assert.deepEqual(
    plan.shown.map((row) => row.due),
    ["08:00", "20:00", "今天", "", ""],
  );
  // 21:00 时两条带时刻的都已到期 → overdue；全天、无日期不带 state。
  // At 21:00 both timed rows are past due → overdue; all-day and undated rows carry no state.
  assert.deepEqual(
    plan.shown.map((row) => row.state),
    ["overdue", "overdue", undefined, undefined, undefined],
  );
  assert.equal("state" in plan.shown[2]!, false);
  assert.equal("state" in plan.shown[3]!, false);
  assert.equal("state" in plan.shown[4]!, false);
  assert.equal(plan.shown.length, 5);
  assert.equal(plan.remaining, 0);
  assert.equal(plan.heading, "今日 · 5 项");

  // 无日期之间保持采集顺序，全天排在时刻之后、无日期之前。
  // Undated rows keep the collection order; the all-day row sits after the timed ones and before them.
  const ordered = taskPlan([rows[0]!, rows[2]!, rows[4]!], at(12, 14, 21, 0), TZ);
  assert.deepEqual(
    ordered.shown.map((row) => row.text),
    ["全天", "无日期甲", "无日期乙"],
  );
  assert.equal(ordered.remaining, 0);

  // 同一天同一刻的两条，按采集顺序。/ Two rows at the same moment keep the collection order.
  const sameMoment = taskPlan(
    [timed("后采", "2026-12-14T20:00:00+08:00"), timed("先采", "2026-12-14T20:00:00+08:00")],
    at(12, 14, 21, 0),
    TZ,
  );
  assert.deepEqual(
    sameMoment.shown.map((row) => row.text),
    ["后采", "先采"],
  );
});

test("空输入：标题是「今日」，没有行也没有剩余", () => {
  assert.deepEqual(taskPlan([], at(12, 14, 21, 0), TZ), { heading: "今日", shown: [], remaining: 0 });
});

test("planFromSnapshot：未超时无后缀，超时带后缀，边界那一刻算新", () => {
  const rows: Row[] = [timed("吃藥", "2026-12-14T19:00:00+08:00")];
  const now = at(12, 14, 19, 0);
  const fresh: TaskSnapshot = { collectedAt: now - 1, listName: null, items: rows };

  // 刚采回来：与 taskPlan 逐字相同。/ Just collected: byte for byte what taskPlan gives.
  assert.deepEqual(planFromSnapshot(fresh, now, TZ), taskPlan(rows, now, TZ));

  // 边界：恰好 STALE_MS，仍算新。/ On the boundary, exactly STALE_MS old, still fresh.
  const edge: TaskSnapshot = { ...fresh, collectedAt: now - STALE_MS };
  assert.deepEqual(planFromSnapshot(edge, now, TZ), taskPlan(rows, now, TZ));
  assert.equal(planFromSnapshot(edge, now, TZ).heading, "今日 · 1 项");

  // 多一毫秒就过期：只追加后缀，前缀不动。/ One millisecond past it is stale: suffix only, prefix kept.
  const stale: TaskSnapshot = { ...fresh, collectedAt: now - STALE_MS - 1 };
  assert.deepEqual(planFromSnapshot(stale, now, TZ), {
    heading: "今日 · 1 项（数据过期）",
    shown: [{ text: "吃藥", done: false, due: "19:00", state: "overdue" }],
    remaining: 0,
  });

  // 空计划同样带后缀：过期跟数据空不空无关。/ An empty plan gains it too: stale is about the clock.
  const emptyStale: TaskSnapshot = { ...fresh, items: [], collectedAt: now - STALE_MS - 1 };
  assert.deepEqual(planFromSnapshot(emptyStale, now, TZ), { heading: "今日（数据过期）", shown: [], remaining: 0 });
});
