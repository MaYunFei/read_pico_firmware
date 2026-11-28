# Canvas protocol / 画布协议

<!--
SPDX-FileCopyrightText: 2026 mindreset
SPDX-License-Identifier: Apache-2.0
-->

设备与 Mac/iOS 配套端之间的通信契约。M1 只有一条上传接口。
The communication contract between the device and the Mac/iOS companion. M1 has a single upload endpoint.

版本 / Version: 1

---

## 1. 传输 / Transport

```
HTTP/1.1 over 局域网 / over the local network
设备端口 / Device port: 80
```

设备加入已保存的 WiFi（STA），地址由路由器分配；屏幕上显示当前 IP。
The device joins the saved WiFi in STA mode; the router assigns the address and the screen shows it.

服务只在「画布」页打开期间运行，离开页面即停止。
The server runs only while the Canvas page is open and stops on exit.

---

## 2. 画布尺寸与方向 / Canvas size and orientation

面板物理尺寸是 1216 × 684，但固件以 `EPD_ROT_INVERTED_PORTRAIT` 运行，UI 与画布的逻辑坐标是**竖版**：
The panel is physically 1216 × 684, but the firmware runs `EPD_ROT_INVERTED_PORTRAIT`, so the UI and canvas logical coordinates are **portrait**:

```
逻辑画布 / Logical canvas: 684 (宽/wide) × 1216 (高/tall), 16 级灰度 / 16 gray levels
```

客户端负责把任意图片缩放、留白并编码成这个尺寸；设备端不做缩放（M1）。
The client scales, letterboxes and encodes any image to this size; the device does not scale (M1).

图片在设备上按竖版摆放，方向和阅读页一致。
The image is placed portrait on the device, matching the reader page.

---

## 3. 上传图片 / Upload an image

```
POST /image
Content-Type: image/png
Content-Length: <字节数 / bytes>
X-Canvas-Client: <可选 / optional, 客户端标识 / client id>

<PNG 字节 / PNG bytes>
```

要求 / Requirements:

| 项 / Item | 要求 / Requirement |
| --- | --- |
| 编码 / Encoding | 8 位 PNG（灰度、RGB、调色板均可）/ 8-bit PNG (gray, RGB or palette) |
| 尺寸 / Size | 恰好 684 × 1216 / exactly 684 × 1216 |
| 体积 / Body size | ≤ 2 MiB |
| Content-Length | 必须提供 / required |

M1 只接受 PNG；JPEG 留到后续版本。
M1 accepts PNG only; JPEG is planned for a later milestone.

### 响应 / Responses

| 状态 / Status | 含义 / Meaning |
| --- | --- |
| `200` | 已解码并排队刷新 / decoded and queued for refresh；正文 `<ok> <W>x<H> <解码毫秒>ms` |
| `400` | 请求不完整 / malformed request |
| `408` | 接收超时或中断 / receive timeout or aborted body |
| `411` | 缺少 Content-Length / missing Content-Length |
| `413` | 超过 2 MiB / body too large |
| `415` | 不是支持的图片类型 / unsupported media type |
| `422` | 尺寸不对或解码失败 / wrong size or decode failure |
| `503` | 画布页未就绪 / canvas sink not ready |

成功响应示例 / Example success response:

```
HTTP/1.1 200 OK
Content-Type: text/plain; charset=utf-8
X-Canvas-Protocol: 1

ok 684x1216 238ms
```

状态码 200 只表示解码成功并入队；上屏是下一个事件循环周期，约 0.4 秒后完成整屏 GC16。
A 200 means decode succeeded and the frame was queued; presentation happens on the next loop tick, about 0.4 s later via a full-screen GC16.

---

## 4. 客户端行为 / Client behaviour

1. 读取图片，按 684:1216 比例等比缩放，不足处填白。
   Load the image, scale preserving aspect ratio into 684:1216, fill the remainder white.
2. 编码为 8 位 PNG。
   Encode as 8-bit PNG.
3. `POST` 到 `http://<设备 IP>/image`，带 `Content-Length`。
   `POST` to `http://<device IP>/image` with `Content-Length`.
4. 读响应正文；非 200 时把状态码和正文原样报给用户。
   Read the body; on non-200, surface the status and body to the user unchanged.

命令行 / CLI:

```sh
readpico-canvas send 192.168.1.50 photo.jpg
```

---

## 5. 兼容与演进 / Compatibility and evolution

- 响应带 `X-Canvas-Protocol: 1`；客户端应忽略未知头。
  Responses carry `X-Canvas-Protocol: 1`; clients ignore unknown headers.
- 新增端点或字段属于兼容变更；改变既有语义需要提升版本号。
  New endpoints or fields are compatible additions; changing existing semantics bumps the version.
- 计划中 / Planned: `GET /state`（设备状态与最后上传时间）、WebSocket 增量帧、听书同步的字节偏移通道。
  Planned: `GET /state`, WebSocket incremental frames, and the byte-offset channel for audiobook sync.
