/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：字体入库规则的宿主测试。只编译 font_store_policy.h，不需要 ESP-IDF：
 * 名字白名单、长度上限与剩余空间这三条判断就是设备端的同一份代码。
 *
 * English: Host test for the font-intake rules. It compiles font_store_policy.h alone with
 * no ESP-IDF: the name whitelist, the length cap and the free-space check are the very same
 * code the device runs.
 *
 * 冻结：只测纯函数；不联网、不碰文件系统。
 * Frozen: Pure functions only; no network and no file system.
 */

#include <errno.h>
#include <stdio.h>
#include <string.h>

#include "font_store_policy.h"

static int failures;

static void check(bool ok, const char* what) {
    if (ok) return;
    fprintf(stderr, "FAIL %s\n", what);
    ++failures;
}

// 名字白名单：合法名字全部通过。/ Name whitelist: every legal name passes.
static void test_names_accepted(void) {
    static const char* const good[] = {
        "a.ttf", "SourceHanSans.ttf", "SOURCEHAN.TTF", "font.otf", "字体.ttf", "My Font 2.otf",
        "a-b_c+d@e.ttf",
    };
    for (size_t i = 0; i < sizeof(good) / sizeof(good[0]); ++i) {
        if (read_pico_font_store_check_name(good[i]) != READ_PICO_FONT_STORE_ACCEPT)
            fprintf(stderr, "  rejected legal name: %s\n", good[i]);
        check(read_pico_font_store_check_name(good[i]) == READ_PICO_FONT_STORE_ACCEPT, "legal name accepted");
    }
}

// 名字白名单：路径、上跳、别的扩展名、空名一律拒绝。
// Name whitelist: paths, parent hops, other extensions and empty names are refused.
static void test_names_rejected(void) {
    static const char* const bad[] = {
        "", "a", "font", "font.ttf.part", "font.woff", "font.ttx", ".ttf", ".hidden.ttf",
        "../font.ttf", "fonts/font.ttf", "fonts\\font.ttf", "a..ttf", "..", ".", "font.ttf.",
        "font\".ttf", "font*.ttf", "font?.ttf", "font|.ttf", "font<.ttf", "font:a.ttf",
        "font\t.ttf",
    };
    for (size_t i = 0; i < sizeof(bad) / sizeof(bad[0]); ++i) {
        if (read_pico_font_store_check_name(bad[i]) == READ_PICO_FONT_STORE_ACCEPT)
            fprintf(stderr, "  accepted illegal name: [%s]\n", bad[i]);
        check(read_pico_font_store_check_name(bad[i]) == READ_PICO_FONT_STORE_BAD_REQUEST, "illegal name refused");
    }
    // 边界长度：120 字节通过，121 字节拒绝。/ Boundary length: 120 bytes pass, 121 are refused.
    char name[128];
    memset(name, 'a', sizeof(name));
    memcpy(name + 116, ".ttf", 5);  // 120 字节 / 120 bytes
    check(read_pico_font_store_check_name(name) == READ_PICO_FONT_STORE_ACCEPT, "120-byte name accepted");
    name[3] = 'b';
    memcpy(name + 117, ".ttf", 5);  // 121 字节 / 121 bytes
    check(read_pico_font_store_check_name(name) == READ_PICO_FONT_STORE_BAD_REQUEST, "121-byte name refused");
    check(read_pico_font_store_check_name(NULL) == READ_PICO_FONT_STORE_BAD_REQUEST, "NULL name refused");
}

// 百分号解码：正常转义、字面百分号、非法转义与超长。
// Percent decoding: ordinary escapes, a literal percent, illegal escapes and overflow.
static void test_decode(void) {
    char out[READ_PICO_FONT_STORE_NAME_MAX + 1];
    check(read_pico_font_store_decode("My%20Font.ttf", out, sizeof(out)) && strcmp(out, "My Font.ttf") == 0,
          "space escape decoded");
    check(read_pico_font_store_decode("%E5%AD%97.ttf", out, sizeof(out)) && strcmp(out, "\xe5\xad\x97.ttf") == 0,
          "utf-8 escape decoded");
    check(read_pico_font_store_decode("100%25.ttf", out, sizeof(out)) && strcmp(out, "100%.ttf") == 0,
          "literal percent decoded");
    check(!read_pico_font_store_decode("%zz.ttf", out, sizeof(out)), "bad escape refused");
    check(!read_pico_font_store_decode("%2", out, sizeof(out)), "truncated escape refused");
    check(!read_pico_font_store_decode("a%00b.ttf", out, sizeof(out)), "NUL refused");
    check(!read_pico_font_store_decode("a%09b.ttf", out, sizeof(out)), "tab refused");
    char long_name[140];
    memset(long_name, 'a', sizeof(long_name));
    long_name[sizeof(long_name) - 1] = 0;
    check(!read_pico_font_store_decode(long_name, out, sizeof(out)), "over-long name refused");
    check(read_pico_font_store_decode("a.ttf", out, 6), "exact-capacity name decoded");
    check(!read_pico_font_store_decode("ab.ttf", out, 6), "one byte over capacity refused");
}

// 长度上限与空间余量。/ Length cap and space margin.
static void test_size_and_space(void) {
    check(read_pico_font_store_check_size(0) == READ_PICO_FONT_STORE_BAD_REQUEST, "empty body refused");
    check(read_pico_font_store_check_size(1) == READ_PICO_FONT_STORE_ACCEPT, "one byte accepted");
    check(read_pico_font_store_check_size(READ_PICO_FONT_STORE_MAX_BYTES) == READ_PICO_FONT_STORE_ACCEPT,
          "limit accepted");
    check(read_pico_font_store_check_size(READ_PICO_FONT_STORE_MAX_BYTES + 1) == READ_PICO_FONT_STORE_TOO_LARGE,
          "limit + 1 refused");

    const uint64_t needed = 16u * 1024u * 1024u;
    check(read_pico_font_store_check_space(needed, needed + READ_PICO_FONT_STORE_MARGIN_BYTES) ==
              READ_PICO_FONT_STORE_ACCEPT,
          "exact margin accepted");
    check(read_pico_font_store_check_space(needed, needed + READ_PICO_FONT_STORE_MARGIN_BYTES - 1) ==
              READ_PICO_FONT_STORE_NO_SPACE,
          "one byte short refused");
    check(read_pico_font_store_check_space(needed, 0) == READ_PICO_FONT_STORE_NO_SPACE, "empty card refused");
    // 空间判断先看长度，超限仍是 413 而不是 507。/ Space checks length first, so an over-limit body stays 413.
    check(read_pico_font_store_check_space(READ_PICO_FONT_STORE_MAX_BYTES + 1, 0) ==
              READ_PICO_FONT_STORE_TOO_LARGE,
          "over-limit body is 413, not 507");
    check(read_pico_font_store_check_space(0, 1 << 30) == READ_PICO_FONT_STORE_BAD_REQUEST, "empty body is 400");
}

// 删除判定：remove() 的返回值映射成判定，判定值就是状态码。
// Remove verdicts: remove()'s result maps to a verdict, and the verdict value is the status code.
static void test_remove_verdict(void) {
    errno = 0;
    check(read_pico_font_store_remove_verdict(0) == READ_PICO_FONT_STORE_ACCEPT, "removed file accepted");
    errno = ENOENT;
    check(read_pico_font_store_remove_verdict(-1) == READ_PICO_FONT_STORE_NOT_FOUND, "missing font is 404");
    errno = EACCES;
    check(read_pico_font_store_remove_verdict(-1) == READ_PICO_FONT_STORE_INTERNAL, "refused remove is 500");
    errno = EPERM;
    check(read_pico_font_store_remove_verdict(-1) == READ_PICO_FONT_STORE_INTERNAL, "another errno is 500");
    // 成功时不看 errno：残留的 ENOENT 不能把删除报成 404。
    // Success never looks at errno: a stale ENOENT must not turn a delete into 404.
    errno = ENOENT;
    check(read_pico_font_store_remove_verdict(0) == READ_PICO_FONT_STORE_ACCEPT, "success ignores errno");
    check((int)READ_PICO_FONT_STORE_NOT_FOUND == 404 && (int)READ_PICO_FONT_STORE_INTERNAL == 500,
          "delete verdicts are 404 and 500");
}

// 删除路径沿用同一套白名单：上跳、路径与别的扩展名都删不到。
// The delete path shares the whitelist: parent hops, paths and other extensions are not deletable.
static void test_delete_names_refused(void) {
    static const char* const bad[] = {"../x.ttf", "a/b.ttf", "x.png"};
    for (size_t i = 0; i < sizeof(bad) / sizeof(bad[0]); ++i) {
        if (read_pico_font_store_check_name(bad[i]) == READ_PICO_FONT_STORE_ACCEPT)
            fprintf(stderr, "  deletable illegal name: [%s]\n", bad[i]);
        check(read_pico_font_store_check_name(bad[i]) == READ_PICO_FONT_STORE_BAD_REQUEST,
              "delete name refused");
    }
}

int main(void) {
    test_names_accepted();
    test_names_rejected();
    test_decode();
    test_size_and_space();
    test_remove_verdict();
    test_delete_names_refused();
    if (failures) {
        fprintf(stderr, "%d font-store host checks failed\n", failures);
        return 1;
    }
    printf("font_store host tests: ok\n");
    return 0;
}
