# ADR 0001: 插电静默省电只降 WiFi 省电档，不断网

日期：2026-12-11
状态：已采纳

## 背景

设备被长期插电当场钟/看板。画布页声明了 `blocks_idle_sleep = true`（看板必须随时可达），
`app_loop` 因此不会自动锁屏休眠；WiFi 用 IDF 默认 `WIFI_PS_MIN_MODEM`，HTTP 服务常开。
无人交互时这套组合一直在白耗电，但用户又要「拿起手机就能推一帧上去」。

## 决定

静默省电只做一件事：静态切到 `esp_wifi_set_ps(WIFI_PS_MAX_MODEM)`，关联与服务全部保留。

## 具体做法

- `read_pico_net_set_power_save(bool max_modem)` 在 `components/read_pico_net` 里封装，
  页面不直接碰 `esp_wifi_*`。
- 触发：插电（`CHARGE_PIN_HIGH`）且无交互满 N 分钟；N 由睡眠页「省电」chip 配（关 / 3 / 10 / 30 分）。
- 打断：触摸、按键、以及任意 HTTP 请求（sink 回调打活动戳）立即回 `MIN_MODEM`。
  页面自己的轮询刷新不算活动，与 `app_loop` 现有规则一致。
- 判定逻辑抽成 `main/canvas/charge_policy.h` 的纯函数，宿主测试覆盖。

## 备选方案

| 方案 | 为什么淘汰 |
| --- | --- |
| 真断网 + 键/触摸唤醒 | HTTP 请求必然不可达，与「请求必须能唤醒」冲突；触摸后要 2–4 s 重连，看板体验倒退 |
| `CONFIG_PM_ENABLE` + 自动浅睡 | 120 MHz flash/PSRAM 是实验时序，EPD 上电还要毫秒级轮询 PGOOD，两个雷区同时踩；CPU 侧收益远小于 WiFi 侧 |
| 端侧深睡（`esp_deep_sleep`） | 触摸靠 `cst836u` 轮询驱动，深睡后无人 arm INT；要改触摸/IOE 时序，风险远大于收益 |

## 影响

- 好的：省掉射频大头；「失联」状态一个都不引入；实现只在页面 tick 内，不新增任务、不加锁。
- 代价：比真断网多耗几 mA；省电档期间下行帧按 DTIM 送达，请求延迟从毫秒级涨到百毫秒级。
- 影响到：`components/read_pico_net`、`main/apps/app_canvas.c`、`main/canvas/charge_policy.h`。

## 什么时候要推翻它

- 真机实测 `MAX_MODEM` 相对 `MIN_MODEM` 的节省低于约 30%，说明瓶颈不在射频 → 改做别的方向，
  且不要顺手开自动浅睡（先解决 120 MHz 时序与 EPD PGOOD 的冲突）。
- 配套端改成「设备主动长连接/推送」而不是设备等请求 → 关联本身不再必要，可改真断网。
- 若看板被定义为「秒级刷新」，`MAX_MODEM` 的 DTIM 延迟不可接受 → 回 `MIN_MODEM`，本决定作废。

## 后续任务

- [ ] T-004（睡眠页省电阈值 chip）+ T-005（静默降档与唤醒）
