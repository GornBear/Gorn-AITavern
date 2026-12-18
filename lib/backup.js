// 備份、匯出與匯入：把角色、對話、世界、世界書、設定與頭像／背景圖打包成一個檔案
//
// 檔案格式（gzip 壓縮的 JSON）：{ app: 'ai-tavern', version: 1, created, hash, files: { 相對路徑: 內容 } }
//   內容是 { t: 文字 }、{ b: base64 }（圖片），或 { h: 雜湊 }（只在自動備份裡：圖片放在 backups/blobs/，多份備份共用；
//   盡量用硬連結和角色資料夾裡的圖片共用同一份資料，不另外佔空間，見 packSteps 上方的說明）
// API 金鑰（config.json）不會被打包。
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const store = require('./storage');
const { timeStamp: stamp, removePath } = require('./util');

const DATA = store.DATA_DIR;
const BACKUP_DIR = path.join(DATA, 'backups');
const BLOB_DIR = path.join(BACKUP_DIR, 'blobs'); // 自動備份共用的圖片（同一張圖只存一次）
const TOP_FILES = ['settings.json', 'background.png'];
// 舊版備份裡的檔案：還原時接受（不會因此判定備份無效），但不再寫回去（你的頭像現在就是使用中設定檔的頭像，存在 personas/）
const LEGACY_FILES = ['user-avatar.png'];
// 'chats' 是舊版的對話資料夾：新版的對話放在各角色／世界的資料夾裡，只有還原舊備份時才會出現（還原後自動整理成新結構）
const SUB_DIRS = ['char', 'worlds', 'bigworld', 'personas', 'chats']; // personas：使用者設定檔的頭像
// 名稱：backup-日期-時間[-序號][-種類].tavern。種類：沒有＝自動備份（啟動、關閉時），manual＝手動按「立即備份」，
// restore＝還原或匯入前自動留的。自動備份照保留份數輪替；還原前的只留最近 RESTORE_KEEP 份；手動的要自己刪
const NAME_RE = /^backup-\d{8}-\d{6}(-\d+)?(-(manual|restore))?\.tavern$/;
const kindOf = name => (/-manual\.tavern$/.test(name) ? 'manual' : /-restore\.tavern$/.test(name) ? 'restore' : 'auto');
// 每份備份用到哪些共用圖片（不用每次都把所有備份解壓縮一遍才知道哪些圖片還在用）
const INDEX_FILE = path.join(BACKUP_DIR, 'index.json');
// 打包裡允許的路徑：只能是上面這些資料夾（最多往下 3 層，例如 char/角色名稱-xxx/chats/yyy.json）或檔案；
// 每一段都不能是 . 或 ..，也不能有 Windows 不允許的字元
const SEGMENT_RE = /^(?!\.{1,2}$)[^\\/:*?"<>|\x00-\x1f]+$/;
const isAllowedPath = rel => {
  if (TOP_FILES.includes(rel)) return true;
  const parts = String(rel).split('/');
  return parts.length >= 2 && parts.length <= 4 && SUB_DIRS.includes(parts[0]) && parts.slice(1).every(s => SEGMENT_RE.test(s) && !/[. ]$/.test(s));
};
const isText = f => /\.json$/i.test(f);
const sha1 = buf => crypto.createHash('sha1').update(buf).digest('hex');
/**
 * 先寫暫存檔再換名字：寫到一半被強制結束（例如關閉時超過等待時間）只會留下 .tmp，
 * 不會出現一份解壓縮不了的備份或圖片（下次備份時清掉殘留的 .tmp）
 */
// 換名字之前先確實寫進磁碟（fsync）：不然斷電時，換好名字的備份可能是空的或整片 0。
// 而且「和上一份相同就不建立」只比對索引裡記的雜湊，最新一份壞掉時不會發現，之後也不會再建立新的自動備份
function writeAtomic(file, buf) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    const fd = fs.openSync(tmp, 'w');
    try { fs.writeFileSync(fd, buf); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
  } catch (e) { try { fs.unlinkSync(tmp); } catch { /* 沒有暫存檔 */ } throw e; }
}
/** 清掉中斷留下的暫存檔 */
function cleanTmp() {
  for (const dir of [BACKUP_DIR, BLOB_DIR]) {
    if (!fs.existsSync(dir)) continue;
    for (const n of fs.readdirSync(dir)) if (n.endsWith('.tmp')) { try { fs.unlinkSync(path.join(dir, n)); } catch { /* 下次再清 */ } }
  }
}

/** 目前所有要打包的檔案（相對路徑 → 完整路徑） */
function collect() {
  const out = [];
  for (const f of TOP_FILES) { const p = path.join(DATA, f); if (fs.existsSync(p)) out.push([f, p]); }
  const walk = (dir, rel) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const r = rel + '/' + e.name, p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, r);
      else if (!e.name.endsWith('.tmp') && isAllowedPath(r)) out.push([r, p]);
    }
  };
  for (const d of SUB_DIRS) { const p = path.join(DATA, d); if (fs.existsSync(p)) walk(p, d); }
  return out.sort((a, b) => a[0].localeCompare(b[0]));
}

/** 打包目前的資料。shareImages = true：圖片存到共用區、打包裡只記雜湊（自動備份用，省空間） */
// 圖片的雜湊（路徑 → { mtimeMs, size, h }）：檔案沒變就不用重新讀取、計算（啟動與關閉各備份一次，圖片通常都沒變）
const imageHashCache = new Map();
// 讀寫檔案的步驟寫成 generator（yield 一個要做的 IO），同一份流程可以同步跑（還原前的備份、手動備份），
// 也可以非同步跑（啟動、關閉時的自動備份：讀檔、壓縮時不卡住伺服器，畫面照常回應）
const IO_SYNC = {
  read: p => fs.readFileSync(p),
  stat: p => fs.statSync(p),
  write: ([file, buf]) => writeAtomic(file, buf),
  put: ([file, buf]) => fs.writeFileSync(file, buf), // 還原時寫進暫存資料夾（整份寫好才換上，不需要再換名字）
  gzip: buf => zlib.gzipSync(buf),
};
const gzipAsync = require('util').promisify(zlib.gzip);
const IO_ASYNC = {
  read: p => fs.promises.readFile(p),
  stat: p => fs.promises.stat(p),
  write: async ([file, buf]) => {
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      const fh = await fs.promises.open(tmp, 'w');
      try { await fh.writeFile(buf); await fh.sync(); } finally { await fh.close(); } // 和 writeAtomic 一樣先 fsync 再換名字
      await fs.promises.rename(tmp, file);
    } catch (e) { await fs.promises.unlink(tmp).catch(() => {}); throw e; }
  },
  put: ([file, buf]) => fs.promises.writeFile(file, buf),
  gzip: buf => gzipAsync(buf),
};
const op = (kind, arg) => ({ kind, arg });
// 讀寫出錯時把錯誤丟回產生器裡（gen.throw）：步驟裡的 try／catch 才接得到，例如還原寫暫存檔失敗時要清掉暫存資料夾
function runSync(gen) {
  let r = gen.next();
  while (!r.done) {
    let v, err = null;
    try { v = IO_SYNC[r.value.kind](r.value.arg); } catch (e) { err = e || new Error('IO 失敗'); }
    r = err ? gen.throw(err) : gen.next(v);
  }
  return r.value;
}
async function runAsync(gen) {
  let r = gen.next();
  while (!r.done) {
    let v, err = null;
    try { v = await IO_ASYNC[r.value.kind](r.value.arg); } catch (e) { err = e || new Error('IO 失敗'); }
    r = err ? gen.throw(err) : gen.next(v);
  }
  return r.value;
}

/**
 * 共用圖片盡量用「硬連結」：備份區的檔名和角色資料夾裡的圖片指到磁碟上同一份資料，不另外佔空間。
 * 程式換圖時一律是寫新檔再換名字（storage.writeFileAtomic、表情圖），角色資料夾的檔名會改指到新圖，
 * 備份區這個檔名仍然是舊圖，所以備份的內容不會跟著變。磁碟不支援（exFAT、FAT32、部分網路磁碟）時改回複製一份。
 * 唯一的例外是用其他程式直接覆蓋 userdata 裡的圖片：那份資料兩邊共用，備份裡的也會變（還原時用雜湊檢查出來，見 inline）。
 * TAVERN_BACKUP_NO_LINK=1：不用硬連結（測試用）
 */
let linksWork = null; // 這台電腦的資料夾能不能建立硬連結（null＝還沒試過）
let tmpSeq = 0;
const blobLinks = file => { try { return fs.statSync(file).nlink || 1; } catch { return 0; } }; // 0＝不存在
const tryLink = (src, dest) => {
  if (process.env.TAVERN_BACKUP_NO_LINK === '1' || linksWork === false) return false;
  try { fs.linkSync(src, dest); linksWork = true; return true; }
  catch (e) {
    // 檔案剛好被刪掉、被鎖住等暫時的狀況之外，都當成這個磁碟不支援（各種磁碟回的錯誤代碼不一樣）：這次執行期間不再試
    if (!['ENOENT', 'EEXIST', 'EBUSY', 'EMFILE', 'ENFILE'].includes(e.code)) linksWork = false;
    return false;
  }
};
const replaceFile = (src, dest) => { try { fs.renameSync(src, dest); return true; } catch { try { fs.unlinkSync(src); } catch { /* 下次清 .tmp */ } return false; } };

function* packSteps({ shareImages = false } = {}) {
  const files = {};
  const hash = crypto.createHash('sha1');
  for (const [rel, p] of collect()) {
    if (isText(rel)) {
      const buf = yield op('read', p);
      hash.update(rel).update(buf);
      files[rel] = { t: buf.toString('utf8') };
    } else if (shareImages) {
      // 整份備份的雜湊用圖片的雜湊計算：圖片沒變時不必讀檔
      const st = yield op('stat', p), c = imageHashCache.get(p);
      let h = c && c.mtimeMs === st.mtimeMs && c.size === st.size ? c.h : null;
      const bp = () => path.join(BLOB_DIR, h);
      // 圖片沒變、共用圖片也已經有了：不用讀檔。只有共用圖片是獨立的一份（連結數 1，例如複製 userdata 搬家後
      // 硬連結會變回兩份）而且這台電腦能建硬連結時，才重新處理一次，把它換回和角色資料夾的圖片共用
      const links = h ? blobLinks(bp()) : 0;
      if (!links || (links === 1 && linksWork !== false && process.env.TAVERN_BACKUP_NO_LINK !== '1')) {
        fs.mkdirSync(BLOB_DIR, { recursive: true });
        // 先建硬連結再讀內容：讀的是連結到的那一份資料，讀檔期間圖片剛好被換掉也不會把新圖記成舊圖的雜湊
        const tmp = path.join(BLOB_DIR, `ingest-${process.pid}-${++tmpSeq}.tmp`);
        const linked = tryLink(p, tmp);
        let buf;
        try { buf = yield op('read', linked ? tmp : p); }
        catch (e) { if (linked) { try { fs.unlinkSync(tmp); } catch { /* 下次清 .tmp */ } } throw e; }
        h = sha1(buf);
        imageHashCache.set(p, { mtimeMs: st.mtimeMs, size: st.size, h });
        const n = blobLinks(bp());
        if (!n) { if (!linked || !replaceFile(tmp, bp())) yield op('write', [bp(), buf]); }
        else if (linked && n === 1) replaceFile(tmp, bp()); // 獨立的一份換成硬連結（內容相同，雜湊剛驗過）
        else if (linked) { try { fs.unlinkSync(tmp); } catch { /* 下次清 .tmp */ } }
      }
      hash.update(rel).update(h);
      files[rel] = { h };
    } else {
      const buf = yield op('read', p);
      hash.update(rel).update(sha1(buf));
      files[rel] = { b: buf.toString('base64') };
    }
  }
  return { app: 'ai-tavern', version: 1, created: Date.now(), hash: hash.digest('hex'), files };
}
/**
 * 能匯入、還原的檔案上限：整份 JSON 解壓縮後要放進一個字串才能解析，V8 的字串最長約 5.1 億字元
 * （圖片轉成 base64 會變大三分之一，圖片總量大約 380 MB 就會碰到）。留 1M 的餘裕。
 * TAVERN_IMPORT_MAX_CHARS：測試用，把上限調小
 */
const IMPORT_MAX_CHARS = Number(process.env.TAVERN_IMPORT_MAX_CHARS) || require('buffer').constants.MAX_STRING_LENGTH - 1024 * 1024;
const COPY_TIP = '資料這麼多時，請改用直接複製資料夾搬家：先關掉兩台電腦的酒館，把 AI 酒館資料夾裡的 userdata 整個複製過去（取代原本的 userdata），再開啟酒館。';
const mb = n => `${Math.round(n / 1048576)} MB`;
function decode(buf) {
  let raw;
  // 解壓縮的大小有上限：超過就不可能解析得了，也擋掉惡意的「壓縮炸彈」（很小的檔案解開來好幾 GB，把記憶體吃光）
  try { raw = zlib.gunzipSync(buf, { maxOutputLength: IMPORT_MAX_CHARS }); }
  catch (e) {
    if (e.code === 'ERR_BUFFER_TOO_LARGE' || e instanceof RangeError)
      throw Object.assign(new Error(`這個檔案解壓縮後超過 ${mb(IMPORT_MAX_CHARS)}，超過匯入能處理的上限（檔案本身沒有壞）。${COPY_TIP}`), { status: 413 });
    throw Object.assign(new Error('不是 AI 酒館的備份檔（無法解壓縮）'), { status: 400 });
  }
  let bundle;
  // 匯入的檔案可能好幾百 MB：解壓縮的原始資料轉成字串後就放掉，解析時記憶體裡不用同時留兩份
  try { let text = raw.toString('utf8'); raw = null; bundle = JSON.parse(text); text = null; }
  catch (e) {
    if (e instanceof RangeError) throw Object.assign(new Error(`這個檔案太大，超過匯入能處理的上限。${COPY_TIP}`), { status: 413 }); // 字串太長、記憶體不夠
    throw Object.assign(new Error('不是 AI 酒館的備份檔（內容格式不對）'), { status: 400 });
  }
  if (!bundle || bundle.app !== 'ai-tavern' || typeof bundle.files !== 'object') throw Object.assign(new Error('不是 AI 酒館的備份檔'), { status: 400 });
  return bundle;
}
/**
 * 把打包裡的「雜湊」換成實際的圖片內容（還原時用）。
 * changed：內容和雜湊對不上的圖片路徑會放進這裡（共用圖片是硬連結，備份之後被其他程式直接覆蓋了原檔，
 * 備份裡的這張也跟著變了）。這種圖片照樣還原成現在的樣子（總比少一張好），由呼叫端提示使用者
 */
function inline(bundle, changed = []) {
  for (const [rel, v] of Object.entries(bundle.files)) {
    if (v && v.h) {
      const h = String(v.h).replace(/[^0-9a-f]/g, ''), bp = path.join(BLOB_DIR, h);
      if (fs.existsSync(bp)) {
        const buf = fs.readFileSync(bp);
        if (sha1(buf) !== h) changed.push(rel);
        bundle.files[rel] = { b: buf.toString('base64') };
      } else delete bundle.files[rel]; // 圖片遺失：略過（文字資料照常還原）
    }
  }
  return bundle;
}

// ---------- 自動備份 ----------
const backupPath = name => {
  if (!NAME_RE.test(String(name))) throw Object.assign(new Error('無效的備份名稱'), { status: 400 });
  return path.join(BACKUP_DIR, name);
};
/**
 * 備份建立的時間：從檔名讀（backup-20261120-153012 → 本機時間）。檔案的修改時間在複製 userdata 搬家後
 * 會全部變成複製當下的時間，檔名不會變
 */
function nameTime(name) {
  const m = /^backup-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/.exec(name);
  if (!m) return 0;
  const t = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
  return Number.isFinite(t) ? t : 0;
}
/** 同一秒內建立的第幾份（backup-日期-時間-2… 的 2；沒有序號＝1） */
const seqOf = name => +(/^backup-\d{8}-\d{6}-(\d+)/.exec(name)?.[1] || 1);
function listBackups() {
  if (!fs.existsSync(BACKUP_DIR)) return [];
  return fs.readdirSync(BACKUP_DIR).filter(n => NAME_RE.test(n))
    .map(name => { const st = fs.statSync(path.join(BACKUP_DIR, name)); return { name, kind: kindOf(name), size: st.size, created: nameTime(name) || st.mtimeMs }; })
    // 新的在前：先比建立時間（檔名），同一秒內再比序號（backup-…-2 比 backup-… 晚）。
    // 直接比檔名字串的話，同一秒內的 -2、-manual、-restore 順序會亂掉
    .sort((a, b) => (b.created - a.created) || (seqOf(b.name) - seqOf(a.name)) || b.name.localeCompare(a.name));
}
/**
 * 共用圖片的大小：size＝全部加起來；shared＝其中和其他檔案（角色資料夾裡的圖片、垃圾桶）共用同一份資料的（硬連結），
 * 這部分不另外佔磁碟空間（檔案總管看資料夾大小時會重複計算）
 */
function blobUsage() {
  let size = 0, shared = 0;
  if (!fs.existsSync(BLOB_DIR)) return { size, shared };
  for (const n of fs.readdirSync(BLOB_DIR)) {
    if (n.endsWith('.tmp')) continue;
    try { const st = fs.statSync(path.join(BLOB_DIR, n)); size += st.size; if (st.nlink > 1) shared += st.size; } catch { /* 剛好被刪掉 */ }
  }
  return { size, shared };
}
/** total_size：實際佔用的磁碟空間（和其他檔案共用的圖片不算）；images_size：圖片全部的大小；images_shared：其中共用的 */
function backupStatus() {
  const items = listBackups();
  const blobs = blobUsage();
  return { items, total_size: items.reduce((s, b) => s + b.size, 0) + blobs.size - blobs.shared, images_size: blobs.size, images_shared: blobs.shared };
}
/** 讀出一份備份的內容 */
function readBackup(name) {
  let buf;
  try { buf = fs.readFileSync(backupPath(name)); }
  catch (e) { throw e.code === 'ENOENT' ? Object.assign(new Error('找不到這份備份（可能已經被刪除或輪替掉了）'), { status: 404 }) : e; }
  return decode(buf);
}

// ---------- 圖片索引 ----------
const readIndex = () => { try { const j = JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8')); return j && typeof j === 'object' ? j : {}; } catch { return {}; } };
const writeIndex = idx => { fs.mkdirSync(BACKUP_DIR, { recursive: true }); writeAtomic(INDEX_FILE, Buffer.from(JSON.stringify(idx))); };
// 索引裡另外記「最新一份自動備份」的雜湊（不是備份名稱，清圖片時不算）
const HASH_KEY = '_latest_auto';
const blobsOf = bundle => [...new Set(Object.values(bundle.files).filter(v => v && v.h).map(v => String(v.h)))];

/**
 * 建立一份備份；自動備份和最新一份自動備份完全相同時不重複建立（除非 force）。
 * kind：'auto'（預設）／'manual'／'restore'。回傳備份名稱，沒有建立時回傳 null
 */
const createBackup = opts => runSync(createSteps(opts));
/** 和 createBackup 相同，但不卡住伺服器（回傳 Promise） */
const createBackupAsync = opts => runAsync(createSteps(opts));
/**
 * 所有要打包的檔案的「路徑＋大小＋修改時間」摘要：和上次自動備份時一樣，就是沒有變動，不用讀檔案內容。
 * （先算這個再打包：打包期間有檔案改了，記下的是改之前的摘要，下次會照常比對內容，不會漏備份）
 */
function* statSteps() {
  const h = crypto.createHash('sha1');
  for (const [rel, p] of collect()) { const st = yield op('stat', p); h.update(`${rel}\0${st.size}\0${st.mtimeMs}\n`); }
  return h.digest('hex');
}
function* createSteps({ force = false, kind = 'auto' } = {}) {
  const auto = !force && kind === 'auto';
  const latest = auto ? listBackups().find(b => b.kind === 'auto') : null;
  const known = latest ? readIndex()[HASH_KEY] : null;
  const fresh = known && known.name === latest.name ? known : null; // 索引記的是最新那份自動備份的
  // 檔案的大小與修改時間都和上次一樣：沒有變動，不讀內容就略過（資料多的時候，啟動與關閉時不用把全部文字讀進記憶體）
  const stat = auto ? yield* statSteps() : null;
  if (fresh && fresh.stat && fresh.stat === stat) return null;
  const bundle = yield* packSteps({ shareImages: true });
  if (latest) {
    // 內容的雜湊和最新一份一樣（例如檔案只是重新存過）：不建立新的，記下這次的摘要，下次就不用再讀內容
    // 最新一份的雜湊記在索引裡（不用為了比對把整份備份解壓縮）；索引裡沒有才讀備份本身
    const latestHash = fresh ? fresh.hash : (() => { try { return readBackup(latest.name).hash; } catch { return null; } })(); // 舊備份壞掉：照常建立新的
    if (latestHash === bundle.hash) {
      try { const idx = readIndex(); idx[HASH_KEY] = { name: latest.name, hash: bundle.hash, stat }; writeIndex(idx); } catch { /* 下次再寫 */ }
      return null;
    }
  }
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const suffix = kind === 'auto' ? '' : `-${kind}`;
  const base = `backup-${stamp(new Date())}`;
  // 同一秒內已經有備份：序號接在最大的後面（不重用被輪替刪掉的序號，不然新的這份會排在最舊、馬上被輪替掉）
  const same = fs.readdirSync(BACKUP_DIR).filter(n => NAME_RE.test(n) && (n.startsWith(base + '-') || n.startsWith(base + '.')));
  let seq = same.length ? Math.max(...same.map(seqOf)) + 1 : 1;
  const nameOf = i => `${base}${i > 1 ? `-${i}` : ''}${suffix}.tavern`;
  while (fs.existsSync(path.join(BACKUP_DIR, nameOf(seq)))) seq++;
  const name = nameOf(seq);
  yield op('write', [path.join(BACKUP_DIR, name), yield op('gzip', Buffer.from(JSON.stringify(bundle)))]);
  try { const idx = readIndex(); idx[name] = blobsOf(bundle); if (kind === 'auto') idx[HASH_KEY] = { name, hash: bundle.hash, ...(stat ? { stat } : {}) }; writeIndex(idx); } catch { /* 索引寫不進去：下次清圖片時重建 */ }
  return name;
}
/**
 * 自動備份要保留哪些（新的在前）：最近 keep 份，再加上「最近 keep 天、每天最後一份」。
 * 只依啟動次數輪替的話，一天重開好幾次就會把前幾天的備份全部輪替掉；每天留一份，可以回到幾天前的狀態
 */
function autoKeepSet(autos, keep) {
  const set = new Set(autos.slice(0, keep).map(b => b.name));
  const days = new Set();
  for (const b of autos) {
    const day = b.name.slice(7, 15); // backup-YYYYMMDD-…
    if (days.has(day)) continue;
    if (days.size >= keep) break;
    days.add(day); set.add(b.name);
  }
  return set;
}
/**
 * 輪替自動備份（手動備份與還原前的備份不動；還原前的另外由 pruneRestoreBackups 只留最近幾份），並清掉沒有任何備份用到的圖片。
 * keep = Infinity：不刪備份，只清圖片
 */
function pruneBackups(keep) {
  const autos = listBackups().filter(b => b.kind === 'auto');
  if (Number.isFinite(keep)) {
    const k = Math.max(0, Math.floor(keep));
    const keepSet = k ? autoKeepSet(autos, k) : new Set();
    for (const b of autos) if (!keepSet.has(b.name)) fs.unlinkSync(path.join(BACKUP_DIR, b.name));
  }
  cleanBlobs();
}
/** 依索引清掉沒有任何備份用到的圖片；索引裡沒有的備份才解壓縮一次補進索引 */
function cleanBlobs() {
  const names = listBackups().map(b => b.name);
  const old = readIndex(), idx = old[HASH_KEY] && names.includes(old[HASH_KEY].name) ? { [HASH_KEY]: old[HASH_KEY] } : {};
  let complete = true;
  for (const n of names) {
    if (Array.isArray(old[n])) { idx[n] = old[n]; continue; }
    try { idx[n] = blobsOf(readBackup(n)); } catch { complete = false; } // 壞掉的備份：不知道它用到哪些圖片，這次不清圖片
  }
  if (JSON.stringify(idx) !== JSON.stringify(old)) { try { writeIndex(idx); } catch { /* 下次再寫 */ } }
  if (!complete || !fs.existsSync(BLOB_DIR)) return;
  const used = new Set(names.flatMap(n => idx[n] || []));
  for (const n of fs.readdirSync(BLOB_DIR)) if (!n.endsWith('.tmp') && !used.has(n)) fs.unlinkSync(path.join(BLOB_DIR, n));
}
/**
 * 還原、匯入前自動留的備份（-restore）：只留最近 RESTORE_KEEP 份，更早的刪掉（以前一直累積，每次還原就多一份完整的資料）。
 * 手動備份不動。回傳刪掉幾份（共用的圖片由 cleanBlobs 清）
 */
const RESTORE_KEEP = 5;
function pruneRestoreBackups() {
  let n = 0;
  for (const b of listBackups().filter(b => b.kind === 'restore').slice(RESTORE_KEEP)) {
    try { fs.unlinkSync(path.join(BACKUP_DIR, b.name)); n++; } catch { /* 下次再刪 */ }
  }
  return n;
}
function deleteBackup(name) {
  const p = backupPath(name);
  if (fs.existsSync(p)) fs.unlinkSync(p);
  pruneBackups(Infinity); // 只清掉不再用到的圖片
}
/**
 * 啟動（與結束）時：建立備份，再刪掉超過保留份數的舊備份（keep = 0 表示關閉自動備份）。
 * settings.json 損毀時不自動備份：不然多啟動幾次，好的舊備份會被損毀的版本輪替掉
 */
// 注意：程式本身（server.js 啟動與結束時）只用下面的非同步版 startupBackupAsync；
// 這個同步版目前只有測試（test/api.test.js）在用，留著是為了讓測試可以一步一步檢查備份結果。改這裡時兩個版本走的是同一份 startupSteps
const startupBackup = keep => runSync(startupSteps(keep));
/** 和 startupBackup 相同，但不卡住伺服器（啟動、關閉時用；回傳 Promise） */
const startupBackupAsync = keep => runAsync(startupSteps(keep));
function* startupSteps(keep) {
  keep = Math.max(0, Math.floor(Number(keep)) || 0);
  cleanTmp();
  cleanRestoreLeftovers();
  const dropped = pruneRestoreBackups();
  if (!keep) { if (dropped) cleanBlobs(); return null; }
  if (store.corruptFiles().includes('settings.json')) { console.warn('[備份] settings.json 損毀，略過自動備份（保留好的舊備份）'); return null; }
  const name = yield* createSteps();
  pruneBackups(keep);
  return name;
}

// ---------- 匯出／匯入 ----------
// 匯出全部資料、下載備份：JSON 一段一段產生（呼叫端接上 gzip 再寫到回應或檔案），
// 不在記憶體裡組一個超大字串（圖片很多時會超過 V8 的字串長度上限，記憶體也會用掉好幾倍）。格式和備份檔相同
const kv = (k, v) => JSON.stringify(k) + ':' + JSON.stringify(v);
/** 匯出：所有資料打包成一個檔案（圖片直接放在裡面，可以帶到別台電腦）。回傳 async iterator（字串片段） */
async function* exportAllChunks() {
  const hash = crypto.createHash('sha1');
  yield `{${kv('app', 'ai-tavern')},${kv('version', 1)},${kv('created', Date.now())},"files":{`;
  let first = true;
  for (const [rel, p] of collect()) {
    let buf;
    try { buf = await fs.promises.readFile(p); } catch { continue; } // 剛好被刪掉：略過
    hash.update(rel).update(isText(rel) ? buf : sha1(buf));
    yield (first ? '' : ',') + kv(rel, isText(rel) ? { t: buf.toString('utf8') } : { b: buf.toString('base64') });
    first = false;
  }
  yield `},${kv('hash', hash.digest('hex'))}}`;
}
/**
 * 匯出全部資料、下載備份之前估算：產生的檔案解壓縮後大約多大（字元數），會不會超過匯入的上限（匯不回來）。
 * 文字照檔案大小算（中文的字元數比位元組少，估得偏大，比較保守），圖片照 base64 算（大三分之一）。
 * kind：'all'（目前的資料）／'backup'（id＝備份名稱）。回傳 { chars, limit, too_big }
 */
function exportEstimate(kind, id) {
  let chars = 200;
  const add = (rel, n, text) => { chars += String(rel).length + 16 + (text ? n : Math.ceil(n / 3) * 4); };
  if (kind === 'backup') {
    const { files } = readBackup(id);
    for (const [rel, v] of Object.entries(files)) {
      if (typeof v?.t === 'string') add(rel, v.t.length, true);
      else if (typeof v?.b === 'string') add(rel, v.b.length / 4 * 3, false);
      else if (v?.h) { try { add(rel, fs.statSync(path.join(BLOB_DIR, String(v.h).replace(/[^0-9a-f]/g, ''))).size, false); } catch { /* 圖片遺失：匯出時也會略過 */ } }
    }
  } else {
    for (const [rel, p] of collect()) { try { add(rel, fs.statSync(p).size, isText(rel)); } catch { /* 剛好被刪掉 */ } }
  }
  return { chars, limit: IMPORT_MAX_CHARS, too_big: chars > IMPORT_MAX_CHARS };
}
/**
 * 下載某一份自動備份（補上共用的圖片，變成完整的檔案）。備份讀不到時「呼叫時」就丟出錯誤（還沒開始回應，可以回錯誤訊息）
 */
function backupChunks(name) {
  const { files, ...meta } = readBackup(name);
  return (async function* () {
    yield `{${Object.entries(meta).map(([k, v]) => kv(k, v)).join(',')}${Object.keys(meta).length ? ',' : ''}"files":{`;
    let first = true;
    for (const [rel, v] of Object.entries(files)) {
      let out = v;
      if (v && v.h) {
        try { out = { b: (await fs.promises.readFile(path.join(BLOB_DIR, String(v.h).replace(/[^0-9a-f]/g, '')))).toString('base64') }; }
        catch { continue; } // 圖片遺失：略過（文字資料照常匯出）
      }
      yield (first ? '' : ',') + kv(rel, out);
      first = false;
    }
    yield '}}';
  })();
}

/**
 * 用打包的內容取代目前的資料。取代之前一定先備份目前的資料（「還原前」的備份，最多留最近 RESTORE_KEEP 份）。
 * input：備份檔的內容（Buffer）或已經解開的打包（decodeBundle 的結果）。回傳 { restored: 檔案數, safety: 還原前的備份名稱 }。
 * restore 是同步的（測試用）；伺服器用 restoreAsync：讀檔、壓縮、寫暫存檔時不會卡住伺服器（還原期間伺服器擋下其他修改，見 server.js）
 */
/**
 * keepConnection（匯入別人的檔案時用）：連線設定（供應商、API 位址、模型、使用中的模型設定檔、輔助模型）沿用目前的，
 * 不換成檔案裡的。金鑰不在打包裡、匯入後還是你的，如果連線設定換成檔案裡的位址，下一次生成就會把你的金鑰送到那裡；
 * 輔助模型也一樣：換成檔案裡的設定檔的話，導演規劃與整理記憶會把對話內容送到檔案裡的位址。
 * 自己的模型設定檔全部保留（金鑰還在 config.json）；檔案裡新的設定檔接在後面匯入，但這台電腦沒有替它們存過金鑰，
 * 切換過去時要重新輸入（不會沿用目前的金鑰）
 */
const CONNECTION_KEYS = ['provider', 'openai', 'gemini', 'anthropic', 'active_profile', 'aux_profile'];
const restore = (input, opts) => runSync(restoreSteps(input, opts));
const restoreAsync = (input, opts) => runAsync(restoreSteps(input, opts));
function* restoreSteps(buf, { keepConnection = false } = {}) {
  const changedImages = [];
  const bundle = inline(Buffer.isBuffer(buf) ? decode(buf) : buf, changedImages);
  const valid = ([, v]) => v && (typeof v.t === 'string' || typeof v.b === 'string');
  const entries = Object.entries(bundle.files).filter(e => isAllowedPath(e[0]) && valid(e));
  const legacyAvatar = Object.entries(bundle.files).find(e => e[0] === LEGACY_FILES[0] && valid(e))?.[1];
  if (!entries.some(([rel]) => rel === 'settings.json' || rel.startsWith('char/') || rel.startsWith('chats/')))
    throw Object.assign(new Error('備份檔裡沒有可以還原的資料'), { status: 400 });
  // 匯入時沿用目前的連線設定
  let connectionKept = false, foreignProfiles = [];
  if (keepConnection) {
    const cur = store.getSettings();
    const sIdx = entries.findIndex(([rel]) => rel === 'settings.json');
    let incoming = {};
    if (sIdx >= 0) { try { incoming = JSON.parse(entries[sIdx][1].t || '{}') || {}; } catch { incoming = {}; } }
    for (const k of CONNECTION_KEYS) { if (cur[k] !== undefined) incoming[k] = cur[k]; else delete incoming[k]; }
    // 模型設定檔：自己的全部保留，檔案裡的只加入新的（同一個 id 以自己的為準）
    const mine = cur.profiles || [];
    const mineIds = new Set(mine.map(p => p.id));
    const added = (Array.isArray(incoming.profiles) ? incoming.profiles : [])
      .filter(p => p && typeof p.id === 'string' && p.id && !mineIds.has(p.id));
    foreignProfiles = added.map(p => p.id);
    if (mine.length || added.length) incoming.profiles = [...mine, ...added]; else delete incoming.profiles;
    const text = { t: JSON.stringify(incoming, null, 2) };
    if (sIdx >= 0) entries[sIdx] = ['settings.json', text]; else entries.push(['settings.json', text]);
    connectionKept = true;
  }
  const safety = yield* createSteps({ force: true, kind: 'restore' });
  pruneRestoreBackups(); // 「還原前」的備份只留最近幾份（剛建立的這份一定在裡面）
  yield* replaceSteps(entries);
  if (foreignProfiles.length) store.blankProfileKeys(foreignProfiles);
  store.clearCaches();
  try { store.pinChangedDefaults({ restored: true }); } catch { /* 下次啟動再補 */ } // 舊備份的設定：維持當時的值（不跟著新的程式預設值變）
  try { store.ensureProfile(); } catch { /* 下次啟動再補 */ } // 一定有一個使用中的模型設定檔（舊備份可能沒有、或匯入的檔案裡沒有目前使用中的那個）
  store.ensurePersonas(); // 舊備份可能沒有使用者設定檔：補上預設的 User
  // 很舊的備份（還沒有使用者設定檔時）頭像只存在 user-avatar.png：使用中的設定檔沒有頭像時，用它當頭像
  if (legacyAvatar?.b && !store.getUserAvatarPath()) store.setUserAvatar(Buffer.from(legacyAvatar.b, 'base64'));
  store.migrateLayout({ keepCopy: false }); // 舊版的備份：整理成每個角色／世界一個資料夾（還原前已經備份過，不用再複製）
  try { store.pinChatPersonas(); } catch { /* 下次啟動再補 */ } // 舊版的備份：對話固定到使用中的使用者設定檔
  // images_changed：備份之後被其他程式直接改過的圖片（還原成改過的樣子），畫面上提示
  return { restored: entries.length, safety, connection_kept: connectionKept, images_changed: changedImages.filter(rel => isAllowedPath(rel)) };
}
/**
 * 用打包的內容換掉目前的資料，盡量一次完成：先把所有檔案寫進暫存資料夾，全部寫好才把舊資料夾移開、新資料夾換上。
 * 寫到一半出錯（磁碟滿、檔案被鎖住）時目前的資料完全不動；換上的途中出錯就把舊資料搬回來。
 * 備份資料夾、瀏覽器設定檔、config.json（金鑰）不動
 */
function* replaceSteps(entries) {
  const stage = path.join(DATA, `.restore-new-${process.pid}`), old = path.join(DATA, `.restore-old-${process.pid}`);
  for (const d of [stage, old]) removePath(d);
  removePath(old + store.RESTORE_DONE_EXT);
  try {
    fs.mkdirSync(stage, { recursive: true });
    for (const d of SUB_DIRS) fs.mkdirSync(path.join(stage, d), { recursive: true });
    for (const [rel, v] of entries) {
      const p = path.join(stage, ...rel.split('/'));
      fs.mkdirSync(path.dirname(p), { recursive: true });
      yield op('put', [p, typeof v.t === 'string' ? Buffer.from(v.t, 'utf8') : Buffer.from(v.b, 'base64')]);
    }
  } catch (e) {
    removePath(stage);
    throw Object.assign(new Error(`還原失敗，目前的資料沒有任何改變（寫入暫存檔時出錯：${e.code || e.message}）`), { status: 500 });
  }
  // 換上：舊的移到 old、新的移進來；途中出錯就把已經搬走的搬回來
  const names = [...SUB_DIRS, ...TOP_FILES];
  const moved = [];
  try {
    fs.mkdirSync(old, { recursive: true });
    for (const n of names) {
      const cur = path.join(DATA, n);
      if (fs.existsSync(cur)) { fs.renameSync(cur, path.join(old, n)); moved.push(n); }
    }
    for (const n of names) { const src = path.join(stage, n); if (fs.existsSync(src)) fs.renameSync(src, path.join(DATA, n)); }
  } catch (e) {
    for (const n of names) {
      const cur = path.join(DATA, n);
      if (moved.includes(n)) { try { removePath(cur); fs.renameSync(path.join(old, n), cur); } catch { /* 下面的錯誤訊息會請使用者用還原前的備份 */ } }
    }
    removePath(stage);
    throw Object.assign(new Error(`還原失敗，已盡量換回原本的資料（搬移檔案時出錯：${e.code || e.message}）。如果資料不完整，請在備份清單用「還原前」的那份備份還原`), { status: 500 });
  }
  // 到這裡已經還原好了：清掉舊資料失敗（檔案被防毒軟體、雲端同步鎖住）不算還原失敗，只記錄；留下的資料夾下次啟動時清。
  // 先在旁邊放一個「已完成」標記：舊資料夾清不掉時，下次啟動才不會當成「還原被中斷」，把被換掉的舊資料搬回來
  // （例如還原的備份裡沒有背景圖，原本的背景圖就會跑回來）
  const done = old + store.RESTORE_DONE_EXT;
  try { fs.writeFileSync(done, ''); } catch { /* 寫不進去：下面清得掉就沒差 */ }
  for (const d of [old, stage]) {
    try { removePath(d, { retries: 3, delay: 200 }); }
    catch (e) { console.warn(`[還原] 已還原完成，但暫存資料夾 ${path.basename(d)} 沒有清乾淨（${e.code || e.message}），下次啟動時會再清一次`); }
  }
  if (!fs.existsSync(old)) { try { removePath(done); } catch { /* 下次啟動時清 */ } }
}
/**
 * 清掉還原、匯入中斷或沒清乾淨留下的暫存資料夾（.restore-new-*、.restore-old-*；啟動時呼叫）。
 * 換上途中被中斷時缺少的資料，lib/storage.js 載入時已經從 .restore-old-* 搬回原位，這裡剩下的都是用不到的。
 * 「已完成」標記（.restore-old-*.done）等它標記的資料夾清掉後才刪
 */
function cleanRestoreLeftovers() {
  let names = [];
  try { names = fs.readdirSync(DATA); } catch { return; }
  for (const n of names) {
    if (!/^\.restore-(new|old)-\d+$/.test(n)) continue;
    try { removePath(path.join(DATA, n), { retries: 3, delay: 200 }); }
    catch (e) { console.warn(`[還原] 清不掉暫存資料夾 ${n}（${e.code || e.message}），下次啟動時再試`); }
  }
  for (const n of names) {
    if (!n.startsWith('.restore-old-') || !n.endsWith(store.RESTORE_DONE_EXT)) continue;
    const dir = path.join(DATA, n.slice(0, -store.RESTORE_DONE_EXT.length));
    if (!fs.existsSync(dir)) { try { removePath(path.join(DATA, n)); } catch { /* 下次再清 */ } }
  }
}

module.exports = { BACKUP_DIR, IMPORT_MAX_CHARS, RESTORE_KEEP, exportEstimate, backupStatus, createBackup, createBackupAsync, pruneBackups, deleteBackup, startupBackup, startupBackupAsync,
  exportAllChunks, backupChunks, readBackup, decodeBundle: decode, restore, restoreAsync };
