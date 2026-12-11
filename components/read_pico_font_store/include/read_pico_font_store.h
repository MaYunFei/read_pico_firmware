/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：字体入库组件。只负责把一份 TTF / OTF 写进 TF 卡的字体目录，并报出卡上
 * 空间。路由挂在画布页的 HTTP 服务上，因此设备停在「无线屏幕」时也能换字体。
 * 书本、阅读进度、清理与回滚都不在这里（那是 read_pico_transfer 的边界）。
 *
 * English: Font intake. It only writes one TTF / OTF into the card's font directory and
 * reports the card's free and total bytes. Its route rides on the canvas page's HTTP
 * server, so a font can be replaced while the device sits on the Wireless screen.
 * Books, reading progress, cleanup and rollback live elsewhere (that is
 * read_pico_transfer's boundary).
 *
 * 冻结：只写 `READ_PICO_FONT_STORE_DIR` 一层，只碰 `.part` / `.upload-backup` 临时名；
 * 不删书、不读阅读进度、不改已保存的 WiFi 凭据。
 * Frozen: Writes the single flat `READ_PICO_FONT_STORE_DIR` directory and its own
 * `.part` / `.upload-backup` scratch names only; never deletes books, reads reading
 * progress or writes saved WiFi credentials.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

#include "esp_err.h"
#include "esp_http_server.h"
#include "font_store_policy.h"

#ifdef __cplusplus
extern "C" {
#endif

/// 设备端字体扫描用的 TF 目录。/ TF directory the device font scan reads.
#define READ_PICO_FONT_STORE_DIR "/sdcard/fonts"

/// TF 可用且字体目录可建。/ TF card usable and the font directory creatable.
bool read_pico_font_store_ready(void);
/// 一次读出总容量与剩余字节；`/state` 用它避免两次扫描。TF 不可用时置 0 并返回 false。
/// Read total and free bytes in one pass; `/state` uses it to avoid two scans. Both are 0
/// and the result is false when no TF card is usable.
bool read_pico_font_store_space(uint64_t* total, uint64_t* free_bytes);
/// 卡上剩余字节；TF 不可用时为 0。/ Free bytes on the card; 0 when no TF card is usable.
uint64_t read_pico_font_store_free(void);
/// 卡上总字节；TF 不可用时为 0。/ Total bytes on the card; 0 when no TF card is usable.
uint64_t read_pico_font_store_total(void);
/// 处理 `PUT /fonts?name=<name>[&overwrite=1]`。只有字体真的落盘才返回 `ESP_OK`；
/// 其余情况（含已经回给客户端的 4xx / 5xx）一律返回别的值。
/// Serves `PUT /fonts?name=<name>[&overwrite=1]`. Only a font that really landed returns
/// `ESP_OK`; everything else, including a 4xx / 5xx already answered, returns another value.
esp_err_t read_pico_font_store_put(httpd_req_t* req);
/// 取请求里的字体名（已百分号解码）。失败返回 false，`out` 内容无意义。
/// The request's font name, percent-decoded. False on failure, and `out` is then meaningless.
bool read_pico_font_store_request_name(httpd_req_t* req, char out[READ_PICO_FONT_STORE_NAME_MAX + 1]);

#ifdef __cplusplus
}
#endif
