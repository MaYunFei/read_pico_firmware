/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：readpico-canvas 命令行。send 默认预抖动 1bpp 直传，`--png` 走兼容的 PNG
 * 路径，`--persist` 请求设备重启后保留；state 读设备状态，discover 用 mDNS 列设备。
 * 菜单栏 App 复用同一个 Kit。
 *
 * English: readpico-canvas command line. `send` uses the pre-dithered 1bpp direct
 * frame by default; `--png` keeps the compatible PNG path and `--persist` asks the
 * device to keep the frame across reboots. `state` reads device status and
 * `discover` lists devices over mDNS; the menu bar app reuses the same kit.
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
              readpico-canvas send <设备地址或IP / host or IP> <图片 / image> [--png] [--persist]
              readpico-canvas state <设备地址或IP / host or IP>
              readpico-canvas discover [秒数 / seconds]

            send 默认发送 1bpp 直传；--png 改用 PNG。--persist 要求设备重启后仍显示。
            send uses a 1bpp direct frame by default; --png uses PNG. --persist keeps the frame across reboots.

            """.utf8
        ))
        exit(2)
    }

    static func main() async {
        let arguments = CommandLine.arguments
        guard arguments.count >= 2 else { usage() }

        switch arguments[1] {
        case "send" where arguments.count >= 4:
            var usePNG = false
            var persist = false
            for option in arguments[4...] {
                switch option {
                case "--png": usePNG = true
                case "--persist": persist = true
                default: usage()
                }
            }
            await send(host: arguments[2], path: arguments[3], usePNG: usePNG, persist: persist)
        case "state" where arguments.count == 3:
            await state(host: arguments[2])
        case "discover" where arguments.count == 2 || arguments.count == 3:
            let seconds = arguments.count == 3 ? Double(arguments[2]) ?? 5 : 5
            await discover(seconds: seconds)
        default:
            usage()
        }
    }

    private static func send(host: String, path: String, usePNG: Bool, persist: Bool) async {
        do {
            let raw = try Data(contentsOf: URL(fileURLWithPath: path))
            let payload: Data
            let kind: String
            if usePNG {
                payload = try ImagePreparer().prepare(data: raw)
                kind = "PNG"
            } else {
                payload = try ImagePreparer().prepareBitmap(data: raw)
                kind = "1bpp"
            }
            print("已转换 / prepared: \(CanvasProtocol.width)x\(CanvasProtocol.height) \(kind), \(payload.count) 字节 / bytes")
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
            print("\(state.mode) ready=\(state.ready) ssid=\(state.ssid) ip=\(state.ip) frames=\(state.frames) failures=\(state.failures) last=\(state.lastMs)ms")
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
