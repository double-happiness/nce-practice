import Foundation

// 存储层公共部分：错误码、日志钩子、文件工具。
// 只依赖 Foundation（不引用 T0 的桥类型），OverlayStore / SnapshotManager / PackWriter 都建立在它上面。

/// 错误码与 §8.4 一致，StorageBridge 原样转成桥错误
enum StorageErrorCode {
  static let badArgs = "E_BAD_ARGS"
  static let path = "E_PATH"
  static let io = "E_IO"
  static let noSpace = "E_NO_SPACE"
  static let notFound = "E_NOT_FOUND"
  /// 快照刚恢复、页面重新加载之前拒绝写入（与 BridgeErrorCode.restored 相同）
  static let restored = "E_RESTORED"
}

struct StorageError: Error, CustomStringConvertible, Equatable {
  let code: String
  let message: String

  var description: String { "\(code): \(message)" }

  static func badArgs(_ message: String) -> StorageError {
    StorageError(code: StorageErrorCode.badArgs, message: message)
  }

  static func path(_ message: String) -> StorageError {
    StorageError(code: StorageErrorCode.path, message: message)
  }

  static func io(_ message: String) -> StorageError {
    StorageError(code: StorageErrorCode.io, message: message)
  }

  static func noSpace(_ message: String) -> StorageError {
    StorageError(code: StorageErrorCode.noSpace, message: message)
  }

  static func notFound(_ message: String) -> StorageError {
    StorageError(code: StorageErrorCode.notFound, message: message)
  }

  /// errno → E_NO_SPACE（磁盘满、超配额）或 E_IO
  static func posix(_ code: Int32, _ what: String) -> StorageError {
    let reason = String(cString: strerror(code))
    if code == ENOSPC || code == EDQUOT {
      return .noSpace("\(what)：存储空间不足（\(reason)）")
    }
    return .io("\(what)：\(reason)（errno \(code)）")
  }

  /// Foundation 抛出的错误 → E_NO_SPACE 或 E_IO；已经是 StorageError 的原样返回
  static func wrap(_ error: Error, _ what: String) -> StorageError {
    if let storageError = error as? StorageError { return storageError }
    let nsError = error as NSError
    if isOutOfSpace(nsError) {
      return .noSpace("\(what)：存储空间不足（\(nsError.localizedDescription)）")
    }
    return .io("\(what)：\(nsError.localizedDescription)")
  }

  private static func isOutOfSpace(_ error: NSError) -> Bool {
    if error.domain == NSCocoaErrorDomain && error.code == NSFileWriteOutOfSpaceError {
      return true
    }
    if error.domain == NSPOSIXErrorDomain
      && (error.code == Int(ENOSPC) || error.code == Int(EDQUOT))
    {
      return true
    }
    if let underlying = error.userInfo[NSUnderlyingErrorKey] as? NSError {
      return isOutOfSpace(underlying)
    }
    return false
  }
}

enum StorageLogLevel {
  case info, warn, error
}

/// 存储层的日志出口：核心代码不直接依赖 AppLog，由 StorageShared.swift 接到 App 日志
typealias StorageLogger = (StorageLogLevel, String) -> Void

/// 文件工具。全部按 lstat 语义处理：不跟随符号链接
enum StorageFiles {
  enum ItemType {
    case missing, file, directory, symlink, other
  }

  static func itemType(_ url: URL) throws -> ItemType {
    var info = stat()
    if lstat(url.path, &info) != 0 {
      let code = errno
      if code == ENOENT || code == ENOTDIR { return .missing }
      throw StorageError.posix(code, "读取文件信息 \(url.lastPathComponent)")
    }
    switch info.st_mode & S_IFMT {
    case S_IFREG: return .file
    case S_IFDIR: return .directory
    case S_IFLNK: return .symlink
    default: return .other
    }
  }

  static func exists(_ url: URL) throws -> Bool {
    try itemType(url) != .missing
  }

  static func createDirectory(_ url: URL) throws {
    do {
      try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    } catch {
      throw StorageError.wrap(error, "创建目录 \(url.lastPathComponent)")
    }
  }

  static func remove(_ url: URL) throws {
    do {
      try FileManager.default.removeItem(at: url)
    } catch {
      throw StorageError.wrap(error, "删除 \(url.lastPathComponent)")
    }
  }

  /// POSIX rename：同一卷内原子；目标是文件时替换它，目标是空目录时替换它
  static func rename(_ from: URL, to: URL) throws {
    if Darwin.rename(from.path, to.path) != 0 {
      throw StorageError.posix(errno, "改名 \(from.lastPathComponent) → \(to.lastPathComponent)")
    }
  }

  /// 一步交换两个路径（renamex_np RENAME_SWAP）：任何时刻被杀，两个名字下都各有一份完整的内容。
  /// 失败时两边都不变；文件系统不支持时先用 `supportsSwap` 判断
  static func swap(_ first: URL, _ second: URL) throws {
    if renamex_np(first.path, second.path, UInt32(RENAME_SWAP)) != 0 {
      throw StorageError.posix(
        errno, "交换 \(first.lastPathComponent) 和 \(second.lastPathComponent)")
    }
  }

  /// 所在的卷是否支持交换改名（APFS 支持）；查不到时按不支持处理
  static func supportsSwap(_ url: URL) -> Bool {
    let values = try? url.resourceValues(forKeys: [.volumeSupportsSwapRenamingKey])
    return values?.volumeSupportsSwapRenaming ?? false
  }

  /// 目录项最近一次被改名、改属性的时间（st_ctime）。内容的修改时间在复制快照时会原样保留，不能用来判断先后
  static func changeTime(_ url: URL) throws -> TimeInterval {
    var info = stat()
    if lstat(url.path, &info) != 0 {
      throw StorageError.posix(errno, "读取文件信息 \(url.lastPathComponent)")
    }
    return TimeInterval(info.st_ctimespec.tv_sec) + TimeInterval(info.st_ctimespec.tv_nsec) / 1e9
  }

  /// `tree` 里的每个普通文件在 `other` 的同一相对路径下都有一份逐字节相同的；`skip` 同 copyTree。
  /// 读不出来按「不相同」处理
  static func everyFile(of tree: URL, existsIn other: URL, skip: (String, Bool) -> Bool) throws
    -> Bool
  {
    for name in try childNames(tree) {
      let child = tree.appendingPathComponent(name)
      let counterpart = other.appendingPathComponent(name)
      switch try itemType(child) {
      case .directory:
        if skip(name, true) { continue }
        if try !everyFile(of: child, existsIn: counterpart, skip: skip) { return false }
      case .file:
        if skip(name, false) { continue }
        guard try itemType(counterpart) == .file,
          FileManager.default.contentsEqual(atPath: child.path, andPath: counterpart.path)
        else { return false }
      case .symlink, .other, .missing:
        continue
      }
    }
    return true
  }

  /// 目录下的子项名（含隐藏文件），按名字排序；目录不存在时返回空数组
  static func childNames(_ directory: URL) throws -> [String] {
    guard try itemType(directory) == .directory else { return [] }
    do {
      return try FileManager.default.contentsOfDirectory(atPath: directory.path).sorted()
    } catch {
      throw StorageError.wrap(error, "列目录 \(directory.lastPathComponent)")
    }
  }

  /// 递归复制目录：只复制普通文件和目录，跳过符号链接等其他类型；`skip(name, isDirectory)` 为 true 的子项不复制。
  /// 普通文件用 FileManager.copyItem（APFS 上是写时复制的 clone，快且基本不占额外空间）。
  static func copyTree(from source: URL, to destination: URL, skip: (String, Bool) -> Bool) throws {
    try createDirectory(destination)
    for name in try childNames(source) {
      let child = source.appendingPathComponent(name)
      let target = destination.appendingPathComponent(name)
      switch try itemType(child) {
      case .directory:
        if skip(name, true) { continue }
        try copyTree(from: child, to: target, skip: skip)
      case .file:
        if skip(name, false) { continue }
        do {
          try FileManager.default.copyItem(at: child, to: target)
        } catch {
          throw StorageError.wrap(error, "复制 \(name)")
        }
      case .symlink, .other, .missing:
        continue
      }
    }
  }

  /// 目录树里普通文件的总字节数（不跟随符号链接）；不存在时为 0
  static func treeSize(_ url: URL) throws -> Int64 {
    switch try itemType(url) {
    case .file:
      return try fileSize(url)
    case .directory:
      var total: Int64 = 0
      for name in try childNames(url) {
        total += try treeSize(url.appendingPathComponent(name))
      }
      return total
    case .missing, .symlink, .other:
      return 0
    }
  }

  static func fileSize(_ url: URL) throws -> Int64 {
    var info = stat()
    if lstat(url.path, &info) != 0 {
      throw StorageError.posix(errno, "读取文件大小 \(url.lastPathComponent)")
    }
    return Int64(info.st_size)
  }

  static func readFile(_ url: URL) throws -> Data {
    do {
      return try Data(contentsOf: url)
    } catch {
      throw StorageError.wrap(error, "读取 \(url.lastPathComponent)")
    }
  }

  /// 原子写：在同目录建临时文件 → 写完 fsync → rename 替换正式文件（§5.3-2）。
  /// 临时文件名含 `.tmp.`，即使中途崩溃留下也不会被装进 overlay pack，下次装载时清理。
  static func writeAtomically(_ data: Data, to url: URL, tempMarker: String) throws {
    let directory = url.deletingLastPathComponent()
    try createDirectory(directory)
    let temp = directory.appendingPathComponent(
      url.lastPathComponent + tempMarker + UUID().uuidString)
    let descriptor = open(temp.path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0o644)
    guard descriptor >= 0 else {
      throw StorageError.posix(errno, "创建临时文件 \(temp.lastPathComponent)")
    }
    var isOpen = true
    do {
      try data.withUnsafeBytes { (buffer: UnsafeRawBufferPointer) in
        guard let base = buffer.baseAddress else { return }
        var offset = 0
        while offset < buffer.count {
          let written = Darwin.write(descriptor, base + offset, buffer.count - offset)
          if written < 0 {
            if errno == EINTR { continue }
            throw StorageError.posix(errno, "写入 \(url.lastPathComponent)")
          }
          offset += written
        }
      }
      if fsync(descriptor) != 0 {
        throw StorageError.posix(errno, "同步 \(url.lastPathComponent)")
      }
      isOpen = false
      if close(descriptor) != 0 {
        throw StorageError.posix(errno, "关闭 \(url.lastPathComponent)")
      }
      try rename(temp, to: url)
    } catch {
      if isOpen { close(descriptor) }
      // 主错误照常抛出；临时文件删不掉也不影响正式文件，下次装载 overlay 时会再清理
      unlink(temp.path)
      throw error
    }
  }
}
