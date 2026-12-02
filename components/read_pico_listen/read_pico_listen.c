/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：听书传输实现。可独立启动网络与 HTTP，也可挂到宿主已有的 HTTP 实例
 * （二合一无线屏幕与画布共用 80 端口）。esp_http_server 提供章节上传与一个小
 * 消息 WebSocket；挂载模式只注册 /listen/chapter 与 WS /listen，/state 由宿主
 * 统一输出。章节正文走 HTTP 二进制正文并交给 sink；WebSocket 只承载
 * state/ping/tap/control/layout/ready/error/pong。反向发送经 httpd_queue_work 回到
 * httpd 线程，避免跨任务写 socket。
 *
 * English: Listen transport implementation. It can bring up networking and HTTP on
 * its own, or attach to a host's running HTTP instance (the merged wireless screen
 * shares port 80 with canvas). esp_http_server serves chapter upload and a
 * small-message WebSocket; attach mode registers only /listen/chapter and WS
 * /listen, while the host serves /state. Chapter text travels as an HTTP binary
 * body into the sink; the WebSocket only carries state/ping/tap/control/layout/
 * ready/error/pong. Reverse sends go through httpd_queue_work so socket writes stay on
 * the httpd thread.
 *
 * 冻结：不排版、不绘制、不读写文件或凭据；单章正文不超过 256 KiB。
 * Frozen: No layout, drawing, files or credentials; bodies stay <= 256 KiB.
 */
#include "read_pico_listen.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <unistd.h>

#include "cJSON.h"
#include "esp_heap_caps.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"

static const char* TAG = "listen";

#define LISTEN_HTTP_STACK 16384
#define LISTEN_CTRL_ACTION_MAX 32
#define LISTEN_CTRL_CODE_MAX 32
#define LISTEN_CTRL_MESSAGE_MAX 128
// 布局消息的合法范围，与固件听书页的字号/行距档位一致。
// Ranges for layout messages, matching the firmware listen page.
#define LISTEN_FONT_PX_MIN 32
#define LISTEN_FONT_PX_MAX 64
#define LISTEN_LINE_SPACING_MIN 120
#define LISTEN_LINE_SPACING_MAX 220

typedef struct send_work_s {
    struct send_work_s* next;
    char* json;
    int fd;
    unsigned gen;
    bool hello;
} send_work_t;

static read_pico_listen_cfg_t s_cfg;
static httpd_handle_t s_http;
static bool s_net_started;
static bool s_attached;
static SemaphoreHandle_t s_mutex;
static send_work_t* s_work_head;

static struct {
    bool started;
    bool connected;
    int ws_fd;
    unsigned ws_gen;
    bool hello_sent;
    bool have_chapter;
    char chapter_id[33];
    unsigned chapter_index;
    unsigned chapter_total;
    unsigned chapter_seq;
    unsigned sentences;
    bool text_ready;
    unsigned sentence;
    bool playing;
    bool pending_state;
    unsigned pending_sentence;
    bool pending_playing;
    int64_t last_rx_ms;
    unsigned chapters;
    unsigned failures;
    int64_t last_ms;
    int64_t last_upload_ms;
    esp_err_t last_error;
    uint8_t font_px;
    uint8_t line_spacing;
    uint32_t layout_seq;
    uint16_t rate_x100;
    bool pending_rate;
    uint16_t pending_rate_x100;
} s_state;

// 状态快照：锁内复制，锁外拼 JSON / 发帧。
// State snapshot: copied under the lock and turned into JSON / frames outside it.
typedef struct {
    bool connected;
    bool have_chapter;
    bool text_ready;
    bool playing;
    unsigned chapter_index;
    unsigned chapter_total;
    unsigned chapter_seq;
    unsigned sentence;
    unsigned sentences;
    char chapter_id[33];
} listen_snapshot_t;

static int64_t now_ms(void) { return esp_timer_get_time() / 1000; }

static void lock_state(void) {
    if (s_mutex) xSemaphoreTake(s_mutex, portMAX_DELAY);
}

static void unlock_state(void) {
    if (s_mutex) xSemaphoreGive(s_mutex);
}

static void copy_text(char* dst, size_t cap, const char* src) {
    if (!cap) return;
    if (!src) { dst[0] = 0; return; }
    size_t n = strlen(src);
    if (n >= cap) n = cap - 1;
    while (n && ((unsigned char)src[n] & 0xc0) == 0x80) --n;
    memcpy(dst, src, n);
    dst[n] = 0;
}

static void snapshot_locked(listen_snapshot_t* out) {
    memset(out, 0, sizeof(*out));
    out->connected = s_state.connected;
    out->have_chapter = s_state.have_chapter;
    out->text_ready = s_state.text_ready;
    out->playing = s_state.playing;
    out->chapter_index = s_state.chapter_index;
    out->chapter_total = s_state.chapter_total;
    out->chapter_seq = s_state.chapter_seq;
    out->sentence = s_state.sentence;
    out->sentences = s_state.sentences;
    memcpy(out->chapter_id, s_state.chapter_id, sizeof(out->chapter_id));
}

/* ---- JSON ---- */

static char* json_print(cJSON* root) {
    char* text = cJSON_PrintUnformatted(root);
    cJSON_Delete(root);
    return text;
}

static char* json_hello(const listen_snapshot_t* snap) {
    cJSON* root = cJSON_CreateObject();
    if (!root) return NULL;
    cJSON_AddStringToObject(root, "t", "hello");
    cJSON_AddNumberToObject(root, "protocol", LISTEN_WIRE_VERSION);
    cJSON_AddBoolToObject(root, "text_ready", snap->text_ready);
    if (snap->have_chapter) {
        cJSON_AddStringToObject(root, "chapter_id", snap->chapter_id);
        cJSON_AddNumberToObject(root, "chapter_seq", snap->chapter_seq);
        cJSON_AddNumberToObject(root, "sentences", snap->sentences);
        cJSON_AddNumberToObject(root, "sentence", snap->sentence);
        cJSON_AddBoolToObject(root, "playing", snap->playing);
    }
    return json_print(root);
}

static char* json_ready(const listen_snapshot_t* snap) {
    cJSON* root = cJSON_CreateObject();
    if (!root) return NULL;
    cJSON_AddStringToObject(root, "t", "ready");
    cJSON_AddStringToObject(root, "chapter_id", snap->chapter_id);
    cJSON_AddNumberToObject(root, "chapter_seq", snap->chapter_seq);
    cJSON_AddNumberToObject(root, "sentences", snap->sentences);
    return json_print(root);
}

static char* json_error(unsigned seq, const char* code, const char* message) {
    cJSON* root = cJSON_CreateObject();
    if (!root) return NULL;
    cJSON_AddStringToObject(root, "t", "error");
    cJSON_AddNumberToObject(root, "chapter_seq", seq);
    cJSON_AddStringToObject(root, "code", code && code[0] ? code : "layout");
    cJSON_AddStringToObject(root, "message", message ? message : "");
    return json_print(root);
}

static char* json_tap(const listen_snapshot_t* snap, unsigned sentence) {
    cJSON* root = cJSON_CreateObject();
    if (!root) return NULL;
    cJSON_AddStringToObject(root, "t", "tap");
    cJSON_AddStringToObject(root, "chapter_id", snap->chapter_id);
    cJSON_AddNumberToObject(root, "sentence", sentence);
    return json_print(root);
}

static char* json_control(const listen_snapshot_t* snap, const char* action) {
    cJSON* root = cJSON_CreateObject();
    if (!root) return NULL;
    cJSON_AddStringToObject(root, "t", "control");
    cJSON_AddStringToObject(root, "chapter_id", snap->chapter_id);
    cJSON_AddStringToObject(root, "action", action);
    return json_print(root);
}

/* ---- 反向发送 / Reverse sends ---- */

static void remove_work_locked(send_work_t* work) {
    send_work_t** slot = &s_work_head;
    while (*slot) {
        if (*slot == work) {
            *slot = work->next;
            return;
        }
        slot = &(*slot)->next;
    }
}

static void send_work_cb(void* arg) {
    send_work_t* work = (send_work_t*)arg;
    bool send = false;
    httpd_handle_t hd = NULL;
    lock_state();
    remove_work_locked(work);
    hd = s_http;
    if (hd && s_state.ws_fd == work->fd && s_state.ws_gen == work->gen) {
        if (work->hello) {
            if (!s_state.hello_sent) {
                s_state.hello_sent = true;
                send = true;
            }
        } else {
            send = true;
        }
    }
    unlock_state();
    if (send && work->json) {
        httpd_ws_frame_t frame = {
            .type = HTTPD_WS_TYPE_TEXT,
            .payload = (uint8_t*)work->json,
            .len = strlen(work->json),
        };
        if (httpd_ws_send_frame_async(hd, work->fd, &frame) != ESP_OK && work->hello) {
            lock_state();
            if (s_state.ws_gen == work->gen && s_state.ws_fd == work->fd) s_state.hello_sent = false;
            unlock_state();
        }
    }
    cJSON_free(work->json);
    free(work);
}

// 把一段已打印的 JSON 交给 httpd 线程发送；失败时释放并返回 false。
// Hand printed JSON to the httpd thread; free it and return false when that fails.
static bool queue_json(char* json, int fd, unsigned gen, bool hello) {
    if (!json) return false;
    send_work_t* work = calloc(1, sizeof(*work));
    if (!work) {
        cJSON_free(json);
        return false;
    }
    work->json = json;
    work->fd = fd;
    work->gen = gen;
    work->hello = hello;

    lock_state();
    httpd_handle_t hd = s_http;
    if (!hd || s_state.ws_fd != fd || s_state.ws_gen != gen) {
        unlock_state();
        cJSON_free(json);
        free(work);
        return false;
    }
    work->next = s_work_head;
    s_work_head = work;
    unlock_state();

    if (httpd_queue_work(hd, send_work_cb, work) != ESP_OK) {
        lock_state();
        remove_work_locked(work);
        unlock_state();
        cJSON_free(json);
        free(work);
        return false;
    }
    return true;
}

static bool current_sender(int* fd, unsigned* gen, listen_snapshot_t* snap) {
    bool ok = false;
    lock_state();
    if (s_state.connected && s_state.ws_fd >= 0 && s_state.have_chapter) {
        *fd = s_state.ws_fd;
        *gen = s_state.ws_gen;
        snapshot_locked(snap);
        ok = true;
    }
    unlock_state();
    return ok;
}

bool read_pico_listen_send_tap(unsigned sentence) {
    int fd = -1;
    unsigned gen = 0;
    listen_snapshot_t snap;
    if (!current_sender(&fd, &gen, &snap)) return false;
    return queue_json(json_tap(&snap, sentence), fd, gen, false);
}

bool read_pico_listen_send_control(const char* action) {
    if (!action || !action[0] || strlen(action) > LISTEN_CTRL_ACTION_MAX) return false;
    int fd = -1;
    unsigned gen = 0;
    listen_snapshot_t snap;
    if (!current_sender(&fd, &gen, &snap)) return false;
    return queue_json(json_control(&snap, action), fd, gen, false);
}

bool read_pico_listen_send_rate(uint16_t rate_x100) {
    if (rate_x100 < LISTEN_RATE_X100_MIN || rate_x100 > LISTEN_RATE_X100_MAX) return false;
    int fd = -1;
    unsigned gen = 0;
    listen_snapshot_t snap;
    if (!current_sender(&fd, &gen, &snap)) return false;
    char text[160];
    if (!json_control_rate(snap.chapter_id, rate_x100, text, sizeof(text))) return false;
    char* json = cJSON_malloc(strlen(text) + 1);
    if (!json) return false;
    memcpy(json, text, strlen(text) + 1);
    if (!queue_json(json, fd, gen, false)) return false;
    // 本机先采用目标倍速，播放端回 echo 前界面不会回跳。
    // Adopt the requested rate locally so the UI does not snap back before the player echoes.
    lock_state();
    if (s_state.ws_fd == fd && s_state.ws_gen == gen) s_state.rate_x100 = rate_x100;
    unlock_state();
    return true;
}

void read_pico_listen_notify_ready(unsigned chapter_seq, unsigned sentences) {
    listen_snapshot_t snap;
    int fd = -1;
    unsigned gen = 0;
    bool connected = false;
    lock_state();
    if (s_state.have_chapter && chapter_seq == s_state.chapter_seq) {
        s_state.text_ready = true;
        if (sentences) s_state.sentences = sentences;
        unsigned limit = s_state.sentences ? s_state.sentences - 1 : 0;
        if (s_state.pending_state) {
            s_state.sentence = s_state.pending_sentence > limit ? limit : s_state.pending_sentence;
            s_state.playing = s_state.pending_playing;
            s_state.pending_state = false;
        }
        if (s_state.pending_rate) {
            s_state.rate_x100 = s_state.pending_rate_x100;
            s_state.pending_rate = false;
        }
        s_state.last_error = ESP_OK;
        snapshot_locked(&snap);
        connected = s_state.connected && s_state.ws_fd >= 0;
        fd = s_state.ws_fd;
        gen = s_state.ws_gen;
    }
    unlock_state();
    if (connected) queue_json(json_ready(&snap), fd, gen, false);
}

void read_pico_listen_notify_error(unsigned chapter_seq, const char* code, const char* message) {
    int fd = -1;
    unsigned gen = 0;
    bool connected = false;
    lock_state();
    if (s_state.have_chapter && chapter_seq == s_state.chapter_seq) s_state.last_error = ESP_ERR_INVALID_STATE;
    connected = s_state.connected && s_state.ws_fd >= 0;
    fd = s_state.ws_fd;
    gen = s_state.ws_gen;
    unlock_state();
    if (connected) queue_json(json_error(chapter_seq, code, message), fd, gen, false);
}

void read_pico_listen_note_layout(uint8_t font_px, uint8_t line_spacing) {
    lock_state();
    s_state.font_px = font_px;
    s_state.line_spacing = line_spacing;
    unlock_state();
}

// 直接在当前 handler 里发 hello；同一 httpd 线程，保证先于 pong。
// Send hello from the current handler; the same httpd thread guarantees it precedes pong.
static bool send_hello_direct(httpd_req_t* req) {
    listen_snapshot_t snap;
    lock_state();
    snapshot_locked(&snap);
    unlock_state();
    char* json = json_hello(&snap);
    if (!json) return false;
    httpd_ws_frame_t frame = {
        .type = HTTPD_WS_TYPE_TEXT,
        .payload = (uint8_t*)json,
        .len = strlen(json),
    };
    esp_err_t err = httpd_ws_send_frame(req, &frame);
    cJSON_free(json);
    return err == ESP_OK;
}

static bool send_pong_direct(httpd_req_t* req) {
    static const char pong[] = "{\"t\":\"pong\"}";
    httpd_ws_frame_t frame = {
        .type = HTTPD_WS_TYPE_TEXT,
        .payload = (uint8_t*)pong,
        .len = sizeof(pong) - 1,
    };
    return httpd_ws_send_frame(req, &frame) == ESP_OK;
}

/* ---- WebSocket ---- */

static void apply_state_message(const char* chapter_id, bool has_seq, unsigned seq,
                                bool has_sentence, unsigned sentence, bool playing,
                                bool has_rate, uint16_t rate_x100) {
    lock_state();
    if (!s_state.have_chapter) {
        unlock_state();
        return;
    }
    bool match = has_seq ? seq == s_state.chapter_seq
                         : (chapter_id && chapter_id[0] ? strcmp(chapter_id, s_state.chapter_id) == 0 : true);
    if (match) {
        // 倍速不依赖排版，排版完成前先暂存。/ Rate does not depend on layout, so stash it until ready.
        if (has_rate) {
            if (s_state.text_ready) {
                s_state.rate_x100 = rate_x100;
            } else {
                s_state.pending_rate = true;
                s_state.pending_rate_x100 = rate_x100;
            }
        }
        if (has_sentence) {
            unsigned limit = s_state.sentences ? s_state.sentences - 1 : 0;
            if (sentence > limit) sentence = limit;
            if (s_state.text_ready) {
                s_state.sentence = sentence;
                s_state.playing = playing;
            } else {
                s_state.pending_state = true;
                s_state.pending_sentence = sentence;
                s_state.pending_playing = playing;
            }
        }
    }
    unlock_state();
}

// 应用客户端的 `layout`：只接受合法字段，至少命中一个才递增 layout_seq。
// Apply a client `layout`: accept valid fields only and bump layout_seq when at least one applies.
static void apply_layout_message(const cJSON* root) {
    const cJSON* font = cJSON_GetObjectItemCaseSensitive(root, "font_px");
    const cJSON* spacing = cJSON_GetObjectItemCaseSensitive(root, "line_spacing");
    bool have_font = cJSON_IsNumber(font) && font->valuedouble >= LISTEN_FONT_PX_MIN &&
                     font->valuedouble <= LISTEN_FONT_PX_MAX;
    bool have_spacing = cJSON_IsNumber(spacing) && spacing->valuedouble >= LISTEN_LINE_SPACING_MIN &&
                        spacing->valuedouble <= LISTEN_LINE_SPACING_MAX;
    if (!have_font && !have_spacing) return;

    lock_state();
    if (have_font) s_state.font_px = (uint8_t)font->valuedouble;
    if (have_spacing) s_state.line_spacing = (uint8_t)spacing->valuedouble;
    s_state.layout_seq++;
    unlock_state();
}

static esp_err_t ws_handler(httpd_req_t* req) {
    uint8_t payload[READ_PICO_LISTEN_MAX_FRAME + 1];
    httpd_ws_frame_t frame = {
        .payload = payload,
        .len = 0,
        .type = HTTPD_WS_TYPE_TEXT,
    };
    esp_err_t err = httpd_ws_recv_frame(req, &frame, READ_PICO_LISTEN_MAX_FRAME);
    if (err != ESP_OK) return err;

    int fd = httpd_req_to_sockfd(req);
    int old_fd = -1;
    unsigned gen = 0;
    bool send_hello = false;
    lock_state();
    if (s_state.ws_fd != fd) {
        old_fd = s_state.ws_fd;
        s_state.ws_fd = fd;
        s_state.ws_gen++;
        s_state.connected = true;
        s_state.hello_sent = false;
        s_state.last_rx_ms = now_ms();
    }
    gen = s_state.ws_gen;
    if (!s_state.hello_sent) {
        s_state.hello_sent = true;
        send_hello = true;
    }
    s_state.last_rx_ms = now_ms();
    unlock_state();

    if (old_fd >= 0 && old_fd != fd) httpd_sess_trigger_close(s_http, old_fd);
    if (send_hello && !send_hello_direct(req)) {
        lock_state();
        if (s_state.ws_fd == fd && s_state.ws_gen == gen) s_state.hello_sent = false;
        unlock_state();
    }

    if (frame.type != HTTPD_WS_TYPE_TEXT && frame.type != HTTPD_WS_TYPE_BINARY) return ESP_OK;
    if (frame.len > READ_PICO_LISTEN_MAX_FRAME) return ESP_FAIL;
    payload[frame.len] = 0;

    cJSON* root = cJSON_ParseWithLength((const char*)payload, frame.len);
    if (!root) return ESP_OK;
    const cJSON* type = cJSON_GetObjectItemCaseSensitive(root, "t");
    if (!cJSON_IsString(type) || !type->valuestring) {
        cJSON_Delete(root);
        return ESP_OK;
    }
    if (strcmp(type->valuestring, "ping") == 0) {
        send_pong_direct(req);
    } else if (strcmp(type->valuestring, "state") == 0) {
        const cJSON* id = cJSON_GetObjectItemCaseSensitive(root, "chapter_id");
        const cJSON* seq = cJSON_GetObjectItemCaseSensitive(root, "chapter_seq");
        const cJSON* sent = cJSON_GetObjectItemCaseSensitive(root, "sentence");
        const cJSON* play = cJSON_GetObjectItemCaseSensitive(root, "playing");
        const cJSON* rate = cJSON_GetObjectItemCaseSensitive(root, "rate");
        bool has_sentence = cJSON_IsNumber(sent) && sent->valuedouble >= 0 &&
                            sent->valuedouble <= LISTEN_MAX_SENTENCES;
        uint16_t rate_x100 = 0;
        bool has_rate = cJSON_IsNumber(rate) && listen_payload_rate_x100(rate->valuedouble, &rate_x100);
        if (has_sentence || has_rate) {
            bool has_seq = cJSON_IsNumber(seq) && seq->valuedouble >= 0 && seq->valuedouble <= UINT32_MAX;
            unsigned seq_value = has_seq ? (unsigned)seq->valuedouble : 0;
            bool playing = cJSON_IsBool(play) ? cJSON_IsTrue(play) : false;
            apply_state_message(cJSON_IsString(id) ? id->valuestring : NULL, has_seq, seq_value,
                                has_sentence, has_sentence ? (unsigned)sent->valuedouble : 0,
                                playing, has_rate, rate_x100);
        }
    } else if (strcmp(type->valuestring, "layout") == 0) {
        apply_layout_message(root);
    }
    cJSON_Delete(root);
    return ESP_OK;
}

void read_pico_listen_http_close(httpd_handle_t hd, int sockfd) {
    (void)hd;
    lock_state();
    if (s_state.ws_fd == sockfd) {
        s_state.ws_fd = -1;
        s_state.connected = false;
        s_state.hello_sent = false;
    }
    unlock_state();
    // 覆盖默认关闭逻辑，必须由这里关掉。/ Overrides the default close path, so close it here.
    close(sockfd);
}

/* ---- HTTP ---- */

static const char* listen_reason(httpd_req_t* req, const char* status) {
    httpd_resp_set_status(req, status);
    httpd_resp_set_type(req, "text/plain; charset=utf-8");
    httpd_resp_set_hdr(req, "X-Listen-Protocol", "1");
    return status;
}

static esp_err_t send_error(httpd_req_t* req, const char* status) {
    listen_reason(req, status);
    return httpd_resp_sendstr(req, status);
}

static esp_err_t state_handler(httpd_req_t* req) {
    read_pico_listen_status_t status;
    read_pico_listen_get_status(&status);

    unsigned page_index = 0;
    unsigned page_count = 1;
    if (s_cfg.layout_state) s_cfg.layout_state(&page_index, &page_count, s_cfg.sink_ctx);
    if (page_count < 1) page_count = 1;
    if (page_index >= page_count) page_index = 0;

    cJSON* json = cJSON_CreateObject();
    if (!json) return ESP_ERR_NO_MEM;
    cJSON_AddNumberToObject(json, "protocol", LISTEN_WIRE_VERSION);
    cJSON_AddStringToObject(json, "page", "listen");
    cJSON_AddStringToObject(json, "mode", status.mode == READ_PICO_NET_MODE_AP ? "ap" : "sta");
    cJSON_AddBoolToObject(json, "ready", status.network_ready);
    cJSON_AddBoolToObject(json, "mdns", status.mdns_started);
    cJSON_AddStringToObject(json, "ssid", status.mode == READ_PICO_NET_MODE_AP ? status.ssid : status.wifi_ssid);
    cJSON_AddStringToObject(json, "ip", status.ip);
    cJSON_AddStringToObject(json, "url", status.url);
    cJSON_AddNumberToObject(json, "width", 684);
    cJSON_AddNumberToObject(json, "height", 1216);
    cJSON_AddNumberToObject(json, "page_count", page_count);
    cJSON_AddNumberToObject(json, "page_index", page_index);
    cJSON_AddNumberToObject(json, "frames", status.chapters);
    cJSON_AddNumberToObject(json, "failures", status.failures);
    cJSON_AddNumberToObject(json, "last_ms", (double)status.last_ms);
    cJSON_AddNumberToObject(json, "last_upload_ms", (double)status.last_upload_ms);
    cJSON_AddNumberToObject(json, "uptime_ms", (double)now_ms());

    cJSON* listen = cJSON_AddObjectToObject(json, "listen");
    if (listen) {
        cJSON_AddBoolToObject(listen, "connected", status.connected);
        cJSON_AddStringToObject(listen, "chapter_id", status.chapter_id);
        cJSON_AddNumberToObject(listen, "chapter_index", status.chapter_index);
        cJSON_AddNumberToObject(listen, "chapter_total", status.chapter_total);
        cJSON_AddNumberToObject(listen, "chapter_seq", status.chapter_seq);
        cJSON_AddBoolToObject(listen, "text_ready", status.text_ready);
        cJSON_AddNumberToObject(listen, "sentence", status.sentence);
        cJSON_AddNumberToObject(listen, "sentences", status.sentences);
        cJSON_AddBoolToObject(listen, "playing", status.playing);
        cJSON_AddNumberToObject(listen, "font_px", status.font_px);
        cJSON_AddNumberToObject(listen, "line_spacing", status.line_spacing);
        cJSON_AddNumberToObject(listen, "layout_seq", status.layout_seq);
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

static esp_err_t chapter_handler(httpd_req_t* req) {
    if (!s_cfg.chapter_sink) return send_error(req, "503 Service Unavailable");

    char type[64] = {0};
    size_t tlen = httpd_req_get_hdr_value_len(req, "Content-Type");
    const char* want = "application/x-readpico-listen-chapter";
    if (tlen == 0 || tlen >= sizeof(type) ||
        httpd_req_get_hdr_value_str(req, "Content-Type", type, sizeof(type)) != ESP_OK ||
        strncasecmp(type, want, strlen(want)) != 0 ||
        (type[strlen(want)] != 0 && type[strlen(want)] != ';')) {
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
    if (declared > READ_PICO_LISTEN_MAX_BYTES) return send_error(req, "413 Content Too Large");
    if (req->content_len != (size_t)declared) return send_error(req, "400 Bad Request");

    uint8_t* body = heap_caps_malloc((size_t)declared, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!body) return send_error(req, "503 Service Unavailable");
    uint32_t* starts = heap_caps_malloc(LISTEN_MAX_SENTENCES * sizeof(uint32_t),
                                        MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!starts) {
        free(body);
        return send_error(req, "503 Service Unavailable");
    }

    size_t got = 0;
    int timeouts = 0;
    while (got < (size_t)declared) {
        int n = httpd_req_recv(req, (char*)body + got, (size_t)declared - got);
        if (n == HTTPD_SOCK_ERR_TIMEOUT) {
            if (++timeouts > 3) {
                free(starts);
                free(body);
                return send_error(req, "408 Request Timeout");
            }
            continue;
        }
        if (n <= 0) {
            free(starts);
            free(body);
            return send_error(req, "408 Request Timeout");
        }
        got += (size_t)n;
    }

    listen_payload_view_t view;
    listen_payload_result_t parsed = listen_payload_parse(body, got, &view, starts, LISTEN_MAX_SENTENCES);
    if (parsed != LISTEN_PAYLOAD_OK) {
        free(starts);
        free(body);
        return send_error(req, parsed == LISTEN_PAYLOAD_TOO_LARGE ? "413 Content Too Large"
                                                                 : "422 Unprocessable Content");
    }

    char id[LISTEN_MAX_CHAPTER_ID + 1];
    char title[LISTEN_MAX_TITLE + 1];
    char book_title[LISTEN_MAX_BOOK_TITLE + 1];
    // 视图里的字符串不以 NUL 结尾，按长度复制。/ View strings are not NUL-terminated; copy by length.
    memcpy(id, view.chapter_id, view.chapter_id_len);
    id[view.chapter_id_len] = 0;
    memcpy(title, view.title, view.title_len);
    title[view.title_len] = 0;
    memcpy(book_title, view.book_title, view.book_title_len);
    book_title[view.book_title_len] = 0;

    unsigned seq = 0;
    lock_state();
    seq = s_state.chapter_seq + 1;
    unlock_state();

    read_pico_listen_chapter_t chapter = {
        .chapter_id = id,
        .title = title,
        .book_title = book_title,
        .chapter_index = view.chapter_index,
        .chapter_total = view.chapter_total,
        .text = view.text,
        .text_len = view.text_len,
        .sentence_starts = starts,
        .sentence_count = view.sentence_count,
        .chapter_seq = seq,
    };

    int64_t started = esp_timer_get_time();
    read_pico_listen_sink_result_t result = s_cfg.chapter_sink(&chapter, s_cfg.sink_ctx);
    int64_t elapsed = (esp_timer_get_time() - started + 500) / 1000;

    lock_state();
    if (result == READ_PICO_LISTEN_SINK_OK) {
        s_state.chapter_seq = seq;
        copy_text(s_state.chapter_id, sizeof(s_state.chapter_id), id);
        s_state.chapter_index = view.chapter_index;
        s_state.chapter_total = view.chapter_total;
        s_state.sentences = view.sentence_count;
        s_state.have_chapter = true;
        s_state.text_ready = false;
        s_state.sentence = 0;
        s_state.playing = false;
        s_state.pending_state = false;
        s_state.pending_rate = false;
        s_state.chapters++;
        s_state.last_ms = elapsed;
        s_state.last_upload_ms = now_ms();
        s_state.last_rx_ms = now_ms();
        s_state.last_error = ESP_OK;
    } else {
        s_state.failures++;
        s_state.last_error = result == READ_PICO_LISTEN_SINK_BUSY ? ESP_ERR_INVALID_STATE : ESP_ERR_INVALID_ARG;
    }
    unlock_state();

    free(starts);
    free(body);

    if (result == READ_PICO_LISTEN_SINK_BUSY) return send_error(req, "503 Service Unavailable");
    if (result != READ_PICO_LISTEN_SINK_OK) return send_error(req, "422 Unprocessable Content");

    char response[64];
    snprintf(response, sizeof(response), "ok %lu %u accepted\n",
             (unsigned long)view.text_len, (unsigned)view.sentence_count);
    listen_reason(req, "200 OK");
    char seq_buf[12];
    snprintf(seq_buf, sizeof(seq_buf), "%u", seq);
    httpd_resp_set_hdr(req, "X-Listen-Chapter-Seq", seq_buf);
    return httpd_resp_sendstr(req, response);
}

/* ---- 状态与生命周期 / State and lifecycle ---- */

void read_pico_listen_get_status(read_pico_listen_status_t* out) {
    if (!out) return;
    memset(out, 0, sizeof(*out));
    read_pico_net_status_t net;
    read_pico_net_get_status(&net);
    out->mode = net.mode;
    out->wifi_configured = net.wifi_configured;
    out->network_ready = net.network_ready;
    out->mdns_started = net.mdns_started;
    memcpy(out->ssid, net.ssid, sizeof(out->ssid));
    memcpy(out->wifi_ssid, net.wifi_ssid, sizeof(out->wifi_ssid));
    memcpy(out->ip, net.ip, sizeof(out->ip));
    memcpy(out->url, net.url, sizeof(out->url));

    lock_state();
    out->started = s_state.started;
    out->connected = s_state.connected;
    out->have_chapter = s_state.have_chapter;
    memcpy(out->chapter_id, s_state.chapter_id, sizeof(out->chapter_id));
    out->chapter_index = s_state.chapter_index;
    out->chapter_total = s_state.chapter_total;
    out->chapter_seq = s_state.chapter_seq;
    out->text_ready = s_state.text_ready;
    out->sentence = s_state.sentence;
    out->sentences = s_state.sentences;
    out->playing = s_state.playing;
    out->font_px = s_state.font_px;
    out->line_spacing = s_state.line_spacing;
    out->layout_seq = s_state.layout_seq;
    out->rate_x100 = s_state.rate_x100;
    out->last_rx_ms = s_state.last_rx_ms;
    out->chapters = s_state.chapters;
    out->failures = s_state.failures;
    out->last_ms = s_state.last_ms;
    out->last_upload_ms = s_state.last_upload_ms;
    out->last_error = s_state.last_error;
    unlock_state();
}

static void queue_hello(int fd, unsigned gen) {
    listen_snapshot_t snap;
    lock_state();
    snapshot_locked(&snap);
    unlock_state();
    queue_json(json_hello(&snap), fd, gen, true);
}

void read_pico_listen_service_poll(void) {
    // 独立运行时由本组件驱动重连；挂到宿主时网络归宿主，这里只做 WS 发现。
    // Standalone drives reconnects; when attached the host owns networking, so only discover the WS client.
    if (s_net_started) read_pico_net_service_poll();
    if (!s_http) return;

    int fds[8];
    size_t count = sizeof(fds) / sizeof(fds[0]);
    if (httpd_get_client_list(s_http, &count, fds) != ESP_OK) return;
    int found = -1;
    for (size_t i = 0; i < count; i++) {
        if (httpd_ws_get_fd_info(s_http, fds[i]) == HTTPD_WS_CLIENT_WEBSOCKET) {
            found = fds[i];
            break;
        }
    }

    bool hello = false;
    int fd = -1;
    unsigned gen = 0;
    lock_state();
    if (found != s_state.ws_fd) {
        if (found < 0) {
            s_state.ws_fd = -1;
            s_state.connected = false;
            s_state.hello_sent = false;
        } else {
            s_state.ws_fd = found;
            s_state.ws_gen++;
            s_state.connected = true;
            s_state.hello_sent = false;
            s_state.last_rx_ms = now_ms();
        }
    }
    if (s_state.ws_fd >= 0 && !s_state.hello_sent) {
        hello = true;
        fd = s_state.ws_fd;
        gen = s_state.ws_gen;
    }
    unlock_state();
    if (hello) queue_hello(fd, gen);
}

// 释放状态、待发 JSON 与互斥量。调用前必须确认没有 httpd 任务还会回调。
// Release state, queued JSON and the mutex. The caller must ensure no httpd callback can still run.
static void release_state(void) {
    send_work_t* pending = NULL;
    if (s_mutex) {
        lock_state();
        pending = s_work_head;
        s_work_head = NULL;
        memset(&s_state, 0, sizeof(s_state));
        unlock_state();
        while (pending) {
            send_work_t* next = pending->next;
            cJSON_free(pending->json);
            free(pending);
            pending = next;
        }
        vSemaphoreDelete(s_mutex);
        s_mutex = NULL;
    } else {
        memset(&s_state, 0, sizeof(s_state));
    }
    memset(&s_cfg, 0, sizeof(s_cfg));
}

void read_pico_listen_detach_http(void) {
    if (!s_attached) return;
    // 宿主已经停掉 HTTP；不在这里碰它的句柄或网络。
    // The host already stopped HTTP; never touch its handle or network here.
    s_http = NULL;
    s_net_started = false;
    s_attached = false;
    release_state();
}

void read_pico_listen_stop(void) {
    if (s_attached) {
        // 宿主拥有 HTTP 与网络，只解绑听书侧。/ The host owns HTTP and networking; detach only.
        read_pico_listen_detach_http();
        return;
    }
    if (s_http) {
        httpd_stop(s_http);
        s_http = NULL;
    }
    if (s_net_started) {
        read_pico_net_stop();
        s_net_started = false;
    }
    release_state();
}

esp_err_t read_pico_listen_attach_http(httpd_handle_t server, const read_pico_listen_cfg_t* cfg) {
    if (!server || !cfg || !cfg->chapter_sink) return ESP_ERR_INVALID_ARG;
    if (s_http || s_attached) return ESP_ERR_INVALID_STATE;
    if (!s_mutex) s_mutex = xSemaphoreCreateMutex();
    if (!s_mutex) return ESP_ERR_NO_MEM;

    memset(&s_state, 0, sizeof(s_state));
    s_state.last_error = ESP_OK;
    s_state.rate_x100 = LISTEN_RATE_X100_DEFAULT;
    s_cfg = *cfg;
    s_http = server;
    s_attached = true;
    s_net_started = false;

    // 只挂听书路由；/state 由宿主统一处理器输出。
    // Register listen routes only; the host's unified handler serves /state.
    const httpd_uri_t routes[] = {
        { .uri = "/listen/chapter", .method = HTTP_POST, .handler = chapter_handler },
        { .uri = "/listen", .method = HTTP_GET, .handler = ws_handler, .is_websocket = true },
    };
    for (size_t i = 0; i < sizeof(routes) / sizeof(*routes); i++) {
        esp_err_t err = httpd_register_uri_handler(s_http, &routes[i]);
        if (err != ESP_OK) {
            // 宿主还在跑，不能释放状态：已注册的路由会以空 sink 回 503。
            // The host is still running, so keep state: a registered route answers 503 with a null sink.
            ESP_LOGW(TAG, "attach %s failed: %s", routes[i].uri, esp_err_to_name(err));
            lock_state();
            s_state.last_error = err;
            unlock_state();
            return err;
        }
    }

    lock_state();
    s_state.started = true;
    unlock_state();
    ESP_LOGI(TAG, "attached mode=%s", cfg->mode == READ_PICO_NET_MODE_AP ? "ap" : "sta");
    return ESP_OK;
}

esp_err_t read_pico_listen_start(const read_pico_listen_cfg_t* cfg) {
    if (!cfg || !cfg->chapter_sink) return ESP_ERR_INVALID_ARG;
    if (s_http || s_net_started || s_attached) return ESP_ERR_INVALID_STATE;
    if (!s_mutex) s_mutex = xSemaphoreCreateMutex();
    if (!s_mutex) return ESP_ERR_NO_MEM;

    memset(&s_state, 0, sizeof(s_state));
    s_state.last_error = ESP_OK;
    s_state.rate_x100 = LISTEN_RATE_X100_DEFAULT;
    s_cfg = *cfg;

    read_pico_net_cfg_t net = { .mode = cfg->mode };
    esp_err_t err = read_pico_net_start(&net);
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "network start failed: %s", esp_err_to_name(err));
        lock_state();
        s_state.last_error = err;
        unlock_state();
        return err;
    }
    s_net_started = true;

    httpd_config_t http = HTTPD_DEFAULT_CONFIG();
    http.stack_size = LISTEN_HTTP_STACK;
    http.server_port = READ_PICO_LISTEN_PORT;
    http.max_uri_handlers = 4;
    http.recv_wait_timeout = 5;
    http.lru_purge_enable = true;
    http.close_fn = read_pico_listen_http_close;
    err = httpd_start(&s_http, &http);
    if (err != ESP_OK) goto fail;

    const httpd_uri_t routes[] = {
        { .uri = "/listen/chapter", .method = HTTP_POST, .handler = chapter_handler },
        { .uri = "/state", .method = HTTP_GET, .handler = state_handler },
        { .uri = "/listen", .method = HTTP_GET, .handler = ws_handler, .is_websocket = true },
    };
    for (size_t i = 0; i < sizeof(routes) / sizeof(*routes); i++) {
        err = httpd_register_uri_handler(s_http, &routes[i]);
        if (err != ESP_OK) goto fail;
    }

    lock_state();
    s_state.started = true;
    unlock_state();
    ESP_LOGI(TAG, "started mode=%s", cfg->mode == READ_PICO_NET_MODE_AP ? "ap" : "sta");
    return ESP_OK;

fail:
    read_pico_listen_stop();
    return err;
}
