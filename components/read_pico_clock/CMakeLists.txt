# SPDX-FileCopyrightText: 2026 mindreset
# SPDX-License-Identifier: Apache-2.0
# 时钟快照接收组件：POST /clock 注册、解析快照并保存最新一份。
# Clock snapshot intake: registers POST /clock, parses snapshots and keeps the latest.
idf_component_register(
    SRCS "read_pico_clock.c" "clock_payload.c"
    INCLUDE_DIRS "include"
    REQUIRES esp_http_server esp_timer espressif__cjson
)
