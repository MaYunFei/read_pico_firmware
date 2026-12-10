/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：今日任务筛选。只看 `due` 为今天或更早、且未勾选的条目，最多取三条，
 * 超出部分只报数字。due 解析失败按「没有截止日」处理，旧 JSON 因此照旧可用。
 *
 * English: Today's task filter. It keeps only undone rows whose `due` is today or earlier,
 * shows at most three, and reports the rest as a count. A `due` that will not parse counts
 * as "no deadline", so old JSON keeps working.
 *
 * 冻结：只看本地日期，不读网络、不改文档、不做时区换算以外的推断。
 * Frozen: Local dates only; it never reads the network, never edits the document and infers
 * nothing beyond the calendar's own timezone.
 */

import Foundation

/// 今日任务的一行 / one row of today's tasks.
public struct DashboardTaskRow: Equatable, Sendable, Identifiable {
    /// 稳定身份（取原文与截止日）/ stable identity from the text and the due label.
    public var id: String { "\(text)|\(dueLabel ?? "")\(done ? "|done" : "")" }
    /// 任务文字 / the task text.
    public let text: String
    /// 到期标签，例如「今天」「逾期 2 天」；没有截止日为 nil。
    /// Due label such as「今天」or「逾期 2 天」; nil without a deadline.
    public let dueLabel: String?
    /// 是否已完成 / whether the row is done.
    public let done: Bool

    public init(text: String, dueLabel: String?, done: Bool) {
        self.text = text
        self.dueLabel = dueLabel
        self.done = done
    }
}

/// 今日任务的筛选结果 / the filtered result for today.
public struct DashboardTodayPlan: Equatable, Sendable {
    /// 默认显示上限 / default number of rows shown.
    public static let defaultLimit = 3

    /// 今日未完成总数（含未显示的）/ total undone rows due today or earlier, shown or not.
    public let total: Int
    /// 实际显示的行，最多 `defaultLimit` 条 / the rows actually shown, at most `defaultLimit`.
    public let shown: [DashboardTaskRow]

    public init(total: Int, shown: [DashboardTaskRow]) {
        self.total = total
        self.shown = shown
    }

    /// 还有多少条没画出来 / how many rows are left undrawn.
    public var remaining: Int {
        max(total - shown.count, 0)
    }

    /// 右栏小标题，例如「今日 · 3 项」/ the right column's heading, for example「今日 · 3 项」.
    public var heading: String {
        "今日 · \(total) 项"
    }

    /// 溢出行的文案，例如「还有 2 项」/ the overflow line, for example「还有 2 项」.
    public var overflowText: String {
        "还有 \(remaining) 项"
    }

    /// 从清单条目里筛出今天该做的；顺序沿用清单顺序。
    /// Filter the checklist rows down to today's work, keeping the checklist's own order.
    public static func make(
        from items: [DashboardDocument.Item],
        now: Date = Date(),
        calendar: Calendar = .current,
        limit: Int = defaultLimit
    ) -> DashboardTodayPlan {
        let today = calendar.startOfDay(for: now)
        var rows: [DashboardTaskRow] = []
        for item in items where !item.done {
            guard let due = DashboardDueDate.parse(item.due, calendar: calendar) else { continue }
            let day = calendar.startOfDay(for: due)
            guard day <= today else { continue }
            rows.append(DashboardTaskRow(
                text: item.text,
                dueLabel: DashboardDueDate.label(due: day, today: today, calendar: calendar),
                done: item.done
            ))
        }
        return DashboardTodayPlan(total: rows.count, shown: Array(rows.prefix(max(limit, 0))))
    }
}

/// 截止日解析与标签 / deadline parsing and labels.
public enum DashboardDueDate {
    /// 只认日期部分：`yyyy-MM-dd` 或带 `T` 的 ISO8601 时间戳；其它写法返回 nil。
    /// Date part only: `yyyy-MM-dd`, or an ISO8601 timestamp containing `T`; anything else returns nil.
    public static func parse(_ text: String?, calendar: Calendar) -> Date? {
        guard let raw = text?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return nil
        }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = calendar.timeZone
        formatter.dateFormat = raw.contains("T") ? "yyyy-MM-dd'T'HH:mm:ssXXXXX" : "yyyy-MM-dd"
        if let date = formatter.date(from: raw) { return date }
        // 带时区的 ISO8601 有几种写法，退回系统解析器兜住。
        // ISO8601 timestamps come in a few shapes, so fall back to the system parser.
        formatter.dateFormat = "yyyy-MM-dd'T'HH:mm:ss"
        return formatter.date(from: raw)
    }

    /// 到期标签：今天、逾期 N 天；未来日期不该走到这里，仍给一个可读值。
    /// Due label: today, or how many days overdue; a future day should not reach here but still reads.
    public static func label(due: Date, today: Date, calendar: Calendar) -> String {
        let days = calendar.dateComponents([.day], from: due, to: today).day ?? 0
        guard days > 0 else { return "今天" }
        return "逾期 \(days) 天"
    }
}
