/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：灰度量化、等比缩放与旋转 blit。全部是纯函数，宿主测试直接编译本文件。
 *
 * English: Grayscale quantization, aspect-fit scaling and rotated blits. All pure,
 * so the host tests compile this file directly.
 *
 * 冻结：不调用 epdiy 的逐点接口，不读全局显示状态。
 * Frozen: No epdiy per-pixel calls and no reads of global display state.
 */

#include "canvas_convert.h"

#include <stdlib.h>
#include <string.h>

// 16 级：0 最黑、15 最白。半字节序跟 epdiy / continuous_du 走：偶数 x 在低半字节。
// 16 levels: 0 is black and 15 is white. Nibble order follows epdiy / continuous_du:
// an even x sits in the low nibble.
#define CANVAS_LEVELS 16
#define CANVAS_MAX 255

static int clamp_unit(int v) {
    return v < 0 ? 0 : v > CANVAS_MAX ? CANVAS_MAX : v;
}

// 偶数索引写低半字节，奇数写高半字节，与 epdiy 的 epd_draw_pixel 完全一致。
// Even indices write the low nibble and odd ones the high nibble, exactly like epd_draw_pixel.
static void put_nibble(uint8_t* out, int index, int value) {
    uint8_t* cell = out + (index >> 1);
    if (index & 1) *cell = (uint8_t)((*cell & 0x0F) | ((value & 0x0F) << 4));
    else *cell = (uint8_t)((*cell & 0xF0) | (value & 0x0F));
}

// 读回顺序必须与 put_nibble 相同。/ Reading back must use the same order as put_nibble.
static int get_nibble(const uint8_t* in, int index) {
    uint8_t cell = in[index >> 1];
    return (index & 1) ? (cell >> 4) : (cell & 0x0F);
}

void canvas_dither_4bpp(const uint8_t* gray, int width, int height, uint8_t* out) {
    if (!gray || !out || width <= 0 || height <= 0) return;
    size_t row = (size_t)width + 2;
    int16_t* cur = calloc(row, sizeof(int16_t));
    int16_t* next = calloc(row, sizeof(int16_t));
    if (!cur || !next) {
        free(cur);
        free(next);
        return;
    }
    memset(out, 0, (size_t)width * (size_t)height / 2);

    for (int y = 0; y < height; ++y) {
        // 蛇形：奇数行反向，避免规则条纹。/ Serpentine: odd rows scan backwards to break up patterns.
        const int forward = (y & 1) == 0;
        for (int step = 0; step < width; ++step) {
            int x = forward ? step : width - 1 - step;
            int value = clamp_unit(gray[(size_t)y * (size_t)width + (size_t)x] + cur[x + 1]);
            int level = (value * (CANVAS_LEVELS - 1) + CANVAS_MAX / 2) / CANVAS_MAX;
            if (level < 0) level = 0;
            if (level > CANVAS_LEVELS - 1) level = CANVAS_LEVELS - 1;
            put_nibble(out, y * width + x, level);
            int error = value - level * CANVAS_MAX / (CANVAS_LEVELS - 1);
            int ahead = forward ? 1 : -1;
            cur[x + 1 + ahead] += (int16_t)(error * 7 / 16);
            next[x + 1 - ahead] += (int16_t)(error * 3 / 16);
            next[x + 1] += (int16_t)(error * 5 / 16);
            next[x + 1 + ahead] += (int16_t)(error * 1 / 16);
        }
        int16_t* swap = cur;
        cur = next;
        next = swap;
        memset(next, 0, row * sizeof(int16_t));
    }
    free(cur);
    free(next);
}

void canvas_blit_portrait_4bpp(
    const uint8_t* nibbles, int width, int height,
    uint8_t* framebuffer, int phys_width, int phys_height
) {
    if (!nibbles || !framebuffer) return;
    // 只有竖版画布才能映射到这块面板；别的尺寸交给调用方报错。
    // Only the portrait canvas maps onto this panel; other sizes are the caller's error to report.
    if (width != phys_height || height != phys_width) return;

    const int stride = phys_width / 2;
    for (int py = 0; py < phys_height; ++py) {
        // epdiy _rotate() 倒置竖屏：逻辑 (lx, ly) → 物理 (px = ly, py = ph - 1 - lx)。
        // epdiy _rotate() inverted portrait: logical (lx, ly) -> physical (px = ly, py = ph - 1 - lx).
        const int lx = phys_height - 1 - py;
        uint8_t* row = framebuffer + (size_t)py * (size_t)stride;
        for (int bx = 0; bx < stride; ++bx) {
            const int ly0 = bx * 2;
            const int ly1 = ly0 + 1;
            // 物理 x 就是逻辑 y：偶数列（ly0）进低半字节，奇数列进高半字节。
            // Physical x is logical y: the even column (ly0) takes the low nibble and the odd one the high nibble.
            const int a = get_nibble(nibbles, ly0 * width + lx);
            const int b = get_nibble(nibbles, ly1 * width + lx);
            row[bx] = (uint8_t)((b << 4) | a);
        }
    }
}

static int bit_at(const uint8_t* bits, int stride, int x, int y) {
    return (bits[(size_t)y * (size_t)stride + (size_t)(x >> 3)] >> (7 - (x & 7))) & 1;
}

void canvas_blit_portrait_1bpp(
    const uint8_t* bits, int stride, int width, int height,
    uint8_t* framebuffer, int phys_width, int phys_height
) {
    if (!bits || !framebuffer) return;
    if (width != phys_height || height != phys_width) return;
    if (stride < (width + 7) / 8) return;

    const int fb_stride = phys_width / 2;
    for (int py = 0; py < phys_height; ++py) {
        // 与 4bpp 相同：物理行 py 来自逻辑列 lx，字节内两个半字节来自相邻逻辑行。
        // Same as 4bpp: physical row py comes from logical column lx; the two nibbles
        // of a byte come from adjacent logical rows.
        const int lx = phys_height - 1 - py;
        uint8_t* row = framebuffer + (size_t)py * (size_t)fb_stride;
        for (int bx = 0; bx < fb_stride; ++bx) {
            const int ly0 = bx * 2;
            const int ly1 = ly0 + 1;
            const uint8_t a = bit_at(bits, stride, lx, ly0) ? 0x0F : 0x00;
            const uint8_t b = bit_at(bits, stride, lx, ly1) ? 0x0F : 0x00;
            // 与 4bpp 同序：偶数列在低半字节。/ Same order as 4bpp: the even column sits low.
            row[bx] = (uint8_t)((b << 4) | a);
        }
    }
}

void canvas_blit_landscape_4bpp(
    const uint8_t* nibbles, int width, int height,
    uint8_t* framebuffer, int phys_width, int phys_height
) {
    if (!nibbles || !framebuffer) return;
    // 横版就是面板原生朝向，没有轴交换；尺寸不符交给调用方报错。
    // Landscape is the panel's native frame with no axis swap; mismatched sizes are the caller's error.
    if (width != phys_width || height != phys_height) return;

    const int stride = phys_width / 2;
    for (int py = 0; py < phys_height; ++py) {
        uint8_t* row = framebuffer + (size_t)py * (size_t)stride;
        const int base = py * width;
        for (int bx = 0; bx < stride; ++bx) {
            // epdiy 横屏不做旋转：逻辑 x 就是物理 x，偶数 x 落在低半字节。
            // epdiy landscape does no rotation: logical x is physical x, and an even x lands in the low nibble.
            const int a = get_nibble(nibbles, base + bx * 2);
            const int b = get_nibble(nibbles, base + bx * 2 + 1);
            row[bx] = (uint8_t)((b << 4) | a);
        }
    }
}

void canvas_blit_landscape_1bpp(
    const uint8_t* bits, int stride, int width, int height,
    uint8_t* framebuffer, int phys_width, int phys_height
) {
    if (!bits || !framebuffer) return;
    if (width != phys_width || height != phys_height) return;
    if (stride < (width + 7) / 8) return;

    const int fb_stride = phys_width / 2;
    for (int py = 0; py < phys_height; ++py) {
        uint8_t* row = framebuffer + (size_t)py * (size_t)fb_stride;
        for (int bx = 0; bx < fb_stride; ++bx) {
            const uint8_t a = bit_at(bits, stride, bx * 2, py) ? 0x0F : 0x00;
            const uint8_t b = bit_at(bits, stride, bx * 2 + 1, py) ? 0x0F : 0x00;
            // 与 4bpp 同序：偶数 x 在低半字节。/ Same order as 4bpp: an even x sits low.
            row[bx] = (uint8_t)((b << 4) | a);
        }
    }
}

/* ---- 等比缩放 / Aspect-fit scaling ---- */

static uint8_t area_sample(
    const uint8_t* src, int sw, int sh, int out_w, int out_h, int x, int y
) {
    int x0 = (int)((int64_t)x * sw / out_w);
    int x1 = (int)((int64_t)(x + 1) * sw / out_w);
    int y0 = (int)((int64_t)y * sh / out_h);
    int y1 = (int)((int64_t)(y + 1) * sh / out_h);
    if (x1 <= x0) x1 = x0 + 1;
    if (y1 <= y0) y1 = y0 + 1;
    if (x1 > sw) x1 = sw;
    if (y1 > sh) y1 = sh;

    uint32_t sum = 0;
    unsigned count = 0;
    for (int sy = y0; sy < y1; ++sy) {
        const uint8_t* row = src + (size_t)sy * (size_t)sw;
        for (int sx = x0; sx < x1; ++sx) {
            sum += row[sx];
            ++count;
        }
    }
    return count ? (uint8_t)((sum + count / 2) / count) : 255;
}

static uint8_t bilinear_sample(
    const uint8_t* src, int sw, int sh, int out_w, int out_h, int x, int y
) {
    float fx = ((float)x + 0.5f) * (float)sw / (float)out_w - 0.5f;
    float fy = ((float)y + 0.5f) * (float)sh / (float)out_h - 0.5f;
    if (fx < 0.0f) fx = 0.0f;
    if (fy < 0.0f) fy = 0.0f;
    if (fx > (float)(sw - 1)) fx = (float)(sw - 1);
    if (fy > (float)(sh - 1)) fy = (float)(sh - 1);

    const int x0 = (int)fx;
    const int y0 = (int)fy;
    const int x1 = x0 + 1 < sw ? x0 + 1 : x0;
    const int y1 = y0 + 1 < sh ? y0 + 1 : y0;
    const float tx = fx - (float)x0;
    const float ty = fy - (float)y0;
    const uint8_t* top = src + (size_t)y0 * (size_t)sw;
    const uint8_t* bottom = src + (size_t)y1 * (size_t)sw;
    const float upper = (float)top[x0] + ((float)top[x1] - (float)top[x0]) * tx;
    const float lower = (float)bottom[x0] + ((float)bottom[x1] - (float)bottom[x0]) * tx;
    const float value = upper + (lower - upper) * ty;
    return (uint8_t)(value <= 0.0f ? 0.0f : value >= 255.0f ? 255.0f : value + 0.5f);
}

void canvas_fit_gray(
    const uint8_t* src, int src_width, int src_height,
    uint8_t* dst, int dst_width, int dst_height
) {
    if (!src || !dst || src_width <= 0 || src_height <= 0 ||
        dst_width <= 0 || dst_height <= 0) return;

    memset(dst, 255, (size_t)dst_width * (size_t)dst_height);

    // 先按宽高比取最大内接矩形：宽受限或高受限。
    // Take the largest inscribed rectangle by aspect ratio: width-bound or height-bound.
    int out_w, out_h;
    if ((int64_t)dst_width * src_height <= (int64_t)dst_height * src_width) {
        out_w = dst_width;
        out_h = (int)((int64_t)src_height * dst_width / src_width);
    } else {
        out_h = dst_height;
        out_w = (int)((int64_t)src_width * dst_height / src_height);
    }
    if (out_w < 1) out_w = 1;
    if (out_h < 1) out_h = 1;
    if (out_w > dst_width) out_w = dst_width;
    if (out_h > dst_height) out_h = dst_height;

    const int offset_x = (dst_width - out_w) / 2;
    const int offset_y = (dst_height - out_h) / 2;
    const int enlarge = out_w >= src_width && out_h >= src_height;

    for (int y = 0; y < out_h; ++y) {
        uint8_t* row = dst + (size_t)(offset_y + y) * (size_t)dst_width + (size_t)offset_x;
        for (int x = 0; x < out_w; ++x) {
            row[x] = enlarge
                ? bilinear_sample(src, src_width, src_height, out_w, out_h, x, y)
                : area_sample(src, src_width, src_height, out_w, out_h, x, y);
        }
    }
}
