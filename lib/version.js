// 版本號比較（檢查更新用）
'use strict';

/** 拆成 { nums: [主, 次, 修訂], pre: ['beta', 2] }（「+」後面的建置資訊不比） */
const verParts = v => {
  const [core, ...rest] = String(v || '').trim().replace(/^v/i, '').split('+')[0].split('-');
  const pre = rest.join('-');
  return { nums: core.split('.').slice(0, 3).map(n => parseInt(n, 10) || 0), pre: pre ? pre.split('.').map(p => (/^\d+$/.test(p) ? +p : p)) : [] };
};
/**
 * a 比 b 新：先比 主.次.修訂；一樣時，後面帶「-beta」這類預先發布標記的比正式版舊
 * （2.0.0-beta < 2.0.0，beta 版的使用者才會收到正式版的更新）；兩個都有標記時依序比（數字比大小、文字比字母，2.0.0-beta < 2.0.0-beta.2）
 */
function isNewerVersion(a, b) {
  const x = verParts(a), y = verParts(b);
  for (let i = 0; i < 3; i++) if ((x.nums[i] || 0) !== (y.nums[i] || 0)) return (x.nums[i] || 0) > (y.nums[i] || 0);
  if (!x.pre.length || !y.pre.length) return !x.pre.length && !!y.pre.length;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i], q = y.pre[i];
    if (p === q) continue;
    if (p === undefined) return false; // 標記比較短的比較舊（beta < beta.2）
    if (q === undefined) return true;
    if (typeof p !== typeof q) return typeof p === 'string'; // 文字的比數字的新
    return p > q;
  }
  return false;
}

/**
 * 有已知問題、不能用的 Node.js 主版本（只在 Windows 上）：23、25 的 fs 在 Windows 上處理中文路徑有問題，
 * 23.x 刪除任何中文路徑的檔案都會讓程式無聲當掉（啟動紀錄是空的），25.x 刪除出錯時也會。
 * 酒館自己已經不用 fs.rmSync（見 lib/util.js 的 removePath），但這兩版都是單數版、已經停止維護，可能還有其他類似的問題，所以直接擋下。
 * 改這裡時也要改 tools/launcher/Launcher.cs 的 BadNode
 */
const BAD_NODE_MAJORS = [23, 25];
/** version 像 'v23.11.0'；是有問題的版本時回傳 true */
const knownBadNode = (version, platform = process.platform) => platform === 'win32' && BAD_NODE_MAJORS.includes(verParts(version).nums[0]);

module.exports = { verParts, isNewerVersion, BAD_NODE_MAJORS, knownBadNode };
