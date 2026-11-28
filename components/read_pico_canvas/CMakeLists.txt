# SPDX-FileCopyrightText: 2026 mindreset
# SPDX-License-Identifier: Apache-2.0
# 画布传输组件：STA 接入 + POST /image，渲染由调用方注入。
# Canvas transport: STA join + POST /image, with a caller-supplied render sink.
idf_component_register(
    SRCS "read_pico_canvas.c"
    INCLUDE_DIRS "include"
    REQUIRES
        read_pico_transfer
        esp_wifi
        esp_netif
        esp_event
        esp_http_server
        nvs_flash
        esp_timer
        espressif__cjson
)

# 只读复用传书组件的凭据头；只加私有包含路径，不改动该组件。
# Read-only reuse of the transfer credential header; a private include path only, no changes there.
target_include_directories(${COMPONENT_LIB} PRIVATE "${CMAKE_CURRENT_LIST_DIR}/../read_pico_transfer")
