/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：readpico-canvas 命令行。send 默认发 16 级灰阶 PNG，`--1bpp` 才走预抖动
 * 直传，`--persist` 请求设备重启后保留；dashboard 把 JSON 看板渲染成 16 级灰阶
 * PNG 后推送（`--1bpp` 改用黑白直传），schedule 用 launchd 定时跑 dashboard；
 * state 读设备状态，font 把本地 TTF 写进设备卡上 fonts/，discover 用 mDNS 列设备。
 * 菜单栏 App 复用同一个 Kit。
 *
 * English: readpico-canvas command line. `send` sends a 16-level grayscale PNG by
 * default and only takes the pre-dithered direct frame with `--1bpp`; `--persist`
 * asks the device to keep the frame across reboots. `dashboard` renders and pushes a
 * JSON task board as a 16-level grayscale PNG (`--1bpp` switches to monochrome), and
 * `schedule` runs it on a launchd timer. `state` reads device status, `font` writes a local
 * TTF into the card's fonts/ and `discover` lists devices over mDNS; the menu bar app reuses
 * the same kit.
 *
 * 冻结：不内置设备地址或凭据。
 * Frozen: No built-in device address or credentials.
 */

import Foundation
import ReadPicoKit

@main
struct ReadPicoCanvasCLI {
    static func usage() -> Never {
        FileHandle.standardError.write(Data(
            """
            用法 / usage:
              readpico-canvas send <设备地址或IP / host or IP> <图片 / image> [--1bpp] [--persist] [--landscape]
              readpico-canvas dashboard <设备地址或IP> <看板 JSON / dashboard> [--1bpp] [--persist] [--landscape]
                                       [--font-size small|standard|large|xlarge] [--preview <PNG>] [--page <n>]
              readpico-canvas dashboard <看板 JSON> --render [--landscape] [--preview <PNG>] [--page <n>]
              readpico-canvas schedule install --host <设备地址或IP> --spec <看板 JSON> --yes [--every <秒 / seconds>] [--1bpp] [--landscape] [--city <地名>] [--font-size <档位>] [--dry-run]
              readpico-canvas schedule status
              readpico-canvas schedule remove
              readpico-canvas state <设备地址或IP>
              readpico-canvas font <设备地址或IP> <本地 TTF / local TTF> [--overwrite]
              readpico-canvas listen-sim <设备地址或IP> <book.readerbook> [--chapter <id>] [--step <秒>] [--no-seek] [--dry-run]
              readpico-canvas discover [秒数 / seconds]

            send 默认发送 16 级灰阶 PNG；--1bpp 改用黑白直传。--persist 要求设备重启后仍显示。
            --landscape 发送 1216×684 横版帧；发送前先用 GET /state 核对设备朝向。
            send sends a 16-level grayscale PNG by default; --1bpp uses the monochrome direct frame.
            --persist keeps the frame across reboots.
            --landscape sends a 1216x684 landscape frame; GET /state is checked before sending.

            dashboard 默认发送 16 级灰阶 PNG；--1bpp 改用黑白直传。--render 只生成本地预览，不联网。
            内容超出一页时自动分页并整组发送；--font-size 覆盖 JSON 的 font_size，--page 选择预览页。
            schedule 默认也跟随 PNG；--1bpp 才发黑白。schedule 不加 --persist，避免每次刷新都写闪存。
            dashboard sends a 16-level grayscale PNG by default; --1bpp uses the monochrome frame.
            Overflowing boards paginate and send the whole page set; --font-size overrides the
            JSON font_size and --page picks the preview page. --render only writes a local preview
            and never uses the network. schedule follows the PNG default too; --1bpp opts into
            monochrome. schedule never passes --persist, so periodic refreshes do not wear the
            canvas partition.

            listen-sim 读一章 .readerbook，上传后按句子步进，接收设备 tap/control；不播音频。
            设备需停在听书页并已配网；--dry-run 只打印 payload 大小，Ctrl-C 断开 WebSocket。
            listen-sim reads one .readerbook chapter, uploads and steps by sentence while
            receiving device tap/control; it plays no audio. The device must sit on the listen
            page with WiFi configured. --dry-run only prints sizes; Ctrl-C closes the WebSocket.

            """.utf8
        ))
        exit(2)
    }

    static func main() async {
        let arguments = CommandLine.arguments
        guard arguments.count >= 2 else { usage() }

        switch arguments[1] {
        case "send" where arguments.count >= 4:
            var usePNG = true
            var persist = false
            var landscape = false
            for option in arguments[4...] {
                switch option {
                case "--png": usePNG = true
                case "--1bpp", "--mono": usePNG = false
                case "--persist": persist = true
                case "--landscape": landscape = true
                default: usage()
                }
            }
            await send(host: arguments[2], path: arguments[3], usePNG: usePNG, persist: persist,
                       orientation: CanvasOrientationOption.orientation(landscape: landscape))
        case "dashboard":
            await DashboardCommand.run(Array(arguments.dropFirst(2)))
        case "schedule":
            ScheduleCommand.run(Array(arguments.dropFirst(2)))
        case "state" where arguments.count == 3:
            await state(host: arguments[2])
        case "font" where arguments.count >= 4:
            await FontCommand.run(Array(arguments.dropFirst(2)))
        case "listen-sim" where arguments.count >= 4:
            await ListenSimCommand.run(Array(arguments.dropFirst(2)))
        case "discover" where arguments.count == 2 || arguments.count == 3:
            let seconds = arguments.count == 3 ? Double(arguments[2]) ?? 5 : 5
            await discover(seconds: seconds)
        default:
            usage()
        }
    }

    private static func send(
        host: String,
        path: String,
        usePNG: Bool,
        persist: Bool,
        orientation: CanvasOrientation
    ) async {
        do {
            let raw = try Data(contentsOf: URL(fileURLWithPath: path))
            let payload: Data
            let kind: String
            if usePNG {
                payload = try ImagePreparer().prepare(data: raw, orientation: orientation)
                kind = "PNG"
            } else {
                payload = try ImagePreparer().prepareBitmap(data: raw, orientation: orientation)
                kind = "1bpp"
            }
            print("已转换 / prepared: \(orientation.width)x\(orientation.height) \(orientation.rawValue) \(kind), \(payload.count) 字节 / bytes")
            await CanvasOrientationOption.check(host: host, orientation: orientation)
            let client = CanvasClient()
            let response = usePNG
                ? try await client.send(image: payload, to: host, persist: persist)
                : try await client.send(bitmap: payload, to: host, persist: persist)
            let summary = response.body.trimmingCharacters(in: .whitespacesAndNewlines)
            print("设备已接收 / device: \(summary)")
            exit(0)
        } catch {
            FileHandle.standardError.write(Data("失败 / failed: \(error)\n".utf8))
            exit(1)
        }
    }

    private static func state(host: String) async {
        do {
            let state = try await StateClient().fetch(from: host)
            let pages = state.pageCount.map { " pages=\($0) page=\((state.pageIndex ?? 0) + 1)" } ?? ""
            print("\(state.mode) ready=\(state.ready) orientation=\(state.canvasOrientation.rawValue) \(state.width)x\(state.height) ssid=\(state.ssid) ip=\(state.ip) frames=\(state.frames) failures=\(state.failures) last=\(state.lastMs)ms\(pages)")
            exit(0)
        } catch {
            FileHandle.standardError.write(Data("失败 / failed: \(error)\n".utf8))
            exit(1)
        }
    }

    private static func discover(seconds: Double) async {
        let discovery = DeviceDiscovery { _ in }
        let devices = await discovery.browse(timeout: seconds)
        if devices.isEmpty {
            print("未发现设备 / no devices found")
            exit(1)
        }
        for device in devices {
            let address = device.port == CanvasProtocol.port ? device.host : "\(device.host):\(device.port)"
            print("\(device.name)\t\(address)")
        }
        exit(0)
    }
}
