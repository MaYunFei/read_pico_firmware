/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：画布传输实现。经 read_pico_net 建立 AP 或 STA，开唯一的 HTTP 服务，
 * 提供 POST /image 与统一 GET /state，并把听书组件的章节与 WebSocket 路由
 * 挂到同一实例。图片正文交给 sink。mDNS 由网络组件注册。
 *
 * English: Canvas transport implementation. Uses read_pico_net for AP or STA, opens
 * the single HTTP server that serves POST /image and the unified GET /state, and
 * hosts the listen component's chapter and WebSocket routes on the same instance.
 * Image bodies go to the sink. mDNS is registered by the networking component.
 *
 * 冻结：不写 NVS 凭据；不访问文件系统或显示；单次正文不超过 2 MiB。
 * Frozen: Never writes credentials; no file system or display access; bodies stay <= 2 MiB.
 */

#include "read_pico_canvas.h"

#include <stdlib.h>
#include <string.h>
#include <strings.h>

#include "cJSON.h"
#include "esp_heap_caps.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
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
    cJSON_AddNumberToObject(json, "failures", failures);
    cJSON_AddNumberToObject(json, "last_ms", last_ms);
    cJSON_AddNumberToObject(json, "last_upload_ms", last_upload_ms);
    cJSON_AddNumberToObject(json, "uptime_ms", (double)(esp_timer_get_time() / 1000));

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
    if (!read_uint_header(req, "X-Canvas-Pages", 1, READ_PICO_CANVAS_MAX_PAGES,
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
    read_pico_canvas_frame_t frame = {
        .data = req_body,
        .len = got,
        .format = format,
        .persist = persist,
        .landscape = orient == FRAME_ORIENT_UNKNOWN ? page_land : orient == FRAME_ORIENT_LANDSCAPE,
        .page_index = page_number - 1,
        .page_count = page_count,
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
    // /image、/state 与听书挂载的 /listen/chapter、WS /listen 共用一个 server。
    // /image, /state and the listen routes /listen/chapter and WS /listen share one server.
    http.max_uri_handlers = 8;
    http.recv_wait_timeout = 5;
    http.lru_purge_enable = true;
    http.close_fn = read_pico_listen_http_close;
    err = httpd_start(&s_http, &http);
    if (err != ESP_OK) goto fail;
    const httpd_uri_t routes[] = {
        { .uri = "/image", .method = HTTP_POST, .handler = image_handler },
        { .uri = "/state", .method = HTTP_GET, .handler = state_handler },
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
