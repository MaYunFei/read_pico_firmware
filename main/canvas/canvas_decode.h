/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：画布图片解码。精确尺寸走全分辨率 PNG 解码；其它尺寸走有界解码器并
 * 等比放入逻辑画布。只接受 8 位 PNG。
 *
 * English: Canvas image decoding. Exact-size input uses full-resolution PNG
 * decoding; other sizes go through the bounded decoder and are fitted into the
 * logical canvas. Accepts 8-bit PNG only.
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

/// 释放解码结果。/ Release a decoded buffer.
void canvas_decode_free(void* pixels);

#ifdef __cplusplus
}
#endif
