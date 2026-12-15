# ADR 0012: 用 `date_px = 0` 表示设备时钟只画时间
日期：2026-12-15
状态：已采纳
## 背景
新时钟看板（B 方案）把完整日期、周几与农历放到顶部通栏，左栏只留大时钟（样张 `docs/local/ui-mock/B-48-em185.png`）。
现有 `X-Canvas-Clock` 协议里 `date_px` 必须是 8–255，设备收到就固定画 `HH:MM` 与
`YYYY 年 M 月 D 日 · 周X` 两行（`main/apps/app_canvas.c:2767-2830`），没有「只画时间」的开关。
## 决定
`X-Canvas-Clock` 的 `date_px = 0` 表示只画时间：不画日期与周几，`date_gap` 忽略；
`date_px` 为 1–7 仍视为非法，8–255 保持现有两行行为。
## 具体做法
- 协议文档 `docs/PROTOCOL.md`：`date_px` 规则从「8–255」改为「0 = 只画时间；8–255 = 两行」。
- 固件 `components/read_pico_canvas/read_pico_canvas.c`：校验允许 0，拒绝 1–7。
- 固件 `main/apps/app_canvas.c`：`clock_paint()` 在 `date_px == 0` 时跳过日期测量与绘制；时间基线仍为
  `rect.y + ascender`，矩形与字号由服务端按新栅格给出。
- 服务端 `server/src/render/clock.ts`：新布局下发 `datePx: 0`，其余 7 段照旧。
## 备选方案
| 方案 | 为什么淘汰 |
| --- | --- |
| 新增第 10 段 `show_date` 开关 | 需要同时改协议、固件、服务器与测试，且会打乱可选字体段的位置；`date_px=0` 更小 |
| 服务端把日期画进时钟矩形再由设备遮住 | 设备每分钟 DU 会铺白整块矩形，遮不住；且仍会画日期文字 |
| 保留顶部日期但设备不再画日期（删掉日期绘制） | 破坏旧配置与旧帧，现有看板会突然只剩时间 |
## 影响
- 好的：一个字段同时表达「不画日期」，旧发送方不受影响，固件改动局限在时钟绘制分支。
- 代价：`date_px=0` 是一个特殊值，协议文档必须写清；`date_gap` 在 0 时无意义。
- 影响文件：`docs/PROTOCOL.md`、`components/read_pico_canvas/read_pico_canvas.c`、`main/apps/app_canvas.c`、`server/src/render/clock.ts`。
## 什么时候要推翻它
- 如果以后需要「只画日期、不画时间」「自定义日期格式」等更多组合，改成显式位掩码或第十段 `clock_mode`，
  而不是继续给 `date_px` 加特殊值。
- 如果撤掉顶部日期、回到设备画日期，`date_px=0` 仍然可以保留为「不画日期」的无害语义，无需回滚。
## 后续任务
- [ ] T-085
- [ ] T-086
- [ ] T-087
