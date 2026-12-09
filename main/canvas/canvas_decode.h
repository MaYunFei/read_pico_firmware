/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：画布图片解码。精确尺寸走全分辨率 PNG 解码；其它尺寸走有界解码器并
 * 等比放入逻辑画布。竖版 684×1216 与横版 1216×684 各有一条入口。只接受 8 位 PNG。
 *
 * English: Canvas image decoding. Exact-size input uses full-resolution PNG
 * decoding; other sizes go through the bounded decoder and are fitted into the
 * logical canvas. Portrait 684x1216 and landscape 1216x684 each have an entry point.
 * Accepts 8-bit PNG only.
 *
 * 冻结：不解码 JPEG、不写显示；失败不交出内存。
 * Frozen: No JPEG and no display writes; failures release memory.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/// 解码 PNG 为 684×1216 灰度。失败返回 false，输出清空。
/// Decode a PNG into 684x1216 grayscale. On failure returns false and clears outputs.
bool canvas_decode_png(
    const uint8_t* data, size_t len, uint8_t** gray, int* width, int* height
);

/// 解码任意尺寸 PNG，等比放入 684×1216 并填白。成功时 *out 由 PSRAM 分配，调用方 free()。
/// Decode an arbitrary-size PNG and letterbox it into 684x1216. On success *out is
/// PSRAM-allocated and the caller frees it.
bool canvas_decode_fit_to_canvas(const uint8_t* data, size_t len, uint8_t** out);

/// 解码指定尺寸的 PNG 灰度；尺寸与 want_width、want_height 不符返回 false。
/// Decode a PNG into grayscale of the given size; a mismatch with want_width and
/// want_height returns false.
bool canvas_decode_png_ex(
    const uint8_t* data, size_t len, int want_width, int want_height,
    uint8_t** gray, int* width, int* height
);

/// 解码任意尺寸 PNG，等比放入给定画布并填白；横版传 want_width=1216、want_height=684。
/// Decode an arbitrary-size PNG and letterbox it into the given canvas; pass
/// want_width=1216, want_height=684 for landscape.
bool canvas_decode_fit_ex(
    const uint8_t* data, size_t len, int want_width, int want_height, uint8_t** out
);

/// 释放解码结果。/ Release a decoded buffer.
void canvas_decode_free(void* pixels);

#ifdef __cplusplus
}
#endif
