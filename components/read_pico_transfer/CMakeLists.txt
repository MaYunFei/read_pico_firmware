# SPDX-FileCopyrightText: 2026 mindreset
# SPDX-License-Identifier: Apache-2.0
# 独立传书组件与嵌入页面；网络与凭据来自 read_pico_net。/ Transfer component and embedded page; networking and credentials come from read_pico_net.
idf_component_register(SRCS "read_pico_transfer.c"
    INCLUDE_DIRS "include"
    REQUIRES read_pico_net read_pico_search esp_http_server fatfs esp_timer espressif__cjson
    EMBED_TXTFILES "upload.html")
