/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：听书章节二进制正文（wire format v1）的纯 C 校验与解析，不依赖 ESP-IDF，
 * 供组件与宿主测试共用。只解析，不分配、不访问显示或网络。
 *
 * English: Pure-C validation and parsing for the listen chapter binary body
 * (wire format v1). No ESP-IDF dependency so the component and host tests share it.
 * It only parses: no allocation, display or network access.
 *
 * 冻结：字段布局与 docs/PROTOCOL.md 第 7 节一致；改布局必须同时升版本。
 * Frozen: The field layout matches section 7 of docs/PROTOCOL.md; changing it bumps the version.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/// 固定头长度 / Fixed header length.
#define LISTEN_WIRE_HEADER_BYTES 24u
/// 头部的 ASCII 魔数 `RPL1`（小端读出 0x314C5052）。/ ASCII magic `RPL1` (0x314C5052 little-endian).
#define LISTEN_WIRE_MAGIC 0x314C5052u
/// 当前正文版本 / Current body version.
#define LISTEN_WIRE_VERSION 1u
/// 单次正文上限（256 KiB）/ Per-body limit (256 KiB).
#define LISTEN_MAX_BODY_BYTES (256u * 1024u)
/// 正文字符串上限（128 KiB）/ Text string limit (128 KiB).
#define LISTEN_MAX_TEXT_BYTES (128u * 1024u)
/// 句子数上限 / Sentence count limit.
#define LISTEN_MAX_SENTENCES 4096u
/// 章节 id 字节上限 / Chapter id byte limit.
#define LISTEN_MAX_CHAPTER_ID 32u
/// 标题字节上限 / Title byte limit.
#define LISTEN_MAX_TITLE 256u
/// 书名字节上限 / Book title byte limit.
#define LISTEN_MAX_BOOK_TITLE 256u
/// 章节序号上限 / Chapter index limit.
#define LISTEN_MAX_CHAPTER_INDEX 9999u
/// 倍速下限，按百分之一计 / Rate lower bound in hundredths.
#define LISTEN_RATE_X100_MIN 50u
/// 倍速上限，按百分之一计 / Rate upper bound in hundredths.
#define LISTEN_RATE_X100_MAX 300u
/// 默认倍速，按百分之一计 / Default rate in hundredths.
#define LISTEN_RATE_X100_DEFAULT 100u

/// 解析后的只读视图；指针指向调用方传入的正文，只在本次调用后有效。
/// Read-only view; pointers reference the caller's body and only live until it is freed.
typedef struct {
    uint16_t version;            ///< 正文版本，必须为 1 / Body version, must be 1
    uint16_t flags;              ///< 保留位，必须为 0 / Reserved, must be 0
    uint16_t chapter_index;      ///< 章节序号，1..9999 / Chapter number, 1..9999
    uint16_t chapter_total;      ///< 章节总数，1..9999 / Chapter total, 1..9999
    uint16_t sentence_count;     ///< 句子数，1..4096 / Sentence count, 1..4096
    uint16_t chapter_id_len;     ///< 章节 id 字节数，1..32 / Chapter id bytes, 1..32
    uint16_t title_len;          ///< 章节标题字节数，0..256 / Chapter title bytes, 0..256
    uint16_t book_title_len;     ///< 书名字节数，0..256 / Book title bytes, 0..256
    uint32_t text_len;           ///< 正文字节数，1..131072 / Text bytes, 1..131072
    const char* chapter_id;      ///< 不以 NUL 结尾 / Not NUL-terminated
    const char* title;           ///< 可为空指针或长度 0 / NULL or zero length allowed
    const char* book_title;      ///< 可为空指针或长度 0 / NULL or zero length allowed
    const char* text;            ///< 不以 NUL 结尾 / Not NUL-terminated
} listen_payload_view_t;

/// 解析结果 / Parse result.
typedef enum {
    LISTEN_PAYLOAD_OK = 0,       ///< 合法 / Valid
    LISTEN_PAYLOAD_TOO_LARGE,    ///< 超过单次正文上限 / Exceeds the body limit
    LISTEN_PAYLOAD_TRUNCATED,    ///< 长度不足 / Shorter than declared
    LISTEN_PAYLOAD_INVALID,      ///< 任何其它非法内容 / Any other invalid content
} listen_payload_result_t;

/// 校验并解析正文；starts 接收按小端解出的句首偏移（必须能放下 sentence_count 项）。
/// Validate and parse a body; starts receives the little-endian sentence offsets and must hold sentence_count entries.
listen_payload_result_t listen_payload_parse(
    const uint8_t* data,
    size_t len,
    listen_payload_view_t* out,
    uint32_t* starts,
    size_t starts_capacity
);

/// 把 JSON 数字倍速换算为百分之一步长；越界或非有限值返回 false。
/// Convert a JSON-number playback rate to hundredths; false when out of range or not finite.
bool listen_payload_rate_x100(double rate, uint16_t* out);

/// 把百分之一步长写成短文本（如 1.75、1.5、1.0）；越界或缓冲不足返回 false。
/// Write hundredths as short text (e.g. 1.75, 1.5, 1.0); false when out of range or the buffer is too small.
bool listen_payload_rate_text(uint16_t rate_x100, char* out, size_t cap);

/// 编码设备→播放端的调速控制帧；越界或缓冲不足返回 false。
/// Encode the device-to-player rate control frame; false when out of range or the buffer is too small.
bool json_control_rate(const char* chapter_id, uint16_t rate_x100, char* out, size_t cap);

#ifdef __cplusplus
}
#endif
