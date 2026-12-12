# Read Pico 推送服务 / Read Pico push service

把一份看板 JSON 画成 1bpp 帧，定时推到同一内网里的「小纸 Pico」无线屏幕页。
Turns a dashboard JSON into 1bpp frames and pushes them on a timer to the Read Pico wireless
screen page on the same LAN.

服务器本身只跑 Node：它不依赖固件、不依赖设备在线，设备不在就下一拍再来。

---

## 中文

### 1. 安装与运行

需要 **Node ≥ 22**（`fetch`、`AbortSignal.timeout` 与 `node --test` 都要求它）。

```bash
cd server
npm ci
npm run build
npm start
```

`npm start` 跑的是编译产物 `dist/src/server/main.js`，所以改完代码要先 `npm run build`。
宿主测试不占端口、不连真机：`npm test`。

### 2. 中文字体

画中文要一套 CJK 字体，服务找不到就抛 `PaintError("font")`，整拍记为 `render_failed`。
按顺序找：`READPICO_FONT` → 常见路径（macOS 的苹方、Linux 的 Noto CJK / 文泉驿）→ 已装家族。

Debian / Ubuntu 上装一份就够：

```bash
sudo apt install fonts-noto-cjk
```

装在别处或想锁定字形时显式指定：

```bash
READPICO_FONT=/usr/share/fonts/truetype/custom/MyFont.ttf npm start
```

路径写错会直接报错，不会悄悄画成豆腐块。

### 3. 环境变量

| 变量 | 缺省 | 含义 |
| --- | --- | --- |
| `READPICO_CONFIG` | `./data/config.json` | 配置文件路径；不存在时首次启动写一份缺省值（目录会一起建） |
| `READPICO_PORT` | `8080` | 监听端口，只接受 1..65535 的整数 |
| `READPICO_PASSWORD` | 空 | 空 = 只允许本机访问；设了就要求 Basic 口令，用户名固定 `readpico` |
| `READPICO_FONT` | 空 | 指定的 CJK 字体文件路径 |

### 4. 首次运行

```bash
npm start
# listen 0.0.0.0:8080, device 127.0.0.1:80, every 300000 ms, auth localhost-only
```

启动日志只有一行：监听地址、设备地址、推送间隔、鉴权方式。

先确认进程活着：浏览器打开 `http://<服务器>:8080/api/health`，应返回 `{"ok":true,"version":"0.0.0"}`。
把设备地址写进去（命令行演示，网页上只能看，改看板要等下一轮的编辑器）：

```bash
curl -u readpico:<口令> -X PUT http://<服务器>:8080/api/config \
  -H 'Content-Type: application/json' \
  -d '{"device":{"host":"192.168.1.20","port":80},
       "push":{"intervalMs":300000,"persist":false},
       "dashboard":{"title":"小纸 Pico","blocks":[]}}'
```

也可以直接编辑 `data/config.json` 后重启。`push.intervalMs` 最小 60000，与设备插电时的整屏限频一致。
`push.source` 选内容源（`dashboard` 看板 / `image` 照片）；照片走 **16 级灰 PNG**，看板继续走 1bpp。
照片存在配置文件旁边的 `data/images/`，文件名是内容的 sha1 前 12 位加后缀，页面或 `POST /api/image`
传进来都会落在这里；`push.image` 写的就是这个文件名。
书库存在同一层的 `data/books/`：文件名保留原样（先 `basename`，再把不认的字符换成 `_`），
扩展名只认 `.txt` / `.epub`，单本最多 64 MiB。

### 5. 网页怎么用

`npm start` 之后，浏览器打开 `http://<服务器>:8080/` 就是全部操作，不用装 App、没有构建步骤。

页面上七块：

1. **设备状态**：在线（画布页）/ 不在画布页 / 离线，加充电态与已收帧数，以及服务端上一次推送的结果和时间，
   还有当前**内容源**（看板 / 照片）。
   离线时按提示核对：设备是不是停在画布页？是不是同一网络？
2. **预览图**：服务端渲染出来的那一帧，就是会被推上去的内容。灰阶，`?mono=1` 可以看设备黑白阈值后的样子；
   内容源是照片时显示的就是那张照片（恒一页，`page` 不参与）。
3. **立即推送**：等于 `POST /api/push`，跑的时候按钮禁用，按结果说「已推送 N 页」或不可达/失败原因。
4. **照片**：选一张 PNG / JPEG / WebP（≤ 8 MiB）按「上传」，成功后显示「已上传，<KB>」并刷新预览；
   此时出现「设为定时内容」与「立即推送」两个按钮。载入页面时列出盘上前 5 张，点一行即选中。
5. **书库**：选一本 TXT / EPUB（≤ 64 MiB）按「上传」，成功后刷新列表并提示「已上传 <名> <KB>」；
   列表每行的右侧标出设备状态：`设备已有` / `只在服务器` / `大小不同`，卡片顶部一行说设备是否就绪
   （就绪时报剩余空间，不在传书页时提示切页）。「同步到设备」调 `POST /api/books/sync`，一次最多推
   10 本，剩下的留给下一次；设备不在传书页时把后端那句 `hint` 原样显示在提示行。
6. **看板编辑**：标题/副标题/页脚/字号/区块与条目，保存即 `PUT /api/dashboard`，见下面「怎么编辑看板」。
7. **定时间隔**：只读显示 `/api/config` 的 `push.intervalMs`；改它要按上面第 4 节走接口或改配置文件。

宽屏是两栏（左预览右状态），手机上单栏，360 px 宽不横向滚动。

设了口令时页面会弹一次口令输入，只存在当前标签页的 `sessionStorage`，关掉标签页就没了；
不写 `localStorage`，也不把口令拼进 URL。没设口令（只允许本机直连）时页面不拦。

#### 怎么编辑看板
页面载入时先 `GET /api/dashboard` 把盘上那份看板填进编辑器，改完按「保存并预览」：

- 标题必填，副标题与页脚可空；字号四档（小 / 标准 / 大 / 特大），对应 `font_size` 的
  `small / standard / large / xlarge`。
- 区块可加可删，每个区块选类型：文字块只有一个正文框；清单与卡片是一组条目，条目可增删、可上下移动。
  条目文字必填，说明可空；卡片另有状态标签，清单另有勾选。
- **不在页面上编辑 `due`（到期日）**：服务端渲染还没有 `due` 的分支，先不暴露，
  免得存进配置却看不见。以后渲染支持了再加。
- 编辑器不管 `updated` 与 `device_clock` 两段：读的时候记下来，保存时原样写回，改看板不会把它们删掉。
- 保存期间按钮禁用，成功后显示一行「已保存 · HH:MM:SS」并立即刷新预览图；
  服务端回 400 时表单一个字都不清，把光标放到出错的字段上（红框）并显示后端的 `message`。
- 表单关掉了浏览器原生校验（`novalidate`），校验在 `web/model.js` 里：标题必填、清单/卡片条目的文字必填，
  有错就一个请求都不发，出错的格子标红、光标放到第一处，并写明「第 2 个清单的第 1 条缺文字」。
  这个文件是零依赖的纯函数模块（页面模型 ↔ JSON、校验），浏览器与 Node 单测 import 同一份。
- 设备状态条每 10 s 自轮询一次；标签页切到后台时暂停，切回来立刻补一次。
  轮询失败只把状态改成「离线」，上一次成功读到的电量与推送时间留在原地。

### 6. 常用接口

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/api/health` | 进程是否活着，唯一免鉴权的路由 |
| GET / PUT | `/api/config` | 读 / 换整份配置（改完会重建调度器并立即生效） |
| GET / PUT | `/api/dashboard` | 只读写看板那一段 |
| POST | `/api/push` | 立刻推一拍，返回 `pushed` / `skipped` / `render_failed` / `push_failed` |
| GET | `/api/device` | 设备当前页、USB 与充电态、最近一拍结果 |
| POST | `/api/image` | 上传一张照片（`multipart/form-data`，字段 `file`，可选 `fit=contain\|cover`、`rotate=0\|90\|180\|270`），回 `{ id, bytes, width, height }` |
| GET | `/api/images` | 已存照片清单 `{ images: [{ id, bytes, modified }] }`，按修改时间倒序，最多 100 条 |
| GET | `/api/preview.png` | 服务端渲染的那一帧，PNG；`?page=N` 选页，`?mono=1` 取黑白；内容源是照片时回那张照片 |
| POST | `/api/book` | 上传一本书（`multipart/form-data`，字段 `file`，扩展名只收 `.txt` / `.epub`，≤ 64 MiB），回 `{ name, bytes }`；同名同大小幂等 |
| GET | `/api/books` | 服务器书目与设备书目对照：`{ server: [{ name, bytes, modified }], device: { ok, freeBytes?, items?, reason? } }`；设备不在传书页时 `device.reason = "not_transfer"`，HTTP 仍 200 |
| POST | `/api/books/sync` | 把设备没有或大小不同的书按 `PUT /upload` 推过去，一次最多 10 本；回 `{ ok, pushed, skipped, failed, remaining }`，设备不在传书页时回 `ok:false` 与 `hint` |
| DELETE | `/api/book?name=` | 删服务器上的书（不动设备），不存在 404 |
| GET | `/`、`/style.css`、`/app.js`、`/model.js` | 网页壳与编辑器的页面模型，免鉴权（数据都在 `/api` 后面） |

### 7. 开机自启

```bash
sudo useradd --system --home /opt/readpico-server --shell /usr/sbin/nologin readpico
sudo mkdir -p /opt/readpico-server && sudo chown readpico:readpico /opt/readpico-server
# 把 server/ 的内容（含编译产物 dist/, node_modules/）放到 /opt/readpico-server
sudo cp deploy/readpico-server.service /etc/systemd/system/
sudo systemctl enable --now readpico-server
journalctl -u readpico-server -f
```

口令、端口、字体路径写进 `/etc/readpico.env`（unit 用 `EnvironmentFile=-` 可选加载，文件不存在也能起）：

```ini
READPICO_PASSWORD=change-me
READPICO_PORT=8080
READPICO_FONT=/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc
```

### 8. Docker 部署

前置只有 Docker Engine（含 `compose` 插件），宿主**不用**装 Node：镜像里已经带 Node 22、Noto CJK
字体与 `libnss-mdns`。数据只落在宿主的 `server/data/`。

```bash
cd server
printf 'READPICO_PASSWORD=change-me\n' > .env       # 口令放这里；.env 不要入库
sudo mkdir -p data && sudo chown -R 1000:1000 data  # 容器内 node 是 uid 1000，否则写配置/照片/书会 500
docker compose up -d --build
docker compose logs -f
```

验证进程活着（`/api/health` 是唯一免鉴权的路由）：

```bash
curl -u readpico:<口令> http://127.0.0.1:8080/api/health
# {"ok":true,"version":"0.0.0"}
```

`docker-compose.yml` 用 `network_mode: host`：容器要按设备当前的 DHCP 地址去访问 mDNS 名
`readpico.local`，而 bridge 网络不转多播、容器内的 NSS 也不走宿主解析；共享宿主网络命名空间后，
局域网请求的 `remoteAddress` 仍是真实 LAN IP，「没口令只信本机直连」的判定照旧成立。代价是没有端口
映射，`READPICO_PORT` 直接占宿主端口。

容器里要解析 `readpico.local`，还得借宿主的 avahi：宿主**必须**跑 `avahi-daemon`
（`systemctl enable --now avahi-daemon`），`docker-compose.yml` 已把它的 socket 只读挂进容器。
宿主没跑这个 daemon 时容器里只能解析 IP——配置里写设备 IP，并在路由器上给设备做 DHCP 静态
租约。若宿主的 DNS 是 fake-ip 模式的代理网关（clash/mihomo 一类），**还要**在网关上把 `.local`
放进 `dns.fake-ip-filter`，否则所有依赖 DNS 的客户端都会拿到假地址（这一段是运维提示，不是本仓配置，
设备本机 DHCP 地址变化仍以路由器静态租约为准）。挂上之后验证：

```bash
docker exec readpico-server getent hosts readpico.local
```

应打印设备的真实 LAN IP（例如 `192.168.66.124  readpico.local`），而不是 `198.18.x.x` 那种
fake-ip 段。

升级与回滚：

```bash
git pull && docker compose up -d --build                                    # 升级
docker compose down && git checkout <tag> && docker compose up -d --build   # 回滚
```

Docker 与 systemd 是**二选一**，两个同时跑会抢 8080。`.env` 里也可以写 `READPICO_FONT`，但镜像已自带
Noto CJK，通常不用。

### 9. 安全边界

服务是**明文 HTTP + Basic**，只适合内网：Basic 只是把 `口令` 做了一次 base64，网线上抓得到。

经反代 / 隧道暴露时**必须**设 `READPICO_PASSWORD`：没设口令时服务只信任真正的本机直连——
除回环地址外，还要求请求不带任何反代头（`X-Forwarded-For`、`Forwarded`、`CF-Connecting-IP`、
`X-Real-IP`），带这些头的请求一律 401。反代与隧道会让外部请求看起来来自 127.0.0.1，所以
「不设口令」不能和「只有本机能用」画等号。

要跨网访问，请先设好口令，再套 Cloudflare Tunnel 或 WireGuard 之类的加密隧道：

```bash
cloudflared tunnel --url http://127.0.0.1:8080
```

**不要把 8080 直接映射到公网**，也不要在路由器上做 8080 的端口转发。

---

## English

### Install and run

Node **22 or newer** is required (`fetch`, `AbortSignal.timeout` and `node --test` all need it).

```bash
cd server
npm ci
npm run build
npm start
```

`npm start` runs the compiled entry `dist/src/server/main.js`, so rebuild after editing.
Host tests take no port and touch no device: `npm test`.

### Chinese font

Painting Chinese needs a CJK family; without one every tick fails as `render_failed` with
`PaintError("font")`. The lookup order is `READPICO_FONT`, then the usual paths (PingFang on macOS,
Noto CJK and WenQuanYi on Linux), then installed families. On Debian or Ubuntu:

```bash
sudo apt install fonts-noto-cjk
```

Point `READPICO_FONT` at a specific file to pin a face; a wrong path fails loudly instead of
painting tofu.

### Environment

`READPICO_CONFIG` defaults to `./data/config.json` (written with defaults on the very first boot),
`READPICO_PORT` to `8080`, `READPICO_PASSWORD` to empty. An empty password means loopback only; a
set one means Basic auth with the user name fixed to `readpico`. `READPICO_FONT` optionally names
the CJK font file.

### First run

`npm start`, then open `http://<server>:8080/api/health`. Set the device address with a `PUT` to
`/api/config` (the web page shows it read-only; editing the board arrives with the next card), or
edit `data/config.json` and restart. `push.intervalMs` is at least 60000, matching the device's
plugged-in screen rate limit. `push.source` picks what to push (`dashboard` or `image`): a photo
rides as a **16-level gray PNG**, the dashboard stays 1bpp. Photos live in `data/images/` beside the
config file, named by the content's sha1 prefix plus an extension, and `push.image` names that file.
Books live in `data/books/` next door: the name is kept as sent (after `basename`, with unrecognised
characters turned into `_`), the extension must be `.txt` or `.epub`, and one book tops at 64 MiB.

### The web page

After `npm start`, open `http://<server>:8080/` — that is the whole UI: no app to install, no build
step. It has seven panels: the device state (online on the Canvas page / elsewhere / offline, plus
USB and charge state, accepted frames, the last push outcome with its time and the current content
source), the server-rendered preview (`/api/preview.png`, gray; `?mono=1` for the device's
black-and-white threshold, and the photo itself when the source is `image`), a **Push now** button
(the same as `POST /api/push`, disabled while it runs), the **photo** panel (pick a PNG / JPEG / WebP
up to 8 MiB, **Upload**; on success it reports the size and refreshes the preview and offers
**Use for the timer** and **Push now**, and the five newest stored photos are listed to pick from), the **book library** panel (pick a TXT or
EPUB up to 64 MiB and **Upload**; every row shows the device state — on the device, server only, or
another size — the panel's top line says whether the device is ready and how much space is free,
and **Sync to device** pushes what is missing ten books at a time), the dashboard editor and the
cadence read-only from `push.intervalMs` in `/api/config`.

Wide screens get two columns (preview left, status right); phones get one column with no horizontal
scroll at 360 px. With a password set the page asks for it once and keeps it in this tab's
`sessionStorage` only — never in `localStorage`, never in a URL. With no password (loopback only)
the page does not ask.

#### Editing the dashboard
The page loads the board with `GET /api/dashboard` into the editor; **Save and preview** sends it
back with `PUT /api/dashboard` and re-fetches the preview on success. The title is required; the
subtitle and footer may be empty; the type scale is one of `small / standard / large / xlarge`.
Blocks can be added and removed; a block is text (one body box) or a list / cards block whose rows
can be added, removed and moved. A row's text is required and its detail optional; cards carry a
status tag, lists carry a done checkbox. `due` has no edit control on purpose — the renderer has no
`due` branch yet, so exposing it would store a date nobody can see. `updated` and `device_clock` are
left untouched by the editor and written back verbatim. A 400 keeps the form as typed, frames the
failing field and shows the backend's `message`.
The form turns off the browser's own validation (`novalidate`) and checks in `web/model.js` instead:
the title and every list/card row text are required, a problem sends no request at all, frames the
field, puts the caret on the first one and says which block and row it is. That file is a
zero-dependency pure module (page model ↔ JSON, validation), imported both by the page and by the
Node tests.
The status strip polls `/api/device` every 10 s, pauses while the tab is hidden and samples once on
return; a failed poll only turns the state to offline and keeps the last known power and push time.

### Autostart

```bash
sudo useradd --system --home /opt/readpico-server --shell /usr/sbin/nologin readpico
sudo mkdir -p /opt/readpico-server && sudo chown readpico:readpico /opt/readpico-server
# put server/ (with dist/ and node_modules/) under /opt/readpico-server
sudo cp deploy/readpico-server.service /etc/systemd/system/
sudo systemctl enable --now readpico-server
```

Keep the password, port and font path in `/etc/readpico.env`; the unit loads it when present.

### Docker deployment

The only prerequisite is Docker Engine with the `compose` plugin; the host needs **no** Node — the
image already carries Node 22, the Noto CJK font and `libnss-mdns`. All data stays in the host's
`server/data/`.

```bash
cd server
printf 'READPICO_PASSWORD=change-me\n' > .env       # password lives here; keep .env out of git
sudo mkdir -p data && sudo chown -R 1000:1000 data  # node is uid 1000 inside, a wrong owner turns writes into 500s
docker compose up -d --build
docker compose logs -f
```

Check the process is alive (`/api/health` is the only route without a password):

```bash
curl -u readpico:<password> http://127.0.0.1:8080/api/health
# {"ok":true,"version":"0.0.0"}
```

`docker-compose.yml` uses `network_mode: host`, because the container has to reach the device's mDNS
name `readpico.local` at whatever address DHCP handed it out: a bridge network forwards no multicast
and the container's NSS does not consult the host's resolver. Sharing the host network namespace also
keeps `remoteAddress` a real LAN IP, so "no password means loopback only" still holds. The price is no
port mapping: `READPICO_PORT` takes the port on the host directly.

Resolving `readpico.local` inside the container also needs the host's avahi: the host **must** run
`avahi-daemon` (`systemctl enable --now avahi-daemon`), whose socket `docker-compose.yml` mounts into
the container read-only. Without that daemon the container resolves IPs only — put the device IP in
the config and bind the device's MAC to a static DHCP lease on the router. If the host's DNS is a
fake-ip proxy gateway (clash/mihomo and friends), **also** add `.local` to its `dns.fake-ip-filter`,
otherwise every DNS-dependent client gets a bogus address (that part is an ops note, not this repo's
config, and the router's static lease stays the source of truth for the device address). Verify:

```bash
docker exec readpico-server getent hosts readpico.local
```

It should print the device's real LAN IP (for example `192.168.66.124  readpico.local`), not a
`198.18.x.x` fake-ip address.

Upgrade and roll back:

```bash
git pull && docker compose up -d --build                                    # upgrade
docker compose down && git checkout <tag> && docker compose up -d --build   # roll back
```

Docker and systemd are **either/or** — running both fights over 8080. `READPICO_FONT` may also go in
`.env`, but the image already ships Noto CJK, so it is rarely needed.

### Security boundary

Plain HTTP with Basic auth, for a LAN only: Basic is base64, not encryption.

Exposing it through a reverse proxy or tunnel **requires** setting `READPICO_PASSWORD`. With no
password set the service trusts direct local connections only: the address must be loopback *and*
the request must carry no proxy header (`X-Forwarded-For`, `Forwarded`, `CF-Connecting-IP`,
`X-Real-IP`) — any of them answers 401. A proxy or tunnel makes outside requests look like
they come from 127.0.0.1, so "no password" does not mean "only this machine can reach it".

For access from outside, set a password first and then put it behind Cloudflare Tunnel or
WireGuard — never port-forward 8080 straight to the internet.
