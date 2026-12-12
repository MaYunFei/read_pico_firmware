# 部署记录：内网推送服务（M19）

本文件记录**实际执行过**的部署步骤与验证结果，供复现与排障用。容器化细节见 `server/README.md`。

## 目标机

| 项 | 值 |
| --- | --- |
| 主机 | `yf-server`（SSH 别名） |
| 系统 | Debian GNU/Linux 13 (trixie) x86_64，systemd 257 |
| 容器 | Docker 29.6.0 + Compose v5.1.4（已预装并运行） |
| 目录 | `/opt/readpico-server`（`.env` 600、`data/` 归 uid 1000） |
| 端口 | 容器用 `network_mode: host`，直接占宿主 8080 |
| 宿主 Node | 不装（容器内解决） |

## 为什么用 host 网络

服务要访问设备的 mDNS 名 `readpico.local`（设备 DHCP，IP 会变）。容器内 glibc 不走宿主 NSS，
Docker 默认 bridge 也不转多播，所以 compose 里固定 `network_mode: host`。副作用：端口不能映射，
8080 直接占宿主；局域网请求的 `remoteAddress` 仍是真实 LAN IP，`auth.ts` 的「没口令只信本机直连」
语义因此保持正确。

## 步骤（已执行）

```bash
# 1. 宿主目录与口令（.env 只在本机，不入库）
ssh yf-server 'mkdir -p /opt/readpico-server/data && chown -R 1000:1000 /opt/readpico-server/data'
ssh yf-server 'umask 077; printf "READPICO_PASSWORD=<口令>\n" > /opt/readpico-server/.env; chmod 600 /opt/readpico-server/.env'

# 2. 同步部署物（不含 node_modules / dist / data）
rsync -av --exclude node_modules --exclude dist --exclude data --exclude .env \
  server/ yf-server:/opt/readpico-server/

# 3. 起容器
ssh yf-server 'cd /opt/readpico-server && docker compose up -d --build'

# 4. 验证
ssh yf-server 'curl -su readpico:<口令> http://127.0.0.1:8080/api/health'
```

## 验证记录

| 时间 | 项 | 结果 |
| --- | --- | --- |
| 2026-12-12 | 宿主 `getent hosts readpico.local` | `192.168.66.124 readpico.local`（宿主能解析） |
| 2026-12-12 | 宿主 ping 设备 IP | 通 |
| 2026-12-12 | `/opt/readpico-server/data` 归属 | `ghrunner:ghrunner`（uid 1000），容器内 `node` 可写 |

## 排障要点

- **`PaintError("font")`**：镜像缺 CJK 字体。镜像内已装 `fonts-noto-cjk`；换了基础镜像要重新确认
  （`fc-list | grep -i cjk`）。
- **容器里解析不了 `readpico.local`**：确认镜像装了 `libnss-mdns` 且 `/etc/nsswitch.conf` 里有
  `mdns4_minimal`；兜底是配置里改成设备 IP。
- **`GET /api/*` 一律 401**：`READPICO_PASSWORD` 没注入（compose 里用 `${VAR:?}` 会直接拒启动）。
- **写配置/照片/书报 500**：宿主 `data/` 归属不是 uid 1000。
- **设备不在画布页**：`POST /api/push` 返回 `skipped/not_canvas`，属正常，让设备回到画布页即可。
- **设备不在传书页**：书库同步返回 `not_transfer` + `hint`，让设备切到传书页。

## 实测结果（2026-12-12）

| 项 | 结果 |
| --- | --- |
| `docker compose up -d --build` | 成功；`Up (healthy)`，`HEALTHCHECK` 通过 |
| 启动日志 | `listen 0.0.0.0:8080, device 192.168.66.124:80, every 300000 ms, auth basic` |
| 本机 health | `{"ok":true,"version":"0.0.0"}` |
| 受保护路由无口令 | **401**；带口令 → 200 |
| 局域网（Mac → `192.168.66.5:8080`） | 页面可用，真浏览器两档宽度 0 console 错误、无横向滚动 |
| 真机推送 | `POST /api/push` → `{"status":"pushed","pages":1}`；设备 `frames` 递增、`last_ms` 280 |

## 坑：容器内 `readpico.local` 解析到代理 fake-ip

宿主能解析（`getent hosts readpico.local` → `192.168.66.124`），但**容器内解析成 `198.18.1.180`**：
`/etc/resolv.conf` 指向局域网 DNS，`.local` 的组播在 TUN（mihomo/clash 一类）环境里没被应答，
于是落到 DNS 拿到 fake-ip，推送必失败。

处置：**配置里写设备 IP，并在路由器给设备做 DHCP 静态租约**（MAC 绑定），换租约也不会变。
若一定要用名字，两条路：
1. compose 里加 `extra_hosts: ["readpico.local:192.168.66.124"]`（pin IP，等于宽带静态）；
2. 在代理上给 `*.local` 关闭 fake-ip，并让容器走 LAN 接口的组播。
