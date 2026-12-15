# ADR 0010: 画布页网络放弃后每 60 s 自动重连，并透传网络状态
日期：2026-12-15
状态：已采纳
## 背景
刷完固件后设备屏幕一直显示「连接中…」，点「重试连接」才连上。原因有两层：
1. `read_pico_net` 的有界重连一轮 25 s / 最多 5 次，弱网或 AP 临时拒绝（开机日志出现过
   `Association refused temporarily`，WPA3-SAE）后放弃，不会自动再试。
2. `read_pico_canvas_get_status()` 没有把 `read_pico_net` 的 `sta_failed` / `last_error` 透传进
   `read_pico_canvas_status_t`，状态页判超时的条件永远不成立，所以界面停在「连接中…」不重绘。
## 决定
1. `read_pico_canvas_status_t` 增加 `bool net_failed`，`read_pico_canvas_get_status()` 复制
   `net.sta_failed`；状态页超时显示与 `status_changed()` 都用它。
2. 画布页在 STA 模式、未联网且 `net_failed` 时，每 60 s 自动调用一次与「重试连接」按钮相同的
   `start_service(READ_PICO_NET_MODE_STA)`；联网成功或手动切换后清零计时。
## 具体做法
- `components/read_pico_canvas/include/read_pico_canvas.h`：`read_pico_canvas_status_t` 加 `net_failed`。
- `components/read_pico_canvas/read_pico_canvas.c`：`out->net_failed = net.sta_failed;`。
- `main/apps/app_canvas.c`：新增 `CANVAS_NET_RETRY_MS = 60000` 与 `s_retry_ms`；状态页两处超时字面判定改
  `net_failed`；`status_changed()` 比较 `net_failed`；`canvas_tick_impl()` 在轮询状态之后检查并自动重试。
## 备选方案
| 方案 | 为什么淘汰 |
| --- | --- |
| 只修显示（超时显示连接超时），保留手动重试 | 弱网下仍须人工点屏才能恢复，挂墙设备不现实 |
| 取消有界重连，无限重试 | 电池/省电场景下会一直扫射频耗电；且 25 s 一轮的日志会刷屏 |
| 重试间隔 10 s 或指数退避 | 60 s 已足够覆盖 AP 临时拒绝的恢复时间，且不会频繁重启 HTTP/mDNS 服务 |
## 影响
- 好的：弱网/AP 临时拒绝后设备能自愈；界面能正确报超时。
- 代价：断网时画布页每 60 s 重启一次网络服务（少量射频与 mDNS 开销）；每轮一行日志。
- 影响文件：`components/read_pico_canvas/include/read_pico_canvas.h`、
  `components/read_pico_canvas/read_pico_canvas.c`、`main/apps/app_canvas.c`。
## 什么时候要推翻它
- 若自动重试导致电池续航明显下降（实测挂机 > 1 天），改为更长间隔或仅在插电/画布页自走时重试。
- 若 `read_pico_net` 增加公开的「重置本轮重连」接口，改为调用它而不重启整个 HTTP/mDNS 服务。
## 后续任务
- [ ] T-081
