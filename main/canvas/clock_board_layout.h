/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：时钟看板的纯 C 布局模块。输入快照与本地时间，通过调用方提供的度量回调
 * 输出绘制操作列表；不依赖 ESP，不做绘制、网络或存储。
 *
 * English: Pure-C layout for the clock board. It turns a snapshot and local time
 * into a draw-op list through caller-supplied metrics; no ESP, painting, network
 * or storage.
 *
 * 冻结：几何与字号遵循 B-48/M30，固件与服务器 WASM 共用本模块。
 * Frozen: Geometry and type sizes follow B-48/M30; firmware and server WASM share this module.
 *
 * 冻结：提醒行大字号/行高与实际墨迹垂直居中遵循 M34/ADR 0016（修订 3）。
 * Frozen: Reminder row sizes/heights and actual-ink vertical centering follow M34/ADR 0016 (revision 3).
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "clock_payload.h"

#ifdef __cplusplus
extern "C" {
#endif

/// 操作列表容量上限 / Maximum number of draw ops.
#define CLOCK_BOARD_LAYOUT_MAX_OPS 160u
/// 文本池字节上限 / Text pool size in bytes.
#define CLOCK_BOARD_LAYOUT_POOL 4096u
/// 看板逻辑宽度 / Logical board width.
#define CLOCK_BOARD_W 1216
/// 看板逻辑高度 / Logical board height.
#define CLOCK_BOARD_H 684

/// 字体角色 / Font role.
typedef enum {
    CLOCK_FONT_SANS = 0, ///< 无衬线 / Sans-serif
    CLOCK_FONT_SERIF = 1, ///< 衬线 / Serif
} clock_font_role_t;

/// 字体度量回调：em 尺寸，调用方负责换算 stb 的 pixel_height。
/// Font metrics callback at em size; the caller maps it to stb's pixel_height.
typedef struct {
    void* ctx; ///< 回调上下文 / Callback context
    /// 量一段文本的宽度与基线上/下沿 / Measure width and ascent/descent of one text run.
    void (*measure)(void* ctx, clock_font_role_t role, int em_px, const char* text,
                    int* width, int* above, int* below);
} clock_metrics_t;

/// 布局输入：本地日期时间与内容快照。
/// Layout input: local date/time and the content snapshot.
typedef struct {
    unsigned year; ///< 本地年份 / Local year
    unsigned month; ///< 本地月份 / Local month
    unsigned day; ///< 本地日 / Local day
    unsigned weekday; ///< 0=周日 .. 6=周六 / 0=Sunday .. 6=Saturday
    unsigned hour; ///< 本地小时 / Local hour
    unsigned minute; ///< 本地分钟 / Local minute
    const clock_payload_t* payload; ///< 内容快照 / Content snapshot
} clock_board_input_t;

/// 绘制操作类型 / Draw op type.
typedef enum {
    CLOCK_OP_TEXT = 0, ///< 文字，x/y 为左端与基线 / Text, x/y are left and baseline
    CLOCK_OP_RECT = 1, ///< 填充矩形 / Filled rectangle
    CLOCK_OP_RULE = 2, ///< 1–2px 线 / 1–2px rule
    CLOCK_OP_BOX = 3, ///< 空心圆角框 / Outlined rounded box
    CLOCK_OP_ICON = 4, ///< 天气符号 / Weather icon
    CLOCK_OP_CLOCK = 5, ///< 时钟矩形 / Clock rectangle
} clock_op_type_t;

/// 一条绘制操作 / One draw operation.
typedef struct {
    uint8_t type; ///< clock_op_type_t / Op type
    int x, y, w, h; ///< TEXT 用 x/baseline y；形状用左上+宽高 / Text uses x/baseline y; shapes use top-left + size
    int em_px; ///< TEXT/CLOCK 的 em 尺寸；形状为 0 / Em size for TEXT/CLOCK, 0 for shapes
    uint8_t font; ///< clock_font_role_t / Font role
    bool bold; ///< 是否粗体 / Whether bold
    uint8_t level; ///< 0=黑 .. 15=白 / 0=black .. 15=white
    uint8_t radius; ///< RECT/BOX 圆角 / Corner radius for RECT/BOX
    uint8_t line_width; ///< BOX/RULE 线宽 / Line width for BOX/RULE
    uint8_t icon; ///< CLOCK_OP_ICON 符号 id / Symbol id for CLOCK_OP_ICON
    const char* text; ///< 指向 pool 或 payload，回调期间有效 / Pool or payload text, valid for the call
} clock_draw_op_t;

/// 时钟矩形与字号 / Clock rectangle and em size.
typedef struct {
    int x, y, w, h; ///< 矩形 / Rectangle
    int time_em; ///< 时间 em 尺寸 / Time em size
} clock_board_geom_t;

/// 排一张看板；成功返回 0，操作/池不足或输入非法返回 -1，不分配内存。
/// Layout one board; returns 0 on success, -1 on invalid input or exhausted ops/pool, with no allocation.
int clock_board_layout(const clock_board_input_t* in, const clock_metrics_t* metrics,
                       clock_draw_op_t* ops, size_t max_ops, size_t* op_count,
                       char* pool, size_t pool_size, clock_board_geom_t* geom);

#ifdef __cplusplus
}
#endif
