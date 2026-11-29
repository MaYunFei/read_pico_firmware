# read_pico_listen

<!--
SPDX-FileCopyrightText: 2026 mindreset
SPDX-License-Identifier: Apache-2.0
-->

中文：听书传输组件。经 `read_pico_net` 以 STA 接入局域网，提供 `POST /listen/chapter`、`GET /state` 与 WebSocket `/listen`，把通过校验的章节交给调用方注入的 sink。传输与排版解耦：组件不分配正文以外的大块内存、不碰显示、字体或文件系统。
English: Listen transport. Joins the LAN in STA through `read_pico_net`, serves `POST /listen/chapter`, `GET /state` and the `/listen` WebSocket, and hands validated chapters to a caller-supplied sink. Transport is decoupled from layout: besides the body it allocates nothing large and never touches display, fonts or the file system.

## 职责 / Responsibilities

| 做 / Does | 不做 / Does not |
| --- | --- |
| 选择 AP 或 STA 并调用网络组件 / Pick AP or STA and call the networking component | 扫描、配网 UI、凭据读写 / Scanning, provisioning UI or credential I/O |
| HTTP 服务、章节正文校验、WS 小消息 / HTTP server, body validation, WS small messages | 排版、翻页、绘制 / Layout, paging or drawing |
| 校验媒体类型、长度、UTF-8 与句首偏移 / Validate media type, length, UTF-8 and sentence offsets | 保存章节正文或句表 / Store chapter text or offsets |
| 章节序号、连接状态与统计 / Chapter sequencing, connection state and counters | 播放、解码音频 / Playback or audio decoding |
| `GET /state` 状态 JSON / `GET /state` status JSON | 访问显示 / Touch display |
| 经 `layout_state` 回调取本地页状态 / Read local page state through the `layout_state` callback | 自己保存页状态 / Keep page state itself |

## 接口 / Endpoints

| 方法 / Method | 路径 / Path | 说明 / Notes |
| --- | --- | --- |
| `POST` | `/listen/chapter` | `application/x-readpico-listen-chapter`，≤ 256 KiB，必须带 `Content-Length` / ≤ 256 KiB with `Content-Length` |
| `GET` | `/state` | 状态 JSON，见 `docs/PROTOCOL.md` 第 7 节 / status JSON, see section 7 |
| `GET` | `/listen` | WebSocket 文本帧，≤ 4 KiB / text frames, ≤ 4 KiB |

正文头 24 字节、全部小端，魔数 `RPL1`、版本 `1`；其后依次是章节 id、标题、书名、句首偏移表与 UTF-8 正文。句首必须从 0 开始严格递增并落在码点边界。任何长度、偏移或 UTF-8 错误都返回 `422`。
The body header is 24 little-endian bytes with magic `RPL1` and version `1`; then chapter id, title, book title, sentence offsets and UTF-8 text. Offsets start at 0, strictly increase and land on codepoint boundaries. Any length, offset or UTF-8 error returns `422`.

## 资源与限制 / Resources and limits

| 项 / Item | 值 / Value |
| --- | --- |
| 单次上传 / Per upload | ≤ 256 KiB，必须带 `Content-Length` / ≤ 256 KiB with `Content-Length` |
| 正文 / Text | ≤ 128 KiB / KiB |
| 句子数 / Sentences | 1–4096 |
| WebSocket 帧 / WS frame | ≤ 4 KiB 文本 / text |
| HTTP 任务栈 / HTTP task stack | 16 KiB，包含调用方 sink / includes the caller's sink |
| 重连 / Reconnect | 由网络组件每轮三次、15 秒内 / three attempts within 15 s by the networking component |

## 使用 / Usage

```c
static read_pico_listen_sink_result_t on_chapter(const read_pico_listen_chapter_t* ch, void* ctx);

read_pico_listen_cfg_t cfg = {
    .chapter_sink = on_chapter,
    .sink_ctx = NULL,
    .mode = READ_PICO_NET_MODE_STA,
    .layout_state = on_layout_state,
};
esp_err_t err = read_pico_listen_start(&cfg);
// 页面每秒调用 / the page calls this once per second
read_pico_listen_service_poll();
read_pico_listen_stop();
```

`on_chapter` 在 HTTP 任务内同步执行：只复制正文与句表，不绘制、不睡眠。返回 `OK` 后组件才提交新章节序号并回复 `200`；`BUSY` 回 `503`，`BAD` 回 `422`。页面排版完成后调用 `read_pico_listen_notify_ready()`，失败时调用 `read_pico_listen_notify_error()`。
`on_chapter` runs synchronously in the HTTP task: copy text and offsets only, never draw or sleep. The component commits the new chapter sequence and answers `200` only after `OK`; `BUSY` maps to `503` and `BAD` to `422`. After layout the page calls `read_pico_listen_notify_ready()`; on failure `read_pico_listen_notify_error()`.

## 冻结 / Frozen

- 不排版、不绘制、不翻页。/ No layout, drawing or paging.
- 不播放、不解码音频。/ No playback or audio decoding.
- 不保存章节正文、句表或文本缓存。/ Never stores chapter text, offsets or text caches.
- 不写入或清除已保存的 WiFi 凭据。/ Never writes or clears saved WiFi credentials.
- 单次正文上限 256 KiB；句首表必须严格递增。/ Bodies stay at or below 256 KiB; offsets must strictly increase.
- 停止时先关 HTTP/WS 再断网。/ Stop closes HTTP/WS before the network.
