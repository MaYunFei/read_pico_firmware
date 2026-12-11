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
              readpico-canvas dashboard <设备地址或IP / host> <看板 JSON> [--1bpp] [--persist] [--landscape] [--clock]
                                        [--font-size small|standard|large|xlarge]
                                        [--city <地名 / city>] [--no-weather] [--save-weather]
                                        [--preview <PNG>] [--page <第几页 / page>]
              readpico-canvas dashboard <看板 JSON> --render [--landscape] [--clock] [--preview <PNG>] [--page <n>]

            默认发送 16 级灰阶 PNG；--1bpp（或 --mono）改用极速黑白直传。
            内容超出一页时自动分页并整组发送；--preview 只写所选页，默认第 1 页。
            --font-size 覆盖 JSON 里的 font_size；JSON 没写时用「标准」。
            --preview 额外写一份本地 PNG；--render 只写预览，不访问设备。
            --landscape 按 1216×684 横版分页；发送前先用 GET /state 核对设备朝向。
            --clock 在 JSON 前补齐时钟 / 月历 / 名言三张卡，其余区块照旧。
            --city 指定天气城市（默认保定·徐水，也读 JSON 里 weather 区块的 place）。
            --no-weather 不联网取天气，直接用 JSON 里存的上一次值。
            --save-weather 把本次取到的天气写回 JSON，供下次离线回退。
            横版且文档含 clock 区块时，按定稿两栏时钟看板单页渲染。
            JSON 里的 updated 为空时自动填当前时间。
            Sends a 16-level grayscale PNG by default; --1bpp (or --mono) uses the
            fast monochrome direct frame. Overflowing content paginates and sends the
            whole set; --preview writes only the chosen page (page 1 by default).
            --font-size overrides the JSON font_size (standard when absent). --preview
            also writes a local PNG; --render only writes the preview and never contacts
            the device. --clock puts the clock, calendar and quote cards in front of the
            JSON's own blocks. --city sets the weather city (保定·徐水 by default; the
            weather block's place is read too). --no-weather skips the fetch and uses the
            stored values. --save-weather writes this run's values back into the JSON so a
            later offline render has a fallback. Landscape plus a clock block renders the
            finished two-column clock board as a single page. --device-clock hands the time and
            date to the device: the rectangle is left blank and X-Canvas-Clock goes down with the
            frame. --font names the TTF for the clock face; the same file on the device is what
            makes the glyphs match.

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
        var fontSize: DashboardFontSize?
        var previewPage = 1
        var landscape = false
        var clockBoard = false
        var deviceClock = false
        var fontPath: String?
        var cityName: String?
        var noWeather = false
        var saveWeather = false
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
            case "--landscape":
                landscape = true
            case "--clock":
                clockBoard = true
            case "--device-clock":
                deviceClock = true
            case "--font":
                index += 1
                guard index < arguments.count else { usage() }
                fontPath = arguments[index]
            case "--city":
                index += 1
                guard index < arguments.count else { usage() }
                cityName = arguments[index]
            case "--no-weather":
                noWeather = true
            case "--save-weather":
                saveWeather = true
            case "--render":
                renderOnly = true
            case "--preview":
                index += 1
                guard index < arguments.count else { usage() }
                previewPath = arguments[index]
            case "--page":
                index += 1
                guard index < arguments.count, let page = Int(arguments[index]), page >= 1 else {
                    usage()
                }
                previewPage = page
            case "--font-size":
                index += 1
                guard index < arguments.count,
                      let size = DashboardFontSize(rawValue: arguments[index].lowercased()) else {
                    usage()
                }
                fontSize = size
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
        if clockBoard {
            document = document.addingClockCards()
        }

        let orientation = CanvasOrientationOption.orientation(landscape: landscape)
        // 天气：联网取一份快照；失败不改文档，渲染回落到 JSON 里的旧值。
        // Weather: fetch one snapshot; on failure the document is left alone and rendering
        // falls back to the values stored in the JSON.
        var weather: DashboardWeather?
        if !noWeather {
            let requested = cityName
                ?? document.weatherBlock?.place
                ?? WeatherCity.defaultCity.name
            let city = WeatherCity.named(requested)
            weather = await WeatherService().current(city: city)
            if let fetched = weather {
                print("天气 / weather: \(fetched.place) \(fetched.summary) \(fetched.temperatureText) \(fetched.rangeText)")
                if saveWeather {
                    let saved = document.recordingWeather(fetched)
                    do {
                        let encoder = JSONEncoder()
                        encoder.outputFormatting = [.prettyPrinted, .withoutEscapingSlashes]
                        try encoder.encode(saved).write(to: specURL)
                        document = saved
                        print("天气已写回 / weather saved: \(specURL.lastPathComponent)")
                    } catch {
                        FileHandle.standardError.write(Data(
                            "天气写回失败 / cannot save weather: \(error)\n".utf8
                        ))
                    }
                }
            } else {
                print("天气取数失败，用看板里的旧值 / weather unavailable, using the stored values")
            }
        }

        let renderer = DashboardRenderer(
            orientation: orientation,
            weather: weather,
            clockFontURL: fontPath.map { URL(fileURLWithPath: $0).standardizedFileURL }
        )
        // 设备端时钟：矩形与字号取自定稿版式，设备只按这些数画。
        // Device clock: the rectangle and sizes come from the finished layout; the device paints
        // only by those numbers.
        if deviceClock {
            let fontName = fontPath.map {
                URL(fileURLWithPath: $0).deletingPathExtension().lastPathComponent
            }
            if let clock = renderer.deviceClock(document, fontName: fontName) {
                document.deviceClock = clock
                print(
                    "设备时钟 / device clock: \(clock.rect.x),\(clock.rect.y) "
                        + "\(clock.rect.width)x\(clock.rect.height) "
                        + "\(clock.timePx)/\(clock.datePx)px + \(clock.dateGap)px"
                )
            } else {
                print("设备时钟需要横版时钟看板 / device clock needs the landscape clock board")
            }
        }
        let clockHeader = document.deviceClock?.headerValue(
            utc: Int(Date().timeIntervalSince1970)
        )
        let pageCount = renderer.pageCount(document, fontSize: fontSize)

        if let previewPath {
            let page = min(previewPage, pageCount)
            let previewURL = URL(fileURLWithPath: previewPath).standardizedFileURL
            do {
                let png = try renderer.renderPNG(document, fontSize: fontSize, page: page - 1)
                try png.write(to: previewURL)
                print("预览 / preview: \(previewURL.path) 第 \(page)/\(pageCount) 页 / page (\(png.count) 字节 / bytes)")
            } catch {
                fail("写不了预览 / cannot write preview \(previewURL.path): \(error)")
            }
        }

        guard let host else { exit(0) }
        guard pageCount <= CanvasProtocol.maxPages else {
            fail("看板需要 \(pageCount) 页，设备最多 \(CanvasProtocol.maxPages) 页 / board needs \(pageCount) pages, device limit \(CanvasProtocol.maxPages)")
        }

        let client = CanvasClient()
        await CanvasOrientationOption.check(host: host, orientation: orientation)
        do {
            var lastBody = ""
            for page in 0..<pageCount {
                let payload = useBitmap
                    ? try renderer.renderBitmap(document, fontSize: fontSize, page: page)
                    : try renderer.renderPNG(document, fontSize: fontSize, page: page)
                let kind = useBitmap ? "1bpp" : "16 级灰阶 PNG / 16-level grayscale PNG"
                let pageLabel = pageCount > 1 ? "第 \(page + 1)/\(pageCount) 页 / page" : "单页 / single page"
                print("已转换 / prepared: \(pageLabel) \(orientation.width)x\(orientation.height) \(orientation.rawValue) \(kind), \(payload.count) 字节 / bytes")

                let response = useBitmap
                    ? try await client.send(
                        bitmap: payload,
                        to: host,
                        persist: persist,
                        pageCount: pageCount,
                        page: page + 1,
                        clock: clockHeader
                    )
                    : try await client.send(
                        image: payload,
                        to: host,
                        persist: persist,
                        pageCount: pageCount,
                        page: page + 1,
                        clock: clockHeader
                    )
                lastBody = response.body.trimmingCharacters(in: .whitespacesAndNewlines)
            }
            print("设备已接收 / device: \(lastBody)")
            if pageCount > 1 { print("共发送 \(pageCount) 页 / sent \(pageCount) pages") }
            // 指定了时钟字体就要确认设备真的用上了；不一致时以非零码退出，脚本能发现。
            // A named clock font must actually be in use on the device; a mismatch exits
            // non-zero so scripts notice.
            await ClockFontCheck.verify(host: host, requested: document.deviceClock?.font)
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
