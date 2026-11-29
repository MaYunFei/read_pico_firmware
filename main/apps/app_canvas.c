/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：画布页。进页按已保存凭据接入 WiFi；没有凭据时回退设备热点。HTTP 接收
 * PNG 后解码、抖动、写入 framebuffer 并整屏 GC16；1bpp 直传只展开不解码，尺寸
 * 不符的 PNG 在设备端等比缩放。请求带保留标记时把整帧写入 canvas 分区，开机
 * 首次进页直接恢复。多页组按页缓存在 PSRAM，可用左右滑动、KEY1/KEY3 或状态页
 * 按钮本地翻页；单页请求保持原有行为。离页停服断网。页内可扫描选网、输入密码并保存。
 *
 * English: Canvas page. On enter it joins the saved WiFi, or falls back to the device
 * hotspot when unprovisioned. HTTP decodes a PNG, dithers it into the framebuffer and
 * presents with a full GC16; 1bpp direct frames only expand, and off-size PNGs are
 * scaled on the device. A retain flag stores the frame in the canvas partition and
 * the first entry after boot restores it. Multi-page sets stay in PSRAM and page
 * locally by swipe, KEY1/KEY3 or the status-page button; single-page requests keep
 * their original behaviour. On exit it stops the service and network. The page
 * scans, enters a password and saves it in place.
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
#include "canvas_persist.h"
#include "display.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "read_pico_canvas.h"
#include "read_pico_net.h"
#include "ttf_font.h"
#include "ui_gesture.h"
#include "ui_kit.h"
#include "ui_menu.h"

static const char* TAG = "canvas_page";

#define CANVAS_POLL_MS 1000
#define NETWORK_ROWS 6
#define PASSWORD_MAX 64
#define KEY_COUNT 40

typedef enum { CANVAS_STATUS, CANVAS_NETWORKS, CANVAS_PASSWORD } canvas_view_t;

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

/* ---- 帧接收 / Frame sink ---- */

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
static bool turn_page(int delta) {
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
    xSemaphoreGive(s_frame_lock);
    return READ_PICO_CANVAS_SINK_OK;
}

/* ---- 服务生命周期 / Service lifecycle ---- */

// GET /state 的页信息来自这里。/ GET /state reads the page state from here.
static void canvas_page_state(unsigned* page_index, unsigned* page_count, void* ctx) {
    (void)ctx;
    if (page_index) *page_index = s_current_page;
    if (page_count) *page_count = s_page_count;
}

static esp_err_t start_service(read_pico_net_mode_t mode) {
    read_pico_canvas_stop();
    read_pico_canvas_cfg_t cfg = {
        .sink = canvas_sink,
        .sink_ctx = NULL,
        .mode = mode,
        .page_state = canvas_page_state,
    };
    esp_err_t err = read_pico_canvas_start(&cfg);
    s_mode = mode;
    s_start_error = err;
    s_service_started = err == ESP_OK;
    read_pico_canvas_get_status(&s_status);
    s_configured = s_status.wifi_configured;
    ESP_LOGI(TAG, "service mode=%s result=%s", mode == READ_PICO_NET_MODE_AP ? "ap" : "sta",
             esp_err_to_name(err));
    return err;
}

// 未配置时自动落到热点，保证画布页始终有入口。
// Fall back to the hotspot when unprovisioned so the page always has an entry point.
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

/* ---- 绘制 / Painting ---- */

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
    ui_text(fb, UI_MARGIN, UI_HEADER_TITLE_Y, UI_PX_TITLE, "画布", EPD_DRAW_ALIGN_LEFT, false);
    ui_text(fb, UI_MARGIN, UI_HEADER_SUB_Y, UI_PX_SUB, "局域网传图", EPD_DRAW_ALIGN_LEFT, false);
    ui_hairline(fb, UI_HEADER_RULE_Y, UI_MARGIN, ui_content_width(), UI_GRAY_BLACK);

    int y = UI_CONTENT_TOP + 8;
    char line[160];

    if (s_start_error != ESP_OK) {
        ui_text(fb, UI_MARGIN, y, UI_PX_LABEL, "画布服务未启动", EPD_DRAW_ALIGN_LEFT, false);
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
                    "在设备上配网可切回家里的 WiFi。", EPD_DRAW_ALIGN_LEFT, false);
        } else {
            ui_text(fb, UI_MARGIN, y + 430, UI_PX_CAPTION,
                    "在电脑上运行 readpico-canvas send <地址> 图片。", EPD_DRAW_ALIGN_LEFT, false);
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
    }
    ui_draw_menu_handle(fb, false);
}

static void draw_networks(uint8_t* fb) {
    ui_clear_page(fb);
    ui_draw_header(fb, "选择 WiFi", "选择 2.4 GHz 网络，保存后回到画布");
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

/* ---- 命中与动作 / Hit testing and actions ---- */

static int status_hit(uint16_t x, uint16_t y) {
    for (int i = 0; i < 3; ++i) if (ui_rect_hit(ui_row_rect(i, 3, 900, 84), x, y)) return i;
    if (s_frame_seq && ui_rect_hit((EpdRect){UI_MARGIN, 800, ui_content_width(), 76}, x, y)) return 3;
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

/* ---- 生命周期 / Lifecycle ---- */

static void canvas_enter(app_ctx_t* ctx) {
    (void)ctx;
    if (!s_frame_lock) s_frame_lock = xSemaphoreCreateMutex();
    s_frame_bytes = (size_t)epd_width() * (size_t)epd_height() / 2;
    if (!s_pages[0]) s_pages[0] = heap_caps_malloc(s_frame_bytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!s_scratch) s_scratch = heap_caps_malloc(s_frame_bytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);

    s_page_count = 1;
    s_current_page = 0;
    s_frame_seq = s_seen_seq = 0;
    s_last_ms = 0;
    s_show_status = true;
    s_poll_ms = 0;
    memset(&s_status, 0, sizeof(s_status));
    s_view = CANVAS_STATUS;
    s_scan_pending = false;
    clear_password();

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
        }
    }

    start_preferred_service();
}

static void canvas_exit(app_ctx_t* ctx) {
    read_pico_canvas_stop();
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
    s_configured = false;
    s_service_started = false;
    s_start_error = ESP_OK;
    s_view = CANVAS_STATUS;
    clear_password();
    guard_draw_result(ctx->hl, update_display_white(ctx->hl));
}

/* ---- 轮询与输入 / Polling and input ---- */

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

static app_redraw_t canvas_tick(app_ctx_t* ctx) {
    if (s_view != CANVAS_STATUS) return provisioning_tick(ctx);

    if (s_service_started) read_pico_canvas_service_poll();

    unsigned seq = s_frame_seq;
    if (seq != s_seen_seq) {
        s_seen_seq = seq;
        s_show_status = false;
        ESP_LOGI(TAG, "present frame %u decode=%lldms", seq, (long long)s_last_ms);
        return APP_REDRAW_FULL;
    }

    if (ctx->consumed || ctx->now_ms - s_poll_ms < CANVAS_POLL_MS) return APP_REDRAW_NONE;
    s_poll_ms = ctx->now_ms;
    read_pico_canvas_status_t next;
    read_pico_canvas_get_status(&next);
    bool changed = status_changed(&s_status, &next);
    s_status = next;
    if (changed && s_show_status) return APP_REDRAW_PAGE;
    return APP_REDRAW_NONE;
}

static app_redraw_t canvas_gesture(app_ctx_t* ctx, const ui_gesture_event_t* ev) {
    if (s_view == CANVAS_STATUS) {
        if (ev->type == UI_GESTURE_SWIPE_L || ev->type == UI_GESTURE_SWIPE_R) {
            if (!s_frame_seq || s_page_count <= 1) return APP_REDRAW_NONE;
            int delta = ev->type == UI_GESTURE_SWIPE_L ? 1 : -1;
            if (!turn_page(delta)) return APP_REDRAW_NONE;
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

// KEY1/KEY3 翻页；KEY2 在画面与状态间切换，长按交给菜单。
// KEY1/KEY3 turn pages; KEY2 toggles image and status, and a hold opens the menu.
static app_redraw_t canvas_key(app_ctx_t* ctx, int key) {
    (void)ctx;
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
    if (!turn_page(delta)) {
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
    if (key == UI_KEY_2) {
        ctx->request_menu = true;
    }
    return APP_REDRAW_NONE;
}

const app_desc_t app_canvas = {
    .title = "画布",
    .detail = "局域网传图",
    .enter_full = true,
    .owns_keys = true,
    .blocks_idle_sleep = true,
    .on_enter = canvas_enter,
    .on_exit = canvas_exit,
    .render = canvas_render,
    .on_tick = canvas_tick,
    .on_key = canvas_key,
    .on_key_long = canvas_key_long,
    .on_gesture = canvas_gesture,
};
