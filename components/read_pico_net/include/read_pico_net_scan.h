/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：扫描结果的纯数据类型；不依赖平台头，供公共网络层与宿主回归共用。
 *
 * English: Plain scan result types with no platform headers, shared by the public
 * networking layer and host regressions.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

/// 扫描结果上限，去重后按信号降序。/ Scan result cap, deduplicated and sorted by signal.
#define READ_PICO_NET_SCAN_MAX 16

/// 扫描到的一个网络，不含凭据。/ One scanned network without credentials.
typedef struct {
    char ssid[33];          ///< 最多 32 字节 / At most 32 bytes
    int8_t rssi;            ///< dBm
    uint8_t authmode;       ///< ESP-IDF 认证类型数值 / ESP-IDF auth mode value
    bool requires_password; ///< 需要密码 / Password required
    bool supported;         ///< 当前凭据模型支持 / Supported by the current credential model
} read_pico_net_network_t;
