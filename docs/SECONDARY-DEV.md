# 二次开发指南：相对上游改了什么

本文件把本仓库相对上游 `MindReset/read_pico_firmware` 的全部增量整理成一张可执行的地图，供接手、扩展与排障使用。

- 基线：上游 `6a247cc`（`feat: improve ISR handling for audio playback during screen refresh`）
- 当前：分支 `feat/canvas-image`，HEAD `b7ca9e3`（2026-12-13）
- 规模：领先 `origin/main` 74 个提交；216 个文件，+52,458 / −406 行
- 复核时工作树干净；`origin/feat/canvas-image` 已同步（与 HEAD 无差）

复核命令：

```bash
git log --reverse --oneline upstream/main..HEAD
git diff --stat upstream/main..HEAD
git diff --name-status upstream/main..HEAD
```

---

## 0. 一句话版本

上游是一台“能跑 demo 的墨水屏样机”；这 74 个提交把它变成了三层系统：

1. **固件**：新增“无线屏幕”页与四个组件（网络、画布、听书、字体入库），支持 AP/STA 配网、mDNS、图片/照片/看板接收、多页缓存、横竖屏、设备端时钟、听书逐句同步、字体直传、插电省电与充电灯控制。
2. **服务器**（`server/`，本轮主战场）：内网 Node/Fastify 服务，把看板 JSON、照片、横版时钟看板渲染成帧并按分钟级定时推到设备；一个响应式网页完成编辑、上传、书库同步、状态查看；Docker/systemd 两种部署。
3. **伴生端**（`companion/`，已冻结）：macOS/iOS App、`readpico-canvas` CLI、虚拟小纸屏，作为协议参考实现保留，不再演进。

```mermaid
flowchart LR
  subgraph Device["小纸 Pico 固件 (ESP32-S3)"]
    A["无线屏幕页<br/>main/apps/app_canvas.c"]
    B["传书页<br/>main/apps/app_transfer.c"]
    O["其它页面<br/>(无 HTTP)"]
    N["read_pico_net<br/>AP/STA · 扫描/配网 · mDNS"]
    CV["read_pico_canvas<br/>/image /state /screen /fonts"]
    LS["read_pico_listen<br/>/listen/chapter · WS /listen"]
    FS["read_pico_font_store"]
    A --> N
    A --> CV
    A --> LS
    CV --> FS
  end

  subgraph Server["内网服务器 server/ (Node 22 + Fastify)"]
    R["routes.ts"]
    S["scheduler.ts"]
    P["render/*"]
    W["web/*"]
    W --> R --> S --> P
  end

  subgraph Companion["companion/（冻结参考实现）"]
    K["ReadPicoKit + readpico-canvas CLI"]
    M["macOS App"]
    I["iOS App"]
  end

  Browser["浏览器 / 脚本"] --> R
  S -->|"GET /state · POST /image"| CV
  R -->|"PUT /upload · GET /books"| B
  K -->|"画布 / 听书 / 字体协议"| CV
  K --> LS
```

---

## 1. 里程碑时间线

| 里程碑 | 提交日期 | 主要增量 |
| --- | --- | --- |
| M1 | 2026-11-28 | 固件画布页 + HTTP 收图；`companion/` 初版（ReadPicoKit、CLI、macOS 菜单栏 App） |
| M2 | 2026-11-28 | 抽出 `read_pico_net`；mDNS `readpico.local`；`GET /state`；页内扫描/配网 |
| M3 | 2026-11-28 | 1bpp 直传、设备端等比缩放、`canvas` 分区持久帧；配套端预抖动 |
| M4 | 2026-11-29 | 看板渲染器、CLI 定时推送、Mac 菜单入口；灰阶 PNG 成为默认 |
| M4.5 | 2026-11-29 | 可视化看板编辑器、物理 1:1 预览、字号档位 |
| M4.6 | 2026-11-29 | 多页帧缓存与设备翻页；任务管理器式编辑器 |
| M5-A / M5-B | 2026-11-29 | 听书协议 `POST /listen/chapter` + WS `/listen`；Mac 有声书播放器；虚拟小纸屏 |
| M6 | 2026-11-29 | 听书全屏沉浸布局与浮层工具条；Mac 独立阅读器 + iCloud 书架 |
| M7 | 2026-11-30 | iOS App、Mac/iOS 共用层、iCloud 看板同步 |
| M8 | 2026-11-30 | “画布 + 听书”合并为单一“无线屏幕”页 |
| M9 / M9.5 | 2026-11-30 | iOS 三 Tab、统一设备连接、沉浸式阅读器 |
| M10 | 2026-11-30 | 手机/Mac 遥控墨水屏字号与行距 |
| M11 | 2026-11-30 | 首次 WiFi 连接加速、屏保按钮 |
| M12 | 2026-11-30 | 播放中滚动性能 |
| M13 | 2026-12-02 | 1.75× 倍速与双向倍速同步 |
| M14 | 2026-12-09 | 横屏无线屏幕（手动/自动朝向） |
| M15 | 2026-12-09 | 时钟/月历/名言区块 |
| M16 | 2026-12-10 | 横版时钟看板定稿、16 级灰量化、半字节序修正 |
| M17 | 2026-12-10/11 | 设备端自走时钟、`X-Canvas-Clock`、画布页 `PUT /fonts` 字体入库 |
| M18 | 2026-12-11 | 充电灯策略、`/state` 充电态、插电 60 s 限频、WiFi 省电档 |
| M19.1–M19.3 | 2026-12-11/12 | 服务器 + 网页 + 书库中转（本轮核心） |
| M19.5 | 2026-12-12 | 网页四栏改版 + 常驻状态条 |
| M19.6 | 2026-12-13 | 服务器渲染横版时钟看板（天气/名言/今日任务） |
| M19.7 | 2026-12-13 | `GET /screen` 设备画面回传；时间改由服务器画，推送降到 60 s；局域网免口令开关 |

更细的用户可见变化见 `docs/CHANGELOG.md`；取舍记录见 `docs/adr/0001`–`0005`。

---

## 2. 固件改了什么

### 2.1 启动路径

- `main/app_main.c`：开机默认页从 `app_home` 改成 `app_canvas`（`first_app = app_canvas_page()`），方便直接收图调试。自检未完成时仍回自检页。
- 开机时若 PMU 就绪，立即读一次充电态并同步充电指示灯（灯开关只存 PMU RAM，复位回默认“开”）。
- `main/app/app_loop.c`：新增设备级 5 s tick，充电态变化时重发灯开关；`read_pico_pmu_ready()` 与 `holds_pmu` 页面会让路。

### 2.2 新增组件

| 组件 | 行数（约） | 职责 | 关键文件 |
| --- | --- | --- | --- |
| `read_pico_net` | 530 + 头文件 | WiFi 凭据（沿用 `rp_wifi/credentials`）、AP/STA、同步扫描、配网、有界重连、mDNS、WiFi 省电档 | `read_pico_net.c`、`include/read_pico_net.h`、`private_include/read_pico_net_policy.h` |
| `read_pico_canvas` | 632 + 头文件 | 画布 HTTP 传输：`POST /image`、`GET /state`、`GET /screen`、`PUT /fonts`；校验尺寸/类型/页头/时钟头；不碰显示、不解码 | `read_pico_canvas.c`、`include/read_pico_canvas.h` |
| `read_pico_listen` | 1010 + 196 | 听书传输：`POST /listen/chapter`、`GET /state`、WS `/listen`；章节正文与句偏移校验；不排版、不绘制 | `read_pico_listen.c`、`listen_payload.c`、`include/*` |
| `read_pico_font_store` | 12.6 KB | `PUT /fonts` 写 `/sdcard/fonts`；名字白名单、32 MiB 上限、空间预检、`.part` 原子落盘、同源校验 | `read_pico_font_store.c`、`include/font_store_policy.h` |

每个组件都有 `README.md`，且文件头明确“不做什么”，扩展前先读。

### 2.3 无线屏幕页（`main/apps/app_canvas.c`，约 3 千行）

一个入口、两种子模式：

- **画布/看板模式**：收到图片/看板帧即切过来；解码（PNG）或展开（1bpp）、缩放、旋转、写 framebuffer，整屏 GC16。
- **听书模式**：收到已排版的章节即切过来；整句反白、自动翻页、点句回跳、KEY2 播放/暂停、浮层工具条调字号/倍速/重绘。

页面能力：

| 能力 | 说明 |
| --- | --- |
| 网络 | 有保存凭据走 STA；没有则回退 AP 热点 `ReadPico-XXYY`；页内可扫描 2.4 GHz、输入密码并保存 |
| 朝向 | 竖屏 684×1216 / 横屏 1216×684 / 自动（加速度计连续 2 s 同向才切换）；只有本页可横屏 |
| 多页 | PSRAM 最多 8 页；`X-Canvas-Pages` / `X-Canvas-Page`；触摸滑动或 KEY1/KEY3 本地翻页 |
| 持久帧 | `X-Canvas-Persist: 1` 写 512 KiB `canvas` 分区；分区帧头 `RPCF` v2，重启后恢复 |
| 设备端时钟 | `X-Canvas-Clock: x,y,w,h,time_px,date_px,date_gap,utc[,font]`；每分钟只刷矩形，每 30 分钟/跨天定稿 |
| 字体 | `PUT /fonts` 落盘后下一轮 tick 重扫；时钟当分钟内换字形；`/state` 报 `clock_font` / `clock_font_ok` |
| 充电/省电 | 5 s 轮询充电态；插电整屏推送 ≤ 60 s 一次且只落最新帧；静默超阈值升 WiFi 省电档，触摸/按键/请求/拔电回落 |
| 睡眠 | 页面阻止空闲自动休眠；离页先停 HTTP/WS 再断网、释放画布与正文内存 |

页面描述符：`enter_full = true`、`owns_keys = true`、`blocks_idle_sleep = true`，提供 `on_enter/on_exit/on_media_lost/render/on_tick/on_key/on_key_long/on_gesture/present/area_hint`。

### 2.4 新增的存储与设置

| 项 | 位置 | 说明 |
| --- | --- | --- |
| `canvas` 分区 | `partitions_16M.csv` | 512 KiB，`data, 0x40`；首次刷本版本必须连分区表一起刷 |
| 持久帧头 | `main/canvas/canvas_persist_header.h` | `RPCF` v2：尺寸、朝向、页数、时钟几何；兼容 v1 |
| NVS：`eco` | `main/settings.c` | 省电档 关/3/10/30 分钟 |
| NVS：`cv_orient` | `main/settings.c` | 无线屏幕朝向档 |
| NVS：`bk_px` / `bk_lspace` / `bk_shake` | `main/settings.c` | 阅读字号、行距、晃动翻页（上游已有，M10 起写入） |

### 2.5 BSP / 驱动增量

| 文件 | 增量 |
| --- | --- |
| `components/read_pico_pmu` | `read_pico_pmu_quick_refresh()`（只读 8 字节 QUICK_BATTERY）、`read_pico_pmu_sync_charge_led()`（满电关灯，其余开，按快照去重）、`pmu_wall_clock()` / `pmu_wall_clock_set()` |
| `main/display` | `display_rails_off_now()`：分钟矩形刷完立即给 HV 下电，不等 8 s keepalive |
| `main/font/ttf_font.c` | 字号像素上限 120 → 256，容得下 206 px 钟面 |
| `main/book/book_layout` | 反白区间绘制、区间包围盒、坐标→偏移、行距 120–220% |
| `components/read_pico_transfer` | 网络/凭据改调 `read_pico_net`，保留传书网页与文件策略；行为对旧凭据逐字节兼容 |

### 2.6 页面级 HTTP 端点（重要约束）

设备**只有当前页**开 HTTP，且只有两个页面开会话，其余页完全不可达：

| 页面 | 端点 |
| --- | --- |
| 无线屏幕（画布/听书） | `POST /image`、`GET /state`、`GET /screen`、`PUT /fonts`、`POST /listen/chapter`、`WS /listen` |
| 传书 | `GET /`、`GET /info`、`PUT /upload`、`PUT / GET /fonts`、`GET / POST / DELETE /books`、`POST / DELETE /wifi` |
| 其它页 | 无 |

因此服务器必须把 `not_canvas` / `not_transfer` 当成正常分支，而不是错误。

### 2.7 宿主测试与工具

新增可复跑测试（不需要真机）：

```bash
tools/run_canvas_host_tests.sh
tools/run_font_store_host_tests.sh
tools/run_listen_host_tests.sh
tools/run_listen_virtual_device.sh
tools/run_book_host_tests.sh          # 已扩展听书排版断言
tools/canvas_charge_policy_host_test.c      # 由 canvas 测试脚本编译
```

`tools/listen_virtual_device.c` 是纯宿主虚拟设备：复现画布/听书状态机，配合 `listen-sim` 做无硬件验收。`tools/virtual_device_stubs/` 提供最小 esp 头文件。

---

## 3. 服务端新增（`server/`）

### 3.1 技术栈与目录

- Node ≥ 22、TypeScript、Fastify 5、`@fastify/multipart`、`@fastify/static`、`@napi-rs/canvas`（Skia 预编译）。
- `npm start` 跑 `dist/`，改代码先 `npm run build`。
- 约 5 千行 `src/`、2.5 千行 `web/`、5.7 千行测试。

```
server/src/
  app/config.ts       配置读写、校验、默认值、原子替换
  app/photo_store.ts  照片池落盘、清单、删除
  app/scheduler.ts    到点判定、一拍编排、定时器
  app/taskplan.ts     今日任务计划组装
  app/tasks.ts        任务快照校验与落盘
  render/bits.ts      1bpp 打包与 16 级灰
  render/clock.ts     时钟/任务共享类型（仅类型，无绘制）
  render/lunar.ts     农历与节日
  render/photo.ts     照片 → 灰阶帧
  render/quotes.ts    名言池
  device/client.ts    /state 探活 + /image 整组推图 + POST /clock 快照
  device/transfer.ts  /info 探活 + PUT /upload 书库同步
  server/routes.ts    全部 HTTP 路由
  server/auth.ts      Basic / 本机 / 局域网 / 反代头判定
  server/preview.ts   灰度帧 → 网页可看的 PNG（设备画面回传）
  server/pngGray.ts   灰度 PNG 编解码
  weather.ts          Open-Meteo 取数
  server/main.ts      进程装配
web/                  index.html / style.css / app.js
```

### 3.2 一次推送的数据流

```mermaid
flowchart LR
  C["config.json<br/>device / push / clock"] --> S["scheduler.tick()"]
  S -->|"source=image"| P["照片池 → 按朝向 1216×684 或 684×1216 灰阶 → PNG（组 ≤8 页）"]
  S -->|"source=clock"| K["天气 + 名言 + 今日任务 → POST /clock JSON 快照"]
  P --> G["device/client"]
  K --> G
  G -->|"GET /state 探活"| DEV["设备画布页"]
  G -->|"POST /image + X-Canvas-*"| DEV
  G -->|"POST /clock + 时钟快照"| DEV
```

失败语义：设备不可达或不在画布页记 `skipped`，下一拍重试；渲染失败记 `render_failed`；推送失败记 `push_failed`。**失败也推进 `lastAttemptAt`**，弱网时不会每拍都打设备（冻结语义）。

### 3.3 路由表

| 方法 | 路径 | 鉴权 | 用途 |
| --- | --- | --- | --- |
| GET | `/api/health` | 否 | 进程存活 |
| GET / PUT | `/api/config` | 是 | 读/换整份配置（立即重建调度器） |
| POST | `/api/push` | 是 | 立刻推一拍 |
| POST | `/api/image` | 是 | 上传照片（multipart，单张 ≤ 50 MiB，PNG/JPEG/WebP/GIF/BMP/HEIC） |
| GET | `/api/images` | 是 | 照片清单（全量） |
| GET | `/api/image/:id`（及 `/thumb`、`/view`） | 是 | 取原图 / 缩略图 / 转 JPEG 大图 |
| DELETE | `/api/image/:id` | 是 | 删照片（删当前图自动换最新） |
| GET | `/api/device` | 是 | 设备页/充电态/最近一拍 |
| GET | `/api/device/screen.png` | 是 | 设备面板当前真实画面（代理） |
| PUT | `/api/device/orientation` | 是 | 设备朝向开关 |
| POST / GET | `/api/tasks` | 是 | 投递 / 读任务快照（供时钟看板） |
| POST | `/api/book` | 是 | 上传书（`.txt`/`.epub`，≤ 64 MiB） |
| GET | `/api/books` | 是 | 服务器/设备书目对照 |
| POST | `/api/books/sync` | 是 | 缺书推到设备，一次最多 10 本 |
| DELETE | `/api/book?name=` | 是 | 删服务器上的书 |
| GET | `/`、`/style.css`、`/app.js` | 否 | 网页壳（无 `/model.js`，逻辑全在 `web/app.js`） |

### 3.4 配置

`READPICO_CONFIG` 默认 `./data/config.json`，首次启动写缺省值；`READPICO_PORT` 默认 8080；`READPICO_PASSWORD` 为空表示只信本机；`READPICO_TRUST_LAN=1` 额外放行私有网段；`READPICO_FONT` 已不使用（服务器不渲染文字）。

`AppConfig` 三段：

```jsonc
{
  "device": { "host": "readpico.local", "port": 80 },
  "push": {
    "intervalMs": 60000,          // 下限 60000
    "persist": false,
    "source": "clock",            // clock | image
    "image": null,                // source=image 时的锚点文件名；null 表示照片池轮播
    "slideshowSeconds": 300,      // 组内自动翻页间隔秒；0 关，否则 60..86400
    "order": "sequential",        // sequential | shuffle
    "photoFit": "cover",          // cover | contain
    "rotatePortrait": false
  },
  "clock": {
    "city": { "name": "保定·徐水", "latitude": 39.02, "longitude": 115.66 },
    "quote": null,
    "deviceFont": null            // 卡上字体名（不含 .ttf）；null 不指定
  }
}
```

旧盘里有 `dashboard` 段或 `push.source=dashboard` 时，读入自动归一成 `clock`，无需手工迁移。`clock.quote` 为 `null` 时按日轮换内置名言；天气失败保留上一次成功值 1 小时。

### 3.5 两条内容源

| `push.source` | 尺寸/格式 | 说明 |
| --- | --- | --- |
| `clock` | 设备自绘（`POST /clock` JSON 快照） | 横版时钟看板；设备端 `main/canvas/clock_board_layout.c` 布局自绘，服务器不再画帧 |
| `image` | 1216×684（横）或 684×1216（竖），8 位灰 PNG | 照片池轮播：每次取下一组 ≤ 8 张，像素量化到 16 级灰，多页每页带 `X-Canvas-Slideshow` |

固件端接收约定：

- 1bpp：行首对齐、MSB 先、`1` 为白、行尾补零。
- PNG：只接受 8 位灰度（colortype 0）或 RGB（2）；RGBA（6）与调色板（3）返回 422。
- 横竖尺寸必须与 `GET /state.orientation` 一致；手动档收到另一朝向返回 400。

### 3.6 鉴权与部署

- Basic 用户名固定 `readpico`；口令只存在 `sessionStorage`，不进 URL。
- 无口令时只允许真正的本机直连；任何 `X-Forwarded-For` / `Forwarded` / `CF-Connecting-IP` / `X-Real-IP` 一律拒绝；公网地址拒绝。
- `READPICO_TRUST_LAN=1` 才放行 10/8、172.16/12、192.168/16、169.254/16；设了口令时该开关无效。
- Docker 用 `network_mode: host`，否则容器内解析不了 mDNS；挂宿主 `/run/avahi-daemon/socket` 让容器内 `readpico.local` 可解析。
- 数据都在 `server/data/`（`config.json`、`images/`、`books/`），容器内 uid 1000 必须可写。
- 详细部署与坑：`docs/DEPLOY-server.md`、`server/README.md`。

### 3.7 网页

三个顶部功能栏，一次只显示一个，默认「设备」：

| 栏 | 内容 |
| --- | --- |
| 照片 | 上传（拖拽/多选，≤ 20 文件）、缩略图列表、大图查看、删除、轮播设置（间隔/顺序/适配/竖图旋转） |
| 书库 | 上传 + 书目；显示设备是否就绪、`设备已有/只在服务器/大小不同`；同步到设备 |
| 设备 | 设备状态卡（在线/充电/当前内容源/上次推送/立即推送/内容源两态开关）+ 设备屏幕卡（显示大小滑块 + 朝向开关） |

状态刷新是事件驱动（无定时轮询）：打开/回前台/切栏/推送/切源/上传/删除/保存设置/刷新屏幕后各取一次。`web/app.js` 是唯一的页面脚本（无 `model.js`）。

### 3.8 服务端测试

```bash
cd server
npm ci
npm run build
npm test          # prebuild + node --test dist/test/*.test.js
```

覆盖：配置、调度、推送客户端、鉴权、HTTP 路由、设备画面、照片、天气、农历、任务计划、时钟快照、转移与网页（14 个 `node:test` 文件，317 个用例）。

---

## 4. 伴生端（`companion/`，冻结）

49 个 Swift 文件，结构：

```
companion/
  ReadPicoKit/Sources/ReadPicoKit/   协议、渲染、书架、听书、设备发现
  ReadPicoKit/Sources/readpico-cli/  readpico-canvas 命令
  Shared/                            Mac/iOS 共用 UI 与模型
  mac/                               macOS App（画布、看板编辑、虚拟屏幕、播放器）
  ios/                               iOS App（阅读/任务/传图）
  examples/                          dashboard.json / dashboard-clock.json
```

CLI 常用：

```bash
readpico-canvas send <device> photo.jpg [--1bpp] [--persist]
readpico-canvas dashboard <device> board.json [--landscape] [--city 北京]
readpico-canvas font <device> Some.ttf [--overwrite]
readpico-canvas schedule install --host <device> --spec board.json --yes --every 900
readpico-canvas listen-sim ...
```

按 `docs/spec.md` 的明确非目标，**不要继续在 `companion/` 上加功能**；它只作为协议样本与离线参考。新能力优先放服务器。

---

## 5. 构建、烧录、验证

### 5.1 固件

需要 ESP-IDF v6.1（`read_pico_flash_hpm.c` 依赖 v6 才有的头文件）。

```bash
idf.py set-target esp32s3
idf.py build
idf.py -p /dev/cu.usbmodemXXXX flash monitor
```

注意事项：

- 本版本新增 `canvas` 分区；首次刷入必须连分区表一起刷（默认 `idf.py flash` 会写）。
- `sdkconfig.defaults` 是 120 MHz flash/PSRAM 真机时序，依赖板上 Zbit 型号；CI 用 `sdkconfig.ci` 只验编译。
- 改完固件先跑对应宿主测试，再上真机。

### 5.2 服务器

```bash
cd server
npm ci
npm run build
npm start
# 或
docker compose up -d --build
```

### 5.3 伴生端（可选）

```bash
xcodebuild -project companion/mac/ReadPicoApp.xcodeproj -scheme ReadPico -configuration Debug build
```

---

## 6. 二次开发配方

### 6.1 新增一个设备页面

1. 在 `main/apps/` 新建 `app_foo.c`，只导出 `const app_desc_t app_foo`。
2. 按 `main/app/app.h` 实现需要的回调；`render()` 必须是纯绘制（禁止 I2C 写、蜂鸣、睡眠、改设置）。
3. 需要网络时在 `on_enter` 调 `read_pico_net_start()` / 组件 `start()`，在 `on_exit` 先停 HTTP/WS 再停网络；页面不要直接调 `esp_wifi_*`。
4. 在 `main/CMakeLists.txt` 加源文件，在 `main/app/app_registry.c` 加 `extern` 与 `s_apps[]` 条目。
5. 不要改 `app_loop.c`；页面互不引用。

### 6.2 新增一个固件 HTTP 端点

- 画布页已有服务器时，用 `read_pico_canvas_http()` 拿到 `httpd_handle_t`，在同一端口挂额外路由；页面离开时随服务器一起消失。
- 需要浏览器写入的端点必须校验 `Host` 同源（参考 `read_pico_font_store` 的 `font_store_policy.h`）。
- 大正文流式接收，先校验长度/空间再写盘；失败不留 `.part`。
- 端点生命周期与页面绑定是产品约束，不要做成常驻服务。

### 6.3 新增一个服务端内容源

1. `app/config.ts`：扩展 `push.source` 联合类型、默认值、`parsePush` 校验。
2. 新建 `render/<source>.ts`：输入配置与 `now`，输出帧或快照；并在 `app/scheduler.ts` 的 `runOnce` 接分支。
3. `device/client.ts` 补对应发送函数（参照 `pushPages` 与 `pushClock`）。
4. `web/app.js` 增加内容源切换与表单；`test/<source>.test.ts` 断言帧尺寸/字节或快照字段、失败回退。

### 6.4 调整横版时钟看板

- 设备端版式在 `main/canvas/clock_board_layout.c`，绘制在 `main/canvas/clock_board_render.c`；共享类型在 `server/src/render/clock.ts`（只有类型，已无绘制）。
- 服务器发 `POST /clock` JSON 快照（`device/client.ts` 的 `pushClock`）；不再下发 `X-Canvas-Clock` 或服务器渲染的时钟 PNG。
- 改字体度量后同时看：网页设备屏幕卡（`/api/device/screen.png`）、真机 `/screen` 回传、`test/taskplan.test.ts`。

### 6.5 字体

- 服务器不渲染文字（时钟设备自绘、照片只灰度缩放），不需要 CJK 字体；Docker 镜像不带 CJK 字体也不影响。
- 设备：`PUT /fonts?name=X.ttf[&overwrite=1]` 写 `/sdcard/fonts`；当前固件字体扫描只认 `.ttf`，`.otf` 会存但不上列表。
- 设备端时钟字体名经 `X-Canvas-Clock` 的最后一段传入；`GET /state` 用 `clock_font` / `clock_font_ok` 回报实际字体与是否命中。
- 字号上限在 `main/font/ttf_font.c`（`TTF_PX_MAX 256`）。

---

## 7. 已知限制与坑

| 类别 | 限制 |
| --- | --- |
| 设备 HTTP | 只在无线屏幕/传书页开启；其它页不可达，服务器必须容忍 `not_canvas` / `not_transfer` |
| 插电限频 | 整屏推送最密 60 s 一次，且只落最新帧；帧照收不报错。不要把会走时的内容画进帧 |
| 多页 | 一组最多 8 页；发送不是事务，中途失败可能留下前几页，重发整组覆盖 |
| 1bpp | 竖版 684×1216 恰 104,576 字节；MSB 先、`1` 白、行尾补零；半字节序为“偶数 x 在低半字节” |
| 照片 | 只收 8 位灰度/RGB PNG；RGBA/调色板 422；照片不要抖成 1bpp，密集网点会与面板栅格打摩尔纹 |
| 朝向 | 只有无线屏幕页可横屏；手动档收到另一朝向返回 400；菜单/锁屏/其它页永远竖屏 |
| 分区 | `canvas` 分区 512 KiB；首次刷写要更新分区表 |
| 默认页 | 开机直接进无线屏幕页，不是首页 |
| 容器解析 | `network_mode: host` + avahi socket；fake-ip 网关会把 `.local` 答成 `198.18.x.x` |
| 数据权限 | 容器内 node 是 uid 1000；宿主 `server/data` 归属不对会 500 |
| 开发环境 | `npm ci` 会清 `server/node_modules`；`archdev` 在 `LANG=en_US.UTF-8` 下会崩在全角括号，前缀 `LC_ALL=C` |
| 文案 | 对外中文“小纸 Pico”，英文/日文“Read Pico”；Read/0 只作内部代号 |

已知代码债（不阻断，接手可清）：

- `read_pico_net.c`：`start()` 补应用省电档时丢了 `esp_wifi_set_ps` 返回值。
- `read_pico_pmu.c`：`quick_refresh()` 的 CRC 失败分支不写 `last_err`。
- 画布页 5 s 充电轮询与 `app_loop` 的 5 s tick 各读一次快照，可合并。
- PMU 自身复位后灯回默认“开”，主机 `s_led_sent` 仍记 0，本轮不会重发。

---

## 8. 文档地图

| 文档 | 用途 |
| --- | --- |
| `docs/spec.md` | 当前目标/非目标、M19 各轮验收口径 |
| `docs/PROTOCOL.md` | 画布、状态、`/screen`、听书、字体入库的完整线格式 |
| `docs/DEPLOY-server.md` | 真实部署记录、口令/局域网语义、排障 |
| `server/README.md` | 安装、配置、网页使用、接口、systemd/Docker |
| `docs/adr/0001`–`0005` | 插电省电、60 s 限频、服务端技术选型、网页分栏、横版时钟 |
| `docs/CHANGELOG.md` | 按版本的用户可见变化 |
| `docs/ONBOARDING.md` / `docs/HANDOFF.md` | 新人上手 / 交接 |
| `docs/HANDOFF.local.md` | 本机当前状态、部署位置、待办与坑（不入库） |
| 各组件 `README.md` | 职责、接口、冻结边界 |

---

## 9. 当前状态与下一步

- 分支 `feat/canvas-image` 已同步到 origin；`main` 仍落后 74 个提交。
- 设备已部署到内网 `yf-server` 的 Docker 服务，网页从局域网可直接打开（当前口令留空 + `READPICO_TRUST_LAN=1`）。
- 已知待办（摘自 `docs/HANDOFF.local.md`，按优先级）：
  1. 书库真机同步闭环：设备切“传书”页后 `POST /api/books/sync`，确认书出现在书架。
  2. 放电后灯效：抓 `charge LED on (CHG)` → `off (FULL)`，闭环运行时重发路径。
  3. 听书 M19.4：服务器解析 `.readerbook`、网页播放、`POST /listen/chapter` + WS `/listen` 同步。
  4. 路由器给设备做 DHCP 静态租约；网关 `dns.fake-ip-filter` 加 `+.local`（可选）。
- 二次开发入口建议：
  - 只改展示内容 → 从 `server/src/render/` 与 `server/web/` 入手，不碰固件。
  - 新设备能力 → 新增组件/页面，沿用 `read_pico_canvas` / `read_pico_listen` 的“传输与渲染解耦”边界。
  - 新协议字段 → 先改 `docs/PROTOCOL.md`，再改固件、服务器、伴生端三处，并补宿主/服务端测试。

