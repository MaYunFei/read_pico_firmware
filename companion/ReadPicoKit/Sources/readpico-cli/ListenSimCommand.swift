/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：`readpico-canvas listen-sim`。从 .readerbook 读一章，上传给听书页，
 * 按句子步进并接收设备的 tap/control；没有音频，只验证屏幕跟读闭环。
 *
 * English: `readpico-canvas listen-sim`. Reads one chapter from a .readerbook,
 * uploads it to the listen page, steps by sentence and receives device tap/control.
 * It plays no audio; it only exercises the on-screen follow loop.
 *
 * 冻结：不修改书籍、不解压音频、不自动换章；Ctrl-C 关闭 WebSocket 后退出。
 * Frozen: Never modifies the book, extracts audio or changes chapters; Ctrl-C closes the WebSocket and exits.
 */

import Dispatch
import Foundation
import ReadPicoKit

enum ListenSimCommand {
    private struct Snapshot: Sendable {
        var ready = false
        var playing = true
        var sentence = 0
        var finished = false
    }

    private actor SimState {
        private var value = Snapshot()

        func snapshot() -> Snapshot { value }
        func markReady() { value.ready = true }
        func setSentence(_ sentence: Int) { value.sentence = sentence; value.finished = false }
        func seek(_ sentence: Int) { value.sentence = sentence; value.finished = false; value.playing = true }
        func finish() { value.finished = true; value.playing = false }
        func toggle() -> Bool { value.playing.toggle(); value.finished = false; return value.playing }
    }

    static func usage() -> Never {
        FileHandle.standardError.write(Data(
            """
            用法 / usage:
              readpico-canvas listen-sim <设备地址或IP / host or IP> <book.readerbook> [--chapter <id>] [--step <秒 / seconds>] [--no-seek] [--dry-run]

            默认选第一个句子数 >= 2 的章节；--dry-run 只打印 payload 大小，不联网。
            Defaults to the first chapter with at least two sentences; --dry-run only prints sizes.
            Ctrl-C 停止并断开 WebSocket。/ Ctrl-C stops and closes the WebSocket.

            """.utf8
        ))
        exit(2)
    }

    static func run(_ args: [String]) async {
        guard args.count >= 2 else { usage() }
        let host = args[0]
        let bookPath = args[1]
        var chapterID: String?
        var step = 2.0
        var noSeek = false
        var dryRun = false

        var index = 2
        while index < args.count {
            switch args[index] {
            case "--chapter":
                guard index + 1 < args.count else { usage() }
                chapterID = args[index + 1]
                index += 2
            case "--step":
                guard index + 1 < args.count, let value = Double(args[index + 1]), value > 0 else {
                    usage()
                }
                step = value
                index += 2
            case "--no-seek":
                noSeek = true
                index += 1
            case "--dry-run":
                dryRun = true
                index += 1
            default:
                usage()
            }
        }

        do {
            let package = try ReaderbookPackage(url: URL(fileURLWithPath: bookPath))
            let meta = try package.meta()
            let info = try select(package: package, meta: meta, id: chapterID)
            let chapter = try package.chapter(info)
            let built = try ListenChapterBuilder.build(meta: meta, chapterInfo: info, chapter: chapter)
            let payload = try ListenChapterEncoder.encode(built.chapter)

            print("\(meta.title) · \(built.chapter.title)")
            print("章节 / chapter: \(built.chapter.chapterID) [\(built.chapter.chapterIndex)/\(built.chapter.chapterTotal)]")
            print("句子 / sentences: \(built.chapter.sentenceCount)，跳过空句 / skipped: \(built.skippedSentenceIDs.count)")
            print("正文 / text: \(built.chapter.text.utf8.count) 字节 / bytes，payload: \(payload.count) 字节 / bytes")
            if dryRun {
                print("dry-run：不联网 / no network")
                exit(0)
            }

            let client = ListenClient()
            let response = try await client.upload(chapter: built.chapter, to: host)
            let sequence = response.sequence
            print("已上传 / uploaded: seq=\(sequence.map(String.init) ?? "?"), \(response.body.trimmingCharacters(in: .whitespacesAndNewlines))")

            let state = SimState()
            let count = built.chapter.sentenceCount
            let id = built.chapter.chapterID

            try await client.connect(host: host) { event in
                switch event {
                case .hello(let hello):
                    let seq = hello.chapterSeq.map { " seq=\($0)" } ?? ""
                    let ready = hello.textReady == true ? "text_ready" : "text_pending"
                    print("hello: \(hello.chapterID ?? "-")\(seq) \(ready)")
                case .ready(let ready):
                    print("ready: \(ready.chapterID) seq=\(ready.chapterSeq) sentences=\(ready.sentences)")
                    Task { await state.markReady() }
                case .error(let error):
                    print("error: seq=\(error.chapterSeq) \(error.code) \(error.message)")
                case .tap(let tap):
                    print("tap sentence \(tap.sentence)")
                    guard !noSeek, tap.sentence >= 0, tap.sentence < count else { break }
                    Task {
                        await state.seek(tap.sentence)
                        try? await client.send(state: ListenStateMessage(
                            chapterID: id, chapterSeq: sequence, sentence: tap.sentence, playing: true
                        ))
                    }
                case .control(let control):
                    // 纯文本模拟器没有音频，倍速无意义；不要把它当作播放/暂停。
                    // The text-only simulator has no audio, so a rate change must not act as play/pause.
                    if control.action != "set_rate" {
                        Task {
                            let playing = await state.toggle()
                            print("control \(control.action) → \(playing ? "播放 / play" : "暂停 / pause")")
                            let snapshot = await state.snapshot()
                            try? await client.send(state: ListenStateMessage(
                                chapterID: id, chapterSeq: sequence, sentence: snapshot.sentence, playing: playing
                            ))
                        }
                    }
                case .pong:
                    break
                case .unknown(let type):
                    print("忽略消息 / ignored: \(type)")
                case .disconnected(let reason):
                    print("已断开 / disconnected: \(reason)")
                }
            }

            // Ctrl-C 先关 WebSocket，设备页脚随后显示“已断开”。
            // Ctrl-C closes the WebSocket first so the device footer shows disconnected.
            signal(SIGINT, SIG_IGN)
            let interrupt = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
            interrupt.setEventHandler {
                Task {
                    await client.close()
                    print("\n已停止 / stopped")
                    exit(0)
                }
            }
            interrupt.resume()

            let deadline = Date().addingTimeInterval(5)
            while Date() < deadline {
                if await state.snapshot().ready { break }
                try? await Task.sleep(nanoseconds: 100_000_000)
            }
            if !(await state.snapshot().ready) {
                print("等待 ready 超时，继续 / ready timeout, continuing")
            }

            var snapshot = await state.snapshot()
            try? await client.send(state: ListenStateMessage(
                chapterID: id, chapterSeq: sequence, sentence: snapshot.sentence, playing: true
            ))
            print("sentence 1/\(count)")

            var lastStep = Date()
            var lastTx = Date()
            while true {
                try? await Task.sleep(nanoseconds: 500_000_000)
                let now = Date()
                snapshot = await state.snapshot()
                if snapshot.playing && !snapshot.finished {
                    if now.timeIntervalSince(lastStep) >= step {
                        lastStep = now
                        let next = snapshot.sentence + 1
                        if next >= count {
                            await state.finish()
                            print("本章结束 / chapter finished")
                            try? await client.send(state: ListenStateMessage(
                                chapterID: id, chapterSeq: sequence, sentence: count - 1, playing: false
                            ))
                            lastTx = now
                            continue
                        }
                        await state.setSentence(next)
                        try? await client.send(state: ListenStateMessage(
                            chapterID: id, chapterSeq: sequence, sentence: next, playing: true
                        ))
                        lastTx = now
                        print("sentence \(next + 1)/\(count)")
                    }
                } else {
                    lastStep = now
                }
                if now.timeIntervalSince(lastTx) >= 5.0 {
                    try? await client.sendPing()
                    lastTx = now
                }
            }
        } catch {
            report(error)
            exit(1)
        }
    }

    private static func select(package: ReaderbookPackage, meta: ReaderbookMeta,
                               id: String?) throws -> ReaderbookMetaChapter {
        if let id {
            guard let info = meta.chapters.first(where: { $0.id == id }) else {
                throw ListenError.invalidChapter("chapter \(id) not found")
            }
            return info
        }
        for info in meta.chapters {
            if let chapter = try? package.chapter(info),
               visibleSentences(chapter) >= 2 {
                return info
            }
        }
        guard let first = meta.chapters.first else {
            throw ListenError.invalidChapter("package has no chapters")
        }
        return first
    }

    private static func visibleSentences(_ chapter: ReaderbookChapter) -> Int {
        chapter.paragraphs.reduce(0) { partial, paragraph in
            partial + (paragraph.sentences ?? []).reduce(0) { count, sentence in
                count + (sentence.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? 0 : 1)
            }
        }
    }

    private static func report(_ error: Error) {
        FileHandle.standardError.write(Data("失败 / failed: \(error)\n".utf8))
        if let listen = error as? ListenError, case .badStatus(let status, _) = listen {
            switch status {
            case 404:
                print("设备不在听书页或听书服务未启动。/ The device is not on the listen page.")
            case 415, 422:
                print("设备拒绝了章节 payload；检查 .readerbook 内容。/ The device rejected the chapter payload.")
            case 503:
                print("设备未就绪或内存不足，请稍后重试。/ The device is busy or out of memory.")
            default:
                break
            }
        }
    }
}
