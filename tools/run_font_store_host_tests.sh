#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 mindreset
# SPDX-License-Identifier: Apache-2.0
# 在仓库根目录运行；产物仅在 build。/ Run from the repository root; artifacts stay in build.
# 字体入库规则是纯函数，不需要 ESP-IDF。/ The font-intake rules are pure functions; no ESP-IDF needed.
set -euo pipefail
mkdir -p build/font-store-tests
flags=(-std=c11 -D_DEFAULT_SOURCE -Wall -Wextra -Werror -g -fsanitize=address,undefined -fno-omit-frame-pointer
    -Icomponents/read_pico_font_store/include)
gcc "${flags[@]}" tools/font_store_host_test.c -o build/font-store-tests/policy
build/font-store-tests/policy
