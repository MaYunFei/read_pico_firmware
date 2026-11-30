# 小纸 Pico 配套端 / Read Pico companion

Mac 与 iOS 端的配套应用与工具：独立阅读/有声书阅读器、iCloud Drive 书架/进度/看板同步，以及向设备「画布」与「听书」页投屏推图。
The Mac and iOS companions: standalone ebook/audiobook reader, iCloud Drive shelf, progress and board sync, and casting/pushing to the device's Canvas and Listen pages.

| 路径 / Path | 内容 / Content |
| --- | --- |
| `ReadPicoKit/` | 本地 Swift Package：协议、上传、状态、发现、图片处理与看板渲染 / local Swift package: protocol, upload, state, discovery, image work and dashboard rendering |
| `ReadPicoKit/Sources/readpico-cli/` | `readpico-canvas` 命令行，也是定时任务的入口 / CLI and the scheduled-task entry point |
| `Shared/` | Mac 与 iOS 共用的模型与书架/阅读器视图 / models and shelf/reader views shared by Mac and iOS |
| `mac/` | SwiftUI Dock 主窗口阅读器、书架、看板编辑器、虚拟小纸屏与菜单栏快捷入口 / SwiftUI Dock reader, shelf, board editor, virtual screen and menu bar shortcuts |
| `ios/` | iOS 配套端（`ReadPicoIOS.xcodeproj`）：阅读（书架+沉浸阅读器） / 任务 / 传图三 Tab，统一顶部设备连接入口，支持关联 iCloud Drive 同步文件夹与后台音频 / iOS companion (`ReadPicoIOS.xcodeproj`): Reading (shelf + immersive reader), Tasks and Canvas tabs, shared top-right device connection, iCloud Drive folder linking and background audio |
| `examples/dashboard.json` | 看板示例 / sample task board |

协议契约见 [docs/PROTOCOL.md](../docs/PROTOCOL.md)。
The protocol contract is [docs/PROTOCOL.md](../docs/PROTOCOL.md).

## 构建与测试 / Build and test

```sh
cd companion/ReadPicoKit
swift build
swift test
```

Mac 桌面应用与 iOS 配套端 / Mac desktop app and iOS companion:

```sh
open companion/mac/ReadPicoApp.xcodeproj
xcodebuild -project companion/mac/ReadPicoApp.xcodeproj -scheme ReadPico -configuration Debug build

open companion/ios/ReadPicoIOS.xcodeproj
xcodebuild -project companion/ios/ReadPicoIOS.xcodeproj -scheme ReadPicoIOS -destination 'generic/platform=iOS Simulator' -configuration Debug build
```

## Mac 桌面应用 / Mac desktop app

主窗口「小纸 Pico 阅读器」采用标准 Dock 窗口模式，左侧导航包含：

- **书架**：导入与管理 `.readerbook`（默认通过 `iCloud Drive/ReadPico/` 同步书籍与按书进度，未开 iCloud Drive 时回退到本机 `Application Support`；支持自定义同步文件夹、拖拽导入）。
- **正在阅读**：可折叠目录、完整正文与插图排版、三套主题（纯白/暖黄/夜间）、字号与行距调节、当前朗读句柔和高亮跟随、点击正文任意句跳转播放、macOS 媒体键控制，以及右下角「投屏到小纸 Pico」按钮（可连真机或 `127.0.0.1:8080` 虚拟屏双向同步；断开不影响独立阅读）。
- **画布传图 / 看板 / 虚拟小纸屏**：原有传图、任务管理器式看板编辑器与内置 `listen_virtual_device` 1:1 虚拟屏全部保留在侧边栏与独立窗口中。

菜单栏仍保留快捷入口，方便选图、发送剪贴板或打开独立小窗：

- **选择图片…**：发送任意图片。
- **发送剪贴板**：发送剪贴板里的图片，或 Finder 里复制的图片文件。
- **编辑看板…**：打开任务管理器式看板编辑器。左侧直接回车新建待办、点击勾选完成、拖拽排序、置顶、行内写备注；已完成项自动沉底并可折叠，标题与页脚等低频字段收进「看板设置」。右侧按字号实时预览，可在「适应窗口」与「物理 1:1」之间切换，并按页翻看多页结果。
- **发送看板…**：选择一个看板 JSON，渲染成文字卡片与列表后直接发送（默认 16 级灰阶 PNG）；内容超出一屏时自动分页整组发送。
- **有声书播放器…**：打开 `.readerbook` 有声书在 Mac 上播放，按句实时同步到设备「听书」页（或「虚拟小纸屏」），支持倍速、章节连播、断点恢复、防休眠、断线重连以及设备上点句回跳和 KEY2 暂停/继续。
- **打开虚拟小纸屏…**：内置 `listen_virtual_device` 1:1 虚拟屏幕，开窗自启、关窗退出，支持点击正文与 KEY1/KEY2/KEY3 模拟。
- **重启后仍显示**：请求设备把这一帧写入 `canvas` 分区。
- **极速黑白 (1bpp)**：预抖动直传，更快；照片建议关闭以保留 16 级灰阶。编辑器里另有独立的 1bpp 开关。

Enter the device address once (discovery fills it), then pick an image, send the clipboard, open the visual board editor, or send a dashboard JSON directly. The editor is a task manager: press Return to add a todo, click the checkbox to complete it, drag to order, pin to the top, and write notes inline; completed tasks sink to the bottom and can be collapsed, while title and footer live in the settings disclosure. The preview offers fit / physical 1:1 zoom, font size levels and page navigation. “重启后仍显示” asks the device to keep the frame across reboots; “极速黑白 (1bpp)” is for images.

编辑器内容默认保存在 `~/Library/Application Support/ReadPico/dashboard-editor.json`；用「导出 JSON…」可以生成给定时任务使用的 spec 文件。
The editor autosaves to `~/Library/Application Support/ReadPico/dashboard-editor.json`; use “导出 JSON…” to produce a spec file for scheduled runs.

## 命令行 / CLI

```sh
cd companion/ReadPicoKit

# 图片：默认 1bpp，--png 改用 16 级灰阶 PNG
swift run readpico-canvas send <设备IP> <图片> [--png] [--persist]

# 状态与发现
swift run readpico-canvas state <设备IP>
swift run readpico-canvas discover 5

# 听书：上传一章并按句步进；--dry-run 不联网，Ctrl-C 断开 WebSocket
swift run readpico-canvas listen-sim <设备IP> <book.readerbook> [--chapter <id>] [--step 2]

# 看板：默认 16 级灰阶 PNG；--1bpp 改用黑白直传；--preview 额外写本地预览
swift run readpico-canvas dashboard <设备IP> ../examples/dashboard.json --preview /tmp/board.png

# 字号与预览页：--font-size 覆盖 JSON 的 font_size；--page 只选本地预览
swift run readpico-canvas dashboard <设备IP> ../examples/dashboard.json --font-size large
swift run readpico-canvas dashboard ../examples/dashboard.json --render --page 2 --preview /tmp/page2.png

# 定时刷新（launchd，用户登录期间运行；默认 PNG，--1bpp 可选）
swift run readpico-canvas schedule install --host <设备IP> --spec "$(pwd)/../examples/dashboard.json" --every 300
swift run readpico-canvas schedule status
swift run readpico-canvas schedule remove
```

`dashboard` 在 `updated` 为空时自动填入当前时间；`--persist` 只影响本次发送。旧脚本里的 `--png` 仍可用，等同于默认行为。内容超出一页时自动分页并按 1→N 顺序整组发送（上限 8 页）；设备上左右滑动或按 KEY1/KEY3 翻页。
When `updated` is empty, `dashboard` fills the current time; `--persist` only affects that one send. The old `--png` flag still works and matches the default. Overflowing content paginates and sends the whole set 1→N (up to 8 pages); on the device, swipe left/right or press KEY1/KEY3 to page.

`listen-sim` 读 `.readerbook` 的一章，上传后按句子发送状态并响应设备点句/暂停；它不播音频，只用于真机验收听书页。设备需停在「听书」页并已配网；`--dry-run` 只打印章节与 payload 大小。协议见 `docs/PROTOCOL.md` 第 7 节。
`listen-sim` reads one `.readerbook` chapter, uploads it, steps through sentences and answers device taps/pauses; it plays no audio and exists for device acceptance of the Listen page. The device must sit on Listen with WiFi configured; `--dry-run` only prints the chapter and payload size. See section 7 of `docs/PROTOCOL.md`.

## 看板 JSON / Dashboard JSON

最小例子 / minimal example:

```json
{
  "title": "今日安排",
  "subtitle": "11 月 28 日 · 周五",
  "footer": "任务看板",
  "blocks": [
    { "type": "text", "heading": "提醒", "body": "上午 10:00 项目同步。" },
    {
      "type": "list",
      "heading": "今天",
      "items": [
        { "text": "回复邮件", "detail": "14:00 前" },
        { "text": "整理书架", "done": true }
      ]
    },
    {
      "type": "cards",
      "heading": "项目",
      "items": [
        { "text": "M4 任务看板", "detail": "渲染卡片与列表", "status": "进行中" }
      ]
    }
  ]
}
```

完整示例见 [`examples/dashboard.json`](examples/dashboard.json)。
The full sample is [`examples/dashboard.json`](examples/dashboard.json).

| 顶层字段 / Top-level | 必填 / Required | 说明 / Meaning |
| --- | --- | --- |
| `title` | 是 / yes | 页首大标题 / large title |
| `subtitle` | 否 / no | 副标题 / subtitle |
| `updated` | 否 / no | 更新时间；空时由 CLI/App 填当前时间 / updated label; filled by the CLI/app when empty |
| `footer` | 否 / no | 页脚左侧文字 / footer text on the left |
| `font_size` | 否 / no | 字号档位：`small` / `standard`（默认）/ `large` / `xlarge` / type scale; defaults to `standard` |
| `blocks` | 否 / no | 区块数组，缺省为空 / blocks; defaults to empty |

| 区块 / Block | 字段 / Fields | 说明 / Meaning |
| --- | --- | --- |
| `text` | `heading`, `body` | 一段连续正文 / one block of body text |
| `list` | `heading`, `items[]` | 勾选清单；`done: true` 画勾 / checklist; `done: true` draws a check |
| `cards` | `heading`, `items[]` | 卡片；`status` 显示在右上角 / cards; `status` sits at the top right |

| 条目 / Item | 必填 / Required | 说明 / Meaning |
| --- | --- | --- |
| `text` | 是 / yes | 主文字 / primary text |
| `detail` | 否 / no | 清单右侧说明或卡片副文字 / right-side detail in lists, body text in cards |
| `status` | 否 / no | 卡片右上角状态 / status tag on cards |
| `done` | 否 / no | 仅清单；默认 `false` / lists only; defaults to `false` |

- 未知 `type` 按 `text` 处理，不会让整页失败。
  An unknown `type` falls back to `text` and never fails the page.
- 内容超出一屏时自动分页，页脚显示 `小纸 Pico · 当前页 / 总页`；设备端与 Mac 预览都可翻页，一组最多 8 页。
  Overflowing content paginates automatically; the footer shows `小纸 Pico · page / total`. Both the device and the Mac preview can page, up to 8 pages per set.
- 画布是 684 × 1216 竖版；看板只用黑白与少量灰线。默认 16 级灰阶 PNG，灰字最清晰；`--1bpp` 更快，但灰字与细线会变成点阵。
  The canvas is 684 × 1216 portrait. The board uses black, white and a few gray lines. The default 16-level grayscale PNG keeps gray text crisp; `--1bpp` is faster but turns grays and hairlines into dots.

## 定时刷新 / Scheduled refresh

`schedule install` 会：

1. 把当前 `readpico-canvas` 复制到 `~/Library/Application Support/ReadPico/readpico-canvas`；
2. 写 `~/Library/LaunchAgents/com.mayunfei.readpico.dashboard.plist`；
3. 用 `launchctl bootstrap` 启动；失败信息与设备响应写到 `~/Library/Logs/ReadPico/dashboard.log`。

`schedule install` copies the running CLI, writes the LaunchAgent, starts it with `launchctl bootstrap`, and logs to `~/Library/Logs/ReadPico/dashboard.log`.

| 选项 / Option | 默认 / Default | 说明 / Meaning |
| --- | --- | --- |
| `--every` | 300 秒 / s | 刷新间隔，范围 60–86400 秒 / refresh interval, 60–86400 s |
| `--1bpp` | 关 / off | 改发黑白直传帧；默认仍是 16 级灰阶 PNG / send the monochrome direct frame; the default stays grayscale PNG |
| `--dry-run` | 关 / off | 只打印 plist，不写入也不启动 / print the plist without writing or starting |

注意事项 / Notes:

- 定时任务**不传** `--persist`：每次刷新不写闪存，避免磨损 `canvas` 分区。需要重启后保留时，先手动发一次 `--persist`。
  The job **never** passes `--persist`, so periodic refreshes do not wear the canvas partition. Send one `--persist` update by hand if the frame must survive reboots.
- 设备必须停留在「画布」页，离开页面 HTTP 服务会停止；Mac 需保持唤醒并处于同一局域网。
  The device must stay on the Canvas page; leaving it stops HTTP. The Mac must stay awake on the same LAN.
- 这是用户级 LaunchAgent，用户未登录或任务被 `launchctl` 卸载时不会运行。
  This is a user LaunchAgent; it does not run when the user is logged out or the job is unloaded.
- 更新 CLI 代码后重新执行 `schedule install` 会复制新的可执行文件并重启任务。
  After updating the CLI, run `schedule install` again to copy the new executable and restart the job.
- spec 路径会写进 plist，建议放在固定位置；移动或删除后定时任务会失败并写日志。
  The spec path is stored in the plist; keep it in a stable location. Moving or deleting it makes the job fail and log.

## 限制 / Limits

- 只接受 PNG 与 1bpp 直传；JPEG 仍未支持。
  PNG and 1bpp only; JPEG is still unsupported.
- 看板只支持上述文字结构，不支持 Markdown、图片或自由排版。
  The board supports only the text structure above: no Markdown, images or free-form layout.
- 局域网明文 HTTP，没有登录或 TLS；请只在可信网络使用。
  Plain HTTP on the LAN with no login or TLS; use it on trusted networks only.
