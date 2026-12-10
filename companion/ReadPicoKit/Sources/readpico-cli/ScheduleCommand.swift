/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：`readpico-canvas schedule`。把看板刷新装成用户级 launchd 任务：
 * install 复制当前可执行文件、写 LaunchAgent 并启动；status 查看；
 * remove 停止并删除。默认沿用 dashboard 的 16 级灰阶 PNG，`--1bpp` 才发黑白；
 * 定时任务永远不带 --persist，避免反复写画布分区。
 *
 * English: `readpico-canvas schedule`. Install the dashboard refresh as a
 * user-level launchd job: `install` copies the current executable, writes a
 * LaunchAgent and starts it; `status` inspects it; `remove` stops and deletes it.
 * It keeps dashboard's 16-level grayscale PNG default and only sends monochrome
 * with `--1bpp`. The job never passes --persist, so periodic refreshes do not
 * wear the canvas partition.
 *
 * 冻结：只写 ~/Library 下的 LaunchAgent/日志与自己的可执行副本；
 * 不改系统 LaunchDaemons，不内置地址或凭据。
 * Frozen: It only writes a LaunchAgent, logs and its own executable copy under
 * ~/Library; it never touches system LaunchDaemons and embeds no address or credentials.
 */

import Darwin
import Foundation
import ReadPicoKit

enum ScheduleCommand {
    private static let label = "com.mayunfei.readpico.dashboard"
    private static let defaultInterval = 300
    private static let intervalRange = 60...86400

    private static var domain: String { "gui/\(getuid())" }
    private static var serviceTarget: String { "\(domain)/\(label)" }

    private static var plistURL: URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/LaunchAgents/\(label).plist")
    }

    private static var supportDirectory: URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Application Support/ReadPico")
    }

    private static var installedBinary: URL {
        supportDirectory.appendingPathComponent("readpico-canvas")
    }

    private static var logURL: URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Logs/ReadPico/dashboard.log")
    }

    static func usage() -> Never {
        FileHandle.standardError.write(Data(
            """
            用法 / usage:
              readpico-canvas schedule install --host <设备地址或IP> --spec <看板 JSON> --yes [--every <秒>] [--1bpp] [--landscape] [--font-size small|standard|large|xlarge] [--city <地名>] [--dry-run]
              readpico-canvas schedule status
              readpico-canvas schedule remove

            install 复制当前可执行文件到 ~/Library/Application Support/ReadPico/，
            再写入 ~/Library/LaunchAgents/\(label).plist 并启动。必须先给 --yes。
            --every 默认 \(defaultInterval) 秒，范围 \(intervalRange.lowerBound)–\(intervalRange.upperBound)。--dry-run 只打印 plist。
            默认发送 16 级灰阶 PNG；--1bpp 改用黑白直传。--landscape 按 1216×684 横版分页。
            --city 把天气城市传给每次定时运行（缺省保定·徐水）。
            内容超出一页时会自动分页并整组发送。
            定时任务不写闪存：它不传 --persist；需要重启后保留请先手动发一次 --persist。
            install copies the current executable to ~/Library/Application Support/ReadPico/,
            writes ~/Library/LaunchAgents/\(label).plist and starts it. It requires --yes.
            --every defaults to \(defaultInterval) s and accepts \(intervalRange.lowerBound)–\(intervalRange.upperBound). --dry-run only prints the plist.
            It sends a 16-level grayscale PNG by default; --1bpp switches to monochrome.
            --city hands the weather city to every scheduled run (保定·徐水 by default).
            Overflowing boards paginate and send the whole set.
            The job never writes flash: it does not pass --persist. For a frame that survives
            reboots, send one --persist update by hand.

            """.utf8
        ))
        exit(2)
    }

    static func run(_ arguments: [String]) -> Never {
        guard let subcommand = arguments.first else { usage() }
        switch subcommand {
        case "install":
            install(Array(arguments.dropFirst()))
        case "status":
            status()
        case "remove":
            remove()
        default:
            usage()
        }
        exit(0)
    }

    /* ---- install / 安装 ---- */

    private static func install(_ arguments: [String]) {
        var host: String?
        var specPath: String?
        var interval = defaultInterval
        var useBitmap = false
        var fontSize: DashboardFontSize?
        var dryRun = false
        var landscape = false
        var city: String?
        var confirmed = false

        var index = 0
        while index < arguments.count {
            switch arguments[index] {
            case "--host":
                index += 1
                guard index < arguments.count else { fail("--host 缺少值 / missing value") }
                host = arguments[index]
            case "--spec":
                index += 1
                guard index < arguments.count else { fail("--spec 缺少值 / missing value") }
                specPath = arguments[index]
            case "--every":
                index += 1
                guard index < arguments.count, let seconds = Int(arguments[index]),
                      intervalRange.contains(seconds) else {
                    fail("--every 需要 \(intervalRange.lowerBound)–\(intervalRange.upperBound) 的秒数 / needs seconds in range")
                }
                interval = seconds
            case "--font-size":
                index += 1
                guard index < arguments.count,
                      let size = DashboardFontSize(rawValue: arguments[index].lowercased()) else {
                    fail("--font-size 需要 small / standard / large / xlarge")
                }
                fontSize = size
            case "--1bpp", "--mono":
                useBitmap = true
            case "--landscape":
                landscape = true
            case "--png":
                // 兼容旧脚本；PNG 已是默认。
                // Kept for older scripts; PNG is the default now.
                useBitmap = false
            case "--dry-run":
                dryRun = true
            case "--city":
                index += 1
                guard index < arguments.count else { fail("--city 缺少值 / missing value") }
                city = arguments[index]
            case "--yes":
                confirmed = true
            default:
                fail("未知参数 / unknown option: \(arguments[index])")
            }
            index += 1
        }

        guard let host = host?.trimmingCharacters(in: .whitespacesAndNewlines), !host.isEmpty else {
            fail("缺少 --host / missing --host")
        }
        // 装任务会写 LaunchAgent 并立刻启动；括号内说明 App 退出后仍会推送，所以要 --yes。
        // Installing writes a LaunchAgent and starts it at once; the note says it keeps pushing after
        // the app quits, so it waits for --yes.
        guard confirmed || dryRun else {
            fail("install 需要 --yes 确认：App 未运行也会推送（launchd 定时任务）/ install needs --yes: it keeps pushing when the app is not running")
        }
        guard let specPath else { fail("缺少 --spec / missing --spec") }
        let specURL = URL(fileURLWithPath: specPath).standardizedFileURL
        guard FileManager.default.fileExists(atPath: specURL.path) else {
            fail("看板文件不存在 / dashboard file not found: \(specURL.path)")
        }
        do {
            _ = try DashboardDocument.decode(Data(contentsOf: specURL))
        } catch {
            fail("\(error)")
        }

        let plist = launchAgent(
            host: host,
            spec: specURL,
            interval: interval,
            useBitmap: useBitmap,
            fontSize: fontSize,
            landscape: landscape,
            city: city,
            binary: installedBinary
        )
        let data: Data
        do {
            data = try PropertyListSerialization.data(
                fromPropertyList: plist,
                format: .xml,
                options: 0
            )
        } catch {
            fail("无法生成 plist / cannot build plist: \(error.localizedDescription)")
        }

        if dryRun {
            FileHandle.standardOutput.write(data)
            print("\n(dry-run：未写入，也未启动 / nothing written or started)")
            return
        }

        do {
            try FileManager.default.createDirectory(
                at: plistURL.deletingLastPathComponent(),
                withIntermediateDirectories: true
            )
            try FileManager.default.createDirectory(
                at: supportDirectory,
                withIntermediateDirectories: true
            )
            try FileManager.default.createDirectory(
                at: logURL.deletingLastPathComponent(),
                withIntermediateDirectories: true
            )
            try installExecutableCopy()
            try data.write(to: plistURL)
        } catch {
            fail("写入失败 / cannot write: \(error.localizedDescription)")
        }

        // 先卸载旧任务，确保改过的参数立即生效；未加载时忽略失败。
        // Unload the old job first so changed arguments apply; ignore failures when it was not loaded.
        _ = runLaunchctl(["bootout", serviceTarget], quiet: true)
        _ = runLaunchctl(["bootout", domain, plistURL.path], quiet: true)
        let status = runLaunchctl(["bootstrap", domain, plistURL.path])
        guard status == 0 else {
            fail("launchctl 启动失败（状态 \(status)）/ launchctl bootstrap failed; see \(logURL.path)")
        }

        print("已安装并启动 / installed and started: \(plistURL.path)")
        print("App 未运行也会推送：这是 launchd 定时任务。/ It pushes even when the app is not running: this is a launchd job.")
        print("每 \(interval) 秒刷新 / refreshes every \(interval)s: \(host) <- \(specURL.path)\(useBitmap ? " (1bpp)" : " (PNG)")\(landscape ? " [landscape]" : "") \(fontSize.map { "[\($0.rawValue)]" } ?? "")\(city.map { " [\($0)]" } ?? "") ")
        print("日志 / log: \(logURL.path)")
        print("设备需要停留在「画布」页；离开页面服务会停止。/ Keep the device on the Canvas page; leaving it stops the service.")
    }

    private static func launchAgent(
        host: String,
        spec: URL,
        interval: Int,
        useBitmap: Bool,
        fontSize: DashboardFontSize?,
        landscape: Bool,
        city: String?,
        binary: URL
    ) -> [String: Any] {
        var program = [binary.path, "dashboard", host, spec.path]
        if useBitmap { program.append("--1bpp") }
        if landscape { program.append("--landscape") }
        if let fontSize { program.append(contentsOf: ["--font-size", fontSize.rawValue]) }
        if let city, !city.isEmpty { program.append(contentsOf: ["--city", city]) }
        return [
            "Label": label,
            "ProgramArguments": program,
            "StartInterval": interval,
            "RunAtLoad": true,
            "ProcessType": "Background",
            "StandardOutPath": logURL.path,
            "StandardErrorPath": logURL.path,
        ]
    }

    private static func installExecutableCopy() throws {
        let source = URL(fileURLWithPath: CommandLine.arguments[0])
            .standardizedFileURL
            .resolvingSymlinksInPath()
        guard source.path != installedBinary.path else { return }
        if FileManager.default.fileExists(atPath: installedBinary.path) {
            try FileManager.default.removeItem(at: installedBinary)
        }
        try FileManager.default.copyItem(at: source, to: installedBinary)
        try FileManager.default.setAttributes(
            [.posixPermissions: 0o755],
            ofItemAtPath: installedBinary.path
        )
    }

    /* ---- status / 状态 ---- */

    private static func status() {
        guard FileManager.default.fileExists(atPath: plistURL.path) else {
            print("未安装 / not installed: \(label)")
            exit(1)
        }
        if let data = try? Data(contentsOf: plistURL),
           let object = try? PropertyListSerialization.propertyList(
               from: data,
               options: [],
               format: nil
           ),
           let plist = object as? [String: Any],
           let program = plist["ProgramArguments"] as? [String] {
            print("计划 / job: \(program.joined(separator: " "))")
        }
        let status = runLaunchctl(["print", serviceTarget], quiet: true)
        if status == 0 {
            print("已加载 / loaded: \(label)")
        } else {
            print("未加载 / not loaded: \(label)")
            exit(1)
        }
    }

    /* ---- remove / 移除 ---- */

    private static func remove() {
        _ = runLaunchctl(["bootout", serviceTarget], quiet: true)
        _ = runLaunchctl(["bootout", domain, plistURL.path], quiet: true)
        if FileManager.default.fileExists(atPath: plistURL.path) {
            do {
                try FileManager.default.removeItem(at: plistURL)
            } catch {
                fail("无法删除 plist / cannot remove plist: \(error.localizedDescription)")
            }
        }
        print("已移除 / removed: \(label)")
    }

    /* ---- 辅助 / Helpers ---- */

    @discardableResult
    private static func runLaunchctl(_ arguments: [String], quiet: Bool = false) -> Int32 {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/launchctl")
        process.arguments = arguments
        if quiet {
            process.standardOutput = FileHandle.nullDevice
            process.standardError = FileHandle.nullDevice
        }
        do {
            try process.run()
            process.waitUntilExit()
            return process.terminationStatus
        } catch {
            return -1
        }
    }

    private static func fail(_ message: String) -> Never {
        FileHandle.standardError.write(Data("失败 / failed: \(message)\n".utf8))
        exit(1)
    }
}
