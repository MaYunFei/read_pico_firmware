/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：有声书播放器状态机。负责打开 .readerbook、提取章节音频、用 AVPlayer 播放、
 * 按 sync 时间戳计算当前句、把 state 同步给听书页，并处理设备的 tap/control；
 * 另含章节连播、断点持久化、系统媒体键（MPNowPlayingInfoCenter /
 * MPRemoteCommandCenter）和阅读器所需的段落模型。Mac 上播放期间阻止空闲休眠；
 * iOS 上用 AVAudioSession(.playback/.spokenAudio) 支持锁屏与后台播放。
 *
 * English: Audiobook player state machine. Opens .readerbook packages, extracts
 * chapter audio, plays it with AVPlayer, derives the current sentence from sync
 * timestamps, syncs state to the Listen page and handles device tap/control; it
 * also covers chapter auto-advance, progress persistence, system media keys
 * (MPNowPlayingInfoCenter / MPRemoteCommandCenter) and the paragraph model the
 * reader renders. The Mac blocks idle sleep while playing; iOS uses
 * AVAudioSession(.playback/.spokenAudio) for lock-screen and background playback.
 *
 * 冻结：协议与音频解包只在 ReadPicoKit；本文件不拼字节、不改书籍。暂停或关闭时
 * 必须释放休眠断言或停用音频会话。
 * Frozen: Protocol and audio extraction live in ReadPicoKit; this file builds no
 * wire bytes and edits no books. Pausing or closing must release the sleep
 * assertion or deactivate the audio session.
 */

import AVFoundation
import Combine
import MediaPlayer
import ReadPicoKit

#if os(macOS)
import AppKit
import IOKit.pwr_mgt
#elseif os(iOS)
import UIKit
#endif

/// 高频播放进度。只有进度条、时间与百分比等小视图订阅它；正文与阅读器根视图不订阅，
/// 这样播放期间的时间刷新不会触发整页重绘。
/// High-frequency playback progress. Only small views (progress bar, time and percent labels)
/// observe it; the reader body and root view never do, so progress ticks do not redraw the page.
final class AudiobookPlaybackProgress: ObservableObject {
    /// 本章已播放毫秒 / elapsed milliseconds in the chapter.
    @Published fileprivate(set) var currentTimeMs = 0
    /// 本章总毫秒 / chapter length in milliseconds.
    @Published fileprivate(set) var durationMs = 0
}

@MainActor
final class AudiobookPlayerModel: ObservableObject {
    /* ---- 对外状态 / Public state ---- */

    /// 一章在列表里的展示项 / one chapter row.
    struct ChapterRow: Identifiable, Equatable {
        let id: String
        let index: Int
        let title: String
        let durationSec: Double

        var durationText: String {
            guard durationSec > 0 else { return "--:--" }
            let total = Int(durationSec.rounded())
            return String(format: "%d:%02d", total / 60, total % 60)
        }
    }

    /// 打开状态 / package load state.
    enum LoadState: Equatable {
        case empty
        case loading
        case ready
        case failed(String)
    }

    /// 可选倍速 / selectable playback rates.
    static let rates: [Double] = [0.75, 1.0, 1.25, 1.5, 1.75, 2.0]

    @Published private(set) var loadState: LoadState = .empty
    @Published private(set) var bookTitle = ""
    @Published private(set) var author = ""
    @Published private(set) var coverImage: PlatformImage?
    @Published private(set) var chapters: [ChapterRow] = []
    @Published private(set) var currentChapterIndex = 0
    @Published private(set) var currentChapterTitle = ""
    /// 高频播放进度；需要逐秒刷新的 UI 请订阅它，不要读本模型的转发属性。
    /// High-frequency playback progress; UI that refreshes every tick observes it instead of the forwarders below.
    let progress = AudiobookPlaybackProgress()

    /// 本章已播放毫秒；非发布属性，不参与整个模型的刷新。
    /// Elapsed milliseconds in the chapter; not published and does not invalidate the model's observers.
    var currentTimeMs: Int { progress.currentTimeMs }
    /// 本章总毫秒；非发布属性，不参与整个模型的刷新。
    /// Chapter length in milliseconds; not published and does not invalidate the model's observers.
    var durationMs: Int { progress.durationMs }
    @Published private(set) var isPlaying = false
    @Published private(set) var currentSentence = 0
    @Published private(set) var sentenceCount = 0
    @Published private(set) var currentSentenceText = ""
    @Published private(set) var connection: ListenConnectionState = .idle
    @Published private(set) var lastError: String?
    @Published private(set) var bookURL: URL?
    @Published private(set) var recentBookURL: URL?
    /// 当前章的阅读器段落模型；未打开或加载失败时为 nil。
    /// The current chapter's reader paragraph model; nil when closed or failed.
    @Published private(set) var chapterViewModel: ReaderbookChapterViewModel?

    /// 播放倍速，改动立即生效并持久化。/ Playback rate, applied at once and persisted.
    @Published var rate: Double = 1.0 {
        didSet { applyRate() }
    }

    /// 一章播完是否自动下一章。/ Whether to continue with the next chapter.
    @Published var autoAdvance = true

    /// 墨水屏字号 px，32...64、步进 4，默认 48。/ E-ink font size in px, 32...64 in steps of 4, initially 48.
    @Published var deviceFontPx: Int = ListenProtocol.defaultFontPx {
        didSet { UserDefaults.standard.set(deviceFontPx, forKey: Self.deviceFontPxKey) }
    }

    /// 墨水屏行距百分比，默认 150；130 紧凑 / 150 标准 / 175 宽松。
    /// E-ink line-spacing percent, 150 by default; 130 compact, 150 standard, 175 loose.
    @Published var deviceLineSpacing: Int = ListenProtocol.defaultLineSpacing {
        didSet { UserDefaults.standard.set(deviceLineSpacing, forKey: Self.deviceLineSpacingKey) }
    }

    /// 设备地址（真机 IP 或 127.0.0.1:8080）。/ Device address (real IP or 127.0.0.1:8080).
    @Published var host: String {
        didSet { UserDefaults.standard.set(host, forKey: Self.hostKey) }
    }

    /* ---- 依赖 / Dependencies ---- */

    private static let hostKey = "listen.playerHost"
    private static let deviceFontPxKey = "listen.deviceFontPx"
    private static let deviceLineSpacingKey = "listen.deviceLineSpacing"
    private static let heartbeatSeconds: TimeInterval = 5
    private static let progressSeconds: TimeInterval = 10

    private let audioCache: ReaderbookAudioCache
    private let progressStore: ListenProgressStore

    private var package: ReaderbookPackage?
    private var meta: ReaderbookMeta?
    private var currentInfo: ReaderbookMetaChapter?
    private var builtChapter: BuiltListenChapter?
    private var syncIndex: ListenSyncIndex?
    private var sentenceTexts: [String] = []

    /* ---- 播放 / Playback ---- */

    private var player: AVPlayer?
    private var timeObserver: Any?
    private var endObserver: NSObjectProtocol?
    private var rateObservation: NSKeyValueObservation?
    private var playerGeneration = 0
    private var awaitingInitialSeek = false

    /* ---- 设备同步 / Device sync ---- */

    private var client: ListenClient?
    private var deviceGeneration = 0
    private var syncGeneration = 0
    private var connectedHost = ""
    private var uploadRetryTask: Task<Void, Never>?
    private var chapterSeq: Int?
    private var deviceChapterID: String?
    private var lastSentSentence = -1
    private var lastSentPlaying = false
    private var lastStateSentAt = Date.distantPast
    private var lastProgressSave = Date.distantPast

    /* ---- 休眠断言 / Sleep assertion ---- */

    #if os(macOS)
    /// 断言句柄放在可跨隔离读取的小盒子里，deinit 才能安全释放。
    /// The assertion handle lives in a small box readable across isolation so deinit can release it.
    private final class SleepAssertionBox: @unchecked Sendable {
        var id: IOPMAssertionID = 0
        var active = false
    }

    private let sleepAssertion = SleepAssertionBox()
    #endif

    /* ---- 系统媒体控制 / System media controls ---- */

    /// 远程命令注册结果，退出时移除。/ Remote-command registrations, removed on teardown.
    private var remoteTargets: [(MPRemoteCommand, Any)] = []
    private var nowPlayingArtwork: MPMediaItemArtwork?

    init(audioCache: ReaderbookAudioCache = ReaderbookAudioCache(),
         progressStore: ListenProgressStore = ListenProgressStore()) {
        self.audioCache = audioCache
        self.progressStore = progressStore
        self.host = Self.defaultHost()
        let storedPx = UserDefaults.standard.object(forKey: Self.deviceFontPxKey) as? Int
        self.deviceFontPx = Self.normalizedFontPx(storedPx ?? ListenProtocol.defaultFontPx)
        let storedSpacing = UserDefaults.standard.object(forKey: Self.deviceLineSpacingKey) as? Int
        self.deviceLineSpacing = Self.normalizedLineSpacing(storedSpacing ?? ListenProtocol.defaultLineSpacing)
        if let path = progressStore.lastBookPath(), !path.isEmpty {
            self.recentBookURL = URL(fileURLWithPath: path)
        }
        configureRemoteCommands()
        #if os(macOS)
        NotificationCenter.default.addObserver(
            forName: NSApplication.willTerminateNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in self?.shutdown() }
        }
        #elseif os(iOS)
        configureAudioSession()
        NotificationCenter.default.addObserver(
            forName: UIApplication.didEnterBackgroundNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in self?.saveProgress() }
        }
        #endif
    }

    deinit {
        #if os(macOS)
        if sleepAssertion.active {
            IOPMAssertionRelease(sleepAssertion.id)
        }
        #endif
        for (command, target) in remoteTargets {
            command.removeTarget(target)
        }
    }

    /* ---- 墨水屏排版 / E-ink layout ---- */

    /// 只接受范围内的字号，并对齐 4 px 步进；越界恢复 48。
    /// Accept an in-range font size snapped to the 4 px step; out-of-range falls back to 48.
    private static func normalizedFontPx(_ px: Int) -> Int {
        guard px >= ListenProtocol.minFontPx, px <= ListenProtocol.maxFontPx else {
            return ListenProtocol.defaultFontPx
        }
        let step = ListenProtocol.fontPxStep
        let steps = (px - ListenProtocol.minFontPx + step / 2) / step
        return min(ListenProtocol.minFontPx + steps * step, ListenProtocol.maxFontPx)
    }

    /// 行距只接受 120...220，越界恢复 150。/ Accept line spacing within 120...220, otherwise 150.
    private static func normalizedLineSpacing(_ percent: Int) -> Int {
        percent >= ListenProtocol.minLineSpacing && percent <= ListenProtocol.maxLineSpacing
            ? percent : ListenProtocol.defaultLineSpacing
    }

    /// 更新墨水屏字号或行距并持久化；已连接时立即下发，未连接则等连上后自动同步。
    /// Update and persist the e-ink font size or line spacing; send at once when connected,
    /// otherwise the next connection pushes it automatically.
    func setDeviceLayout(fontPx: Int? = nil, lineSpacing: Int? = nil) {
        var changed = false
        if let fontPx {
            let value = Self.normalizedFontPx(fontPx)
            if value != deviceFontPx {
                deviceFontPx = value
                changed = true
            }
        }
        if let lineSpacing {
            let value = Self.normalizedLineSpacing(lineSpacing)
            if value != deviceLineSpacing {
                deviceLineSpacing = value
                changed = true
            }
        }
        if changed { sendDeviceLayout() }
    }

    /// 把当前排版偏好发给设备；未连接时什么也不做。
    /// Push the current layout preference to the device; a no-op while disconnected.
    private func sendDeviceLayout() {
        guard let client, isConnected else { return }
        let fontPx = deviceFontPx
        let lineSpacing = deviceLineSpacing
        Task { try? await client.sendLayout(fontPx: fontPx, lineSpacing: lineSpacing) }
    }

    /* ---- 打开书籍 / Opening a book ---- */

    /// 打开一个 .readerbook 并恢复断点。/ Open a .readerbook and restore its bookmark.
    func open(url: URL) {
        guard loadState != .loading else { return }
        saveProgress()
        teardownPlayer()
        disconnectDevice()

        loadState = .loading
        lastError = nil
        coverImage = nil
        nowPlayingArtwork = nil
        bookTitle = ""
        author = ""
        chapters = []
        currentChapterIndex = 0
        bookURL = nil
        package = nil
        meta = nil
        currentInfo = nil
        builtChapter = nil
        syncIndex = nil
        chapterViewModel = nil
        sentenceTexts = []
        sentenceCount = 0
        currentSentence = 0
        currentSentenceText = ""
        currentChapterTitle = ""
        progress.durationMs = 0
        progress.currentTimeMs = 0

        do {
            let opened = try ReaderbookPackage(url: url)
            let manifest = try opened.meta()
            guard !manifest.chapters.isEmpty else {
                throw ReaderbookError.missing("chapters")
            }

            package = opened
            meta = manifest
            bookURL = url
            recentBookURL = url
            bookTitle = manifest.title
            author = manifest.author
            chapters = manifest.chapters.map {
                ChapterRow(id: $0.id, index: $0.index, title: $0.title, durationSec: $0.durationSec)
            }
            if let coverName = manifest.coverImage, !coverName.isEmpty,
               let data = try? opened.data(for: coverName) {
                coverImage = PlatformImage(data: data)
                if let image = coverImage {
                    nowPlayingArtwork = MPMediaItemArtwork(boundsSize: image.size) { _ in image }
                }
            }

            let bookmark = progressStore.bookmark(forBookID: manifest.bookID)
            rate = ListenProgressStore.normalizedRate(bookmark?.rate ?? 1.0)
            let restoredIndex = bookmark.flatMap { saved in
                manifest.chapters.firstIndex { $0.id == saved.chapterID }
            } ?? 0
            progressStore.setLastBookPath(url.path)
            loadChapter(index: restoredIndex, positionMs: bookmark?.positionMs ?? 0, autoplay: false)
        } catch {
            loadState = .failed("无法打开 .readerbook：\(error)")
            lastError = "无法打开 .readerbook：\(error)"
        }
    }

    /// 打开一个失败前已经选过的书。/ Reopen the last book.
    func openRecent() {
        guard let url = recentBookURL else { return }
        open(url: url)
    }

    /* ---- 章节 / Chapters ---- */

    /// 载入一章并从指定毫秒开始。/ Load one chapter starting at a millisecond offset.
    func loadChapter(index: Int, positionMs: Int, autoplay: Bool) {
        guard let package, let meta, meta.chapters.indices.contains(index) else { return }
        // 新章开始前先停掉旧音频，加载失败也不该继续播放上一章。
        // Stop the old audio before a new chapter; a failed load must not keep playing the previous one.
        teardownPlayer()
        let info = meta.chapters[index]
        do {
            let chapter = try package.chapter(info)
            let built = try ListenChapterBuilder.build(meta: meta, chapterInfo: info, chapter: chapter)
            let syncEntries = try package.sync(info)
            let indexValue = ListenSyncIndex(syncEntries: syncEntries, chapter: built)
            let audioURL = try audioCache.extract(bookID: meta.bookID, chapter: info, from: package)

            currentInfo = info
            builtChapter = built
            syncIndex = indexValue
            chapterViewModel = ReaderbookChapterViewModel(
                chapter: chapter, built: built, syncEntries: syncEntries,
                imageData: { try? package.data(for: $0) }
            )
            sentenceTexts = Self.sentenceTexts(of: built)
            sentenceCount = indexValue.count
            currentChapterIndex = index
            currentChapterTitle = built.chapter.title.isEmpty ? info.title : built.chapter.title
            progress.durationMs = info.durationSec > 0
                ? Int((info.durationSec * 1000).rounded()) : indexValue.durationMs
            let start = min(max(0, positionMs), max(0, progress.durationMs))
            progress.currentTimeMs = start
            currentSentence = indexValue.sentenceIndex(atTimeMs: start) ?? 0
            currentSentenceText = sentenceTexts.indices.contains(currentSentence)
                ? sentenceTexts[currentSentence] : ""
            deviceChapterID = nil
            chapterSeq = nil
            lastSentSentence = -1
            lastSentPlaying = false
            lastStateSentAt = .distantPast
            loadState = .ready
            lastError = nil

            preparePlayer(url: audioURL, positionMs: start, autoplay: autoplay)
            saveProgress()
            updateNowPlaying()

            // 章换了就重传给设备；未连接时等下次 connected 再传。
            // A chapter change re-uploads when connected; otherwise the next connected event does it.
            if case .connected = connection {
                synchronizeChapter()
            }
        } catch {
            loadState = .failed("章节加载失败：\(error)")
            lastError = "章节加载失败：\(error)"
            sendState(force: true)
        }
    }

    /// 选择一章。/ Pick a chapter.
    func selectChapter(index: Int, autoplay: Bool? = nil) {
        guard chapters.indices.contains(index) else { return }
        if index == currentChapterIndex, builtChapter != nil {
            // 点当前章：回到本章开头。/ Tapping the current chapter restarts it.
            seek(toMs: 0, autoplay: autoplay ?? isPlaying)
            return
        }
        loadChapter(index: index, positionMs: 0, autoplay: autoplay ?? isPlaying)
    }

    func nextChapter() {
        guard currentChapterIndex + 1 < chapters.count else { return }
        loadChapter(index: currentChapterIndex + 1, positionMs: 0, autoplay: isPlaying)
    }

    func previousChapter() {
        guard currentChapterIndex > 0 else {
            seek(toMs: 0, autoplay: isPlaying)
            return
        }
        loadChapter(index: currentChapterIndex - 1, positionMs: 0, autoplay: isPlaying)
    }

    /* ---- 播放控制 / Transport ---- */

    func togglePlay() {
        if isPlaying { pause() } else { play() }
    }

    func play() {
        guard let player else { return }
        activateAudioSession()
        player.playImmediately(atRate: Float(rate))
        isPlaying = true
        acquireSleepAssertion()
        sendState(force: true)
        updateNowPlaying()
    }

    func pause() {
        player?.pause()
        isPlaying = false
        releaseSleepAssertion()
        sendState(force: true)
        saveProgress()
        updateNowPlaying()
    }

    /// 跳到指定毫秒；`autoplay` 为 nil 时沿用当前播放状态。
    /// Seek to a millisecond offset; nil `autoplay` keeps the current playing state.
    func seek(toMs milliseconds: Int, autoplay: Bool? = nil) {
        let target = min(max(0, milliseconds), max(0, progress.durationMs))
        progress.currentTimeMs = target
        updateSentence(for: target)
        awaitingInitialSeek = false
        let shouldPlay = autoplay ?? isPlaying
        guard let player else {
            if shouldPlay { play() }
            return
        }
        let generation = playerGeneration
        player.seek(
            to: CMTime(value: Int64(target), timescale: 1000),
            toleranceBefore: .zero,
            toleranceAfter: .zero
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, self.playerGeneration == generation else { return }
                if shouldPlay { self.play() } else { self.sendState(force: true) }
            }
        }
        saveProgress()
        updateNowPlaying()
    }

    /// 设备点击或按钮跳到第 index 句。/ Jump to device sentence index (device tap or buttons).
    func seek(toSentenceIndex index: Int, autoplay: Bool) {
        guard let syncIndex, let time = syncIndex.seekTimeMs(forSentenceIndex: index) else { return }
        seek(toMs: time, autoplay: autoplay)
    }

    func nextSentence() {
        guard currentSentence + 1 < sentenceCount else { return }
        seek(toSentenceIndex: currentSentence + 1, autoplay: isPlaying)
    }

    func previousSentence() {
        guard currentSentence > 0 else {
            seek(toMs: 0, autoplay: isPlaying)
            return
        }
        seek(toSentenceIndex: currentSentence - 1, autoplay: isPlaying)
    }

    func setRate(_ value: Double) {
        rate = ListenProgressStore.normalizedRate(value)
    }

    /* ---- 系统媒体键 / System media keys ---- */

    /// 注册锁屏、控制中心与键盘媒体键；重复调用只在首次生效。
    /// Register lock screen, Control Center and keyboard media keys; only the first call binds.
    private func configureRemoteCommands() {
        guard remoteTargets.isEmpty else { return }
        let center = MPRemoteCommandCenter.shared()
        center.playCommand.isEnabled = true
        center.pauseCommand.isEnabled = true
        center.togglePlayPauseCommand.isEnabled = true
        center.nextTrackCommand.isEnabled = true
        center.previousTrackCommand.isEnabled = true
        center.changePlaybackPositionCommand.isEnabled = true

        remoteTargets.append((center.playCommand, center.playCommand.addTarget { [weak self] _ in
            guard let self else { return .noSuchContent }
            Task { @MainActor in self.play() }
            return .success
        }))
        remoteTargets.append((center.pauseCommand, center.pauseCommand.addTarget { [weak self] _ in
            guard let self else { return .noSuchContent }
            Task { @MainActor in self.pause() }
            return .success
        }))
        remoteTargets.append((center.togglePlayPauseCommand,
                              center.togglePlayPauseCommand.addTarget { [weak self] _ in
            guard let self else { return .noSuchContent }
            Task { @MainActor in self.togglePlay() }
            return .success
        }))
        remoteTargets.append((center.nextTrackCommand, center.nextTrackCommand.addTarget { [weak self] _ in
            guard let self else { return .noSuchContent }
            Task { @MainActor in self.nextSentence() }
            return .success
        }))
        remoteTargets.append((center.previousTrackCommand,
                              center.previousTrackCommand.addTarget { [weak self] _ in
            guard let self else { return .noSuchContent }
            Task { @MainActor in self.previousSentence() }
            return .success
        }))
        remoteTargets.append((center.changePlaybackPositionCommand,
                              center.changePlaybackPositionCommand.addTarget { [weak self] event in
            guard let self else { return .noSuchContent }
            guard let position = event as? MPChangePlaybackPositionCommandEvent else {
                return .commandFailed
            }
            let milliseconds = Int((position.positionTime * 1000).rounded())
            Task { @MainActor in self.seek(toMs: milliseconds) }
            return .success
        }))
    }

    /// 把当前章、时长与播放状态推给系统媒体中心；标题栏、控制中心都读这里。
    /// Push the current chapter, duration and transport state to Now Playing.
    private func updateNowPlaying(force: Bool = false) {
        let center = MPNowPlayingInfoCenter.default()
        guard let meta, currentInfo != nil, loadState == .ready else {
            if force {
                center.nowPlayingInfo = nil
                center.playbackState = .stopped
            }
            return
        }
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: currentChapterTitle.isEmpty ? meta.title : currentChapterTitle,
            MPMediaItemPropertyArtist: meta.author,
            MPMediaItemPropertyAlbumTitle: meta.title,
            MPMediaItemPropertyPlaybackDuration: Double(durationMs) / 1000,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: Double(currentTimeMs) / 1000,
            MPNowPlayingInfoPropertyPlaybackRate: isPlaying ? rate : 0,
            MPNowPlayingInfoPropertyDefaultPlaybackRate: rate,
            MPNowPlayingInfoPropertyMediaType: MPNowPlayingInfoMediaType.audio.rawValue
        ]
        if let nowPlayingArtwork {
            info[MPMediaItemPropertyArtwork] = nowPlayingArtwork
        }
        center.nowPlayingInfo = info
        center.playbackState = isPlaying ? .playing : .paused
    }

    /* ---- 设备连接 / Device connection ---- */

    /// 连接当前 host；重连交给 ListenClient。/ Connect to `host`; ListenClient owns retries.
    func connectDevice() {
        let target = host.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !target.isEmpty else {
            lastError = "请先填写设备地址"
            return
        }
        disconnectDevice()
        deviceGeneration += 1
        let generation = deviceGeneration
        let newClient = ListenClient()
        client = newClient
        connectedHost = target
        connection = .connecting
        lastError = nil

        Task { @MainActor [weak self] in
            do {
                try await newClient.connect(
                    host: target,
                    reconnect: .standard,
                    onConnection: { [weak self] state in
                        guard let self else { return }
                        Task { @MainActor in
                            self.deviceConnectionChanged(state, generation: generation)
                        }
                    },
                    onEvent: { [weak self] event in
                        guard let self else { return }
                        Task { @MainActor in
                            self.deviceEvent(event, generation: generation)
                        }
                    }
                )
            } catch {
                guard let self, self.deviceGeneration == generation else { return }
                self.connection = .disconnected("\(error)")
                self.lastError = "连接设备失败：\(error)"
            }
        }
    }

    /// 断开并停止自动重连。/ Disconnect and stop automatic retries.
    func disconnectDevice() {
        deviceGeneration += 1
        uploadRetryTask?.cancel()
        uploadRetryTask = nil
        let old = client
        client = nil
        chapterSeq = nil
        deviceChapterID = nil
        connection = .idle
        Task { await old?.close() }
    }

    /// 手动立即重连。/ Retry immediately.
    func reconnectDevice() {
        guard let client else {
            connectDevice()
            return
        }
        Task { await client.reconnectNow() }
    }

    /// 填入主面板当前设备地址。/ Copy the canvas panel's current device address.
    func useMainPanelHost() {
        let saved = UserDefaults.standard.string(forKey: "canvas.deviceHost") ?? ""
        if !saved.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            host = saved
        }
    }

    /// 填入本地虚拟小纸屏地址；虚拟屏只在 Mac 上存在。
    /// Fill in the local virtual screen address; the virtual screen only exists on the Mac.
    #if os(macOS)
    func useVirtualScreenHost() {
        host = "127.0.0.1:8080"
    }
    #endif

    /// 窗口关闭或退出时收尾：保存进度、暂停并释放休眠断言，断开设备。
    /// 播放器本身保留，重新打开窗口后可直接继续。
    /// Clean up when the window closes or the app quits: save progress, pause,
    /// release the sleep assertion and disconnect. The player stays, so reopening
    /// the window can continue directly.
    func shutdown() {
        saveProgress()
        pause()
        disconnectDevice()
        deactivateAudioSession()
    }

    /* ---- 状态文本 / Status text ---- */

    var connectionText: String {
        switch connection {
        case .idle:
            return "设备未连接"
        case .connecting:
            return "正在连接 \(host)…"
        case .connected:
            return "已连接 \(host)"
        case .reconnecting(let attempt, let delay):
            return "连接断开，第 \(attempt) 次重连将在 \(String(format: "%.1f", delay)) 秒后"
        case .disconnected(let reason):
            return "连接断开：\(reason)"
        }
    }

    var isConnected: Bool {
        if case .connected = connection { return true }
        return false
    }

    /* ---- 播放器 / Player ---- */

    private func preparePlayer(url: URL, positionMs: Int, autoplay: Bool) {
        teardownPlayer()
        let item = AVPlayerItem(url: url)
        let player = AVPlayer(playerItem: item)
        player.defaultRate = Float(rate)
        self.player = player
        playerGeneration += 1
        let generation = playerGeneration

        rateObservation = player.observe(\.rate, options: [.initial, .new]) { [weak self] observed, _ in
            Task { @MainActor [weak self] in
                guard let self, self.playerGeneration == generation else { return }
                self.playbackRateChanged(observed.rate > 0)
            }
        }
        timeObserver = player.addPeriodicTimeObserver(
            forInterval: CMTime(value: 1, timescale: 10), queue: .main
        ) { [weak self] time in
            Task { @MainActor [weak self] in
                guard let self, self.playerGeneration == generation else { return }
                self.tick(seconds: time.seconds)
            }
        }
        endObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime, object: item, queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, self.playerGeneration == generation else { return }
                self.chapterDidFinish()
            }
        }

        if positionMs > 0 {
            awaitingInitialSeek = true
            Task { @MainActor [weak self] in
                // 等 item 就绪再 seek，避免请求被丢弃。/ Wait for the item before seeking so the request is not dropped.
                for _ in 0..<50 {
                    if Task.isCancelled { return }
                    if item.status != .unknown { break }
                    try? await Task.sleep(nanoseconds: 40_000_000)
                }
                guard let self, self.playerGeneration == generation else { return }
                self.applyInitialSeek(ms: positionMs, autoplay: autoplay)
            }
        } else {
            awaitingInitialSeek = false
            if autoplay { play() }
        }
    }

    private func applyInitialSeek(ms: Int, autoplay: Bool) {
        guard let player else {
            awaitingInitialSeek = false
            if autoplay { play() }
            return
        }
        let generation = playerGeneration
        let time = CMTime(value: Int64(ms), timescale: 1000)
        player.seek(to: time, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, self.playerGeneration == generation else { return }
                self.awaitingInitialSeek = false
                if autoplay { self.play() } else { self.sendState(force: true) }
            }
        }
        if autoplay {
            // 先播放，seek 由 AVPlayer 排队；完成回调再补发 state。
            // Start playback now, let AVPlayer queue the seek, and send state in the completion.
            player.playImmediately(atRate: Float(rate))
        }
    }

    private func teardownPlayer() {
        playerGeneration += 1
        if let player, let timeObserver {
            player.removeTimeObserver(timeObserver)
        }
        if let endObserver {
            NotificationCenter.default.removeObserver(endObserver)
        }
        rateObservation?.invalidate()
        timeObserver = nil
        endObserver = nil
        rateObservation = nil
        player?.pause()
        player = nil
        awaitingInitialSeek = false
        isPlaying = false
        releaseSleepAssertion()
    }

    private func playbackRateChanged(_ playing: Bool) {
        guard playing != isPlaying else { return }
        isPlaying = playing
        if playing {
            acquireSleepAssertion()
        } else {
            releaseSleepAssertion()
        }
        sendState(force: true)
        updateNowPlaying()
        if !playing { saveProgress() }
    }

    private func tick(seconds: Double) {
        guard !awaitingInitialSeek, seconds.isFinite else { return }
        let milliseconds = max(0, Int((seconds * 1000).rounded()))
        progress.currentTimeMs = milliseconds
        updateSentence(for: milliseconds)
        sendState(force: false)
        if Date().timeIntervalSince(lastProgressSave) >= Self.progressSeconds {
            saveProgress()
        }
    }

    private func updateSentence(for milliseconds: Int) {
        guard let syncIndex else { return }
        let index = syncIndex.sentenceIndex(atTimeMs: milliseconds) ?? 0
        guard index != currentSentence else { return }
        currentSentence = index
        currentSentenceText = sentenceTexts.indices.contains(index) ? sentenceTexts[index] : ""
        updateNowPlaying()
    }

    private func chapterDidFinish() {
        if autoAdvance, currentChapterIndex + 1 < chapters.count {
            loadChapter(index: currentChapterIndex + 1, positionMs: 0, autoplay: true)
            return
        }
        player?.pause()
        isPlaying = false
        releaseSleepAssertion()
        progress.currentTimeMs = progress.durationMs
        currentSentence = max(0, sentenceCount - 1)
        currentSentenceText = sentenceTexts.indices.contains(currentSentence)
            ? sentenceTexts[currentSentence] : ""
        sendState(force: true)
        saveProgress()
        updateNowPlaying()
    }

    private func applyRate() {
        if let player {
            player.defaultRate = Float(rate)
            if isPlaying {
                player.playImmediately(atRate: Float(rate))
            }
        }
        saveProgress()
        updateNowPlaying()
        // 倍速变化立即同步墨水屏，避免设备端显示落后。/ Push the new rate at once so the e-ink screen never trails.
        sendState(force: true)
    }

    /* ---- 设备事件 / Device events ---- */

    private func deviceConnectionChanged(_ state: ListenConnectionState, generation: Int) {
        guard generation == deviceGeneration else { return }
        connection = state
        guard case .connected = state else { return }
        synchronizeChapter()
        sendDeviceLayout()
    }

    private func deviceEvent(_ event: ListenServerEvent, generation: Int) {
        guard generation == deviceGeneration else { return }
        switch event {
        case .hello(let hello):
            let chapterID = builtChapter?.chapter.chapterID
            let sequenceMatches = hello.chapterSeq == nil || chapterSeq == nil
                || hello.chapterSeq == chapterSeq
            if hello.chapterID != nil, hello.chapterID != chapterID || !sequenceMatches {
                // 设备刷新或重连后没有这一章：重传并补 state。
                // The device lost the chapter after a refresh or reconnect: re-upload and resend state.
                synchronizeChapter()
            } else {
                sendState(force: true)
            }
        case .ready(let ready):
            if ready.chapterID == builtChapter?.chapter.chapterID {
                sendState(force: true)
            }
        case .tap(let tap):
            guard tap.chapterID == builtChapter?.chapter.chapterID,
                  tap.sentence >= 0, tap.sentence < sentenceCount else { return }
            seek(toSentenceIndex: tap.sentence, autoplay: true)
        case .control(let control):
            guard control.chapterID.isEmpty
                    || control.chapterID == builtChapter?.chapter.chapterID else { return }
            switch control.action {
            case "toggle": togglePlay()
            case "play": play()
            case "pause": pause()
            case "set_rate":
                // 设备端倍速按钮：吸附到最近的档位，赋值会触发 applyRate() 回发 state。
                // Device rate button: snap to the nearest level; assignment triggers applyRate(), which echoes state.
                guard let requested = control.rate, requested.isFinite else { break }
                let target = Self.rates.min { abs($0 - requested) < abs($1 - requested) } ?? rate
                if abs(target - rate) > 0.001 { rate = target }
            default: break
            }
        case .error(let error):
            lastError = "设备错误 \(error.code)：\(error.message)"
        case .pong, .unknown, .disconnected:
            break
        }
    }

    /// 上传当前章，成功后补发 state。/ Upload the current chapter, then resend state.
    private func synchronizeChapter() {
        guard let client, let built = builtChapter else { return }
        guard case .connected = connection else { return }
        syncGeneration += 1
        let generation = syncGeneration
        let chapter = built.chapter
        let target = connectedHost.isEmpty ? host : connectedHost
        uploadRetryTask?.cancel()
        uploadRetryTask = nil

        Task { @MainActor [weak self] in
            do {
                let response = try await client.upload(chapter: chapter, to: target)
                guard let self, self.syncGeneration == generation,
                      self.builtChapter?.chapter.chapterID == chapter.chapterID else { return }
                self.chapterSeq = response.sequence
                self.deviceChapterID = chapter.chapterID
                self.lastError = nil
                self.sendDeviceLayout()
                self.sendState(force: true)
            } catch {
                guard let self, self.syncGeneration == generation else { return }
                self.lastError = "章节上传失败：\(error)"
                self.scheduleUploadRetry()
            }
        }
    }

    /// 上传失败（常见于设备不在听书页）后再试一次。/ Retry once after an upload failure, e.g. the device left the page.
    private func scheduleUploadRetry() {
        uploadRetryTask?.cancel()
        uploadRetryTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 5_000_000_000)
            guard !Task.isCancelled, let self else { return }
            guard case .connected = self.connection else { return }
            self.synchronizeChapter()
        }
    }

    /// 按变化或心跳发送 state。/ Send state on change or as a heartbeat.
    private func sendState(force: Bool) {
        guard let client, let built = builtChapter else { return }
        guard case .connected = connection else { return }
        let playing = isPlaying
        let sentence = currentSentence
        let now = Date()
        let changed = force || sentence != lastSentSentence || playing != lastSentPlaying
        let heartbeat = now.timeIntervalSince(lastStateSentAt) >= Self.heartbeatSeconds
        guard changed || heartbeat else { return }

        lastSentSentence = sentence
        lastSentPlaying = playing
        lastStateSentAt = now
        let message = ListenStateMessage(
            chapterID: built.chapter.chapterID,
            chapterSeq: chapterSeq,
            sentence: sentence,
            playing: playing,
            positionMs: currentTimeMs,
            rate: rate
        )
        Task { [client] in
            try? await client.send(state: message)
        }
    }

    /* ---- 进度 / Progress ---- */

    private func saveProgress() {
        guard let meta, let info = currentInfo else { return }
        progressStore.update(bookID: meta.bookID, chapterID: info.id,
                             positionMs: currentTimeMs, rate: rate)
        if let bookURL {
            progressStore.setLastBookPath(bookURL.path)
        }
        lastProgressSave = Date()
    }

    /* ---- 休眠断言 / Sleep assertion ---- */

    private func acquireSleepAssertion() {
        #if os(macOS)
        guard !sleepAssertion.active else { return }
        var identifier: IOPMAssertionID = 0
        let result = IOPMAssertionCreateWithName(
            kIOPMAssertionTypePreventUserIdleSystemSleep as CFString,
            IOPMAssertionLevel(kIOPMAssertionLevelOn),
            "小纸 Pico 有声书播放中 / Read Pico audiobook playing" as CFString,
            &identifier
        )
        if result == kIOReturnSuccess {
            sleepAssertion.id = identifier
            sleepAssertion.active = true
        }
        #endif
    }

    private func releaseSleepAssertion() {
        #if os(macOS)
        guard sleepAssertion.active else { return }
        IOPMAssertionRelease(sleepAssertion.id)
        sleepAssertion.id = 0
        sleepAssertion.active = false
        #endif
    }

    /* ---- 音频会话 / Audio session ---- */

    #if os(iOS)
    /// 声明后台播放类别；激活留到真正开始播放，避免启动时抢走别的 App 的音频。
    /// Declare the background-playback category here; activation waits until playback starts so launch does not steal audio.
    private func configureAudioSession() {
        let session = AVAudioSession.sharedInstance()
        try? session.setCategory(.playback, mode: .spokenAudio, options: [])
    }

    /// 开始播放或恢复时确保会话可用。/ Make sure the session is active when playback starts or resumes.
    private func activateAudioSession() {
        try? AVAudioSession.sharedInstance().setActive(true)
    }

    /// 关闭播放器时停用会话，让别的 App 拿回音频。
    /// Deactivate the session on shutdown so other apps get audio back.
    private func deactivateAudioSession() {
        try? AVAudioSession.sharedInstance().setActive(
            false,
            options: .notifyOthersOnDeactivation
        )
    }
    #else
    private func configureAudioSession() {}
    private func activateAudioSession() {}
    private func deactivateAudioSession() {}
    #endif

    /* ---- 纯函数 / Helpers ---- */

    private static func sentenceTexts(of built: BuiltListenChapter) -> [String] {
        let bytes = Array(built.chapter.text.utf8)
        let starts = built.chapter.sentenceStarts
        return starts.indices.map { index in
            let start = starts[index]
            let end = index + 1 < starts.count ? starts[index + 1] : bytes.count
            guard start <= end, end <= bytes.count else { return "" }
            return String(decoding: bytes[start..<end], as: UTF8.self)
                .trimmingCharacters(in: .whitespacesAndNewlines)
        }
    }

    private static func defaultHost() -> String {
        if let saved = UserDefaults.standard.string(forKey: hostKey),
           !saved.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return saved
        }
        if let canvas = UserDefaults.standard.string(forKey: "canvas.deviceHost"),
           !canvas.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return canvas
        }
        // iOS 没有本地虚拟屏，默认留空等用户发现或手填。/ iOS has no local virtual screen, so start empty.
        #if os(macOS)
        return "127.0.0.1:8080"
        #else
        return ""
        #endif
    }
}
