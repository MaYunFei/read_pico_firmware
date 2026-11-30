/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：iOS 全局设备连接入口。「阅读」「任务」「传图」三个 Tab 的导航栏共用同一个
 * 状态按钮与连接弹窗：集中展示探测到的设备、手填地址和连接状态，并在切换设备时
 * 同步听书投屏目标，避免画布与听书各自维护一份地址。
 *
 * English: The global iOS device-connection entry. The Reading, Tasks and Canvas tabs
 * share one status button and connect sheet: discovered devices, a manual address and
 * the live state in one place, and switching devices also retargets listen casting so
 * the canvas and the player never keep two different addresses.
 *
 * 冻结：不拼网络请求，也不自己探测；发现与状态都来自 CanvasUploadModel。
 * Frozen: No requests or probing here; discovery and state come from CanvasUploadModel.
 */

import ReadPicoKit
import SwiftUI

/* ---- 状态展示 / Status display ---- */

/// 连接状态的展示文案与颜色；按钮和弹窗共用，避免两处判断不一致。
/// Labels and colors for the link state; shared by the button and the sheet so both agree.
@MainActor
private enum DeviceLink {
    /// 去掉空白的当前地址 / the current address with surrounding whitespace removed.
    static func host(_ canvas: CanvasUploadModel) -> String {
        canvas.host.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// 发现设备的可访问地址，默认端口时省略端口 / reachable address of a discovered device, omitting the default port.
    static func target(for device: DiscoveredDevice) -> String {
        device.port == CanvasProtocol.port ? device.host : "\(device.host):\(device.port)"
    }

    /// 按钮上的简短文案：设备名或地址，未配置时是「连接设备」。
    /// Short button label: the device name or address, or 「连接设备」 when unset.
    static func title(_ canvas: CanvasUploadModel) -> String {
        let host = host(canvas)
        guard !host.isEmpty else { return "连接设备" }
        if let device = canvas.devices.first(where: { target(for: $0) == host || $0.host == host }) {
            return device.name
        }
        return host
    }

    /// 圆点颜色：绿色已就绪，橙色探测中/错误/未就绪，灰色未配置。
    /// Dot color: green when ready, orange while probing, failing or not ready, gray when unset.
    static func color(_ canvas: CanvasUploadModel) -> Color {
        guard !host(canvas).isEmpty else { return .gray }
        if canvas.deviceState?.ready == true { return .green }
        return .orange
    }

    /// 弹窗里的完整状态摘要 / the full status summary shown in the sheet.
    static func summary(_ canvas: CanvasUploadModel) -> String {
        let host = host(canvas)
        guard !host.isEmpty else { return "未连接 · 选择下方设备或填写地址" }
        if let state = canvas.deviceState {
            let mode = state.isHotspot ? "热点" : "局域网"
            let address = state.ip.isEmpty ? state.url : state.ip
            return state.ready
                ? "已连接 · \(mode) · \(state.ssid) · \(address)"
                : "设备在线 · 画布未就绪"
        }
        if let error = canvas.stateError { return "未连接 · \(error)" }
        return canvas.isProbing ? "正在连接 \(host)…" : "等待设备响应"
    }
}

/* ---- 导航栏按钮 / Toolbar button ---- */

/// 导航栏右上角的连接入口；弹窗由持有它的页面统一呈现，便于提示按钮也能打开。
/// The connection entry in the navigation bar; the owning page presents the sheet so hint buttons can open it too.
struct DeviceConnectButton: View {
    @ObservedObject var canvas: CanvasUploadModel
    @Binding var isPresented: Bool

    var body: some View {
        Button {
            isPresented = true
        } label: {
            HStack(spacing: 5) {
                Circle()
                    .fill(DeviceLink.color(canvas))
                    .frame(width: 8, height: 8)
                Text(DeviceLink.title(canvas))
                    .font(.caption)
                    .lineLimit(1)
            }
        }
        .accessibilityLabel("连接设备：\(DeviceLink.summary(canvas))")
    }
}

/* ---- 连接弹窗 / Connect sheet ---- */

/// 统一的设备连接弹窗：状态摘要、mDNS 发现、手填地址与听书投屏联动。
/// The shared connect sheet: status summary, mDNS discovery, a manual address and listen-cast coordination.
struct DeviceConnectSheet: View {
    @ObservedObject var canvas: CanvasUploadModel
    @ObservedObject var player: AudiobookPlayerModel

    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Form {
                statusSection
                discoverySection
                manualSection
                listenSection
            }
            .navigationTitle("连接设备")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }

    /* ---- 状态 / Status ---- */

    private var statusSection: some View {
        Section("当前状态") {
            HStack(spacing: 10) {
                Circle()
                    .fill(DeviceLink.color(canvas))
                    .frame(width: 10, height: 10)
                Text(DeviceLink.summary(canvas))
                    .font(.callout)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    /* ---- 自动发现 / Discovery ---- */

    private var discoverySection: some View {
        Section("发现的设备") {
            if canvas.devices.isEmpty {
                Text("同一 Wi-Fi 下会自动发现小纸 Pico，也可以手填 IP。")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            } else {
                ForEach(canvas.devices) { device in
                    Button {
                        select(target: DeviceLink.target(for: device))
                    } label: {
                        HStack(spacing: 10) {
                            Image(systemName: "display")
                            VStack(alignment: .leading, spacing: 2) {
                                Text(device.name)
                                    .foregroundStyle(.primary)
                                Text(DeviceLink.target(for: device))
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                            Spacer(minLength: 0)
                            if DeviceLink.host(canvas) == DeviceLink.target(for: device) {
                                Image(systemName: "checkmark.circle.fill")
                                    .foregroundStyle(.green)
                            }
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }

    /* ---- 手动地址 / Manual address ---- */

    private var manualSection: some View {
        Section("手动地址") {
            TextField("设备 IP 或域名，如 192.168.1.50", text: $canvas.host)
                .keyboardType(.URL)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.go)
                .onSubmit(probe)
            Button(action: probe) {
                Label("探测并同步", systemImage: "antenna.radiowaves.left.and.right")
            }
            .disabled(DeviceLink.host(canvas).isEmpty)
        }
    }

    /* ---- 听书投屏 / Listen casting ---- */

    @ViewBuilder
    private var listenSection: some View {
        Section("听书投屏") {
            if player.isConnected {
                Label("已投屏到 \(player.host)", systemImage: "airplayaudio.circle.fill")
                    .font(.callout)
                if !DeviceLink.host(canvas).isEmpty, player.host != DeviceLink.host(canvas) {
                    Button("把投屏切换到当前设备") { retargetPlayer() }
                }
                Button("断开听书投屏", role: .destructive) {
                    player.disconnectDevice()
                }
            } else {
                Text(player.connectionText)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Button("用当前设备开始听书投屏") {
                    retargetPlayer()
                }
                .disabled(DeviceLink.host(canvas).isEmpty)
            }
        }
    }

    /* ---- 动作 / Actions ---- */

    /// 选一台发现到的设备；正在投屏时同步切换目标。
    /// Pick a discovered device; an active cast retargets to it at once.
    private func select(target: String) {
        canvas.host = target
        canvas.refreshState()
        if player.isConnected, player.host != target {
            player.host = target
            player.connectDevice()
        }
    }

    /// 探测手填地址，并让投屏跟上这个地址。/ Probe the typed address and move an active cast to it.
    private func probe() {
        canvas.refreshState()
        if player.isConnected, player.host != DeviceLink.host(canvas) {
            retargetPlayer()
        }
    }

    /// 把听书投屏指向当前全局地址。/ Point listen casting at the current global address.
    private func retargetPlayer() {
        let target = DeviceLink.host(canvas)
        guard !target.isEmpty else { return }
        player.host = target
        player.connectDevice()
    }
}
