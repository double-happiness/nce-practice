'use strict';
// 这台电脑在局域网里的 IPv4 地址，给两台设备同步用：lib/sync-server.js 显示在备份页上，scripts/ios-package.js 预填进 App。
const os = require('os');

// 回环、VPN 隧道、虚拟机网桥等：手机连不到这些地址
const VIRTUAL_RE = /^(lo|utun|awdl|llw|bridge|vmnet|docker)/;

function lanIPv4s(interfaces = os.networkInterfaces()) {
  return Object.entries(interfaces)
    .filter(([name]) => !VIRTUAL_RE.test(name))
    .flatMap(([, list]) => list || [])
    .filter((a) => a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.'))
    .map((a) => a.address);
}

module.exports = { lanIPv4s };
