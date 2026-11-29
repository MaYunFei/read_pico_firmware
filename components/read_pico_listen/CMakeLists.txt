# SPDX-FileCopyrightText: 2026 mindreset
# SPDX-License-Identifier: Apache-2.0
# 听书传输组件：AP/STA 接入 + POST /listen/chapter + GET /state + WS /listen。
# Listen transport: AP/STA join + POST /listen/chapter + GET /state + WS /listen.
idf_component_register(
    SRCS "read_pico_listen.c" "listen_payload.c"
    INCLUDE_DIRS "include"
    REQUIRES
        read_pico_net
        esp_http_server
        esp_timer
        espressif__cjson
)
