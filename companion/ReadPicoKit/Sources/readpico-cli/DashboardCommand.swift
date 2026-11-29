/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：`readpico-canvas dashboard`。读取一份 JSON 看板，渲染成卡片/列表，
 * 本地预览或通过既有 POST /image 推送。默认发送 16 级灰阶 PNG，`--1bpp` 改用
 * 预抖动黑白直传；`--render` 只出预览，不联网。
 *
 * English: `readpico-canvas dashboard`. Read a JSON task board, render it into
 * cards or lists, and either write a local preview or push it through the
 * existing POST /image. It sends a 16-level grayscale PNG by default; `--1bpp`
 * switches to the pre-dithered direct frame, and `--render` never uses the network.
 *
 * 冻结：不新增协议字段；看板只在客户端渲染，设备仍按 docs/PROTOCOL.md 接收图片。
 * Frozen: No new protocol fields; the board is rendered on the client and the
 * device still receives images per docs/PROTOCOL.md.
 */

import Foundation
import ReadPicoKit

enum DashboardCommand {
    static func usage() -> Never {
        FileHandle.standardError.write(Data(
            """
            用法 / usage:
              readpico-canvas dashboard <设备地址或IP / host> <看板 JSON> [--1bpp] [--persist] [--preview <PNG>]
              readpico-canvas dashboard <看板 JSON> --render [--preview <PNG>]

            默认发送 16 级灰阶 PNG；--1bpp（或 --mono）改用极速黑白直传。
            --preview 额外写一份本地 PNG；--render 只写预览，不访问设备。
            JSON 里的 updated 为空时自动填当前时间。
            Sends a 16-level grayscale PNG by default; --1bpp (or --mono) uses the
            fast monochrome direct frame. --preview also writes a local PNG; --render
            only writes the preview and never contacts the device. An empty updated
            label is filled with the current time.

            示例 / example:
              readpico-canvas dashboard readpico.local companion/examples/dashboard.json --preview /tmp/board.png

            """.utf8
        ))
        exit(2)
    }

    static func run(_ arguments: [String]) async -> Never {
        var positionals: [String] = []
        var useBitmap = false
        var persist = false
        var renderOnly = false
        var previewPath: String?

        var index = 0
        while index < arguments.count {
            let argument = arguments[index]
            switch argument {
            case "--1bpp", "--mono":
                useBitmap = true
            case "--png":
                // 兼容旧脚本；PNG 已是默认。
                // Kept for older scripts; PNG is the default now.
                useBitmap = false
            case "--persist":
                persist = true
            case "--render":
                renderOnly = true
            case "--preview":
                index += 1
                guard index < arguments.count else { usage() }
                previewPath = arguments[index]
            default:
                guard !argument.hasPrefix("--") else { usage() }
                positionals.append(argument)
            }
            index += 1
        }

        let host: String?
        let specPath: String
        if renderOnly {
            guard positionals.count == 1 else { usage() }
            host = nil
            specPath = positionals[0]
        } else {
            guard positionals.count == 2 else { usage() }
            host = positionals[0]
            specPath = positionals[1]
        }

        let specURL = URL(fileURLWithPath: specPath).standardizedFileURL
        let raw: Data
        do {
            raw = try Data(contentsOf: specURL)
        } catch {
            fail("读不到看板文件 / cannot read dashboard file \(specURL.path): \(error.localizedDescription)")
        }

        var document: DashboardDocument
        do {
            document = try DashboardDocument.decode(raw)
        } catch {
            fail("\(error)")
        }
        if document.updated?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true {
            document.updated = DashboardDocument.timestamp()
        }

        let renderer = DashboardRenderer()
        let png: Data
        do {
            png = try renderer.renderPNG(document)
        } catch {
            fail("\(error)")
        }

        if let previewPath {
            let previewURL = URL(fileURLWithPath: previewPath).standardizedFileURL
            do {
                try png.write(to: previewURL)
                print("预览 / preview: \(previewURL.path) (\(png.count) 字节 / bytes)")
            } catch {
                fail("写不了预览 / cannot write preview \(previewURL.path): \(error.localizedDescription)")
            }
        }

        guard let host else { exit(0) }

        let payload: Data
        let kind: String
        if useBitmap {
            do {
                payload = try renderer.renderBitmap(document)
            } catch {
                fail("\(error)")
            }
            kind = "1bpp"
        } else {
            payload = png
            kind = "16 级灰阶 PNG / 16-level grayscale PNG"
        }
        print("已转换 / prepared: \(CanvasProtocol.width)x\(CanvasProtocol.height) \(kind), \(payload.count) 字节 / bytes")

        let client = CanvasClient()
        do {
            let response = useBitmap
                ? try await client.send(bitmap: payload, to: host, persist: persist)
                : try await client.send(image: payload, to: host, persist: persist)
            print("设备已接收 / device: \(response.body.trimmingCharacters(in: .whitespacesAndNewlines))")
            exit(0)
        } catch {
            fail("\(error)")
        }
    }

    private static func fail(_ message: String) -> Never {
        FileHandle.standardError.write(Data("失败 / failed: \(message)\n".utf8))
        exit(1)
    }
}
