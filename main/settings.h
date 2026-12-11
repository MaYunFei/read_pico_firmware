/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * NVS 里的用户设置：睡眠档、字体路径、上次唤醒/开机原因、拿起唤醒开关、
 * 无线屏幕朝向档。
 *
 * User settings in NVS: sleep mode, font path, last wake/boot reason,
 * pickup-wake switch, wireless-screen orientation gear.
 */

#pragma once

#include <stdbool.h>
#include <stdint.h>

/// 默认关机。浅睡：按键回原页；拿起唤醒默认关。软睡：SOFT_SLEEP 拉低 EN，再短按开机。关机：EN=0，长按开机。
/// Default is off. Light: key returns to the page; pickup-wake defaults off. Soft sleep: SOFT_SLEEP drops EN, then a short press boots. Off: EN=0, long-press to boot.
typedef enum {
    APP_SLEEP_LIGHT = 0,
    APP_SLEEP_DEEP = 1,
    APP_SLEEP_OFF = 2,
} app_sleep_mode_t;

void app_settings_init(void);
app_sleep_mode_t app_settings_sleep_mode(void);
void app_settings_set_sleep_mode(app_sleep_mode_t mode);
const char* app_sleep_mode_name(app_sleep_mode_t mode);
/// 空路径表示固件内建字体；非空为 SD 上的 TTF。/ Empty path is the built-in font; non-empty is a TTF on the SD card.
const char* app_settings_font_path(void);
void app_settings_set_font_path(const char* path);
/// 上次浅睡唤醒源（app_wake_source_t），掉电也保留。/ Last light-sleep wake source (app_wake_source_t); kept across power loss.
uint8_t app_settings_last_wake(void);
void app_settings_set_last_wake(uint8_t src);
/// 最近一次非 0 的 PMU wake_reason。STATUS 报 0 时用这个回显。/ Last non-zero PMU wake_reason. Used when STATUS reports 0.
uint8_t app_settings_last_boot(void);
void app_settings_set_last_boot(uint8_t reason);
/// 浅睡拿起唤醒。默认关；有加速度计也不会自动开。/ Light-sleep pickup wake. Defaults off; an accelerometer does not turn it on.
bool app_settings_pickup_wake(void);
void app_settings_set_pickup_wake(bool on);
/// 插电静默多少分钟后进 WiFi 省电档。默认关。
/// Minutes of idle on mains before the WiFi power-save gear; off by default.
typedef enum {
    APP_ECO_OFF = 0,   ///< 不进省电档 / never
    APP_ECO_3MIN = 1,  ///< 3 分钟 / 3 minutes
    APP_ECO_10MIN = 2, ///< 10 分钟 / 10 minutes
    APP_ECO_30MIN = 3, ///< 30 分钟 / 30 minutes
} app_eco_t;
/// 省电阈值，掉电保留。/ Power-save threshold, kept across power loss.
app_eco_t app_settings_eco(void);
/// 越界值按「关」保存。/ Out-of-range values are stored as off.
void app_settings_set_eco(app_eco_t eco);
/// 无线屏幕朝向档：竖屏、横屏、自动跟随加速度计。默认竖屏。
/// / Wireless screen orientation gear: portrait, landscape, or auto-follow the accelerometer. Portrait by default.
typedef enum {
    APP_CANVAS_ORIENT_PORTRAIT = 0,
    APP_CANVAS_ORIENT_LANDSCAPE = 1,
    APP_CANVAS_ORIENT_AUTO = 2,
} app_canvas_orient_t;

/// 无线屏幕朝向档，掉电保留。/ Wireless screen orientation gear, kept across power loss.
app_canvas_orient_t app_settings_canvas_orient(void);
/// 越界值按竖屏保存。/ Out-of-range values are stored as portrait.
void app_settings_set_canvas_orient(app_canvas_orient_t orient);

/// 阅读默认字号，36..72、步长 4，默认 48。/ Default reading size, 36..72 in steps of 4, initially 48.
uint8_t app_settings_book_px(void);
/// 无效字号恢复 48。/ Invalid sizes fall back to 48.
void app_settings_set_book_px(uint8_t px);
/// 阅读行距百分比，120..220，默认 150。/ Reading line spacing percent, 120..220, initially 150.
uint8_t app_settings_book_line_spacing(void);
/// 越界值夹紧到 120..220。/ Out-of-range values clamp to 120..220.
void app_settings_set_book_line_spacing(uint8_t percent);
/// 实验性晃动翻页，默认关闭。/ Experimental shake page turn, off by default.
bool app_settings_book_shake(void);
/// 保存实验性晃动翻页开关。/ Persist the experimental shake page-turn switch.
void app_settings_set_book_shake(bool on);
