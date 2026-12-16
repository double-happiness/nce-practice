'use strict';

// 离线补传记录的落账时间：前端 NCE.outbox（public/js/offline-outbox.js）给每条记录带上作答发生时的 clientTs，
// 服务端按它落账，离线练习才能计入当天的打卡、热力图和今日任务。所有接收 clientTs 的路由共用这一条规则。
//
// 规则：
//   - 缺失、不是有限数字（含数字字符串，前端只发 Date.now() 数值）→ 用服务器时间
//   - 早于「服务器时间 − 90 天」→ 用服务器时间
//   - 晚于「服务器时间 + 5 分钟」→ 设备时钟明显不准，整条不可信，用服务器时间
//   - 其余 → min(clientTs, 服务器时间)：允许的小幅超前截到当前，记录不会落到「未来」
//
// 下限取「最近 90 天」而不是「2020 年以后」：
//   - 设备时钟被重置到过去某天（换电池、恢复出厂）时，绝对年份下限挡不住，90 天窗口能挡住大部分；
//   - 打卡天数、连续徽章（badges 取历史最大值，一旦达成不回退）按日期统计，几个月前的记录补进来会改写历史；
//   - 离线队列最多 500 条（MAX_ITEMS），正常使用不会积压 90 天以上。
//   代价：离线超过 90 天才补传的记录按补传时间算，练习本身仍会入账，只是日期挪到补传当天。
const MAX_AGE_MS = 90 * 24 * 3600 * 1000;
const MAX_SKEW_MS = 5 * 60 * 1000;

/**
 * @param {unknown} clientTs 请求体里的 clientTs（毫秒时间戳）
 * @param {number} [now] 服务器当前时间，测试时可注入
 * @returns {number} 落账用的毫秒时间戳（整数）
 */
function recordTime(clientTs, now = Date.now()) {
  if (typeof clientTs !== 'number' || !Number.isFinite(clientTs)) return now;
  if (clientTs < now - MAX_AGE_MS || clientTs > now + MAX_SKEW_MS) return now;
  return Math.min(Math.round(clientTs), now);
}

module.exports = { recordTime, MAX_AGE_MS, MAX_SKEW_MS };
