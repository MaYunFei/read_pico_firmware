#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 mindreset
# SPDX-License-Identifier: Apache-2.0
# 中文：编译并启动本地虚拟小纸屏。产物只在 build/virtual-device。
# English: Build and start the local virtual Read Pico screen. Artifacts stay in build/virtual-device.
#
# 用法 / usage:
#   bash tools/run_listen_virtual_device.sh [--build-only] [--port 8080] [--font <ttf>] [--px 48]
set -euo pipefail

cd "$(dirname "$0")/.."
mkdir -p build/virtual-device

out=build/virtual-device/listen_virtual_device
flags=(
  -std=c11 -D_DEFAULT_SOURCE -Wall -Wextra -Werror -g -O2
  -Itools/virtual_device_stubs -Imain/book -Imain/ui -Imain/font
  -Icomponents/read_pico_listen/include
)
cc "${flags[@]}" \
  tools/listen_virtual_device.c \
  main/book/book_layout.c \
  components/read_pico_listen/listen_payload.c \
  main/ui/ui_kit.c \
  main/ui/datamatrix.c \
  -lz -pthread -o "$out"

build_only=0
args=()
for arg in "$@"; do
  case "$arg" in
    --build-only) build_only=1 ;;
    *) args+=("$arg") ;;
  esac
done

if [ "$build_only" -eq 1 ]; then
  echo "built $out"
  exit 0
fi

exec "$out" "${args[@]}"
