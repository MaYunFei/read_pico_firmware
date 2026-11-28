# SPDX-FileCopyrightText: 2026 mindreset
# SPDX-License-Identifier: Apache-2.0
# 公共网络组件：凭据、AP/STA、扫描、配网与 mDNS。
# Shared networking: credentials, AP/STA, scan, provisioning and mDNS.
idf_component_register(
    SRCS "read_pico_net.c"
    INCLUDE_DIRS "include"
    REQUIRES
        esp_wifi
        esp_netif
        esp_event
        nvs_flash
        esp_timer
        mdns
)
