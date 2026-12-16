'use strict';
// vfs.js —— 分层内存文件系统：base（content.pack，只读）+ overlay（原生持久化的用户数据）（设计 §5.2、§5.3、§8.3）
//
// 要点：
// - 虚拟根默认 /nce；对外接口都收绝对路径（相对路径按虚拟根解析），规范化后越出虚拟根一律抛 E_PATH。
// - 读：overlay 优先，其次 base。写：只写 overlay（内存），只有 <root>/<persistPrefix>（默认 /nce/data/）下可写。
// - 落盘：写入同步改内存，同时记一条待落盘操作；takeBatch() 取出合并后的批次交给原生 fs.commit，
//   失败用 restoreBatch() 放回。注入 commit 后也可以直接 await flush()（「等待全部落盘」）。
// - *.tmp.* 只在内存里：store.writeJSONAtomic 的 tmp→rename 合并成一次正式文件的 write。
// - mkdir 只记在内存里；目录 rename（档案移入 .trash）记一条 rename。
// - 启动安全阀（§5.3-7）：mountOverlay 成功之前、或 failOverlay 之后，任何写操作都抛错，
//   防止「读不到用户数据 → 当成首次启动 → 写出默认 profiles.json 覆盖真实数据」。
//
// 错误对象和 Node 一致：带 code / errno / syscall / path，message 形如 "ENOENT: no such file or directory, open '<p>'"；
// 例外同 Node：readFile 读到目录时是 "EISDIR: illegal operation on a directory, read"，不带 path。
// App 专有错误码：E_PATH（路径越界或含非法字符）、E_OVERLAY_NOT_READY、E_OVERLAY_FAILED、E_OVERLAY_BAD、
// E_STATE（调用顺序不对）、E_APP_UNSUPPORTED（lib 没用到、VFS 也没实现的语义）、E_NO_COMMIT。
//
// UMD：浏览器里挂到 window.__NCE_APP_LIB__.vfs，Node 里 module.exports。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else (root.__NCE_APP_LIB__ = root.__NCE_APP_LIB__ || {}).vfs = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  // ---------- 错误 ----------
  // errno 取 Darwin 的值（App 跑在 iOS 上；lib 只看 code）
  const ERRNO = { ENOENT: -2, EEXIST: -17, ENOTDIR: -20, EISDIR: -21, EINVAL: -22, EROFS: -30, ENOTEMPTY: -66 };
  const DESCRIPTION = {
    ENOENT: 'no such file or directory',
    EEXIST: 'file already exists',
    ENOTDIR: 'not a directory',
    EISDIR: 'illegal operation on a directory',
    EINVAL: 'invalid argument',
    EROFS: 'read-only file system',
    ENOTEMPTY: 'directory not empty',
  };

  // path 传 undefined 时 message 和属性里都不带路径：Node 对目录调 readFileSync 时 open 已成功、
  // 在 read 阶段报 EISDIR，报错就是 "EISDIR: illegal operation on a directory, read"，没有 path
  function fsError(code, syscall, path, dest) {
    let message = `${code}: ${DESCRIPTION[code]}, ${syscall}`;
    if (path !== undefined) message += ` '${path}'`;
    if (dest !== undefined) message += ` -> '${dest}'`;
    const error = new Error(message);
    error.errno = ERRNO[code];
    error.code = code;
    error.syscall = syscall;
    if (path !== undefined) error.path = path;
    if (dest !== undefined) error.dest = dest;
    return error;
  }

  function appError(code, message, extra) {
    const error = new Error(message);
    error.code = code;
    if (extra) Object.assign(error, extra);
    return error;
  }

  function invalidArgType(name, value) {
    const error = new TypeError(`The "${name}" argument must be of type string. Received ${value === null ? 'null' : typeof value}`);
    error.code = 'ERR_INVALID_ARG_TYPE';
    return error;
  }

  // ---------- 小工具 ----------
  const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
  const MAX_PERSIST_PATH = 256; // 与原生侧路径校验一致（§8.4）

  function parentOf(rel) {
    const i = rel.lastIndexOf('/');
    return i < 0 ? '' : rel.slice(0, i);
  }

  function isUnder(rel, dir) {
    return rel === dir || rel.startsWith(dir + '/');
  }

  // 任一路径段含 ".tmp." 即视为临时文件：只存在内存里，不落盘（原生装载 overlay 时也排除 *.tmp.*）
  function isTmpPath(rel) {
    return rel.split('/').some((segment) => segment.includes('.tmp.'));
  }

  // 字符串的 UTF-8 字节数（stats 用，不分配新内存）
  function utf8Length(text) {
    let bytes = 0;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (c < 0x80) bytes += 1;
      else if (c < 0x800) bytes += 2;
      else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          i++;
        } else bytes += 3;
      } else bytes += 3;
    }
    return bytes;
  }

  // Map / 普通对象 / [k, v] 可迭代对象 → [[k, v], ...]
  function toEntries(files, what) {
    if (files instanceof Map) return Array.from(files.entries());
    if (files && typeof files[Symbol.iterator] === 'function') return Array.from(files);
    if (files && typeof files === 'object') return Object.entries(files);
    throw new TypeError(`${what} 需要 Map<relPath, text>`);
  }

  // 校验「仓库相对路径」已经是规范形式：不以 / 开头、没有空段、没有 . 和 ..、没有反斜杠和控制字符
  function assertCanonicalRel(rel, what) {
    const ok =
      typeof rel === 'string' &&
      rel !== '' &&
      !rel.startsWith('/') &&
      !rel.includes('\\') &&
      !CONTROL_CHARS.test(rel) &&
      rel.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
    if (!ok) throw appError('E_PATH', `${what}：路径不规范 ${JSON.stringify(rel)}`, { path: rel });
  }

  // 把 ops 里被后面同路径 write 覆盖的 write 去掉；rename 保持原顺序，并且作为屏障：
  // rename 涉及的路径（from/to 及其子路径）在 rename 之前的 write 一律保留。
  function compactOps(ops) {
    const out = [];
    const writtenLater = new Set();
    for (let i = ops.length - 1; i >= 0; i--) {
      const op = ops[i];
      if (op.op === 'write') {
        if (writtenLater.has(op.path)) continue;
        writtenLater.add(op.path);
        out.push(op);
      } else {
        for (const p of Array.from(writtenLater)) {
          if (isUnder(p, op.from) || isUnder(p, op.to)) writtenLater.delete(p);
        }
        out.push(op);
      }
    }
    return out.reverse();
  }

  function assertOpShape(op) {
    const ok =
      op &&
      ((op.op === 'write' && typeof op.path === 'string' && typeof op.text === 'string') ||
        (op.op === 'rename' && typeof op.from === 'string' && typeof op.to === 'string'));
    if (!ok) throw new TypeError(`restoreBatch：无法识别的落盘操作 ${JSON.stringify(op && { op: op.op })}`);
  }

  /**
   * @param {{root?: string, persistPrefix?: string, commit?: (batch: object) => Promise<any>}} [options]
   *   root 默认 '/nce'；persistPrefix 默认 'data/'（相对虚拟根，以 / 结尾）；
   *   commit 可选：flush() 用它把批次交给原生（通常是 batch => bridge.call('fs.commit', batch)）。
   */
  function createVfs(options) {
    const opts = options || {};
    const root = opts.root === undefined ? '/nce' : opts.root;
    if (typeof root !== 'string' || !/^\/[^/]/.test(root) || root.endsWith('/') || root.includes('//') || /\/\.\.?(\/|$)/.test(root)) {
      throw new TypeError(`createVfs：root 必须是规范的绝对路径且不是 /，收到 ${JSON.stringify(root)}`);
    }
    const persistPrefix = opts.persistPrefix === undefined ? 'data/' : opts.persistPrefix;
    if (typeof persistPrefix !== 'string' || !persistPrefix.endsWith('/')) {
      throw new TypeError(`createVfs：persistPrefix 必须以 / 结尾，收到 ${JSON.stringify(persistPrefix)}`);
    }
    assertCanonicalRel(persistPrefix.slice(0, -1), 'createVfs persistPrefix');
    const commitFn = opts.commit === undefined ? null : opts.commit;
    if (commitFn !== null && typeof commitFn !== 'function') throw new TypeError('createVfs：commit 必须是函数');

    // base：包内只读层。dirs 含全部祖先目录（'' 是虚拟根），children 是目录 → 直接子项名
    // bytes 在第一次 stats() 时才算（约 11 MB 的逐字符统计，不放在启动路径上）
    const base = { mounted: false, files: new Map(), dirs: new Set(['']), children: new Map(), bytes: null };
    // overlay：用户数据层。dirs 含 mkdir 建的目录和 overlay 文件的全部祖先
    const overlay = { state: 'unmounted', fresh: null, error: null, files: new Map(), dirs: new Set() };
    let pending = [];
    let batchSeq = 0;
    let flushing = null;
    let inflightOps = 0;

    // ---------- 路径 ----------
    // 规范化成相对虚拟根的路径（虚拟根本身是 ''）；越界抛 E_PATH
    function toRel(p, syscall) {
      if (typeof p !== 'string') throw invalidArgType('path', p);
      if (p.includes('\u0000')) {
        const error = new TypeError(`The argument 'path' must be a string without null bytes. Received ${JSON.stringify(p)}`);
        error.code = 'ERR_INVALID_ARG_VALUE';
        throw error;
      }
      const absolute = p.startsWith('/') ? p : `${root}/${p}`;
      const segments = [];
      for (const segment of absolute.split('/')) {
        if (segment === '' || segment === '.') continue;
        if (segment === '..') segments.pop();
        else segments.push(segment);
      }
      const normalized = '/' + segments.join('/');
      if (normalized === root) return '';
      if (!normalized.startsWith(root + '/')) {
        throw appError('E_PATH', `路径越出虚拟根 ${root}：${p}`, { path: p, syscall });
      }
      return normalized.slice(root.length + 1);
    }

    function isPersisted(rel) {
      return rel.startsWith(persistPrefix) && !isTmpPath(rel);
    }
    function isFile(rel) {
      return overlay.files.has(rel) || base.files.has(rel);
    }
    function isDir(rel) {
      return rel === '' || overlay.dirs.has(rel) || base.dirs.has(rel);
    }
    function ancestorIsFile(rel) {
      for (let dir = parentOf(rel); dir !== ''; dir = parentOf(dir)) {
        if (isFile(dir)) return true;
      }
      return false;
    }
    // 父目录不存在时该抛哪个错（祖先是文件 → ENOTDIR，否则 ENOENT）
    function missingCode(rel) {
      return ancestorIsFile(rel) ? 'ENOTDIR' : 'ENOENT';
    }
    function addOverlayAncestors(rel) {
      for (let dir = parentOf(rel); ; dir = parentOf(dir)) {
        overlay.dirs.add(dir);
        if (dir === '') break;
      }
    }

    // 写前检查：overlay 已装载、目标在可写前缀下、路径字符合法
    function assertWritable(rel, p, syscall) {
      if (overlay.state === 'failed') {
        throw appError('E_OVERLAY_FAILED', `用户数据装载失败，禁止写入（${syscall} ${p}）：${overlay.error && overlay.error.message}`, { path: p, syscall });
      }
      if (overlay.state !== 'mounted') {
        throw appError('E_OVERLAY_NOT_READY', `用户数据尚未装载，禁止写入（${syscall} ${p}）`, { path: p, syscall });
      }
      if (!rel.startsWith(persistPrefix)) throw fsError('EROFS', syscall, p);
      if (rel.includes('\\') || CONTROL_CHARS.test(rel)) {
        throw appError('E_PATH', `路径含反斜杠或控制字符，原生存储不接受：${JSON.stringify(p)}`, { path: p, syscall });
      }
      if (isPersisted(rel) && rel.length > MAX_PERSIST_PATH) {
        throw appError('E_PATH', `路径超过 ${MAX_PERSIST_PATH} 字符，原生存储不接受：${p}`, { path: p, syscall });
      }
    }

    // 可写前缀的根目录本身（data）也允许 mkdir：包内没有任何 data/ 文件时（测试、空包）才会走到
    function assertCanMkdir(dir, p) {
      if (dir === persistPrefix.slice(0, -1)) {
        if (overlay.state !== 'mounted') assertWritable(persistPrefix, p, 'mkdir');
        return;
      }
      assertWritable(dir, p, 'mkdir');
    }

    function record(op) {
      pending.push(op);
    }

    // ---------- 装载 ----------
    function mountBase(files) {
      if (base.mounted) throw appError('E_STATE', 'mountBase 只能调用一次');
      const entries = toEntries(files, 'mountBase');
      for (const [rel, text] of entries) {
        assertCanonicalRel(rel, 'mountBase');
        if (typeof text !== 'string') throw new TypeError(`mountBase：${rel} 的内容必须是字符串`);
      }
      // 先在局部建好索引，校验通过后再挂上，失败时不留半装载状态
      const nextFiles = new Map(entries);
      const dirs = new Set(['']);
      const children = new Map();
      for (const rel of nextFiles.keys()) {
        let child = rel;
        for (let dir = parentOf(rel); ; dir = parentOf(dir)) {
          dirs.add(dir);
          let names = children.get(dir);
          if (!names) children.set(dir, (names = new Set()));
          names.add(child.slice(child.lastIndexOf('/') + 1));
          if (dir === '') break;
          child = dir;
        }
      }
      for (const rel of nextFiles.keys()) {
        if (dirs.has(rel)) throw appError('E_PATH', `mountBase：${rel} 既是文件又是目录`, { path: rel });
      }
      base.files = nextFiles;
      base.dirs = dirs;
      base.children = children;
      base.mounted = true;
    }

    /**
     * @param files Map<relPath, text>，relPath 相对虚拟根（形如 data/profiles/default/progress.json）
     * @param {{fresh: boolean}} info fresh 必须明确给出：true 表示原生侧 overlay 目录不存在（首次启动）
     */
    function mountOverlay(files, info) {
      if (!base.mounted) throw appError('E_STATE', '请先 mountBase 再 mountOverlay');
      if (overlay.state === 'mounted') throw appError('E_STATE', 'mountOverlay 只能调用一次');
      if (overlay.state === 'failed') throw appError('E_OVERLAY_FAILED', `用户数据已标记为装载失败：${overlay.error && overlay.error.message}`);
      try {
        const fresh = info && info.fresh;
        if (typeof fresh !== 'boolean') {
          throw appError('E_OVERLAY_BAD', 'mountOverlay 需要明确的 fresh（true 或 false），不能缺省');
        }
        const entries = toEntries(files, 'mountOverlay');
        if (fresh && entries.length) {
          throw appError('E_OVERLAY_BAD', `fresh=true 表示首次启动，但 overlay 里有 ${entries.length} 个文件`);
        }
        for (const [rel, text] of entries) {
          assertCanonicalRel(rel, 'mountOverlay');
          if (!rel.startsWith(persistPrefix)) throw appError('E_OVERLAY_BAD', `overlay 路径必须以 ${persistPrefix} 开头：${rel}`);
          if (typeof text !== 'string') throw appError('E_OVERLAY_BAD', `overlay 文件 ${rel} 的内容必须是字符串`);
          if (base.dirs.has(rel)) throw appError('E_OVERLAY_BAD', `overlay 文件 ${rel} 和包内目录同名`);
          for (let dir = parentOf(rel); dir !== ''; dir = parentOf(dir)) {
            if (base.files.has(dir)) throw appError('E_OVERLAY_BAD', `overlay 文件 ${rel} 的上级 ${dir} 在包内是文件`);
          }
        }
        const fileSet = new Set(entries.map(([rel]) => rel));
        for (const rel of fileSet) {
          for (let dir = parentOf(rel); dir !== ''; dir = parentOf(dir)) {
            if (fileSet.has(dir)) throw appError('E_OVERLAY_BAD', `overlay 里 ${dir} 既是文件又是目录`);
          }
        }
        for (const [rel, text] of entries) {
          overlay.files.set(rel, text);
          addOverlayAncestors(rel);
        }
        overlay.fresh = fresh;
        overlay.state = 'mounted';
      } catch (error) {
        // 装载出错同样视为「读失败」：锁死写入
        overlay.files.clear();
        overlay.dirs.clear();
        failOverlay(error);
        throw error;
      }
    }

    // 原生读取 overlay 失败（或 pack 损坏）时由 boot 调用：此后一切写操作抛 E_OVERLAY_FAILED
    function failOverlay(error) {
      overlay.state = 'failed';
      overlay.error = error instanceof Error ? error : new Error(String(error));
    }

    // ---------- 读 ----------
    function readFile(p) {
      const rel = toRel(p, 'open');
      if (overlay.files.has(rel)) return overlay.files.get(rel);
      if (base.files.has(rel)) return base.files.get(rel);
      if (isDir(rel)) throw fsError('EISDIR', 'read');
      throw fsError(missingCode(rel), 'open', p);
    }

    function exists(p) {
      let rel;
      try {
        rel = toRel(p, 'access');
      } catch (_) {
        return false; // 与 Node 的 existsSync 一样：参数非法或越界一律 false，不抛错
      }
      return isFile(rel) || isDir(rel);
    }

    function readdir(p) {
      const rel = toRel(p, 'scandir');
      if (isFile(rel)) throw fsError('ENOTDIR', 'scandir', p);
      if (!isDir(rel)) throw fsError(missingCode(rel), 'scandir', p);
      const names = new Set(base.children.get(rel) || []);
      const prefix = rel === '' ? '' : rel + '/';
      const collect = (key) => {
        if (key.length <= prefix.length || !key.startsWith(prefix)) return;
        const rest = key.slice(prefix.length);
        if (!rest.includes('/')) names.add(rest);
      };
      for (const key of overlay.files.keys()) collect(key);
      for (const key of overlay.dirs) collect(key);
      return Array.from(names).sort();
    }

    // ---------- 写 ----------
    function writeFile(p, text) {
      const rel = toRel(p, 'open');
      if (typeof text !== 'string') throw invalidArgType('data', text);
      assertWritable(rel, p, 'open');
      if (isDir(rel)) throw fsError('EISDIR', 'open', p);
      if (!isDir(parentOf(rel))) throw fsError(missingCode(rel), 'open', p);
      overlay.files.set(rel, text);
      if (isPersisted(rel)) record({ op: 'write', path: rel, text });
    }

    function copyFile(from, to) {
      const fromRel = toRel(from, 'copyfile');
      const toRelPath = toRel(to, 'copyfile');
      let text;
      if (overlay.files.has(fromRel)) text = overlay.files.get(fromRel);
      else if (base.files.has(fromRel)) text = base.files.get(fromRel);
      else if (isDir(fromRel)) throw fsError('EISDIR', 'copyfile', from, to);
      else throw fsError('ENOENT', 'copyfile', from, to);
      assertWritable(toRelPath, to, 'copyfile');
      if (isDir(toRelPath)) throw fsError('EISDIR', 'copyfile', from, to);
      if (!isDir(parentOf(toRelPath))) throw fsError(missingCode(toRelPath), 'copyfile', from, to);
      overlay.files.set(toRelPath, text);
      if (isPersisted(toRelPath)) record({ op: 'write', path: toRelPath, text });
    }

    function mkdir(p, mkdirOptions) {
      const rel = toRel(p, 'mkdir');
      const recursive = !!(mkdirOptions && mkdirOptions.recursive);
      if (!recursive) {
        if (isFile(rel) || isDir(rel)) throw fsError('EEXIST', 'mkdir', p);
        if (!isDir(parentOf(rel))) throw fsError(missingCode(rel), 'mkdir', p);
        assertCanMkdir(rel, p);
        overlay.dirs.add(rel);
        addOverlayAncestors(rel);
        return undefined;
      }
      if (isDir(rel)) return undefined;
      if (isFile(rel)) throw fsError('EEXIST', 'mkdir', p);
      const toCreate = [];
      for (let dir = rel; !isDir(dir); dir = parentOf(dir)) {
        if (isFile(dir)) throw fsError('ENOTDIR', 'mkdir', p);
        toCreate.push(dir);
      }
      for (const dir of toCreate) assertCanMkdir(dir, p);
      for (const dir of toCreate) overlay.dirs.add(dir);
      addOverlayAncestors(rel);
      // 与 Node 一致：recursive 时返回第一个新建的目录
      return `${root}/${toCreate[toCreate.length - 1]}`;
    }

    // 文件或目录改名（语义同 POSIX rename：目标文件会被替换；目标是空目录时替换，非空抛 ENOTEMPTY）
    function rename(from, to) {
      const fromRel = toRel(from, 'rename');
      const toRelPath = toRel(to, 'rename');
      const fail = (code) => fsError(code, 'rename', from, to);
      const fromIsFile = isFile(fromRel);
      const fromIsDir = !fromIsFile && isDir(fromRel);
      if (!fromIsFile && !fromIsDir) throw fail(missingCode(fromRel));
      assertWritable(fromRel, from, 'rename');
      assertWritable(toRelPath, to, 'rename');
      if (fromRel === toRelPath) return;
      if (!isDir(parentOf(toRelPath))) throw fail(missingCode(toRelPath));

      if (fromIsFile) {
        // 包内文件只读；overlay 遮住包内同名文件时也不允许改走（改走后会露出包内版本，和 Node 语义不同）
        if (base.files.has(fromRel)) throw fail('EROFS');
        if (isDir(toRelPath)) throw fail('EISDIR');
        const fromPersisted = isPersisted(fromRel);
        const toPersisted = isPersisted(toRelPath);
        if (fromPersisted && !toPersisted) {
          throw appError('E_APP_UNSUPPORTED', `不支持把已持久化的文件改名成临时文件（落盘协议没有删除操作）：${from} -> ${to}`);
        }
        const text = overlay.files.get(fromRel);
        overlay.files.delete(fromRel);
        overlay.files.set(toRelPath, text);
        // tmp → 正式文件：合并成一次正式文件的 write（§5.2）
        if (!fromPersisted && toPersisted) record({ op: 'write', path: toRelPath, text });
        else if (fromPersisted && toPersisted) record({ op: 'rename', from: fromRel, to: toRelPath });
        return;
      }

      // 目录
      if (base.dirs.has(fromRel)) throw fail('EROFS');
      if (isUnder(toRelPath, fromRel)) throw fail('EINVAL');
      if (isFile(toRelPath)) throw fail('ENOTDIR');
      if (isDir(toRelPath)) {
        if (base.dirs.has(toRelPath) || readdir(to).length) throw fail('ENOTEMPTY');
      }
      const fromPersisted = isPersisted(fromRel);
      if (fromPersisted !== isPersisted(toRelPath)) {
        throw appError('E_APP_UNSUPPORTED', `不支持在临时目录和持久目录之间改名：${from} -> ${to}`);
      }
      const prefix = fromRel + '/';
      const movedFiles = [];
      for (const [key, text] of overlay.files) {
        if (key.startsWith(prefix)) movedFiles.push([key, text]);
      }
      const movedDirs = Array.from(overlay.dirs).filter((dir) => isUnder(dir, fromRel));
      // 目录里有已持久化的文件，原生侧才有这个目录（mkdir 不落盘），这时才记 rename
      const hasPersistedContent = movedFiles.some(([key]) => isPersisted(key));
      overlay.dirs.delete(toRelPath);
      for (const [key] of movedFiles) overlay.files.delete(key);
      for (const dir of movedDirs) overlay.dirs.delete(dir);
      for (const [key, text] of movedFiles) overlay.files.set(toRelPath + key.slice(fromRel.length), text);
      for (const dir of movedDirs) overlay.dirs.add(toRelPath + dir.slice(fromRel.length));
      addOverlayAncestors(toRelPath);
      if (fromPersisted && hasPersistedContent) record({ op: 'rename', from: fromRel, to: toRelPath });
    }

    // ---------- 落盘批次 ----------
    function takeBatch() {
      if (!pending.length) return null;
      const ops = compactOps(pending);
      pending = [];
      batchSeq += 1;
      return { batchId: `b${Date.now().toString(36)}-${batchSeq}`, ops };
    }

    // 失败的批次放回队首（排在之后产生的操作前面），再合并一次：同一文件以更新的内容为准
    function restoreBatch(batch) {
      if (!batch || !Array.isArray(batch.ops)) throw new TypeError('restoreBatch 需要 takeBatch() 返回的批次');
      batch.ops.forEach(assertOpShape);
      pending = compactOps(batch.ops.concat(pending));
    }

    // 把当前全部待落盘操作依次交给 commit，直到队列清空（期间新产生的写也会被带上）。
    // 任一批次失败：放回队列并 reject（内存保留新值，下次 flush 重试）。并发调用共用同一轮。
    function flush() {
      if (!commitFn) return Promise.reject(appError('E_NO_COMMIT', 'createVfs 没有注入 commit，不能 flush；请改用 takeBatch/restoreBatch'));
      if (flushing) return flushing;
      if (!pending.length) return Promise.resolve({ batches: 0, ops: 0 });
      flushing = (async () => {
        await null; // 保证 flushing 先赋值，循环结束时的清理才不会被覆盖
        let batches = 0;
        let opCount = 0;
        try {
          for (;;) {
            const batch = takeBatch();
            if (!batch) return { batches, ops: opCount };
            inflightOps = batch.ops.length;
            try {
              await commitFn(batch);
            } catch (error) {
              restoreBatch(batch);
              throw error;
            } finally {
              inflightOps = 0;
            }
            batches += 1;
            opCount += batch.ops.length;
          }
        } finally {
          // 在最后一次 takeBatch 返回 null 的同一时刻清掉，之后的写会开启新一轮
          flushing = null;
        }
      })();
      return flushing;
    }

    function hasPending() {
      return pending.length > 0 || inflightOps > 0;
    }

    // ---------- 观测 ----------
    function stats() {
      if (base.bytes === null) {
        base.bytes = 0;
        for (const text of base.files.values()) base.bytes += utf8Length(text);
      }
      let overlayBytes = 0;
      let overlayFiles = 0;
      let shadowedFiles = 0;
      let shadowedBytes = 0;
      for (const [rel, text] of overlay.files) {
        overlayFiles += 1;
        overlayBytes += utf8Length(text);
        if (base.files.has(rel)) {
          shadowedFiles += 1;
          shadowedBytes += utf8Length(base.files.get(rel));
        }
      }
      return {
        files: base.files.size + overlayFiles - shadowedFiles,
        bytes: base.bytes + overlayBytes - shadowedBytes,
        dirtyCount: compactOps(pending).length,
        inflightOps,
        committing: flushing !== null,
        baseFiles: base.files.size,
        baseBytes: base.bytes,
        overlayFiles,
        overlayBytes,
        overlay: overlay.state,
        fresh: overlay.fresh,
      };
    }

    // overlay 里会落盘的文件（不含 *.tmp.*）：自测和排查用
    function overlayFiles() {
      const out = new Map();
      for (const [rel, text] of overlay.files) if (isPersisted(rel)) out.set(rel, text);
      return out;
    }

    return {
      root,
      persistPrefix,
      mountBase,
      mountOverlay,
      failOverlay,
      readFile,
      writeFile,
      rename,
      copyFile,
      exists,
      mkdir,
      readdir,
      takeBatch,
      restoreBatch,
      flush,
      hasPending,
      stats,
      overlayFiles,
      toRel: (p) => toRel(p, 'resolve'),
    };
  }

  return { createVfs, compactOps };
});
