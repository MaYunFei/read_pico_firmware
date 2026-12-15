/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：时钟看板绘制执行器。把 `clock_board_layout` 输出的操作列表落到 4bpp
 * framebuffer：形状、矢量天气图标与文字；不排布局、不画 CLOCK 时间，不动态分配。
 *
 * English: Paint executor for the clock board. Applies the op list from
 * `clock_board_layout` onto a 4bpp framebuffer: shapes, vector weather icons and
 * text; it neither lays out nor paints CLOCK time, and never allocates.
 *
 * 冻结：CLOCK 操作一律跳过，时间由调用方用 clock_paint() 画。
 * Frozen: CLOCK ops are always skipped; the caller paints time with clock_paint().
 */
#pragma once

#include <stddef.h>
#include <stdint.h>

#include "clock_board_layout.h"
#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

/// 看板字体路径集合 / Font path set for the clock board.
typedef struct {
    const char* sans_path;     ///< 无衬线 TTF 路径；空则用当前字体 / NULL keeps the current font
    const char* serif_path;    ///< 衬线 TTF 路径；空或打不开时用无衬线回退 / NULL or open failure falls back to sans
    const char* restore_path;  ///< 渲染完恢复到的路径；空则停在无衬线 / NULL leaves sans active
} clock_board_fonts_t;

/// 把绘制操作列表落到 4bpp fb；不绘制 CLOCK 操作（时间由调用方/clock_paint 画）。
/// Apply the draw ops onto a 4bpp fb; CLOCK ops are skipped (the caller/clock_paint paints time).
esp_err_t clock_board_render(const clock_draw_op_t* ops, size_t count, uint8_t* fb,
                             const clock_board_fonts_t* fonts);

#ifdef __cplusplus
}
#endif
