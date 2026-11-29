/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：.readerbook 只读 ZIP 访问。从文件尾部找 EOCD，按需读中央目录和目标条目，
 * 不把整本包读进内存；支持 stored(0) 与 raw deflate(8)，UTF-8 文件名。
 *
 * English: Read-only .readerbook ZIP access. Finds the EOCD from the tail, reads
 * the central directory and target entries on demand, and never loads the whole
 * package into memory; supports stored (0) and raw deflate (8) with UTF-8 names.
 *
 * 冻结：不支持加密、ZIP64、注释或磁盘分卷；不校验 CRC；不写文件。
 * Frozen: No encryption, ZIP64, comments or multi-disk archives; CRCs are not checked; never writes files.
 */

import Compression
import Foundation

/// 中央目录里的一条。/ One central-directory entry.
public struct ReaderbookEntry: Equatable, Sendable {
    public let name: String
    public let method: UInt16
    public let compressedSize: Int
    public let uncompressedSize: Int
    public let localHeaderOffset: Int

    public init(name: String, method: UInt16, compressedSize: Int,
                uncompressedSize: Int, localHeaderOffset: Int) {
        self.name = name
        self.method = method
        self.compressedSize = compressedSize
        self.uncompressedSize = uncompressedSize
        self.localHeaderOffset = localHeaderOffset
    }
}

public enum ReaderbookError: Error, Equatable, CustomStringConvertible {
    case cannotOpen(String)
    case notAZIP
    case centralDirectory(String)
    case unsupported(String)
    case missing(String)
    case corrupt(String)
    case decompression(String)
    case decoding(String)

    public var description: String {
        switch self {
        case .cannotOpen(let reason):
            return "无法打开 .readerbook / cannot open .readerbook: \(reason)"
        case .notAZIP:
            return "不是有效的 .readerbook（ZIP）/ not a valid .readerbook (ZIP)"
        case .centralDirectory(let reason):
            return "ZIP 中央目录损坏 / broken ZIP central directory: \(reason)"
        case .unsupported(let reason):
            return "ZIP 特性暂不支持 / unsupported ZIP feature: \(reason)"
        case .missing(let name):
            return "包内缺少条目 / missing entry: \(name)"
        case .corrupt(let reason):
            return "ZIP 数据损坏 / corrupt ZIP data: \(reason)"
        case .decompression(let reason):
            return "ZIP 解压失败 / ZIP decompression failed: \(reason)"
        case .decoding(let reason):
            return "包内 JSON 无法解析 / invalid package JSON: \(reason)"
        }
    }
}

/// 只读包对象；FileHandle 非线程安全，调用方串行使用。
/// Read-only package object; FileHandle is not thread-safe, so callers serialize access.
public final class ReaderbookPackage {
    private static let eocdMagic: UInt32 = 0x0605_4b50
    private static let centralMagic: UInt32 = 0x0201_4b50
    private static let localMagic: UInt32 = 0x0403_4b50
    private static let maxTail = 65_557          // EOCD (22) + maximum comment (65535).
    private static let maxCentralDirectory = 16 * 1024 * 1024

    private let handle: FileHandle
    private let fileSize: Int
    private var cachedMeta: ReaderbookMeta?

    /// 按文件名索引的中央目录。/ Central directory indexed by entry name.
    public let entries: [String: ReaderbookEntry]
    /// 中央目录中的原始顺序。/ Original central-directory order.
    public let entryNames: [String]

    public init(url: URL) throws {
        let opened: FileHandle
        do {
            opened = try FileHandle(forReadingFrom: url)
        } catch {
            throw ReaderbookError.cannotOpen(error.localizedDescription)
        }

        let size: Int
        do {
            let end = try opened.seekToEnd()
            guard end <= UInt64(Int.max) else {
                throw ReaderbookError.unsupported("file larger than Int.max")
            }
            size = Int(end)
        } catch let error as ReaderbookError {
            try? opened.close()
            throw error
        } catch {
            try? opened.close()
            throw ReaderbookError.cannotOpen(error.localizedDescription)
        }

        let parsed: ([String: ReaderbookEntry], [String])
        do {
            parsed = try Self.readCentralDirectory(handle: opened, fileSize: size)
        } catch {
            try? opened.close()
            throw error
        }

        handle = opened
        fileSize = size
        entries = parsed.0
        entryNames = parsed.1
    }

    deinit {
        try? handle.close()
    }

    public func meta() throws -> ReaderbookMeta {
        if let cachedMeta { return cachedMeta }
        let meta: ReaderbookMeta = try decodeJSON("meta.json")
        cachedMeta = meta
        return meta
    }

    public func chapter(_ info: ReaderbookMetaChapter) throws -> ReaderbookChapter {
        try decodeJSON(info.textFile)
    }

    public func chapter(id: String) throws -> ReaderbookChapter {
        if let info = try meta().chapters.first(where: { $0.id == id }) {
            return try chapter(info)
        }
        return try decodeJSON("chapters/\(id).json")
    }

    public func sync(_ info: ReaderbookMetaChapter) throws -> [ReaderbookSyncEntry] {
        try decodeJSON(info.syncFile)
    }

    public func sync(id: String) throws -> [ReaderbookSyncEntry] {
        if let info = try meta().chapters.first(where: { $0.id == id }) {
            return try sync(info)
        }
        return try decodeJSON("sync/\(id)_sync.json")
    }

    /// 读取并解开一个条目。/ Read and inflate one entry.
    public func data(for name: String) throws -> Data {
        guard let entry = entries[name] else { throw ReaderbookError.missing(name) }
        guard entry.localHeaderOffset >= 0, entry.localHeaderOffset <= fileSize - 30 else {
            throw ReaderbookError.corrupt("local header out of range for \(name)")
        }
        let header = try readExactly(offset: entry.localHeaderOffset, length: 30)
        let bytes = [UInt8](header)
        guard Self.le32(bytes, 0) == Self.localMagic else {
            throw ReaderbookError.corrupt("bad local header for \(name)")
        }
        let nameLength = Int(Self.le16(bytes, 26))
        let extraLength = Int(Self.le16(bytes, 28))
        let start = entry.localHeaderOffset + 30 + nameLength + extraLength
        guard start <= fileSize, entry.compressedSize <= fileSize - start else {
            throw ReaderbookError.corrupt("entry data out of range for \(name)")
        }
        let compressed = try readExactly(offset: start, length: entry.compressedSize)
        switch entry.method {
        case 0:
            guard compressed.count == entry.uncompressedSize else {
                throw ReaderbookError.corrupt("stored size mismatch for \(name)")
            }
            return compressed
        case 8:
            return try inflate(compressed, expected: entry.uncompressedSize)
        default:
            throw ReaderbookError.unsupported("compression method \(entry.method) for \(name)")
        }
    }

    /* ---- ZIP 解析 / ZIP parsing ---- */

    private static func readCentralDirectory(handle: FileHandle, fileSize: Int)
        throws -> ([String: ReaderbookEntry], [String]) {
        guard fileSize >= 22 else { throw ReaderbookError.notAZIP }
        let tailLength = min(fileSize, maxTail)
        let tail = try read(handle: handle, offset: fileSize - tailLength, length: tailLength)
        let bytes = [UInt8](tail)

        var eocd = -1
        var index = bytes.count - 22
        while index >= 0 {
            if le32(bytes, index) == eocdMagic {
                eocd = index
                break
            }
            index -= 1
        }
        guard eocd >= 0 else { throw ReaderbookError.notAZIP }

        let disk = le16(bytes, eocd + 4)
        let centralDisk = le16(bytes, eocd + 6)
        let entriesOnDisk = le16(bytes, eocd + 8)
        let totalEntries = le16(bytes, eocd + 10)
        let centralSize = le32(bytes, eocd + 12)
        let centralOffset = le32(bytes, eocd + 16)
        let commentLength = le16(bytes, eocd + 20)
        guard disk == 0, centralDisk == 0, entriesOnDisk == totalEntries else {
            throw ReaderbookError.unsupported("multi-disk archive")
        }
        guard eocd + 22 + Int(commentLength) <= bytes.count else {
            throw ReaderbookError.centralDirectory("comment length out of range")
        }
        guard centralSize != 0xffff_ffff, centralOffset != 0xffff_ffff,
              totalEntries != 0xffff else {
            throw ReaderbookError.unsupported("ZIP64")
        }
        let size = Int(centralSize)
        let offset = Int(centralOffset)
        guard size <= maxCentralDirectory, offset <= fileSize, size <= fileSize - offset else {
            throw ReaderbookError.centralDirectory("offset \(offset) size \(size) outside file")
        }

        let directory = [UInt8](try read(handle: handle,
                                         offset: offset, length: size))
        var entries: [String: ReaderbookEntry] = [:]
        var names: [String] = []
        var position = 0
        while position + 46 <= directory.count {
            guard le32(directory, position) == centralMagic else {
                throw ReaderbookError.centralDirectory("bad signature at \(position)")
            }
            let flags = le16(directory, position + 8)
            let method = le16(directory, position + 10)
            let compressed = le32(directory, position + 20)
            let uncompressed = le32(directory, position + 24)
            let nameLength = Int(le16(directory, position + 28))
            let extraLength = Int(le16(directory, position + 30))
            let commentLength = Int(le16(directory, position + 32))
            let localOffset = le32(directory, position + 42)
            let end = position + 46 + nameLength + extraLength + commentLength
            guard end <= directory.count else {
                throw ReaderbookError.centralDirectory("truncated entry at \(position)")
            }
            guard compressed != 0xffff_ffff, uncompressed != 0xffff_ffff,
                  localOffset != 0xffff_ffff else {
                throw ReaderbookError.unsupported("ZIP64")
            }
            if (flags & 0x0001) != 0 {
                throw ReaderbookError.unsupported("encrypted entry")
            }
            let nameData = Data(directory[(position + 46)..<(position + 46 + nameLength)])
            guard let name = String(data: nameData, encoding: .utf8), !name.isEmpty else {
                throw ReaderbookError.centralDirectory("non-UTF-8 entry name")
            }
            let entry = ReaderbookEntry(
                name: name,
                method: method,
                compressedSize: Int(compressed),
                uncompressedSize: Int(uncompressed),
                localHeaderOffset: Int(localOffset)
            )
            if entries[name] == nil { names.append(name) }
            entries[name] = entry
            position = end
        }
        guard position == directory.count else {
            throw ReaderbookError.centralDirectory("trailing bytes at \(position)")
        }
        return (entries, names)
    }

    private func readExactly(offset: Int, length: Int) throws -> Data {
        if length == 0 { return Data() }
        return try Self.read(handle: handle, offset: offset, length: length)
    }

    private static func read(handle: FileHandle, offset: Int, length: Int) throws -> Data {
        guard offset >= 0, length >= 0 else {
            throw ReaderbookError.corrupt("negative read range")
        }
        do {
            try handle.seek(toOffset: UInt64(offset))
        } catch {
            throw ReaderbookError.corrupt("seek failed: \(error.localizedDescription)")
        }
        guard let data = try? handle.read(upToCount: length), data.count == length else {
            throw ReaderbookError.corrupt("short read at \(offset) wanted \(length)")
        }
        return data
    }

    private func inflate(_ data: Data, expected: Int) throws -> Data {
        guard expected > 0 else {
            if data.isEmpty { return Data() }
            throw ReaderbookError.decompression("empty output")
        }
        var output = Data(count: expected)
        let written = output.withUnsafeMutableBytes { destination -> Int in
            data.withUnsafeBytes { source -> Int in
                guard let dst = destination.bindMemory(to: UInt8.self).baseAddress,
                      let src = source.bindMemory(to: UInt8.self).baseAddress else { return 0 }
                return compression_decode_buffer(
                    dst, expected, src, data.count, nil, COMPRESSION_ZLIB
                )
            }
        }
        guard written == expected else {
            throw ReaderbookError.decompression("wrote \(written), expected \(expected)")
        }
        return output
    }

    private func decodeJSON<T: Decodable>(_ name: String) throws -> T {
        let data = try data(for: name)
        do {
            return try JSONDecoder().decode(T.self, from: data)
        } catch {
            throw ReaderbookError.decoding("\(name): \(error.localizedDescription)")
        }
    }

    private static func le16(_ bytes: [UInt8], _ offset: Int) -> UInt16 {
        UInt16(bytes[offset]) | (UInt16(bytes[offset + 1]) << 8)
    }

    private static func le32(_ bytes: [UInt8], _ offset: Int) -> UInt32 {
        UInt32(le16(bytes, offset)) | (UInt32(le16(bytes, offset + 2)) << 16)
    }
}
