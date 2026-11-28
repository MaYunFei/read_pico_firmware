/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：readpico-canvas 命令行。先用它打通协议，M1-B 的菜单栏 App 复用同一个 Kit。
 *
 * English: readpico-canvas command line. Use it to bring up the protocol; the M1-B
 * menu bar app reuses the same kit.
 *
 * 冻结：只做 send；不内置设备发现。
 * Frozen: send only; no device discovery.
 */

import Foundation
import ReadPicoKit

@main
struct ReadPicoCanvasCLI {
    static func main() async {
        let arguments = CommandLine.arguments
        guard arguments.count == 4, arguments[1] == "send" else {
            FileHandle.standardError.write(Data(
                "用法 / usage: readpico-canvas send <设备地址或IP / host or IP> <图片 / image>\n".utf8
            ))
            exit(2)
        }
        let host = arguments[2]
        let path = arguments[3]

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
}
