/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：章节音频临时缓存测试：解出的字节与包内一致、同大小文件复用、扩展名、
 * 按书清理与路径安全。
 *
 * English: Chapter audio cache tests: extracted bytes match the package, same-size
 * files are reused, extensions, per-book cleanup and path safety.
 *
 * 冻结：只在临时目录读写；不读真实书籍。
 * Frozen: Reads and writes temporary directories only; no real books.
 */

import Foundation
import XCTest

@testable import ReadPicoKit

final class ReaderbookAudioCacheTests: XCTestCase {
    private var directory: URL!
    private var package: ReaderbookPackage!
    private var packageURL: URL!

    private let audioBytes = Data([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x01, 0x02, 0x03])

    override func setUpWithError() throws {
        directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("ReaderbookAudioCacheTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let archive = try TestReaderbookArchive.make([
            .init(name: "audio/ch01.mp3", data: audioBytes),
            .init(name: "audio/ch02.m4a", data: Data(repeating: 0x42, count: 32), deflate: true),
        ])
        packageURL = try TestReaderbookArchive.write(archive, to: directory.appendingPathComponent("book"))
        package = try ReaderbookPackage(url: packageURL)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: directory)
        package = nil
        packageURL = nil
    }

    private func chapter(_ id: String, audio: String) -> ReaderbookMetaChapter {
        ReaderbookMetaChapter(id: id, index: 1, title: "章",
                              audioFile: audio,
                              textFile: "chapters/\(id).json",
                              syncFile: "sync/\(id)_sync.json")
    }

    private func cache() -> ReaderbookAudioCache {
        ReaderbookAudioCache(root: directory.appendingPathComponent("cache", isDirectory: true))
    }

    func testExtractWritesExactBytesWithExtension() throws {
        let url = try cache().extract(bookID: "book-1",
                                      chapter: chapter("ch01", audio: "audio/ch01.mp3"),
                                      from: package)
        XCTAssertEqual(url.pathExtension, "mp3")
        XCTAssertTrue(url.path.contains("book-1"))
        XCTAssertEqual(try Data(contentsOf: url), audioBytes)
        XCTAssertTrue(url.path.hasPrefix(directory.path))
    }

    func testSameSizeCachedFileIsReused() throws {
        let cache = self.cache()
        let chapter = chapter("ch01", audio: "audio/ch01.mp3")
        let url = try cache.extract(bookID: "book-1", chapter: chapter, from: package)

        // 替换成同长度但内容不同的文件；命中缓存时不应被覆盖。
        // Replace it with same-length different bytes; a cache hit must not overwrite it.
        let marker = Data(repeating: 0x7a, count: audioBytes.count)
        try marker.write(to: url)
        _ = try cache.extract(bookID: "book-1", chapter: chapter, from: package)
        XCTAssertEqual(try Data(contentsOf: url), marker)

        // 尺寸不符则重新解压。/ A size mismatch extracts again.
        try Data([0x00]).write(to: url)
        _ = try cache.extract(bookID: "book-1", chapter: chapter, from: package)
        XCTAssertEqual(try Data(contentsOf: url), audioBytes)
    }

    func testDeflatedAudioExtracts() throws {
        let url = try cache().extract(bookID: "book-1",
                                      chapter: chapter("ch02", audio: "audio/ch02.m4a"),
                                      from: package)
        XCTAssertEqual(url.pathExtension, "m4a")
        XCTAssertEqual(try Data(contentsOf: url), Data(repeating: 0x42, count: 32))
    }

    func testRemoveBookAndAll() throws {
        let cache = self.cache()
        let urlA = try cache.extract(bookID: "book-a", chapter: chapter("ch01", audio: "audio/ch01.mp3"),
                                     from: package)
        let urlB = try cache.extract(bookID: "book-b", chapter: chapter("ch01", audio: "audio/ch01.mp3"),
                                     from: package)
        cache.remove(bookID: "book-a")
        XCTAssertFalse(FileManager.default.fileExists(atPath: urlA.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: urlB.path))

        cache.removeAll()
        XCTAssertFalse(FileManager.default.fileExists(atPath: urlB.path))
    }

    func testPathSafety() {
        XCTAssertEqual(ReaderbookAudioCache.safeComponent("book-1_A"), "book-1_A")
        let unsafe = ReaderbookAudioCache.safeComponent("../../etc/passwd")
        XCTAssertFalse(unsafe.contains("/"))
        XCTAssertFalse(unsafe.contains(".."))
        XCTAssertFalse(ReaderbookAudioCache.safeComponent("  ").isEmpty)

        let cache = ReaderbookAudioCache(root: directory)
        let url = cache.cachedURL(bookID: "../../escape",
                                  chapter: chapter("ch/../../x", audio: "audio/ch01.mp3"))
        XCTAssertTrue(url.standardizedFileURL.path.hasPrefix(directory.standardizedFileURL.path))
        XCTAssertEqual(ReaderbookAudioCache.audioExtension("audio/ch01"), "m4a")
        XCTAssertEqual(ReaderbookAudioCache.audioExtension("audio/ch01.MP3"), "mp3")
    }

    func testMissingAudioThrows() {
        XCTAssertThrowsError(try cache().extract(bookID: "book",
                                                 chapter: chapter("ch09", audio: "audio/ch09.mp3"),
                                                 from: package)) { error in
            guard case ReaderbookError.missing(let name) = error else {
                return XCTFail("unexpected error \(error)")
            }
            XCTAssertEqual(name, "audio/ch09.mp3")
        }
    }
}
