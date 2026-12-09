/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：画布 PNG 解码。stb_image 的实现已在 book_image.c 里，这里只取声明，
 * 复用同一套有界 PSRAM 分配器，避免重复实例化。非画布尺寸的图片走传书页的
 * 有界解码器，再等比放入逻辑画布；竖版与横版画布共用同一条路径。
 *
 * English: Canvas PNG decoding. stb_image's implementation already lives in
 * book_image.c, so this file only takes the declarations and reuses that bounded
 * PSRAM allocator instead of instantiating a second copy. Non-canvas sizes go
 * through the reader's bounded decoder and are then fitted into the logical canvas.
 *
 * 冻结：只认 PNG 签名；不写显示；输入上限由调用方保证。
 * Frozen: PNG signature only; no display writes; the caller enforces the size limit.
 */

#include "canvas_decode.h"

#include <stdlib.h>
#include <string.h>

#include "book_image.h"
#include "canvas_convert.h"
#include "esp_heap_caps.h"
#include "read_pico_canvas.h"
#ifdef ESP_PLATFORM
#include "esp_log.h"
static const char* TAG = "canvas_decode";
#endif

// 宏只在实现里生效，这里保持与 book_image.c 一致，避免符号集合不同。
// The macros only affect the implementation; keep them equal to book_image.c so the symbol sets match.
#define STBI_ONLY_JPEG
#define STBI_ONLY_PNG
#define STBI_NO_STDIO
#define STBI_NO_SIMD
#define STBI_NO_HDR
#define STBI_NO_LINEAR
#define STBI_MAX_DIMENSIONS 4096
#include "../book/vendor/stb_image.h"

static const unsigned char s_png_magic[8] = {0x89, 'P', 'N', 'G', '\r', '\n', 0x1A, '\n'};

bool canvas_decode_png(const uint8_t* data, size_t len, uint8_t** gray, int* width, int* height) {
    return canvas_decode_png_ex(data, len, READ_PICO_CANVAS_WIDTH, READ_PICO_CANVAS_HEIGHT,
                                gray, width, height);
}

bool canvas_decode_png_ex(
    const uint8_t* data, size_t len, int want_width, int want_height,
    uint8_t** gray, int* width, int* height
) {
    if (!gray || !width || !height) return false;
    *gray = NULL;
    *width = *height = 0;
    if (!data || len < 24 || len > READ_PICO_CANVAS_MAX_BYTES) return false;
    if (memcmp(data, s_png_magic, sizeof(s_png_magic)) != 0) return false;
    if (memcmp(data + 12, "IHDR", 4) != 0) return false;

    // IHDR 在最前面，先看尺寸，非画布尺寸直接交给有界缩放路径，避免白解码整张图。
    // IHDR comes first; check the size before decoding so off-size images go straight
    // to the bounded scaling path instead of being decoded in full.
    const uint32_t png_width = ((uint32_t)data[16] << 24) | ((uint32_t)data[17] << 16) |
                               ((uint32_t)data[18] << 8) | data[19];
    const uint32_t png_height = ((uint32_t)data[20] << 24) | ((uint32_t)data[21] << 16) |
                                ((uint32_t)data[22] << 8) | data[23];
    if (png_width != (uint32_t)want_width || png_height != (uint32_t)want_height) return false;

    int w = 0, h = 0, channels = 0;
    unsigned char* pixels = stbi_load_from_memory(data, (int)len, &w, &h, &channels, 1);
    if (!pixels) {
#ifdef ESP_PLATFORM
        ESP_LOGW(TAG, "stbi failed len=%zu reason=%s", len, stbi_failure_reason());
#endif
        return false;
    }
    if (w != want_width || h != want_height) {
#ifdef ESP_PLATFORM
        ESP_LOGW(TAG, "bad size %dx%d (want %dx%d)", w, h, want_width, want_height);
#endif
        stbi_image_free(pixels);
        return false;
    }
    *gray = pixels;
    *width = w;
    *height = h;
    return true;
}

void canvas_decode_free(void* pixels) {
    if (pixels) stbi_image_free(pixels);
}

bool canvas_decode_fit_to_canvas(const uint8_t* data, size_t len, uint8_t** out) {
    return canvas_decode_fit_ex(data, len, READ_PICO_CANVAS_WIDTH, READ_PICO_CANVAS_HEIGHT, out);
}

bool canvas_decode_fit_ex(
    const uint8_t* data, size_t len, int want_width, int want_height, uint8_t** out
) {
    if (!out) return false;
    *out = NULL;
    if (!data || len < sizeof(s_png_magic) ||
        memcmp(data, s_png_magic, sizeof(s_png_magic)) != 0) {
        return false;
    }
    if (want_width <= 0 || want_height <= 0) return false;

    uint8_t* source = NULL;
    uint16_t width = 0, height = 0;
    const size_t budget = (size_t)want_width * (size_t)want_height;
    if (!book_image_decode(data, len, budget, &source, &width, &height)) {
#ifdef ESP_PLATFORM
        ESP_LOGW(TAG, "bounded decode failed len=%zu", len);
#endif
        return false;
    }

    uint8_t* canvas = heap_caps_malloc(budget, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!canvas) {
        free(source);
        return false;
    }
    canvas_fit_gray(source, width, height, canvas, want_width, want_height);
    free(source);
    *out = canvas;
    return true;
}
