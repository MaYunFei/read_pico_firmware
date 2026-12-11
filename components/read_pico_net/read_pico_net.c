/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：公共网络实现。以单 blob 读取 rp_wifi 凭据，按模式建立 AP 或 STA，
 * 用有界重试连接，取得地址后注册 mDNS（readpico.local 与 _readpico._tcp）。
 *
 * English: Shared networking implementation. Reads the single rp_wifi credential
 * blob, brings up AP or STA, retries in bounded rounds, and registers mDNS
 * (readpico.local and _readpico._tcp) once an address is available.
 *
 * 冻结：不启动 HTTP、不写凭据日志；停止时先撤 mDNS 再拆网络。
 * Frozen: No HTTP server and no credential logging; mDNS is removed before the network is torn down.
 */

#include "read_pico_net.h"

#include <stdlib.h>
#include <string.h>
#include <strings.h>

#include "esp_event.h"
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_netif.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "mdns.h"

#include "../private_include/read_pico_net_policy.h"
#include "../private_include/read_pico_net_store.h"

static const char* TAG = "net";

#define NET_SCAN_TIME_MIN_MS 100
#define NET_SCAN_TIME_MAX_MS 200

typedef struct {
    read_pico_net_status_t status;
    read_pico_net_connection_t connection;
    read_pico_net_mode_t mode;
    bool stopping;
} net_state_t;

static net_state_t s_state;
static portMUX_TYPE s_lock = portMUX_INITIALIZER_UNLOCKED;
static esp_netif_t* s_netif;
static bool s_started;
static bool s_wifi_initialized;
static bool s_loop_owned;
static bool s_mdns;
static esp_event_handler_instance_t s_wifi_events;
static esp_event_handler_instance_t s_ip_events;
static bool s_wifi_events_registered;
static bool s_ip_events_registered;
static bool s_max_modem;

/* ---- 状态 / State ---- */

static void set_ip(const char* ip) {
    portENTER_CRITICAL(&s_lock);
    s_state.status.network_ready = ip != NULL;
    if (ip) {
        strlcpy(s_state.status.ip, ip, sizeof(s_state.status.ip));
        snprintf(s_state.status.url, sizeof(s_state.status.url), "http://%s", ip);
    } else {
        s_state.status.ip[0] = 0;
        s_state.status.url[0] = 0;
    }
    portEXIT_CRITICAL(&s_lock);
}

static void set_error(esp_err_t err) {
    portENTER_CRITICAL(&s_lock);
    s_state.status.last_error = err;
    portEXIT_CRITICAL(&s_lock);
}

static void publish_saved_credentials(const read_pico_net_credentials_t* c) {
    portENTER_CRITICAL(&s_lock);
    s_state.status.wifi_configured = c && c->version == 1;
    memset(s_state.status.wifi_ssid, 0, sizeof(s_state.status.wifi_ssid));
    if (s_state.status.wifi_configured) {
        memcpy(s_state.status.wifi_ssid, c->ssid, sizeof(s_state.status.wifi_ssid));
        s_state.status.wifi_ssid[sizeof(s_state.status.wifi_ssid) - 1] = 0;
    }
    portEXIT_CRITICAL(&s_lock);
}

void read_pico_net_get_status(read_pico_net_status_t* out) {
    if (!out) return;
    portENTER_CRITICAL(&s_lock);
    *out = s_state.status;
    portEXIT_CRITICAL(&s_lock);
}

bool read_pico_net_running(void) {
    return s_started;
}

/* ---- 网络事件 / Network events ---- */

static void on_wifi_event(void* arg, esp_event_base_t base, int32_t id, void* data) {
    (void)arg;
    (void)base;
    (void)data;
    int64_t now = esp_timer_get_time() / 1000;
    bool disconnected = false;
    portENTER_CRITICAL(&s_lock);
    if (!s_state.stopping) {
        if (id == WIFI_EVENT_AP_STACONNECTED) {
            s_state.status.sta_count++;
        } else if (id == WIFI_EVENT_AP_STADISCONNECTED && s_state.status.sta_count) {
            s_state.status.sta_count--;
        } else if (id == WIFI_EVENT_STA_DISCONNECTED && s_state.mode == READ_PICO_NET_MODE_STA) {
            disconnected = true;
            read_pico_net_connection_lost(&s_state.connection, now);
            s_state.status.network_ready = false;
            s_state.status.url[0] = 0;
            s_state.status.ip[0] = 0;
        }
    }
    portEXIT_CRITICAL(&s_lock);
    if (disconnected) ESP_LOGW(TAG, "sta disconnected, retrying");
}

static void on_ip_event(void* arg, esp_event_base_t base, int32_t id, void* data) {
    (void)arg;
    (void)base;
    if (id == IP_EVENT_STA_LOST_IP) {
        int64_t now = esp_timer_get_time() / 1000;
        portENTER_CRITICAL(&s_lock);
        bool reconnect = !s_state.stopping && s_state.mode == READ_PICO_NET_MODE_STA;
        if (reconnect) {
            read_pico_net_connection_lost(&s_state.connection, now);
            s_state.status.network_ready = false;
            s_state.status.url[0] = 0;
            s_state.status.ip[0] = 0;
        }
        portEXIT_CRITICAL(&s_lock);
        if (reconnect) {
            ESP_LOGW(TAG, "sta lost ip");
            esp_wifi_disconnect();
        }
        return;
    }
    if (id != IP_EVENT_STA_GOT_IP) return;
    const ip_event_got_ip_t* event = data;
    if (event->esp_netif != s_netif) return;
    char ip[16];
    esp_ip4addr_ntoa(&event->ip_info.ip, ip, sizeof(ip));
    portENTER_CRITICAL(&s_lock);
    bool accepted = !s_state.stopping;
    if (accepted) {
        s_state.connection.online = true;
        s_state.connection.pending = false;
        s_state.connection.failed = false;
        s_state.connection.attempts = 0;
        s_state.status.sta_failed = false;
        s_state.status.last_error = ESP_OK;
    }
    portEXIT_CRITICAL(&s_lock);
    if (!accepted) return;
    set_ip(ip);
    ESP_LOGI(TAG, "got ip %s", ip);
}

/* ---- mDNS ---- */

static esp_err_t start_mdns(const char* hostname, const char* instance) {
    esp_err_t err = mdns_init();
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "mdns init failed: %s", esp_err_to_name(err));
        return err;
    }
    s_mdns = true;
    err = mdns_hostname_set(hostname && hostname[0] ? hostname : READ_PICO_NET_HOSTNAME);
    if (err != ESP_OK) ESP_LOGW(TAG, "mdns hostname failed: %s", esp_err_to_name(err));
    err = mdns_instance_name_set(instance);
    if (err != ESP_OK) ESP_LOGW(TAG, "mdns instance failed: %s", esp_err_to_name(err));
    mdns_txt_item_t txt[] = {
        {"v", "1"},
        {"model", "readpico"},
    };
    err = mdns_service_add(NULL, READ_PICO_NET_SERVICE_TYPE, READ_PICO_NET_SERVICE_PROTO, 80,
                           txt, sizeof(txt) / sizeof(txt[0]));
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "mdns service failed: %s", esp_err_to_name(err));
        mdns_free();
        s_mdns = false;
        return err;
    }
    ESP_LOGI(TAG, "mdns %s.local service %s%s", hostname && hostname[0] ? hostname : READ_PICO_NET_HOSTNAME,
             READ_PICO_NET_SERVICE_TYPE, READ_PICO_NET_SERVICE_PROTO);
    return ESP_OK;
}

static void stop_mdns(void) {
    if (!s_mdns) return;
    mdns_service_remove_all();
    mdns_free();
    s_mdns = false;
    portENTER_CRITICAL(&s_lock);
    s_state.status.mdns_started = false;
    portEXIT_CRITICAL(&s_lock);
}

/* ---- 配置 / Provisioning ---- */

esp_err_t read_pico_net_get_saved_wifi(char ssid[33], bool* configured) {
    if (!ssid || !configured) return ESP_ERR_INVALID_ARG;
    ssid[0] = 0;
    *configured = false;
    read_pico_net_credentials_t saved;
    esp_err_t err = read_pico_net_load_credentials(&saved);
    if (err == ESP_OK && saved.version == 1) {
        memcpy(ssid, saved.ssid, 33);
        *configured = true;
    }
    read_pico_net_clear_secret(&saved, sizeof(saved));
    return err;
}

esp_err_t read_pico_net_save_wifi(const char* ssid, const char* password) {
    // 热点运行中允许网页配网；已连 WiFi 时拒绝远程改凭据。
    // Provisioning is allowed while the hotspot runs; joining WiFi rejects remote credential changes.
    if (s_started && s_state.mode == READ_PICO_NET_MODE_STA) return ESP_ERR_INVALID_STATE;
    read_pico_net_credentials_t next;
    if (!read_pico_net_credentials_from_text(ssid, password, &next)) return ESP_ERR_INVALID_ARG;
    esp_err_t err = read_pico_net_store_credentials(&next);
    if (err == ESP_OK) publish_saved_credentials(&next);
    read_pico_net_clear_secret(&next, sizeof(next));
    if (err == ESP_OK) ESP_LOGI(TAG, "credentials saved");
    return err;
}

esp_err_t read_pico_net_forget_wifi(void) {
    if (s_started && s_state.mode == READ_PICO_NET_MODE_STA) return ESP_ERR_INVALID_STATE;
    esp_err_t err = read_pico_net_store_credentials(NULL);
    if (err == ESP_OK) publish_saved_credentials(NULL);
    if (err == ESP_OK) ESP_LOGI(TAG, "credentials cleared");
    return err;
}

esp_err_t read_pico_net_scan_wifi(read_pico_net_network_t out[READ_PICO_NET_SCAN_MAX], size_t* count) {
    if (!out || !count) return ESP_ERR_INVALID_ARG;
    memset(out, 0, sizeof(*out) * READ_PICO_NET_SCAN_MAX);
    *count = 0;
    if (s_started) return ESP_ERR_INVALID_STATE;

    bool loop_owned = false, initialized = false, started = false;
    esp_err_t err = esp_netif_init();
    if (err != ESP_OK) return err;
    err = esp_event_loop_create_default();
    if (err == ESP_OK) loop_owned = true;
    else if (err != ESP_ERR_INVALID_STATE) return err;
    wifi_init_config_t init = WIFI_INIT_CONFIG_DEFAULT();
    err = esp_wifi_init(&init);
    if (err != ESP_OK) goto cleanup;
    initialized = true;
    err = esp_wifi_set_storage(WIFI_STORAGE_RAM);
    if (err != ESP_OK) goto cleanup;
    err = esp_wifi_set_mode(WIFI_MODE_STA);
    if (err != ESP_OK) goto cleanup;
    // 仅驱动扫描，不创建 STA 网络接口或注册自动连接回调。
    // Driver-only scan: no STA netif and no automatic-connect callback.
    err = esp_wifi_start();
    if (err != ESP_OK) goto cleanup;
    started = true;
    wifi_scan_config_t scan = {
        .show_hidden = false,
        .scan_type = WIFI_SCAN_TYPE_ACTIVE,
        .scan_time.active = {.min = NET_SCAN_TIME_MIN_MS, .max = NET_SCAN_TIME_MAX_MS},
    };
    err = esp_wifi_scan_start(&scan, true);
    if (err != ESP_OK) goto cleanup;
    uint16_t found = 0;
    err = esp_wifi_scan_get_ap_num(&found);
    if (err != ESP_OK) goto cleanup;
    for (uint16_t i = 0; i < found; ++i) {
        wifi_ap_record_t ap;
        err = esp_wifi_scan_get_ap_record(&ap);
        if (err != ESP_OK) goto cleanup;
        read_pico_net_network_t item = {
            .rssi = ap.rssi,
            .authmode = (uint8_t)ap.authmode,
            .requires_password = ap.authmode != WIFI_AUTH_OPEN && ap.authmode != WIFI_AUTH_OWE,
        };
        memcpy(item.ssid, ap.ssid, sizeof(item.ssid) - 1);
        item.supported = ap.authmode == WIFI_AUTH_OPEN || ap.authmode == WIFI_AUTH_WPA2_PSK ||
                         ap.authmode == WIFI_AUTH_WPA_WPA2_PSK || ap.authmode == WIFI_AUTH_WPA3_PSK ||
                         ap.authmode == WIFI_AUTH_WPA2_WPA3_PSK;
        read_pico_net_scan_offer(out, count, &item);
    }
cleanup:
    if (started) {
        esp_wifi_scan_stop();
        esp_wifi_clear_ap_list();
    }
    if (started) {
        esp_err_t stop_err = esp_wifi_stop();
        if (err == ESP_OK && stop_err != ESP_OK) err = stop_err;
    }
    if (initialized) {
        esp_err_t deinit_err = esp_wifi_deinit();
        if (err == ESP_OK && deinit_err != ESP_OK) err = deinit_err;
    }
    if (loop_owned) {
        esp_err_t loop_err = esp_event_loop_delete_default();
        if (err == ESP_OK && loop_err != ESP_OK) err = loop_err;
    }
    if (err != ESP_OK) {
        memset(out, 0, sizeof(*out) * READ_PICO_NET_SCAN_MAX);
        *count = 0;
    }
    ESP_LOGI(TAG, "scan result=%s count=%u", esp_err_to_name(err), (unsigned)*count);
    return err;
}

/* ---- 生命周期 / Lifecycle ---- */

void read_pico_net_stop(void) {
    portENTER_CRITICAL(&s_lock);
    s_state.stopping = true;
    portEXIT_CRITICAL(&s_lock);

    stop_mdns();
    if (s_wifi_events_registered) {
        esp_event_handler_instance_unregister(WIFI_EVENT, ESP_EVENT_ANY_ID, s_wifi_events);
        s_wifi_events_registered = false;
    }
    if (s_ip_events_registered) {
        esp_event_handler_instance_unregister(IP_EVENT, ESP_EVENT_ANY_ID, s_ip_events);
        s_ip_events_registered = false;
    }
    if (s_started) {
        esp_wifi_stop();
        s_started = false;
    }
    if (s_wifi_initialized) {
        esp_wifi_deinit();
        s_wifi_initialized = false;
    }
    if (s_netif) {
        esp_netif_destroy_default_wifi(s_netif);
        s_netif = NULL;
    }
    if (s_loop_owned) {
        esp_event_loop_delete_default();
        s_loop_owned = false;
    }
    portENTER_CRITICAL(&s_lock);
    memset(&s_state, 0, sizeof(s_state));
    portEXIT_CRITICAL(&s_lock);
}

esp_err_t read_pico_net_set_power_save(bool max_modem) {
    s_max_modem = max_modem;
    if (!s_started) return ESP_OK;
    return esp_wifi_set_ps(max_modem ? WIFI_PS_MAX_MODEM : WIFI_PS_MIN_MODEM);
}

esp_err_t read_pico_net_start(const read_pico_net_cfg_t* cfg) {
    if (!cfg || (cfg->mode != READ_PICO_NET_MODE_AP && cfg->mode != READ_PICO_NET_MODE_STA)) {
        return ESP_ERR_INVALID_ARG;
    }
    if (s_started || s_netif) return ESP_ERR_INVALID_STATE;

    read_pico_net_credentials_t saved = {0};
    esp_err_t err = read_pico_net_load_credentials(&saved);
    bool configured = err == ESP_OK && saved.version == 1;
    if (cfg->mode == READ_PICO_NET_MODE_STA && !configured) {
        read_pico_net_clear_secret(&saved, sizeof(saved));
        ESP_LOGW(TAG, "sta start without credentials");
        return err != ESP_OK ? err : ESP_ERR_NOT_FOUND;
    }

    portENTER_CRITICAL(&s_lock);
    memset(&s_state, 0, sizeof(s_state));
    s_state.mode = cfg->mode;
    s_state.status.mode = cfg->mode;
    portEXIT_CRITICAL(&s_lock);
    publish_saved_credentials(configured ? &saved : NULL);

    char instance[33] = {0};
    uint8_t mac[6] = {0};
    esp_err_t mac_err = esp_read_mac(mac, ESP_MAC_WIFI_SOFTAP);
    if (mac_err == ESP_OK) {
        snprintf(instance, sizeof(instance), "ReadPico-%02X%02X", mac[4], mac[5]);
    } else {
        snprintf(instance, sizeof(instance), "ReadPico");
    }
    if (cfg->service_instance && cfg->service_instance[0]) {
        strlcpy(instance, cfg->service_instance, sizeof(instance));
    }

    wifi_config_t wifi = {0};
    err = esp_netif_init();
    if (err != ESP_OK) goto fail;
    err = esp_event_loop_create_default();
    if (err == ESP_OK) s_loop_owned = true;
    else if (err != ESP_ERR_INVALID_STATE) goto fail;
    s_netif = cfg->mode == READ_PICO_NET_MODE_AP ? esp_netif_create_default_wifi_ap()
                                                 : esp_netif_create_default_wifi_sta();
    if (!s_netif) {
        err = ESP_ERR_NO_MEM;
        goto fail;
    }
    wifi_init_config_t init = WIFI_INIT_CONFIG_DEFAULT();
    err = esp_wifi_init(&init);
    if (err != ESP_OK) goto fail;
    s_wifi_initialized = true;

    char ap_ssid[33] = {0};
    char sta_ssid[33] = {0};
    if (cfg->mode == READ_PICO_NET_MODE_AP) {
        snprintf(ap_ssid, sizeof(ap_ssid), "ReadPico-%02X%02X", mac[4], mac[5]);
        strlcpy((char*)wifi.ap.ssid, ap_ssid, sizeof(wifi.ap.ssid));
        strcpy((char*)wifi.ap.password, READ_PICO_NET_AP_PASSWORD);
        wifi.ap.ssid_len = strlen((char*)wifi.ap.ssid);
        wifi.ap.channel = 1;
        wifi.ap.max_connection = 2;
        wifi.ap.authmode = WIFI_AUTH_WPA2_PSK;
    } else {
        strlcpy(sta_ssid, saved.ssid, sizeof(sta_ssid));
        memcpy(wifi.sta.ssid, saved.ssid, strlen(saved.ssid));
        memcpy(wifi.sta.password, saved.password, strlen(saved.password));
        wifi.sta.threshold.authmode = saved.password[0] ? WIFI_AUTH_WPA2_PSK : WIFI_AUTH_OPEN;
        wifi.sta.pmf_cfg.capable = true;
        wifi.sta.sae_pwe_h2e = WPA3_SAE_PWE_BOTH;
    }
    read_pico_net_clear_secret(&saved, sizeof(saved));

    err = esp_event_handler_instance_register(WIFI_EVENT, ESP_EVENT_ANY_ID, on_wifi_event, NULL,
                                              &s_wifi_events);
    if (err != ESP_OK) goto fail;
    s_wifi_events_registered = true;
    err = esp_event_handler_instance_register(IP_EVENT, ESP_EVENT_ANY_ID, on_ip_event, NULL, &s_ip_events);
    if (err != ESP_OK) goto fail;
    s_ip_events_registered = true;
    err = esp_wifi_set_storage(WIFI_STORAGE_RAM);
    if (err != ESP_OK) goto fail;
    err = esp_wifi_set_mode(cfg->mode == READ_PICO_NET_MODE_AP ? WIFI_MODE_AP : WIFI_MODE_STA);
    if (err != ESP_OK) goto fail;
    err = esp_wifi_set_config(cfg->mode == READ_PICO_NET_MODE_AP ? WIFI_IF_AP : WIFI_IF_STA, &wifi);
    read_pico_net_clear_secret(&wifi, sizeof(wifi));
    if (err != ESP_OK) goto fail;
    err = esp_wifi_start();
    if (err != ESP_OK) goto fail;
    s_started = true;
    if (s_max_modem) esp_wifi_set_ps(WIFI_PS_MAX_MODEM);

    portENTER_CRITICAL(&s_lock);
    s_state.stopping = false;
    s_state.status.started = true;
    if (cfg->mode == READ_PICO_NET_MODE_AP) {
        strlcpy(s_state.status.ssid, ap_ssid, sizeof(s_state.status.ssid));
        strlcpy(s_state.status.url, READ_PICO_NET_AP_URL, sizeof(s_state.status.url));
        s_state.status.network_ready = true;
        s_state.status.last_error = ESP_OK;
    } else {
        read_pico_net_connection_begin(&s_state.connection, esp_timer_get_time() / 1000);
    }
    portEXIT_CRITICAL(&s_lock);

    if (start_mdns(cfg->hostname, instance) == ESP_OK) {
        portENTER_CRITICAL(&s_lock);
        s_state.status.mdns_started = true;
        portEXIT_CRITICAL(&s_lock);
    }

    if (cfg->mode == READ_PICO_NET_MODE_STA) {
        // 先记为已发起的第一次尝试，避免轮询在握手完成前重复 connect。
        // Mark the first connect as in flight so polling cannot reconnect before the handshake finishes.
        portENTER_CRITICAL(&s_lock);
        (void)read_pico_net_connection_started(&s_state.connection);
        portEXIT_CRITICAL(&s_lock);
        err = esp_wifi_connect();
        if (err != ESP_OK) {
            // 立即失败不拆服务：交给轮询按重连窗口再试。
            // An immediate failure keeps the service up; polling retries within the connection window.
            portENTER_CRITICAL(&s_lock);
            read_pico_net_connection_lost(&s_state.connection, esp_timer_get_time() / 1000);
            s_state.status.last_error = err;
            portEXIT_CRITICAL(&s_lock);
            ESP_LOGW(TAG, "sta connect: %s", esp_err_to_name(err));
        }
    }
    ESP_LOGI(TAG, "started mode=%s ssid=%s", cfg->mode == READ_PICO_NET_MODE_AP ? "ap" : "sta",
             cfg->mode == READ_PICO_NET_MODE_AP ? ap_ssid : sta_ssid);
    return ESP_OK;

fail:
    read_pico_net_clear_secret(&saved, sizeof(saved));
    read_pico_net_clear_secret(&wifi, sizeof(wifi));
    read_pico_net_stop();
    set_error(err);
    return err;
}

void read_pico_net_service_poll(void) {
    if (!s_started || s_state.mode != READ_PICO_NET_MODE_STA) return;
    int64_t now = esp_timer_get_time() / 1000;
    portENTER_CRITICAL(&s_lock);
    int action = s_state.stopping ? 0 : read_pico_net_connection_poll(&s_state.connection, now);
    if (action < 0) {
        s_state.status.network_ready = false;
        s_state.status.url[0] = 0;
        s_state.status.ip[0] = 0;
        s_state.status.sta_failed = true;
        s_state.status.last_error = ESP_ERR_TIMEOUT;
    }
    portEXIT_CRITICAL(&s_lock);
    if (action < 0) {
        ESP_LOGW(TAG, "sta connection gave up after %u attempts", s_state.connection.attempts);
        esp_wifi_disconnect();
        return;
    }
    if (action == 1) {
        esp_err_t err = esp_wifi_connect();
        if (err != ESP_OK) {
            portENTER_CRITICAL(&s_lock);
            read_pico_net_connection_lost(&s_state.connection, now);
            s_state.status.last_error = err;
            portEXIT_CRITICAL(&s_lock);
        }
    }
}
