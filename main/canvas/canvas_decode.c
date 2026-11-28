/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：画布 PNG 解码。stb_image 的实现已在 book_image.c 里，这里只取声明，
 * 复用同一套有界 PSRAM 分配器，避免重复实例化。
 *
 * English: Canvas PNG decoding. stb_image's implementation already lives in
 * book_image.c, so this file only takes the declarations and reuses that bounded
 * PSRAM allocator instead of instantiating a second copy.
 *
 * 冻结：只认 PNG 签名；不做缩放；输入上限由调用方保证。
 * Frozen: PNG signature only; no scaling; the caller enforces the size limit.
 */

#include "canvas_decode.h"

#include <string.h>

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
    if (!gray || !width || !height) return false;
    *gray = NULL;
    *width = *height = 0;
    if (!data || len < sizeof(s_png_magic) || len > READ_PICO_CANVAS_MAX_BYTES) return false;
    if (memcmp(data, s_png_magic, sizeof(s_png_magic)) != 0) return false;

    int w = 0, h = 0, channels = 0;
    unsigned char* pixels = stbi_load_from_memory(data, (int)len, &w, &h, &channels, 1);
    if (!pixels) {
#ifdef ESP_PLATFORM
        ESP_LOGW(TAG, "stbi failed len=%zu reason=%s", len, stbi_failure_reason());
#endif
        return false;
    }
    if (w != READ_PICO_CANVAS_WIDTH || h != READ_PICO_CANVAS_HEIGHT) {
#ifdef ESP_PLATFORM
        ESP_LOGW(TAG, "bad size %dx%d (want %dx%d)", w, h, READ_PICO_CANVAS_WIDTH, READ_PICO_CANVAS_HEIGHT);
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
