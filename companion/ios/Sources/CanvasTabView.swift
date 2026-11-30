/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：iOS 传图页。从系统相册（PhotosPicker）或「文件」选图，经共享
 * CanvasUploadModel 转成 16 级灰阶 PNG 或 1bpp 直传帧发送到小纸 Pico 画布；
 * 设备地址可自动发现或手填，并保留「重启后显示」「极速黑白」开关。
 *
 * English: The iOS canvas tab. Picks an image from Photos (PhotosPicker) or Files
 * and sends it through the shared CanvasUploadModel as a 16-level grayscale PNG or
 * a 1bpp direct frame; the device is discovered over mDNS or typed in, and the
 * keep-across-reboots and fast-monochrome switches persist.
 *
 * 冻结：不自己拼请求、不做图像转换；协议与图像处理只在 ReadPicoKit。
 * Frozen: No requests or image conversion here; protocol and image work stay in ReadPicoKit.
 */

import PhotosUI
import ReadPicoKit
import SwiftUI
import UniformTypeIdentifiers

struct CanvasTabView: View {
    @ObservedObject var model: CanvasUploadModel

    @State private var photoItem: PhotosPickerItem?
    @State private var isPickingPhoto = false
    @State private var isChoosingFile = false

    var body: some View {
        NavigationStack {
            Form {
                deviceSection
                pickSection
                optionsSection
                statusSection
            }
            .navigationTitle("传图")
            // 相册弹窗由外层修饰符呈现，选择器本身不再参与列表刷新。
            // The photo sheet is presented by this modifier, so the picker no longer takes part in list refreshes.
            .photosPicker(isPresented: $isPickingPhoto, selection: $photoItem, matching: .images)
            .fileImporter(
                isPresented: $isChoosingFile,
                allowedContentTypes: [.image],
                allowsMultipleSelection: false
            ) { result in
                switch result {
                case .success(let urls):
                    guard let url = urls.first else { return }
                    importFile(url)
                case .failure(let error):
                    model.reportFailure("选择图片失败 / file picker failed: \(error.localizedDescription)")
                }
            }
            .onChange(of: photoItem) { item in
                guard let item else { return }
                // 选中项立刻清空：避免 PhotosPicker 因保留旧值重刷，也避免重复触发。
                // Clear the selection immediately so PhotosPicker neither re-runs on the stale value nor fires twice.
                photoItem = nil
                model.sendAsync(source: "相册照片") {
                    let data: Data?
                    do {
                        data = try await item.loadTransferable(type: Data.self)
                    } catch {
                        throw PhotoLoadError(detail: error.localizedDescription)
                    }
                    guard let data else { throw PhotoLoadError(detail: nil) }
                    return data
                }
            }
            // 选择器打开期间暂停后台轮询，关闭后恢复。
            // Pause background polling while a picker is open and resume once it closes.
            .onChange(of: isPickingPhoto) { _ in updatePollingPause() }
            .onChange(of: isChoosingFile) { _ in updatePollingPause() }
            .onDisappear { model.setPollingPaused(false) }
        }
    }

    /// 任一种系统选择器打开时暂停轮询 / pause polling while either system picker is open.
    private func updatePollingPause() {
        model.setPollingPaused(isPickingPhoto || isChoosingFile)
    }

    /* ---- 设备 / Device ---- */

    private var deviceSection: some View {
        Section("设备") {
            HStack(spacing: 8) {
                TextField("设备 IP，如 192.168.1.50", text: $model.host)
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                Circle()
                    .fill(linkColor)
                    .frame(width: 8, height: 8)
            }
            if model.devices.isEmpty {
                Text("同一 Wi-Fi 下会自动发现设备，也可以手填屏幕上的 IP。")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            } else {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(model.devices) { device in
                            Button(device.name) { model.selectDevice(device) }
                                .buttonStyle(.bordered)
                                .font(.caption)
                        }
                    }
                }
            }
            Text(linkText)
                .font(.caption)
                .foregroundStyle(.secondary)
        }
    }

    private var linkColor: Color {
        if model.host.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return .gray }
        if let state = model.deviceState { return state.ready ? .green : .orange }
        if model.stateError != nil { return .orange }
        return model.isProbing ? .orange : .gray
    }

    private var linkText: String {
        if model.host.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return "未选择设备"
        }
        if let state = model.deviceState {
            let mode = state.isHotspot ? "热点" : "局域网"
            let address = state.ip.isEmpty ? state.url : state.ip
            return state.ready
                ? "已连接 · \(mode) · \(state.ssid) · \(address)"
                : "设备在线但画布未就绪"
        }
        if let error = model.stateError { return "未连接：\(error)" }
        return model.isProbing ? "正在连接…" : "等待设备响应"
    }

    /* ---- 选图 / Picking ---- */

    private var pickSection: some View {
        Section("选择图片") {
            // 普通按钮只置位弹窗开关，把 PhotosPicker 移出列表刷新路径。
            // A plain button only raises the sheet flag, keeping PhotosPicker out of the list refresh path.
            Button {
                isPickingPhoto = true
            } label: {
                Label("从相册选择", systemImage: "photo.on.rectangle")
            }
            .disabled(model.isBusy)
            Button {
                isChoosingFile = true
            } label: {
                Label("从「文件」选择", systemImage: "folder")
            }
            .disabled(model.isBusy)
            Text("图片会等比缩放并留白到 \(CanvasProtocol.width)×\(CanvasProtocol.height)。")
                .font(.caption2)
                .foregroundStyle(.secondary)
        }
    }

    /// 文件选择器给出的 URL 需要开启安全作用域才能读。
    /// A document-picker URL needs its security scope open before reading.
    private func importFile(_ url: URL) {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        do {
            let data = try Data(contentsOf: url)
            model.send(data: data, source: url.lastPathComponent)
        } catch {
            model.reportFailure("读不到这个文件 / cannot read the file: \(error.localizedDescription)")
        }
    }

    /* ---- 选项 / Options ---- */

    private var optionsSection: some View {
        Section("发送选项") {
            Toggle("重启后仍显示", isOn: $model.persist)
            Toggle("极速黑白 (1bpp)", isOn: $model.fastMono)
            Text("极速黑白用纯黑白点阵传输更快；照片与灰阶图建议关闭以保留 16 级灰阶。")
                .font(.caption2)
                .foregroundStyle(.secondary)
        }
    }

    /* ---- 状态 / Status ---- */

    @ViewBuilder
    private var statusSection: some View {
        Section("状态") {
            switch model.phase {
            case .idle:
                Text("先在设备菜单打开「画布」，再选择图片。")
                    .font(.callout)
                    .foregroundStyle(.secondary)
            case .busy(let text):
                HStack(spacing: 8) {
                    ProgressView()
                    Text(text)
                }
            case .sent(let summary):
                VStack(alignment: .leading, spacing: 4) {
                    Label("设备已接收", systemImage: "checkmark.circle.fill")
                        .foregroundStyle(.green)
                    Text("\(summary.source)\(summary.pages > 1 ? " · \(summary.pages) 页" : "") · \(summary.body) · \(summary.milliseconds) ms")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            case .failed(let message):
                VStack(alignment: .leading, spacing: 4) {
                    Label("发送失败", systemImage: "exclamationmark.triangle.fill")
                        .foregroundStyle(.orange)
                    Text(message)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
        }
    }
}

/// 相册没有返回可读数据时的错误 / error when Photos returns no readable data.
private struct PhotoLoadError: LocalizedError {
    /// 底层读取错误说明，可为空 / underlying load failure text, optional.
    let detail: String?

    var errorDescription: String? {
        if let detail { return "相册图片读取失败 / cannot read the photo: \(detail)" }
        return "相册图片读取失败 / cannot read the photo"
    }
}
