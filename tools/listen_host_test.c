/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：听书章节二进制格式的宿主测试：头字段、长度算术、句首偏移和 UTF-8 边界。
 * English: Host tests for the listen chapter wire format: header fields, length arithmetic,
 * sentence offsets and UTF-8 boundaries.
 *
 * 冻结：只测试纯解析器，不联网、不分配大块页面状态。
 * Frozen: Tests the pure parser only; no network or large page state.
 */
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "listen_payload.h"

static void put16(uint8_t* p, unsigned v) {
    p[0] = (uint8_t)v;
    p[1] = (uint8_t)(v >> 8);
}

static void put32(uint8_t* p, uint32_t v) {
    p[0] = (uint8_t)v;
    p[1] = (uint8_t)(v >> 8);
    p[2] = (uint8_t)(v >> 16);
    p[3] = (uint8_t)(v >> 24);
}

static uint8_t* make_payload(const char* id, const char* title, const char* book,
                             const char* text, size_t text_len,
                             const uint32_t* starts, size_t count,
                             unsigned index, unsigned total, size_t* out_len) {
    size_t a = strlen(id), b = strlen(title), c = strlen(book);
    size_t len = 24 + a + b + c + count * 4 + text_len;
    uint8_t* p = calloc(1, len);
    assert(p);
    put32(p, LISTEN_WIRE_MAGIC);
    put16(p + 4, LISTEN_WIRE_VERSION);
    put16(p + 6, 0);
    put16(p + 8, index);
    put16(p + 10, total);
    put16(p + 12, (unsigned)count);
    put16(p + 14, (unsigned)a);
    put16(p + 16, (unsigned)b);
    put16(p + 18, (unsigned)c);
    put32(p + 20, (uint32_t)text_len);
    memcpy(p + 24, id, a);
    memcpy(p + 24 + a, title, b);
    memcpy(p + 24 + a + b, book, c);
    for (size_t i = 0; i < count; i++) put32(p + 24 + a + b + c + i * 4, starts[i]);
    memcpy(p + 24 + a + b + c + count * 4, text, text_len);
    *out_len = len;
    return p;
}

int main(void) {
    uint32_t starts[LISTEN_MAX_SENTENCES];
    listen_payload_view_t view;
    char text[] = "你好。";
    uint32_t two[] = {0, 6};
    size_t len = 0;
    uint8_t* p = make_payload("ch01", "第一章", "测试书", text, strlen(text), two, 2, 1, 3, &len);
    assert(listen_payload_parse(p, len, &view, starts, LISTEN_MAX_SENTENCES) == LISTEN_PAYLOAD_OK);
    assert(view.version == 1 && view.flags == 0);
    assert(view.chapter_index == 1 && view.chapter_total == 3);
    assert(view.sentence_count == 2 && view.chapter_id_len == 4);
    assert(view.title_len == strlen("第一章") && view.book_title_len == strlen("测试书"));
    assert(view.text_len == strlen(text));
    assert(memcmp(view.chapter_id, "ch01", 4) == 0);
    assert(starts[0] == 0 && starts[1] == 6);

    // 魔数、版本、保留位。/ Magic, version, reserved flags.
    put32(p, 0x314c5053u);
    assert(listen_payload_parse(p, len, &view, starts, LISTEN_MAX_SENTENCES) == LISTEN_PAYLOAD_INVALID);
    put32(p, LISTEN_WIRE_MAGIC);
    put16(p + 4, 2);
    assert(listen_payload_parse(p, len, &view, starts, LISTEN_MAX_SENTENCES) == LISTEN_PAYLOAD_INVALID);
    put16(p + 4, 1);
    put16(p + 6, 1);
    assert(listen_payload_parse(p, len, &view, starts, LISTEN_MAX_SENTENCES) == LISTEN_PAYLOAD_INVALID);
    put16(p + 6, 0);

    // 章节序号与句数（允许分级序号如 1108 > chapter_total）。/ Chapter numbers and sentence count (hierarchical index > total allowed).
    put16(p + 8, 0);
    assert(listen_payload_parse(p, len, &view, starts, LISTEN_MAX_SENTENCES) == LISTEN_PAYLOAD_INVALID);
    put16(p + 8, 1108);
    assert(listen_payload_parse(p, len, &view, starts, LISTEN_MAX_SENTENCES) == LISTEN_PAYLOAD_OK);
    put16(p + 8, LISTEN_MAX_CHAPTER_INDEX + 1);
    assert(listen_payload_parse(p, len, &view, starts, LISTEN_MAX_SENTENCES) == LISTEN_PAYLOAD_INVALID);
    put16(p + 8, 1);
    put16(p + 12, 0);
    assert(listen_payload_parse(p, len, &view, starts, LISTEN_MAX_SENTENCES) == LISTEN_PAYLOAD_INVALID);
    put16(p + 12, 2);

    // 长度字段：0 与超限。/ Length fields: zero and over limit.
    put16(p + 14, 0);
    assert(listen_payload_parse(p, len, &view, starts, LISTEN_MAX_SENTENCES) == LISTEN_PAYLOAD_INVALID);
    put16(p + 14, 4);
    put16(p + 16, LISTEN_MAX_TITLE + 1);
    assert(listen_payload_parse(p, len, &view, starts, LISTEN_MAX_SENTENCES) == LISTEN_PAYLOAD_INVALID ||
           listen_payload_parse(p, len, &view, starts, LISTEN_MAX_SENTENCES) == LISTEN_PAYLOAD_TRUNCATED);
    put16(p + 16, (unsigned)strlen("第一章"));
    put32(p + 20, 0);
    assert(listen_payload_parse(p, len, &view, starts, LISTEN_MAX_SENTENCES) == LISTEN_PAYLOAD_INVALID);
    put32(p + 20, (uint32_t)strlen(text));

    // 尾部多余或缺失字节。/ Extra or missing trailing bytes.
    assert(listen_payload_parse(p, len - 1, &view, starts, LISTEN_MAX_SENTENCES) == LISTEN_PAYLOAD_TRUNCATED);
    assert(listen_payload_parse(p, len - 1, &view, starts, LISTEN_MAX_SENTENCES) != LISTEN_PAYLOAD_OK);
    assert(listen_payload_parse(p, 23, &view, starts, LISTEN_MAX_SENTENCES) == LISTEN_PAYLOAD_TRUNCATED);

    // 句首偏移。/ Sentence offsets.
    put32(p + 24 + 4 + (uint32_t)strlen("第一章") + (uint32_t)strlen("测试书"), 3);
    assert(listen_payload_parse(p, len, &view, starts, LISTEN_MAX_SENTENCES) == LISTEN_PAYLOAD_INVALID);
    put32(p + 24 + 4 + (uint32_t)strlen("第一章") + (uint32_t)strlen("测试书"), 0);
    put32(p + 24 + 4 + (uint32_t)strlen("第一章") + (uint32_t)strlen("测试书") + 4, 6);
    assert(listen_payload_parse(p, len, &view, starts, LISTEN_MAX_SENTENCES) == LISTEN_PAYLOAD_OK);
    assert(listen_payload_parse(p, len, &view, starts, 1) == LISTEN_PAYLOAD_INVALID);

    // 句首指向 UTF-8 续字节。/ A sentence start pointing at a continuation byte.
    char cjk[] = "你";
    uint32_t cont[] = {0, 1};
    size_t cjk_len = 0;
    uint8_t* q = make_payload("c", "", "", cjk, strlen(cjk), cont, 2, 1, 1, &cjk_len);
    assert(listen_payload_parse(q, cjk_len, &view, starts, LISTEN_MAX_SENTENCES) == LISTEN_PAYLOAD_INVALID);
    free(q);

    // 正文非法 UTF-8 与嵌入 NUL。/ Invalid UTF-8 and embedded NUL in the text.
    char bad[] = {(char)0xc0, (char)0xaf};
    uint32_t one[] = {0};
    size_t bad_len = 0;
    q = make_payload("c", "", "", bad, sizeof(bad), one, 1, 1, 1, &bad_len);
    assert(listen_payload_parse(q, bad_len, &view, starts, LISTEN_MAX_SENTENCES) == LISTEN_PAYLOAD_INVALID);
    free(q);
    char nul[] = {'a', 0, 'b'};
    uint32_t nul_starts[] = {0, 2};
    size_t nul_len = 0;
    q = make_payload("c", "", "", nul, sizeof(nul), nul_starts, 2, 1, 1, &nul_len);
    assert(listen_payload_parse(q, nul_len, &view, starts, LISTEN_MAX_SENTENCES) == LISTEN_PAYLOAD_INVALID);
    free(q);

    // 标题嵌入 NUL。/ Embedded NUL in a title.
    put16(p + 16, 0);
    size_t short_len = 0;
    uint8_t* r = make_payload("ch01", "ab", "", text, strlen(text), two, 2, 1, 3, &short_len);
    r[24 + 4] = 'a';
    r[24 + 5] = 0;
    assert(listen_payload_parse(r, short_len, &view, starts, LISTEN_MAX_SENTENCES) == LISTEN_PAYLOAD_INVALID);
    free(r);
    put16(p + 16, (unsigned)strlen("第一章"));

    // 章节 id 只允许 ASCII 字母、数字、下划线和连字符。
    // Chapter ids allow ASCII letters, digits, underscore and hyphen only.
    size_t space_len = 0;
    uint8_t* s = make_payload("ch 1", "", "", text, strlen(text), two, 2, 1, 3, &space_len);
    assert(listen_payload_parse(s, space_len, &view, starts, LISTEN_MAX_SENTENCES) == LISTEN_PAYLOAD_INVALID);
    free(s);
    size_t ok_len = 0;
    uint8_t* ok = make_payload("ch_1-2", "", "", text, strlen(text), two, 2, 1, 3, &ok_len);
    assert(listen_payload_parse(ok, ok_len, &view, starts, LISTEN_MAX_SENTENCES) == LISTEN_PAYLOAD_OK);
    free(ok);

    // 空指针与超大正文。/ Null pointers and an oversized body.
    assert(listen_payload_parse(NULL, 0, &view, starts, LISTEN_MAX_SENTENCES) == LISTEN_PAYLOAD_INVALID);
    assert(listen_payload_parse(p, len, NULL, starts, LISTEN_MAX_SENTENCES) == LISTEN_PAYLOAD_INVALID);
    uint8_t* huge = calloc(LISTEN_MAX_BODY_BYTES + 1, 1);
    assert(huge);
    assert(listen_payload_parse(huge, LISTEN_MAX_BODY_BYTES + 1, &view, starts,
                                LISTEN_MAX_SENTENCES) == LISTEN_PAYLOAD_TOO_LARGE);
    free(huge);

    // 上限：4096 句，每句一个字节。/ The limit: 4096 one-byte sentences.
    char* big = malloc(LISTEN_MAX_SENTENCES + 1);
    assert(big);
    memset(big, 'a', LISTEN_MAX_SENTENCES);
    big[LISTEN_MAX_SENTENCES] = 0;
    for (size_t i = 0; i < LISTEN_MAX_SENTENCES; i++) starts[i] = (uint32_t)i;
    size_t big_len = 0;
    uint8_t* full = make_payload("c", "", "", big, LISTEN_MAX_SENTENCES, starts, LISTEN_MAX_SENTENCES,
                                 1, 1, &big_len);
    assert(listen_payload_parse(full, big_len, &view, starts, LISTEN_MAX_SENTENCES) == LISTEN_PAYLOAD_OK);
    assert(view.sentence_count == LISTEN_MAX_SENTENCES);
    assert(starts[LISTEN_MAX_SENTENCES - 1] == LISTEN_MAX_SENTENCES - 1);
    free(full);
    free(big);

    // 倍速：JSON 数字与百分之一步长互转，只接受 50..300。
    // Rate: JSON numbers and hundredths convert both ways; only 50..300 is accepted.
    uint16_t rate = 0;
    assert(listen_payload_rate_x100(0.75, &rate) && rate == 75);
    assert(listen_payload_rate_x100(1.0, &rate) && rate == 100);
    assert(listen_payload_rate_x100(1.25, &rate) && rate == 125);
    assert(listen_payload_rate_x100(1.5, &rate) && rate == 150);
    assert(listen_payload_rate_x100(1.75, &rate) && rate == 175);
    assert(listen_payload_rate_x100(2.0, &rate) && rate == 200);
    assert(listen_payload_rate_x100(0.5, &rate) && rate == 50);
    assert(listen_payload_rate_x100(3.0, &rate) && rate == 300);
    assert(!listen_payload_rate_x100(0.49, &rate));
    assert(!listen_payload_rate_x100(3.01, &rate));
    assert(!listen_payload_rate_x100(1.0, NULL));

    // 倍速文本去掉多余的末位零。/ Rate text drops the redundant trailing zero.
    char rate_text[8];
    assert(listen_payload_rate_text(75, rate_text, sizeof(rate_text)) && !strcmp(rate_text, "0.75"));
    assert(listen_payload_rate_text(100, rate_text, sizeof(rate_text)) && !strcmp(rate_text, "1.0"));
    assert(listen_payload_rate_text(125, rate_text, sizeof(rate_text)) && !strcmp(rate_text, "1.25"));
    assert(listen_payload_rate_text(150, rate_text, sizeof(rate_text)) && !strcmp(rate_text, "1.5"));
    assert(listen_payload_rate_text(175, rate_text, sizeof(rate_text)) && !strcmp(rate_text, "1.75"));
    assert(listen_payload_rate_text(200, rate_text, sizeof(rate_text)) && !strcmp(rate_text, "2.0"));
    assert(!listen_payload_rate_text(40, rate_text, sizeof(rate_text)));
    assert(!listen_payload_rate_text(175, rate_text, 4));

    // set_rate 控制帧的字段顺序与 docs/PROTOCOL.md 第 7 节一致。
    // The set_rate control frame keeps the field order of section 7 in docs/PROTOCOL.md.
    char frame[160];
    assert(json_control_rate("ch04", 175, frame, sizeof(frame)));
    assert(!strcmp(frame,
                   "{\"t\":\"control\",\"chapter_id\":\"ch04\",\"action\":\"set_rate\",\"rate\":1.75}"));
    assert(json_control_rate("ch04", 150, frame, sizeof(frame)));
    assert(strstr(frame, "\"rate\":1.5}") != NULL);
    assert(!json_control_rate("ch04", 40, frame, sizeof(frame)));
    assert(!json_control_rate("ch04", 175, frame, 8));

    free(p);
    puts("listen_host_test: PASS");
    return 0;
}
