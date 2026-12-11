# read_pico_canvas

<!--
SPDX-FileCopyrightText: 2026 mindreset
SPDX-License-Identifier: Apache-2.0
-->

中文：画布传输组件。经 `read_pico_net` 以 AP 或 STA 接入，提供 `POST /image` 与 `GET /state`，把通过校验的帧交给调用方注入的 sink。传输与渲染解耦，组件不碰显示、不解码图片、不写闪存。
English: Canvas transport. Joins AP or STA through `read_pico_net`, serves `POST /image` and `GET /state` and hands validated frames to a caller-supplied sink. Transport is decoupled from rendering: the component never touches the display, decodes images or writes flash.

## 职责 / Responsibilities

| 做 / Does | 不做 / Does not |
| --- | --- |
| 选择 AP 或 STA 并调用网络组件 / Pick AP or STA and call the networking component | 扫描、配网 UI、凭据读写 / Scanning, provisioning UI or credential I/O |
| HTTP 服务与 `POST /image` / HTTP server and `POST /image` | 图像解码、缩放、抖动 / Decode, scale or dither |
| 校验媒体类型、长度与 1bpp 尺寸 / Validate media type, length and 1bpp size | 展开 1bpp、写 framebuffer / Expand 1bpp or write the framebuffer |
| 解析 `X-Canvas-Persist` 并原样交给 sink / Parse `X-Canvas-Persist` and pass it through | 持久化、访问文件系统或闪存分区 / Persist or touch file systems or flash partitions |
| 校验可选的 `X-Canvas-Pages` / `X-Canvas-Page` 并写进帧 / Validate optional `X-Canvas-Pages` / `X-Canvas-Page` into the frame | 缓存多页、翻页或重绘 / Cache pages, page or redraw |
| 校验可选的 `X-Canvas-Clock` 并写进帧 / Validate the optional `X-Canvas-Clock` into the frame | 画时钟文字或自己推布局 / Paint clock text or derive layout |
| 经 `clock_font` 回调把时钟实际字体写进 `GET /state` / Report the clock font through the `clock_font` callback | 决定用哪个字体 / Choose the font |
| `GET /state` 状态 JSON / `GET /state` status JSON | 访问显示 / Touch display |
| 经 `page_state` 回调取本地页状态 / Read local page state through the `page_state` callback | 自己保存页状态 / Keep page state itself |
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
| `POST` | `/image` | `image/png` 或 `image/x-readpico-1bpp`，≤ 2 MiB，必须带 `Content-Length` / or 1bpp, ≤ 2 MiB with `Content-Length` |
| `GET` | `/state` | 状态 JSON，见 `docs/PROTOCOL.md` 第 4 节 / status JSON, see section 4 |

`image/x-readpico-1bpp` 必须是竖版 684 × 1216、行首对齐的 104576 字节；组件只校验长度，展开与旋转由 sink 完成。可选头 `X-Canvas-Persist: 1` 原样写进 `read_pico_canvas_frame_t.persist`。

多页组用 `X-Canvas-Pages`（1–8）与 `X-Canvas-Page`（1 基）标注同一组帧；单页请求不带这两个头，行为与之前完全一致。页头不合法（缺一、越界或数量与页码矛盾）返回 `422`。成功的多页响应回显两个头。`GET /state` 的 `page_count` / `page_index` 由 cfg 的可选 `page_state` 回调提供，组件只做收敛。

`X-Canvas-Clock: x,y,w,h,time_px,date_px,date_gap,utc[,font]` 是可选的设备端时钟头：矩形必须落在 1216×684 内，`time_px` / `date_px` 取 8–255，`date_gap` 取 0–255。合法时写进 `read_pico_canvas_frame_t.clock`，不带时为 `NULL`（整帧刷新），格式不合法返回 `422`。组件只保存这几个数，画不画、怎么画都由页面决定。

`X-Canvas-Clock: x,y,w,h,time_px,date_px,date_gap,utc[,font]` is the optional device-clock header: the rectangle must lie inside 1216x684, `time_px` and `date_px` are 8–255 and `date_gap` is 0–255. A valid header lands in `read_pico_canvas_frame_t.clock`; without it the pointer is `NULL` (whole-frame refresh), and a malformed one returns `422`. The component keeps only those numbers; whether and how to paint is the page's business.
`image/x-readpico-1bpp` must be a row-aligned portrait 684 × 1216 payload of 104576 bytes; the component checks the length only and the sink expands and rotates. The optional `X-Canvas-Persist: 1` header is copied into `read_pico_canvas_frame_t.persist`.

A multi-page set marks its frames with `X-Canvas-Pages` (1–8) and `X-Canvas-Page` (1-based); a single-page request omits both and behaves exactly as before. Invalid page headers (one without the other, out of range, or a page beyond the count) return `422`. A successful multi-page response echoes both headers. The optional `page_state` callback in cfg supplies `page_count` / `page_index` for `GET /state`; the component only clamps them.

## 资源与限制 / Resources and limits

| 项 / Item | 值 / Value |
| --- | --- |
| 接收缓冲 / Receive buffer | 按单次请求大小从 PSRAM 分配 / allocated per request from PSRAM |
| 单次上传 / Per upload | ≤ 2 MiB，必须带 `Content-Length` / ≤ 2 MiB with `Content-Length` |
| 图片类型 / Media type | `image/png`、`image/x-readpico-1bpp` / and 1bpp |
| 逻辑尺寸 / Logical size | 684 × 1216（竖版）/ portrait |
| 1bpp 直传 / 1bpp direct | 104576 字节 / bytes |
| 多页 / Multi-page | 一组最多 8 页；页缓存由调用方负责 / up to 8 pages per set; the caller owns the cache |
| 重连 / Reconnect | 由网络组件每轮三次、15 秒内 / three attempts within 15 s by the networking component |
| HTTP 任务栈 / HTTP task stack | 16 KiB，包含调用方的解码与缩放 / includes the caller's decode and scaling |

协议全文见 [`docs/PROTOCOL.md`](../../docs/PROTOCOL.md)。/ The full protocol is in [`docs/PROTOCOL.md`](../../docs/PROTOCOL.md).

## 使用 / Usage

```c
static read_pico_canvas_sink_result_t on_frame(const read_pico_canvas_frame_t* frame, void* ctx);

read_pico_canvas_cfg_t cfg = {
    .sink = on_frame,
    .sink_ctx = NULL,
    .mode = READ_PICO_NET_MODE_STA,
    .page_state = on_page_state,
};
esp_err_t err = read_pico_canvas_start(&cfg);
// 页面每秒调用 / the page calls this once per second
read_pico_canvas_service_poll();
read_pico_canvas_stop();
```

`on_frame` 在 HTTP 任务内同步执行；它按 `frame->format` 解码或展开、处理 `frame->persist`，并返回 `READ_PICO_CANVAS_SINK_*`，组件据此选择 200 / 422 / 503。
`on_frame` runs synchronously in the HTTP task; it decodes or expands according to `frame->format`, handles `frame->persist` and returns `READ_PICO_CANVAS_SINK_*`; the component maps that to 200 / 422 / 503.

## 冻结 / Frozen

- 不访问显示或闪存分区。/ No display or flash partition access.
- 字体文件读写全在 `read_pico_font_store`；本组件只在 `/fonts` 转交请求、在 `/state` 报告卡上空间。/ Every font file operation belongs to `read_pico_font_store`; this component only forwards `/fonts` and reports card space on `/state`.
- 不解码图片，不做缩放、抖动或 1bpp 展开。/ No image decoding, scaling, dithering or 1bpp expansion.
- 不缓存多页、不翻页、不重绘；页缓存和翻页属于页面。/ No multi-page cache, paging or redraw; the page owns those.
- 不写入或清除已保存的 WiFi 凭据。/ Never writes or clears saved WiFi credentials.
- 单次正文上限 2 MiB；1bpp 必须正好是画布字节数。/ Bodies stay at or below 2 MiB; 1bpp must match the canvas byte count exactly.
- 不自行切换 AP/STA；模式由页面决定。/ Never switches AP/STA itself; the page decides.
