#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 mindreset
# SPDX-License-Identifier: Apache-2.0
# 在仓库根目录运行；产物仅在 build。/ Run from the repository root; artifacts stay in build.
set -euo pipefail
mkdir -p build/listen-tests
flags=(-std=c11 -D_DEFAULT_SOURCE -Wall -Wextra -Werror -g -fsanitize=address,undefined -fno-omit-frame-pointer)
gcc "${flags[@]}" -Icomponents/read_pico_listen/include \
    tools/listen_host_test.c components/read_pico_listen/listen_payload.c \
    -o build/listen-tests/payload
build/listen-tests/payload
