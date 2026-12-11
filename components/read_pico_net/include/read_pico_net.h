/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：公共网络组件。持有 WiFi 凭据、AP/STA 生命周期、有界重连、扫描与配网，
 * 并在取得网络后注册 mDNS。传书页与画布页共用这一份网络实现。
 *
 * English: Shared networking. Owns WiFi credentials, the AP/STA lifecycle, bounded
 * retries, scanning and provisioning, and registers mDNS once the network is up.
 * The transfer page and the canvas page share this one implementation.
 *
 * 冻结：不提供 HTTP 服务、不访问显示或文件系统；凭据永不写入公开状态或日志。
 * Frozen: No HTTP server, no display or file system access; credentials never reach public status or logs.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "esp_err.h"
#include "read_pico_net_scan.h"

#ifdef __cplusplus
extern "C" {
#endif

/// 热点口令 / Hotspot passphrase.
#define READ_PICO_NET_AP_PASSWORD "readpico"
/// 热点默认地址 / Hotspot default address.
#define READ_PICO_NET_AP_URL "http://192.168.4.1"
/// mDNS 主机名，完整名为 readpico.local。/ mDNS host label; the full name is readpico.local.
#define READ_PICO_NET_HOSTNAME "readpico"
/// 服务发现类型 / Service discovery type.
#define READ_PICO_NET_SERVICE_TYPE "_readpico"
#define READ_PICO_NET_SERVICE_PROTO "_tcp"

/// 接入模式 / Join mode.
typedef enum {
    READ_PICO_NET_MODE_AP = 0, ///< 设备热点 / Device hotspot
    READ_PICO_NET_MODE_STA,    ///< 已保存的 WiFi / Saved WiFi
} read_pico_net_mode_t;

/// 跨任务一致的状态快照。/ Consistent status snapshot across tasks.
typedef struct {
    read_pico_net_mode_t mode; ///< 当前模式 / Current mode
    bool started;              ///< 网络已启动 / Network started
    bool network_ready;        ///< 已可使用 / Usable
    bool wifi_configured;      ///< 存在已保存凭据 / Saved credentials exist
    bool mdns_started;         ///< mDNS 已注册 / mDNS registered
    bool sta_failed;           ///< 本轮重连已放弃 / This retry round gave up
    char ssid[33];             ///< 热点名，STA 模式为空 / Hotspot name, empty in STA
    char wifi_ssid[33];        ///< 已保存网络名 / Saved network name
    char ip[16];               ///< 点分地址，未联网为空 / Dotted address, empty when offline
    char url[64];              ///< 可直接访问的地址 / Reachable base URL
    unsigned sta_count;        ///< 热点客户端数 / Hotspot client count
    esp_err_t last_error;      ///< 最近错误 / Last error
} read_pico_net_status_t;

typedef struct {
    read_pico_net_mode_t mode;      ///< 必需 / Required
    const char* hostname;           ///< 空表示 READ_PICO_NET_HOSTNAME / NULL means READ_PICO_NET_HOSTNAME
    const char* service_instance;   ///< 空表示按 MAC 生成 / NULL derives the name from the MAC
} read_pico_net_cfg_t;

/// 启动所选模式。STA 未配置返回 ESP_ERR_NOT_FOUND；热点总是可用。
/// Start the chosen mode. STA returns ESP_ERR_NOT_FOUND when unprovisioned; the hotspot always starts.
esp_err_t read_pico_net_start(const read_pico_net_cfg_t* cfg);
/// 关闭 mDNS 与网络；可重复调用，不碰已保存凭据。/ Stop mDNS and the network; repeatable and never touches saved credentials.
void read_pico_net_stop(void);
/// 网络是否已启动。/ Whether the network is running.
bool read_pico_net_running(void);
/// 驱动有界重连；由当前页每轮调用。/ Drive bounded retries; called each tick by the current page.
void read_pico_net_service_poll(void);
/// 切 WiFi 省电档。max_modem 为真时用 WIFI_PS_MAX_MODEM（beacon 之间睡，DTIM 缓存的帧照收），
/// 为假时回 IDF 默认的 WIFI_PS_MIN_MODEM。网络未启动时只记下选择，下次 start 成功后自动应用。
/// Switch the WiFi power-save gear. max_modem selects WIFI_PS_MAX_MODEM (sleeps between beacons and
/// still receives frames buffered for DTIM); false returns to the IDF default WIFI_PS_MIN_MODEM.
/// While the network is stopped the choice is only remembered and applied on the next start.
esp_err_t read_pico_net_set_power_save(bool max_modem);

/// 跨任务复制状态快照。/ Copy a status snapshot across tasks.
void read_pico_net_get_status(read_pico_net_status_t* out);

/// 只读已保存 SSID；未配置仍返回 ESP_OK。/ Read only the saved SSID; unconfigured still returns ESP_OK.
esp_err_t read_pico_net_get_saved_wifi(char ssid[33], bool* configured);
/// 校验并保存凭据，不自动连接。/ Validate and save credentials without connecting.
esp_err_t read_pico_net_save_wifi(const char* ssid, const char* password);
/// 清除已保存凭据；运行中拒绝。/ Clear saved credentials; rejected while running.
esp_err_t read_pico_net_forget_wifi(void);
/// 同步扫描 2.4 GHz 网络；必须先停止网络。/ Scan 2.4 GHz synchronously; the network must be stopped.
esp_err_t read_pico_net_scan_wifi(read_pico_net_network_t out[READ_PICO_NET_SCAN_MAX], size_t* count);

#ifdef __cplusplus
}
#endif
