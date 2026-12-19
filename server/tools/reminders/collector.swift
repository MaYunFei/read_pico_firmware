/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：命令行采集器：按 id 读「提醒事项」里的一个清单，把未完成条目连同本地时区的到期时间与
 * 全天标记打一行 JSON 到 stdout；没有到期日的条目也保留（due 为 null、allDay 为 false）。
 * 未完成的重复提醒若昨天未勾、今天命中重复规则，due 改写为今天同一时刻；昨天那次直接放弃。
 * 本文件只读提醒事项、只写 stdout，不发网络请求、不写文件。
 *
 * English: The command-line collector: reads one Reminders list by id and prints one JSON line on
 * stdout, holding the unfinished items with their local-time due date and an all-day flag; a row
 * with no due date is kept too (due null, allDay false). An unfinished recurring reminder whose
 * occurrence yesterday was left unticked is rewritten to today at the same time when today's rule
 * matches; yesterday's occurrence is dropped. This file only reads Reminders and writes stdout;
 * it makes no network request and writes no file.
 *
 * 冻结：清单只按 id 定位，不按名字；due 一律本地时区 ISO，不用 UTC Z 形式。
 * Frozen: A list is located by id only, never by name; due is always local-time ISO, never the UTC Z form.
 */

import Foundation
import EventKit

// 缺省清单 id：本机「提醒事项」那一册；用 READPICO_LIST_ID 覆盖。
// The default list id: the local Reminders list; override with READPICO_LIST_ID.
let DEFAULT_LIST_ID = "FA890F99-4098-4FE7-A8BF-81A2B84729BC"

// 清单不存在 / 提醒事项读不到：两种失败分开报，方便日志里分辨。
// List missing / Reminders unreadable: distinct codes, so the log says which one it was.
let EXIT_LIST_NOT_FOUND: Int32 = 2
let EXIT_REMINDERS_UNAVAILABLE: Int32 = 3

// 读环境变量；没设或设成空串都当没有。
// Read an environment variable; unset and empty both count as absent.
func envValue(_ name: String) -> String? {
    let v = ProcessInfo.processInfo.environment[name]
    return (v != nil && !v!.isEmpty) ? v : nil
}

let LID = envValue("READPICO_LIST_ID") ?? DEFAULT_LIST_ID

// 一行 JSON 到 stdout，然后以给定码退出；失败只走 stdout 的 error 字段。
// One JSON line on stdout, then exit with the given code; a failure only uses the error field.
func failUnavailable(_ message: String) -> Never {
    let obj: [String: Any] = ["error": "reminders_unavailable", "message": message]
    if let data = try? JSONSerialization.data(withJSONObject: obj),
       let text = String(data: data, encoding: .utf8) {
        print(text)
    } else {
        print("{\"error\":\"reminders_unavailable\"}")
    }
    exit(EXIT_REMINDERS_UNAVAILABLE)
}

// 清单不存在时只报 id，不报原因文本，沿用旧采集器的契约。
// List-not-found reports only the id, following the old collector's contract.
func failListNotFound() -> Never {
    print("{\"error\":\"list_not_found\",\"listId\":\"\(LID)\"}")
    exit(EXIT_LIST_NOT_FOUND)
}

// 本地时区 ISO（YYYY-MM-DDTHH:mm:ss±HH:MM）；时区固定为传入的 tz，不输出 UTC Z。
// Local-time ISO (YYYY-MM-DDTHH:mm:ss±HH:MM) in the given time zone, never the UTC Z form.
func localIso(_ date: Date, timeZone: TimeZone) -> String {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime]
    formatter.timeZone = timeZone
    return formatter.string(from: date)
}

/* ---- 重复规则 / Recurrence ---- */

// 今天的某日是否命中 daysOfTheMonth；负数按从月末倒数算（-1 为最后一天）。
// Whether today's day-of-month matches daysOfTheMonth; negatives count back from month end (-1 is last).
func monthDayMatches(_ days: [Int]?, todayDay: Int, baseDay: Int, cal: Calendar, today: Date) -> Bool {
    guard let days = days, !days.isEmpty else { return todayDay == baseDay }
    let lastDay = cal.range(of: .day, in: .month, for: today)?.count ?? 0
    return days.contains { d in
        let actual = d > 0 ? d : lastDay + d + 1
        return actual == todayDay
    }
}

// 判定今天是否命中一条重复规则；全部按本地日历与时区算。
// Whether today matches one recurrence rule; everything uses the local calendar and time zone.
func matchesOnToday(_ rule: EKRecurrenceRule, base: Date, today: Date,
                    todayComps: DateComponents, baseComps: DateComponents, cal: Calendar) -> Bool {
    let todayStart = cal.startOfDay(for: today)

    // 规则已在今天 0 点前结束则不命中。
    // A rule that ended before today at midnight does not match.
    if let end = rule.recurrenceEnd?.endDate, end < todayStart {
        return false
    }
    let interval = max(rule.interval, 1)
    switch rule.frequency {
    case .daily:
        let diff = cal.dateComponents([.day], from: cal.startOfDay(for: base),
                                      to: todayStart).day ?? -1
        return diff >= 0 && diff % interval == 0
    case .weekly:
        // 今天的 weekday 须在规则集合中；集合为空时须与基准同星期。
        // Today's weekday must be in the rule set; an empty set means same weekday as base.
        let todayWeekday = todayComps.weekday ?? -1
        let weekdays = (rule.daysOfTheWeek ?? []).map { $0.dayOfTheWeek.rawValue }
        if !weekdays.isEmpty {
            guard weekdays.contains(todayWeekday) else { return false }
        } else {
            guard todayWeekday == (baseComps.weekday ?? -2) else { return false }
        }
        // 按周起点求周差，再对 interval 取模。
        // Week difference from week starts, then modulo interval.
        guard let baseWeek = cal.dateInterval(of: .weekOfYear, for: base),
              let todayWeek = cal.dateInterval(of: .weekOfYear, for: today) else { return false }
        let diffDays = cal.dateComponents([.day], from: baseWeek.start,
                                          to: todayWeek.start).day ?? -1
        let weekDiff = diffDays / 7
        return weekDiff >= 0 && weekDiff % interval == 0
    case .monthly:
        let monthDiff = ((todayComps.year ?? 0) * 12 + (todayComps.month ?? 0))
            - ((baseComps.year ?? 0) * 12 + (baseComps.month ?? 0))
        let days = rule.daysOfTheMonth?.map { $0.intValue }
        let dayOK = monthDayMatches(days, todayDay: todayComps.day ?? -1,
                                    baseDay: baseComps.day ?? -2, cal: cal, today: today)
        return dayOK && monthDiff >= 0 && monthDiff % interval == 0
    case .yearly:
        let yearDiff = (todayComps.year ?? 0) - (baseComps.year ?? 0)
        let months = rule.monthsOfTheYear?.map { $0.intValue } ?? []
        if !months.isEmpty && !months.contains(todayComps.month ?? -1) { return false }
        let days = rule.daysOfTheMonth?.map { $0.intValue }
        let dayOK = monthDayMatches(days, todayDay: todayComps.day ?? -1,
                                    baseDay: baseComps.day ?? -2, cal: cal, today: today)
        return dayOK && yearDiff >= 0 && yearDiff % interval == 0
    @unknown default:
        return false
    }
}

/* ---- 读取 / Read ---- */

let store = EKEventStore()

// 未授权（非 fullAccess）时沿用旧契约的错误码与字段。
// Without fullAccess, keep the old contract's error code and fields.
guard EKEventStore.authorizationStatus(for: .reminder) == .fullAccess else {
    failUnavailable("reminders authorization is not fullAccess")
}

guard let calList = store.calendars(for: .reminder).first(where: { $0.calendarIdentifier == LID }) else {
    failListNotFound()
}

let pred = store.predicateForIncompleteReminders(withDueDateStarting: nil, ending: nil, calendars: [calList])
let sem = DispatchSemaphore(value: 0)
var fetched: [EKReminder]? = nil
store.fetchReminders(matching: pred) { rems in
    fetched = rems
    sem.signal()
}

// 回调为 nil 或超时都按不可用报，不输出半份数据。
// A nil callback or a timeout is reported as unavailable, never as partial data.
guard sem.wait(timeout: .now() + 20) == .success, let reminders = fetched else {
    failUnavailable("fetchReminders timed out or returned nil")
}

/* ---- 输出 / Output ---- */

// 保持 EventKit 返回顺序，逐条投影；一条坏数据不拖累整份。
// Keep EventKit's order and project row by row; one bad row does not sink the whole payload.
var items: [[String: Any]] = []
items.reserveCapacity(reminders.count)
for reminder in reminders {
    let text: String = reminder.title ?? ""
    guard let comps = reminder.dueDateComponents else {
        // 无到期日照样出去（due 为 null），看板按「始终显示」处理。
        // A row with no due date goes out too (due null); the board shows it always.
        items.append(["text": text, "due": NSNull(), "allDay": false, "done": false])
        continue
    }
    let tz = comps.timeZone ?? TimeZone.current
    var cal = Calendar(identifier: comps.calendar?.identifier ?? .gregorian)
    cal.timeZone = tz
    let allDay = comps.hour == nil
    var outComps = DateComponents()
    outComps.year = comps.year
    outComps.month = comps.month
    outComps.day = comps.day
    outComps.hour = comps.hour ?? 0
    outComps.minute = comps.minute ?? 0
    outComps.second = comps.second ?? 0
    guard let baseDate = cal.date(from: outComps) else {
        items.append(["text": text, "due": NSNull(), "allDay": allDay, "done": false])
        continue
    }
    let now = Date()
    let todayStart = cal.startOfDay(for: now)
    // 重复展开：原到期早于今天且今天命中任一规则时，改写年月日、保留时刻。
    // Recurrence projection: an original due before today matching any rule today keeps its time, date becomes today.
    if reminder.hasRecurrenceRules, baseDate < todayStart {
        let todayComps = cal.dateComponents([.year, .month, .day, .weekday], from: now)
        let baseComps = cal.dateComponents([.year, .month, .day, .weekday], from: baseDate)
        let rules = reminder.recurrenceRules ?? []
        if rules.contains(where: { matchesOnToday($0, base: baseDate, today: now,
                                                  todayComps: todayComps, baseComps: baseComps, cal: cal) }) {
            outComps.year = todayComps.year
            outComps.month = todayComps.month
            outComps.day = todayComps.day
        }
    }
    let dueDate = cal.date(from: outComps) ?? baseDate
    items.append([
        "text": text,
        "due": localIso(dueDate, timeZone: tz),
        "allDay": allDay,
        "done": false,
    ])
}

let payload: [String: Any] = [
    "collectedAt": localIso(Date(), timeZone: TimeZone.current),
    "listId": LID,
    "listName": calList.title,
    "items": items,
]
if let data = try? JSONSerialization.data(withJSONObject: payload),
   let text = String(data: data, encoding: .utf8) {
    print(text)
} else {
    // 序列化失败不输出半份 JSON，报不可用并以 3 退出。
    // Serialization failure emits no partial JSON; report unavailable and exit 3.
    failUnavailable("failed to serialize payload")
}
exit(0)
