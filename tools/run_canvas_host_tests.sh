#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 mindreset
# SPDX-License-Identifier: Apache-2.0
# 在仓库根目录运行；产物仅在 build。/ Run from the repository root; artifacts stay in build.
set -euo pipefail
mkdir -p build/canvas-tests
flags=(-std=c11 -D_DEFAULT_SOURCE -Wall -Wextra -Werror -g -fsanitize=address,undefined -fno-omit-frame-pointer -Imain/canvas)
gcc "${flags[@]}" tools/canvas_host_test.c main/canvas/canvas_convert.c -o build/canvas-tests/convert
build/canvas-tests/convert
gcc "${flags[@]}" tools/canvas_charge_policy_host_test.c -o build/canvas-tests/charge_policy
build/canvas-tests/charge_policy
