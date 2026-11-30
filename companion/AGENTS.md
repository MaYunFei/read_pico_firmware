# companion/AGENTS.md

配套端（Mac 与 iOS）的约定。固件的规则在仓库根 `AGENTS.md`，两者互不覆盖。
Conventions for the companion side (Mac and iOS). Firmware rules live in the root `AGENTS.md`; neither overrides the other.

## 目录 / Layout

| 路径 / Path | 职责 / Role |
| --- | --- |
| `ReadPicoKit/` | 本地 Swift Package：`ReadPicoKit` 库（协议、上传、状态、发现、图片处理、看板渲染）、`readpico-cli`、`ReadPicoKitTests` / local Swift package: `ReadPicoKit` (protocol, upload, state, discovery, image work, dashboard rendering), `readpico-cli`, `ReadPicoKitTests` |
| `mac/` | SwiftUI 菜单栏 App：`ReadPicoApp.xcodeproj` 引用 `../ReadPicoKit`；含可视化看板编辑器与 684×1216 实时预览。`project.yml` 是 xcodegen 源文件，工程文件一并入库 / SwiftUI menu bar app with a visual board editor and live 684x1216 preview: `ReadPicoApp.xcodeproj` references `../ReadPicoKit`; `project.yml` is the xcodegen source and the generated project is committed |
| `examples/` | 可直接发到设备的示例内容，目前是看板 JSON / sample content that can be sent as-is, currently the dashboard JSON |
| `Shared/` | Mac 与 iOS 共用的 SwiftUI 模型、平台图片适配、书架与阅读器视图 / SwiftUI models, platform image support, shelf and reader views shared by Mac and iOS |
| `ios/` | iOS 配套端（`ReadPicoIOS.xcodeproj`）：四 Tab（书架 / 阅读 / 任务 / 传图）、Security-Scoped iCloud 文件夹关联与后台音频；`project.yml` 是 xcodegen 源文件 / iOS companion (`ReadPicoIOS.xcodeproj`): four tabs (Shelf / Reading / Tasks / Canvas), security-scoped iCloud folder linking and background audio; `project.yml` is the xcodegen source |

协议以 [`docs/PROTOCOL.md`](../docs/PROTOCOL.md) 为准；用法见 [`README.md`](README.md)。
The protocol contract is [`docs/PROTOCOL.md`](../docs/PROTOCOL.md); usage lives in [`README.md`](README.md).

## 分层 / Layers

- `ReadPicoKit` 只做协议、上传、状态、发现、图像预处理与看板渲染；**不 import AppKit、不写界面、不读设备路径**。
  `ReadPicoKit` owns protocol, upload, status, discovery, image preparation and dashboard rendering only; **no AppKit, no UI, no device paths**.
- 界面代码只放在 `mac/`（以及未来的 `ios/`）。
  UI code stays in `mac/` (and a future `ios/`).
- 看板编辑器状态在 `mac/` 的 `DashboardEditorModel`，自动保存到 `~/Library/Application Support/ReadPico/`；预览与发送都调用同一个 `DashboardRenderer`，编辑器不另写排版。
  Board editor state lives in `mac/` as `DashboardEditorModel` and autosaves under `~/Library/Application Support/ReadPico/`; preview and send call the same `DashboardRenderer`, never a second layout.
- 分页由 `DashboardRenderer` 决定；编辑器和 CLI 只选预览页并逐页发送，页数上限是 `CanvasProtocol.maxPages`。
  Pagination belongs to `DashboardRenderer`; the editor and CLI only pick a preview page and send page by page, capped by `CanvasProtocol.maxPages`.
- 命令行不是一次性代码：它复用 `ReadPicoKit`，也是看板定时任务的入口；launchd 调度只在 CLI 里，不进 Kit。
  The CLI is not throwaway: it reuses `ReadPicoKit` and is the entry point for scheduled dashboard tasks; launchd scheduling stays in the CLI, not the kit.

## 构建与测试 / Build and test

```sh
cd companion/ReadPicoKit
swift build
swift test
swift run readpico-canvas send <设备IP> <图片>            # 默认 1bpp 直传 / 1bpp direct by default
swift run readpico-canvas send <设备IP> <图片> --persist # 重启后保留 / keep across reboots
swift run readpico-canvas send <设备IP> <图片> --png     # 兼容 PNG / compatible PNG
swift run readpico-canvas state <设备IP>
swift run readpico-canvas discover 5
swift run readpico-canvas dashboard <设备IP> ../examples/dashboard.json [--1bpp] [--font-size small|standard|large|xlarge] [--preview /tmp/board.png] [--page <n>]
swift run readpico-canvas dashboard ../examples/dashboard.json --render --preview /tmp/board.png
swift run readpico-canvas schedule install --host <设备IP> --spec "$(pwd)/../examples/dashboard.json" --every 300 [--1bpp]
swift run readpico-canvas schedule status
swift run readpico-canvas schedule remove
```

Mac 菜单栏 App / the Mac menu bar app:

```sh
open companion/mac/ReadPicoApp.xcodeproj   # Run 即启动，图标在菜单栏
xcodebuild -project companion/mac/ReadPicoApp.xcodeproj -scheme ReadPico -configuration Debug build
```

- 只有改 `project.yml` 时才需要 `cd companion/mac && xcodegen generate`；用户与 CI 都不依赖 xcodegen。
  Run `cd companion/mac && xcodegen generate` only after editing `project.yml`; users and CI do not depend on xcodegen.
- App 用临时签名（`CODE_SIGN_IDENTITY = "-"`），不需要开发者账号；分发时再换 Team。
  The app is ad-hoc signed (`CODE_SIGN_IDENTITY = "-"`), so no developer account is needed; switch to a team only for distribution.
- 提交前 `swift test` 必须全过。/ `swift test` must pass before committing.
- 涉及协议字段的改动必须同时更新 `docs/PROTOCOL.md` 与固件端。
  Protocol field changes must update `docs/PROTOCOL.md` and the firmware together.

## 写法 / Style

- Swift 5.9 语言模式；新增文件带 SPDX 头。
  Swift 5.9 language mode; new files carry an SPDX header.
- 注释中文一行、英文一行，和固件一致。
  Comments pair one Chinese line with one English line, matching the firmware.
- 尺寸、上限等常量只在 `CanvasProtocol` 定义一次。
  Sizes and limits are defined once in `CanvasProtocol`.

## 冻结 / Frozen

- 不在代码里硬编码 Wi-Fi 密码或设备凭据。
  Never hardcode Wi-Fi passwords or device credentials.
- 只接受 PNG 与 1bpp 直传；JPEG 留到后续里程碑。
  PNG and 1bpp direct frames only; JPEG is a later milestone.
- 设备发现走 mDNS（`_readpico._tcp`），状态走 `GET /state`；不在代码里写死设备地址。
  Discovery uses mDNS (`_readpico._tcp`) and status uses `GET /state`; never hardcode a device address.
- 不把 UI 依赖带进 `ReadPicoKit`，否则 iOS 无法复用。
  Keep UI dependencies out of `ReadPicoKit` so iOS can reuse it.
- 看板渲染只用 CoreGraphics/CoreText；定时任务不传 `--persist`，避免每次刷新写闪存。
  Dashboard rendering uses CoreGraphics/CoreText only; scheduled jobs never pass `--persist`, so refreshes do not write flash.
