# ADR 0017：重复提醒按规则展开到今天

- 日期：2026-12-19
- 状态：已采纳

## 背景

「吃藥」是每天 19:00 的重复提醒。AppleScript 的 `Reminders` 接口对未完成的重复提醒只暴露上一次到期
（`dueDate()` / `remindMeDate()` 都是 `2026-12-18 19:00`），也不暴露重复规则；较早那一次没勾完成时，
iPhone 仍按重复规则在次日 19:00 提醒，看板却因为 M23 的「跨天逾期消失」把整条丢掉（今天 12-19 完全不显示）。

用户要求：重复提醒应按重复规则展开今天这一次；昨天没勾的那次直接放弃。非重复提醒与 M23 的既有窗口规则
不变。

## 决定

1. **采集器改用 EventKit（Swift）**：`server/tools/reminders/collector.swift` 读取指定清单（按 id）的未完成
   提醒，拿到 `dueDateComponents`、`hasRecurrenceRules` 与 `recurrenceRules`；`run.sh` 用 `/usr/bin/swift`
   调用它。EventKit 的清单 `calendarIdentifier` 与 AppleScript 的清单 id 一致（`FA890F99-…`）。
2. **重复规则展开当天**：原到期日早于今天、且有重复规则的未完成提醒，若按规则今天应发生（日/周/月/年频率、
   `interval`、`daysOfTheWeek`、`daysOfTheMonth`、`recurrenceEnd`），把 `due` 改写成今天该条的同一时刻
   （全天项写今天全天，`allDay` 由 EventKit 分量缺 `hour` 判定）。昨天未勾的那次放弃，不补显示。
   今天不命中规则时保持原值（由服务器现有窗口规则自然隐藏）。
3. **服务器不改规则**：`POST /api/tasks` 载荷与 `server/src/app/taskplan.ts` 的今天窗口、`soon/overdue`
   判定、布局强调全部沿用 M34；采集器交出的 `due` 已是今天后，19:00 的重复提醒会在 18:50 起上板，
   19:00 后自动变为 `overdue` 黑底白字牌。
4. 非重复跨天逾期仍按 M23 原规则消失；无到期日、全天项与排序规则不变。

## 具体做法

- `collector.swift`：`EKEventStore.fetchReminders` 取未完成项，保留原顺序；输出 JSON 字段不变
  （`collectedAt`、`listId`、`listName`、`items[].text/due/allDay/done`）。
- 失败语义不变：清单不存在打印 `{"error":"list_not_found","listId":...}` 退出 2；EventKit 不可用/未授权
  打印 `{"error":"reminders_unavailable","message":...}` 退出 3。
- `run.sh` 把 collector 路径切到 `collector.swift` 并改调 `/usr/bin/swift`；`collector.jxa` 删除；launchd
  plist 路径不变。
- 文档：`server/tools/reminders/README.md` 同步说明（单独小卡）；`docs/spec.md` M23 修订。
- 验收：`run.sh --dry-run` 输出的「吃藥」`due` 为当天 `19:00:00+08:00`，其它条目与旧采集一致；
  launchd 下一次自动跑后服务器快照更新，真机 19:00 前后出现提醒。

## 备选方案

| 方案 | 为什么淘汰 |
| --- | --- |
| 只放宽 M23 规则，跨天未完成的一直显示 | 用户只要今天的这一次；且会让 12-18 的旧到期文案长期留在看板，分不清是哪一天 |
| 继续用 AppleScript，按历史完成记录推测重复规则 | 只能启发式猜日/周/月与例外，规则变更后易漂移；EventKit 有稳定的规则对象 |
| 让服务器按重复规则展开 | 重复规则只在 Mac 提醒事项里；服务器收不到规则元数据，还要改协议和 PC 端无关逻辑 |

## 影响

- 好的：每日/每周/每月重复提醒当天能和 iPhone 一样出现在看板并按 M34 强调；AppleScript 的慢批量读取
  换为 EventKit 一次 fetch（更快），全天判定改用 EventKit 分量（不再靠 0 点整启发式）。
- 代价：采集器需要 Swift + EventKit（本机已确认 launchd 下 EventKit 授权状态为 fullAccess）；启动
  `swift` 脚本比 JXA 多几百毫秒，每 5 分钟一次可接受。
- 影响文件：`server/tools/reminders/collector.swift`（新）、`collector.jxa`（删）、`run.sh`、`README.md`。

## 什么时候要推翻它

- 若某台 Mac 的 EventKit 权限在 launchd 下长期不可用或每次升级丢失，回退到 AppleScript 并改用历史完成
  记录启发式，或改为在服务器维护重复规则。
- 若用户改主意要求「跨天未勾的旧提醒也保留显示」（不放弃昨天），则需要重新定义旧次数与当天次数的同时
  展示与排序规则；本决定只展开当天一次。
- 若需要支持 EventKit 未覆盖的复杂重复例外（如 iCal EXDATE/多规则组合）并发现偏差，再考虑直接解析
  提醒事项数据库或换支持完整 RRULE 的方案。

## 后续任务

- [ ] T-159 EventKit Swift 采集器替换 + run.sh 切换（删 collector.jxa）
- [ ] T-160 reminders README 更新
