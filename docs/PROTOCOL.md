# Canvas protocol / 画布协议

<!--
SPDX-FileCopyrightText: 2026 mindreset
SPDX-License-Identifier: Apache-2.0
-->

设备与 Mac/iOS 配套端之间的通信契约。M1 有上传接口，M2 增加状态接口与设备发现，M3 增加 1bpp 直传、设备端缩放与持久化，M4 的看板只在客户端渲染，M4.6 增加可选的多页帧与设备端翻页，M5 增加听书同步：设备显示播放端推送的一章文字并按句反白。
The communication contract between the device and the Mac/iOS companion. M1 has the upload endpoint; M2 adds status and discovery; M3 adds 1bpp direct frames, device-side scaling and persistence; the M4 task board is rendered on the client; M4.6 adds optional multi-page frames and on-device paging; M5 adds listen sync, where the device shows one chapter pushed by the player and reverses the current sentence.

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

服务只在「无线屏幕」页打开期间运行，离开页面即停止。该页同时提供画布与听书端点。
The server runs only while the Wireless screen page is open and stops on exit. That page serves both the canvas and listen endpoints.

「无线屏幕」页优先加入已保存的 WiFi（STA），未配网时回退设备热点（AP）；画布与听书都走同一套网络与端口，不再有单独的听书页。该页另提供字体入库 `PUT /fonts`（见第 8 节），设备时钟因此能用上配套端刚推上去的那份 TTF。
The Wireless screen page prefers the saved WiFi (STA) and falls back to the device hotspot (AP) when unprovisioned; canvas and listen share one network and port, with no separate Listen page. The same page serves font intake `PUT /fonts` (section 8), so the device clock can use the very TTF the companion just pushed.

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
X-Canvas-Slideshow: <1–86400> （可选 / optional, 多页自动翻页间隔秒 / auto-paging interval in seconds）
X-Canvas-Client: <可选 / optional, 客户端标识 / client id>

<正文 / body>
```

要求 / Requirements:

| 项 / Item | 要求 / Requirement |
| --- | --- |
| `image/png` | **8 位灰度（`colortype 0`）或 RGB（`colortype 2`）**；正好等于当前画布（684 × 1216 或 1216 × 684）时全分辨率解码，其它尺寸 ≤ 1M 像素时设备端缩放。**带 alpha（`colortype 6`）与调色板（`colortype 3`）会被 422 拒收** —— 真机实测：灰度 200 / 776 ms，RGB 200 / 2712 ms，RGBA 与调色板均 422。照片请发灰度 PNG，文字用 1bpp。 / **8-bit gray (`colortype 0`) or RGB (`colortype 2`)**; an exact canvas match is decoded at full resolution, other sizes up to 1M pixels are scaled on-device. **Alpha (`colortype 6`) and palette (`colortype 3`) are rejected with 422** — measured: gray 200 / 776 ms, RGB 200 / 2712 ms, both RGBA and palette 422. Send gray PNG for photos and 1bpp for text. |
| `image/x-readpico-1bpp` | 预抖动直传；长度决定朝向：竖版 `ceil(684/8) × 1216 = 104576` 字节，横版 `ceil(1216/8) × 684 = 103968` 字节 / pre-dithered direct payload; the length picks the orientation: portrait `ceil(684/8) × 1216 = 104576` bytes, landscape `ceil(1216/8) × 684 = 103968` bytes |
| 1bpp 布局 / 1bpp layout | 竖版 684 × 1216 或横版 1216 × 684，逐行从上到下、从左到右，每字节 MSB 先，`1` 为白、`0` 为黑；每行末尾补零 / portrait 684 × 1216 or landscape 1216 × 684, rows top to bottom, MSB first, `1` = white and `0` = black; rows are padded with zero bits |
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

分区里的帧头是 `RPCF` 格式，当前版本 2：版本 1 只有魔数、版本、宽高、格式、长度与 CRC（24 字节头）；版本 2 追加设备端时钟几何
（矩形、`time_px`、`date_px`、`date_gap` 与字体名，68 字节头），帧数据紧随其后。升级前写入的版本 1 帧仍能加载，按「没有时钟几何」
处理：设备不画时间，行为与升级前一致。版本 2 帧重启后按存下的几何继续走时，对时状态由设备自己读 RTC。
The persisted header is the `RPCF` format, currently version 2: version 1 carries magic, version, size, format,
length and CRC (a 24-byte header); version 2 appends the device-clock geometry (rectangle, `time_px`,
`date_px`, `date_gap` and the font name, a 68-byte header) with the frame right after it. A version 1 frame
written before the upgrade still loads and counts as having no clock geometry: the device paints no time,
exactly as before. A version 2 frame keeps ticking after a reboot from the stored geometry, and the device
reads the RTC itself for the clock-synced state.

### 多页 / Multi-page

看板内容超出一屏时，配套端按页渲染成多张等大画面，用同一组头逐页发送：
When board content overflows one screen the companion renders several same-size frames and sends them page by page with the same set of headers:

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
| 自动翻页 / Auto paging | `X-Canvas-Slideshow` 取 1–86400 秒；非法值返回 `422`；单页或不带时忽略 / 1–86400 seconds; an invalid value returns `422`; ignored on a single page or when absent |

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
| 状态视图「朝向」/ orientation button in the status view | 竖屏 → 横屏 → 自动 循环，选择写 NVS；切向后整屏 GC16 / cycles portrait → landscape → auto, persists the choice in NVS and settles with a full GC16 |

单页组下左右滑动与 KEY1/KEY3 不翻页。状态视图底部提示当前页，例如 `第 2/3 页 · 左右滑动或 KEY1/KEY3 翻页。`
With a single page, swipes and KEY1/KEY3 do not page. The status view shows the position, e.g. `第 2/3 页 · 左右滑动或 KEY1/KEY3 翻页。`

### 自动翻页 / Auto paging

多页组带 `X-Canvas-Slideshow: <秒>`（1–86400）时，设备在画面可见且非状态视图、非听书模式下，每隔该秒数自动翻到下一页并循环（末页之后回第 1 页），每次翻页整屏刷新一次。
When a multi-page set carries `X-Canvas-Slideshow: <seconds>` (1–86400), the device advances to the next page every that many seconds while the image is visible and neither the status view nor listen mode is active, wrapping from the last page back to the first; every page turn is a full-screen refresh.

| 事件 / Event | 计时行为 / Timer behaviour |
| --- | --- |
| 手动滑屏或 KEY1/KEY3 翻页 / manual swipe or KEY1/KEY3 page turn | 重置计时 / resets the timer |
| 新帧到达（含同组其他页）/ new frame arrival (any page of the set) | 重置计时 / resets the timer |
| 切到状态视图、听书模式或离页 / status view, listen mode or page exit | 暂停；回到画面后重新计时 / pauses and restarts on return |
| 页数/朝向变化或恢复保存帧 / page count or orientation change, or restoring a saved frame | 清除本组间隔 / clears the interval |
| 不带该头或单页 / header absent or single page | 不自动翻页 / no auto paging |
| 旧固件 / old firmware | 忽略未知头，按单页语义显示 / ignores the unknown header and shows each frame as a single page |

### 设备端时钟 / Device-side clock

横版看板的时间与日期可以由设备自己走：配套端在帧里把一块矩形留白，设备每分钟只刷新这块矩形，不再每分钟推一整帧。
The landscape board's time and date can tick on the device itself: the companion leaves one rectangle blank in the frame and the device refreshes only that rectangle each minute, instead of pushing a whole frame per minute.

请求可选带 `/ optional header on the request`:

```
X-Canvas-Clock: <x>,<y>,<w>,<h>,<time_px>,<date_px>,<date_gap>,<utc>[,<font>]
```

| 项 / Item | 规则 / Rule |
| --- | --- |
| `x,y,w,h` | 设备负责绘制的矩形，横版逻辑坐标；必须整块落在 1216×684 内 / the rectangle the device paints, in landscape logical coordinates; it must lie inside 1216x684 |
| `time_px` | `HH:MM` 的像素高（8–255）/ pixel height of `HH:MM` (8–255) |
| `date_px` | 日期行的像素高（8–255）；`0` 表示只画时间，不画日期与周几，`1–7` 非法 / pixel height of the date line (8–255); `0` means time only, no date or weekday, and 1–7 is invalid |
| `date_gap` | 日期行**底边与矩形底边**之间的间距（0–255）；`date_px=0` 时忽略。旧含义是「时间行底到日期行顶」，已废止 / gap between the date row's bottom and the rectangle's bottom (0–255), ignored when `date_px=0`; the old "time row bottom to date row top" meaning is retired |
| `utc` | 客户端渲染时刻的 UTC 秒；`0` 表示客户端不对时 / the client's render-time UTC second; `0` means the client does not set the clock |
| `font` | 可选：板载字体名（不含扩展名）；缺省用当前阅读字体 / optional on-board font name without extension; the current reading font when absent |

缺省（不带该头）时行为与 M16 完全一致：整页刷新，没有本地时钟。头部格式不合法返回 `422`。
Without the header the M16 behaviour is unchanged: full-page refreshes and no local clock. A malformed header returns `422`.

配套端把该矩形留白：帧里这块区域不画时间、日期与周几，其余排版不变。设备在同一矩形里画
`HH:MM` 与 `YYYY 年 M 月 D 日 · 周X`；`date_px=0` 时只画 `HH:MM`。左对齐于 `x`，时间行基线是 `y + ceil(time_px × 字体升部比例)`，
日期行**底边**是「矩形底 − `date_gap`」，即日期贴着矩形底往上挂：设备不再用本机字体升部推日期位置，两侧字体度量不同也不会错位；时间行仍按该字体的升部比例落基线（行高与升部取自 hhea / OS2 表）。
The companion leaves that rectangle blank: no time, date or weekday is painted there, and the rest of the layout is unchanged. The device paints `HH:MM` and `YYYY 年 M 月 D 日 · 周X` in the same rectangle,
left-aligned at `x`; with `date_px=0` only `HH:MM` is painted. The time baseline is at `y + ceil(time_px × the font's ascent ratio)` and the date row's **bottom** at "rectangle bottom − `date_gap`". The date therefore hangs off the rectangle's bottom and no longer depends on the local font's ascent, so a metric mismatch between the two sides cannot shift it; the time row still uses the font's ascent ratio from its hhea / OS2 table.

时钟文字用该字体 `wght = 700`（可变字体轴），与 M16 定稿的粗体钟面一致。
Clock text uses `wght = 700` on that font's variable axis, matching the bold clock face of the M16 design.

设备行为 / Device behaviour:

1. 时间取自 PMU RTC（UTC），设备按装置所在地东八区换算后显示；RTC 的 `synced` 为 0 时显示 `--:--` 与 `--`，不启动走时。
   The time comes from the PMU RTC in UTC and the device shows it in the device's own zone, UTC+8; while the RTC reports `synced = 0` the device shows `--:--` and `--` and never starts ticking.
2. `utc` 非 0 且与本机 RTC 相差超过 5 秒时，设备用 PMU 对时命令校准一次，然后照常走时。
   When `utc` is non-zero and differs from the local RTC by more than five seconds the device calibrates once with the PMU time-sync command and then ticks as usual.
3. 分钟变化只刷新该矩形（`MODE_DU`）；每 30 分钟与跨天各对该矩形做一次页模式定稿（均衡档是 GL16）。
   A minute change refreshes only that rectangle (`MODE_DU`); every 30 minutes and at midnight the rectangle gets one page-mode settle (GL16 on the balanced profile).
4. 竖版帧、状态视图、听书模式与翻页缓存里都没有时钟：只有当前显示的横版帧会画它。
   Portrait frames, the status view, listen mode and the cached pages never carry the clock: only the landscape frame on screen paints it.
5. 设备从不推理布局：矩形与字号只来自该头，配套端不给就整帧照旧。
   The device never derives layout: the rectangle and sizes come only from this header, and without it the whole frame is used as before.

配套端的看板 JSON 用同一份数据描述这条头，`readpico-canvas dashboard --device-clock` 会写下它：
The companion's board JSON describes the header with the same numbers, and `readpico-canvas dashboard --device-clock` writes it:

```json
"device_clock": {
  "rect": [44, 150, 530, 320],
  "time_px": 206,
  "date_px": 31,
  "date_gap": 26,
  "font": "ChillDuanSansVF"
}
```

`font` 段写的是**设备侧**字体名：该 TTF 必须位于设备 TF 卡 `fonts/` 目录下（文件名去掉扩展名即字体名，例如
`fonts/ChillDuanSansVF.ttf`）。卡上没有这个文件时设备回退到当前阅读字体，并把**实际使用**的字体名与是否命中
写进 `GET /state` 的 `clock_font` / `clock_font_ok`，发送端据此发现两侧字形不一致；不带 `font` 段时设备用当前阅读字体，
算作命中。配套端的 `--font <TTF>` / App 内置字体必须与设备卡上是同一份文件。
The `font` field names a font **on the device**: that TTF must sit under the card's `fonts/` folder (the
font name is its file name without the extension, e.g. `fonts/ChillDuanSansVF.ttf`). When the file is
missing the device falls back to the current reading font and reports the font it **actually** used plus
whether the request was met in `GET /state`'s `clock_font` / `clock_font_ok`, so the sender can catch the
mismatch; without the field the device uses its current reading font and counts that as a match. The
companion's `--font <TTF>` — and the app's bundled copy — must be the same file as the one on the card.

### 响应 / Responses

| 状态 / Status | 含义 / Meaning |
| --- | --- |
| `200` | 已接收并排队刷新 / accepted and queued for refresh；正文 `<ok> <W>x<H> <处理毫秒>ms` |
| `400` | 请求不完整，或固定档收到另一朝向的帧 / malformed request, or a frame of the other orientation while a manual gear is pinned |
| `408` | 接收超时或中断 / receive timeout or aborted body |
| `411` | 缺少 Content-Length / missing Content-Length |
| `413` | 超过 2 MiB / body too large |
| `415` | 不是支持的图片类型 / unsupported media type |
| `422` | 尺寸不对、1bpp 长度不对、解码失败、页头、`X-Canvas-Clock` 或 `X-Canvas-Slideshow` 不合法 / wrong size, wrong 1bpp length, decode failure or invalid page / clock / slideshow headers |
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
二合一无线屏幕下响应头同时带 `X-Canvas-Protocol: 1` 与 `X-Listen-Protocol: 1`，`page` 按当前活跃显示模式返回 `canvas` 或 `listen`，且始终包含 `listen` 对象（见 7.1）。
No request body. The response is `application/json` with `X-Canvas-Protocol: 1` and `Cache-Control: no-store`.
On the merged Wireless screen the headers carry both `X-Canvas-Protocol: 1` and `X-Listen-Protocol: 1`, `page` follows the active display mode (`canvas` or `listen`), and a `listen` object is always present (see 7.1).

| 字段 / Field | 类型 / Type | 含义 / Meaning |
| --- | --- | --- |
| `protocol` | number | 协议版本，当前 1 / protocol version, currently 1 |
| `page` | string | 当前活跃模式，画布为 `canvas`，听书为 `listen` / active mode, `canvas` or `listen` |
| `mode` | string | `sta` 或 `ap` / `sta` or `ap` |
| `ready` | bool | 网络可用 / network usable |
| `mdns` | bool | mDNS 已注册 / mDNS registered |
| `ssid` | string | 当前网络名；AP 模式为热点名 / current SSID; the hotspot name in AP mode |
| `ip` | string | 点分地址；AP 模式为空 / dotted address; empty in AP mode |
| `url` | string | 可访问基地址 / reachable base URL |
| `width`, `height` | number | 当前画布尺寸：竖版 684 × 1216，横版 1216 × 684 / current canvas size: 684 × 1216 in portrait, 1216 × 684 in landscape |
| `orientation` | string | 当前呈现朝向 `portrait` 或 `landscape`；旧固件没有该字段 / current orientation, `portrait` or `landscape`; older firmware omits it |
| `page_count` | number | 设备缓存的页数，至少 1 / cached pages, at least 1 |
| `page_index` | number | 当前显示页，0 基 / page on screen, zero-based |
| `frames` | number | 成功接收的帧数 / accepted frames |
| `failures` | number | 被拒绝的帧数 / rejected frames |
| `last_ms` | number | 最近一次处理毫秒数，含请求的持久化写入 / last processing duration in ms, including a requested persist |
| `last_upload_ms` | number | 最近成功帧的设备开机毫秒数；0 表示没有 / device uptime ms of the last frame; 0 if none |
| `uptime_ms` | number | 设备开机毫秒数 / device uptime in ms |
| `charge_state` | string | 充电态：`unknown` / `idle` / `charging` / `full` / `fault`；旧固件或未配置页面没有该字段 / charge state: `unknown`, `idle`, `charging`, `full` or `fault`; absent on older firmware or when the page does not supply it |
| `on_usb` | bool | 是否接着 USB 电源（PMU 的 CHARGE_PIN_HIGH）；与 `charge_state` 同时出现 / whether USB power is present (the PMU's CHARGE_PIN_HIGH); appears together with `charge_state` |
| `clock_font` | string | 设备端时钟**实际**使用的字体名；未启用时钟为空串，旧固件没有该字段 / the font the device clock actually uses; empty while no clock runs, absent on older firmware |
| `clock_font_ok` | bool | 请求的 `font` 是否在卡上命中；未启用时钟为 false / whether the requested `font` was found on the card; false while no clock runs |
| `sd_free` | number | TF 卡剩余字节；无卡或旧固件没有该字段，按 0 处理 / free bytes on the TF card; absent without a card or on older firmware, read as 0 |
| `sd_total` | number | TF 卡总字节；无卡或旧固件没有该字段，按 0 处理 / total bytes on the TF card; absent without a card or on older firmware, read as 0 |

响应示例 / Example response:

```json
{"protocol":1,"page":"canvas","mode":"sta","ready":true,"mdns":true,
 "ssid":"Home","ip":"192.168.1.50","url":"http://192.168.1.50",
 "orientation":"portrait","width":684,"height":1216,"page_count":3,"page_index":1,
 "frames":3,"failures":0,
 "last_ms":238,"last_upload_ms":120000,"uptime_ms":500000,
 "charge_state":"charging","on_usb":true,
 "clock_font":"","clock_font_ok":false,"sd_free":15200000000,"sd_total":16000000000}
```

发送端在指定了 `device_clock.font` / `--font` 时，应比对 `clock_font` 与请求的字体名：不一致说明卡上没有那份 TTF，
时间会与看板其余部分字形不同。`clock_font` 为空串时无法判断——它可能是「此刻没有设备端时钟」，也可能是「帧刚落地、还没到下一轮 tick 解析字体」，两种都不是不一致；字段缺失（旧固件）或读不到状态同样不作判断。帧落地后的头几次轮询仍会看到上一帧的字体名，所以判定要重试，别拿第一次结果当结论。
When a `device_clock.font` / `--font` was requested, the sender should compare `clock_font` with it: a
mismatch means that TTF is not on the card and the time will not match the rest of the board. An empty
`clock_font` cannot be judged — it may mean "no device clock right now", or "the frame just landed and the
font is resolved on the next tick", and neither is a mismatch; a missing field (older firmware) or an
unreadable state is also left unjudged. The first polls after a frame lands still see the previous frame's
font name, so the verdict needs retries rather than the first answer.

状态码 / Statuses:

| 状态 / Status | 含义 / Meaning |
| --- | --- |
| `200` | 状态可用 / state available |
| `404` | 页面未提供该地址 / no such endpoint on this page |

配套端以 `ready` 判断绿灯：为 `true` 表示可上传；请求失败或超时按未连接展示。
The companion keys its indicator off `ready`: `true` means uploads work; a failed or timed-out request shows as disconnected.

---

## 4.5 取回当前画面 / Read the current screen

```
GET /screen[?bpp=1|4]
```

画布页把**当前物理 framebuffer** 回传，用来核对「设备上到底显示了什么」——包括设备自己
绘制的内容（设备端时钟、状态栏）。只读，不改变任何显示状态。缺省 `bpp=1` 压成 1bpp；
`bpp=4` 直接回面板原生的 16 级灰（不丢灰阶，镜像看着才不碎）。
The canvas page returns the **physical framebuffer**, so a tool can check what the panel actually shows,
including anything the device itself painted (its clock, status bar). Read-only: nothing on screen
changes. The default `bpp=1` packs it into 1bpp; `bpp=4` returns the panel's native 16 levels, so a
mirror keeps the gray levels instead of crushing them.

| 项 / Item | 值 / Value |
| --- | --- |
| 响应体（`bpp=1`）| 面板尺寸的 1bpp：MSB 先、`1` = 白、每行末尾补零，与 `POST /image` 的 1bpp 同构 / panel-sized 1bpp: MSB first, `1` = white, rows zero-padded, the same layout `POST /image` takes |
| 响应体（`bpp=4`）| 面板 framebuffer 原样：每像素 4 bit，**偶数 x 在低半字节**，即内部布局直出，1216×684 时为 415,872 字节 / the panel framebuffer as it is: 4 bits per pixel, **even x in the low nibble**, its internal layout straight out, 415,872 bytes at 1216×684 |
| `Content-Type` | `image/x-readpico-1bpp` / `image/x-readpico-4bpp` |
| `X-Screen-Width` / `X-Screen-Height` | 面板物理尺寸，横放的本机是 `1216` / `684` / the panel's physical size, `1216`, `684` on this board |
| `X-Screen-Bpp` | 实际回传的位深，`1` 或 `4`；旧固件没有这个头，按 `1` 处理 / the bit depth actually returned, `1` or `4`; older firmware omits it, read as `1` |
| `X-Screen-Orientation` | `portrait` 或 `landscape`；**这是视角提示**：`landscape` 时响应体可以直接当横图看，`portrait` 时面板内容相对它顺时针转了 90°（2026-12-13 真机确认：竖版档下宽高仍是 `1216` / `684`，只是画在面板坐标里的内容转了）/ `portrait` or `landscape`; a viewing hint: in landscape the body reads directly as the wide image, while portrait is that same panel bitmap with the content rotated 90° clockwise / `landscape` |
| `Cache-Control` | `no-store` |

传输量：1bpp = 103,968 字节（152 × 684），4bpp = 415,872 字节（608 × 684）。分块发送，客户端按 chunked 收齐即可。
103,968 bytes for 1bpp (152 × 684) and 415,872 for 4bpp (608 × 684), sent chunked; read the body to the end.

> 想在屏幕上看到**正立**的画面，客户端要把 `portrait` 的响应体顺时针旋转 90°（服务端代理
> `/api/device/screen.png` 就是这么做的，所以它给的 PNG 永远是正立的）。
> To see an **upright** image, a client rotates a `portrait` body 90° clockwise, which is what the
> server's `/api/device/screen.png` proxy does; its PNGs are always upright.

> 查询串限 64 字节：超过时里面的 `bpp` 读不到，按缺省 `1` 处理（响应会如实报 `X-Screen-Bpp: 1`）。
> The query string is capped at 64 bytes: beyond that `bpp` cannot be read and the default `1` applies,
> which `X-Screen-Bpp` then reports truthfully.

> 浏览器不要直接跨域取这个地址：取回的是裸位图，浏览器不能当图片解码。网页走服务端
> `GET /api/device/screen.png`，由它转成 8 位灰度 PNG。
> A browser must not fetch this cross-origin: the body is a bare bitmap, which no browser decodes as an
> image. The page goes through the server's `GET /api/device/screen.png`, which makes an 8-bit gray PNG.

| 状态 / Status | 含义 / Meaning |
| --- | --- |
| `200` | 有帧 / a frame is available |
| `404` | 本页不提供该接口 / this page offers no such endpoint |
| `422` | `bpp` 不是 `1` 或 `4` / `bpp` is neither `1` nor `4` |
| `503` | 帧还拿不到（刚进页、或内存不足）/ the frame is not ready yet (just entered the page, or out of memory) |

---

## 4.6 远程切朝向 / Remote orientation gear

```
PUT /orientation
```

远程切画布页的朝向档，等价于在设备上按一次那个朝向按钮，只是直接指定档位而不是循环。写 NVS（掉电保留），
但**实际应用发生在画布页下一轮 tick**——所以 `200` 只表示受理，要确认结果须重读 `/state` 的
`orientation`（或直接取 `/screen`）。
Changes the Canvas page's orientation gear remotely, exactly like pressing the in-page button once, except
that the target gear is named outright. It is stored in NVS (kept across power loss) and applied on the
page's **next tick**, so a `200` only means accepted: re-read `orientation` from `/state`, or fetch
`/screen`, to confirm.

| 项 / Item | 值 / Value |
| --- | --- |
| 正文 / Body | 纯文本；去首尾空白、忽略大小写后须是 `portrait` / `landscape` / `auto` 之一，不超过 15 字节 / plain text; trimmed and case-insensitive it must be exactly one of `portrait` / `landscape` / `auto`, at most 15 bytes |
| 响应体 / Response | `ok <gear>\n`，例如 `ok landscape` / `ok <gear>\n`, e.g. `ok landscape` |
| 生效范围 / Scope | 只画布页；菜单、锁屏与其他页永远竖屏 / the Canvas page only; menus, the lock face and other pages stay portrait |

| 状态 / Status | 含义 / Meaning |
| --- | --- |
| `200` | 已受理（尚未应用）/ accepted, not applied yet |
| `400` | 正文读不全 / the body could not be read |
| `404` | 本页不提供该接口 / this page offers no such endpoint |
| `408` | 正文没收满（socket 超时或对端断了）/ the body did not arrive in full (socket timeout or peer closed) |
| `422` | 正文不是三档之一，或超过 15 字节 / the body is not one of the three gears, or longer than 15 bytes |

`auto` 交给加速度计（与页内按钮一致），此后 `/state` 的 `orientation` 报当前实际朝向，设备可能自行换向。
手动档（`portrait` / `landscape`）钉住朝向，另一种尺寸的 `POST /image` 仍按 `400` 拒绝（见第 3 节）。
`auto` hands over to the accelerometer, as the in-page button does; after that `/state` reports the actual
orientation and the device may turn by itself. A manual gear pins it, and a `POST /image` of the other size
is still refused with `400` (section 3).

> 安全：设备 HTTP 无鉴权、明文，本接口是设备第一个写自身设置的接口，只在内网用。
> Security: device HTTP is unauthenticated and plaintext, and this is the device's first endpoint that
> writes its own settings. Use it on the LAN only.

---

## 5. 客户端行为 / Client behaviour

1. 读取图片，按当前朝向的画布比例（竖版 684:1216，横版 1216:684）等比缩放，不足处填白。
   Load the image, scale preserving aspect ratio into the current canvas (684:1216 portrait, 1216:684 landscape), fill the remainder white.
1. 发送前读一次 `GET /state`：`orientation` 决定帧尺寸；固定档朝向与要发的帧不一致时设备会返回 `400`。
   Read `GET /state` once before sending: `orientation` decides the frame size; when a manual gear disagrees the device answers `400`.
2. 首选预抖动成 1bpp（行首对齐、MSB 先、1 为白），以 `image/x-readpico-1bpp` 发送；需要兼容时改用 8 位 PNG。
   Prefer dithering to 1bpp (row-aligned, MSB first, 1 = white) and sending `image/x-readpico-1bpp`; fall back to 8-bit PNG for compatibility.
3. `POST` 到 `http://<设备 IP>/image`，带 `Content-Length`；需要重启后保留时加 `X-Canvas-Persist: 1`。
   `POST` to `http://<device IP>/image` with `Content-Length`; add `X-Canvas-Persist: 1` to keep the frame across reboots.
4. 读响应正文；非 200 时把状态码和正文原样报给用户。
   Read the body; on non-200, surface the status and body to the user unchanged.
5. 任务看板由配套端把 JSON 渲染成 684 × 1216 的 16 级灰阶 PNG（可选 1bpp），再按上面的接口发送；设备不需要知道看板结构，也没有新增端点。配套端默认 PNG，`--1bpp` 才改黑白。渲染输出在送出前量化到 16 级（每个像素值都是 17 的整数倍），所以设备端的 4bpp 抖动成为空操作，文字边缘保持稳定。
   The companion renders a task-board JSON into a 684 × 1216 16-level grayscale PNG (or an optional 1bpp frame) and sends it through the endpoint above; the device does not know the board structure, and no new endpoint was added. The companion defaults to PNG and only uses monochrome with `--1bpp`. The render is quantized to 16 levels before it goes out (every pixel value is a multiple of 17), so the device's 4bpp dithering becomes a no-op and glyph edges stay stable.
6. 横版且在 JSON 里有 `clock` 区块时，配套端按定稿两栏版式输出**单页**：左栏时间 / 日期 / 天气，右栏名言 / 今日任务，边距 44，不画页眉页脚，也不分页。天气取自 Open-Meteo（默认保定·徐水 `39.02, 115.66`），取数失败时回落看板 JSON 里 `weather` 区块存的上一次值，再没有就画「—」。今日任务只看 `due` 为今天或更早、且未勾选的条目，最多三条，超出只报「还有 N 项」。这些全部是客户端行为，协议不变。
   With landscape plus a `clock` block in the JSON the companion writes a **single page** in the finished two-column layout: time / date / weather on the left, quote and today's tasks on the right, a 44 px margin, no header and no footer, and no pagination. The weather comes from Open-Meteo (保定·徐水 `39.02, 115.66` by default); when the fetch fails it falls back to the values stored in the board's `weather` block and then to「—」. Today's tasks are the undone rows whose `due` is today or earlier, at most three, with the rest reported as「还有 N 项」. All of that is client behaviour; the protocol is unchanged.
7. 内容超出一屏时配套端自动分页，按 1→N 顺序发送整组并带 `X-Canvas-Pages` / `X-Canvas-Page`；页数上限 8。字号档位与页数由看板 JSON 的 `font_size` 与渲染结果决定，客户端只负责预览与发送。
   When content overflows one screen the companion paginates automatically, sends the whole set 1→N with `X-Canvas-Pages` / `X-Canvas-Page`, and caps the set at 8 pages. The `font_size` field in the board JSON and the renderer decide the type scale and page count; the client only previews and sends.
8. 多页整组发送不是事务：中途失败时设备可能已缓存前几页。客户端应把失败报给用户；重发整组即可覆盖旧缓存。
   Sending a multi-page set is not transactional: a mid-set failure can leave the device holding earlier pages. Surface the failure; re-sending the whole set replaces the old cache.

命令行 / CLI:

```sh
readpico-canvas send 192.168.1.50 photo.jpg
readpico-canvas send 192.168.1.50 photo.jpg --1bpp --persist
readpico-canvas dashboard 192.168.1.50 board.json --font-size large
readpico-canvas dashboard 192.168.1.50 board.json --landscape --city 北京
readpico-canvas dashboard board.json --render --page 2 --preview page2.png
readpico-canvas schedule install --host 192.168.1.50 --spec board.json --yes --landscape --every 900
```

`send` 默认 16 级灰阶 PNG，`--1bpp` 改走预抖动直传，`--persist` 请求设备重启后保留（`--png` 仍被接受，已是默认）。`dashboard` 默认 16 级灰阶 PNG，自动分页并整组发送；`--font-size` 覆盖 JSON 的 `font_size`（`small` / `standard` / `large` / `xlarge`），`--page` 只影响本地预览页。`--city` 指定天气城市（也读 JSON 里 `weather` 区块的 `place`），`--no-weather` 不联网，`--save-weather` 把本次取到的天气写回 JSON 供下次离线回退。`schedule install` 需要 `--yes` 确认，安装的是 launchd 任务，会在 App 未运行时继续推送；Mac App 内的「看板定时推送」是另一条路径，用 App 进程里的 Timer，退出即停，不写 LaunchAgent。
`send` sends a 16-level grayscale PNG by default; `--1bpp` takes the pre-dithered direct frame and `--persist` keeps the frame across reboots (`--png` is still accepted and is now the default). `dashboard` sends 16-level grayscale PNG, paginates automatically and sends the whole set; `--font-size` overrides the JSON `font_size` (`small` / `standard` / `large` / `xlarge`), and `--page` only selects the local preview page. `--city` sets the weather city (the `weather` block's `place` is read too), `--no-weather` skips the network, and `--save-weather` writes this run's reading back into the JSON so a later offline render can fall back. `schedule install` requires `--yes`; it installs a launchd job that keeps pushing while the app is not running. The Mac app's “看板定时推送” is a separate path: it uses a timer inside the app process, stops on quit and never writes a LaunchAgent.

---

## 6. 兼容与演进 / Compatibility and evolution

- 响应带 `X-Canvas-Protocol: 1`；客户端应忽略未知头。
  Responses carry `X-Canvas-Protocol: 1`; clients ignore unknown headers.
- 新增端点、内容类型或请求头属于兼容变更；改变既有语义需要提升版本号。M3 新增 1bpp 内容类型、`X-Canvas-Persist` 和设备端缩放，PNG 仍按原语义工作。M4.6 新增可选的 `X-Canvas-Pages` / `X-Canvas-Page` 与 `/state` 的 `page_count` / `page_index`；不带页头的请求与 M3 完全相同，版本号仍为 1。M33 新增可选 `X-Canvas-Slideshow`（多页自动翻页间隔秒），不带时行为不变。
  New endpoints, content types or headers are compatible additions; changing existing semantics bumps the version. M3 adds the 1bpp content type, `X-Canvas-Persist` and device-side scaling while PNG keeps its original meaning. M4.6 adds the optional `X-Canvas-Pages` / `X-Canvas-Page` headers and `page_count` / `page_index` in `/state`; requests without page headers behave exactly as in M3, and the version stays 1. M33 adds the optional `X-Canvas-Slideshow` header (auto-paging interval in seconds); without it nothing changes.
- M5 新增听书页与 listen v1：`POST /listen/chapter`、WebSocket `/listen`、`/state` 的 `listen` 对象；画布端点与语义不变，版本号仍为 1，见第 7 节。WebSocket 增量帧仍在计划中。
  M5 adds the Listen page and listen v1: `POST /listen/chapter`, the `/listen` WebSocket and the `listen` object in `/state`; canvas endpoints and semantics are unchanged and the version stays 1 (see section 7). WebSocket incremental frames remain planned.
- M10 在 WS `/listen` 新增 `layout` 下行消息与 `listen` 对象的 `font_px` / `line_spacing` / `layout_seq`；旧客户端不发该消息时行为完全不变，版本号仍为 1。
  M10 adds the `layout` message on WS `/listen` and `font_px` / `line_spacing` / `layout_seq` in the `listen` object; clients that never send it see no change, and the version stays 1.

---

## 7. 听书同步 / Listen sync

墨水瓶只当显示屏：播放端（M5-A 是 `listen-sim`，M5-B 是 Mac 播放器）在本地播放音频，把当前这一章的文字与句子边界推给设备；设备排版、显示并反白当前句，用户点句子或按 KEY2 时经反向通道把序号发回播放端。设备不存书、不存音频、不写闪存。
The e-ink device is only a display: the player (the `listen-sim` CLI in M5-A, the Mac player in M5-B) plays audio locally and pushes the current chapter's text and sentence boundaries to the device. The device lays out and shows the text, reverses the current sentence, and sends sentence numbers back when the user taps a sentence or presses KEY2. The device stores no books, no audio and writes no flash.

端点只在「无线屏幕」页打开期间提供；页离开后全部停止。
The endpoints exist only while the Wireless screen page is open; leaving the page stops all of them.

| 端点 / Endpoint | 用途 / Purpose |
| --- | --- |
| `POST /listen/chapter` | 上传一章文字与句子边界 / upload one chapter's text and sentence starts |
| `GET /state` | 与画布页兼容的状态，外加 `listen` 对象 / canvas-compatible state plus the `listen` object |
| `ws://<设备>/listen` | 状态、心跳与反向 tap/control / state, heartbeat and reverse tap/control |

### 7.1 状态 / State

`GET /state` 的公共字段与第 4 节相同，`page` 为 `"listen"`；`page_count` / `page_index` 表示设备端文字的排版页数与当前页（0 基），没有文字时为 1 / 0；`frames` / `failures` 表示成功/失败的章节上传数。响应头同时带 `X-Canvas-Protocol: 1` 与 `X-Listen-Protocol: 1`。
`GET /state` keeps the fields from section 4 with `page` set to `"listen"`; `page_count` / `page_index` are the text layout page count and current page (zero-based), 1 / 0 when no text is loaded; `frames` / `failures` count accepted and rejected chapter uploads. The response carries both `X-Canvas-Protocol: 1` and `X-Listen-Protocol: 1`.

二合一无线屏幕下同一地址同时承载两种模式：收到图片并显示时 `page` 为 `"canvas"`，显示已排版的章节时为 `"listen"`；`listen` 对象无论当前显示哪种模式都完整输出，便于播放端随时读取连接与章节状态。`page_count` / `page_index` 与 `frames` / `failures` 跟随当前活跃模式（画布报画布页与帧数，听书报正文排版页与章节数）。
On the merged Wireless screen one address serves both modes: `page` is `"canvas"` while an image is shown and `"listen"` while a laid-out chapter is shown. The `listen` object is complete in both modes so the player can always read connection and chapter state. `page_count` / `page_index` and `frames` / `failures` follow the active mode (canvas pages and frames, or text layout pages and chapter counts).

`listen` 对象 / the `listen` object:

| 字段 / Field | 类型 / Type | 含义 / Meaning |
| --- | --- | --- |
| `connected` | bool | 有 WebSocket 客户端 / a WebSocket client is attached |
| `chapter_id` | string | 当前章节 id，没有时为空串 / current chapter id, empty when none |
| `chapter_index`, `chapter_total` | number | 章节序号与总数 / chapter number and total |
| `chapter_seq` | number | 组件分配的章节序号 / component-assigned chapter sequence |
| `text_ready` | bool | 排版完成 / layout finished |
| `sentence` | number | 当前句，0 基 / current sentence, zero-based |
| `sentences` | number | 本章句子数 / sentences in this chapter |
| `playing` | bool | 播放端报告正在播放 / the player reports playing |
| `font_px` | number | 设备端字号 px，0 表示尚未设置 / device font size in px, 0 when unset |
| `line_spacing` | number | 设备端行距百分比，0 表示尚未设置 / device line-spacing percent, 0 when unset |
| `layout_seq` | number | 已应用的 `layout` 消息数 / applied `layout` messages |

```json
{"protocol":1,"page":"listen","mode":"sta","ready":true,"mdns":true,
 "ssid":"Home","ip":"192.168.1.50","url":"http://192.168.1.50",
 "width":684,"height":1216,"page_count":9,"page_index":1,
 "frames":1,"failures":0,"last_ms":12,"last_upload_ms":123456,"uptime_ms":500000,
 "listen":{"connected":true,"chapter_id":"ch04","chapter_index":4,"chapter_total":52,
           "chapter_seq":3,"text_ready":true,"sentence":37,"sentences":102,"playing":true,
           "font_px":48,"line_spacing":150,"layout_seq":1}}
```

### 7.2 `POST /listen/chapter`：上传一章

- `Content-Type: application/x-readpico-listen-chapter`
- 必须带 `Content-Length`；可带 `X-Listen-Protocol: 1`。
- 正文是二进制小端，避免大 JSON 在设备上产生大量堆分配。章节正文永远走 HTTP，不走 WebSocket。

以下整数均为小端 / all integers little-endian:

| 偏移 / Offset | 长度 / Bytes | 字段 / Field | 说明 / Notes |
| --- | --- | --- | --- |
| 0 | 4 | `magic` | ASCII `RPL1` / `0x52 0x50 0x4C 0x31` |
| 4 | 2 | `version` | u16，必须为 1 / must be 1 |
| 6 | 2 | `flags` | u16，必须为 0，保留 / must be 0, reserved |
| 8 | 2 | `chapter_index` | u16，1..9999 |
| 10 | 2 | `chapter_total` | u16，1..9999（允许分级章节号，如 `1108` 大于 `chapter_total`） / u16, 1..9999 (hierarchical index > total allowed) | |
| 12 | 2 | `sentence_count` | u16，1..4096 |
| 14 | 2 | `chapter_id_len` | u16，1..32 |
| 16 | 2 | `title_len` | u16，0..256 |
| 18 | 2 | `book_title_len` | u16，0..256 |
| 20 | 4 | `text_len` | u32，1..131072（128 KiB） |
| 24 | `chapter_id_len` | `chapter_id` | UTF-8，只允许 `[A-Za-z0-9_-]` |
| … | `title_len` | `title` | UTF-8，可空 / may be empty |
| … | `book_title_len` | `book_title` | UTF-8，可空 / may be empty |
| … | 4 × `sentence_count` | `sentence_starts` | 每句的 UTF-8 字节偏移 / per-sentence UTF-8 byte offset |
| … | `text_len` | `text` | UTF-8 正文 / UTF-8 body |

总长必须严格等于 `24 + chapter_id_len + title_len + book_title_len + 4 × sentence_count + text_len`，也等于 `Content-Length`；超过 256 KiB 返回 `413`。
The total must be exactly `24 + chapter_id_len + title_len + book_title_len + 4 × sentence_count + text_len` and equal `Content-Length`; over 256 KiB returns `413`.

校验 / Validation:

- `sentence_starts[0] == 0`，严格递增，每个都小于 `text_len`，且落在 UTF-8 字符起始字节上（不能指向续字节）。
  `sentence_starts[0] == 0`, strictly increasing, each below `text_len`, and each on a UTF-8 lead byte (never a continuation byte).
- `text` 非空、合法 UTF-8、无嵌入 NUL；`title` / `book_title` 无 NUL。
  `text` is non-empty, valid UTF-8 and NUL-free; `title` / `book_title` contain no NUL.
- `version` / `flags` 不符、长度不符、偏移非法或字段越界 → `422`。
  A bad `version` / `flags`, a length mismatch, an invalid offset or an out-of-range field returns `422`.

成功响应 / Success response:

```
HTTP/1.1 200 OK
X-Listen-Protocol: 1
X-Listen-Chapter-Seq: 3

ok <text_len> <sentence_count> accepted
```

`X-Listen-Chapter-Seq` 是服务启动后单调递增的章节序号。`200` 只表示已接收并复制，排版是异步的；设备排版完成后经 WebSocket 发 `ready`。
`X-Listen-Chapter-Seq` is a chapter sequence that increases monotonically for the life of the service. A `200` means only that the body was accepted and copied; layout is asynchronous, and the device sends `ready` over the WebSocket once it finishes.

| 状态 / Status | 含义 / Meaning |
| --- | --- |
| `400` | 请求不完整 / malformed request |
| `408` | 接收超时或中断 / receive timeout or aborted body |
| `411` | 缺少 Content-Length / missing Content-Length |
| `413` | 超过 256 KiB / body too large |
| `415` | Content-Type 不对 / wrong media type |
| `422` | 内容不合法 / invalid payload |
| `503` | 无线屏幕未就绪或内存不足 / wireless screen not ready or out of memory |

### 7.3 WebSocket `/listen`

- 地址 / URL: `ws://<设备地址>/listen`
- 同一时间只接受一个客户端；新连接替换旧连接，旧连接被关闭。
  One client at a time; a new connection replaces and closes the old one.
- 所有帧都是 UTF-8 JSON 文本帧，单帧上限 4 KiB；章节正文永远走 HTTP。
  Every frame is UTF-8 JSON text and at most 4 KiB; chapter bodies always use HTTP.
- 设备发现客户端后发送 `hello`；客户端连上后立即发一帧 `ping` 可促发它。有章节时带上章节字段。
  The device sends `hello` once it discovers the client; an immediate `ping` after connecting prompts it. Chapter fields appear once a chapter exists.

```json
{"t":"hello","protocol":1,"text_ready":false}
{"t":"hello","protocol":1,"chapter_id":"ch04","chapter_seq":3,"text_ready":true,"sentences":102,"sentence":37,"playing":true}
```

播放端 → 设备 / player to device:

```json
{"t":"state","chapter_id":"ch04","chapter_seq":3,"sentence":37,"playing":true,"position_ms":123456,"rate":1.5}
{"t":"ping"}
{"t":"layout","font_px":48,"line_spacing":150}
```

- `chapter_seq` 可选；有值时须与已接收的章节匹配，缺省时按 `chapter_id` 匹配。不匹配的 `state` 忽略。
  `chapter_seq` is optional; when present it must match the accepted chapter, otherwise `chapter_id` is used. A mismatched `state` is ignored.
- `rate` 可选，播放倍速（如 `0.75`、`1.0`、`1.25`、`1.5`、`1.75`、`2.0`）；省略或非法时设备保留当前倍速，初次默认 `1.0`。
  `rate` is the optional playback rate (e.g. `0.75`, `1.0`, `1.25`, `1.5`, `1.75`, `2.0`); when omitted or invalid the device keeps its current rate, initially `1.0`.
- 该章尚未排版完成时，设备保存最新的 `state`，在 `ready` 后应用。
  If layout has not finished, the device keeps the latest `state` and applies it after `ready`.
- 播放端应在换句、播放/暂停、seek 与换章时发送 `state`，并至少每 5 秒发一次 `ping` 或 `state` 作为心跳。
  Send `state` on sentence changes, play/pause, seeks and chapter changes, and send a `ping` or `state` at least every 5 seconds as a heartbeat.
- `layout` 调整墨水屏排版：`font_px` 可选，32..64；`line_spacing` 可选，120..220。至少一个字段合法才生效；设备立即按当前朗读句重排并整页刷新，同时写入 NVS，重连后仍保持。越界字段忽略，字号最终夹紧到设备支持的 36..72 档位。每次生效都会递增 `GET /state` 的 `listen.layout_seq`。
  `layout` changes the e-ink layout: `font_px` is optional, 32..64; `line_spacing` is optional, 120..220. At least one valid field is required; the device re-lays out from the current sentence, repaints the page and stores the choice in NVS so it survives reconnects. Out-of-range fields are ignored, and the font size is finally clamped to the device's 36..72 range. Each applied message increments `listen.layout_seq` in `GET /state`.

设备 → 播放端 / device to player:

```json
{"t":"tap","chapter_id":"ch04","sentence":37}
{"t":"control","chapter_id":"ch04","action":"toggle"}
{"t":"control","chapter_id":"ch04","action":"set_rate","rate":1.75}
{"t":"ready","chapter_id":"ch04","chapter_seq":3,"sentences":102}
{"t":"error","chapter_seq":3,"code":"layout","message":"..."}
{"t":"pong"}
```

- `tap`：用户点了正文第 N 句；播放端应 seek 到该句并播放。
  `tap`: the user tapped sentence N; the player seeks there and plays.
- `control`：`action` 目前为 `toggle` / `play` / `pause` / `set_rate`。`set_rate` 附带数值字段 `rate`，播放端应切换到该倍速并持久化；未知 `action` 忽略。
  `control`: `action` is currently `toggle` / `play` / `pause` / `set_rate`. `set_rate` carries a numeric `rate`; the player switches to it and persists the choice. Unknown actions are ignored.
- `ready`：排版完成，可以开始发该章的 `state`。
  `ready`: layout finished; `state` for this chapter can be sent.
- `error`：排版失败，`code` 目前为 `layout`。
  `error`: layout failed; `code` is currently `layout`.
- `pong`：对 `ping` 的回应。/ `pong`: reply to `ping`.

连接断了以后设备保留最后文字，页脚显示“已断开”；15 秒没收到任何消息显示“连接超时”，也不销毁文字。重连后播放端重新上传或补发状态即可追上。
After a disconnect the device keeps the last text and shows disconnected in the footer; 15 seconds without any message shows a timeout without dropping the text. After reconnecting, the player catches up by re-uploading the chapter or resending state.

### 7.4 设备端行为 / Device behaviour

| 操作 / Action | 设备行为 / Device behaviour |
| --- | --- |
| `state` 换句 / sentence change | 旧句与新句范围用 DU 局部刷新，不整屏 GC16 / DU over the old and new sentence ranges, never a full GC16 |
| 当前句换页 / sentence moves to another page | 自动翻到该页 / follow to that page |
| 手动翻页（滑动或 KEY1/KEY3） | 停止跟随，页脚显示“正在读第 X 页 · 点此回去” / stop following and show “正在读第 X 页 · 点此回去” |
| 点页脚提示 / tap the footer hint | 回到朗读页并恢复跟随 / jump back to the reading page and follow again |
| 点正文句子 / tap a sentence | 发 `tap N`，恢复跟随；高亮等下一次 `state` / send `tap N` and follow again; the highlight moves on the next `state` |
| KEY2 或页脚播放按钮 / KEY2 or the footer play button | 发 `control toggle` / send `control toggle` |
| 工具条「倍速 −/+」 / toolbar rate −/+ | 本地步进并局部刷新工具条，同时发 `control set_rate` / step locally, repaint the toolbar panel and send `control set_rate` |
| 页脚“重绘” / the footer redraw button | 整屏 GC16 / full-screen GC16 |
| `layout` 字号或行距 / font or spacing change | 按当前朗读句重排、整页刷新并写入 NVS / relayout from the current sentence, repaint the page and store it in NVS |

进页沿用「无线屏幕」的网络策略：已保存 WiFi 优先，未配网回退设备热点并支持页内配网。停留期间不自动休眠。
The page follows the Wireless screen's network policy: saved WiFi first, hotspot fallback when unprovisioned, with in-page provisioning. Idle auto-sleep does not run while the page is current.

### 7.5 命令行 / CLI

```sh
readpico-canvas listen-sim <设备地址或IP> <book.readerbook> [--chapter <id>] [--step <秒>] [--no-seek] [--dry-run]
```

默认选第一个句子数 ≥ 2 的章节；`--step` 默认 2.0 秒；`--dry-run` 只打印章节、句数与 payload 字节数，不联网；`--no-seek` 收到 `tap` 只打印，不跳转。模拟器按句发送 `state`，并响应设备的 `tap` / `control`；Ctrl-C 断开 WebSocket，设备显示“已断开”。
Defaults to the first chapter with at least two sentences; `--step` defaults to 2.0 seconds; `--dry-run` only prints the chapter, sentence count and payload size without using the network; `--no-seek` prints `tap` without seeking. The simulator sends `state` per sentence and reacts to device `tap` / `control`; Ctrl-C closes the WebSocket and the device shows disconnected.

---

## 8. 字体入库 / Font intake

设备端时钟按配套端指定的字体名画时间（见 3 节的 `X-Canvas-Clock`），设备必须持有同一份 TTF 才能和看板的其余部分字形一致。设备停在「无线屏幕」页时，用 `PUT /fonts` 把字体直接写进 TF 卡的 `fonts/`，不必切到传书页。
The device clock paints the time with the font name the companion names (see `X-Canvas-Clock` in section 3), so the device must hold the same TTF or the time will not match the rest of the board. While the device sits on the Wireless screen, `PUT /fonts` writes the font straight into the card's `fonts/`, with no need to open the transfer page.

```
PUT /fonts?name=<percent-encoded>&overwrite=1
Content-Length: <字节数 / bytes>
```

| 参数 / Parameter | 必填 / Required | 含义 / Meaning |
| --- | --- | --- |
| `name` | 是 / yes | 百分号编码的文件名，扩展名 `.ttf` / `.otf`（大小写不敏感），≤ 120 字节 / percent-encoded file name with a `.ttf` / `.otf` suffix (case-insensitive), ≤ 120 bytes |
| `overwrite` | 否 / no | `1` 才允许替换卡上同名文件 / only `1` replaces a same-named file on the card |

正文是字体文件本身，不需要 `Content-Type`。成功时 `200`，响应正文：

The body is the font file itself; no `Content-Type` is needed. Success answers `200` with:

```json
{"ok":true,"name":"SourceHanSans.ttf","bytes":16777216}
```

| 状态 / Status | 含义 / Meaning |
| --- | --- |
| `200` | 已写入 `fonts/<name>` / written to `fonts/<name>` |
| `400` | 缺 `name`，或名字不合法（路径分隔符、`..`、前导点、控制字符、别的扩展名），或正文为空 / missing `name`, an illegal name (separator, `..`, leading dot, control byte, other suffix) or an empty body |
| `403` | `Host` 不是设备自己的地址（跨站写入）/ the `Host` header is not the device's own address (cross-site write) |
| `405` | 不是 `PUT` / not a `PUT` |
| `408` | 正文接收超时，卡上未保存 / the body timed out; nothing is saved |
| `409` | TF 卡不可用，同名文件已存在且没带 `overwrite=1`，或正在接收另一份字体 / no usable TF card, the name exists without `overwrite=1`, or another font is still being received |
| `413` | 正文超过 32 MiB；响应体带 `limit` / body over 32 MiB; the body carries `limit` |
| `507` | 卡上空间不足（响应体带 `needed` / `free`），或写入、改名失败 / not enough room (the body carries `needed` / `free`), or the write or rename failed |

空间判断在接收正文之前：剩余字节必须 ≥ 正文 + 64 KiB 余量，否则直接 `507`，不再传。失败时不会留下 `.part` 或其它残留；同名覆盖走 `.upload-backup` 中转，旧文件在失败时会被挪回，所以 `fonts/` 里始终有一份可用字体。
The space check happens before the body is received: free bytes must be at least the body plus a 64 KiB margin, otherwise the request answers `507` and nothing is transferred. A failure leaves no `.part` or other residue; replacing a name goes through an `.upload-backup` hop and the old file is moved back on failure, so `fonts/` always keeps one usable font.

上传成功后设备在下一轮 tick 重扫字体目录；时钟正走时时只用一次矩形 DU 就能换上新字形，不必等下一次推送。
After a successful upload the device rescans the font directory on its next tick; while the clock runs, one rectangle DU is enough to paint the new glyphs, with no need to wait for the next push.

空间上限与目录：单份字体 ≤ 32 MiB，目录固定为 `/sdcard/fonts`（设备字体扫描的路径之一）。当前固件的字体扫描只认 `.ttf`，上传 `.otf` 会被存下来但不会出现在字体列表里。
Limits and directory: one font is at most 32 MiB, and the directory is always `/sdcard/fonts`, one of the device font scan's paths. The current firmware font scan only accepts `.ttf`, so an uploaded `.otf` is stored but never listed.

命令行 / CLI:

```sh
readpico-canvas font 192.168.1.50 SourceHanSans.ttf
readpico-canvas font 192.168.1.50 SourceHanSans.ttf --overwrite
```

`font` 先读 `GET /state` 的 `sd_free` 判空间，不足时报「需要 X MB，卡上剩 Y MB」并退出；上传后轮询 `/state` 最多 5 秒直到 `clock_font` 变成该字体名，再打印 `clock_font` / `clock_font_ok` 与结论。设备没在走时钟时（例如停在状态页）`clock_font` 为空，此时只提示字体已在卡上。`--overwrite` 才允许替换同名文件。
`font` reads `sd_free` from `GET /state` first and exits with “needs X MB, the card has Y MB” when it does not fit; after the upload it polls `/state` for up to 5 seconds until `clock_font` becomes that font name, then prints `clock_font` / `clock_font_ok` and a verdict. With no device clock running (for example on the status view) `clock_font` is empty, and the command only notes that the font is on the card. Only `--overwrite` replaces a same-named file.
