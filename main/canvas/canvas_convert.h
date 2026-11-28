/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：灰度图到面板 framebuffer 的纯转换。先按 16 级 Floyd–Steinberg 量化，
 * 再按固件的倒置竖屏旋转写进 4bpp framebuffer。不分配内存、不碰硬件。
 *
 * English: Pure grayscale-to-framebuffer conversion. Quantize to 16 levels with
 * Floyd–Steinberg, then write 4bpp through the firmware's inverted-portrait
 * rotation. No allocation and no hardware access.
 *
 * 冻结：只处理与逻辑画布等大的输入；尺寸不符直接返回，不写 framebuffer。
 * Frozen: Only same-size logical canvas input; mismatched sizes return without writing.
 */
#pragma once

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/// 16 级蛇形 Floyd–Steinberg 量化，输出 4bpp（每字节两像素，高半字节为左像素）。
/// 16-level serpentine Floyd–Steinberg, output 4bpp (two pixels per byte, high nibble left).
void canvas_dither_4bpp(
    const uint8_t* gray, int width, int height, uint8_t* out_nibbles
);

/// 把竖版 4bpp 量化结果按 EPD_ROT_INVERTED_PORTRAIT 写入物理 framebuffer。
/// 只有 width == phys_height 且 height == phys_width 时才写。
/// Blit portrait 4bpp into the physical framebuffer with EPD_ROT_INVERTED_PORTRAIT.
/// Writes only when width == phys_height and height == phys_width.
void canvas_blit_portrait_4bpp(
    const uint8_t* nibbles, int width, int height,
    uint8_t* framebuffer, int phys_width, int phys_height
);

#ifdef __cplusplus
}
#endif
