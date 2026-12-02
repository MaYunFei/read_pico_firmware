/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：无线屏幕页。一个入口同时承载画布与听书：进页按已保存凭据接入 WiFi，
 * 没有凭据时回退设备热点；HTTP 同时接收图片帧与听书章节，收到图片自动切到
 * 画布/看板模式，收到并排好版的章节自动切到听书全屏沉浸模式。画布侧解码、
 * 抖动、写 framebuffer 并整屏 GC16，多页组缓存在 PSRAM 并支持本地翻页；听书
 * 侧整句反白、自动翻页、点句回跳、浮层工具条与调字号/倍速。离页先停服务再释放
 * 画布与正文内存。页内可扫描选网、输入密码并保存。
 *
 * English: Wireless screen page. One entry carries both canvas and listen: it joins
 * the saved WiFi, or falls back to the device hotspot when unprovisioned. HTTP takes
 * image frames and listen chapters at the same time; an image switches to canvas /
 * board mode, a laid-out chapter switches to the full-height listen mode. The canvas
 * side decodes, dithers, writes the framebuffer and presents with a full GC16, keeps
 * multi-page sets in PSRAM and pages locally; the listen side reverses the current
 * sentence, follows playback, seeks on tap and offers an overlay toolbar with font
 * size and rate. Exit stops the service before freeing canvas and text memory. The page scans,
 * enters a password and saves it in place.
 *
 * 冻结：解码只发生在 HTTP 任务；render 只搬运已完成的帧，不再解码。
 * Frozen: Decoding happens only in the HTTP task; render only copies a finished frame.
 */

#include "app.h"

#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "book_layout.h"
#include "canvas_convert.h"
#include "canvas_decode.h"
#include "canvas_persist.h"
#include "display.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "read_pico_canvas.h"
#include "read_pico_listen.h"
#include "read_pico_net.h"
#include "settings.h"
#include "ttf_font.h"
#include "ui_gesture.h"
#include "ui_kit.h"
#include "ui_menu.h"

static const char* TAG = "canvas_page";
static const char* TAG_LISTEN = "listen_page";

#define CANVAS_POLL_MS 1000
// 未拿到地址时缩短状态轮询，让“已连接”和 IP 更快上屏。
// Poll status faster until an address arrives so "connected" and the IP reach the screen sooner.
#define CANVAS_CONNECT_POLL_MS 250
#define NETWORK_ROWS 6
#define PASSWORD_MAX 64
#define KEY_COUNT 40

#define LISTEN_PX_MIN 36
#define LISTEN_PX_MAX 72
#define LISTEN_LINE_MIN 120
#define LISTEN_LINE_MAX 220
#define LISTEN_LINE_DEFAULT 150
#define LISTEN_STATUS_H 52
#define LISTEN_POLL_MS 1000
#define LISTEN_TIMEOUT_MS 15000
#define PSRAM_CAPS (MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT)

// 跟读布局从顶边 24 起步，让正文占满标题与底栏之间的整块高度。
// The reading layout starts 24px from the top so the text fills the whole band between title and bar.
#define LISTEN_READING_TOP 24
// 浮层工具条：2×3 按钮网格，面板顶到状态栏上方。
// Overlay toolbar: a 2x3 button grid; the panel ends just above the status bar.
#define LISTEN_TOOL_COLS 2
#define LISTEN_TOOL_ROWS 3
#define LISTEN_TOOL_COUNT (LISTEN_TOOL_COLS * LISTEN_TOOL_ROWS)
// 面板顶部三条提示文字占的高度：分隔线留白 + 3 行小字。
// Head height of the panel: rule spacing plus three small-text lines.
#define LISTEN_TOOL_HEAD_H 112

typedef enum { CANVAS_STATUS, CANVAS_NETWORKS, CANVAS_PASSWORD } canvas_view_t;
typedef enum { SCREEN_MODE_CANVAS, SCREEN_MODE_LISTEN } screen_mode_t;

// 一条已复制到页面的章节；text 由 book_layout 借用，释放前必须先清布局。
// A chapter copied into the page; book_layout borrows text, so clear the layout before freeing.
typedef struct {
    char* text;
    size_t text_len;
    uint32_t* starts;
    size_t count;
    unsigned seq;
    unsigned index;
    unsigned total;
    char id[LISTEN_MAX_CHAPTER_ID + 1];
    char title[LISTEN_MAX_TITLE + 1];
    char book_title[LISTEN_MAX_BOOK_TITLE + 1];
} listen_chapter_t;

/* ---- 页面状态 / Page state ---- */

static screen_mode_t s_screen = SCREEN_MODE_CANVAS;
// 图片在 HTTP 任务里到达；由主循环下一轮切回画布，避免在 HTTP 任务里碰显示。
// An image lands in the HTTP task; the next tick switches back to canvas so display work stays out of HTTP.
static volatile bool s_image_pending;

/* ---- 画布状态 / Canvas state ---- */

static uint8_t* s_pages[READ_PICO_CANVAS_MAX_PAGES]; // 每页物理 4bpp 帧 / One physical 4bpp frame per page
static uint8_t* s_scratch; // 竖版 4bpp 量化结果 / Portrait 4bpp quantized output
static size_t s_frame_bytes;
static SemaphoreHandle_t s_frame_lock;
static volatile unsigned s_frame_seq;
static unsigned s_seen_seq;
static volatile int64_t s_last_ms;
static volatile unsigned s_page_count = 1;
static volatile unsigned s_current_page;
static bool s_show_status = true;
static bool s_configured;
static bool s_service_started;
static bool s_boot_restore_done;
// 分区里是否有可恢复的保存帧，决定状态页是否显示「显示上次图片」。
// Whether the partition holds a restorable frame, deciding if the status view offers "show last image".
static bool s_has_saved_frame;
static read_pico_net_mode_t s_mode = READ_PICO_NET_MODE_STA;
static esp_err_t s_start_error;
static read_pico_canvas_status_t s_status;
static int64_t s_poll_ms;

/* ---- 配网状态 / Provisioning state ---- */
static canvas_view_t s_view = CANVAS_STATUS;
static read_pico_net_network_t s_networks[READ_PICO_NET_SCAN_MAX], s_selected;
static size_t s_network_count, s_network_page;
static bool s_scan_pending, s_password_visible;
static char s_saved_ssid[33], s_password[PASSWORD_MAX + 1], s_message[96];
static int s_keyboard_mode;

/* ---- 听书状态 / Listen state ---- */

static listen_chapter_t s_chapter;
static listen_chapter_t s_pending;
static bool s_pending_ready;
static SemaphoreHandle_t s_listen_lock;

static bool s_listen_started;
static esp_err_t s_listen_error;
static read_pico_listen_status_t s_listen_status;
static int s_listen_px;
static int s_listen_line_spacing = LISTEN_LINE_DEFAULT;
// 播放倍速按百分之一寄存，档位与配套端一致。/ Playback rate in hundredths, matching the companion levels.
static uint16_t s_listen_rate_x100 = LISTEN_RATE_X100_DEFAULT;
static const uint16_t kListenRates[] = {75, 100, 125, 150, 175, 200};
static uint32_t s_seen_layout_seq;
static size_t s_listen_page;
static size_t s_sentence;
static bool s_playing;
static bool s_follow;
static bool s_text_ready;
static bool s_connected;
static bool s_timeout;
static bool s_layout_failed;
static bool s_toolbar;
static volatile unsigned s_listen_page_cache;
static volatile unsigned s_listen_pages_cache = 1;
static char s_font_path[192];
static EpdRect s_listen_area;
static int64_t s_listen_poll_ms;

static void render(app_ctx_t* ctx, uint8_t* fb);
static void update_layout_state(unsigned* page_index, unsigned* page_count, void* ctx);
static void copy_str(char* dst, size_t cap, const char* src);

/* ---- 画布 / Canvas ---- */

// 持久化在 HTTP 任务里同步完成；失败只记录，已经上屏的帧仍算成功。
// Persist synchronously in the HTTP task; failures are logged and never fail a presented frame.
static void persist_frame(unsigned page) {
    if (!canvas_persist_available()) {
        ESP_LOGW(TAG, "canvas partition missing; frame not saved");
        return;
    }
    if (page >= READ_PICO_CANVAS_MAX_PAGES || !s_pages[page]) return;
    esp_err_t err = canvas_persist_save(s_pages[page], s_frame_bytes, epd_width(), epd_height());
    if (err != ESP_OK) ESP_LOGW(TAG, "persist failed: %s", esp_err_to_name(err));
}

// 在锁内准备页槽；页数变化时清空当前页并释放多余槽。分配失败保持旧状态。
// Prepare page slots under the lock; a changed count resets the current page and frees extras.
// On allocation failure the previous state stays intact.
static bool page_slots_ready(unsigned count) {
    if (count < 1 || count > READ_PICO_CANVAS_MAX_PAGES) return false;
    uint8_t* fresh[READ_PICO_CANVAS_MAX_PAGES] = {0};
    for (unsigned i = 0; i < count; ++i) {
        if (s_pages[i]) continue;
        fresh[i] = heap_caps_malloc(s_frame_bytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
        if (!fresh[i]) {
            for (unsigned j = 0; j < i; ++j) free(fresh[j]);
            return false;
        }
    }
    for (unsigned i = 0; i < count; ++i) {
        if (fresh[i]) s_pages[i] = fresh[i];
    }
    for (unsigned i = count; i < READ_PICO_CANVAS_MAX_PAGES; ++i) {
        free(s_pages[i]);
        s_pages[i] = NULL;
    }
    if (s_page_count != count) {
        s_page_count = count;
        s_current_page = 0;
    }
    return true;
}

// 收下一页后决定是否立刻上屏：单页总是刷新；多页只刷新当前显示的页，避免整组传输时反复刷屏。
// Decide whether to present after a page arrives: single pages always refresh; multi-page sets
// refresh only the currently shown page so a whole-set transfer does not flash repeatedly.
static void note_page_locked(unsigned count, unsigned index) {
    if (count == 1) {
        s_page_count = 1;
        s_current_page = 0;
        ++s_frame_seq;
        return;
    }
    if (index == s_current_page) ++s_frame_seq;
}

// 本地翻页；到边界或只有一页时返回 false。/ Turn a page locally; false at an edge or with one page.
static bool canvas_turn_page(int delta) {
    if (s_page_count <= 1) return false;
    int next = (int)s_current_page + delta;
    if (next < 0 || next >= (int)s_page_count) return false;
    s_current_page = (unsigned)next;
    return true;
}

static read_pico_canvas_sink_result_t canvas_sink(const read_pico_canvas_frame_t* frame, void* ctx) {
    (void)ctx;
    if (!frame || !s_frame_lock) return READ_PICO_CANVAS_SINK_BUSY;

    unsigned page_count = frame->page_count ? frame->page_count : 1;
    unsigned page_index = page_count > 1 ? frame->page_index : 0;
    if (page_count > READ_PICO_CANVAS_MAX_PAGES || page_index >= page_count) {
        return READ_PICO_CANVAS_SINK_BAD_IMAGE;
    }

    int64_t started = esp_timer_get_time();

    if (frame->format == READ_PICO_CANVAS_FORMAT_1BPP) {
        if (frame->len != READ_PICO_CANVAS_BITMAP_BYTES) return READ_PICO_CANVAS_SINK_BAD_IMAGE;
        if (xSemaphoreTake(s_frame_lock, pdMS_TO_TICKS(2000)) != pdTRUE) {
            return READ_PICO_CANVAS_SINK_BUSY;
        }
        if (!page_slots_ready(page_count)) {
            xSemaphoreGive(s_frame_lock);
            return READ_PICO_CANVAS_SINK_BUSY;
        }
        canvas_blit_portrait_1bpp(frame->data, READ_PICO_CANVAS_BITMAP_STRIDE,
                                  READ_PICO_CANVAS_WIDTH, READ_PICO_CANVAS_HEIGHT,
                                  s_pages[page_index], epd_width(), epd_height());
        s_last_ms = (esp_timer_get_time() - started + 500) / 1000;
        note_page_locked(page_count, page_index);
        if (frame->persist) persist_frame(page_index);
        s_image_pending = true;
        xSemaphoreGive(s_frame_lock);
        return READ_PICO_CANVAS_SINK_OK;
    }

    uint8_t* gray = NULL;
    int w = 0, h = 0;
    bool exact = canvas_decode_png(frame->data, frame->len, &gray, &w, &h);
    if (!exact) {
        // 非画布尺寸：交给有界解码器，再等比放进画布。
        // Off-size input: bounded decode, then aspect-fit into the canvas.
        if (!canvas_decode_fit_to_canvas(frame->data, frame->len, &gray)) {
            return READ_PICO_CANVAS_SINK_BAD_IMAGE;
        }
        w = READ_PICO_CANVAS_WIDTH;
        h = READ_PICO_CANVAS_HEIGHT;
    }

    if (!s_scratch) {
        if (exact) canvas_decode_free(gray); else free(gray);
        return READ_PICO_CANVAS_SINK_BUSY;
    }
    canvas_dither_4bpp(gray, w, h, s_scratch);
    if (exact) canvas_decode_free(gray); else free(gray);

    if (xSemaphoreTake(s_frame_lock, pdMS_TO_TICKS(2000)) != pdTRUE) {
        return READ_PICO_CANVAS_SINK_BUSY;
    }
    if (!page_slots_ready(page_count)) {
        xSemaphoreGive(s_frame_lock);
        return READ_PICO_CANVAS_SINK_BUSY;
    }
    canvas_blit_portrait_4bpp(s_scratch, w, h, s_pages[page_index], epd_width(), epd_height());
    s_last_ms = (esp_timer_get_time() - started + 500) / 1000;
    note_page_locked(page_count, page_index);
    if (frame->persist) persist_frame(page_index);
    s_image_pending = true;
    xSemaphoreGive(s_frame_lock);
    return READ_PICO_CANVAS_SINK_OK;
}

/* ---- 听书章节接收 / Listen chapter receive ---- */

// 在 HTTP 任务内复制正文与句表；不绘制、不碰 book_layout。
// Copy text and offsets in the HTTP task; never draw or touch book_layout here.
static read_pico_listen_sink_result_t listen_sink(const read_pico_listen_chapter_t* chapter, void* ctx) {
    (void)ctx;
    if (!chapter || !chapter->text || !chapter->text_len || !chapter->sentence_starts ||
        !chapter->sentence_count) return READ_PICO_LISTEN_SINK_BAD;
    if (!s_listen_lock) return READ_PICO_LISTEN_SINK_BUSY;

    char* text = heap_caps_malloc(chapter->text_len + 1, PSRAM_CAPS);
    uint32_t* starts = heap_caps_malloc(chapter->sentence_count * sizeof(uint32_t), PSRAM_CAPS);
    if (!text || !starts) {
        free(text);
        free(starts);
        return READ_PICO_LISTEN_SINK_BUSY;
    }
    memcpy(text, chapter->text, chapter->text_len);
    text[chapter->text_len] = 0;
    memcpy(starts, chapter->sentence_starts, chapter->sentence_count * sizeof(uint32_t));

    listen_chapter_t candidate = {
        .text = text,
        .text_len = chapter->text_len,
        .starts = starts,
        .count = chapter->sentence_count,
        .seq = chapter->chapter_seq,
        .index = chapter->chapter_index,
        .total = chapter->chapter_total,
    };
    copy_str(candidate.id, sizeof(candidate.id), chapter->chapter_id);
    copy_str(candidate.title, sizeof(candidate.title), chapter->title);
    copy_str(candidate.book_title, sizeof(candidate.book_title), chapter->book_title);

    xSemaphoreTake(s_listen_lock, portMAX_DELAY);
    bool busy = s_pending_ready;
    if (!busy) {
        s_pending = candidate;
        s_pending_ready = true;
    }
    xSemaphoreGive(s_listen_lock);

    if (busy) {
        free(text);
        free(starts);
        return READ_PICO_LISTEN_SINK_BUSY;
    }
    return READ_PICO_LISTEN_SINK_OK;
}

static listen_chapter_t take_pending(void) {
    listen_chapter_t out = {0};
    if (!s_listen_lock) return out;
    xSemaphoreTake(s_listen_lock, portMAX_DELAY);
    if (s_pending_ready) {
        out = s_pending;
        memset(&s_pending, 0, sizeof(s_pending));
        s_pending_ready = false;
    }
    xSemaphoreGive(s_listen_lock);
    return out;
}

/* ---- 服务生命周期 / Service lifecycle ---- */

// GET /state 的页信息来自这里：听书模式报排版页，其余报画布页。
// GET /state reads page state here: listen mode reports layout pages, otherwise canvas pages.
static void canvas_page_state(unsigned* page_index, unsigned* page_count, void* ctx) {
    (void)ctx;
    if (s_screen == SCREEN_MODE_LISTEN) {
        if (page_index) *page_index = s_listen_page_cache;
        if (page_count) *page_count = s_listen_pages_cache ? s_listen_pages_cache : 1;
        return;
    }
    if (page_index) *page_index = s_current_page;
    if (page_count) *page_count = s_page_count;
}

// 统一 GET /state 的 page 字段按当前显示子模式取值。
// The unified GET /state page field follows the active sub-mode.
static const char* canvas_state_page(void* ctx) {
    (void)ctx;
    return s_screen == SCREEN_MODE_LISTEN ? "listen" : "canvas";
}

static esp_err_t start_service(read_pico_net_mode_t mode) {
    read_pico_canvas_stop();
    read_pico_canvas_cfg_t cfg = {
        .sink = canvas_sink,
        .sink_ctx = NULL,
        .mode = mode,
        .page_state = canvas_page_state,
        .state_page = canvas_state_page,
    };
    esp_err_t err = read_pico_canvas_start(&cfg);
    s_mode = mode;
    s_start_error = err;
    s_service_started = err == ESP_OK;
    s_listen_started = false;
    s_listen_error = ESP_OK;
    if (err == ESP_OK) {
        // 听书路由挂到画布的同一个 HTTP 实例，不再单独启网络或端口。
        // Listen routes attach to the canvas HTTP instance; no extra network or port.
        read_pico_listen_cfg_t listen_cfg = {
            .chapter_sink = listen_sink,
            .sink_ctx = NULL,
            .mode = mode,
            .layout_state = update_layout_state,
        };
        s_listen_error = read_pico_listen_attach_http(read_pico_canvas_http(), &listen_cfg);
        s_listen_started = s_listen_error == ESP_OK;
        if (!s_listen_started) {
            ESP_LOGW(TAG, "listen attach failed: %s", esp_err_to_name(s_listen_error));
        }
    }
    read_pico_canvas_get_status(&s_status);
    s_configured = s_status.wifi_configured;
    ESP_LOGI(TAG, "service mode=%s result=%s", mode == READ_PICO_NET_MODE_AP ? "ap" : "sta",
             esp_err_to_name(err));
    return err;
}

// 未配置时自动落到热点，保证无线屏幕始终有入口。
// Fall back to the hotspot when unprovisioned so the wireless screen always has an entry point.
static void start_preferred_service(void) {
    read_pico_net_get_saved_wifi(s_saved_ssid, &s_configured);
    s_mode = s_configured ? READ_PICO_NET_MODE_STA : READ_PICO_NET_MODE_AP;
    esp_err_t err = start_service(s_mode);
    if (err == ESP_ERR_NOT_FOUND && s_mode == READ_PICO_NET_MODE_STA) {
        s_mode = READ_PICO_NET_MODE_AP;
        start_service(s_mode);
    }
}

/* ---- 配网 / Provisioning ---- */

static void clear_password(void) {
    volatile char* p = s_password;
    for (size_t i = 0; i < sizeof(s_password); ++i) p[i] = 0;
    s_password_visible = false;
}

static void fit_label(char* text, int px, int width) {
    while (*text && ttf_text_width_px(px, text) > width) {
        size_t n = strlen(text) - 1;
        while (n && ((unsigned char)text[n] & 0xc0) == 0x80) --n;
        text[n] = 0;
    }
}

static char keyboard_char(int id) {
    static const char* const keys[] = {
        "1234567890", "qwertyuiop", "asdfghjkl;", "zxcvbnm,./",
        "1234567890", "QWERTYUIOP", "ASDFGHJKL:", "ZXCVBNM<>?",
        "!@#$%^&*()", "-_=+[]{};:", "\"'\\|<>/?~`", "~`^&*()_+=",
    };
    return keys[s_keyboard_mode * 4 + id / 10][id % 10];
}

static EpdRect network_row_rect(int row) {
    return (EpdRect){UI_MARGIN, 330 + row * 100, ui_content_width(), 88};
}

static EpdRect keyboard_rect(int id) {
    return ui_grid_rect(id % 10, 10, id / 10, 430, 88);
}

static EpdRect password_action_rect(int col) {
    return ui_row_rect(col, 3, 930, 84);
}

static void open_networks(void) {
    read_pico_canvas_stop();
    s_service_started = false;
    s_listen_started = false;
    s_show_status = true;
    s_view = CANVAS_NETWORKS;
    s_network_count = s_network_page = 0;
    s_scan_pending = true;
    s_message[0] = 0;
    s_saved_ssid[0] = 0;
    s_configured = false;
    read_pico_net_get_saved_wifi(s_saved_ssid, &s_configured);
    clear_password();
}

static void return_to_status(void) {
    s_view = CANVAS_STATUS;
    s_scan_pending = false;
    s_show_status = true;
    clear_password();
    esp_err_t err = start_service(s_mode);
    if (err == ESP_ERR_NOT_FOUND) start_service(READ_PICO_NET_MODE_AP);
}

static void save_and_connect(void) {
    if (s_selected.requires_password && strlen(s_password) < 8) {
        snprintf(s_message, sizeof(s_message), "加密网络密码至少 8 个字符");
        return;
    }
    esp_err_t err = read_pico_net_save_wifi(s_selected.ssid, s_selected.requires_password ? s_password : "");
    if (err != ESP_OK) {
        snprintf(s_message, sizeof(s_message), "%s", err == ESP_ERR_INVALID_ARG
                     ? "密码须 8–63 字符或 64 位十六进制"
                     : "保存失败，输入已保留，请重试");
        return;
    }
    clear_password();
    s_view = CANVAS_STATUS;
    start_preferred_service();
}

/* ---- 画布绘制 / Canvas painting ---- */

static void draw_row(uint8_t* fb, int y, const char* label, const char* value) {
    ui_text(fb, UI_MARGIN, y, UI_PX_LABEL_SM, label, EPD_DRAW_ALIGN_LEFT, false);
    ui_text(fb, UI_MARGIN + 140, y, UI_PX_VALUE_SM, value, EPD_DRAW_ALIGN_LEFT, false);
}

static void age_text(char* out, size_t cap, int64_t last_ms, int64_t now_ms) {
    if (last_ms <= 0) {
        snprintf(out, cap, "尚未接收");
        return;
    }
    long long age_s = (long long)((now_ms - last_ms) / 1000);
    if (age_s < 60) snprintf(out, cap, "%lld 秒前", age_s);
    else snprintf(out, cap, "%lld 分钟前", age_s / 60);
}

static void draw_status_view(uint8_t* fb) {
    ui_clear_page(fb);
    ui_text(fb, UI_MARGIN, UI_HEADER_TITLE_Y, UI_PX_TITLE, "无线屏幕", EPD_DRAW_ALIGN_LEFT, false);
    ui_text(fb, UI_MARGIN, UI_HEADER_SUB_Y, UI_PX_SUB, "传图 / 看板 / 听书", EPD_DRAW_ALIGN_LEFT, false);
    ui_hairline(fb, UI_HEADER_RULE_Y, UI_MARGIN, ui_content_width(), UI_GRAY_BLACK);

    int y = UI_CONTENT_TOP + 8;
    char line[160];

    if (s_start_error != ESP_OK) {
        ui_text(fb, UI_MARGIN, y, UI_PX_LABEL, "无线屏幕服务未启动", EPD_DRAW_ALIGN_LEFT, false);
        snprintf(line, sizeof(line), "%s", esp_err_to_name(s_start_error));
        ui_text(fb, UI_MARGIN, y + 70, UI_PX_VALUE_SM, line, EPD_DRAW_ALIGN_LEFT, false);
        ui_text(fb, UI_MARGIN, y + 130, UI_PX_CAPTION, "轻点「配网」选择 WiFi，或切到设备热点。",
                EPD_DRAW_ALIGN_LEFT, false);
    } else {
        ui_text(fb, UI_MARGIN, y, UI_PX_LABEL,
                s_mode == READ_PICO_NET_MODE_AP ? "设备热点" : "已保存的 WiFi", EPD_DRAW_ALIGN_LEFT, false);
        y += 64;
        snprintf(line, sizeof(line), "%s", s_mode == READ_PICO_NET_MODE_AP
                     ? (s_status.ssid[0] ? s_status.ssid : "ReadPico")
                     : (s_status.wifi_ssid[0] ? s_status.wifi_ssid : "—"));
        draw_row(fb, y, "网络", line);
        snprintf(line, sizeof(line), "%s", s_status.network_ready
                     ? (s_status.ip[0] ? s_status.ip : "已连接")
                     : (s_status.last_error == ESP_ERR_TIMEOUT ? "连接超时" : "连接中…"));
        draw_row(fb, y + 56, "地址", line);
        if (s_page_count > 1) {
            snprintf(line, sizeof(line), "%u 帧 · 失败 %u · %u 页", s_status.frames,
                     s_status.failures, s_page_count);
        } else {
            snprintf(line, sizeof(line), "%u 帧 · 失败 %u", s_status.frames, s_status.failures);
        }
        draw_row(fb, y + 112, "接收", line);
        age_text(line, sizeof(line), s_status.last_upload_ms, esp_timer_get_time() / 1000);
        draw_row(fb, y + 168, "上次画面", line);
        if (s_mode == READ_PICO_NET_MODE_STA) {
            draw_row(fb, y + 224, "设备名", s_status.mdns_started ? "readpico.local" : "—");
        }

        if (s_status.network_ready && s_status.url[0]) {
            ui_text(fb, UI_MARGIN, y + 310, UI_PX_BODY, s_status.url, EPD_DRAW_ALIGN_LEFT, false);
            snprintf(line, sizeof(line), "%s/image", s_status.url);
            ui_text(fb, UI_MARGIN, y + 356, UI_PX_CAPTION, line, EPD_DRAW_ALIGN_LEFT, false);
        }

        if (s_mode == READ_PICO_NET_MODE_AP) {
            ui_text(fb, UI_MARGIN, y + 430, UI_PX_CAPTION,
                    "连接此热点后打开上面的地址；口令 " READ_PICO_NET_AP_PASSWORD, EPD_DRAW_ALIGN_LEFT, false);
            ui_text(fb, UI_MARGIN, y + 470, UI_PX_CAPTION,
                    "可传图或看板，也可从 Mac/iOS 投屏听书。", EPD_DRAW_ALIGN_LEFT, false);
        } else {
            ui_text(fb, UI_MARGIN, y + 430, UI_PX_CAPTION,
                    "用配套端传图或看板，也可从 Mac/iOS 投屏听书。", EPD_DRAW_ALIGN_LEFT, false);
        }
    }

    const int button_y = 900;
    const char* labels[3] = {
        "配网",
        s_mode == READ_PICO_NET_MODE_AP
            ? (s_configured ? "用已有 WiFi" : "无已保存网络")
            : "切换热点",
        s_mode == READ_PICO_NET_MODE_STA ? "重试连接" : "刷新状态",
    };
    for (int i = 0; i < 3; ++i) ui_draw_button(fb, ui_row_rect(i, 3, button_y, 84), labels[i], false);
    // 接管三键后由本页提供整屏强刷入口。/ Owning the keys means this page offers its own full refresh.
    if (s_frame_seq) {
        ui_draw_button(fb, (EpdRect){UI_MARGIN, 800, ui_content_width(), 76}, "整屏重绘当前页", false);
        if (s_page_count > 1) {
            snprintf(line, sizeof(line), "第 %u/%u 页 · 左右滑动或 KEY1/KEY3 翻页。",
                     s_current_page + 1, s_page_count);
            ui_text(fb, UI_MARGIN, 1010, UI_PX_CAPTION, line, EPD_DRAW_ALIGN_LEFT, false);
        } else {
            ui_text(fb, UI_MARGIN, 1010, UI_PX_CAPTION, "轻点空白处或按 KEY2 在画面与状态间切换。",
                    EPD_DRAW_ALIGN_LEFT, false);
        }
    } else if (s_has_saved_frame) {
        // 内存中暂无帧：提供一条从分区恢复上次画面当屏保的入口。
        // No frame in memory: offer restoring the last saved frame from the partition as a screen saver.
        ui_draw_button(fb, (EpdRect){UI_MARGIN, 800, ui_content_width(), 76}, "显示上次图片", false);
        ui_text(fb, UI_MARGIN, 1010, UI_PX_CAPTION, "点按钮把上次保存的画面全屏显示。",
                EPD_DRAW_ALIGN_LEFT, false);
    }
    ui_draw_menu_handle(fb, false);
}

static void draw_networks(uint8_t* fb) {
    ui_clear_page(fb);
    ui_draw_header(fb, "选择 WiFi", "选择 2.4 GHz 网络，保存后回到无线屏幕");
    if (s_configured) {
        char saved[64];
        snprintf(saved, sizeof(saved), "已保存网络：%s", s_saved_ssid);
        fit_label(saved, UI_PX_CAPTION, ui_content_width());
        ui_text(fb, UI_MARGIN, 196, UI_PX_CAPTION, saved, EPD_DRAW_ALIGN_LEFT, false);
    } else {
        ui_text(fb, UI_MARGIN, 196, UI_PX_CAPTION, "尚未保存 WiFi，点下方网络配网", EPD_DRAW_ALIGN_LEFT, false);
    }
    char count[64];
    snprintf(count, sizeof(count), "%u 个网络 · 第 %u/%u 页", (unsigned)s_network_count,
             (unsigned)s_network_page + 1, (unsigned)(s_network_count ? (s_network_count + NETWORK_ROWS - 1) / NETWORK_ROWS : 1));
    ui_text(fb, UI_MARGIN, 250, UI_PX_CAPTION,
            s_scan_pending ? "正在扫描，请稍候…" : s_message[0] ? s_message : count,
            EPD_DRAW_ALIGN_LEFT, false);
    for (int row = 0; row < NETWORK_ROWS; ++row) {
        size_t index = s_network_page * NETWORK_ROWS + row;
        if (index >= s_network_count) break;
        const read_pico_net_network_t* network = &s_networks[index];
        EpdRect rect = network_row_rect(row);
        ui_draw_round_rect(fb, rect, UI_BTN_RADIUS, UI_GRAY_BLACK);
        char name[33], detail[64];
        snprintf(name, sizeof(name), "%s", network->ssid);
        fit_label(name, UI_PX_BTN, rect.width - 2 * UI_PAD);
        ui_text(fb, rect.x + UI_PAD, rect.y + 8, UI_PX_BTN, name, EPD_DRAW_ALIGN_LEFT, false);
        snprintf(detail, sizeof(detail), "%d dBm · %s", network->rssi,
                 !network->supported ? "暂不支持" : network->requires_password ? "需要密码" : "开放网络");
        ui_text(fb, rect.x + UI_PAD, rect.y + 50, UI_PX_CAPTION, detail, EPD_DRAW_ALIGN_LEFT, false);
    }
    const char* bar[4] = {"上一页", "重新扫描", "下一页", "返回画布"};
    for (int i = 0; i < 4; ++i) ui_draw_button(fb, ui_bar_rect(i, 4), bar[i], false);
    ui_draw_menu_handle(fb, false);
}

static void draw_password(uint8_t* fb) {
    ui_clear_page(fb);
    ui_draw_header(fb, "WiFi 密码", "输入完成后点连接，密码将保存在设备");
    char name[33];
    snprintf(name, sizeof(name), "%s", s_selected.ssid);
    fit_label(name, UI_PX_BODY, ui_content_width());
    ui_text(fb, UI_MARGIN, 176, UI_PX_BODY, name, EPD_DRAW_ALIGN_LEFT, false);
    char caption[80];
    size_t len = strlen(s_password);
    snprintf(caption, sizeof(caption), "%s · %u/%u", s_selected.requires_password ? "密码" : "开放网络，无需密码",
             (unsigned)len, PASSWORD_MAX);
    ui_text(fb, UI_MARGIN, 240, UI_PX_CAPTION, caption, EPD_DRAW_ALIGN_LEFT, false);
    EpdRect field = {UI_MARGIN, 288, ui_content_width(), 86};
    ui_draw_round_rect(fb, field, UI_BTN_RADIUS, UI_GRAY_BLACK);
    char shown[PASSWORD_MAX + 1];
    if (s_password_visible) memcpy(shown, s_password, len + 1);
    else {
        memset(shown, '*', len);
        shown[len] = 0;
    }
    const char* tail = shown;
    while (*tail && ttf_text_width_px(UI_PX_BODY, tail) > field.width - 2 * UI_PAD) ++tail;
    ui_text_vc(fb, field.x + UI_PAD, field.y + field.height / 2, UI_PX_BODY, tail, EPD_DRAW_ALIGN_LEFT, false);
    for (int i = 0; i < KEY_COUNT; ++i) {
        char label[2] = {keyboard_char(i), 0};
        ui_draw_button(fb, keyboard_rect(i), label, false);
    }
    const char* special[4] = {
        s_keyboard_mode == 0 ? "ABC" : s_keyboard_mode == 1 ? "#+=" : "abc",
        "空格", "退格", "取消",
    };
    for (int i = 0; i < 4; ++i) ui_draw_button(fb, ui_row_rect(i, 4, 830, 84), special[i], false);
    const char* actions[3] = {s_password_visible ? "隐藏" : "显示", "连接", "返回"};
    for (int i = 0; i < 3; ++i) ui_draw_button(fb, password_action_rect(i), actions[i], false);
    ui_text(fb, UI_MARGIN, 1030, UI_PX_CAPTION,
            s_message[0] ? s_message : "支持字母、数字、符号和空格", EPD_DRAW_ALIGN_LEFT, false);
    ui_draw_menu_handle(fb, false);
}

static void canvas_render(app_ctx_t* ctx, uint8_t* fb) {
    (void)ctx;
    if (s_view == CANVAS_NETWORKS) {
        draw_networks(fb);
        return;
    }
    if (s_view == CANVAS_PASSWORD) {
        draw_password(fb);
        return;
    }
    if (!s_show_status && s_frame_seq && s_frame_lock) {
        if (xSemaphoreTake(s_frame_lock, pdMS_TO_TICKS(2000)) == pdTRUE) {
            unsigned page = s_current_page;
            const uint8_t* source = page < READ_PICO_CANVAS_MAX_PAGES ? s_pages[page] : NULL;
            if (source) memcpy(fb, source, s_frame_bytes);
            xSemaphoreGive(s_frame_lock);
            if (source) return;
        }
    }
    draw_status_view(fb);
}

/* ---- 画布命中与动作 / Canvas hit testing and actions ---- */

static int status_hit(uint16_t x, uint16_t y) {
    for (int i = 0; i < 3; ++i) if (ui_rect_hit(ui_row_rect(i, 3, 900, 84), x, y)) return i;
    EpdRect image_button = {UI_MARGIN, 800, ui_content_width(), 76};
    if (s_frame_seq && ui_rect_hit(image_button, x, y)) return 3;
    if (!s_frame_seq && s_has_saved_frame && ui_rect_hit(image_button, x, y)) return 4;
    return -1;
}

static int network_hit(uint16_t x, uint16_t y) {
    for (int row = 0; row < NETWORK_ROWS; ++row) {
        if (s_network_page * NETWORK_ROWS + (size_t)row >= s_network_count) break;
        if (ui_rect_hit(network_row_rect(row), x, y)) return row;
    }
    int bar = ui_bar_hit(x, y, 4);
    return bar >= 0 ? 10 + bar : -1;
}

static int password_hit(uint16_t x, uint16_t y) {
    for (int i = 0; i < KEY_COUNT; ++i) if (ui_rect_hit(keyboard_rect(i), x, y)) return i;
    for (int i = 0; i < 4; ++i) if (ui_rect_hit(ui_row_rect(i, 4, 830, 84), x, y)) return 40 + i;
    for (int i = 0; i < 3; ++i) if (ui_rect_hit(password_action_rect(i), x, y)) return 50 + i;
    return -1;
}

static app_redraw_t status_action(app_ctx_t* ctx, int id, uint16_t x, uint16_t y) {
    (void)ctx;
    (void)x;
    (void)y;
    if (id == 3) {
        s_show_status = false;
        return APP_REDRAW_FULL;
    }
    if (id == 4) {
        // 内存中没有帧：把分区里上次保存的画面装回第一页，直接全屏当作屏保。
        // No frame in memory: load the last saved frame into page 0 and show it full screen as a screen saver.
        if (!s_frame_lock || !s_pages[0]) return APP_REDRAW_PAGE;
        if (xSemaphoreTake(s_frame_lock, pdMS_TO_TICKS(2000)) != pdTRUE) return APP_REDRAW_PAGE;
        esp_err_t err = canvas_persist_load(s_pages[0], s_frame_bytes, epd_width(), epd_height());
        xSemaphoreGive(s_frame_lock);
        if (err != ESP_OK) {
            // 分区内容已失效：收起入口，避免留下点了没反应的按钮。
            // The saved frame is unusable: drop the entry instead of leaving a dead button.
            s_has_saved_frame = false;
            ESP_LOGW(TAG, "restore saved frame failed: %s", esp_err_to_name(err));
            return APP_REDRAW_PAGE;
        }
        s_page_count = 1;
        s_current_page = 0;
        s_frame_seq = s_seen_seq = 1;
        s_last_ms = 0;
        s_show_status = false;
        return APP_REDRAW_FULL;
    }
    if (id == 0) { open_networks(); return APP_REDRAW_PAGE; }
    if (id == 1) {
        if (s_mode == READ_PICO_NET_MODE_STA) {
            start_service(READ_PICO_NET_MODE_AP);
        } else if (s_configured) {
            start_service(READ_PICO_NET_MODE_STA);
        } else {
            open_networks();
        }
        return APP_REDRAW_PAGE;
    }
    if (id == 2) {
        if (s_mode == READ_PICO_NET_MODE_STA) start_service(READ_PICO_NET_MODE_STA);
        read_pico_canvas_get_status(&s_status);
        return APP_REDRAW_PAGE;
    }
    // 空白处轻点切换画面与状态；按钮与菜单把手已经排除。
    // A tap on blank space toggles image and status; buttons and the menu handle are excluded.
    if (id < 0 && s_frame_seq) {
        s_show_status = !s_show_status;
        return s_show_status ? APP_REDRAW_PAGE : APP_REDRAW_FULL;
    }
    return APP_REDRAW_NONE;
}

static app_redraw_t network_action(int id) {
    if (id >= 0 && id < NETWORK_ROWS) {
        size_t index = s_network_page * NETWORK_ROWS + (size_t)id;
        if (index >= s_network_count) return APP_REDRAW_NONE;
        s_selected = s_networks[index];
        if (!s_selected.supported) {
            snprintf(s_message, sizeof(s_message), "此网络认证暂不支持，请选择其他网络");
            return APP_REDRAW_PAGE;
        }
        clear_password();
        s_message[0] = 0;
        s_keyboard_mode = 0;
        s_view = CANVAS_PASSWORD;
        return APP_REDRAW_PAGE;
    }
    if (id == 10 && s_network_page) --s_network_page;
    else if (id == 11) { s_scan_pending = true; s_message[0] = 0; }
    else if (id == 12 && (s_network_page + 1) * NETWORK_ROWS < s_network_count) ++s_network_page;
    else if (id == 13) { return_to_status(); }
    return (s_view == CANVAS_NETWORKS) ? APP_REDRAW_PAGE : APP_REDRAW_FULL;
}

static app_redraw_t password_action(app_ctx_t* ctx, int id) {
    (void)ctx;
    size_t len = strlen(s_password);
    if (id >= 0 && id < KEY_COUNT) {
        if (len < PASSWORD_MAX) {
            s_password[len] = keyboard_char(id);
            s_password[len + 1] = 0;
            s_message[0] = 0;
        } else {
            snprintf(s_message, sizeof(s_message), "密码最多 64 个字符");
        }
    } else if (id == 40) {
        s_keyboard_mode = (s_keyboard_mode + 1) % 3;
    } else if (id == 41) {
        if (len < PASSWORD_MAX) { s_password[len] = ' '; s_password[len + 1] = 0; s_message[0] = 0; }
    } else if (id == 42) {
        if (len) s_password[len - 1] = 0;
        s_message[0] = 0;
    } else if (id == 43) {
        clear_password();
        s_view = CANVAS_NETWORKS;
        s_message[0] = 0;
    } else if (id == 50) {
        s_password_visible = !s_password_visible;
    } else if (id == 51) {
        save_and_connect();
    } else if (id == 52) {
        s_view = CANVAS_NETWORKS;
        clear_password();
        s_message[0] = 0;
    }
    return APP_REDRAW_PAGE;
}

/* ---- 听书 / Listen ---- */

/* ---- 布局尺寸 / Layout ---- */

// 有正文且可排版时进入全屏跟读布局，否则保留标题与引导页。
// Full-height reading layout once text is laid out; otherwise keep the header and guidance page.
static bool reading_mode(void) {
    return s_chapter.text && !s_layout_failed && book_layout_page_count() > 0;
}

// 跟读正文的固定矩形；排版与绘制共用，避免两种状态算成不同高度。
// Fixed reading rect shared by layout and drawing, so both states cannot disagree on height.
static EpdRect reading_rect(void) {
    return (EpdRect){UI_MARGIN, LISTEN_READING_TOP, ui_content_width(),
                     UI_BAR_TOP - 8 - LISTEN_READING_TOP};
}

static EpdRect body_rect(void) {
    if (reading_mode()) return reading_rect();
    int bottom = UI_BAR_TOP - 8 - LISTEN_STATUS_H;
    return (EpdRect){UI_MARGIN, UI_CONTENT_TOP, ui_content_width(), bottom - UI_CONTENT_TOP};
}

static EpdRect status_rect(void) {
    if (reading_mode()) return ui_bar_rect(0, 1);
    return (EpdRect){UI_MARGIN, UI_BAR_TOP - 8 - LISTEN_STATUS_H, ui_content_width(), LISTEN_STATUS_H};
}

// 等待页保留底部两格大按钮；跟读页把它们收进浮层工具条。
// The waiting page keeps the two bottom cells; the reading page moves them into the overlay toolbar.
static EpdRect play_rect(void) { return ui_bar_rect(0, 2); }
static EpdRect full_rect(void) { return ui_bar_rect(1, 2); }

static EpdRect toolbar_panel(void) {
    int height = LISTEN_TOOL_HEAD_H + LISTEN_TOOL_ROWS * UI_BTN_H +
                 (LISTEN_TOOL_ROWS - 1) * UI_GAP + UI_PAD;
    return (EpdRect){UI_MARGIN - 8, UI_BAR_TOP - 8 - height, ui_content_width() + 16, height};
}

static EpdRect tool_rect(int i) {
    return ui_grid_rect(i % LISTEN_TOOL_COLS, LISTEN_TOOL_COLS, i / LISTEN_TOOL_COLS,
                        toolbar_panel().y + LISTEN_TOOL_HEAD_H, UI_BTN_H);
}

static int tool_hit(uint16_t x, uint16_t y) {
    for (int i = 0; i < LISTEN_TOOL_COUNT; ++i)
        if (ui_rect_hit(tool_rect(i), x, y)) return i;
    return -1;
}

static void update_page_cache(void) {
    size_t pages = s_chapter.text ? book_layout_page_count() : 0;
    s_listen_pages_cache = pages ? (unsigned)pages : 1;
    s_listen_page_cache = (unsigned)(s_chapter.text && s_listen_page < s_listen_pages_cache ? s_listen_page : 0);
}

static void copy_str(char* dst, size_t cap, const char* src) {
    if (!cap) return;
    if (!src) { dst[0] = 0; return; }
    size_t n = strlen(src);
    if (n >= cap) {
        n = cap - 1;
        while (n && ((unsigned char)src[n] & 0xc0) == 0x80) --n;
    }
    memcpy(dst, src, n);
    dst[n] = 0;
}

static void fit_text(char* text, int px, int width) {
    while (*text && ttf_text_width_px(px, text) > width) {
        size_t n = strlen(text) - 1;
        while (n && ((unsigned char)text[n] & 0xc0) == 0x80) --n;
        text[n] = 0;
    }
}

static void chapter_free(listen_chapter_t* chapter) {
    free(chapter->text);
    free(chapter->starts);
    memset(chapter, 0, sizeof(*chapter));
}

// 挂到统一 /state 的排版页信息来自这里。/ The unified /state layout pages come from here.
static void update_layout_state(unsigned* page_index, unsigned* page_count, void* ctx) {
    (void)ctx;
    if (page_index) *page_index = s_listen_page_cache;
    if (page_count) *page_count = s_listen_pages_cache ? s_listen_pages_cache : 1;
}

/* ---- 章节采用 / Chapter adoption ---- */

static app_redraw_t listen_adopt_chapter(void) {
    listen_chapter_t next = take_pending();
    if (!next.text) return APP_REDRAW_NONE;

    unsigned seq = next.seq;
    size_t count = next.count;
    listen_chapter_t old = s_chapter;
    bool had_layout = old.text && book_layout_page_count() > 0;
    // 新章一律按跟读矩形排版；此处 s_chapter 还是旧值，不能用 body_rect()。
    // Always lay out a new chapter with the reading rect; s_chapter is still the old value here, so body_rect() would be wrong.
    bool ok = book_layout_build(next.text, next.text_len, reading_rect(), s_listen_px);
    if (!ok) {
        bool restored = had_layout && book_layout_build(old.text, old.text_len, reading_rect(), s_listen_px);
        chapter_free(&next);
        if (!restored) {
            chapter_free(&old);
            s_chapter = (listen_chapter_t){0};
            s_listen_page = 0;
        }
        s_layout_failed = true;
        s_toolbar = false;
        update_page_cache();
        read_pico_listen_notify_error(seq, "layout", restored ? "内存不足，保留上一章" : "排版失败，请重新上传本章");
        ESP_LOGW(TAG_LISTEN, "layout failed seq=%u restored=%d", seq, restored);
        return APP_REDRAW_PAGE;
    }

    chapter_free(&old);
    s_chapter = next;
    s_listen_page = 0;
    s_sentence = 0;
    s_playing = false;
    s_follow = true;
    s_toolbar = false;
    s_text_ready = true;
    s_layout_failed = false;
    copy_str(s_font_path, sizeof(s_font_path), ttf_font_path());
    update_page_cache();
    read_pico_listen_notify_ready(seq, count);

    // 新章排好版即切到听书全屏；退出配网子视图，清掉画布状态浮层标记。
    // A laid-out chapter switches to the full-height listen view; leave provisioning and drop the canvas status overlay.
    s_screen = SCREEN_MODE_LISTEN;
    s_view = CANVAS_STATUS;
    s_show_status = false;

    ESP_LOGI(TAG_LISTEN, "chapter id=%s seq=%u sentences=%u pages=%u", s_chapter.id, seq,
             (unsigned)s_chapter.count, (unsigned)s_listen_pages_cache);
    return APP_REDRAW_PAGE;
}

/* ---- 跟随与翻页 / Follow and pagination ---- */

static bool sentence_range(size_t* start, size_t* end) {
    if (!s_chapter.text || !s_chapter.count || s_sentence >= s_chapter.count) return false;
    *start = s_chapter.starts[s_sentence];
    *end = s_sentence + 1 < s_chapter.count ? s_chapter.starts[s_sentence + 1] : s_chapter.text_len;
    return *start < *end;
}

static size_t sentence_at(size_t offset) {
    if (!s_chapter.count) return SIZE_MAX;
    size_t lo = 0, hi = s_chapter.count;
    while (lo + 1 < hi) {
        size_t mid = lo + (hi - lo) / 2;
        if (s_chapter.starts[mid] <= offset) lo = mid;
        else hi = mid;
    }
    return s_chapter.starts[lo] <= offset ? lo : SIZE_MAX;
}

// 客户端调整字号或行距：持久化后按朗读句（或当前页首）重排，并整页重绘。
// A client font/spacing change: persist it, relayout from the spoken sentence (or page start) and repaint fully.
static app_redraw_t apply_client_layout(const read_pico_listen_status_t* next) {
    bool changed = false;
    if (next->font_px) {
        int px = next->font_px < LISTEN_PX_MIN ? LISTEN_PX_MIN
               : next->font_px > LISTEN_PX_MAX ? LISTEN_PX_MAX : next->font_px;
        // 字号档位是 36..72、步长 4；客户端可能发来其他值。
        // Font sizes step by 4 from 36 to 72; a client may send anything else.
        px = LISTEN_PX_MIN + (px - LISTEN_PX_MIN + 2) / 4 * 4;
        if (px != s_listen_px) {
            s_listen_px = px;
            app_settings_set_book_px((uint8_t)px);
            changed = true;
        }
    }
    if (next->line_spacing) {
        int spacing = next->line_spacing < LISTEN_LINE_MIN ? LISTEN_LINE_MIN
                    : next->line_spacing > LISTEN_LINE_MAX ? LISTEN_LINE_MAX : next->line_spacing;
        if (spacing != s_listen_line_spacing) {
            s_listen_line_spacing = spacing;
            app_settings_set_book_line_spacing((uint8_t)spacing);
            changed = true;
        }
    }
    if (!changed) return APP_REDRAW_NONE;

    book_layout_set_line_spacing(s_listen_line_spacing);
    if (!s_chapter.text) return APP_REDRAW_NONE;

    size_t offset = book_layout_page_count() ? book_layout_page_start_offset(s_listen_page) : 0;
    size_t start = 0, end = 0;
    if (sentence_range(&start, &end)) offset = start;
    if (book_layout_build(s_chapter.text, s_chapter.text_len, reading_rect(), s_listen_px)) {
        s_listen_page = book_layout_page_for_offset(offset);
        s_layout_failed = false;
    } else {
        s_layout_failed = true;
        s_toolbar = false;
    }
    update_page_cache();
    return APP_REDRAW_FULL;
}

static app_redraw_t paint_area(app_ctx_t* ctx, EpdRect area) {
    // 先按最新状态重画整帧，再只推 area，其余像素保持不变。
    // Repaint the whole frame with the latest state, then push area only and leave other pixels alone.
    render(ctx, ctx->fb);
    s_listen_area = area;
    return APP_REDRAW_AREA;
}

static app_redraw_t apply_state(app_ctx_t* ctx, unsigned sentence, bool playing, bool can_area) {
    size_t old_start = 0, old_end = 0;
    EpdRect old_area = {0};
    bool has_old = sentence_range(&old_start, &old_end) &&
                   book_layout_range_area(s_listen_page, body_rect(), s_listen_px, old_start, old_end, &old_area);

    s_sentence = sentence;
    s_playing = playing;

    size_t new_start = 0, new_end = 0;
    EpdRect new_area = {0};
    bool has_range = sentence_range(&new_start, &new_end);
    if (has_range && book_layout_page_count()) {
        size_t target = book_layout_page_for_offset(new_start);
        if (target != s_listen_page) {
            // 只有跟随模式才自动翻页；手动翻页浏览时留在原页。
            // Auto page only while following; manual browsing stays on its page.
            if (s_follow) {
                s_listen_page = target;
                update_page_cache();
                return s_toolbar ? APP_REDRAW_NONE : APP_REDRAW_PAGE;
            }
        } else if (!s_follow) {
            // 朗读句回到当前页时恢复跟随；随后的局部刷新会去掉“点此回去”并高亮该句。
            // The reading sentence is back on this page: resume following; the area refresh below clears the hint and highlights it.
            s_follow = true;
        }
    }
    // 工具条打开时不局部刷新，收起时整页重绘最新状态。
    // While the toolbar is open, defer repainting; closing it redraws the latest state.
    if (s_toolbar) return APP_REDRAW_NONE;
    if (!can_area) return APP_REDRAW_PAGE;

    bool has_new = has_range &&
                   book_layout_range_area(s_listen_page, body_rect(), s_listen_px, new_start, new_end, &new_area);

    EpdRect area = reading_mode() ? status_rect() : ui_rect_union(status_rect(), play_rect());
    if (has_old) area = ui_rect_union(area, old_area);
    if (has_new) area = ui_rect_union(area, new_area);
    return paint_area(ctx, area);
}

static app_redraw_t listen_turn_page(int dir) {
    size_t pages = book_layout_page_count();
    if (!pages) return APP_REDRAW_NONE;
    size_t target = s_listen_page;
    if (dir > 0 && s_listen_page + 1 < pages) target = s_listen_page + 1;
    else if (dir < 0 && s_listen_page) target = s_listen_page - 1;
    if (target == s_listen_page) return APP_REDRAW_NONE;
    s_listen_page = target;
    s_toolbar = false;
    // 手动翻到朗读句所在页时恢复跟随，否则停在手动浏览状态。
    // Turning onto the page holding the reading sentence resumes following; otherwise stay in manual browsing.
    s_follow = s_chapter.text && s_chapter.count && s_sentence < s_chapter.count &&
               book_layout_page_count() &&
               book_layout_page_for_offset(s_chapter.starts[s_sentence]) == target;
    update_page_cache();
    return APP_REDRAW_PAGE;
}

// 字号步进：持久化后按同一页起点重排；失败回到异常页。
// Step the font size, persist it and relayout from the same page start; failure falls back to the error page.
static app_redraw_t change_px(int delta) {
    if (!s_chapter.text) return APP_REDRAW_NONE;
    int next = s_listen_px + delta;
    if (next < LISTEN_PX_MIN) next = LISTEN_PX_MIN;
    if (next > LISTEN_PX_MAX) next = LISTEN_PX_MAX;
    if (next == s_listen_px) return APP_REDRAW_NONE;
    size_t offset = book_layout_page_count() ? book_layout_page_start_offset(s_listen_page) : 0;
    s_listen_px = next;
    app_settings_set_book_px((uint8_t)s_listen_px);
    read_pico_listen_note_layout((uint8_t)s_listen_px, (uint8_t)s_listen_line_spacing);
    if (book_layout_build(s_chapter.text, s_chapter.text_len, reading_rect(), s_listen_px)) {
        s_listen_page = book_layout_page_for_offset(offset);
        s_layout_failed = false;
    } else {
        s_layout_failed = true;
        s_toolbar = false;
    }
    update_page_cache();
    return APP_REDRAW_PAGE;
}

// 当前倍速在档位表中的最近位置。/ Nearest slot for the current rate in the level table.
static int rate_index(uint16_t rate) {
    int best = 0;
    int best_diff = INT_MAX;
    for (int i = 0; i < (int)(sizeof(kListenRates) / sizeof(kListenRates[0])); ++i) {
        int diff = (int)kListenRates[i] - (int)rate;
        if (diff < 0) diff = -diff;
        if (diff < best_diff) {
            best = i;
            best_diff = diff;
            if (!diff) break;
        }
    }
    return best;
}

// 倍速步进：本地先采用，通知播放端后再局部刷新浮层面板。
// Step the rate: adopt it locally, tell the player, then refresh only the overlay panel.
static app_redraw_t change_rate(app_ctx_t* ctx, int delta) {
    if (!s_connected) return APP_REDRAW_NONE;
    int index = rate_index(s_listen_rate_x100) + delta;
    if (index < 0 || index >= (int)(sizeof(kListenRates) / sizeof(kListenRates[0])))
        return APP_REDRAW_NONE;
    uint16_t rate = kListenRates[index];
    if (rate == s_listen_rate_x100) return APP_REDRAW_NONE;
    if (!read_pico_listen_send_rate(rate)) return APP_REDRAW_NONE;
    s_listen_rate_x100 = rate;
    return paint_area(ctx, toolbar_panel());
}

static app_redraw_t resume_follow(app_ctx_t* ctx) {
    s_follow = true;
    size_t target = s_listen_page;
    if (s_chapter.text && s_chapter.count && s_sentence < s_chapter.count && book_layout_page_count())
        target = book_layout_page_for_offset(s_chapter.starts[s_sentence]);
    if (target != s_listen_page) {
        s_listen_page = target;
        update_page_cache();
        return APP_REDRAW_PAGE;
    }
    return paint_area(ctx, status_rect());
}

// 点正文：命中句子只发 tap，高亮等播放端下一次 state。
// Tap the body: send tap for the hit sentence and wait for the next player state to move the highlight.
static app_redraw_t tap_body(app_ctx_t* ctx, uint16_t x, uint16_t y) {
    if (!s_chapter.text || !book_layout_page_count()) return APP_REDRAW_NONE;
    size_t offset = book_layout_offset_at(s_listen_page, body_rect(), x, y);
    if (offset == SIZE_MAX) return APP_REDRAW_NONE;
    size_t index = sentence_at(offset);
    if (index == SIZE_MAX || index >= s_chapter.count) return APP_REDRAW_NONE;
    if (!read_pico_listen_send_tap((unsigned)index)) return APP_REDRAW_NONE;
    bool was_follow = s_follow;
    s_follow = true;
    return was_follow ? APP_REDRAW_NONE : paint_area(ctx, status_rect());
}

/* ---- 听书绘制 / Listen painting ---- */

static const char* subtitle_text(void) {
    static char text[200];
    if (s_chapter.text) {
        if (s_chapter.book_title[0] && s_chapter.title[0])
            snprintf(text, sizeof(text), "%s · %s", s_chapter.book_title, s_chapter.title);
        else if (s_chapter.title[0]) copy_str(text, sizeof(text), s_chapter.title);
        else if (s_chapter.book_title[0]) copy_str(text, sizeof(text), s_chapter.book_title);
        else snprintf(text, sizeof(text), "第 %u 节", s_chapter.index);
        fit_text(text, UI_PX_SUB, ui_content_width());
        return text;
    }
    if (!s_listen_started) return "听书服务未启用";
    return "Mac 播放，屏幕跟读";
}

static void draw_guidance(uint8_t* fb) {
    int y = UI_CONTENT_TOP + 60;
    if (!s_listen_started) {
        char line[64];
        ui_text(fb, UI_MARGIN, y, UI_PX_LABEL, "听书服务未启动", EPD_DRAW_ALIGN_LEFT, false);
        snprintf(line, sizeof(line), "%s", esp_err_to_name(s_listen_error));
        ui_text(fb, UI_MARGIN, y + 70, UI_PX_CAPTION, line, EPD_DRAW_ALIGN_LEFT, false);
        return;
    }
    if (!s_listen_status.network_ready) {
        char line[96];
        ui_text(fb, UI_MARGIN, y, UI_PX_LABEL, "正在连接 WiFi…", EPD_DRAW_ALIGN_LEFT, false);
        snprintf(line, sizeof(line), "%s", s_listen_status.wifi_ssid[0] ? s_listen_status.wifi_ssid : "已保存网络");
        ui_text(fb, UI_MARGIN, y + 70, UI_PX_CAPTION, line, EPD_DRAW_ALIGN_LEFT, false);
        return;
    }
    if (!s_listen_status.connected) {
        ui_text(fb, UI_MARGIN, y, UI_PX_LABEL, "等待 Mac 连接", EPD_DRAW_ALIGN_LEFT, false);
        ui_text(fb, UI_MARGIN, y + 70, UI_PX_CAPTION, "设备地址", EPD_DRAW_ALIGN_LEFT, false);
        ui_text(fb, UI_MARGIN, y + 116, UI_PX_VALUE, s_listen_status.url[0] ? s_listen_status.url : s_listen_status.ip,
                EPD_DRAW_ALIGN_LEFT, false);
        return;
    }
    ui_text(fb, UI_MARGIN, y, UI_PX_LABEL, "已连接，等待选择书籍", EPD_DRAW_ALIGN_LEFT, false);
    ui_text(fb, UI_MARGIN, y + 70, UI_PX_CAPTION, "设备地址", EPD_DRAW_ALIGN_LEFT, false);
    ui_text(fb, UI_MARGIN, y + 116, UI_PX_VALUE, s_listen_status.url[0] ? s_listen_status.url : s_listen_status.ip,
            EPD_DRAW_ALIGN_LEFT, false);
}

static void draw_body(uint8_t* fb) {
    if (!s_chapter.text) {
        draw_guidance(fb);
        return;
    }
    if (s_layout_failed || !book_layout_page_count()) {
        ui_text(fb, UI_MARGIN, UI_CONTENT_TOP + 60, UI_PX_LABEL, "排版失败", EPD_DRAW_ALIGN_LEFT, false);
        ui_text(fb, UI_MARGIN, UI_CONTENT_TOP + 130, UI_PX_CAPTION,
                "请等待播放端重新上传本章。", EPD_DRAW_ALIGN_LEFT, false);
        return;
    }
    size_t mark_start = 0, mark_end = 0;
    if (sentence_range(&mark_start, &mark_end))
        book_layout_draw_page_marked(fb, s_listen_page, body_rect(), s_listen_px, mark_start, mark_end);
    else
        book_layout_draw_page_marked(fb, s_listen_page, body_rect(), s_listen_px, 0, 0);
}

static void status_line(char* out, size_t cap) {
    const char* prefix = "";
    if (s_timeout) prefix = "连接超时 · ";
    else if (!s_connected) prefix = "已断开 · ";
    if (!s_listen_started) {
        snprintf(out, cap, "听书服务未启动");
        return;
    }
    if (s_layout_failed) {
        snprintf(out, cap, "%s排版失败，请重新上传本章", prefix);
        return;
    }
    if (!s_chapter.text) {
        if (!s_listen_status.network_ready) snprintf(out, cap, "正在连接 WiFi…");
        else if (!s_connected) snprintf(out, cap, "等待 Mac 连接");
        else snprintf(out, cap, "已连接，等待选择书籍");
        return;
    }
    if (!s_text_ready) {
        snprintf(out, cap, "%s正在排版…", prefix);
        return;
    }
    if (!s_follow) {
        snprintf(out, cap, "%s正在读第 %u 页 · 点此回去", prefix, (unsigned)s_listen_page + 1);
        return;
    }
    snprintf(out, cap, "%s第 %u/%u 页 · %s %u/%u", prefix, (unsigned)s_listen_page + 1,
             (unsigned)s_listen_pages_cache, s_playing ? "正在朗读" : "已暂停",
             (unsigned)s_sentence + 1, (unsigned)s_chapter.count);
}

static void draw_status(uint8_t* fb) {
    char text[192];
    status_line(text, sizeof(text));
    bool tappable = reading_mode() && !s_follow;
    int px = tappable ? UI_PX_BTN : UI_PX_CAPTION;
    int width = reading_mode() ? status_rect().width : ui_content_width();
    fit_text(text, px, width - 2 * UI_PAD);
    if (tappable) {
        ui_draw_button(fb, status_rect(), text, false);
    } else {
        ui_text_vc(fb, UI_MARGIN, status_rect().y + status_rect().height / 2,
                   px, text, EPD_DRAW_ALIGN_LEFT, false);
    }
}

static const char* tool_label(int i) {
    switch (i) {
        case 0: return s_playing ? "暂停" : "播放";
        case 1: return "重绘";
        case 2: return "字号 −";
        case 3: return "字号 +";
        case 4: return "倍速 −";
        default: return "倍速 +";
    }
}

// 面板说明行只显示数字部分，乘号单独拼，和配套端的档位文案一致。
// The panel line shows only the number; the multiplier sign is appended to match companion labels.
static const char* rate_label(void) {
    static char text[8];
    if (!listen_payload_rate_text(s_listen_rate_x100, text, sizeof(text)))
        snprintf(text, sizeof(text), "1.0");
    return text;
}

// 浮层面板画在状态栏上方；整块先刷白，避免正文透色。
// The overlay panel sits above the status bar; wipe it first so body text cannot show through.
static void draw_toolbar(uint8_t* fb) {
    EpdRect panel = toolbar_panel();
    ui_clear_rect_fast(fb, (EpdRect){panel.x, panel.y - 16, panel.width, panel.height + 16});
    epd_fill_rect((EpdRect){panel.x, panel.y - 16, panel.width, 8}, UI_GRAY_LIGHT, fb);
    ui_hairline(fb, panel.y - 8, panel.x, panel.width, UI_GRAY_BLACK);

    char line[200];
    copy_str(line, sizeof(line), subtitle_text());
    fit_text(line, UI_PX_CAPTION, panel.width - 2 * UI_PAD);
    ui_text(fb, UI_MARGIN, panel.y + 8, UI_PX_CAPTION, line, EPD_DRAW_ALIGN_LEFT, false);
    ui_text(fb, UI_MARGIN, panel.y + 42, UI_PX_CAPTION,
            "KEY1 上页 / KEY2 播放暂停 / KEY3 下页", EPD_DRAW_ALIGN_LEFT, false);
    snprintf(line, sizeof(line), "长按正文或点状态栏收起 · 字号 %d px · %s×", s_listen_px, rate_label());
    ui_text(fb, UI_MARGIN, panel.y + 76, UI_PX_CAPTION, line, EPD_DRAW_ALIGN_LEFT, false);
    for (int i = 0; i < LISTEN_TOOL_COUNT; ++i)
        ui_draw_button(fb, tool_rect(i), tool_label(i), false);
}

static void listen_render(app_ctx_t* ctx, uint8_t* fb) {
    (void)ctx;
    ui_clear_page(fb);
    if (reading_mode()) {
        draw_body(fb);
        draw_status(fb);
        if (s_toolbar) draw_toolbar(fb);
        ui_draw_menu_handle(fb, false);
        return;
    }
    ui_draw_header(fb, "听书", subtitle_text());
    draw_body(fb);
    draw_status(fb);
    ui_draw_button(fb, play_rect(), s_playing ? "暂停" : "播放", false);
    ui_draw_button(fb, full_rect(), "重绘", false);
    ui_draw_menu_handle(fb, false);
}

/* ---- 听书输入 / Listen input ---- */

static app_redraw_t tool_action(app_ctx_t* ctx, int id) {
    switch (id) {
        case 0:
            (void)read_pico_listen_send_control("toggle");
            return APP_REDRAW_NONE;
        case 1:
            // 收起工具条后整屏 GC16，清掉正文残影。
            // Close the toolbar and force a full GC16 to clear text ghosting.
            s_toolbar = false;
            return APP_REDRAW_FULL;
        case 2:
            return change_px(-4);
        case 3:
            return change_px(4);
        case 4:
            return change_rate(ctx, -1);
        default:
            return change_rate(ctx, 1);
    }
}

static app_redraw_t listen_gesture(app_ctx_t* ctx, const ui_gesture_event_t* ev) {
    if (ev->type == UI_GESTURE_LONG_PRESS) {
        if (reading_mode() && ui_rect_hit(body_rect(), ev->x0, ev->y0)) {
            s_toolbar = !s_toolbar;
            return APP_REDRAW_PAGE;
        }
        return APP_REDRAW_NONE;
    }
    if (ev->type == UI_GESTURE_TAP) {
        if (s_toolbar) {
            int id = tool_hit(ev->x, ev->y);
            if (id >= 0) return tool_action(ctx, id);
            // 点面板空白保持打开，点面板外收起并整页重绘。
            // Taps on blank panel space keep it open; taps outside close it and repaint the page.
            if (ui_rect_hit(toolbar_panel(), ev->x, ev->y)) return APP_REDRAW_NONE;
            s_toolbar = false;
            return APP_REDRAW_PAGE;
        }
        if (!reading_mode()) {
            if (ui_rect_hit(play_rect(), ev->x, ev->y)) {
                (void)read_pico_listen_send_control("toggle");
                return APP_REDRAW_NONE;
            }
            if (ui_rect_hit(full_rect(), ev->x, ev->y)) return APP_REDRAW_FULL;
        }
        if (reading_mode() && ui_rect_hit(status_rect(), ev->x, ev->y)) {
            if (!s_follow) return resume_follow(ctx);
            s_toolbar = true;
            return APP_REDRAW_PAGE;
        }
        if (reading_mode() && ui_rect_hit(body_rect(), ev->x, ev->y))
            return tap_body(ctx, ev->x, ev->y);
        return APP_REDRAW_NONE;
    }
    if (s_toolbar) return APP_REDRAW_NONE;
    if (ev->type == UI_GESTURE_SWIPE_L) return listen_turn_page(1);
    if (ev->type == UI_GESTURE_SWIPE_R) return listen_turn_page(-1);
    return APP_REDRAW_NONE;
}

/* ---- 生命周期与调度 / Lifecycle and dispatch ---- */

static void listen_reset(void) {
    book_layout_free();
    chapter_free(&s_chapter);
    chapter_free(&s_pending);
    s_pending_ready = false;
    s_listen_started = false;
    s_listen_error = ESP_OK;
    memset(&s_listen_status, 0, sizeof(s_listen_status));
    s_listen_page = s_sentence = 0;
    s_seen_layout_seq = 0;
    s_listen_rate_x100 = LISTEN_RATE_X100_DEFAULT;
    s_playing = s_follow = s_text_ready = s_connected = s_timeout = false;
    s_layout_failed = false;
    s_toolbar = false;
    s_listen_page_cache = 0;
    s_listen_pages_cache = 1;
    s_font_path[0] = 0;
    s_listen_area = (EpdRect){0};
    s_listen_poll_ms = 0;
}

static void canvas_enter(app_ctx_t* ctx) {
    (void)ctx;
    if (!s_frame_lock) s_frame_lock = xSemaphoreCreateMutex();
    if (!s_listen_lock) s_listen_lock = xSemaphoreCreateMutex();
    s_frame_bytes = (size_t)epd_width() * (size_t)epd_height() / 2;
    if (!s_pages[0]) s_pages[0] = heap_caps_malloc(s_frame_bytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!s_scratch) s_scratch = heap_caps_malloc(s_frame_bytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);

    s_page_count = 1;
    s_current_page = 0;
    s_frame_seq = s_seen_seq = 0;
    s_last_ms = 0;
    s_show_status = true;
    s_poll_ms = 0;
    s_has_saved_frame = canvas_persist_has_frame();
    memset(&s_status, 0, sizeof(s_status));
    s_view = CANVAS_STATUS;
    s_scan_pending = false;
    clear_password();

    s_screen = SCREEN_MODE_CANVAS;
    s_image_pending = false;
    listen_reset();
    s_listen_px = app_settings_book_px();
    if (s_listen_px < LISTEN_PX_MIN || s_listen_px > LISTEN_PX_MAX) s_listen_px = 48;
    s_listen_line_spacing = app_settings_book_line_spacing();
    if (s_listen_line_spacing < LISTEN_LINE_MIN || s_listen_line_spacing > LISTEN_LINE_MAX)
        s_listen_line_spacing = LISTEN_LINE_DEFAULT;
    book_layout_set_line_spacing(s_listen_line_spacing);
    s_follow = true;

    // 只在开机后的首次进页恢复；之后从菜单进出仍先显示状态页。多页只恢复收到时带保留的那一页。
    // Restore only on the first entry after boot; later menu entries still start on the status view.
    // A multi-page set restores only the page that carried the retain header when received.
    if (!s_boot_restore_done) {
        s_boot_restore_done = true;
        if (s_pages[0] &&
            canvas_persist_load(s_pages[0], s_frame_bytes, epd_width(), epd_height()) == ESP_OK) {
            s_frame_seq = s_seen_seq = 1;
            s_show_status = false;
            ESP_LOGI(TAG, "restored persisted frame");
        } else {
            s_has_saved_frame = false;
        }
    }

    start_preferred_service();
}

static void canvas_exit(app_ctx_t* ctx) {
    // 先停服务：画布停止会先停 HTTP、解绑听书路由，之后才能释放正文与版面。
    // Stop first: canvas stop tears down HTTP and detaches listen routes before text and layout are freed.
    read_pico_canvas_stop();
    book_layout_free();
    // 其他页面沿用默认行距，不继承听书页的选择。
    // Other pages keep the default spacing and never inherit the listen page choice.
    book_layout_set_line_spacing(LISTEN_LINE_DEFAULT);
    chapter_free(&s_chapter);
    chapter_free(&s_pending);
    s_pending_ready = false;
    if (s_listen_lock) {
        vSemaphoreDelete(s_listen_lock);
        s_listen_lock = NULL;
    }
    if (s_frame_lock) {
        xSemaphoreTake(s_frame_lock, portMAX_DELAY);
        for (size_t i = 0; i < READ_PICO_CANVAS_MAX_PAGES; ++i) {
            free(s_pages[i]);
            s_pages[i] = NULL;
        }
        xSemaphoreGive(s_frame_lock);
        vSemaphoreDelete(s_frame_lock);
        s_frame_lock = NULL;
    } else {
        for (size_t i = 0; i < READ_PICO_CANVAS_MAX_PAGES; ++i) {
            free(s_pages[i]);
            s_pages[i] = NULL;
        }
    }
    free(s_scratch);
    s_scratch = NULL;
    s_page_count = 1;
    s_current_page = 0;
    s_frame_seq = s_seen_seq = 0;
    s_show_status = true;
    s_has_saved_frame = false;
    s_configured = false;
    s_service_started = false;
    s_start_error = ESP_OK;
    s_view = CANVAS_STATUS;
    s_screen = SCREEN_MODE_CANVAS;
    s_image_pending = false;
    listen_reset();
    clear_password();
    guard_draw_result(ctx->hl, update_display_white(ctx->hl));
}

// 卡失效后主循环马上回退字体并重绘；先清布局，下一轮按新字体重建。
// After media loss the loop falls back fonts and redraws; clear the layout and rebuild on the next tick.
static void canvas_media_lost(app_ctx_t* ctx) {
    (void)ctx;
    book_layout_free();
    s_font_path[0] = 0;
    s_listen_page = 0;
    s_layout_failed = false;
    s_toolbar = false;
    update_page_cache();
}

/* ---- 轮询 / Polling ---- */

static bool status_changed(const read_pico_canvas_status_t* a, const read_pico_canvas_status_t* b) {
    return a->mode != b->mode || a->wifi_configured != b->wifi_configured ||
           a->network_ready != b->network_ready || a->mdns_started != b->mdns_started ||
           a->frames != b->frames || a->failures != b->failures ||
           a->last_upload_ms != b->last_upload_ms || a->last_error != b->last_error ||
           strcmp(a->ssid, b->ssid) || strcmp(a->wifi_ssid, b->wifi_ssid) ||
           strcmp(a->ip, b->ip) || strcmp(a->url, b->url);
}

// 扫描放在独立一轮，先让“正在扫描”的提示上屏。
// Scan in a separate tick so the scanning notice is presented first.
static app_redraw_t provisioning_tick(app_ctx_t* ctx) {
    if (s_view != CANVAS_NETWORKS || !s_scan_pending || ctx->consumed) {
        return APP_REDRAW_NONE;
    }
    s_scan_pending = false;
    s_network_count = s_network_page = 0;
    esp_err_t err = read_pico_net_scan_wifi(s_networks, &s_network_count);
    if (err != ESP_OK) {
        s_network_count = 0;
        snprintf(s_message, sizeof(s_message), "扫描失败，请点重新扫描");
    } else if (!s_network_count) {
        snprintf(s_message, sizeof(s_message), "未发现网络，请靠近路由器后重扫");
    } else {
        s_message[0] = 0;
    }
    return APP_REDRAW_PAGE;
}

// 听书侧的周期刷新：跟进 state、重建字体、更新页脚。
// Periodic listen refresh: follow state, rebuild fonts, update the footer.
static app_redraw_t listen_tick_ui(app_ctx_t* ctx, app_redraw_t redraw) {
    if (!s_listen_started) return redraw;

    read_pico_listen_status_t next;
    read_pico_listen_get_status(&next);
    bool rate_changed = next.rate_x100 && next.rate_x100 != s_listen_rate_x100;
    if (rate_changed) s_listen_rate_x100 = next.rate_x100;
    bool network_changed = next.network_ready != s_listen_status.network_ready ||
                           strcmp(next.ip, s_listen_status.ip) != 0 ||
                           strcmp(next.url, s_listen_status.url) != 0 ||
                           strcmp(next.wifi_ssid, s_listen_status.wifi_ssid) != 0;
    s_listen_status = next;

    // 客户端布局消息：先应用到正文与设置，再把夹紧后的值回写组件记录。
    // Client layout message: apply to text and settings, then report the clamped values back to the component.
    if (next.layout_seq != s_seen_layout_seq) {
        s_seen_layout_seq = next.layout_seq;
        app_redraw_t applied = apply_client_layout(&next);
        if (applied != APP_REDRAW_NONE) redraw = applied;
        read_pico_listen_note_layout((uint8_t)s_listen_px, (uint8_t)s_listen_line_spacing);
    }

    // 字体路径变化或卡失效后重建；保留当前页起点。跟读页按全屏矩形重排。
    // Rebuild after a font path change or media loss, keeping the current page start; the reading layout uses the full-height rect.
    if (s_chapter.text && (!s_font_path[0] || strcmp(s_font_path, ttf_font_path()) != 0)) {
        size_t offset = book_layout_page_count() ? book_layout_page_start_offset(s_listen_page) : 0;
        bool ok = book_layout_build(s_chapter.text, s_chapter.text_len, reading_rect(), s_listen_px);
        copy_str(s_font_path, sizeof(s_font_path), ttf_font_path());
        if (ok) {
            s_listen_page = book_layout_page_for_offset(offset);
            s_layout_failed = false;
        } else {
            s_layout_failed = true;
        }
        update_page_cache();
        if (redraw == APP_REDRAW_NONE) redraw = APP_REDRAW_PAGE;
    }

    bool footer_changed = network_changed;
    if (s_listen_status.connected != s_connected) {
        s_connected = s_listen_status.connected;
        footer_changed = true;
    }
    if (s_listen_status.text_ready != s_text_ready) {
        s_text_ready = s_listen_status.text_ready;
        footer_changed = true;
    }
    bool timed_out = s_connected && s_listen_status.last_rx_ms > 0 &&
                     ctx->now_ms - s_listen_status.last_rx_ms > LISTEN_TIMEOUT_MS;
    if (timed_out != s_timeout) {
        s_timeout = timed_out;
        footer_changed = true;
    }

    if (s_text_ready && s_listen_status.sentences && s_listen_status.sentence < s_listen_status.sentences &&
        (s_listen_status.sentence != s_sentence || s_listen_status.playing != s_playing)) {
        app_redraw_t result = apply_state(ctx, s_listen_status.sentence, s_listen_status.playing,
                                          redraw == APP_REDRAW_NONE);
        if (result != APP_REDRAW_NONE) redraw = result;
    }

    // 外部倍速变化而工具条正开着时，只推浮层面板，避免整页闪屏。
    // When the rate changes externally while the toolbar is open, push only the panel instead of flashing the page.
    if (rate_changed && s_toolbar && redraw == APP_REDRAW_NONE)
        redraw = paint_area(ctx, toolbar_panel());

    if (redraw == APP_REDRAW_NONE && footer_changed && !s_toolbar) {
        if (!reading_mode()) return APP_REDRAW_PAGE;
        redraw = paint_area(ctx, status_rect());
    }
    return redraw;
}

static app_redraw_t canvas_tick(app_ctx_t* ctx) {
    // 配网子视图先扫描；其余轮询让路。
    // The provisioning sub-view scans first; other polling yields.
    if (s_screen == SCREEN_MODE_CANVAS && s_view != CANVAS_STATUS) return provisioning_tick(ctx);

    if (s_service_started) read_pico_canvas_service_poll();
    if (s_listen_started && (s_listen_poll_ms == 0 || ctx->now_ms - s_listen_poll_ms >= LISTEN_POLL_MS)) {
        s_listen_poll_ms = ctx->now_ms;
        read_pico_listen_service_poll();
    }

    app_redraw_t redraw = APP_REDRAW_NONE;

    // 图片到达：自动切回画布并上屏；听书浮层收起，章节缓冲保留。
    // Image arrival: switch back to canvas and present; close the listen overlay but keep the chapter buffer.
    if (s_image_pending) {
        s_image_pending = false;
        if (s_screen != SCREEN_MODE_CANVAS) {
            s_screen = SCREEN_MODE_CANVAS;
            s_view = CANVAS_STATUS;
            s_toolbar = false;
            s_show_status = false;
        }
    }

    unsigned seq = s_frame_seq;
    if (seq != s_seen_seq) {
        s_seen_seq = seq;
        s_show_status = false;
        ESP_LOGI(TAG, "present frame %u decode=%lldms", seq, (long long)s_last_ms);
        return APP_REDRAW_FULL;
    }

    // 新章节排好版后自动切到听书；失败时保留上一章继续显示当前模式。
    // A laid-out chapter switches to listen; on failure the previous chapter stays on the current mode.
    if (s_pending_ready) {
        app_redraw_t adopted = listen_adopt_chapter();
        if (adopted != APP_REDRAW_NONE) redraw = adopted;
    }

    if (s_screen == SCREEN_MODE_CANVAS) {
        // 画布模式下播放端仍在推进已缓冲的章节时切回听书。
        // While showing canvas, a player that keeps advancing the buffered chapter brings listening back.
        read_pico_listen_status_t ls;
        read_pico_listen_get_status(&ls);
        if (s_chapter.text && ls.playing && ls.sentences &&
            (ls.sentence != s_sentence || !s_playing)) {
            s_screen = SCREEN_MODE_LISTEN;
            s_view = CANVAS_STATUS;
            s_show_status = false;
            if (redraw == APP_REDRAW_NONE) redraw = APP_REDRAW_PAGE;
        }
    }

    if (ctx->consumed) return redraw;

    if (s_screen == SCREEN_MODE_LISTEN) {
        return listen_tick_ui(ctx, redraw);
    }

    // 联网就绪前按 250 ms 刷新状态，连上后回到 1 s。
    // Refresh status every 250 ms until the network is ready, then back to 1 s.
    int64_t poll_interval = s_status.network_ready ? CANVAS_POLL_MS : CANVAS_CONNECT_POLL_MS;
    if (ctx->now_ms - s_poll_ms < poll_interval) return redraw;
    s_poll_ms = ctx->now_ms;
    read_pico_canvas_status_t next;
    read_pico_canvas_get_status(&next);
    bool changed = status_changed(&s_status, &next);
    s_status = next;
    if (changed && s_show_status) return APP_REDRAW_PAGE;
    return redraw;
}

/* ---- 绘制与输入 / Painting and input ---- */

static void render(app_ctx_t* ctx, uint8_t* fb) {
    if (s_screen == SCREEN_MODE_LISTEN) listen_render(ctx, fb);
    else canvas_render(ctx, fb);
}

static app_redraw_t canvas_gesture(app_ctx_t* ctx, const ui_gesture_event_t* ev) {
    if (s_screen == SCREEN_MODE_LISTEN) return listen_gesture(ctx, ev);
    if (s_view == CANVAS_STATUS) {
        if (ev->type == UI_GESTURE_SWIPE_L || ev->type == UI_GESTURE_SWIPE_R) {
            if (!s_frame_seq || s_page_count <= 1) return APP_REDRAW_NONE;
            int delta = ev->type == UI_GESTURE_SWIPE_L ? 1 : -1;
            if (!canvas_turn_page(delta)) return APP_REDRAW_NONE;
            s_show_status = false;
            return APP_REDRAW_FULL;
        }
        if (ev->type != UI_GESTURE_TAP) return APP_REDRAW_NONE;
        return status_action(ctx, status_hit(ev->x0, ev->y0), ev->x0, ev->y0);
    }
    if (ev->type != UI_GESTURE_TAP) return APP_REDRAW_NONE;
    if (s_view == CANVAS_NETWORKS) return network_action(network_hit(ev->x0, ev->y0));
    return password_action(ctx, password_hit(ev->x0, ev->y0));
}

// KEY1/KEY3 翻页；KEY2 在画面与状态间切换，长按交给菜单。听书模式改走听书按键。
// KEY1/KEY3 turn pages; KEY2 toggles image and status, and a hold opens the menu. Listen mode has its own keys.
static app_redraw_t canvas_key(app_ctx_t* ctx, int key) {
    (void)ctx;
    if (s_screen == SCREEN_MODE_LISTEN) {
        if (key == UI_KEY_1) return listen_turn_page(-1);
        if (key == UI_KEY_3) return listen_turn_page(1);
        if (key == UI_KEY_2) {
            (void)read_pico_listen_send_control("toggle");
            return APP_REDRAW_NONE;
        }
        return APP_REDRAW_NONE;
    }
    if (s_view != CANVAS_STATUS) {
        if (key == UI_KEY_1) {
            return_to_status();
            return APP_REDRAW_FULL;
        }
        return APP_REDRAW_NONE;
    }
    if (key == UI_KEY_2) {
        if (!s_frame_seq) return APP_REDRAW_NONE;
        s_show_status = !s_show_status;
        return s_show_status ? APP_REDRAW_PAGE : APP_REDRAW_FULL;
    }
    if (key != UI_KEY_1 && key != UI_KEY_3) return APP_REDRAW_NONE;
    if (!s_frame_seq) return APP_REDRAW_NONE;
    int delta = key == UI_KEY_1 ? -1 : 1;
    if (!canvas_turn_page(delta)) {
        // 单页或到边界时把画面露出来即可。/ Single page or an edge just reveals the image.
        if (s_show_status) {
            s_show_status = false;
            return APP_REDRAW_FULL;
        }
        return APP_REDRAW_NONE;
    }
    s_show_status = false;
    return APP_REDRAW_FULL;
}

static app_redraw_t canvas_key_long(app_ctx_t* ctx, int key) {
    if (key != UI_KEY_2) return APP_REDRAW_NONE;
    // 打开系统菜单前先收起听书浮层，返回后整页重绘。
    // Close the listen overlay before opening the system menu; the return redraws the page.
    s_toolbar = false;
    ctx->request_menu = true;
    return APP_REDRAW_NONE;
}

static EpdRect area_hint(app_ctx_t* ctx) {
    (void)ctx;
    if (s_screen != SCREEN_MODE_LISTEN) return (EpdRect){0};
    return s_listen_area;
}

const app_desc_t app_canvas = {
    .title = "无线屏幕",
    .detail = "传图 / 看板 / 听书",
    .enter_full = true,
    .owns_keys = true,
    .blocks_idle_sleep = true,
    .on_enter = canvas_enter,
    .on_exit = canvas_exit,
    .on_media_lost = canvas_media_lost,
    .render = render,
    .on_tick = canvas_tick,
    .on_key = canvas_key,
    .on_key_long = canvas_key_long,
    .on_gesture = canvas_gesture,
    .area_hint = area_hint,
};
