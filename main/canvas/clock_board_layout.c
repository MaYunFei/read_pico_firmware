/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：时钟看板布局实现。按 B-48/M30 固定栅格测量文本、折行并输出绘制操作列表；
 * 纯 C，无动态分配，不依赖 ESP。
 *
 * English: Clock board layout implementation. Measures, wraps and emits draw ops on
 * the fixed B-48/M30 grid; pure C, no dynamic allocation, no ESP dependency.
 *
 * 冻结：几何、字号与灰阶关卡数值遵循 B-48/M30，固件与服务器 WASM 共用本实现。
 * Frozen: Geometry, type sizes and gray levels follow B-48/M30; firmware and server WASM share this.
 *
 * 冻结：提醒行大字号/行高与实际墨迹垂直居中遵循 M34/ADR 0016（修订 3）。
 * Frozen: Reminder row sizes/heights and actual-ink vertical centering follow M34/ADR 0016 (revision 3).
 */
#include "clock_board_layout.h"

#include <stdio.h>
#include <string.h>

/* ---- 几何常量 / Geometry constants ---- */
#define BOARD_MARGIN 40
#define RIGHT_EDGE (CLOCK_BOARD_W - BOARD_MARGIN) // 1176
#define LEFT_WIDTH 545
#define RIGHT_LEFT 622
#define BODY_TOP 106
#define BOARD_BOTTOM (CLOCK_BOARD_H - BOARD_MARGIN) // 644
#define COMMON_RULE_Y 315
#define COLUMN_LINE_X 585
#define TOP_BAR_HEIGHT 64
#define TOP_RULE_H 2

#define QUOTE_GUTTER 72
#define BODY_X (RIGHT_LEFT + QUOTE_GUTTER) // 694
#define QUOTE_MAX_LINES 3
#define QUOTE_LINE_SPACING 10
#define QUOTE_AUTHOR_BOTTOM_GAP 16
#define QUOTE_BODY_AUTHOR_GAP 8
#define QUOTE_MARK_GAP 8
#define QUOTE_MARK_MIN_EM 20

#define TASKS_TOP (COMMON_RULE_Y + 14) // 329
#define TASK_ROWS_MAX 6
#define TASK_ROW_HEIGHT 46
#define TASK_SOON_ROW_HEIGHT 54
#define TASK_OVERDUE_ROW_HEIGHT 60
#define TASK_BOX 20
#define TASK_SOON_BOX 24
#define TASK_OVERDUE_BOX 26
#define TASK_BOX_RADIUS 4
#define TASK_BOX_RADIUS_LARGE 5
#define TASK_BOX_BORDER 2
#define TASK_PILL_PAD_X 10
#define TASK_PILL_HEIGHT 42
#define TASK_PILL_RADIUS 10
#define TASK_DUE_GAP 12
#define TASK_DUE_WIDTH 118
#define TASK_TEXT_GAP 16
#define TASK_LEFT (RIGHT_LEFT + TASK_BOX + TASK_TEXT_GAP)
#define HEADING_GAP 8
// 真机标题行高实测 28px：12 会让 row_top=369、第 6 条普通行底边 645 超 BOARD_BOTTOM=644 被丢弃；8 让 row_top=365、6 行底边 641。
// Real heading line height is 28px: 12 gives row_top=369 and row 6 bottom 645 > BOARD_BOTTOM=644; 8 gives 365 and 641.

#define TOP_TEXT_GAP 12
#define TOP_CAPSULE_HEIGHT 44
#define TOP_CAPSULE_RADIUS 22
#define TOP_CAPSULE_PAD 16
#define TOP_CAPSULE_GAP 16

#define ICON_BOX 84
#define WEATHER_ROW_GAP 18
#define WEATHER_STACK_GAP 6
#define STACK_RESERVE 120
#define STACK_MIN_WIDTH 90
#define WEATHER_TEMP_EM 80
#define WEATHER_TEXT_EM 28
#define QUOTE_BODY_EM 38
#define QUOTE_AUTHOR_EM 24
#define QUOTE_MARK_EM 100
#define TOP_DATE_EM 40
#define TOP_SMALL_EM 30
#define TOP_CAPSULE_EM 24
#define TASK_HEADING_EM 24
#define TASK_BODY_EM 30
#define TASK_SOON_BODY_EM 40
#define TASK_OVERDUE_BODY_EM 42
#define TASK_DUE_EM 24
#define TASK_SOON_DUE_EM 32
#define TASK_OVERDUE_DUE_EM 34

#define LEVEL_BLACK 0
#define LEVEL_WHITE 15
#define LEVEL_TOP_RULE 2
#define LEVEL_RULE 11
#define LEVEL_ROW_SEPARATOR 13
#define LEVEL_CAPSULE 14
#define LEVEL_QUOTE_MARK 14

#define WRAP_MAX_CHARS 256
#define ELLIPSIS "\xE2\x80\xA6"

/* ---- 布局上下文 / Layout context ---- */
typedef struct {
    const clock_board_input_t* in;
    const clock_metrics_t* metrics;
    clock_draw_op_t* ops;
    size_t max_ops;
    size_t count;
    char* pool;
    size_t pool_size;
    size_t pool_used;
    bool failed;
} layout_ctx_t;

/* ---- 基础工具 / Basic helpers ---- */
static size_t bounded_len(const char* text, size_t cap)
{
    size_t n = 0;
    while (n < cap && text[n] != '\0') n++;
    return n;
}

// 调用度量回调并清理非法负值。/ Call the metrics callback and clamp negative values.
static void measure_run(layout_ctx_t* ctx, clock_font_role_t role, int em_px, const char* text,
                        int* width, int* above, int* below)
{
    int w = 0, a = 0, b = 0;
    if (text == NULL) text = "";
    ctx->metrics->measure(ctx->metrics->ctx, role, em_px, text, &w, &a, &b);
    if (w < 0) w = 0;
    if (a < 0) a = 0;
    if (b < 0) b = 0;
    if (width != NULL) *width = w;
    if (above != NULL) *above = a;
    if (below != NULL) *below = b;
}

// 单行宽度。/ Width of one line.
static int measure_width(layout_ctx_t* ctx, clock_font_role_t role, int em_px, const char* text)
{
    int w = 0;
    measure_run(ctx, role, em_px, text, &w, NULL, NULL);
    return w;
}

// 行高取字体上下沿；示例文本与参考实现一致。/ Line height from font extent, same sample as reference.
static int font_height(layout_ctx_t* ctx, clock_font_role_t role, int em_px)
{
    int w = 0, a = 0, b = 0;
    measure_run(ctx, role, em_px, "Hg中", &w, &a, &b);
    return a + b;
}

// 基线上沿。/ Ascent above the baseline.
static int font_above(layout_ctx_t* ctx, clock_font_role_t role, int em_px)
{
    int w = 0, a = 0, b = 0;
    measure_run(ctx, role, em_px, "Hg中", &w, &a, &b);
    return a;
}

// 文本池分配；失败置标记。/ Bump-allocate from the text pool; mark failure when short.
static char* pool_alloc(layout_ctx_t* ctx, size_t bytes)
{
    if (ctx->failed) return NULL;
    if (bytes == 0 || bytes > ctx->pool_size - ctx->pool_used) {
        ctx->failed = true;
        return NULL;
    }
    char* out = ctx->pool + ctx->pool_used;
    ctx->pool_used += bytes;
    return out;
}

static const char* pool_copy_n(layout_ctx_t* ctx, const char* text, size_t len)
{
    char* out = pool_alloc(ctx, len + 1);
    if (out == NULL) return NULL;
    memcpy(out, text, len);
    out[len] = '\0';
    return out;
}

// 压入一条操作；超上限不写出界。/ Push one op and fail before writing past the limit.
static clock_draw_op_t* push_op(layout_ctx_t* ctx, uint8_t type)
{
    if (ctx->failed || ctx->count >= ctx->max_ops) {
        ctx->failed = true;
        return NULL;
    }
    clock_draw_op_t* op = &ctx->ops[ctx->count++];
    memset(op, 0, sizeof(*op));
    op->type = type;
    return op;
}

/* ---- UTF-8 折行 / UTF-8 wrapping ---- */
static size_t utf8_char_len(unsigned char lead)
{
    if (lead < 0x80) return 1;
    if ((lead >> 5) == 0x6) return 2;
    if ((lead >> 4) == 0xE) return 3;
    if ((lead >> 3) == 0x1E) return 4;
    return 1;
}

// 中文避头字符集：这些标点不放行首。/ Chinese line-start prohibition set.
static const char* const NO_LINE_START[] = {
    "。", "，", "、", "；", "：", "？", "！", "）", "《", "》",
    "」", "』", "】", "·", "…", "—",
};

static bool is_no_line_start(const char* text, size_t len)
{
    size_t count = sizeof(NO_LINE_START) / sizeof(NO_LINE_START[0]);
    for (size_t i = 0; i < count; i++) {
        size_t n = strlen(NO_LINE_START[i]);
        if (n == len && memcmp(text, NO_LINE_START[i], n) == 0) return true;
    }
    return false;
}

static int shift_break(const char* text, const size_t* off, const size_t* len, int count, int at)
{
    for (int step = 0; step < 2; step++) {
        if (at >= count) break;
        if (!is_no_line_start(text + off[at], len[at])) break;
        at++;
    }
    return at;
}

// 逐码点量宽：只量当前字符，不做字距配对。/ Per-codepoint widths without kerning pairs.
static int measure_codepoint(layout_ctx_t* ctx, clock_font_role_t role, int em_px,
                             const char* text, size_t len)
{
    char buf[5];
    if (len > 4) len = 4;
    memcpy(buf, text, len);
    buf[len] = '\0';
    return measure_width(ctx, role, em_px, buf);
}

typedef struct {
    size_t start[QUOTE_MAX_LINES];
    size_t len[QUOTE_MAX_LINES];
    int count;
    bool overflow;
} quote_wrap_t;

static bool wrap_add_line(quote_wrap_t* out, size_t start, size_t end)
{
    if (out->count < QUOTE_MAX_LINES) {
        out->start[out->count] = start;
        out->len[out->count] = end - start;
        out->count++;
        return true;
    }
    out->overflow = true;
    return false;
}

// 移植 shiftBreak 的按宽折行，只保留前三行并记录溢出。
// Port of the shiftBreak width wrapper; keeps at most three lines and records overflow.
static void wrap_text(layout_ctx_t* ctx, clock_font_role_t role, int em_px,
                      const char* text, size_t text_len, int max_width, quote_wrap_t* out)
{
    memset(out, 0, sizeof(*out));
    if (text_len == 0) return;
    size_t pstart = 0;
    for (;;) {
        size_t pend = pstart;
        while (pend < text_len && text[pend] != '\n') pend++;
        size_t c_off[WRAP_MAX_CHARS];
        size_t c_len[WRAP_MAX_CHARS];
        int c_w[WRAP_MAX_CHARS];
        bool c_space[WRAP_MAX_CHARS];
        int n = 0;
        size_t pos = pstart;
        while (pos < pend && n < WRAP_MAX_CHARS) {
            size_t clen = utf8_char_len((unsigned char)text[pos]);
            if (pos + clen > pend) clen = pend - pos;
            c_off[n] = pos;
            c_len[n] = clen;
            c_w[n] = measure_codepoint(ctx, role, em_px, text + pos, clen);
            c_space[n] = (clen == 1 && text[pos] == ' ');
            n++;
            pos += clen;
        }
        int start = 0;
        int used = 0;
        int last_space = -1;
        bool stop = false;
        for (int idx = 0; idx < n; idx++) {
            if (used + c_w[idx] > max_width && idx > start) {
                int break_at = last_space > start ? last_space : idx;
                int cut = shift_break(text, c_off, c_len, n, break_at);
                size_t s_byte = c_off[start];
                size_t e_byte = cut < n ? c_off[cut] : pend;
                while (e_byte > s_byte && text[e_byte - 1] == ' ') e_byte--;
                if (!wrap_add_line(out, s_byte, e_byte)) {
                    stop = true;
                    break;
                }
                start = last_space > start ? break_at + 1 : cut;
                used = 0;
                last_space = -1;
                if (cut > idx) {
                    idx = cut - 1;
                    continue;
                }
                for (int replay = start; replay < idx; replay++) used += c_w[replay];
            }
            used += c_w[idx];
            if (c_space[idx]) last_space = idx;
        }
        if (stop) return;
        size_t s_byte = start < n ? c_off[start] : pend;
        if (!wrap_add_line(out, s_byte, pend)) return;
        if (pend >= text_len) break;
        pstart = pend + 1;
    }
}

// 末尾加省略号并逐码点收窄到宽度内。/ Append an ellipsis and trim codepoints until it fits.
static const char* ellipsize_bytes(layout_ctx_t* ctx, clock_font_role_t role, int em_px,
                                   const char* text, size_t len, int max_width, int* out_width)
{
    char buf[CLOCK_PAYLOAD_MAX_QUOTE + 16];
    const size_t ell_len = strlen(ELLIPSIS);
    if (len > sizeof(buf) - ell_len - 1) len = sizeof(buf) - ell_len - 1;
    memcpy(buf, text, len);
    memcpy(buf + len, ELLIPSIS, ell_len);
    size_t total = len + ell_len;
    buf[total] = '\0';
    int w = measure_width(ctx, role, em_px, buf);
    while (w > max_width && total > ell_len) {
        size_t base = total - ell_len;
        size_t prev = base;
        if (prev == 0) break;
        prev--;
        while (prev > 0 && ((unsigned char)buf[prev] & 0xC0) == 0x80) prev--;
        memmove(buf + prev, buf + base, ell_len);
        total = prev + ell_len;
        buf[total] = '\0';
        w = measure_width(ctx, role, em_px, buf);
    }
    if (out_width != NULL) *out_width = w;
    return pool_copy_n(ctx, buf, total);
}

// 放得下就引用原文，放不下就截断加省略号。/ Keep the original when it fits, else ellipsize.
static const char* fit_text(layout_ctx_t* ctx, clock_font_role_t role, int em_px,
                            const char* text, size_t len, int max_width, int* out_width)
{
    int w = measure_width(ctx, role, em_px, text);
    if (w <= max_width) {
        if (out_width != NULL) *out_width = w;
        return text;
    }
    return ellipsize_bytes(ctx, role, em_px, text, len, max_width, out_width);
}

/* ---- 排版计划 / Layout plans ---- */
typedef struct {
    const char* date_text;
    int date_w;
    const char* weekday_text;
    int weekday_w;
    const char* lunar_text;
    int lunar_w;
    int weekday_x;
    int lunar_x;
    int baseline;
    bool has_capsule;
    int cap_x, cap_y, cap_w, cap_h;
    const char* cap_text;
    int cap_text_x;
    int cap_baseline;
} top_plan_t;

static bool prepare_top(layout_ctx_t* ctx, top_plan_t* p)
{
    const clock_board_input_t* in = ctx->in;
    const clock_payload_t* payload = in->payload;
    memset(p, 0, sizeof(*p));

    char date_buf[32];
    snprintf(date_buf, sizeof(date_buf), "%04u.%02u.%02u", in->year, in->month, in->day);
    p->date_text = pool_copy_n(ctx, date_buf, strlen(date_buf));
    if (ctx->failed) return false;
    p->date_w = measure_width(ctx, CLOCK_FONT_SANS, TOP_DATE_EM, p->date_text);

    static const char* const weekdays[7] = {
        "周日", "周一", "周二", "周三", "周四", "周五", "周六",
    };
    const char* weekday = weekdays[in->weekday];
    p->weekday_text = pool_copy_n(ctx, weekday, strlen(weekday));
    if (ctx->failed) return false;
    p->weekday_w = measure_width(ctx, CLOCK_FONT_SANS, TOP_SMALL_EM, p->weekday_text);

    int date_height = font_height(ctx, CLOCK_FONT_SANS, TOP_DATE_EM);
    int date_top = BOARD_MARGIN + (TOP_BAR_HEIGHT - date_height) / 2;
    p->baseline = date_top + font_above(ctx, CLOCK_FONT_SANS, TOP_DATE_EM);

    p->weekday_x = BOARD_MARGIN + p->date_w + TOP_TEXT_GAP;
    p->lunar_x = p->weekday_x + p->weekday_w + TOP_TEXT_GAP;

    size_t lunar_len = bounded_len(payload->lunar, CLOCK_PAYLOAD_MAX_LUNAR - 1);
    if (lunar_len > 0) {
        char* out = pool_alloc(ctx, lunar_len + 4);
        if (out == NULL) return false;
        memcpy(out, "· ", 3);
        memcpy(out + 3, payload->lunar, lunar_len);
        out[lunar_len + 3] = '\0';
        p->lunar_text = out;
    }
    p->lunar_w = p->lunar_text != NULL
                     ? measure_width(ctx, CLOCK_FONT_SANS, TOP_SMALL_EM, p->lunar_text)
                     : 0;
    int left_end = p->lunar_x + p->lunar_w;

    size_t fest_len = bounded_len(payload->festival, CLOCK_PAYLOAD_MAX_FESTIVAL - 1);
    int cap_w = 0;
    const char* fest_copy = NULL;
    if (fest_len > 0) {
        fest_copy = pool_copy_n(ctx, payload->festival, fest_len);
        if (ctx->failed) return false;
        int fest_w = measure_width(ctx, CLOCK_FONT_SANS, TOP_CAPSULE_EM, fest_copy);
        int desired = fest_w + TOP_CAPSULE_PAD * 2;
        int max_w = RIGHT_EDGE - left_end - TOP_CAPSULE_GAP;
        if (max_w < 0) max_w = 0;
        cap_w = desired < max_w ? desired : max_w;
    }
    int capsule_left = RIGHT_EDGE - cap_w;

    if (p->lunar_text != NULL) {
        int avail = capsule_left - TOP_CAPSULE_GAP - p->lunar_x;
        if (avail <= 0) {
            p->lunar_text = NULL;
            p->lunar_w = 0;
        } else if (p->lunar_w > avail) {
            int fitted_w = 0;
            size_t len = strlen(p->lunar_text);
            p->lunar_text = fit_text(ctx, CLOCK_FONT_SANS, TOP_SMALL_EM, p->lunar_text, len,
                                     avail, &fitted_w);
            if (ctx->failed) return false;
            p->lunar_w = fitted_w;
        }
    }

    if (fest_len > 0 && cap_w > 0) {
        p->has_capsule = true;
        p->cap_x = capsule_left;
        p->cap_y = BOARD_MARGIN + (TOP_BAR_HEIGHT - TOP_CAPSULE_HEIGHT) / 2;
        p->cap_w = cap_w;
        p->cap_h = TOP_CAPSULE_HEIGHT;
        int inner = cap_w - TOP_CAPSULE_PAD * 2;
        if (inner < 0) inner = 0;
        int text_w = 0;
        p->cap_text = fit_text(ctx, CLOCK_FONT_SANS, TOP_CAPSULE_EM, fest_copy, fest_len,
                               inner, &text_w);
        if (ctx->failed) return false;
        p->cap_text_x = p->cap_x + TOP_CAPSULE_PAD;
        int cap_lh = font_height(ctx, CLOCK_FONT_SANS, TOP_CAPSULE_EM);
        int text_top = p->cap_y + (TOP_CAPSULE_HEIGHT - cap_lh) / 2;
        p->cap_baseline = text_top + font_above(ctx, CLOCK_FONT_SANS, TOP_CAPSULE_EM);
    }
    return !ctx->failed;
}

// 天气符号名映射为 0..7：0=无/未知，1=晴，2=多云，3=阴，4=雾，5=雨，6=雪，7=雷。
// Map weather symbol names to 0..7: 0=none/unknown, 1=clear, 2=partly, 3=cloudy, 4=fog, 5=rain, 6=snow, 7=thunder.
static uint8_t weather_symbol_id(const clock_payload_t* payload)
{
    if (!payload->has_weather) return 0;
    const char* s = payload->weather.symbol;
    if (strcmp(s, "clear") == 0) return 1;
    if (strcmp(s, "partlyCloudy") == 0) return 2;
    if (strcmp(s, "cloudy") == 0) return 3;
    if (strcmp(s, "fog") == 0) return 4;
    if (strcmp(s, "rain") == 0) return 5;
    if (strcmp(s, "snow") == 0) return 6;
    if (strcmp(s, "thunder") == 0) return 7;
    return 0;
}

typedef struct {
    int icon_x, icon_y;
    uint8_t icon_id;
    const char* temp_text;
    int temp_x;
    int temp_w;
    int temp_baseline;
    const char* lines[3];
    int line_count;
    int line_x;
    int line_em;
    int line_baselines[3];
} weather_plan_t;

static int weather_stack_height(layout_ctx_t* ctx)
{
    return 3 * font_height(ctx, CLOCK_FONT_SANS, WEATHER_TEXT_EM) + 2 * WEATHER_STACK_GAP;
}

static int weather_height(layout_ctx_t* ctx)
{
    int icon = ICON_BOX;
    int temp = font_height(ctx, CLOCK_FONT_SANS, WEATHER_TEMP_EM);
    int stack = weather_stack_height(ctx);
    int height = icon > temp ? icon : temp;
    if (stack > height) height = stack;
    return height;
}

static bool prepare_weather(layout_ctx_t* ctx, weather_plan_t* p)
{
    const clock_payload_t* payload = ctx->in->payload;
    bool has = payload->has_weather;
    memset(p, 0, sizeof(*p));
    p->icon_id = weather_symbol_id(payload);

    int row_h = weather_height(ctx);
    int extra = (BOARD_BOTTOM - COMMON_RULE_Y - row_h) / 2;
    int top = COMMON_RULE_Y + (extra > 0 ? extra : 0);
    p->icon_x = BOARD_MARGIN;
    p->icon_y = top + (row_h - ICON_BOX) / 2;

    char temp_buf[32];
    if (has) snprintf(temp_buf, sizeof(temp_buf), "%d°", payload->weather.temp);
    else snprintf(temp_buf, sizeof(temp_buf), "—");
    const char* temp_copy = pool_copy_n(ctx, temp_buf, strlen(temp_buf));
    if (ctx->failed) return false;
    p->temp_x = BOARD_MARGIN + ICON_BOX + WEATHER_ROW_GAP;
    int temp_max_w = BOARD_MARGIN + LEFT_WIDTH - p->temp_x;
    int temp_w = 0;
    p->temp_text = fit_text(ctx, CLOCK_FONT_SANS, WEATHER_TEMP_EM, temp_copy,
                            strlen(temp_copy), temp_max_w, &temp_w);
    if (ctx->failed) return false;
    p->temp_w = temp_w;
    int temp_lh = font_height(ctx, CLOCK_FONT_SANS, WEATHER_TEMP_EM);
    p->temp_baseline = top + (row_h - temp_lh) / 2 + font_above(ctx, CLOCK_FONT_SANS, WEATHER_TEMP_EM);

    const char* summary_text;
    char range_buf[64];
    const char* place_text;
    if (has) {
        summary_text = payload->weather.summary;
        snprintf(range_buf, sizeof(range_buf), "%d° ~ %d°", payload->weather.low, payload->weather.high);
        place_text = payload->weather.place;
    } else {
        const char* unknown = "未知";
        summary_text = pool_copy_n(ctx, unknown, strlen(unknown));
        if (ctx->failed) return false;
        snprintf(range_buf, sizeof(range_buf), "—");
        place_text = "";
    }
    const char* range_copy = pool_copy_n(ctx, range_buf, strlen(range_buf));
    if (ctx->failed) return false;

    int stack_left = p->temp_x + p->temp_w + WEATHER_ROW_GAP;
    int stack_cap = BOARD_MARGIN + LEFT_WIDTH - STACK_RESERVE;
    if (stack_left > stack_cap) stack_left = stack_cap;
    int stack_width = BOARD_MARGIN + LEFT_WIDTH - stack_left;
    if (stack_width < STACK_MIN_WIDTH) stack_width = STACK_MIN_WIDTH;
    p->line_x = stack_left;
    p->line_em = WEATHER_TEXT_EM;

    const char* sources[3] = { summary_text, range_copy, place_text };
    size_t src_lens[3] = {
        bounded_len(summary_text, CLOCK_PAYLOAD_MAX_SUMMARY - 1),
        strlen(range_copy),
        bounded_len(place_text, CLOCK_PAYLOAD_MAX_PLACE - 1),
    };
    int stack_h = weather_stack_height(ctx);
    int y = top + (row_h - stack_h) / 2;
    int line_lh = font_height(ctx, CLOCK_FONT_SANS, WEATHER_TEXT_EM);
    int line_above = font_above(ctx, CLOCK_FONT_SANS, WEATHER_TEXT_EM);
    for (int i = 0; i < 3; i++) {
        int line_w = 0;
        const char* text = fit_text(ctx, CLOCK_FONT_SANS, WEATHER_TEXT_EM, sources[i],
                                    src_lens[i], stack_width, &line_w);
        if (ctx->failed) return false;
        p->lines[i] = text;
        p->line_baselines[i] = y + line_above;
        y += line_lh + WEATHER_STACK_GAP;
    }
    p->line_count = 3;
    return true;
}

typedef struct {
    bool draw;
    const char* mark_text;
    int mark_em;
    int mark_x;
    int mark_baseline;
    const char* lines[QUOTE_MAX_LINES];
    int line_count;
    int line_baselines[QUOTE_MAX_LINES];
    const char* author_text;
    int author_x;
    int author_baseline;
} quote_plan_t;

static bool prepare_quote(layout_ctx_t* ctx, quote_plan_t* p)
{
    const clock_payload_t* payload = ctx->in->payload;
    memset(p, 0, sizeof(*p));
    if (!payload->has_quote) return true;
    size_t qlen = bounded_len(payload->quote.text, CLOCK_PAYLOAD_MAX_QUOTE - 1);
    if (qlen == 0) return true;
    p->draw = true;

    int author_lh = font_height(ctx, CLOCK_FONT_SERIF, QUOTE_AUTHOR_EM);
    int author_top = COMMON_RULE_Y - QUOTE_AUTHOR_BOTTOM_GAP - author_lh;
    int body_available = author_top - BODY_TOP - QUOTE_BODY_AUTHOR_GAP;
    if (body_available < 0) body_available = 0;
    int right_width = CLOCK_BOARD_W - BOARD_MARGIN - RIGHT_LEFT; // 554
    int body_width = right_width - QUOTE_GUTTER; // 482

    quote_wrap_t wrap;
    wrap_text(ctx, CLOCK_FONT_SERIF, QUOTE_BODY_EM, payload->quote.text, qlen, body_width, &wrap);
    int count = wrap.count;
    for (int i = 0; i < count; i++) {
        if (wrap.overflow && i == QUOTE_MAX_LINES - 1) {
            int w = 0;
            p->lines[i] = ellipsize_bytes(ctx, CLOCK_FONT_SERIF, QUOTE_BODY_EM,
                                          payload->quote.text + wrap.start[i], wrap.len[i],
                                          body_width, &w);
        } else {
            p->lines[i] = pool_copy_n(ctx, payload->quote.text + wrap.start[i], wrap.len[i]);
        }
        if (ctx->failed) return false;
    }
    p->line_count = count;

    int line_lh = font_height(ctx, CLOCK_FONT_SERIF, QUOTE_BODY_EM);
    int line_above = font_above(ctx, CLOCK_FONT_SERIF, QUOTE_BODY_EM);
    int block_h = count > 0 ? count * line_lh + (count - 1) * QUOTE_LINE_SPACING : 0;
    int qtop = BODY_TOP + ((body_available - block_h) > 0 ? (body_available - block_h) / 2 : 0);
    for (int i = 0; i < count; i++) {
        p->line_baselines[i] = qtop + i * (line_lh + QUOTE_LINE_SPACING) + line_above;
    }

    const char* mark_literal = "\xE2\x80\x9C"; // “
    p->mark_text = pool_copy_n(ctx, mark_literal, strlen(mark_literal));
    if (ctx->failed) return false;
    int mark_em = QUOTE_MARK_EM;
    int gutter_width = BODY_X - QUOTE_MARK_GAP - RIGHT_LEFT;
    while (mark_em > QUOTE_MARK_MIN_EM &&
           measure_width(ctx, CLOCK_FONT_SERIF, mark_em, p->mark_text) > gutter_width) {
        mark_em -= 2;
    }
    p->mark_em = mark_em;
    int mark_w = measure_width(ctx, CLOCK_FONT_SERIF, mark_em, p->mark_text);
    p->mark_x = BODY_X - QUOTE_MARK_GAP - mark_w;
    if (p->mark_x < RIGHT_LEFT) p->mark_x = RIGHT_LEFT;
    int mark_top = qtop - 4;
    if (mark_top < BODY_TOP + 2) mark_top = BODY_TOP + 2;
    p->mark_baseline = mark_top + font_above(ctx, CLOCK_FONT_SERIF, mark_em);

    size_t alen = bounded_len(payload->quote.author, CLOCK_PAYLOAD_MAX_AUTHOR - 1);
    if (alen > 0) {
        char author_buf[CLOCK_PAYLOAD_MAX_AUTHOR + 16];
        const char* prefix = "\xE2\x80\x94\xE2\x80\x94 "; // —— 
        size_t prefix_len = strlen(prefix);
        if (prefix_len + alen >= sizeof(author_buf)) alen = sizeof(author_buf) - prefix_len - 1;
        memcpy(author_buf, prefix, prefix_len);
        memcpy(author_buf + prefix_len, payload->quote.author, alen);
        size_t full_len = prefix_len + alen;
        author_buf[full_len] = '\0';
        const char* author_copy = pool_copy_n(ctx, author_buf, full_len);
        if (ctx->failed) return false;
        int author_w = 0;
        p->author_text = fit_text(ctx, CLOCK_FONT_SERIF, QUOTE_AUTHOR_EM, author_copy,
                                  full_len, right_width, &author_w);
        if (ctx->failed) return false;
        p->author_x = RIGHT_EDGE - author_w;
        p->author_baseline = author_top + font_above(ctx, CLOCK_FONT_SERIF, QUOTE_AUTHOR_EM);
    }
    return true;
}

// 每行提醒样式，决定行高、正文、框与右侧时刻。/ Reminder style for one row; decides row height, body, box and due text.
typedef struct {
    int row_height, body_em, due_em, box_size;
    bool bold, due_bold, pill;
} task_style_t;

// 按提醒状态选行样式；未知状态按普通行处理。/ Style by reminder state; unknown states fall back to ordinary.
static task_style_t task_style_for(clock_task_state_t state)
{
    if (state == CLOCK_TASK_STATE_SOON)
        return (task_style_t){ TASK_SOON_ROW_HEIGHT, TASK_SOON_BODY_EM, TASK_SOON_DUE_EM,
                               TASK_SOON_BOX, true, true, false };
    if (state == CLOCK_TASK_STATE_OVERDUE)
        return (task_style_t){ TASK_OVERDUE_ROW_HEIGHT, TASK_OVERDUE_BODY_EM, TASK_OVERDUE_DUE_EM,
                               TASK_OVERDUE_BOX, true, true, true };
    return (task_style_t){ TASK_ROW_HEIGHT, TASK_BODY_EM, TASK_DUE_EM, TASK_BOX, false, false, false };
}

typedef struct {
    bool has_due;
    const char* text;
    int text_x;
    int text_baseline;
    const char* due;
    int due_x;
    int due_baseline;
    int row_y;
    int row_height;
    int box_size;
    int box_radius;
    int body_em;
    bool bold;
    int due_em;
    bool due_bold;
    int due_level;
    bool has_pill;
    int pill_x;
    int pill_y;
    int pill_w;
    int pill_h;
} task_row_plan_t;

typedef struct {
    const char* heading;
    int heading_x;
    int heading_baseline;
    const char* count;
    int count_x;
    int count_baseline;
    int row_top;
    int shown;
    task_row_plan_t rows[TASK_ROWS_MAX];
} tasks_plan_t;

static bool prepare_tasks(layout_ctx_t* ctx, tasks_plan_t* p)
{
    const clock_payload_t* payload = ctx->in->payload;
    memset(p, 0, sizeof(*p));
    if (payload->tasks.count > CLOCK_PAYLOAD_MAX_TASKS) return false;
    unsigned total = payload->tasks.total;
    int item_count = (int)payload->tasks.count;

    const char* heading_literal = "今日待办";
    p->heading = pool_copy_n(ctx, heading_literal, strlen(heading_literal));
    if (ctx->failed) return false;

    int heading_lh = font_height(ctx, CLOCK_FONT_SANS, TASK_HEADING_EM);
    int heading_above = font_above(ctx, CLOCK_FONT_SANS, TASK_HEADING_EM);
    p->heading_x = RIGHT_LEFT;
    p->heading_baseline = TASKS_TOP + heading_above;
    p->count_baseline = TASKS_TOP + heading_above;
    p->row_top = TASKS_TOP + heading_lh + HEADING_GAP;

    int right_width = CLOCK_BOARD_W - BOARD_MARGIN - RIGHT_LEFT;
    int shown = 0;
    int row_y = p->row_top;
    for (int i = 0; i < item_count && shown < TASK_ROWS_MAX; i++) {
        const clock_payload_task_t* item = &payload->tasks.items[i];
        task_style_t style = task_style_for(item->state);
        if (row_y + style.row_height > BOARD_BOTTOM) break;
        task_row_plan_t* row = &p->rows[shown];
        row->row_y = row_y;
        row->row_height = style.row_height;
        row->box_size = style.box_size;
        row->box_radius = style.box_size == TASK_BOX ? TASK_BOX_RADIUS : TASK_BOX_RADIUS_LARGE;
        row->body_em = style.body_em;
        row->bold = style.bold;
        row->due_em = style.due_em;
        row->due_bold = style.due_bold;
        size_t text_len = bounded_len(item->text, CLOCK_PAYLOAD_MAX_TASK_TEXT - 1);
        size_t due_len = bounded_len(item->due, CLOCK_PAYLOAD_MAX_DUE - 1);
        row->has_due = due_len > 0;
        int text_width = RIGHT_EDGE - TASK_LEFT - (row->has_due ? TASK_DUE_WIDTH + TASK_DUE_GAP : 0);
        if (text_width < 0) text_width = 0;
        int fitted_w = 0;
        row->text = fit_text(ctx, CLOCK_FONT_SANS, style.body_em, item->text, text_len,
                             text_width, &fitted_w);
        if (ctx->failed) return false;
        row->text_x = TASK_LEFT;
        int body_above = 0, body_below = 0;
        measure_run(ctx, CLOCK_FONT_SANS, style.body_em, row->text, NULL, &body_above, &body_below);
        row->text_baseline = row_y + (style.row_height - (body_above + body_below)) / 2 + body_above;
        row->has_pill = style.pill && row->has_due;
        row->due_level = row->has_pill ? LEVEL_WHITE : LEVEL_BLACK;
        if (row->has_due) {
            int due_w = 0;
            row->due = fit_text(ctx, CLOCK_FONT_SANS, style.due_em, item->due, due_len,
                                right_width, &due_w);
            if (ctx->failed) return false;
            int due_above = 0, due_below = 0;
            measure_run(ctx, CLOCK_FONT_SANS, style.due_em, row->due, NULL, &due_above, &due_below);
            if (row->has_pill) {
                row->pill_h = TASK_PILL_HEIGHT;
                row->pill_w = due_w + 2 * TASK_PILL_PAD_X;
                row->pill_x = RIGHT_EDGE - row->pill_w;
                row->pill_y = row_y + (style.row_height - TASK_PILL_HEIGHT) / 2;
                row->due_x = row->pill_x + TASK_PILL_PAD_X;
                row->due_baseline =
                    row->pill_y + (TASK_PILL_HEIGHT - (due_above + due_below)) / 2 + due_above;
            } else {
                row->due_x = RIGHT_EDGE - due_w;
                row->due_baseline =
                    row_y + (style.row_height - (due_above + due_below)) / 2 + due_above;
            }
        }
        row_y += style.row_height;
        shown++;
    }
    p->shown = shown;

    // 计数在放行结束后生成，隐藏数含因高度未画出的条目。/ Build the count after greedy admission so hidden rows are included.
    char count_buf[32];
    if (total > (unsigned)shown) {
        snprintf(count_buf, sizeof(count_buf), "%02d+%u", shown, total - (unsigned)shown);
    } else {
        snprintf(count_buf, sizeof(count_buf), "%02u", total);
    }
    p->count = pool_copy_n(ctx, count_buf, strlen(count_buf));
    if (ctx->failed) return false;
    int count_w = measure_width(ctx, CLOCK_FONT_SANS, TASK_HEADING_EM, p->count);
    p->count_x = RIGHT_EDGE - count_w;
    return true;
}

/* ---- 操作输出 / Op emission ---- */
static bool emit_shapes(layout_ctx_t* ctx, const top_plan_t* top, const weather_plan_t* weather,
                        const tasks_plan_t* tasks)
{
    clock_draw_op_t* op = push_op(ctx, CLOCK_OP_RULE);
    if (op == NULL) return false;
    op->x = BOARD_MARGIN;
    op->y = BODY_TOP - TOP_RULE_H;
    op->w = RIGHT_EDGE - BOARD_MARGIN;
    op->h = TOP_RULE_H;
    op->level = LEVEL_TOP_RULE;
    op->line_width = TOP_RULE_H;

    if (top->has_capsule) {
        op = push_op(ctx, CLOCK_OP_RECT);
        if (op == NULL) return false;
        op->x = top->cap_x;
        op->y = top->cap_y;
        op->w = top->cap_w;
        op->h = top->cap_h;
        op->level = LEVEL_CAPSULE;
        op->radius = TOP_CAPSULE_RADIUS;
    }

    op = push_op(ctx, CLOCK_OP_RULE);
    if (op == NULL) return false;
    op->x = BOARD_MARGIN;
    op->y = COMMON_RULE_Y;
    op->w = LEFT_WIDTH;
    op->h = 1;
    op->level = LEVEL_RULE;
    op->line_width = 1;

    // 右横线从竖线右侧 1px 起笔，与左横线和竖线在 (585,315) 连成不断口的十字。
    // Right rule starts 1px right of the column line so the cross at (585,315) has no gap.
    op = push_op(ctx, CLOCK_OP_RULE);
    if (op == NULL) return false;
    op->x = COLUMN_LINE_X + 1;
    op->y = COMMON_RULE_Y;
    op->w = RIGHT_EDGE - (COLUMN_LINE_X + 1);
    op->h = 1;
    op->level = LEVEL_RULE;
    op->line_width = 1;

    op = push_op(ctx, CLOCK_OP_RULE);
    if (op == NULL) return false;
    op->x = COLUMN_LINE_X;
    op->y = BODY_TOP;
    op->w = 1;
    op->h = BOARD_BOTTOM - BODY_TOP;
    op->level = LEVEL_RULE;
    op->line_width = 1;

    op = push_op(ctx, CLOCK_OP_CLOCK);
    if (op == NULL) return false;
    op->x = BOARD_MARGIN;
    op->y = BODY_TOP;
    op->w = LEFT_WIDTH;
    op->h = COMMON_RULE_Y - BODY_TOP;
    op->em_px = 185;
    op->level = LEVEL_BLACK;

    op = push_op(ctx, CLOCK_OP_ICON);
    if (op == NULL) return false;
    op->x = weather->icon_x;
    op->y = weather->icon_y;
    op->w = ICON_BOX;
    op->h = ICON_BOX;
    op->icon = weather->icon_id;
    op->level = LEVEL_BLACK;

    for (int i = 0; i < tasks->shown; i++) {
        const task_row_plan_t* row = &tasks->rows[i];
        if (row->has_pill) {
            op = push_op(ctx, CLOCK_OP_RECT);
            if (op == NULL) return false;
            op->x = row->pill_x;
            op->y = row->pill_y;
            op->w = row->pill_w;
            op->h = row->pill_h;
            op->radius = TASK_PILL_RADIUS;
            op->level = LEVEL_BLACK;
        }
        op = push_op(ctx, CLOCK_OP_BOX);
        if (op == NULL) return false;
        op->x = RIGHT_LEFT;
        op->y = row->row_y + (row->row_height - row->box_size) / 2;
        op->w = row->box_size;
        op->h = row->box_size;
        op->radius = row->box_radius;
        op->line_width = TASK_BOX_BORDER;
        op->level = LEVEL_BLACK;

        if (i < tasks->shown - 1) {
            op = push_op(ctx, CLOCK_OP_RULE);
            if (op == NULL) return false;
            op->x = RIGHT_LEFT;
            op->y = row->row_y + row->row_height - 1;
            op->w = RIGHT_EDGE - RIGHT_LEFT;
            op->h = 1;
            op->level = LEVEL_ROW_SEPARATOR;
            op->line_width = 1;
        }
    }
    return true;
}

static bool push_text(layout_ctx_t* ctx, int x, int baseline, int em_px, clock_font_role_t font,
                      bool bold, uint8_t level, const char* text)
{
    if (text == NULL || text[0] == '\0') return true;
    clock_draw_op_t* op = push_op(ctx, CLOCK_OP_TEXT);
    if (op == NULL) return false;
    op->x = x;
    op->y = baseline;
    op->em_px = em_px;
    op->font = (uint8_t)font;
    op->bold = bold;
    op->level = level;
    // 中文：写入 helper 量得的文本宽度，供预览按此宽度横向缩放。
    // English: Record the helper-measured text width so the preview can scale to it.
    op->w = measure_width(ctx, font, em_px, text);
    op->text = text;
    return true;
}

static bool emit_texts(layout_ctx_t* ctx, const top_plan_t* top, const weather_plan_t* weather,
                       const quote_plan_t* quote, const tasks_plan_t* tasks)
{
    // 中文：顶部日期为常规字重。
    // English: Top date uses the regular weight.
    if (!push_text(ctx, BOARD_MARGIN, top->baseline, TOP_DATE_EM, CLOCK_FONT_SANS, false,
                   LEVEL_BLACK, top->date_text)) return false;
    if (!push_text(ctx, top->weekday_x, top->baseline, TOP_SMALL_EM, CLOCK_FONT_SANS, false,
                   LEVEL_BLACK, top->weekday_text)) return false;
    if (top->lunar_text != NULL &&
        !push_text(ctx, top->lunar_x, top->baseline, TOP_SMALL_EM, CLOCK_FONT_SANS, false,
                   LEVEL_BLACK, top->lunar_text)) return false;
    if (top->has_capsule &&
        !push_text(ctx, top->cap_text_x, top->cap_baseline, TOP_CAPSULE_EM, CLOCK_FONT_SANS,
                   false, LEVEL_BLACK, top->cap_text)) return false;

    if (!push_text(ctx, weather->temp_x, weather->temp_baseline, WEATHER_TEMP_EM,
                   CLOCK_FONT_SANS, true, LEVEL_BLACK, weather->temp_text)) return false;
    for (int i = 0; i < weather->line_count; i++) {
        if (!push_text(ctx, weather->line_x, weather->line_baselines[i], weather->line_em,
                       CLOCK_FONT_SANS, false, LEVEL_BLACK, weather->lines[i])) {
            return false;
        }
    }

    if (quote->draw) {
        if (!push_text(ctx, quote->mark_x, quote->mark_baseline, quote->mark_em,
                       CLOCK_FONT_SERIF, false, LEVEL_QUOTE_MARK, quote->mark_text)) {
            return false;
        }
        for (int i = 0; i < quote->line_count; i++) {
            if (!push_text(ctx, BODY_X, quote->line_baselines[i], QUOTE_BODY_EM,
                           CLOCK_FONT_SERIF, false, LEVEL_BLACK, quote->lines[i])) {
                return false;
            }
        }
        if (quote->author_text != NULL) {
            if (!push_text(ctx, quote->author_x, quote->author_baseline, QUOTE_AUTHOR_EM,
                           CLOCK_FONT_SERIF, false, LEVEL_BLACK, quote->author_text)) {
                return false;
            }
        }
    }

    if (!push_text(ctx, tasks->heading_x, tasks->heading_baseline, TASK_HEADING_EM,
                   CLOCK_FONT_SANS, true, LEVEL_BLACK, tasks->heading)) return false;
    if (!push_text(ctx, tasks->count_x, tasks->count_baseline, TASK_HEADING_EM,
                   CLOCK_FONT_SANS, false, LEVEL_BLACK, tasks->count)) return false;
    for (int i = 0; i < tasks->shown; i++) {
        const task_row_plan_t* row = &tasks->rows[i];
        if (!push_text(ctx, row->text_x, row->text_baseline, row->body_em,
                       CLOCK_FONT_SANS, row->bold, LEVEL_BLACK, row->text)) return false;
        if (row->has_due) {
            if (!push_text(ctx, row->due_x, row->due_baseline, row->due_em,
                           CLOCK_FONT_SANS, row->due_bold, (uint8_t)row->due_level, row->due)) return false;
        }
    }
    return true;
}

/* ---- 对外入口 / Public entry ---- */
int clock_board_layout(const clock_board_input_t* in, const clock_metrics_t* metrics,
                       clock_draw_op_t* ops, size_t max_ops, size_t* op_count,
                       char* pool, size_t pool_size, clock_board_geom_t* geom)
{
    if (in == NULL || metrics == NULL || metrics->measure == NULL || ops == NULL ||
        op_count == NULL || pool == NULL || geom == NULL) {
        return -1;
    }
    *op_count = 0;
    if (in->payload == NULL) return -1;
    if (in->weekday > 6) return -1;
    if (in->month < 1 || in->month > 12) return -1;
    if (in->day < 1 || in->day > 31) return -1;
    if (in->hour > 23 || in->minute > 59) return -1;
    if (in->payload->tasks.count > CLOCK_PAYLOAD_MAX_TASKS) return -1;
    if (max_ops == 0 || pool_size == 0) return -1;

    layout_ctx_t ctx;
    memset(&ctx, 0, sizeof(ctx));
    ctx.in = in;
    ctx.metrics = metrics;
    ctx.ops = ops;
    ctx.max_ops = max_ops;
    ctx.pool = pool;
    ctx.pool_size = pool_size;

    geom->x = BOARD_MARGIN;
    geom->y = BODY_TOP;
    geom->w = LEFT_WIDTH;
    geom->h = COMMON_RULE_Y - BODY_TOP;
    geom->time_em = 185;

    top_plan_t top;
    weather_plan_t weather;
    quote_plan_t quote;
    tasks_plan_t tasks;
    if (!prepare_top(&ctx, &top)) return -1;
    if (!prepare_weather(&ctx, &weather)) return -1;
    if (!prepare_quote(&ctx, &quote)) return -1;
    if (!prepare_tasks(&ctx, &tasks)) return -1;
    if (!emit_shapes(&ctx, &top, &weather, &tasks)) return -1;
    if (!emit_texts(&ctx, &top, &weather, &quote, &tasks)) return -1;
    *op_count = ctx.count;
    return 0;
}
