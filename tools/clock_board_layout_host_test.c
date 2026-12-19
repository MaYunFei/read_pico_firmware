/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：时钟看板纯 C 布局的宿主测试。用假字体度量验证几何、折行、待办行数、
 * 最小快照与 ops/池越界保护。
 *
 * English: Host tests for the pure-C clock board layout. Fake metrics verify geometry,
 * wrapping, task row caps, the minimal snapshot and ops/pool bounds.
 *
 * 冻结：测试不依赖 ESP、字体文件或网络。
 * Frozen: Tests use no ESP, font files or network.
 */
#include "clock_board_layout.h"

#include <assert.h>
#include <stdio.h>
#include <string.h>

// 假字体度量：ASCII/非中文首字节宽 em*0.6，中文首字节 > 0xE0 宽 em。
// Fake metrics: ASCII/non-Chinese lead width em*0.6, Chinese lead > 0xE0 width em.
static void fake_measure(void* ctx, clock_font_role_t role, int em_px, const char* text,
                         int* width, int* above, int* below)
{
    (void)ctx;
    (void)role;
    int w = 0;
    const unsigned char* s = (const unsigned char*)text;
    for (size_t i = 0; s[i] != '\0';) {
        unsigned char c = s[i];
        size_t len = 1;
        if ((c >> 5) == 0x6) len = 2;
        else if ((c >> 4) == 0xE) len = 3;
        else if ((c >> 3) == 0x1E) len = 4;
        if (c > 0xE0) w += em_px;
        else w += (em_px * 3) / 5;
        for (size_t k = 1; k < len && s[i + k] != '\0'; k++) {
            // 跳过多字节后续字节。/ Skip UTF-8 continuation bytes.
        }
        i += len;
    }
    int a = (em_px * 8 + 5) / 10;
    if (width != NULL) *width = w;
    if (above != NULL) *above = a;
    if (below != NULL) *below = em_px - a;
}

static const clock_metrics_t k_metrics = { NULL, fake_measure };

// 设备似真度量：宽度沿用假度量，行高按真机 NotoSansSC-VF 比例，em24 得 23+5=28。
// Device-like metrics: fake width rules, real line height ratio; em24 gives 23+5=28.
static void device_measure(void* ctx, clock_font_role_t role, int em_px, const char* text,
                           int* width, int* above, int* below)
{
    (void)ctx;
    (void)role;
    fake_measure(NULL, role, em_px, text, width, NULL, NULL);
    if (above != NULL) *above = (em_px * 23 + 11) / 24;
    if (below != NULL) *below = (em_px * 5 + 11) / 24;
}

// 墨迹度量：区分通用行盒与实际文本墨迹。/ Ink metrics: separate the generic line box from actual ink.
static void ink_measure(void* ctx, clock_font_role_t role, int em_px, const char* text,
                        int* width, int* above, int* below)
{
    (void)ctx; (void)role;
    fake_measure(NULL, role, em_px, text, width, NULL, NULL);
    int a = 24, b = 3;
    if (text != NULL && strcmp(text, "Hg中") == 0) { a = 20; b = 10; }
    else if (text != NULL && text[0] >= '0' && text[0] <= '9') { a = 20; b = 4; }
    if (above != NULL) *above = a;
    if (below != NULL) *below = b;
}

static void fill_base_payload(clock_payload_t* p)
{
    memset(p, 0, sizeof(*p));
    p->version = 1;
    p->utc = 1790000000u;
    snprintf(p->lunar, sizeof(p->lunar), "%s", "冬月初六");
    snprintf(p->festival, sizeof(p->festival), "%s", "圣诞节");
    p->has_weather = true;
    snprintf(p->weather.symbol, sizeof(p->weather.symbol), "%s", "clear");
    p->weather.temp = 23;
    p->weather.low = 18;
    p->weather.high = 26;
    snprintf(p->weather.summary, sizeof(p->weather.summary), "%s", "晴");
    snprintf(p->weather.place, sizeof(p->weather.place), "%s", "杭州");
    p->has_quote = true;
    snprintf(p->quote.text, sizeof(p->quote.text), "%s", "岁月静好");
    snprintf(p->quote.author, sizeof(p->quote.author), "%s", "佚名");
    p->tasks.total = 6;
    p->tasks.count = 6;
    for (unsigned i = 0; i < 6; i++) {
        snprintf(p->tasks.items[i].text, sizeof(p->tasks.items[i].text), "任务%u", i + 1);
        snprintf(p->tasks.items[i].due, sizeof(p->tasks.items[i].due), "%s", "18:00");
    }
}

static int find_op(const clock_draw_op_t* ops, size_t count, uint8_t type, int start)
{
    for (size_t i = (size_t)start; i < count; i++) {
        if (ops[i].type == type) return (int)i;
    }
    return -1;
}

static int count_ops(const clock_draw_op_t* ops, size_t count, uint8_t type)
{
    int n = 0;
    for (size_t i = 0; i < count; i++) {
        if (ops[i].type == type) n++;
    }
    return n;
}

static int find_text(const clock_draw_op_t* ops, size_t count, const char* text)
{
    for (size_t i = 0; i < count; i++) {
        if (ops[i].type == CLOCK_OP_TEXT && ops[i].text != NULL &&
            strcmp(ops[i].text, text) == 0) {
            return (int)i;
        }
    }
    return -1;
}

static void test_full_snapshot(void)
{
    clock_payload_t payload;
    fill_base_payload(&payload);
    clock_board_input_t in = { 2026, 12, 25, 5, 17, 22, &payload };
    clock_draw_op_t ops[CLOCK_BOARD_LAYOUT_MAX_OPS];
    char pool[CLOCK_BOARD_LAYOUT_POOL];
    clock_board_geom_t geom;
    size_t count = 0;
    int rc = clock_board_layout(&in, &k_metrics, ops, CLOCK_BOARD_LAYOUT_MAX_OPS, &count,
                                pool, sizeof(pool), &geom);
    assert(rc == 0);
    assert(count > 0 && count <= CLOCK_BOARD_LAYOUT_MAX_OPS);
    assert(geom.x == 40 && geom.y == 106 && geom.w == 545 && geom.h == 209);
    assert(geom.time_em == 185);

    int clock_i = find_op(ops, count, CLOCK_OP_CLOCK, 0);
    assert(clock_i >= 0);
    assert(ops[clock_i].x == 40 && ops[clock_i].y == 106);
    assert(ops[clock_i].w == 545 && ops[clock_i].h == 209);
    assert(ops[clock_i].em_px == 185);

    bool top_rule = false, weather_rule = false, tasks_rule = false, column_rule = false;
    for (size_t i = 0; i < count; i++) {
        if (ops[i].type != CLOCK_OP_RULE) continue;
        if (ops[i].y == 104 && ops[i].x == 40 && ops[i].w == 1136 && ops[i].h == 2) top_rule = true;
        if (ops[i].y == 315 && ops[i].x == 40 && ops[i].w == 545) weather_rule = true;
        if (ops[i].y == 315 && ops[i].x == 586 && ops[i].w == 590) tasks_rule = true;
        if (ops[i].x == 585 && ops[i].y == 106 && ops[i].w == 1 && ops[i].h == 538) column_rule = true;
    }
    assert(top_rule && weather_rule && tasks_rule && column_rule);

    int cap_i = find_op(ops, count, CLOCK_OP_RECT, 0);
    assert(cap_i >= 0);
    assert(ops[cap_i].level == 14 && ops[cap_i].radius > 0);

    int icon_i = find_op(ops, count, CLOCK_OP_ICON, 0);
    assert(icon_i >= 0);
    assert(ops[icon_i].w == 84 && ops[icon_i].h == 84);
    assert(ops[icon_i].icon == 1);

    // 形状操作必须全部排在文字之前。/ All shape ops must precede every text op.
    int first_text = find_op(ops, count, CLOCK_OP_TEXT, 0);
    assert(first_text > 0);
    for (size_t i = (size_t)first_text; i < count; i++) {
        assert(ops[i].type == CLOCK_OP_TEXT);
    }
    assert(find_text(ops, count, "2026.12.25") >= 0);
    assert(find_text(ops, count, "周五") >= 0);
    assert(find_text(ops, count, "· 冬月初六") >= 0);
    assert(find_text(ops, count, "圣诞节") >= 0);
    assert(find_text(ops, count, "06") >= 0);
}

static void test_quote_three_lines_and_author(void)
{
    clock_payload_t payload;
    fill_base_payload(&payload);
    // 50 个汉字在 482px 宽、38em 字号下会超过三行。
    // 50 Chinese chars exceed three lines at 482px wide and 38em.
    memset(payload.quote.text, 0, sizeof(payload.quote.text));
    for (size_t i = 0; i < 50; i++) {
        strcat(payload.quote.text, "字");
    }
    snprintf(payload.quote.author, sizeof(payload.quote.author), "%s", "作者");
    clock_board_input_t in = { 2026, 12, 25, 5, 17, 22, &payload };
    clock_draw_op_t ops[CLOCK_BOARD_LAYOUT_MAX_OPS];
    char pool[CLOCK_BOARD_LAYOUT_POOL];
    clock_board_geom_t geom;
    size_t count = 0;
    int rc = clock_board_layout(&in, &k_metrics, ops, CLOCK_BOARD_LAYOUT_MAX_OPS, &count,
                                pool, sizeof(pool), &geom);
    assert(rc == 0);

    int serif_body = 0;
    int last_body = -1;
    int author_i = -1;
    for (size_t i = 0; i < count; i++) {
        if (ops[i].type != CLOCK_OP_TEXT || ops[i].font != CLOCK_FONT_SERIF) continue;
        if (ops[i].em_px == 38) {
            serif_body++;
            last_body = (int)i;
            if (serif_body > 3) assert(0);
        } else if (ops[i].em_px == 24) {
            author_i = (int)i;
        }
    }
    assert(serif_body == 3);
    assert(last_body >= 0);
    assert(strstr(ops[last_body].text, "\xE2\x80\xA6") != NULL);

    assert(author_i >= 0);
    int author_w = 0, author_above = 0, author_below = 0;
    fake_measure(NULL, CLOCK_FONT_SERIF, 24, ops[author_i].text, &author_w, &author_above,
                 &author_below);
    assert(ops[author_i].x + author_w <= 1176);
    assert(ops[author_i].x + author_w >= 1176 - 1);
    assert(ops[author_i].y + author_below >= (315 - 16) - 2);
    assert(ops[author_i].y + author_below <= (315 - 16) + 2);
}

static void test_task_rows_and_counts(void)
{
    clock_payload_t payload;
    fill_base_payload(&payload);
    clock_board_input_t in = { 2026, 12, 25, 5, 17, 22, &payload };
    clock_draw_op_t ops[CLOCK_BOARD_LAYOUT_MAX_OPS];
    char pool[CLOCK_BOARD_LAYOUT_POOL];
    clock_board_geom_t geom;
    size_t count = 0;

    int rc = clock_board_layout(&in, &k_metrics, ops, CLOCK_BOARD_LAYOUT_MAX_OPS, &count,
                                pool, sizeof(pool), &geom);
    assert(rc == 0);
    // 待办正文左边界为 622 + 20 + 16 = 658，用它排除顶栏 30em 小字。
    // Task body left is 622 + 20 + 16 = 658; use it to exclude the 30em top-bar small text.
    int body_ops = 0;
    for (size_t i = 0; i < count; i++) {
        if (ops[i].type == CLOCK_OP_TEXT && ops[i].em_px == 30 && ops[i].font == CLOCK_FONT_SANS &&
            ops[i].x == 658) {
            body_ops++;
        }
    }
    assert(body_ops == 6);
    assert(find_text(ops, count, "06") >= 0);

    // 7 条：只画 6 条，计数 06+1，第 7 条不出现。/ 7 items: six rows, count 06+1, seventh absent.
    payload.tasks.total = 7;
    payload.tasks.count = 7;
    snprintf(payload.tasks.items[6].text, sizeof(payload.tasks.items[6].text), "%s", "任务7");
    snprintf(payload.tasks.items[6].due, sizeof(payload.tasks.items[6].due), "%s", "19:00");
    memset(ops, 0, sizeof(ops));
    memset(pool, 0, sizeof(pool));
    count = 0;
    rc = clock_board_layout(&in, &k_metrics, ops, CLOCK_BOARD_LAYOUT_MAX_OPS, &count,
                            pool, sizeof(pool), &geom);
    assert(rc == 0);
    body_ops = 0;
    for (size_t i = 0; i < count; i++) {
        if (ops[i].type == CLOCK_OP_TEXT && ops[i].em_px == 30 && ops[i].font == CLOCK_FONT_SANS &&
            ops[i].x == 658) {
            body_ops++;
        }
    }
    assert(body_ops == 6);
    assert(find_text(ops, count, "06+1") >= 0);
    assert(find_text(ops, count, "任务7") < 0);
}

static void test_task_reminder_styles(void)
{
    clock_payload_t payload;
    fill_base_payload(&payload);
    payload.tasks.total = 6;
    payload.tasks.count = 6;
    const char* texts[6] = { "吃药", "交报告", "买牛奶", "取快递", "预约体检", "整理书桌" };
    const char* dues[6] = { "19:05", "18:45", "今天", "", "", "" };
    const clock_task_state_t states[6] = { CLOCK_TASK_STATE_SOON, CLOCK_TASK_STATE_OVERDUE,
                                          CLOCK_TASK_STATE_NORMAL, CLOCK_TASK_STATE_NORMAL,
                                          CLOCK_TASK_STATE_NORMAL, CLOCK_TASK_STATE_NORMAL };
    for (int i = 0; i < 6; i++) {
        snprintf(payload.tasks.items[i].text, sizeof(payload.tasks.items[i].text), "%s", texts[i]);
        snprintf(payload.tasks.items[i].due, sizeof(payload.tasks.items[i].due), "%s", dues[i]);
        payload.tasks.items[i].state = states[i];
    }
    clock_board_input_t in = { 2026, 12, 25, 5, 18, 57, &payload };
    clock_draw_op_t ops[CLOCK_BOARD_LAYOUT_MAX_OPS];
    char pool[CLOCK_BOARD_LAYOUT_POOL];
    clock_board_geom_t geom;
    size_t count = 0;
    int rc = clock_board_layout(&in, &k_metrics, ops, CLOCK_BOARD_LAYOUT_MAX_OPS, &count,
                                pool, sizeof(pool), &geom);
    assert(rc == 0);
    assert(find_text(ops, count, "05+1") >= 0);
    assert(find_text(ops, count, "整理书桌") < 0);
    assert(count_ops(ops, count, CLOCK_OP_BOX) == 5);
    int box20 = 0, box24 = 0, box26 = 0;
    for (size_t i = 0; i < count; i++) {
        if (ops[i].type != CLOCK_OP_BOX) continue;
        assert(ops[i].y + ops[i].h <= 644);
        if (ops[i].h == 20) box20++;
        else if (ops[i].h == 24) box24++;
        else if (ops[i].h == 26) box26++;
        else assert(0);
    }
    assert(box20 == 3 && box24 == 1 && box26 == 1);

    int soon_i = find_text(ops, count, "吃药");
    assert(soon_i >= 0);
    assert(ops[soon_i].em_px == 40 && ops[soon_i].bold == true && ops[soon_i].level == 0 &&
           ops[soon_i].x == 658);
    int soon_due_i = find_text(ops, count, "19:05");
    assert(soon_due_i >= 0);
    assert(ops[soon_due_i].em_px == 32 && ops[soon_due_i].bold == true &&
           ops[soon_due_i].level == 0);

    int overdue_i = find_text(ops, count, "交报告");
    assert(overdue_i >= 0);
    assert(ops[overdue_i].em_px == 42 && ops[overdue_i].bold == true);
    int overdue_due_i = find_text(ops, count, "18:45");
    assert(overdue_due_i >= 0);
    assert(ops[overdue_due_i].em_px == 34 && ops[overdue_due_i].bold == true &&
           ops[overdue_due_i].level == 15);

    int normal_i = find_text(ops, count, "买牛奶");
    assert(normal_i >= 0);
    assert(ops[normal_i].em_px == 30 && ops[normal_i].bold == false);
    int normal_due_i = find_text(ops, count, "今天");
    assert(normal_due_i >= 0);
    assert(ops[normal_due_i].em_px == 24 && ops[normal_due_i].bold == false);

    int pill_count = 0;
    for (size_t i = 0; i < count; i++) {
        if (ops[i].type == CLOCK_OP_RECT && ops[i].level == 0 && ops[i].h == 42 &&
            ops[i].radius == 10) {
            pill_count++;
            assert(ops[i].x + ops[i].w == 1176);
            assert(ops[i].w > 100);
        }
    }
    assert(pill_count == 1);

    // 已到期但无时刻：正文大字粗体，不出牌、不出白字。/ Overdue without due: large bold body, no pill or white text.
    fill_base_payload(&payload);
    payload.tasks.total = 1;
    payload.tasks.count = 1;
    snprintf(payload.tasks.items[0].text, sizeof(payload.tasks.items[0].text), "%s", "已过期");
    payload.tasks.items[0].due[0] = '\0';
    payload.tasks.items[0].state = CLOCK_TASK_STATE_OVERDUE;
    memset(ops, 0, sizeof(ops));
    memset(pool, 0, sizeof(pool));
    count = 0;
    rc = clock_board_layout(&in, &k_metrics, ops, CLOCK_BOARD_LAYOUT_MAX_OPS, &count,
                            pool, sizeof(pool), &geom);
    assert(rc == 0);
    int nodue_i = find_text(ops, count, "已过期");
    assert(nodue_i >= 0);
    assert(ops[nodue_i].em_px == 42 && ops[nodue_i].bold == true);
    for (size_t i = 0; i < count; i++) {
        assert(!(ops[i].type == CLOCK_OP_RECT && ops[i].level == 0 && ops[i].h == 42 &&
                 ops[i].radius == 10));
        if (ops[i].type == CLOCK_OP_TEXT) assert(ops[i].level != 15);
    }
}

static void test_minimal_snapshot(void)
{
    clock_payload_t payload;
    memset(&payload, 0, sizeof(payload));
    payload.version = 1;
    clock_board_input_t in = { 2026, 1, 1, 4, 0, 0, &payload };
    clock_draw_op_t ops[CLOCK_BOARD_LAYOUT_MAX_OPS];
    char pool[CLOCK_BOARD_LAYOUT_POOL];
    clock_board_geom_t geom;
    size_t count = 0;
    int rc = clock_board_layout(&in, &k_metrics, ops, CLOCK_BOARD_LAYOUT_MAX_OPS, &count,
                                pool, sizeof(pool), &geom);
    assert(rc == 0);

    bool top_rule = false, weather_rule = false, tasks_rule = false, column_rule = false;
    for (size_t i = 0; i < count; i++) {
        if (ops[i].type == CLOCK_OP_RULE) {
            if (ops[i].y == 104 && ops[i].h == 2) top_rule = true;
            if (ops[i].y == 315 && ops[i].x == 40) weather_rule = true;
            if (ops[i].y == 315 && ops[i].x == 586) tasks_rule = true;
            if (ops[i].x == 585 && ops[i].y == 106) column_rule = true;
        }
        if (ops[i].type == CLOCK_OP_TEXT) assert(ops[i].font != CLOCK_FONT_SERIF);
        if (ops[i].type == CLOCK_OP_RECT) assert(0);
    }
    assert(top_rule && weather_rule && tasks_rule && column_rule);
    assert(find_text(ops, count, "今日待办") >= 0);
    assert(find_text(ops, count, "00") >= 0);
    assert(count_ops(ops, count, CLOCK_OP_CLOCK) == 1);
}

static void test_small_ops_and_pool_canary(void)
{
    clock_payload_t payload;
    fill_base_payload(&payload);
    clock_board_input_t in = { 2026, 12, 25, 5, 17, 22, &payload };
    unsigned char raw[16 * sizeof(clock_draw_op_t)];
    memset(raw, 0xAB, sizeof(raw));
    clock_draw_op_t* ops = (clock_draw_op_t*)raw;
    char pool[CLOCK_BOARD_LAYOUT_POOL];
    clock_board_geom_t geom;
    size_t count = 12345;
    int rc = clock_board_layout(&in, &k_metrics, ops, 5, &count, pool, sizeof(pool), &geom);
    assert(rc == -1);
    for (size_t i = 5 * sizeof(clock_draw_op_t); i < sizeof(raw); i++) {
        assert(raw[i] == 0xAB);
    }

    char small_pool[32];
    memset(small_pool, 0xA5, sizeof(small_pool));
    clock_draw_op_t big_ops[CLOCK_BOARD_LAYOUT_MAX_OPS];
    count = 0;
    rc = clock_board_layout(&in, &k_metrics, big_ops, CLOCK_BOARD_LAYOUT_MAX_OPS, &count,
                            small_pool, 16, &geom);
    assert(rc == -1);
    for (size_t i = 16; i < sizeof(small_pool); i++) {
        assert((unsigned char)small_pool[i] == 0xA5);
    }
}

static void test_device_font_metrics_keep_six_rows(void)
{
    clock_payload_t payload;
    fill_base_payload(&payload);
    clock_board_input_t in = { 2026, 12, 25, 5, 18, 57, &payload };
    clock_metrics_t metrics = { NULL, device_measure };
    clock_draw_op_t ops[CLOCK_BOARD_LAYOUT_MAX_OPS];
    char pool[CLOCK_BOARD_LAYOUT_POOL];
    clock_board_geom_t geom;
    size_t count = 0;
    int rc = clock_board_layout(&in, &metrics, ops, CLOCK_BOARD_LAYOUT_MAX_OPS, &count,
                                pool, sizeof(pool), &geom);
    assert(rc == 0);
    assert(find_text(ops, count, "06") >= 0);
    assert(find_text(ops, count, "任务6") >= 0);
    int boxes = 0;
    for (size_t i = 0; i < count; i++) {
        if (ops[i].type != CLOCK_OP_BOX) continue;
        boxes++;
        assert(ops[i].y + ops[i].h <= 644);
    }
    assert(boxes == 6);
}

static void test_actual_ink_centering(void)
{
    clock_payload_t payload;
    fill_base_payload(&payload);
    payload.tasks.total = 2;
    payload.tasks.count = 2;
    snprintf(payload.tasks.items[0].text, sizeof(payload.tasks.items[0].text), "%s", "吃药");
    snprintf(payload.tasks.items[0].due, sizeof(payload.tasks.items[0].due), "%s", "18:45");
    payload.tasks.items[0].state = CLOCK_TASK_STATE_OVERDUE;
    snprintf(payload.tasks.items[1].text, sizeof(payload.tasks.items[1].text), "%s", "买牛奶");
    snprintf(payload.tasks.items[1].due, sizeof(payload.tasks.items[1].due), "%s", "今天");
    payload.tasks.items[1].state = CLOCK_TASK_STATE_NORMAL;
    clock_board_input_t in = { 2026, 12, 25, 5, 18, 57, &payload };
    clock_metrics_t m = { NULL, ink_measure };
    clock_draw_op_t ops[CLOCK_BOARD_LAYOUT_MAX_OPS];
    char pool[CLOCK_BOARD_LAYOUT_POOL];
    clock_board_geom_t geom;
    size_t count = 0;
    int rc = clock_board_layout(&in, &m, ops, CLOCK_BOARD_LAYOUT_MAX_OPS, &count,
                                pool, sizeof(pool), &geom);
    assert(rc == 0);
    // row_top = 329 + (20 + 10) + 8 = 367；首行为 OVERDUE（行高 60）。/ row_top = 329 + (20 + 10) + 8 = 367; first row is OVERDUE (height 60).
    int body_i = find_text(ops, count, "吃药");
    assert(body_i >= 0);
    assert(ops[body_i].y == 367 + (60 - (24 + 3)) / 2 + 24);
    int due_i = find_text(ops, count, "18:45");
    assert(due_i >= 0);
    assert(ops[due_i].y == 367 + (60 - 42) / 2 + (42 - (20 + 4)) / 2 + 20);
    // 墨迹中线在 367+30=397 的 ±1px 内。/ Ink midpoint is within 1px of 367+30=397.
    assert((ops[body_i].y - 24) + (24 + 3) / 2 >= 367 + 30 - 1 &&
           (ops[body_i].y - 24) + (24 + 3) / 2 <= 367 + 30);
    assert((ops[due_i].y - 20) + (20 + 4) / 2 == 367 + 30);
}

int main(void)
{
    test_full_snapshot();
    test_quote_three_lines_and_author();
    test_task_rows_and_counts();
    test_task_reminder_styles();
    test_actual_ink_centering();
    test_minimal_snapshot();
    test_small_ops_and_pool_canary();
    test_device_font_metrics_keep_six_rows();
    // 测试全部通过。/ All cases passed.
    printf("clock board layout host tests: all cases passed\n");
    return 0;
}
