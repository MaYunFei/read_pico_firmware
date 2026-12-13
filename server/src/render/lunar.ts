/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：农历、二十四节气与伊斯兰历的纯换算，以及把三者按优先级组装成看板那一行
 * （`冬月初三 · 大雪 · 距圣诞 12 天`）。只吃传入的年月日（东八区日历日），不画图、不联网、
 * 不碰文件、不读时钟。
 *
 * English: Pure conversions for the Chinese lunar calendar, the 24 solar terms and the tabular
 * Islamic calendar, plus the priority assembly of the dashboard's single almanac line. It reads
 * only the year/month/day passed in (a UTC+8 calendar day): no painting, no network, no files,
 * no clock.
 *
 * 冻结：只为看板那一行服务。不加宜忌、黄历、生肖与自定义节日；不读 `Date.now()`、不用系统时区；
 * 越界或非法日期返回 `null` / 空串，永不抛。
 * Frozen: Serves the dashboard line only. No almanac advice, zodiac or custom festivals; never
 * reads `Date.now()`, never uses the host time zone; out-of-range or invalid input yields `null`
 * or an empty string, never an exception.
 */

/* ---- 日期算术 / Date arithmetic ---- */

// 一天的毫秒数；日期算术只用它与 UTC，不碰本地时区。
// Milliseconds in a day; all date arithmetic uses it with UTC and never the host time zone.
const MS_PER_DAY = 86_400_000;

// 公历日 → 日序号（1970-01-01 为 0）。/ Gregorian date to a day number (1970-01-01 is 0).
function dayNumber(year: number, month: number, day: number): number {
  return Math.floor(Date.UTC(year, month - 1, day) / MS_PER_DAY);
}

// 日序号 → 公历日。/ Day number to a Gregorian date.
function dateOfDayNumber(value: number): { year: number; month: number; day: number } {
  const date = new Date(value * MS_PER_DAY);
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

// 当月天数；用于挡住 2 月 30 日这种输入。/ Days in a month, to reject input such as 30 February.
function monthLength(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

// 是真实存在的公历日吗。/ Whether this Gregorian date really exists.
function isRealDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (month < 1 || month > 12) return false;
  if (day < 1 || day > monthLength(year, month)) return false;
  return true;
}

/* ---- 农历查表 / Lunar table ---- */

// 1900–2100 每年一个 32 位字：bit16 是闰月的大小（1 = 30 天），bit15..bit4 是十二个平月的大小，
// bit3..bit0 是闰月月份（0 = 该年无闰月）。
// One 32-bit word per year, 1900-2100: bit16 marks a long leap month, bit15..bit4 the twelve
// regular months' lengths, bit3..bit0 the leap month (0 = the year has none).
const LUNAR_INFO: readonly number[] = [
  0x04bd8, 0x04ae0, 0x0a570, 0x054d5, 0x0d260, 0x0d950, 0x16554, 0x056a0, 0x09ad0, 0x055d2, // 1900-1909
  0x04ae0, 0x0a5b6, 0x0a4d0, 0x0d250, 0x1d255, 0x0b540, 0x0d6a0, 0x0ada2, 0x095b0, 0x14977, // 1910-1919
  0x04970, 0x0a4b0, 0x0b4b5, 0x06a50, 0x06d40, 0x1ab54, 0x02b60, 0x09570, 0x052f2, 0x04970, // 1920-1929
  0x06566, 0x0d4a0, 0x0ea50, 0x16a95, 0x05ad0, 0x02b60, 0x186e3, 0x092e0, 0x1c8d7, 0x0c950, // 1930-1939
  0x0d4a0, 0x1d8a6, 0x0b550, 0x056a0, 0x1a5b4, 0x025d0, 0x092d0, 0x0d2b2, 0x0a950, 0x0b557, // 1940-1949
  0x06ca0, 0x0b550, 0x15355, 0x04da0, 0x0a5b0, 0x14573, 0x052b0, 0x0a9a8, 0x0e950, 0x06aa0, // 1950-1959
  0x0aea6, 0x0ab50, 0x04b60, 0x0aae4, 0x0a570, 0x05260, 0x0f263, 0x0d950, 0x05b57, 0x056a0, // 1960-1969
  0x096d0, 0x04dd5, 0x04ad0, 0x0a4d0, 0x0d4d4, 0x0d250, 0x0d558, 0x0b540, 0x0b6a0, 0x195a6, // 1970-1979
  0x095b0, 0x049b0, 0x0a974, 0x0a4b0, 0x0b27a, 0x06a50, 0x06d40, 0x0af46, 0x0ab60, 0x09570, // 1980-1989
  0x04af5, 0x04970, 0x064b0, 0x074a3, 0x0ea50, 0x06b58, 0x05ac0, 0x0ab60, 0x096d5, 0x092e0, // 1990-1999
  0x0c960, 0x0d954, 0x0d4a0, 0x0da50, 0x07552, 0x056a0, 0x0abb7, 0x025d0, 0x092d0, 0x0cab5, // 2000-2009
  0x0a950, 0x0b4a0, 0x0baa4, 0x0ad50, 0x055d9, 0x04ba0, 0x0a5b0, 0x15176, 0x052b0, 0x0a930, // 2010-2019
  0x07954, 0x06aa0, 0x0ad50, 0x05b52, 0x04b60, 0x0a6e6, 0x0a4e0, 0x0d260, 0x0ea65, 0x0d530, // 2020-2029
  0x05aa0, 0x076a3, 0x096d0, 0x04afb, 0x04ad0, 0x0a4d0, 0x1d0b6, 0x0d250, 0x0d520, 0x0dd45, // 2030-2039
  0x0b5a0, 0x056d0, 0x055b2, 0x049b0, 0x0a577, 0x0a4b0, 0x0aa50, 0x1b255, 0x06d20, 0x0ada0, // 2040-2049
  0x14b63, 0x09370, 0x049f8, 0x04970, 0x064b0, 0x168a6, 0x0ea50, 0x06aa0, 0x1a6c4, 0x0aae0, // 2050-2059
  0x092e0, 0x0d2e3, 0x0c960, 0x0d557, 0x0d4a0, 0x0da50, 0x05d55, 0x056a0, 0x0a6d0, 0x055d4, // 2060-2069
  0x052d0, 0x0a9b8, 0x0a950, 0x0b4a0, 0x0b6a6, 0x0ad50, 0x055a0, 0x0aba4, 0x0a5b0, 0x052b0, // 2070-2079
  0x0b273, 0x06930, 0x07337, 0x06aa0, 0x0ad50, 0x14b55, 0x04b60, 0x0a570, 0x054e4, 0x0d160, // 2080-2089
  0x0e968, 0x0d520, 0x0daa0, 0x16aa6, 0x056d0, 0x04ae0, 0x0a9d4, 0x0a2d0, 0x0d150, 0x0f252, // 2090-2099
  0x0d520, // 2100
];

// 表覆盖的首末农历年。/ The first and last lunar year the table covers.
const FIRST_LUNAR_YEAR = 1900;
const LAST_LUNAR_YEAR = 2100;

// 表的基准日：1900-01-31 是 1900 年正月初一。/ The table's anchor: 1900-01-31 is 1/1 of 1900.
const LUNAR_ANCHOR_DAY = dayNumber(1900, 1, 31);

// 该年的闰月月份，0 表示无闰月。/ That year's leap month, 0 when it has none.
function leapMonthOf(year: number): number {
  return LUNAR_INFO[year - FIRST_LUNAR_YEAR] & 0xf;
}

// 闰月天数；无闰月为 0。/ Days in the leap month, 0 when there is none.
function leapMonthLength(year: number): number {
  if (!leapMonthOf(year)) return 0;
  return LUNAR_INFO[year - FIRST_LUNAR_YEAR] & 0x10000 ? 30 : 29;
}

// 某平月的天数（1–12）。/ Days in a regular month, 1-12.
function lunarMonthLength(year: number, month: number): number {
  return LUNAR_INFO[year - FIRST_LUNAR_YEAR] & (0x10000 >> month) ? 30 : 29;
}

// 一个农历年的总天数（含闰月）。/ Total days of a lunar year, leap month included.
function lunarYearLength(year: number): number {
  let days = 348;
  for (let bit = 0x8000; bit > 0x8; bit >>= 1) {
    if (LUNAR_INFO[year - FIRST_LUNAR_YEAR] & bit) days += 1;
  }
  return days + leapMonthLength(year);
}

/* ---- 农历换算 / Lunar conversion ---- */

/// 农历日期。/ A lunar date.
export interface LunarDate {
  /// 农历年（春节那天开始算的一年）。/ The lunar year, counted from that year's Spring Festival.
  year: number;
  /// 月，1–12。/ The month, 1–12.
  month: number;
  /// 日，1–30。/ The day, 1–30.
  day: number;
  /// 是否闰月。/ Whether this is the leap month.
  leap: boolean;
}

// 日序号 → 农历；越界返回 null。/ Day number to lunar, null outside the table.
function lunarOfDayNumber(value: number): LunarDate | null {
  let offset = value - LUNAR_ANCHOR_DAY;
  if (offset < 0) return null;
  let year = FIRST_LUNAR_YEAR;
  for (; year <= LAST_LUNAR_YEAR; year += 1) {
    const length = lunarYearLength(year);
    if (offset < length) break;
    offset -= length;
  }
  if (year > LAST_LUNAR_YEAR) return null;

  const leap = leapMonthOf(year);
  let month = 1;
  let inLeap = false;
  for (;;) {
    const length = inLeap ? leapMonthLength(year) : lunarMonthLength(year, month);
    if (offset < length) break;
    offset -= length;
    if (inLeap) {
      inLeap = false;
      month += 1;
    } else if (leap && month === leap) {
      inLeap = true;
    } else {
      month += 1;
    }
    if (month > 12) return null;
  }
  return { year, month, day: offset + 1, leap: inLeap };
}

/// 公历日 → 农历；超出 1900–2100 返回 null（不抛）。
/// Gregorian to lunar; null outside 1900–2100 (never throws).
export function toLunar(year: number, month: number, day: number): LunarDate | null {
  if (!isRealDate(year, month, day)) return null;
  if (year < FIRST_LUNAR_YEAR || year > LAST_LUNAR_YEAR) return null;
  return lunarOfDayNumber(dayNumber(year, month, day));
}

// 农历月名；十一月、十二月按项目习惯写「冬月」「腊月」。
// Lunar month names; months eleven and twelve read 「冬月」/「腊月」, as this project writes them.
const LUNAR_MONTH_NAMES: readonly string[] = [
  "正月", "二月", "三月", "四月", "五月", "六月",
  "七月", "八月", "九月", "十月", "冬月", "腊月",
];

// 农历日名；二十写作「二十」，不写「廿十」。/ Lunar day names; 20 reads 「二十」, never 「廿十」.
const LUNAR_DAY_NAMES: readonly string[] = [
  "初一", "初二", "初三", "初四", "初五", "初六", "初七", "初八", "初九", "初十",
  "十一", "十二", "十三", "十四", "十五", "十六", "十七", "十八", "十九", "二十",
  "廿一", "廿二", "廿三", "廿四", "廿五", "廿六", "廿七", "廿八", "廿九", "三十",
];

/// 「冬月初三」「闰六月初一」这种写法。/ The label form, e.g.「冬月初三」/「闰六月初一」.
export function lunarLabel(date: LunarDate): string {
  const month = LUNAR_MONTH_NAMES[date.month - 1];
  const day = LUNAR_DAY_NAMES[date.day - 1];
  if (!month || !day) return "";
  return `${date.leap ? "闰" : ""}${month}${day}`;
}

/* ---- 二十四节气 / Solar terms ---- */

/// 二十四节气名。/ The 24 solar terms.
export type SolarTerm =
  | "小寒" | "大寒" | "立春" | "雨水" | "惊蛰" | "春分" | "清明" | "谷雨"
  | "立夏" | "小满" | "芒种" | "夏至" | "小暑" | "大暑" | "立秋" | "处暑"
  | "白露" | "秋分" | "寒露" | "霜降" | "立冬" | "小雪" | "大雪" | "冬至";

// 节气名，顺序为视黄经 285°（小寒）起每 15° 一个。/ Term names, from 285° (小寒) in 15° steps.
const SOLAR_TERM_NAMES: readonly SolarTerm[] = [
  "小寒", "大寒", "立春", "雨水", "惊蛰", "春分", "清明", "谷雨",
  "立夏", "小满", "芒种", "夏至", "小暑", "大暑", "立秋", "处暑",
  "白露", "秋分", "寒露", "霜降", "立冬", "小雪", "大雪", "冬至",
];

// UNIX 纪元对应的儒略日数。/ The Julian day number of the UNIX epoch.
const UNIX_EPOCH_JD = 2_440_587.5;

// 东八区相对世界时的毫秒偏移。/ UTC+8 as milliseconds.
const BEIJING_OFFSET_MS = 8 * 3_600_000;

// 平均节气间隔（天），只用来取二分的粗起点。/ Mean spacing in days, only seeds the bisection.
const MEAN_TERM_DAYS = 15.2184;

// 视黄经（度，0–360）：Meeus 低精度太阳位置 + 章动与光行差修正。
// Apparent solar longitude in degrees; Meeus' low-precision Sun plus nutation and aberration.
function apparentSolarLongitude(jde: number): number {
  const t = (jde - 2_451_545) / 36_525;
  const meanLongitude = 280.46646 + 36_000.76983 * t + 0.0003032 * t * t;
  const meanAnomaly = 357.52911 + 35_999.05029 * t - 0.0001537 * t * t;
  const anomaly = (meanAnomaly * Math.PI) / 180;
  const center =
    (1.914602 - 0.004817 * t - 0.000014 * t * t) * Math.sin(anomaly) +
    (0.019993 - 0.000101 * t) * Math.sin(2 * anomaly) +
    0.000289 * Math.sin(3 * anomaly);
  // 章动（度）与年均光行差（度）。/ Nutation and annual aberration, in degrees.
  const node = (125.04452 - 1934.136261 * t) * (Math.PI / 180);
  const longitude = meanLongitude + center - 0.00478 * Math.sin(node) - 0.00569;
  return ((longitude % 360) + 360) % 360;
}

// ΔT（世界时与力学时之差，秒）；Espenak & Meeus 分段拟合，覆盖 1900–2150。
// 少了它，贴着午夜的节气（如 2047 惊蛰距零点 12 秒）会整天错位。
// ΔT (TT − UT) in seconds: the Espenak & Meeus piecewise fit, 1900–2150. Without it a term that
// sits right next to midnight (2047 惊蛰 is 12 s away) would land on the wrong calendar day.
function deltaSeconds(year: number): number {
  if (year < 1920) {
    const t = year - 1900;
    return -2.79 + 1.494119 * t - 0.0598939 * t ** 2 + 0.0061966 * t ** 3 - 0.000197 * t ** 4;
  }
  if (year < 1941) {
    const t = year - 1920;
    return 21.2 + 0.84493 * t - 0.0761 * t ** 2 + 0.0020936 * t ** 3;
  }
  if (year < 1961) {
    const t = year - 1950;
    return 29.07 + 0.407 * t - t ** 2 / 233 + t ** 3 / 2547;
  }
  if (year < 1986) {
    const t = year - 1975;
    return 45.45 + 1.067 * t - t ** 2 / 260 - t ** 3 / 718;
  }
  if (year < 2005) {
    const t = year - 2000;
    return (
      63.86 +
      0.3345 * t -
      0.060374 * t ** 2 +
      0.0017275 * t ** 3 +
      0.000651814 * t ** 4 +
      0.00002373599 * t ** 5
    );
  }
  if (year < 2050) {
    const t = year - 2000;
    return 62.92 + 0.32217 * t + 0.005589 * t ** 2;
  }
  return -20 + 32 * ((year - 1820) / 100) ** 2 - 0.5628 * (2150 - year);
}

// 世界时儒略日 → 东八区日历日。/ A UT Julian day to the UTC+8 calendar day.
function beijingDateOf(jde: number, year: number): { month: number; day: number } {
  const instant = (jde - UNIX_EPOCH_JD) * MS_PER_DAY - deltaSeconds(year) * 1_000 + BEIJING_OFFSET_MS;
  const date = new Date(instant);
  return { month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

// 第 index 个节气在该年的世界时儒略日：粗起点取自 1 月 1 日加平均间隔，再在 ±20 天窗口里二分。
// 窗口内视黄经单调增，折到 ±180° 的差值必然过零一次。
// The UT Julian day of term `index`: a coarse start from 1 January plus the mean spacing, then a
// bisection inside a ±20-day window where longitude only grows, so the folded difference crosses
// zero exactly once.
function solarTermInstant(year: number, index: number): number {
  const target = (285 + 15 * index) % 360;
  const start = dayNumber(year, 1, 1) + UNIX_EPOCH_JD + 5.5 + MEAN_TERM_DAYS * index;
  const offset = (jde: number): number => {
    const raw = apparentSolarLongitude(jde) - target;
    return ((((raw + 180) % 360) + 360) % 360) - 180;
  };
  let low = start - 20;
  let high = start + 20;
  // 窗口没夹住就退回粗起点：纯函数不抛。/ If the window misses, fall back instead of throwing.
  if (!(offset(low) < 0 && offset(high) > 0)) return start;
  for (let step = 0; step < 80; step += 1) {
    const middle = (low + high) / 2;
    if (offset(middle) < 0) low = middle;
    else high = middle;
  }
  return (low + high) / 2;
}

// 第 index 个节气在该年的东八区月日。/ The UTC+8 month/day of term `index` in that year.
function solarTermDate(year: number, index: number): { month: number; day: number } {
  return beijingDateOf(solarTermInstant(year, index), year);
}

/// 一年的二十四节气（东八区日期）。/ One year's 24 solar terms, in UTC+8 dates.
export function solarTerms(year: number): { term: SolarTerm; month: number; day: number }[] {
  return SOLAR_TERM_NAMES.map((term, index) => {
    const { month, day } = solarTermDate(year, index);
    return { term, month, day };
  });
}

/// 当天是哪个节气；不是节气日返回 null。/ The term on that day, or null.
export function solarTermOn(year: number, month: number, day: number): SolarTerm | null {
  if (!isRealDate(year, month, day)) return null;
  for (const entry of solarTerms(year)) {
    if (entry.month === month && entry.day === day) return entry.term;
  }
  return null;
}

/* ---- 伊斯兰历 / Tabular Islamic calendar ---- */

// 表格化伊斯兰历：以 1 Muharram 1 AH（儒略 622-07-16）为基准的儒略日数。
// The tabular Islamic calendar anchored at its Julian day number for 1 Muharram 1 AH.
const ISLAMIC_EPOCH_JDN = 1_948_439;

// 斋月固定按 30 天记（本算法的第 9 月恒为 30 天）。/ Ramadan counts as 30 days; month 9 is always long here.
const RAMADAN_DAYS = 30;

// 公历日 → 儒略日数。/ Gregorian date to its Julian day number.
function julianDay(year: number, month: number, day: number): number {
  const a = Math.floor((14 - month) / 12);
  const y = year + 4800 - a;
  const m = month + 12 * a - 3;
  return (
    day +
    Math.floor((153 * m + 2) / 5) +
    365 * y +
    Math.floor(y / 4) -
    Math.floor(y / 100) +
    Math.floor(y / 400) -
    32045
  );
}

// 伊斯兰历年月日 → 儒略日数。/ Islamic year/month/day to its Julian day number.
function islamicJulianDay(year: number, month: number, day: number): number {
  return (
    day +
    Math.ceil(29.5 * (month - 1)) +
    (year - 1) * 354 +
    Math.floor((3 + 11 * year) / 30) +
    ISLAMIC_EPOCH_JDN -
    1
  );
}

// 儒略日数 → 伊斯兰历年月日。/ Julian day number to an Islamic year/month/day.
function islamicOfJulianDay(value: number): { year: number; month: number; day: number } {
  const year = Math.floor((30 * (value - ISLAMIC_EPOCH_JDN) + 10_646) / 10_631);
  const monthStart = islamicJulianDay(year, 1, 1);
  const month = Math.min(12, Math.max(1, Math.ceil((value - (29 + monthStart)) / 29.5) + 1));
  const day = value - islamicJulianDay(year, month, 1) + 1;
  return { year, month, day };
}

/// 伊斯兰历里这一天的状态。/ What this day is in the Islamic calendar.
export type IslamicDay =
  | { kind: "ramadan"; day: number; days: number } // 斋月第 day 天，共 days 天
  | { kind: "eid_fitr" } // 开斋节
  | { kind: "eid_adha" } // 古尔邦节
  | { kind: "none" };

/// 公告日期覆盖表：公历年 → ISO `YYYY-MM-DD`。命中时覆盖算法结果。
/// Overrides from the published announcement; a hit replaces the algorithmic result.
export const ISLAMIC_OVERRIDES: Readonly<
  Record<number, { ramadanStart?: string; eidFitr?: string; eidAdha?: string }>
> = Object.freeze({});

// ISO `YYYY-MM-DD` → 日序号；格式不对返回 null。/ ISO date to a day number, null when malformed.
function dayNumberOfIso(text: string | undefined): number | null {
  if (!text) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!isRealDate(year, month, day)) return null;
  return dayNumber(year, month, day);
}

// 纯算法给出的伊斯兰状态，不看覆盖表。/ The algorithmic Islamic state, ignoring overrides.
function islamicDayByTable(value: number): IslamicDay {
  const { month, day } = islamicOfJulianDay(value);
  if (month === 9) return { kind: "ramadan", day, days: RAMADAN_DAYS };
  if (month === 10 && day === 1) return { kind: "eid_fitr" };
  if (month === 12 && day === 10) return { kind: "eid_adha" };
  return { kind: "none" };
}

// 覆盖表的优先级：显式的开斋节 / 古尔邦节日先命中，其次斋月区间（斋月起 30 天），
// 区间结束的下一天即开斋节；都没命中才回到算法。
// Override priority: the explicit Eid days first, then the Ramadan interval (30 days from
// `ramadanStart`) whose next day is Eid al-Fitr; only then the algorithmic result.
function islamicDayWith(
  overrides: Readonly<Record<number, { ramadanStart?: string; eidFitr?: string; eidAdha?: string }>>,
  year: number,
  month: number,
  day: number,
): IslamicDay {
  const iso = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const ordinal = dayNumber(year, month, day);
  const rows = Object.values(overrides);

  for (const row of rows) {
    if (row.eidFitr === iso) return { kind: "eid_fitr" };
    if (row.eidAdha === iso) return { kind: "eid_adha" };
  }
  for (const row of rows) {
    const start = dayNumberOfIso(row.ramadanStart);
    if (start === null) continue;
    const offset = ordinal - start + 1;
    if (offset >= 1 && offset <= RAMADAN_DAYS) {
      return { kind: "ramadan", day: offset, days: RAMADAN_DAYS };
    }
  }
  for (const row of rows) {
    const start = dayNumberOfIso(row.ramadanStart);
    if (start !== null && ordinal === start + RAMADAN_DAYS) return { kind: "eid_fitr" };
  }
  return islamicDayByTable(julianDay(year, month, day));
}

/// 公历日 → 伊斯兰状态。/ Gregorian date to its Islamic state.
export function islamicDay(year: number, month: number, day: number): IslamicDay {
  if (!isRealDate(year, month, day)) return { kind: "none" };
  return islamicDayWith(ISLAMIC_OVERRIDES, year, month, day);
}

/// 用给定覆盖表算伊斯兰状态；测试注入用，生产走 `islamicDay`。
/// The Islamic state against a given override table; tests inject one here, production uses `islamicDay`.
export function islamicDayWithOverrides(
  overrides: typeof ISLAMIC_OVERRIDES,
  year: number,
  month: number,
  day: number,
): IslamicDay {
  if (!isRealDate(year, month, day)) return { kind: "none" };
  return islamicDayWith(overrides, year, month, day);
}

/* ---- 节日表 / Festival tables ---- */

// 一条节日。/ One festival.
interface Festival {
  // 节日名，直接进文案。/ The name as it appears in the line.
  name: string;
  // 是否计入「倒数」的重要节日。/ Whether the countdown treats it as important.
  important: boolean;
}

// 公历固定节日。/ Gregorian fixed festivals.
const SOLAR_FESTIVALS: readonly ({ month: number; day: number } & Festival)[] = [
  { month: 1, day: 1, name: "元旦", important: true },
  { month: 2, day: 14, name: "情人节", important: false },
  { month: 3, day: 8, name: "妇女节", important: false },
  { month: 5, day: 1, name: "劳动节", important: false },
  { month: 6, day: 1, name: "儿童节", important: false },
  { month: 9, day: 10, name: "教师节", important: false },
  { month: 10, day: 1, name: "国庆节", important: true },
  { month: 12, day: 24, name: "平安夜", important: false },
  { month: 12, day: 25, name: "圣诞节", important: true },
];

// 农历固定节日；闰月一律不认。/ Lunar fixed festivals; leap months never count.
const LUNAR_FESTIVALS: readonly ({ month: number; day: number } & Festival)[] = [
  { month: 1, day: 1, name: "春节", important: true },
  { month: 1, day: 15, name: "元宵节", important: true },
  { month: 2, day: 2, name: "龙抬头", important: false },
  { month: 5, day: 5, name: "端午节", important: true },
  { month: 7, day: 7, name: "七夕", important: false },
  { month: 7, day: 15, name: "中元节", important: false },
  { month: 8, day: 15, name: "中秋节", important: true },
  { month: 9, day: 9, name: "重阳节", important: false },
  { month: 12, day: 8, name: "腊八节", important: false },
  { month: 12, day: 23, name: "小年", important: false },
];

// 当天全部节日，按「公历 → 农历 → 伊斯兰」排。/ Every festival on that day, Gregorian then lunar then Islamic.
function festivalsOn(year: number, month: number, day: number): Festival[] {
  const found: Festival[] = [];
  for (const entry of SOLAR_FESTIVALS) {
    if (entry.month === month && entry.day === day) {
      found.push({ name: entry.name, important: entry.important });
    }
  }

  const lunar = toLunar(year, month, day);
  if (lunar && !lunar.leap) {
    for (const entry of LUNAR_FESTIVALS) {
      if (entry.month === lunar.month && entry.day === lunar.day) {
        found.push({ name: entry.name, important: entry.important });
      }
    }
    // 除夕 = 腊月的最后一天：第二天是正月初一。/ 除夕 is month 12's last day; the next day is 1/1.
    const next = lunarOfDayNumber(dayNumber(year, month, day) + 1);
    if (lunar.month === 12 && next && next.month === 1 && next.day === 1) {
      found.push({ name: "除夕", important: false });
    }
  }

  const islamic = islamicDay(year, month, day);
  if (islamic.kind === "eid_fitr") found.push({ name: "开斋节", important: true });
  if (islamic.kind === "eid_adha") found.push({ name: "古尔邦节", important: true });

  return found;
}

/* ---- 一行文案 / The line ---- */

/// 一行文案的两段。/ The two halves of the line.
export interface Almanac {
  /// 农历写法，如「冬月初三」。/ The lunar label, e.g.「冬月初三」.
  lunar: string;
  /// 按优先级排好的项目，最多两项。/ Items ordered by priority, at most two.
  items: string[];
}

// 距最近一个重要节日的倒数文案；窗口外（或当天就是节日）返回 null。
// 斋月内跳过开斋节：斋月那一项已经在说同一件事，并排念两遍会让人当成两件事。
// The countdown to the nearest important festival, or null outside the window or on the day itself.
// Eid al-Fitr is skipped inside Ramadan, whose own item already says the same thing.
function countdownText(year: number, month: number, day: number): string | null {
  const today = dayNumber(year, month, day);
  const inRamadan = islamicDay(year, month, day).kind === "ramadan";
  for (let ahead = 1; ahead <= 30; ahead += 1) {
    const target = dateOfDayNumber(today + ahead);
    const hit = festivalsOn(target.year, target.month, target.day).find(
      (entry) => entry.important && !(inRamadan && entry.name === "开斋节"),
    );
    if (hit) return `距${hit.name} ${ahead} 天`;
  }
  return null;
}

// 斋月持续状态的文案。/ The line for an ongoing Ramadan.
function ramadanText(day: number, days: number): string {
  if (day === 1) return "斋月第一天";
  if (day === days) return "斋月最后一天";
  return `斋月第 ${day} 天`;
}

/// 组装某个公历日（东八区）的农历行。/ Assemble one day's line.
export function almanacFor(year: number, month: number, day: number): Almanac {
  const lunar = toLunar(year, month, day);
  const items: string[] = [];
  if (!isRealDate(year, month, day)) return { lunar: "", items };

  // 1 当日节日｜2 斋月持续｜3 节气当日｜4 倒数；命中即占位，最多两项。
  // 1 festivals, 2 ongoing Ramadan, 3 today's term, 4 countdown; first hits fill at most two slots.
  const festivals = festivalsOn(year, month, day);
  if (festivals.length > 0) items.push(festivals.map((entry) => entry.name).join("、"));

  const islamic = islamicDay(year, month, day);
  if (islamic.kind === "ramadan") items.push(ramadanText(islamic.day, islamic.days));

  const term = solarTermOn(year, month, day);
  if (term) items.push(term);

  const countdown = countdownText(year, month, day);
  if (countdown) items.push(countdown);

  return { lunar: lunar ? lunarLabel(lunar) : "", items: items.slice(0, 2) };
}

/// 拼成最终字符串：`冬月初三 · 大雪 · 距圣诞 12 天`。/ Join into the final string.
export function almanacText(value: Almanac): string {
  if (value.items.length === 0) return value.lunar;
  if (value.lunar === "") return value.items.join(" · ");
  return [value.lunar, ...value.items].join(" · ");
}

/* ---- 绘制分段 / Paint segments ---- */

/// 农历行的一个绘制分段；节日、斋月与节气段用 700 字重，其余用普通字重。
/// One segment of the almanac line; festivals, Ramadan and solar terms paint at weight 700.
export interface AlmanacSegment {
  text: string;
  bold: boolean;
}

// 倒数项的起头字：以它开头的项在念同一件事，不加重。
// The countdown's opening character: items starting with it say the same thing, so they stay light.
const COUNTDOWN_PREFIX = "距";

/// 把 `almanacFor()` 的结构转成可直接画的段（农历段在前，段间由绘制方插入分隔）。
/// Turns `almanacFor()`'s structure into paintable segments, the lunar one first.
export function almanacSegments(value: Almanac): AlmanacSegment[] {
  const segments: AlmanacSegment[] = [];
  if (value.lunar !== "") segments.push({ text: value.lunar, bold: false });
  for (const item of value.items) {
    segments.push({ text: item, bold: !item.startsWith(COUNTDOWN_PREFIX) });
  }
  return segments;
}
