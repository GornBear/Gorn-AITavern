// 伺服器共用的小工具（避免同樣的寫法散在好幾個檔案，改一處漏一處）
'use strict';

/**
 * 拿掉 <think>…</think> 或 <thinking>…</thinking>（思考內容；沒有結尾標籤時拿到最後）。
 * 模擬思考用 <thinking>：有些模型把 <think> 當成特殊符號，平台輸出時會把標籤濾掉，思考就混進正文
 */
const stripThink = s => String(s || '').replace(/<(think|thinking)>[\s\S]*?(<\/\1>|$)/gi, '');

/** 時間戳記「年月日-時分秒」，例如 20261118-142829（備份、垃圾桶、損毀檔另存的檔名用） */
function timeStamp(d = new Date()) {
  const p2 = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
}

// ---------- 匯出時直接存到這台電腦的「下載」資料夾 ----------
const fs = require('fs');
const os = require('os');
const path = require('path');
let downloadsCache = null;
/**
 * 「下載」資料夾的位置。Windows 可以把下載資料夾搬到別的磁碟：從登錄檔讀實際位置
 * （HKCU\…\User Shell Folders 的 {374DE290-…}，值裡的 %USERPROFILE% 之類自己展開）；讀不到就用 家目錄\Downloads。
 * 測試與預覽用 TAVERN_DOWNLOAD_DIR 指到別的資料夾，不會寫進真正的下載資料夾
 */
function downloadsDir() {
  if (process.env.TAVERN_DOWNLOAD_DIR) return path.resolve(process.env.TAVERN_DOWNLOAD_DIR);
  if (downloadsCache) return downloadsCache;
  let dir = '';
  if (process.platform === 'win32') {
    try {
      const out = require('child_process').execFileSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders',
        '/v', '{374DE290-123F-4565-9164-39C4925E467B}'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
      const m = /REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/m.exec(out);
      if (m) dir = m[1].replace(/%([^%]+)%/g, (all, k) => process.env[k] ?? all);
    } catch { /* 讀不到登錄檔：用預設位置 */ }
  }
  if (!dir || /%/.test(dir) || !path.isAbsolute(dir)) dir = path.join(os.homedir(), 'Downloads');
  return (downloadsCache = dir);
}
/** 檔名裡不能用的字元（Windows）換成「_」，前後的空白與句點拿掉，太長截斷 */
const safeFileName = name => String(name || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/^[\s.]+|[\s.]+$/g, '').slice(0, 80) || '未命名';
/** 存到下載資料夾；同名時在後面加 (1)、(2)…（和瀏覽器下載一樣）。回傳完整路徑 */
function saveToDownloads(base, ext, data) {
  const dir = downloadsDir();
  fs.mkdirSync(dir, { recursive: true });
  const name = safeFileName(base);
  for (let n = 0; n < 1000; n++) {
    const file = path.join(dir, `${name}${n ? ` (${n})` : ''}${ext}`);
    try { fs.writeFileSync(file, data, { flag: 'wx' }); return file; } // wx：已經有同名檔案時失敗，換下一個名字（不會蓋掉）
    catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  throw new Error('下載資料夾裡同名的檔案太多了');
}

/**
 * 和 saveToDownloads 相同，但內容是一段一段寫進去的（readable：可讀串流）。寫到一半出錯時刪掉不完整的檔案。回傳完整路徑
 */
async function saveStreamToDownloads(base, ext, readable) {
  const dir = downloadsDir();
  fs.mkdirSync(dir, { recursive: true });
  const name = safeFileName(base);
  let file, fd;
  for (let n = 0; n < 1000 && fd === undefined; n++) {
    file = path.join(dir, `${name}${n ? ` (${n})` : ''}${ext}`);
    try { fd = fs.openSync(file, 'wx'); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  if (fd === undefined) throw new Error('下載資料夾裡同名的檔案太多了');
  try { await require('stream/promises').pipeline(readable, fs.createWriteStream(null, { fd })); }
  catch (e) { try { fs.unlinkSync(file); } catch { /* 刪不掉就留著 */ } throw e; }
  return file;
}

// ---------- 刪除檔案或整個資料夾 ----------
// 不用 fs.rmSync：Node.js 23、25 在 Windows 上把它改成 C++（std::filesystem）實作，
// 23.x 只要路徑有中文（例如資料夾叫 AI酒館）就會讓整個程式無聲當掉，25.x 在刪除出錯、名稱有 emoji 或日文時也會，
// 連 try/catch 都接不到，啟動紀錄也是空的。這裡只用 lstat、readdir、unlink、rmdir，各版本的行為都一樣穩定
const RETRY_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY', 'EMFILE', 'ENFILE']);
const sleepSync = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
/**
 * 刪除檔案或整個資料夾；本來就不存在時什麼都不做。刪不掉時丟出錯誤（可能已經刪掉一部分）。
 * 符號連結、junction 只刪連結本身，不會跟進去刪到別處的檔案。
 * retries：檔案暫時被鎖住（防毒軟體、雲端同步、瀏覽器）時每一項重試幾次，每次等 delay 毫秒（同步等待會卡住伺服器，次數與時間都要小）。
 * 資料夾刪不掉、但裡面是空的（ENOTEMPTY：剛刪的檔案還被別的程式開著，Windows 會晚一點才真的移除）至少再試 2 次
 */
function removePath(p, { retries = 0, delay = 100 } = {}) {
  const attempt = (fn, min = 0) => {
    for (let i = 0; ; i++) {
      try { return fn(); }
      catch (e) {
        if (e.code === 'ENOENT') return;
        const limit = e.code === 'ENOTEMPTY' ? Math.max(retries, min) : retries;
        if (i >= limit || !RETRY_CODES.has(e.code)) throw e;
        sleepSync(e.code === 'ENOTEMPTY' && !retries ? 50 : delay);
      }
    }
  };
  const walk = q => {
    let st;
    try { st = fs.lstatSync(q); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
    if (st.isDirectory()) {
      let names;
      try { names = fs.readdirSync(q); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
      for (const n of names) walk(path.join(q, n));
      attempt(() => fs.rmdirSync(q), 2);
    } else if (st.isSymbolicLink()) {
      // 指向資料夾的連結：有些系統要用 rmdir 才刪得掉（刪的都是連結本身）
      attempt(() => { try { fs.unlinkSync(q); } catch (e) { if (e.code === 'EPERM' || e.code === 'EISDIR') fs.rmdirSync(q); else throw e; } });
    } else attempt(() => fs.unlinkSync(q));
  };
  walk(p);
}

/**
 * 更新提醒只顯示 GitHub Release 說明裡「更新重點」那一段的大標題（詳細說明、下載方式等其他段落不顯示）。
 * 新的寫法（v2.2.0 之後）：「### 更新重點」只有一層清單「- 標題」，細節放在下一段「### 詳細說明」；
 * 舊的寫法（v2.2.0 以前）：段落叫「### 這一版的重點」，每個重點是一行「**標題**」，下面再接細項清單（只取粗體的標題）。
 * 找不到這一段時回傳空陣列（畫面上只放「完整說明」的連結）
 */
function releaseHighlights(body) {
  const lines = String(body || '').replace(/\r/g, '').split('\n');
  const start = lines.findIndex(l => /^#{1,6}\s*(更新重點|這一版的重點)/.test(l.trim()));
  if (start < 0) return [];
  const sec = [];
  for (const l of lines.slice(start + 1)) { if (/^#{1,6}\s/.test(l.trim())) break; sec.push(l); } // 到下一個標題為止
  const bold = sec.map(l => /^\s*\*\*(.+?)\*\*\s*$/.exec(l)?.[1]).filter(Boolean);
  const items = bold.length ? bold : sec.map(l => /^[-*+]\s+(.+)$/.exec(l)?.[1]).filter(Boolean); // 只取最外層的清單（縮排的是細項）
  const clean = s => s.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\*\*|__|`/g, '').trim(); // 拿掉連結網址與粗體、程式碼記號
  return items.map(clean).filter(Boolean).slice(0, 12).map(s => s.slice(0, 120));
}

// ---------- 使用者自己寫的正規表示式（世界書的關鍵字、詞彙替換）：擋掉會卡住伺服器的寫法 ----------
/**
 * 網路上下載的世界書、使用者自己寫的規則可能含有會「災難性回溯」的寫法（例如 /^(a+)+$/），
 * 比對時會讓整個伺服器卡住好幾秒到好幾分鐘。所以：
 * - 表示式最長 200 字；巢狀的重複（( … + … )+、( … * … )*、(…|…)+ 之類）與反向參照一律不用
 * - 最後防線：比對放在獨立的執行環境裡、最多跑 50 毫秒（擋不完的寫法很多，例如並排的 .*.*.*、a*a*a*b），
 *   超過就中止，這條之後也不再用（disableRegex）。一般的比對每次只多約 0.15 毫秒
 */
const REGEX_MAX = 200, REGEX_TIMEOUT = 50;
const vm = require('vm');
const regexSandbox = vm.createContext(Object.create(null));
/** 有時間上限的 re.test(text)：回傳 true／false，超過時間回傳 null */
function timedTest(re, text) {
  regexSandbox.re = re; regexSandbox.s = text;
  try { return !!vm.runInContext('re.test(s)', regexSandbox, { timeout: REGEX_TIMEOUT }); }
  catch (e) { return e && e.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' ? null : false; }
  finally { regexSandbox.re = null; regexSandbox.s = null; }
}
/**
 * 有時間上限的 text.replace(re, to)（re 要有 g 旗標；to 是文字，可以用 $1、
module.exports = { stripThink, timeStamp, downloadsDir, safeFileName, saveToDownloads, saveStreamToDownloads, removePath, releaseHighlights };
 這類寫法）：
 * 回傳 { text, count }，超過時間回傳 null
 */
function timedReplace(re, text, to) {
  regexSandbox.re = re; regexSandbox.s = text; regexSandbox.to = to;
  try {
    return vm.runInContext('(() => { const m = s.match(re); return m ? { text: s.replace(re, to), count: m.length } : { text: s, count: 0 }; })()', regexSandbox, { timeout: REGEX_TIMEOUT });
  } catch (e) { return e && e.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' ? null : { text, count: 0 }; }
  finally { regexSandbox.re = null; regexSandbox.s = null; regexSandbox.to = null; }
}
const NESTED_QUANT = /\((?:[^()\\]|\\.)*[+*}](?:[^()\\]|\\.)*\)\s*[+*{]|\((?:[^()\\]|\\.)*\|(?:[^()\\]|\\.)*\)\s*[+*{]/;
const BACKREF = /\\[1-9]|\\k</;
/** 為什麼不能用（寫錯、太長、可能卡住）；可以用時回傳 '' */
function regexProblem(src, flags = '') {
  if (src.length > REGEX_MAX) return `正規表示式太長（最多 ${REGEX_MAX} 字）`;
  if (NESTED_QUANT.test(src)) return '巢狀的重複（例如 (a+)+）可能讓程式卡住，不能使用';
  if (BACKREF.test(src)) return '反向參照（例如 \\1）可能讓程式卡住，不能使用';
  try { new RegExp(src, flags.replace(/[gy]/g, '')); } catch (e) { return `正規表示式寫錯了：${e.message}`; }
  return '';
}
const regexCache = new Map();
/** 安全的正規表示式（不含 g、y 旗標）；不能用時回傳 null。結果會記住 */
function safeRegex(src, flags) {
  const k = flags + '/' + src;
  if (regexCache.has(k)) return regexCache.get(k);
  const re = regexProblem(src, flags) ? null : new RegExp(src, flags.replace(/[gy]/g, ''));
  if (regexCache.size > 500) regexCache.clear();
  regexCache.set(k, re);
  return re;
}
/** 比對跑太久的表示式：之後不再使用 */
const disableRegex = (src, flags) => regexCache.set(flags + '/' + src, null);

module.exports = { stripThink, timeStamp, downloadsDir, safeFileName, saveToDownloads, saveStreamToDownloads, removePath, releaseHighlights,
  REGEX_TIMEOUT, timedTest, timedReplace, regexProblem, safeRegex, disableRegex };
