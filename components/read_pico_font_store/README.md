# read_pico_font_store

<!--
SPDX-FileCopyrightText: 2026 mindreset
SPDX-License-Identifier: Apache-2.0
-->

中文：字体入库组件。只负责把一份 TTF / OTF 写进 TF 卡的字体目录或从目录里删掉一份，并报出卡上剩余与总容量。路由挂在画布页的 HTTP 服务上，所以设备停在「无线屏幕」时也能直接换字体。
English: Font intake. It writes one TTF / OTF into the card's font directory or removes one from it, and reports the card's free and total bytes. Its route rides on the canvas page's HTTP server, so a font can be replaced while the device sits on the Wireless screen.

## 职责边界 / Boundary

| 做 / Does | 不做 / Does not |
| --- | --- |
| `PUT /fonts?name=<name>[&overwrite=1]` 收一份字体，`DELETE /fonts?name=<name>` 删掉一份 / Accept one font over `PUT /fonts` and remove one over `DELETE /fonts` | 删书、清阅读进度、回滚多文件提交 / Delete books, clear reading progress or roll back a multi-file commit |
| 校验同源 Host、名字白名单、长度上限与卡上空间 / Check same-origin Host, name whitelist, length cap and card space | 决定界面上用哪个字体 / Choose which font the UI uses |
| 写 `<name>.part` 后改名成正式文件 / Write `<name>.part` and rename it into place | 解析字形、量字宽 / Decode glyphs or measure advances |
| 报 `/sdcard` 的剩余与总容量 / Report `/sdcard` free and total bytes | 挂载、格式化或重新挂载 TF 卡 / Mount, format or remount the TF card |
| 失败时删掉自己的 `.part` / Remove its own `.part` on failure | 碰 `read_pico_transfer` 的 books / fonts 暂存策略 / Touch the transfer page's books / fonts staging rules |

传书页（`read_pico_transfer`）有完整的 books / fonts 清理与回滚逻辑，那套逻辑与阅读进度绑定；这里刻意不复用它，也不改它。
The transfer page (`read_pico_transfer`) owns the books / fonts cleanup and rollback that are bound to reading progress; this component deliberately neither reuses nor changes it.

## 判定规则 / Rules

规则在 [`include/font_store_policy.h`](include/font_store_policy.h)，只用 libc，宿主测试与固件共用同一份判断。

The rules live in [`include/font_store_policy.h`](include/font_store_policy.h) with libc only, shared by host tests and firmware.

| 项 / Item | 规则 / Rule |
| --- | --- |
| 名字 / Name | 一层名字，扩展名 `.ttf` / `.otf`（大小写不敏感），≤ 120 字节；拒绝路径分隔符、`..`、前导点、控制字符与 FAT 非法字符 / one flat name with a `.ttf` / `.otf` suffix (case-insensitive), ≤ 120 bytes; separators, `..`, a leading dot, control bytes and FAT's illegal characters are refused |
| 长度 / Length | 空正文 `400`；> 32 MiB `413` / empty body `400`, over 32 MiB `413` |
| 空间 / Space | 剩余 < 正文 + 64 KiB 余量 → `507`，响应体给出 `needed` / `free` / free space below body + 64 KiB margin answers `507` with `needed` / `free` in the body |
| 覆盖 / Overwrite | 同名文件存在且没有 `overwrite=1` → `409` / an existing name without `overwrite=1` answers `409` |
| 同源 / Origin | `Host` 必须是设备自己的地址，否则 `403` / `Host` must be the device's own address, else `403` |
| 无卡 / No card | TF 不可用或建不了 `/sdcard/fonts` → `409` / no usable TF card answers `409` |
| 并发 / Concurrent | 已经有一份字体在接收时再发 → `409`，不会两份写同一个 `.part` / a second upload while one is in flight answers `409`, so two never write the same `.part` |
| 删除 / Delete | `DELETE /fonts?name=<name>` 只删 `fonts/` 里那份白名单名字；不存在 `404`，名字不合法或缺名 `400`，文件系统拒绝 `500` / `DELETE /fonts?name=<name>` removes only that whitelisted name inside `fonts/`; a missing font answers `404`, an illegal or missing name `400` and a refused file system `500` |

设备端字体目录是 `/sdcard/fonts`（`ttf_font` 的扫描路径之一）。当前固件的字体扫描只认 `.ttf`，`.otf` 会被存档但不会出现在字体列表里。
The device font directory is `/sdcard/fonts`, one of `ttf_font`'s scan paths. The current firmware font scan only accepts `.ttf`, so an uploaded `.otf` is stored but never listed.

## 接口 / API

```c
bool read_pico_font_store_ready(void);
bool read_pico_font_store_space(uint64_t* total, uint64_t* free_bytes);
uint64_t read_pico_font_store_free(void);
uint64_t read_pico_font_store_total(void);
esp_err_t read_pico_font_store_put(httpd_req_t* req);
esp_err_t read_pico_font_store_delete(httpd_req_t* req);
bool read_pico_font_store_request_name(httpd_req_t* req, char out[READ_PICO_FONT_STORE_NAME_MAX + 1]);
```

`read_pico_font_store_space()` 一次读出总容量与剩余字节，`/state` 用它避免两次扫描卡；`_free()` / `_total()` 是它的单项简写。
`read_pico_font_store_space()` reads total and free bytes in one pass and `/state` uses it to avoid two card scans; `_free()` / `_total()` are its single-value shorthands.

`read_pico_font_store_put()` 只在字体真的落盘后返回 `ESP_OK`；已经回给客户端的 4xx / 5xx 返回 `ESP_FAIL`，调用方据此决定是否通知页面。`ESP_FAIL` 会让 `esp_http_server` 关掉这条连接——错误响应本来就带 `Connection: close`，代价是每次失败多一行 `uri handler execution failed` 警告日志（传书页的 `wifi_response` 同样如此）。
`read_pico_font_store_put()` returns `ESP_OK` only after a font really landed; a 4xx / 5xx already answered returns `ESP_FAIL`, which is how the caller decides whether to notify the page. `ESP_FAIL` makes `esp_http_server` close the connection — error responses already carry `Connection: close`, and the cost is one `uri handler execution failed` warning per failure, exactly as the transfer page's `wifi_response` does.

`read_pico_font_store_delete()` 只在文件真的删掉后返回 `ESP_OK`；名字白名单不过（含缺名）回 `400`，文件不存在回 `404`，其余一律 `500`，已回给客户端，所以调用方不必再发应答。删除后不调 `on_font_stored`——那是入库回调。
`read_pico_font_store_delete()` returns `ESP_OK` only after the file is really gone; a name the whitelist refuses (including a missing one) answers `400`, a file that is not there `404` and anything else `500`, already sent to the client, so the caller never answers again. It does not call `on_font_stored` afterwards — that callback is for intake.
`read_pico_font_store_put()` returns `ESP_OK` only after a font really landed; a 4xx / 5xx already answered returns `ESP_FAIL`, which is how the caller decides whether to notify the page. `ESP_FAIL` makes `esp_http_server` close the connection — error responses already carry `Connection: close`, and the cost is one `uri handler execution failed` warning per failure, exactly as the transfer page's `wifi_response` does.

## 冻结 / Frozen

- 写与删都只限 `/sdcard/fonts` 一层的正式名字与自己的 `.part` / `.upload-backup` 临时名。/ Writes and deletes stay inside the flat `/sdcard/fonts` directory plus its own `.part` / `.upload-backup` scratch names.
- 不删书、不读或清阅读进度、不碰 WiFi 凭据。/ Never deletes books, reads or clears reading progress, or touches WiFi credentials.
- 不挂载、格式化或重新挂载 TF 卡；卡不可用时只报 `409`。/ Never mounts, formats or remounts the card; an unusable card only answers `409`.
- 单次正文上限 32 MiB，与传书页字体上限一致。/ Bodies stay at or below 32 MiB, matching the transfer page's font limit.
