/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：readpico-canvas 命令行。send 打通上传，state 读设备状态，discover 用 mDNS 列设备；
 * 菜单栏 App 复用同一个 Kit。
 *
 * English: readpico-canvas command line. `send` uploads, `state` reads device
 * status and `discover` lists devices over mDNS; the menu bar app reuses the same kit.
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
              readpico-canvas send <设备地址或IP / host or IP> <图片 / image>
              readpico-canvas state <设备地址或IP / host or IP>
              readpico-canvas discover [秒数 / seconds]

            """.utf8
        ))
        exit(2)
    }

    static func main() async {
        let arguments = CommandLine.arguments
        guard arguments.count >= 2 else { usage() }

        switch arguments[1] {
        case "send" where arguments.count == 4:
            await send(host: arguments[2], path: arguments[3])
        case "state" where arguments.count == 3:
            await state(host: arguments[2])
        case "discover" where arguments.count == 2 || arguments.count == 3:
            let seconds = arguments.count == 3 ? Double(arguments[2]) ?? 5 : 5
            await discover(seconds: seconds)
        default:
            usage()
        }
    }

    private static func send(host: String, path: String) async {
        do {
            let raw = try Data(contentsOf: URL(fileURLWithPath: path))
            let png = try ImagePreparer().prepare(data: raw)
            print("已转换 / prepared: \(CanvasProtocol.width)x\(CanvasProtocol.height) PNG, \(png.count) 字节 / bytes")
            let response = try await CanvasClient().send(image: png, to: host)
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
