/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：书架测试：同步目录解析（iCloud / 本地回退 / 自定义持久化）、导入覆盖与
 * 重名、扫描字段与进度百分比、跳过 iCloud 占位、删除包与进度。
 *
 * English: Shelf tests: sync-directory resolution (iCloud / local fallback / custom
 * persistence), import overwrite and name collisions, scanned fields and progress
 * percentage, skipping iCloud placeholders, and deleting package plus progress.
 *
 * 冻结：全部写在临时目录与独立 UserDefaults suite；不碰真实用户书架。
 * Frozen: Everything lives in temporary directories and a private UserDefaults
 * suite; the real shelf is untouched.
 */

import Foundation
import XCTest

@testable import ReadPicoKit

final class ReaderbookLibraryStoreTests: XCTestCase {
    private var root: URL!
    private var sync: URL!
    private var defaults: UserDefaults!
    private var suiteName: String!

    override func setUpWithError() throws {
        root = FileManager.default.temporaryDirectory
            .appendingPathComponent("ReaderbookLibraryStoreTests-\(UUID().uuidString)",
                                    isDirectory: true)
        sync = root.appendingPathComponent("sync", isDirectory: true)
        try FileManager.default.createDirectory(at: sync, withIntermediateDirectories: true)
        suiteName = "ReaderbookLibraryStoreTests-\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: suiteName)
    }

    override func tearDownWithError() throws {
        defaults.removePersistentDomain(forName: suiteName)
        try? FileManager.default.removeItem(at: root)
    }

    private func store(progress: ListenProgressStore? = nil) -> ReaderbookLibraryStore {
        ReaderbookLibraryStore(
            syncDirectory: sync,
            progressStore: progress ?? ListenProgressStore(url: root.appendingPathComponent("local.json")),
            userDefaults: defaults
        )
    }

    private func bookData(bookID: String, title: String, chapters: Int = 1,
                          cover: Data? = nil) throws -> Data {
        let specs = (1...chapters).map { index in
            TestReaderbookBook.Chapter(
                id: "ch\(String(format: "%02d", index))",
                index: index,
                title: "第\(index)章",
                durationSec: 10
            )
        }
        return try TestReaderbookBook.make(bookID: bookID, title: title,
                                           cover: cover, chapters: specs)
    }

    /* ---- 导入与扫描 / Import and scan ---- */

    func testImportCopiesPackageAndScanReportsFields() throws {
        let cover = Data([0x89, 0x50, 0x4E, 0x47])
        let source = try TestReaderbookBook.write(
            try bookData(bookID: "book-1", title: "小王子", cover: cover),
            named: "小王子.readerbook", in: root.appendingPathComponent("source")
        )
        let store = self.store()
        let imported = try store.importBook(from: source)

        XCTAssertEqual(imported.bookID, "book-1")
        XCTAssertEqual(imported.title, "小王子")
        XCTAssertEqual(imported.author, "测试作者")
        XCTAssertEqual(imported.totalChapters, 1)
        XCTAssertEqual(imported.coverData, cover)
        XCTAssertTrue(FileManager.default.fileExists(atPath: imported.fileURL.path))
        XCTAssertEqual(imported.fileURL.deletingLastPathComponent().standardizedFileURL,
                       store.booksDirectory.standardizedFileURL)

        let scanned = store.scanBooks()
        XCTAssertEqual(scanned.count, 1)
        XCTAssertEqual(scanned[0].bookID, "book-1")
        XCTAssertNil(scanned[0].progress)
    }

    func testSameBookIDUpdatesExistingFileInPlace() throws {
        let sourceA = try TestReaderbookBook.write(
            try bookData(bookID: "book-1", title: "旧标题"),
            named: "old.readerbook", in: root.appendingPathComponent("a")
        )
        let sourceB = try TestReaderbookBook.write(
            try bookData(bookID: "book-1", title: "新标题"),
            named: "new.readerbook", in: root.appendingPathComponent("b")
        )
        let store = self.store()
        try store.importBook(from: sourceA)
        try store.importBook(from: sourceB)

        let files = try FileManager.default.contentsOfDirectory(atPath: store.booksDirectory.path)
        XCTAssertEqual(files.count, 1)
        let scanned = store.scanBooks()
        XCTAssertEqual(scanned.count, 1)
        XCTAssertEqual(scanned[0].title, "新标题")
        XCTAssertEqual(scanned[0].fileURL.lastPathComponent, "old.readerbook")
    }

    func testSameFileNameDifferentBookGetsUniqueName() throws {
        let sourceA = try TestReaderbookBook.write(
            try bookData(bookID: "book-a", title: "甲"),
            named: "book.readerbook", in: root.appendingPathComponent("a")
        )
        let sourceB = try TestReaderbookBook.write(
            try bookData(bookID: "book-b", title: "乙"),
            named: "book.readerbook", in: root.appendingPathComponent("b")
        )
        let store = self.store()
        try store.importBook(from: sourceA)
        try store.importBook(from: sourceB)

        let names = try FileManager.default.contentsOfDirectory(atPath: store.booksDirectory.path)
            .sorted()
        XCTAssertEqual(names, ["book (2).readerbook", "book.readerbook"])
        XCTAssertEqual(Set(store.scanBooks().map(\.bookID)), ["book-a", "book-b"])
    }

    func testImportRejectsNonReaderbookAndPlaceholder() throws {
        let store = self.store()
        let text = root.appendingPathComponent("book.txt")
        try Data().write(to: text)
        XCTAssertThrowsError(try store.importBook(from: text)) { error in
            XCTAssertEqual(error as? ReaderbookLibraryError,
                           .notAReaderbook("book.txt"))
        }
        let placeholder = root.appendingPathComponent(".book.readerbook.icloud")
        try Data().write(to: placeholder)
        XCTAssertThrowsError(try store.importBook(from: placeholder)) { error in
            XCTAssertEqual(error as? ReaderbookLibraryError,
                           .notDownloaded(".book.readerbook.icloud"))
        }
    }

    func testScanSkipsHiddenAndICloudPlaceholders() throws {
        let store = self.store()
        try store.ensureDirectories()
        let valid = try bookData(bookID: "book-1", title: "有效")
        try valid.write(to: store.booksDirectory.appendingPathComponent("valid.readerbook"))
        try valid.write(to: store.booksDirectory.appendingPathComponent(".hidden.readerbook"))
        try Data().write(to: store.booksDirectory.appendingPathComponent("pending.readerbook.icloud"))
        try Data().write(to: store.booksDirectory.appendingPathComponent("notes.txt"))

        let scanned = store.scanBooks()
        XCTAssertEqual(scanned.map(\.bookID), ["book-1"])
    }

    /* ---- 进度 / Progress ---- */

    func testScanComputesWholeBookProgress() throws {
        let source = try TestReaderbookBook.write(
            try bookData(bookID: "book-1", title: "两章书", chapters: 2),
            named: "book.readerbook", in: root.appendingPathComponent("source")
        )
        let store = self.store()
        let imported = try store.importBook(from: source)
        XCTAssertEqual(imported.totalChapters, 2)

        store.progressStore.update(bookID: "book-1", chapterID: "ch02",
                                   positionMs: 5_000, rate: 1.25)
        let scanned = store.scanBooks()[0]
        let progress = try XCTUnwrap(scanned.progress)
        XCTAssertEqual(progress.chapterID, "ch02")
        XCTAssertEqual(progress.chapterTitle, "第2章")
        XCTAssertEqual(progress.chapterIndex, 2)
        XCTAssertEqual(progress.positionMs, 5_000)
        XCTAssertEqual(progress.fraction, 0.75, accuracy: 0.001)

        let shared = store.progressDirectory
            .appendingPathComponent(ListenProgressStore.progressFileName(forBookID: "book-1"))
        XCTAssertTrue(FileManager.default.fileExists(atPath: shared.path))
    }

    func testRemoveBookDeletesPackageAndProgress() throws {
        let source = try TestReaderbookBook.write(
            try bookData(bookID: "book-1", title: "待删"),
            named: "book.readerbook", in: root.appendingPathComponent("source")
        )
        let store = self.store()
        let imported = try store.importBook(from: source)
        store.progressStore.update(bookID: "book-1", chapterID: "ch01",
                                   positionMs: 1_000, rate: 1)
        let shared = store.progressDirectory
            .appendingPathComponent(ListenProgressStore.progressFileName(forBookID: "book-1"))
        XCTAssertTrue(FileManager.default.fileExists(atPath: shared.path))

        XCTAssertTrue(try store.removeBook(bookID: "book-1"))
        XCTAssertFalse(FileManager.default.fileExists(atPath: imported.fileURL.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: shared.path))
        XCTAssertTrue(store.scanBooks().isEmpty)
        XCTAssertThrowsError(try store.removeBook(bookID: "book-1")) { error in
            XCTAssertEqual(error as? ReaderbookLibraryError, .missingBook("book-1"))
        }
    }

    /* ---- 目录解析 / Directory resolution ---- */

    func testFallbackDirectoryUsesApplicationSupportUnderGivenHome() {
        let home = root.appendingPathComponent("home", isDirectory: true)
        let directory = ReaderbookLibraryStore.defaultSyncDirectory(homeDirectory: home)
        let expected = home.appendingPathComponent(
            "Library/Application Support/ReadPico/Library", isDirectory: true
        )
        XCTAssertEqual(directory.standardizedFileURL.path, expected.standardizedFileURL.path)
    }

    func testICloudDriveIsPreferredWhenPresent() throws {
        let home = root.appendingPathComponent("home-icloud", isDirectory: true)
        let cloud = home.appendingPathComponent(
            "Library/Mobile Documents/com~apple~CloudDocs", isDirectory: true
        )
        try FileManager.default.createDirectory(at: cloud, withIntermediateDirectories: true)
        let directory = ReaderbookLibraryStore.defaultSyncDirectory(homeDirectory: home)
        let expected = cloud.appendingPathComponent("ReadPico", isDirectory: true)
        XCTAssertEqual(directory.standardizedFileURL.path, expected.standardizedFileURL.path)
    }

    func testCustomDirectoryPersistsAndCanBeCleared() {
        let custom = root.appendingPathComponent("custom", isDirectory: true)
        let store = self.store()
        store.setSyncDirectory(custom)
        XCTAssertEqual(store.syncDirectory.standardizedFileURL.path,
                       custom.standardizedFileURL.path)
        XCTAssertEqual(store.booksDirectory.lastPathComponent, "Books")
        XCTAssertEqual(store.progressDirectory.lastPathComponent, "Progress")
        XCTAssertEqual(store.progressStore.sharedDirectory?.standardizedFileURL.path,
                       custom.appendingPathComponent("Progress").standardizedFileURL.path)

        let reopened = ReaderbookLibraryStore(
            progressStore: ListenProgressStore(url: root.appendingPathComponent("local2.json")),
            userDefaults: defaults
        )
        XCTAssertEqual(reopened.syncDirectory.standardizedFileURL.path,
                       custom.standardizedFileURL.path)

        reopened.setSyncDirectory(nil)
        let cleared = ReaderbookLibraryStore(
            progressStore: ListenProgressStore(url: root.appendingPathComponent("local3.json")),
            userDefaults: defaults
        )
        XCTAssertEqual(cleared.syncDirectory.standardizedFileURL.path,
                       ReaderbookLibraryStore.defaultSyncDirectory().standardizedFileURL.path)
    }
}
