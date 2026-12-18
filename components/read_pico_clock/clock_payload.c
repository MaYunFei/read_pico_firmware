/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：时钟快照 JSON 的解析实现。只做解析与限长，不联网、不绘制、不写存储；
 * 所有字段写进调用方给的定长结构体，解析完立刻释放 cJSON 树。
 *
 * English: Parse implementation for the clock snapshot JSON. Parsing and length
 * limits only: no network, drawing or storage. Every field lands in the caller's
 * fixed-size struct and the cJSON tree is freed before returning.
 *
 * 冻结：不解释 HTML 或转义，字符串按 UTF-8 字节原样复制；不接受未在 ADR 0013
 * 列出的顶层字段语义。
 * Frozen: No HTML or escape interpretation; strings are copied as raw UTF-8 bytes, and
 * no top-level field outside ADR 0013 carries meaning here.
 */
#include "clock_payload.h"

#include <string.h>

#include "cJSON.h"

/* ---- 字段读取 / Field readers ---- */

// 读一个范围内的整数字段；类型不符、NaN、无穷、非整数或越界返回 false。
// Read an integer field within a range; false for wrong type, NaN, infinity, fractions or out-of-range values.
static bool read_int(const cJSON* item, int min, int max, int* out)
{
    if (!cJSON_IsNumber(item)) {
        return false;
    }
    const double raw = item->valuedouble;
    // 范围比较同时排除 NaN 与无穷。/ The range test also rejects NaN and infinity.
    if (!(raw >= (double)min) || !(raw <= (double)max)) {
        return false;
    }
    const int trimmed = (int)raw;
    if (raw != (double)trimmed) {
        return false;
    }
    *out = trimmed;
    return true;
}

// 读一个非负整数字段；NaN、无穷、非整数或越界返回 false。
// Read a non-negative integer field; false for NaN, infinity, fractions or out-of-range values.
static bool read_uint(const cJSON* item, unsigned max, unsigned* out)
{
    if (!cJSON_IsNumber(item)) {
        return false;
    }
    const double raw = item->valuedouble;
    if (!(raw >= 0.0) || !(raw <= (double)max)) {
        return false;
    }
    const unsigned trimmed = (unsigned)raw;
    if (raw != (double)trimmed) {
        return false;
    }
    *out = trimmed;
    return true;
}

// 把 JSON 字符串复制进定长缓冲；类型不符、空串被禁或放不下（含结尾 NUL）都拒绝。
// Copy a JSON string into a fixed buffer; reject on wrong type, a forbidden empty value or no room for the NUL.
static clock_payload_err_t copy_string(const cJSON* item, char* dst, size_t cap, bool allow_empty)
{
    if (!cJSON_IsString(item) || item->valuestring == NULL) {
        return CLOCK_PAYLOAD_ERR_FIELD;
    }
    const char* src = item->valuestring;
    const size_t need = strlen(src) + 1u;
    if (need > cap) {
        return CLOCK_PAYLOAD_ERR_TOO_LONG;
    }
    if (!allow_empty && src[0] == '\0') {
        return CLOCK_PAYLOAD_ERR_FIELD;
    }
    memcpy(dst, src, need);
    return CLOCK_PAYLOAD_OK;
}

// 可选字符串：缺失或 null 视为空串。/ Optional string: missing or null yields an empty string.
static clock_payload_err_t copy_optional_string(const cJSON* item, char* dst, size_t cap)
{
    dst[0] = '\0';
    if (item == NULL || cJSON_IsNull(item)) {
        return CLOCK_PAYLOAD_OK;
    }
    return copy_string(item, dst, cap, true);
}

// 必填字符串：缺失或类型不符一律 ERR_FIELD。/ Required string: missing or mistyped is always ERR_FIELD.
static clock_payload_err_t copy_required_string(const cJSON* item, char* dst, size_t cap, bool allow_empty)
{
    if (item == NULL) {
        return CLOCK_PAYLOAD_ERR_FIELD;
    }
    return copy_string(item, dst, cap, allow_empty);
}

/* ---- 分块解析 / Block parsers ---- */

// 解析可选天气块：缺省或 null 表示没有天气，出现即必须字段齐全。
// Parse the optional weather block: absent or null means no weather, present means every field required.
static clock_payload_err_t parse_weather(const cJSON* root, clock_payload_t* out)
{
    const cJSON* weather = cJSON_GetObjectItemCaseSensitive(root, "weather");
    if (weather == NULL || cJSON_IsNull(weather)) {
        return CLOCK_PAYLOAD_OK;
    }
    if (!cJSON_IsObject(weather)) {
        return CLOCK_PAYLOAD_ERR_FIELD;
    }

    clock_payload_weather_t parsed;
    memset(&parsed, 0, sizeof(parsed));
    clock_payload_err_t err = copy_required_string(
        cJSON_GetObjectItemCaseSensitive(weather, "symbol"), parsed.symbol, sizeof(parsed.symbol), true);
    if (err != CLOCK_PAYLOAD_OK) {
        return err;
    }
    err = copy_required_string(
        cJSON_GetObjectItemCaseSensitive(weather, "summary"), parsed.summary, sizeof(parsed.summary), true);
    if (err != CLOCK_PAYLOAD_OK) {
        return err;
    }
    err = copy_required_string(
        cJSON_GetObjectItemCaseSensitive(weather, "place"), parsed.place, sizeof(parsed.place), true);
    if (err != CLOCK_PAYLOAD_OK) {
        return err;
    }
    if (!read_int(cJSON_GetObjectItemCaseSensitive(weather, "temp"), -99, 99, &parsed.temp) ||
        !read_int(cJSON_GetObjectItemCaseSensitive(weather, "low"), -99, 99, &parsed.low) ||
        !read_int(cJSON_GetObjectItemCaseSensitive(weather, "high"), -99, 99, &parsed.high)) {
        return CLOCK_PAYLOAD_ERR_FIELD;
    }

    out->weather = parsed;
    out->has_weather = true;
    return CLOCK_PAYLOAD_OK;
}

// 解析可选名言块：缺省或 null 表示没有名言，出现时正文必填且非空。
// Parse the optional quote block: absent or null means no quote, present means a non-empty text is required.
static clock_payload_err_t parse_quote(const cJSON* root, clock_payload_t* out)
{
    const cJSON* quote = cJSON_GetObjectItemCaseSensitive(root, "quote");
    if (quote == NULL || cJSON_IsNull(quote)) {
        return CLOCK_PAYLOAD_OK;
    }
    if (!cJSON_IsObject(quote)) {
        return CLOCK_PAYLOAD_ERR_FIELD;
    }

    clock_payload_quote_t parsed;
    memset(&parsed, 0, sizeof(parsed));
    clock_payload_err_t err = copy_required_string(
        cJSON_GetObjectItemCaseSensitive(quote, "text"), parsed.text, sizeof(parsed.text), false);
    if (err != CLOCK_PAYLOAD_OK) {
        return err;
    }
    err = copy_optional_string(
        cJSON_GetObjectItemCaseSensitive(quote, "author"), parsed.author, sizeof(parsed.author));
    if (err != CLOCK_PAYLOAD_OK) {
        return err;
    }

    out->quote = parsed;
    out->has_quote = true;
    return CLOCK_PAYLOAD_OK;
}

// 解析可选任务提醒状态：缺失或 null 为普通，只接受 "soon" 与 "overdue"。
// Parse the optional task reminder state: missing or null is ordinary; only "soon" and "overdue" are accepted.
static clock_payload_err_t parse_task_state(const cJSON* item, clock_task_state_t* out)
{
    *out = CLOCK_TASK_STATE_NORMAL;
    if (item == NULL || cJSON_IsNull(item)) {
        return CLOCK_PAYLOAD_OK;
    }
    if (!cJSON_IsString(item) || item->valuestring == NULL) {
        return CLOCK_PAYLOAD_ERR_FIELD;
    }
    if (strcmp(item->valuestring, "soon") == 0) {
        *out = CLOCK_TASK_STATE_SOON;
        return CLOCK_PAYLOAD_OK;
    }
    if (strcmp(item->valuestring, "overdue") == 0) {
        *out = CLOCK_TASK_STATE_OVERDUE;
        return CLOCK_PAYLOAD_OK;
    }
    return CLOCK_PAYLOAD_ERR_FIELD;
}

// 解析必填任务块：total 与 items 都在，条数不超上限，total 不小于本次条数。
// Parse the required task block: total and items both present, items within the limit, total not below the item count.
static clock_payload_err_t parse_tasks(const cJSON* root, clock_payload_t* out)
{
    const cJSON* tasks = cJSON_GetObjectItemCaseSensitive(root, "tasks");
    if (tasks == NULL || !cJSON_IsObject(tasks)) {
        return CLOCK_PAYLOAD_ERR_FIELD;
    }

    unsigned total = 0u;
    if (!read_uint(cJSON_GetObjectItemCaseSensitive(tasks, "total"), UINT32_MAX, &total)) {
        return CLOCK_PAYLOAD_ERR_FIELD;
    }

    const cJSON* items = cJSON_GetObjectItemCaseSensitive(tasks, "items");
    if (!cJSON_IsArray(items)) {
        return CLOCK_PAYLOAD_ERR_FIELD;
    }
    const int count = cJSON_GetArraySize(items);
    if (count < 0) {
        return CLOCK_PAYLOAD_ERR_FIELD;
    }
    if ((unsigned)count > CLOCK_PAYLOAD_MAX_TASKS) {
        return CLOCK_PAYLOAD_ERR_TOO_LONG;
    }
    if (total < (unsigned)count) {
        return CLOCK_PAYLOAD_ERR_FIELD;
    }

    clock_payload_tasks_t parsed;
    memset(&parsed, 0, sizeof(parsed));
    parsed.total = total;
    parsed.count = (unsigned)count;

    for (int i = 0; i < count; ++i) {
        const cJSON* item = cJSON_GetArrayItem(items, i);
        if (item == NULL || !cJSON_IsObject(item)) {
            return CLOCK_PAYLOAD_ERR_FIELD;
        }
        clock_payload_task_t* dst = &parsed.items[i];
        clock_payload_err_t err = copy_required_string(
            cJSON_GetObjectItemCaseSensitive(item, "text"), dst->text, sizeof(dst->text), false);
        if (err != CLOCK_PAYLOAD_OK) {
            return err;
        }
        err = copy_optional_string(
            cJSON_GetObjectItemCaseSensitive(item, "due"), dst->due, sizeof(dst->due));
        if (err != CLOCK_PAYLOAD_OK) {
            return err;
        }
        const cJSON* done = cJSON_GetObjectItemCaseSensitive(item, "done");
        if (done != NULL && !cJSON_IsNull(done)) {
            if (!cJSON_IsBool(done)) {
                return CLOCK_PAYLOAD_ERR_FIELD;
            }
            dst->done = cJSON_IsTrue(done);
        }
        err = parse_task_state(cJSON_GetObjectItemCaseSensitive(item, "state"), &dst->state);
        if (err != CLOCK_PAYLOAD_OK) {
            return err;
        }
    }

    out->tasks = parsed;
    return CLOCK_PAYLOAD_OK;
}

/* ---- 入口 / Entry ---- */

clock_payload_err_t clock_payload_parse(const char* json, size_t len, clock_payload_t* out)
{
    if (out == NULL) {
        return CLOCK_PAYLOAD_ERR_FIELD;
    }
    memset(out, 0, sizeof(*out));
    if (json == NULL || len == 0u) {
        return CLOCK_PAYLOAD_ERR_JSON;
    }

    const char* end = NULL;
    cJSON* root = cJSON_ParseWithLengthOpts(json, len, &end, false);
    if (root == NULL) {
        return CLOCK_PAYLOAD_ERR_JSON;
    }
    if (!cJSON_IsObject(root)) {
        cJSON_Delete(root);
        return CLOCK_PAYLOAD_ERR_JSON;
    }
    // 顶层对象之后只允许空白或 NUL 填充，其余尾随字节视为非法 JSON。
    // Only whitespace or NUL padding may follow the root object; any other trailing byte is invalid JSON.
    const char* limit = json + len;
    for (const char* tail = end; tail != NULL && tail < limit; ++tail) {
        const char ch = *tail;
        if (ch != ' ' && ch != '\t' && ch != '\r' && ch != '\n' && ch != '\0') {
            cJSON_Delete(root);
            return CLOCK_PAYLOAD_ERR_JSON;
        }
    }

    clock_payload_err_t err = CLOCK_PAYLOAD_OK;
    int version = 0;
    unsigned utc = 0u;

    if (!read_int(cJSON_GetObjectItemCaseSensitive(root, "v"), 1, 1, &version)) {
        err = CLOCK_PAYLOAD_ERR_VERSION;
        goto done;
    }
    const cJSON* utc_item = cJSON_GetObjectItemCaseSensitive(root, "utc");
    if (utc_item != NULL && !cJSON_IsNull(utc_item) && !read_uint(utc_item, UINT32_MAX, &utc)) {
        err = CLOCK_PAYLOAD_ERR_FIELD;
        goto done;
    }

    out->version = (uint8_t)version;
    out->utc = utc;

    err = copy_optional_string(
        cJSON_GetObjectItemCaseSensitive(root, "lunar"), out->lunar, sizeof(out->lunar));
    if (err != CLOCK_PAYLOAD_OK) {
        goto done;
    }
    err = copy_optional_string(
        cJSON_GetObjectItemCaseSensitive(root, "festival"), out->festival, sizeof(out->festival));
    if (err != CLOCK_PAYLOAD_OK) {
        goto done;
    }
    err = copy_optional_string(
        cJSON_GetObjectItemCaseSensitive(root, "font"), out->font, sizeof(out->font));
    if (err != CLOCK_PAYLOAD_OK) {
        goto done;
    }
    err = parse_weather(root, out);
    if (err != CLOCK_PAYLOAD_OK) {
        goto done;
    }
    err = parse_quote(root, out);
    if (err != CLOCK_PAYLOAD_OK) {
        goto done;
    }
    err = parse_tasks(root, out);

done:
    cJSON_Delete(root);
    return err;
}
