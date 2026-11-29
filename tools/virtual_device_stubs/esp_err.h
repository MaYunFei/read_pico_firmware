/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：虚拟设备需要的最小 esp_err 定义，只为让复用头文件编过。
 *
 * English: Minimal esp_err definitions the virtual device needs so reused
 * headers compile.
 *
 * 冻结：仅供虚拟设备用 / Frozen: virtual device only.
 */
#pragma once

typedef int esp_err_t;

#define ESP_OK 0
#define ESP_FAIL -1
#define ESP_ERR_NOT_FOUND 0x105
#define ESP_ERR_INVALID_STATE 0x103
#define ESP_ERR_INVALID_ARG 0x102
#define ESP_ERR_NO_MEM 0x101

const char* esp_err_to_name(esp_err_t err);
