# Canvas protocol / 画布协议

<!--
SPDX-FileCopyrightText: 2026 mindreset
SPDX-License-Identifier: Apache-2.0
-->

设备与 Mac/iOS 配套端之间的通信契约。M1 有上传接口，M2 增加状态接口与设备发现，M3 增加 1bpp 直传、设备端缩放与持久化，M4 的看板只在客户端渲染，M4.6 增加可选的多页帧与设备端翻页。
The communication contract between the device and the Mac/iOS companion. M1 has the upload endpoint; M2 adds status and discovery; M3 adds 1bpp direct frames, device-side scaling and persistence; the M4 task board is rendered on the client; M4.6 adds optional multi-page frames and on-device paging.

版本 / Version: 1

---

## 1. 传输 / Transport

```
HTTP/1.1 over 局域网 / over the local network
设备端口 / Device port: 80
```

设备优先加入已保存的 WiFi（STA），地址由路由器分配；屏幕上显示当前 IP。
The device prefers the saved WiFi in STA mode; the router assigns the address and the screen shows it.

未配置或连接失败时可回退到设备热点（AP）：热点名形如 `ReadPico-AB12`，口令 `readpico`，地址固定为 `http://192.168.4.1`。
When unprovisioned or after a failed join the device can fall back to its hotspot (AP): the name is `ReadPico-AB12`, the passphrase is `readpico`, and the address is always `http://192.168.4.1`.

服务只在「画布」页打开期间运行，离开页面即停止。
The server runs only while the Canvas page is open and stops on exit.

### mDNS / 设备发现

设备在取得网络后注册：
Once the network is up the device registers:

| 项 / Item | 值 / Value |
| --- | --- |
| 主机名 / Host name | `readpico.local` |
| 服务类型 / Service type | `_readpico._tcp` |
| 端口 / Port | 80 |
| TXT | `v=1`, `model=readpico` |

服务实例名形如 `ReadPico-AB12`。多台设备同网时以实例名区分；主机名冲突由 mDNS 组件自行消解。
The service instance is `ReadPico-AB12`. Multiple devices share one network and are distinguished by instance name; the mDNS stack resolves host name conflicts.

配套端应优先浏览 `_readpico._tcp`，解析出的主机名可直接用于下面的请求；`readpico.local` 是单设备时的便捷入口。
The companion should browse `_readpico._tcp`; the resolved host name can be used directly. `readpico.local` is the convenience entry for a single device.

---

## 2. 画布尺寸与方向 / Canvas size and orientation

面板物理尺寸是 1216 × 684，但固件以 `EPD_ROT_INVERTED_PORTRAIT` 运行，UI 与画布的逻辑坐标是**竖版**：
The panel is physically 1216 × 684, but the firmware runs `EPD_ROT_INVERTED_PORTRAIT`, so the UI and canvas logical coordinates are **portrait**:

```
逻辑画布 / Logical canvas: 684 (宽/wide) × 1216 (高/tall), 16 级灰度 / 16 gray levels
```

客户端可以自己缩放和留白，也可以把原图交给设备。正好 684 × 1216 的 PNG 走全分辨率解码；其它尺寸由设备端等比缩放并填白。1bpp 直传必须正好是逻辑画布尺寸。
The client may scale and letterbox itself or hand the original to the device. An exact 684 × 1216 PNG is decoded at full resolution; other sizes are scaled and letterboxed on the device. The 1bpp direct payload must match the logical canvas exactly.

设备端缩放使用有界解码器：非画布尺寸的 PNG 最多 1M 像素（约 1000 × 1000），超过返回 `422`。需要更高分辨率时请先在客户端缩小。
Device-side scaling uses the bounded decoder: non-canvas PNGs may have at most 1M pixels (about 1000 × 1000); larger input returns `422`. Downscale on the client when more resolution is needed.

图片在设备上按竖版摆放，方向和阅读页一致。
The image is placed portrait on the device, matching the reader page.

---

## 3. 上传图片 / Upload an image

```
POST /image
Content-Type: image/png | image/x-readpico-1bpp
Content-Length: <字节数 / bytes>
X-Canvas-Persist: 1        （可选 / optional）
X-Canvas-Pages: <1–8>      （可选 / optional, 本组页数 / pages in this set）
X-Canvas-Page: <1–8>       （可选 / optional, 1 基页码 / 1-based page number）
X-Canvas-Client: <可选 / optional, 客户端标识 / client id>

<正文 / body>
```

要求 / Requirements:

| 项 / Item | 要求 / Requirement |
| --- | --- |
| `image/png` | 8 位 PNG（灰度、RGB、调色板均可）；正好 684 × 1216 时全分辨率解码，其它尺寸 ≤ 1M 像素时设备端缩放 / 8-bit PNG (gray, RGB or palette); exact 684 × 1216 uses full-resolution decoding, other sizes are scaled on-device when ≤ 1M pixels |
| `image/x-readpico-1bpp` | 预抖动直传；正好 `ceil(684/8) × 1216 = 104576` 字节 / pre-dithered direct payload; exactly `ceil(684/8) × 1216 = 104576` bytes |
| 1bpp 布局 / 1bpp layout | 竖版 684 × 1216，逐行从上到下、从左到右，每字节 MSB 先，`1` 为白、`0` 为黑；每行末尾补零 / portrait 684 × 1216, rows top to bottom, MSB first, `1` = white and `0` = black; rows are padded with zero bits |
| 体积 / Body size | ≤ 2 MiB |
| Content-Length | 必须提供 / required |

M3 接受 PNG 与 1bpp 直传；JPEG 留到后续版本。1bpp 由配套端预抖动，设备只做位展开与旋转。
M3 accepts PNG and the 1bpp direct format; JPEG is a later milestone. The companion pre-dithers the 1bpp payload, and the device only expands bits and rotates.

### 持久化 / Persistence

带 `X-Canvas-Persist: 1` 时，设备在接收到该帧后把它写入专用的 `canvas` 分区；设备开机后首次进入画布页会恢复这一帧。没有该头（或值为其它）时只显示、不写闪存。
With `X-Canvas-Persist: 1` the device writes the accepted frame into its dedicated `canvas` partition; the first entry to the Canvas page after boot restores it. Without the header (or with another value) the frame is shown only and never written to flash.

后续不带该头的帧不会清除已保存的帧；设备没有对应分区时忽略该请求。写闪存失败不影响画面接收，成功响应仍是 `200`。
A later frame without the header does not clear an already saved frame. If the partition is absent the request is ignored. A flash write failure does not affect reception and the response is still `200`.

多页组里只有带 `X-Canvas-Persist: 1` 的那一页会被写入；专用分区只够一帧 4bpp 画面，所以重启后恢复的是该单页，而不是整组。需要整组在重启后仍在时，客户端须在开机后重新发送全部页。
In a multi-page set only the page carrying `X-Canvas-Persist: 1` is written; the dedicated partition holds one 4bpp frame, so a reboot restores that single page rather than the whole set. Re-send the full set after boot when the set must survive a restart.

### 多页 / Multi-page

看板内容超出一屏时，配套端按页渲染成多张 684 × 1216 画面，用同一组头逐页发送：
When board content overflows one screen the companion renders several 684 × 1216 frames and sends them page by page with the same set of headers:

```
X-Canvas-Pages: 3
X-Canvas-Page: 2          （第 2 页 / the second page, 1 基 / 1-based）
```

| 项 / Item | 规则 / Rule |
| --- | --- |
| 页数范围 / Page count | `X-Canvas-Pages` 取 1–8；超过 8 返回 `422` / 1–8; above 8 returns `422` |
| 页码范围 / Page number | `X-Canvas-Page` 取 1–`X-Canvas-Pages` / 1 through `X-Canvas-Pages` |
| 两缺一 / One without the other | `X-Canvas-Page` 不带 `X-Canvas-Pages`，或页数 > 1 却不带页码，都返回 `422` / a page number without a page count, or a count > 1 without a page number, returns `422` |
| 单页 / Single page | 两个头都不带，语义与 M3 完全相同 / omit both headers for exactly the M3 semantics |
| 多页与旧固件 / Multi-page on old firmware | 旧固件忽略未知头，把每一页当单页显示；不会报错 / old firmware ignores unknown headers and shows each frame as a single page; it does not fail |
| 刷新 / Refresh | 每页仍按单页语义刷一次；整组结束时画面停在发送的最后一页（配套端按 1→N 顺序发送）/ each page refreshes once as a single frame; the set ends on the last page sent (companions send 1→N in order) |

设备在 PSRAM 中按页缓存整组，最多 8 页（每页 4bpp 约 416 KiB）。页数变化会重新分配缓存；同一组内只重绘当前页，避免每收一页都整屏刷新。
The device caches the whole set page by page in PSRAM, up to 8 pages (about 416 KiB per 4bpp page). A change in page count reallocates the cache; within one set only the current page is redrawn, so receiving a page does not refresh the screen every time.

`GET /state` 的 `page_count` 与 `page_index` 反映设备缓存的页数和当前显示页。设备端翻页只在本地切换已缓存的帧，不联网：
`page_count` and `page_index` in `GET /state` report the cached page count and the page on screen. On-device paging switches between already cached frames and never uses the network:

| 操作 / Action | 设备行为 / Device behaviour |
| --- | --- |
| 画面左右滑动 / Swipe left or right on the image | 上一页 / 下一页 / previous / next page |
| KEY1 / KEY3 | 上一页 / 下一页 / previous / next page |
| KEY2 | 画面与状态视图切换 / toggle between the image and the status view |
| 状态视图「整屏重绘当前页」/ full-refresh button in the status view | 当前页整屏 GC16 / full-screen GC16 of the current page |

单页组下左右滑动与 KEY1/KEY3 不翻页。状态视图底部提示当前页，例如 `第 2/3 页 · 左右滑动或 KEY1/KEY3 翻页。`
With a single page, swipes and KEY1/KEY3 do not page. The status view shows the position, e.g. `第 2/3 页 · 左右滑动或 KEY1/KEY3 翻页。`

### 响应 / Responses

| 状态 / Status | 含义 / Meaning |
| --- | --- |
| `200` | 已接收并排队刷新 / accepted and queued for refresh；正文 `<ok> <W>x<H> <处理毫秒>ms` |
| `400` | 请求不完整 / malformed request |
| `408` | 接收超时或中断 / receive timeout or aborted body |
| `411` | 缺少 Content-Length / missing Content-Length |
| `413` | 超过 2 MiB / body too large |
| `415` | 不是支持的图片类型 / unsupported media type |
| `422` | 尺寸不对、1bpp 长度不对、解码失败或页头不合法 / wrong size, wrong 1bpp length, decode failure or invalid page headers |
| `503` | 画布页未就绪 / canvas sink not ready |

成功响应示例 / Example success response:

```
HTTP/1.1 200 OK
Content-Type: text/plain; charset=utf-8
X-Canvas-Protocol: 1

ok 684x1216 238ms
```

多页请求的成功响应会回显页头，方便客户端核对：
A successful multi-page response echoes the page headers so the client can check them:

```
X-Canvas-Pages: 3
X-Canvas-Page: 2
```

状态码 200 只表示内容有效并入队；上屏是下一个事件循环周期，约 0.4 秒后完成整屏 GC16。1bpp 直传省掉解码与抖动，处理时间通常是几毫秒。
A 200 means the content is valid and queued; presentation happens on the next loop tick, about 0.4 s later via a full-screen GC16. The 1bpp direct path skips decode and dither, so processing usually takes a few milliseconds.

---

## 4. 设备状态 / Device state

```
GET /state
```

无请求正文。响应为 `application/json`，带 `X-Canvas-Protocol: 1` 与 `Cache-Control: no-store`。
No request body. The response is `application/json` with `X-Canvas-Protocol: 1` and `Cache-Control: no-store`.

| 字段 / Field | 类型 / Type | 含义 / Meaning |
| --- | --- | --- |
| `protocol` | number | 协议版本，当前 1 / protocol version, currently 1 |
| `page` | string | 当前页面，画布为 `canvas` / current page, `canvas` |
| `mode` | string | `sta` 或 `ap` / `sta` or `ap` |
| `ready` | bool | 网络可用 / network usable |
| `mdns` | bool | mDNS 已注册 / mDNS registered |
| `ssid` | string | 当前网络名；AP 模式为热点名 / current SSID; the hotspot name in AP mode |
| `ip` | string | 点分地址；AP 模式为空 / dotted address; empty in AP mode |
| `url` | string | 可访问基地址 / reachable base URL |
| `width`, `height` | number | 逻辑画布尺寸，684 × 1216 / logical canvas size |
| `page_count` | number | 设备缓存的页数，至少 1 / cached pages, at least 1 |
| `page_index` | number | 当前显示页，0 基 / page on screen, zero-based |
| `frames` | number | 成功接收的帧数 / accepted frames |
| `failures` | number | 被拒绝的帧数 / rejected frames |
| `last_ms` | number | 最近一次处理毫秒数，含请求的持久化写入 / last processing duration in ms, including a requested persist |
| `last_upload_ms` | number | 最近成功帧的设备开机毫秒数；0 表示没有 / device uptime ms of the last frame; 0 if none |
| `uptime_ms` | number | 设备开机毫秒数 / device uptime in ms |

响应示例 / Example response:

```json
{"protocol":1,"page":"canvas","mode":"sta","ready":true,"mdns":true,
 "ssid":"Home","ip":"192.168.1.50","url":"http://192.168.1.50",
 "width":684,"height":1216,"page_count":3,"page_index":1,
 "frames":3,"failures":0,
 "last_ms":238,"last_upload_ms":120000,"uptime_ms":500000}
```

状态码 / Statuses:

| 状态 / Status | 含义 / Meaning |
| --- | --- |
| `200` | 状态可用 / state available |
| `404` | 页面未提供该地址 / no such endpoint on this page |

配套端以 `ready` 判断绿灯：为 `true` 表示可上传；请求失败或超时按未连接展示。
The companion keys its indicator off `ready`: `true` means uploads work; a failed or timed-out request shows as disconnected.

---

## 5. 客户端行为 / Client behaviour

1. 读取图片，按 684:1216 比例等比缩放，不足处填白。
   Load the image, scale preserving aspect ratio into 684:1216, fill the remainder white.
2. 首选预抖动成 1bpp（行首对齐、MSB 先、1 为白），以 `image/x-readpico-1bpp` 发送；需要兼容时改用 8 位 PNG。
   Prefer dithering to 1bpp (row-aligned, MSB first, 1 = white) and sending `image/x-readpico-1bpp`; fall back to 8-bit PNG for compatibility.
3. `POST` 到 `http://<设备 IP>/image`，带 `Content-Length`；需要重启后保留时加 `X-Canvas-Persist: 1`。
   `POST` to `http://<device IP>/image` with `Content-Length`; add `X-Canvas-Persist: 1` to keep the frame across reboots.
4. 读响应正文；非 200 时把状态码和正文原样报给用户。
   Read the body; on non-200, surface the status and body to the user unchanged.
5. 任务看板由配套端把 JSON 渲染成 684 × 1216 的 16 级灰阶 PNG（可选 1bpp），再按上面的接口发送；设备不需要知道看板结构，也没有新增端点。配套端默认 PNG，`--1bpp` 才改黑白。
   The companion renders a task-board JSON into a 684 × 1216 16-level grayscale PNG (or an optional 1bpp frame) and sends it through the endpoint above; the device does not know the board structure, and no new endpoint was added. The companion defaults to PNG and only uses monochrome with `--1bpp`.
6. 内容超出一屏时配套端自动分页，按 1→N 顺序发送整组并带 `X-Canvas-Pages` / `X-Canvas-Page`；页数上限 8。字号档位与页数由看板 JSON 的 `font_size` 与渲染结果决定，客户端只负责预览与发送。
   When content overflows one screen the companion paginates automatically, sends the whole set 1→N with `X-Canvas-Pages` / `X-Canvas-Page`, and caps the set at 8 pages. The `font_size` field in the board JSON and the renderer decide the type scale and page count; the client only previews and sends.
7. 多页整组发送不是事务：中途失败时设备可能已缓存前几页。客户端应把失败报给用户；重发整组即可覆盖旧缓存。
   Sending a multi-page set is not transactional: a mid-set failure can leave the device holding earlier pages. Surface the failure; re-sending the whole set replaces the old cache.

命令行 / CLI:

```sh
readpico-canvas send 192.168.1.50 photo.jpg
readpico-canvas send 192.168.1.50 photo.jpg --persist
readpico-canvas send 192.168.1.50 photo.jpg --png
readpico-canvas dashboard 192.168.1.50 board.json --font-size large
readpico-canvas dashboard board.json --render --page 2 --preview page2.png
```

`send` 默认 1bpp，`--png` 改走 PNG，`--persist` 请求设备重启后保留。`dashboard` 默认 16 级灰阶 PNG，自动分页并整组发送；`--font-size` 覆盖 JSON 的 `font_size`（`small` / `standard` / `large` / `xlarge`），`--page` 只影响本地预览页。
`send` uses 1bpp by default; `--png` uses PNG and `--persist` keeps the frame across reboots. `dashboard` sends 16-level grayscale PNG, paginates automatically and sends the whole set; `--font-size` overrides the JSON `font_size` (`small` / `standard` / `large` / `xlarge`), and `--page` only selects the local preview page.

---

## 6. 兼容与演进 / Compatibility and evolution

- 响应带 `X-Canvas-Protocol: 1`；客户端应忽略未知头。
  Responses carry `X-Canvas-Protocol: 1`; clients ignore unknown headers.
- 新增端点、内容类型或请求头属于兼容变更；改变既有语义需要提升版本号。M3 新增 1bpp 内容类型、`X-Canvas-Persist` 和设备端缩放，PNG 仍按原语义工作。M4.6 新增可选的 `X-Canvas-Pages` / `X-Canvas-Page` 与 `/state` 的 `page_count` / `page_index`；不带页头的请求与 M3 完全相同，版本号仍为 1。
  New endpoints, content types or headers are compatible additions; changing existing semantics bumps the version. M3 adds the 1bpp content type, `X-Canvas-Persist` and device-side scaling while PNG keeps its original meaning. M4.6 adds the optional `X-Canvas-Pages` / `X-Canvas-Page` headers and `page_count` / `page_index` in `/state`; requests without page headers behave exactly as in M3, and the version stays 1.
- 计划中 / Planned: WebSocket 增量帧、听书同步的字节偏移通道。
  Planned: WebSocket incremental frames and the byte-offset channel for audiobook sync.
