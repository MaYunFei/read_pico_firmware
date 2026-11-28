/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：传书旧包含点的薄转发；实现与 NVS 布局在 read_pico_net。
 * 宿主回归仍通过本文件注入 NVS 边界。
 *
 * English: Thin forward from the transfer include point; the implementation and NVS
 * layout live in read_pico_net. Host regressions still inject NVS boundaries here.
 */
#pragma once

#include "../read_pico_net/private_include/read_pico_net_store.h"

static inline esp_err_t load_credentials(read_pico_net_credentials_t* out) {
    return read_pico_net_load_credentials(out);
}

static inline esp_err_t store_credentials(const read_pico_net_credentials_t* next) {
    return read_pico_net_store_credentials(next);
}
