# ADR 0009: 设备端时钟以 esp_timer 为走时基准，定期写回 PMU RTC
日期：2026-12-14
状态：已采纳
## 背景
面板时间实测快约 5 分钟。设备端时钟的绝对时间源是 PMU RTC（`PMU_CMD_TIME_GET` / `TIME_SYNC`），
推帧头 `X-Canvas-Clock` 的 `utc` 在差 >5 s 时校一次。但 PMU 的 RTC 走内部 LSI（约 32 kHz），
规格 ±1–2%（`components/read_pico_pmu/docs/llms-full_zh_cn.md:33,87`，原文档就写了「须定期校时」）。
线上推送按内容指纹门控，内容不变时每 6 h 才强制推一帧（`server/src/app/scheduler.ts:63`），
1.4% × 6 h ≈ 5 分钟。设备每 30 分钟 settle 时又用 `clock_read_base(false)` 重读 PMU RTC 当基准
（`main/apps/app_canvas.c:2895`），不纠偏，只是把已经漂快的 RTC 重新采纳，偏差在两次推送之间单调累积。
而设备的 `esp_timer` 走的是 ESP 晶振，精度是 ppm 级，比 LSI 高几个数量级。
## 决定
两次服务器校准之间，走时基准只用 `esp_timer`（收到 `utc` 校准时设一次基准，之后不再用 RTC 重置）；
每 30 分钟与跨天 settle 时，把当前 `clock_now_unix()` 写回 PMU RTC（`pmu_wall_clock_set`），
让 RTC 自身也保持准确，供重启 / 持久帧恢复 / 下次进页读取。
## 具体做法
- `main/apps/app_canvas.c`：新增 `clock_refresh_rtc()`，先 `pmu_wall_clock()` 读一次让漂移日志取到
  真实差，再 `pmu_wall_clock_set(clock_now_unix())`；失败只打 `ESP_LOGW`，不影响走时。
- `clock_tick()` 的 settle 分支由 `clock_read_base(false)` 改为 `clock_refresh_rtc()`。
- `clock_read_base(true)` 保留不变：帧带来 `utc` 且差 >5 s 时仍校准 RTC 并设基准。
## 备选方案
| 方案 | 为什么淘汰 |
| --- | --- |
| 缩短服务器 `CALIBRATE_MS`（如 30 min） | 每次校时都要整帧刷新一次，费电、闪屏，且没解决 LSI 漂移本身 |
| 新增只带 `utc` 的轻量时间同步接口 | 要改服务端 + 固件协议 + 网页，范围大；固件侧一行的基准修正即可 |
| 在固件里标定 LSI 频率做软件补偿 | 每台设备 LSI 偏差不同且随温度变化，需产线标定，不划算 |
| 保留 30 分钟重读 RTC 但改成用 `utc` 校准 | 内容不变时没有新 `utc`，30 分钟里仍只能读回漂快的 RTC |
## 影响
- 好的：两次推送之间误差从 LSI 的 1–2% 降到 ESP 晶振的 ppm 级；6 h 兜底周期富余；不增加推送与刷屏。
- 代价：每 30 分钟多两条 PMU I2C 命令（读 + 写），可忽略；PMU 闹钟目标随校时平移（产品路径未用闹钟，
  仅自检/演示页有）。
- 影响文件：`main/apps/app_canvas.c`。
## 什么时候要推翻它
- 若 ESP 晶振实测偏差超过 100 ppm（6 h 误差 > 2 s，面板可见），改回以 PMU RTC 为基准并缩短服务器兜底周期。
- 若服务器改为高频推送（如每 ≤ 15 分钟必推一帧带 `utc`），RTC 漂移不再累积，本修正可简化或移除。
- 若 PMU 固件改用外部晶振或校准过的 RTC 时钟源，30 分钟写回可去掉。
## 后续任务
- [ ] T-080
