/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：听书传输组件。经 read_pico_net 接入局域网，提供 POST /listen/chapter、
 * GET /state 与 WebSocket /listen；章节正文交给调用方注入的 sink，组件不碰
 * 显示、字体或文件系统。
 *
 * English: Listen transport. Joins the local network through read_pico_net and
 * serves POST /listen/chapter, GET /state and the /listen WebSocket. Chapter
 * bodies go to a caller-supplied sink; the component never touches display,
 * fonts or the file system.
 *
 * 冻结：不保存章节正文、不排版、不写凭据；停止时先关 WS/HTTP 再断网。
 * Frozen: Never stores chapter text, lays out text or writes credentials; stop closes WS/HTTP before the network.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "esp_err.h"
#include "esp_http_server.h"
#include "listen_payload.h"
#include "read_pico_net.h"

#ifdef __cplusplus
extern "C" {
#endif

/// HTTP 端口 / HTTP port.
#define READ_PICO_LISTEN_PORT 80
/// 单次正文上限 / Per-body limit.
#define READ_PICO_LISTEN_MAX_BYTES LISTEN_MAX_BODY_BYTES
/// 正文字符串上限 / Text limit.
#define READ_PICO_LISTEN_MAX_TEXT LISTEN_MAX_TEXT_BYTES
/// 句子数上限 / Sentence limit.
#define READ_PICO_LISTEN_MAX_SENTENCES LISTEN_MAX_SENTENCES
/// WebSocket 单帧上限 / Single WebSocket frame limit.
#define READ_PICO_LISTEN_MAX_FRAME 4096u

/// 交给 sink 的一章；字符串以 NUL 结尾，正文与偏移只在回调期间有效。
/// One chapter handed to the sink; strings are NUL-terminated and text/offsets live only during the callback.
typedef struct {
    const char* chapter_id;        ///< UTF-8，NUL 结尾 / UTF-8, NUL-terminated
    const char* title;             ///< 可空，NUL 结尾 / May be empty, NUL-terminated
    const char* book_title;        ///< 可空，NUL 结尾 / May be empty, NUL-terminated
    unsigned chapter_index;        ///< 章节序号 / Chapter number
    unsigned chapter_total;        ///< 章节总数 / Chapter total
    const char* text;              ///< UTF-8，不以 NUL 结尾 / UTF-8, not NUL-terminated
    size_t text_len;               ///< 正文字节数 / Text bytes
    const uint32_t* sentence_starts; ///< 句首 UTF-8 字节偏移 / Sentence starts as UTF-8 byte offsets
    size_t sentence_count;         ///< 句子数 / Sentence count
    unsigned chapter_seq;          ///< 组件分配的章节序号 / Chapter sequence assigned by the component
} read_pico_listen_chapter_t;

/// sink 返回值 / Sink results.
typedef enum {
    READ_PICO_LISTEN_SINK_OK = 0,  ///< 已复制并接受 / Copied and accepted
    READ_PICO_LISTEN_SINK_BUSY,    ///< 调用方暂不可用 / Caller not ready
    READ_PICO_LISTEN_SINK_BAD,     ///< 内容不合法 / Invalid content
} read_pico_listen_sink_result_t;

/// 章节接收回调。在 HTTP 任务内同步执行：只复制，不绘制、不睡眠。
/// Chapter receive callback. Runs in the HTTP task: copy only, never draw or sleep.
typedef read_pico_listen_sink_result_t (*read_pico_listen_chapter_sink_t)(
    const read_pico_listen_chapter_t* chapter, void* ctx
);

typedef struct {
    read_pico_listen_chapter_sink_t chapter_sink; ///< 必需 / Required
    void* sink_ctx;                              ///< 原样回传 / Passed through
    read_pico_net_mode_t mode;                   ///< M5 只用 STA / M5 uses STA only
    /// 可选：返回本地正文排版页（0 基）与页数，供 GET /state；为空时按 1 页。
    /// Optional: return the local text page (zero-based) and page count for GET /state; 1 page when absent.
    void (*layout_state)(unsigned* page_index, unsigned* page_count, void* ctx);
} read_pico_listen_cfg_t;

/// 跨任务一致的状态快照。/ Consistent status snapshot across tasks.
typedef struct {
    bool started;                  ///< 服务已启动 / Service started
    bool connected;                ///< 有 WebSocket 客户端 / A WebSocket client is attached
    read_pico_net_mode_t mode;     ///< 当前接入模式 / Current mode
    bool wifi_configured;          ///< 存在已保存凭据 / Saved credentials exist
    bool network_ready;            ///< 已取得地址 / Address acquired
    bool mdns_started;             ///< mDNS 已注册 / mDNS registered
    char ssid[33];                 ///< 热点名 / Hotspot name
    char wifi_ssid[33];            ///< 已保存网络名 / Saved network name
    char ip[16];                   ///< 点分地址 / Dotted address
    char url[64];                  ///< 可访问地址 / Reachable base URL
    bool have_chapter;             ///< 已接收过一章 / A chapter has been accepted
    char chapter_id[33];           ///< 当前章节 id / Current chapter id
    unsigned chapter_index;        ///< 章节序号 / Chapter number
    unsigned chapter_total;        ///< 章节总数 / Chapter total
    unsigned chapter_seq;          ///< 章节序号（组件分配）/ Component-assigned sequence
    bool text_ready;               ///< 调用方已排版完成 / The caller finished layout
    unsigned sentence;             ///< 当前句（0 基）/ Current sentence, zero-based
    unsigned sentences;            ///< 本章句子数 / Sentences in the chapter
    bool playing;                  ///< 播放端报告正在播放 / The player reports playing
    /// 客户端设置的字号 px，0 表示尚未设置 / Client-set font size in px, 0 when unset.
    uint8_t font_px;
    /// 客户端设置的行距百分比，0 表示尚未设置 / Client-set line-spacing percent, 0 when unset.
    uint8_t line_spacing;
    /// 已应用的客户端布局消息数 / Applied client `layout` messages.
    uint32_t layout_seq;
    /// 播放倍速，按百分之一计，100 表示 1.0× / Playback rate in hundredths, 100 means 1.0x.
    uint16_t rate_x100;
    int64_t last_rx_ms;            ///< 最近收到上传/WS 消息的开机毫秒数，0 表示没有 / Boot ms of the last upload/WS message, 0 if none
    unsigned chapters;             ///< 成功接收的章节数 / Accepted chapters
    unsigned failures;             ///< 被拒绝的章节数 / Rejected chapters
    int64_t last_ms;               ///< 最近一次 sink 耗时 / Last sink duration
    int64_t last_upload_ms;        ///< 最近成功上传的开机毫秒数 / Boot ms of the last accepted upload
    esp_err_t last_error;          ///< 最近错误 / Last error
} read_pico_listen_status_t;

/// 启动网络与 HTTP/WS。STA 未配置返回 ESP_ERR_NOT_FOUND。
/// Start networking and HTTP/WS. STA returns ESP_ERR_NOT_FOUND when unprovisioned.
esp_err_t read_pico_listen_start(const read_pico_listen_cfg_t* cfg);
/// 先关 HTTP/WS 再断网；可重复调用。/ Stop HTTP/WS then the network; repeatable.
void read_pico_listen_stop(void);

/// 挂到宿主已启动的 HTTP 实例上（与画布共用 80 端口）。只注册 /listen/chapter
/// 与 WS /listen，不起网络、不建新 server；/state 由宿主的统一处理器汇总。
/// Attach to a host's running HTTP instance (shared port 80). Registers only
/// /listen/chapter and WS /listen; it starts no network and no new server, and the
/// host's unified handler owns /state.
esp_err_t read_pico_listen_attach_http(httpd_handle_t server, const read_pico_listen_cfg_t* cfg);
/// 宿主停掉 HTTP 之后解绑：注销路由并释放听书侧状态，不碰网络。
/// Detach after the host stopped HTTP: unregister routes and release listen state,
/// leaving the network alone.
void read_pico_listen_detach_http(void);
/// 作为宿主的 close_fn 委托：维护 WebSocket 连接状态并关闭 socket。
/// Use as the host's close_fn delegate: track the WebSocket client and close the socket.
void read_pico_listen_http_close(httpd_handle_t hd, int sockfd);

/// 驱动受限重连并发现 WebSocket 客户端；页面每秒调用一次。
/// Drive bounded reconnects and discover WebSocket clients; the page calls it once per second.
void read_pico_listen_service_poll(void);
/// 跨任务复制一致状态快照。/ Copy a consistent status snapshot across tasks.
void read_pico_listen_get_status(read_pico_listen_status_t* out);

/// 设备 → 播放端：用户点了第 sentence 句；未连接返回 false。
/// Device to player: the user tapped sentence `sentence`; false when disconnected.
bool read_pico_listen_send_tap(unsigned sentence);
/// 设备 → 播放端：暂停/继续请求，目前只有 `toggle`；未连接返回 false。
/// Device to player: pause/resume request, `toggle` today; false when disconnected.
bool read_pico_listen_send_control(const char* action);
/// 设备 → 播放端：请求切换到 rate_x100 倍速；未连接或越界返回 false。
/// Device to player: ask for rate_x100 playback rate; false when disconnected or out of range.
bool read_pico_listen_send_rate(uint16_t rate_x100);
/// 页面排版完成后通知组件；组件按需发送 `ready`。/ Tell the component layout finished; it sends `ready` when possible.
void read_pico_listen_notify_ready(unsigned chapter_seq, unsigned sentences);
/// 页面排版失败后通知组件；组件按需发送 `error`。/ Tell the component layout failed; it sends `error` when possible.
void read_pico_listen_notify_error(unsigned chapter_seq, const char* code, const char* message);
/// 页面本地调整字号或行距后更新记录；不递增 layout_seq，也不发帧。
/// Record a local page font/spacing change without bumping layout_seq or sending a frame.
void read_pico_listen_note_layout(uint8_t font_px, uint8_t line_spacing);

#ifdef __cplusplus
}
#endif
