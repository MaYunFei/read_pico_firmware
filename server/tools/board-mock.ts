/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：命令行样张工具：把看板渲染管线的真实结果写成 1216×684 PNG，改版式或调字号之前先看效果，
 * 不必改代码、不必烧固件。本文件只解析参数、造输入、调 `paintClockBoard()` 与 `frameToPng()`、
 * 写一个文件；不联网、不读配置、不画自己的版式。
 *
 * English: The command-line mock: writes the board pipeline's real output as a 1216x684 PNG so a
 * layout or size change can be looked at before touching code or flashing a device. This file only
 * parses arguments, builds the input, calls `paintClockBoard()` and `frameToPng()`, and writes one
 * file; no network, no config, no layout of its own.
 *
 * 冻结：出图只走项目自己的管线，本文件不写字形与坐标；参数缺省写到当前目录的 board.png。
 * Frozen: Paint through the project's own pipeline only, with no glyph or coordinate in this file;
 * default the output to board.png in the current directory.
 */

import { writeFile } from "node:fs/promises";

import { CLOCK_BOARD, paintClockBoard } from "../src/render/clock.js";
import type { ClockBoardInput, ClockTask } from "../src/render/clock.js";
import { almanacFor, almanacSegments, almanacText } from "../src/render/lunar.js";
import { frameToPng } from "../src/server/preview.js";
import type { WeatherSymbol } from "../src/weather.js";

// 时区固定东八区；与 `ClockBoardInput.timezone` 的约定一致，样张不接受别的时区。
// The zone is UTC+8, matching the `ClockBoardInput.timezone` contract; no other zone is offered.
const TIMEZONE = "Asia/Shanghai";
// 东八区相对 UTC 的毫秒偏移，用于把此刻折算成东八区的日历日。
// The UTC+8 offset in milliseconds, used to reduce the current instant to a UTC+8 calendar day.
const ZONE_OFFSET_MS = 8 * 3_600_000;
// 缺省时刻与天气：默认样张就是「早上八点半、阴」这一屏。
// The default time and weather: the stock mock is the 08:30 overcast screen.
const DEFAULT_HOUR = 8;
const DEFAULT_MINUTE = 30;
const DEFAULT_WEATHER = "阴";
const DEFAULT_OUT = "board.png";
// `--weather` 的「无」：天气位留空，看板自己画「—」与「未知」。
// The `--weather` value 无: leaves the weather empty, so the board paints its own placeholder.
const NO_WEATHER = "无";

// 用法一行：参数不认识或值非法时原样打到 stderr。
// One usage line, written to stderr as is when an argument is unknown or a value is rejected.
const USAGE =
  "用法 / usage: node dist/tools/board-mock.js " +
  "[--date=YYYY-MM-DD] [--time=HH:MM] [--weather=晴|多云|阴|小雨|雪|雷|无] [--tasks=N] " +
  "[--no-almanac] [--no-clock] [--no-quote] [--out=路径] [--json]";

// 天气预设：中文名 → 符号与一组固定读数。样张只看版式，数值合常理即可，不联网。
// Weather presets: the Chinese name to its symbol and a fixed reading. The mock only needs a
// plausible set of numbers for the layout, so they are constant and nothing is fetched.
const WEATHER: ReadonlyMap<string, { temperature: number; high: number; low: number; code: string; symbol: WeatherSymbol }> =
  new Map([
    ["晴", { temperature: 26, high: 29, low: 18, code: "晴", symbol: "clear" }],
    ["多云", { temperature: 23, high: 26, low: 17, code: "多云", symbol: "partlyCloudy" }],
    ["阴", { temperature: 20, high: 23, low: 15, code: "阴", symbol: "cloudy" }],
    ["小雨", { temperature: 18, high: 20, low: 14, code: "小雨", symbol: "rain" }],
    ["雪", { temperature: -3, high: 0, low: -7, code: "雪", symbol: "snow" }],
    ["雷", { temperature: 24, high: 27, low: 21, code: "雷", symbol: "thunder" }],
  ]);

// 天气位的地名；样张不读配置，所以固定一个。/ The place name on the weather row; fixed, since
// the mock reads no config.
const PLACE = "北京";

// 示例任务：`--tasks=N` 取前 N 条；到期文案故意给两种宽度，好看出行内对齐。
// Sample tasks: `--tasks=N` takes the first N. The due labels deliberately differ in width so the
// row's alignment shows up in the mock.
const SAMPLE_TASKS: readonly ClockTask[] = [
  { text: "校对印刷样张", done: false, due: "今天" },
  { text: "整理本周笔记", done: false, due: "12-15" },
  { text: "给电池充电", done: false, due: "12-20" },
];

// 示例名言：固定一条，样张因此可复现。/ One fixed quote, which keeps the mock reproducible.
const SAMPLE_QUOTE = { text: "学而时习之，不亦说乎。", author: "孔子" } as const;

/* ---- 参数 / Arguments ---- */

// 东八区日历日的年月日。/ A UTC+8 calendar day as year, month and day.
interface DateParts {
  year: number;
  month: number;
  day: number;
}

// 一天内的时刻。/ A time of day.
interface TimeParts {
  hour: number;
  minute: number;
}

// 解析后的参数；`date` / `time` 为 null 表示用缺省值。
// The parsed arguments; a null `date` or `time` means the default is used.
interface Args {
  date: DateParts | null;
  time: TimeParts | null;
  weather: string;
  tasks: number;
  almanac: boolean;
  clock: boolean;
  quote: boolean;
  out: string;
  json: boolean;
}

// 解析结果：失败时带一句给人看的错误。/ The parse result, carrying a readable error on failure.
type Parsed = { ok: true; args: Args } | { ok: false; error: string };

// 不取值的开关。/ The switches that take no value.
const FLAGS: ReadonlySet<string> = new Set(["no-almanac", "no-clock", "no-quote", "json"]);

// `YYYY-MM-DD` → 东八区日历日；格式不对或日期不存在（13 月、2 月 30 日）返回 null。
// `YYYY-MM-DD` to a UTC+8 calendar day; a bad shape or a day that does not exist (month 13, 30
// February) yields null.
function parseDate(raw: string): DateParts | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(raw);
  if (match === null) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const rolled = new Date(Date.UTC(year, month - 1, day));
  // 日历回卷（如 2 月 30 日被推到下个月）说明这一天不存在。
  // A rollover (30 February pushed into the next month) means the day does not exist.
  if (rolled.getUTCFullYear() !== year || rolled.getUTCMonth() !== month - 1 || rolled.getUTCDate() !== day) {
    return null;
  }
  return { year, month, day };
}

// `HH:MM` → 时刻；小时或分钟越界返回 null。/ `HH:MM` to a time of day; an out-of-range field yields null.
function parseTime(raw: string): TimeParts | null {
  const match = /^(\d{2}):(\d{2})$/u.exec(raw);
  if (match === null) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return { hour, minute };
}

// `--tasks=N` 只收 0..3 的整数（看板最多画三条）。/ `--tasks=N` takes an integer in 0..3, all the board paints.
function parseTasks(raw: string): number | null {
  if (!/^\d+$/u.test(raw)) return null;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > SAMPLE_TASKS.length) return null;
  return value;
}

// 逐条吃掉 `--key=value` 与 `--flag`；认不出或值非法就带一句错误返回。
// Consumes `--key=value` and `--flag` one at a time; an unknown name or a rejected value returns an error line.
function parseArgs(argv: readonly string[]): Parsed {
  const args: Args = {
    date: null,
    time: null,
    weather: DEFAULT_WEATHER,
    tasks: 0,
    almanac: true,
    clock: true,
    quote: true,
    out: DEFAULT_OUT,
    json: false,
  };
  for (const raw of argv) {
    if (!raw.startsWith("--")) return { ok: false, error: `无法识别的参数 / unknown argument: ${raw}` };
    const body = raw.slice(2);
    const split = body.indexOf("=");
    const name = split < 0 ? body : body.slice(0, split);
    const value = split < 0 ? null : body.slice(split + 1);

    if (FLAGS.has(name)) {
      if (value !== null) return { ok: false, error: `--${name} 不带值 / takes no value` };
      if (name === "no-almanac") args.almanac = false;
      if (name === "no-clock") args.clock = false;
      if (name === "no-quote") args.quote = false;
      if (name === "json") args.json = true;
      continue;
    }

    if (value === null) return { ok: false, error: `--${name} 缺少值 / needs a value` };
    if (name === "date") {
      const date = parseDate(value);
      if (date === null) return { ok: false, error: `--date=${value} 不是 YYYY-MM-DD 或这一天不存在 / is not a real day` };
      args.date = date;
    } else if (name === "time") {
      const time = parseTime(value);
      if (time === null) return { ok: false, error: `--time=${value} 不是 00:00..23:59 / is not a time of day` };
      args.time = time;
    } else if (name === "weather") {
      if (value !== NO_WEATHER && !WEATHER.has(value)) {
        return { ok: false, error: `--weather=${value} 不认识 / is not one of 晴 多云 阴 小雨 雪 雷 无` };
      }
      args.weather = value;
    } else if (name === "tasks") {
      const tasks = parseTasks(value);
      if (tasks === null) return { ok: false, error: `--tasks=${value} 不是 0..3 的整数 / is not an integer in 0..3` };
      args.tasks = tasks;
    } else if (name === "out") {
      if (value.trim() === "") return { ok: false, error: "--out 不能为空 / must not be empty" };
      args.out = value;
    } else {
      return { ok: false, error: `无法识别的参数 / unknown argument: --${name}` };
    }
  }
  return { ok: true, args };
}

/* ---- 时间换算 / Time arithmetic ---- */

// 东八区的「今天」：此刻加八小时之后读 UTC 字段，宿主时区永远不参与。
// "Today" in UTC+8: read the UTC fields of the instant shifted by eight hours, so the host zone
// never takes part.
function todayInZone(now: number): DateParts {
  const shifted = new Date(now + ZONE_OFFSET_MS);
  return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate() };
}

// 东八区的年月日时分 → 毫秒。日期先当 UTC 算，再减八小时偏移，于是 `hour - 8` 允许为负并回卷到前一天，
// 00:30 仍然落在东八区当天的零点半；不用 `new Date("…T…")` 那种宿主时区语义。
// A UTC+8 date and time to milliseconds: take the day as UTC and subtract the eight-hour offset, so
// `hour - 8` may go negative and roll back a day and 00:30 still lands on the same local day. No
// host-zone semantics from `new Date("…T…")`.
function instantOf(date: DateParts, time: TimeParts): number {
  return Date.UTC(date.year, date.month - 1, date.day, time.hour - 8, time.minute);
}

// 补零的两位数字，只给 `--json` 与日志拼日期用。/ Two digits with a leading zero, for the date text.
function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/* ---- 出图 / Rendering ---- */

// 主流程：解析 → 造输入 → 画帧 → 编码 PNG → 写盘。返回进程退出码。
// The flow: parse, build the input, paint the frame, encode the PNG, write it. Returns the exit code.
async function main(): Promise<number> {
  const parsed = parseArgs(process.argv.slice(2));
  if (!parsed.ok) {
    process.stderr.write(`${parsed.error}\n${USAGE}\n`);
    return 2;
  }
  const { args } = parsed;

  const date = args.date ?? todayInZone(Date.now());
  const time = args.time ?? { hour: DEFAULT_HOUR, minute: DEFAULT_MINUTE };
  const now = instantOf(date, time);

  // 农历行：`--no-almanac` 时整行不传，看板据此不画（`--no-clock` 时照画，那正是设备走时的效果）。
  // The almanac line: omitted under `--no-almanac`, so the board paints none; it stays under
  // `--no-clock`, which is exactly how the device's own clock face looks.
  const almanac = args.almanac ? almanacFor(date.year, date.month, date.day) : null;
  const segments = almanac === null ? undefined : almanacSegments(almanac);

  const preset = args.weather === NO_WEATHER ? undefined : WEATHER.get(args.weather);
  const weather =
    preset === undefined
      ? null
      : { temperature: preset.temperature, high: preset.high, low: preset.low, code: preset.code, symbol: preset.symbol, place: PLACE };

  const shown = SAMPLE_TASKS.slice(0, args.tasks);
  const input: ClockBoardInput = {
    now,
    timezone: TIMEZONE,
    weather,
    quote: args.quote ? SAMPLE_QUOTE : null,
    plan: { heading: args.tasks === 0 ? "今日" : `今日 · ${args.tasks} 项`, shown, remaining: 0 },
    paintClock: args.clock,
    ...(segments === undefined ? {} : { almanac: segments }),
  };

  const frame = paintClockBoard(input);
  const png = await frameToPng(frame, "gray", CLOCK_BOARD.width, CLOCK_BOARD.height);
  await writeFile(args.out, png);

  if (args.json) {
    // 本次用的输入，便于和代码或真机对账。/ The inputs this run used, for comparing with code or a device.
    process.stdout.write(
      `${JSON.stringify(
        {
          date: `${date.year}-${pad2(date.month)}-${pad2(date.day)}`,
          time: `${pad2(time.hour)}:${pad2(time.minute)}`,
          now,
          paintClock: args.clock,
          almanac: almanac === null ? null : almanacText(almanac),
          weather: weather === null ? null : { code: weather.code, symbol: weather.symbol, temperature: weather.temperature },
          tasks: { count: shown.length, texts: shown.map((task) => task.text) },
          quote: args.quote ? SAMPLE_QUOTE.text : null,
          out: args.out,
        },
        null,
        2,
      )}\n`,
    );
  }

  process.stdout.write(`wrote ${args.out} (${png.length} bytes)\n`);
  return 0;
}

try {
  process.exitCode = await main();
} catch (error: unknown) {
  process.stderr.write(`样张生成失败 / mock failed: ${String(error)}\n`);
  process.exitCode = 1;
}
