/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：`readpico-canvas font`。把本地 TTF / OTF 经 `PUT /fonts` 写进设备 TF 卡的
 * `fonts/`，让设备端时钟与配套端用同一份字形。上传前先读 `GET /state` 的 `sd_free`
 * 判空间，上传后轮询 `clock_font` / `clock_font_ok` 直到设备端时钟真的用上它。
 *
 * English: `readpico-canvas font`. Writes a local TTF / OTF into the device card's `fonts/`
 * over `PUT /fonts` so the device clock draws with the same file the companion used. It
 * reads `sd_free` from `GET /state` before uploading and polls `clock_font` / `clock_font_ok`
 * afterwards until the device clock really uses it.
 *
 * 冻结：只上传用户点名的文件；不改名、不删卡上其它字体。
 * Frozen: Uploads only the file the user named; never renames it or deletes other fonts.
 */

import Foundation
import ReadPicoKit

enum FontCommand {
    /// 上传后等设备端时钟换字体的轮询次数与间隔：合计 5 秒。
    /// Poll count and interval after the upload: 5 seconds in total.
    private static let attempts = 10
    private static let interval: UInt64 = 500_000_000

    /// 用法 / usage.
    static let usage = """
      readpico-canvas font <设备地址或IP / host or IP> <本地 TTF / local TTF> [--overwrite]
    """

    static func run(_ args: [String]) async {
        guard args.count >= 2 else {
            FileHandle.standardError.write(Data(("用法 / usage:\n" + usage + "\n").utf8))
            exit(2)
        }
        let host = args[0]
        let path = args[1]
        var overwrite = false
        for option in args.dropFirst(2) {
            switch option {
            case "--overwrite": overwrite = true
            default:
                FileHandle.standardError.write(Data("未知选项 / unknown option: \(option)\n".utf8))
                exit(2)
            }
        }

        let url = URL(fileURLWithPath: path).standardizedFileURL
        let name = url.lastPathComponent
        let expected = FontStoreRules.fontName(for: url)

        let font: Data
        do {
            font = try Data(contentsOf: url)
        } catch {
            fail("读不了字体 / cannot read \(url.path): \(error)")
        }
        print("字体 / font: \(name) \(font.count) 字节 / bytes → 设备端名 / device name: \(expected)")

        // 先读状态：卡上空间不够就不必把 16 MiB 推过去。
        // Read the state first: no point pushing 16 MiB when the card cannot hold it.
        var state: CanvasState?
        do {
            state = try await StateClient().fetch(from: host)
        } catch {
            FileHandle.standardError.write(Data(
                "提示 / note: 读不到设备状态，跳过空间检查 / cannot read device state, skipping the space check: \(error)\n".utf8
            ))
        }
        // 只有设备真的报了 sd_free 才做空间判断；缺字段按“不知道”处理，不去猜 0。
        // Judge space only when the device really reported sd_free; a missing field means
        // "unknown", never 0.
        let free: Int? = state.flatMap { $0.sdFree.map(Int.init) }
        if state != nil, free == nil {
            FileHandle.standardError.write(Data(
                "提示 / note: 设备没有报告卡上空间（旧固件或无卡），跳过空间检查 / the device reports no card space (older firmware or no card), skipping the space check\n".utf8
            ))
        }

        switch FontStoreRules.check(name: name, size: font.count, free: free) {
        case .ok:
            break
        case .badName(let bad):
            fail("字体名 \(bad) 设备不接受：要一层名字，扩展名 .ttf 或 .otf / the device refuses the name \(bad): one flat name with a .ttf or .otf suffix")
        case .tooLarge(let bytes):
            fail("字体 \(bytes) 字节，超过 \(mb(FontStoreRules.maxBytes)) 上限 / font too large: \(bytes) bytes, limit \(mb(FontStoreRules.maxBytes))")
        case .noSpace(let needed, let available):
            fail("需要 \(mb(needed))，卡上剩 \(mb(available)) / needs \(mb(needed)), card has \(mb(available))")
        }

        do {
            let response = try await FontStoreClient().upload(
                font: font, name: name, to: host, overwrite: overwrite
            )
            print("设备已接收 / device: \(response.body.trimmingCharacters(in: .whitespacesAndNewlines))")
        } catch CanvasError.badStatus(let status, let body) {
            fail(body.isEmpty ? "设备返回 \(status) / device returned \(status)" : "设备返回 \(status) / device returned \(status): \(body)")
        } catch {
            fail("\(error)")
        }

        await verify(host: host, expected: expected, uploaded: name)
    }

    /// 上传后核对设备端时钟实际用的字体。/ Check the font the device clock really uses.
    private static func verify(host: String, expected: String, uploaded: String) async {
        var lastState: CanvasState?
        var lastError: Error?
        for attempt in 0..<attempts {
            if attempt > 0 { try? await Task.sleep(nanoseconds: interval) }
            do {
                let state = try await StateClient().fetch(from: host)
                lastState = state
                lastError = nil
                if state.clockFont == expected {
                    print("设备时钟字体 / clock font: \(expected) ok=\(state.clockFontOK.map(String.init) ?? "null")")
                    if state.clockFontOK == false {
                        // 名字对上了但没命中：设备端解析字形失败，多半是文件不是真的 TTF。
                        // The name matches yet missed: the device failed to parse the glyphs, usually not a real TTF.
                        FileHandle.standardError.write(Data(
                            "提示 / note: 设备报的是这个名字但未命中，字体可能无法解析 / the device reports the name but not a match; the file may not parse\n".utf8
                        ))
                        exit(1)
                    }
                    print("结论 / verdict: \(uploaded) 已在卡上，设备端时钟下一分钟起用它 / \(uploaded) is on the card; the device clock switches to it within the minute")
                    exit(0)
                }
            } catch {
                lastError = error
            }
        }
        if let lastError {
            fail("上传后读不到设备状态 / cannot read device state after the upload: \(lastError)")
        }
        if let clockFont = lastState?.clockFont, !clockFont.isEmpty {
            fail(
                "设备端时钟用的是 \(clockFont)，不是 \(expected)：看板要用 --font 指定这份字体才会换 / "
                    + "the device clock uses \(clockFont), not \(expected); the board must name this font with --font for it to switch"
            )
        }
        // 时钟没在跑（页面不在看板模式）时设备不报字体，字体已经在卡上。
        // With no device clock running (the page is not on a board) the device reports no font;
        // the font is already on the card.
        print("设备时钟字体 / clock font: \(lastState?.clockFont ?? "")")
        print("结论 / verdict: \(uploaded) 已在卡上；设备当前没有在走时钟，切到看板后生效 / \(uploaded) is on the card; no device clock is running right now, so it applies when the board shows")
        exit(0)
    }

    /// 字节转 MB 显示，一位小数。/ Bytes to MB with one decimal.
    private static func mb(_ bytes: Int) -> String {
        String(format: "%.1f MB", Double(bytes) / 1_048_576.0)
    }

    private static func fail(_ message: String) -> Never {
        FileHandle.standardError.write(Data("失败 / failed: \(message)\n".utf8))
        exit(1)
    }
}
