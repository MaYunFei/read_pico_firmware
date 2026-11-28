# read_pico_canvas

<!--
SPDX-FileCopyrightText: 2026 mindreset
SPDX-License-Identifier: Apache-2.0
-->

中文：画布传输组件。用已保存的 WiFi 以 STA 接入局域网，提供 `POST /image`，把通过校验的正文交给调用方注入的 sink。传输与渲染解耦，组件不碰显示、不解码图片。

English: Canvas transport. Joins the saved WiFi in STA mode, serves `POST /image` and hands validated bodies to a caller-supplied sink. Transport is decoupled from rendering: the component never touches the display and never decodes images.

## 职责 / Responsibilities

| 做 / Does | 不做 / Does not |
| --- | --- |
| 读取已保存的 WiFi 凭据（只读）/ Reads saved WiFi credentials (read-only) | 写 NVS 凭据 / Write credentials |
| STA 连接、受限重连 / STA join with bounded retries | 扫描、配网 UI / Scanning or provisioning UI |
| HTTP 服务与 `POST /image` / HTTP server and `POST /image` | 图像解码、缩放、抖动 / Decode, scale or dither |
| 状态快照 / Status snapshot | 访问显示或文件系统 / Touch display or file system |

## 与 `read_pico_transfer` 的关系 / Relation to `read_pico_transfer`

凭据结构与读写函数来自该组件（`transfer_credentials_store.h`），通过私有包含路径复用，**不复制结构体、不修改该组件**。M2 会抽出公共网络组件，两边改用同一份实现。

Credential layout and I/O come from that component (`transfer_credentials_store.h`) through a private include path. The struct is never copied and that component is never modified. M2 extracts shared networking so both pages use one implementation.

副作用：画布页能使用的网络取决于用户在「传书」页保存过哪一套凭据。没有凭据时 `read_pico_canvas_start()` 返回 `ESP_ERR_NOT_FOUND`，页面负责提示。

Consequence: the canvas page uses whatever network the user saved on the Transfer page. Without credentials `read_pico_canvas_start()` returns `ESP_ERR_NOT_FOUND` and the page shows the hint.

## 资源与限制 / Resources and limits

| 项 / Item | 值 / Value |
| --- | --- |
| 接收缓冲 / Receive buffer | 2 MiB PSRAM，启动时一次分配 / 2 MiB PSRAM, allocated once at start |
| 单次上传 / Per upload | ≤ 2 MiB，必须带 `Content-Length` / ≤ 2 MiB with `Content-Length` |
| 图片类型 / Media type | M1 仅 `image/png` / `image/png` only in M1 |
| 逻辑尺寸 / Logical size | 684 × 1216（竖版）/ portrait |
| 重连 / Reconnect | 每 3 s 一次，最多 10 次 / every 3 s, at most 10 times |
| HTTP 任务栈 / HTTP task stack | 10 KiB，包含解码 / includes decoding |

协议全文见 [`docs/PROTOCOL.md`](../../docs/PROTOCOL.md)。/ The full protocol is in `docs/PROTOCOL.md`.

## 使用 / Usage

```c
read_pico_canvas_cfg_t cfg = {.sink = on_image, .sink_ctx = NULL};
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
