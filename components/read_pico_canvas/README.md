# read_pico_canvas

<!--
SPDX-FileCopyrightText: 2026 mindreset
SPDX-License-Identifier: Apache-2.0
-->

中文：画布传输组件。经 `read_pico_net` 以 AP 或 STA 接入，提供 `POST /image` 与 `GET /state`，把通过校验的正文交给调用方注入的 sink。传输与渲染解耦，组件不碰显示、不解码图片。
English: Canvas transport. Joins AP or STA through `read_pico_net`, serves `POST /image` and `GET /state` and hands validated bodies to a caller-supplied sink. Transport is decoupled from rendering: the component never touches the display and never decodes images.

## 职责 / Responsibilities

| 做 / Does | 不做 / Does not |
| --- | --- |
| 选择 AP 或 STA 并调用网络组件 / Pick AP or STA and call the networking component | 扫描、配网 UI、凭据读写 / Scanning, provisioning UI or credential I/O |
| HTTP 服务与 `POST /image` / HTTP server and `POST /image` | 图像解码、缩放、抖动 / Decode, scale or dither |
| `GET /state` 状态 JSON / `GET /state` status JSON | 访问显示或文件系统 / Touch display or file system |
| 状态快照与帧计数 / Status snapshot and frame counters | 注册 mDNS（由网络组件完成）/ Register mDNS (the networking component does) |

## 网络 / Networking

`read_pico_canvas_cfg_t.mode` 指定 `READ_PICO_NET_MODE_AP` 或 `READ_PICO_NET_MODE_STA`。STA 没有已保存凭据时 `read_pico_canvas_start()` 返回 `ESP_ERR_NOT_FOUND`，页面负责回退热点或打开配网。mDNS 与重连都由 `read_pico_net` 负责。
`read_pico_canvas_cfg_t.mode` chooses AP or STA. Without saved credentials `read_pico_canvas_start()` returns `ESP_ERR_NOT_FOUND` in STA; the page falls back to the hotspot or opens provisioning. mDNS and reconnects are owned by `read_pico_net`.

| 模式 / Mode | 页面行为 / Page behaviour |
| --- | --- |
| STA | 连接已保存网络，显示 IP 与 `http://<ip>` / joins the saved network, shows the IP and URL |
| AP | 未配网时的回退；显示热点名与 `http://192.168.4.1` / fallback when unprovisioned; shows the hotspot and fixed URL |

## 接口 / Endpoints

| 方法 / Method | 路径 / Path | 说明 / Notes |
| --- | --- | --- |
| `POST` | `/image` | `image/png`，≤ 2 MiB，必须带 `Content-Length` / required |
| `GET` | `/state` | 状态 JSON，见 `docs/PROTOCOL.md` 第 4 节 / status JSON, see section 4 |

## 资源与限制 / Resources and limits

| 项 / Item | 值 / Value |
| --- | --- |
| 接收缓冲 / Receive buffer | 按单次请求大小从 PSRAM 分配 / allocated per request from PSRAM |
| 单次上传 / Per upload | ≤ 2 MiB，必须带 `Content-Length` / ≤ 2 MiB with `Content-Length` |
| 图片类型 / Media type | 仅 `image/png` / `image/png` only |
| 逻辑尺寸 / Logical size | 684 × 1216（竖版）/ portrait |
| 重连 / Reconnect | 由网络组件每轮三次、15 秒内 / three attempts within 15 s by the networking component |
| HTTP 任务栈 / HTTP task stack | 16 KiB，包含解码 / includes decoding |

协议全文见 [`docs/PROTOCOL.md`](../../docs/PROTOCOL.md)。/ The full protocol is in [`docs/PROTOCOL.md`](../../docs/PROTOCOL.md).

## 使用 / Usage

```c
read_pico_canvas_cfg_t cfg = {.sink = on_image, .sink_ctx = NULL, .mode = READ_PICO_NET_MODE_STA};
esp_err_t err = read_pico_canvas_start(&cfg);
// 页面每秒调用 / the page calls this once per second
read_pico_canvas_service_poll();
read_pico_canvas_stop();
```

`on_image` 在 HTTP 任务内同步执行；它负责解码并返回 `READ_PICO_CANVAS_SINK_*`，组件据此选择 200 / 422 / 503。

`on_image` runs synchronously in the HTTP task; it decodes and returns `READ_PICO_CANVAS_SINK_*`, and the component maps that to 200 / 422 / 503.

## 冻结 / Frozen

- 不访问显示或文件系统。/ No display or file system access.
- 不解码图片，不做缩放或抖动。/ No image decoding, scaling or dithering.
- 不写入或清除已保存的 WiFi 凭据。/ Never writes or clears saved WiFi credentials.
- 单次正文上限 2 MiB。/ Bodies stay at or below 2 MiB.
- 不自行切换 AP/STA；模式由页面决定。/ Never switches AP/STA itself; the page decides.
