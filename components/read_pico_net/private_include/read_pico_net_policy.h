/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：凭据校验、扫描排序与有界连接策略；不含平台资源，可在宿主测试里直接编译。
 *
 * English: Credential validation, scan ranking and bounded connection policy without
 * platform resources, so host tests compile it directly.
 *
 * 冻结：密码不进入公开状态；每轮连接最多五次、25 秒，断线后 2 秒再试。
 * Frozen: Passwords never enter public status; five attempts within 25 seconds, retrying 2 seconds after a drop.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>
#include <string.h>

#include "../include/read_pico_net_scan.h"

/// 凭据 blob 布局，与旧 rp_wifi 存储逐字节兼容。/ Credential blob layout, byte-compatible with the old rp_wifi store.
typedef struct {
    uint8_t version;   ///< 格式版本 / Format version
    char ssid[33];     ///< 网络名，最多 32 字节 / Network name, at most 32 bytes
    char password[65]; ///< 私有凭据，用毕擦除 / Private secret, erased after use
} read_pico_net_credentials_t;

static inline void read_pico_net_clear_secret(void* ptr, size_t n) {
    volatile unsigned char* p = ptr;
    while (n--) *p++ = 0;
}

static inline bool read_pico_net_credentials_valid(const read_pico_net_credentials_t* c) {
    if (c->version != 1 || !memchr(c->ssid, 0, sizeof(c->ssid)) ||
        !memchr(c->password, 0, sizeof(c->password))) return false;
    size_t ssid_len = strlen(c->ssid), pass_len = strlen(c->password);
    if (!ssid_len || ssid_len > 32 || (pass_len && (pass_len < 8 || pass_len > 64))) return false;
    for (size_t i = 0; i < ssid_len; ++i)
        if ((unsigned char)c->ssid[i] < 32 || (unsigned char)c->ssid[i] == 127) return false;
    for (size_t i = 0; i < pass_len; ++i) {
        unsigned char p = (unsigned char)c->password[i];
        if (p < 32 || p > 126) return false;
        if (pass_len == 64 && !((p >= '0' && p <= '9') || (p >= 'a' && p <= 'f') || (p >= 'A' && p <= 'F'))) return false;
    }
    return true;
}

static inline bool read_pico_net_credentials_from_text(
    const char* ssid, const char* password, read_pico_net_credentials_t* out) {
    memset(out, 0, sizeof(*out));
    if (!ssid || !password || strnlen(ssid, 33) > 32 || strnlen(password, 65) > 64) return false;
    out->version = 1;
    strcpy(out->ssid, ssid);
    strcpy(out->password, password);
    if (read_pico_net_credentials_valid(out)) return true;
    read_pico_net_clear_secret(out, sizeof(*out));
    return false;
}

/// 去重并按信号强度降序保留结果 / Deduplicate and keep results in descending RSSI order.
static inline void read_pico_net_scan_offer(
    read_pico_net_network_t out[READ_PICO_NET_SCAN_MAX], size_t* count,
    const read_pico_net_network_t* candidate) {
    if (!candidate->ssid[0]) return;
    size_t index = 0;
    while (index < *count && strcmp(out[index].ssid, candidate->ssid)) ++index;
    if (index < *count) {
        if (candidate->rssi <= out[index].rssi) return;
    } else if (*count < READ_PICO_NET_SCAN_MAX) {
        ++*count;
    } else {
        index = *count - 1;
        if (candidate->rssi <= out[index].rssi) return;
    }
    out[index] = *candidate;
    while (index && out[index].rssi > out[index - 1].rssi) {
        read_pico_net_network_t swap = out[index - 1];
        out[index - 1] = out[index];
        out[index] = swap;
        --index;
    }
}

/// 调用方在同一锁下检查并改变准入状态。/ Caller checks and changes admission under the same lock.
static inline bool read_pico_net_admission_begin(bool stopping, bool* busy) {
    if (stopping || *busy) return false;
    *busy = true;
    return true;
}

static inline bool read_pico_net_admission_stop(bool* stopping, bool busy) {
    if (busy) return false;
    *stopping = true;
    return true;
}

typedef struct {
    bool online, pending, failed; ///< 在线、待连接与终止状态 / Online, pending and terminal states
    unsigned attempts;            ///< 本轮尝试次数 / Attempts in this round
    int64_t deadline_ms, next_ms; ///< 总截止与下次尝试时刻 / Overall deadline and next attempt time
} read_pico_net_connection_t;

static inline void read_pico_net_connection_begin(read_pico_net_connection_t* c, int64_t now) {
    *c = (read_pico_net_connection_t){.pending = true, .deadline_ms = now + 25000, .next_ms = now};
}

// 调用方已直接发起首次连接：记为该轮第一次尝试，轮询不再重复连接。
// The caller already launched the first connect: count it as this round's first attempt so polling does not reconnect.
static inline bool read_pico_net_connection_started(read_pico_net_connection_t* c) {
    if (c->online || c->failed || !c->pending || c->attempts) return false;
    c->pending = false;
    c->attempts = 1;
    return true;
}

static inline void read_pico_net_connection_lost(read_pico_net_connection_t* c, int64_t now) {
    if (c->failed) return;
    if (c->online) read_pico_net_connection_begin(c, now);
    c->online = false;
    c->pending = true;
    c->next_ms = now + 2000;
}

/// 0 等待、1 连接、-1 终止本轮。/ 0 waits, 1 connects, -1 terminates this round.
static inline int read_pico_net_connection_poll(read_pico_net_connection_t* c, int64_t now) {
    if (c->online || c->failed) return 0;
    if (now >= c->deadline_ms || (c->pending && c->attempts >= 5)) {
        c->failed = true;
        c->pending = false;
        return -1;
    }
    if (!c->pending || now < c->next_ms) return 0;
    c->pending = false;
    ++c->attempts;
    return 1;
}
