/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：画布传输组件。经 read_pico_net 以 AP 或 STA 接入，提供 POST /image、
 * GET /state 与字体入库的 PUT /fonts，把通过校验的图片帧交给调用方注入的 sink。
 * 传输与渲染解耦。POST /image 可带 X-Canvas-Pages / X-Canvas-Page 组成多页；不带时为单页。
 * 帧尺寸（684×1216 或 1216×684）既校验、也决定朝向；GET /state 根上报告当前朝向与卡上空间。
 *
 * English: Canvas transport. Joins AP or STA through read_pico_net, serves
 * POST /image, GET /state and the font intake route PUT /fonts, and hands validated
 * image frames to a caller-supplied sink. Transport is decoupled from rendering.
 * POST /image may carry X-Canvas-Pages / X-Canvas-Page for a multi-page set; without them
 * it is a single page. The frame size (684x1216 or 1216x684) is both validated and
 * load-bearing for the orientation; GET /state reports the current orientation and the
 * card's free and total bytes at the top level.
 *
 * 冻结：不解码图片、不碰显示、不写已保存的 WiFi 凭据。字体文件读写全部在
 * read_pico_font_store 内，本组件只在 /fonts 上转交请求、在 /state 上报告卡上空间。
 * Frozen: No image decoding, no display access, never writes saved credentials. Every font
 * file operation belongs to read_pico_font_store; this component only forwards requests on
 * /fonts and reports card space on /state.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "esp_err.h"
#include "esp_http_server.h"
#include "read_pico_net.h"

#ifdef __cplusplus
extern "C" {
#endif

/// 单次上传上限，与文档一致。/ Per-upload limit, matching the protocol document.
#define READ_PICO_CANVAS_MAX_BYTES (2u * 1024u * 1024u)
/// 一组多页帧的最大页数；页面在 PSRAM 里按页缓存。/ Maximum pages in one multi-page set; the page caches them in PSRAM.
#define READ_PICO_CANVAS_MAX_PAGES 8
/// 逻辑画布尺寸（竖版）/ Logical canvas size (portrait).
#define READ_PICO_CANVAS_WIDTH 684
#define READ_PICO_CANVAS_HEIGHT 1216
/// 逻辑画布尺寸（横版）/ Logical canvas size (landscape).
#define READ_PICO_CANVAS_LANDSCAPE_WIDTH 1216
#define READ_PICO_CANVAS_LANDSCAPE_HEIGHT 684
/// 1bpp 直传的行字节数与总字节数（行首对齐，末字节高位有效）。
/// Row and total byte counts for the 1bpp direct format (row-aligned; top bits valid).
#define READ_PICO_CANVAS_BITMAP_STRIDE ((READ_PICO_CANVAS_WIDTH + 7) / 8)
#define READ_PICO_CANVAS_BITMAP_BYTES ((size_t)READ_PICO_CANVAS_BITMAP_STRIDE * READ_PICO_CANVAS_HEIGHT)
/// 横版 1bpp 的行字节数与总字节数。/ Landscape 1bpp row and total byte counts.
#define READ_PICO_CANVAS_LANDSCAPE_BITMAP_STRIDE ((READ_PICO_CANVAS_LANDSCAPE_WIDTH + 7) / 8)
#define READ_PICO_CANVAS_LANDSCAPE_BITMAP_BYTES \
    ((size_t)READ_PICO_CANVAS_LANDSCAPE_BITMAP_STRIDE * READ_PICO_CANVAS_LANDSCAPE_HEIGHT)
/// HTTP 端口 / HTTP port.
#define READ_PICO_CANVAS_PORT 80
/// `X-Canvas-Clock` 里字体名的最大长度（含结尾 0）。
/// Maximum length of the font name in `X-Canvas-Clock`, including the terminator.
#define READ_PICO_CANVAS_FONT_MAX 32

/// 请求正文格式 / Request body format.
typedef enum {
    READ_PICO_CANVAS_FORMAT_PNG = 0,  ///< 8 位 PNG / 8-bit PNG
    READ_PICO_CANVAS_FORMAT_1BPP,     ///< 1bpp 直传，竖版或横版由长度区分 / 1bpp direct; length picks portrait or landscape
} read_pico_canvas_format_t;

/// sink 返回值 / Sink results.
typedef enum {
    READ_PICO_CANVAS_SINK_OK = 0,     ///< 已接受 / Accepted
    READ_PICO_CANVAS_SINK_BAD_IMAGE,  ///< 尺寸或内容不合法 / Invalid size or content
    READ_PICO_CANVAS_SINK_BUSY,       ///< 调用方暂不可用 / Caller not ready
} read_pico_canvas_sink_result_t;

/// 设备端时钟：配套端留白的矩形与字号，设备只按这些数画（见 docs/PROTOCOL.md 的 `X-Canvas-Clock`）。
/// Device-side clock: the rectangle the companion leaves blank plus the sizes; the device paints
/// only by these numbers (see `X-Canvas-Clock` in docs/PROTOCOL.md).
typedef struct {
    int x;                         ///< 左边界（横版逻辑坐标）/ left edge, landscape logical coordinates
    int y;                         ///< 上边界 / top edge
    int width;                     ///< 宽度 / width
    int height;                    ///< 高度 / height
    int time_px;                   ///< `HH:MM` 的像素高 / pixel height of `HH:MM`
    int date_px;                   ///< 日期行的像素高 / pixel height of the date line
    int date_gap;                  ///< 日期行与时间行底部的间距 / gap under the time line
    uint32_t utc;                  ///< 客户端渲染时刻的 UTC 秒；0 为不对时 / the client's render-time UTC second, 0 for none
    char font[READ_PICO_CANVAS_FONT_MAX]; ///< 板载字体名，空串为当前阅读字体 / on-board font name, empty for the current font
} read_pico_canvas_clock_t;

/// 已通过校验的一帧；指针只在回调期间有效。/ One validated frame; pointers are valid only during the callback.
typedef struct {
    const uint8_t* data;           ///< 正文 / Body
    size_t len;                    ///< 正文长度 / Body length
    read_pico_canvas_format_t format; ///< 正文格式 / Body format
    bool persist;                  ///< 请求持久化 / Persistence requested
    bool landscape;                ///< 由帧尺寸推出的朝向 / Orientation implied by the frame size
    unsigned page_index;           ///< 0 基页索引；单页为 0 / Zero-based page index; 0 for a single page
    unsigned page_count;           ///< 本组页数；1 为单页 / Pages in this set; 1 for a single page
    unsigned slideshow_s;          ///< 自动翻页间隔秒；0 为不自动翻页 / Auto-paging interval seconds; 0 for no auto paging
    /// 设备端时钟；NULL 表示这一帧没有时钟头，按旧路径整帧刷新。
    /// Device-side clock; NULL means the frame had no clock header and refreshes as a whole.
    const read_pico_canvas_clock_t* clock;
} read_pico_canvas_frame_t;

/// 接收回调。在 HTTP 任务内同步执行：不得触碰显示，须在秒级内返回。
/// Receive callback. Runs synchronously in the HTTP task: never touch the display and return within seconds.
typedef read_pico_canvas_sink_result_t (*read_pico_canvas_sink_t)(
    const read_pico_canvas_frame_t* frame, void* ctx
);

typedef struct {
    read_pico_canvas_sink_t sink; ///< 必需 / Required
    void* sink_ctx;               ///< 原样回传 / Passed through
    read_pico_net_mode_t mode;    ///< AP 或 STA / AP or STA
    /// 可选：返回本地当前页（0 基）与页数，供 GET /state 使用；为空时按 1 页。
    /// Optional: return the local current page (zero-based) and page count for GET /state; 1 page when absent.
    void (*page_state)(unsigned* page_index, unsigned* page_count, void* ctx);
    /// 可选：返回当前显示子模式 `"canvas"` 或 `"listen"`，供统一 GET /state 的 page 字段。
    /// Optional: return the active sub-mode `"canvas"` or `"listen"` for the unified GET /state page field.
    const char* (*state_page)(void* ctx);
    /// 可选：返回设备端时钟**实际**使用的字体名与是否命中请求的字体；未启用时钟时名字为空串。
    /// 指针须在调用期间有效；`matched` 表示请求的字体在卡上找到并已用上。
    /// Optional: the font the device clock actually uses plus whether the requested one matched.
    /// The name must stay valid during the call and is empty while no device clock runs; `matched`
    /// says the requested font was found on the card and is in use.
    void (*clock_font)(const char** name, bool* matched, void* ctx);
    /// 可选：返回充电态与是否接 USB，供统一 GET /state。`charge` 取
    /// "unknown" / "idle" / "charging" / "full" / "fault" 之一，指针须在调用期间有效。
    /// Optional: the charge state and whether USB power is present, for the unified GET /state.
    /// `charge` is one of "unknown" / "idle" / "charging" / "full" / "fault" and must stay valid
    /// during the call.
    void (*power_state)(const char** charge, bool* on_usb, void* ctx);
    /// 可选：返回 `"portrait"` 或 `"landscape"`，并把 *fixed 置为“手动档固定朝向”。
    /// GET /state 报这个朝向；fixed 为真时，另一朝向的帧按 400 拒绝。
    /// Optional: return `"portrait"` or `"landscape"` and set *fixed when a manual gear pins it.
    /// GET /state reports it; while fixed, a frame of the other orientation is refused with 400.
    const char* (*orientation)(bool* fixed, void* ctx);
    /// 可选：返回当前**物理** framebuffer（4bpp，面板宽 × 高，偶数 x 在低半字节）与尺寸。
    /// 返回 NULL 表示这一帧还拿不到，`/screen` 回 503。为空表示本页不支持 `/screen`。
    /// Optional: the physical framebuffer (4bpp, panel width x height, even x in the low nibble)
    /// plus its size. NULL means the frame is not available yet and `/screen` answers 503; absent
    /// means this page offers no `/screen`.
    const uint8_t* (*screen)(int* width, int* height, void* ctx);
    /// 可选：字体写进卡后调用（HTTP 任务内，`name` 为已解码的文件名）。页面据此重扫字体。
    /// Optional: called after a font lands on the card (in the HTTP task; `name` is the
    /// decoded file name), so the page can rescan fonts.
    void (*on_font_stored)(const char* name);
    /// 可选：远程切朝向。`gear` 已去首尾空白并规整为 "portrait" / "landscape" / "auto"
    /// 三者之一，只在此次调用期间有效。实现**不得**碰显示或写 NVS，只登记目标档。
    /// Optional: remote orientation change. `gear` is already trimmed and normalised to one of
    /// "portrait" / "landscape" / "auto" and is valid only during the call. The implementation
    /// must not touch the display or write NVS; it only records the target gear.
    void (*set_orientation)(const char* gear, void* ctx);
} read_pico_canvas_cfg_t;

typedef struct {
    bool started;                ///< 服务已启动 / Service started
    read_pico_net_mode_t mode;   ///< 当前接入模式 / Current mode
    bool wifi_configured;        ///< 存在已保存凭据 / Saved credentials exist
    bool network_ready;          ///< 已取得地址 / Address acquired
    bool mdns_started;           ///< mDNS 已注册 / mDNS registered
    bool net_failed;             ///< 网络本轮重连已放弃 / Network retry round gave up
    char ssid[33];               ///< 热点名 / Hotspot name
    char wifi_ssid[33];          ///< 已保存网络名 / Saved network name
    char ip[16];                 ///< 点分地址，未联网为空 / Dotted address, empty when offline
    char url[64];                ///< 可访问地址 / Reachable base URL
    unsigned frames;             ///< 成功接收的帧数 / Frames accepted
    unsigned failures;           ///< 被拒绝的帧数 / Frames rejected
    unsigned page_count;         ///< 本地页数，至少 1 / Local page count, at least 1
    unsigned page_index;         ///< 本地当前页，0 基 / Local current page, zero-based
    int64_t last_ms;             ///< 最近一次 sink 耗时 / Last sink duration
    int64_t last_upload_ms;      ///< 最近成功帧的开机毫秒数，0 表示没有 / Boot-relative ms of the last frame, 0 if none
    esp_err_t last_error;        ///< 最近错误 / Last error
} read_pico_canvas_status_t;

/// 按 cfg.mode 启动网络与 HTTP。STA 未配置返回 ESP_ERR_NOT_FOUND。
/// Start networking and HTTP in cfg.mode. STA returns ESP_ERR_NOT_FOUND when unprovisioned.
esp_err_t read_pico_canvas_start(const read_pico_canvas_cfg_t* cfg);
/// 先停 HTTP 再断网；可重复调用。/ Stop HTTP then the network; repeatable.
void read_pico_canvas_stop(void);
/// 驱动受限重连；页面每秒调用一次。/ Drive bounded reconnects; the page calls it once per second.
void read_pico_canvas_service_poll(void);
/// 跨任务复制一致状态快照。/ Copy a consistent status snapshot across tasks.
void read_pico_canvas_get_status(read_pico_canvas_status_t* out);
/// 运行中的 HTTP 实例；未启动时为 NULL。同端口组件用它挂载额外路由。
/// Running HTTP instance; NULL when stopped. Same-port components attach extra routes to it.
httpd_handle_t read_pico_canvas_http(void);

#ifdef __cplusplus
}
#endif
