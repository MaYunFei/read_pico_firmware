/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：虚拟小纸屏的本地设备进程托管。打开窗口时先探测 127.0.0.1:8080，
 * 没有响应就用 App 包内的 listen_virtual_device 拉起；关闭窗口或退出 App
 * 时只终止自己拉起的进程，外部终端启动的设备只连接、不接管。
 *
 * English: Process host for the virtual Read Pico device. On window open it
 * probes 127.0.0.1:8080 and starts the bundled listen_virtual_device if nothing
 * answers; on window close or app quit it only terminates a child it started,
 * leaving a device started from a terminal alone.
 *
 * 冻结：只探测与启动本机 127.0.0.1:8080；不发现局域网设备、不改设备状态。
 * Frozen: Probes and starts only local 127.0.0.1:8080; it never discovers LAN devices or edits device state.
 */

import AppKit
import Foundation

/// 虚拟设备的唯一地址来源，画面轮询与进程探测共用。
/// The single source for the virtual device address, shared by polling and probing.
enum VirtualScreenEndpoint {
    static let host = "127.0.0.1"
    static let port = 8080
    static var base: String { "http://\(host):\(port)/" }
}

/// 虚拟设备的生命周期状态；界面按此显示文字与颜色。
/// Virtual device lifecycle state; the view maps it to text and color.
enum VirtualDeviceStatus: Equatable {
    /// 没有设备，也没有本 App 拉起的进程。/ No device and no child process.
    case stopped
    /// 本 App 正在拉起或等待端口就绪。/ The app is starting a child and waiting for the port.
    case starting
    /// 本 App 拉起的设备在运行，关闭窗口会终止它。/ A child started by this app; closing the window terminates it.
    case runningManaged
    /// 已有外部进程在运行，只连接不接管。/ An external process is running; connect only, never terminate.
    case runningExternal
    /// 启动失败，附带可读原因。/ Startup failed with a readable reason.
    case failed(String)
}

/// 托管虚拟设备子进程。所有状态都在主线程更新。
/// Hosts the virtual device child process. All state is updated on the main actor.
@MainActor
final class VirtualScreenProcess: NSObject, ObservableObject {
    @Published private(set) var status: VirtualDeviceStatus = .stopped

    /// 设备端口；默认 8080。/ Device port; 8080 by default.
    let port: Int

    /// App 包内可执行文件缺失时的提示，供界面显示。
    /// Message shown when the bundled executable is missing.
    static let missingExecutableMessage = "缺少虚拟设备可执行文件"

    private var process: Process?
    private var stopTask: Task<Void, Never>?
    private var isStarting = false
    // 窗口每关闭一次就递增，启动流程据此放弃过期的工作。/ Incremented on every window close so startup abandons stale work.
    private var generation = 0

    init(port: Int = VirtualScreenEndpoint.port) {
        self.port = port
        super.init()
        // 退出前同步兜底，避免留下孤儿进程。/ Synchronous fallback before quit so no orphan is left behind.
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(applicationWillTerminate(_:)),
            name: NSApplication.willTerminateNotification,
            object: nil
        )
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
    }

    /// 本 App 是否拥有正在运行的设备进程。/ Whether this app owns the running child.
    var isManaged: Bool {
        if case .runningManaged = status { return true }
        return false
    }

    /// 打开窗口时调用：有外部设备就连，没有就拉起包内可执行文件。
    /// Call when the window opens: connect to an external device or start the bundled one.
    func ensureStarted() async {
        // 窗口在启动过程中被重开时，等前一次收尾再按最新状态决定是否重来。
        // If the window is reopened mid-start, wait for the previous attempt then decide again.
        while isStarting {
            if Task.isCancelled { return }
            try? await Task.sleep(nanoseconds: 50_000_000)
        }
        if status == .runningManaged, let current = process, current.isRunning { return }
        if status == .runningExternal, await probe() { return }

        isStarting = true
        defer { isStarting = false }
        await startIfNeeded()
    }

    private func startIfNeeded() async {
        let gen = generation

        // 上一个窗口的停止尚未完成，先等它收尾。/ Wait for the previous window's stop to finish.
        if let pending = stopTask {
            await pending.value
            stopTask = nil
        }
        guard gen == generation, !Task.isCancelled else {
            status = .stopped
            return
        }

        status = .starting

        if await probe() {
            if gen == generation { status = .runningExternal }
            return
        }
        guard gen == generation, !Task.isCancelled else {
            status = .stopped
            return
        }

        guard let executable = Self.bundledExecutable() else {
            status = .failed(Self.missingExecutableMessage)
            return
        }

        let child = Process()
        child.executableURL = executable
        child.arguments = ["--port", String(port)]
        // 丢弃输出，避免管道写满卡住子进程。/ Discard output so a full pipe can never block the child.
        child.standardOutput = FileHandle.nullDevice
        child.standardError = FileHandle.nullDevice
        child.terminationHandler = { [weak self] finished in
            Task { @MainActor [weak self] in
                self?.processDidTerminate(finished)
            }
        }
        do {
            try child.run()
        } catch {
            status = .failed("启动失败：\(error.localizedDescription)")
            return
        }
        process = child

        // 最多等 5 秒，每 100ms 探一次端口。/ Wait up to 5 seconds, probing the port every 100ms.
        for _ in 0..<50 {
            if gen != generation || Task.isCancelled { break }
            if await probe() {
                if gen == generation { status = .runningManaged }
                return
            }
            if !child.isRunning { break }
            try? await Task.sleep(nanoseconds: 100_000_000)
        }

        // 没就绪或窗口已关：收掉本次拉起的进程。/ Not ready or window gone: reap the child we started.
        if child.isRunning { child.terminate() }
        if process === child { process = nil }
        if gen == generation, !Task.isCancelled {
            status = .failed("启动失败：端口 \(port) 未就绪")
        } else {
            status = .stopped
        }
    }

    /// 窗口关闭时调用；只终止本 App 拉起的进程。
    /// Call when the window closes; terminates only a child started by this app.
    func stopIfManaged() {
        generation += 1
        guard process != nil else {
            if case .starting = status { status = .stopped }
            return
        }
        stopTask?.cancel()
        stopTask = Task { @MainActor [weak self] in
            await self?.stopManaged()
        }
    }

    /// 重启内置设备；外部设备只重新探测，不会被终止。
    /// Restart the built-in device; an external one is only re-probed, never terminated.
    func restart() async {
        await stopManaged()
        await ensureStarted()
    }

    /// 同步终止子进程，供 App 退出时兜底。/ Terminate the child synchronously as a quit-time fallback.
    func terminateNowForQuit() {
        generation += 1
        guard let child = process else { return }
        process = nil
        status = .stopped
        if child.isRunning { child.terminate() }
        let deadline = Date().addingTimeInterval(2)
        while child.isRunning, Date() < deadline {
            Thread.sleep(forTimeInterval: 0.05)
        }
        if child.isRunning { kill(child.processIdentifier, SIGKILL) }
    }

    /* ---- 内部 / Internals ---- */

    @objc private func applicationWillTerminate(_ note: Notification) {
        terminateNowForQuit()
    }

    private func stopManaged() async {
        guard let child = process else {
            status = .stopped
            return
        }
        // 先摘掉引用，terminationHandler 就不会把主动停止报成故障。
        // Drop the reference first so the termination handler cannot report an intentional stop as a failure.
        process = nil
        status = .stopped
        if child.isRunning { child.terminate() }
        for _ in 0..<20 {
            if !child.isRunning { break }
            try? await Task.sleep(nanoseconds: 100_000_000)
        }
        if child.isRunning { kill(child.processIdentifier, SIGKILL) }
    }

    private func processDidTerminate(_ finished: Process) {
        guard let current = process, current === finished else { return }
        process = nil
        if case .starting = status {
            status = .failed("启动失败：进程已退出")
        } else if case .runningManaged = status {
            status = .failed("虚拟设备已退出")
        }
    }

    /// 只用 App 包内资源，App 移到任何路径都可运行。
    /// Bundled resource only, so the app runs from any location.
    private static func bundledExecutable() -> URL? {
        guard let url = Bundle.main.url(forResource: "listen_virtual_device", withExtension: nil),
              FileManager.default.isExecutableFile(atPath: url.path) else {
            return nil
        }
        return url
    }

    /// 短超时探测 /state，并确认端口上确实是本虚拟设备。
    /// Probe /state with a short timeout and confirm the port really belongs to the virtual device.
    private func probe() async -> Bool {
        guard let url = URL(string: VirtualScreenEndpoint.base + "state") else { return false }
        var request = URLRequest(url: url)
        request.timeoutInterval = 0.4
        request.cachePolicy = .reloadIgnoringLocalCacheData
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            guard let http = response as? HTTPURLResponse, http.statusCode == 200 else { return false }
            if http.value(forHTTPHeaderField: "X-Listen-Protocol") != nil { return true }
            return String(data: data, encoding: .utf8)?.contains("\"page\"") == true
        } catch {
            return false
        }
    }
}
