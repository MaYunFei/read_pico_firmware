# SPDX-FileCopyrightText: 2026 mindreset
# SPDX-License-Identifier: Apache-2.0
# 画布传输组件：AP/STA 接入 + POST /image + GET /state，渲染由调用方注入。
# Canvas transport: AP/STA join + POST /image + GET /state, with a caller-supplied render sink.
idf_component_register(
    SRCS "read_pico_canvas.c"
    INCLUDE_DIRS "include"
    REQUIRES
        read_pico_net
        esp_http_server
        esp_timer
        espressif__cjson
)
