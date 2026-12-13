/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：lunar.ts 的宿主测试：农历查表锚点与闰月、二十四节气的数量与逐年核对的具体日期、
 * 表格化伊斯兰历的斋月/开斋节/古尔邦节、覆盖表优先，以及一行文案的优先级、两项上限、
 * 倒数窗口与拼装。不联网、不读系统时区，全部喂固定年月日。
 *
 * English: Host tests for lunar.ts: the lunar table's anchors and leap months, the 24 solar terms
 * by count and by the exact days they land on, the tabular Islamic Ramadan / Eid al-Fitr /
 * Eid al-Adha, override precedence, and the line's priority, two-item cap, countdown window and
 * joining. No network, no host time zone; every case feeds fixed year/month/day values.
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  ISLAMIC_OVERRIDES,
  almanacFor,
  almanacSegments,
  almanacText,
  islamicDay,
  islamicDayWithOverrides,
  lunarLabel,
  solarTermOn,
  solarTerms,
  toLunar,
  type IslamicDay,
  type SolarTerm,
} from "../src/render/lunar.js";

// 日序号：只用于本测试里找斋月首日与算间隔。/ Day numbers, used here to find Ramadan's first day.
const DAY_MS = 86_400_000;
const dayNumber = (year: number, month: number, day: number): number =>
  Math.floor(Date.UTC(year, month - 1, day) / DAY_MS);

// 某公历年里伊斯兰斋月的第一天。/ The first day of Ramadan inside one Gregorian year.
function firstRamadanDay(year: number): string {
  for (let value = dayNumber(year, 1, 1); ; value += 1) {
    const date = new Date(value * DAY_MS);
    const state = islamicDay(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate());
    if (state.kind === "ramadan" && state.day === 1) return date.toISOString().slice(0, 10);
  }
}

test("农历：五个春节锚点都是正月初一 / lunar: the five Spring Festival anchors are all 1/1", () => {
  const anchors = [
    [2023, 1, 22],
    [2024, 2, 10],
    [2025, 1, 29],
    [2026, 2, 17],
    [2027, 2, 6],
  ] as const;
  for (const [year, month, day] of anchors) {
    const lunar = toLunar(year, month, day);
    assert.deepEqual(lunar, { year, month: 1, day: 1, leap: false }, `${year}-${month}-${day}`);
    assert.equal(lunarLabel(lunar!), "正月初一");
  }
  // 前一天必定还是上一年的腊月，不是正月。/ The eve still belongs to the previous lunar year.
  assert.equal(toLunar(2026, 2, 16)?.year, 2025);
  assert.equal(toLunar(2026, 2, 16)?.month, 12);
});

test("农历：闰二月、闰六月、闰五月都打上闰标 / lunar: leap months carry the 闰 flag", () => {
  assert.deepEqual(toLunar(2023, 3, 22), { year: 2023, month: 2, day: 1, leap: true });
  assert.deepEqual(toLunar(2023, 4, 20), { year: 2023, month: 3, day: 1, leap: false });
  assert.deepEqual(toLunar(2025, 7, 25), { year: 2025, month: 6, day: 1, leap: true });
  assert.deepEqual(toLunar(2028, 6, 25), { year: 2028, month: 5, day: 3, leap: true });
  // 闰月的日序与平月同号，靠 leap 区分。/ The leap month shares the number, `leap` tells them apart.
  assert.equal(toLunar(2025, 8, 22)?.month, 6);
  assert.equal(toLunar(2025, 8, 22)?.leap, true);
  assert.equal(toLunar(2025, 8, 23)?.month, 7);
  assert.equal(toLunar(2025, 8, 23)?.leap, false);
});

test("农历：中秋三年都落在八月十五 / lunar: three Mid-Autumn days are all 8/15", () => {
  for (const [year, month, day] of [
    [2024, 9, 17],
    [2025, 10, 6],
    [2026, 9, 25],
  ] as const) {
    assert.deepEqual(toLunar(year, month, day), { year, month: 8, day: 15, leap: false });
  }
});

test("农历：越界与非法日期返回 null，不抛 / lunar: out-of-range and invalid days yield null", () => {
  assert.equal(toLunar(1899, 12, 31), null);
  assert.equal(toLunar(1900, 1, 30), null);
  assert.equal(toLunar(2101, 1, 1), null);
  assert.equal(toLunar(2026, 2, 30), null);
  assert.equal(toLunar(2026, 13, 1), null);
  // 表的两个端点。/ Both ends of the table.
  assert.deepEqual(toLunar(1900, 1, 31), { year: 1900, month: 1, day: 1, leap: false });
  assert.deepEqual(toLunar(2100, 12, 31), { year: 2100, month: 12, day: 1, leap: false });
});

test("农历：月名用冬月腊月，日名不写廿十 / lunar: month names use 冬月/腊月 and day 20 is 二十", () => {
  assert.equal(lunarLabel({ year: 2026, month: 11, day: 3, leap: false }), "冬月初三");
  assert.equal(lunarLabel({ year: 2025, month: 6, day: 1, leap: true }), "闰六月初一");
  assert.equal(lunarLabel({ year: 2026, month: 12, day: 8, leap: false }), "腊月初八");
  assert.equal(lunarLabel({ year: 2026, month: 12, day: 23, leap: false }), "腊月廿三");
  assert.equal(lunarLabel({ year: 2026, month: 12, day: 20, leap: false }), "腊月二十");
  assert.equal(lunarLabel({ year: 2026, month: 1, day: 10, leap: false }), "正月初十");
  assert.equal(lunarLabel({ year: 2026, month: 1, day: 30, leap: false }), "正月三十");
  assert.equal(lunarLabel({ year: 2026, month: 1, day: 19, leap: false }), "正月十九");
});

test("节气：2026 年 24 个，按月递增并跨满 12 个月 / terms: 24 in 2026, ordered and spanning 12 months", () => {
  const terms = solarTerms(2026);
  assert.equal(terms.length, 24);
  assert.deepEqual(
    terms.map((entry) => entry.term),
    [
      "小寒", "大寒", "立春", "雨水", "惊蛰", "春分", "清明", "谷雨",
      "立夏", "小满", "芒种", "夏至", "小暑", "大暑", "立秋", "处暑",
      "白露", "秋分", "寒露", "霜降", "立冬", "小雪", "大雪", "冬至",
    ],
  );
  assert.deepEqual([...new Set(terms.map((entry) => entry.month))], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  for (let index = 1; index < terms.length; index += 1) {
    const previous = terms[index - 1];
    const current = terms[index];
    assert.ok(
      current.month > previous.month || (current.month === previous.month && current.day > previous.day),
      `${previous.term} 应早于 ${current.term} / ${previous.term} must precede ${current.term}`,
    );
  }
});

test("节气：六个年份的夏至 / 冬至 / 春分都是具体某天 / terms: exact solstice and equinox days", () => {
  const table: readonly [SolarTerm, readonly (readonly [number, number, number])[]][] = [
    ["夏至", [[2022, 6, 21], [2023, 6, 21], [2024, 6, 21], [2025, 6, 21], [2026, 6, 21], [2027, 6, 21]]],
    ["冬至", [[2022, 12, 22], [2023, 12, 22], [2024, 12, 21], [2025, 12, 21], [2026, 12, 22], [2027, 12, 22]]],
    ["春分", [[2022, 3, 20], [2023, 3, 21], [2024, 3, 20], [2025, 3, 20], [2026, 3, 20], [2027, 3, 21]]],
  ];
  for (const [term, days] of table) {
    for (const [year, month, day] of days) {
      const entry = solarTerms(year).find((candidate) => candidate.term === term);
      assert.ok(entry, `${year} 缺 ${term} / ${year} has no ${term}`);
      assert.deepEqual({ month: entry.month, day: entry.day }, { month, day }, `${year} ${term}`);
    }
  }
});

test("节气：老的平均偏移算法算错的那几天必须对 / terms: the days the old mean-offset algorithm got wrong", () => {
  // 这些时刻都贴近日零点，平均偏移法（±1–2 小时）会整日错；视黄经算法不会。
  // These instants sit next to midnight, where a mean-offset fit (±1–2 h) slips a whole day and
  // the apparent-longitude solve does not.
  const exact: readonly [number, number, number, SolarTerm][] = [
    [2020, 12, 7, "大雪"],
    [2022, 2, 19, "雨水"],
    [2023, 6, 21, "夏至"],
    [2023, 10, 24, "霜降"],
    [2023, 11, 8, "立冬"],
    [2026, 6, 5, "芒种"],
    [2026, 12, 22, "冬至"],
  ];
  for (const [year, month, day, term] of exact) {
    assert.equal(solarTermOn(year, month, day), term, `${year}-${month}-${day} 应是 ${term}`);
  }
});

test("节气：solarTermOn 只在当天命中 / terms: solarTermOn hits that day only", () => {
  assert.equal(solarTermOn(2026, 12, 7), "大雪");
  assert.equal(solarTermOn(2026, 12, 8), null);
  assert.equal(solarTermOn(2026, 2, 18), "雨水");
  assert.equal(solarTermOn(2026, 2, 30), null);

  const termOn = (term: SolarTerm): [number, number] => {
    const entry = solarTerms(2026).find((candidate) => candidate.term === term)!;
    return [entry.month, entry.day];
  };
  for (const term of ["小寒", "春分", "夏至", "秋分", "冬至"] as const) {
    const [month, day] = termOn(term);
    assert.equal(solarTermOn(2026, month, day), term);
  }
});

test("伊斯兰：2026 斋月首日、开斋节、古尔邦节顺序正确 / Islamic: 2026's three days keep their order", () => {
  assert.deepEqual(islamicDay(2026, 2, 17), { kind: "ramadan", day: 1, days: 30 });
  assert.deepEqual(islamicDay(2026, 3, 18), { kind: "ramadan", day: 30, days: 30 });
  assert.deepEqual(islamicDay(2026, 3, 19), { kind: "eid_fitr" });
  assert.deepEqual(islamicDay(2026, 3, 20), { kind: "none" });
  assert.deepEqual(islamicDay(2026, 5, 26), { kind: "eid_adha" });
  assert.deepEqual(islamicDay(2026, 5, 27), { kind: "none" });

  // 斋月首日 < 开斋节 < 古尔邦节。/ Ramadan's first day, then Eid al-Fitr, then Eid al-Adha.
  assert.ok(dayNumber(2026, 2, 17) < dayNumber(2026, 3, 19));
  assert.ok(dayNumber(2026, 3, 19) < dayNumber(2026, 5, 26));
});

test("伊斯兰：斋月固定 30 天，第 31 天已结束 / Islamic: Ramadan is 30 days, the 31st day is over", () => {
  const state = islamicDay(2026, 2, 17) as Extract<IslamicDay, { kind: "ramadan" }>;
  assert.equal(state.days, 30);
  // 2026-02-17 起第 30 天是 2026-03-18，次日开斋节。/ Day 30 from 2026-02-17 is 2026-03-18; Eid the day after.
  assert.deepEqual(islamicDay(2026, 3, 18), { kind: "ramadan", day: 30, days: 30 });
  assert.equal(islamicDay(2026, 3, 19).kind, "eid_fitr");
  assert.equal(islamicDay(2026, 3, 20).kind, "none");
});

test("伊斯兰：相邻两年斋月首日相差 354 或 355 天 / Islamic: neighbouring Ramadan starts differ by 354 or 355 days", () => {
  const starts = [2026, 2027, 2028, 2029].map(firstRamadanDay);
  for (let index = 1; index < starts.length; index += 1) {
    const [py, pm, pd] = starts[index - 1].split("-").map(Number);
    const [cy, cm, cd] = starts[index].split("-").map(Number);
    const gap = dayNumber(cy, cm, cd) - dayNumber(py, pm, pd);
    assert.ok(gap === 354 || gap === 355, `${starts[index - 1]} → ${starts[index]} 相差 ${gap} 天`);
  }
});

test("伊斯兰：算法越界不抛，非法日期给 none / Islamic: invalid dates yield none instead of throwing", () => {
  assert.deepEqual(islamicDay(2026, 2, 30), { kind: "none" });
  assert.deepEqual(islamicDay(2026, 0, 0), { kind: "none" });
  assert.doesNotThrow(() => islamicDay(9999, 12, 31));
});

test("伊斯兰：覆盖表命中时覆盖算法（用测试自造的表）/ Islamic: a hit in the override table beats the algorithm", () => {
  // 自造表：把斋月起点挪到 2026-02-20，再单独验显式的开斋节与古尔邦节。
  // A self-made table: Ramadan starts 2026-02-20; explicit Eids are checked separately.
  const startOnly = { 2026: { ramadanStart: "2026-02-20" } };

  assert.deepEqual(islamicDayWithOverrides(startOnly, 2026, 2, 20), { kind: "ramadan", day: 1, days: 30 });
  assert.deepEqual(islamicDayWithOverrides(startOnly, 2026, 3, 20), { kind: "ramadan", day: 29, days: 30 });
  assert.deepEqual(islamicDayWithOverrides(startOnly, 2026, 3, 21), { kind: "ramadan", day: 30, days: 30 });
  // 覆盖的斋月起 30 天，下一天即开斋节。/ 30 days from the override's start, the next day is Eid al-Fitr.
  assert.deepEqual(islamicDayWithOverrides(startOnly, 2026, 3, 22), { kind: "eid_fitr" });
  // 算法说 2026-03-19 是开斋节，覆盖表的斋月区间把它改回斋月第 28 天。
  // The algorithm calls 2026-03-19 Eid al-Fitr; the override's interval makes it Ramadan's 28th day.
  assert.deepEqual(islamicDayWithOverrides(startOnly, 2026, 3, 19), { kind: "ramadan", day: 28, days: 30 });
  // 显式的开斋节与古尔邦节直接生效，且压过区间推导。
  // The explicit Eid days take effect as given, and they beat the interval derivation.
  assert.deepEqual(
    islamicDayWithOverrides({ 2026: { ramadanStart: "2026-02-20", eidFitr: "2026-03-21" } }, 2026, 3, 21),
    { kind: "eid_fitr" },
  );
  assert.deepEqual(islamicDayWithOverrides({ 2026: { eidFitr: "2026-03-25" } }, 2026, 3, 25), {
    kind: "eid_fitr",
  });
  assert.deepEqual(islamicDayWithOverrides({ 2026: { eidAdha: "2026-06-01" } }, 2026, 6, 1), {
    kind: "eid_adha",
  });
  // 算法结果本身仍是 2026-03-19 开斋节、2026-05-26 古尔邦节，说明覆盖表没污染生产表。
  // The algorithmic dates stand unchanged, so the self-made table never touched production.
  assert.deepEqual(islamicDay(2026, 3, 19), { kind: "eid_fitr" });
  assert.deepEqual(islamicDay(2026, 5, 26), { kind: "eid_adha" });
  assert.deepEqual(Object.keys(ISLAMIC_OVERRIDES), []);
});

test("文案：节日 > 斋月 > 节气 > 倒数 / line: festivals, then Ramadan, then terms, then countdown", () => {
  // 春节与斋月首日同日，节日占第一项。/ Spring Festival and Ramadan's first day tie; the festival wins.
  assert.deepEqual(almanacFor(2026, 2, 17).items, ["春节", "斋月第一天"]);
  // 斋月在节气之前。/ Ramadan comes before the day's term.
  assert.deepEqual(almanacFor(2026, 2, 18).items, ["斋月第 2 天", "雨水"]);
  // 节气在倒数之前。/ The term comes before the countdown.
  assert.deepEqual(almanacFor(2026, 12, 7).items, ["大雪", "距圣诞节 18 天"]);
  // 只有倒数。/ Countdown alone.
  assert.deepEqual(almanacFor(2026, 12, 13).items, ["距圣诞节 12 天"]);
});

test("文案：斋月内不重复念开斋节 / line: no Eid al-Fitr countdown inside Ramadan", () => {
  // 2026 斋月 02-17 … 03-18，开斋节 03-19：旧代码会在斋月里并排说「斋月第 N 天」与「距开斋节 M 天」。
  // 2026's Ramadan runs 02-17 … 03-18 with Eid on 03-19; the old line said both「斋月第 N 天」and
  // 「距开斋节 M 天」on the same day.
  for (const day of [17, 18]) {
    const items = almanacFor(2026, 3, day).items;
    assert.ok(!items.some((item) => item.includes("距开斋节")), `2026-03-${day} 不该有开斋节倒数`);
  }
  assert.deepEqual(almanacFor(2026, 3, 14).items, ["斋月第 26 天"]);
  assert.deepEqual(almanacFor(2026, 3, 18).items, ["斋月最后一天"]);
  assert.deepEqual(almanacFor(2026, 2, 17).items, ["春节", "斋月第一天"]);
  // 开斋节当天报节日本身，不报「距自己 0 天」。/ Eid itself names the festival, never a 0-day countdown.
  assert.deepEqual(almanacFor(2026, 3, 19).items, ["开斋节"]);
  // 斋月外照常倒数其他节日；开斋节永远在斋月首日后第 30 天，所以斋月外它已落在 30 天窗口之外。
  // Outside Ramadan other countdowns still show; Eid always sits 30 days after Ramadan's first
  // day, so from outside Ramadan it is already beyond the 30-day window.
  assert.deepEqual(almanacFor(2026, 2, 16).items, ["除夕", "距春节 1 天"]);
  assert.deepEqual(almanacFor(2026, 5, 16).items, ["距古尔邦节 10 天"]);
});

test("文案：同日多个节日用顿号并入一项 / line: same-day festivals share one 、-joined item", () => {
  // 2020-10-01 国庆节与中秋节同日。/ 2020-10-01 is both National Day and Mid-Autumn.
  assert.deepEqual(almanacFor(2020, 10, 1).items, ["国庆节、中秋节"]);
});

test("文案：最多两项，第三项被丢掉 / line: at most two items, the third is dropped", () => {
  // 2023-06-21 夏至且距端午 1 天，古尔邦节 7 天外的那一条被第三项上限丢掉；06-22 端午。
  // 2023-06-21 is 夏至 with 端午 one day off; the Eid al-Adha countdown is dropped by the cap.
  assert.deepEqual(almanacFor(2023, 6, 21).items, ["夏至", "距端午节 1 天"]);
  assert.deepEqual(almanacFor(2023, 6, 22).items, ["端午节", "距古尔邦节 6 天"]);
  assert.deepEqual(almanacFor(2023, 6, 23).items, ["距古尔邦节 5 天"]);
  assert.deepEqual(almanacFor(2023, 6, 28).items, ["古尔邦节"]);
  // 2026-02-18 三样都命中（斋月、雨水、距元宵节 13 天），只留前两项。
  // 2026-02-18 hits three (Ramadan, 雨水, 13 days to 元宵节); only the first two survive.
  assert.equal(almanacFor(2026, 2, 18).items.length, 2);
  assert.equal(almanacFor(2026, 3, 3).items[0], "元宵节");
});

test("文案：倒数只在 1–30 天窗口内出现 / line: the countdown shows only inside the 1–30 day window", () => {
  assert.deepEqual(almanacFor(2026, 11, 24).items, []);
  assert.deepEqual(almanacFor(2026, 11, 25).items, ["距圣诞节 30 天"]);
  assert.deepEqual(almanacFor(2026, 12, 24).items, ["平安夜", "距圣诞节 1 天"]);
  // 节日当天不出现「距自己 0 天」。/ The festival day itself never says "0 days to itself".
  assert.deepEqual(almanacFor(2026, 12, 25).items, ["圣诞节", "距元旦 7 天"]);
});

test("文案：农历节日、伊斯兰节日与除夕 / line: lunar festivals, Islamic festivals and 除夕", () => {
  assert.deepEqual(almanacFor(2026, 9, 25).items, ["中秋节", "距国庆节 6 天"]);
  assert.equal(almanacFor(2026, 2, 10).items[0], "小年");
  assert.deepEqual(almanacFor(2026, 2, 16).items, ["除夕", "距春节 1 天"]);
  assert.deepEqual(almanacFor(2026, 3, 19).items, ["开斋节"]);
  assert.equal(almanacFor(2026, 5, 26).items[0], "古尔邦节");
  assert.equal(almanacFor(2026, 1, 1).items[0], "元旦");
  assert.equal(almanacFor(2026, 12, 25).items[0], "圣诞节");
});

test("文案：闰月里不算过节 / line: a leap month never holds a festival", () => {
  // 2023-02-21 是二月初二（龙抬头）。/ 2023-02-21 is 2/2, 龙抬头.
  assert.deepEqual(almanacFor(2023, 2, 21).items, ["龙抬头"]);
  // 2023-03-23 是闰二月初二，同样月日但不算节。/ 2023-03-23 is leap 2/2: same numbers, no festival.
  assert.equal(toLunar(2023, 3, 23)?.leap, true);
  assert.ok(!almanacFor(2023, 3, 23).items.some((item) => item.includes("龙抬头")));
});

test("文案：农历为空串时照算其余项 / line: an empty lunar label leaves the items alone", () => {
  const outside = almanacFor(2101, 1, 1);
  assert.equal(outside.lunar, "");
  assert.deepEqual(outside.items, ["元旦"]);
  assert.equal(almanacText(outside), "元旦");

  const invalid = almanacFor(2026, 2, 30);
  assert.deepEqual(invalid, { lunar: "", items: [] });
});

test("文案：almanacText 的拼装与空集 / line: almanacText joins with · and survives empty input", () => {
  assert.equal(almanacText({ lunar: "冬月初三", items: ["大雪", "距圣诞节 12 天"] }), "冬月初三 · 大雪 · 距圣诞节 12 天");
  assert.equal(almanacText({ lunar: "冬月初三", items: ["大雪"] }), "冬月初三 · 大雪");
  assert.equal(almanacText({ lunar: "", items: ["大雪"] }), "大雪");
  assert.equal(almanacText({ lunar: "冬月初三", items: [] }), "冬月初三");
  assert.equal(almanacText({ lunar: "", items: [] }), "");
  // 真实一日的端到端。/ One real day, end to end.
  assert.equal(almanacText(almanacFor(2026, 12, 13)), "冬月初五 · 距圣诞节 12 天");
  assert.equal(almanacText(almanacFor(2026, 12, 7)), "十月廿九 · 大雪 · 距圣诞节 18 天");
});

test("分段：农历段在前、节日与斋月加重、倒数不加重 / segments: lunar first, light countdowns", () => {
  assert.deepEqual(almanacSegments({ lunar: "冬月初三", items: ["大雪", "距圣诞节 12 天"] }), [
    { text: "冬月初三", bold: false },
    { text: "大雪", bold: true },
    { text: "距圣诞节 12 天", bold: false },
  ]);
  // 真实一日的端到端：农历轻、节气重、倒数轻。/ One real day end to end.
  assert.deepEqual(almanacSegments(almanacFor(2026, 12, 7)), [
    { text: "十月廿九", bold: false },
    { text: "大雪", bold: true },
    { text: "距圣诞节 18 天", bold: false },
  ]);
  assert.deepEqual(almanacSegments(almanacFor(2026, 12, 13)), [
    { text: "冬月初五", bold: false },
    { text: "距圣诞节 12 天", bold: false },
  ]);
  // 节日段与斋月段都加重。/ Festivals and Ramadan both paint bold.
  assert.deepEqual(almanacSegments({ lunar: "冬月初三", items: ["圣诞节"] }), [
    { text: "冬月初三", bold: false },
    { text: "圣诞节", bold: true },
  ]);
  assert.deepEqual(almanacSegments({ lunar: "", items: ["斋月第 2 天"] }), [{ text: "斋月第 2 天", bold: true }]);
  // 空集与只有农历。/ Empty input and lunar only.
  assert.deepEqual(almanacSegments({ lunar: "", items: [] }), []);
  assert.deepEqual(almanacSegments({ lunar: "冬月初三", items: [] }), [{ text: "冬月初三", bold: false }]);
});
