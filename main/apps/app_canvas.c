/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：画布页。进页用已保存的 WiFi 接入局域网并开 HTTP，接收 PNG 后解码、
 * 抖动、写入 framebuffer 并整屏 GC16；离页停服断网。状态页显示网络与 IP。
 *
 * English: Canvas page. On enter it joins the saved WiFi, serves HTTP, decodes a
 * PNG, dithers it into the framebuffer and presents with a full GC16; on exit it
 * stops the service and the network. The status view shows the network and IP.
 *
 * 冻结：解码只发生在 HTTP 任务；render 只搬运已完成的帧，不再解码。
 * Frozen: Decoding happens only in the HTTP task; render only copies a finished frame.
 */

#include "app.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "canvas_convert.h"
#include "canvas_decode.h"
#include "display.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "read_pico_canvas.h"
#include "ui_kit.h"
#include "ui_menu.h"

static const char* TAG = "canvas_page";

#define CANVAS_POLL_MS 1000

static uint8_t* s_frame;      // 物理 4bpp 帧 / Physical 4bpp frame
static uint8_t* s_scratch;    // 竖版 4bpp 量化结果 / Portrait 4bpp quantized output
static size_t s_frame_bytes;
static SemaphoreHandle_t s_frame_lock;
static volatile unsigned s_frame_seq;
static unsigned s_seen_seq;
static volatile int64_t s_last_ms;
static bool s_show_status = true;
static bool s_configured;
static esp_err_t s_start_error;
static read_pico_canvas_status_t s_status;
static int64_t s_poll_ms;

/* ---- 帧接收 / Frame sink ---- */

static read_pico_canvas_sink_result_t canvas_sink(const uint8_t* data, size_t len, void* ctx) {
    (void)ctx;
    if (!s_frame || !s_scratch || !s_frame_lock) return READ_PICO_CANVAS_SINK_BUSY;

    uint8_t* gray = NULL;
    int w = 0, h = 0;
    if (!canvas_decode_png(data, len, &gray, &w, &h)) return READ_PICO_CANVAS_SINK_BAD_IMAGE;

    int64_t started = esp_timer_get_time();
    canvas_dither_4bpp(gray, w, h, s_scratch);
    canvas_decode_free(gray);

    if (xSemaphoreTake(s_frame_lock, pdMS_TO_TICKS(2000)) != pdTRUE) {
        return READ_PICO_CANVAS_SINK_BUSY;
    }
    canvas_blit_portrait_4bpp(s_scratch, w, h, s_frame, epd_width(), epd_height());
    s_last_ms = (esp_timer_get_time() - started + 500) / 1000;
    ++s_frame_seq;
    xSemaphoreGive(s_frame_lock);
    return READ_PICO_CANVAS_SINK_OK;
}

/* ---- 绘制 / Painting ---- */

static void draw_row(uint8_t* fb, int y, const char* label, const char* value) {
    ui_text(fb, UI_MARGIN, y, UI_PX_LABEL_SM, label, EPD_DRAW_ALIGN_LEFT, false);
    ui_text(fb, UI_MARGIN + 150, y, UI_PX_VALUE_SM, value, EPD_DRAW_ALIGN_LEFT, false);
}

static void draw_status(uint8_t* fb) {
    ui_clear_page(fb);
    ui_text(fb, UI_MARGIN, UI_HEADER_TITLE_Y, UI_PX_TITLE, "画布", EPD_DRAW_ALIGN_LEFT, false);
    ui_text(fb, UI_MARGIN, UI_HEADER_SUB_Y, UI_PX_SUB, "局域网传图", EPD_DRAW_ALIGN_LEFT, false);
    ui_hairline(fb, UI_HEADER_RULE_Y, UI_MARGIN, ui_content_width(), UI_GRAY_BLACK);

    int y = UI_CONTENT_TOP + 12;
    const int step = 64;
    char line[160];

    if (!s_configured) {
        ui_text(fb, UI_MARGIN, y, UI_PX_LABEL, "尚未配置 WiFi", EPD_DRAW_ALIGN_LEFT, false);
        ui_text(fb, UI_MARGIN, y + 80, UI_PX_VALUE_SM, "请先到「传书」页选择网络并输入密码。",
                EPD_DRAW_ALIGN_LEFT, false);
        ui_text(fb, UI_MARGIN, y + 130, UI_PX_VALUE_SM, "配置好后回到本页即可自动连接。",
                EPD_DRAW_ALIGN_LEFT, false);
    } else if (s_start_error != ESP_OK) {
        ui_text(fb, UI_MARGIN, y, UI_PX_LABEL, "启动失败", EPD_DRAW_ALIGN_LEFT, false);
        snprintf(line, sizeof(line), "%s", esp_err_to_name(s_start_error));
        ui_text(fb, UI_MARGIN, y + 80, UI_PX_VALUE_SM, line, EPD_DRAW_ALIGN_LEFT, false);
    } else {
        snprintf(line, sizeof(line), "%s", s_status.ssid[0] ? s_status.ssid : "—");
        draw_row(fb, y, "网络", line);
        snprintf(line, sizeof(line), "%s", s_status.network_ready
                     ? (s_status.ip[0] ? s_status.ip : "已连接")
                     : (s_status.last_error == ESP_ERR_TIMEOUT ? "连接超时" : "连接中…"));
        draw_row(fb, y + step, "地址", line);
        if (s_status.network_ready) {
            snprintf(line, sizeof(line), "http://%s/image", s_status.ip);
            ui_text(fb, UI_MARGIN, y + step * 2, UI_PX_VALUE_SM, line, EPD_DRAW_ALIGN_LEFT, false);
        }
        snprintf(line, sizeof(line), "%u 帧", s_status.frames);
        draw_row(fb, y + step * 3, "接收", line);
    }

    const int hint_y = UI_LOCK_HEIGHT - UI_MARGIN - UI_PX_LABEL_SM;
    if (s_frame_seq)
        ui_text(fb, UI_MARGIN, hint_y, UI_PX_CAPTION, "轻点屏幕或按 KEY1 在画面与状态间切换。",
                EPD_DRAW_ALIGN_LEFT, false);
    else
        ui_text(fb, UI_MARGIN, hint_y, UI_PX_CAPTION, "在电脑上运行 readpico-canvas send <地址> 图片。",
                EPD_DRAW_ALIGN_LEFT, false);
    ui_draw_menu_handle(fb, false);
}

static void canvas_render(app_ctx_t* ctx, uint8_t* fb) {
    if (!s_show_status && s_frame && s_frame_seq && s_frame_lock) {
        if (xSemaphoreTake(s_frame_lock, pdMS_TO_TICKS(2000)) == pdTRUE) {
            memcpy(fb, s_frame, s_frame_bytes);
            xSemaphoreGive(s_frame_lock);
            return;
        }
    }
    draw_status(fb);
}

/* ---- 生命周期 / Lifecycle ---- */

static void canvas_enter(app_ctx_t* ctx) {
    (void)ctx;
    if (!s_frame_lock) s_frame_lock = xSemaphoreCreateMutex();
    s_frame_bytes = (size_t)epd_width() * (size_t)epd_height() / 2;
    if (!s_frame) s_frame = heap_caps_malloc(s_frame_bytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!s_scratch) s_scratch = heap_caps_malloc(s_frame_bytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);

    s_frame_seq = s_seen_seq = 0;
    s_last_ms = 0;
    s_show_status = true;
    s_poll_ms = 0;
    memset(&s_status, 0, sizeof(s_status));

    read_pico_canvas_cfg_t cfg = {.sink = canvas_sink, .sink_ctx = NULL};
    s_start_error = read_pico_canvas_start(&cfg);
    s_configured = s_start_error != ESP_ERR_NOT_FOUND;
    read_pico_canvas_get_status(&s_status);
    ESP_LOGI(TAG, "enter configured=%d result=%s", s_configured, esp_err_to_name(s_start_error));
}

static void canvas_exit(app_ctx_t* ctx) {
    read_pico_canvas_stop();
    if (s_frame_lock) {
        xSemaphoreTake(s_frame_lock, portMAX_DELAY);
        free(s_frame);
        s_frame = NULL;
        xSemaphoreGive(s_frame_lock);
        vSemaphoreDelete(s_frame_lock);
        s_frame_lock = NULL;
    } else {
        free(s_frame);
        s_frame = NULL;
    }
    free(s_scratch);
    s_scratch = NULL;
    s_frame_seq = s_seen_seq = 0;
    s_show_status = true;
    s_configured = false;
    s_start_error = ESP_OK;
    guard_draw_result(ctx->hl, update_display_white(ctx->hl));
}

/* ---- 轮询与输入 / Polling and input ---- */

static bool status_changed(const read_pico_canvas_status_t* a, const read_pico_canvas_status_t* b) {
    return a->wifi_configured != b->wifi_configured || a->network_ready != b->network_ready ||
           a->frames != b->frames || a->failures != b->failures ||
           a->last_error != b->last_error || strcmp(a->ssid, b->ssid) || strcmp(a->ip, b->ip);
}

static void toggle_view(void) {
    if (!s_frame_seq) return;
    s_show_status = !s_show_status;
}

static app_redraw_t canvas_tick(app_ctx_t* ctx) {
    read_pico_canvas_service_poll();

    unsigned seq = s_frame_seq;
    if (seq != s_seen_seq) {
        s_seen_seq = seq;
        s_show_status = false;
        ESP_LOGI(TAG, "present frame %u decode=%lldms", seq, (long long)s_last_ms);
        return APP_REDRAW_FULL;
    }

    if (ctx->now_ms - s_poll_ms < CANVAS_POLL_MS) return APP_REDRAW_NONE;
    s_poll_ms = ctx->now_ms;
    read_pico_canvas_status_t next;
    read_pico_canvas_get_status(&next);
    if (status_changed(&s_status, &next)) {
        s_status = next;
        if (s_show_status) return APP_REDRAW_PAGE;
    }
    return APP_REDRAW_NONE;
}

static app_redraw_t canvas_key(app_ctx_t* ctx, int key) {
    (void)ctx;
    if (key != UI_KEY_1 || !s_frame_seq) return APP_REDRAW_NONE;
    toggle_view();
    return s_show_status ? APP_REDRAW_PAGE : APP_REDRAW_FULL;
}

static app_redraw_t canvas_touch(app_ctx_t* ctx, const cst836u_touch_t* touch) {
    (void)touch;
    if (!ctx->released || !s_frame_seq) return APP_REDRAW_NONE;
    toggle_view();
    return s_show_status ? APP_REDRAW_PAGE : APP_REDRAW_FULL;
}

const app_desc_t app_canvas = {
    .title = "画布",
    .detail = "局域网传图",
    .enter_full = true,
    .blocks_idle_sleep = true,
    .on_enter = canvas_enter,
    .on_exit = canvas_exit,
    .render = canvas_render,
    .on_tick = canvas_tick,
    .on_key = canvas_key,
    .on_touch = canvas_touch,
};
