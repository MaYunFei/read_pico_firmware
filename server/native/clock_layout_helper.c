/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：服务器侧时钟看板布局 helper。读取 stdin 的二进制时间与 JSON 快照，
 * 用共享的 clock_payload 与 clock_board_layout 生成绘制操作，按固定二进制格式
 * 写到 stdout；不联网、不绘制位图、不写文件。
 *
 * English: Server-side clock board layout helper. It reads binary time plus a JSON
 * snapshot from stdin, runs the shared clock_payload and clock_board_layout code and
 * writes draw ops to stdout in a fixed binary format; no network, no rasterising, no files.
 *
 * 冻结：度量公式与设备一致（em 经 ascent-descent/upem 取整为 pixel_height，
 * 宽度逐码点累加四舍五入的 advance*scale）；两种字体角色都用 argv[1] 的字体。
 * Frozen: Metrics match the device (em maps to rounded pixel_height via
 * ascent-descent/upem, width sums rounded advance*scale per codepoint); both font
 * roles use the argv[1] font.
 */

/* ---- 引用 / Includes ---- */

#include <math.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "clock_board_layout.h"
#include "clock_payload.h"

// 中文：helper 内编译 stb_truetype 实现；共享头文件只复制不改。
// English: Compile the stb_truetype implementation in the helper; the shared header is copied verbatim.
#define STB_TRUETYPE_IMPLEMENTATION
#include "stb_truetype.h"

/* ---- 常量 / Constants ---- */

// 中文：输出每条 op 记录固定 36 字节，小端。
// English: Every emitted op record is 36 bytes, little-endian.
#define OP_RECORD_BYTES 36u
// 中文：JSON 输入上限，超过视为输入非法。
// English: JSON input cap; anything larger counts as invalid input.
#define JSON_MAX_BYTES (16u * 1024u * 1024u)

/* ---- 小端读写 / Little-endian readers and writers ---- */

// 读小端 uint32。/ Read a little-endian uint32.
static uint32_t read_le_u32(const unsigned char* p)
{
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) |
           ((uint32_t)p[3] << 24);
}

// 读小端 int32。/ Read a little-endian int32.
static int32_t read_le_i32(const unsigned char* p)
{
    return (int32_t)read_le_u32(p);
}

// 写小端 uint32。/ Write a little-endian uint32.
static void write_le_u32(unsigned char* p, uint32_t v)
{
    p[0] = (unsigned char)(v & 0xFFu);
    p[1] = (unsigned char)((v >> 8) & 0xFFu);
    p[2] = (unsigned char)((v >> 16) & 0xFFu);
    p[3] = (unsigned char)((v >> 24) & 0xFFu);
}

// 写小端 int32。/ Write a little-endian int32.
static void write_le_i32(unsigned char* p, int32_t v)
{
    write_le_u32(p, (uint32_t)v);
}

/* ---- 输入读取 / Input reading ---- */

// 读满 n 字节；EOF 提前到达返回 false。/ Read exactly n bytes; false on early EOF.
static bool read_full(FILE* file, unsigned char* buf, size_t n)
{
    size_t got = 0;
    while (got < n) {
        const size_t chunk = fread(buf + got, 1, n - got, file);
        if (chunk == 0) {
            return false;
        }
        got += chunk;
    }
    return true;
}

/* ---- 字体度量 / Font metrics ---- */

/// 度量回调上下文：只持有一个已初始化的字体。
/// Metrics callback context: holds one initialised font.
typedef struct {
    stbtt_fontinfo font;
    bool ready;
} helper_metrics_ctx_t;

// 读字体 data 的整文件字节；失败返回 NULL。/ Load a whole font file into memory; NULL on failure.
static unsigned char* load_file(const char* path, size_t* size_out)
{
    FILE* file = fopen(path, "rb");
    if (file == NULL) {
        return NULL;
    }
    if (fseek(file, 0, SEEK_END) != 0) {
        fclose(file);
        return NULL;
    }
    const long length = ftell(file);
    if (length <= 0) {
        fclose(file);
        return NULL;
    }
    if (fseek(file, 0, SEEK_SET) != 0) {
        fclose(file);
        return NULL;
    }
    unsigned char* data = (unsigned char*)malloc((size_t)length);
    if (data == NULL) {
        fclose(file);
        return NULL;
    }
    const bool ok = read_full(file, data, (size_t)length);
    fclose(file);
    if (!ok) {
        free(data);
        return NULL;
    }
    *size_out = (size_t)length;
    return data;
}

// 取字体 unitsPerEm；失败返回 0。/ Read unitsPerEm; 0 when unavailable.
static int font_units_per_em(const stbtt_fontinfo* font)
{
    // 中文：stb 的 em 比例是 pixels/upem，取 1px 的倒数再取整还原 upem。
    // English: stb's em scale is pixels/upem, so invert the 1px ratio and round.
    const float scale = stbtt_ScaleForMappingEmToPixels(font, 1.0f);
    if (!(scale > 0.0f)) {
        return 0;
    }
    return (int)llround(1.0 / (double)scale);
}

// 设备同款 em → pixel_height 换算，至少 1。/ Same em -> pixel_height mapping as the device, at least 1.
static int font_pixel_height_for_em(const stbtt_fontinfo* font, int em_px)
{
    int ascent = 0, descent = 0, line_gap = 0;
    stbtt_GetFontVMetrics(font, &ascent, &descent, &line_gap);
    const int upem = font_units_per_em(font);
    if (upem <= 0) {
        return em_px > 1 ? em_px : 1;
    }
    const int px = (int)llround((double)em_px * (double)(ascent - descent) / (double)upem);
    return px < 1 ? 1 : px;
}

// 解一个 UTF-8 码点并前移指针；非法首字节按单字节跳过。
// Decode one UTF-8 codepoint and advance the cursor; an invalid lead byte skips one byte.
static const char* decode_utf8(const char* cursor, uint32_t* out)
{
    const unsigned char b0 = (unsigned char)cursor[0];
    if (b0 < 0x80u) {
        *out = (uint32_t)b0;
        return cursor + 1;
    }
    int extra = 0;
    uint32_t cp = 0;
    if ((b0 & 0xE0u) == 0xC0u) {
        extra = 1;
        cp = (uint32_t)(b0 & 0x1Fu);
    } else if ((b0 & 0xF0u) == 0xE0u) {
        extra = 2;
        cp = (uint32_t)(b0 & 0x0Fu);
    } else if ((b0 & 0xF8u) == 0xF0u) {
        extra = 3;
        cp = (uint32_t)(b0 & 0x07u);
    } else {
        *out = (uint32_t)b0;
        return cursor + 1;
    }
    int seen = 0;
    while (seen < extra) {
        const unsigned char b = (unsigned char)cursor[1 + seen];
        if (b == 0u || (b & 0xC0u) != 0x80u) {
            break;
        }
        cp = (cp << 6) | (uint32_t)(b & 0x3Fu);
        seen++;
    }
    *out = cp;
    return cursor + 1 + seen;
}

// 度量回调：宽 = 逐码点四舍五入累加 advance*scale；above/below 取字形位图框极值。
// Measure callback: width sums rounded advance*scale per codepoint; above/below take glyph box extremes.
static void helper_measure(void* ctx_ptr, clock_font_role_t role, int em_px, const char* text,
                           int* width_out, int* above_out, int* below_out)
{
    (void)role; // 中文：两种角色都用 argv[1] 字体，与设备当前实现一致。/ Both roles use the argv[1] font, matching the device.
    if (width_out != NULL) {
        *width_out = 0;
    }
    if (above_out != NULL) {
        *above_out = 0;
    }
    if (below_out != NULL) {
        *below_out = 0;
    }
    helper_metrics_ctx_t* self = (helper_metrics_ctx_t*)ctx_ptr;
    if (self == NULL || !self->ready || text == NULL) {
        return;
    }

    const int pixel_height = font_pixel_height_for_em(&self->font, em_px);
    const float scale = stbtt_ScaleForPixelHeight(&self->font, (float)pixel_height);

    int width = 0;
    int above = 0;
    int below = 0;
    const char* cursor = text;
    while (*cursor != '\0') {
        uint32_t cp = 0;
        cursor = decode_utf8(cursor, &cp);
        const int gid = stbtt_FindGlyphIndex(&self->font, (int)cp);
        if (gid == 0) {
            continue; // 中文：未知字形宽 0，也不计上下沿。/ Unknown glyph: zero width, no extents.
        }
        int advance = 0;
        int lsb = 0;
        stbtt_GetGlyphHMetrics(&self->font, gid, &advance, &lsb);
        width += (int)lroundf((float)advance * scale);

        int x0 = 0, y0 = 0, x1 = 0, y1 = 0;
        stbtt_GetGlyphBitmapBox(&self->font, gid, scale, scale, &x0, &y0, &x1, &y1);
        if (-y0 > above) {
            above = -y0;
        }
        if (y1 > below) {
            below = y1;
        }
    }

    if (width_out != NULL) {
        *width_out = width;
    }
    if (above_out != NULL) {
        *above_out = above;
    }
    if (below_out != NULL) {
        *below_out = below;
    }
}

/* ---- 入口 / Entry ---- */

int main(int argc, char** argv)
{
    if (argc < 2) {
        fprintf(stderr, "usage: %s <sans.ttf> [serif.ttf]\n", argc > 0 ? argv[0] : "clock_layout_helper");
        return 1;
    }

    // 中文：读入 6 个时间字段 + json_len，再读满 JSON；任何不完整都按输入错误退出。
    // English: Read six time fields plus json_len and the full JSON; any short read is an input error.
    unsigned char head[28];
    if (!read_full(stdin, head, sizeof(head))) {
        return 2;
    }
    const int32_t year = read_le_i32(head + 0);
    const int32_t month = read_le_i32(head + 4);
    const int32_t day = read_le_i32(head + 8);
    const int32_t weekday = read_le_i32(head + 12);
    const int32_t hour = read_le_i32(head + 16);
    const int32_t minute = read_le_i32(head + 20);
    const uint32_t json_len = read_le_u32(head + 24);
    if (json_len > JSON_MAX_BYTES) {
        return 2;
    }

    char* json = (char*)malloc((size_t)json_len + 1u);
    if (json == NULL) {
        return 2;
    }
    if (json_len > 0 && !read_full(stdin, (unsigned char*)json, (size_t)json_len)) {
        free(json);
        return 2;
    }
    json[json_len] = '\0';

    clock_payload_t payload;
    if (clock_payload_parse(json, (size_t)json_len, &payload) != CLOCK_PAYLOAD_OK) {
        free(json);
        return 3;
    }
    free(json);

    // 中文：加载 argv[1] 字体；serif 参数可空，两种角色仍用同一字体。
    // English: Load the argv[1] font; the serif argument is optional and both roles keep this font.
    size_t font_size = 0;
    unsigned char* font_data = load_file(argv[1], &font_size);
    if (font_data == NULL) {
        fprintf(stderr, "cannot read font: %s\n", argv[1]);
        return 1;
    }
    helper_metrics_ctx_t metrics_ctx;
    memset(&metrics_ctx, 0, sizeof(metrics_ctx));
    // 中文：TTC 取第 0 个字面；给不出合法偏移时退回偏移 0。
    // English: Take face 0 of a TTC; fall back to offset 0 when no valid offset is reported.
    int font_offset = stbtt_GetFontOffsetForIndex(font_data, 0);
    if (font_offset < 0) {
        font_offset = 0;
    }
    if (!stbtt_InitFont(&metrics_ctx.font, font_data, font_offset)) {
        free(font_data);
        fprintf(stderr, "invalid font: %s\n", argv[1]);
        return 1;
    }
    metrics_ctx.ready = true;

    if (year < 0 || month < 0 || day < 0 || weekday < 0 || hour < 0 || minute < 0) {
        free(font_data);
        return 4;
    }

    clock_board_input_t input;
    memset(&input, 0, sizeof(input));
    input.year = (unsigned)year;
    input.month = (unsigned)month;
    input.day = (unsigned)day;
    input.weekday = (unsigned)weekday;
    input.hour = (unsigned)hour;
    input.minute = (unsigned)minute;
    input.payload = &payload;

    clock_metrics_t metrics;
    memset(&metrics, 0, sizeof(metrics));
    metrics.ctx = &metrics_ctx;
    metrics.measure = helper_measure;

    clock_draw_op_t ops[CLOCK_BOARD_LAYOUT_MAX_OPS];
    char pool[CLOCK_BOARD_LAYOUT_POOL];
    size_t op_count = 0;
    clock_board_geom_t geom;
    if (clock_board_layout(&input, &metrics, ops, CLOCK_BOARD_LAYOUT_MAX_OPS, &op_count, pool,
                           sizeof(pool), &geom) != 0) {
        free(font_data);
        return 4;
    }

    // 中文：输出 pool 逐条追加每条 op 引用的文本（每条含结尾 NUL），未用尾部不输出。
    // English: The output pool appends every op's referenced text in order (NUL-terminated); the unused tail is omitted.
    size_t out_pool_size = 0;
    for (size_t i = 0; i < op_count; i++) {
        if (ops[i].text == NULL) {
            continue;
        }
        out_pool_size += strlen(ops[i].text) + 1u;
    }

    const size_t records_off = 8u;
    const size_t pool_off = records_off + op_count * OP_RECORD_BYTES;
    const size_t out_size = pool_off + out_pool_size;
    unsigned char* out = (unsigned char*)malloc(out_size == 0 ? 1u : out_size);
    if (out == NULL) {
        free(font_data);
        return 1;
    }
    write_le_u32(out + 0, (uint32_t)op_count);
    write_le_u32(out + 4, (uint32_t)out_pool_size);

    unsigned char* out_pool = out + pool_off;
    size_t pool_used = 0;
    for (size_t i = 0; i < op_count; i++) {
        const clock_draw_op_t* op = &ops[i];
        unsigned char* record = out + records_off + i * OP_RECORD_BYTES;

        uint32_t text_off = 0;
        uint32_t text_len = 0;
        if (op->text != NULL) {
            const size_t len = strlen(op->text);
            text_off = (uint32_t)pool_used;
            text_len = (uint32_t)len;
            memcpy(out_pool + pool_used, op->text, len + 1u);
            pool_used += len + 1u;
        }

        record[0] = op->type;
        record[1] = op->font;
        record[2] = op->bold ? 1u : 0u;
        record[3] = op->level;
        record[4] = op->radius;
        record[5] = op->line_width;
        record[6] = op->icon;
        record[7] = 0u; // pad
        write_le_i32(record + 8, (int32_t)op->x);
        write_le_i32(record + 12, (int32_t)op->y);
        write_le_i32(record + 16, (int32_t)op->w);
        write_le_i32(record + 20, (int32_t)op->h);
        write_le_i32(record + 24, (int32_t)op->em_px);
        write_le_u32(record + 28, text_off);
        write_le_u32(record + 32, text_len);
    }

    const bool wrote = out_size == 0 || fwrite(out, 1, out_size, stdout) == out_size;
    free(out);
    free(font_data);
    return wrote ? 0 : 1;
}
