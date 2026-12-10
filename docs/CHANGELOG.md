# 版本变更 / Changelog

按日期和作者简述对用户可见的功能变化；详细实现历史见 Git。使用方法见 [README](../README.zh-CN.md)。
User-visible changes by date and author; Git retains implementation history. See [README](../README.md) for usage.

## 2026-12-10

- 横屏时钟看板定稿与灰阶清晰度（M16）：横版看板在含 `clock` 区块时按定稿两栏单页排版（边距 44；左栏时间 206px / 日期 31px / 天气图标 84 + 温度 84 + 天气 30 + 区间 24 + 地名 24，三段 space-around；右栏名言 40px / 作者 20px / 细线 + 「今日 · N 项」+ 任务 31px（框 26、到期 20），两段 space-around），去掉页眉页脚，最小字号 20px；新增 `weather` 区块（地名 + 上次温度/区间/天气码）与任务 `due` 日期，天气取自 Open-Meteo（默认保定·徐水），取数失败回落 JSON 里上一次的值；右栏只列今天或逾期未完成的任务，最多三条，超出显示「还有 N 项」。渲染输出在发送前量化到 16 级灰阶（每个像素值都是 17 的整数倍），设备端抖动成为空操作，灰阶文字明显清晰于 1bpp。固件修掉画布半字节序：`canvas_blit_*` 与 `epd_draw_pixel` / `continuous_du` 统一为「偶数 x 在低半字节」，消除竖版细笔画左右抖 1px；宿主测试新增逐点参考对照与逐字节恒等断言。`readpico-canvas send` 默认改为 16 级灰阶 PNG（`--1bpp` 才直传）；`dashboard` 新增 `--city` / `--no-weather` / `--save-weather`；`schedule install` 必须 `--yes` 并说明「App 未运行也会推送」。Mac App「看板设置」新增「看板定时推送」（开关 + 5/15/30/60 分钟），用 App 内 Timer，退出即停，不写 LaunchAgent。
  Landscape clock board finalized and grayscale legibility (M16): with a `clock` block the landscape board takes the finished two-column single page (44 px margin; left column time 206 px, date 31 px, weather icon 84 with temperature 84, summary 30, range 24 and place 24 in three space-around segments; right column quote 40 px, author 20 px, hairline plus 「今日 · N 项」 and tasks at 31 px with a 26 px box and 20 px due, in two space-around segments), with no header and no footer and a 20 px minimum size; a `weather` block (place plus the last temperature, range and weather code) and a task `due` date are new, the weather comes from Open-Meteo (保定·徐水 by default) and a failed fetch falls back to the values stored in the JSON; the right column lists only today's or overdue undone tasks, at most three, with「还有 N 项」for the rest. The render is quantized to 16 grayscale levels before sending (every pixel value is a multiple of 17), so the device's dithering becomes a no-op and grayscale text is visibly clearer than 1bpp. The firmware fixes the canvas nibble order: `canvas_blit_*`, `epd_draw_pixel` and `continuous_du` now agree that an even x sits in the low nibble, which removes the 1 px left/right jitter on thin portrait strokes; the host tests gain a per-pixel reference comparison and a byte-identity assertion. `readpico-canvas send` now defaults to a 16-level grayscale PNG (`--1bpp` selects the direct frame); `dashboard` adds `--city` / `--no-weather` / `--save-weather`; `schedule install` requires `--yes` and states that it keeps pushing while the app is not running. The Mac app's dashboard settings gain “看板定时推送” (switch plus 5/15/30/60 minutes) driven by an in-app timer that stops on quit and never writes a LaunchAgent.

## 2026-12-09

- 无线屏幕横屏（M14）：「无线屏幕」页新增「朝向」三档（竖屏 / 横屏 / 自动），选择写入 NVS；横屏为面板原生 1216×684，状态页、配网列表、密码键盘与听书正文/工具条按朝向重排，菜单把手落在右上角；自动档每 200 ms 读一次加速度计 6D 判定，连续保持 2 s 才换向（平躺不参与），收帧与听书重排进行中不换。帧尺寸即朝向：`POST /image` 接受 684×1216 与 1216×684，手动档收到另一朝向的帧返回 400；`GET /state` 新增 `orientation` 并让 `width`/`height` 随朝向报；持久化帧头带宽高，两种朝向都能保存与恢复。配套端 `readpico-canvas send` / `dashboard` / `schedule install` 新增 `--landscape`，发送前用 `GET /state` 核对朝向；Mac 编辑器与 iOS 传图按设备当前朝向准备帧。
  Wireless Screen landscape (M14): the Wireless Screen page gains a three-gear orientation control (portrait / landscape / auto) persisted in NVS; landscape is the panel's native 1216×684, with the status view, network list, password keyboard and Listen body/toolbar re-laid out and the menu handle in the top-right corner; the auto gear polls the accelerometer 6D verdict every 200 ms and only turns after the same verdict holds for 2 s (flat faces never count), never while a frame is landing or Listen text is re-laying out. Frame size carries the orientation: `POST /image` accepts 684×1216 and 1216×684 and answers 400 when a manual gear gets the other orientation; `GET /state` adds `orientation` and reports `width`/`height` for the current orientation; persisted frames store their size so both orientations save and restore. The companion adds `--landscape` to `readpico-canvas send` / `dashboard` / `schedule install` with a pre-send `GET /state` check, and the Mac editor and iOS uploader prepare frames for the device's current orientation.

- 横屏时钟看板（M15）：看板新增时钟 / 月历 / 名言三种区块——特大等宽数字时钟（分钟跳变不左右抖）、当月月历（周一起首、今日反白方框）、按日稳定轮换的 93 条公版名言（可填自定义引文与作者）。横版 1216×684 下三卡整体一页；`readpico-canvas dashboard --clock` 把三张卡补到最前，Mac 编辑器「添加区块」同步支持，新增 `companion/examples/dashboard-clock.json` 示例。
  Landscape clock board (M15): the board adds clock, calendar and quote blocks — a large tabular-figure clock whose minutes do not shift sideways, the current month with Monday-first weeks and today in an inverted box, and 93 public-domain quotes rotating stably by day (a custom quote and author override both). The three cards fit one 1216×684 page; `readpico-canvas dashboard --clock` prepends the missing cards, the Mac editor's add-block menu offers all three, and `companion/examples/dashboard-clock.json` ships as an example.

## 2026-11-30

- 听书倍速与墨水屏倍速控制（M13）：配套端新增 `1.75×` 档位（0.75 / 1.0 / 1.25 / 1.5 / 1.75 / 2.0）；设备「无线屏幕」听书浮层工具条扩为 2×3，新增「倍速 −/+」并在说明行显示当前倍速，点击后本地步进并局部刷新面板，同时经 WS `control(set_rate)` 通知播放端切换并持久化；手机 / Mac 切换倍速时通过 `state.rate` 实时同步到墨水屏。
  Listen playback rate and e-ink rate control (M13): the companion adds a `1.75×` level (0.75 / 1.0 / 1.25 / 1.5 / 1.75 / 2.0); the device Wireless Screen overlay toolbar becomes 2×3 with rate −/+ buttons and shows the current rate, stepping locally and repainting only the panel while sending `control(set_rate)` over WS so the player switches and persists it; phone / Mac rate changes sync to the e-ink screen through `state.rate`.

- iOS / Mac 播放期间阅读滑动性能优化（M12）：将 `AudiobookPlayerModel` 高频更新的 `currentTimeMs` / `durationMs` 隔离到独立的 `AudiobookPlaybackProgress` 对象，仅由进度条与百分比小视图订阅；精简 `ReaderParagraphTextView` 的配置比较与拖动跟随状态写入，消除播放过程中正文 `ScrollView` 的每秒多次无效重绘。
  Smooth scrolling during playback on iOS / Mac (M12): isolate frequently updated `currentTimeMs` / `durationMs` into a separate `AudiobookPlaybackProgress` object observed only by sliders and progress labels, and trim `ReaderParagraphTextView` config comparisons and drag-state writes so the body `ScrollView` no longer invalidates every tick while playing.

- 无线屏幕首连加速与屏保入口（M11）：修复 `read_pico_net` 启动 STA 连接后未标记首次尝试已发起导致轮询重复触发 `esp_wifi_connect()` 打断握手的问题，并放宽断线重连窗口（25 秒、5 次、2 秒间隔），加快未连上前的状态轮询；「无线屏幕」状态页在存在持久化图片时新增「显示上次图片」按钮，点击即可全屏显示上次保存的画面作屏保。
  Wireless Screen faster initial WiFi and screensaver button (M11): fix `read_pico_net` leaving the initial `esp_wifi_connect()` unmarked so polling interrupted the handshake with a duplicate connect, widen the reconnect window (25 s, 5 attempts, 2 s interval), and speed up status polling before the link is ready; add a “显示上次图片” button on the Wireless Screen status view when a persisted frame exists to display it full-screen as a screensaver.

- 手机 / Mac 遥控墨水屏排版（M10）：配套端 iOS `Aa` 排版面板与 Mac 投屏面板新增「墨水屏排版」，可切换行距（紧凑 1.3× / 标准 1.5× / 宽松 1.75×）与字号（32–64 px）；投屏时经 WebSocket `layout` 消息实时下发，设备按当前朗读句重排并整页刷新，未投屏时保存在本机、连上后自动生效。设备端行距与字号写入 NVS，重启后保持；普通阅读页仍使用默认 150% 行距。
  Remote e-ink typography from phone / Mac (M10): the iOS `Aa` type sheet and the Mac cast panel add “e-ink typography” with line spacing (compact 1.3× / standard 1.5× / loose 1.75×) and font size (32–64 px); while casting they are sent over the WebSocket `layout` message and the device re-lays out from the current sentence and repaints, while offline choices persist locally and apply on the next connection. The device stores spacing and size in NVS across reboots, and ordinary reading pages keep the default 150% spacing.

- 无线屏幕二合一（M8）：设备端将「画布」与「听书」合并为统一页面「无线屏幕」（菜单保留 1 项，移除独立 `app_listen` 入口）。单一 80 端口 HTTP/WS 服务同时监听 `POST /image`、`POST /listen/chapter`、`WS /listen` 与统一 `GET /state`（双协议头且始终含 `listen` 对象）；推图/看板自动切画布模式，投屏听书自动切全屏沉浸跟读模式，并共用页内扫描配网、AP 热点回退与防空闲休眠。
  Wireless Screen 2-in-1 (M8): merge the device Canvas and Listen pages into one unified “Wireless Screen” entry (removing the separate `app_listen` menu item). One HTTP/WS server on port 80 handles `POST /image`, `POST /listen/chapter`, `WS /listen` and a unified `GET /state` (carrying both protocol headers and always including the `listen` object); pushing an image/board switches to Canvas mode and casting a chapter switches to full-screen Listen mode, sharing in-place WiFi provisioning, AP fallback and idle-sleep prevention.

- iOS 端结构精简、统一设备连接与沉浸式阅读器（M9 / M9.5）：将 iOS 底部精简为 3 个 Tab（阅读 / 任务 / 传图），「阅读」Tab 以书架为根并 push 进入全屏阅读器（书架底部保留继续阅读迷你条，重进同一本已就绪书籍不打断播放与投屏）；三个 Tab 右上角共用同一个设备连接入口与弹窗（mDNS 发现、手填地址与投屏联动）。iOS 阅读器改为微信读书式沉浸模式（顶部轻眉题、轻点空白或点底栏「收起」切换工具栏、显眼倍速胶囊、`Aa` 排版弹窗）及自然段连续排版（`UITextView` 首行缩进两字、两端对齐、跨行不断开、整句高亮与点句跳转），Mac 端布局保持不变。
  iOS 3-tab simplification, unified device connection and immersive reader (M9 / M9.5): consolidate iOS into 3 tabs (Reading / Tasks / Canvas), where Reading roots at the shelf and pushes the reader (keeping a continue-reading mini bar and preserving playback/casting when reopening the active book); all tabs share one top-right device button and connect sheet. The iOS reader adopts a full-screen immersive layout (light eyebrow, tap-blank or bottom Collapse button to toggle toolbars, prominent rate capsule, `Aa` type sheet) and continuous paragraph typesetting (`UITextView` with 2-em indent, justified text, cross-line flow, sentence highlight and tap-to-seek), while keeping the Mac layout unchanged.

- iOS 配套端、Mac/iOS 代码共用与看板 iCloud 同步（M7）：`ReadPicoKit` 支持 iOS 16+ 并新增 `DashboardSyncStore`（与 Mac 看板双向同步 `Dashboard/dashboard.json`）；抽取 `companion/Shared/` 供 Mac 与 iOS 共用书架、阅读器、播放器与上传模型；新增 `companion/ios/`（`ReadPicoIOS.xcodeproj`）应用，支持免费签名下关联 iCloud Drive 同步文件夹、后台音频与锁屏控制、任务增删改与一键发送、以及优化后的异步相册选图。
  iOS companion, shared Mac/iOS core and iCloud board sync (M7): `ReadPicoKit` adds iOS 16+ support and `DashboardSyncStore` for two-way `Dashboard/dashboard.json` sync with the Mac editor; `companion/Shared/` extracts the shared shelf, reader, player and upload models/views; `companion/ios/` (`ReadPicoIOS.xcodeproj`) adds the four-tab iOS app (Shelf / Reading / Tasks / Canvas) with security-scoped iCloud Drive folder linking, background audio and lock-screen controls, task editing/sending, and non-blocking photo picking.

## 2026-11-29

- 独立阅读器、iCloud 同步与听书沉浸模式（M6）：Mac 配套端升级为标准 Dock 窗口应用（「小纸 Pico 阅读器」），新增书架（默认通过 iCloud Drive 同步书籍与按书分文件进度）、三段式沉浸阅读器（可折叠目录、完整正文与插图、纯白/暖黄/夜间主题、字号行距调节、当前句柔和高亮跟随、点句跳转播放、macOS 媒体键控制）及 AirPlay 风格「投屏到小纸 Pico」控制，同时保留画布传图、看板编辑器与虚拟小纸屏；设备端「听书」页（及虚拟小纸屏）收到章节后自动切换全屏沉浸布局，隐藏顶部大标题与底部大按钮，长按正文或点击状态栏呼出浮层工具条（播放/暂停、重绘、字号 −/+）。
  Standalone reader, iCloud sync and immersive Listen mode (M6): the Mac companion becomes a standard Dock app (“小纸 Pico 阅读器”) with a Shelf (syncing `.readerbook` packages and per-book progress via iCloud Drive by default), a three-pane reader (collapsible TOC, full text and illustrations, light/sepia/dark themes, font size and line spacing, soft sentence highlight follow, click-to-seek playback and macOS media keys) and an AirPlay-style cast popover, while keeping Canvas, Board editor and Virtual Screen; the device Listen page (and virtual screen) switches to a full-screen layout once a chapter arrives, hiding the header and bottom buttons behind a compact status bar and an overlay toolbar (play/pause, full refresh, font size −/+) triggered by long-pressing text or tapping the status bar.

- 有声书播放器（M5-B）：Mac 菜单栏 App 新增「有声书播放器…」，支持打开 `.readerbook` 播放音频（`AVPlayer`）、章节列表与自动连播、倍速（`0.75×`～`2.0×`）、进度条拖拽与断点保存、播放期间阻止 Mac 休眠、断线自动重连；与设备「听书」页（或本地虚拟小纸屏）实时双向同步，支持设备上点击句子精确跳转和 KEY2 播放/暂停。
  Audiobook player (M5-B): the Mac menu bar app adds “有声书播放器…”, supporting `.readerbook` playback (`AVPlayer`), chapter list and auto-advance, playback speed (`0.75×`–`2.0×`), scrubbing with bookmark persistence, idle-sleep blocking while playing, and automatic reconnect; syncs bidirectionally with the device Listen page (or local Virtual Screen), including tap-to-seek and KEY2 play/pause.

- 听书同步（M5-A）与虚拟小纸屏：设备新增「听书」页与 `read_pico_listen` 组件，支持通过 `POST /listen/chapter` 与 WebSocket `/listen` 接收章节并整句反白、自动翻页、点句回跳、KEY2 播放/暂停；修复 `book_layout` 句末跨行后整页反白的下溢问题，并支持分级章节序号。配套端新增 `readpico-canvas listen-sim` 验收命令行，Mac 菜单栏 App 集成「虚拟小纸屏」（内置 `listen_virtual_device`，开窗自启、关窗退出）及单实例保护。
  Listen-sync (M5-A) and virtual screen: add the Listen page and `read_pico_listen` component to receive chapters via `POST /listen/chapter` and sync over WebSocket `/listen` with whole-sentence inverse highlight, auto-pagination, tap-to-seek and KEY2 play/pause; fix a `book_layout` unsigned underflow that inverted lines after a sentence end and allow hierarchical chapter indices. The companion adds `readpico-canvas listen-sim`, and the Mac menu bar app integrates the Virtual Screen (bundled `listen_virtual_device` with auto-start/stop) and single-instance protection.

- 看板编辑器改为任务管理器：回车新建待办、点击勾选、拖拽排序与置顶、行内备注；已完成项自动沉底并可折叠，标题与页脚收进「看板设置」；新增小/标准/大/特大字号档位。
  The board editor becomes a task manager: Return adds a todo, click to complete, drag to order or pin, notes run inline; completed tasks sink and collapse, title and footer move into settings; add small / standard / large / xlarge font sizes.
- 看板预览支持物理 1:1：按当前显示器的物理尺寸显示小纸 Pico 4.7 英寸屏幕（约 58.5 × 104.0 mm），保留「适应窗口」切换，并可切换预览页。
  Board preview adds physical 1:1: it shows the 4.7" screen at its real size (about 58.5 × 104.0 mm) using the display's physical dimensions, keeps the fit-window mode and can switch preview pages.
- 看板自动分页与设备翻页：内容超出一屏时配套端自动分页并整组发送（`X-Canvas-Pages` / `X-Canvas-Page`，最多 8 页）；固件在 PSRAM 缓存多页，设备上左右滑动或按 KEY1/KEY3 翻页，状态视图显示当前页；单页 `POST /image` 保持兼容。
  Boards paginate automatically and page on the device: overflowing content is split into a set (up to 8 pages) and sent with `X-Canvas-Pages` / `X-Canvas-Page`; the firmware caches the pages in PSRAM, the device pages by swipe or KEY1/KEY3, and the status view shows the position; single-page `POST /image` stays compatible.
- 任务看板编辑器：Mac 菜单栏 App 新增「编辑看板…」，可视化增删任务、勾选完成项、编辑卡片与标题，内容自动保存在本机；右侧 684 × 1216 实时预览，支持「适应窗口」与「1:1」切换，也可导入/导出 JSON。
  Board editor: the Mac menu bar app gains “编辑看板…”, a visual editor for tasks, check-offs, cards and titles that autosaves locally, with a live 684 × 1216 preview that fits the window or renders at 1:1 and can import/export JSON.
- 看板默认改发 16 级灰阶 PNG：`readpico-canvas dashboard` 与 `schedule` 默认不再走 1bpp，灰阶文字更清晰；需要更快时加 `--1bpp`（`--mono` 同义），旧 `--png` 仍兼容。
  Dashboards now default to a 16-level grayscale PNG: `readpico-canvas dashboard` and `schedule` no longer use 1bpp by default, so gray text stays crisp; add `--1bpp` (or `--mono`) for the faster frame, and the old `--png` flag remains compatible.

## 2026-11-28

- 任务看板：配套端新增 `readpico-canvas dashboard`，把 JSON 描述渲染成文字卡片/列表图片推送；`readpico-canvas schedule` 用 launchd 定时刷新（不写闪存）；Mac 菜单栏 App 增加「发送看板…」。示例见 `companion/examples/dashboard.json`。
  Task board: the companion CLI renders a JSON description into text cards and lists and pushes it; `readpico-canvas schedule` refreshes it on a launchd timer without writing flash; the Mac menu bar app gains “发送看板…”. See `companion/examples/dashboard.json`.
- 画布传图更快：配套端默认预抖动成 1bpp 直传，设备只做位展开与旋转；`--png` 或旧版固件仍走 PNG。
  Faster Canvas uploads: the companion now pre-dithers to 1bpp and the device only expands and rotates; `--png` and older firmware keep using PNG.
- 画布页可在设备端缩放非 684 × 1216 的 PNG（等比留白，≤ 1M 像素），方便手机快捷指令直接发图。
  The Canvas page scales off-size PNGs on-device (aspect-fit with white margins, ≤ 1M pixels), so phone shortcuts can send images directly.
- 画布支持“重启后仍显示”：发送时选中保留或加 `X-Canvas-Persist: 1`，整帧写入专用 canvas 分区，开机首次进页恢复；默认不写闪存。
  Canvas can keep the last frame across reboots: enable retain when sending or add `X-Canvas-Persist: 1`; the frame is stored in a dedicated canvas partition and restored on the first entry after boot. Nothing is written to flash by default.
- 新增 `canvas` 分区（512 KiB）；首次刷入本版本需要同时更新分区表（`idf.py flash` 默认会写入）。
  Add a 512 KiB `canvas` partition; the first flash of this version must include the updated partition table (plain `idf.py flash` does).
- 画布页支持设备端配网与热点回退：用已保存 WiFi 时保持原行为；未配网或首次进入自动使用设备热点，页内可扫描 2.4 GHz 网络、输入密码并保存，不再依赖传书页。新增 `GET /state` 实时状态与 mDNS 发现（`readpico.local`、`_readpico._tcp`），Mac App 自动列出设备并显示绿灯/未就绪，命令行增加 `state` 与 `discover`。
  The Canvas page provisions WiFi on-device and falls back to its hotspot: with saved WiFi it behaves as before, unprovisioned devices use the hotspot, and the page scans, enters and saves a password without the Transfer page. Add `GET /state` live status and mDNS discovery (`readpico.local`, `_readpico._tcp`); the Mac app lists devices and shows a green or not-ready indicator, and the CLI gains `state` and `discover`.
- 网络与凭据抽成公共组件 `read_pico_net`，传书页与画布页共用同一份 AP/STA、扫描、配网与有界重连实现；已保存的 WiFi 凭据保持兼容。
  Extract networking and credentials into `read_pico_net`, shared by the Transfer and Canvas pages for AP/STA, scanning, provisioning and bounded retries; saved WiFi credentials stay compatible.
- 新增协议契约 `docs/PROTOCOL.md` 与配套端 `companion/`（本地 Swift Package：ReadPicoKit、readpico-cli、测试）。
  Add the protocol contract `docs/PROTOCOL.md` and the `companion/` side (local Swift package: ReadPicoKit, readpico-cli, tests).
- 新增 Mac 菜单栏 App（`companion/mac/ReadPicoApp.xcodeproj`）：填一次设备 IP，选图、拖图或发剪贴板即可上屏；菜单栏图标反馈结果，地址会记住。
  Add the Mac menu bar app (`companion/mac/ReadPicoApp.xcodeproj`): enter the device IP once, then pick, drop or paste an image; the menu bar symbol reports the result and the address is remembered.

## 2026-10-09

- 锁屏：未单独选择时默认关机（EN=0，长按约 1 秒开机）。已保存的浅睡或深睡不变。
  Power-key lock defaults to power-off when no mode is stored. A saved light or deep choice stays.
- 空闲 2 分钟自动锁屏，睡眠档仍按已选的浅睡、深睡或关机。传书页停留期间不计时。
  Lock after 2 minutes idle, using the saved light, deep, or power-off mode. The transfer page does not count idle time.

## 2026-09-28 · UNSaWEN

- 阅读：进入书架先确认是否续读；ZIP目录连续读取、字宽测量不生成位图，当前章先排起始/续读页，其余分页分批补齐。
  Confirm resume before opening the last book; read ZIP directories sequentially, measure advances without rasterizing, and paginate the initial/resume pages before completing the chapter incrementally.
- EPUB插图：默认占位，点击后单独预览本地JPEG/PNG，返回保持正文位置；标题前的章首图片及同资源单独标为标题图，其他重复图片提示本次已读章节中最早出现的位置，开章不再反复解码重复图片。
  Show image placeholders and load local JPEG/PNG previews only on tap, returning to the same text position; label opening title images and matching resources separately, retaining earliest-visited hints for other repeated illustrations and avoid decoding images on chapter opening.
- 手势：滑动翻页阈值由120缩短到64像素，保留抬手提交、轻点容差和短拖取消。
  Reduce swipe distance from 120 to 64 pixels while retaining release-to-commit, tap tolerance and short-drag cancellation.
- EPUB：ZIP 条目、资源项及章节上限提高到 32768，使用固定窗口扫描ZIP目录和紧凑索引查找，标题按实际长度保存，OPF/导航上限4 MiB；打开和排版显示等待提示，失败显示具体原因。
  Raise EPUB ZIP, manifest and spine limits to 32768, scan ZIP directories through a fixed window, use compact indexed lookup and actual-length titles, and allow 4 MiB OPF/navigation metadata; show parsing/layout wait hints and failure reasons.
- WiFi：TF 卡支持上传完整 TTF 字体，32 MiB 上限、同名确认、提交前结构校验及中断恢复；传书期间暂停卡上字体读取，离页恢复。
  Upload complete TTF fonts to TF over WiFi with a 32 MiB limit, confirmed replacement, pre-commit structural checks and interruption recovery; suspend card font reads during transfer and resume on exit.
- 部署：随仓库提供未修改的 ChillDuanSans VF v1.30、原 OFL-1.1 许可和来源校验；内置子集命名为 Read Pico UI，保留原版权与许可。
  Bundle unmodified ChillDuanSans VF v1.30, original OFL-1.1 terms and source verification; name the embedded subset Read Pico UI and retain attribution and licensing.

## 2026-09-27 · UNSaWEN

- EPUB 图片位置增加“[图片]”占位，避免纯图片章节显示为空白；暂不解码图片。
  Show “[图片]” placeholders at EPUB image positions so image-only chapters are visible; image decoding is not yet supported.

- 修复长篇 EPUB 因条目或章节超过 512 而无法打开的问题；上限提高到 2048，单资源解压上限仍为 2 MiB。
  Fix long EPUBs failing to open above 512 entries or chapters; raise the limit to 2048 while retaining the 2 MiB uncompressed resource limit.

- 图书阅读：支持 TF 卡或内置存储的 UTF-8/GBK TXT 与纯文本 EPUB，目录、逐书续读、字号、手势翻页及默认关闭的实验晃动翻页。
  Read UTF-8/GBK TXT and text-only EPUB from TF or internal storage, with a TOC, per-book resume, font sizes, gestures and optional experimental shake-to-turn.
- 图书管理：增加拼音/首字母/英文搜索、来源筛选、名称/最近阅读排序、详情，以及分别确认的单本/批量删除和清进度。
  Add pinyin/initials/English search, source filters, name/recent sorting, details and separately confirmed single/batch deletion or progress reset.
- WiFi 传书：支持设备热点和已有网络、触屏/网页配网、连接与网址二维码；网页管理当前存储，支持确认替换、取消和重试；停止后返回进入前的位置。
  Transfer over the device hotspot or an existing network, with touchscreen/web provisioning and connection/URL QR codes. Manage current storage in the browser, confirm replacements, cancel or retry uploads, and return to the entry location on stop.
- 可靠性：处理保存失败与部分成功重试、中文文件名和覆盖中断恢复；修复显示欠载后相位队列残留导致的死锁；检测 TF 失效后停止相关消费者并回退字体，插回后需显式重挂。
  Handle save failures, partial-operation retries, Chinese filenames and interrupted replacements. Fix a display queue deadlock after underrun; stop affected consumers and fall back fonts on TF loss, requiring explicit remount after reinsertion.
