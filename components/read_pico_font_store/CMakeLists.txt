# SPDX-FileCopyrightText: 2026 mindreset
# SPDX-License-Identifier: Apache-2.0
# 字体入库组件：PUT /fonts 写 TF 卡的字体目录，报卡上空间。路由挂在调用方的 HTTP 实例上。
# Font intake: PUT /fonts writes the card's font directory and reports card space.
# The route rides on the caller's HTTP instance.
idf_component_register(
    SRCS "read_pico_font_store.c"
    INCLUDE_DIRS "include"
    REQUIRES
        read_pico_net
        esp_http_server
        esp_timer
        fatfs
)
