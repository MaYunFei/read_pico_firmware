/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：虚拟小纸屏窗口。打开时托管本机虚拟设备进程（包内可执行文件或外部
 * 终端实例），定时拉 /debug/screen.png，按物理 1:1 或适应窗口显示；点击画面
 * 换算成 684×1216 坐标交给 /debug/tap，底栏按钮发 /debug/key。所有网络、图片解码
 * 与进程托管都在本文件，ReadPicoKit 保持 Foundation-only。
 *
 * English: Virtual Read Pico screen window. It hosts the local virtual device on
 * open (bundled executable or an external terminal instance) and polls
 * /debug/screen.png, showing it at physical 1:1 or fit-to-window; taps map back to
 * 684x1216 and go to /debug/tap, and the bottom buttons call /debug/key. All
 * networking, image decoding and process hosting live here; ReadPicoKit stays Foundation-only.
 *
 * 冻结：只连本机 127.0.0.1:8080，不发现设备、不改设备状态文件。
 * Frozen: Talks only to local 127.0.0.1:8080; it never discovers devices or edits device state files.
 */

import AppKit
import ReadPicoKit
import SwiftUI

/// 预览缩放方式，与看板编辑器一致。/ Preview scaling, matching the dashboard editor.
enum VirtualScreenScale: String, CaseIterable, Identifiable {
    case fit
    case physical

    var id: String { rawValue }

    var label: String {
        switch self {
        case .fit: return "适应窗口"
        case .physical: return "物理 1:1"
        }
    }
}

/// 轮询与输入模型；界面只读它的 @Published 状态。
/// Polling and input model; the view only reads its @Published state.
@MainActor
final class VirtualScreenModel: ObservableObject {
    @Published var image: NSImage?
    @Published var message = "正在连接本地虚拟屏…"
    @Published var online = false
    @Published var scale: VirtualScreenScale = .fit

    private let base = VirtualScreenEndpoint.base
    private var refreshing = false

    /// 拉一次画面；失败时保留上一帧，只改状态文字。
    /// Fetch one frame; on failure keep the last frame and only change the status text.
    func poll() async {
        if refreshing { return }
        refreshing = true
        defer { refreshing = false }
        do {
            var request = URLRequest(url: URL(string: base + "debug/screen.png")!)
            request.timeoutInterval = 2
            request.cachePolicy = .reloadIgnoringLocalCacheData
            let (data, response) = try await URLSession.shared.data(for: request)
            guard let http = response as? HTTPURLResponse, http.statusCode == 200,
                  let frame = NSImage(data: data) else {
                throw URLError(.badServerResponse)
            }
            image = frame
            online = true
            message = "已连接 · 127.0.0.1:8080"
        } catch {
            online = false
            message = "未连接 · 127.0.0.1:8080"
        }
    }

    func tap(x: Int, y: Int) async {
        await post("debug/tap?x=\(x)&y=\(y)")
    }

    func key(_ value: Int) async {
        await post("debug/key?k=\(value)")
    }

    private func post(_ path: String) async {
        guard let url = URL(string: base + path) else { return }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 2
        _ = try? await URLSession.shared.data(for: request)
    }
}

/// 监听承载窗口的显示与关闭。SwiftUI 的 onDisappear 在关窗时并不总会触发，
/// 这里以 NSWindow 通知为准，确保窗口一关就停止托管的子进程。
/// Observe the hosting window's show and close. SwiftUI's onDisappear does not
/// always fire on window close, so NSWindow notifications own that edge.
struct WindowLifecycleReader: NSViewRepresentable {
    var onShow: () -> Void = {}
    let onClose: () -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onShow: onShow, onClose: onClose)
    }

    func makeNSView(context: Context) -> NSView {
        let view = NSView(frame: .zero)
        context.coordinator.view = view
        DispatchQueue.main.async { context.coordinator.attach() }
        return view
    }

    func updateNSView(_ nsView: NSView, context: Context) {
        context.coordinator.view = nsView
        DispatchQueue.main.async { context.coordinator.attach() }
    }

    static func dismantleNSView(_ nsView: NSView, coordinator: Coordinator) {
        coordinator.detach()
    }

    @MainActor
    final class Coordinator {
        weak var view: NSView?
        private weak var window: NSWindow?
        private var observers: [NSObjectProtocol] = []
        private let onShow: () -> Void
        private let onClose: () -> Void

        init(onShow: @escaping () -> Void, onClose: @escaping () -> Void) {
            self.onShow = onShow
            self.onClose = onClose
        }

        /// 绑定到窗口一次，之后由窗口通知驱动；重复调用无副作用。
        /// Bind to the window once and let its notifications drive the rest; repeated calls are no-ops.
        func attach() {
            guard let target = view?.window, target !== window else { return }
            detach()
            window = target
            let center = NotificationCenter.default
            observers.append(center.addObserver(forName: NSWindow.willCloseNotification,
                                               object: target, queue: .main) { [weak self] _ in
                Task { @MainActor [weak self] in self?.onClose() }
            })
            // 重开窗口（同一个 Window scene）时 SwiftUI 可能不会重跑 task；窗口重新成为 key 时补启动。
            // Reopening the same Window scene may not rerun the task; start again when the window becomes key.
            observers.append(center.addObserver(forName: NSWindow.didBecomeKeyNotification,
                                               object: target, queue: .main) { [weak self] _ in
                Task { @MainActor [weak self] in self?.onShow() }
            })
            onShow()
        }

        func detach() {
            for observer in observers {
                NotificationCenter.default.removeObserver(observer)
            }
            observers.removeAll()
            window = nil
        }
    }
}

struct VirtualScreenView: View {
    @StateObject private var model = VirtualScreenModel()
    @ObservedObject var device: VirtualScreenProcess

    var body: some View {
        VStack(spacing: 10) {
            header
            screen
            controls
            deviceControls
            Text("点击画面等于触摸屏幕；页脚的「正在读第 X 页」可点回朗读页。")
                .font(.caption2)
                .foregroundStyle(.secondary)
        }
        .padding(12)
        // 最小高度必须落在主窗口能给出的内容区以内：嵌入主窗口时要求更多高度会撑出
        // 内容区，把整个分栏连同侧边栏顶动。独立窗口仍由 defaultSize(460, 900) 决定。
        // The minimum height must stay within the main window's content area; asking for more
        // while embedded overflows it and shifts the whole split view, sidebar included.
        // The stand-alone window still opens at its defaultSize(460, 900).
        .frame(minWidth: 380, minHeight: 560)
        .task {
            // 窗口出现时托管设备；窗口关闭会取消这个任务。/ Host the device while the window is open; closing cancels it.
            await device.ensureStarted()
        }
        .task {
            while !Task.isCancelled {
                await model.poll()
                try? await Task.sleep(nanoseconds: 250_000_000)
            }
        }
        .onDisappear {
            // SwiftUI 主动拆除视图时也清理一次；关窗以窗口通知为准。
            // Clean up when SwiftUI tears the view down; window close relies on the notification above.
            device.stopIfManaged()
        }
        .background(
            WindowLifecycleReader(
                // 重开窗口（同一个 Window scene）时 SwiftUI 可能不会重跑 task，这里补启动。
                // Reopening the same Window scene may not rerun the task, so start here too.
                onShow: { Task { await device.ensureStarted() } },
                onClose: { device.stopIfManaged() }
            )
            .frame(width: 0, height: 0)
        )
    }

    private var deviceStatusText: String {
        switch device.status {
        case .stopped: return "未运行"
        case .starting: return "正在启动…"
        case .runningManaged: return "运行中 (内置)"
        case .runningExternal: return "运行中 (外部)"
        case .failed(let reason): return "启动失败：\(reason)"
        }
    }

    private var deviceStatusColor: Color {
        switch device.status {
        case .runningManaged, .runningExternal: return model.online ? .green : .orange
        case .starting: return .orange
        case .failed: return .red
        case .stopped: return model.online ? .green : .secondary
        }
    }

    private var header: some View {
        HStack(spacing: 8) {
            Circle()
                .fill(deviceStatusColor)
                .frame(width: 8, height: 8)
            VStack(alignment: .leading, spacing: 1) {
                Text(deviceStatusText)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                Text(model.message)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            Spacer()
            Picker("", selection: $model.scale) {
                ForEach(VirtualScreenScale.allCases) { scale in
                    Text(scale.label).tag(scale)
                }
            }
            .pickerStyle(.segmented)
            .frame(width: 170)
        }
    }

    @ViewBuilder
    private var screen: some View {
        GeometryReader { geometry in
            if let image = model.image {
                switch model.scale {
                case .fit:
                    fitScreen(image, in: geometry.size)
                case .physical:
                    physicalScreen(image)
                }
            } else {
                VStack(spacing: 8) {
                    Image(systemName: "rectangle.dashed")
                        .font(.largeTitle)
                        .foregroundStyle(.secondary)
                    Text("尚未收到画面")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
    }

    private func fitScreen(_ image: NSImage, in size: CGSize) -> some View {
        let width = CGFloat(CanvasProtocol.width)
        let height = CGFloat(CanvasProtocol.height)
        let scale = max(0, min((size.width - 24) / width, (size.height - 24) / height))
        return tappableImage(image, width: width * scale, height: height * scale)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func physicalScreen(_ image: NSImage) -> some View {
        let size = PhysicalScreen.deviceCanvasSize()
        return ScrollView([.horizontal, .vertical]) {
            VStack(spacing: 6) {
                tappableImage(image, width: size.width, height: size.height)
                Text(String(
                    format: "%.0f × %.0f mm · %.0f × %.0f pt",
                    CanvasProtocol.physicalWidthMillimeters,
                    CanvasProtocol.physicalHeightMillimeters,
                    size.width,
                    size.height
                ))
                .font(.caption2)
                .foregroundStyle(.secondary)
            }
            .padding(12)
            .frame(maxWidth: .infinity)
        }
    }

    /// 画一帧并把点击位置换算回设备坐标；宽度或高度为 0 时忽略。
    /// Draw one frame and map taps back to device coordinates; ignore zero sizes.
    private func tappableImage(_ image: NSImage, width: CGFloat, height: CGFloat) -> some View {
        Image(nsImage: image)
            .resizable()
            .interpolation(.high)
            .frame(width: width, height: height)
            .background(Color.white)
            .overlay(Rectangle().stroke(Color.secondary.opacity(0.35)))
            .contentShape(Rectangle())
            .gesture(
                SpatialTapGesture()
                    .onEnded { value in
                        guard width > 0, height > 0 else { return }
                        let x = Int(value.location.x / width * CGFloat(CanvasProtocol.width))
                        let y = Int(value.location.y / height * CGFloat(CanvasProtocol.height))
                        let clampedX = min(max(x, 0), CanvasProtocol.width - 1)
                        let clampedY = min(max(y, 0), CanvasProtocol.height - 1)
                        Task { await model.tap(x: clampedX, y: clampedY) }
                    }
            )
    }

    private var controls: some View {
        HStack(spacing: 10) {
            Button("KEY1 上一页") { Task { await model.key(1) } }
            Button("KEY2 播放/暂停") { Task { await model.key(2) } }
            Button("KEY3 下一页") { Task { await model.key(3) } }
        }
    }

    private var deviceControls: some View {
        HStack(spacing: 10) {
            Button("重启设备") {
                Task { await device.restart() }
            }
            .disabled(device.status == .starting)
            .help("终止内置设备并重新拉起；外部终端启动的设备只重新探测，不会被终止")
            Button("关闭虚拟屏") { closeWindow() }
                .help("关闭窗口；若是本 App 拉起的设备会一并终止")
            Spacer()
        }
        .font(.caption)
    }

    /// 关闭本窗口；先让托管逻辑收尾，onDisappear 再兜底一次。
    /// Close this window; the hosting logic cleans up first and onDisappear is the fallback.
    private func closeWindow() {
        device.stopIfManaged()
        let target = NSApp.windows.first { $0.title == "虚拟小纸屏" && $0.isVisible }
        (target ?? NSApp.keyWindow)?.performClose(nil)
    }
}
