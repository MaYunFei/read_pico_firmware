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
#include "canvas_persist_header.h"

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

// 物理 (px, py) 的半字节值：偶数 px 在低半字节，奇数 px 在高半字节，与 epdiy / continuous_du 一致。
// Nibble at physical (px, py): an even px sits in the low nibble and an odd px high, as epdiy / continuous_du do.
static int fb_pixel(const uint8_t* fb, int px, int py) {
    uint8_t cell = fb[(size_t)py * (PW / 2) + (size_t)px / 2];
    return (px & 1) ? (cell >> 4) : (cell & 0x0F);
}

// 按 epd_draw_pixel 的规则逐点写参考 framebuffer：偶 x → 低半字节，奇 x → 高半字节。
// Reference per-pixel write following epd_draw_pixel: even x into the low nibble, odd x into the high one.
static void ref_draw_pixel(uint8_t* fb, int px, int py, int value) {
    uint8_t* cell = fb + (size_t)py * (PW / 2) + (size_t)px / 2;
    if (px & 1) *cell = (uint8_t)((*cell & 0x0F) | ((value & 0x0F) << 4));
    else *cell = (uint8_t)((*cell & 0xF0) | (value & 0x0F));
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

// 奇偶相邻像素必须各进各的半字节：半字节互换会让本测试失败。
// Adjacent even/odd pixels must land in their own nibbles; a swap fails this test.
static void test_portrait_nibble_pair_order(void) {
    uint8_t* gray = alloc_gray();
    uint8_t* nib = alloc_gray();
    uint8_t* fb = alloc_fb();
    memset(gray, 0, (size_t)LW * LH);
    // 逻辑 (lx=0, ly=0) 白、(lx=0, ly=1) 黑：落到物理 py=PH-1 的第 0 字节。
    // Logical (lx=0, ly=0) white and (lx=0, ly=1) black land in byte 0 of physical row PH-1.
    gray[0] = 255;
    canvas_dither_4bpp(gray, LW, LH, nib);
    canvas_blit_portrait_4bpp(nib, LW, LH, fb, PW, PH);
    const size_t offset = (size_t)(PH - 1) * (PW / 2);
    // 偶 x（逻辑 ly=0）低半字节、奇 x（逻辑 ly=1）高半字节。
    // Even x (logical ly=0) is low and odd x (logical ly=1) high.
    assert(fb[offset] == 0x0F);
    assert(fb_pixel(fb, 0, PH - 1) == 15);
    assert(fb_pixel(fb, 1, PH - 1) == 0);

    // 反过来：ly=0 黑、ly=1 白 → 同一个字节变成低 0 高 15。
    // The other way round: ly=0 black and ly=1 white gives low 0 and high 15 in the same byte.
    memset(gray, 0, (size_t)LW * LH);
    gray[LW] = 255;
    canvas_dither_4bpp(gray, LW, LH, nib);
    canvas_blit_portrait_4bpp(nib, LW, LH, fb, PW, PH);
    assert(fb[offset] == 0xF0);
    assert(fb_pixel(fb, 0, PH - 1) == 0);
    assert(fb_pixel(fb, 1, PH - 1) == 15);
    free(gray); free(nib); free(fb);
}

// 全图逐字节与「按 epdiy 逐点写」的参考结果比较：半字节序一错就整屏差。
// Compare the whole framebuffer byte for byte against a reference built with epdiy's per-pixel rule:
// a wrong nibble order shows up across the whole screen.
static void test_portrait_matches_epdiy_pixel_rule(void) {
    uint8_t* gray = alloc_gray();
    uint8_t* nib = alloc_gray();
    uint8_t* fb = alloc_fb();
    uint8_t* ref = alloc_fb();
    for (int ly = 0; ly < LH; ++ly) {
        for (int lx = 0; lx < LW; ++lx) {
            gray[(size_t)ly * LW + lx] = ((lx / 3 + ly / 5) & 1) ? 255 : 0;
        }
    }
    canvas_dither_4bpp(gray, LW, LH, nib);
    canvas_blit_portrait_4bpp(nib, LW, LH, fb, PW, PH);
    memset(ref, 0, (size_t)PW * PH / 2);
    for (int ly = 0; ly < LH; ++ly) {
        for (int lx = 0; lx < LW; ++lx) {
            const int px = ly;
            const int py = PH - 1 - lx;
            ref_draw_pixel(ref, px, py, gray[(size_t)ly * LW + lx] ? 15 : 0);
        }
    }
    assert(memcmp(fb, ref, (size_t)PW * PH / 2) == 0);
    free(gray); free(nib); free(fb); free(ref);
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
    // 点亮 (0,0)、(0,1) 与最后一个像素；其余为黑（nibble 0），fb 先铺白好验证覆盖。
    // Light up (0,0), (0,1) and the very last pixel; everything else is 0 (black) over a white fb.
    // 偶 x 在低半字节、奇 x 在高半字节：只点亮偶 x 的字节写作 0x0F。
    // The low nibble holds the even x and the high nibble the odd x, so an even-only white byte is 0x0F.
    nib[0] = 0x0F;
    nib[(size_t)LAND_W / 2] = 0x0F;
    nib[(size_t)LAND_W * LAND_H / 2 - 1] = 0xF0;

    canvas_blit_landscape_4bpp(nib, LAND_W, LAND_H, fb, PW, PH);
    assert(fb[0] == 0x0F);
    assert(fb_pixel(fb, 0, 0) == 15);
    assert(fb_pixel(fb, 0, 1) == 15);
    assert(fb_pixel(fb, PW - 1, PH - 1) == 15);
    assert(fb_pixel(fb, 1, 0) == 0);
    assert(fb_pixel(fb, 2, 0) == 0);
    assert(fb_pixel(fb, 0, 2) == 0);
    free(nib); free(fb);
}

// 横版没有轴交换，输入与输出必须逐字节相同；半字节互换会让整块都不相等。
// Landscape has no axis swap, so input and output must match byte for byte; a nibble swap breaks every byte.
static void test_landscape_4bpp_is_byte_identity(void) {
    uint8_t* nib = alloc_gray();
    uint8_t* fb = alloc_fb();
    uint8_t* ref = alloc_fb();
    for (size_t i = 0; i < (size_t)LAND_W * LAND_H / 2; ++i) {
        nib[i] = (uint8_t)((i * 37 + 11) & 0xFF);
    }
    memset(fb, 0, (size_t)PW * PH / 2);
    canvas_blit_landscape_4bpp(nib, LAND_W, LAND_H, fb, PW, PH);
    assert(memcmp(nib, fb, (size_t)PW * PH / 2) == 0);

    // 同图也必须与「按 epdiy 逐点写」的参考一致。
    // The same frame must also match a reference written with epdiy's per-pixel rule.
    memset(ref, 0, (size_t)PW * PH / 2);
    for (int py = 0; py < LAND_H; ++py) {
        for (int px = 0; px < LAND_W; ++px) {
            const size_t index = (size_t)py * LAND_W + px;
            const uint8_t cell = nib[index >> 1];
            const int value = (index & 1) ? (cell >> 4) : (cell & 0x0F);
            ref_draw_pixel(ref, px, py, value);
        }
    }
    assert(memcmp(fb, ref, (size_t)PW * PH / 2) == 0);
    free(nib); free(fb); free(ref);
}

static void test_landscape_1bpp_identity(void) {
    uint8_t* bits = alloc_bits();
    uint8_t* fb = alloc_fb();
    memset(bits, 0xFF, (size_t)LAND_BIT_STRIDE * LAND_H);
    memset(fb, 0x00, (size_t)PW * PH / 2);
    canvas_blit_landscape_1bpp(bits, LAND_BIT_STRIDE, LAND_W, LAND_H, fb, PW, PH);
    for (size_t i = 0; i < (size_t)PW * PH / 2; ++i) assert(fb[i] == 0xFF);

    // 先只让 (1,0) 为黑：第 0 字节的高半字节（奇 x）清 0。
    // Start with only (1,0) black: byte 0 clears its high nibble (odd x).
    bit_set(bits, 1, 0, 0);
    canvas_blit_landscape_1bpp(bits, LAND_BIT_STRIDE, LAND_W, LAND_H, fb, PW, PH);
    assert(fb[0] == 0x0F);
    assert(fb_pixel(fb, 0, 0) == 15);
    assert(fb_pixel(fb, 1, 0) == 0);

    // 再让 (0,0) 也为黑：低半字节（偶 x）跟着清 0。
    // Then make (0,0) black too: the low nibble (even x) clears as well.
    bit_set(bits, 0, 0, 0);
    canvas_blit_landscape_1bpp(bits, LAND_BIT_STRIDE, LAND_W, LAND_H, fb, PW, PH);
    assert(fb[0] == 0x00);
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

/* ---- 持久帧帧头 / Persisted frame header ---- */

// v2 带时钟几何的往返：字段一一对上，帧头写满 68 字节。
// v2 roundtrip with clock geometry: every field survives and the header is the full 68 bytes.
static void test_persist_header_roundtrip_with_clock(void) {
    canvas_persist_header_t in = {
        .version = CANVAS_PERSIST_VERSION,
        .width = 1216,
        .height = 684,
        .format = CANVAS_PERSIST_FORMAT_4BPP,
        .length = (uint32_t)(1216u * 684u / 2u),
        .crc = 0xDEADBEEFu,
        .clock_valid = true,
        .clock_x = 44,
        .clock_y = 82,
        .clock_width = 530,
        .clock_height = 336,
        .time_px = 186,
        .date_px = 31,
        .date_gap = 78,
    };
    snprintf(in.font, sizeof(in.font), "%s", "ChillDuanSansVF");

    uint8_t raw[CANVAS_PERSIST_HEADER_SIZE];
    assert(canvas_persist_header_pack(&in, raw, sizeof(raw)) == CANVAS_PERSIST_HEADER_SIZE);
    assert(canvas_persist_magic_ok(raw));

    canvas_persist_header_t out;
    assert(canvas_persist_header_unpack(raw, sizeof(raw), &out));
    assert(out.version == 2);
    assert(out.width == 1216 && out.height == 684);
    assert(out.format == CANVAS_PERSIST_FORMAT_4BPP);
    assert(out.length == in.length);
    assert(out.crc == in.crc);
    assert(out.clock_valid);
    assert(out.clock_x == 44 && out.clock_y == 82);
    assert(out.clock_width == 530 && out.clock_height == 336);
    assert(out.time_px == 186 && out.date_px == 31 && out.date_gap == 78);
    assert(strcmp(out.font, "ChillDuanSansVF") == 0);
}

// v2 不带几何：标志位清空，读回来 clock_valid 为 false。
// v2 without geometry: the flag stays clear and the reader reports clock_valid false.
static void test_persist_header_without_clock(void) {
    canvas_persist_header_t in = {
        .version = CANVAS_PERSIST_VERSION,
        .width = 684,
        .height = 1216,
        .format = CANVAS_PERSIST_FORMAT_4BPP,
        .length = (uint32_t)(684u * 1216u / 2u),
        .crc = 1u,
    };
    uint8_t raw[CANVAS_PERSIST_HEADER_SIZE];
    assert(canvas_persist_header_pack(&in, raw, sizeof(raw)) == CANVAS_PERSIST_HEADER_SIZE);
    canvas_persist_header_t out;
    assert(canvas_persist_header_unpack(raw, sizeof(raw), &out));
    assert(!out.clock_valid);
    assert(out.font[0] == '\0');
}

// v1 帧（升级前写入的）：24 字节头，解出来没有几何，长度自洽。
// A v1 frame written before the upgrade: a 24-byte header decodes with no geometry.
static void test_persist_header_reads_v1_without_clock(void) {
    canvas_persist_header_t in = {
        .version = 1,
        .width = 1216,
        .height = 684,
        .format = CANVAS_PERSIST_FORMAT_4BPP,
        .length = (uint32_t)(1216u * 684u / 2u),
        .crc = 0x12345678u,
    };
    uint8_t raw[CANVAS_PERSIST_HEADER_SIZE];
    memset(raw, 0xAA, sizeof(raw));
    assert(canvas_persist_header_pack(&in, raw, sizeof(raw)) == CANVAS_PERSIST_HEADER_V1_SIZE);

    canvas_persist_header_t out;
    assert(canvas_persist_header_unpack(raw, CANVAS_PERSIST_HEADER_V1_SIZE, &out));
    assert(out.version == 1);
    assert(!out.clock_valid);
    assert(out.width == 1216 && out.height == 684);
    assert(out.crc == 0x12345678u);
    assert(canvas_persist_header_len(1) == CANVAS_PERSIST_HEADER_V1_SIZE);
    assert(canvas_persist_header_len(2) == CANVAS_PERSIST_HEADER_SIZE);
    assert(canvas_persist_header_len(3) == 0);
}

// 坏魔数、未知版本、截断的头都必须被拒绝。
// Bad magic, an unknown version and a truncated header are all rejected.
static void test_persist_header_rejects_bad_input(void) {
    canvas_persist_header_t in = {
        .version = CANVAS_PERSIST_VERSION,
        .width = 1216,
        .height = 684,
        .format = CANVAS_PERSIST_FORMAT_4BPP,
        .length = 1u,
        .crc = 0u,
        .clock_valid = true,
    };
    uint8_t raw[CANVAS_PERSIST_HEADER_SIZE];
    assert(canvas_persist_header_pack(&in, raw, sizeof(raw)) == CANVAS_PERSIST_HEADER_SIZE);

    canvas_persist_header_t out;
    uint8_t bad[CANVAS_PERSIST_HEADER_SIZE];
    memcpy(bad, raw, sizeof(bad));
    bad[0] = 'X';
    assert(!canvas_persist_header_unpack(bad, sizeof(bad), &out));

    memcpy(bad, raw, sizeof(bad));
    canvas_persist_put_u16(bad + 4, 9u);
    assert(!canvas_persist_header_unpack(bad, sizeof(bad), &out));

    assert(!canvas_persist_header_unpack(raw, CANVAS_PERSIST_HEADER_V1_SIZE - 1, &out));
    assert(!canvas_persist_header_unpack(raw, CANVAS_PERSIST_HEADER_V1_SIZE, &out));
    // 缓冲区不够时不写。/ Never writes into a buffer that is too small.
    assert(canvas_persist_header_pack(&in, bad, 8) == 0);
}

int main(void) {
    test_white();
    test_black();
    test_rotation_mapping();
    test_portrait_nibble_pair_order();
    test_portrait_matches_epdiy_pixel_rule();
    test_size_rejected();
    test_deterministic_midgray();
    test_bitmap_white_black();
    test_bitmap_rotation_mapping();
    test_bitmap_rejects_bad_shape();
    test_landscape_identity_4bpp();
    test_landscape_4bpp_is_byte_identity();
    test_landscape_1bpp_identity();
    test_fit_letterbox();
    test_fit_downscale_average();
    test_fit_exact_copy();
    test_fit_upscale_fills();
    test_persist_header_roundtrip_with_clock();
    test_persist_header_without_clock();
    test_persist_header_reads_v1_without_clock();
    test_persist_header_rejects_bad_input();
    printf("canvas host tests: ok\n");
    return 0;
}
