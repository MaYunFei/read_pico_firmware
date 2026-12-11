/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：持久帧帧头的纯编解码。只管字节布局与版本兼容，不碰闪存、不依赖 ESP-IDF，
 * 因此宿主测试可以直接编译它。v1 只有宽高、长度与 CRC；v2 追加设备端时钟几何
 * （矩形、三个字号与字体名），旧 v1 帧解码后 `clock_valid` 为 false，加载行为与过去一致。
 *
 * English: Pure encode/decode of the persisted frame header. It owns the byte layout and
 * version compatibility only: no flash access and no ESP-IDF dependency, so the host tests
 * compile it directly. v1 carries size, length and CRC; v2 appends the device-clock geometry
 * (rectangle, three sizes and the font name). A v1 frame decodes with `clock_valid` false, so
 * loading it behaves exactly as before.
 *
 * 冻结：帧头长度与字段偏移只在这里定义；改布局必须同时升版本号。
 * Frozen: Header lengths and field offsets live here only; a layout change must bump the version.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#ifdef __cplusplus
extern "C" {
#endif

/// 帧头魔数 / header magic.
#define CANVAS_PERSIST_MAGIC0 'R'
#define CANVAS_PERSIST_MAGIC1 'P'
#define CANVAS_PERSIST_MAGIC2 'C'
#define CANVAS_PERSIST_MAGIC3 'F'

/// 当前写入的版本；读取时也接受 `CANVAS_PERSIST_VERSION_MIN` 起的旧版本。
/// Version written today; reading also accepts older frames from `CANVAS_PERSIST_VERSION_MIN` on.
#define CANVAS_PERSIST_VERSION 2u
#define CANVAS_PERSIST_VERSION_MIN 1u
/// v1 与 v2 的帧头长度；帧数据紧随其后。/ v1 and v2 header lengths; the frame follows.
#define CANVAS_PERSIST_HEADER_V1_SIZE 24u
#define CANVAS_PERSIST_HEADER_SIZE 68u
/// 帧格式：物理 4bpp。/ Frame format: physical 4bpp.
#define CANVAS_PERSIST_FORMAT_4BPP 1u
/// v2 帧头里的时钟几何标志位。/ Clock-geometry flag in a v2 header.
#define CANVAS_PERSIST_CLOCK_FLAG 0x01u
/// 帧头里字体名的字节数（含结尾 0）。/ Font name bytes in the header, terminator included.
#define CANVAS_PERSIST_FONT_MAX 32u

/// 解出来的帧头；`clock_*` 只在 `clock_valid` 为真时有意义。
/// The decoded header; `clock_*` only means anything while `clock_valid` is set.
typedef struct {
    uint16_t version;      ///< 1 或 2 / 1 or 2
    int width;             ///< 逻辑宽 / logical width
    int height;            ///< 逻辑高 / logical height
    uint8_t format;        ///< 帧格式 / frame format
    uint32_t length;       ///< 帧字节数 / frame bytes
    uint32_t crc;          ///< 帧 CRC32 / frame CRC32
    bool clock_valid;      ///< 带时钟几何 / clock geometry present
    int clock_x;           ///< 时钟矩形左边界 / clock rect left edge
    int clock_y;           ///< 时钟矩形上边界 / clock rect top edge
    int clock_width;       ///< 时钟矩形宽 / clock rect width
    int clock_height;      ///< 时钟矩形高 / clock rect height
    int time_px;           ///< `HH:MM` 像素高 / `HH:MM` pixel height
    int date_px;           ///< 日期行像素高 / date line pixel height
    int date_gap;          ///< 日期行间距 / date line gap
    char font[CANVAS_PERSIST_FONT_MAX]; ///< 时钟字体名，空串为当前字体 / clock font name, empty for the current font
} canvas_persist_header_t;

static inline void canvas_persist_put_u16(uint8_t* out, uint16_t value) {
    out[0] = (uint8_t)(value & 0xFF);
    out[1] = (uint8_t)(value >> 8);
}

static inline uint16_t canvas_persist_get_u16(const uint8_t* in) {
    return (uint16_t)(in[0] | ((uint16_t)in[1] << 8));
}

static inline void canvas_persist_put_u32(uint8_t* out, uint32_t value) {
    out[0] = (uint8_t)(value & 0xFF);
    out[1] = (uint8_t)((value >> 8) & 0xFF);
    out[2] = (uint8_t)((value >> 16) & 0xFF);
    out[3] = (uint8_t)((value >> 24) & 0xFF);
}

static inline uint32_t canvas_persist_get_u32(const uint8_t* in) {
    return (uint32_t)in[0] | ((uint32_t)in[1] << 8) |
           ((uint32_t)in[2] << 16) | ((uint32_t)in[3] << 24);
}

/// 魔数是否为 `RPCF`。/ Whether the magic spells `RPCF`.
static inline bool canvas_persist_magic_ok(const uint8_t* in) {
    return in[0] == CANVAS_PERSIST_MAGIC0 && in[1] == CANVAS_PERSIST_MAGIC1 &&
           in[2] == CANVAS_PERSIST_MAGIC2 && in[3] == CANVAS_PERSIST_MAGIC3;
}

/// 某个版本对应的帧头长度；未知版本返回 0。/ Header length of a version; 0 for an unknown one.
static inline size_t canvas_persist_header_len(uint16_t version) {
    if (version == 1u) return CANVAS_PERSIST_HEADER_V1_SIZE;
    if (version == 2u) return CANVAS_PERSIST_HEADER_SIZE;
    return 0;
}

/// 编码成字节；`cap` 不足或版本不受支持时返回 0。v2 恒写满 `CANVAS_PERSIST_HEADER_SIZE`。
/// Encode to bytes; 0 when `cap` is too small or the version is unsupported. v2 always writes
/// the full `CANVAS_PERSIST_HEADER_SIZE`.
static inline size_t canvas_persist_header_pack(
    const canvas_persist_header_t* header, uint8_t* out, size_t cap
) {
    if (header == NULL || out == NULL) return 0;
    const size_t len = canvas_persist_header_len(header->version);
    if (len == 0 || cap < len) return 0;

    memset(out, 0, len);
    out[0] = CANVAS_PERSIST_MAGIC0;
    out[1] = CANVAS_PERSIST_MAGIC1;
    out[2] = CANVAS_PERSIST_MAGIC2;
    out[3] = CANVAS_PERSIST_MAGIC3;
    canvas_persist_put_u16(out + 4, header->version);
    canvas_persist_put_u16(out + 6, (uint16_t)header->width);
    canvas_persist_put_u16(out + 8, (uint16_t)header->height);
    out[10] = header->format;
    canvas_persist_put_u32(out + 12, header->length);
    canvas_persist_put_u32(out + 16, header->crc);
    if (header->version == 1u) return len;

    out[11] = header->clock_valid ? CANVAS_PERSIST_CLOCK_FLAG : 0u;
    canvas_persist_put_u16(out + 20, (uint16_t)header->clock_x);
    canvas_persist_put_u16(out + 22, (uint16_t)header->clock_y);
    canvas_persist_put_u16(out + 24, (uint16_t)header->clock_width);
    canvas_persist_put_u16(out + 26, (uint16_t)header->clock_height);
    canvas_persist_put_u16(out + 28, (uint16_t)header->time_px);
    canvas_persist_put_u16(out + 30, (uint16_t)header->date_px);
    canvas_persist_put_u16(out + 32, (uint16_t)header->date_gap);
    // 33..35 保留，恒为 0。/ 33..35 reserved, always zero.
    if (header->clock_valid) {
        const size_t max = CANVAS_PERSIST_FONT_MAX - 1;
        size_t i = 0;
        for (; i < max && header->font[i] != '\0'; ++i) out[36 + i] = (uint8_t)header->font[i];
        out[36 + i] = 0;
    }
    return len;
}

/// 解码：版本未知、太短或魔数不对返回 false。只做布局与版本层校验，尺寸自洽留给调用方。
/// Decode; false for an unknown version, a short buffer or bad magic. Only layout and version
/// are checked here — size consistency belongs to the caller.
static inline bool canvas_persist_header_unpack(
    const uint8_t* in, size_t len, canvas_persist_header_t* out
) {
    if (in == NULL || out == NULL || len < CANVAS_PERSIST_HEADER_V1_SIZE) return false;
    if (!canvas_persist_magic_ok(in)) return false;
    const uint16_t version = canvas_persist_get_u16(in + 4);
    const size_t header_len = canvas_persist_header_len(version);
    if (header_len == 0 || len < header_len) return false;

    memset(out, 0, sizeof(*out));
    out->version = version;
    out->width = (int)canvas_persist_get_u16(in + 6);
    out->height = (int)canvas_persist_get_u16(in + 8);
    out->format = in[10];
    out->length = canvas_persist_get_u32(in + 12);
    out->crc = canvas_persist_get_u32(in + 16);
    if (version == 1u) return true;

    out->clock_valid = (in[11] & CANVAS_PERSIST_CLOCK_FLAG) != 0;
    out->clock_x = (int)canvas_persist_get_u16(in + 20);
    out->clock_y = (int)canvas_persist_get_u16(in + 22);
    out->clock_width = (int)canvas_persist_get_u16(in + 24);
    out->clock_height = (int)canvas_persist_get_u16(in + 26);
    out->time_px = (int)canvas_persist_get_u16(in + 28);
    out->date_px = (int)canvas_persist_get_u16(in + 30);
    out->date_gap = (int)canvas_persist_get_u16(in + 32);
    // 字体名按 0 截断，长度由写侧保证；读侧再兜一次底。
    // The font name stops at 0 and the writer keeps it short; the reader clamps once more.
    for (size_t i = 0; i + 1 < CANVAS_PERSIST_FONT_MAX; ++i) {
        out->font[i] = (char)in[36 + i];
        if (out->font[i] == '\0') break;
    }
    out->font[CANVAS_PERSIST_FONT_MAX - 1] = '\0';
    return true;
}

#ifdef __cplusplus
}
#endif
