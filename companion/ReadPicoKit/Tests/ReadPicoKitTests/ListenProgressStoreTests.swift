/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：播放进度存储测试：按书保存章节/毫秒位置/倍速、最近书目路径、坏文件
 * 容错与清空。
 *
 * English: Progress store tests: per-book chapter/position/rate, the last book path,
 * tolerance of a corrupt file and clearing.
 *
 * 冻结：全部写在临时目录；不碰真实用户进度。
 * Frozen: Everything lives in a temporary directory; real user progress is untouched.
 */

import Foundation
import XCTest

@testable import ReadPicoKit

final class ListenProgressStoreTests: XCTestCase {
    private var directory: URL!

    override func setUpWithError() throws {
        directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("ListenProgressStoreTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: directory)
    }

    private func store() -> ListenProgressStore {
        ListenProgressStore(url: directory.appendingPathComponent("listen-progress.json"))
    }

    func testUpdateAndReload() {
        let store = self.store()
        store.update(bookID: "book-a", chapterID: "ch02", positionMs: 12_345, rate: 1.25)
        store.update(bookID: "book-b", chapterID: "ch01", positionMs: 500, rate: 2.0)
        store.setLastBookPath("/tmp/book-a.readerbook")

        let reloaded = self.store()
        let a = reloaded.bookmark(forBookID: "book-a")
        XCTAssertEqual(a?.chapterID, "ch02")
        XCTAssertEqual(a?.positionMs, 12_345)
        XCTAssertEqual(a?.rate, 1.25)
        XCTAssertEqual(reloaded.bookmark(forBookID: "book-b")?.positionMs, 500)
        XCTAssertEqual(reloaded.lastBookPath(), "/tmp/book-a.readerbook")
    }

    func testNegativePositionAndRateAreClamped() {
        let store = self.store()
        store.update(bookID: "book", chapterID: "ch01", positionMs: -10, rate: 0)
        let bookmark = store.bookmark(forBookID: "book")
        XCTAssertEqual(bookmark?.positionMs, 0)
        XCTAssertEqual(bookmark?.rate, 1.0)

        store.update(bookID: "book", chapterID: "ch01", positionMs: 0, rate: 99)
        XCTAssertEqual(store.bookmark(forBookID: "book")?.rate, 3.0)
    }

    func testMissingFileIsEmpty() {
        let snapshot = store().load()
        XCTAssertNil(snapshot.lastBookPath)
        XCTAssertTrue(snapshot.books.isEmpty)
        XCTAssertNil(store().bookmark(forBookID: "missing"))
    }

    func testCorruptFileFallsBackToEmpty() throws {
        let url = directory.appendingPathComponent("listen-progress.json")
        try Data("not json".utf8).write(to: url)
        XCTAssertTrue(store().load().books.isEmpty)

        // 坏文件仍可被下一次更新覆盖。/ The next update replaces the corrupt file.
        store().update(bookID: "book", chapterID: "ch03", positionMs: 1, rate: 1)
        XCTAssertEqual(store().bookmark(forBookID: "book")?.chapterID, "ch03")
    }

    func testClearRemovesEverything() {
        let store = self.store()
        store.update(bookID: "book", chapterID: "ch01", positionMs: 1, rate: 1)
        store.setLastBookPath("/tmp/x.readerbook")
        store.clear()
        XCTAssertTrue(store.load().books.isEmpty)
        XCTAssertNil(store.lastBookPath())
    }

    /* ---- 同步目录合并 / Sync-directory merge ---- */

    private func sharedDirectory() -> URL {
        directory.appendingPathComponent("Progress", isDirectory: true)
    }

    private func storeWithShared() -> ListenProgressStore {
        ListenProgressStore(url: directory.appendingPathComponent("listen-progress.json"),
                            sharedDirectory: sharedDirectory())
    }

    private func writeLocal(_ snapshot: ListenProgressSnapshot) throws {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        try encoder.encode(snapshot)
            .write(to: directory.appendingPathComponent("listen-progress.json"))
    }

    private func writeShared(_ record: ListenBookProgressFile) throws {
        try FileManager.default.createDirectory(at: sharedDirectory(),
                                                withIntermediateDirectories: true)
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        let name = ListenProgressStore.progressFileName(forBookID: record.bookID)
        try encoder.encode(record).write(to: sharedDirectory().appendingPathComponent(name))
    }

    private func sharedFile(_ bookID: String) -> URL {
        sharedDirectory().appendingPathComponent(
            ListenProgressStore.progressFileName(forBookID: bookID)
        )
    }

    func testNewerSharedProgressWins() throws {
        let old = Date(timeIntervalSince1970: 1_700_000_000)
        let new = Date(timeIntervalSince1970: 1_700_000_100)
        try writeLocal(ListenProgressSnapshot(
            lastBookPath: "/tmp/local.readerbook",
            books: ["book-a": ListenBookmark(chapterID: "local", positionMs: 10,
                                             rate: 1, updatedAt: old)]
        ))
        try writeShared(ListenBookProgressFile(bookID: "book-a", chapterID: "shared",
                                               positionMs: 20, rate: 1.5, updatedAt: new))
        try writeShared(ListenBookProgressFile(bookID: "book-b", chapterID: "ch03",
                                               positionMs: 30, rate: 2, updatedAt: new))

        let snapshot = storeWithShared().load()
        XCTAssertEqual(snapshot.lastBookPath, "/tmp/local.readerbook")
        XCTAssertEqual(snapshot.books["book-a"]?.chapterID, "shared")
        XCTAssertEqual(snapshot.books["book-a"]?.positionMs, 20)
        XCTAssertEqual(snapshot.books["book-a"]?.rate, 1.5)
        XCTAssertEqual(snapshot.books["book-b"]?.positionMs, 30)
    }

    func testNewerLocalProgressWins() throws {
        let old = Date(timeIntervalSince1970: 1_700_000_000)
        let new = Date(timeIntervalSince1970: 1_700_000_100)
        try writeLocal(ListenProgressSnapshot(
            books: ["book-a": ListenBookmark(chapterID: "local", positionMs: 99,
                                             rate: 1, updatedAt: new)]
        ))
        try writeShared(ListenBookProgressFile(bookID: "book-a", chapterID: "shared",
                                               positionMs: 1, rate: 1, updatedAt: old))

        let bookmark = storeWithShared().bookmark(forBookID: "book-a")
        XCTAssertEqual(bookmark?.chapterID, "local")
        XCTAssertEqual(bookmark?.positionMs, 99)
    }

    func testEqualTimestampsKeepLocal() throws {
        let stamp = Date(timeIntervalSince1970: 1_700_000_000)
        try writeLocal(ListenProgressSnapshot(
            books: ["book-a": ListenBookmark(chapterID: "local", positionMs: 1,
                                             rate: 1, updatedAt: stamp)]
        ))
        try writeShared(ListenBookProgressFile(bookID: "book-a", chapterID: "shared",
                                               positionMs: 2, rate: 1, updatedAt: stamp))
        XCTAssertEqual(storeWithShared().bookmark(forBookID: "book-a")?.chapterID, "local")
    }

    func testUpdateMirrorsIntoSharedDirectory() throws {
        let store = storeWithShared()
        store.update(bookID: "book-a", chapterID: "ch02", positionMs: 4_000, rate: 1.5)

        let data = try Data(contentsOf: sharedFile("book-a"))
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        let record = try decoder.decode(ListenBookProgressFile.self, from: data)
        XCTAssertEqual(record.bookID, "book-a")
        XCTAssertEqual(record.chapterID, "ch02")
        XCTAssertEqual(record.positionMs, 4_000)
        XCTAssertEqual(record.rate, 1.5)
        XCTAssertEqual(store.bookmark(forBookID: "book-a")?.positionMs, 4_000)
    }

    func testSaveMirrorsEveryBook() throws {
        let store = storeWithShared()
        store.save(ListenProgressSnapshot(books: [
            "a": ListenBookmark(chapterID: "ch01", positionMs: 1, rate: 1),
            "b": ListenBookmark(chapterID: "ch02", positionMs: 2, rate: 2)
        ]))
        XCTAssertTrue(FileManager.default.fileExists(atPath: sharedFile("a").path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: sharedFile("b").path))
    }

    func testRemoveClearsLocalAndShared() throws {
        let store = storeWithShared()
        store.update(bookID: "book-a", chapterID: "ch01", positionMs: 1, rate: 1)
        XCTAssertTrue(FileManager.default.fileExists(atPath: sharedFile("book-a").path))

        store.remove(bookID: "book-a")
        XCTAssertNil(store.bookmark(forBookID: "book-a"))
        XCTAssertFalse(FileManager.default.fileExists(atPath: sharedFile("book-a").path))
    }

    func testCorruptSharedFileIsIgnored() throws {
        try FileManager.default.createDirectory(at: sharedDirectory(),
                                                withIntermediateDirectories: true)
        try Data("not json".utf8).write(to: sharedFile("broken"))
        XCTAssertTrue(storeWithShared().load().books.isEmpty)
    }
}
