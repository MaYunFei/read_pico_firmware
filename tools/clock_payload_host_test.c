/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：`clock_payload_parse()` 的宿主测试。纯 `main()` + `assert`，不依赖 ESP-IDF，
 * 直接编译 `clock_payload.c` 与 cJSON 后运行。
 *
 * English: Host tests for `clock_payload_parse()`. Plain `main()` plus `assert`, no
 * ESP-IDF dependency: compile `clock_payload.c` and cJSON, then run.
 *
 * 冻结：只测解析与限长；HTTP 挂载、存储与绘制不在本文件范围内。
 * Frozen: Parsing and length limits only; HTTP mounting, storage and drawing are out of scope here.
 */
#include <assert.h>
#include <stdio.h>
#include <string.h>

#include "clock_payload.h"

/* ---- 测试工具 / Test helpers ---- */

// 往测试缓冲追加一段文本；容量不够直接断言失败。
// Append text to a test buffer; assert on overflow.
static size_t append_text(char* buf, size_t used, size_t cap, const char* text)
{
    const size_t n = strlen(text);
    assert(used + n < cap);
    memcpy(buf + used, text, n + 1u);
    return used + n;
}

// 往测试缓冲追加一个无符号数 / Append one unsigned number to a test buffer.
static size_t append_uint(char* buf, size_t used, size_t cap, unsigned value)
{
    char digits[16];
    const int n = snprintf(digits, sizeof(digits), "%u", value);
    assert(n > 0 && (size_t)n < sizeof(digits));
    return append_text(buf, used, cap, digits);
}

// 拼一段任务块 JSON，用于 12 / 13 条与 total 边界。
// Build a task-block JSON to hit the 12 / 13 item and total boundaries.
static void build_tasks_json(char* buf, size_t cap, unsigned total, unsigned items)
{
    size_t used = append_text(buf, 0, cap, "{\"v\":1,\"tasks\":{\"total\":");
    used = append_uint(buf, used, cap, total);
    used = append_text(buf, used, cap, ",\"items\":[");
    for (unsigned i = 0; i < items; ++i) {
        used = append_text(buf, used, cap, i == 0 ? "{\"text\":\"t\"}" : ",{\"text\":\"t\"}");
    }
    used = append_text(buf, used, cap, "]}}");
    assert(used < cap);
}

// 拼一段顶层字符串字段 JSON，用于长度上下边界。
// Build a top-level string field JSON for the length boundaries.
static void build_lunar_json(char* buf, size_t cap, size_t lunar_len)
{
    size_t used = append_text(buf, 0, cap, "{\"v\":1,\"lunar\":\"");
    for (size_t i = 0; i < lunar_len; ++i) {
        used = append_text(buf, used, cap, "a");
    }
    used = append_text(buf, used, cap, "\",\"tasks\":{\"total\":0,\"items\":[]}}");
    assert(used < cap);
}

/* ---- 用例 1：完整合法快照 / Case 1: full valid snapshot ---- */

static const char kFullSnapshot[] =
    "{"
    "\"v\":1,"
    "\"utc\":1767225600,"
    "\"lunar\":\"冬月初十\","
    "\"festival\":\"小寒\","
    "\"weather\":{"
    "\"symbol\":\"cloudy\",\"temp\":3,\"low\":-2,\"high\":6,"
    "\"summary\":\"多云\",\"place\":\"杭州\"},"
    "\"quote\":{\"text\":\"行到水穷处，坐看云起时\",\"author\":\"王维\"},"
    "\"tasks\":{\"total\":7,\"items\":["
    "{\"text\":\"买牛奶\",\"due\":\"09:30\",\"done\":true},"
    "{\"text\":\"写周报\",\"due\":\"11:00\",\"state\":\"soon\"},"
    "{\"text\":\"回邮件\"},"
    "{\"text\":\"跑步\",\"done\":false},"
    "{\"text\":\"煮饭\",\"due\":\"18:00\",\"state\":\"overdue\"},"
    "{\"text\":\"读书\",\"due\":\"21:00\",\"done\":true,\"state\":null}"
    "]}}";

static void test_full_snapshot(void)
{
    clock_payload_t payload;
    const clock_payload_err_t err = clock_payload_parse(kFullSnapshot, sizeof(kFullSnapshot) - 1u, &payload);
    assert(err == CLOCK_PAYLOAD_OK);

    assert(payload.version == 1u);
    assert(payload.utc == 1767225600u);
    assert(strcmp(payload.lunar, "冬月初十") == 0);
    assert(strcmp(payload.festival, "小寒") == 0);

    assert(payload.has_weather);
    assert(strcmp(payload.weather.symbol, "cloudy") == 0);
    assert(payload.weather.temp == 3);
    assert(payload.weather.low == -2);
    assert(payload.weather.high == 6);
    assert(strcmp(payload.weather.summary, "多云") == 0);
    assert(strcmp(payload.weather.place, "杭州") == 0);

    assert(payload.has_quote);
    assert(strcmp(payload.quote.text, "行到水穷处，坐看云起时") == 0);
    assert(strcmp(payload.quote.author, "王维") == 0);

    assert(payload.tasks.total == 7u);
    assert(payload.tasks.count == 6u);
    assert(strcmp(payload.tasks.items[0].text, "买牛奶") == 0);
    assert(strcmp(payload.tasks.items[0].due, "09:30") == 0);
    assert(payload.tasks.items[0].done);
    // 未写 state 时为普通状态。/ Without a state field the task stays ordinary.
    assert(payload.tasks.items[0].state == CLOCK_TASK_STATE_NORMAL);
    assert(strcmp(payload.tasks.items[1].text, "写周报") == 0);
    assert(strcmp(payload.tasks.items[1].due, "11:00") == 0);
    assert(!payload.tasks.items[1].done);
    // state 为 soon 时解析为即将到期。/ A "soon" state parses as due soon.
    assert(payload.tasks.items[1].state == CLOCK_TASK_STATE_SOON);
    assert(strcmp(payload.tasks.items[2].text, "回邮件") == 0);
    assert(payload.tasks.items[2].due[0] == '\0');
    assert(!payload.tasks.items[2].done);
    assert(strcmp(payload.tasks.items[3].text, "跑步") == 0);
    assert(!payload.tasks.items[3].done);
    assert(strcmp(payload.tasks.items[4].text, "煮饭") == 0);
    assert(strcmp(payload.tasks.items[4].due, "18:00") == 0);
    assert(!payload.tasks.items[4].done);
    // state 为 overdue 时解析为已到期。/ An "overdue" state parses as overdue.
    assert(payload.tasks.items[4].state == CLOCK_TASK_STATE_OVERDUE);
    assert(strcmp(payload.tasks.items[5].text, "读书") == 0);
    assert(strcmp(payload.tasks.items[5].due, "21:00") == 0);
    assert(payload.tasks.items[5].done);
    // state 为 null 时解析为普通状态。/ A null state parses as ordinary.
    assert(payload.tasks.items[5].state == CLOCK_TASK_STATE_NORMAL);
    assert(payload.tasks.items[6].text[0] == '\0');
}

/* ---- 用例 2：最小合法快照 / Case 2: minimal valid snapshot ---- */

static void test_minimal_snapshot(void)
{
    static const char json[] = "{\"v\":1,\"tasks\":{\"total\":0,\"items\":[]}}";
    clock_payload_t payload;
    const clock_payload_err_t err = clock_payload_parse(json, sizeof(json) - 1u, &payload);
    assert(err == CLOCK_PAYLOAD_OK);

    assert(payload.version == 1u);
    assert(payload.utc == 0u);
    assert(payload.lunar[0] == '\0');
    assert(payload.festival[0] == '\0');
    assert(!payload.has_weather);
    assert(payload.weather.symbol[0] == '\0');
    assert(payload.weather.temp == 0);
    assert(payload.weather.low == 0);
    assert(payload.weather.high == 0);
    assert(payload.weather.summary[0] == '\0');
    assert(payload.weather.place[0] == '\0');
    assert(!payload.has_quote);
    assert(payload.quote.text[0] == '\0');
    assert(payload.quote.author[0] == '\0');
    assert(payload.tasks.total == 0u);
    assert(payload.tasks.count == 0u);
    assert(payload.tasks.items[0].text[0] == '\0');
}

// 显式 null 的天气/名言与缺省等价。/ An explicit null weather/quote matches the absent case.
static void test_null_blocks(void)
{
    static const char json[] =
        "{\"v\":1,\"weather\":null,\"quote\":null,\"tasks\":{\"total\":0,\"items\":[]}}";
    clock_payload_t payload;
    assert(clock_payload_parse(json, sizeof(json) - 1u, &payload) == CLOCK_PAYLOAD_OK);
    assert(!payload.has_weather);
    assert(payload.has_quote == false);
}

/* ---- 用例 3：错误分支 / Case 3: error branches ---- */

static void test_error_branches(void)
{
    clock_payload_t payload;

    // 版本不是 1。/ Version other than 1.
    static const char bad_version[] = "{\"v\":2,\"tasks\":{\"total\":0,\"items\":[]}}";
    assert(clock_payload_parse(bad_version, sizeof(bad_version) - 1u, &payload) == CLOCK_PAYLOAD_ERR_VERSION);

    static const char missing_version[] = "{\"tasks\":{\"total\":0,\"items\":[]}}";
    assert(clock_payload_parse(missing_version, sizeof(missing_version) - 1u, &payload) == CLOCK_PAYLOAD_ERR_VERSION);

    static const char fractional_version[] = "{\"v\":1.5,\"tasks\":{\"total\":0,\"items\":[]}}";
    assert(clock_payload_parse(fractional_version, sizeof(fractional_version) - 1u, &payload) ==
           CLOCK_PAYLOAD_ERR_VERSION);

    // 坏 JSON、空输入、顶层非 object。/ Broken JSON, empty input, non-object root.
    static const char broken[] = "{\"v\":1,";
    assert(clock_payload_parse(broken, sizeof(broken) - 1u, &payload) == CLOCK_PAYLOAD_ERR_JSON);
    assert(clock_payload_parse(broken, 0u, &payload) == CLOCK_PAYLOAD_ERR_JSON);
    assert(clock_payload_parse(NULL, 0u, &payload) == CLOCK_PAYLOAD_ERR_JSON);
    static const char array_root[] = "[1,2]";
    assert(clock_payload_parse(array_root, sizeof(array_root) - 1u, &payload) == CLOCK_PAYLOAD_ERR_JSON);

    // 顶层对象后的尾随字节非法；空白或 NUL 填充不算尾随内容。
    // Trailing bytes after the root object are invalid; whitespace or NUL padding is not content.
    static const char trailing[] = "{\"v\":1,\"tasks\":{\"total\":0,\"items\":[]}}garbage";
    assert(clock_payload_parse(trailing, sizeof(trailing) - 1u, &payload) == CLOCK_PAYLOAD_ERR_JSON);
    static const char padded[] = "{\"v\":1,\"tasks\":{\"total\":0,\"items\":[]}}\n";
    assert(clock_payload_parse(padded, sizeof(padded) - 1u, &payload) == CLOCK_PAYLOAD_OK);
    assert(clock_payload_parse(padded, sizeof(padded), &payload) == CLOCK_PAYLOAD_OK);

    // 天气缺字段、类型不符、温度越界。/ Weather with a missing field, a wrong type and an out-of-range temperature.
    static const char weather_missing_high[] =
        "{\"v\":1,\"weather\":{\"symbol\":\"sun\",\"temp\":1,\"low\":0,\"summary\":\"晴\",\"place\":\"杭州\"},"
        "\"tasks\":{\"total\":0,\"items\":[]}}";
    assert(clock_payload_parse(weather_missing_high, sizeof(weather_missing_high) - 1u, &payload) ==
           CLOCK_PAYLOAD_ERR_FIELD);

    static const char weather_bad_type[] =
        "{\"v\":1,\"weather\":{\"symbol\":\"sun\",\"temp\":\"1\",\"low\":0,\"high\":2,"
        "\"summary\":\"晴\",\"place\":\"杭州\"},\"tasks\":{\"total\":0,\"items\":[]}}";
    assert(clock_payload_parse(weather_bad_type, sizeof(weather_bad_type) - 1u, &payload) ==
           CLOCK_PAYLOAD_ERR_FIELD);

    static const char weather_out_of_range[] =
        "{\"v\":1,\"weather\":{\"symbol\":\"sun\",\"temp\":100,\"low\":0,\"high\":2,"
        "\"summary\":\"晴\",\"place\":\"杭州\"},\"tasks\":{\"total\":0,\"items\":[]}}";
    assert(clock_payload_parse(weather_out_of_range, sizeof(weather_out_of_range) - 1u, &payload) ==
           CLOCK_PAYLOAD_ERR_FIELD);

    // 名言正文为空、缺正文。/ Empty quote text, missing quote text.
    static const char empty_quote[] = "{\"v\":1,\"quote\":{\"text\":\"\"},\"tasks\":{\"total\":0,\"items\":[]}}";
    assert(clock_payload_parse(empty_quote, sizeof(empty_quote) - 1u, &payload) == CLOCK_PAYLOAD_ERR_FIELD);

    static const char quote_without_text[] =
        "{\"v\":1,\"quote\":{\"author\":\"王维\"},\"tasks\":{\"total\":0,\"items\":[]}}";
    assert(clock_payload_parse(quote_without_text, sizeof(quote_without_text) - 1u, &payload) ==
           CLOCK_PAYLOAD_ERR_FIELD);

    // 任务块缺失、items 不是数组、total 小于条数。/ Missing tasks, items not an array, total below the item count.
    static const char without_tasks[] = "{\"v\":1}";
    assert(clock_payload_parse(without_tasks, sizeof(without_tasks) - 1u, &payload) == CLOCK_PAYLOAD_ERR_FIELD);

    static const char items_not_array[] = "{\"v\":1,\"tasks\":{\"total\":1,\"items\":{}}}";
    assert(clock_payload_parse(items_not_array, sizeof(items_not_array) - 1u, &payload) == CLOCK_PAYLOAD_ERR_FIELD);

    static const char empty_task_text[] =
        "{\"v\":1,\"tasks\":{\"total\":1,\"items\":[{\"text\":\"\"}]}}";
    assert(clock_payload_parse(empty_task_text, sizeof(empty_task_text) - 1u, &payload) ==
           CLOCK_PAYLOAD_ERR_FIELD);

    static const char task_bad_done[] = "{\"v\":1,\"tasks\":{\"total\":1,\"items\":[{\"text\":\"a\",\"done\":1}]}}";
    assert(clock_payload_parse(task_bad_done, sizeof(task_bad_done) - 1u, &payload) == CLOCK_PAYLOAD_ERR_FIELD);

    // 任务提醒状态未知字符串、错误类型与空串都拒绝。
    // Unknown strings, wrong types and the empty string are all rejected for the task reminder state.
    static const char task_bad_state_word[] =
        "{\"v\":1,\"tasks\":{\"total\":1,\"items\":[{\"text\":\"a\",\"state\":\"normal\"}]}}";
    assert(clock_payload_parse(task_bad_state_word, sizeof(task_bad_state_word) - 1u, &payload) ==
           CLOCK_PAYLOAD_ERR_FIELD);
    static const char task_bad_state_type[] =
        "{\"v\":1,\"tasks\":{\"total\":1,\"items\":[{\"text\":\"a\",\"state\":1}]}}";
    assert(clock_payload_parse(task_bad_state_type, sizeof(task_bad_state_type) - 1u, &payload) ==
           CLOCK_PAYLOAD_ERR_FIELD);
    static const char task_bad_state_empty[] =
        "{\"v\":1,\"tasks\":{\"total\":1,\"items\":[{\"text\":\"a\",\"state\":\"\"}]}}";
    assert(clock_payload_parse(task_bad_state_empty, sizeof(task_bad_state_empty) - 1u, &payload) ==
           CLOCK_PAYLOAD_ERR_FIELD);

    // total 小于条数。/ total below the item count.
    static char json[512];
    build_tasks_json(json, sizeof(json), 2u, 3u);
    assert(clock_payload_parse(json, strlen(json), &payload) == CLOCK_PAYLOAD_ERR_FIELD);

    // 任务超过 12 条；12 条本身合法。/ More than 12 items; 12 items stay valid.
    build_tasks_json(json, sizeof(json), 12u, 13u);
    assert(clock_payload_parse(json, strlen(json), &payload) == CLOCK_PAYLOAD_ERR_TOO_LONG);
    build_tasks_json(json, sizeof(json), 12u, 12u);
    assert(clock_payload_parse(json, strlen(json), &payload) == CLOCK_PAYLOAD_OK);
    assert(payload.tasks.count == CLOCK_PAYLOAD_MAX_TASKS);
    assert(payload.tasks.total == 12u);

    // 顶层字符串超长：农历 63 字符合法，64 字符拒绝。
    // Over-long top-level string: 63 lunar chars pass, 64 are rejected.
    build_lunar_json(json, sizeof(json), CLOCK_PAYLOAD_MAX_LUNAR - 1u);
    assert(clock_payload_parse(json, strlen(json), &payload) == CLOCK_PAYLOAD_OK);
    assert(strlen(payload.lunar) == CLOCK_PAYLOAD_MAX_LUNAR - 1u);
    build_lunar_json(json, sizeof(json), CLOCK_PAYLOAD_MAX_LUNAR);
    assert(clock_payload_parse(json, strlen(json), &payload) == CLOCK_PAYLOAD_ERR_TOO_LONG);

    // utc 为负数。/ Negative utc.
    static const char negative_utc[] = "{\"v\":1,\"utc\":-1,\"tasks\":{\"total\":0,\"items\":[]}}";
    assert(clock_payload_parse(negative_utc, sizeof(negative_utc) - 1u, &payload) == CLOCK_PAYLOAD_ERR_FIELD);
}

/* ---- 用例 4：条数一致 / Case 4: item count matches ---- */

static void test_item_count(void)
{
    static char json[1024];
    for (unsigned items = 0; items <= CLOCK_PAYLOAD_MAX_TASKS; ++items) {
        build_tasks_json(json, sizeof(json), items, items);
        clock_payload_t payload;
        assert(clock_payload_parse(json, strlen(json), &payload) == CLOCK_PAYLOAD_OK);
        assert(payload.tasks.count == items);
        assert(payload.tasks.total == items);
    }
}

int main(void)
{
    test_full_snapshot();
    test_minimal_snapshot();
    test_null_blocks();
    test_error_branches();
    test_item_count();
    printf("clock_payload host tests: all cases passed\n");
    return 0;
}
