'use strict';
/*
 * ios-package.js —— iPhone 离线 App 出包与装机
 *   出 IPA：预检 → stage → xcodegen → xcodebuild archive → 导出 IPA → 校验 →（可选）上传
 *   装手机：预检 → stage → xcodegen → xcodebuild build（目标是那台 iPhone）→ 校验 .app → devicectl 安装、启动
 * （依据 docs/design/ios-standalone-app-20261216.md §6.5、§11.3、§11.4；只用 Node 标准库，外部命令只有 Xcode 自带工具和 xcodegen）
 *
 * 用法：
 *   npm run ios:package                     开发签名出包（--method development），IPA 放在 ios/build/ipa/
 *   npm run ios:device                      开发签名构建，装到用数据线连着的 iPhone 上并启动（即 --install，不产出 IPA）
 *   node scripts/ios-package.js --unsigned  不签名出包，只做结构校验（这个 IPA 不能装到手机上）
 *   node scripts/ios-package.js --verify [--ipa <文件>]
 *                                           不构建，只校验已有的 IPA（默认 ios/build/ipa/ 下最新的一个）
 *   npm 传参：npm run ios:device -- --team ABCDE12345 --bundle-id io.github.xxx.nce
 *
 * 选项：
 *   --method <development|ad-hoc|app-store-connect>
 *                         导出方式，默认 development；ad-hoc、app-store-connect 需要付费账号
 *   --team <Team ID>      签名团队，也可以用环境变量 NCE_TEAM_ID；不指定时从钥匙串里 Apple Development 证书的 OU 读出
 *                         （只认 Apple WWDR 签发的证书，自签名证书跳过）；有多个团队时必须指定
 *   --fix-wwdr            签名身份因为缺 Apple WWDR G3 中间证书而无效时，从 Apple 官网下载它，核对 SHA-256 指纹和证书链后
 *                         导入 login 钥匙串，再继续往下做；不加这个选项时只提示，不改钥匙串
 *   --bundle-id <id>      覆盖 Bundle ID（默认取 ios/project.yml 的 NCE_BUNDLE_ID）；免费账号报 ID 冲突时加后缀重试
 *   --unsigned            CODE_SIGNING_ALLOWED=NO 归档，打成未签名 IPA，只用来校验结构
 *   --install             构建后用 devicectl 装到 iPhone 并启动（只支持 development、ad-hoc；ad-hoc 必须先归档导出，再装导出的包）
 *   --device <名称|UDID|identifier>
 *                         连着多台设备时指定一台（配合 --install）
 *   --upload              上传到 TestFlight（隐含 --method app-store-connect；需要付费账号和 App Store Connect API key，
 *                         环境变量 ASC_KEY_ID、ASC_ISSUER_ID、ASC_KEY_PATH）。这条路径尚未验证
 *   --verify              不构建，只校验已有的 IPA；--ipa <文件> 指定校验哪一个
 *   -h, --help            显示本说明
 *
 * 退出码：0 成功；1 预检、构建、校验、安装或上传失败；2 参数错误
 *
 * 产物（都在 ios/build/ 下，不入库）：
 *   archive/NCE-<版本>-<build>[-unsigned].xcarchive
 *   ipa/NCE-<版本>-<build>-<buildId>-<方式>.ipa，以及同名 .json（出包信息，--verify 用它核对）
 *   ExportOptions-<方式>.plist   由脚本按参数生成（不用入库模板：内容取决于 Team、导出方式，值都是运行时才知道的）
 *   export/<方式>/                xcodebuild -exportArchive 的原始输出（DistributionSummary.plist、Packaging.log 等）
 *   verify/                       校验时解压的 IPA；校验通过后删除，没通过时保留供排查
 *   DerivedData-device/           --install 的构建目录，装到手机上的是其中的 Build/Products/Release-iphoneos/NCE.app
 *   last-install.json             上次装机用的 Bundle ID，换了 ID 时提醒（换 ID 等于装成另一个 App，数据不互通）
 *
 * 版本号：CFBundleShortVersionString = package.json 的 version；CFBundleVersion = git 提交数（单调递增）。
 * 两者都通过 build settings（MARKETING_VERSION、CURRENT_PROJECT_VERSION）传给 xcodebuild，不改 project.yml。
 * 同步地址：把本机的局域网 IP 写进 App（NCE_SYNC_HOST），登录同步时预填；没连网时用 <LocalHostName>.local；可用同名环境变量覆盖，设为空则不预填。
 * Bundle ID 通过 NCE_BUNDLE_ID 覆盖：project.yml 里 PRODUCT_BUNDLE_IDENTIFIER = $(NCE_BUNDLE_ID)，测试目标随之变化。
 *
 * 为什么 --install 用 build 而不是 archive：archive 不管 -destination 写的是哪台设备，实际都按「Any iOS Device」签名，
 * -allowProvisioningDeviceRegistration 不起作用；Team 里还没有设备时（免费账号首次装机）就生成不了描述文件。
 * build 动作以那台 iPhone 为目标，会自动把它注册进 Team，也省掉了归档和导出。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { parseArgs } = require('node:util');
const packFormat = require('../ios/runtime/pack-format');
const { lanIPv4s } = require('../lib/lan-address');
const { readJSON, writeJSONAtomic } = require('../lib/store');

const REPO_ROOT = path.join(__dirname, '..');
const IOS_DIR = path.join(REPO_ROOT, 'ios');
const BUILD_DIR = path.join(IOS_DIR, 'build');
const PROJECT = path.join(IOS_DIR, 'NCE.xcodeproj');
const PROJECT_YML = path.join(IOS_DIR, 'project.yml');
const DERIVED_DATA = path.join(BUILD_DIR, 'DerivedData');
const DEVICE_DERIVED_DATA = path.join(BUILD_DIR, 'DerivedData-device');
const STAGE_OUT = path.join(BUILD_DIR, 'app');
const ARCHIVE_DIR = path.join(BUILD_DIR, 'archive');
const IPA_DIR = path.join(BUILD_DIR, 'ipa');
const EXPORT_DIR = path.join(BUILD_DIR, 'export');
const VERIFY_DIR = path.join(BUILD_DIR, 'verify');
const STAGING_DIR = path.join(BUILD_DIR, 'ipa-staging');
const LAST_INSTALL = path.join(BUILD_DIR, 'last-install.json');
const SOURCE_AUDIO_DIR = path.join(REPO_ROOT, 'public', 'audio', 'nce');
const SCHEME = 'NCE';
const PREFIX = '[ios-package]';

// 命令行用大家熟悉的叫法；写进 ExportOptions 的是 Xcode 15.3+ 的新名字（旧名字 development / ad-hoc 已弃用）
const METHODS = {
  development: { exportMethod: 'debugging', label: '开发签名（development）', installable: true },
  'ad-hoc': { exportMethod: 'release-testing', label: 'Ad Hoc（release-testing，需付费账号）', installable: true },
  'app-store-connect': { exportMethod: 'app-store-connect', label: 'App Store Connect / TestFlight（需付费账号）', installable: false },
};
const DEV_IDENTITY_PREFIXES = ['Apple Development', 'iPhone Developer'];
// 给开发者签发证书的 Apple 中间 CA；G3、G6 等各代的 CN 相同，用 OU 区分
const WWDR_NAME = 'Apple Worldwide Developer Relations Certification Authority';
// 签发 Apple Development 证书的那一代；缺了它，证书链接不到 Apple Root CA，签名身份就无效。到期日 2030-02-20
const WWDR_G3 = {
  url: 'https://www.apple.com/certificateauthority/AppleWWDRCAG3.cer',
  sha256: 'DC:F2:18:78:C7:7F:41:98:E4:B4:61:4F:03:D6:96:D8:9C:66:C6:60:08:D4:24:4E:1B:99:16:1A:AC:91:60:1F',
};
const SYSTEM_ROOTS_KEYCHAIN = '/System/Library/Keychains/SystemRootCertificates.keychain';
const LFS_POINTER_PREFIX = 'version https://git-lfs';
// 免费账号的描述文件有效期是 7 天；付费账号约 1 年。按「有效期不超过 8 天」判定为免费账号，留 1 天余量
const FREE_PROFILE_MAX_DAYS = 8;
// 整个 .app（以及 content.pack 的条目）里绝不能出现的用户数据与密钥，口径同 ios-stage.js 的黑名单
const FORBIDDEN_IN_APP = [
  { re: /(^|\/)data\/profiles(\/|$)/, why: '用户学习档案 data/profiles' },
  { re: /(^|\/)data\/backups(\/|$)/, why: '用户备份 data/backups' },
  { re: /(^|\/)\.env(\.[^/]*)?$/, why: '环境变量文件 .env（可能含 API key）' },
];
const IPA_TOP_LEVEL_ALLOWED = new Set(['Payload', 'SwiftSupport', 'Symbols', 'BCSymbolMaps']);

const USAGE = `用法：node scripts/ios-package.js [选项]
  --method <development|ad-hoc|app-store-connect>  导出方式，默认 development
  --team <Team ID>            签名团队（也可用环境变量 NCE_TEAM_ID），默认从开发证书读出
  --fix-wwdr                  缺 Apple WWDR G3 中间证书时下载、核验并导入 login 钥匙串（默认只提示，不改钥匙串）
  --bundle-id <id>            覆盖 Bundle ID（默认 ios/project.yml 的 NCE_BUNDLE_ID）
  --unsigned                  不签名，只出结构校验用的 IPA（不能装到手机）
  --install                   构建后直接装到连着的 iPhone 并启动（首次装机会自动注册这台设备）
  --device <名称|UDID>        多台设备时指定一台（配合 --install）
  --upload                    上传 TestFlight（需付费账号与 ASC_KEY_ID / ASC_ISSUER_ID / ASC_KEY_PATH，未验证）
  --verify [--ipa <文件>]     不构建，只校验已有 IPA（默认最新的一个）
  -h, --help                  显示本说明
常用：npm run ios:package、npm run ios:device、npm run ios:device -- --team ABCDE12345`;

class PackageError extends Error {
  constructor(message, hints = []) {
    super(message);
    this.hints = hints;
  }
}

// ---------- 输出与小工具 ----------
function log(message) {
  console.log(`${PREFIX} ${message}`);
}
function warn(message) {
  console.warn(`${PREFIX} 警告：${message}`);
}
function step(title) {
  console.log(`\n${PREFIX} ==== ${title} ====`);
}
function rel(p) {
  return path.relative(REPO_ROOT, p) || '.';
}
function formatBytes(bytes) {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}
function formatLocalTime(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('zh-CN', { hour12: false });
}
function sha1(bytes) {
  return crypto.createHash('sha1').update(bytes).digest('hex');
}
function tailLines(text, count = 15) {
  return String(text || '').trim().split('\n').slice(-count).join('\n');
}

/** 同步运行命令（不经过 shell）；默认捕获输出，失败时抛 PackageError */
function run(cmd, args, { cwd = REPO_ROOT, env, input, inherit = false, allowFail = false } = {}) {
  const result = spawnSync(cmd, args, {
    cwd,
    env,
    input,
    encoding: 'utf8',
    stdio: inherit ? 'inherit' : ['pipe', 'pipe', 'pipe'],
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.error) {
    if (result.error.code === 'ENOENT') throw new PackageError(`找不到命令 ${cmd}`);
    throw result.error;
  }
  if (result.status !== 0 && !allowFail) {
    const detail = inherit ? '' : `\n${tailLines(result.stderr || result.stdout)}`;
    throw new PackageError(`命令失败（退出码 ${result.status}）：${cmd} ${args.join(' ')}${detail}`);
  }
  return { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
}

/** 异步运行长命令：输出实时转给终端，同时留一份用来数警告、匹配签名错误 */
function runStreaming(cmd, args, { cwd = REPO_ROOT, env } = {}) {
  const MAX_CAPTURE = 32 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    let captured = 0;
    const pipe = (stream, target) =>
      stream.on('data', (chunk) => {
        target.write(chunk);
        if (captured < MAX_CAPTURE) {
          chunks.push(chunk);
          captured += chunk.length;
        }
      });
    pipe(child.stdout, process.stdout);
    pipe(child.stderr, process.stderr);
    child.on('error', (error) => reject(error.code === 'ENOENT' ? new PackageError(`找不到命令 ${cmd}`) : error));
    child.on('close', (status, signal) => resolve({ status, signal, output: Buffer.concat(chunks).toString('utf8') }));
  });
}

// 编译器的警告形如「file.swift:12:9: warning: …」，链接器是「ld: warning: …」
function collectWarnings(output) {
  const lines = String(output || '').split('\n').filter((line) => /\bwarning:\s/i.test(line));
  return [...new Set(lines.map((line) => line.trim()))];
}

// ---------- 参数 ----------
function parseOptions(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      method: { type: 'string' },
      team: { type: 'string' },
      'fix-wwdr': { type: 'boolean' },
      'bundle-id': { type: 'string' },
      unsigned: { type: 'boolean' },
      install: { type: 'boolean' },
      device: { type: 'string' },
      upload: { type: 'boolean' },
      verify: { type: 'boolean' },
      ipa: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    strict: true,
    allowPositionals: false,
  });
  const options = {
    help: !!values.help,
    unsigned: !!values.unsigned,
    install: !!values.install,
    upload: !!values.upload,
    verifyOnly: !!values.verify,
    ipa: values.ipa,
    device: values.device,
    bundleId: values['bundle-id'],
    method: values.method,
    team: values.team,
    fixWwdr: !!values['fix-wwdr'],
  };
  if (options.help) return options;

  if (options.ipa !== undefined && !options.verifyOnly) throw new Error('--ipa 只能和 --verify 一起用');
  if (options.verifyOnly) {
    const extra = ['method', 'team', 'fix-wwdr', 'bundle-id', 'unsigned', 'install', 'device', 'upload'].filter((key) => values[key] !== undefined);
    if (extra.length) throw new Error(`--verify 只校验已有 IPA，不能再带 ${extra.map((key) => `--${key}`).join('、')}`);
    return options;
  }

  if (options.method !== undefined && !METHODS[options.method]) {
    throw new Error(`--method 只能是 ${Object.keys(METHODS).join(' / ')}，收到「${options.method}」`);
  }
  if (options.unsigned) {
    const conflicts = ['method', 'team', 'fix-wwdr', 'install', 'device', 'upload'].filter((key) => values[key] !== undefined);
    if (conflicts.length) throw new Error(`--unsigned 不签名，不能再带 ${conflicts.map((key) => `--${key}`).join('、')}`);
  }
  if (options.upload) {
    if (options.method && options.method !== 'app-store-connect') throw new Error('--upload 只能配 --method app-store-connect');
    options.method = 'app-store-connect';
  }
  options.method = options.method || 'development';
  if (options.install && !options.unsigned && !METHODS[options.method].installable) {
    throw new Error(`--method ${options.method} 的包不能直接装到手机，--install 请配 development 或 ad-hoc`);
  }
  if (options.device !== undefined && !options.install) throw new Error('--device 只能和 --install 一起用');
  if (options.device === '') throw new Error('--device 不能为空');

  if (options.bundleId !== undefined && !isValidBundleId(options.bundleId)) {
    throw new Error(`--bundle-id「${options.bundleId}」不合法：只能用字母、数字、连字符，用点分成至少两段，例如 io.github.yourname.nce`);
  }
  // --team 优先；没给时读环境变量 NCE_TEAM_ID（不签名时忽略环境变量）
  if (!options.unsigned) {
    if (options.team === undefined && process.env.NCE_TEAM_ID) options.team = process.env.NCE_TEAM_ID.trim();
    if (options.team !== undefined && !/^[A-Z0-9]{10}$/.test(options.team)) {
      throw new Error(`Team ID「${options.team}」格式不对：应为 10 位大写字母或数字（Xcode → Settings → Accounts 里选中团队可以看到）`);
    }
  }
  return options;
}

function isValidBundleId(id) {
  return typeof id === 'string' && id.length <= 155 && /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(id);
}

// ---------- 项目配置（只读） ----------
function readProjectConfig() {
  const text = fs.readFileSync(PROJECT_YML, 'utf8');
  const pick = (re, what) => {
    const match = text.match(re);
    if (!match) throw new PackageError(`ios/project.yml 里找不到 ${what}，脚本要用它核对 Info.plist（project.yml 的写法变了？）`);
    return match[1].trim().replace(/^(["'])(.*)\1$/, '$2');
  };
  return {
    bundleId: pick(/^\s*NCE_BUNDLE_ID:\s*([^\s#]+)/m, 'NCE_BUNDLE_ID'),
    displayName: pick(/^\s*NCE_DISPLAY_NAME:\s*([^#\n]+)/m, 'NCE_DISPLAY_NAME'),
    minOS: pick(/deploymentTarget:\s*\n\s*iOS:\s*("?[\d.]+"?)/m, 'options.deploymentTarget.iOS'),
  };
}

function readMarketingVersion() {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  if (typeof pkg.version !== 'string' || !/^\d+(\.\d+){0,2}$/.test(pkg.version)) {
    throw new PackageError(`package.json 的 version「${pkg.version}」不能当 CFBundleShortVersionString（要求 1～3 段数字，如 1.0.0）`);
  }
  return pkg.version;
}

function readBuildNumber() {
  const result = run('git', ['rev-list', '--count', 'HEAD'], { allowFail: true });
  const count = result.stdout.trim();
  if (result.status !== 0 || !/^\d+$/.test(count)) {
    throw new PackageError('读不出 git 提交数，没法生成单调递增的 build 号（CFBundleVersion）', [
      '在 git 仓库里运行；浅克隆的话先执行 git fetch --unshallow',
    ]);
  }
  return count;
}

// ---------- 预检 ----------
function preflightAudio() {
  const { checkLfs } = require('./ios-stage');
  try {
    return checkLfs(REPO_ROOT);
  } catch (error) {
    if (error.code === 'E_STAGE_LFS') {
      throw new PackageError(error.message, ['在仓库根目录执行：git lfs install && git lfs pull（约 550 MB），然后重新运行']);
    }
    throw error;
  }
}

function preflightNode() {
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 20) {
    throw new PackageError(`当前 Node.js 是 ${process.version}，需要 20 或更高`, ['用 nvm 切换：nvm install 20 && nvm use 20']);
  }
  return process.execPath;
}

function preflightXcode() {
  const hints = [
    '安装 Xcode 26，然后执行：sudo xcode-select -s /Applications/Xcode.app/Contents/Developer',
    '第一次使用要打开一次 Xcode，按提示装好 iOS 平台组件',
  ];
  let result;
  try {
    result = run('xcodebuild', ['-version'], { allowFail: true });
  } catch (error) {
    if (error instanceof PackageError) throw new PackageError(error.message, hints);
    throw error;
  }
  if (result.status !== 0) throw new PackageError(`xcodebuild 不可用：${tailLines(result.stderr || result.stdout, 3)}`, hints);
  return result.stdout.split('\n')[0].trim();
}

function preflightXcodegen() {
  try {
    return run('xcodegen', ['--version']).stdout.trim();
  } catch (error) {
    if (error instanceof PackageError) throw new PackageError('找不到 xcodegen（用来由 ios/project.yml 生成工程）', ['brew install xcodegen']);
    throw error;
  }
}

function subjectField(subject, key) {
  for (const line of String(subject).split('\n')) {
    const index = line.indexOf('=');
    if (index > 0 && line.slice(0, index) === key) return line.slice(index + 1);
  }
  return '';
}

/** 钥匙串里名称包含 commonName 的证书（只读公开部分）；不指定 keychain 时查默认搜索列表 */
function readKeychainCerts(commonName, keychain) {
  const pem = run('security', ['find-certificate', '-a', '-c', commonName, '-p', ...(keychain ? [keychain] : [])], { allowFail: true }).stdout;
  const certs = [];
  for (const block of pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) || []) {
    try {
      certs.push(new crypto.X509Certificate(block));
    } catch (error) {
      warn(`有一张证书解析失败，已跳过：${error.message}`);
    }
  }
  return certs;
}

function isIssuedByWwdr(cert) {
  return subjectField(cert.issuer, 'CN') === WWDR_NAME && subjectField(cert.issuer, 'O') === 'Apple Inc.';
}

/**
 * 钥匙串里的开发签名身份，分成有效（usable）、无效（invalid，证书和私钥都在，但 security 不认）、
 * 不是 Apple 签发的（foreign）三组。
 * Team ID 取证书 subject 的 OU（证书名括号里的是个人 ID，不是 Team ID）。
 * 证书名和 OU 谁都能写，自签名的测试证书也可能叫「Apple Development: …」，所以只认 Apple WWDR 签发的。
 */
function inspectDevelopmentIdentities() {
  // 形如「  1) <SHA-1> "Apple Development: …" (CSSMERR_TP_NOT_TRUSTED)」，有效的没有末尾的错误码
  const find = (flags) => {
    const output = run('security', ['find-identity', ...flags, '-p', 'codesigning']).stdout;
    const found = [...output.matchAll(/^\s*\d+\)\s+([0-9A-F]{40})\s+"([^"]+)"(?:\s+\((\w+)\))?/gm)];
    return found.filter((m) => DEV_IDENTITY_PREFIXES.some((prefix) => m[2].startsWith(`${prefix}:`)));
  };
  const validSha1 = new Set(find(['-v']).map((m) => m[1]));
  const identities = new Map();
  for (const [, id, name, reason] of find([])) {
    // 不带 -v 时，有效的身份会在「Valid identities only」一段里再列一次
    if (!identities.has(id)) identities.set(id, { sha1: id, name, reason: reason || '', cert: null, team: '', teamName: '' });
  }
  const report = { usable: [], invalid: [], foreign: [] };
  if (!identities.size) return report;

  const certsBySha1 = new Map();
  for (const cert of DEV_IDENTITY_PREFIXES.flatMap((prefix) => readKeychainCerts(prefix))) certsBySha1.set(cert.fingerprint.replace(/:/g, ''), cert);
  for (const identity of identities.values()) {
    const cert = certsBySha1.get(identity.sha1);
    // 读不到证书内容时照样保留，由 resolveTeam 报「读不出 Team ID」
    if (cert) {
      Object.assign(identity, { cert, team: subjectField(cert.subject, 'OU'), teamName: subjectField(cert.subject, 'O') });
      if (!isIssuedByWwdr(cert)) {
        report.foreign.push(identity);
        continue;
      }
    }
    (validSha1.has(identity.sha1) ? report.usable : report.invalid).push(identity);
  }
  return report;
}

function hasWwdrG3() {
  return readKeychainCerts(WWDR_NAME).some((cert) => cert.fingerprint256 === WWDR_G3.sha256);
}

/** 签名身份为什么无效：expired 证书过期；missing-g3 缺 WWDR G3 中间证书；other 其它（看 security 的错误码） */
function diagnoseIdentity(identity) {
  if (identity.cert && Date.parse(identity.cert.validTo) < Date.now()) return 'expired';
  if (identity.cert && subjectField(identity.cert.issuer, 'OU') === 'G3' && !hasWwdrG3()) return 'missing-g3';
  return 'other';
}

function invalidIdentityError(identities, ctx) {
  const causes = new Set();
  const lines = identities.map((identity) => {
    const cause = diagnoseIdentity(identity);
    causes.add(cause);
    const why = {
      expired: () => `证书已于 ${formatLocalTime(identity.cert.validTo)} 过期`,
      'missing-g3': () => '钥匙串里缺少签发它的 Apple WWDR G3 中间证书，证书链接不到 Apple Root CA',
      other: () => `security 报 ${identity.reason || '无效，没有给出原因'}`,
    }[cause]();
    return `「${identity.name}」（Team ${identity.team || '未知'}）：${why}`;
  });
  const hints = [];
  if (causes.has('missing-g3')) {
    hints.push(
      '一键修复：在原来的命令后面加上 --fix-wwdr，会从 Apple 官网下载 G3，核对 SHA-256 指纹和证书链后导入 login 钥匙串，再继续往下做：',
      `  npm run ${ctx.install ? 'ios:device' : 'ios:package'} -- --fix-wwdr`,
      `想自己动手：下载 ${WWDR_G3.url}，用 shasum -a 256 核对指纹是 ${WWDR_G3.sha256.replace(/:/g, '').toLowerCase()}，再双击导入「登录」钥匙串`,
    );
  }
  if (causes.has('expired')) hints.push('重新生成证书：Xcode → Settings → Accounts 选中账号 → Manage Certificates… → 左下角 + → Apple Development');
  if (causes.has('other')) {
    hints.push(
      '打开「钥匙串访问」，把这张证书和 Apple Worldwide Developer Relations 证书的「信任」都改回「使用系统默认」',
      '确认签发它的中间证书在钥匙串里（证书「签发者」的 OU 写着是哪一代，可在 https://www.apple.com/certificateauthority/ 下载）',
      '还不行（比如证书已被吊销）就在 Xcode → Settings → Accounts → Manage Certificates… 里重新生成 Apple Development 证书',
    );
  }
  hints.push('修好后确认：security find-identity -v -p codesigning 能列出这张证书');
  return new PackageError(`钥匙串里有 Apple Development 证书，但签名身份无效：\n   · ${lines.join('\n   · ')}`, hints);
}

/** 下载的证书必须和内置指纹一致，并且确实由系统内置的 Apple Root CA 签发；任何一项不符都不导入 */
function assertGenuineG3(bytes) {
  const g3 = new crypto.X509Certificate(bytes);
  if (g3.fingerprint256 !== WWDR_G3.sha256) {
    throw new PackageError(`下载到的证书 SHA-256 指纹不对，没有导入：\n   实际 ${g3.fingerprint256}\n   应为 ${WWDR_G3.sha256}`, ['可能被网络代理替换了内容：换个网络，或用浏览器从 https://www.apple.com/certificateauthority/ 下载后核对指纹']);
  }
  const root = readKeychainCerts('Apple Root CA', SYSTEM_ROOTS_KEYCHAIN).find((cert) => subjectField(cert.subject, 'CN') === 'Apple Root CA');
  if (!root) throw new PackageError(`系统根证书库里找不到 Apple Root CA，没法核验证书链，没有导入（${SYSTEM_ROOTS_KEYCHAIN}）`);
  if (!g3.checkIssued(root) || !g3.verify(root.publicKey)) throw new PackageError('下载到的证书不是 Apple Root CA 签发的，没有导入');
  if (Date.parse(g3.validTo) < Date.now()) throw new PackageError(`WWDR G3 中间证书已于 ${formatLocalTime(g3.validTo)} 过期，没有导入`, ['在 https://www.apple.com/certificateauthority/ 查看新一代中间证书']);
  return g3;
}

/** --fix-wwdr：唯一会改钥匙串的地方，只往 login 钥匙串加一张公开的中间证书 */
function importWwdrG3() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nce-wwdr-'));
  const file = path.join(tmp, 'AppleWWDRCAG3.cer');
  try {
    log(`--fix-wwdr：下载 ${WWDR_G3.url}`);
    const download = run('curl', ['-fsSL', '--proto', '=https', '--proto-redir', '=https', '--max-time', '60', '-o', file, WWDR_G3.url], { allowFail: true });
    if (download.status !== 0) {
      throw new PackageError(`下载 WWDR G3 中间证书失败（curl 退出码 ${download.status}）：${tailLines(download.stderr, 3)}`, ['检查网络后重试，或用浏览器下载后双击导入「登录」钥匙串']);
    }
    const g3 = assertGenuineG3(fs.readFileSync(file));
    log(`--fix-wwdr：SHA-256 指纹一致，由 Apple Root CA 签发，有效期到 ${formatLocalTime(g3.validTo)}`);
    const keychain = run('security', ['login-keychain']).stdout.trim().replace(/^"|"$/g, '');
    run('security', ['add-certificates', '-k', keychain, file]);
    log(`--fix-wwdr：已导入 ${keychain}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** 选定签名团队；签名身份无效时给出原因，带 --fix-wwdr 且确实缺 G3 时先导入再重新检查 */
function resolveTeam(ctx, { team: requestedTeam, fixWwdr }) {
  const loginHints = [
    '打开 Xcode → Settings（设置）→ Accounts，点左下角 + 登录 Apple ID（免费账号即可，会显示为「Personal Team」）',
    '选中这个账号 → Manage Certificates… → 左下角 + → Apple Development，生成开发证书',
    '确认：security find-identity -v -p codesigning 能列出 "Apple Development: …"，然后重新运行本命令',
    '只想先检查包的结构，可以运行：node scripts/ios-package.js --unsigned',
  ];
  const ofTeam = (list) => (requestedTeam ? list.filter((i) => i.team === requestedTeam) : list);
  let report = inspectDevelopmentIdentities();
  const canFix = !ofTeam(report.usable).length && ofTeam(report.invalid).some((i) => diagnoseIdentity(i) === 'missing-g3');
  if (fixWwdr && canFix) {
    importWwdrG3();
    report = inspectDevelopmentIdentities();
  } else if (fixWwdr) {
    log(`--fix-wwdr：${ofTeam(report.usable).length ? '签名身份有效，不需要导入' : '签名身份的问题不是缺 WWDR G3 中间证书'}，没有改动钥匙串`);
  }
  for (const { name, team, cert } of report.foreign) {
    const issuer = cert.issuer === cert.subject ? '自签名' : `签发者是「${subjectField(cert.issuer, 'CN') || '未知'}」`;
    warn(`跳过证书「${name}」（OU=${team || '空'}）：${issuer}，不是 Apple 签发的开发证书`);
  }
  if (!ofTeam(report.usable).length && ofTeam(report.invalid).length) throw invalidIdentityError(ofTeam(report.invalid), ctx);

  const identities = report.usable;
  const ignored = report.invalid.filter((i) => !identities.some((usable) => usable.team === i.team));
  if (ignored.length) warn(`另有无效的签名身份，没有采用：${ignored.map((i) => `「${i.name}」（Team ${i.team || '未知'}）`).join('、')}`);
  if (!identities.length) {
    throw new PackageError('钥匙串里没有可用的代码签名身份（Apple Development 证书），没法签名', loginHints);
  }
  const teams = [...new Map(identities.filter((i) => i.team).map((i) => [i.team, i])).values()];
  const describeTeams = () => teams.map((i) => `${i.team}（${i.teamName || '团队名未知'}）`).join('、') || '读不出';
  if (requestedTeam) {
    const identity = identities.find((i) => i.team === requestedTeam);
    if (!identity) {
      throw new PackageError(`钥匙串里没有 Team ${requestedTeam} 的 Apple Development 证书`, [
        `现有开发证书的 Team：${describeTeams()}`,
        `要用 ${requestedTeam}：Xcode → Settings → Accounts 选中这个 Team 所属的 Apple ID → Manage Certificates… → + → Apple Development`,
      ]);
    }
    return { teamId: requestedTeam, teamName: identity.teamName, identity: identity.name };
  }
  if (teams.length === 1) return { teamId: teams[0].team, teamName: teams[0].teamName, identity: teams[0].name };
  if (teams.length > 1) {
    throw new PackageError('钥匙串里有多个 Team 的开发证书，请用 --team 指定一个（或设置环境变量 NCE_TEAM_ID）', [
      `可选：${describeTeams()}`,
    ]);
  }
  throw new PackageError('读不出开发证书的 Team ID（证书 OU 字段为空）', [
    '用 --team <Team ID> 或环境变量 NCE_TEAM_ID 指定；Team ID 在 Xcode → Settings → Accounts 里选中团队可以看到',
  ]);
}

const DEVICE_SETUP_HINTS = [
  '信任电脑：用数据线连上 Mac，解锁 iPhone，在弹窗里点「信任」并输入锁屏密码（Finder 侧边栏能看到这台 iPhone 才算成功；没弹窗就拔插一次数据线）',
  '开发者模式：iPhone「设置 → 隐私与安全性 → 开发者模式」打开并重启，重启后解锁时再点一次「打开」（这一项要先完成上一步、并让 Xcode 连过一次才会出现）',
  'Xcode 准备设备：打开 Xcode → Window → Devices and Simulators，选中这台 iPhone，等「正在准备 / Preparing」结束（第一次会拷贝调试组件，可能要几分钟）',
];

function readDevices() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nce-package-'));
  const jsonPath = path.join(tmp, 'devices.json');
  try {
    const result = run('xcrun', ['devicectl', 'list', 'devices', '--json-output', jsonPath, '--quiet'], { allowFail: true });
    if (result.status !== 0 || !fs.existsSync(jsonPath)) {
      throw new PackageError(`xcrun devicectl list devices 失败：${tailLines(result.stderr || result.stdout, 5)}`, [
        '确认装的是 Xcode 26 并至少打开过一次（会装好 CoreDevice 组件）',
      ]);
    }
    const data = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    // 没信任的设备只有很少几个字段（没有 reality、name、udid，pairingState 为 unsupported），也要列出来才能给出指引
    return ((data.result && data.result.devices) || [])
      .filter((d) => d.hardwareProperties && d.hardwareProperties.platform === 'iOS' && d.hardwareProperties.reality !== 'virtual')
      .map((d) => {
        const hw = d.hardwareProperties || {};
        const props = d.deviceProperties || {};
        const conn = d.connectionProperties || {};
        return {
          identifier: d.identifier,
          name: props.name || hw.marketingName || hw.deviceType || d.identifier,
          udid: hw.udid || '',
          serial: hw.serialNumber || '',
          model: hw.marketingName || hw.productType || '未知型号',
          osVersion: props.osVersionNumber || '?',
          // 字段缺失时留空：只按明确的「坏」值拦截，避免 devicectl 输出格式变化时误拦
          bootState: props.bootState || '',
          developerModeStatus: props.developerModeStatus || '',
          ddiServicesAvailable: props.ddiServicesAvailable === true,
          pairingState: conn.pairingState || '',
          tunnelState: conn.tunnelState || '',
        };
      });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * 正在接管流量的 VPN：IPv4 默认路由（含拆成 0/1 + 128.0/1 的写法）落在 utun 上，或系统 VPN 服务显示已连接。
 * 只看 IPv4：macOS 自己的 utun 平时也带 IPv6 默认路由，不能算 VPN。
 */
function detectVpn() {
  const found = [];
  try {
    const routes = run('netstat', ['-rn', '-f', 'inet'], { allowFail: true }).stdout;
    const tunnels = new Set([...routes.matchAll(/^(?:default|0\/1|128\.0\/1)\s+\S+\s+\S+\s+(utun\d+)\b/gm)].map((m) => m[1]));
    for (const name of tunnels) {
      const address = (os.networkInterfaces()[name] || []).find((a) => a.family === 'IPv4');
      found.push(`${name}${address ? `（${address.address}）` : ''} 上有 IPv4 默认路由`);
    }
    const services = run('scutil', ['--nc', 'list'], { allowFail: true }).stdout;
    for (const match of services.matchAll(/^\*?\s*\(Connected\).*?"([^"]+)"/gm)) found.push(`VPN 服务「${match[1]}」已连接`);
  } catch (error) {
    // VPN 只是辅助判断，查不了不能盖住设备本身的问题
    if (!(error instanceof PackageError)) throw error;
    warn(`没法检查 VPN：${error.message}`);
  }
  return found;
}

const VPN_HINT = '请先临时断开 VPN（例如 Cisco AnyConnect 点 Disconnect），等几秒让 iPhone 重新连上，再重新运行 npm run ios:device；装完再连回 VPN';

function describeDevice(device) {
  return `${device.name}（${device.model}，iOS ${device.osVersion}，identifier ${device.identifier}）`;
}

/** 选出要安装的 iPhone 并检查能不能装；不能装时把所有问题和对应做法一次列出来 */
function checkDevice(wanted) {
  const devices = readDevices();
  if (!devices.length) {
    const vpn = detectVpn();
    throw new PackageError(
      `没有检测到 iPhone（xcrun devicectl list devices 里没有实体 iOS 设备）${vpn.length ? `；同时检测到 VPN：${vpn.join('，')}` : ''}`,
      [...(vpn.length ? [VPN_HINT] : []), ...DEVICE_SETUP_HINTS],
    );
  }
  let device;
  if (wanted) {
    device = devices.find((d) => [d.name, d.identifier, d.udid, d.serial].includes(wanted));
    if (!device) throw new PackageError(`找不到设备「${wanted}」`, devices.map((d) => `可选：${describeDevice(d)}`));
  } else if (devices.length > 1) {
    throw new PackageError('连着多台 iOS 设备，请用 --device 指定一台（名称、UDID 或 identifier）', devices.map((d) => `可选：${describeDevice(d)}`));
  } else {
    device = devices[0];
  }

  const problems = [];
  if (device.pairingState && device.pairingState !== 'paired') problems.push(`还没有信任这台电脑（pairingState=${device.pairingState}）`);
  const vpn = ['unavailable', 'invalid'].includes(device.tunnelState) ? detectVpn() : [];
  if (vpn.length) {
    problems.push(`现在连不上（tunnelState=${device.tunnelState}），同时检测到 VPN：${vpn.join('，')}。全流量 VPN 会挡住 Mac 到 iPhone 的 USB 网络通道`);
  } else if (['unavailable', 'invalid'].includes(device.tunnelState)) {
    problems.push(`现在连不上（tunnelState=${device.tunnelState}）：数据线没插好、iPhone 锁着，或者还没点「信任此电脑」`);
  }
  // 构建目标和设备注册都要用 UDID
  if (!device.udid) problems.push('读不到 UDID（信任电脑之后才读得到）');
  if (device.bootState && device.bootState !== 'booted') problems.push(`设备没有正常开机（bootState=${device.bootState}）`);
  if (device.developerModeStatus && device.developerModeStatus !== 'enabled') {
    problems.push(`开发者模式没打开（developerModeStatus=${device.developerModeStatus}）`);
  }
  if (vpn.length && problems.length === 1) {
    // 信任、开发者模式都没问题，只是被 VPN 挡住：不再列三步准备工作，免得找错方向
    throw new PackageError(`iPhone「${device.name}」（${device.model}）现在不能安装 App：\n   · ${problems[0]}`, [
      VPN_HINT,
      '断开后还是连不上，再检查数据线、解锁 iPhone，拔插一次',
    ]);
  }
  if (problems.length) {
    if (!device.developerModeStatus) problems.push('开发者模式状态读不到（信任电脑之后才读得到）');
    if (!device.ddiServicesAvailable) problems.push('Xcode 还没准备好这台设备（ddiServicesAvailable=false）');
    throw new PackageError(
      `iPhone「${device.name}」（${device.model}）现在不能安装 App：\n   · ${problems.join('\n   · ')}`,
      [...(vpn.length ? [VPN_HINT] : []), ...DEVICE_SETUP_HINTS, '三步都做完后重新运行：npm run ios:device'],
    );
  }
  if (!device.ddiServicesAvailable) {
    warn(`Xcode 还没准备好「${device.name}」（开发者磁盘映像未加载）；安装时 devicectl 会尝试准备，失败的话：${DEVICE_SETUP_HINTS[2]}`);
  }
  return device;
}

function readAscKey() {
  const keyId = (process.env.ASC_KEY_ID || '').trim();
  const issuerId = (process.env.ASC_ISSUER_ID || '').trim();
  const keyPath = (process.env.ASC_KEY_PATH || '').trim();
  const hints = [
    'App Store Connect → 用户和访问 → 集成 → App Store Connect API 生成团队密钥（角色 App Manager 或以上），下载 AuthKey_<KEY_ID>.p8（只能下载一次）',
    '然后设置：export ASC_KEY_ID=<KEY_ID> ASC_ISSUER_ID=<Issuer ID> ASC_KEY_PATH=<p8 文件的绝对路径>',
    '密钥文件不要放进仓库',
  ];
  const missing = [['ASC_KEY_ID', keyId], ['ASC_ISSUER_ID', issuerId], ['ASC_KEY_PATH', keyPath]].filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) throw new PackageError(`--upload 需要 App Store Connect API key，缺少环境变量：${missing.join('、')}`, hints);
  if (!/^[A-Z0-9]{8,12}$/.test(keyId)) throw new PackageError(`ASC_KEY_ID「${keyId}」格式不对（应为 10 位左右的大写字母和数字）`, hints);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(issuerId)) {
    throw new PackageError('ASC_ISSUER_ID 格式不对（应为 UUID）', hints);
  }
  const resolved = path.resolve(keyPath);
  try {
    fs.accessSync(resolved, fs.constants.R_OK);
    if (!fs.statSync(resolved).isFile()) throw new Error('不是文件');
  } catch (error) {
    throw new PackageError(`ASC_KEY_PATH 指向的密钥文件读不了：${resolved}（${error.message}）`, hints);
  }
  const relToRepo = path.relative(REPO_ROOT, resolved);
  if (!relToRepo.startsWith('..') && !path.isAbsolute(relToRepo)) warn('ASC_KEY_PATH 在仓库目录里，注意别提交它');
  return { keyId, issuerId, keyPath: resolved };
}

function authArgs(ascKey) {
  if (!ascKey) return [];
  return ['-authenticationKeyPath', ascKey.keyPath, '-authenticationKeyID', ascKey.keyId, '-authenticationKeyIssuerID', ascKey.issuerId];
}

// ---------- 构建 ----------
function runStage(nodePath) {
  // 等同 npm run ios:stage
  run(nodePath, [path.join('scripts', 'ios-stage.js'), '--out', path.join('ios', 'build', 'app')], { inherit: true });
}

function runXcodegen() {
  // 等同 npm run ios:gen
  run('xcodegen', ['generate', '--spec', PROJECT_YML], { inherit: true });
}

const NO_DEVICES_IN_TEAM = /has no devices from which to generate a provisioning profile|no devices registered/i;

function noDevicesHints(ctx) {
  if (ctx.install && ctx.method === 'development') {
    return [
      `Team ${ctx.team.teamId} 里没有设备，这次也没能自动注册「${ctx.device.name}」（UDID ${ctx.device.udid}）：确认 iPhone 已解锁、数据线连着，Xcode → Settings → Accounts 里这个 Apple ID 没有提示重新登录，然后重试`,
      '还不行就 npm run ios:gen 后用 Xcode 打开 ios/NCE.xcodeproj，选中这台 iPhone Run 一次，由 Xcode 注册',
    ];
  }
  return [
    `Team ${ctx.team.teamId} 里还没有注册过设备，归档和导出不会自动注册。先连上 iPhone 运行一次：npm run ios:device（会注册这台 iPhone 并装上 App），再回来出 IPA`,
    '只想注册、不想安装，可以先做一次注册构建（UDID 在 Xcode → Window → Devices and Simulators 里看）：',
    `  xcodebuild -project ios/NCE.xcodeproj -scheme NCE -configuration Release -destination 'id=<UDID>' -derivedDataPath ios/build/DerivedData-device -allowProvisioningUpdates -allowProvisioningDeviceRegistration DEVELOPMENT_TEAM=${ctx.team.teamId} CODE_SIGN_STYLE=Automatic NCE_BUNDLE_ID=${ctx.bundleId} build`,
  ];
}

/** xcodebuild 签名相关报错 → 中文做法 */
function signingHints(output, ctx) {
  const npmScript = ctx.install ? 'ios:device' : 'ios:package';
  const suffix = (os.userInfo().username || 'me').toLowerCase().replace(/[^a-z0-9-]/g, '') || 'me';
  const rules = [
    {
      re: /cannot be registered to your development team|is not available\. Change your bundle identifier|Failed Registering Bundle Identifier/i,
      hints: [
        `Bundle ID「${ctx.bundleId}」已被别的账号注册（免费账号要求全局唯一）。加个后缀重试，例如：`,
        `  npm run ${npmScript} -- --bundle-id ${ctx.bundleId}.${suffix}`,
        '确定能用之后建议写进 ios/project.yml 的 NCE_BUNDLE_ID（D11），以后都用同一个：Bundle ID 一变就是另一个 App，数据不互通',
      ],
    },
    {
      re: /No Accounts|No account for team|Add a new account in (the )?Accounts settings|not signed in|session has expired/i,
      hints: ['Xcode 里没有登录这个 Team 的 Apple ID（或登录已过期）：Xcode → Settings → Accounts 登录后重试'],
    },
    { re: NO_DEVICES_IN_TEAM, hints: noDevicesHints(ctx) },
    {
      re: /maximum (number|count) of|reached the (maximum|limit)|limit of \d+ /i,
      hints: ['碰到免费账号限额（每 7 天最多注册 10 个 App ID，每台设备最多 3 个自签 App）：沿用之前成功过的 Bundle ID，或删掉手机上别的自签 App，或等几天'],
    },
    {
      re: /No signing certificate|No certificate for team|doesn't include signing certificate|Signing certificate .* not found/i,
      hints: ['找不到可用的签名证书：Xcode → Settings → Accounts → Manage Certificates… → + → Apple Development'],
    },
    {
      re: /No profiles for|requires a provisioning profile|Provisioning profile .* doesn't/i,
      // Team 里没有设备时也会附带报 No profiles for，根因是前者，不再重复给这条
      unless: NO_DEVICES_IN_TEAM,
      hints: [
        '描述文件没能自动生成：确认 Xcode 已登录对应的 Apple ID、--team 选对了，再重试',
        '还不行就 npm run ios:gen 后用 Xcode 打开 ios/NCE.xcodeproj，在 NCE 目标的 Signing & Capabilities 里看具体原因',
      ],
    },
    {
      re: /iOS [\d.]+ is not installed|platform .* (is )?not installed|Unable to find a destination/i,
      hints: ['Xcode 缺 iOS 平台组件或找不到目标设备：Xcode → Settings → Components 下载 iOS 平台；装机时确认 iPhone 已解锁、已连上'],
    },
  ];
  const hints = [];
  for (const rule of rules) if (rule.re.test(output) && !(rule.unless && rule.unless.test(output))) hints.push(...rule.hints);
  if (!hints.length) hints.push('看上面 xcodebuild 输出里的 error: 行；签名问题可以 npm run ios:gen 后在 Xcode 的 Signing & Capabilities 里看得更清楚');
  return hints;
}

/** App 登录同步时预填的电脑地址：环境变量 NCE_SYNC_HOST 优先，否则用本机的局域网 IP，没有时用 <LocalHostName>.local；都读不到就留空，由用户手填 */
function syncHost() {
  if (process.env.NCE_SYNC_HOST !== undefined) return process.env.NCE_SYNC_HOST.trim();
  const [ip] = lanIPv4s();
  if (ip) return `${ip}:3737`;
  const result = run('scutil', ['--get', 'LocalHostName'], { allowFail: true });
  const name = result.status === 0 ? result.stdout.trim() : '';
  if (!name) warn('读不到本机的局域网 IP 和 LocalHostName，App 里不预填同步地址（可用环境变量 NCE_SYNC_HOST 指定）');
  return name ? `${name}.local:3737` : '';
}

/** archive 和 build 共用的 build settings */
function buildSettings(ctx) {
  const settings = [
    `MARKETING_VERSION=${ctx.version}`,
    `CURRENT_PROJECT_VERSION=${ctx.build}`,
    `NCE_BUNDLE_ID=${ctx.bundleId}`,
    `NCE_SYNC_HOST=${syncHost()}`,
  ];
  if (ctx.unsigned) return [...settings, 'CODE_SIGNING_ALLOWED=NO'];
  return [...settings, 'CODE_SIGN_STYLE=Automatic', `DEVELOPMENT_TEAM=${ctx.team.teamId}`];
}

async function runXcodebuild(action, args, ctx) {
  log(`xcodebuild ${action}：Release，${args[args.indexOf('-destination') + 1]}，${ctx.unsigned ? '不签名' : `自动签名，Team ${ctx.team.teamId}`}`);
  log('（-quiet 模式只输出警告和错误，中途没有输出是正常的；要把约 580 MB 资源拷进 App，第一次可能要几分钟）');
  // NCE_NODE：让 Xcode 的 preBuildScripts（再跑一次 ios-stage.js）用同一个 node
  const result = await runStreaming('xcodebuild', [...args, '-quiet', ...buildSettings(ctx), action], { env: { ...process.env, NCE_NODE: ctx.nodePath } });
  if (result.status !== 0) {
    throw new PackageError(`xcodebuild ${action} 失败（退出码 ${result.status}${result.signal ? `，信号 ${result.signal}` : ''}）`, ctx.unsigned ? ['看上面 xcodebuild 输出里的 error: 行'] : signingHints(result.output, ctx));
  }
  return collectWarnings(result.output);
}

async function archive(ctx) {
  const archivePath = path.join(ARCHIVE_DIR, `NCE-${ctx.version}-${ctx.build}${ctx.unsigned ? '-unsigned' : ''}.xcarchive`);
  fs.rmSync(archivePath, { recursive: true, force: true });
  fs.mkdirSync(ARCHIVE_DIR, { recursive: true });
  const args = [
    '-project', PROJECT,
    '-scheme', SCHEME,
    '-configuration', 'Release',
    '-destination', 'generic/platform=iOS',
    '-archivePath', archivePath,
    '-derivedDataPath', DERIVED_DATA,
  ];
  if (!ctx.unsigned) args.push('-allowProvisioningUpdates', ...authArgs(ctx.ascKey));
  const warnings = await runXcodebuild('archive', args, ctx);
  const appPath = path.join(archivePath, 'Products', 'Applications', 'NCE.app');
  if (!fs.existsSync(appPath)) throw new PackageError(`归档完成，但找不到 ${rel(appPath)}`);
  return { archivePath, appPath, warnings };
}

/** 以那台 iPhone 为目标构建：设备没注册过时由 xcodebuild 注册进 Team，再生成描述文件 */
async function buildForDevice(ctx) {
  const warnings = await runXcodebuild('build', [
    '-project', PROJECT,
    '-scheme', SCHEME,
    '-configuration', 'Release',
    '-destination', `id=${ctx.device.udid}`,
    '-derivedDataPath', DEVICE_DERIVED_DATA,
    '-allowProvisioningUpdates',
    '-allowProvisioningDeviceRegistration',
  ], ctx);
  const appPath = path.join(DEVICE_DERIVED_DATA, 'Build', 'Products', 'Release-iphoneos', 'NCE.app');
  if (!fs.existsSync(appPath)) throw new PackageError(`构建完成，但找不到 ${rel(appPath)}`);
  return { appPath, warnings };
}

/** 读 stage 输出的 pack-report.json，并确认报告和 content.pack 文件本身对得上 */
function readStageReport() {
  const reportPath = path.join(STAGE_OUT, 'pack-report.json');
  const packPath = path.join(STAGE_OUT, 'content.pack');
  const report = readJSON(reportPath, null);
  if (!report || !report.pack || !report.buildId) throw new PackageError(`读不到 stage 报告 ${rel(reportPath)}`);
  if (!fs.existsSync(packPath)) throw new PackageError(`找不到 stage 输出 ${rel(packPath)}`);
  const actual = sha1(fs.readFileSync(packPath));
  if (actual !== report.pack.sha1) {
    throw new PackageError(`${rel(packPath)} 的 sha1（${actual}）和 pack-report.json 里的（${report.pack.sha1}）不一致：stage 输出被改动过，请重新出包`);
  }
  return { buildId: report.buildId, packSha1: report.pack.sha1, packBytes: report.pack.bytes };
}

function ipaBaseName(meta) {
  const safeBuildId = String(meta.buildId).replace(/[^A-Za-z0-9._-]/g, '_');
  return `NCE-${meta.version}-${meta.build}-${safeBuildId}-${meta.method}`;
}

/** 未签名 IPA：Payload/NCE.app 打成 zip（MP3 本身已压缩，直接存储） */
function makeUnsignedIpa(appPath, ipaPath) {
  fs.rmSync(STAGING_DIR, { recursive: true, force: true });
  const payload = path.join(STAGING_DIR, 'Payload');
  fs.mkdirSync(payload, { recursive: true });
  const staged = path.join(payload, path.basename(appPath));
  try {
    // APFS 上 cp -c 用 clonefile，几乎不占时间和空间；不支持时退回 ditto 整拷
    const clone = run('cp', ['-cR', appPath, staged], { allowFail: true });
    if (clone.status !== 0) {
      fs.rmSync(staged, { recursive: true, force: true });
      run('ditto', [appPath, staged]);
    }
    fs.rmSync(ipaPath, { force: true });
    // -y 保留符号链接，-X 不写额外文件属性，-n 对 .mp3 只存储不压缩
    run('zip', ['-q', '-r', '-y', '-X', '-n', '.mp3', ipaPath, 'Payload'], { cwd: STAGING_DIR });
  } finally {
    fs.rmSync(STAGING_DIR, { recursive: true, force: true });
  }
}

function toPlistXml(dict) {
  const escape = (value) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
  ];
  for (const [key, value] of Object.entries(dict)) {
    lines.push(`\t<key>${escape(key)}</key>`);
    if (typeof value === 'boolean') lines.push(`\t<${value}/>`);
    else if (typeof value === 'string') lines.push(`\t<string>${escape(value)}</string>`);
    else throw new Error(`ExportOptions 只支持字符串和布尔值：${key}`);
  }
  lines.push('</dict>', '</plist>', '');
  return lines.join('\n');
}

function writeExportOptions(ctx) {
  const options = {
    method: METHODS[ctx.method].exportMethod,
    signingStyle: 'automatic',
    teamID: ctx.team.teamId,
    destination: 'export', // 上传走 altool（先在本地校验 IPA 再传），这里只导出
    stripSwiftSymbols: true,
  };
  if (ctx.method === 'app-store-connect') {
    options.manageAppVersionAndBuildNumber = false; // build 号由本脚本按 git 提交数给出，不让 Xcode 改
    options.uploadSymbols = true;
  } else {
    options.thinning = '<none>';
  }
  const file = path.join(BUILD_DIR, `ExportOptions-${ctx.method}.plist`);
  fs.mkdirSync(BUILD_DIR, { recursive: true });
  fs.writeFileSync(file, toPlistXml(options));
  run('plutil', ['-lint', file]);
  return file;
}

async function exportIpa(ctx, archivePath) {
  const optionsPlist = writeExportOptions(ctx);
  const exportPath = path.join(EXPORT_DIR, ctx.method);
  fs.rmSync(exportPath, { recursive: true, force: true });
  fs.mkdirSync(exportPath, { recursive: true });
  log(`xcodebuild -exportArchive：${METHODS[ctx.method].label}，ExportOptions 见 ${rel(optionsPlist)}`);
  const result = await runStreaming('xcodebuild', [
    '-exportArchive',
    '-archivePath', archivePath,
    '-exportPath', exportPath,
    '-exportOptionsPlist', optionsPlist,
    '-allowProvisioningUpdates',
    ...authArgs(ctx.ascKey),
  ]);
  const warnings = collectWarnings(result.output);
  if (result.status !== 0) throw new PackageError(`导出 IPA 失败（退出码 ${result.status}）`, signingHints(result.output, ctx));
  const ipas = fs.readdirSync(exportPath).filter((name) => name.endsWith('.ipa'));
  if (ipas.length !== 1) throw new PackageError(`导出目录 ${rel(exportPath)} 里应该正好有 1 个 IPA，实际 ${ipas.length} 个`);
  return { exportedIpa: path.join(exportPath, ipas[0]), warnings };
}

// ---------- 校验（--verify） ----------
function walkTree(root) {
  const entries = [];
  const stack = [''];
  while (stack.length) {
    const dir = stack.pop();
    for (const dirent of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const relPath = dir ? `${dir}/${dirent.name}` : dirent.name;
      if (dirent.isDirectory()) {
        entries.push({ rel: relPath, dir: true, size: 0 });
        stack.push(relPath);
      } else {
        entries.push({ rel: relPath, dir: false, size: fs.lstatSync(path.join(root, relPath)).size });
      }
    }
  }
  return entries;
}

function readHead(file, length) {
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const read = fs.readSync(fd, buffer, 0, length, 0);
    return buffer.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
}

function forbiddenHits(paths) {
  const hits = [];
  for (const p of paths) {
    for (const rule of FORBIDDEN_IN_APP) if (rule.re.test(p)) hits.push(`${p}（${rule.why}）`);
  }
  return hits;
}

/** 从 embedded.mobileprovision 读描述文件信息（security cms 解出 plist，plutil 逐项取值） */
function readProvisioningProfile(file) {
  const decoded = run('security', ['cms', '-D', '-i', file]).stdout;
  const get = (key) => {
    const result = run('plutil', ['-extract', key, 'raw', '-o', '-', '-'], { input: decoded, allowFail: true });
    return result.status === 0 ? result.stdout.trim() : '';
  };
  // App Store 描述文件没有 ProvisionedDevices，plutil 会返回非 0
  const readDeviceUdids = () => {
    const result = run('plutil', ['-extract', 'ProvisionedDevices', 'json', '-o', '-', '-'], { input: decoded, allowFail: true });
    return result.status === 0 ? JSON.parse(result.stdout) : [];
  };
  const created = get('CreationDate');
  const expires = get('ExpirationDate');
  const validDays = (Date.parse(expires) - Date.parse(created)) / 86400000;
  return {
    name: get('Name'),
    uuid: get('UUID'),
    teamId: get('TeamIdentifier.0'),
    teamName: get('TeamName'),
    created,
    expires,
    validDays,
    deviceUdids: readDeviceUdids(),
    allDevices: get('ProvisionsAllDevices') === 'true',
    getTaskAllow: get('Entitlements.get-task-allow') === 'true',
    freeAccount: Number.isFinite(validDays) && validDays <= FREE_PROFILE_MAX_DAYS,
  };
}

/**
 * 解压 IPA，核对结构后交给 verifyApp 逐项核对。expect 来自出包信息（.json），字段见 verifyApp。
 * 返回 verifyApp 的结果加 ipaBytes；appPath 在调用方清理 VERIFY_DIR 之前有效。
 */
function verifyIpa(ipaPath, expect) {
  const ipaBytes = fs.statSync(ipaPath).size;
  const listing = run('unzip', ['-Z1', ipaPath]).stdout.split('\n').filter(Boolean);
  const topLevel = [...new Set(listing.map((entry) => entry.split('/')[0]))];
  const apps = [...new Set(listing.map((entry) => (entry.match(/^Payload\/([^/]+\.app)\//) || [])[1]).filter(Boolean))];
  const structure = {
    name: 'IPA 结构：根目录只有 Payload/，里面正好 1 个 .app',
    ok: topLevel.every((t) => IPA_TOP_LEVEL_ALLOWED.has(t)) && apps.length === 1,
    detail: `根目录 ${topLevel.join(', ')}；App ${apps.join(', ') || '无'}；${listing.length} 个条目`,
  };
  if (apps.length !== 1) return { ok: false, checks: [structure], appPath: '', ipaBytes, appBytes: 0, appFiles: 0, profile: null };

  fs.rmSync(VERIFY_DIR, { recursive: true, force: true });
  fs.mkdirSync(VERIFY_DIR, { recursive: true });
  run('ditto', ['-x', '-k', ipaPath, VERIFY_DIR]);
  const result = verifyApp(path.join(VERIFY_DIR, 'Payload', apps[0]), expect);
  return { ...result, ok: structure.ok && result.ok, checks: [structure, ...result.checks], ipaBytes };
}

/**
 * 逐项核对 .app（IPA 里解压出来的，或者 --install 刚构建好的）。
 * expect：bundleId、displayName、version、build、minOS、packSha1、buildId、signed、team；deviceUdid 可选，给了就核对描述文件包含这台设备。
 * 返回 { ok, checks, appPath, appBytes, appFiles, profile }。
 */
function verifyApp(appPath, expect) {
  const checks = [];
  const check = (name, ok, detail) => checks.push({ name, ok: !!ok, detail });
  const result = { ok: false, checks, appPath, appBytes: 0, appFiles: 0, profile: null };
  const tree = walkTree(appPath);
  result.appFiles = tree.filter((e) => !e.dir).length;
  result.appBytes = tree.reduce((sum, e) => sum + e.size, 0);

  // 1. Info.plist
  const info = JSON.parse(run('plutil', ['-convert', 'json', '-o', '-', path.join(appPath, 'Info.plist')]).stdout);
  const expectInfo = [
    ['CFBundleDisplayName', expect.displayName, '显示名'],
    ['CFBundleIdentifier', expect.bundleId, 'Bundle ID'],
    ['CFBundleShortVersionString', expect.version, '版本'],
    ['CFBundleVersion', expect.build, 'build 号'],
    ['MinimumOSVersion', expect.minOS, '最低系统版本'],
  ];
  for (const [key, want, label] of expectInfo) {
    check(`Info.plist ${label}（${key}）`, info[key] === want, `${JSON.stringify(info[key])}，期望 ${JSON.stringify(want)}`);
  }
  for (const key of ['NSMicrophoneUsageDescription', 'NSSpeechRecognitionUsageDescription']) {
    const value = info[key];
    check(`Info.plist 用途说明 ${key}`, typeof value === 'string' && value.trim() !== '' && !value.includes('$('), JSON.stringify(value));
  }
  const unresolved = Object.entries(info).filter(([, v]) => typeof v === 'string' && v.includes('$(')).map(([k]) => k);
  check('Info.plist 没有未展开的 $(…) 变量', !unresolved.length, unresolved.join(', ') || '无');

  // 2. 可执行文件架构
  const executable = path.join(appPath, info.CFBundleExecutable || 'NCE');
  if (fs.existsSync(executable)) {
    const archs = run('lipo', ['-archs', executable]).stdout.trim();
    const lipoInfo = run('lipo', ['-info', executable]).stdout.trim();
    const fileInfo = run('file', ['-b', executable]).stdout.trim();
    check('可执行文件只有 arm64（lipo -info、file）', archs === 'arm64' && /Mach-O 64-bit executable arm64/.test(fileInfo), `lipo：${lipoInfo.split(': ').pop()}；file：${fileInfo}`);
  } else {
    check('可执行文件存在', false, `找不到 ${info.CFBundleExecutable}`);
  }

  // 3. content.pack 与 stage 输出一致
  const packPath = path.join(appPath, 'app', 'content.pack');
  let packPaths = [];
  if (fs.existsSync(packPath)) {
    const bytes = fs.readFileSync(packPath);
    const actual = sha1(bytes);
    check('app/content.pack 的 sha1 与 stage 输出一致', actual === expect.packSha1, `${actual}（stage ${expect.packSha1}），${formatBytes(bytes.length)}`);
    try {
      const pack = packFormat.open(bytes);
      const verified = pack.verify();
      packPaths = pack.paths();
      check('content.pack 可解码、条目 sha1 全部正确、buildId 一致', pack.manifest.buildId === expect.buildId, `${packPaths.length} 个条目（核对 ${verified} 个），buildId ${pack.manifest.buildId}`);
    } catch (error) {
      check('content.pack 可解码', false, error.message);
    }
  } else {
    check('App 里有 app/content.pack', false, '缺失');
  }
  const userscripts = readJSON(path.join(appPath, 'app', 'userscripts.json'), null);
  if (userscripts) {
    const listed = [...(userscripts.always || []), ...(userscripts.selftest || [])];
    const missing = listed.filter((p) => !fs.existsSync(path.join(appPath, 'app', p)));
    check('userscripts.json 列出的运行时脚本都在', listed.length > 0 && !missing.length, missing.length ? `缺 ${missing.join(', ')}` : `${listed.length} 个`);
  } else {
    check('App 里有 app/userscripts.json', false, '缺失或不是合法 JSON');
  }

  // 4. 原声 MP3：数量、文件名与仓库一致，都是真实音频
  const sourceSizes = new Map(
    fs.readdirSync(SOURCE_AUDIO_DIR).filter((n) => n.endsWith('.mp3')).map((n) => [n, fs.statSync(path.join(SOURCE_AUDIO_DIR, n)).size]),
  );
  const appAudioDir = path.join(appPath, 'public', 'audio', 'nce');
  const appMp3 = fs.existsSync(appAudioDir) ? fs.readdirSync(appAudioDir).filter((n) => n.endsWith('.mp3')) : [];
  const missingMp3 = [...sourceSizes.keys()].filter((n) => !appMp3.includes(n));
  const extraMp3 = appMp3.filter((n) => !sourceSizes.has(n));
  check('原声 MP3 数量、文件名与 public/audio/nce 一致', !missingMp3.length && !extraMp3.length && appMp3.length === sourceSizes.size,
    `App ${appMp3.length} 个，仓库 ${sourceSizes.size} 个${missingMp3.length ? `；缺 ${missingMp3.slice(0, 5).join(', ')}` : ''}${extraMp3.length ? `；多 ${extraMp3.slice(0, 5).join(', ')}` : ''}`);
  const badMp3 = [];
  let mp3Bytes = 0;
  for (const name of appMp3) {
    const file = path.join(appAudioDir, name);
    const size = fs.statSync(file).size;
    mp3Bytes += size;
    if (size === 0) badMp3.push(`${name} 是空文件`);
    else if (readHead(file, 64).toString('latin1').startsWith(LFS_POINTER_PREFIX)) badMp3.push(`${name} 是 LFS 指针`);
    else if (sourceSizes.has(name) && sourceSizes.get(name) !== size) badMp3.push(`${name} 大小 ${size} 与仓库 ${sourceSizes.get(name)} 不同`);
  }
  check('原声 MP3 都是真实音频（没有 LFS 指针和空文件，大小与仓库一致）', !badMp3.length && appMp3.length > 0, badMp3.length ? badMp3.slice(0, 5).join('；') : `${formatBytes(mp3Bytes)}`);

  // 5. 隐私：整个 .app 和 content.pack 条目里都没有用户数据和密钥
  const hits = [...forbiddenHits(tree.map((e) => e.rel)), ...forbiddenHits(packPaths).map((h) => `content.pack:${h}`)];
  check('包里没有 data/profiles、data/backups、.env（含 content.pack 条目）', !hits.length, hits.length ? hits.slice(0, 5).join('；') : `查了 ${tree.length} 个路径和 ${packPaths.length} 个 pack 条目`);

  // 6. 签名
  const profilePath = path.join(appPath, 'embedded.mobileprovision');
  if (expect.signed) {
    const codesign = run('codesign', ['--verify', '--deep', '--strict', appPath], { allowFail: true });
    check('代码签名有效（codesign --verify --deep --strict）', codesign.status === 0, tailLines(codesign.stderr, 3) || '通过');
    if (fs.existsSync(profilePath)) {
      result.profile = readProvisioningProfile(profilePath);
      check('描述文件属于本次的 Team', !expect.team || result.profile.teamId === expect.team, `${result.profile.teamId}（${result.profile.name}）`);
      if (expect.deviceUdid) {
        const { deviceUdids, allDevices } = result.profile;
        check('描述文件包含这台 iPhone（已注册进 Team）', allDevices || deviceUdids.includes(expect.deviceUdid), `${expect.deviceUdid}；描述文件里共 ${deviceUdids.length} 台设备`);
      }
    } else {
      check('含描述文件 embedded.mobileprovision', false, '缺失');
    }
  } else {
    const signed = fs.existsSync(path.join(appPath, '_CodeSignature')) || fs.existsSync(profilePath);
    check('未签名（没有 _CodeSignature 和描述文件）：这个 IPA 不能直接装到 iPhone 上', !signed, signed ? '发现签名文件' : '确认未签名');
  }

  result.ok = checks.every((c) => c.ok);
  return result;
}

function printChecks(verification) {
  const passed = verification.checks.filter((c) => c.ok).length;
  for (const c of verification.checks) console.log(`${PREFIX}   [${c.ok ? '通过' : '失败'}] ${c.name}：${c.detail}`);
  log(`校验结果：${passed}/${verification.checks.length} 项通过；${verification.ipaBytes ? `IPA ${formatBytes(verification.ipaBytes)}，` : ''}.app ${formatBytes(verification.appBytes)}（${verification.appFiles} 个文件）`);
}

// ---------- 安装、上传 ----------
function checkBundleIdContinuity(device, bundleId) {
  const last = readJSON(LAST_INSTALL, null);
  if (last && last.device === device.identifier && last.bundleId && last.bundleId !== bundleId) {
    warn(`上次装到这台 iPhone 的 Bundle ID 是 ${last.bundleId}，这次是 ${bundleId}：会装成另一个 App，两边的学习数据不互通。想继续用旧数据，请改回 --bundle-id ${last.bundleId}`);
  }
}

function installHints(output) {
  const rules = [
    [/Developer Mode/i, DEVICE_SETUP_HINTS[1]],
    [/not paired|pairing|trust this computer/i, DEVICE_SETUP_HINTS[0]],
    [/locked/i, '解锁 iPhone，保持亮屏后重试'],
    [/storage|space|disk (is )?full/i, 'iPhone 空间不够：App 约 600 MB，至少留 2 GB 空闲'],
    [/MismatchedApplicationIdentifierEntitlement|different team/i, '手机上已有同一个 Bundle ID、但用别的 Team 签名的 App：先在 App 里导出备份，再删掉旧 App 重装；或者换一个 --bundle-id'],
    [/valid provisioning profile|ApplicationVerificationFailed|not.*included in.*profile|signature/i, '描述文件里没有这台 iPhone 或签名无效：用 npm run ios:device 重新出包（会自动注册这台 iPhone）'],
  ];
  const hints = rules.filter(([re]) => re.test(output)).map(([, hint]) => hint);
  if (!hints.length) hints.push(...DEVICE_SETUP_HINTS);
  // 预检之后才连上的 VPN 也会让安装中断
  const vpn = detectVpn();
  if (vpn.length) hints.unshift(`检测到 VPN：${vpn.join('，')}。${VPN_HINT}`);
  return hints;
}

async function installAndLaunch(device, appPath, bundleId, appBytes) {
  checkBundleIdContinuity(device, bundleId);
  log(`安装到 ${describeDevice(device)}，App ${formatBytes(appBytes)}，USB 首次安装要几分钟…`);
  const install = await runStreaming('xcrun', ['devicectl', 'device', 'install', 'app', '--device', device.identifier, appPath]);
  if (install.status !== 0) throw new PackageError('安装到 iPhone 失败', installHints(install.output));
  writeJSONAtomic(LAST_INSTALL, { device: device.identifier, deviceName: device.name, bundleId, installedAt: new Date().toISOString() });

  log(`启动 ${bundleId} …`);
  const launch = await runStreaming('xcrun', ['devicectl', 'device', 'process', 'launch', '--device', device.identifier, '--terminate-existing', bundleId]);
  if (launch.status === 0) return { launched: true, needsUser: false, hints: [] };
  if (/not been explicitly trusted|untrusted|invalid code signature, inadequate entitlements|profile has not been/i.test(launch.output)) {
    return {
      launched: false,
      needsUser: true,
      hints: ['第一次装这个 Apple ID 签名的 App：iPhone「设置 → 通用 → VPN 与设备管理」→ 开发者 App 下点你的 Apple ID → 信任，然后在主屏幕点开 App'],
    };
  }
  if (/locked|could not be, unlocked/i.test(launch.output)) {
    return { launched: false, needsUser: true, hints: ['iPhone 锁着，没能自动启动：解锁后在主屏幕点开 App 即可'] };
  }
  return { launched: false, needsUser: false, hints: ['已安装但自动启动失败，看上面 devicectl 的输出；可以先在主屏幕手动点开 App', DEVICE_SETUP_HINTS[2]] };
}

async function uploadToTestFlight(ipaPath, ascKey) {
  log('用 xcrun altool --upload-app 上传（App Store Connect API key 认证）…');
  const result = await runStreaming('xcrun', [
    'altool', '--upload-app',
    '-f', ipaPath,
    '--api-key', ascKey.keyId,
    '--api-issuer', ascKey.issuerId,
    '--p8-file-path', ascKey.keyPath,
    '--show-progress',
  ]);
  if (result.status !== 0) {
    throw new PackageError('上传 TestFlight 失败', [
      'App Store Connect 里要先建好 App 记录，Bundle ID 与本次一致',
      'build 号必须比已上传的都大：CFBundleVersion 取 git 提交数，同一个提交只能上传一次，有新提交后再传',
      'API key 的角色至少是 App Manager',
    ]);
  }
}

// ---------- 摘要 ----------
function describeTimeLeft(iso) {
  const hours = Math.floor((Date.parse(iso) - Date.now()) / 3600000);
  if (hours < 0) return '已过期';
  return `还剩约 ${Math.floor(hours / 24)} 天 ${hours % 24} 小时`;
}

function printProfileBanner(profile) {
  const bar = '='.repeat(72);
  console.log(`\n${bar}`);
  console.log(`  App 到期时间：${formatLocalTime(profile.expires)}（${describeTimeLeft(profile.expires)}）`);
  if (profile.freeAccount) {
    console.log('  免费 Apple ID（Personal Team）签名，描述文件有效期只有 7 天');
    console.log('  过期后 App 打不开（数据还在沙盒里，不要删 App），连上 Mac 重新运行：npm run ios:device');
    // Xcode 会沿用本机还没过期的描述文件，所以重装一次不一定从当天重新算 7 天
    if (Date.now() - Date.parse(profile.created) > 86400000) {
      console.log(`  注意：这次沿用了 ${formatLocalTime(profile.created)} 生成的描述文件，到期时间没有顺延，以上面的时间为准`);
    }
    console.log('  备考期间日常依赖之前，建议换付费账号（设计 §11.4，D2）');
  } else {
    console.log('  到期前连上 Mac 重新运行 npm run ios:device 即可续期');
  }
  console.log(bar);
}

function printSummary(s) {
  step('摘要');
  const row = (label, value) => console.log(`  ${label}：${value}`);
  if (s.ipaPath) row('IPA', `${rel(s.ipaPath)}（${formatBytes(s.verification.ipaBytes)}）`);
  row('.app', `${s.ipaPath ? '' : `${rel(s.verification.appPath)}，`}${formatBytes(s.verification.appBytes)}，${s.verification.appFiles} 个文件`);
  row('Bundle ID', s.meta.bundleId);
  row('显示名', s.meta.displayName);
  row('版本', `${s.meta.version}（build ${s.meta.build}），buildId ${s.meta.buildId}`);
  row('Team', s.team ? `${s.team.teamId}（${s.team.teamName || '团队名未知'}）` : '无（未签名）');
  row('签名', s.meta.signed ? `Automatic，${METHODS[s.meta.method].label}` : '未签名：只用于结构校验，不能直接装到 iPhone 上');
  if (s.verification.profile) {
    const p = s.verification.profile;
    row('描述文件', `${p.name}，${formatLocalTime(p.expires)} 过期（${describeTimeLeft(p.expires)}）${p.freeAccount ? '，免费账号' : ''}`);
  }
  if (s.archivePath) row('归档', rel(s.archivePath));
  row('构建警告', `${s.warnings.length} 条${s.warnings.length ? `：\n    ${s.warnings.join('\n    ')}` : ''}`);
  row('校验', `${s.verification.checks.filter((c) => c.ok).length}/${s.verification.checks.length} 项通过`);
  if (s.install) {
    row('安装', `已装到 ${s.device.name}（${s.device.model}，iOS ${s.device.osVersion}）${s.install.launched ? '，已启动' : '，没有自动启动'}`);
    for (const hint of s.install.hints) console.log(`    - ${hint}`);
  }
  if (s.uploaded) row('TestFlight', '已上传，App Store Connect 处理完成后（通常十几分钟）出现在 TestFlight');
  if (!s.meta.signed) {
    console.log('\n  要装到 iPhone：先在 Xcode → Settings → Accounts 登录 Apple ID 并生成 Apple Development 证书，再运行 npm run ios:device');
  }
  if (s.verification.profile && (s.install || s.verification.profile.freeAccount)) printProfileBanner(s.verification.profile);
}

// ---------- 主流程 ----------
/** 出包信息：IPA 的核对值写进同名 .json，--install 时直接拿来核对刚构建的 .app */
function packageMeta(ctx, project, stage) {
  return {
    format: 'nce-ios-package/1',
    createdAt: new Date().toISOString(),
    method: ctx.method,
    signed: !ctx.unsigned,
    team: ctx.team ? ctx.team.teamId : null,
    bundleId: ctx.bundleId,
    displayName: project.displayName,
    version: ctx.version,
    build: ctx.build,
    minOS: project.minOS,
    buildId: stage.buildId,
    packSha1: stage.packSha1,
    packBytes: stage.packBytes,
  };
}

/** --install（开发签名）：以那台 iPhone 为目标构建 → 校验 .app → 安装并启动，不归档、不产出 IPA */
async function buildAndInstall(ctx, project) {
  step('构建（xcodebuild build，目标是这台 iPhone）');
  const { appPath, warnings } = await buildForDevice(ctx);
  const meta = packageMeta(ctx, project, readStageReport());

  step('校验 .app');
  const verification = verifyApp(appPath, { ...meta, deviceUdid: ctx.device.udid });
  printChecks(verification);
  if (!verification.ok) {
    throw new PackageError(`构建出的 App 校验没通过（${verification.checks.filter((c) => !c.ok).length} 项失败），没有安装到 iPhone`, [
      `App 在 ${rel(appPath)}，供排查；怀疑是增量构建的残留时，删掉 ${rel(DEVICE_DERIVED_DATA)}/ 再重新运行`,
    ]);
  }

  step('安装到 iPhone（devicectl）');
  const install = await installAndLaunch(ctx.device, appPath, ctx.bundleId, verification.appBytes);
  printSummary({ meta, verification, warnings, team: ctx.team, install, device: ctx.device });
  return install.launched || install.needsUser ? 0 : 1;
}

async function packageApp(options) {
  step('预检');
  const project = readProjectConfig();
  const ctx = {
    unsigned: options.unsigned,
    install: options.install,
    method: options.unsigned ? 'unsigned' : options.method,
    bundleId: options.bundleId || project.bundleId,
    version: readMarketingVersion(),
    build: readBuildNumber(),
    nodePath: '',
    team: null,
    ascKey: null,
    device: null,
  };
  log(`Bundle ID ${ctx.bundleId}${options.bundleId ? '（--bundle-id 覆盖）' : ''}，版本 ${ctx.version}，build ${ctx.build}（git 提交数）`);
  // 各项预检互不依赖：全部跑完再一起报，用户一次就能看到要做的所有事（比如既没证书、手机也没准备好）
  const failures = [];
  const attempt = (label, fn) => {
    try {
      return fn();
    } catch (error) {
      if (!(error instanceof PackageError)) throw error;
      failures.push({ label, error });
      log(`${label}：没通过`);
      return null;
    }
  };
  const audio = attempt('原声', preflightAudio);
  if (audio) log(`原声：${audio.files} 个 MP3 都是真实音频（${formatBytes(audio.bytes)}）`);
  ctx.nodePath = attempt('node', preflightNode);
  if (ctx.nodePath) log(`node：${ctx.nodePath}（${process.version}），通过 NCE_NODE 交给 Xcode 的 stage 脚本`);
  const xcodeVersion = attempt('Xcode', preflightXcode);
  if (xcodeVersion) log(`Xcode：${xcodeVersion}`);
  const xcodegenVersion = attempt('xcodegen', preflightXcodegen);
  if (xcodegenVersion) log(`xcodegen：${xcodegenVersion}`);
  if (ctx.unsigned) {
    log('签名：不签名（--unsigned）');
  } else {
    ctx.team = attempt('签名身份', () => resolveTeam(ctx, options));
    if (ctx.team) log(`签名：Team ${ctx.team.teamId}（${ctx.team.teamName || '团队名未知'}），证书「${ctx.team.identity}」`);
  }
  if (options.upload) {
    ctx.ascKey = attempt('App Store Connect API key', readAscKey);
    if (ctx.ascKey) log(`App Store Connect API key：${ctx.ascKey.keyId}`);
  }
  if (options.install) {
    ctx.device = attempt('iPhone', () => checkDevice(options.device));
    if (ctx.device) log(`设备：${describeDevice(ctx.device)}，可以安装`);
  }
  if (failures.length) {
    const sections = failures.map(({ label, error }, i) =>
      [`${i + 1}. 【${label}】${error.message}`, ...error.hints.map((hint) => `     - ${hint}`)].join('\n'));
    throw new PackageError(`预检有 ${failures.length} 项没通过，还没开始构建：\n${sections.join('\n')}`);
  }

  step('stage（npm run ios:stage）');
  runStage(ctx.nodePath);
  step('生成工程（npm run ios:gen）');
  runXcodegen();
  // ad-hoc 的描述文件只有导出时才用得上，仍走归档 + 导出，再装导出的包
  if (options.install && ctx.method === 'development') return buildAndInstall(ctx, project);

  step('归档（xcodebuild archive）');
  const archived = await archive(ctx);
  const stage = readStageReport();
  const warnings = [...archived.warnings];

  const meta = { ...packageMeta(ctx, project, stage), archive: rel(archived.archivePath) };
  fs.mkdirSync(IPA_DIR, { recursive: true });
  const ipaPath = path.join(IPA_DIR, `${ipaBaseName(meta)}.ipa`);
  if (ctx.unsigned) {
    step('打包未签名 IPA');
    makeUnsignedIpa(archived.appPath, ipaPath);
  } else {
    step(`导出 IPA（${METHODS[ctx.method].label}）`);
    const exported = await exportIpa(ctx, archived.archivePath);
    warnings.push(...exported.warnings);
    fs.rmSync(ipaPath, { force: true });
    fs.renameSync(exported.exportedIpa, ipaPath);
  }
  meta.warnings = warnings.length;
  const metaPath = ipaPath.replace(/\.ipa$/, '.json');
  writeJSONAtomic(metaPath, meta);
  log(`IPA：${rel(ipaPath)}；出包信息：${rel(metaPath)}`);

  step('校验（--verify）');
  const verification = verifyIpa(ipaPath, meta);
  printChecks(verification);
  if (!verification.ok) {
    throw new PackageError(`出包校验没通过（${verification.checks.filter((c) => !c.ok).length} 项失败）`, [
      `解压的内容留在 ${rel(VERIFY_DIR)}/ 供排查`,
    ]);
  }
  meta.verify = { ok: true, checks: verification.checks.length, ipaBytes: verification.ipaBytes, appBytes: verification.appBytes, appFiles: verification.appFiles };
  if (verification.profile) meta.profile = { name: verification.profile.name, expires: verification.profile.expires, freeAccount: verification.profile.freeAccount };
  writeJSONAtomic(metaPath, meta);

  let install = null;
  let uploaded = false;
  try {
    if (options.install) {
      step('安装到 iPhone（devicectl）');
      install = await installAndLaunch(ctx.device, verification.appPath, ctx.bundleId, verification.appBytes);
    }
    if (options.upload) {
      step('上传 TestFlight（未验证的路径）');
      await uploadToTestFlight(ipaPath, ctx.ascKey);
      uploaded = true;
    }
  } finally {
    fs.rmSync(VERIFY_DIR, { recursive: true, force: true });
  }

  printSummary({ ipaPath, meta, verification, warnings, team: ctx.team, archivePath: archived.archivePath, install, device: ctx.device, uploaded });
  if (install && !install.launched && !install.needsUser) return 1;
  return 0;
}

function newestIpa() {
  const files = fs.existsSync(IPA_DIR) ? fs.readdirSync(IPA_DIR).filter((n) => n.endsWith('.ipa')) : [];
  if (!files.length) throw new PackageError(`${rel(IPA_DIR)}/ 下没有 IPA，先出包：npm run ios:package（或加 --unsigned）`);
  return files.map((n) => path.join(IPA_DIR, n)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
}

function verifyOnly(options) {
  step('校验已有 IPA（--verify）');
  const ipaPath = options.ipa ? path.resolve(options.ipa) : newestIpa();
  if (!fs.existsSync(ipaPath)) throw new PackageError(`找不到 IPA：${ipaPath}`);
  const metaPath = ipaPath.replace(/\.ipa$/, '.json');
  const meta = readJSON(metaPath, null);
  if (!meta || meta.format !== 'nce-ios-package/1') {
    throw new PackageError(`找不到出包信息 ${rel(metaPath)}：--verify 只能校验本脚本产出的 IPA（核对值记在同名 .json 里）`);
  }
  log(`IPA：${rel(ipaPath)}（${meta.method}，build ${meta.build}，buildId ${meta.buildId}）`);
  const verification = verifyIpa(ipaPath, meta);
  printChecks(verification);
  if (verification.profile) {
    log(`描述文件：${verification.profile.name}，${formatLocalTime(verification.profile.expires)} 过期`);
    if (verification.profile.freeAccount) printProfileBanner(verification.profile);
  }
  if (!verification.ok) {
    log(`解压的内容留在 ${rel(VERIFY_DIR)}/ 供排查`);
    return 1;
  }
  fs.rmSync(VERIFY_DIR, { recursive: true, force: true });
  return 0;
}

async function main(argv) {
  let options;
  try {
    options = parseOptions(argv);
  } catch (error) {
    console.error(`${PREFIX} 参数错误：${error.message}\n${USAGE}`);
    return 2;
  }
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  try {
    if (options.verifyOnly) return verifyOnly(options);
    return await packageApp(options);
  } catch (error) {
    if (!(error instanceof PackageError)) throw error; // 非预期错误带堆栈抛出，便于定位
    console.error(`\n${PREFIX} 失败：${error.message}`);
    if (error.hints.length) {
      console.error(`${PREFIX} 怎么办：`);
      for (const hint of error.hints) console.error(`  - ${hint}`);
    }
    return 1;
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(error);
      process.exitCode = 1;
    },
  );
}
