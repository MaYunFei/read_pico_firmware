/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：iOS 传图页。从系统相册（PhotosPicker）或「文件」选图，经共享
 * CanvasUploadModel 转成 16 级灰阶 PNG 或 1bpp 直传帧发送到小纸 Pico 画布；
 * 设备地址统一在导航栏右上角的连接入口管理，页面只保留选图与发送选项。
 *
 * English: The iOS canvas tab. Picks an image from Photos (PhotosPicker) or Files
 * and sends it through the shared CanvasUploadModel as a 16-level grayscale PNG or
 * a 1bpp direct frame; the device address lives in the top-right connection entry,
 * so this page keeps only image picking and send options.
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
    @ObservedObject var player: AudiobookPlayerModel

    @State private var photoItem: PhotosPickerItem?
    @State private var isPickingPhoto = false
    @State private var isChoosingFile = false
    @State private var showsDeviceSheet = false

    var body: some View {
        NavigationStack {
            Form {
                if isDeviceMissing {
                    connectHintSection
                }
                pickSection
                optionsSection
                statusSection
            }
            .navigationTitle("传图")
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    DeviceConnectButton(canvas: model, isPresented: $showsDeviceSheet)
                }
            }
            .sheet(isPresented: $showsDeviceSheet) {
                DeviceConnectSheet(canvas: model, player: player)
            }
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

    /* ---- 设备提示 / Device hint ---- */

    /// 地址由右上角的统一连接入口管理，这里只放一行可点击的提示。
    /// The address lives in the top-right connection entry; this is a one-line tap-through hint.
    private var isDeviceMissing: Bool {
        model.host.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private var connectHintSection: some View {
        Section {
            Button {
                showsDeviceSheet = true
            } label: {
                Label("请先点击右上角连接设备", systemImage: "antenna.radiowaves.left.and.right")
            }
            .font(.callout)
        }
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
