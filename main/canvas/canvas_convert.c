/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：灰度量化与旋转 blit。两者都是纯函数，宿主测试直接编译本文件。
 *
 * English: Grayscale quantization and rotated blit. Both are pure, so the host
 * tests compile this file directly.
 *
 * 冻结：不调用 epdiy 的逐点接口，不读全局显示状态。
 * Frozen: No epdiy per-pixel calls and no reads of global display state.
 */

#include "canvas_convert.h"

#include <stdlib.h>
#include <string.h>

// 16 级：0 最黑、15 最白，和 epdiy 4bpp 的高半字节约定一致。
// 16 levels: 0 is black and 15 is white, matching epdiy's high-nibble convention.
#define CANVAS_LEVELS 16
#define CANVAS_MAX 255

static int clamp_unit(int v) {
    return v < 0 ? 0 : v > CANVAS_MAX ? CANVAS_MAX : v;
}

static void put_nibble(uint8_t* out, int index, int value) {
    uint8_t* cell = out + (index >> 1);
    if (index & 1) *cell = (uint8_t)((*cell & 0xF0) | (value & 0x0F));
    else *cell = (uint8_t)((*cell & 0x0F) | ((value & 0x0F) << 4));
}

static int get_nibble(const uint8_t* in, int index) {
    uint8_t cell = in[index >> 1];
    return (index & 1) ? (cell & 0x0F) : (cell >> 4);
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
            int a = get_nibble(nibbles, ly0 * width + lx);
            int b = get_nibble(nibbles, ly1 * width + lx);
            row[bx] = (uint8_t)((a << 4) | b);
        }
    }
}
