/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：画布传输实现。经 read_pico_net 建立 AP 或 STA，开唯一的 HTTP 服务，
 * 提供 POST /image、统一 GET /state 与字体入库 / 删除的 PUT / DELETE /fonts，并把听书组件的章节与
 * WebSocket 路由挂到同一实例。图片正文交给 sink；字体文件读写全部在
 * read_pico_font_store 里，这里只转交请求。mDNS 由网络组件注册。
 *
 * English: Canvas transport implementation. Uses read_pico_net for AP or STA, opens
 * the single HTTP server that serves POST /image, the unified GET /state and the font
 * intake / delete routes PUT / DELETE /fonts, and hosts the listen component's chapter and WebSocket
 * routes on the same instance. Image bodies go to the sink; every font file operation
 * belongs to read_pico_font_store and this file only forwards the request. mDNS is
 * registered by the networking component.
 *
 * 冻结：不写 NVS 凭据；不访问显示；图片正文不超过 2 MiB。组件自己不碰文件系统——
 * 卡上空间与字体写入都经 read_pico_font_store，且只在 /fonts 与 /state 上暴露。
 * Frozen: Never writes credentials; no display access; image bodies stay <= 2 MiB. The
 * component itself touches no file system: card space and font writes go through
 * read_pico_font_store and appear only on /fonts and /state.
 */

#include "read_pico_canvas.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>

#include "cJSON.h"
#include "esp_heap_caps.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "read_pico_clock.h"
#include "read_pico_font_store.h"
#include "read_pico_listen.h"

static const char* TAG = "canvas";

#define CANVAS_HTTP_STACK 16384

typedef struct {
    bool started;
    unsigned frames;
    unsigned failures;
    int64_t last_ms;
    int64_t last_upload_ms;
    esp_err_t last_error;
} canvas_state_t;

static canvas_state_t s_state;
static portMUX_TYPE s_lock = portMUX_INITIALIZER_UNLOCKED;
static read_pico_canvas_cfg_t s_cfg;
static httpd_handle_t s_http;
static bool s_net_started;

/* ---- 状态 / State ---- */

// 帧朝向标记；任意尺寸的 PNG 返回 UNKNOWN，由调用方回落到当前页面朝向。
// Frame orientation tags; an arbitrary-size PNG returns UNKNOWN and the caller falls back to the page orientation.
typedef enum {
    FRAME_ORIENT_UNKNOWN = -1,
    FRAME_ORIENT_PORTRAIT = 0,
    FRAME_ORIENT_LANDSCAPE = 1,
} frame_orient_t;

static frame_orient_t frame_orientation(
    const uint8_t* body, size_t len, read_pico_canvas_format_t format
) {
    if (format == READ_PICO_CANVAS_FORMAT_1BPP) {
        if (len == READ_PICO_CANVAS_LANDSCAPE_BITMAP_BYTES) return FRAME_ORIENT_LANDSCAPE;
        if (len == READ_PICO_CANVAS_BITMAP_BYTES) return FRAME_ORIENT_PORTRAIT;
        return FRAME_ORIENT_UNKNOWN;
    }
    // PNG 的 IHDR 在前 24 字节内；尺寸就是画布尺寸时才算定朝向。
    // The PNG IHDR sits in the first 24 bytes; only a canvas-sized image pins the orientation.
    if (!body || len < 24 || memcmp(body + 12, "IHDR", 4) != 0) return FRAME_ORIENT_UNKNOWN;
    const uint32_t width = ((uint32_t)body[16] << 24) | ((uint32_t)body[17] << 16) |
                           ((uint32_t)body[18] << 8) | body[19];
    const uint32_t height = ((uint32_t)body[20] << 24) | ((uint32_t)body[21] << 16) |
                            ((uint32_t)body[22] << 8) | body[23];
    if (width == READ_PICO_CANVAS_LANDSCAPE_WIDTH && height == READ_PICO_CANVAS_LANDSCAPE_HEIGHT)
        return FRAME_ORIENT_LANDSCAPE;
    if (width == READ_PICO_CANVAS_WIDTH && height == READ_PICO_CANVAS_HEIGHT)
        return FRAME_ORIENT_PORTRAIT;
    return FRAME_ORIENT_UNKNOWN;
}

// 页面报告的当前朝向与是否固定档。/ The page's current orientation and whether a manual gear pins it.
static bool page_landscape(bool* fixed) {
    if (fixed) *fixed = false;
    if (!s_cfg.orientation) return false;
    bool pinned = false;
    const char* name = s_cfg.orientation(&pinned, s_cfg.sink_ctx);
    if (fixed) *fixed = pinned;
    return name && strcmp(name, "landscape") == 0;
}

static void set_error(esp_err_t err) {
    portENTER_CRITICAL(&s_lock);
    s_state.last_error = err;
    portEXIT_CRITICAL(&s_lock);
}

void read_pico_canvas_get_status(read_pico_canvas_status_t* out) {
    if (!out) return;
    read_pico_net_status_t net;
    read_pico_net_get_status(&net);

    // 页状态来自页面回调；越界值收敛到安全范围。
    // Page state comes from the page callback and is clamped to a safe range.
    unsigned page_index = 0;
    unsigned page_count = 1;
    if (s_cfg.page_state) {
        s_cfg.page_state(&page_index, &page_count, s_cfg.sink_ctx);
    }
    if (page_count < 1) page_count = 1;
    if (page_count > READ_PICO_CANVAS_MAX_PAGES) page_count = READ_PICO_CANVAS_MAX_PAGES;
    if (page_index >= page_count) page_index = 0;

    portENTER_CRITICAL(&s_lock);
    memset(out, 0, sizeof(*out));
    out->started = s_state.started;
    out->frames = s_state.frames;
    out->failures = s_state.failures;
    out->page_count = page_count;
    out->page_index = page_index;
    out->last_ms = s_state.last_ms;
    out->last_upload_ms = s_state.last_upload_ms;
    out->last_error = s_state.last_error;
    portEXIT_CRITICAL(&s_lock);
    out->mode = net.mode;
    out->wifi_configured = net.wifi_configured;
    out->network_ready = net.network_ready;
    out->mdns_started = net.mdns_started;
    out->net_failed = net.sta_failed;
    memcpy(out->ssid, net.ssid, sizeof(out->ssid));
    memcpy(out->wifi_ssid, net.wifi_ssid, sizeof(out->wifi_ssid));
    memcpy(out->ip, net.ip, sizeof(out->ip));
    memcpy(out->url, net.url, sizeof(out->url));
}

/* ---- HTTP ---- */

static const char* reason_text(httpd_req_t* req, const char* status) {
    httpd_resp_set_status(req, status);
    httpd_resp_set_type(req, "text/plain; charset=utf-8");
    httpd_resp_set_hdr(req, "X-Canvas-Protocol", "1");
    return status;
}

static esp_err_t send_error(httpd_req_t* req, const char* status) {
    reason_text(req, status);
    return httpd_resp_sendstr(req, status);
}

// 读无符号整数头；缺省时 present=false，越界或格式错误返回 false。
// Read an unsigned integer header; absence sets present=false, while bad values return false.
static bool read_uint_header(
    httpd_req_t* req,
    const char* name,
    unsigned min,
    unsigned max,
    unsigned* value,
    bool* present
) {
    *present = false;
    if (httpd_req_get_hdr_value_len(req, name) == 0) return true;
    char buf[12] = {0};
    if (httpd_req_get_hdr_value_str(req, name, buf, sizeof(buf)) != ESP_OK) return false;
    char* end = NULL;
    unsigned long parsed = strtoul(buf, &end, 10);
    if (!end || *end || parsed < min || parsed > max) return false;
    *value = (unsigned)parsed;
    *present = true;
    return true;
}

// 设备端时钟头：`x,y,w,h,time_px,date_px,date_gap,utc[,font]`。
// 缺省（无此头）时 present 为 false；格式或范围不对返回 false，调用方回 422。
// Device-clock header: `x,y,w,h,time_px,date_px,date_gap,utc[,font]`.
// Absence sets present=false; a bad shape or range returns false and the caller answers 422.
static bool read_clock_header(
    httpd_req_t* req,
    read_pico_canvas_clock_t* out,
    bool* present
) {
    *present = false;
    size_t len = httpd_req_get_hdr_value_len(req, "X-Canvas-Clock");
    if (len == 0) return true;
    if (len >= 128) return false;
    char buf[128] = {0};
    if (httpd_req_get_hdr_value_str(req, "X-Canvas-Clock", buf, sizeof(buf)) != ESP_OK) return false;

    // 前 8 段是数字；第 9 段可有可无，有就是字体名。
    // The first eight fields are numbers; a ninth, when present, is the font name.
    long values[8];
    const char* cursor = buf;
    char* end = NULL;
    for (int i = 0; i < 8; i++) {
        values[i] = strtol(cursor, &end, 10);
        if (end == cursor) return false;
        if (i < 7) {
            if (*end != ',') return false;
            cursor = end + 1;
        } else if (*end != '\0' && *end != ',') {
            return false;
        }
    }
    const char* font = *end == ',' ? end + 1 : "";
    if (strlen(font) >= READ_PICO_CANVAS_FONT_MAX) return false;

    if (values[0] < 0 || values[1] < 0 || values[2] <= 0 || values[3] <= 0) return false;
    if (values[0] + values[2] > READ_PICO_CANVAS_LANDSCAPE_WIDTH) return false;
    if (values[1] + values[3] > READ_PICO_CANVAS_LANDSCAPE_HEIGHT) return false;
    if (values[4] < 8 || values[4] > 255) return false;
    // date_px 0 表示只画时间，1–7 非法。
    // date_px 0 means time only; 1–7 is invalid.
    if (values[5] < 0 || (values[5] > 0 && values[5] < 8) || values[5] > 255) return false;
    if (values[6] < 0 || values[6] > 255) return false;
    if (values[7] < 0) return false;

    memset(out, 0, sizeof(*out));
    out->x = (int)values[0];
    out->y = (int)values[1];
    out->width = (int)values[2];
    out->height = (int)values[3];
    out->time_px = (int)values[4];
    out->date_px = (int)values[5];
    out->date_gap = (int)values[6];
    out->utc = (uint32_t)values[7];
    if (*font != '\0') snprintf(out->font, sizeof(out->font), "%s", font);
    *present = true;
    return true;
}

static esp_err_t state_handler(httpd_req_t* req) {
    read_pico_canvas_status_t status;
    read_pico_canvas_get_status(&status);

    // 页面决定当前活跃子模式；听书模式改用听书的计数与排版页。
    // The page picks the active sub-mode; listen mode reports listen counters and layout pages.
    const char* label = s_cfg.state_page ? s_cfg.state_page(s_cfg.sink_ctx) : NULL;
    bool listen_page = label && strcmp(label, "listen") == 0;

    unsigned page_count = status.page_count;
    unsigned page_index = status.page_index;
    unsigned frames = status.frames;
    unsigned failures = status.failures;
    double last_ms = (double)status.last_ms;
    double last_upload_ms = (double)status.last_upload_ms;

    read_pico_listen_status_t listen;
    read_pico_listen_get_status(&listen);
    read_pico_clock_status_t clock_status;
    read_pico_clock_get_status(&clock_status);

    if (listen_page) {
        // 听书页数不受画布页上限约束。/ Listen pages are not capped by the canvas page limit.
        if (s_cfg.page_state) s_cfg.page_state(&page_index, &page_count, s_cfg.sink_ctx);
        if (page_count < 1) page_count = 1;
        if (page_index >= page_count) page_index = 0;
        frames = listen.chapters;
        failures = listen.failures;
        last_ms = (double)listen.last_ms;
        last_upload_ms = (double)listen.last_upload_ms;
    }

    cJSON* json = cJSON_CreateObject();
    if (!json) return ESP_ERR_NO_MEM;
    cJSON_AddNumberToObject(json, "protocol", 1);
    cJSON_AddStringToObject(json, "page", listen_page ? "listen" : "canvas");
    cJSON_AddStringToObject(json, "mode", status.mode == READ_PICO_NET_MODE_AP ? "ap" : "sta");
    cJSON_AddBoolToObject(json, "ready", status.network_ready);
    cJSON_AddBoolToObject(json, "mdns", status.mdns_started);
    cJSON_AddStringToObject(json, "ssid", status.mode == READ_PICO_NET_MODE_AP ? status.ssid : status.wifi_ssid);
    cJSON_AddStringToObject(json, "ip", status.ip);
    cJSON_AddStringToObject(json, "url", status.url);
    // width/height 随当前朝报，配套端直接拿它当帧尺寸。
    // width/height follow the current orientation so the companion can use them as the frame size.
    const bool landscape = page_landscape(NULL);
    cJSON_AddStringToObject(json, "orientation", landscape ? "landscape" : "portrait");
    cJSON_AddNumberToObject(json, "width", landscape ? READ_PICO_CANVAS_LANDSCAPE_WIDTH : READ_PICO_CANVAS_WIDTH);
    cJSON_AddNumberToObject(json, "height", landscape ? READ_PICO_CANVAS_LANDSCAPE_HEIGHT : READ_PICO_CANVAS_HEIGHT);
    cJSON_AddNumberToObject(json, "page_count", page_count);
    cJSON_AddNumberToObject(json, "page_index", page_index);
    cJSON_AddNumberToObject(json, "frames", frames);
    // 时钟快照计数：组件未挂/未启动时报告 0。/ Clock snapshot count: reports 0 while unattached or not started.
    cJSON_AddNumberToObject(json, "clock_frames", clock_status.started ? clock_status.frames : 0u);
    cJSON_AddNumberToObject(json, "failures", failures);
    cJSON_AddNumberToObject(json, "last_ms", last_ms);
    cJSON_AddNumberToObject(json, "last_upload_ms", last_upload_ms);
    cJSON_AddNumberToObject(json, "uptime_ms", (double)(esp_timer_get_time() / 1000));
    // 电源：配套端据此决定推送节奏，也让「插着还是电池」在浏览器里可查。
    // Power: the companion paces its pushes by this, and it makes "mains or battery" checkable.
    if (s_cfg.power_state != NULL) {
        const char* charge = "unknown";
        bool on_usb = false;
        s_cfg.power_state(&charge, &on_usb, s_cfg.sink_ctx);
        cJSON_AddStringToObject(json, "charge_state", charge != NULL ? charge : "unknown");
        cJSON_AddBoolToObject(json, "on_usb", on_usb);
    }
    // 设备端时钟实际用的字体：发送端用它发现「卡上没有这个 TTF」，避免两侧字形悄悄不一致。
    // The font the device clock actually uses; the sender compares it to catch a missing TTF
    // before the two sides drift apart.
    if (s_cfg.clock_font != NULL) {
        const char* clock_font = "";
        bool clock_font_ok = false;
        s_cfg.clock_font(&clock_font, &clock_font_ok, s_cfg.sink_ctx);
        cJSON_AddStringToObject(json, "clock_font", clock_font != NULL ? clock_font : "");
        cJSON_AddBoolToObject(json, "clock_font_ok", clock_font_ok);
    }
    // 卡上空间：配套端上传字体前先看这两个数，无卡时为 0。
    // Card space: the companion reads these before a font upload; both are 0 without a card.
    uint64_t sd_total = 0, sd_free = 0;
    (void)read_pico_font_store_space(&sd_total, &sd_free);
    cJSON_AddNumberToObject(json, "sd_free", (double)sd_free);
    cJSON_AddNumberToObject(json, "sd_total", (double)sd_total);

    // 无论当前显示图片还是正文，listen 对象都完整输出，播放端随时可读。
    // The listen object is always complete so the player can read it while an image is shown.
    cJSON* listen_json = cJSON_AddObjectToObject(json, "listen");
    if (listen_json) {
        cJSON_AddBoolToObject(listen_json, "connected", listen.connected);
        cJSON_AddStringToObject(listen_json, "chapter_id", listen.chapter_id);
        cJSON_AddNumberToObject(listen_json, "chapter_index", listen.chapter_index);
        cJSON_AddNumberToObject(listen_json, "chapter_total", listen.chapter_total);
        cJSON_AddNumberToObject(listen_json, "chapter_seq", listen.chapter_seq);
        cJSON_AddBoolToObject(listen_json, "text_ready", listen.text_ready);
        cJSON_AddNumberToObject(listen_json, "sentence", listen.sentence);
        cJSON_AddNumberToObject(listen_json, "sentences", listen.sentences);
        cJSON_AddBoolToObject(listen_json, "playing", listen.playing);
    }

    char* body = cJSON_PrintUnformatted(json);
    cJSON_Delete(json);
    if (!body) return ESP_ERR_NO_MEM;
    httpd_resp_set_type(req, "application/json");
    httpd_resp_set_hdr(req, "X-Canvas-Protocol", "1");
    httpd_resp_set_hdr(req, "X-Listen-Protocol", "1");
    httpd_resp_set_hdr(req, "Cache-Control", "no-store");
    esp_err_t err = httpd_resp_sendstr(req, body);
    cJSON_free(body);
    return err;
}

// 把物理 framebuffer（4bpp）压成 1bpp：MSB 先、1 = 白、每行末尾补零，与 POST /image 的 1bpp 同构。
// Packs the physical framebuffer (4bpp) into 1bpp: MSB first, 1 = white, rows zero-padded, the same
// layout POST /image takes.
static esp_err_t screen_handler(httpd_req_t* req) {
    if (!s_cfg.screen) return send_error(req, "404 Not Found");
    int w = 0;
    int h = 0;
    const uint8_t* fb = s_cfg.screen(&w, &h, s_cfg.sink_ctx);
    if (!fb || w <= 0 || h <= 0) return send_error(req, "503 Service Unavailable");
    // bpp：缺省 1（与旧行为逐字节相同），或 4（面板原生 16 级灰）。其它值一律 422。
    // bpp: 1 by default (byte-for-byte the old behaviour) or 4 (the panel's native 16 levels);
    // anything else answers 422.
    int bpp = 1;
    char query[64];
    if (httpd_req_get_url_query_str(req, query, sizeof(query)) == ESP_OK && query[0] != '\0') {
        char value[8];
        esp_err_t got = httpd_query_key_value(query, "bpp", value, sizeof(value));
        if (got == ESP_ERR_NOT_FOUND) {
            // 没有 bpp 这个键：当作缺省 1。/ No `bpp` key: the default 1.
        } else if (got != ESP_OK) {
            return send_error(req, "422 Unprocessable Content");
        } else if (strcmp(value, "1") == 0) {
            bpp = 1;
        } else if (strcmp(value, "4") == 0) {
            bpp = 4;
        } else {
            return send_error(req, "422 Unprocessable Content");
        }
    }

    size_t bytes = 0;
    uint8_t* out = NULL;
    if (bpp == 4) {
        // framebuffer 本来就是 4bpp、偶数 x 在低半字节，直拷即可，不重排。
        // The framebuffer is already 4bpp with even x in the low nibble, so it is copied as it is.
        bytes = (size_t)w * (size_t)h / 2;
        out = heap_caps_malloc(bytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
        if (!out) return send_error(req, "503 Service Unavailable");
        memcpy(out, fb, bytes);
    } else {
        const size_t stride = ((size_t)w + 7) / 8;
        bytes = stride * (size_t)h;
        out = heap_caps_malloc(bytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
        if (!out) return send_error(req, "503 Service Unavailable");

        for (int y = 0; y < h; ++y) {
            uint8_t* row = out + (size_t)y * stride;
            memset(row, 0, stride);
            const uint8_t* src = fb + (size_t)y * (size_t)w / 2;
            for (int x = 0; x < w; ++x) {
                const uint8_t packed = src[x / 2];
                const uint8_t nibble = (x & 1) ? (uint8_t)(packed >> 4) : (uint8_t)(packed & 0x0F);
                if (nibble >= 8) row[x / 8] |= (uint8_t)(0x80u >> (x & 7));
            }
        }
    }

    // httpd_resp_set_hdr() 只存指针不复制，两个头必须各用一块缓冲，否则后写的值会覆盖前一个。
    // httpd_resp_set_hdr() keeps the pointer instead of copying, so each header needs its own
    // buffer; otherwise the later value overwrites the earlier one.
    char width_value[16];
    char height_value[16];
    snprintf(width_value, sizeof(width_value), "%d", w);
    httpd_resp_set_hdr(req, "X-Screen-Width", width_value);
    snprintf(height_value, sizeof(height_value), "%d", h);
    httpd_resp_set_hdr(req, "X-Screen-Height", height_value);
    bool fixed = false;
    const char* orient = s_cfg.orientation ? s_cfg.orientation(&fixed, s_cfg.sink_ctx) : NULL;
    httpd_resp_set_hdr(req, "X-Screen-Orientation", orient ? orient : "portrait");
    httpd_resp_set_hdr(req, "Cache-Control", "no-store");
    // X-Screen-Bpp 与宽高同理要自己的栈缓冲：httpd_resp_set_hdr() 只存指针不复制。
    // X-Screen-Bpp needs its own stack buffer like width and height: httpd_resp_set_hdr() keeps
    // the pointer instead of copying.
    char bpp_value[4];
    snprintf(bpp_value, sizeof(bpp_value), "%d", bpp);
    httpd_resp_set_hdr(req, "X-Screen-Bpp", bpp_value);
    httpd_resp_set_type(req, bpp == 4 ? "image/x-readpico-4bpp" : "image/x-readpico-1bpp");

    // 2 KiB 一块，每块让出一次：16 KiB 一块会瞬间填满 socket 发送缓冲，5 s 内抽不干就 EAGAIN。
    // 2 KiB chunks, yielding between them: a 16 KiB chunk fills the socket send buffer at once and
    // hits EAGAIN if it cannot be drained within the wait timeout.
    esp_err_t err = ESP_OK;
    for (size_t sent = 0; sent < bytes && err == ESP_OK;) {
        const size_t chunk = (bytes - sent) > 2048 ? 2048 : (bytes - sent);
        err = httpd_resp_send_chunk(req, (const char*)out + sent, (ssize_t)chunk);
        sent += chunk;
        if (err == ESP_OK && sent < bytes) vTaskDelay(1);
    }
    if (err == ESP_OK) err = httpd_resp_send_chunk(req, NULL, 0);
    free(out);
    return err;
}

// 远程切朝向：只校验正文并登记目标档，应用留给画布页下一轮 tick，所以 200 仅表示受理。
// Remote gear: validate the body and record the target only; the page's next tick applies it,
// so a 200 means accepted and nothing more.
static esp_err_t orientation_handler(httpd_req_t* req) {
    if (!s_cfg.set_orientation) return send_error(req, "404 Not Found");
    if (req->content_len == 0 || req->content_len >= 16) {
        return send_error(req, "422 Unprocessable Content");
    }

    char body[16] = {0};
    size_t got = 0;
    while (got < req->content_len) {
        int n = httpd_req_recv(req, body + got, req->content_len - got);
        if (n == HTTPD_SOCK_ERR_TIMEOUT) continue;
        if (n <= 0) return send_error(req, "408 Request Timeout");
        got += (size_t)n;
    }
    body[got] = '\0';

    // 去首尾空白：`echo landscape | curl --data-binary @-` 会带上那个换行。
    // Trim both ends: `echo landscape | curl --data-binary @-` carries the trailing newline.
    char* start = body;
    while (*start == ' ' || *start == '\t' || *start == '\r' || *start == '\n') ++start;
    size_t end = strlen(start);
    while (end > 0 && (start[end - 1] == ' ' || start[end - 1] == '\t' ||
                       start[end - 1] == '\r' || start[end - 1] == '\n')) {
        start[--end] = '\0';
    }

    const char* gear = NULL;
    if (strcasecmp(start, "portrait") == 0) {
        gear = "portrait";
    } else if (strcasecmp(start, "landscape") == 0) {
        gear = "landscape";
    } else if (strcasecmp(start, "auto") == 0) {
        gear = "auto";
    }
    if (gear == NULL) return send_error(req, "422 Unprocessable Content");

    s_cfg.set_orientation(gear, s_cfg.sink_ctx);
    char reply[32];
    snprintf(reply, sizeof(reply), "ok %s\n", gear);
    reason_text(req, "200 OK");
    return httpd_resp_sendstr(req, reply);
}

// 字体入库：路由与校验都在 read_pico_font_store，这里只转交请求，落盘后通知页面。
// Font intake: the route and its checks live in read_pico_font_store; this only forwards
// the request and tells the page once a font has landed.
static esp_err_t font_handler(httpd_req_t* req) {
    const esp_err_t err = read_pico_font_store_put(req);
    if (err != ESP_OK || s_cfg.on_font_stored == NULL) return err;
    char name[READ_PICO_FONT_STORE_NAME_MAX + 1];
    if (read_pico_font_store_request_name(req, name)) s_cfg.on_font_stored(name);
    return err;
}

// 字体删除：只转交；删除不是入库，所以不调 on_font_stored。
// Font delete: forward only; a delete is not an intake, so on_font_stored stays untouched.
static esp_err_t font_delete_handler(httpd_req_t* req) {
    return read_pico_font_store_delete(req);
}

static esp_err_t image_handler(httpd_req_t* req) {
    if (!s_cfg.sink) return send_error(req, "503 Service Unavailable");

    char type[48] = {0};
    size_t tlen = httpd_req_get_hdr_value_len(req, "Content-Type");
    if (tlen == 0 || tlen >= sizeof(type) ||
        httpd_req_get_hdr_value_str(req, "Content-Type", type, sizeof(type)) != ESP_OK) {
        return send_error(req, "415 Unsupported Media Type");
    }
    read_pico_canvas_format_t format;
    if (strncasecmp(type, "image/png", 9) == 0) {
        format = READ_PICO_CANVAS_FORMAT_PNG;
    } else if (strncasecmp(type, "image/x-readpico-1bpp", 21) == 0) {
        format = READ_PICO_CANVAS_FORMAT_1BPP;
    } else {
        // JPEG 留到后续里程碑；这里明确拒绝而不是猜格式。
        // JPEG is a later milestone; refuse explicitly instead of guessing.
        return send_error(req, "415 Unsupported Media Type");
    }

    char len_buf[16] = {0};
    size_t hlen = httpd_req_get_hdr_value_len(req, "Content-Length");
    if (hlen == 0 || hlen >= sizeof(len_buf) ||
        httpd_req_get_hdr_value_str(req, "Content-Length", len_buf, sizeof(len_buf)) != ESP_OK) {
        return send_error(req, "411 Length Required");
    }
    char* end = NULL;
    unsigned long long declared = strtoull(len_buf, &end, 10);
    if (!end || *end || declared == 0) return send_error(req, "400 Bad Request");
    if (declared > READ_PICO_CANVAS_MAX_BYTES) return send_error(req, "413 Content Too Large");
    if (req->content_len != (size_t)declared) return send_error(req, "400 Bad Request");
    if (format == READ_PICO_CANVAS_FORMAT_1BPP && declared != READ_PICO_CANVAS_BITMAP_BYTES &&
        declared != READ_PICO_CANVAS_LANDSCAPE_BITMAP_BYTES) {
        return send_error(req, "422 Unprocessable Content");
    }

    bool persist = false;
    char persist_buf[4] = {0};
    if (httpd_req_get_hdr_value_str(req, "X-Canvas-Persist", persist_buf, sizeof(persist_buf)) == ESP_OK) {
        persist = strcmp(persist_buf, "1") == 0;
    }

    // 多页头都是可选的；缺省就是单页，旧客户端完全不受影响。
    // Multi-page headers are optional; without them the frame is a single page, so old clients are unaffected.
    unsigned page_count = 1;
    unsigned page_number = 1;
    bool has_pages = false;
    bool has_page = false;
    unsigned slideshow_s = 0;
    bool has_slideshow = false;
    if (!read_uint_header(req, "X-Canvas-Slideshow", 1, 86400, &slideshow_s, &has_slideshow) ||
        !read_uint_header(req, "X-Canvas-Pages", 1, READ_PICO_CANVAS_MAX_PAGES,
                          &page_count, &has_pages) ||
        !read_uint_header(req, "X-Canvas-Page", 1, READ_PICO_CANVAS_MAX_PAGES,
                          &page_number, &has_page)) {
        return send_error(req, "422 Unprocessable Content");
    }
    if ((has_page && !has_pages) || (page_count > 1 && !has_page) || page_number > page_count) {
        return send_error(req, "422 Unprocessable Content");
    }

    uint8_t* req_body = heap_caps_malloc((size_t)declared, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!req_body) return send_error(req, "503 Service Unavailable");

    size_t got = 0;
    while (got < (size_t)declared) {
        int n = httpd_req_recv(req, (char*)req_body + got, (size_t)declared - got);
        if (n == HTTPD_SOCK_ERR_TIMEOUT) continue;
        if (n <= 0) {
            free(req_body);
            return send_error(req, "408 Request Timeout");
        }
        got += (size_t)n;
    }

    int64_t started = esp_timer_get_time();
    // 帧尺寸决定呈现朝向；手动档固定朝向时，另一朝向的帧直接 400，不进 sink。
    // The frame size decides the orientation; while a manual gear pins it, a frame of the
    // other orientation is refused with 400 and never reaches the sink.
    const frame_orient_t orient = frame_orientation(req_body, got, format);
    bool fixed = false;
    const bool page_land = page_landscape(&fixed);
    if (fixed && orient != FRAME_ORIENT_UNKNOWN &&
        (orient == FRAME_ORIENT_LANDSCAPE) != page_land) {
        free(req_body);
        portENTER_CRITICAL(&s_lock);
        ++s_state.failures;
        s_state.last_error = ESP_ERR_INVALID_ARG;
        portEXIT_CRITICAL(&s_lock);
        return send_error(req, "400 Bad Request");
    }
    // 设备端时钟头可选；格式不对直接 422，不进 sink。
    // The device-clock header is optional; a malformed one answers 422 and never reaches the sink.
    read_pico_canvas_clock_t clock;
    bool has_clock = false;
    if (!read_clock_header(req, &clock, &has_clock)) {
        free(req_body);
        return send_error(req, "422 Unprocessable Content");
    }
    read_pico_canvas_frame_t frame = {
        .data = req_body,
        .len = got,
        .format = format,
        .persist = persist,
        .landscape = orient == FRAME_ORIENT_UNKNOWN ? page_land : orient == FRAME_ORIENT_LANDSCAPE,
        .page_index = page_number - 1,
        .page_count = page_count,
        .slideshow_s = slideshow_s,
        .clock = has_clock ? &clock : NULL,
    };
    read_pico_canvas_sink_result_t result = s_cfg.sink(&frame, s_cfg.sink_ctx);
    free(req_body);
    int64_t elapsed = (esp_timer_get_time() - started + 500) / 1000;

    portENTER_CRITICAL(&s_lock);
    if (result == READ_PICO_CANVAS_SINK_OK) {
        ++s_state.frames;
        s_state.last_ms = elapsed;
        s_state.last_upload_ms = esp_timer_get_time() / 1000;
        s_state.last_error = ESP_OK;
    } else {
        ++s_state.failures;
        s_state.last_error = result == READ_PICO_CANVAS_SINK_BUSY ? ESP_ERR_INVALID_STATE : ESP_ERR_INVALID_ARG;
    }
    portEXIT_CRITICAL(&s_lock);

    if (result == READ_PICO_CANVAS_SINK_BUSY) return send_error(req, "503 Service Unavailable");
    if (result != READ_PICO_CANVAS_SINK_OK) return send_error(req, "422 Unprocessable Content");

    char body[48];
    snprintf(body, sizeof(body), "ok %dx%d %lldms\n",
             frame.landscape ? READ_PICO_CANVAS_LANDSCAPE_WIDTH : READ_PICO_CANVAS_WIDTH,
             frame.landscape ? READ_PICO_CANVAS_LANDSCAPE_HEIGHT : READ_PICO_CANVAS_HEIGHT,
             (long long)elapsed);
    reason_text(req, "200 OK");
    if (page_count > 1) {
        char pages_buf[12] = {0};
        char page_buf[12] = {0};
        snprintf(pages_buf, sizeof(pages_buf), "%u", page_count);
        snprintf(page_buf, sizeof(page_buf), "%u", page_number);
        httpd_resp_set_hdr(req, "X-Canvas-Pages", pages_buf);
        httpd_resp_set_hdr(req, "X-Canvas-Page", page_buf);
    }
    return httpd_resp_sendstr(req, body);
}

/* ---- 生命周期 / Lifecycle ---- */

void read_pico_canvas_stop(void) {
    if (s_http) {
        httpd_stop(s_http);
        s_http = NULL;
    }
    // HTTP 已停，挂在上面的听书路由可以安全解绑。/ HTTP is down, so attached listen routes can detach safely.
    read_pico_listen_detach_http();
    if (s_net_started) {
        read_pico_net_stop();
        s_net_started = false;
    }
    portENTER_CRITICAL(&s_lock);
    memset(&s_state, 0, sizeof(s_state));
    portEXIT_CRITICAL(&s_lock);
    memset(&s_cfg, 0, sizeof(s_cfg));
}

httpd_handle_t read_pico_canvas_http(void) {
    return s_http;
}

esp_err_t read_pico_canvas_start(const read_pico_canvas_cfg_t* cfg) {
    if (!cfg || !cfg->sink) return ESP_ERR_INVALID_ARG;
    if (s_http || s_net_started) return ESP_ERR_INVALID_STATE;

    s_cfg = *cfg;
    portENTER_CRITICAL(&s_lock);
    memset(&s_state, 0, sizeof(s_state));
    portEXIT_CRITICAL(&s_lock);

    read_pico_net_cfg_t net = {.mode = cfg->mode};
    esp_err_t err = read_pico_net_start(&net);
    if (err != ESP_OK) {
        set_error(err);
        ESP_LOGW(TAG, "network start failed: %s", esp_err_to_name(err));
        return err;
    }
    s_net_started = true;

    httpd_config_t http = HTTPD_DEFAULT_CONFIG();
    http.stack_size = CANVAS_HTTP_STACK;
    http.server_port = READ_PICO_CANVAS_PORT;
    // /image、/state、字体入库与听书挂载的 /listen/chapter、WS /listen 共用一个 server。
    // /image, /state, font intake and the listen routes /listen/chapter and WS /listen share one server.
    http.max_uri_handlers = 10;
    http.recv_wait_timeout = 5;
    // 整屏 1bpp 回传 103,968 B，慢链路上要给发送留足抽干缓冲的时间。
    // A full 1bpp screen is 103,968 B; a slow link needs room to drain the send buffer.
    http.send_wait_timeout = 20;
    http.lru_purge_enable = true;
    http.close_fn = read_pico_listen_http_close;
    err = httpd_start(&s_http, &http);
    if (err != ESP_OK) goto fail;
    const httpd_uri_t routes[] = {
        { .uri = "/image", .method = HTTP_POST, .handler = image_handler },
        { .uri = "/state", .method = HTTP_GET, .handler = state_handler },
        { .uri = "/screen", .method = HTTP_GET, .handler = screen_handler },
        { .uri = "/orientation", .method = HTTP_PUT, .handler = orientation_handler },
        { .uri = "/fonts", .method = HTTP_PUT, .handler = font_handler },
        { .uri = "/fonts", .method = HTTP_DELETE, .handler = font_delete_handler },
    };
    for (size_t i = 0; i < sizeof(routes) / sizeof(*routes); ++i) {
        err = httpd_register_uri_handler(s_http, &routes[i]);
        if (err != ESP_OK) goto fail;
    }

    portENTER_CRITICAL(&s_lock);
    s_state.started = true;
    portEXIT_CRITICAL(&s_lock);
    ESP_LOGI(TAG, "started mode=%s", cfg->mode == READ_PICO_NET_MODE_AP ? "ap" : "sta");
    return ESP_OK;

fail:
    read_pico_canvas_stop();
    set_error(err);
    return err;
}

void read_pico_canvas_service_poll(void) {
    read_pico_net_service_poll();
}
