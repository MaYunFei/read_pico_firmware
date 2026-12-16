#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 mindreset
# SPDX-License-Identifier: Apache-2.0
# 中文：从仓库根一条命令跑完全部宿主测试脚本，逐条打印 PASS/FAIL/SKIP 与汇总行；任何 FAIL 退出 1。
# English: Run every host test script from the repository root in one command, printing PASS/FAIL/SKIP per suite plus a summary line; exit 1 on any FAIL.
#
# 冻结：只跑 tools/ 下的脚本，不烧录、不连真机、产物只落 build/。
# Frozen: Runs only scripts under tools/; never flashes, never touches real hardware, artifacts stay under build/.
set -euo pipefail
cd "$(dirname "$0")/.."

# 默认套件清单，顺序固定。/ Default suite list, fixed order.
default_suites=(
  run_book_host_tests.sh
  run_book_management_tests.sh
  run_epub_host_tests.sh
  run_app_loop_host_tests.sh
  run_display_host_test.sh
  run_canvas_host_tests.sh
  run_font_store_host_tests.sh
  run_listen_host_tests.sh
  run_wifi_qr_host_test.sh
)

# 虚拟小纸屏是手动启动的设备，不是测试。/ The virtual Read Pico screen is a manual device, not a test.
skip_suite=run_listen_virtual_device.sh

# 无参数跑全部；有参数只跑名单里的，先校验再执行，避免跑一半才报错。
# No args runs all; args filter the list, validated before running anything so a bad arg fails early.
suites=()
if [ $# -eq 0 ]; then
  suites=("${default_suites[@]}")
else
  for arg in "$@"; do
    case "$arg" in
      *.sh) cand="$arg" ;;
      *) cand="$arg.sh" ;;
    esac
    known=0
    for s in "${default_suites[@]}"; do
      if [ "$s" = "$cand" ]; then
        known=1
        break
      fi
    done
    if [ "$known" -ne 1 ]; then
      echo "unknown suite: $arg (expected one of: ${default_suites[*]})" >&2
      exit 2
    fi
    suites+=("$cand")
  done
fi

mkdir -p build/host-test-logs

pass=0
failed=()
for suite in "${suites[@]}"; do
  name="tools/$suite"
  log="build/host-test-logs/${suite%.sh}.log"
  if [ ! -f "$name" ]; then
    # 清单与磁盘不一致必须报警，记 FAIL 而不是 SKIP。/ A list/disk mismatch must alarm as FAIL, not SKIP.
    echo "FAIL $suite (missing script)"
    failed+=("$suite")
    continue
  fi
  if bash "$name" >"$log" 2>&1; then
    echo "PASS $suite"
    pass=$((pass + 1))
  else
    echo "FAIL $suite (log: $log)"
    failed+=("$suite")
  fi
done

# 无参数或有参数都照打这条。/ Print this line whether args were given or not.
echo "SKIP $skip_suite (interactive device, not a test)"

fail=${#failed[@]}
echo "SUMMARY pass=$pass fail=$fail skip=1"
if [ "$fail" -gt 0 ]; then
  echo "FAILED: ${failed[*]}"
  exit 1
fi
echo "ALL-HOST-TESTS-PASS"
