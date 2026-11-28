/* SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：画布转换的宿主单元测试。覆盖量化、旋转映射、尺寸拒绝与确定性。
 * English: Host unit tests for canvas conversion: quantization, rotation mapping,
 * size rejection and determinism.
 *
 * 冻结：仅用于宿主测试；不链接 epdiy 或显示代码。
 * Frozen: Host tests only; never links epdiy or display code.
 */
#include "canvas_convert.h"

#include <assert.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define LW 684
#define LH 1216
#define PW 1216
#define PH 684

static uint8_t* alloc_gray(void) {
    uint8_t* p = malloc((size_t)LW * LH);
    assert(p);
    return p;
}

static uint8_t* alloc_fb(void) {
    uint8_t* p = malloc((size_t)PW * PH / 2);
    assert(p);
    return p;
}

// 物理 (px, py) 的低/高半字节：px 偶数在高半字节，奇数码在低半字节。
// Nibble at physical (px, py): even px sits in the high nibble, odd px in the low one.
static int fb_pixel(const uint8_t* fb, int px, int py) {
    uint8_t cell = fb[(size_t)py * (PW / 2) + (size_t)px / 2];
    return (px & 1) ? (cell & 0x0F) : (cell >> 4);
}

static void test_white(void) {
    uint8_t* gray = alloc_gray();
    uint8_t* nib = alloc_gray();
    uint8_t* fb = alloc_fb();
    memset(gray, 255, (size_t)LW * LH);
    canvas_dither_4bpp(gray, LW, LH, nib);
    canvas_blit_portrait_4bpp(nib, LW, LH, fb, PW, PH);
    for (size_t i = 0; i < (size_t)PW * PH / 2; ++i) assert(fb[i] == 0xFF);
    free(gray); free(nib); free(fb);
}

static void test_black(void) {
    uint8_t* gray = alloc_gray();
    uint8_t* nib = alloc_gray();
    uint8_t* fb = alloc_fb();
    memset(gray, 0, (size_t)LW * LH);
    canvas_dither_4bpp(gray, LW, LH, nib);
    canvas_blit_portrait_4bpp(nib, LW, LH, fb, PW, PH);
    for (size_t i = 0; i < (size_t)PW * PH / 2; ++i) assert(fb[i] == 0x00);
    free(gray); free(nib); free(fb);
}

// 逻辑 (lx, ly) 应落到物理 (px = ly, py = PH - 1 - lx)，与 epdiy 的倒置竖屏旋转一致。
// Logical (lx, ly) must land on physical (px = ly, py = PH - 1 - lx), matching epdiy's inverted portrait.
static void test_rotation_mapping(void) {
    uint8_t* gray = alloc_gray();
    uint8_t* nib = alloc_gray();
    uint8_t* fb = alloc_fb();
    memset(gray, 255, (size_t)LW * LH);
    gray[0] = 0;                          // (lx=0, ly=0)
    gray[1] = 0;                          // (lx=1, ly=0)
    gray[LW] = 0;                         // (lx=0, ly=1)
    gray[LW - 1] = 0;                     // (lx=683, ly=0)
    gray[(size_t)(LH - 1) * LW] = 0;      // (lx=0, ly=1215)
    canvas_dither_4bpp(gray, LW, LH, nib);
    canvas_blit_portrait_4bpp(nib, LW, LH, fb, PW, PH);

    // 纯黑纯白误差为零，映射应精确。/ Pure black and white carry zero error, so the mapping is exact.
    assert(fb_pixel(fb, 0, PH - 1) == 0);    // (0,0)
    assert(fb_pixel(fb, 0, PH - 2) == 0);    // (1,0)
    assert(fb_pixel(fb, 1, PH - 1) == 0);    // (0,1)
    assert(fb_pixel(fb, 0, 0) == 0);         // (683,0)
    assert(fb_pixel(fb, PW - 1, PH - 1) == 0); // (0,1215)
    assert(fb_pixel(fb, 1, PH - 2) == 15);   // (1,1) 仍是白
    assert(fb_pixel(fb, 2, PH - 1) == 15);   // (0,2) 仍是白
    assert(fb_pixel(fb, 0, PH - 3) == 15);   // (2,0) 仍是白
    free(gray); free(nib); free(fb);
}

static void test_size_rejected(void) {
    uint8_t* nib = alloc_gray();
    uint8_t* fb = alloc_fb();
    memset(nib, 0x55, (size_t)LW * LH);
    memset(fb, 0xAA, (size_t)PW * PH / 2);
    canvas_blit_portrait_4bpp(nib, LW - 1, LH, fb, PW, PH);
    canvas_blit_portrait_4bpp(nib, LW, LH - 1, fb, PW, PH);
    canvas_blit_portrait_4bpp(nib, PW, PH, fb, PW, PH);
    for (size_t i = 0; i < (size_t)PW * PH / 2; ++i) assert(fb[i] == 0xAA);
    free(nib); free(fb);
}

static void test_deterministic_midgray(void) {
    uint8_t* gray = alloc_gray();
    uint8_t* a = alloc_gray();
    uint8_t* b = alloc_gray();
    for (size_t i = 0; i < (size_t)LW * LH; ++i) gray[i] = (uint8_t)(i % 256);
    canvas_dither_4bpp(gray, LW, LH, a);
    canvas_dither_4bpp(gray, LW, LH, b);
    assert(memcmp(a, b, (size_t)LW * LH / 2) == 0);
    // 渐变必须有层次，不能坍缩成单一值。/ A gradient must keep levels, not collapse to one value.
    bool seen[16] = {0};
    for (size_t i = 0; i < (size_t)LW * LH / 2; ++i) {
        seen[a[i] >> 4] = true;
        seen[a[i] & 0x0F] = true;
    }
    int levels = 0;
    for (int i = 0; i < 16; ++i) levels += seen[i] ? 1 : 0;
    assert(levels >= 8);
    free(gray); free(a); free(b);
}

int main(void) {
    test_white();
    test_black();
    test_rotation_mapping();
    test_size_rejected();
    test_deterministic_midgray();
    printf("canvas host tests: ok\n");
    return 0;
}
