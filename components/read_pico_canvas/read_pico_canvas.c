/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：画布传输实现。复用 read_pico_transfer 的单 blob 凭据读写（私有包含，
 * 不改动该组件），以 STA 接入已保存网络，提供 POST /image 并把正文交给 sink。
 *
 * English: Canvas transport implementation. Reuses read_pico_transfer's single-blob
 * credential I/O through a private include (that component is untouched), joins the
 * saved network in STA mode and serves POST /image into the caller's sink.
 *
 * 冻结：不写 NVS 凭据；不访问文件系统或显示；单次正文不超过 2 MiB。
 * Frozen: Never writes credentials; no file system or display access; bodies stay <= 2 MiB.
 */

#include "read_pico_canvas.h"

#include <stdlib.h>
#include <string.h>
#include <strings.h>

#include "esp_event.h"
#include "esp_heap_caps.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

// 凭据结构与读写函数来自传书组件；只读复用，M2 抽公共网络组件后替换。
// Credential struct and I/O come from the transfer component; read-only reuse until M2 extracts shared networking.
#include "transfer_credentials_store.h"

static const char* TAG = "canvas";

#define CANVAS_RETRY_MS 3000
#define CANVAS_MAX_ATTEMPTS 10
#define CANVAS_HTTP_STACK 16384

typedef struct {
    bool started;
    bool configured;
    bool ready;
    char ssid[33];
    char ip[16];
    unsigned frames;
    unsigned failures;
    int64_t last_ms;
    esp_err_t last_error;
    int64_t retry_at_ms;
    unsigned attempts;
} canvas_state_t;

static canvas_state_t s_state;
static portMUX_TYPE s_lock = portMUX_INITIALIZER_UNLOCKED;
static read_pico_canvas_cfg_t s_cfg;
static esp_netif_t* s_netif;
static httpd_handle_t s_http;
static bool s_wifi;
static bool s_loop_owned;
static esp_event_handler_instance_t s_wifi_events;
static esp_event_handler_instance_t s_ip_events;
static bool s_wifi_events_registered;
static bool s_ip_events_registered;

/* ---- 状态 / State ---- */

static void set_error(esp_err_t err) {
    portENTER_CRITICAL(&s_lock);
    s_state.last_error = err;
    portEXIT_CRITICAL(&s_lock);
}

static void set_ready(const char* ip) {
    portENTER_CRITICAL(&s_lock);
    s_state.ready = ip != NULL;
    if (ip) strlcpy(s_state.ip, ip, sizeof(s_state.ip));
    else s_state.ip[0] = 0;
    portEXIT_CRITICAL(&s_lock);
}

void read_pico_canvas_get_status(read_pico_canvas_status_t* out) {
    if (!out) return;
    portENTER_CRITICAL(&s_lock);
    memset(out, 0, sizeof(*out));
    out->started = s_state.started;
    out->wifi_configured = s_state.configured;
    out->network_ready = s_state.ready;
    memcpy(out->ssid, s_state.ssid, sizeof(out->ssid));
    memcpy(out->ip, s_state.ip, sizeof(out->ip));
    out->frames = s_state.frames;
    out->failures = s_state.failures;
    out->last_ms = s_state.last_ms;
    out->last_error = s_state.last_error;
    portEXIT_CRITICAL(&s_lock);
}

/* ---- 网络事件 / Network events ---- */

static void on_wifi_event(void* arg, esp_event_base_t base, int32_t id, void* data) {
    (void)arg; (void)base; (void)data;
    if (id == WIFI_EVENT_STA_DISCONNECTED) {
        set_ready(NULL);
        portENTER_CRITICAL(&s_lock);
        s_state.retry_at_ms = esp_timer_get_time() / 1000 + CANVAS_RETRY_MS;
        portEXIT_CRITICAL(&s_lock);
    }
}

static void on_ip_event(void* arg, esp_event_base_t base, int32_t id, void* data) {
    (void)arg; (void)base;
    if (id != IP_EVENT_STA_GOT_IP) return;
    const ip_event_got_ip_t* ev = data;
    char ip[16];
    esp_ip4addr_ntoa(&ev->ip_info.ip, ip, sizeof(ip));
    set_ready(ip);
    portENTER_CRITICAL(&s_lock);
    s_state.attempts = 0;
    s_state.last_error = ESP_OK;
    portEXIT_CRITICAL(&s_lock);
    ESP_LOGI(TAG, "got ip %s", ip);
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

static esp_err_t image_handler(httpd_req_t* req) {
    if (!s_cfg.sink) return send_error(req, "503 Service Unavailable");

    char type[32] = {0};
    size_t tlen = httpd_req_get_hdr_value_len(req, "Content-Type");
    if (tlen == 0 || tlen >= sizeof(type) ||
        httpd_req_get_hdr_value_str(req, "Content-Type", type, sizeof(type)) != ESP_OK) {
        return send_error(req, "415 Unsupported Media Type");
    }
    if (strncasecmp(type, "image/png", 9) != 0) {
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
    read_pico_canvas_sink_result_t result = s_cfg.sink(req_body, got, s_cfg.sink_ctx);
    free(req_body);
    int64_t elapsed = (esp_timer_get_time() - started + 500) / 1000;

    portENTER_CRITICAL(&s_lock);
    if (result == READ_PICO_CANVAS_SINK_OK) {
        ++s_state.frames;
        s_state.last_ms = elapsed;
        s_state.last_error = ESP_OK;
    } else {
        ++s_state.failures;
        s_state.last_error = result == READ_PICO_CANVAS_SINK_BUSY ? ESP_ERR_INVALID_STATE : ESP_ERR_INVALID_ARG;
    }
    portEXIT_CRITICAL(&s_lock);

    if (result == READ_PICO_CANVAS_SINK_BUSY) return send_error(req, "503 Service Unavailable");
    if (result != READ_PICO_CANVAS_SINK_OK) return send_error(req, "422 Unprocessable Content");

    char body[48];
    snprintf(body, sizeof(body), "ok %dx%d %lldms\n", READ_PICO_CANVAS_WIDTH, READ_PICO_CANVAS_HEIGHT,
             (long long)elapsed);
    reason_text(req, "200 OK");
    return httpd_resp_sendstr(req, body);
}

/* ---- 生命周期 / Lifecycle ---- */

void read_pico_canvas_stop(void) {
    if (s_http) {
        httpd_stop(s_http);
        s_http = NULL;
    }
    if (s_wifi_events_registered) {
        esp_event_handler_instance_unregister(WIFI_EVENT, ESP_EVENT_ANY_ID, s_wifi_events);
        s_wifi_events_registered = false;
    }
    if (s_ip_events_registered) {
        esp_event_handler_instance_unregister(IP_EVENT, ESP_EVENT_ANY_ID, s_ip_events);
        s_ip_events_registered = false;
    }
    if (s_wifi) {
        esp_wifi_stop();
        esp_wifi_deinit();
        s_wifi = false;
    }
    if (s_netif) {
        esp_netif_destroy_default_wifi(s_netif);
        s_netif = NULL;
    }
    if (s_loop_owned) {
        esp_event_loop_delete_default();
        s_loop_owned = false;
    }
    portENTER_CRITICAL(&s_lock);
    memset(&s_state, 0, sizeof(s_state));
    portEXIT_CRITICAL(&s_lock);
    memset(&s_cfg, 0, sizeof(s_cfg));
}

esp_err_t read_pico_canvas_start(const read_pico_canvas_cfg_t* cfg) {
    if (!cfg || !cfg->sink) return ESP_ERR_INVALID_ARG;
    if (s_http || s_wifi) return ESP_ERR_INVALID_STATE;

    transfer_credentials_t saved = {0};
    esp_err_t err = load_credentials(&saved);
    if (err != ESP_OK) return err;
    bool configured = saved.version == 1 && credentials_valid(&saved);

    portENTER_CRITICAL(&s_lock);
    memset(&s_state, 0, sizeof(s_state));
    s_state.started = true;
    s_state.configured = configured;
    if (configured) {
        memcpy(s_state.ssid, saved.ssid, sizeof(s_state.ssid));
        s_state.ssid[sizeof(s_state.ssid) - 1] = 0;
    }
    portEXIT_CRITICAL(&s_lock);
    if (!configured) {
        clear_secret(&saved, sizeof(saved));
        portENTER_CRITICAL(&s_lock);
        s_state.started = false;
        portEXIT_CRITICAL(&s_lock);
        ESP_LOGW(TAG, "no saved wifi credentials");
        return ESP_ERR_NOT_FOUND;
    }

    s_cfg = *cfg;

    err = esp_netif_init();
    if (err != ESP_OK) goto fail;
    err = esp_event_loop_create_default();
    if (err == ESP_OK) s_loop_owned = true;
    else if (err != ESP_ERR_INVALID_STATE) goto fail;
    s_netif = esp_netif_create_default_wifi_sta();
    if (!s_netif) { err = ESP_ERR_NO_MEM; goto fail; }

    wifi_init_config_t init = WIFI_INIT_CONFIG_DEFAULT();
    err = esp_wifi_init(&init);
    if (err != ESP_OK) goto fail;
    s_wifi = true;
    err = esp_event_handler_instance_register(WIFI_EVENT, ESP_EVENT_ANY_ID, on_wifi_event, NULL, &s_wifi_events);
    if (err != ESP_OK) goto fail;
    s_wifi_events_registered = true;
    err = esp_event_handler_instance_register(IP_EVENT, ESP_EVENT_ANY_ID, on_ip_event, NULL, &s_ip_events);
    if (err != ESP_OK) goto fail;
    s_ip_events_registered = true;

    wifi_config_t wifi = {0};
    memcpy(wifi.sta.ssid, saved.ssid, strlen(saved.ssid));
    memcpy(wifi.sta.password, saved.password, strlen(saved.password));
    wifi.sta.threshold.authmode = saved.password[0] ? WIFI_AUTH_WPA2_PSK : WIFI_AUTH_OPEN;
    wifi.sta.pmf_cfg.capable = true;
    wifi.sta.sae_pwe_h2e = WPA3_SAE_PWE_BOTH;
    clear_secret(&saved, sizeof(saved));

    err = esp_wifi_set_storage(WIFI_STORAGE_RAM);
    if (err != ESP_OK) goto fail;
    err = esp_wifi_set_mode(WIFI_MODE_STA);
    if (err != ESP_OK) goto fail;
    err = esp_wifi_set_config(WIFI_IF_STA, &wifi);
    clear_secret(&wifi, sizeof(wifi));
    if (err != ESP_OK) goto fail;
    err = esp_wifi_start();
    if (err != ESP_OK) goto fail;

    httpd_config_t http = HTTPD_DEFAULT_CONFIG();
    http.stack_size = CANVAS_HTTP_STACK;
    http.max_uri_handlers = 4;
    http.recv_wait_timeout = 5;
    http.lru_purge_enable = true;
    err = httpd_start(&s_http, &http);
    if (err != ESP_OK) goto fail;
    const httpd_uri_t route = { .uri = "/image", .method = HTTP_POST, .handler = image_handler, .user_ctx = NULL };
    err = httpd_register_uri_handler(s_http, &route);
    if (err != ESP_OK) goto fail;

    portENTER_CRITICAL(&s_lock);
    s_state.retry_at_ms = 0;
    portEXIT_CRITICAL(&s_lock);
    err = esp_wifi_connect();
    if (err != ESP_OK) goto fail;
    ESP_LOGI(TAG, "started ssid=%s", s_state.ssid);
    return ESP_OK;

fail:
    clear_secret(&saved, sizeof(saved));
    read_pico_canvas_stop();
    set_error(err);
    return err;
}

void read_pico_canvas_service_poll(void) {
    if (!s_wifi) return;
    read_pico_canvas_status_t now;
    read_pico_canvas_get_status(&now);
    if (now.network_ready) return;

    int64_t t = esp_timer_get_time() / 1000;
    bool retry = false;
    unsigned attempts = 0;
    portENTER_CRITICAL(&s_lock);
    if (!s_state.ready && t >= s_state.retry_at_ms) {
        if (s_state.attempts < CANVAS_MAX_ATTEMPTS) {
            ++s_state.attempts;
            attempts = s_state.attempts;
            s_state.retry_at_ms = t + CANVAS_RETRY_MS;
            retry = true;
        } else if (s_state.last_error == ESP_OK) {
            s_state.last_error = ESP_ERR_TIMEOUT;
        }
    }
    portEXIT_CRITICAL(&s_lock);

    if (retry) {
        esp_err_t err = esp_wifi_connect();
        if (err != ESP_OK) set_error(err);
        ESP_LOGI(TAG, "connect attempt %u", attempts);
    }
}
