/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：插电整屏推送限频的纯规则。只管「这一帧现在该不该上屏」，不碰 PMU、不碰闪存、
 * 不依赖 ESP-IDF，因此宿主测试可以直接编译它。
 *
 * English: Pure rule for rate-limiting whole-page presents on mains. It owns only
 * "should this frame present now": no PMU access, no flash and no ESP-IDF dependency,
 * so the host tests compile it directly.
 *
 * 冻结：限频只推迟上屏，绝不丢帧；落地的永远是最新收到的那一帧。
 * Frozen: Rate limiting defers the present, never drops a frame; the frame that lands is
 * always the newest one received.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

/// 插电时整屏推送的最小间隔。/ Minimum whole-page present interval while on mains.
#define CHARGE_PRESENT_MIN_MS 60000

/// 这次收帧是否该立刻上屏。插电时限频，绝不丢帧：只推迟，落地的永远是最新一帧。
/// Whether this received frame should present now. On mains the push is rate-limited, never
/// dropped: it is deferred, and the frame that lands is the newest one.
static inline bool charge_present_due(
    bool on_mains, int64_t now_ms, int64_t last_present_ms
) {
    // 未插电、开机后第一帧、时钟倒退或回绕：都按到期处理。
    // Not on mains, the first frame after boot, or a clock that went backwards or wrapped: all due.
    if (!on_mains || last_present_ms <= 0 || now_ms < last_present_ms) return true;
    return now_ms - last_present_ms >= CHARGE_PRESENT_MIN_MS;
}
