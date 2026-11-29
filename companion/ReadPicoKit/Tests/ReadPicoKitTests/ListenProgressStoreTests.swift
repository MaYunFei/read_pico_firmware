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
}
