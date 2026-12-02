/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：本地虚拟小纸屏。直接链接固件的 listen_payload.c、book_layout.c、
 * ui_kit.c 与 stb_truetype，在宿主上跑一个听书页：HTTP 收章节、WebSocket
 * 收状态并回 tap/control，另开调试接口导出 684×1216 PNG、模拟触摸与按键。
 * 目的只有一个：不起真机也能看到与固件同源的排版与反白。
 *
 * English: Local virtual Read Pico screen. It links the firmware's
 * listen_payload.c, book_layout.c, ui_kit.c and stb_truetype directly and runs a
 * listen page on the host: chapters over HTTP, state over WebSocket with reverse
 * tap/control, plus debug endpoints for a 684x1216 PNG and simulated touch and
 * keys. Its only goal is to show the same layout and highlighting as the device
 * without flashing hardware.
 *
 * 冻结：只给本地调试，不进固件构建；不改正文、不播放音频、不写闪存。
 * Frozen: Local debugging only, never part of the firmware build; it never edits
 * text, plays audio or writes flash.
 */
#include <arpa/inet.h>
#include <ctype.h>
#include <errno.h>
#include <limits.h>
#include <math.h>
#include <netinet/in.h>
#include <pthread.h>
#include <signal.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>
#include <zlib.h>

#define STB_TRUETYPE_IMPLEMENTATION
#include "stb_truetype.h"

#include "book_layout.h"
#include "epdiy.h"
#include "esp_err.h"
#include "listen_payload.h"
#include "ttf_font.h"
#include "ui_kit.h"

#define DEV_W 684
#define DEV_H 1216
#define DEV_FB_BYTES (DEV_W * DEV_H / 2)

#define LISTEN_PX_MIN 36
#define LISTEN_PX_MAX 72
#define LISTEN_LINE_MIN 120
#define LISTEN_LINE_MAX 220
#define LISTEN_LINE_DEFAULT 150
#define LISTEN_STATUS_H 52

// 跟读布局从顶边 24 起步，让正文占满标题与底栏之间的整块高度。
// The reading layout starts 24px from the top so the text fills the whole band between title and bar.
#define LISTEN_READING_TOP 24
// 浮层工具条：2×3 按钮网格，面板顶到状态栏上方。
// Overlay toolbar: a 2x3 button grid; the panel ends just above the status bar.
#define LISTEN_TOOL_COLS 2
#define LISTEN_TOOL_ROWS 3
#define LISTEN_TOOL_COUNT (LISTEN_TOOL_COLS * LISTEN_TOOL_ROWS)
// 面板顶部三条提示文字占的高度：分隔线留白 + 3 行小字。
// Head height of the panel: rule spacing plus three small-text lines.
#define LISTEN_TOOL_HEAD_H 112

#define MAX_HTTP_HEADER 16384
#define MAX_LISTEN_FRAME 65536

/* ---- 显示替身 / Display shim ---- */

// 逻辑方向即物理方向，虚拟 framebuffer 不需要旋转。
// Logical orientation equals physical orientation; the virtual framebuffer needs no rotation.
int epd_width(void) { return DEV_W; }
int epd_height(void) { return DEV_H; }
int epd_rotated_display_width(void) { return DEV_W; }
int epd_rotated_display_height(void) { return DEV_H; }
enum EpdRotation epd_get_rotation(void) { return EPD_ROT_LANDSCAPE; }

const char* esp_err_to_name(esp_err_t err) {
    switch (err) {
        case ESP_OK: return "ESP_OK";
        case ESP_FAIL: return "ESP_FAIL";
        case ESP_ERR_NOT_FOUND: return "ESP_ERR_NOT_FOUND";
        case ESP_ERR_INVALID_STATE: return "ESP_ERR_INVALID_STATE";
        case ESP_ERR_INVALID_ARG: return "ESP_ERR_INVALID_ARG";
        case ESP_ERR_NO_MEM: return "ESP_ERR_NO_MEM";
        default: return "ESP_ERR";
    }
}

// 与 epdiy 相同的半字节布局：偶数 x 写低半字节，奇数 x 写高半字节。
// Same nibble layout as epdiy: even x in the low nibble, odd x in the high nibble.
void epd_draw_pixel(int x, int y, uint8_t color, uint8_t* framebuffer) {
    if (!framebuffer || x < 0 || x >= DEV_W || y < 0 || y >= DEV_H) return;
    uint8_t* p = &framebuffer[y * DEV_W / 2 + x / 2];
    if (x % 2) *p = (uint8_t)((*p & 0x0F) | (color & 0xF0));
    else *p = (uint8_t)((*p & 0xF0) | (color >> 4));
}

static void epd_hline(int x, int y, int length, uint8_t color, uint8_t* fb) {
    for (int i = 0; i < length; ++i) epd_draw_pixel(x + i, y, color, fb);
}

static void epd_vline(int x, int y, int length, uint8_t color, uint8_t* fb) {
    for (int i = 0; i < length; ++i) epd_draw_pixel(x, y + i, color, fb);
}

void epd_fill_rect(EpdRect rect, uint8_t color, uint8_t* framebuffer) {
    for (int y = rect.y; y < rect.y + rect.height; ++y) {
        epd_hline(rect.x, y, rect.width, color, framebuffer);
    }
}

// 复制 epdiy 的中点圆，供圆角按钮使用。
// Copy epdiy's midpoint circle so rounded buttons match the device.
void epd_fill_circle_helper(
    int x0, int y0, int r, int corners, int delta, uint8_t color, uint8_t* framebuffer
) {
    if (r <= 0) return;
    int f = 1 - r;
    int ddF_x = 1;
    int ddF_y = -2 * r;
    int x = 0;
    int y = r;
    int px = x;
    int py = y;
    delta++;
    while (x < y) {
        if (f >= 0) {
            y--;
            ddF_y += 2;
            f += ddF_y;
        }
        x++;
        ddF_x += 2;
        f += ddF_x;
        if (x < y + 1) {
            if (corners & 1) epd_vline(x0 + x, y0 - y, 2 * y + delta, color, framebuffer);
            if (corners & 2) epd_vline(x0 - x, y0 - y, 2 * y + delta, color, framebuffer);
        }
        if (y != py) {
            if (corners & 1) epd_vline(x0 + py, y0 - px, 2 * px + delta, color, framebuffer);
            if (corners & 2) epd_vline(x0 - py, y0 - px, 2 * px + delta, color, framebuffer);
            py = y;
        }
        px = x;
    }
}

static void swap_int(int* a, int* b) {
    int t = *a;
    *a = *b;
    *b = t;
}

// 复制 epdiy 的扫描线三角形，菜单把手画同一个箭头。
// Copy epdiy's scanline triangle so the menu handle draws the same arrow.
void epd_fill_triangle(
    int x0, int y0, int x1, int y1, int x2, int y2, uint8_t color, uint8_t* framebuffer
) {
    if (y0 > y1) { swap_int(&y0, &y1); swap_int(&x0, &x1); }
    if (y1 > y2) { swap_int(&y1, &y2); swap_int(&x1, &x2); }
    if (y0 > y1) { swap_int(&y0, &y1); swap_int(&x0, &x1); }
    int a, b;
    if (y0 == y2) {
        a = b = x0;
        if (x1 < a) a = x1; else if (x1 > b) b = x1;
        if (x2 < a) a = x2; else if (x2 > b) b = x2;
        epd_hline(a, y0, b - a + 1, color, framebuffer);
        return;
    }
    int dx01 = x1 - x0, dy01 = y1 - y0, dx02 = x2 - x0, dy02 = y2 - y0;
    int dx12 = x2 - x1, dy12 = y2 - y1;
    int32_t sa = 0, sb = 0;
    int y = y0;
    int last = y1 == y2 ? y1 : y1 - 1;
    for (; y <= last; ++y) {
        a = x0 + sa / dy01;
        b = x0 + sb / dy02;
        sa += dx01;
        sb += dx02;
        if (a > b) swap_int(&a, &b);
        epd_hline(a, y, b - a + 1, color, framebuffer);
    }
    sa = (int32_t)dx12 * (y - y1);
    sb = (int32_t)dx02 * (y - y0);
    for (; y <= y2; ++y) {
        a = x1 + sa / dy12;
        b = x0 + sb / dy02;
        sa += dx12;
        sb += dx02;
        if (a > b) swap_int(&a, &b);
        epd_hline(a, y, b - a + 1, color, framebuffer);
    }
}

// 虚拟设备不带开机图，按 epdiy 的 4bpp 复制规则保留一个可用实现。
// The virtual device has no boot image; keep an epdiy-compatible 4bpp copy anyway.
void epd_draw_rotated_image(EpdRect area, const uint8_t* image, uint8_t* framebuffer) {
    if (!image) return;
    for (int y = 0; y < area.height; ++y) {
        for (int x = 0; x < area.width; ++x) {
            size_t index = (size_t)y * (size_t)area.width + (size_t)x;
            if (area.width % 2) index += (size_t)y;
            uint8_t value = (index % 2) ? (uint8_t)((image[index / 2] & 0xF0) >> 4)
                                        : (uint8_t)(image[index / 2] & 0x0F);
            epd_draw_pixel(area.x + x, area.y + y, (uint8_t)(value << 4), framebuffer);
        }
    }
}

/* ---- 字体后端 / Font backend ---- */

typedef struct {
    uint32_t codepoint;
    int px;
    int width, height, left, top, advance;
    uint8_t* bitmap;
} glyph_t;

static stbtt_fontinfo s_font;
static unsigned char* s_font_data;
static bool s_font_ready;
static int s_raw_ascent;
static glyph_t* s_glyphs;
static size_t s_glyph_count;
static size_t s_glyph_cap;
static uint8_t s_cover[256];

static int clamp_px(int px) {
    if (px < 12) return 12;
    if (px > 120) return 120;
    return px;
}

static void cover_lut_init(void) {
    static bool ready;
    if (ready) return;
    for (int i = 0; i < 256; ++i) {
        float t = (float)i / 255.f;
        int v = (int)(255.f * powf(t, TTF_COVER_GAMMA) + 0.5f);
        if (v < 0) v = 0;
        if (v > 255) v = 255;
        s_cover[i] = (uint8_t)v;
    }
    ready = true;
}

static uint8_t mix_ink(uint8_t alpha, uint8_t fg, uint8_t bg) {
    return (uint8_t)(bg + s_cover[alpha] * ((int)fg - (int)bg) / 255);
}

static bool load_font_file(const char* path) {
    FILE* f = fopen(path, "rb");
    if (!f) return false;
    if (fseek(f, 0, SEEK_END) != 0) { fclose(f); return false; }
    long size = ftell(f);
    if (size <= 0) { fclose(f); return false; }
    rewind(f);
    s_font_data = malloc((size_t)size);
    if (!s_font_data) { fclose(f); return false; }
    if (fread(s_font_data, 1, (size_t)size, f) != (size_t)size) {
        fclose(f);
        free(s_font_data);
        s_font_data = NULL;
        return false;
    }
    fclose(f);
    int offset = stbtt_GetFontOffsetForIndex(s_font_data, 0);
    if (offset < 0 || !stbtt_InitFont(&s_font, s_font_data, offset)) {
        free(s_font_data);
        s_font_data = NULL;
        return false;
    }
    int descent = 0, gap = 0;
    stbtt_GetFontVMetrics(&s_font, &s_raw_ascent, &descent, &gap);
    cover_lut_init();
    s_font_ready = true;
    return true;
}

static glyph_t* glyph_get(uint32_t codepoint, int px) {
    for (size_t i = 0; i < s_glyph_count; ++i) {
        if (s_glyphs[i].codepoint == codepoint && s_glyphs[i].px == px) return &s_glyphs[i];
    }
    if (s_glyph_count == s_glyph_cap) {
        size_t cap = s_glyph_cap ? s_glyph_cap * 2 : 256;
        glyph_t* next = realloc(s_glyphs, cap * sizeof(*next));
        if (!next) return NULL;
        s_glyphs = next;
        s_glyph_cap = cap;
    }
    int gid = stbtt_FindGlyphIndex(&s_font, (int)codepoint);
    if (gid < 0) return NULL;
    float scale = stbtt_ScaleForPixelHeight(&s_font, (float)px);
    int x0 = 0, y0 = 0, x1 = 0, y1 = 0;
    stbtt_GetGlyphBitmapBox(&s_font, gid, scale, scale, &x0, &y0, &x1, &y1);
    int width = x1 - x0;
    int height = y1 - y0;
    if (width < 0) width = 0;
    if (height < 0) height = 0;
    int advance = 0, lsb = 0;
    stbtt_GetGlyphHMetrics(&s_font, gid, &advance, &lsb);
    glyph_t* glyph = &s_glyphs[s_glyph_count++];
    memset(glyph, 0, sizeof(*glyph));
    glyph->codepoint = codepoint;
    glyph->px = px;
    glyph->width = width;
    glyph->height = height;
    glyph->left = x0;
    glyph->top = -y0;
    glyph->advance = (int)lroundf(advance * scale);
    if (width > 0 && height > 0) {
        glyph->bitmap = malloc((size_t)width * (size_t)height);
        if (glyph->bitmap) {
            stbtt_MakeGlyphBitmap(&s_font, glyph->bitmap, width, height, width, scale, scale, gid);
        }
    }
    return glyph;
}

static uint32_t decode_utf8(const char** cursor) {
    const unsigned char* p = (const unsigned char*)*cursor;
    if (!*p) return 0;
    uint32_t cp;
    int n;
    if (p[0] < 0x80) { cp = p[0]; n = 1; }
    else if ((p[0] & 0xe0) == 0xc0) { cp = p[0] & 0x1f; n = 2; }
    else if ((p[0] & 0xf0) == 0xe0) { cp = p[0] & 0x0f; n = 3; }
    else { cp = p[0] & 0x07; n = 4; }
    for (int i = 1; i < n; ++i) cp = (cp << 6) | (p[i] & 0x3f);
    *cursor += n;
    return cp;
}

static int measure_width(int px, const char* text) {
    float scale = stbtt_ScaleForPixelHeight(&s_font, (float)px);
    int width = 0;
    const char* cursor = text;
    while (*cursor) {
        uint32_t cp = decode_utf8(&cursor);
        int gid = stbtt_FindGlyphIndex(&s_font, (int)cp);
        int advance = 0, lsb = 0;
        stbtt_GetGlyphHMetrics(&s_font, gid, &advance, &lsb);
        width += (int)lroundf(advance * scale);
    }
    return width;
}

bool ttf_font_ready(void) { return s_font_ready; }

int ttf_text_width_px(int pixel_height, const char* text) {
    if (!s_font_ready || !text) return 0;
    return measure_width(clamp_px(pixel_height), text);
}

int ttf_ascender_px(int pixel_height) {
    if (!s_font_ready) return 0;
    pixel_height = clamp_px(pixel_height);
    return (int)lroundf(s_raw_ascent * stbtt_ScaleForPixelHeight(&s_font, (float)pixel_height));
}

void ttf_measure_line_px(int pixel_height, const char* text, int* above, int* below) {
    int max_above = 0, max_below = 0;
    if (s_font_ready && text) {
        pixel_height = clamp_px(pixel_height);
        const char* cursor = text;
        while (*cursor) {
            uint32_t cp = decode_utf8(&cursor);
            glyph_t* glyph = glyph_get(cp, pixel_height);
            if (!glyph) continue;
            if (glyph->top > max_above) max_above = glyph->top;
            int under = glyph->height - glyph->top;
            if (under > max_below) max_below = under;
        }
    }
    if (above) *above = max_above;
    if (below) *below = max_below;
}

void ttf_draw_text_px(
    uint8_t* framebuffer, int x, int y, int pixel_height, const char* text,
    enum EpdFontFlags align, uint8_t fg, uint8_t bg
) {
    if (!s_font_ready || !framebuffer || !text) return;
    cover_lut_init();
    pixel_height = clamp_px(pixel_height);
    int cursor_x = x;
    if (align & EPD_DRAW_ALIGN_CENTER) cursor_x = x - measure_width(pixel_height, text) / 2;
    else if (align & EPD_DRAW_ALIGN_RIGHT) cursor_x = x - measure_width(pixel_height, text);
    const char* cursor = text;
    while (*cursor) {
        uint32_t cp = decode_utf8(&cursor);
        glyph_t* glyph = glyph_get(cp, pixel_height);
        if (!glyph) continue;
        for (int gy = 0; glyph->bitmap && gy < glyph->height; ++gy) {
            int yy = y - glyph->top + gy;
            for (int gx = 0; gx < glyph->width; ++gx) {
                uint8_t alpha = glyph->bitmap[gy * glyph->width + gx];
                if (!alpha) continue;
                epd_draw_pixel(cursor_x + glyph->left + gx, yy,
                               (uint8_t)(mix_ink(alpha, fg, bg) << 4), framebuffer);
            }
        }
        cursor_x += glyph->advance;
    }
}

void ttf_draw_text_px_bw(
    uint8_t* framebuffer, int x, int y, int pixel_height, const char* text,
    enum EpdFontFlags align, uint8_t fg, uint8_t bg
) {
    if (!s_font_ready || !framebuffer || !text) return;
    pixel_height = clamp_px(pixel_height);
    int cursor_x = x;
    if (align & EPD_DRAW_ALIGN_CENTER) cursor_x = x - measure_width(pixel_height, text) / 2;
    else if (align & EPD_DRAW_ALIGN_RIGHT) cursor_x = x - measure_width(pixel_height, text);
    const char* cursor = text;
    while (*cursor) {
        uint32_t cp = decode_utf8(&cursor);
        glyph_t* glyph = glyph_get(cp, pixel_height);
        if (!glyph) continue;
        for (int gy = 0; glyph->bitmap && gy < glyph->height; ++gy) {
            int yy = y - glyph->top + gy;
            for (int gx = 0; gx < glyph->width; ++gx) {
                uint8_t alpha = glyph->bitmap[gy * glyph->width + gx];
                uint8_t ink = alpha >= 128 ? fg : bg;
                if (ink == bg) continue;
                epd_draw_pixel(cursor_x + glyph->left + gx, yy, (uint8_t)(ink << 4), framebuffer);
            }
        }
        cursor_x += glyph->advance;
    }
}

/* ---- 页面状态 / Page state ---- */

typedef struct {
    char* text;
    size_t text_len;
    uint32_t* starts;
    size_t count;
    unsigned seq;
    unsigned index;
    unsigned total;
    char id[LISTEN_MAX_CHAPTER_ID + 1];
    char title[LISTEN_MAX_TITLE + 1];
    char book_title[LISTEN_MAX_BOOK_TITLE + 1];
} chapter_t;

static pthread_mutex_t s_state_mu = PTHREAD_MUTEX_INITIALIZER;
static uint8_t s_fb[DEV_FB_BYTES];
static chapter_t s_chapter;
static int s_px = 48;
static int s_line_spacing = LISTEN_LINE_DEFAULT;
// 播放倍速按百分之一寄存，档位与设备端一致。/ Playback rate in hundredths, matching the device.
static uint16_t s_rate_x100 = LISTEN_RATE_X100_DEFAULT;
static const uint16_t kListenRates[] = {75, 100, 125, 150, 175, 200};
static size_t s_page;
static size_t s_sentence;
static bool s_playing;
static bool s_follow = true;
static bool s_toolbar;
static bool s_text_ready;
static bool s_connected;
static unsigned s_frames;
static unsigned s_failures;
static unsigned s_next_seq = 1;
static unsigned s_last_seq;
static int64_t s_start_ms;
static int64_t s_last_upload_ms;
static char s_url[64] = "http://127.0.0.1:8080";
static pthread_mutex_t s_ws_mu = PTHREAD_MUTEX_INITIALIZER;
static int s_ws_fd = -1;

static int64_t now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static bool reading_mode(void) {
    return s_chapter.text && book_layout_page_count() > 0;
}

// 跟读正文的固定矩形；排版与绘制共用。
// Fixed reading rect shared by layout and drawing.
static EpdRect reading_rect(void) {
    return (EpdRect){UI_MARGIN, LISTEN_READING_TOP, ui_content_width(),
                     UI_BAR_TOP - 8 - LISTEN_READING_TOP};
}

static EpdRect body_rect(void) {
    if (reading_mode()) return reading_rect();
    int bottom = UI_BAR_TOP - 8 - LISTEN_STATUS_H;
    return (EpdRect){UI_MARGIN, UI_CONTENT_TOP, ui_content_width(), bottom - UI_CONTENT_TOP};
}

static EpdRect status_rect(void) {
    if (reading_mode()) return ui_bar_rect(0, 1);
    return (EpdRect){UI_MARGIN, UI_BAR_TOP - 8 - LISTEN_STATUS_H, ui_content_width(), LISTEN_STATUS_H};
}

// 等待页保留底部两格大按钮；跟读页把它们收进浮层工具条。
// The waiting page keeps the two bottom cells; the reading page moves them into the overlay toolbar.
static EpdRect play_rect(void) { return ui_bar_rect(0, 2); }
static EpdRect full_rect(void) { return ui_bar_rect(1, 2); }

static EpdRect toolbar_panel(void) {
    int height = LISTEN_TOOL_HEAD_H + LISTEN_TOOL_ROWS * UI_BTN_H +
                 (LISTEN_TOOL_ROWS - 1) * UI_GAP + UI_PAD;
    return (EpdRect){UI_MARGIN - 8, UI_BAR_TOP - 8 - height, ui_content_width() + 16, height};
}

static EpdRect tool_rect(int i) {
    return ui_grid_rect(i % LISTEN_TOOL_COLS, LISTEN_TOOL_COLS, i / LISTEN_TOOL_COLS,
                        toolbar_panel().y + LISTEN_TOOL_HEAD_H, UI_BTN_H);
}

static int tool_hit(int x, int y) {
    for (int i = 0; i < LISTEN_TOOL_COUNT; ++i)
        if (ui_rect_hit(tool_rect(i), (uint16_t)x, (uint16_t)y)) return i;
    return -1;
}

static void copy_str(char* dst, size_t cap, const char* src) {
    if (!cap) return;
    if (!src) { dst[0] = 0; return; }
    size_t n = strlen(src);
    if (n >= cap) {
        n = cap - 1;
        while (n && ((unsigned char)src[n] & 0xc0) == 0x80) --n;
    }
    memcpy(dst, src, n);
    dst[n] = 0;
}

static void fit_text(char* text, int px, int width) {
    while (*text && ttf_text_width_px(px, text) > width) {
        size_t n = strlen(text) - 1;
        while (n && ((unsigned char)text[n] & 0xc0) == 0x80) --n;
        text[n] = 0;
    }
}

static void chapter_free(chapter_t* chapter) {
    free(chapter->text);
    free(chapter->starts);
    memset(chapter, 0, sizeof(*chapter));
}

static bool sentence_range(size_t* start, size_t* end) {
    if (!s_chapter.text || !s_chapter.count || s_sentence >= s_chapter.count) return false;
    *start = s_chapter.starts[s_sentence];
    *end = s_sentence + 1 < s_chapter.count ? s_chapter.starts[s_sentence + 1] : s_chapter.text_len;
    return *start < *end;
}

static size_t sentence_at(size_t offset) {
    if (!s_chapter.count) return SIZE_MAX;
    size_t lo = 0, hi = s_chapter.count;
    while (lo + 1 < hi) {
        size_t mid = lo + (hi - lo) / 2;
        if (s_chapter.starts[mid] <= offset) lo = mid;
        else hi = mid;
    }
    return s_chapter.starts[lo] <= offset ? lo : SIZE_MAX;
}

/* ---- 绘制 / Painting ---- */

static void draw_menu_handle(uint8_t* fb) {
    EpdRect btn = {
        epd_rotated_display_width() - UI_BAR_MARGIN - UI_MENU_BTN_SIZE,
        UI_BAR_TOP, UI_MENU_BTN_SIZE, UI_MENU_BTN_SIZE,
    };
    ui_draw_selected_round_rect(fb, btn, UI_BTN_RADIUS);
    int cx = btn.x + btn.width / 2;
    int cy = btn.y + btn.height / 2;
    epd_fill_triangle(cx, cy - 11, cx - 14, cy + 10, cx + 14, cy + 10, UI_GRAY_BLACK, fb);
}

static const char* subtitle_text(void) {
    static char text[200];
    if (s_chapter.text) {
        if (s_chapter.book_title[0] && s_chapter.title[0])
            snprintf(text, sizeof(text), "%s · %s", s_chapter.book_title, s_chapter.title);
        else if (s_chapter.title[0]) copy_str(text, sizeof(text), s_chapter.title);
        else if (s_chapter.book_title[0]) copy_str(text, sizeof(text), s_chapter.book_title);
        else snprintf(text, sizeof(text), "第 %u 节", s_chapter.index);
        fit_text(text, UI_PX_SUB, ui_content_width());
        return text;
    }
    return "Mac 播放，屏幕跟读";
}

static void draw_guidance(uint8_t* fb) {
    int y = UI_CONTENT_TOP + 60;
    if (!s_connected) {
        ui_text(fb, UI_MARGIN, y, UI_PX_LABEL, "等待 Mac 连接", EPD_DRAW_ALIGN_LEFT, false);
        ui_text(fb, UI_MARGIN, y + 70, UI_PX_CAPTION, "设备地址", EPD_DRAW_ALIGN_LEFT, false);
        ui_text(fb, UI_MARGIN, y + 116, UI_PX_VALUE, s_url, EPD_DRAW_ALIGN_LEFT, false);
        return;
    }
    ui_text(fb, UI_MARGIN, y, UI_PX_LABEL, "已连接，等待选择书籍", EPD_DRAW_ALIGN_LEFT, false);
    ui_text(fb, UI_MARGIN, y + 70, UI_PX_CAPTION, "设备地址", EPD_DRAW_ALIGN_LEFT, false);
    ui_text(fb, UI_MARGIN, y + 116, UI_PX_VALUE, s_url, EPD_DRAW_ALIGN_LEFT, false);
}

static void draw_body(uint8_t* fb) {
    if (!s_chapter.text) {
        draw_guidance(fb);
        return;
    }
    if (!book_layout_page_count()) {
        ui_text(fb, UI_MARGIN, UI_CONTENT_TOP + 60, UI_PX_LABEL, "排版失败", EPD_DRAW_ALIGN_LEFT, false);
        ui_text(fb, UI_MARGIN, UI_CONTENT_TOP + 130, UI_PX_CAPTION,
                "请等待播放端重新上传本章。", EPD_DRAW_ALIGN_LEFT, false);
        return;
    }
    size_t mark_start = 0, mark_end = 0;
    if (sentence_range(&mark_start, &mark_end))
        book_layout_draw_page_marked(fb, s_page, body_rect(), s_px, mark_start, mark_end);
    else
        book_layout_draw_page_marked(fb, s_page, body_rect(), s_px, 0, 0);
}

static void status_line(char* out, size_t cap) {
    const char* prefix = "";
    if (!s_connected) prefix = "已断开 · ";
    if (!s_chapter.text) {
        if (!s_connected) snprintf(out, cap, "等待 Mac 连接");
        else snprintf(out, cap, "已连接，等待选择书籍");
        return;
    }
    if (!book_layout_page_count()) {
        snprintf(out, cap, "%s排版失败，请重新上传本章", prefix);
        return;
    }
    if (!s_follow) {
        snprintf(out, cap, "%s正在读第 %u 页 · 点此回去", prefix, (unsigned)s_page + 1);
        return;
    }
    size_t pages = book_layout_page_count();
    snprintf(out, cap, "%s第 %u/%u 页 · %s %u/%u", prefix, (unsigned)s_page + 1,
             (unsigned)pages, s_playing ? "正在朗读" : "已暂停",
             (unsigned)s_sentence + 1, (unsigned)s_chapter.count);
}

static void draw_status(uint8_t* fb) {
    char text[192];
    status_line(text, sizeof(text));
    bool tappable = reading_mode() && !s_follow;
    int px = tappable ? UI_PX_BTN : UI_PX_CAPTION;
    int width = reading_mode() ? status_rect().width : ui_content_width();
    fit_text(text, px, width - 2 * UI_PAD);
    if (tappable) ui_draw_button(fb, status_rect(), text, false);
    else ui_text_vc(fb, UI_MARGIN, status_rect().y + status_rect().height / 2,
                    px, text, EPD_DRAW_ALIGN_LEFT, false);
}

static const char* tool_label(int i) {
    switch (i) {
        case 0: return s_playing ? "暂停" : "播放";
        case 1: return "重绘";
        case 2: return "字号 −";
        case 3: return "字号 +";
        case 4: return "倍速 −";
        default: return "倍速 +";
    }
}

// 当前倍速的短文本，与设备端浮层同格式。/ Short current-rate text, same shape as the device panel.
static const char* rate_label(void) {
    static char text[8];
    if (!listen_payload_rate_text(s_rate_x100, text, sizeof(text)))
        snprintf(text, sizeof(text), "1.0");
    return text;
}

// 浮层面板画在状态栏上方；整块先刷白，避免正文透色。
// The overlay panel sits above the status bar; wipe it first so body text cannot show through.
static void draw_toolbar(uint8_t* fb) {
    EpdRect panel = toolbar_panel();
    ui_clear_rect_fast(fb, (EpdRect){panel.x, panel.y - 16, panel.width, panel.height + 16});
    epd_fill_rect((EpdRect){panel.x, panel.y - 16, panel.width, 8}, UI_GRAY_LIGHT, fb);
    ui_hairline(fb, panel.y - 8, panel.x, panel.width, UI_GRAY_BLACK);

    char line[200];
    copy_str(line, sizeof(line), subtitle_text());
    fit_text(line, UI_PX_CAPTION, panel.width - 2 * UI_PAD);
    ui_text(fb, UI_MARGIN, panel.y + 8, UI_PX_CAPTION, line, EPD_DRAW_ALIGN_LEFT, false);
    ui_text(fb, UI_MARGIN, panel.y + 42, UI_PX_CAPTION,
            "KEY1 上页 / KEY2 播放暂停 / KEY3 下页", EPD_DRAW_ALIGN_LEFT, false);
    snprintf(line, sizeof(line), "长按正文或点状态栏收起 · 字号 %d px · %s×", s_px, rate_label());
    ui_text(fb, UI_MARGIN, panel.y + 76, UI_PX_CAPTION, line, EPD_DRAW_ALIGN_LEFT, false);
    for (int i = 0; i < LISTEN_TOOL_COUNT; ++i)
        ui_draw_button(fb, tool_rect(i), tool_label(i), false);
}

// 与 app_canvas.c 的 listen_render() 同序：整页重绘，调用方决定推哪块。
// Same order as app_canvas.c's listen_render(): repaint the page; the caller picks what to push.
static void render_locked(void) {
    ui_clear_page(s_fb);
    if (reading_mode()) {
        draw_body(s_fb);
        draw_status(s_fb);
        if (s_toolbar) draw_toolbar(s_fb);
        draw_menu_handle(s_fb);
        return;
    }
    ui_draw_header(s_fb, "听书", subtitle_text());
    draw_body(s_fb);
    draw_status(s_fb);
    ui_draw_button(s_fb, play_rect(), s_playing ? "暂停" : "播放", false);
    ui_draw_button(s_fb, full_rect(), "重绘", false);
    draw_menu_handle(s_fb);
}

/* ---- WebSocket 发送 / WebSocket sending ---- */

static bool ws_send_frame(int fd, uint8_t opcode, const uint8_t* payload, size_t len);

static bool ws_send_text(const char* text) {
    if (!text) return false;
    size_t len = strlen(text);
    pthread_mutex_lock(&s_ws_mu);
    int fd = s_ws_fd;
    bool ok = fd >= 0 && ws_send_frame(fd, 0x1, (const uint8_t*)text, len);
    if (!ok && fd >= 0) s_ws_fd = -1;
    pthread_mutex_unlock(&s_ws_mu);
    return ok;
}

static bool send_all(int fd, const void* data, size_t len) {
    const uint8_t* p = data;
    size_t sent = 0;
    while (sent < len) {
        ssize_t n = send(fd, p + sent, len - sent, 0);
        if (n < 0) {
            if (errno == EINTR) continue;
            return false;
        }
        if (n == 0) return false;
        sent += (size_t)n;
    }
    return true;
}

static bool ws_send_frame(int fd, uint8_t opcode, const uint8_t* payload, size_t len) {
    uint8_t header[10];
    size_t n = 0;
    header[n++] = (uint8_t)(0x80 | opcode);
    if (len < 126) {
        header[n++] = (uint8_t)len;
    } else if (len <= 0xFFFF) {
        header[n++] = 126;
        header[n++] = (uint8_t)(len >> 8);
        header[n++] = (uint8_t)len;
    } else {
        header[n++] = 127;
        for (int i = 7; i >= 0; --i) header[n++] = (uint8_t)(len >> (i * 8));
    }
    return send_all(fd, header, n) && (len == 0 || send_all(fd, payload, len));
}

/* ---- SHA-1 / Base64，仅用于握手 / SHA-1 / Base64, handshake only ---- */

typedef struct {
    uint32_t h[5];
    uint64_t bits;
    uint8_t block[64];
    size_t used;
} sha1_ctx_t;

static uint32_t rol32(uint32_t v, int n) { return (v << n) | (v >> (32 - n)); }

static void sha1_block(sha1_ctx_t* ctx, const uint8_t* p) {
    uint32_t w[80];
    for (int i = 0; i < 16; ++i) {
        w[i] = ((uint32_t)p[i * 4] << 24) | ((uint32_t)p[i * 4 + 1] << 16) |
               ((uint32_t)p[i * 4 + 2] << 8) | p[i * 4 + 3];
    }
    for (int i = 16; i < 80; ++i) w[i] = rol32(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
    uint32_t a = ctx->h[0], b = ctx->h[1], c = ctx->h[2], d = ctx->h[3], e = ctx->h[4];
    for (int i = 0; i < 80; ++i) {
        uint32_t f, k;
        if (i < 20) { f = (b & c) | (~b & d); k = 0x5A827999; }
        else if (i < 40) { f = b ^ c ^ d; k = 0x6ED9EBA1; }
        else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8F1BBCDC; }
        else { f = b ^ c ^ d; k = 0xCA62C1D6; }
        uint32_t t = rol32(a, 5) + f + e + k + w[i];
        e = d;
        d = c;
        c = rol32(b, 30);
        b = a;
        a = t;
    }
    ctx->h[0] += a; ctx->h[1] += b; ctx->h[2] += c; ctx->h[3] += d; ctx->h[4] += e;
}

static void sha1_init(sha1_ctx_t* ctx) {
    ctx->h[0] = 0x67452301; ctx->h[1] = 0xEFCDAB89; ctx->h[2] = 0x98BADCFE;
    ctx->h[3] = 0x10325476; ctx->h[4] = 0xC3D2E1F0;
    ctx->bits = 0;
    ctx->used = 0;
}

static void sha1_update(sha1_ctx_t* ctx, const uint8_t* data, size_t len) {
    ctx->bits += (uint64_t)len * 8;
    while (len) {
        size_t take = 64 - ctx->used;
        if (take > len) take = len;
        memcpy(ctx->block + ctx->used, data, take);
        ctx->used += take;
        data += take;
        len -= take;
        if (ctx->used == 64) {
            sha1_block(ctx, ctx->block);
            ctx->used = 0;
        }
    }
}

static void sha1_final(sha1_ctx_t* ctx, uint8_t out[20]) {
    uint64_t bits = ctx->bits;
    uint8_t pad = 0x80;
    sha1_update(ctx, &pad, 1);
    uint8_t zero = 0;
    while (ctx->used != 56) sha1_update(ctx, &zero, 1);
    uint8_t len[8];
    for (int i = 0; i < 8; ++i) len[i] = (uint8_t)(bits >> (56 - i * 8));
    sha1_update(ctx, len, 8);
    for (int i = 0; i < 5; ++i) {
        out[i * 4] = (uint8_t)(ctx->h[i] >> 24);
        out[i * 4 + 1] = (uint8_t)(ctx->h[i] >> 16);
        out[i * 4 + 2] = (uint8_t)(ctx->h[i] >> 8);
        out[i * 4 + 3] = (uint8_t)ctx->h[i];
    }
}

static void base64_encode(const uint8_t* data, size_t len, char* out) {
    static const char table[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    size_t i = 0, o = 0;
    while (i + 3 <= len) {
        uint32_t v = ((uint32_t)data[i] << 16) | ((uint32_t)data[i + 1] << 8) | data[i + 2];
        out[o++] = table[(v >> 18) & 0x3f];
        out[o++] = table[(v >> 12) & 0x3f];
        out[o++] = table[(v >> 6) & 0x3f];
        out[o++] = table[v & 0x3f];
        i += 3;
    }
    if (i < len) {
        uint32_t v = (uint32_t)data[i] << 16;
        if (i + 1 < len) v |= (uint32_t)data[i + 1] << 8;
        out[o++] = table[(v >> 18) & 0x3f];
        out[o++] = table[(v >> 12) & 0x3f];
        out[o++] = i + 1 < len ? table[(v >> 6) & 0x3f] : '=';
        out[o++] = '=';
    }
    out[o] = 0;
}

/* ---- PNG ---- */

static void put_be32(uint8_t* p, uint32_t v) {
    p[0] = (uint8_t)(v >> 24);
    p[1] = (uint8_t)(v >> 16);
    p[2] = (uint8_t)(v >> 8);
    p[3] = (uint8_t)v;
}

static void png_chunk(FILE* out, const char* type, const uint8_t* data, size_t len) {
    uint8_t head[4];
    put_be32(head, (uint32_t)len);
    fwrite(head, 1, 4, out);
    fwrite(type, 1, 4, out);
    if (len) fwrite(data, 1, len, out);
    uint32_t crc = crc32(0L, Z_NULL, 0);
    crc = crc32(crc, (const Bytef*)type, 4);
    if (len) crc = crc32(crc, data, (uInt)len);
    put_be32(head, crc);
    fwrite(head, 1, 4, out);
}

// 把 4bpp framebuffer 转成 8 位灰度 PNG；白=15 映射到 255。
// Turn the 4bpp framebuffer into an 8-bit grayscale PNG; white=15 maps to 255.
static bool write_screen_png(const char* path) {
    static uint8_t raw[DEV_H * (DEV_W + 1)];
    pthread_mutex_lock(&s_state_mu);
    for (int y = 0; y < DEV_H; ++y) {
        uint8_t* row = raw + (size_t)y * (DEV_W + 1);
        row[0] = 0;
        for (int x = 0; x < DEV_W; ++x) {
            uint8_t byte = s_fb[(size_t)y * DEV_W / 2 + x / 2];
            uint8_t v = (x % 2) ? (byte >> 4) : (byte & 0x0F);
            row[1 + x] = (uint8_t)(v * 17);
        }
    }
    pthread_mutex_unlock(&s_state_mu);

    uLongf compressed_len = compressBound(sizeof(raw));
    uint8_t* compressed = malloc(compressed_len);
    if (!compressed) return false;
    if (compress2(compressed, &compressed_len, raw, sizeof(raw), 6) != Z_OK) {
        free(compressed);
        return false;
    }

    FILE* out = fopen(path, "wb");
    if (!out) { free(compressed); return false; }
    static const uint8_t signature[8] = {0x89, 'P', 'N', 'G', 0x0D, 0x0A, 0x1A, 0x0A};
    fwrite(signature, 1, 8, out);
    uint8_t ihdr[13];
    put_be32(ihdr, DEV_W);
    put_be32(ihdr + 4, DEV_H);
    ihdr[8] = 8;
    ihdr[9] = 0;
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;
    png_chunk(out, "IHDR", ihdr, sizeof(ihdr));
    png_chunk(out, "IDAT", compressed, compressed_len);
    png_chunk(out, "IEND", NULL, 0);
    fclose(out);
    free(compressed);
    return true;
}

/* ---- HTTP ---- */

typedef struct {
    char method[8];
    char path[512];
    char query[512];
    size_t content_length;
    bool has_length;
    bool upgrade;
    char ws_key[128];
    char content_type[128];
} request_t;

static bool read_http_header(int fd, char* buffer, size_t cap, size_t* out_len) {
    size_t n = 0;
    while (n + 1 < cap) {
        ssize_t r = recv(fd, buffer + n, 1, 0);
        if (r < 0 && errno == EINTR) continue;
        if (r <= 0) return false;
        n++;
        if (n >= 4 && memcmp(buffer + n - 4, "\r\n\r\n", 4) == 0) {
            buffer[n] = 0;
            *out_len = n;
            return true;
        }
    }
    return false;
}

static bool read_exact(int fd, void* data, size_t len) {
    uint8_t* p = data;
    size_t got = 0;
    while (got < len) {
        ssize_t n = recv(fd, p + got, len - got, 0);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return false;
        got += (size_t)n;
    }
    return true;
}

static bool header_name(const char* line, const char* name, const char** value) {
    size_t n = strlen(name);
    if (strncasecmp(line, name, n) != 0 || line[n] != ':') return false;
    const char* v = line + n + 1;
    while (*v == ' ' || *v == '\t') ++v;
    *value = v;
    return true;
}

static void parse_request(char* header, request_t* req) {
    memset(req, 0, sizeof(*req));
    char* save = NULL;
    char* line = strtok_r(header, "\r\n", &save);
    if (line) {
        char target[1024] = {0};
        sscanf(line, "%7s %1023s", req->method, target);
        char* q = strchr(target, '?');
        if (q) {
            *q = 0;
            copy_str(req->query, sizeof(req->query), q + 1);
        }
        copy_str(req->path, sizeof(req->path), target);
    }
    while ((line = strtok_r(NULL, "\r\n", &save))) {
        const char* value = NULL;
        if (header_name(line, "Content-Length", &value)) {
            req->content_length = (size_t)strtoul(value, NULL, 10);
            req->has_length = true;
        } else if (header_name(line, "Content-Type", &value)) {
            copy_str(req->content_type, sizeof(req->content_type), value);
        } else if (header_name(line, "Upgrade", &value)) {
            if (strncasecmp(value, "websocket", 9) == 0) req->upgrade = true;
        } else if (header_name(line, "Sec-WebSocket-Key", &value)) {
            copy_str(req->ws_key, sizeof(req->ws_key), value);
        }
    }
}

static void http_reply(int fd, int status, const char* reason, const char* content_type,
                       const char* extra_headers, const void* body, size_t body_len) {
    char header[1024];
    int n = snprintf(header, sizeof(header),
                     "HTTP/1.1 %d %s\r\nContent-Type: %s\r\nContent-Length: %zu\r\n"
                     "Connection: close\r\n%s\r\n",
                     status, reason, content_type, body_len, extra_headers ? extra_headers : "");
    if (n < 0) return;
    send_all(fd, header, (size_t)n);
    if (body && body_len) send_all(fd, body, body_len);
}

static void reply_text(int fd, int status, const char* reason, const char* text) {
    http_reply(fd, status, reason, "text/plain; charset=utf-8", NULL,
               text, strlen(text));
}

/* ---- 设备行为 / Device behaviour ---- */

static void turn_page(int dir) {
    size_t pages = book_layout_page_count();
    if (!pages) return;
    size_t target = s_page;
    if (dir > 0 && s_page + 1 < pages) target = s_page + 1;
    else if (dir < 0 && s_page) target = s_page - 1;
    if (target == s_page) return;
    s_page = target;
    s_toolbar = false;
    // 手动翻到朗读句所在页时恢复跟随，否则停在手动浏览状态。
    // Turning onto the page holding the reading sentence resumes following; otherwise stay in manual browsing.
    s_follow = s_chapter.text && s_chapter.count && s_sentence < s_chapter.count &&
               book_layout_page_count() &&
               book_layout_page_for_offset(s_chapter.starts[s_sentence]) == target;
}

// 字号步进：虚拟屏没有设置存储，重排后保持当前页起点。
// Step the font size; the virtual screen has no settings store, and relayout keeps the page start.
static void change_px(int delta) {
    if (!s_chapter.text) return;
    int next = s_px + delta;
    if (next < LISTEN_PX_MIN) next = LISTEN_PX_MIN;
    if (next > LISTEN_PX_MAX) next = LISTEN_PX_MAX;
    if (next == s_px) return;
    size_t offset = book_layout_page_count() ? book_layout_page_start_offset(s_page) : 0;
    s_px = next;
    if (book_layout_build(s_chapter.text, s_chapter.text_len, reading_rect(), s_px))
        s_page = book_layout_page_for_offset(offset);
    s_text_ready = book_layout_page_count() > 0;
    if (!s_text_ready) s_toolbar = false;
}

static void resume_follow(void) {
    s_follow = true;
    if (s_chapter.text && s_chapter.count && s_sentence < s_chapter.count && book_layout_page_count())
        s_page = book_layout_page_for_offset(s_chapter.starts[s_sentence]);
}

static bool tap_body(int x, int y) {
    if (!s_chapter.text || !book_layout_page_count()) return false;
    size_t offset = book_layout_offset_at(s_page, body_rect(), x, y);
    if (offset == SIZE_MAX) return false;
    size_t index = sentence_at(offset);
    if (index == SIZE_MAX || index >= s_chapter.count) return false;
    bool was_follow = s_follow;
    s_follow = true;
    char message[160];
    snprintf(message, sizeof(message), "{\"t\":\"tap\",\"chapter_id\":\"%s\",\"sentence\":%u}",
             s_chapter.id, (unsigned)index);
    pthread_mutex_unlock(&s_state_mu);
    ws_send_text(message);
    pthread_mutex_lock(&s_state_mu);
    return !was_follow;
}

// 当前倍速在档位表中的最近位置。/ Nearest slot for the current rate in the level table.
static int rate_index(uint16_t rate) {
    int best = 0;
    int best_diff = INT_MAX;
    for (int i = 0; i < (int)(sizeof(kListenRates) / sizeof(kListenRates[0])); ++i) {
        int diff = (int)kListenRates[i] - (int)rate;
        if (diff < 0) diff = -diff;
        if (diff < best_diff) {
            best = i;
            best_diff = diff;
            if (!diff) break;
        }
    }
    return best;
}

// 倍速步进：本地先采用并生成 set_rate 控制帧；到边界返回 false。
// Step the rate locally and build the set_rate control frame; false at an edge.
static bool change_rate(int delta, char* control, size_t cap) {
    int index = rate_index(s_rate_x100) + delta;
    if (index < 0 || index >= (int)(sizeof(kListenRates) / sizeof(kListenRates[0]))) return false;
    uint16_t rate = kListenRates[index];
    if (rate == s_rate_x100) return false;
    if (!json_control_rate(s_chapter.id, rate, control, cap)) return false;
    s_rate_x100 = rate;
    return true;
}

// 触摸命中顺序与 app_canvas.c 的 listen_gesture() 一致。
// Touch hit order matches app_canvas.c's listen_gesture().
static void handle_tap(int x, int y) {
    char control[160] = {0};
    bool repaint = true;
    pthread_mutex_lock(&s_state_mu);
    if (s_toolbar) {
        int id = tool_hit(x, y);
        if (id == 0) {
            if (s_chapter.id[0])
                snprintf(control, sizeof(control),
                         "{\"t\":\"control\",\"chapter_id\":\"%s\",\"action\":\"toggle\"}", s_chapter.id);
            repaint = false;
        } else if (id == 1) {
            // 重绘：虚拟屏没有残影，收起工具条重画一次即可。
            // Redraw: no ghosting on the virtual screen, so closing the toolbar and repainting is enough.
            s_toolbar = false;
        } else if (id >= 2 && id <= 3) {
            change_px(id == 2 ? -4 : 4);
        } else if (id >= 4) {
            // 倍速工具条按钮：本地步进并通知播放端。
            // Rate toolbar buttons: step locally and notify the player.
            if (s_chapter.id[0]) (void)change_rate(id == 4 ? -1 : 1, control, sizeof(control));
        } else if (ui_rect_hit(toolbar_panel(), (uint16_t)x, (uint16_t)y)) {
            repaint = false;
        } else {
            s_toolbar = false;
        }
    } else if (!reading_mode()) {
        if (ui_rect_hit(play_rect(), (uint16_t)x, (uint16_t)y)) {
            if (s_chapter.id[0])
                snprintf(control, sizeof(control),
                         "{\"t\":\"control\",\"chapter_id\":\"%s\",\"action\":\"toggle\"}", s_chapter.id);
        } else if (ui_rect_hit(full_rect(), (uint16_t)x, (uint16_t)y)) {
            // 重绘：虚拟屏没有残影，重画一次即可 / Redraw: no ghosting on the virtual screen.
        }
    } else if (ui_rect_hit(status_rect(), (uint16_t)x, (uint16_t)y)) {
        if (!s_follow) resume_follow();
        else s_toolbar = true;
    } else if (ui_rect_hit(body_rect(), (uint16_t)x, (uint16_t)y)) {
        tap_body(x, y);
    }
    if (repaint) render_locked();
    pthread_mutex_unlock(&s_state_mu);
    if (control[0]) ws_send_text(control);
}

// 长按正文呼出/收起工具条；设备端的 UI_GESTURE_LONG_PRESS 走同一条路径。
// A long press on the body toggles the toolbar; the device's UI_GESTURE_LONG_PRESS takes the same path.
static void handle_long_press(int x, int y) {
    pthread_mutex_lock(&s_state_mu);
    if (reading_mode() && ui_rect_hit(body_rect(), (uint16_t)x, (uint16_t)y)) {
        s_toolbar = !s_toolbar;
        render_locked();
    }
    pthread_mutex_unlock(&s_state_mu);
}

static void handle_key(int key) {
    char control[160] = {0};
    pthread_mutex_lock(&s_state_mu);
    if (key == 1) turn_page(-1);
    else if (key == 3) turn_page(1);
    else if (key == 2) {
        if (s_chapter.id[0])
            snprintf(control, sizeof(control),
                     "{\"t\":\"control\",\"chapter_id\":\"%s\",\"action\":\"toggle\"}", s_chapter.id);
    }
    // 工具条打开时按键不改画面；状态等收起后整页重绘，与设备端一致。
    // Keys do not repaint while the toolbar is open; state lands on the next full repaint, matching the device.
    if (!s_toolbar) render_locked();
    pthread_mutex_unlock(&s_state_mu);
    if (control[0]) ws_send_text(control);
}

static void handle_swipe(const char* dir) {
    pthread_mutex_lock(&s_state_mu);
    if (strcmp(dir, "left") == 0) turn_page(1);
    else if (strcmp(dir, "right") == 0) turn_page(-1);
    render_locked();
    pthread_mutex_unlock(&s_state_mu);
}

/* ---- 章节接收 / Chapter receive ---- */

typedef struct {
    bool ok;
    int status;
    unsigned seq;
    uint32_t text_len;
    uint16_t sentences;
} upload_result_t;

static upload_result_t apply_chapter(const uint8_t* body, size_t len) {
    upload_result_t result = {0};
    listen_payload_view_t view;
    uint32_t* starts = NULL;
    // 句数上限先按头里声明分配，再用真实解析结果收紧。
    // Allocate from the declared sentence count, then trim to the parsed result.
    if (len < LISTEN_WIRE_HEADER_BYTES) { result.status = 422; return result; }
    unsigned declared = (unsigned)body[12] | ((unsigned)body[13] << 8);
    if (declared < 1 || declared > LISTEN_MAX_SENTENCES) { result.status = 422; return result; }
    starts = malloc((size_t)declared * sizeof(uint32_t));
    if (!starts) { result.status = 503; return result; }
    listen_payload_result_t parsed = listen_payload_parse(body, len, &view, starts, declared);
    if (parsed == LISTEN_PAYLOAD_TOO_LARGE) { free(starts); result.status = 413; return result; }
    if (parsed == LISTEN_PAYLOAD_TRUNCATED) { free(starts); result.status = 422; return result; }
    if (parsed != LISTEN_PAYLOAD_OK) { free(starts); result.status = 422; return result; }

    char* text = malloc((size_t)view.text_len + 1);
    uint32_t* trimmed = realloc(starts, (size_t)view.sentence_count * sizeof(uint32_t));
    if (!text) { free(starts); result.status = 503; return result; }
    if (trimmed) starts = trimmed;
    memcpy(text, view.text, view.text_len);
    text[view.text_len] = 0;

    pthread_mutex_lock(&s_state_mu);
    book_layout_free();
    chapter_free(&s_chapter);
    s_chapter.text = text;
    s_chapter.text_len = view.text_len;
    s_chapter.starts = starts;
    s_chapter.count = view.sentence_count;
    s_chapter.seq = s_next_seq++;
    s_chapter.index = view.chapter_index;
    s_chapter.total = view.chapter_total;
    size_t id_len = view.chapter_id_len;
    if (id_len > LISTEN_MAX_CHAPTER_ID) id_len = LISTEN_MAX_CHAPTER_ID;
    memcpy(s_chapter.id, view.chapter_id, id_len);
    s_chapter.id[id_len] = 0;
    size_t title_len = view.title_len;
    if (title_len > LISTEN_MAX_TITLE) title_len = LISTEN_MAX_TITLE;
    memcpy(s_chapter.title, view.title, title_len);
    s_chapter.title[title_len] = 0;
    size_t book_len = view.book_title_len;
    if (book_len > LISTEN_MAX_BOOK_TITLE) book_len = LISTEN_MAX_BOOK_TITLE;
    memcpy(s_chapter.book_title, view.book_title, book_len);
    s_chapter.book_title[book_len] = 0;

    s_page = 0;
    s_sentence = 0;
    s_playing = false;
    s_follow = true;
    s_toolbar = false;
    // 新章一律按跟读矩形排版。/ Always lay out a new chapter with the reading rect.
    bool ok = book_layout_build(s_chapter.text, s_chapter.text_len, reading_rect(), s_px);
    s_text_ready = ok && book_layout_page_count() > 0;
    if (ok) {
        ++s_frames;
        s_last_upload_ms = now_ms();
    } else {
        ++s_failures;
    }
    s_last_seq = s_chapter.seq;
    render_locked();
    result.seq = s_chapter.seq;
    result.text_len = view.text_len;
    result.sentences = view.sentence_count;
    result.status = ok ? 200 : 503;
    result.ok = ok;
    pthread_mutex_unlock(&s_state_mu);
    if (!ok) {
        // 失败时保留一个空章节，避免继续画旧文字。/ On failure keep an empty chapter instead of stale text.
        pthread_mutex_lock(&s_state_mu);
        book_layout_free();
        chapter_free(&s_chapter);
        render_locked();
        pthread_mutex_unlock(&s_state_mu);
    }
    return result;
}

static void send_ready_message(const upload_result_t* result) {
    char message[192];
    pthread_mutex_lock(&s_state_mu);
    snprintf(message, sizeof(message),
             "{\"t\":\"ready\",\"chapter_id\":\"%s\",\"chapter_seq\":%u,\"sentences\":%u}",
             s_chapter.id, result->seq, (unsigned)result->sentences);
    pthread_mutex_unlock(&s_state_mu);
    ws_send_text(message);
}

static void send_error_message(unsigned seq, const char* code, const char* text) {
    char message[256];
    snprintf(message, sizeof(message),
             "{\"t\":\"error\",\"chapter_seq\":%u,\"code\":\"%s\",\"message\":\"%s\"}",
             seq, code, text);
    ws_send_text(message);
}

/* ---- WebSocket ---- */

static void ws_attach(int fd) {
    pthread_mutex_lock(&s_state_mu);
    s_connected = true;
    render_locked();
    pthread_mutex_unlock(&s_state_mu);
    pthread_mutex_lock(&s_ws_mu);
    int old = s_ws_fd;
    s_ws_fd = fd;
    pthread_mutex_unlock(&s_ws_mu);
    if (old >= 0 && old != fd) shutdown(old, SHUT_RDWR);
}

static void ws_detach(int fd) {
    pthread_mutex_lock(&s_ws_mu);
    bool current = s_ws_fd == fd;
    if (current) s_ws_fd = -1;
    pthread_mutex_unlock(&s_ws_mu);
    if (!current) return;
    pthread_mutex_lock(&s_state_mu);
    s_connected = false;
    render_locked();
    pthread_mutex_unlock(&s_state_mu);
}

static char* json_field(const char* json, const char* key, char* out, size_t cap) {
    size_t key_len = strlen(key);
    const char* p = json;
    while ((p = strchr(p, '"')) != NULL) {
        ++p;
        if (strncmp(p, key, key_len) == 0 && p[key_len] == '"') {
            p += key_len + 1;
            while (*p && *p != ':') ++p;
            if (!*p) break;
            ++p;
            while (*p == ' ' || *p == '\t') ++p;
            if (*p == '"') {
                ++p;
                size_t o = 0;
                while (*p && *p != '"' && o + 1 < cap) out[o++] = *p++;
                out[o] = 0;
                return out;
            }
        }
        ++p;
    }
    return NULL;
}

static bool json_int(const char* json, const char* key, long* out) {
    size_t key_len = strlen(key);
    const char* p = json;
    while ((p = strchr(p, '"')) != NULL) {
        ++p;
        if (strncmp(p, key, key_len) == 0 && p[key_len] == '"') {
            p += key_len + 1;
            while (*p && *p != ':') ++p;
            if (!*p) return false;
            ++p;
            while (*p == ' ' || *p == '\t') ++p;
            if (!(*p == '-' || (*p >= '0' && *p <= '9'))) return false;
            *out = strtol(p, NULL, 10);
            return true;
        }
        ++p;
    }
    return false;
}

// 读取 JSON 数字字段；倍速是小数，不能用 json_int。
// Read a JSON number field; rates are fractional, so json_int cannot read them.
static bool json_double(const char* json, const char* key, double* out) {
    size_t key_len = strlen(key);
    const char* p = json;
    while ((p = strchr(p, '"')) != NULL) {
        ++p;
        if (strncmp(p, key, key_len) == 0 && p[key_len] == '"') {
            p += key_len + 1;
            while (*p && *p != ':') ++p;
            if (!*p) return false;
            ++p;
            while (*p == ' ' || *p == '\t') ++p;
            if (!(*p == '-' || (*p >= '0' && *p <= '9'))) return false;
            char* end = NULL;
            *out = strtod(p, &end);
            return end && end != p;
        }
        ++p;
    }
    return false;
}

static bool json_bool(const char* json, const char* key, bool* out) {
    size_t key_len = strlen(key);
    const char* p = json;
    while ((p = strchr(p, '"')) != NULL) {
        ++p;
        if (strncmp(p, key, key_len) == 0 && p[key_len] == '"') {
            p += key_len + 1;
            while (*p && *p != ':') ++p;
            if (!*p) return false;
            ++p;
            while (*p == ' ' || *p == '\t') ++p;
            if (strncmp(p, "true", 4) == 0) { *out = true; return true; }
            if (strncmp(p, "false", 5) == 0) { *out = false; return true; }
            return false;
        }
        ++p;
    }
    return false;
}

static void send_hello(void) {
    char message[512];
    pthread_mutex_lock(&s_state_mu);
    if (s_chapter.text) {
        snprintf(message, sizeof(message),
                 "{\"t\":\"hello\",\"protocol\":1,\"chapter_id\":\"%s\",\"chapter_seq\":%u,"
                 "\"text_ready\":%s,\"sentences\":%u,\"sentence\":%u,\"playing\":%s}",
                 s_chapter.id, s_chapter.seq, s_text_ready ? "true" : "false",
                 (unsigned)s_chapter.count, (unsigned)s_sentence,
                 s_playing ? "true" : "false");
    } else {
        snprintf(message, sizeof(message),
                 "{\"t\":\"hello\",\"protocol\":1,\"text_ready\":false}");
    }
    pthread_mutex_unlock(&s_state_mu);
    ws_send_text(message);
}

static void apply_state_message(const char* json) {
    char id[LISTEN_MAX_CHAPTER_ID + 1] = {0};
    long seq = -1, sentence = -1;
    bool has_id = json_field(json, "chapter_id", id, sizeof(id)) != NULL;
    bool has_seq = json_int(json, "chapter_seq", &seq);
    bool has_sentence = json_int(json, "sentence", &sentence);
    bool playing = false;
    bool has_playing = json_bool(json, "playing", &playing);
    double rate_value = 0;
    uint16_t rate_x100 = 0;
    bool has_rate = json_double(json, "rate", &rate_value) &&
                    listen_payload_rate_x100(rate_value, &rate_x100);
    if (!(has_sentence && has_playing) && !has_rate) return;

    pthread_mutex_lock(&s_state_mu);
    if (!s_chapter.text) { pthread_mutex_unlock(&s_state_mu); return; }
    bool match = has_seq ? (long)s_chapter.seq == seq
                         : (has_id ? strcmp(id, s_chapter.id) == 0 : true);
    if (!match) { pthread_mutex_unlock(&s_state_mu); return; }
    bool rate_changed = has_rate && rate_x100 != s_rate_x100;
    if (has_rate) s_rate_x100 = rate_x100;
    if (has_sentence && has_playing) {
        size_t limit = s_chapter.count ? s_chapter.count - 1 : 0;
        size_t index = sentence < 0 ? 0 : (size_t)sentence;
        if (index > limit) index = limit;
        s_sentence = index;
        s_playing = playing;
        if (book_layout_page_count()) {
            size_t target = book_layout_page_for_offset(s_chapter.starts[index]);
            // 朗读句回到当前页时恢复跟随。
            // The reading sentence is back on this page: resume following.
            if (s_follow) s_page = target;
            else if (target == s_page) s_follow = true;
        }
    }
    // 工具条打开时不局部刷新；倍速变化要立刻反映在面板说明行。
    // Do not repaint while the toolbar is open, except a rate change must reach the panel line at once.
    if (!s_toolbar || rate_changed) render_locked();
    pthread_mutex_unlock(&s_state_mu);
}

// 客户端 `layout`：虚拟屏没有设置存储，按页首重排后重绘。
// A client `layout`: the virtual screen stores nothing, so relayout from the page start and repaint.
static void apply_layout_message(const char* json) {
    long font = 0, spacing = 0;
    bool has_font = json_int(json, "font_px", &font) && font >= 32 && font <= 64;
    bool has_spacing = json_int(json, "line_spacing", &spacing) &&
                       spacing >= LISTEN_LINE_MIN && spacing <= LISTEN_LINE_MAX;
    if (!has_font && !has_spacing) return;

    pthread_mutex_lock(&s_state_mu);
    size_t offset = book_layout_page_count() ? book_layout_page_start_offset(s_page) : 0;
    if (has_font) {
        int px = (int)font;
        if (px < LISTEN_PX_MIN) px = LISTEN_PX_MIN;
        if (px > LISTEN_PX_MAX) px = LISTEN_PX_MAX;
        s_px = px;
    }
    if (has_spacing) {
        s_line_spacing = (int)spacing;
        book_layout_set_line_spacing(s_line_spacing);
    }
    if (s_chapter.text) {
        if (book_layout_build(s_chapter.text, s_chapter.text_len, reading_rect(), s_px))
            s_page = book_layout_page_for_offset(offset);
        s_text_ready = book_layout_page_count() > 0;
        if (!s_text_ready) s_toolbar = false;
    }
    // 工具条打开时不重绘，收起后由下一次状态刷新带出。
    // Do not repaint while the toolbar is open; the next state refresh brings it in.
    if (!s_toolbar) render_locked();
    pthread_mutex_unlock(&s_state_mu);
}

static void handle_ws_text(char* message) {
    char type[32] = {0};
    if (!json_field(message, "t", type, sizeof(type))) return;
    if (strcmp(type, "ping") == 0) {
        ws_send_text("{\"t\":\"pong\"}");
    } else if (strcmp(type, "state") == 0) {
        apply_state_message(message);
    } else if (strcmp(type, "layout") == 0) {
        apply_layout_message(message);
    }
}

static void ws_loop(int fd) {
    ws_attach(fd);
    send_hello();
    static char message[MAX_LISTEN_FRAME];
    size_t used = 0;
    uint8_t header[2];
    while (true) {
        if (!read_exact(fd, header, 2)) break;
        bool fin = (header[0] & 0x80) != 0;
        uint8_t opcode = header[0] & 0x0F;
        bool masked = (header[1] & 0x80) != 0;
        uint64_t len = header[1] & 0x7F;
        if (len == 126) {
            uint8_t ext[2];
            if (!read_exact(fd, ext, 2)) break;
            len = ((uint64_t)ext[0] << 8) | ext[1];
        } else if (len == 127) {
            uint8_t ext[8];
            if (!read_exact(fd, ext, 8)) break;
            len = 0;
            for (int i = 0; i < 8; ++i) len = (len << 8) | ext[i];
        }
        if (len > MAX_LISTEN_FRAME) break;
        uint8_t mask[4] = {0};
        if (masked && !read_exact(fd, mask, 4)) break;
        uint8_t payload[MAX_LISTEN_FRAME];
        if (len && !read_exact(fd, payload, (size_t)len)) break;
        if (masked) {
            for (uint64_t i = 0; i < len; ++i) payload[i] ^= mask[i % 4];
        }
        if (opcode == 0x8) {
            ws_send_frame(fd, 0x8, payload, (size_t)len);
            break;
        }
        if (opcode == 0x9) {
            pthread_mutex_lock(&s_ws_mu);
            if (s_ws_fd == fd) ws_send_frame(fd, 0xA, payload, (size_t)len);
            pthread_mutex_unlock(&s_ws_mu);
            continue;
        }
        if (opcode == 0xA) continue;
        if (opcode == 0x1 || opcode == 0x2) used = 0;
        if (used + len < sizeof(message)) {
            memcpy(message + used, payload, (size_t)len);
            used += (size_t)len;
        } else {
            used = 0;
        }
        if (fin) {
            message[used] = 0;
            if (used) handle_ws_text(message);
            used = 0;
        }
    }
    ws_detach(fd);
    close(fd);
}

/* ---- 路由 / Routes ---- */

static void route_state(int fd) {
    char body[1024];
    pthread_mutex_lock(&s_state_mu);
    size_t pages = s_chapter.text ? book_layout_page_count() : 0;
    if (!pages) pages = 1;
    size_t page = s_chapter.text && s_page < pages ? s_page : 0;
    int64_t uptime = now_ms() - s_start_ms;
    snprintf(body, sizeof(body),
             "{\"protocol\":1,\"page\":\"listen\",\"mode\":\"sta\",\"ready\":true,"
             "\"mdns\":false,\"ssid\":\"\",\"ip\":\"127.0.0.1\",\"url\":\"%s\","
             "\"width\":%d,\"height\":%d,\"page_count\":%u,\"page_index\":%u,"
             "\"frames\":%u,\"failures\":%u,\"last_ms\":0,\"last_upload_ms\":%lld,"
             "\"uptime_ms\":%lld,"
             "\"listen\":{\"connected\":%s,\"chapter_id\":\"%s\",\"chapter_index\":%u,"
             "\"chapter_total\":%u,\"chapter_seq\":%u,\"text_ready\":%s,"
             "\"sentence\":%u,\"sentences\":%u,\"playing\":%s}}",
             s_url, DEV_W, DEV_H, (unsigned)pages, (unsigned)page,
             s_frames, s_failures, (long long)s_last_upload_ms, (long long)uptime,
             s_connected ? "true" : "false", s_chapter.id, s_chapter.index,
             s_chapter.total, s_chapter.seq, s_text_ready ? "true" : "false",
             (unsigned)s_sentence, (unsigned)s_chapter.count, s_playing ? "true" : "false");
    pthread_mutex_unlock(&s_state_mu);
    http_reply(fd, 200, "OK", "application/json",
               "X-Canvas-Protocol: 1\r\nX-Listen-Protocol: 1\r\n", body, strlen(body));
}

static bool query_value(const char* query, const char* key, char* out, size_t cap) {
    size_t key_len = strlen(key);
    const char* p = query;
    while (p && *p) {
        if (strncmp(p, key, key_len) == 0 && p[key_len] == '=') {
            const char* v = p + key_len + 1;
            size_t o = 0;
            while (*v && *v != '&' && o + 1 < cap) out[o++] = *v++;
            out[o] = 0;
            return true;
        }
        p = strchr(p, '&');
        if (p) ++p;
    }
    return false;
}

static void route_debug_png(int fd) {
    char path[] = "/tmp/readpico-virtual-screen-XXXXXX.png";
    int tmp = mkstemps(path, 4);
    if (tmp < 0) { reply_text(fd, 500, "Internal Server Error", "tmp failed\n"); return; }
    close(tmp);
    if (!write_screen_png(path)) {
        unlink(path);
        reply_text(fd, 500, "Internal Server Error", "png failed\n");
        return;
    }
    FILE* f = fopen(path, "rb");
    if (!f) { unlink(path); reply_text(fd, 500, "Internal Server Error", "open failed\n"); return; }
    fseek(f, 0, SEEK_END);
    long size = ftell(f);
    rewind(f);
    uint8_t* data = size > 0 ? malloc((size_t)size) : NULL;
    if (data && fread(data, 1, (size_t)size, f) == (size_t)size) {
        http_reply(fd, 200, "OK", "image/png", "Cache-Control: no-store\r\n", data, (size_t)size);
    } else {
        reply_text(fd, 500, "Internal Server Error", "read failed\n");
    }
    free(data);
    fclose(f);
    unlink(path);
}

static void route_chapter(int fd, const request_t* req, const uint8_t* body, size_t len) {
    // 有 Content-Type 时必须与协议一致；缺省视为兼容客户端。
    // When Content-Type is present it must match the protocol; absent means a compatible client.
    if (req->content_type[0] &&
        strncasecmp(req->content_type, "application/x-readpico-listen-chapter", 36) != 0) {
        reply_text(fd, 415, "Unsupported Media Type", "wrong content type\n");
        return;
    }
    upload_result_t result = apply_chapter(body, len);
    if (result.status != 200) {
        reply_text(fd, result.status,
                   result.status == 413 ? "Payload Too Large" :
                   result.status == 503 ? "Service Unavailable" :
                   result.status == 415 ? "Unsupported Media Type" : "Unprocessable Entity",
                   "invalid chapter\n");
        if (result.seq) send_error_message(result.seq, "layout", "排版失败，请重新上传本章");
        return;
    }
    char text[96];
    snprintf(text, sizeof(text), "ok %u %u accepted\n",
             (unsigned)result.text_len, (unsigned)result.sentences);
    char headers[96];
    snprintf(headers, sizeof(headers), "X-Listen-Protocol: 1\r\nX-Listen-Chapter-Seq: %u\r\n",
             result.seq);
    http_reply(fd, 200, "OK", "text/plain; charset=utf-8", headers, text, strlen(text));
    send_ready_message(&result);
}

static void route_debug_tap(int fd, const char* query) {
    char xs[16], ys[16];
    if (!query_value(query, "x", xs, sizeof(xs)) || !query_value(query, "y", ys, sizeof(ys))) {
        reply_text(fd, 400, "Bad Request", "x and y required\n");
        return;
    }
    int x = atoi(xs), y = atoi(ys);
    handle_tap(x, y);
    reply_text(fd, 200, "OK", "ok\n");
}

static void route_debug_long_press(int fd, const char* query) {
    char xs[16], ys[16];
    if (!query_value(query, "x", xs, sizeof(xs)) || !query_value(query, "y", ys, sizeof(ys))) {
        reply_text(fd, 400, "Bad Request", "x and y required\n");
        return;
    }
    handle_long_press(atoi(xs), atoi(ys));
    reply_text(fd, 200, "OK", "ok\n");
}

static void route_debug_key(int fd, const char* query) {
    char ks[16];
    if (!query_value(query, "k", ks, sizeof(ks))) {
        reply_text(fd, 400, "Bad Request", "k required\n");
        return;
    }
    handle_key(atoi(ks));
    reply_text(fd, 200, "OK", "ok\n");
}

static void route_debug_swipe(int fd, const char* query) {
    char dir[16];
    if (!query_value(query, "dir", dir, sizeof(dir))) {
        reply_text(fd, 400, "Bad Request", "dir required\n");
        return;
    }
    handle_swipe(dir);
    reply_text(fd, 200, "OK", "ok\n");
}

static void handle_http(int fd, const request_t* req, const uint8_t* body, size_t len) {
    (void)len;
    if (strcmp(req->method, "GET") == 0 && strcmp(req->path, "/state") == 0) {
        route_state(fd);
    } else if (strcmp(req->method, "GET") == 0 && strcmp(req->path, "/debug/screen.png") == 0) {
        route_debug_png(fd);
    } else if (strcmp(req->method, "POST") == 0 && strcmp(req->path, "/listen/chapter") == 0) {
        route_chapter(fd, req, body, len);
    } else if (strcmp(req->method, "POST") == 0 && strcmp(req->path, "/debug/tap") == 0) {
        route_debug_tap(fd, req->query);
    } else if (strcmp(req->method, "POST") == 0 && strcmp(req->path, "/debug/long_press") == 0) {
        route_debug_long_press(fd, req->query);
    } else if (strcmp(req->method, "POST") == 0 && strcmp(req->path, "/debug/key") == 0) {
        route_debug_key(fd, req->query);
    } else if (strcmp(req->method, "POST") == 0 && strcmp(req->path, "/debug/swipe") == 0) {
        route_debug_swipe(fd, req->query);
    } else {
        reply_text(fd, 404, "Not Found", "not found\n");
    }
}

static void ws_handshake(int fd, const request_t* req) {
    char source[256];
    snprintf(source, sizeof(source), "%s258EAFA5-E914-47DA-95CA-C5AB0DC85B11", req->ws_key);
    sha1_ctx_t ctx;
    uint8_t digest[20];
    sha1_init(&ctx);
    sha1_update(&ctx, (const uint8_t*)source, strlen(source));
    sha1_final(&ctx, digest);
    char accept[32];
    base64_encode(digest, sizeof(digest), accept);
    char response[256];
    snprintf(response, sizeof(response),
             "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
             "Sec-WebSocket-Accept: %s\r\n\r\n", accept);
    if (!send_all(fd, response, strlen(response))) { close(fd); return; }
    ws_loop(fd);
}

static void* connection_main(void* arg) {
    int fd = (int)(intptr_t)arg;
    char header[MAX_HTTP_HEADER];
    size_t header_len = 0;
    if (!read_http_header(fd, header, sizeof(header), &header_len)) { close(fd); return NULL; }
    request_t req;
    // strtok_r 会改写 header；先把首行和字段拆出来即可，正文单独读。
    // strtok_r rewrites the header; split it once, then read the body separately.
    char* copy = strdup(header);
    if (!copy) { close(fd); return NULL; }
    parse_request(copy, &req);
    free(copy);

    if (req.upgrade && strcmp(req.path, "/listen") == 0 && req.ws_key[0]) {
        ws_handshake(fd, &req);
        return NULL;
    }

    uint8_t* body = NULL;
    bool chapter_post = strcmp(req.method, "POST") == 0 &&
                        strcmp(req.path, "/listen/chapter") == 0;
    if (chapter_post && !req.has_length) {
        reply_text(fd, 411, "Length Required", "Content-Length required\n");
        close(fd);
        return NULL;
    }
    if (req.has_length && req.content_length) {
        if (req.content_length > LISTEN_MAX_BODY_BYTES) {
            reply_text(fd, 413, "Payload Too Large", "too large\n");
            close(fd);
            return NULL;
        }
        body = malloc(req.content_length);
        if (!body || !read_exact(fd, body, req.content_length)) {
            free(body);
            reply_text(fd, 400, "Bad Request", "short body\n");
            close(fd);
            return NULL;
        }
    }
    handle_http(fd, &req, body, req.content_length);
    free(body);
    close(fd);
    return NULL;
}

/* ---- 启动 / Startup ---- */

static void usage(const char* argv0) {
    fprintf(stderr,
            "用法 / usage: %s [--port <p>] [--font <ttf>] [--px <36..72>] [--line-spacing <120..220>]\n"
            "默认端口 8080；默认字体 /System/Library/Fonts/Supplemental/Arial Unicode.ttf。\n"
            "Default port 8080; default font /System/Library/Fonts/Supplemental/Arial Unicode.ttf.\n",
            argv0);
}

static const char* default_font(void) {
    const char* system_font = "/System/Library/Fonts/Supplemental/Arial Unicode.ttf";
    if (access(system_font, R_OK) == 0) return system_font;
    if (access("main/assets/builtin.ttf", R_OK) == 0) return "main/assets/builtin.ttf";
    return system_font;
}

int main(int argc, char** argv) {
    int port = 8080;
    const char* font_path = NULL;
    for (int i = 1; i < argc; ++i) {
        if (strcmp(argv[i], "--port") == 0 && i + 1 < argc) {
            port = atoi(argv[++i]);
        } else if (strcmp(argv[i], "--font") == 0 && i + 1 < argc) {
            font_path = argv[++i];
        } else if (strcmp(argv[i], "--px") == 0 && i + 1 < argc) {
            s_px = atoi(argv[++i]);
        } else if (strcmp(argv[i], "--line-spacing") == 0 && i + 1 < argc) {
            s_line_spacing = atoi(argv[++i]);
        } else {
            usage(argv[0]);
            return 2;
        }
    }
    if (s_px < LISTEN_PX_MIN) s_px = LISTEN_PX_MIN;
    if (s_px > LISTEN_PX_MAX) s_px = LISTEN_PX_MAX;
    if (s_line_spacing < LISTEN_LINE_MIN) s_line_spacing = LISTEN_LINE_MIN;
    if (s_line_spacing > LISTEN_LINE_MAX) s_line_spacing = LISTEN_LINE_MAX;
    book_layout_set_line_spacing(s_line_spacing);
    if (!font_path) font_path = default_font();
    if (!load_font_file(font_path)) {
        fprintf(stderr, "无法加载字体 / cannot load font: %s\n", font_path);
        return 1;
    }
    s_start_ms = now_ms();
    snprintf(s_url, sizeof(s_url), "http://127.0.0.1:%d", port);

    signal(SIGPIPE, SIG_IGN);
    pthread_mutex_lock(&s_state_mu);
    render_locked();
    pthread_mutex_unlock(&s_state_mu);

    int server = socket(AF_INET, SOCK_STREAM, 0);
    if (server < 0) { perror("socket"); return 1; }
    int yes = 1;
    setsockopt(server, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof(yes));
    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    addr.sin_port = htons((uint16_t)port);
    if (bind(server, (struct sockaddr*)&addr, sizeof(addr)) != 0) { perror("bind"); return 1; }
    if (listen(server, 8) != 0) { perror("listen"); return 1; }
    fprintf(stderr, "虚拟小纸屏 / virtual screen: %s (%dx%d, px=%d, line-spacing=%d%%)\n",
            s_url, DEV_W, DEV_H, s_px, s_line_spacing);
    fprintf(stderr, "字体 / font: %s\n", font_path);
    fflush(stderr);

    for (;;) {
        int fd = accept(server, NULL, NULL);
        if (fd < 0) {
            if (errno == EINTR) continue;
            perror("accept");
            break;
        }
        pthread_t thread;
        if (pthread_create(&thread, NULL, connection_main, (void*)(intptr_t)fd) == 0) {
            pthread_detach(thread);
        } else {
            close(fd);
        }
    }
    close(server);
    return 0;
}
