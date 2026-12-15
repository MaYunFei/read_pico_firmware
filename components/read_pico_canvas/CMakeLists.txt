# SPDX-FileCopyrightText: 2026 mindreset
# SPDX-License-Identifier: Apache-2.0
# 画布传输组件：AP/STA 接入 + POST /image + 统一 GET /state + 字体入库 PUT /fonts，渲染由调用方注入。
# 听书组件挂到同一 HTTP 实例，故依赖 read_pico_listen；字体写入交给 read_pico_font_store。
# Canvas transport: AP/STA join + POST /image + unified GET /state + font intake PUT /fonts, with a caller-supplied render sink.
# The listen component attaches to the same HTTP instance, hence read_pico_listen; font writes go to read_pico_font_store.
idf_component_register(
    SRCS "read_pico_canvas.c"
    INCLUDE_DIRS "include"
    REQUIRES
        read_pico_net
        read_pico_listen
        read_pico_font_store
        read_pico_clock
        esp_http_server
        esp_timer
        espressif__cjson
)
