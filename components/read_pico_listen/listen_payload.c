/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：听书章节正文校验与解析。所有多字节整数按小端读取；任何长度、偏移
 * 或 UTF-8 边界错误都拒绝，绝不让调用方拿到半合法数据。
 *
 * English: Listen chapter body validation and parsing. Multi-byte integers are
 * little-endian; any length, offset or UTF-8 boundary error is rejected so the
 * caller never receives half-valid data.
 *
 * 冻结：不分配内存、不依赖 ESP-IDF；句首偏移只写进调用方提供的数组。
 * Frozen: No allocation and no ESP-IDF; sentence offsets only go into the caller's array.
 */
#include "listen_payload.h"

#include <math.h>
#include <stdio.h>
#include <string.h>

// 固定头内各字段的小端偏移。/ Little-endian field offsets inside the fixed header.
enum {
    OFF_MAGIC = 0,
    OFF_VERSION = 4,
    OFF_FLAGS = 6,
    OFF_CHAPTER_INDEX = 8,
    OFF_CHAPTER_TOTAL = 10,
    OFF_SENTENCE_COUNT = 12,
    OFF_CHAPTER_ID_LEN = 14,
    OFF_TITLE_LEN = 16,
    OFF_BOOK_TITLE_LEN = 18,
    OFF_TEXT_LEN = 20,
};

static uint16_t read_u16(const uint8_t* p) {
    return (uint16_t)((uint16_t)p[0] | ((uint16_t)p[1] << 8));
}

static uint32_t read_u32(const uint8_t* p) {
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

// 拒绝截断、过长编码、代理项和嵌入零字节；返回 0 表示非法。
// Reject truncation, overlong encodings, surrogates and embedded NUL; 0 means invalid.
static size_t codepoint_size(const char* text, size_t remaining) {
    if (!remaining) return 0;
    const unsigned char* p = (const unsigned char*)text;
    if (p[0] > 0 && p[0] < 0x80) return 1;
    size_t n = p[0] >= 0xc2 && p[0] <= 0xdf ? 2 :
               p[0] >= 0xe0 && p[0] <= 0xef ? 3 :
               p[0] >= 0xf0 && p[0] <= 0xf4 ? 4 : 0;
    if (!n || n > remaining) return 0;
    for (size_t i = 1; i < n; i++) {
        if ((p[i] & 0xc0) != 0x80) return 0;
    }
    if ((p[0] == 0xe0 && p[1] < 0xa0) || (p[0] == 0xed && p[1] >= 0xa0) ||
        (p[0] == 0xf0 && p[1] < 0x90) || (p[0] == 0xf4 && p[1] >= 0x90)) return 0;
    return n;
}

static bool valid_chapter_id(const char* id, size_t len) {
    if (len < 1 || len > LISTEN_MAX_CHAPTER_ID) return false;
    for (size_t i = 0; i < len; i++) {
        char c = id[i];
        if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
            (c >= '0' && c <= '9') || c == '_' || c == '-') continue;
        return false;
    }
    return true;
}

listen_payload_result_t listen_payload_parse(
    const uint8_t* data,
    size_t len,
    listen_payload_view_t* out,
    uint32_t* starts,
    size_t starts_capacity
) {
    if (!out) return LISTEN_PAYLOAD_INVALID;
    memset(out, 0, sizeof(*out));
    if (!data) return LISTEN_PAYLOAD_INVALID;
    if (len > LISTEN_MAX_BODY_BYTES) return LISTEN_PAYLOAD_TOO_LARGE;
    if (len < LISTEN_WIRE_HEADER_BYTES) return LISTEN_PAYLOAD_TRUNCATED;

    if (read_u32(data + OFF_MAGIC) != LISTEN_WIRE_MAGIC) return LISTEN_PAYLOAD_INVALID;
    uint16_t version = read_u16(data + OFF_VERSION);
    uint16_t flags = read_u16(data + OFF_FLAGS);
    if (version != LISTEN_WIRE_VERSION || flags != 0) return LISTEN_PAYLOAD_INVALID;

    unsigned chapter_index = read_u16(data + OFF_CHAPTER_INDEX);
    unsigned chapter_total = read_u16(data + OFF_CHAPTER_TOTAL);
    unsigned sentence_count = read_u16(data + OFF_SENTENCE_COUNT);
    unsigned id_len = read_u16(data + OFF_CHAPTER_ID_LEN);
    unsigned title_len = read_u16(data + OFF_TITLE_LEN);
    unsigned book_len = read_u16(data + OFF_BOOK_TITLE_LEN);
    uint32_t text_len = read_u32(data + OFF_TEXT_LEN);

    if (chapter_index < 1 || chapter_index > LISTEN_MAX_CHAPTER_INDEX ||
        chapter_total < 1 || chapter_total > LISTEN_MAX_CHAPTER_INDEX) return LISTEN_PAYLOAD_INVALID;
    if (sentence_count < 1 || sentence_count > LISTEN_MAX_SENTENCES) return LISTEN_PAYLOAD_INVALID;
    if (id_len < 1 || id_len > LISTEN_MAX_CHAPTER_ID) return LISTEN_PAYLOAD_INVALID;
    if (title_len > LISTEN_MAX_TITLE || book_len > LISTEN_MAX_BOOK_TITLE) return LISTEN_PAYLOAD_INVALID;
    if (text_len < 1 || text_len > LISTEN_MAX_TEXT_BYTES) return LISTEN_PAYLOAD_INVALID;

    // 长度算术：先算出声明总长，再与真实长度比较。
    // Length arithmetic: compute the declared total first, then compare with the real length.
    size_t strings = (size_t)id_len + title_len + book_len;
    if (strings > len - LISTEN_WIRE_HEADER_BYTES) return LISTEN_PAYLOAD_TRUNCATED;
    size_t after_strings = LISTEN_WIRE_HEADER_BYTES + strings;
    size_t starts_bytes = (size_t)sentence_count * sizeof(uint32_t);
    if (starts_bytes / sizeof(uint32_t) != sentence_count) return LISTEN_PAYLOAD_INVALID;
    if (starts_bytes > len - after_strings) return LISTEN_PAYLOAD_TRUNCATED;
    size_t after_starts = after_strings + starts_bytes;
    if ((size_t)text_len > len - after_starts) return LISTEN_PAYLOAD_TRUNCATED;
    if (after_starts + (size_t)text_len != len) return LISTEN_PAYLOAD_INVALID;

    const char* id = (const char*)(data + LISTEN_WIRE_HEADER_BYTES);
    const char* title = id + id_len;
    const char* book_title = title + title_len;
    const uint8_t* starts_raw = data + after_strings;
    const char* text = (const char*)(data + after_starts);

    if (!valid_chapter_id(id, id_len)) return LISTEN_PAYLOAD_INVALID;
    if (memchr(title, 0, title_len) || memchr(book_title, 0, book_len)) return LISTEN_PAYLOAD_INVALID;

    if (!starts || starts_capacity < sentence_count) return LISTEN_PAYLOAD_INVALID;
    for (unsigned i = 0; i < sentence_count; i++) {
        uint32_t off = read_u32(starts_raw + (size_t)i * sizeof(uint32_t));
        if (off >= text_len) return LISTEN_PAYLOAD_INVALID;
        if (i == 0 && off != 0) return LISTEN_PAYLOAD_INVALID;
        if (i > 0 && off <= starts[i - 1]) return LISTEN_PAYLOAD_INVALID;
        starts[i] = off;
    }

    // 正文必须是合法 UTF-8 且每个句首落在码点起始字节。
    // The text must be valid UTF-8 and each sentence start must land on a codepoint boundary.
    size_t si = 0;
    size_t pos = 0;
    while (pos < text_len) {
        while (si < sentence_count && starts[si] == pos) si++;
        if (si < sentence_count && starts[si] < pos) return LISTEN_PAYLOAD_INVALID;
        size_t n = codepoint_size(text + pos, (size_t)text_len - pos);
        if (!n) return LISTEN_PAYLOAD_INVALID;
        pos += n;
    }
    if (si != sentence_count) return LISTEN_PAYLOAD_INVALID;

    out->version = version;
    out->flags = flags;
    out->chapter_index = (uint16_t)chapter_index;
    out->chapter_total = (uint16_t)chapter_total;
    out->sentence_count = (uint16_t)sentence_count;
    out->chapter_id_len = (uint16_t)id_len;
    out->title_len = (uint16_t)title_len;
    out->book_title_len = (uint16_t)book_len;
    out->text_len = text_len;
    out->chapter_id = id;
    out->title = title;
    out->book_title = book_title;
    out->text = text;
    return LISTEN_PAYLOAD_OK;
}

// 倍速统一按百分之一的整数寄存，避免浮点在帧间抖动。
// Rates are kept as integer hundredths so floating point cannot flicker between frames.
bool listen_payload_rate_x100(double rate, uint16_t* out) {
    if (!out || !isfinite(rate)) return false;
    double scaled = rate * 100.0;
    if (scaled < (double)LISTEN_RATE_X100_MIN - 0.5 ||
        scaled > (double)LISTEN_RATE_X100_MAX + 0.5) return false;
    unsigned value = (unsigned)(scaled + 0.5);
    if (value < LISTEN_RATE_X100_MIN) value = LISTEN_RATE_X100_MIN;
    if (value > LISTEN_RATE_X100_MAX) value = LISTEN_RATE_X100_MAX;
    *out = (uint16_t)value;
    return true;
}

bool listen_payload_rate_text(uint16_t rate_x100, char* out, size_t cap) {
    if (!out || !cap) return false;
    if (rate_x100 < LISTEN_RATE_X100_MIN || rate_x100 > LISTEN_RATE_X100_MAX) return false;
    unsigned whole = rate_x100 / 100;
    unsigned tens = (rate_x100 % 100) / 10;
    unsigned ones = rate_x100 % 10;
    int n = ones ? snprintf(out, cap, "%u.%u%u", whole, tens, ones)
                 : snprintf(out, cap, "%u.%u", whole, tens);
    return n > 0 && (size_t)n < cap;
}

bool json_control_rate(const char* chapter_id, uint16_t rate_x100, char* out, size_t cap) {
    char rate[8];
    if (!out || !cap || !listen_payload_rate_text(rate_x100, rate, sizeof(rate))) return false;
    int n = snprintf(out, cap,
                     "{\"t\":\"control\",\"chapter_id\":\"%s\",\"action\":\"set_rate\",\"rate\":%s}",
                     chapter_id ? chapter_id : "", rate);
    return n > 0 && (size_t)n < cap;
}
