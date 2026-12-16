# Read Pico 推送服务 / Read Pico push service

把照片（灰度 PNG，多页组）或时钟快照（`POST /clock` JSON，设备自绘）按定时推到同一内网里的
「小纸 Pico」无线屏幕页，并提供书库上传与同步。
Pushes photos (gray PNG, multi-page groups) or clock snapshots (the `POST /clock` JSON the device
paints itself) on a timer to the Read Pico wireless screen page on the same LAN, and keeps the
book library upload and sync path.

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

### 2. 字体

服务器不渲染任何文字：时钟看板由设备端按 `POST /clock` 快照自绘，照片路径只做灰度缩放与量化。
所以本进程不需要 CJK 字体，也不读 `READPICO_FONT`。

### 3. 环境变量

| 变量 | 缺省 | 含义 |
| --- | --- | --- |
| `READPICO_CONFIG` | `./data/config.json` | 配置文件路径；不存在时首次启动写一份缺省值（目录会一起建） |
| `READPICO_PORT` | `8080` | 监听端口，只接受 1..65535 的整数 |
| `READPICO_PASSWORD` | 空 | 空 = 只允许本机直连；设了就要求 Basic 口令，用户名固定 `readpico` |
| `READPICO_TRUST_LAN` | 空（关） | 无口令时设为 `1` 额外放行私有网段；设了口令后无效；带反代头的请求仍拒绝 |
| `READPICO_FONT` | 空 | 已不使用；服务器不渲染文字，不读此变量 |

### 4. 首次运行

```bash
npm start
# listen 0.0.0.0:8080, device 127.0.0.1:80, every 300000 ms, auth localhost-only
```

启动日志只有一行：监听地址、设备地址、推送间隔、鉴权方式。

先确认进程活着：`curl http://<服务器>:8080/api/health` 应返回 `{"ok":true,"version":"0.0.0"}`
（唯一免鉴权的路由）；设了口令的部署加上 `-u readpico:<口令>`。
把设备地址与推送配置写进去（下面是一份合法现配置，未写的段按缺省补齐）：

```bash
curl -u readpico:<口令> -X PUT http://<服务器>:8080/api/config \
  -H 'Content-Type: application/json' \
  -d '{"device":{"host":"192.168.1.20","port":80},
       "push":{"intervalMs":300000,"persist":false,"source":"clock","image":null,
               "slideshowSeconds":300,"order":"sequential",
               "photoFit":"cover","rotatePortrait":false}}'
```

也可以直接编辑 `data/config.json` 后重启。字段含义：

- `push.intervalMs`：两拍间隔毫秒，整数且最小 60000，与设备插电时的整屏限频一致。
- `push.persist`：是否要求掉电保留。
- `push.source`：内容源，`clock`（时钟看板，设备自绘）或 `image`（照片）。
- `push.image`：`source=image` 时选中的照片文件名；`null` 或空串表示照片池轮播、不预选。
- `push.slideshowSeconds`：组内自动翻页间隔秒，`0` 关闭，否则 60..86400 的整数。
- `push.order`：照片轮播取图顺序，`sequential` 或 `shuffle`。
- `push.photoFit`：照片适配，`cover`（铺满裁切）或 `contain`（完整显示）。
- `push.rotatePortrait`：是否自动旋转竖图（布尔）。
- `clock`：`city`（`name`、`latitude`、`longitude`）、`quote`（`text` 与可选 `author`，`null`
  按日轮换内置池）、`deviceFont`（卡上字体名，不含 `.ttf`，`null` 用设备当前阅读字体）。

时钟快照走设备 `POST /clock` JSON，由设备自绘；照片按灰度 PNG 推，可组成多页组。
旧配置缺少的新字段按缺省补齐，旧的内容源名归一为 `clock`。
照片存在配置文件旁边的 `data/images/`，文件名是内容的 sha1 前 12 位加后缀，网页或
`POST /api/image` 传进来都会落在这里；`push.image` 写的就是这个文件名。
书库存在同一层的 `data/books/`：文件名保留原样（先 `basename`，再把不认的字符换成 `_`），
扩展名只认 `.txt` / `.epub`，单本最多 64 MiB。

### 5. 网页怎么用

`npm start` 之后，浏览器打开 `http://<服务器>:8080/` 就是全部操作，不用装 App、没有构建步骤。

页面顶部三个功能栏：**照片 / 书库 / 设备**，默认打开「设备」；当前栏记在地址的
`#photo` / `#books` / `#device` 里，刷新或分享链接仍停在同一栏。数据在页面载入时取一次，
之后只在操作、切栏、切回标签页或窗口重新可见时按需刷新，没有定时轮询。

设了口令时，任何 401 会在页面下方弹出一次口令表单；口令只存在当前标签页的 `sessionStorage`，
关掉标签页就没了，不写 `localStorage`，也不拼进 URL。没设口令（只允许本机直连）时不会弹。

**设备栏**（默认）：

- 状态卡：右上角状态胶囊显示「在线」（在画布页）/「不在画布页」/「离线」，事实行列出电源
  （USB 与充电态）、已收帧、内容源、所在页，以及上次推送结果与尝试时间；超过一个
  `push.intervalMs` 没有成功推送会标出降级原因（含朝向与内容源不一致的提示）。
- 内容源开关：「时钟看板」与「照片轮播」两态互斥，点选后把 `push.source` 写回配置并立即推一拍；
  点当前已激活的项等于重推当前内容源。下方提示当前推的是哪一路（照片带文件名，时钟看板带城市）。
- 「立即推送」：调 `POST /api/push`，按钮在请求期间禁用，结果按返回状态显示；推送成功后自动取一次
  设备屏幕。
- 设备屏幕卡：`GET /api/device/screen.png` 给的是设备面板上的真实像素，只在画布页取得到；点
  「刷新屏幕」取一次，不自动刷新（409 显示「不在画布页」，502 显示「读不到设备」）。「显示大小」
  滑块 30%–150%，倍数存在 `localStorage`（口令仍在 `sessionStorage`）；三档朝向按钮（竖屏 / 横屏 /
  自动）调 `PUT /api/device/orientation`，200 只表示设备受理，结果点「刷新屏幕」看。画面下方显示
  朝向与画面尺寸。
- 卡片提示定时推送间隔以 `GET /api/config` 的 `push.intervalMs` 为准，只读显示。

**照片栏**：

- 拖拽文件到投放区或用文件选择器多选（`accept` 含常见图片与 `.heic` / `.heif`），点「上传」；
  单次最多 20 张，单张最多 50 MiB，收 PNG / JPEG / WebP / GIF / BMP / HEIC。上传成功报
  「已上传 N 张」，部分失败把后端原因写在同一行；成功后刷新缩略图宫格。
- 缩略图宫格按修改时间倒序列出全部照片，滚动进视口才加载缩略图（`/api/image/:id/thumb`，JPEG
  最长边 320）；每格显示时间与大小，点开进大图查看。
- 大图查看：显示大图（`/api/image/:id/view`，JPEG 最长边 1600）与文件名、大小、时间，三个按钮：
  「立即显示照片」把内容源设为 `image` 并选中这张，写配置后立即推一拍；「删除」确认后调
  `DELETE /api/image/:id`，删的是当前正在推的照片时后端自动换到剩余里最新一张（没有则清空）；
  「关闭」收起查看区。
- 轮播设置表单：轮播顺序（顺序 / 随机，对应 `push.order`）、自动翻页间隔（关闭 / 1 分钟 /
  5 分钟 / 30 分钟 / 1 小时，对应 `push.slideshowSeconds`，配置了其他整数秒会补显示一个
  「N 秒」选项）、照片适配（铺满裁切 `cover` / 完整留白 `contain`，对应 `push.photoFit`）、
  自动旋转竖图（关 / 开，开启时竖图逆时针转 90°，对应 `push.rotatePortrait`）。
  「保存轮播设置」先读整份配置再只改这四个字段，写成功后提示「设置已保存」，不自动重推。

**书库栏**：

- 顶部一行设备状态：就绪时报剩余空间，设备不在传书页时提示切页，读不到设备时提示核对网络。
- 选一本 TXT / EPUB（≤ 64 MiB）点「上传」，成功后刷新列表并提示「已上传 <名> <KB>」；列表每行
  显示名字、大小、时间，右侧标出设备状态：`设备已有`（同名同大小）/ `只在服务器` / `大小不同`，
  设备读不到时标 `设备状态未知`。
- 「同步到设备」调 `POST /api/books/sync`：按服务器书库与设备书目的对照，把设备没有或大小不同的书
  一本一本推过去，一次最多 10 本，剩下的留给下一次；提示行报告推了哪几本、还剩几本，以及失败的
  书名与原因；设备不在传书页时把后端的 `hint` 原样显示出来。

### 6. 常用接口

除 `GET /api/health` 外，`/api` 下的路由都要过口令校验。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/api/health` | 进程是否活着，唯一免鉴权的路由；回 `{ ok, version }` |
| GET | `/api/config` | 读整份配置（`device` / `push` / `clock` 三段） |
| PUT | `/api/config` | 校验并替换整份配置，写盘后重建调度器、立即生效；非法回 400 |
| POST | `/api/push` | 立刻推一拍，回 `pushed` / `skipped` / `render_failed` / `push_failed` 结果 |
| POST | `/api/image` | 上传照片（`multipart/form-data`，字段 `file`，单次 1..20 个，单张 ≤ 50 MiB，可带 `fit=contain\|cover`、`rotate=0\|90\|180\|270`）；单个回 `{ id, bytes, width, height }`，多个回 `{ results: [...] }` |
| GET | `/api/images` | 已存照片清单 `{ images: [{ id, bytes, modified }] }`，按修改时间倒序，最多 1000 条 |
| GET | `/api/image/:id` | 照片原图字节，类型按存盘扩展名 |
| GET | `/api/image/:id/thumb` | 缩略图 JPEG（最长边 320），可公开缓存 1 小时 |
| GET | `/api/image/:id/view` | 大图 JPEG（最长边 1600），可公开缓存 1 小时 |
| DELETE | `/api/image/:id` | 删一张照片；删的是当前 `push.image` 时换成剩余里最新的一张（没有则 `null`）；不存在 404 |
| GET | `/api/device` | 设备所在页、USB 与充电态、已收帧、上次结果与健康度；读不到回 `{ ok:false, reason:"unreachable", ... }` |
| GET | `/api/device/screen.png` | 设备面板当前画面代理成 PNG（正立；4bpp 展开为 8 位灰）；响应带 `X-Device-Orientation`，不缓存；不在画布页 409，读不到或帧不对 502 |
| PUT | `/api/device/orientation` | 远程切朝向，正文 `{ gear: "portrait" \| "landscape" \| "auto" }`；200 只表示设备受理；不在画布页 409，读不到 502 |
| POST | `/api/tasks` | 投递任务快照（JSON），合法回 204；不合法回 400 且不覆盖上一份 |
| GET | `/api/tasks` | 回读任务快照；还没投递过 404 `{ error: "no_snapshot" }` |
| POST | `/api/book` | 上传一本书（`multipart/form-data`，字段 `file`，扩展名只收 `.txt` / `.epub`，≤ 64 MiB），回 `{ name, bytes }`；同名同大小幂等，同名不同大小覆盖 |
| GET | `/api/books` | 服务器书目与设备书目对照 `{ server: [{ name, bytes, modified }], device: { ok, freeBytes?, items?, reason? } }`；设备读不到时 HTTP 仍 200 |
| POST | `/api/books/sync` | 把设备没有或大小不同的书推过去，一次最多 10 本；回 `{ ok, pushed, skipped, failed, remaining }`，设备不在传书页时回 `{ ok:false, reason, hint }` |
| DELETE | `/api/book?name=` | 删服务器上的一本书（不动设备），不存在 404 |
| GET | `/`、`/style.css`、`/app.js` | 网页壳，免鉴权（数据都在 `/api` 后面） |

### 7. 开机自启

```bash
sudo useradd --system --home /opt/readpico-server --shell /usr/sbin/nologin readpico
sudo mkdir -p /opt/readpico-server && sudo chown readpico:readpico /opt/readpico-server
# 把 server/ 的内容（含编译产物 dist/, node_modules/）放到 /opt/readpico-server
sudo cp deploy/readpico-server.service /etc/systemd/system/
sudo systemctl enable --now readpico-server
journalctl -u readpico-server -f
```

口令、端口写进 `/etc/readpico.env`（unit 用 `EnvironmentFile=-` 可选加载，文件不存在也能起）：

```ini
READPICO_PASSWORD=change-me
READPICO_PORT=8080
```

### 8. Docker 部署

前置只有 Docker Engine（含 `compose` 插件），宿主**不用**装 Node：镜像里带 Node 22 与
`libnss-mdns`（服务器不渲染文字，不需要 CJK 字体）。数据只落在宿主的 `server/data/`。

```bash
cd server
printf 'READPICO_PASSWORD=change-me\n' > .env       # 口令放这里；.env 不要入库；可留空（只允许本机直连）
sudo mkdir -p data && sudo chown -R 1000:1000 data  # 容器内 node 是 uid 1000，否则写配置/照片/书会 500
docker compose up -d --build
docker compose logs -f
```

验证进程活着（`/api/health` 是唯一免鉴权的路由）：

```bash
curl http://127.0.0.1:8080/api/health
# {"ok":true,"version":"0.0.0"}
```

`.env` 里还可以写 `READPICO_TRUST_LAN=1`（无口令时额外放行私有网段，设了口令无效；
`docker-compose.yml` 已透传该键）。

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

Docker 与 systemd 是**二选一**，两个同时跑会抢 8080。

### 9. 安全边界

服务是**明文 HTTP + Basic**，只适合内网：Basic 只是把 `口令` 做了一次 base64，网线上抓得到。

经反代 / 隧道暴露时**必须**设 `READPICO_PASSWORD`：没设口令时服务默认只信任真正的本机直连——
地址必须是回环地址，而且请求不带任何反代头（`X-Forwarded-For`、`Forwarded`、`CF-Connecting-IP`、
`X-Real-IP`），带这些头的请求一律 401。无口令时把 `READPICO_TRUST_LAN` 设为 `1` 会额外放行私有
网段，但反代头与公网地址仍一律拒绝；设了口令后这个开关无效。反代与隧道会让外部请求看起来来自
127.0.0.1，所以「不设口令」不能和「只有本机能用」画等号。

要跨网访问，请先设好口令，再套 Cloudflare Tunnel 或 WireGuard 之类的加密隧道：

```bash
cloudflared tunnel --url http://127.0.0.1:8080
```

**不要把 8080 直接映射到公网**，也不要在路由器上做 8080 的端口转发。

---

## English

### 1. Install and run

Node **22 or newer** is required (`fetch`, `AbortSignal.timeout` and `node --test` all need it).

```bash
cd server
npm ci
npm run build
npm start
```

`npm start` runs the compiled entry `dist/src/server/main.js`, so rebuild after editing.
Host tests take no port and touch no device: `npm test`.

### 2. Fonts

The server paints no text: the device draws the clock board itself from the `POST /clock`
snapshot, and the photo path only scales and quantises gray levels. So this process needs no CJK
font and never reads `READPICO_FONT`.

### 3. Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `READPICO_CONFIG` | `./data/config.json` | config file path; written with defaults on first boot (directory created too) |
| `READPICO_PORT` | `8080` | listen port, an integer in 1..65535 only |
| `READPICO_PASSWORD` | empty | empty = direct local connections only; when set, Basic auth with the fixed user name `readpico` |
| `READPICO_TRUST_LAN` | empty (off) | with no password, `1` additionally allows private LAN ranges; has no effect once a password is set; requests carrying proxy headers are still refused |
| `READPICO_FONT` | empty | unused; the server paints no text and does not read it |

### 4. First run

```bash
npm start
# listen 0.0.0.0:8080, device 127.0.0.1:80, every 300000 ms, auth localhost-only
```

The startup log is one line: listen address, device address, push interval and auth mode.

Check the process is alive first: `curl http://<server>:8080/api/health` should answer
`{"ok":true,"version":"0.0.0"}` (the only route without a password check); add
`-u readpico:<password>` on deployments with a password. Set the device address and push config
with a valid current config — omitted sections are filled from defaults:

```bash
curl -u readpico:<password> -X PUT http://<server>:8080/api/config \
  -H 'Content-Type: application/json' \
  -d '{"device":{"host":"192.168.1.20","port":80},
       "push":{"intervalMs":300000,"persist":false,"source":"clock","image":null,
               "slideshowSeconds":300,"order":"sequential",
               "photoFit":"cover","rotatePortrait":false}}'
```

Or edit `data/config.json` and restart. Field meanings:

- `push.intervalMs`: milliseconds between ticks, an integer of at least 60000, matching the device's
  plugged-in screen rate limit.
- `push.persist`: whether a flash write is wanted.
- `push.source`: what to push, `clock` (the clock board, painted by the device) or `image` (photos).
- `push.image`: the selected photo file name when `source=image`; `null` or an empty string means
  the photo-pool slideshow runs without a pre-selection.
- `push.slideshowSeconds`: seconds between automatic paging in a group; `0` turns it off, otherwise
  an integer in 60..86400.
- `push.order`: photo slideshow order, `sequential` or `shuffle`.
- `push.photoFit`: photo fit, `cover` (fill and crop) or `contain` (show the whole photo).
- `push.rotatePortrait`: whether portrait photos are auto-rotated (boolean).
- `clock`: `city` (`name`, `latitude`, `longitude`), `quote` (`text` and optional `author`, `null`
  rotates the built-in pool daily), `deviceFont` (the card font name without `.ttf`, `null` uses the
  device's current reading font).

A clock snapshot goes to the device's `POST /clock` JSON and is painted by the device; photos ride
as gray PNGs and may form multi-page groups. Old configs get new fields filled from defaults, and
an old source name normalizes to `clock`.
Photos live in `data/images/` beside the config file, named by the content's sha1 prefix (12 chars)
plus an extension; uploads from the page or `POST /api/image` land there, and `push.image` names
that file.
Books live in `data/books/` next door: the name is kept as sent (after `basename`, with
unrecognised characters turned into `_`), the extension must be `.txt` or `.epub`, and one book
tops at 64 MiB.

### 5. The web page

After `npm start`, open `http://<server>:8080/` — that is the whole UI: no app to install, no build
step.

The top has three tabs — **Photo / Books / Device** — with Device open by default; the active tab
lives in the URL hash (`#photo` / `#books` / `#device`), so a reload or a shared link lands on the
same tab. Data is fetched once on load and then refreshed on actions, tab switches, returning to
the tab or when the window becomes visible again — there is no polling timer.

With a password set, any 401 opens a one-time password form at the bottom of the page; the password
stays in this tab's `sessionStorage` only, is gone when the tab closes, is never written to
`localStorage`, and never goes into a URL. With no password (direct local connections only) the
page does not ask.

**Device tab** (default):

- Status card: the top-right badge shows Online (on the Canvas page) / Not on the Canvas page /
  Offline; the facts list power (USB and charge state), accepted frames, content source, current
  page, and the last push outcome with its attempt time. More than one `push.intervalMs` without a
  successful push flags the degraded reason (including a hint when the gear and content source
  disagree).
- Content-source switch: Clock board and Photo slideshow are mutually exclusive; picking one writes
  `push.source` back to the config and pushes once immediately, and clicking the active one re-pushes
  the current source. The note below says which source is live (the photo file name, or the clock
  board's city).
- Push now: calls `POST /api/push`, is disabled while the request runs and shows the returned
  outcome; a successful push also fetches the device screen once.
- Device-screen card: `GET /api/device/screen.png` returns the real pixels on the device panel and
  only works on the Canvas page. Press Refresh screen to fetch it once; it never auto-refreshes
  (409 shows "not on the Canvas page", 502 shows "device unreachable"). The Display size slider
  runs 30%–150% and stores the multiplier in `localStorage` (the password stays in `sessionStorage`);
  the three gear buttons (portrait / landscape / auto) call `PUT /api/device/orientation` — a 200
  only means the device accepted it, so press Refresh screen to see the result. The orientation and
  image size show below the picture.
- The note card shows the timer's cadence read-only from `push.intervalMs` in `GET /api/config`.

**Photo tab**:

- Drop files on the drop zone or multi-select with the file picker (`accept` covers common images
  plus `.heic` / `.heif`) and press Upload. At most 20 photos per batch and 50 MiB each; PNG / JPEG /
  WebP / GIF / BMP / HEIC are accepted. A full success says "uploaded N photos"; partial failures
  show the backend's reason on the same line and a success refreshes the thumbnail grid.
- The thumbnail grid lists every photo newest-first and loads thumbnails lazily as they scroll into
  view (`/api/image/:id/thumb`, JPEG longest edge 320); each tile shows time and size, and a click
  opens the viewer.
- The viewer shows the large image (`/api/image/:id/view`, JPEG longest edge 1600) with file name,
  size and time and three buttons: Show photo now sets the source to `image` and selects this photo,
  saves the config and pushes once; Delete asks for confirmation and calls
  `DELETE /api/image/:id`, and when the deleted photo is the one being pushed the backend moves to
  the newest remaining photo (or clears it when none is left); Close hides the viewer.
- The slideshow form sets Order (sequential / shuffle, `push.order`), Slideshow interval (off /
  1 minute / 5 minutes / 30 minutes / 1 hour, `push.slideshowSeconds`; any other configured whole
  seconds get a dynamic "N seconds" option), Photo fit (fill and crop `cover` / whole photo
  `contain`, `push.photoFit`), and Rotate portrait (off / on; when on, portrait photos turn 90°
  counter-clockwise, `push.rotatePortrait`). Save slideshow settings reads the whole config first
  and changes only these four fields, reports "settings saved" and does not re-push by itself.

**Books tab**:

- The top line shows the device state: free space when ready, a switch-page hint when the device is
  off the Transfer page, or a network hint when the device cannot be read.
- Pick one TXT / EPUB (≤ 64 MiB) and press Upload; on success the list refreshes and reports the
  uploaded name and size. Each row shows name, size and time with a device-status tag on the right:
  already on device (same name and size) / server only / different size; when the device cannot be
  read the tag says device state unknown.
- Sync to device calls `POST /api/books/sync`: against the server library and the device's own list
  it pushes the books the device lacks or holds at another size, one at a time, at most 10 per call
  with the rest left for next time. The status line says which were pushed, how many remain, and
  which failed with their reasons; when the device is off the Transfer page the backend's `hint`
  is shown verbatim.

### 6. Common API routes

Every route under `/api` except `GET /api/health` passes the password check.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/health` | whether the process is alive; the only route without a password check; returns `{ ok, version }` |
| GET | `/api/config` | read the whole config (`device` / `push` / `clock` sections) |
| PUT | `/api/config` | validate and replace the whole config, save it and rebuild the scheduler so it takes effect at once; invalid bodies answer 400 |
| POST | `/api/push` | push one tick now; answers a `pushed` / `skipped` / `render_failed` / `push_failed` outcome |
| POST | `/api/image` | upload photos (`multipart/form-data`, field `file`, 1..20 per batch, 50 MiB each, optional `fit=contain\|cover` and `rotate=0\|90\|180\|270`); one file answers `{ id, bytes, width, height }`, several answer `{ results: [...] }` |
| GET | `/api/images` | stored photo list `{ images: [{ id, bytes, modified }] }`, newest first, at most 1000 rows |
| GET | `/api/image/:id` | original photo bytes, typed by the stored extension |
| GET | `/api/image/:id/thumb` | thumbnail JPEG (longest edge 320), publicly cacheable for an hour |
| GET | `/api/image/:id/view` | view JPEG (longest edge 1600), publicly cacheable for an hour |
| DELETE | `/api/image/:id` | delete one photo; when it is the current `push.image`, move to the newest remaining one (or `null`); 404 when missing |
| GET | `/api/device` | device page, USB and charge state, accepted frames, last outcome and health; unreadable answers `{ ok:false, reason:"unreachable", ... }` |
| GET | `/api/device/screen.png` | proxy the device panel's current picture as PNG (upright; 4bpp expanded to 8-bit gray); carries `X-Device-Orientation`, no cache; 409 off the Canvas page, 502 unreachable or bad frame |
| PUT | `/api/device/orientation` | set the gear remotely with body `{ gear: "portrait" \| "landscape" \| "auto" }`; 200 only means accepted; 409 off the Canvas page, 502 unreachable |
| POST | `/api/tasks` | post a task snapshot (JSON); valid bodies answer 204, invalid ones 400 and leave the previous file alone |
| GET | `/api/tasks` | read the task snapshot back; 404 `{ error: "no_snapshot" }` before the first post |
| POST | `/api/book` | upload one book (`multipart/form-data`, field `file`, extension `.txt` / `.epub` only, ≤ 64 MiB); answers `{ name, bytes }`; same name and size is idempotent, a different size replaces it |
| GET | `/api/books` | server library against the device's: `{ server: [{ name, bytes, modified }], device: { ok, freeBytes?, items?, reason? } }`; HTTP stays 200 when the device cannot be read |
| POST | `/api/books/sync` | push books the device lacks or holds at another size, at most 10 per call; answers `{ ok, pushed, skipped, failed, remaining }`, or `{ ok:false, reason, hint }` off the Transfer page |
| DELETE | `/api/book?name=` | delete one book from the server (leaves the device alone); 404 when missing |
| GET | `/`、`/style.css`、`/app.js` | page shell, no password check (data lives behind `/api`) |

### 7. Autostart

```bash
sudo useradd --system --home /opt/readpico-server --shell /usr/sbin/nologin readpico
sudo mkdir -p /opt/readpico-server && sudo chown readpico:readpico /opt/readpico-server
# put server/ (with dist/ and node_modules/) under /opt/readpico-server
sudo cp deploy/readpico-server.service /etc/systemd/system/
sudo systemctl enable --now readpico-server
journalctl -u readpico-server -f
```

Keep the password and port in `/etc/readpico.env`; the unit loads it when present:

```ini
READPICO_PASSWORD=change-me
READPICO_PORT=8080
```

### 8. Docker deployment

The only prerequisite is Docker Engine with the `compose` plugin; the host needs **no** Node — the
image carries Node 22 and `libnss-mdns` (the server paints no text, so no CJK font is needed). All
data stays in the host's `server/data/`.

```bash
cd server
printf 'READPICO_PASSWORD=change-me\n' > .env       # password lives here; keep .env out of git; may be empty (direct local connections only)
sudo mkdir -p data && sudo chown -R 1000:1000 data  # node is uid 1000 inside, a wrong owner turns writes into 500s
docker compose up -d --build
docker compose logs -f
```

Check the process is alive (`/api/health` is the only route without a password check):

```bash
curl http://127.0.0.1:8080/api/health
# {"ok":true,"version":"0.0.0"}
```

`.env` may also hold `READPICO_TRUST_LAN=1` (with no password, additionally allows private LAN
ranges; no effect once a password is set; `docker-compose.yml` already passes this key through).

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

Docker and systemd are **either/or** — running both fights over 8080.

### 9. Security boundary

Plain HTTP with Basic auth, for a LAN only: Basic is base64, not encryption.

Exposing it through a reverse proxy or tunnel **requires** setting `READPICO_PASSWORD`. With no
password set the service trusts direct local connections only by default: the address must be
loopback *and* the request must carry no proxy header (`X-Forwarded-For`, `Forwarded`,
`CF-Connecting-IP`, `X-Real-IP`) — any of them answers 401. With no password set, setting
`READPICO_TRUST_LAN=1` additionally allows private LAN ranges, while proxy headers and public
addresses are still refused; the switch has no effect once a password is set. A proxy or tunnel makes
outside requests look like they come from 127.0.0.1, so "no password" does not mean "only this
machine can reach it".

For access from outside, set a password first and then put it behind Cloudflare Tunnel or
WireGuard — never port-forward 8080 straight to the internet.
