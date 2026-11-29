/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：本地虚拟小纸屏的显示接口替身。只声明虚拟设备实际链接的 epdiy 符号，
 * 像素布局与真机一致（偶数 x 在低半字节，奇数 x 在高半字节）。
 *
 * English: Display shim for the local virtual Read Pico screen. It declares only
 * the epdiy symbols the virtual device links, with the same nibble layout as the
 * device (even x in the low nibble, odd x in the high nibble).
 *
 * 冻结：仅供虚拟设备与宿主预览使用，不参与固件构建。
 * Frozen: Virtual-device and host-preview use only; never part of the firmware build.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

/// 矩形，与 epdiy 一致 / Rect, matching epdiy.
typedef struct {
    int x;
    int y;
    int width;
    int height;
} EpdRect;

/// 字型对齐位，取真机头文件的数值 / Font alignment bits, same values as the device header.
enum EpdFontFlags {
    EPD_DRAW_ALIGN_LEFT = 0x2,
    EPD_DRAW_ALIGN_RIGHT = 0x4,
    EPD_DRAW_ALIGN_CENTER = 0x8,
};

/// 旋转枚举，取值与 epdiy 一致 / Rotation enum with epdiy's values.
enum EpdRotation {
    EPD_ROT_LANDSCAPE = 0,
    EPD_ROT_PORTRAIT = 1,
    EPD_ROT_INVERTED_LANDSCAPE = 2,
    EPD_ROT_INVERTED_PORTRAIT = 3,
};

int epd_width(void);
int epd_height(void);
int epd_rotated_display_width(void);
int epd_rotated_display_height(void);
enum EpdRotation epd_get_rotation(void);
void epd_draw_pixel(int x, int y, uint8_t color, uint8_t* framebuffer);
void epd_fill_rect(EpdRect rect, uint8_t color, uint8_t* framebuffer);
void epd_fill_circle_helper(
    int x0, int y0, int r, int corners, int delta, uint8_t color, uint8_t* framebuffer
);
void epd_fill_triangle(
    int x0, int y0, int x1, int y1, int x2, int y2, uint8_t color, uint8_t* framebuffer
);
void epd_draw_rotated_image(EpdRect image_area, const uint8_t* image_buffer, uint8_t* framebuffer);
