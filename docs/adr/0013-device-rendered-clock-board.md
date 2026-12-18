# ADR 0013: 时钟看板改为设备端渲染，服务器只推内容快照
日期：2026-12-15
状态：已采纳
## 背景
现时钟看板除 `HH:MM` 外全是服务器绘制的 8 位灰度 PNG，经设备 Floyd–Steinberg 抖动到 4bpp 后，
小字变成 level 1+，实机发灰、显得偏小。用户要求改由设备自绘，并保持预览一致。
设备已有 `ttf_font`（stb_truetype）绘制/测量/字重/卡上 TTF 加载与 4bpp framebuffer；服务器有 Skia 与 TS 排版。
两者字体度量与光栅不同，直接各画一侧预览必然不一致。
## 决定
1. 时钟看板由设备端按内容快照完整绘制；服务器 `push.source=clock` 改为 `POST /clock` 发送 JSON，不再画帧。
2. 排版规则写成不依赖 ESP 的纯 C `clock_board_layout.{c,h}`，输出绘制操作列表；固件执行绘制，
   服务器用同一份 C 模块 + `main/font/stb_truetype.h` 编成原生 helper（`server/native/clock-layout-helper`）
   取得绘制操作与 stb 度量，再由 Node/Skia 绘制预览（原 WASM 方案因环境无 wasm 工具链，改为原生 helper）。
3. 设备正文用无衬线（NotoSansSC-VF），名言用衬线（NotoSerifSC/NotoSerifCJK，随卡存放）；
   整板渲染时切字体，离页恢复阅读字体（沿用 `ttf_font_borrow` 模式）。
4. 日期/周几由设备 RTC 计算；农历/节日/天气/名言/任务由服务器快照提供。
5. 天气图标由现有矢量定义生成 4bpp 位图（84×84，7 个）嵌入固件。
## 具体做法
- 协议 `POST /clock` JSON：`v/utc/lunar/festival/weather/quote/tasks`；`tasks.items` 最多 12，`total` 单独给；
  每项的提醒状态 `state`（可选，`soon`/`overdue`）见 ADR 0016。
- `components/read_pico_clock`：`clock_payload.c` 解析+限长；HTTP 挂载 `/clock`，回调交给页面；
  快照写 canvas 分区（新记录类型 + CRC），重启恢复重画。
- `main/canvas/clock_board_layout.c`：纯 C，回调式量宽/行高/字形框；用 host test 验证几何与断言。
- 设备绘制：`ttf_draw_text_px`（纯黑 level 0）+ `epd_fill_rect`；时间仍走 `clock_tick` 分钟 DU。
- 服务器：`clock_payload.ts` 组 JSON、指纹去 `utc`、`POST /clock`；`/api/preview.png` 走 WASM。
- 原生 helper：npm 无现成 stb 包；Docker 构建阶段用 gcc 把 `stb_truetype.h` + 共享布局 C + payload/cJSON
  编成 `clock-layout-helper`，Node 预览调用它取 ops，再按 ops 用 Skia 绘制；共享源副本由 `sync-clock-shared.mjs` 同步。
## 备选方案
| 方案 | 为什么淘汰 |
| --- | --- |
| 保留服务器画 PNG，只把文字改成纯黑/阈值 | 解决发灰，但用户已定要设备自绘；小字锐度仍受 4bpp 抖动限制 |
| 服务器发文本、设备仍用 TS 布局坐标 | 只解决画字；布局与预览仍两份实现，漂移风险 |
| 服务器预览继续用 Skia，只接受近似 | 用户确认要求一致；Skia vs stb 度量/字形差异不可接受 |
| 全部用无衬线，省去切字体 | 用户确认保留衬线；衬线只在名言使用，切字体成本可接受 |
## 影响
- 好的：设备文字纯黑锐利；服务端不再为看板渲染 PNG；预览与设备共用布局和 stb 度量。
- 代价：固件变大（布局 C + 图标 + 快照存储）；需在卡上放衬线字体；服务器构建加 emsdk 步骤；
  同步修改协议、固件、服务器与测试，工作量中等偏大。
- 影响文件：新增 `components/read_pico_clock/`、`main/canvas/clock_board_layout.*`、
  `tools/clock_payload_host_test.c`、`server/src/app/clock_payload.ts`、`server/src/render/clock_wasm/*` 等。
## 什么时候要推翻它
- 若设备端渲染一帧超过 2 s 或内存不足（PSRAM < 1 MB 余量），回退到服务器渲染 + 纯黑阈值方案。
- 若原生 helper 在服务器构建/运行不可行，退化到「fontkit 度量 + Skia 画字」近似预览，并重新确认一致性预期。
- 若以后改用不支持 stb 的字体特性（复杂排版/竖排），重评字体链路。
## 后续任务
- [ ] T-090 payload 解析 + host test
- [ ] T-091 read_pico_clock 组件与 /clock HTTP
- [ ] T-092 纯 C 布局 + host test
- [ ] T-093 设备绘制 + 图标 + 字体切换 + canvas 接入
- [ ] T-094 服务器快照推送
- [ ] T-095 服务器 WASM 预览
