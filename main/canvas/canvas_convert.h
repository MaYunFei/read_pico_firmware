/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：灰度图到面板 framebuffer 的纯转换。16 级 Floyd–Steinberg 量化、等比
 * 放入画布、1bpp 直传展开，以及按固件竖屏或横屏写入 4bpp framebuffer。
 * 不分配内存、不碰硬件。
 *
 * English: Pure grayscale-to-framebuffer conversion: 16-level Floyd–Steinberg,
 * aspect-fit scaling, 1bpp expansion, and the portrait or landscape 4bpp blit.
 * No allocation and no hardware access.
 *
 * 冻结：目标画布尺寸与面板尺寸不符时直接返回，不写 framebuffer。
 * Frozen: Mismatched canvas or panel sizes return without writing the framebuffer.
 */
#pragma once

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/// 16 级蛇形 Floyd–Steinberg 量化，输出 4bpp（每字节两像素，偶数 x 在低半字节）。
/// 16-level serpentine Floyd–Steinberg, output 4bpp (two pixels per byte, even x in the low nibble).
void canvas_dither_4bpp(
    const uint8_t* gray, int width, int height, uint8_t* out_nibbles
);

/// 把竖版 4bpp 量化结果按 EPD_ROT_INVERTED_PORTRAIT 写入物理 framebuffer。
/// 只有 width == phys_height 且 height == phys_width 时才写；半字节序同 epdiy（偶 x 低半字节）。
/// Blit portrait 4bpp into the physical framebuffer with EPD_ROT_INVERTED_PORTRAIT.
/// Writes only when width == phys_height and height == phys_width; nibble order follows
/// epdiy (even x in the low nibble).
void canvas_blit_portrait_4bpp(
    const uint8_t* nibbles, int width, int height,
    uint8_t* framebuffer, int phys_width, int phys_height
);

/// 把横版 4bpp 量化结果按 EPD_ROT_LANDSCAPE 写入物理 framebuffer。
/// 只有 width == phys_width 且 height == phys_height 时才写；半字节序同 epdiy（偶 x 低半字节），
/// 因此输入行与输出行逐字节相同。
/// Blit landscape 4bpp into the physical framebuffer with EPD_ROT_LANDSCAPE.
/// Writes only when width == phys_width and height == phys_height; nibble order follows
/// epdiy (even x in the low nibble), so each input row is byte-identical to the output row.
void canvas_blit_landscape_4bpp(
    const uint8_t* nibbles, int width, int height,
    uint8_t* framebuffer, int phys_width, int phys_height
);

/// 把竖版 1bpp 位图（行首对齐，MSB 先，1 为白）展开并旋转写入 4bpp framebuffer。
/// 只有 width == phys_height 且 height == phys_width 时才写；stride 至少 (width + 7) / 8。
/// Expand a portrait 1bpp bitmap (row-aligned, MSB first, 1 = white) and rotate it into
/// the 4bpp framebuffer. Writes only when width == phys_height and height == phys_width;
/// stride must be at least (width + 7) / 8.
void canvas_blit_portrait_1bpp(
    const uint8_t* bits, int stride, int width, int height,
    uint8_t* framebuffer, int phys_width, int phys_height
);

/// 把横版 1bpp 位图（行首对齐，MSB 先，1 为白）展开写入 4bpp framebuffer。
/// 只有 width == phys_width 且 height == phys_height 时才写；stride 至少 (width + 7) / 8。
/// Expand a landscape 1bpp bitmap (row-aligned, MSB first, 1 = white) into the 4bpp
/// framebuffer. Writes only when width == phys_width and height == phys_height;
/// stride must be at least (width + 7) / 8.
void canvas_blit_landscape_1bpp(
    const uint8_t* bits, int stride, int width, int height,
    uint8_t* framebuffer, int phys_width, int phys_height
);

/// 灰度图等比放入目标画布，四周填白；缩小用面积平均，放大用双线性。
/// Fit a grayscale image into the target canvas with white margins; area-average
/// when shrinking and bilinear when enlarging.
void canvas_fit_gray(
    const uint8_t* src, int src_width, int src_height,
    uint8_t* dst, int dst_width, int dst_height
);

#ifdef __cplusplus
}
#endif
