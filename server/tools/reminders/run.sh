#!/bin/bash
#
# SPDX-FileCopyrightText: 2026 mindreset
# SPDX-License-Identifier: Apache-2.0
#
# 中文：launchd 每 5 分钟调一次：跑 collector.jxa 拿到任务快照，POST 到服务器的 /api/tasks。
# 本文件只调度与转发，不解析提醒事项、不改 collectedAt、不打印口令；--dry-run 只打印不发送。
#
# English: Called by launchd every five minutes: runs collector.jxa for a task snapshot and POSTs
# it to the server's /api/tasks. This file only dispatches and forwards: it does not parse
# Reminders, does not rewrite collectedAt, and never prints the password. --dry-run prints only.
#
# 冻结：口令可选（有 ~/.config/readpico/server-password 才带 -u）；缺文件不是错误。
# Frozen: The password is optional (only a present ~/.config/readpico/server-password adds -u); a
# missing file is not an error.

set -u

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COLLECTOR="$SELF_DIR/collector.jxa"
SERVER="${READPICO_SERVER:-http://127.0.0.1:8080}"
PASSWORD_FILE="${READPICO_PASSWORD_FILE:-$HOME/.config/readpico/server-password}"

usage() {
  # 一行用法，参数不认识时原样打到 stderr。/ One usage line, on stderr when an argument is rejected.
  echo "用法 / usage: run.sh [--dry-run]"
}

dry_run=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) dry_run=1 ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      echo "未知参数 / unknown argument: $1" >&2
      usage >&2
      exit 64
      ;;
  esac
  shift
done

# 采集结果先落临时文件：失败时要把 error JSON 原样交出去，成功时既要发送又要数条目。
# The snapshot goes to a temp file first: a failure hands the error JSON back unchanged, and a
# success both posts it and counts its items.
payload="$(mktemp "${TMPDIR:-/tmp}/readpico-reminders.XXXXXX")" || {
  echo "无法创建临时文件 / cannot create a temp file" >&2
  exit 1
}
trap 'rm -f "$payload"' EXIT

osascript -l JavaScript "$COLLECTOR" >"$payload"
collector_status=$?
if [ "$collector_status" -ne 0 ]; then
  # collector 已经把原因写进 stdout 的 error 字段，这里不添油加醋，只把退出码传下去。
  # The collector already put the reason in the error field; pass both through unchanged.
  cat "$payload"
  exit "$collector_status"
fi

if [ "$dry_run" -eq 1 ]; then
  cat "$payload"
  exit 0
fi

# 条目数：优先 python3，缺席时退回数 "done":false（collector 输出是紧凑 JSON，一比一）。
# Item count: python3 when present, else the number of "done":false occurrences in the compact JSON.
count="$(python3 -c 'import json, sys; print(len(json.load(sys.stdin).get("items") or []))' <"$payload" 2>/dev/null)"
if [ -z "$count" ]; then
  count="$(grep -o '"done":false' "$payload" | wc -l | tr -d ' ')"
fi

# 口令只从文件读，且只在非空时加 -u；现网部署没有口令文件。
# The password comes from the file only and adds -u only when non-empty; the live deployment has none.
password=""
if [ -s "$PASSWORD_FILE" ]; then
  password="$(tr -d '\r\n' <"$PASSWORD_FILE")"
fi

post() {
  # 响应体丢掉，stdout 只留最后那行摘要；网络层错误仍由 -sS 打到 stderr。
  # The response body is discarded so stdout keeps the one summary line; -sS still puts transport
  # errors on stderr.
  curl -sS -X POST "$SERVER/api/tasks" -H 'Content-Type: application/json' "$@" --data-binary @- -o /dev/null
}

if [ -n "$password" ]; then
  post -u "readpico:$password" <"$payload"
else
  post <"$payload"
fi
curl_status=$?
if [ "$curl_status" -ne 0 ]; then
  echo "POST 失败，curl 退出码 $curl_status / POST failed, curl exit code $curl_status" >&2
  exit "$curl_status"
fi

echo "posted $count items -> $SERVER/api/tasks"
