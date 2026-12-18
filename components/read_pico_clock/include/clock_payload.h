/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：时钟快照 `POST /clock` 的 JSON 数据模型与解析入口。纯 C，只依赖
 * `stdbool/stddef/stdint`，不依赖 ESP-IDF，供固件与宿主测试共用。
 *
 * English: Data model and parse entry for the clock snapshot JSON sent to
 * `POST /clock`. Pure C over `stdbool/stddef/stdint`, no ESP-IDF dependency, so the
 * firmware and the host tests share it.
 *
 * 冻结：字段名与语义以 docs/adr/0013-device-rendered-clock-board.md 为准；
 * 改字段必须同时改 ADR 与服务器快照。
 * Frozen: Field names and meaning follow docs/adr/0013-device-rendered-clock-board.md;
 * changing them changes the ADR and the server snapshot together.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/// 农历文本上限（含结尾 NUL）/ Lunar text limit including the NUL.
#define CLOCK_PAYLOAD_MAX_LUNAR 64u
/// 节日文本上限（含结尾 NUL）/ Festival text limit including the NUL.
#define CLOCK_PAYLOAD_MAX_FESTIVAL 64u
/// 名言正文上限（含结尾 NUL）/ Quote text limit including the NUL.
#define CLOCK_PAYLOAD_MAX_QUOTE 256u
/// 名言作者上限（含结尾 NUL）/ Quote author limit including the NUL.
#define CLOCK_PAYLOAD_MAX_AUTHOR 64u
/// 天气地名上限（含结尾 NUL）/ Weather place limit including the NUL.
#define CLOCK_PAYLOAD_MAX_PLACE 64u
/// 天气概述上限（含结尾 NUL）/ Weather summary limit including the NUL.
#define CLOCK_PAYLOAD_MAX_SUMMARY 32u
/// 天气图标符号上限（含结尾 NUL）/ Weather symbol limit including the NUL.
#define CLOCK_PAYLOAD_MAX_SYMBOL 16u
/// 单次快照的任务条数上限 / Task item limit per snapshot.
#define CLOCK_PAYLOAD_MAX_TASKS 12u
/// 任务正文上限（含结尾 NUL）/ Task text limit including the NUL.
#define CLOCK_PAYLOAD_MAX_TASK_TEXT 64u
/// 任务到期文本上限（含结尾 NUL）/ Task due text limit including the NUL.
#define CLOCK_PAYLOAD_MAX_DUE 16u
/// 无衬线字体名上限（含结尾 NUL）/ Sans font name limit including the NUL.
#define CLOCK_PAYLOAD_MAX_FONT 32u

/// 天气块；只在 `has_weather` 为真时有效。/ Weather block; valid only when `has_weather` is true.
typedef struct {
    char symbol[CLOCK_PAYLOAD_MAX_SYMBOL];      ///< 图标符号 / Icon symbol
    int temp;                                   ///< 当前温度 / Current temperature
    int low;                                    ///< 最低温度 / Low temperature
    int high;                                   ///< 最高温度 / High temperature
    char summary[CLOCK_PAYLOAD_MAX_SUMMARY];    ///< 一句话概述 / One-line summary
    char place[CLOCK_PAYLOAD_MAX_PLACE];        ///< 地名 / Place name
} clock_payload_weather_t;

/// 名言块；只在 `has_quote` 为真时有效。/ Quote block; valid only when `has_quote` is true.
typedef struct {
    char text[CLOCK_PAYLOAD_MAX_QUOTE];         ///< 名言正文 / Quote text
    char author[CLOCK_PAYLOAD_MAX_AUTHOR];      ///< 作者，可为空串 / Author, may be empty
} clock_payload_quote_t;

/// 任务提醒状态 / Task reminder state.
typedef enum {
    CLOCK_TASK_STATE_NORMAL = 0, ///< 普通行 / Ordinary row
    CLOCK_TASK_STATE_SOON = 1,   ///< 即将到期 / Due soon
    CLOCK_TASK_STATE_OVERDUE = 2 ///< 已到期 / Overdue
} clock_task_state_t;

/// 单条任务 / One task item.
typedef struct {
    char text[CLOCK_PAYLOAD_MAX_TASK_TEXT];     ///< 任务正文 / Task text
    char due[CLOCK_PAYLOAD_MAX_DUE];            ///< 到期文本，可为空串 / Due text, may be empty
    bool done;                                  ///< 是否已完成 / Whether it is done
    clock_task_state_t state;                   ///< 提醒状态 / Reminder state
} clock_payload_task_t;

/// 任务块 / Task block.
typedef struct {
    unsigned total;                             ///< 全部未完成任务数 / Total outstanding tasks
    unsigned count;                             ///< 本次下发的条数 / Items carried in this snapshot
    clock_payload_task_t items[CLOCK_PAYLOAD_MAX_TASKS];  ///< 任务列表 / Task items
} clock_payload_tasks_t;

/// 解析后的完整快照 / Parsed snapshot.
typedef struct {
    uint8_t version;                            ///< 协议版本，当前为 1 / Protocol version, currently 1
    uint32_t utc;                               ///< 快照 UTC 秒，缺省 0 / Snapshot UTC seconds, 0 by default
    char lunar[CLOCK_PAYLOAD_MAX_LUNAR];        ///< 农历文本，可为空串 / Lunar text, may be empty
    char festival[CLOCK_PAYLOAD_MAX_FESTIVAL];  ///< 节日文本，可为空串 / Festival text, may be empty
    char font[CLOCK_PAYLOAD_MAX_FONT];          ///< 可选：无衬线字体名（不含扩展名）/ optional sans font name without suffix
    bool has_weather;                           ///< 是否带天气块 / Whether the weather block is present
    clock_payload_weather_t weather;            ///< 天气块 / Weather block
    bool has_quote;                             ///< 是否带名言块 / Whether the quote block is present
    clock_payload_quote_t quote;                ///< 名言块 / Quote block
    clock_payload_tasks_t tasks;                ///< 任务块，必填 / Task block, always present
} clock_payload_t;

/// 解析结果 / Parse result.
typedef enum {
    CLOCK_PAYLOAD_OK = 0,          ///< 合法并已填满输出 / Valid and the output is filled
    CLOCK_PAYLOAD_ERR_JSON,        ///< 空输入、非法 JSON 或顶层非 object / Empty, invalid or non-object
    CLOCK_PAYLOAD_ERR_VERSION,     ///< `v` 不是整数 1 / `v` is not the integer 1
    CLOCK_PAYLOAD_ERR_FIELD,       ///< 字段缺失、类型不符或取值越界 / Missing, mistyped or out-of-range field
    CLOCK_PAYLOAD_ERR_TOO_LONG,    ///< 字符串或任务条数超上限 / String or task count over its limit
    CLOCK_PAYLOAD_ERR_NO_MEM,      ///< 解析期分配失败 / Allocation failed while parsing
} clock_payload_err_t;

/// 解析一段时钟快照 JSON；成功时先清零再填满 `out`，失败时 `out` 内容不保证。
/// Parse a clock snapshot JSON; on success `out` is cleared and fully filled, on failure its content is unspecified.
clock_payload_err_t clock_payload_parse(const char* json, size_t len, clock_payload_t* out);

#ifdef __cplusplus
}
#endif
