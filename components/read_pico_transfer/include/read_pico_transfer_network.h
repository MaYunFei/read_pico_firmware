/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：扫描结果类型的旧包含点；定义在 read_pico_net，不暴露网络凭据。
 *
 * English: Legacy include point for scan result types, defined in read_pico_net;
 * never exposes network credentials.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

#include "../../read_pico_net/include/read_pico_net_scan.h"

#define READ_PICO_TRANSFER_SCAN_MAX READ_PICO_NET_SCAN_MAX
typedef read_pico_net_network_t read_pico_transfer_network_t;
