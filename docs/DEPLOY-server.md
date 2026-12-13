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

## 口令与局域网访问（2026-12-13 起）

`docker-compose.yml` 里 `READPICO_PASSWORD` 允许为空（`${READPICO_PASSWORD:-}`），并且
`READPICO_TRUST_LAN` 会真正传进容器（`${READPICO_TRUST_LAN:-}`）。语义：

| `.env` | 谁能访问 |
| --- | --- |
| 设了 `READPICO_PASSWORD=xxx` | 只有带 Basic（`readpico:xxx`）的请求，`TRUST_LAN` 不起作用 |
| 不设口令 + 不设 `READPICO_TRUST_LAN` | 只有本机回环 |
| 不设口令 + `READPICO_TRUST_LAN=1` | 本机回环 + 私有网段（10/172.16-31/192.168/169.254）直连 |

任何带反代头（`x-forwarded-for` / `forwarded` / `cf-connecting-ip` / `x-real-ip`）的请求一律拒绝，
公网地址一律拒绝——上 Cloudflare Tunnel 之前必须把口令填回来。

当前这台（2026-12-13 夜）：口令留空、`READPICO_TRUST_LAN=1`，`http://192.168.66.5:8080` 局域网直接可开。
启动日志会打印 `auth lan`；若打印 `auth localhost-only`，说明 `READPICO_TRUST_LAN` 没进到容器
（`.env` **不会**自动变成容器环境变量，必须像 compose 里那样显式写 `${READPICO_TRUST_LAN:-}`）。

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

**已修（T-022，容器侧）**：compose 里把宿主的 `/run/avahi-daemon/socket` 只读挂进容器，容器内的
`libnss-mdns` 就能借宿主的 `avahi-daemon` 解析 `.local`。实测：

```text
docker run --network host ... getent hosts readpico.local                                  → 198.18.1.180 ❌
docker run --network host -v /run/avahi-daemon/socket:/run/avahi-daemon/socket:ro ...      → 192.168.66.124 ✅
```

部署后 `docker exec readpico-server getent hosts readpico.local` → `192.168.66.124`，
配置里 `device.host = readpico.local`，`POST /api/push` → `{"status":"pushed","pages":1}`（已验，设备帧数递增）。

**仍建议（网关侧）**：局域网 DNS 若是 fake-ip 模式（clash/mihomo 一类），把 `.local` 放进
`dns.fake-ip-filter`，否则任何依赖 DNS 的客户端会把 `.local` 解析成 `198.18.x.x` 的假地址，
表现是"连得上但超时"而不是干脆的 NXDOMAIN。改完用 `dig +short readpico.local @<DNS>` 期望为空。
另外建议给设备做 MAC 绑定静态租约，双保险。
