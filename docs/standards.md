# 本仓库的写法

> 权威来源是 [AGENTS.md](../AGENTS.md)。这份文件只把「写卡片时最容易踩的」摘出来，
> 主开发每张卡都会读，所以**控制在 100 行以内**。冲突时以 AGENTS.md 为准。

## 硬约束（违反即返工）

| 规则 | 说明 |
| --- | --- |
| 注释中英双语 | 单行 `// 中文。/ English.`；多行先中文一行、再英文一行。`.c` 内部用 `//`，头文件公开 API 与 struct 成员用 `///` |
| 禁碰 `components/epdiy/**` | 上游裁剪 fork，连注释都不改 |
| 禁碰生成/内置表 | `main/font/fallback.h`、`main/font/stb_truetype.h`、`components/e0470_epaper_waveform/waveforms/*.h` |
| 禁碰 `main/app/app_loop.c` | 加页只改 `main/app/app_registry.c` 的 `s_apps[]` |
| VCOM 与 SY7636A 只读 | 主机只读 PMU 里的 VCOM；不写 SY7636A 的 VCOM / VLDO / 放电 / 延时 / VCOMCTL |
| 不改既有 UI 字面量与日志字符串 | 新增日志可以，改既有文案不行（除非卡片明确要求） |
| 对外文案 | 中文「小纸 Pico」，英文与日文「Read Pico」；不得出现 Read/0 |
| 冻结段 | 代码文件头 `冻结 / Frozen:` 段是产品决策，改行为前必须先改那段并说明为什么变了 |

## 构建与验证命令

```bash
# 设备端（主开发用 build-impl，不占用管理者的 build/）
idf.py -B build-impl build

# 配套端
cd companion/ReadPicoKit && swift build && swift test

# 画布与字体入库的宿主测试
./tools/run_canvas_host_tests.sh
./tools/run_font_store_host_tests.sh

# 一键跑全部固件宿主测试（不需要 IDF；输出 PASS/FAIL/SKIP 汇总，任一失败非零退出）
./tools/run_all_host_tests.sh
# 只跑指定套件：./tools/run_all_host_tests.sh run_listen_host_tests
```

真机烧录与真机验收由架构师（管理者）执行，主开发**不烧录**。
自查真机画面（AI 可直接用）：`GET /api/device/screen.png` 或设备 `GET /screen?bpp=4`，见 `docs/ONBOARDING.md` §11.3。

## 分层与边界

- `main/apps/*.c`：一个文件一个 `app_desc_t`，回调纯度按 AGENTS.md 的契约表（`render()` 只画不写外设）。
- `main/canvas/`：帧的存、传、持久化，不画 UI。
- `components/read_pico_*/`：板级与协议，不依赖页面。
- `main/font/`：字形缓存与排版原语，不做页面级布局。

## 错误处理

- 设备端返回 `esp_err_t`，日志用 `ESP_LOGx(TAG, ...)`；不要在库层 `abort()`。
- 主机侧错误一律「带上下文的失败」，不要静默吞掉；HTTP 层用明确状态码（400/403/409/413/422/507 各有语义，见 `docs/PROTOCOL.md`）。

## 测试

- 能抽成无 ESP 依赖的纯函数就抽出来（例：`components/read_pico_font_store/include/font_store_policy.h`、
  `main/canvas/canvas_persist_header.h`），宿主测试直接编译。
- 抽不出来（HTTP 层、VFS、闪存分区）必须在卡片与报告里说明原因，并写进真机验收项。
- 修 bug 的测试要能反证：旧代码跑新测试必须失败。

## 常见改造对照

| 要做什么 | 照这个写 |
| --- | --- |
| 新增 HTTP 端点 | `components/read_pico_canvas/read_pico_canvas.c` 的路由表 + 同名 handler 的校验顺序 |
| 新增纯规则 + 宿主测试 | `components/read_pico_font_store/{include/font_store_policy.h,read_pico_font_store.c}` + `tools/font_store_host_test.c` |
| 新增页 | `main/apps/app_*.c` + `main/app/app_registry.c` 的 `s_apps[]` |
| 局部刷新 | `main/apps/app_canvas.c` 的 `canvas_present()` / `clock_area_physical()` |
| 持久化格式变更 | `main/canvas/canvas_persist_header.h`（改布局必须升版本号） |

## 工作流

本仓库用 `architect-dev` 双 session 工作流：架构师写 `docs/` 与 `tasks/`，主开发只写卡片允许的文件。
`tasks/` 是本地过程记录，**已被 `.gitignore` 忽略，不入库**（对应 AGENTS.md「过程记录内部闭环」）。
