/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：字体入库的纯规则——名字白名单、大小上限与剩余空间。只用 libc，
 * 宿主测试和固件共用同一份判断，避免两处各写一遍。
 *
 * English: Pure rules for font intake — name whitelist, size limit and free space.
 * libc only, so host tests and firmware share one judgement instead of two copies.
 *
 * 冻结：不引入 ESP-IDF 或文件系统调用；这里的判定值就是 HTTP 状态码，改它等于改协议。
 * Frozen: No ESP-IDF or file-system calls; these verdicts are HTTP statuses, so changing
 * them changes the protocol.
 */
#pragma once

#include <errno.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

/// 单次字体上传上限，与传书页的 `TRANSFER_FONT_MAX` 一致。/ Per-upload limit, same as `TRANSFER_FONT_MAX` on the transfer page.
#define READ_PICO_FONT_STORE_MAX_BYTES (32u * 1024u * 1024u)
/// 落盘前预留的余量：FAT 申请表也要占地方。/ Head room left free: the FAT tables need room too.
#define READ_PICO_FONT_STORE_MARGIN_BYTES (64u * 1024u)
/// 解码后文件名最大字节数（不含结尾 0）。/ Maximum decoded name length in bytes, terminator excluded.
#define READ_PICO_FONT_STORE_NAME_MAX 120

/// 判定结果；非零值同时是给客户端的状态码。/ Verdicts; a non-zero value is the status code handed to the client.
typedef enum {
    READ_PICO_FONT_STORE_ACCEPT = 0,      ///< 通过 / accepted
    READ_PICO_FONT_STORE_BAD_REQUEST = 400, ///< 名字或长度不合法 / bad name or length
    READ_PICO_FONT_STORE_TOO_LARGE = 413,   ///< 超过单次上限 / over the per-upload limit
    READ_PICO_FONT_STORE_NO_SPACE = 507,    ///< 卡上空间不足 / not enough room on the card
    READ_PICO_FONT_STORE_NOT_FOUND = 404,   ///< 要删的字体不存在 / the font to delete is not there
    READ_PICO_FONT_STORE_INTERNAL = 500,    ///< 文件系统拒绝 / the file system refused
} read_pico_font_store_verdict_t;

// 十六进制半字节；非十六进制返回 -1。/ One hex nibble; -1 for a non-hex character.
static inline int read_pico_font_store_hex(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

// 百分号解码；遇非法转义、控制字符或超长返回 false。
// Percent-decode; an illegal escape, a control byte or an over-long name returns false.
static inline bool read_pico_font_store_decode(const char* src, char* out, size_t cap) {
    if (src == NULL || out == NULL || cap == 0) return false;
    size_t n = 0;
    while (*src) {
        unsigned char c = (unsigned char)*src++;
        if (c == '%') {
            if (src[0] == '\0' || src[1] == '\0') return false;
            const int high = read_pico_font_store_hex(src[0]);
            const int low = read_pico_font_store_hex(src[1]);
            if (high < 0 || low < 0) return false;
            c = (unsigned char)((high << 4) | low);
            src += 2;
        }
        // 0 与控制字符在 FAT 和 URL 里都无法表达，直接拒绝。
        // Zero and control bytes are inexpressible in both FAT and a URL, so refuse them.
        if (c == 0 || c < 0x20 || c == 0x7f) return false;
        if (n + 1 >= cap) return false;
        out[n++] = (char)c;
    }
    out[n] = 0;
    return true;
}

// 大小写不敏感的扩展名比较，只认 .ttf / .otf。/ Case-insensitive suffix test for .ttf / .otf only.
static inline bool read_pico_font_store_suffix(const char* name, const char* suffix) {
    size_t length = strlen(name), tail = strlen(suffix);
    if (length < tail) return false;
    for (size_t i = 0; i < tail; ++i) {
        unsigned char a = (unsigned char)name[length - tail + i], b = (unsigned char)suffix[i];
        if (a >= 'A' && a <= 'Z') a += 'a' - 'A';
        if (a != b) return false;
    }
    return true;
}

// 文件名白名单：只有一层名字、无路径分隔符、无上跳、扩展名是 TTF 或 OTF。
// Name whitelist: one flat name, no separators, no parent hop, extension TTF or OTF.
static inline read_pico_font_store_verdict_t read_pico_font_store_check_name(const char* name) {
    if (name == NULL) return READ_PICO_FONT_STORE_BAD_REQUEST;
    const size_t length = strlen(name);
    // 最短有意义的名字是 "a.ttf"。/ The shortest meaningful name is "a.ttf".
    if (length < 5 || length > READ_PICO_FONT_STORE_NAME_MAX) return READ_PICO_FONT_STORE_BAD_REQUEST;
    // 前导点是隐藏文件，设备端扫描也会跳过。/ A leading dot marks a hidden file the device scan skips.
    if (name[0] == '.') return READ_PICO_FONT_STORE_BAD_REQUEST;
    for (size_t i = 0; i < length; ++i) {
        const unsigned char c = (unsigned char)name[i];
        // 控制字符与 FAT 的非法字符，连同路径分隔符一起拒绝。
        // Control bytes, FAT's illegal characters and path separators are all refused.
        if (c < 0x20 || c == 0x7f) return READ_PICO_FONT_STORE_BAD_REQUEST;
        if (strchr("/\\:*?\"<>|", (char)c) != NULL) return READ_PICO_FONT_STORE_BAD_REQUEST;
    }
    if (strstr(name, "..") != NULL) return READ_PICO_FONT_STORE_BAD_REQUEST;
    if (!read_pico_font_store_suffix(name, ".ttf") && !read_pico_font_store_suffix(name, ".otf"))
        return READ_PICO_FONT_STORE_BAD_REQUEST;
    return READ_PICO_FONT_STORE_ACCEPT;
}

// 正文长度：空正文是坏请求，超过上限是 413。/ Body length: empty is a bad request, over the cap is 413.
static inline read_pico_font_store_verdict_t read_pico_font_store_check_size(size_t total) {
    if (total == 0) return READ_PICO_FONT_STORE_BAD_REQUEST;
    if (total > READ_PICO_FONT_STORE_MAX_BYTES) return READ_PICO_FONT_STORE_TOO_LARGE;
    return READ_PICO_FONT_STORE_ACCEPT;
}

// 剩余空间要装得下正文再加余量，否则 507。/ Free space must hold the body plus the margin, else 507.
static inline read_pico_font_store_verdict_t read_pico_font_store_check_space(size_t total, uint64_t free_bytes) {
    const read_pico_font_store_verdict_t length = read_pico_font_store_check_size(total);
    if (length != READ_PICO_FONT_STORE_ACCEPT) return length;
    if (free_bytes < (uint64_t)total + READ_PICO_FONT_STORE_MARGIN_BYTES) return READ_PICO_FONT_STORE_NO_SPACE;
    return READ_PICO_FONT_STORE_ACCEPT;
}

/// 把 remove() 的返回值映射成判定：0 通过、ENOENT 找不到、其余一律内部错误。
/// Maps remove()'s return value to a verdict: 0 accepted, ENOENT not found, anything else internal.
static inline read_pico_font_store_verdict_t read_pico_font_store_remove_verdict(int remove_result) {
    if (remove_result == 0) return READ_PICO_FONT_STORE_ACCEPT;
    if (errno == ENOENT) return READ_PICO_FONT_STORE_NOT_FOUND;
    return READ_PICO_FONT_STORE_INTERNAL;
}
