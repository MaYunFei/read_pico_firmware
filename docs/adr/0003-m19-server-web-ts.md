# ADR 0003: 推送服务用 TS + node-canvas，与浏览器共用一份排版代码

日期：2026-12-11
状态：已采纳

## 背景

要把「看板/图片 → 设备画布」这条链路从 Mac 端（Swift/CoreGraphics）搬到内网 Linux 服务器，
并配一个响应式网页。服务器要能**无人值守地定时渲染**；网页要能**所见即所得地编辑预览**。
两处都要把同一份 `dashboard.json` 排版成 684×1216、再抖动成 1bpp。

## 决定

服务端与前端都用 TypeScript：排版与绘制代码抽成一个共享包，跑在 **Canvas 2D** 上；
浏览器里用 `<canvas>` 预览，服务器上用 **`@napi-rs/canvas`**（Skia，预编译二进制）出帧。

> 实现备注：最初写的是 `node-canvas`（cairo 后端）。改用 `@napi-rs/canvas` 的理由：它是预编译原生模块
> （linux-x64-gnu / musl、darwin-arm64 都有），**不需要在服务器上装 cairo/pango 开发包**，也不需要
> node-gyp 工具链；同时它实现的也是 Canvas 2D API，ADR 的核心理由（一份排版代码跑两端）不变。
> 字体用 `GlobalFonts.registerFromPath()` 注册，与 node-canvas 的 `registerFont()` 语义一致。

## 为什么不是 Python + Pillow

| 方案 | 好处 | 代价 |
| --- | --- | --- |
| Python + Pillow（备选） | 依赖最少、宿主测试最快、e-ink 排版生态成熟 | 排版只有服务端一份；网页预览要用 JS 另写一遍 → 两边必然「预览好看、推上去不同」 |
| **TS + Canvas 2D（采纳）** | 一份排版代码**跑两端**（node-canvas / `@napi-rs/canvas` 都实现 Canvas 2D）；前端编辑即所见 | 原生模块要预编译或编译器；中文要装 Noto CJK；抖动要自己写（约 20 行） |

决定性因素是"共用一份排版代码"，它省掉的不只是代码量，而是**两套排版长期漂移**这一类维护债务。

## 具体做法

- 排版/绘制（`render/`）不 import Node API，只吃 `CanvasRenderingContext2D` + 字体。
- 服务端出帧后**再抖一次**：灰度 → 1bpp（Floyd–Steinberg），按竖版 `ceil(684/8)×1216 = 104576`
  字节、MSB 先、`1`=白、行尾补零（与 `docs/PROTOCOL.md` 一致，与 Swift 版 `DashboardRenderer.renderBitmap` 对齐）。
- 时钟不画进帧：文档里用 `deviceClock`（协议头 `X-Canvas-Clock`），设备自己走时，服务器只在
  换内容/跨天时推。这样既省刷新也不吃插电 60 s 限频。
- 最终预览以**服务端渲染结果**为准：网页给"快速预览"，另有一个"服务端最终帧"接口，避免
  浏览器与 cairo 字体度量差异导致的偏差。

## 什么时候推翻它

- 服务器装不上任何 Canvas 2D 原生模块（`@napi-rs/canvas` 无对应平台预编译包，且装不了 `node-canvas`
  的 cairo/pango），且短期无解 —— 换 Pillow，同时接受前端预览降级为"服务端出图给前端看"。
- 排版需求进化到需要真正的文本排版引擎（两端对齐、连字、复杂断行）—— 换无头 Chromium
  渲染 HTML，代价是内存与启动时间。
- 若前端最终不用 Canvas 而改用 DOM/SVG 预览，则"共用一份代码"的前提消失，本 ADR 的核心
  理由不再成立，应重新评估 Python。
