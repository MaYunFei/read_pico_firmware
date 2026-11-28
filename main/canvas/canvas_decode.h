/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：画布图片解码。只接受 8 位 PNG，解成 8 位灰度，尺寸必须等于逻辑画布。
 *
 * English: Canvas image decoding. Accepts 8-bit PNG only, decodes to 8-bit gray,
 * and requires the logical canvas size.
 *
 * 冻结：不解码 JPEG、不缩放、不写显示；失败不交出内存。
 * Frozen: No JPEG, no scaling and no display writes; failures release memory.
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

/// 释放解码结果。/ Release a decoded buffer.
void canvas_decode_free(void* pixels);

#ifdef __cplusplus
}
#endif
