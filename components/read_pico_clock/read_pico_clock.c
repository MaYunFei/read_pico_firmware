/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：时钟快照接收实现。挂到宿主已有的 HTTP 实例上注册 `POST /clock`，
 * 读取 JSON 请求体、调用 clock_payload_parse 解析，在互斥锁内保存最新快照、
 * 累计接受/拒绝计数并在锁外调用更新回调。应答固定为 text/plain：成功正文
 * `ok`，失败正文为简短英文错误码（bad_length / too_long / bad_read /
 * bad_json / busy）。
 *
 * English: Clock snapshot intake implementation. Attaches to the host's running
 * HTTP instance and registers `POST /clock`, reads the JSON body, parses it with
 * clock_payload_parse, stores the latest snapshot under a mutex, counts accepted
 * and rejected requests, and calls the update callback outside the lock. Replies
 * are always text/plain: `ok` on success and a short English error code on
 * failure (bad_length / too_long / bad_read / bad_json / busy).
 *
 * 冻结：不绘制、不写存储、不联网、不做持久化。
 * Frozen: No drawing, no storage writes, no networking, no persistence.
 */
#include "read_pico_clock.h"

#include <stdlib.h>
#include <string.h>

#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"

static const char* TAG = "clock";

static httpd_handle_t s_server;
static SemaphoreHandle_t s_mutex;
static read_pico_clock_cfg_t s_cfg;

static struct {
    bool started;
    bool have_snapshot;
    clock_payload_t snapshot;
    unsigned frames;
    unsigned failures;
    esp_err_t last_error;
    int64_t last_accept_ms;
} s_state;

static void lock_state(void) {
    if (s_mutex) xSemaphoreTake(s_mutex, portMAX_DELAY);
}

static void unlock_state(void) {
    if (s_mutex) xSemaphoreGive(s_mutex);
}

/* ---- HTTP ---- */

static esp_err_t clock_reject(httpd_req_t* req, const char* status, const char* body, esp_err_t last_error) {
    lock_state();
    s_state.failures++;
    s_state.last_error = last_error;
    unlock_state();
    httpd_resp_set_status(req, status);
    httpd_resp_set_type(req, "text/plain");
    return httpd_resp_sendstr(req, body);
}

static esp_err_t clock_handler(httpd_req_t* req) {
    lock_state();
    bool started = s_state.started;
    unlock_state();
    if (!started) return clock_reject(req, "503 Service Unavailable", "busy", ESP_ERR_INVALID_STATE);

    char len_buf[16] = {0};
    size_t hlen = httpd_req_get_hdr_value_len(req, "Content-Length");
    if (hlen == 0 || hlen >= sizeof(len_buf) ||
        httpd_req_get_hdr_value_str(req, "Content-Length", len_buf, sizeof(len_buf)) != ESP_OK) {
        return clock_reject(req, "400 Bad Request", "bad_length", ESP_ERR_INVALID_ARG);
    }
    char* end = NULL;
    unsigned long long declared = strtoull(len_buf, &end, 10);
    if (!end || *end || declared == 0) {
        return clock_reject(req, "400 Bad Request", "bad_length", ESP_ERR_INVALID_ARG);
    }
    if (declared > READ_PICO_CLOCK_MAX_BODY) {
        return clock_reject(req, "413 Content Too Large", "too_long", ESP_ERR_INVALID_SIZE);
    }
    if (req->content_len != (size_t)declared) {
        return clock_reject(req, "400 Bad Request", "bad_length", ESP_ERR_INVALID_ARG);
    }

    // 固定上限的堆缓冲，读完补 NUL。/ Fixed-limit heap buffer, NUL-terminated after reading.
    char* body = heap_caps_malloc(READ_PICO_CLOCK_MAX_BODY + 1u, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!body) return clock_reject(req, "503 Service Unavailable", "busy", ESP_ERR_NO_MEM);

    size_t got = 0;
    int timeouts = 0;
    while (got < (size_t)declared) {
        int n = httpd_req_recv(req, body + got, (size_t)declared - got);
        if (n == HTTPD_SOCK_ERR_TIMEOUT) {
            if (++timeouts > 3) {
                free(body);
                return clock_reject(req, "400 Bad Request", "bad_read", ESP_ERR_INVALID_ARG);
            }
            continue;
        }
        if (n <= 0) {
            free(body);
            return clock_reject(req, "400 Bad Request", "bad_read", ESP_ERR_INVALID_ARG);
        }
        got += (size_t)n;
    }
    body[got] = 0;

    clock_payload_t parsed;
    clock_payload_err_t perr = clock_payload_parse(body, got, &parsed);
    free(body);
    if (perr == CLOCK_PAYLOAD_ERR_TOO_LONG) {
        return clock_reject(req, "413 Content Too Large", "too_long", ESP_ERR_INVALID_SIZE);
    }
    if (perr != CLOCK_PAYLOAD_OK) {
        return clock_reject(req, "400 Bad Request", "bad_json", ESP_ERR_INVALID_ARG);
    }

    read_pico_clock_update_cb_t cb = NULL;
    void* cb_ctx = NULL;
    lock_state();
    memcpy(&s_state.snapshot, &parsed, sizeof(s_state.snapshot));
    s_state.have_snapshot = true;
    s_state.frames++;
    s_state.last_error = ESP_OK;
    s_state.last_accept_ms = esp_timer_get_time() / 1000;
    cb = s_cfg.on_update;
    cb_ctx = s_cfg.ctx;
    unlock_state();

    // 快照锁释放后再通知宿主。/ Notify the host only after releasing the snapshot lock.
    if (cb) cb(cb_ctx);

    httpd_resp_set_status(req, "200 OK");
    httpd_resp_set_type(req, "text/plain");
    return httpd_resp_sendstr(req, "ok");
}

/* ---- 挂载与生命周期 / Attach and lifecycle ---- */

esp_err_t read_pico_clock_attach_http(httpd_handle_t server, const read_pico_clock_cfg_t* cfg) {
    if (!server) return ESP_ERR_INVALID_ARG;
    if (!s_mutex) s_mutex = xSemaphoreCreateMutex();
    if (!s_mutex) return ESP_ERR_NO_MEM;

    lock_state();
    if (s_state.started) {
        unlock_state();
        return ESP_ERR_INVALID_STATE;
    }
    memset(&s_state, 0, sizeof(s_state));
    s_state.last_error = ESP_OK;
    if (cfg) s_cfg = *cfg;
    else memset(&s_cfg, 0, sizeof(s_cfg));
    s_server = server;
    unlock_state();

    const httpd_uri_t route = {
        .uri = "/clock",
        .method = HTTP_POST,
        .handler = clock_handler,
    };
    esp_err_t err = httpd_register_uri_handler(server, &route);
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "attach /clock failed: %s", esp_err_to_name(err));
        lock_state();
        s_state.last_error = err;
        s_server = NULL;
        unlock_state();
        return err;
    }

    lock_state();
    s_state.started = true;
    unlock_state();
    ESP_LOGI(TAG, "attached /clock");
    return ESP_OK;
}

void read_pico_clock_detach_http(void) {
    lock_state();
    bool attached = s_state.started;
    httpd_handle_t server = s_server;
    s_server = NULL;
    s_state.started = false;
    unlock_state();
    if (!attached || !server) return;
    // 宿主拥有 HTTP 与网络；这里只注销路由。/ The host owns HTTP and networking; unregister only.
    esp_err_t err = httpd_unregister_uri_handler(server, "/clock", HTTP_POST);
    if (err != ESP_OK) ESP_LOGW(TAG, "detach /clock failed: %s", esp_err_to_name(err));
}

/* ---- 状态与快照 / State and snapshot ---- */

bool read_pico_clock_get(clock_payload_t* out) {
    if (!out || !s_mutex) return false;
    bool have = false;
    lock_state();
    have = s_state.have_snapshot;
    if (have) memcpy(out, &s_state.snapshot, sizeof(*out));
    unlock_state();
    return have;
}

void read_pico_clock_get_status(read_pico_clock_status_t* out) {
    if (!out) return;
    memset(out, 0, sizeof(*out));
    if (!s_mutex) return;
    lock_state();
    out->started = s_state.started;
    out->frames = s_state.frames;
    out->failures = s_state.failures;
    out->last_error = s_state.last_error;
    out->last_accept_ms = s_state.last_accept_ms;
    unlock_state();
}
