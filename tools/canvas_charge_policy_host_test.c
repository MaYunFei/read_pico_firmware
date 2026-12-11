/* SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：插电整屏推送限频规则的宿主单元测试。覆盖未插电、开机首帧、间隔未到、
 * 间隔到期与时钟倒退/回绕五种判定。
 * English: Host unit tests for the mains present rate limit: not on mains, first frame after
 * boot, interval not reached, interval reached and a clock that went backwards or wrapped.
 *
 * 冻结：仅用于宿主测试；不链接 PMU、显示或页面代码。
 * Frozen: Host tests only; never links PMU, display or page code.
 */
#include "charge_policy.h"

#include <assert.h>
#include <stdbool.h>
#include <stdio.h>

// 未插电恒 true：拔电后第一帧立即上屏。
// Always true off mains: the first frame after unplugging presents at once.
static void test_off_mains_always_due(void) {
    assert(charge_present_due(false, 0, 0));
    assert(charge_present_due(false, 1000, 1000));
    assert(charge_present_due(false, 1000, 59000));
}

// 插电且还没上过屏：开机首帧立即上屏。
// On mains with nothing presented yet: the first frame after boot presents at once.
static void test_on_mains_first_frame_due(void) {
    assert(charge_present_due(true, 0, 0));
    assert(charge_present_due(true, 5000, 0));
}

// 插电且间隔未到 60 s：推迟，不上屏。
// On mains before 60 s elapses: deferred.
static void test_on_mains_interval_not_reached(void) {
    assert(!charge_present_due(true, 30000, 1000));
    assert(!charge_present_due(true, 60999, 1000));
}

// 插电且间隔满 60 s：上屏。
// On mains at 60 s or more: presents.
static void test_on_mains_interval_reached(void) {
    assert(charge_present_due(true, 61000, 1000));
    assert(charge_present_due(true, 600001, 1000));
}

// 时钟倒退或回绕：按到期处理，避免永久推迟。
// Clock backwards or wrapped: treated as due so the push can never stall forever.
static void test_on_mains_clock_backwards(void) {
    assert(charge_present_due(true, 10, 1000));
    assert(charge_present_due(true, -5, 7));
}

int main(void) {
    test_off_mains_always_due();
    test_on_mains_first_frame_due();
    test_on_mains_interval_not_reached();
    test_on_mains_interval_reached();
    test_on_mains_clock_backwards();
    printf("charge_policy ok\n");
    return 0;
}
