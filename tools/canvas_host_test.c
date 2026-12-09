/* SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：画布转换的宿主单元测试。覆盖量化、1bpp 展开、旋转映射、等比缩放、
 * 尺寸拒绝与确定性。
 * English: Host unit tests for canvas conversion: quantization, 1bpp expansion,
 * rotation mapping, aspect-fit scaling, size rejection and determinism.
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
#define BIT_STRIDE ((LW + 7) / 8)
// 横版画布就是面板原生尺寸，行字节数另算。
// The landscape canvas matches the panel's native frame and needs its own row stride.
#define LAND_W PW
#define LAND_H PH
#define LAND_BIT_STRIDE ((LAND_W + 7) / 8)

static uint8_t* alloc_gray(void) {
    uint8_t* p = malloc((size_t)LW * LH);
    assert(p);
    return p;
}

static uint8_t* alloc_bits(void) {
    uint8_t* p = malloc((size_t)BIT_STRIDE * LH);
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

static void bit_set(uint8_t* bits, int x, int y, int value) {
    uint8_t* cell = bits + (size_t)y * BIT_STRIDE + (size_t)(x >> 3);
    uint8_t mask = (uint8_t)(0x80u >> (x & 7));
    if (value) *cell |= mask;
    else *cell &= (uint8_t)~mask;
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

static void test_bitmap_white_black(void) {
    uint8_t* bits = alloc_bits();
    uint8_t* fb = alloc_fb();
    memset(bits, 0xFF, (size_t)BIT_STRIDE * LH);
    memset(fb, 0x00, (size_t)PW * PH / 2);
    canvas_blit_portrait_1bpp(bits, BIT_STRIDE, LW, LH, fb, PW, PH);
    for (size_t i = 0; i < (size_t)PW * PH / 2; ++i) assert(fb[i] == 0xFF);

    memset(bits, 0x00, (size_t)BIT_STRIDE * LH);
    memset(fb, 0xFF, (size_t)PW * PH / 2);
    canvas_blit_portrait_1bpp(bits, BIT_STRIDE, LW, LH, fb, PW, PH);
    for (size_t i = 0; i < (size_t)PW * PH / 2; ++i) assert(fb[i] == 0x00);
    free(bits); free(fb);
}

// 1bpp 与 4bpp 必须落到同一个物理位置。
// 1bpp must land on exactly the same physical pixels as 4bpp.
static void test_bitmap_rotation_mapping(void) {
    uint8_t* bits = alloc_bits();
    uint8_t* fb = alloc_fb();
    memset(bits, 0xFF, (size_t)BIT_STRIDE * LH);
    bit_set(bits, 0, 0, 0);
    bit_set(bits, 1, 0, 0);
    bit_set(bits, 0, 1, 0);
    bit_set(bits, LW - 1, 0, 0);
    bit_set(bits, 0, LH - 1, 0);
    canvas_blit_portrait_1bpp(bits, BIT_STRIDE, LW, LH, fb, PW, PH);

    assert(fb_pixel(fb, 0, PH - 1) == 0);
    assert(fb_pixel(fb, 0, PH - 2) == 0);
    assert(fb_pixel(fb, 1, PH - 1) == 0);
    assert(fb_pixel(fb, 0, 0) == 0);
    assert(fb_pixel(fb, PW - 1, PH - 1) == 0);
    assert(fb_pixel(fb, 1, PH - 2) == 15);
    assert(fb_pixel(fb, 2, PH - 1) == 15);
    assert(fb_pixel(fb, 0, PH - 3) == 15);
    free(bits); free(fb);
}

static void test_bitmap_rejects_bad_shape(void) {
    uint8_t* bits = alloc_bits();
    uint8_t* fb = alloc_fb();
    memset(bits, 0xFF, (size_t)BIT_STRIDE * LH);
    memset(fb, 0xAA, (size_t)PW * PH / 2);
    canvas_blit_portrait_1bpp(bits, BIT_STRIDE - 1, LW, LH, fb, PW, PH);
    canvas_blit_portrait_1bpp(bits, BIT_STRIDE, LW - 1, LH, fb, PW, PH);
    canvas_blit_portrait_1bpp(bits, BIT_STRIDE, LW, LH - 1, fb, PW, PH);
    canvas_blit_portrait_1bpp(bits, BIT_STRIDE, PW, PH, fb, PW, PH);
    for (size_t i = 0; i < (size_t)PW * PH / 2; ++i) assert(fb[i] == 0xAA);
    free(bits); free(fb);
}

/* ---- 横版 / Landscape ---- */

// 横版就是面板原生朝向：逻辑 (lx, ly) 直落物理 (px = lx, py = ly)，不做轴交换。
// Landscape is the panel's native frame: logical (lx, ly) lands on physical (px = lx, py = ly).
static void test_landscape_identity_4bpp(void) {
    uint8_t* nib = alloc_gray();
    uint8_t* fb = alloc_fb();
    memset(nib, 0x00, (size_t)LAND_W * LAND_H / 2);
    memset(fb, 0xFF, (size_t)PW * PH / 2);
    // 点亮 (0,0)、(0,1) 与最后一个像素；其余为黑（ nibble 0），fb 先铺白好验证覆盖。
    // Light up (0,0), (0,1) and the very last pixel; everything else is 0 (black) over a white fb.
    nib[0] = 0xF0;
    nib[(size_t)LAND_W / 2] = 0xF0;
    nib[(size_t)LAND_W * LAND_H / 2 - 1] = 0x0F;

    canvas_blit_landscape_4bpp(nib, LAND_W, LAND_H, fb, PW, PH);
    assert(fb_pixel(fb, 0, 0) == 15);
    assert(fb_pixel(fb, 0, 1) == 15);
    assert(fb_pixel(fb, PW - 1, PH - 1) == 15);
    assert(fb_pixel(fb, 1, 0) == 0);
    assert(fb_pixel(fb, 2, 0) == 0);
    assert(fb_pixel(fb, 0, 2) == 0);
    free(nib); free(fb);
}

static void test_landscape_1bpp_identity(void) {
    uint8_t* bits = alloc_bits();
    uint8_t* fb = alloc_fb();
    memset(bits, 0xFF, (size_t)LAND_BIT_STRIDE * LAND_H);
    memset(fb, 0x00, (size_t)PW * PH / 2);
    canvas_blit_landscape_1bpp(bits, LAND_BIT_STRIDE, LAND_W, LAND_H, fb, PW, PH);
    for (size_t i = 0; i < (size_t)PW * PH / 2; ++i) assert(fb[i] == 0xFF);

    // 竖版尺寸或行字节不足时必须被拒绝，不能静默写入。
    // A portrait size or a short row stride must be rejected, never silently written.
    memset(fb, 0xAA, (size_t)PW * PH / 2);
    canvas_blit_landscape_1bpp(bits, BIT_STRIDE, LW, LH, fb, PW, PH);
    canvas_blit_landscape_1bpp(bits, LAND_BIT_STRIDE - 1, LAND_W, LAND_H, fb, PW, PH);
    canvas_blit_landscape_4bpp(bits, LW, LH, fb, PW, PH);
    for (size_t i = 0; i < (size_t)PW * PH / 2; ++i) assert(fb[i] == 0xAA);
    free(bits); free(fb);
}

static void test_fit_letterbox(void) {
    uint8_t src[4 * 2];
    uint8_t out[8 * 8];
    memset(src, 0, sizeof(src));
    memset(out, 0xAA, sizeof(out));
    // 2:1 放进 1:1，等比后 8×4，上下各 2 行白边。
    // A 2:1 source into 1:1 keeps 8x4 with two white rows on each side.
    canvas_fit_gray(src, 4, 2, out, 8, 8);
    for (int y = 0; y < 8; ++y) {
        for (int x = 0; x < 8; ++x) {
            uint8_t want = (y < 2 || y >= 6) ? 255 : 0;
            assert(out[y * 8 + x] == want);
        }
    }
}

static void test_fit_downscale_average(void) {
    uint8_t src[4] = {0, 255, 0, 255};
    uint8_t out[1];
    canvas_fit_gray(src, 2, 2, out, 1, 1);
    assert(out[0] == 128);
}

static void test_fit_exact_copy(void) {
    uint8_t src[6] = {0, 1, 2, 3, 4, 5};
    uint8_t out[6];
    memset(out, 0xAA, sizeof(out));
    canvas_fit_gray(src, 3, 2, out, 3, 2);
    assert(memcmp(src, out, sizeof(src)) == 0);
}

static void test_fit_upscale_fills(void) {
    uint8_t src[4] = {0, 0, 0, 0};
    uint8_t out[8 * 8];
    memset(out, 0xAA, sizeof(out));
    canvas_fit_gray(src, 2, 2, out, 8, 8);
    for (size_t i = 0; i < sizeof(out); ++i) assert(out[i] == 0);
}

int main(void) {
    test_white();
    test_black();
    test_rotation_mapping();
    test_size_rejected();
    test_deterministic_midgray();
    test_bitmap_white_black();
    test_bitmap_rotation_mapping();
    test_bitmap_rejects_bad_shape();
    test_landscape_identity_4bpp();
    test_landscape_1bpp_identity();
    test_fit_letterbox();
    test_fit_downscale_average();
    test_fit_exact_copy();
    test_fit_upscale_fills();
    printf("canvas host tests: ok\n");
    return 0;
}
