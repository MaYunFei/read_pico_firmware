# Spec：插电与充电态优化（M18）

状态：已确认
更新：2026-12-11

## 目标

用户日常把这台设备长期插在 USB 电源上当墙钟/看板用。要让长期插电这件事**既安全又省**，
并且不牺牲拔电使用的体验。行为上要做到：

1. 设备知道自己正在充电（充电中 / 已充满 / 未充电 / 故障），并能对用户显示与据此调整自己的行为。
2. 充电中降低发热：不跑无意义的整屏高频刷新，动态区（跟手、整句反白）按需降级。
3. 充满后不再让用户看见充电呼吸灯。
4. 长期插电、无人交互时，设备把 WiFi 功耗压到省电档，**但不失去可达性**。
5. 拔掉电源后所有降级立即恢复常规体验，没有任何残留状态。

## 非目标

- **不改充电曲线**：PMU 主机协议只有「读充电状态」与「充电呼吸灯开关」，没有充电电流或截止电压命令，
  `BATTERY_SET_PROFILE`(0x0101) 在主机驱动里未实现。不设 `full_mv`、不做「80% 停充」、
  不动 `wake_on_charge`(0x0501)。这些都需要 PMU 固件配合，不在本轮。
  0x0504 只是**指示灯开关**，改不了充电电流或截止点；充满后设备仍在浮充，这是本轮接受的状态。
- 不断网：省电档只切 WiFi 省电档位（`WIFI_PS_MAX_MODEM`），不 `read_pico_net_stop()`、
  不停 HTTP 服务。「设备失联且叫不醒」这种状态本轮不引入。
- **不开 `CONFIG_PM_ENABLE` / 自动浅睡**：本机 120 MHz flash/PSRAM 是实验时序，
  EPD 上电流程还要毫秒级轮询 PGOOD，自动浅睡会同时踩这两个雷区，CPU 侧收益也远小于 WiFi 侧。
- 不做电量实测对比（用户已明确不需要）。
- 不改 VCOM、不改 SY7636A 的写路径（只读约束不变）。
- 不改看板排版、不改设备端时钟的走时逻辑。
- 不引入新的页面入口（用睡眠页的现有 chip 行与画布状态页的现有行位）。

## 验收标准

| # | 标准 | 怎么验证 |
| --- | --- | --- |
| 1 | `/state` 能读到充电状态与是否接电源（USB / 电池） | `curl /state` 输出含 `charge_state` 与 `on_usb`，插拔电源时值随之变化 |
| 2 | 充电中不发整屏高频刷新：整屏推送合并到不少于设定间隔，且始终呈现最新一帧；分钟时钟不受影响 | 纯函数宿主测试全绿；串口日志：充电中整页刷新间隔 ≥ 设定值；分钟 DU 仍每 60 s 一次 |
| 3 | 充满后灯全灭 | 目视：充满后无呼吸、无常亮；`/state` 读到 `charge_state` 为 `full`；再插电进入充电时呼吸灯恢复 |
| 4 | 插电且无人交互 N 分钟（睡眠页「省电」chip：关 / 3 / 10 / 30 分）切到 WiFi 省电档，`/state` 仍可达（延迟变大）；触摸、按键或图片推送（`POST /image`）立即回常规档 | 串口日志出现 `wifi ps max_modem` → 期间 `curl /state` 仍成功 → 触摸后日志出现 `wifi ps min_modem`；耗时记入日志 |
| 5 | 拔电后恢复常规：灯策略回落、刷新不再合并、WiFi 回到常规档 | 拔电 30 s 内 `/state` 可达，日志出现 `mains lost, normal mode` |
| 6 | 不回归：画布传图、听书、设备端时钟、字体入库全部正常 | `swift test` 211 条全绿；`run_canvas_host_tests.sh` / `run_font_store_host_tests.sh` ok；真机各页走一遍 |

## 已知约束

- 充电态来源：`pmu_snapshot_t.charge_state`（UNKNOWN / NOT_CHARGING / CHARGING / FULL_INFERRED / FAULT）。
  免帧快照 `PMU_REG_QUICK_BATTERY` 0x85 是 8 字节，`byte4 = charge_state`、`byte5 bit2 = charging`，
  一次 I2C 即可，充电策略只用这一条读，不读 64 字节 STATUS。
- 「是否接电源」取 STATUS `flags` 的 bit4 `CHARGE_PIN_HIGH`（需真机确认语义；不对时退回按 `charge_state` 推断）。
- 呼吸灯开关：`PMU_CMD_CONFIG_SET_CHARGE_LED`(0x0504)，`enable:u8`，0 关。它同时关掉
  「充电红呼吸」与「充满白常亮」，PMU 没有只关呼吸的分组开关。**该开关仅存 RAM**，
  CW32 复位后回默认 1，因此主机必须在开机和充电态变化时重发。
- `read_pico_pmu_cmd()` 没有互斥锁（靠 `read_response_for(seq)` 配对响应），
  充电策略只能在 `app_loop` 的统一 tick、页面 tick 或 `app_main` 这条单线程上发命令，
  不得为此开后台任务；`holds_pmu` 页面（自检）在场时让路。
- 灯开关必须**在开机与充电态变化时都重发**：只在开机发一次时，充电中开机、充满后就一直亮着。
  `read_pico_pmu_sync_charge_led()` 自己做去重（记住上次发出的 enable，相同则不发命令），
  所以可以放在 5 s 级 tick 上反复调用。
- 省电档要能被打断的路径：触摸与按键走 `app_loop` 的输入分发；只有图片推送（`POST /image`）在
  `canvas_sink` 里打活动戳。`GET /state`、`PUT /fonts`、`WS /listen` **不算**活动：看板轮询与长连接
  会把设备反复拉回常规档，省电档就白降了；它们本身在省电档下仍能正常收发，只是延迟变大。
  页面自己的轮询刷新**不算**活动（与 `app_loop` 现有「页面轮询不重置 idle」规则一致）。
- 真机实测（2026-12-11，T-005 固件）：183 s 踩到阈值打 `wifi ps max_modem`；期间 `curl /state` 200、
  约 0.44 s；`POST /image` 立即回落 `min_modem`；`GET /state` 不回落——与本条约束一致。
- 省电档必须可打断且不留残留：图片推送、按键、触摸都立即回 `MIN_MODEM`，
  不能出现「设备失联且叫不醒」或「拔电后还在省电档」。
- 取舍记录见 `docs/adr/0001-m18-plugged-eco-mode.md`。
