# 版本变更 / Changelog

按日期和作者简述对用户可见的功能变化；详细实现历史见 Git。使用方法见 [README](../README.zh-CN.md)。
User-visible changes by date and author; Git retains implementation history. See [README](../README.md) for usage.

## 2026-12-14

- 今日任务接 Apple 提醒事项（M23）：Mac 上的采集器每 5 分钟把「提醒事项」里指定那一册读出来，POST 到
  服务器的 `/api/tasks` 落成快照，看板右栏因此由真实清单驱动。显示规则：带时刻的提前 10 分钟出现、当天
  逾期保留到 23:59、只有日期的当天 0 点起、没有到期日的常驻；排序是 时刻 → 全天 → 无日期，条数按右栏
  可用高度自适应（实测最多 7 条，其余折成「还有 N 项」），标题写总数。浏览器预览与推给设备的是同一份数据。
  采集器装在 launchd 里，登录自启、5 分钟一轮，读不到时服务器 30 分钟后在看板标题上标「数据过期」。
  Today's tasks now come from Apple Reminders (M23): a Mac collector reads one Reminders list every five
  minutes and POSTs it to `/api/tasks`, so the board's right column follows the real list. A timed reminder
  shows ten minutes ahead, an overdue one stays until its own midnight, a date-only one shows from that
  day's 00:00, and one without a due date always shows; rows sort timed → all-day → undated and the count
  adapts to the column's height (up to seven, the rest fold into "N more"), with the heading naming the
  total. The browser preview and the pushed frame share that data. The collector runs from launchd, starts
  at login, and the board marks the heading "data stale" when nothing arrives for thirty minutes.
- 时钟与预览终于一致（M24）：服务器与设备改用**同一份**字体（`clock.deviceFont` 把卡上的字体名随
  `X-Canvas-Clock` 下发），`time_px` / `date_px` 改按 em 解释，日期改用灰阶，农历行与天气的温度区间、
  地址也加深了。设备端顺带修了三处：换字体后不再被主循环抢回去（此前两边每 3 秒互相覆盖，**面板肉眼可见
  地闪**）、字体被换走能自愈、`/state` 的 `clock_font` 不再报过期值。实测时间墨迹高 151 px vs 预览 147 px。
  The clock finally matches the preview (M24): server and device share **one** font file (the card's font name
  rides in `X-Canvas-Clock` via `clock.deviceFont`), `time_px` / `date_px` are em sizes on both sides, the
  date row is grey, and the lunar line plus the weather's range and place are darker. Three device-side fixes
  came with it: the clock's font is no longer taken back by the main loop (**the panel used to flicker every
  three seconds**), a swapped-away font heals itself, and `/state`'s `clock_font` no longer reports a stale
  name. Measured: 151 px of ink on the device against 147 px in the preview.
- 推送出问题会在网页上报出来：连续三拍失败、或连续五个间隔没和设备确认同步，状态条变成红色并写
  「设备已 N 分钟未更新」，原因翻成人话（`400` → 「朝向与内容源不一致：横屏用时钟看板，竖屏用看板/照片」）。
  起因是一次内容源切换让看板静默停摆四十分钟——屏幕一切正常，只是不再更新。
  Push trouble is now visible on the page: three failed ticks in a row, or five intervals without a confirmed
  sync, turns the status strip red with "no update for N minutes" and a plain-language reason (`400` becomes
  "the content source does not match the screen's orientation"). It came from a forty-minute silent stall
  after a content-source switch — the panel looked perfect, it had simply stopped updating.
- 杂项：`DELETE /fonts?name=` 可以清掉卡上的字体（只限 `fonts/` 一层与名字白名单）；`READPICO_FONT` 改由
  `.env` 提供，仓库里不留机器相关路径。
  Also: `DELETE /fonts?name=` removes a font from the card (one flat directory, name whitelist); `READPICO_FONT`
  now comes from `.env`, so no machine-specific path sits in the repository.

## 2026-12-13（深夜）

> 本节的时钟看板策略**取代**上一节（12-13 夜）的「时间与日期由服务器画」「推送降到 60 秒」两条。

- 远程调试面板（M20 / M20.4）：固件新增两个接口——`PUT /orientation`（竖屏 / 横屏 / 自动，等同页内那个朝向按钮）
  与 `GET /screen?bpp=4`（回传面板原生的 4bpp 16 级灰，415,872 字节；不带参数仍是 1bpp 老行为）。
  服务器把它们代理成 `GET /api/device/screen.png`（8 位灰度 PNG，设备处竖屏时自动顺时针转正）与
  `PUT /api/device/orientation`，网页「设备」栏因此多了一块**设备屏幕**卡：点一下就能看到面板上真实的像素，
  也能远程切朝向。看不到设备时，这就是眼睛。
  Remote debug panel: the firmware gains `PUT /orientation` (portrait / landscape / auto, the same as the
  in-page button) and `GET /screen?bpp=4` (the panel's native 4bpp, 16 levels, 415,872 bytes; without the
  parameter the old 1bpp behaviour is unchanged). The server proxies them as `GET /api/device/screen.png`
  (8-bit gray PNG, turned upright when the device is in portrait) and `PUT /api/device/orientation`, so the
  page's Device section now has a **device screen** card: one click shows the panel's real pixels, and the
  orientation can be changed remotely. When the device is out of sight, this is the eyes.
- 看板省电（M21）：时间与日期交回设备自己走（帧里那一块留白 + `X-Canvas-Clock`，设备每分钟只刷那一点），
  服务器只在这些内容变化时推一帧——天气、名言、今日任务、农历，或每 6 小时校准一次。实测相邻两分钟只有
  约 4,500 个像素变化（就是分钟数字），整屏不再每分钟扫一遍。
  Board power saving: the time and date are back on the device (that rectangle is left blank and
  `X-Canvas-Clock` drives it; the device repaints only that block each minute), and the server pushes a frame
  only when the rest changes — weather, quote, today's tasks, the lunar line — or once every six hours to
  calibrate. Two minutes apart differ by about 4,500 pixels (the minute digits); the full screen no longer
  refreshes every minute.
- 农历与节日（M22）：阳历下面多一行 `冬月初五 · 大雪 · 距圣诞节 12 天`——农历查表（1900–2100）、二十四节气
  （按太阳视黄经算）、公历与农历节日、伊斯兰历的开斋节 / 古尔邦节 / 斋月第 N 天都内置；优先级是
  当日节日 > 农历节日 > 斋月 > 节气 > 倒数（≤30 天才显示），一行最多三段。伊斯兰日期用算法 + 一张可填的
  公告日期覆盖表（表当前为空，与官方公告可能差一天）。跨日靠内容变化自动推送。
  Lunar line and festivals: one more row under the date — `冬月初五 · 大雪 · 距圣诞节 12 天` — with a lunar
  calendar table (1900–2100), the 24 solar terms (from the sun's apparent longitude), Gregorian and lunar
  festivals, and the Islamic Eid al-Fitr / Eid al-Adha / day N of Ramadan. Priority is today's festival, then
  lunar festival, then Ramadan, then solar term, then a countdown (only within 30 days), at most three
  segments per line. Islamic dates come from an algorithm plus a fillable announcement table (currently
  empty, so they may be a day off). A day boundary pushes on its own.
- 看板排版：阳历字号从 31 提到 36（面板上墨迹 22 → 25 px，与农历 27 px 齐平）；设备绘制的日期改为贴着时钟矩形底
  往上挂，两侧字体度量不同也不再错位；农历行参与纵向分配，不再贴着天气。
  Board typography: the date goes from 31 to 36 (ink 22 → 25 px on the panel, level with the 27 px lunar
  row); the device now hangs the date off the clock rectangle's bottom, so the two sides' font metrics no
  longer misplace it; the lunar row takes part in the vertical distribution and no longer crowds the weather.
- 工具：`server/tools/board-mock.ts`（`npm run board-mock`）用真实渲染管线出 1216×684 样张 PNG，
  改版式或调字号之前先看效果；`--no-clock` 出的就是设备自走时那一版。
  Tooling: `server/tools/board-mock.ts` (`npm run board-mock`) writes a 1216x684 PNG through the real pipeline,
  so a layout or size change can be looked at first; `--no-clock` renders the device-driven-clock version.

## 2026-12-13（夜）

- 设备画面回传与时钟看板收口：固件画布页新增只读接口 `GET /screen`（把当前物理帧压成 1bpp 回传，
  1216×684 / 103,968 字节），网页/脚本可以直接看到设备屏幕上到底是什么；配套修了响应头共用缓冲
  与分块发送 EAGAIN 两个真机问题。时钟看板的时间与日期改为**服务器画进帧**（不再让设备自走时），
  预览与推送因此逐像素一致（实测差异 1.06%，只是 4bpp 抖动），推送间隔相应降到 60 秒。
  另：网页支持局域网免口令访问（`READPICO_TRUST_LAN=1`，默认关闭；带反代头与公网地址仍拒绝）。
  Device screen readback and clock-board wrap-up: the firmware's canvas page gains a read-only
  `GET /screen` that packs the physical frame into 1bpp (1216×684, 103,968 bytes), so the page or a
  script can see exactly what the panel shows; two real-hardware defects were fixed along the way
  (shared header buffers, and EAGAIN on chunked sends). The clock board's time and date are now
  painted by the server instead of ticking on the device, so the preview matches the pushed frame
  pixel for pixel (measured 1.06% difference, all of it 4bpp dithering), with the push interval
  lowered to 60 seconds. The page also allows password-free access on the LAN
  (`READPICO_TRUST_LAN=1`, off by default; requests carrying a proxy header or coming from a public
  address are still refused).

## 2026-12-13（下午）

- 横版时钟看板（M19.6）：服务器现在能推**横版 1216×684** 的时钟看板——左栏时间 / 日期 / 天气（Open-Meteo，默认保定·徐水，失败保留上次成功值一小时），右栏名言（内置 92 条按日轮换）与今日任务（取清单里未完成且到期 ≤ 今天的，最多 3 条，超出报「还有 N 项」）。时间由设备自己走（帧里那一块留白 + `X-Canvas-Clock`，设备每分钟只刷那一点），所以挂钟不会落后于推送间隔。网页看板栏新增「区块看板 / 时钟看板」切换，预览按朝向显示比例（横版桌面放宽到 760 px），竖版区块看板与照片上传都照旧。天气图标改成矢量/矩形绘制，不再依赖字体字形（容器里只有中文字体，原来的 `☁` 会画成空点）。附带修了中文避头标点：折行不再把句号甩到下一行行首。
  Landscape clock board (M19.6): the server can now push a **landscape 1216×684** clock board — time / date / weather on the left (Open-Meteo, 保定·徐水 by default, keeping the last good reading for an hour on failure), a daily-rotating quote and today's tasks on the right (unfinished items due today or earlier, at most three, with a count for the rest). The clock ticks on the device itself: that rectangle is left blank in the frame and `X-Canvas-Clock` tells the device to repaint it every minute, so the wall clock never lags behind the push interval. The page's board section gains a Blocks / Clock switch, and the preview takes the aspect ratio of the current source (landscape grows to 760 px on a desktop); the vertical block board, photo upload and everything else stay as they were. Weather icons are now drawn as vector/rect art instead of font glyphs, since the container only ships a CJK family and the old `☁` came out as blank dots. Chinese line-start punctuation is also fixed: a wrapped line no longer begins with a full stop.

## 2026-12-13

- 网页改版（M19.5）：从「七张卡平铺」改为**顶部四栏**——看板 / 照片 / 书库 / 设备，一次只看看一栏，栏选择写进地址栏 `#`，刷新后停在原栏；分栏上方一行**常驻状态条**（设备状态、上次推送、立即推送、结果），任何一栏都能立刻推。看板栏在宽屏为「左预览 + 右编辑器」，预览按面板真实比例 684:1216 显示并跟着滚动；照片与书库卡大屏拆成「左上传区 + 右列表」。按钮改成「中文主 + 英文小字」，不再在窄容器里折成两三行。同时修掉四处旧问题：未选照片时「设为定时内容 / 立即推送」两个按钮一直可见（`hidden` 被 `.buttons` 的 `display` 压掉）、清单/卡片行把两个输入框挤到 17 px 宽、看板栏两栅在 768–1023 把编辑器压到 288 px，以及容器重启后状态条显示 1970 年时间戳。栏切换可用方向键 / Home / End。
  Web revamp (M19.5): the page moves from seven flat cards to **four top sections** — Dashboard, Photo, Books, Device — one at a time, with the section stored in the URL hash so a reload or a shared link lands where you were. An **always-on status line** above them carries the device state, the last push, Push now and the result, so any section can push immediately. The Dashboard section is a two-column layout on a wide screen with the preview shown at the panel's real 684:1216 ratio and sticking while the editor scrolls; the Photo and Book cards split into an upload column and a list on a wide screen. Buttons now show the Chinese label with the English one as a small second line, so they no longer wrap into two or three lines in a narrow column. Four older defects are fixed: the two photo buttons stayed visible before a photo was picked (`hidden` lost to `.buttons`' `display`), list and card rows squeezed two inputs to 17 px, the Dashboard's two columns shrank the editor to 288 px between 768 and 1023, and the status line showed a 1970 timestamp after a container restart. Sections also answer to the arrow keys, Home and End.

## 2026-12-11

- 插电与充电态优化（M18）：长期插在 USB 上当墙钟/看板的三件事一起处理。① 充满自动关充电指示灯：PMU 的指示灯开关（`0x0504`）同时管「充电红呼吸」与「充满白常亮」，没有只关呼吸的分组，所以充满时整灯熄灭、再进入充电时恢复呼吸；该开关只存 PMU 的 RAM，复位后回默认开，因此每次开机与每次充电态变化都要重发。② `GET /state` 新增 `charge_state`（`unknown` / `idle` / `charging` / `full` / `fault`）与 `on_usb`，浏览器里能直接看「插着还是电池」。③ 插着 USB 时整屏推送最多每 60 s 一次（帧照收，落地的永远是最新一帧），拔电立即恢复逐帧；时钟分钟的 DU 刷新不受影响。④ 睡眠页唤醒源一行新增第 5 个「省电」chip，点击循环 关 / 3 / 10 / 30 分钟并存 NVS：插电且无人交互满设定时长后 WiFi 切到 `WIFI_PS_MAX_MODEM`（仍保持关联，DTIM 缓存的请求照收，只是延迟变大），触摸、按键、任意 HTTP 请求、拔电或离页都立即回默认档。**不改充电曲线**：不设截止电压/电流，不做 80% 停充，充满后照旧浮充；也不开 `CONFIG_PM_ENABLE`/自动浅睡。
  Plugged-in and charging behaviour (M18): three long-term-on-USB annoyances handled together. (1) The charge LED turns off once full: the PMU's LED switch (`0x0504`) covers both the red breathing while charging and the steady white when full, with no split, so a full battery now shows no light at all and breathing returns when charging resumes; the switch lives in PMU RAM only and returns to on after a reset, so it is re-applied on every boot and every charge-state change. (2) `GET /state` gains `charge_state` (`unknown` / `idle` / `charging` / `full` / `fault`) and `on_usb`, so "mains or battery" is visible in a browser. (3) On mains a whole-page push lands at most once every 60 s — frames are still received and the newest one is the one that lands — and unplugging restores frame-by-frame pushes at once; the per-minute clock DU is untouched. (4) The sleep page's wake-source row gains a fifth 「省电」chip cycling off / 3 / 10 / 30 minutes in NVS: after that long with no interaction on mains the WiFi drops to `WIFI_PS_MAX_MODEM` (association kept, DTIM-buffered requests still served, just later), and any touch, key, HTTP request, unplug or page exit returns to the default gear at once. The charging curve is untouched: no cutoff voltage or current, no 80% stop, still trickle-charging when full, and `CONFIG_PM_ENABLE` / automatic light sleep stay off.

## 2026-12-10

- 画布页直收字体与卡上空间（M17.1）：「无线屏幕」页新增 `PUT /fonts?name=<编码>[&overwrite=1]`，把 TTF / OTF 直接写进 TF 卡 `fonts/`，不必切到传书页；同名覆盖要显式 `overwrite=1`，单份 ≤ 32 MiB，剩余空间少于正文 + 64 KiB 时先回 `507`（响应体带 `needed` / `free`），超限回 `413`，无卡或同名未覆盖回 `409`，跨站 `Host` 回 `403`，失败不留 `.part`。`GET /state` 新增 `sd_free` / `sd_total`（无卡为 0）。字体落盘后设备在下一轮 tick 重扫字体目录，设备端时钟在当分钟内换成新字形，不必再推一帧。新增独立组件 `read_pico_font_store`（字入库规则在 `font_store_policy.h`，宿主测试与固件共用），`read_pico_transfer` 不动。配套端新增 `readpico-canvas font <设备> <本地 TTF> [--overwrite]`：先读 `sd_free` 判空间，再上传，最后轮询 `clock_font` / `clock_font_ok` 确认生效。同日修字体核对判定：`clock_font` 为空串（此刻没在走时钟，或帧刚落地还没到下一轮 tick）现在按「无法判断」处理，不再当成不一致；不一致要重试耗尽才算，避免帧刚落地时读到上一帧的字体名就报错。此前 `dashboard --font` 推送后 CLI 会立刻打印「设备上没有时钟字体 X（现在用的是 “”）」并 exit 1、Mac App 同步红字，而数秒后 `/state` 其实已经是 `clock_font: X`。
  Font intake on the canvas page and card space (M17.1): the Wireless screen gains `PUT /fonts?name=<encoded>[&overwrite=1]`, which writes a TTF / OTF straight into the card's `fonts/` without opening the transfer page. Replacing a name needs an explicit `overwrite=1`, one font is at most 32 MiB, free space below the body plus 64 KiB answers `507` first (the body carries `needed` / `free`), an over-limit body answers `413`, no card or an unreplaced name answers `409`, a cross-site `Host` answers `403`, and a failure leaves no `.part` behind. `GET /state` gains `sd_free` / `sd_total` (0 without a card). Once a font lands the device rescans the font directory on its next tick, so the device clock switches glyphs within the same minute without another frame. A standalone `read_pico_font_store` component holds the intake rules in `font_store_policy.h`, shared by host tests and firmware; `read_pico_transfer` is untouched. The companion adds `readpico-canvas font <host> <local TTF> [--overwrite]`, which checks `sd_free`, uploads, then polls `clock_font` / `clock_font_ok` to confirm. The clock-font verdict was fixed the same day: an empty `clock_font` (no device clock right now, or a frame that just landed before the next tick) now counts as unknown instead of a mismatch, and a mismatch only stands after the retries — so the first polls, which still see the previous frame's font name, no longer fail. `dashboard --font` used to make the CLI print “the device has no clock font X (it is using “”)” and exit 1, with red text in the Mac app, while `/state` reported `clock_font: X` seconds later.

- 设备端自算时钟与低功耗推送（M17）：看板 JSON 新增可选 `device_clock`（`rect` / `time_px` / `date_px` / `date_gap` / `font`），配套端按定稿两栏把该矩形留白，设备从 PMU RTC 读一次墙上时间后用 `esp_timer` 自己走时，每分钟只对该矩形做 DU，每 30 分钟与跨天各做一次页模式定稿；RTC 未对时显示 `--:--`，配套端推送带来的 UTC 与 RTC 相差超过 5 秒时自动校准。上传头新增 `X-Canvas-Clock: x,y,w,h,time_px,date_px,date_gap,utc[,font]`（格式不合法返回 `422`，不带则行为与 M16 完全一致）。`readpico-canvas dashboard` 新增 `--device-clock`（按定稿版式生成该字段）与 `--font <TTF>`（时钟文字改用指定字体，与设备同一份文件、同一像素高、wght 700）；SD 卡上的 `ChillDuanSansVF.ttf` 打进 Mac / iOS App。Mac 定时推送改为天气每小时最多取一次（带缓存）、只在看板内容变化时推一帧。`ttf_draw_text_px` 的字号上限由 120 px 提到 256 px，让 206 px 级的钟面也能照原尺寸落笔。固件另修：横版画布帧可携带设备端时钟几何。分钟刷新推完矩形立即给 HV 轨道下电（其余路径仍是 8 秒 keepalive）；持久帧帧头升到 `RPCF` v2 并带上时钟几何，重启后持久看板接着走时（升级前的 v1 帧照旧，只是不画时钟）；`GET /state` 新增 `clock_font` / `clock_font_ok`（设备端时钟实际用的字体与是否命中），`--font` 指定的字体在卡上缺失时 CLI 非零退出、Mac App 在编辑器里红字提示。
  Device-side clock and low-power pushes (M17): the board JSON gains an optional `device_clock` (`rect` / `time_px` / `date_px` / `date_gap` / `font`); the companion leaves that rectangle blank in the finished two-column layout, and the device reads the PMU RTC once, then keeps time with `esp_timer`, refreshing only that rectangle per minute with DU and settling it in the page mode every 30 minutes and at midnight. An unsynced RTC shows `--:--`, and a push whose UTC differs from the RTC by more than five seconds calibrates it. The upload gains `X-Canvas-Clock: x,y,w,h,time_px,date_px,date_gap,utc[,font]` (a malformed header returns `422`; without it behaviour is exactly M16). `readpico-canvas dashboard` gains `--device-clock`, which writes that field from the finished layout, and `--font <TTF>`, which draws the clock text with the given font — the same file as the device, the same pixel height, wght 700; the SD card's `ChillDuanSansVF.ttf` ships inside the Mac and iOS apps. The Mac's scheduled push now fetches weather at most once an hour (cached) and only pushes a frame when the board content changed. `ttf_draw_text_px` raises its size cap from 120 px to 256 px, so a 206 px clock face lands at its real size. Firmware gap filled: a landscape canvas frame can carry the device clock geometry. A minute push drops the HV rails right after the rectangle instead of holding the 8 s keepalive (every other path keeps it); the persisted frame header moves to `RPCF` v2 and carries the clock geometry, so a persisted board keeps ticking after a reboot (a v1 frame from before the upgrade still loads and simply paints no clock); `GET /state` gains `clock_font` / `clock_font_ok` — the font the device clock actually uses and whether the request was met — so a `--font` that is missing on the card makes the CLI exit non-zero and shows a red note in the Mac app's editor.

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
