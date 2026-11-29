/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：听书页。经 read_pico_listen 接收播放端推来的单章文字与当前句，用
 * book_layout 排版并整句反白；跟随播放自动翻页，手动翻页后停住，点句把序号
 * 发回播放端。页面不保存书、不播放音频、不写闪存。
 *
 * English: Listen page. Receives one chapter and the current sentence from the
 * player through read_pico_listen, paginates with book_layout and reverses the
 * whole current sentence. It follows playback, stops on manual page turns and
 * sends a tapped sentence index back to the player. It stores no book, plays no
 * audio and writes no flash.
 *
 * 冻结：render 只绘制；离页先停听书服务再释放正文；未配网只给引导，不开热点。
 * Frozen: render paints only; exit stops the listen service before freeing text;
 * unprovisioned devices get guidance, never a hotspot fallback.
 */
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "app.h"
#include "book_layout.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "read_pico_listen.h"
#include "settings.h"
#include "ttf_font.h"
#include "ui_gesture.h"
#include "ui_kit.h"
#include "ui_menu.h"

static const char* TAG = "listen_page";

#define LISTEN_PX_MIN 36
#define LISTEN_PX_MAX 72
#define LISTEN_STATUS_H 52
#define LISTEN_POLL_MS 1000
#define LISTEN_TIMEOUT_MS 15000
#define PSRAM_CAPS (MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT)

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

static listen_chapter_t s_active;
static listen_chapter_t s_pending;
static bool s_pending_ready;
static SemaphoreHandle_t s_lock;

static bool s_service_started;
static esp_err_t s_start_error;
static read_pico_listen_status_t s_status;
static bool s_configured;
static int s_px;
static size_t s_page;
static size_t s_sentence;
static bool s_playing;
static bool s_follow;
static bool s_text_ready;
static bool s_connected;
static bool s_timeout;
static bool s_layout_failed;
static volatile unsigned s_page_cache;
static volatile unsigned s_pages_cache = 1;
static char s_font_path[192];
static EpdRect s_area;
static int64_t s_poll_ms;

static void render(app_ctx_t* ctx, uint8_t* fb);

/* ---- 布局尺寸 / Layout ---- */

static EpdRect body_rect(void) {
    int bottom = UI_BAR_TOP - 8 - LISTEN_STATUS_H;
    return (EpdRect){UI_MARGIN, UI_CONTENT_TOP, ui_content_width(), bottom - UI_CONTENT_TOP};
}

static EpdRect status_rect(void) {
    return (EpdRect){UI_MARGIN, UI_BAR_TOP - 8 - LISTEN_STATUS_H, ui_content_width(), LISTEN_STATUS_H};
}

static EpdRect play_rect(void) { return ui_bar_rect(0, 2); }
static EpdRect full_rect(void) { return ui_bar_rect(1, 2); }

static void update_page_cache(void) {
    size_t pages = s_active.text ? book_layout_page_count() : 0;
    s_pages_cache = pages ? (unsigned)pages : 1;
    s_page_cache = (unsigned)(s_active.text && s_page < s_pages_cache ? s_page : 0);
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

static void update_layout_state(unsigned* page_index, unsigned* page_count, void* ctx) {
    (void)ctx;
    if (page_index) *page_index = s_page_cache;
    if (page_count) *page_count = s_pages_cache ? s_pages_cache : 1;
}

/* ---- 章节接收 / Chapter receive ---- */

// 在 HTTP 任务内复制正文与句表；不绘制、不碰 book_layout。
// Copy text and offsets in the HTTP task; never draw or touch book_layout here.
static read_pico_listen_sink_result_t listen_sink(const read_pico_listen_chapter_t* chapter, void* ctx) {
    (void)ctx;
    if (!chapter || !chapter->text || !chapter->text_len || !chapter->sentence_starts ||
        !chapter->sentence_count) return READ_PICO_LISTEN_SINK_BAD;
    if (!s_lock) return READ_PICO_LISTEN_SINK_BUSY;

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

    xSemaphoreTake(s_lock, portMAX_DELAY);
    bool busy = s_pending_ready;
    if (!busy) {
        s_pending = candidate;
        s_pending_ready = true;
    }
    xSemaphoreGive(s_lock);

    if (busy) {
        free(text);
        free(starts);
        return READ_PICO_LISTEN_SINK_BUSY;
    }
    return READ_PICO_LISTEN_SINK_OK;
}

static listen_chapter_t take_pending(void) {
    listen_chapter_t out = {0};
    if (!s_lock) return out;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    if (s_pending_ready) {
        out = s_pending;
        memset(&s_pending, 0, sizeof(s_pending));
        s_pending_ready = false;
    }
    xSemaphoreGive(s_lock);
    return out;
}

static app_redraw_t adopt_chapter(void) {
    listen_chapter_t next = take_pending();
    if (!next.text) return APP_REDRAW_NONE;

    unsigned seq = next.seq;
    size_t count = next.count;
    listen_chapter_t old = s_active;
    bool had_layout = old.text && book_layout_page_count() > 0;
    bool ok = book_layout_build(next.text, next.text_len, body_rect(), s_px);
    if (!ok) {
        bool restored = had_layout && book_layout_build(old.text, old.text_len, body_rect(), s_px);
        chapter_free(&next);
        if (!restored) {
            chapter_free(&old);
            s_active = (listen_chapter_t){0};
            s_page = 0;
        }
        s_layout_failed = true;
        update_page_cache();
        read_pico_listen_notify_error(seq, "layout", restored ? "内存不足，保留上一章" : "排版失败，请重新上传本章");
        ESP_LOGW(TAG, "layout failed seq=%u restored=%d", seq, restored);
        return APP_REDRAW_PAGE;
    }

    chapter_free(&old);
    s_active = next;
    s_page = 0;
    s_sentence = 0;
    s_playing = false;
    s_follow = true;
    s_text_ready = true;
    s_layout_failed = false;
    copy_str(s_font_path, sizeof(s_font_path), ttf_font_path());
    update_page_cache();
    read_pico_listen_notify_ready(seq, count);
    ESP_LOGI(TAG, "chapter id=%s seq=%u sentences=%u pages=%u", s_active.id, seq,
             (unsigned)s_active.count, (unsigned)s_pages_cache);
    return APP_REDRAW_PAGE;
}

/* ---- 跟随与翻页 / Follow and pagination ---- */

static bool sentence_range(size_t* start, size_t* end) {
    if (!s_active.text || !s_active.count || s_sentence >= s_active.count) return false;
    *start = s_active.starts[s_sentence];
    *end = s_sentence + 1 < s_active.count ? s_active.starts[s_sentence + 1] : s_active.text_len;
    return *start < *end;
}

static size_t sentence_at(size_t offset) {
    if (!s_active.count) return SIZE_MAX;
    size_t lo = 0, hi = s_active.count;
    while (lo + 1 < hi) {
        size_t mid = lo + (hi - lo) / 2;
        if (s_active.starts[mid] <= offset) lo = mid;
        else hi = mid;
    }
    return s_active.starts[lo] <= offset ? lo : SIZE_MAX;
}

static app_redraw_t paint_area(app_ctx_t* ctx, EpdRect area) {
    // 先按最新状态重画整帧，再只推 area，其余像素保持不变。
    // Repaint the whole frame with the latest state, then push area only and leave other pixels alone.
    render(ctx, ctx->fb);
    s_area = area;
    return APP_REDRAW_AREA;
}

static app_redraw_t apply_state(app_ctx_t* ctx, unsigned sentence, bool playing, bool can_area) {
    size_t old_start = 0, old_end = 0;
    EpdRect old_area = {0};
    bool has_old = sentence_range(&old_start, &old_end) &&
                   book_layout_range_area(s_page, body_rect(), s_px, old_start, old_end, &old_area);

    s_sentence = sentence;
    s_playing = playing;

    size_t new_start = 0, new_end = 0;
    EpdRect new_area = {0};
    bool has_range = sentence_range(&new_start, &new_end);
    if (s_follow && has_range && book_layout_page_count()) {
        size_t target = book_layout_page_for_offset(new_start);
        if (target != s_page) {
            s_page = target;
            update_page_cache();
            return APP_REDRAW_PAGE;
        }
    }
    if (!can_area) return APP_REDRAW_PAGE;

    bool has_new = has_range &&
                   book_layout_range_area(s_page, body_rect(), s_px, new_start, new_end, &new_area);

    EpdRect area = ui_rect_union(status_rect(), play_rect());
    if (has_old) area = ui_rect_union(area, old_area);
    if (has_new) area = ui_rect_union(area, new_area);
    return paint_area(ctx, area);
}

static app_redraw_t turn_page(int dir) {
    size_t pages = book_layout_page_count();
    if (!pages) return APP_REDRAW_NONE;
    size_t target = s_page;
    if (dir > 0 && s_page + 1 < pages) target = s_page + 1;
    else if (dir < 0 && s_page) target = s_page - 1;
    if (target == s_page) return APP_REDRAW_NONE;
    s_page = target;
    s_follow = false;
    update_page_cache();
    return APP_REDRAW_PAGE;
}

static app_redraw_t resume_follow(app_ctx_t* ctx) {
    s_follow = true;
    size_t target = s_page;
    if (s_active.text && s_active.count && s_sentence < s_active.count && book_layout_page_count())
        target = book_layout_page_for_offset(s_active.starts[s_sentence]);
    if (target != s_page) {
        s_page = target;
        update_page_cache();
        return APP_REDRAW_PAGE;
    }
    return paint_area(ctx, status_rect());
}

// 点正文：命中句子只发 tap，高亮等播放端下一次 state。
// Tap the body: send tap for the hit sentence and wait for the next player state to move the highlight.
static app_redraw_t tap_body(app_ctx_t* ctx, uint16_t x, uint16_t y) {
    if (!s_active.text || !book_layout_page_count()) return APP_REDRAW_NONE;
    size_t offset = book_layout_offset_at(s_page, body_rect(), x, y);
    if (offset == SIZE_MAX) return APP_REDRAW_NONE;
    size_t index = sentence_at(offset);
    if (index == SIZE_MAX || index >= s_active.count) return APP_REDRAW_NONE;
    if (!read_pico_listen_send_tap((unsigned)index)) return APP_REDRAW_NONE;
    bool was_follow = s_follow;
    s_follow = true;
    return was_follow ? APP_REDRAW_NONE : paint_area(ctx, status_rect());
}

/* ---- 绘制 / Painting ---- */

static const char* subtitle_text(void) {
    static char text[200];
    if (s_active.text) {
        if (s_active.book_title[0] && s_active.title[0])
            snprintf(text, sizeof(text), "%s · %s", s_active.book_title, s_active.title);
        else if (s_active.title[0]) copy_str(text, sizeof(text), s_active.title);
        else if (s_active.book_title[0]) copy_str(text, sizeof(text), s_active.book_title);
        else snprintf(text, sizeof(text), "第 %u 节", s_active.index);
        fit_text(text, UI_PX_SUB, ui_content_width());
        return text;
    }
    if (!s_service_started && (s_start_error == ESP_ERR_NOT_FOUND || !s_configured))
        return "请先在传书页或画布页配网";
    return "Mac 播放，屏幕跟读";
}

static void draw_guidance(uint8_t* fb) {
    int y = UI_CONTENT_TOP + 60;
    if (!s_service_started) {
        if (s_start_error == ESP_ERR_NOT_FOUND || !s_configured) {
            ui_text(fb, UI_MARGIN, y, UI_PX_LABEL, "请先配置 WiFi", EPD_DRAW_ALIGN_LEFT, false);
            ui_text(fb, UI_MARGIN, y + 70, UI_PX_CAPTION,
                    "进入传书页或画布页，选择 2.4 GHz 网络并保存。", EPD_DRAW_ALIGN_LEFT, false);
            ui_text(fb, UI_MARGIN, y + 120, UI_PX_CAPTION,
                    "听书页只使用已保存的网络，不自动开热点。", EPD_DRAW_ALIGN_LEFT, false);
        } else {
            char line[64];
            ui_text(fb, UI_MARGIN, y, UI_PX_LABEL, "听书服务未启动", EPD_DRAW_ALIGN_LEFT, false);
            snprintf(line, sizeof(line), "%s", esp_err_to_name(s_start_error));
            ui_text(fb, UI_MARGIN, y + 70, UI_PX_CAPTION, line, EPD_DRAW_ALIGN_LEFT, false);
        }
        return;
    }
    if (!s_status.network_ready) {
        char line[96];
        ui_text(fb, UI_MARGIN, y, UI_PX_LABEL, "正在连接 WiFi…", EPD_DRAW_ALIGN_LEFT, false);
        snprintf(line, sizeof(line), "%s", s_status.wifi_ssid[0] ? s_status.wifi_ssid : "已保存网络");
        ui_text(fb, UI_MARGIN, y + 70, UI_PX_CAPTION, line, EPD_DRAW_ALIGN_LEFT, false);
        return;
    }
    if (!s_status.connected) {
        ui_text(fb, UI_MARGIN, y, UI_PX_LABEL, "等待 Mac 连接", EPD_DRAW_ALIGN_LEFT, false);
        ui_text(fb, UI_MARGIN, y + 70, UI_PX_CAPTION, "设备地址", EPD_DRAW_ALIGN_LEFT, false);
        ui_text(fb, UI_MARGIN, y + 116, UI_PX_VALUE, s_status.url[0] ? s_status.url : s_status.ip,
                EPD_DRAW_ALIGN_LEFT, false);
        return;
    }
    ui_text(fb, UI_MARGIN, y, UI_PX_LABEL, "已连接，等待选择书籍", EPD_DRAW_ALIGN_LEFT, false);
    ui_text(fb, UI_MARGIN, y + 70, UI_PX_CAPTION, "设备地址", EPD_DRAW_ALIGN_LEFT, false);
    ui_text(fb, UI_MARGIN, y + 116, UI_PX_VALUE, s_status.url[0] ? s_status.url : s_status.ip,
            EPD_DRAW_ALIGN_LEFT, false);
}

static void draw_body(uint8_t* fb) {
    if (!s_active.text) {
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
        book_layout_draw_page_marked(fb, s_page, body_rect(), s_px, mark_start, mark_end);
    else
        book_layout_draw_page_marked(fb, s_page, body_rect(), s_px, 0, 0);
}

static void status_line(char* out, size_t cap) {
    const char* prefix = "";
    if (s_timeout) prefix = "连接超时 · ";
    else if (!s_connected) prefix = "已断开 · ";
    if (!s_service_started) {
        snprintf(out, cap, "听书服务未启动");
        return;
    }
    if (s_layout_failed) {
        snprintf(out, cap, "%s排版失败，请重新上传本章", prefix);
        return;
    }
    if (!s_active.text) {
        if (!s_status.network_ready) snprintf(out, cap, "正在连接 WiFi…");
        else if (!s_connected) snprintf(out, cap, "等待 Mac 连接");
        else snprintf(out, cap, "已连接，等待选择书籍");
        return;
    }
    if (!s_text_ready) {
        snprintf(out, cap, "%s正在排版…", prefix);
        return;
    }
    if (!s_follow) {
        snprintf(out, cap, "%s正在读第 %u 页 · 点此回去", prefix, (unsigned)s_page + 1);
        return;
    }
    snprintf(out, cap, "%s第 %u/%u 页 · %s %u/%u", prefix, (unsigned)s_page + 1,
             (unsigned)s_pages_cache, s_playing ? "正在朗读" : "已暂停",
             (unsigned)s_sentence + 1, (unsigned)s_active.count);
}

static void draw_status(uint8_t* fb) {
    char text[192];
    status_line(text, sizeof(text));
    bool tappable = s_active.text && !s_follow && !s_layout_failed;
    int px = tappable ? UI_PX_BTN : UI_PX_CAPTION;
    fit_text(text, px, ui_content_width() - 2 * UI_PAD);
    if (tappable) {
        ui_draw_button(fb, status_rect(), text, false);
    } else {
        ui_text_vc(fb, UI_MARGIN, status_rect().y + status_rect().height / 2,
                   px, text, EPD_DRAW_ALIGN_LEFT, false);
    }
}

static void render(app_ctx_t* ctx, uint8_t* fb) {
    (void)ctx;
    ui_clear_page(fb);
    ui_draw_header(fb, "听书", subtitle_text());
    draw_body(fb);
    draw_status(fb);
    ui_draw_button(fb, play_rect(), s_playing ? "暂停" : "播放", false);
    ui_draw_button(fb, full_rect(), "重绘", false);
    ui_draw_menu_handle(fb, false);
}

/* ---- 输入 / Input ---- */

static app_redraw_t gesture_event(app_ctx_t* ctx, const ui_gesture_event_t* ev) {
    if (ev->type == UI_GESTURE_TAP) {
        if (ui_rect_hit(play_rect(), ev->x, ev->y)) {
            (void)read_pico_listen_send_control("toggle");
            return APP_REDRAW_NONE;
        }
        if (ui_rect_hit(full_rect(), ev->x, ev->y)) return APP_REDRAW_FULL;
        if (s_active.text && !s_layout_failed && !s_follow && ui_rect_hit(status_rect(), ev->x, ev->y))
            return resume_follow(ctx);
        if (ui_rect_hit(body_rect(), ev->x, ev->y)) return tap_body(ctx, ev->x, ev->y);
        return APP_REDRAW_NONE;
    }
    if (ev->type == UI_GESTURE_SWIPE_L) return turn_page(1);
    if (ev->type == UI_GESTURE_SWIPE_R) return turn_page(-1);
    return APP_REDRAW_NONE;
}

static app_redraw_t on_key(app_ctx_t* ctx, int key) {
    (void)ctx;
    if (key == UI_KEY_1) return turn_page(-1);
    if (key == UI_KEY_3) return turn_page(1);
    if (key == UI_KEY_2) {
        (void)read_pico_listen_send_control("toggle");
        return APP_REDRAW_NONE;
    }
    return APP_REDRAW_NONE;
}

static app_redraw_t on_key_long(app_ctx_t* ctx, int key) {
    if (key != UI_KEY_2) return APP_REDRAW_NONE;
    ctx->request_menu = true;
    return APP_REDRAW_NONE;
}

/* ---- 生命周期与轮询 / Lifecycle and polling ---- */

static void reset_state(void) {
    chapter_free(&s_active);
    chapter_free(&s_pending);
    s_pending_ready = false;
    s_service_started = false;
    s_start_error = ESP_OK;
    memset(&s_status, 0, sizeof(s_status));
    s_configured = false;
    s_page = s_sentence = 0;
    s_playing = s_follow = s_text_ready = s_connected = s_timeout = false;
    s_layout_failed = false;
    s_page_cache = 0;
    s_pages_cache = 1;
    s_font_path[0] = 0;
    s_area = (EpdRect){0};
    s_poll_ms = 0;
}

static void on_enter(app_ctx_t* ctx) {
    (void)ctx;
    reset_state();
    if (!s_lock) s_lock = xSemaphoreCreateMutex();
    s_px = app_settings_book_px();
    if (s_px < LISTEN_PX_MIN || s_px > LISTEN_PX_MAX) s_px = 48;
    s_follow = true;
    s_font_path[0] = 0;

    read_pico_listen_cfg_t cfg = {
        .chapter_sink = listen_sink,
        .sink_ctx = NULL,
        .mode = READ_PICO_NET_MODE_STA,
        .layout_state = update_layout_state,
    };
    s_start_error = read_pico_listen_start(&cfg);
    s_service_started = s_start_error == ESP_OK;
    read_pico_listen_get_status(&s_status);
    s_configured = s_status.wifi_configured;
    update_page_cache();
    ESP_LOGI(TAG, "enter result=%s configured=%d", esp_err_to_name(s_start_error), s_configured);
}

static void listen_exit(app_ctx_t* ctx) {
    (void)ctx;
    // 先停服务并 join HTTP，确认没有任务再释放正文。
    // Stop the service and join HTTP before freeing any text.
    read_pico_listen_stop();
    book_layout_free();
    chapter_free(&s_active);
    chapter_free(&s_pending);
    s_pending_ready = false;
    if (s_lock) {
        vSemaphoreDelete(s_lock);
        s_lock = NULL;
    }
    reset_state();
}

// 卡失效后主循环马上回退字体并重绘；先清布局，下一轮按新字体重建。
// After media loss the loop falls back fonts and redraws; clear the layout and rebuild on the next tick.
static void on_media_lost(app_ctx_t* ctx) {
    (void)ctx;
    book_layout_free();
    s_font_path[0] = 0;
    s_page = 0;
    s_layout_failed = false;
    update_page_cache();
}

static app_redraw_t on_tick(app_ctx_t* ctx) {
    if (ctx->consumed || !s_service_started) return APP_REDRAW_NONE;
    if (ctx->now_ms - s_poll_ms >= LISTEN_POLL_MS) {
        s_poll_ms = ctx->now_ms;
        read_pico_listen_service_poll();
    }

    app_redraw_t redraw = adopt_chapter();
    read_pico_listen_status_t next;
    read_pico_listen_get_status(&next);
    bool network_changed = next.network_ready != s_status.network_ready ||
                           strcmp(next.ip, s_status.ip) != 0 ||
                           strcmp(next.url, s_status.url) != 0 ||
                           strcmp(next.wifi_ssid, s_status.wifi_ssid) != 0;
    s_status = next;

    // 字体路径变化或卡失效后重建；保留当前页起点。
    // Rebuild after a font path change or media loss, keeping the current page start.
    if (s_active.text && (!s_font_path[0] || strcmp(s_font_path, ttf_font_path()) != 0)) {
        size_t offset = book_layout_page_count() ? book_layout_page_start_offset(s_page) : 0;
        bool ok = book_layout_build(s_active.text, s_active.text_len, body_rect(), s_px);
        copy_str(s_font_path, sizeof(s_font_path), ttf_font_path());
        if (ok) {
            s_page = book_layout_page_for_offset(offset);
            s_layout_failed = false;
        } else {
            s_layout_failed = true;
        }
        update_page_cache();
        if (redraw == APP_REDRAW_NONE) redraw = APP_REDRAW_PAGE;
    }

    bool footer_changed = network_changed;
    if (s_status.connected != s_connected) {
        s_connected = s_status.connected;
        footer_changed = true;
    }
    if (s_status.text_ready != s_text_ready) {
        s_text_ready = s_status.text_ready;
        footer_changed = true;
    }
    bool timed_out = s_connected && s_status.last_rx_ms > 0 &&
                     ctx->now_ms - s_status.last_rx_ms > LISTEN_TIMEOUT_MS;
    if (timed_out != s_timeout) {
        s_timeout = timed_out;
        footer_changed = true;
    }

    if (s_text_ready && s_status.sentences && s_status.sentence < s_status.sentences &&
        (s_status.sentence != s_sentence || s_status.playing != s_playing)) {
        app_redraw_t result = apply_state(ctx, s_status.sentence, s_status.playing,
                                          redraw == APP_REDRAW_NONE);
        if (result != APP_REDRAW_NONE) redraw = result;
    }

    if (redraw == APP_REDRAW_NONE && footer_changed) {
        if (!s_active.text || s_layout_failed) return APP_REDRAW_PAGE;
        redraw = paint_area(ctx, ui_rect_union(status_rect(), play_rect()));
    }
    return redraw;
}

static EpdRect area_hint(app_ctx_t* ctx) {
    (void)ctx;
    return s_area;
}

const app_desc_t app_listen = {
    .title = "听书",
    .detail = "Mac 播放，屏幕跟读",
    .enter_full = true,
    .owns_keys = true,
    .blocks_idle_sleep = true,
    .render = render,
    .on_enter = on_enter,
    .on_exit = listen_exit,
    .on_media_lost = on_media_lost,
    .on_gesture = gesture_event,
    .on_key = on_key,
    .on_key_long = on_key_long,
    .on_tick = on_tick,
    .area_hint = area_hint,
};
