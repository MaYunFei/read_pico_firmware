/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：单 blob 凭据读写，失败不更新公开快照；沿用 rp_wifi/credentials 布局。
 *
 * English: Single-blob credential I/O; failures never update public snapshots, using
 * the existing rp_wifi/credentials layout.
 */
#pragma once

#include "read_pico_net_policy.h"

#if !defined(READ_PICO_TRANSFER_NVS_TEST) && !defined(READ_PICO_NET_NVS_TEST)
#include "nvs.h"
#endif

static inline esp_err_t read_pico_net_load_credentials(read_pico_net_credentials_t* out) {
    memset(out, 0, sizeof(*out));
    nvs_handle_t handle;
    esp_err_t err = nvs_open("rp_wifi", NVS_READONLY, &handle);
    if (err == ESP_ERR_NVS_NOT_FOUND) return ESP_OK;
    if (err != ESP_OK) return err;
    size_t size = sizeof(*out);
    err = nvs_get_blob(handle, "credentials", out, &size);
    nvs_close(handle);
    if (err == ESP_ERR_NVS_NOT_FOUND) {
        memset(out, 0, sizeof(*out));
        return ESP_OK;
    }
    if (err != ESP_OK || size != sizeof(*out) || !read_pico_net_credentials_valid(out)) {
        read_pico_net_clear_secret(out, sizeof(*out));
        return err == ESP_OK ? ESP_ERR_INVALID_STATE : err;
    }
    return ESP_OK;
}

static inline esp_err_t read_pico_net_store_credentials(const read_pico_net_credentials_t* next) {
    if (next && !read_pico_net_credentials_valid(next)) return ESP_ERR_INVALID_ARG;
    nvs_handle_t handle;
    esp_err_t err = nvs_open("rp_wifi", NVS_READWRITE, &handle);
    if (err != ESP_OK) return err;
    err = next ? nvs_set_blob(handle, "credentials", next, sizeof(*next)) : nvs_erase_key(handle, "credentials");
    if (!next && err == ESP_ERR_NVS_NOT_FOUND) err = ESP_OK;
    if (err == ESP_OK) err = nvs_commit(handle);
    nvs_close(handle);
    return err;
}
