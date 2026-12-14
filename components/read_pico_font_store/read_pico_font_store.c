/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：字体入库实现。处理 `PUT /fonts`：校验 Host 同源、字体名白名单、长度上限与
 * 卡上空间，正文写进 `<name>.part` 后改名为正式文件；同名覆盖必须先带 `overwrite=1`。
 * `DELETE /fonts` 同构：取名字、过白名单、动文件、映射状态码。
 * 判定规则在 font_store_policy.h，那里没有 ESP 依赖，宿主测试和固件共用。
 *
 * English: Font intake. It serves `PUT /fonts`: same-origin Host check, name whitelist,
 * length cap and card space, then the body goes into `<name>.part` and is renamed into
 * place; replacing an existing name needs `overwrite=1`. `DELETE /fonts` has the same shape:
 * take the name, pass the whitelist, touch the file, map the status. The rules live in
 * font_store_policy.h with no ESP dependency, shared by host tests and firmware.
 *
 * 冻结：写与删都只限 `/sdcard/fonts` 一层；失败必须删掉自己的 `.part`，不留垃圾；
 * 不碰书、阅读进度与 WiFi 凭据。
 * Frozen: Writes and deletes stay in the flat `/sdcard/fonts` directory only; a failure must
 * remove its own `.part` and leave no junk; never touches books, reading progress or WiFi
 * credentials.
 */

#include "read_pico_font_store.h"

#include <errno.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>

#include "esp_log.h"
#include "esp_timer.h"
#include "esp_vfs_fat.h"
#include "read_pico_net.h"

static const char* TAG = "font_store";

// 接收块大小；栈上缓冲，HTTP 任务同时服务多个连接也不会互相踩。
// Receive chunk size; a stack buffer, so concurrent HTTP connections cannot trample it.
#define FONT_STORE_CHUNK 4096
// 一次上传的总时长上限；16 MiB 在正常 WiFi 下远小于这个数。
// Total time budget for one upload; 16 MiB over normal WiFi is far below it.
#define FONT_STORE_RECEIVE_MS 120000

/* ---- 卡上空间 / Card space ---- */

static bool sd_info(uint64_t* total, uint64_t* free_bytes) {
    uint64_t capacity = 0, available = 0;
    if (total != NULL) *total = 0;
    if (free_bytes != NULL) *free_bytes = 0;
    if (esp_vfs_fat_info("/sdcard", &capacity, &available) != ESP_OK) return false;
    if (total != NULL) *total = capacity;
    if (free_bytes != NULL) *free_bytes = available;
    return true;
}

bool read_pico_font_store_space(uint64_t* total, uint64_t* free_bytes) {
    return sd_info(total, free_bytes);
}

bool read_pico_font_store_ready(void) {
    if (!sd_info(NULL, NULL)) return false;
    struct stat st;
    if (mkdir(READ_PICO_FONT_STORE_DIR, 0755) != 0 && errno != EEXIST) {
        ESP_LOGW(TAG, "mkdir %s: %d", READ_PICO_FONT_STORE_DIR, errno);
        return false;
    }
    return stat(READ_PICO_FONT_STORE_DIR, &st) == 0 && S_ISDIR(st.st_mode);
}

uint64_t read_pico_font_store_free(void) {
    uint64_t free_bytes = 0;
    return sd_info(NULL, &free_bytes) ? free_bytes : 0;
}

uint64_t read_pico_font_store_total(void) {
    uint64_t total = 0;
    return sd_info(&total, NULL) ? total : 0;
}

/* ---- 请求 / Request ---- */

// 非 200 一律返回 ESP_FAIL，调用方只把 ESP_OK 当成“已落盘”。
// Anything but 200 returns ESP_FAIL; callers read only ESP_OK as "landed".
static esp_err_t respond(httpd_req_t* req, const char* status, const char* body) {
    httpd_resp_set_status(req, status);
    httpd_resp_set_type(req, "application/json; charset=utf-8");
    httpd_resp_set_hdr(req, "Cache-Control", "no-store");
    httpd_resp_set_hdr(req, "Connection", "close");
    esp_err_t err = httpd_resp_sendstr(req, body);
    if (err != ESP_OK) return err;
    return strcmp(status, "200 OK") == 0 ? ESP_OK : ESP_FAIL;
}

// 与传书页的 management_request 同规则：Host 必须是设备自己的地址，跨站写入回 403。
// Same rule as the transfer page's management_request: Host must be the device's own
// address, so a cross-site write answers 403.
static bool same_origin(httpd_req_t* req) {
    read_pico_net_status_t status;
    read_pico_net_get_status(&status);
    if (!status.network_ready || strncmp(status.url, "http://", 7) != 0) return false;
    char host[64] = {0}, host_port[72];
    if (httpd_req_get_hdr_value_str(req, "Host", host, sizeof(host)) != ESP_OK) return false;
    snprintf(host_port, sizeof(host_port), "%.56s:80", status.url + 7);
    return strcmp(host, status.url + 7) == 0 || strcmp(host, host_port) == 0;
}

// 解析查询串里的 name 与 overwrite。缺 name 或解码失败返回 false。
// Parse `name` and `overwrite` from the query string; a missing name or a failed decode is false.
static bool query_params(httpd_req_t* req, char* name, size_t cap, bool* overwrite) {
    char query[512], encoded[3 * READ_PICO_FONT_STORE_NAME_MAX + 4];
    if (name != NULL) name[0] = 0;
    if (overwrite != NULL) *overwrite = false;
    if (httpd_req_get_url_query_str(req, query, sizeof(query)) != ESP_OK) return false;
    if (httpd_query_key_value(query, "name", encoded, sizeof(encoded)) != ESP_OK) return false;
    if (name != NULL && !read_pico_font_store_decode(encoded, name, cap)) return false;
    char replace[8];
    if (overwrite != NULL)
        *overwrite = httpd_query_key_value(query, "overwrite", replace, sizeof(replace)) == ESP_OK &&
            strcmp(replace, "1") == 0;
    return true;
}

bool read_pico_font_store_request_name(httpd_req_t* req, char out[READ_PICO_FONT_STORE_NAME_MAX + 1]) {
    if (req == NULL) return false;
    char name[READ_PICO_FONT_STORE_NAME_MAX + 1];
    if (!query_params(req, name, sizeof(name), NULL)) return false;
    if (read_pico_font_store_check_name(name) != READ_PICO_FONT_STORE_ACCEPT) return false;
    memcpy(out, name, sizeof(name));
    return true;
}

// 覆盖同名文件：FatFs 的 rename 不保证替换旧文件，先把旧文件挪到 .upload-backup，
// 新文件就位后删掉备份；任何一步失败都把旧文件挪回，目录里始终留一份可用字体。
// Overwriting a name: FatFs rename does not reliably replace, so the old file moves to
// .upload-backup, the new one takes its place and the backup is dropped; any failure moves
// the old file back so the directory always keeps one usable font.
static int commit_file(const char* part, const char* path) {
    if (rename(part, path) == 0) return 0;
    if (errno != EEXIST && errno != EACCES) return -1;
    struct stat st;
    if (stat(path, &st) != 0 || !S_ISREG(st.st_mode)) return -1;
    char backup[320];
    if (snprintf(backup, sizeof(backup), "%s.upload-backup", path) >= (int)sizeof(backup)) return -1;
    if (stat(backup, &st) == 0 || errno != ENOENT) return -1;
    if (rename(path, backup) != 0) return -1;
    if (rename(part, path) != 0) {
        rename(backup, path);
        return -1;
    }
    // 备份删不掉只会留下一个多余文件，新字体已经可用。
    // A backup that cannot be removed only leaves one extra file; the new font is already in use.
    if (remove(backup) != 0) ESP_LOGW(TAG, "backup remains: %s", backup);
    return 0;
}

/* ---- 接收 / Receiving ---- */

// 一次只收一份字体：两个请求同时写同一个 .part 会互相截断，落下一份坏字体。
// One font at a time: two requests writing the same .part would truncate each other and
// leave a broken font on the card.
static bool s_receiving;

static bool claim_receiver(void) { return !__atomic_test_and_set(&s_receiving, __ATOMIC_ACQUIRE); }

static void release_receiver(void) { __atomic_clear(&s_receiving, __ATOMIC_RELEASE); }

// 把正文写进 part；返回 HTTP 状态码，0 表示写完。/ Stream the body into part; returns an HTTP status, 0 when done.
static int receive_file(httpd_req_t* req, const char* part, size_t total) {
    // 上次中断留下的片段先删，失败时不会多出第二个垃圾。
    // Drop an interrupted leftover first so a failure cannot leave a second piece of junk.
    remove(part);
    FILE* f = fopen(part, "wb");
    if (f == NULL) {
        ESP_LOGW(TAG, "open %s: %d", part, errno);
        return 507;
    }
    const int64_t deadline = esp_timer_get_time() / 1000 + FONT_STORE_RECEIVE_MS;
    int status = 0;
    size_t done = 0;
    char chunk[FONT_STORE_CHUNK];
    while (done < total) {
        const size_t want = total - done < sizeof(chunk) ? total - done : sizeof(chunk);
        const int got = httpd_req_recv(req, chunk, want);
        if (got == HTTPD_SOCK_ERR_TIMEOUT) {
            if (esp_timer_get_time() / 1000 < deadline) continue;
            status = 408;
            break;
        }
        if (got <= 0) {
            status = 408;
            break;
        }
        if (fwrite(chunk, 1, (size_t)got, f) != (size_t)got) {
            status = 507;
            break;
        }
        done += (size_t)got;
    }
    if (fclose(f) != 0 && status == 0) status = 507;
    return status;
}

esp_err_t read_pico_font_store_put(httpd_req_t* req) {
    if (req == NULL) return ESP_ERR_INVALID_ARG;
    if (req->method != HTTP_PUT) return respond(req, "405 Method Not Allowed", "{\"error\":\"只接受 PUT\"}");
    if (!same_origin(req)) return respond(req, "403 Forbidden", "{\"error\":\"请从设备显示的地址上传字体\"}");

    char name[READ_PICO_FONT_STORE_NAME_MAX + 1] = {0};
    bool overwrite = false;
    if (!query_params(req, name, sizeof(name), &overwrite))
        return respond(req, "400 Bad Request", "{\"error\":\"缺少字体名 name\"}");
    if (read_pico_font_store_check_name(name) != READ_PICO_FONT_STORE_ACCEPT)
        return respond(req, "400 Bad Request", "{\"error\":\"字体名不合法：只要一层名字，扩展名 .ttf 或 .otf\"}");
    if (!read_pico_font_store_ready())
        return respond(req, "409 Conflict", "{\"error\":\"字体需要 TF 卡，请插入后重试\"}");

    const size_t total = req->content_len;
    const uint64_t available = read_pico_font_store_free();
    switch (read_pico_font_store_check_space(total, available)) {
        case READ_PICO_FONT_STORE_ACCEPT:
            break;
        case READ_PICO_FONT_STORE_TOO_LARGE: {
            char body[128];
            snprintf(body, sizeof(body), "{\"error\":\"字体超过上限\",\"limit\":%u}",
                     (unsigned)READ_PICO_FONT_STORE_MAX_BYTES);
            return respond(req, "413 Content Too Large", body);
        }
        case READ_PICO_FONT_STORE_NO_SPACE: {
            // 正文带上需要与剩余的字节数，配套端不必再算一遍。
            // The body carries the needed and remaining bytes so the companion need not recompute them.
            char body[160];
            snprintf(body, sizeof(body), "{\"error\":\"卡上空间不足\",\"needed\":%llu,\"free\":%llu}",
                     (unsigned long long)((uint64_t)total + READ_PICO_FONT_STORE_MARGIN_BYTES),
                     (unsigned long long)available);
            return respond(req, "507 Insufficient Storage", body);
        }
        default:
            return respond(req, "400 Bad Request", "{\"error\":\"字体正文长度无效\"}");
    }

    char path[288], part[296];
    if (snprintf(path, sizeof(path), "%s/%s", READ_PICO_FONT_STORE_DIR, name) >= (int)sizeof(path) ||
        snprintf(part, sizeof(part), "%s.part", path) >= (int)sizeof(part))
        return respond(req, "400 Bad Request", "{\"error\":\"字体名过长\"}");

    // 同名文件需显式覆盖：上传一份同样的名字是常见误操作，先问一声。
    // Replacing a name needs an explicit flag: re-sending the same name is a common mistake.
    struct stat st;
    if (!overwrite && stat(path, &st) == 0)
        return respond(req, "409 Conflict", "{\"error\":\"同名字体已存在，需带 overwrite=1\"}");

    if (!claim_receiver())
        return respond(req, "409 Conflict", "{\"error\":\"正在接收另一份字体，请稍后重试\"}");
    const int status = receive_file(req, part, total);
    const bool committed = status == 0 && commit_file(part, path) == 0;
    release_receiver();
    if (!committed) {
        remove(part);
        ESP_LOGW(TAG, "font write failed name=%s status=%d", name, status);
        if (status == 408) return respond(req, "408 Request Timeout", "{\"error\":\"接收超时，字体未保存\"}");
        if (status != 0)
            return respond(req, "507 Insufficient Storage", "{\"error\":\"写入字体失败，卡上未保存\"}");
        return respond(req, "507 Insufficient Storage", "{\"error\":\"字体改名失败，卡上未保存\"}");
    }

    ESP_LOGI(TAG, "font stored name=%s bytes=%u", name, (unsigned)total);
    char body[288];
    snprintf(body, sizeof(body), "{\"ok\":true,\"name\":\"%s\",\"bytes\":%u}", name, (unsigned)total);
    return respond(req, "200 OK", body);
}

esp_err_t read_pico_font_store_delete(httpd_req_t* req) {
    if (req == NULL) return ESP_ERR_INVALID_ARG;
    if (req->method != HTTP_DELETE) return respond(req, "405 Method Not Allowed", "{\"error\":\"只接受 DELETE\"}");
    // 删这一层的文件，与写一样只认设备自己的地址：跨站删除回 403。
    // Removing a file in that layer takes the same Host rule as writing: a cross-site delete answers 403.
    if (!same_origin(req)) return respond(req, "403 Forbidden", "{\"error\":\"请从设备显示的地址删除字体\"}");

    char name[READ_PICO_FONT_STORE_NAME_MAX + 1] = {0};
    // request_name() 已经内含 check_name()：缺名字与名字不合法都是 400。
    // request_name() already runs check_name(), so a missing and an illegal name are both 400.
    if (!read_pico_font_store_request_name(req, name))
        return respond(req, "400 Bad Request", "{\"error\":\"缺少字体名 name 或名字不合法\"}");

    char path[288];
    if (snprintf(path, sizeof(path), "%s/%s", READ_PICO_FONT_STORE_DIR, name) >= (int)sizeof(path))
        return respond(req, "400 Bad Request", "{\"error\":\"字体名过长\"}");

    // remove() 之后立刻取 errno，中间不插别的 libc 调用。
    // Take errno right after remove(), with no other libc call in between.
    const read_pico_font_store_verdict_t verdict = read_pico_font_store_remove_verdict(remove(path));
    if (verdict == READ_PICO_FONT_STORE_NOT_FOUND) {
        ESP_LOGW(TAG, "font missing name=%s", name);
        return respond(req, "404 Not Found", "{\"error\":\"卡上没有这份字体\"}");
    }
    if (verdict != READ_PICO_FONT_STORE_ACCEPT) {
        ESP_LOGW(TAG, "font delete failed name=%s", name);
        return respond(req, "500 Internal Server Error", "{\"error\":\"删除字体失败，卡上未改动\"}");
    }

    ESP_LOGI(TAG, "font deleted name=%s", name);
    char body[288];
    snprintf(body, sizeof(body), "{\"ok\":true,\"name\":\"%s\"}", name);
    return respond(req, "200 OK", body);
}
