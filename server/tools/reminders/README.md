# Mac 提醒事项采集器 / Reminders collector

把 Mac「提醒事项」里**一个**清单（按 id 定位）的未完成条目，连同本地时区的到期时间与「全天」标记，
每 5 分钟 POST 到服务器 `POST /api/tasks`。没有到期日的条目也发（`due` 为 `null`）。
看板右栏「今日任务」因此由真实清单驱动（规则见 `docs/spec.md` 的 M23 及其修订段）。未完成的**重复提醒**若昨天未勾且今天命中重复规则，`due` 输出为今天同一时刻（昨天那次放弃）；非重复与无到期日条目行为不变；详见 `docs/adr/0017-recurring-reminders-expand-today.md`。

Pushes the unfinished items of **one** Reminders list (located by id) with their local-time due date
and an all-day flag every five minutes to `POST /api/tasks`; a row without a due date is sent too
(`due` null). The board's today's-tasks column is therefore driven by the real list (rules: the
M23 section of `docs/spec.md` and its revision). An unfinished **recurring** reminder left unticked
yesterday whose rule matches today is output with `due` today at the same time (yesterday's
occurrence is dropped); non-recurring and dateless rows are unchanged; see
`docs/adr/0017-recurring-reminders-expand-today.md`.

Pushes the unfinished, due-dated items of **one** Reminders list (located by id) to
`POST /api/tasks` every five minutes, so the board's 「今日任务」 column is driven by the real list
(see M23 in `docs/spec.md`).

| 文件 / File | 作用 / Role |
| --- | --- |
| `collector.swift` | EventKit：读一个清单 → 一行 JSON（`collectedAt`、`items[].due` 都是**本地** ISO），并把今天应发生的重复提醒展开到今天。/ Reads one list via EventKit and prints one JSON line with local-time timestamps, expanding recurring reminders due today. |
| `run.sh` | 用 `/usr/bin/swift` 跑 `collector.swift`，非 `--dry-run` 时把 JSON POST 给服务器。/ Runs `collector.swift` via `/usr/bin/swift`; POSTs unless `--dry-run`. |
| `local.readpico.reminders.plist` | launchd 任务：`StartInterval` 300 s，日志到 `~/Library/Logs/readpico-reminders.log`。/ The launchd job, 300 s interval, logs to that file. |

## 中文

### 1. 先干跑

```bash
bash server/tools/reminders/run.sh --dry-run
```

打印一行 JSON。`items` 里是**未完成**的条目，含没有到期日的（`due` 为 `null`、`allDay` 为 `false`）；
`due` 形如 `2026-12-14T19:00:00+08:00`（本地时区，不是 UTC）。这一步不联网。

换清单：`READPICO_LIST_ID=<清单 id> bash … --dry-run`。

### 2. 取清单 id

清单**只能按 id 定位**：App 里显示中文名，AppleScript 里是英文名，按名字匹配迟早对不上。

```bash
osascript -e 'tell application "Reminders" to get id of every list'
```

把要采的那一册 id 写进 `READPICO_LIST_ID`（launchd 下写在 plist 的 `EnvironmentVariables` 里）。
不设就用脚本里的缺省 id。

### 3. 安装

```bash
chmod +x server/tools/reminders/run.sh
```

1. 改 `local.readpico.reminders.plist` 里的**两处绝对路径**：`ProgramArguments` 第二个元素指向
   本机 `run.sh` 的真实绝对路径（launchd 不展开 `~`，也不认工作目录），日志路径指向本机存在的目录。
2. 拷进用户级 LaunchAgents 并注册：

```bash
cp server/tools/reminders/local.readpico.reminders.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.readpico.reminders.plist
# 立刻跑一次，不必等 5 分钟 / run it now instead of waiting five minutes
launchctl kickstart -k gui/$(id -u)/local.readpico.reminders
```

3. 看日志：`tail -f ~/Library/Logs/readpico-reminders.log`，正常是每 5 分钟一行
   `posted 4 items -> http://127.0.0.1:8080/api/tasks`。

服务器不在本机时，在 plist 里加：

```xml
<key>EnvironmentVariables</key>
<dict>
	<key>READPICO_SERVER</key>
	<string>http://192.168.1.10:8080</string>
</dict>
```

### 4. 口令（可选）

服务器设了 `READPICO_PASSWORD` 才需要；现网部署是留空 + `READPICO_TRUST_LAN=1`，**不需要口令文件**。

```bash
mkdir -p ~/.config/readpico
printf '你的口令\n' > ~/.config/readpico/server-password
chmod 600 ~/.config/readpico/server-password
```

有且非空时 `run.sh` 自动带 `-u readpico:<口令>`；文件不存在或为空就不带 `-u`。口令不进日志。

### 5. 排查

- **第一次运行没数据**：多半是还没给「提醒事项」授权。首次需授予**提醒事项完整访问权限**（EventKit）；可先在终端手动跑 `bash server/tools/reminders/run.sh --dry-run` 触发前台授权，在系统设置 → 隐私与安全性 → **提醒事项** 里允许完整访问。拒绝过就先在那里撤销再跑一次。
- **是否还在采**：`GET /api/tasks` 的 `collectedAt` 就是最近一次成功采集的时间。它停住不动 =
  采集端有问题；服务器侧 30 分钟后会在看板标题上标「数据过期」。
- **退出码**：`2` 清单不存在（`{"error":"list_not_found"}`，先核对 id）；`3` 提醒事项读不到
  （`{"error":"reminders_unavailable"}`，多为 TCC）；`7` curl 连不上服务器（`READPICO_SERVER`
  写错或服务没起）。
- 失败时 `run.sh` 把 collector 的 `error` JSON 原样打到 stdout 并以同样的非零码退出，不会静默吞掉。

### 6. 卸载

```bash
launchctl bootout gui/$(id -u)/local.readpico.reminders
rm ~/Library/LaunchAgents/local.readpico.reminders.plist
rm ~/Library/Logs/readpico-reminders.log
```

只想临时停用、保留配置：只跑第一行 `bootout`；恢复时 `launchctl bootstrap gui/$(id -u) <plist>`。

卸载后服务器上的 `data/tasks.json` 还在，看板会沿用最后一份快照并在 30 分钟后标「数据过期」。
想彻底回到手填看板：`rm /opt/readpico-server/data/tasks.json`（容器内路径 `/app/data/tasks.json` 同源）。

### 7. 重启、休眠与登出

- **重启 / 重新登录会自动生效**：`~/Library/LaunchAgents/` 里的 plist 在登录时由 launchd 加载，
  `RunAtLoad` 让它一登录就跑一次。不需要重装。
- **必须已登录图形会话**：LaunchAgent 在 `gui/<uid>` 域，开机停在登录窗口时不跑；FileVault 重启后
  也要先登录。
- **睡眠期间不跑**：`StartInterval` 在睡眠中不计时，唤醒后 launchd 补跑一次。
- **授权可能失效**：系统大版本升级后，若无可避免权限被重置，采集器会报
  `{"error":"reminders_unavailable"}`；到「系统设置 → 隐私与安全性 → 提醒事项」里重新授予完整访问权限即可。

## English

### 1. Dry run first

```bash
bash server/tools/reminders/run.sh --dry-run
```

It prints one JSON line and touches no network. `items` holds the unfinished rows, including those
without a due date (`due` null, `allDay` false); `due` reads like `2026-12-14T19:00:00+08:00` —
local time, never UTC. Use `READPICO_LIST_ID=<id>` to point at another list.

### 2. Find the list id

A list is located **by id only**: the app shows a localized name while AppleScript sees the English
one, so name matching breaks sooner or later.

```bash
osascript -e 'tell application "Reminders" to get id of every list'
```

Put the id in `READPICO_LIST_ID` (under launchd, in the plist's `EnvironmentVariables`); leave it
out to use the default baked into the script.

### 3. Install

`chmod +x run.sh`, then edit the **two absolute paths** in `local.readpico.reminders.plist` (the
`run.sh` one and the log one — launchd expands neither `~` nor a working directory), then:

```bash
cp server/tools/reminders/local.readpico.reminders.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.readpico.reminders.plist
launchctl kickstart -k gui/$(id -u)/local.readpico.reminders
```

Follow `~/Library/Logs/readpico-reminders.log`; a healthy run adds one line every five minutes:
`posted 4 items -> http://127.0.0.1:8080/api/tasks`. For a server on another host, add
`READPICO_SERVER` under `EnvironmentVariables` in the plist.

### 4. Password (optional)

Only needed when the server sets `READPICO_PASSWORD`; the live deployment leaves it empty and uses
`READPICO_TRUST_LAN=1`, so no password file is required. When
`~/.config/readpico/server-password` exists and is non-empty, `run.sh` adds
`-u readpico:<password>`; otherwise it sends none. The password never reaches the log.

### 5. Troubleshooting

On first run, grant **full access to Reminders** (EventKit): run
`bash server/tools/reminders/run.sh --dry-run` in a terminal once to trigger the foreground
authorization prompt, then allow full access under System Settings → Privacy & Security →
**Reminders**. To check
whether collection still works, look at `collectedAt` from `GET /api/tasks`; the server marks the
board 「数据过期」 after 30 minutes without a fresh snapshot. Exit codes: `2` list not found, `3`
Reminders unreadable (usually TCC), `7` curl cannot reach `READPICO_SERVER`. The collector's `error`
JSON is passed through to stdout with the same non-zero code rather than swallowed.

### 6. Uninstall

```bash
launchctl bootout gui/$(id -u)/local.readpico.reminders
rm ~/Library/LaunchAgents/local.readpico.reminders.plist
```
