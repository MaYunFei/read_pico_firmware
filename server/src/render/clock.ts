/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：服务端与设备时钟快照/今日任务计划之间的共享类型；旧的 Skia 看板渲染已随设备端自绘删除，
 * 本文件只留类型。
 *
 * English: Shared types between the server and the device clock snapshot / today's task plan; the
 * old Skia board rendering is gone with device-side self-drawing, so this file keeps types only.
 *
 * 冻结：只放类型，不再在这里加绘制、取数或版式代码（设备端自绘在
 * `main/canvas/clock_board_layout.c`）。
 * Frozen: Types only; never add drawing, fetching or layout code here again (device-side
 * self-drawing lives in `main/canvas/clock_board_layout.c`).
 */

import type { WeatherSymbol } from "../weather.js";

/// 看板要画的天气：温度、当日区间、中文短句、符号与地名。
/// The weather the board paints: temperature, daily range, Chinese summary, symbol and place.
export interface ClockWeather {
  /// 当前温度（°C，整数）。/ Current temperature in whole °C.
  temperature: number;
  /// 当日最高（°C，整数）。/ Daily high in whole °C.
  high: number;
  /// 当日最低（°C，整数）。/ Daily low in whole °C.
  low: number;
  /// 中文短句，如「小雨」。/ Chinese summary such as 小雨.
  code: string;
  /// 图形名；渲染层按名字画矢量图形。/ The art name; the renderer draws the vector art from it.
  symbol: WeatherSymbol;
  /// 地名 / place name.
  place: string;
}

/// 今日任务的提醒状态：到期前窗口内「即将到期」，到期及之后「已逾期」。
/// Reminder state for a today's task: "soon" inside the pre-deadline window, "overdue" from the deadline on.
export type ClockTaskState = "soon" | "overdue";

/// 某一条今日任务。/ One of today's tasks.
export interface ClockTask {
  text: string;
  done: boolean;
  /// 到期文案，已格式化（如「今天」「12-15」）；空串则不画。/ Already formatted; empty hides it.
  due: string;
  /// 提醒状态；普通行省略。/ Reminder state; omitted for ordinary rows.
  state?: ClockTaskState;
}

/// 今日任务计划：标题、要画的行、其余计数；行数由排版按高度再砍。
/// Today's plan: the heading, the rows to paint and the count of the rest; the layout trims again.
export interface ClockTaskPlan {
  /// 小标题，如「今日 · 3 项」，项数是总数。/ The heading, for example「今日 · 3 项」; the count is the total.
  heading: string;
  /// 准备画的行；实际画几行由排版按高度定。
  /// The rows to paint; how many actually fit is the layout's decision.
  shown: ClockTask[];
  /// 超出的条数；0 表示没有。/ How many rows are left; 0 means none.
  remaining: number;
}
