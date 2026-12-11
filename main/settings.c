/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * NVS 读写。打开失败就用关机默认值，不擦除整个分区。
 *
 * NVS load/store. A failed open keeps the power-off default; the
 * partition is not erased.
 */

#include "settings.h"

#include <string.h>

#include "esp_log.h"
#include "nvs.h"
#include "nvs_flash.h"

#define TAG "settings"
#define NVS_NS "read_pico"
#define NVS_KEY_SLEEP "sleep"
#define NVS_KEY_FONT "font"
#define NVS_KEY_WAKE "lwake"
#define NVS_KEY_BOOT "lboot"
#define NVS_KEY_PICKUP "pickup"
#define NVS_KEY_ECO "eco"
#define NVS_KEY_BOOK_PX "bk_px"
#define NVS_KEY_BOOK_LSPACE "bk_lspace"
#define NVS_KEY_BOOK_SHAKE "bk_shake"
#define NVS_KEY_CANVAS_ORIENT "cv_orient"
#define FONT_PATH_MAX 160

static app_sleep_mode_t s_sleep = APP_SLEEP_OFF;
static char s_font[FONT_PATH_MAX];
static uint8_t s_last_wake;
static uint8_t s_last_boot;
static bool s_pickup_wake;
static app_eco_t s_eco = APP_ECO_OFF;
static uint8_t s_book_px = 48;
static uint8_t s_book_line_spacing = 150;
static bool s_book_shake;
static app_canvas_orient_t s_canvas_orient = APP_CANVAS_ORIENT_PORTRAIT;

static uint8_t valid_book_px(uint8_t px) {
    return px >= 36 && px <= 72 && (px - 36) % 4 == 0 ? px : 48;
}

// 行距只在 120..220 内有效；越界按边界夹紧，读盘时越界恢复默认。
// Line spacing is valid within 120..220; setters clamp and a bad stored value falls back to the default.
static uint8_t clamp_book_line_spacing(uint8_t percent) {
    if (percent < 120) return 120;
    if (percent > 220) return 220;
    return percent;
}

void app_settings_init(void) {
    esp_err_t err = nvs_flash_init();
    if (err == ESP_ERR_NVS_NO_FREE_PAGES || err == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        nvs_flash_erase();
        err = nvs_flash_init();
    }
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "nvs init %s, use power off", esp_err_to_name(err));
        return;
    }

    nvs_handle_t h;
    if (nvs_open(NVS_NS, NVS_READONLY, &h) != ESP_OK) return;
    uint8_t raw = APP_SLEEP_OFF;
    if (nvs_get_u8(h, NVS_KEY_SLEEP, &raw) == ESP_OK && raw <= APP_SLEEP_OFF) {
        s_sleep = (app_sleep_mode_t)raw;
    }
    size_t font_len = sizeof(s_font);
    if (nvs_get_str(h, NVS_KEY_FONT, s_font, &font_len) != ESP_OK) {
        s_font[0] = '\0';
    }
    uint8_t wake = 0;
    if (nvs_get_u8(h, NVS_KEY_WAKE, &wake) == ESP_OK) s_last_wake = wake;
    uint8_t boot = 0;
    if (nvs_get_u8(h, NVS_KEY_BOOT, &boot) == ESP_OK) s_last_boot = boot;
    uint8_t pickup = 0;
    if (nvs_get_u8(h, NVS_KEY_PICKUP, &pickup) == ESP_OK) s_pickup_wake = pickup != 0;
    uint8_t eco;
    if (nvs_get_u8(h, NVS_KEY_ECO, &eco) == ESP_OK && eco <= APP_ECO_30MIN) s_eco = (app_eco_t)eco;
    uint8_t book_px = 48, book_shake = 0;
    if (nvs_get_u8(h, NVS_KEY_BOOK_PX, &book_px) == ESP_OK) s_book_px = valid_book_px(book_px);
    if (nvs_get_u8(h, NVS_KEY_BOOK_SHAKE, &book_shake) == ESP_OK) s_book_shake = book_shake != 0;
    uint8_t book_lspace = 150;
    if (nvs_get_u8(h, NVS_KEY_BOOK_LSPACE, &book_lspace) == ESP_OK && book_lspace >= 120 && book_lspace <= 220)
        s_book_line_spacing = book_lspace;
    uint8_t orient = APP_CANVAS_ORIENT_PORTRAIT;
    if (nvs_get_u8(h, NVS_KEY_CANVAS_ORIENT, &orient) == ESP_OK && orient <= APP_CANVAS_ORIENT_AUTO)
        s_canvas_orient = (app_canvas_orient_t)orient;
    nvs_close(h);
    ESP_LOGI(
        TAG, "sleep mode %s, font %s",
        app_sleep_mode_name(s_sleep),
        s_font[0] != '\0' ? s_font : "(builtin)"
    );
}

app_sleep_mode_t app_settings_sleep_mode(void) {
    return s_sleep;
}

const char* app_sleep_mode_name(app_sleep_mode_t mode) {
    switch (mode) {
        case APP_SLEEP_LIGHT: return "light";
        case APP_SLEEP_DEEP: return "deep";
        case APP_SLEEP_OFF: return "off";
        default: return "?";
    }
}

void app_settings_set_sleep_mode(app_sleep_mode_t mode) {
    if (mode > APP_SLEEP_OFF) mode = APP_SLEEP_OFF;
    s_sleep = mode;
    nvs_handle_t h;
    if (nvs_open(NVS_NS, NVS_READWRITE, &h) != ESP_OK) return;
    nvs_set_u8(h, NVS_KEY_SLEEP, (uint8_t)mode);
    nvs_commit(h);
    nvs_close(h);
}

const char* app_settings_font_path(void) {
    return s_font;
}

static void nvs_put_u8(const char* key, uint8_t value) {
    nvs_handle_t h;
    if (nvs_open(NVS_NS, NVS_READWRITE, &h) != ESP_OK) return;
    nvs_set_u8(h, key, value);
    nvs_commit(h);
    nvs_close(h);
}

uint8_t app_settings_last_wake(void) {
    return s_last_wake;
}

void app_settings_set_last_wake(uint8_t src) {
    if (src == s_last_wake) return;
    s_last_wake = src;
    nvs_put_u8(NVS_KEY_WAKE, src);
}

uint8_t app_settings_last_boot(void) {
    return s_last_boot;
}

void app_settings_set_last_boot(uint8_t reason) {
    if (reason == 0 || reason == s_last_boot) return;
    s_last_boot = reason;
    nvs_put_u8(NVS_KEY_BOOT, reason);
}

bool app_settings_pickup_wake(void) {
    return s_pickup_wake;
}

void app_settings_set_pickup_wake(bool on) {
    if (s_pickup_wake == on) return;
    s_pickup_wake = on;
    nvs_put_u8(NVS_KEY_PICKUP, on ? 1 : 0);
}

app_eco_t app_settings_eco(void) {
    return s_eco;
}

void app_settings_set_eco(app_eco_t eco) {
    if (eco > APP_ECO_30MIN) eco = APP_ECO_OFF;
    if (s_eco == eco) return;
    s_eco = eco;
    nvs_put_u8(NVS_KEY_ECO, (uint8_t)eco);
}

void app_settings_set_font_path(const char* path) {
    if (path == NULL) path = "";
    strlcpy(s_font, path, sizeof(s_font));
    nvs_handle_t h;
    if (nvs_open(NVS_NS, NVS_READWRITE, &h) != ESP_OK) return;
    nvs_set_str(h, NVS_KEY_FONT, s_font);
    nvs_commit(h);
    nvs_close(h);
}

uint8_t app_settings_book_px(void) {
    return s_book_px;
}

void app_settings_set_book_px(uint8_t px) {
    px = valid_book_px(px);
    if (s_book_px == px) return;
    s_book_px = px;
    nvs_put_u8(NVS_KEY_BOOK_PX, px);
}

uint8_t app_settings_book_line_spacing(void) {
    return s_book_line_spacing;
}

void app_settings_set_book_line_spacing(uint8_t percent) {
    percent = clamp_book_line_spacing(percent);
    if (s_book_line_spacing == percent) return;
    s_book_line_spacing = percent;
    nvs_put_u8(NVS_KEY_BOOK_LSPACE, percent);
}

app_canvas_orient_t app_settings_canvas_orient(void) {
    return s_canvas_orient;
}

void app_settings_set_canvas_orient(app_canvas_orient_t orient) {
    if (orient > APP_CANVAS_ORIENT_AUTO) orient = APP_CANVAS_ORIENT_PORTRAIT;
    if (s_canvas_orient == orient) return;
    s_canvas_orient = orient;
    nvs_put_u8(NVS_KEY_CANVAS_ORIENT, (uint8_t)orient);
}

bool app_settings_book_shake(void) {
    return s_book_shake;
}

void app_settings_set_book_shake(bool on) {
    if (s_book_shake == on) return;
    s_book_shake = on;
    nvs_put_u8(NVS_KEY_BOOK_SHAKE, on ? 1 : 0);
}
