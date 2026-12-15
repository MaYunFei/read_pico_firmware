/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：时钟快照接收组件。挂到画布页共享的 HTTP 实例上提供 `POST /clock`，
 * 解析 JSON 快照并保存最新一份、计数、通知宿主；不绘制、不写存储、不联网。
 *
 * English: Clock snapshot intake. Attaches to the canvas page's shared HTTP
 * instance and serves `POST /clock`: parses the JSON snapshot, keeps the latest
 * copy, counts frames and notifies the host. It never draws, writes storage or
 * touches networking.
 *
 * 冻结：不绘制、不写存储、不联网、不做持久化。
 * Frozen: No drawing, no storage writes, no networking, no persistence.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "clock_payload.h"
#include "esp_err.h"
#include "esp_http_server.h"

#ifdef __cplusplus
extern "C" {
#endif

/// `POST /clock` 请求体上限 / Request body limit for `POST /clock`.
#define READ_PICO_CLOCK_MAX_BODY 8192u

/// 新快照接受后调用（HTTP 任务内，回调只能置标志/发通知，不得绘制/睡眠）。
/// Called after a new snapshot is accepted (in the HTTP task; set flags or notify only, never draw or sleep).
typedef void (*read_pico_clock_update_cb_t)(void* ctx);

/// 挂载配置 / Attach configuration.
typedef struct {
    read_pico_clock_update_cb_t on_update; ///< 可空 / optional
    void* ctx;                             ///< 原样回传 / passed through
} read_pico_clock_cfg_t;

/// 状态快照 / Status snapshot.
typedef struct {
    bool started;          ///< 已挂到 HTTP / attached to an HTTP server
    unsigned frames;       ///< 已接受快照数 / accepted snapshots
    unsigned failures;     ///< 被拒请求数 / rejected requests
    esp_err_t last_error;  ///< 最近错误 / last error
    int64_t last_accept_ms;///< 最近接受的开机毫秒数，0 表示没有 / boot ms of last accept, 0 if none
} read_pico_clock_status_t;

/// 挂到宿主已启动的 HTTP 实例上并注册 `POST /clock`。不起网络、不建 server。
/// 已挂返回 `ESP_ERR_INVALID_STATE`，server 为空返回 `ESP_ERR_INVALID_ARG`；
/// `cfg` 可为空，等价于不注册回调。
/// Attach to a host's running HTTP instance and register `POST /clock`; starts no
/// network and no server. Already attached returns `ESP_ERR_INVALID_STATE`, a null
/// server returns `ESP_ERR_INVALID_ARG`; `cfg` may be null for no callback.
esp_err_t read_pico_clock_attach_http(httpd_handle_t server, const read_pico_clock_cfg_t* cfg);

/// 注销 `/clock` 并清 started；不碰网络，可重复调用。
/// Unregister `/clock` and clear started; leaves networking alone, repeatable.
void read_pico_clock_detach_http(void);

/// 复制最新快照到 `out`；无快照或 `out` 为空返回 false。
/// Copy the latest snapshot into `out`; false when none exists or `out` is null.
bool read_pico_clock_get(clock_payload_t* out);

/// 跨任务复制一致状态快照。/ Copy a consistent status snapshot across tasks.
void read_pico_clock_get_status(read_pico_clock_status_t* out);

#ifdef __cplusplus
}
#endif
