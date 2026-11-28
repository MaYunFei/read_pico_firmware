# read_pico_net

<!--
SPDX-FileCopyrightText: 2026 mindreset
SPDX-License-Identifier: Apache-2.0
-->

中文：公共网络组件。持有 WiFi 凭据、AP/STA 生命周期、有界重连、扫描与配网，并在取得网络后注册 mDNS。传书页与画布页共用这一份实现。
English: Shared networking. Owns WiFi credentials, the AP/STA lifecycle, bounded retries, scanning and provisioning, and registers mDNS once the network is up. The transfer page and the canvas page share this implementation.

## 职责 / Responsibilities

| 做 / Does | 不做 / Does not |
| --- | --- |
| 读写 `rp_wifi/credentials` 单 blob / Read and write the single `rp_wifi/credentials` blob | 提供 HTTP 或网页 / Serve HTTP or a web page |
| AP / STA 接入与有界重连 / AP/STA join with bounded retries | 访问显示、文件系统或图书 / Touch display, file system or books |
| 同步扫描 2.4 GHz 网络 / Synchronous 2.4 GHz scan | 决定页面何时停止网络 / Decide when a page stops networking |
| 校验并保存凭据 / Validate and save credentials | 把密码写进状态或日志 / Put passwords into status or logs |
| mDNS：`readpico.local` 与 `_readpico._tcp` / mDNS host and service | 处理上传或图像 / Handle uploads or images |

## 模式 / Modes

| 模式 / Mode | 地址 / Address | 凭据 / Credentials |
| --- | --- | --- |
| `READ_PICO_NET_MODE_AP` | 热点 `ReadPico-XXYY`，`http://192.168.4.1` | 不需要 / none |
| `READ_PICO_NET_MODE_STA` | 路由器分配 / DHCP | 必需，否则 `ESP_ERR_NOT_FOUND` / required, else `ESP_ERR_NOT_FOUND` |

AP 是回退模式：没有凭据时画布页自动使用热点，用户仍可上传；设备端配网保存后切回 STA。
AP is the fallback: without credentials the canvas page uses the hotspot so uploads still work; saving a network on the device switches back to STA.

## 使用 / Usage

```c
read_pico_net_cfg_t cfg = {.mode = READ_PICO_NET_MODE_STA};
esp_err_t err = read_pico_net_start(&cfg);
// 当前页每轮调用 / the current page calls this each tick
read_pico_net_service_poll();
read_pico_net_status_t status;
read_pico_net_get_status(&status);
read_pico_net_stop();
```

网络停止后（不是上传期间）可以扫描与保存：

```c
read_pico_net_network_t networks[READ_PICO_NET_SCAN_MAX];
size_t count;
read_pico_net_scan_wifi(networks, &count);
read_pico_net_save_wifi(ssid, password);
```

热点运行中允许网页配网；STA 运行中 `read_pico_net_save_wifi()` 与 `read_pico_net_forget_wifi()` 返回 `ESP_ERR_INVALID_STATE`。
Provisioning is allowed while the hotspot runs; during STA both save and forget return `ESP_ERR_INVALID_STATE`.

## 凭据存储 / Credential storage

沿用 `rp_wifi` 命名空间与 `credentials` 键，单 blob 布局与传书页旧版本逐字节兼容，升级不丢配置。密码只在保存与连接时短暂出现在内存，用毕擦除。
Keeps the `rp_wifi` namespace and `credentials` key; the single-blob layout is byte-compatible with the older transfer page, so upgrades keep the saved network. Passwords live in memory only while saving or joining and are erased afterwards.

## mDNS

| 项 / Item | 值 / Value |
| --- | --- |
| 主机名 / Host | `readpico.local` |
| 服务 / Service | `_readpico._tcp` |
| 实例 / Instance | `ReadPico-XXYY` |
| TXT | `v=1`, `model=readpico` |

mDNS 用 IDF 托管组件 `espressif/mdns`。`sdkconfig.defaults` 关闭了它的串口命令行，避免拉入 console 组件。
mDNS uses the managed `espressif/mdns` component. `sdkconfig.defaults` disables its console CLI so the console component is not pulled in.

## 与其他组件的关系 / Relation to other components

`read_pico_transfer` 保留文件接收与网页，网络与凭据改为调用本组件；`read_pico_canvas` 用本组件建立 AP/STA 后再开 HTTP。页面不直接调用 `esp_wifi_*`。
`read_pico_transfer` keeps file reception and its web page but delegates networking and credentials here; `read_pico_canvas` starts AP/STA here and then serves HTTP. Pages never call `esp_wifi_*` directly.

## 冻结 / Frozen

- 不写显示或文件系统。/ No display or file system access.
- 不记录密码，不把密码放进公开状态。/ Never log or publish passwords.
- 不自动改写页面选择的 AP/STA 模式。/ Never changes the page-chosen AP/STA mode on its own.
- 同一时刻只允许一个网络实例。/ One network instance at a time.
