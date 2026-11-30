/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：传书页专用的请求解析与正文接收；凭据、扫描排序与连接策略已移到
 * read_pico_net。保留这些薄封装只为传书组件和宿主回归不改变调用点。
 *
 * English: Transfer-specific request parsing and body reception. Credentials, scan
 * ranking and connection policy now live in read_pico_net; these thin aliases keep
 * the transfer component and host regressions on their existing call sites.
 *
 * 冻结：密码不进入公开状态；每轮连接最多五次、25 秒，断线后 2 秒再试。
 * Frozen: Passwords never enter public status; five attempts within 25 seconds, retrying 2 seconds after a drop.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>
#include <string.h>

#include "cJSON.h"
#include "../read_pico_net/private_include/read_pico_net_policy.h"
#include "include/read_pico_transfer_network.h"

typedef read_pico_net_credentials_t transfer_credentials_t;
typedef read_pico_net_connection_t transfer_connection_t;

static inline void clear_secret(void* ptr, size_t n) { read_pico_net_clear_secret(ptr, n); }
static inline bool credentials_valid(const transfer_credentials_t* c) {
    return read_pico_net_credentials_valid(c);
}
static inline bool credentials_from_text(const char* ssid, const char* password, transfer_credentials_t* out) {
    return read_pico_net_credentials_from_text(ssid, password, out);
}
static inline void scan_offer(read_pico_net_network_t out[READ_PICO_NET_SCAN_MAX], size_t* count,
                              const read_pico_net_network_t* candidate) {
    read_pico_net_scan_offer(out, count, candidate);
}
static inline bool admission_begin(bool stopping, bool* busy) {
    return read_pico_net_admission_begin(stopping, busy);
}
static inline bool admission_stop(bool* stopping, bool busy) {
    return read_pico_net_admission_stop(stopping, busy);
}
static inline void connection_begin(transfer_connection_t* c, int64_t now) {
    read_pico_net_connection_begin(c, now);
}
static inline bool connection_started(transfer_connection_t* c) {
    return read_pico_net_connection_started(c);
}
static inline void connection_lost(transfer_connection_t* c, int64_t now) {
    read_pico_net_connection_lost(c, now);
}
static inline int connection_poll(transfer_connection_t* c, int64_t now) {
    return read_pico_net_connection_poll(c, now);
}

// 正文须在15秒内收齐；每次阻塞接收前后检查停止。/ Accept bodies only within 15 seconds; check cancellation around each blocking receive.
static inline bool receive_credentials_body(char* body, size_t total,
        int (*receive)(void*, char*, size_t), bool (*stopped)(void*),
        int64_t (*now)(void*), void* ctx) {
    int64_t deadline = now(ctx) + 15000;
    size_t done = 0;
    while (done < total) {
        if (stopped(ctx) || now(ctx) >= deadline) return false;
        int got = receive(ctx, body + done, total - done);
        if (got <= 0 || (size_t)got > total - done || stopped(ctx) || now(ctx) >= deadline) return false;
        done += (size_t)got;
    }
    return true;
}

static inline bool parse_credentials(const char* body, size_t length, transfer_credentials_t* out) {
    memset(out, 0, sizeof(*out));
    if (!length || length > 256 || memchr(body, 0, length) || body[length] != 0) return false;
    // cJSON使用C字符串；拒绝嵌入零以免字符串静默截断。/ cJSON uses C strings; reject embedded zero escapes to prevent truncation.
    if (strstr(body, "\\u0000")) return false;
    // 配置只有平面字符串字段；在递归解析前限制容器深度，保护HTTP任务栈。
    // Configuration has flat string fields; bound container depth before recursive parsing to protect the HTTP stack.
    bool quoted = false, escaped = false;
    unsigned depth = 0;
    for (size_t i = 0; i < length; ++i) {
        char ch = body[i];
        if (quoted) {
            if (escaped) escaped = false;
            else if (ch == '\\') escaped = true;
            else if (ch == '"') quoted = false;
        } else if (ch == '"') quoted = true;
        else if (ch == '{' || ch == '[') { if (++depth > 1) return false; }
        else if (ch == '}' || ch == ']') { if (!depth) return false; --depth; }
    }
    cJSON* json = cJSON_ParseWithLengthOpts(body, length + 1, NULL, true);
    if (!json) return false;
    const cJSON* ssid = cJSON_GetObjectItemCaseSensitive(json, "ssid");
    const cJSON* password = cJSON_GetObjectItemCaseSensitive(json, "password");
    bool valid = cJSON_IsObject(json) && cJSON_GetArraySize(json) == 2 && cJSON_IsString(ssid) && cJSON_IsString(password);
    if (valid) valid = strlen(ssid->valuestring) <= 32 && strlen(password->valuestring) <= 64;
    if (valid) {
        out->version = 1;
        strcpy(out->ssid, ssid->valuestring);
        strcpy(out->password, password->valuestring);
        valid = credentials_valid(out);
    }
    // 解析树退出前擦除密码，包括验证失败的重复字段。/ Erase parsed passwords, including duplicate fields on invalid requests.
    for (cJSON* item = json->child; item; item = item->next)
        if (item->valuestring) clear_secret(item->valuestring, strlen(item->valuestring));
    cJSON_Delete(json);
    if (!valid) clear_secret(out, sizeof(*out));
    return valid;
}
