/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：mDNS 设备发现。浏览 `_readpico._tcp` 服务，解析服务地址，向界面提供
 * 设备列表；解析失败时退回 readpico.local。只依赖 Foundation 与 Network。
 *
 * English: mDNS discovery. Browses `_readpico._tcp`, resolves service addresses and
 * feeds a device list to the UI; falls back to readpico.local when resolution
 * fails. Uses only Foundation and Network.
 *
 * 冻结：不打开视频流，不发送上传请求；发现失败只影响候选列表。
 * Frozen: No media stream, no upload requests; discovery failures only affect the candidate list.
 */

import Foundation
import Network

/// 发现的设备 / a discovered device.
public struct DiscoveredDevice: Identifiable, Equatable, Sendable {
    /// 服务实例名，作为稳定 ID / service instance name, used as a stable ID.
    public let id: String
    /// 显示名 / display name.
    public let name: String
    /// 可用的 HTTP 主机名，解析成功后是真名或 IP / HTTP host, resolved name or IP once known.
    public let host: String
    /// HTTP 端口 / HTTP port.
    public let port: Int

    public init(id: String, name: String, host: String, port: Int) {
        self.id = id
        self.name = name
        self.host = host
        self.port = port
    }
}

/// 持续发现；回调在内部队列触发，调用方自行切回主线程。
/// Continuous discovery; the callback fires on an internal queue, so callers hop to their own thread.
public final class DeviceDiscovery {
    public typealias Update = ([DiscoveredDevice]) -> Void

    private let queue = DispatchQueue(label: "readpico.discovery")
    private let onChange: Update
    private var browser: NWBrowser?
    private var entries: [String: DiscoveredDevice] = [:]
    private var connections: [String: NWConnection] = [:]
    private var running = false

    public init(onChange: @escaping Update) {
        self.onChange = onChange
    }

    /// 开始浏览；重复调用无副作用。/ Start browsing; repeated calls do nothing.
    public func start() {
        queue.async { [weak self] in
            guard let self, !self.running else { return }
            self.running = true
            let browser = NWBrowser(for: .bonjour(type: CanvasProtocol.serviceType, domain: nil), using: .tcp)
            browser.stateUpdateHandler = { [weak self] state in
                if case .failed = state { self?.stopInternal() }
            }
            browser.browseResultsChangedHandler = { [weak self] results, _ in
                self?.handle(results)
            }
            self.browser = browser
            browser.start(queue: self.queue)
        }
    }

    /// 停止浏览并断开解析连接。/ Stop browsing and cancel resolution connections.
    public func stop() {
        queue.async { [weak self] in self?.stopInternal() }
    }

    /// 浏览一段时间后返回快照，供命令行使用。/ Browse for a while and return a snapshot for the CLI.
    public func browse(timeout: TimeInterval = 5) async -> [DiscoveredDevice] {
        start()
        try? await Task.sleep(nanoseconds: UInt64(max(0, timeout) * 1_000_000_000))
        let snapshot = queue.sync { entries.values.sorted { $0.name < $1.name } }
        stop()
        return snapshot
    }

    private func stopInternal() {
        guard running else { return }
        running = false
        browser?.cancel()
        browser = nil
        for connection in connections.values { connection.cancel() }
        connections.removeAll()
    }

    private func handle(_ results: Set<NWBrowser.Result>) {
        var seen = Set<String>()
        for result in results {
            guard case let .service(name, _, _, _) = result.endpoint else { continue }
            seen.insert(name)
            if entries[name] == nil {
                // 先让设备可见，解析成功后再换成具体主机名或 IP。
                // Make the device visible first, then swap in the resolved host or IP.
                entries[name] = DiscoveredDevice(id: name, name: name,
                                                  host: CanvasProtocol.mdnsHost, port: CanvasProtocol.port)
                resolve(name, result.endpoint)
            }
        }
        let removed = entries.keys.filter { !seen.contains($0) }
        for name in removed {
            entries.removeValue(forKey: name)
            connections.removeValue(forKey: name)?.cancel()
        }
        publish()
    }

    private func resolve(_ name: String, _ endpoint: NWEndpoint) {
        guard connections[name] == nil else { return }
        let connection = NWConnection(to: endpoint, using: .tcp)
        connections[name] = connection
        connection.stateUpdateHandler = { [weak self] state in
            guard let self else { return }
            switch state {
            case .ready:
                var host: String?
                var port = CanvasProtocol.port
                if case let .hostPort(remoteHost, remotePort)? = connection.currentPath?.remoteEndpoint {
                    switch remoteHost {
                    case .name(let resolved, _): host = resolved
                    case .ipv4(let address): host = "\(address)"
                    case .ipv6(let address): host = "\(address)"
                    @unknown default: host = nil
                    }
                    port = Int(remotePort.rawValue)
                }
                self.finishResolve(name, host: host ?? CanvasProtocol.mdnsHost, port: port)
            case .failed, .cancelled:
                self.finishResolve(name, host: CanvasProtocol.mdnsHost, port: CanvasProtocol.port)
            default:
                break
            }
        }
        connection.start(queue: queue)
    }

    private func finishResolve(_ name: String, host: String, port: Int) {
        connections.removeValue(forKey: name)?.cancel()
        guard let existing = entries[name] else { return }
        entries[name] = DiscoveredDevice(id: existing.id, name: existing.name, host: host, port: port)
        publish()
    }

    private func publish() {
        let snapshot = entries.values.sorted { $0.name < $1.name }
        onChange(snapshot)
    }
}
