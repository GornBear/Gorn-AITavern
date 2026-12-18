// AI 酒館 — 本機伺服器（只使用 Node 內建模組；Claude 供應商需要 @anthropic-ai/sdk）
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const store = require('./lib/storage');
const png = require('./lib/png');
const { normalizeCard, normalizeBook, toV2, toV3, cardOpenings, isPlainOpening, EXPR_KEY } = require('./lib/cards');
const expr = require('./lib/expressions');
const { statusDefOf, hasStatusFields, initialStatus, currentStatus, applyReplyStatus, swipeStatus, cleanStatusDef, statusNote, cleanManualEdit, applyManualStatus,
  worldDefOf, memberDef, worldInitialStatus, worldCurrentStatus, applyWorldReplyStatus, applyWorldManualStatus, extractTags, STATUS_PRESETS, cleanPresets } = require('./lib/status');
const { isNewerVersion } = require('./lib/version');
const { buildPrompt, buildWorldPrompt, substitute, estimateTokens, memoryCutIndex, npcLabel, LANGUAGES, languageNote } = require('./lib/prompt');
const writing = require('./lib/writing');
const memlib = require('./lib/memory');
const { streamChat, listModels, isSelfHosted } = require('./lib/providers');
const { NARRATOR, DIRECTOR_MAX_TOKENS, DIRECTOR_TEMPERATURE, cleanSpeakerText, playRound, restorePresent } = require('./lib/turns');
const backup = require('./lib/backup');
const { stripThink, timeStamp, saveToDownloads, saveStreamToDownloads, removePath, releaseHighlights } = require('./lib/util');
const zlib = require('zlib');
const { spawn } = require('child_process');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { createLanAuth, hostAllowed } = require('./lib/lan-auth');
const { writeZip } = require('./lib/zip');
const appCache = require('./lib/app-cache');
const WINDOW_FILE = process.env.TAVERN_WINDOW_FILE ? path.resolve(process.env.TAVERN_WINDOW_FILE) : path.join(__dirname, 'data', 'window.json');

const PORT = Number(process.env.PORT) || 8000;
const HOST = process.env.HOST || '127.0.0.1'; // 預設只允許本機連線
const PUBLIC = path.join(__dirname, 'public');
const MAX_BODY = 30 * 1024 * 1024;

/**
 * 網頁的內容安全政策（第二道防線）：就算角色卡或 AI 回覆裡的 HTML 有漏網的寫法，
 * 也只能執行酒館自己的程式檔（不能執行內嵌腳本），也只能連線到酒館自己的伺服器，金鑰不會被送到別處
 */
const CSP = [
  "default-src 'self'", "script-src 'self'", "connect-src 'self'", "object-src 'none'", "base-uri 'none'",
  "frame-ancestors 'none'", "form-action 'none'", "style-src 'self' 'unsafe-inline'", "font-src 'self' data:",
  "img-src 'self' data: blob: https: http:", "media-src 'self' data: blob: https:",
].join('; ');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.json': 'application/json' };

// ---------- 小工具 ----------
function readBody(req, max = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0, tooBig = false;
    req.on('data', c => {
      size += c.length;
      if (size <= max) return chunks.push(c);
      // 太大：先回 413「檔案太大」，剩下的內容讀掉丟棄（直接切斷連線的話，瀏覽器收不到回應，只會看到「Failed to fetch」）
      if (!tooBig) { tooBig = true; chunks.length = 0; reject(Object.assign(new Error(`檔案太大（上限 ${Math.round(max / 1048576)} MB）`), { status: 413 })); }
      if (size > max * 4) req.destroy(); // 大得離譜：不再讀下去
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
/**
 * 大型上傳（.charx 角色卡、表情包 ZIP、匯入全部資料）一次只處理一個：每個都可能佔用好幾百 MB 記憶體，
 * 區網裡的裝置同時送好幾個會把記憶體吃光。這次的回應送出（或連線中斷）後才放開
 */
let bigUploadBusy = false;
function readBigBody(req, res, max) {
  if (bigUploadBusy) {
    req.resume(); // 內容讀掉丟棄：瀏覽器才收得到下面的錯誤訊息（直接切斷的話只會看到「Failed to fetch」）
    throw Object.assign(new Error('另一個大型檔案正在上傳或處理，請等它完成再試'), { status: 429 });
  }
  bigUploadBusy = true;
  res.once('close', () => { bigUploadBusy = false; });
  return readBody(req, max);
}
async function readJsonBody(req) {
  const b = await readBody(req);
  if (!b.length) return {};
  try { return JSON.parse(b.toString('utf8')); } catch { throw Object.assign(new Error('JSON 格式錯誤'), { status: 400 }); }
}
function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
function sendFile(res, file, extraHeaders = {}) {
  const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
  const stream = fs.createReadStream(file);
  // 讀檔失敗（檔案剛好被刪掉、被防毒軟體鎖住…）：回傳錯誤，不能讓伺服器當掉
  stream.on('error', err => {
    if (!res.headersSent) { res.writeHead(err.code === 'ENOENT' ? 404 : 500); res.end(); }
    else res.destroy();
  });
  stream.once('open', () => {
    // 圖片網址帶著版本號（?v=修改時間）：內容一改網址就跟著變，所以可以長期快取，不用每次開程式都重新下載；
    // 其他檔案（程式、沒有版本號的）每次都向伺服器確認
    const reqUrl = res.req?.url || '';
    const versioned = reqUrl.startsWith('/api/') && /[?&]v=\d*[1-9]/.test(reqUrl);
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': versioned ? 'private, max-age=31536000, immutable' : 'no-cache', ...extraHeaders });
    stream.pipe(res);
  });
  res.once('close', () => stream.destroy()); // 瀏覽器中途斷線：關掉檔案
}
function decodeDataUrl(s) {
  if (!s) return null;
  const m = /^data:[^;]+;base64,(.*)$/s.exec(s);
  const buf = Buffer.from(m ? m[1] : s, 'base64');
  if (!png.isPng(buf)) throw Object.assign(new Error('圖片必須是 PNG'), { status: 400 });
  return buf;
}


/** 角色卡的設定文字（描述、個性、情境、開場白、對話範例）：記憶庫不用出現在這裡的詞當關鍵字（見 lib/memory.js 的 cleanAutoKeys） */
const cardSettingText = d => [d.description, d.personality, d.scenario, d.first_mes, ...(Array.isArray(d.alternate_greetings) ? d.alternate_greetings : []), d.mes_example]
  .filter(s => typeof s === 'string' && s).join('\n');

/**
 * 對話的擁有者：一般角色（key = 角色 ID），或大世界（key = world-<世界 ID>）。
 * 大世界在這裡才去讀取成員的角色卡，世界卡本身只存角色 ID。
 */
function resolveOwner(key) {
  const settings = store.getSettings();
  // 這段對話停用的世界書（對話設定）；applyChatSettings 填入，組提示詞時略過
  const booksOff = new Set();
  const usable = books => books.filter(b => !booksOff.has(b._key));
  if (typeof key === 'string' && key.startsWith(store.WORLD_PREFIX)) {
    const w = store.getBigWorld(key.slice(store.WORLD_PREFIX.length));
    const members = w.members.filter(m => !m.missing).map(m => {
      // exprs：這個角色自己的表情圖名稱（狀態欄的 <expression> 只能從這裡選）
      try { const ch = store.getCharacter(m.id); return { ...m, ch, card: ch.data, exprs: (ch.expressions || []).map(e => e.name) }; } catch { return null; }
    }).filter(Boolean);
    // 世界書：全域＋世界專屬（連結的與內嵌的）＋成員角色卡帶來的（依世界卡上的開關）
    // _key：對話設定用來指定停用哪一本（world＝世界專屬、w:<id>＝世界書檔案、emb:<角色 id>＝角色卡內嵌）
    const worldBooks = (chosen) => {
      const books = [];
      if (w.character_book && (w.character_book.entries || []).length) books.push({ name: w.name + '（世界專屬）', ...w.character_book, _key: 'world' });
      const ids = new Set([...(settings.world_ids || []), ...(w.world_ids || [])]);
      for (const id of ids) { try { books.push({ ...store.getWorld(id), _key: 'w:' + id }); } catch { /* 已刪除 */ } }
      // 成員角色卡帶來的世界書：整本可以關，每個條目也可以個別關
      for (const m of chosen) {
        const off = new Set(m.book_off || []);
        const book = m.ch.data.character_book;
        if (m.book_embedded !== false && book) {
          const entries = (book.entries || []).filter(e => !off.has('emb:' + e.id));
          if (entries.length) books.push({ name: m.ch.data.name + '（內嵌）', ...book, entries, _key: 'emb:' + m.id });
        }
        // 連結的世界書（可以好幾本）：book_linked＝false 是舊資料「整個關掉」，lnkbook:<id> 是關掉其中一本
        // 條目的開關是 lnk:<世界書 id>:<條目 id>；舊資料只能連結一本，lnk:<條目 id> 指的是第一本
        if (m.book_linked !== false) (m.ch.world_ids || []).forEach((wid, i) => {
          if (ids.has(wid) || off.has('lnkbook:' + wid)) return;
          try {
            const wb = store.getWorld(wid);
            const entries = (wb.entries || []).filter(e => !off.has(`lnk:${wid}:${e.id}`) && !(i === 0 && off.has('lnk:' + e.id)));
            if (entries.length) books.push({ ...wb, entries, _key: 'w:' + wid });
          } catch { /* 已刪除 */ }
        });
      }
      return books;
    };
    const books = worldBooks(members);
    const speakerName = id => id === 'narrator' || !id ? '旁白' : members.find(m => m.id === id)?.card.name || '（已離開的角色）';
    return {
      kind: 'world', name: w.name, settings, world: w, members, speakerName,
      status: worldDefOf(w), // 狀態欄：世界卡上的欄位定義（玩家欄位一份；角色欄位每位角色各自一份，見 lib/status.js）
      hasStatus: () => hasStatusFields(worldDefOf(w)) || members.some(m => m.exprs.length),
      current: (msgs, exclude) => worldCurrentStatus(msgs, exclude), // 目前狀態：每個角色各自往回找
      // 除了自己以外的所有發言者名稱（用來截掉模型替別人寫的台詞）
      otherNames: id => [...members.filter(m => m.id !== id).map(m => m.card.name), settings.user_name, id === 'narrator' ? '' : '旁白', ...(settings.chat_npcs || [])],
      greetings: [],
      // 開場白：一串訊息，各自有發言者（旁白、玩家或成員角色；已移出世界的角色略過）
      opening: (w.opening || []).filter(o => ['narrator', 'user'].includes(o.speaker) || members.some(m => m.id === o.speaker)),
      ctx: { char: w.name, user: settings.user_name },
      // 設定文字：世界的設定、開場白與所有成員的角色卡
      settingText: () => [w.setting, ...(w.opening || []).map(o => o.content), ...members.map(m => cardSettingText(m.card))].filter(s => typeof s === 'string' && s).join('\n'),
      booksOff, allBooks: () => books,
      build: (history, memory, turn, opts = {}) => {
        // 輪到某個角色時，只用全域、世界專屬與他自己的世界書（別人的角色世界書屬於別人的知識）
        const self = turn && turn.speaker && turn.speaker !== 'narrator' ? members.find(m => m.id === turn.speaker) : null;
        return buildWorldPrompt({ world: w, members, history, settings, books: usable(self ? worldBooks([self]) : books), memory, archive: opts.archive ?? null, turn, speakerName,
          status: worldDefOf(w), current: opts.status ?? null, present: opts.present ?? null, continuing: !!opts.continuing });
      },
    };
  }
  const ch = store.getCharacter(key);
  return {
    kind: 'char', name: ch.data.name, settings,
    greetings: [ch.data.first_mes, ...(ch.data.alternate_greetings || [])].filter(Boolean),
    openings: cardOpenings(ch.data), // 每個開場白可以是一串訊息（角色、旁白、你）
    status: statusDefOf(ch.data), // 狀態欄的欄位定義（開場白寫入初始值）
    expressions: store.expressionInfo(key).map(e => e.name), // 表情圖的名稱（有的話要求模型寫 <expression>）
    current: (msgs, exclude) => currentStatus(msgs, exclude),
    ctx: { char: ch.data.name, user: settings.user_name },
    settingText: () => cardSettingText(ch.data),
    booksOff, allBooks: () => booksFor([ch], settings),
    // opts.status：目前狀態（狀態欄；沒有就用欄位的初始值）；opts.archive：這段對話的記憶庫；opts.continuing：按「繼續」接著寫
    build: (history, memory, turn, opts = {}) => buildPrompt({ card: ch.data, history, settings, books: usable(booksFor([ch], settings)), memory, archive: opts.archive ?? null, status: opts.status ?? null, expressions: store.expressionInfo(key).map(e => e.name), continuing: !!opts.continuing }),
  };
}

/**
 * 角色卡／世界目前的開場白（新對話、清空聊天時用）。greetingIndex：角色有好幾個開場白時選第幾個
 * 世界：開場白的每一則各自成為一則訊息；角色：一則訊息，主要與備用開場白放在版本（swipes）裡。
 * 角色的開場白有旁白或你的台詞（一串訊息）時：選到的那個開場白每一則各自成為一則訊息（沒有版本可以切換），
 * 第一則記下選的是第幾個（greeting_idx：清空聊天、換名字時用）
 */
function openingMessages(owner, greetingIndex = 0) {
  const messages = [];
  const fill = g => substitute(g.replace(/\{\{world\}\}/gi, () => owner.name || ''), owner.ctx); // 用函式：名稱裡的 $ 照原樣
  const blocks = owner.openings || [];
  if (blocks.length && !blocks.every(isPlainOpening)) {
    const idx = Math.min(Math.max(0, greetingIndex | 0), blocks.length - 1);
    for (const o of blocks[idx]) {
      const content = fill(o.content);
      messages.push(o.speaker === 'user'
        ? { role: 'user', content, time: Date.now(), greeting: true }
        : { role: 'assistant', content, swipes: [content], swipe_id: 0, time: Date.now(), greeting: true, ...(o.speaker === 'narrator' ? { speaker: 'narrator' } : {}) });
    }
    if (messages.length) messages[0].greeting_idx = idx;
  } else if (owner.opening) {
    for (const o of owner.opening) {
      const content = fill(o.content);
      messages.push(o.speaker === 'user'
        ? { role: 'user', content, time: Date.now(), greeting: true }
        : { role: 'assistant', content, swipes: [content], swipe_id: 0, time: Date.now(), speaker: o.speaker, greeting: true });
    }
  } else if (owner.greetings.length) {
    const swipes = owner.greetings.map(fill);
    const idx = Math.min(Math.max(0, greetingIndex | 0), swipes.length - 1);
    messages.push({ role: 'assistant', content: swipes[idx], swipes, swipe_id: idx, time: Date.now(), greeting: true });
  }
  // 狀態欄：各欄位的初始值寫在開場白最後一則 assistant 訊息上（每個版本同一份），面板一開始就有內容
  // 大世界：每個成員各自一份初始值
  if (hasStatusFields(owner.status)) {
    const last = messages.findLast(m => m.role === 'assistant');
    const init = () => (owner.kind === 'world' ? worldInitialStatus(owner.status, owner.members.map(m => m.id)) : initialStatus(owner.status));
    if (last) last.swipe_status = last.swipes.map(init);
  }
  return messages;
}
/** 這段對話用的是第幾個開場白（多則訊息的開場白記在 greeting_idx；一般的開場白是目前顯示的版本） */
const greetingIndexOf = msgs => (msgs[0]?.greeting ? msgs[0].greeting_idx ?? msgs[0].swipe_id ?? 0 : 0);
// ---------- 更換這段對話的你（名字） ----------
/**
 * 開場白依原始模板重新套用名字：開場白沒被改過（內容等於「模板＋舊名字」）才換，
 * 只有模板裡 {{user}} 的位置會變，「你真可愛」這類描述不會被誤改。回傳 { 訊息位置: 新的訊息 }
 */
function greetingRenames(ownerKey, chat, from, to) {
  const owner = resolveOwner(ownerKey);
  const withUser = u => ({ ...owner, ctx: { ...owner.ctx, user: u } });
  const prevIdx = greetingIndexOf(chat.messages);
  const oldOpen = openingMessages(withUser(from), prevIdx), newOpen = openingMessages(withUser(to), prevIdx);
  const out = {};
  chat.messages.forEach((m, i) => {
    if (!m.greeting || !oldOpen[i] || oldOpen[i].role !== m.role) return;
    if (Array.isArray(m.swipes) && Array.isArray(oldOpen[i].swipes)) {
      // 角色卡的開場白：每個版本各自比對（被改過的版本不動）
      const swipes = m.swipes.map((s, k) => (s === oldOpen[i].swipes[k] ? newOpen[i].swipes[k] : s));
      const content = swipes[m.swipe_id || 0] ?? m.content;
      if (swipes.some((s, k) => s !== m.swipes[k])) out[i] = { ...m, swipes, content };
    } else if (m.content === oldOpen[i].content && newOpen[i].content !== m.content) out[i] = { ...m, content: newOpen[i].content };
  });
  return out;
}
/** 文字裡每一處舊名字的位置與前後文 */
function findName(text, from, ctxLen = 16) {
  const out = [];
  if (!from || typeof text !== 'string') return out;
  for (let at = text.indexOf(from); at >= 0; at = text.indexOf(from, at + from.length))
    out.push({ at, before: text.slice(Math.max(0, at - ctxLen), at), after: text.slice(at + from.length, at + from.length + ctxLen) });
  return out;
}
/**
 * 更換名字的預覽：開場白自動處理幾則；記憶與「目前會送給 AI 的聊天紀錄」裡每一處舊名字（給使用者勾選）；
 * 更早的訊息（目前不會送給 AI）裡還有幾處（不改，只告訴使用者）
 */
function renameScan(ownerKey, chat, from, to) {
  const owner = resolveOwner(ownerKey);
  applyChatSettings(owner, chat);
  const greet = greetingRenames(ownerKey, chat, from, to);
  // 目前送給 AI 的範圍：壓縮切點之後、而且沒有因為上下文長度被裁掉的
  const turns = owner.kind === 'world' && (chat.turn_mode || owner.world.turn_mode) === 'turns' && owner.members.length;
  const cut = memoryCutIndex(chat, owner.settings);
  const built = owner.build(historyFor(chat, owner.settings), chat.memory, turns ? { speaker: owner.members[0].id } : null, statusOpts(owner, chat));
  const start = cut + (built.info.history_from || 0);
  const items = [];
  let older = 0;
  chat.messages.forEach((m, i) => {
    if (greet[i]) return; // 開場白已經自動處理
    const hits = findName(m.content, from);
    if (i < start) { older += hits.length; return; }
    for (const h of hits) items.push({ i, ...h });
  });
  for (const h of findName(chat.memory, from)) items.push({ i: -1, ...h }); // i = -1：記憶
  // i = -2：記憶庫的條目（a＝條目 id，f＝標題 title 或內容 content）
  for (const e of chat.memory_archive || []) for (const f of ['title', 'content']) for (const h of findName(e[f], from)) items.push({ i: -2, a: e.id, f, t: e.title, ...h });
  return { greetings: Object.keys(greet).length, items, older, start };
}
/** 套用：開場白依模板換；edits = [{ i, at }]（i = -1 是記憶、i = -2 是記憶庫的條目，另外帶 a、f）只換這些位置（位置上的字確實是舊名字才換） */
function applyRename(ownerKey, chat, { from, to, edits = [] }) {
  if (!from.trim() || !to.trim() || from === to) return;
  // 編輯過的訊息另外留著「最初版」（m.edits[版本].other）：這則換了名字時，最初版也一起換（不然切回最初版名字又變回舊的）。
  // 最初版不在畫面上、沒辦法逐處勾選，所以裡面的舊名字全部換掉
  const renameEdits = m => {
    if (!m?.edits || typeof m.edits !== 'object') return;
    const e = m.edits[m.swipe_id || 0];
    if (e && typeof e.other === 'string') e.other = e.other.split(from).join(to);
  };
  const greet = greetingRenames(ownerKey, chat, from, to);
  for (const [i, m] of Object.entries(greet)) { renameEdits(m); chat.messages[i] = m; }
  const byTarget = new Map();
  for (const e of Array.isArray(edits) ? edits : []) {
    if (!Number.isInteger(e?.i) || !Number.isInteger(e?.at) || greet[e.i]) continue;
    if (e.i === -2 && (typeof e.a !== 'string' || !['title', 'content'].includes(e.f))) continue;
    const key = e.i === -2 ? `-2:${e.a}:${e.f}` : e.i;
    if (!byTarget.has(key)) byTarget.set(key, new Set());
    byTarget.get(key).add(e.at);
  }
  const rep = (text, ats) => {
    let t = String(text);
    for (const at of [...ats].sort((a, b) => b - a)) if (t.slice(at, at + from.length) === from) t = t.slice(0, at) + to + t.slice(at + from.length);
    return t;
  };
  for (const [i, ats] of byTarget) {
    if (i === -1) { if (chat.memory) chat.memory = rep(chat.memory, ats); continue; }
    if (typeof i === 'string') {
      const [, id, f] = i.split(':');
      const e = (chat.memory_archive || []).find(x => x.id === id);
      if (e && typeof e[f] === 'string') e[f] = rep(e[f], ats);
      continue;
    }
    const m = chat.messages[i]; if (!m) continue;
    m.content = rep(m.content, ats);
    renameEdits(m);
    if (Array.isArray(m.swipes)) m.swipes[m.swipe_id || 0] = m.content; // 只改目前顯示的版本
  }
}

/**
 * 從某則訊息開分支：複製到那一則為止的訊息、對話設定（CHAT_SETTING_KEYS）與發言模式；
 * 記憶只涵蓋分支點之前的內容時才一起帶過去。名稱是「角色名稱（分支）」（從分支再開分支也不會疊成（分支）（分支））
 */
function branchChat(ownerKey, fromId, upto) {
  const owner = resolveOwner(ownerKey);
  const src = store.getChat(ownerKey, fromId);
  const n = Math.min(src.messages.length, Math.max(1, (Number.isInteger(upto) ? upto : src.messages.length - 1) + 1));
  const chat = { title: owner.name + '（分支）', messages: structuredClone(src.messages.slice(0, n)) };
  if (src.turn_mode) chat.turn_mode = src.turn_mode;
  for (const k of CHAT_SETTING_KEYS) if (src[k] !== undefined) chat[k] = structuredClone(src[k]);
  if ((src.memory_upto || 0) <= n && src.memory) {
    chat.memory = src.memory; chat.memory_upto = src.memory_upto || 0; chat.memory_cut = src.memory_cut || 0; chat.memory_updated = src.memory_updated;
    if (src.memory_stale) chat.memory_stale = true; // 編輯過的訊息也複製過去了，記憶一樣待重新整理
    // 記憶庫一起帶過去：自動產生的條目來源都在記憶進度之前（也就在分支點之前）
    if (Array.isArray(src.memory_archive)) chat.memory_archive = structuredClone(src.memory_archive);
  }
  return store.saveChat(ownerKey, chat);
}
// ---------- 刪除訊息的復原：chat.deleted ----------
// 每次刪除在原本的位置留一個「訊息已刪除」的框，記下刪掉的訊息，可以放回去。存在對話檔裡（備份會跟著對話檔），
// 但不是訊息：不會送給 AI，也不會出現在匯出的對話與分支裡（分支只複製指定的欄位）。每段對話最多留最近 10 筆，清空聊天時一起清掉。
// 欄位：id、i（框在第 i 則訊息前面）、time（刪除的時間，之後才出現的訊息算「新訊息」）、msgs（刪掉的訊息）、
// mem／cut（刪除時其中前幾則已經整理進記憶／已經壓縮，還原時記憶進度與切點要跟著加回去）。
// 一次刪好幾則時，刪掉的訊息不存在對話檔裡（長對話會讓對話檔一直很大）：刪除前的完整對話本來就留一份在垃圾桶，
// 框只記 trash（那份的 id）、from（刪掉的訊息在那份裡的位置）、n（則數）、head（第一則的開頭，畫面上預覽用），還原時從垃圾桶拿回來
const DELETED_KEEP = 10;
/** 框裡刪掉了幾則訊息 */
const delCount = d => (Array.isArray(d.msgs) ? d.msgs.length : Number(d.n) || 0);
/** 框裡刪掉的訊息：存在垃圾桶的從那裡讀回來；垃圾桶裡的已經清掉時丟出 410 */
function deletedMsgs(d) {
  if (Array.isArray(d.msgs)) return d.msgs.filter(store.isChatMessage);
  const snap = store.readTrashChat(d.trash);
  const msgs = snap ? snap.messages.slice(d.from, d.from + d.n).filter(store.isChatMessage) : [];
  if (!snap || msgs.length !== d.n)
    throw Object.assign(new Error('這些訊息存在垃圾桶裡的備份已經清掉了（超過保留天數或手動刪除），沒辦法還原。可以按 × 關掉這個框'), { status: 410 });
  return msgs;
}
/** 從第 j 則起移除 k 則訊息：記憶進度、壓縮切點、「訊息已刪除」框的位置跟著往前移 */
function shiftOnRemove(chat, j, k) {
  const fix = v => (v <= j ? v : v >= j + k ? v - k : j);
  if (chat.memory_upto) chat.memory_upto = fix(chat.memory_upto);
  if (chat.memory_cut) chat.memory_cut = fix(chat.memory_cut);
  for (const d of chat.deleted || []) d.i = fix(d.i);
  memlib.shiftArchive(chat, fix); // 記憶庫條目的來源範圍
}
/**
 * 在第 j 則的位置放回 k 則訊息 d.msgs：後面的框往後移；記憶進度與切點在 j 之後的跟著加 k。
 * 剛好停在 j 的：刪除時前 d.mem 則已經整理進記憶（d.cut 則已經壓縮）、記憶也還在，就把這幾則算回已整理（不然會重複整理一次）。
 * 回傳 gap：放回的訊息有些在記憶進度之前、但記憶裡沒有（刪除之後記憶全部重新整理過，或刪除時還沒整理）
 */
function shiftOnInsert(chat, j, k, d) {
  const mem = !!chat.memory?.trim();
  const inMem = Math.min(k, Number(d.mem) || 0), inCut = Math.min(k, Number(d.cut) || 0);
  const upto = chat.memory_upto || 0, cut = chat.memory_cut || 0;
  let gap = false;
  if (upto > j) { chat.memory_upto = upto + k; gap = mem && inMem < k; }
  else if (upto === j && mem && inMem) chat.memory_upto = upto + inMem;
  if (cut > j) chat.memory_cut = cut + k;
  else if (cut === j && mem && inCut) chat.memory_cut = cut + Math.min(inCut, (chat.memory_upto || 0) - cut);
  for (const x of chat.deleted || []) if (x.i > j) x.i += k;
  // 記憶庫條目的來源範圍：刪除時記下了原本的範圍（d.arc），刪除之後沒被別的操作移動過就直接放回原本的範圍；
  // 對不上時（例如中間又刪了別的）：在放回位置之後的往後移，剛好停在放回位置的結尾也算進去（寧可多算，不會把還在聊天紀錄裡的內容重複送出）
  const rec = new Map((d.arc || []).map(([id, f, t]) => [id, [f, t]]));
  const removed = v => (v <= j ? v : v >= j + k ? v - k : j);
  for (const e of chat.memory_archive || []) {
    if (e.from == null || e.to == null) continue;
    const o = j === d.i && k === delCount(d) ? rec.get(e.id) : null;
    if (o && removed(o[0]) === e.from && removed(o[1]) === e.to) [e.from, e.to] = o;
    else { if (e.from > j) e.from += k; if (e.to >= j) e.to += k; }
  }
  return gap;
}
/**
 * 還原的這筆刪除當初把記憶整個清空了（整理過的訊息全刪掉，見 autoResummarize 的 'cleared'，框上記著 mem_cleared）：
 * 訊息放回第 at 則之後，記憶也換回刪除前的那一版（上一版），進度回到「放回的訊息裡整理過的那幾則之後」。
 * 刪除之後記憶又整理出新內容、或上一版已經不是那一份時不動。回傳有沒有換回來
 */
function restoreClearedMemory(chat, d, at) {
  const prev = chat.memory_prev, mc = d.mem_cleared;
  if (!mc || typeof mc !== 'object' || !prev || chat.memory?.trim() || chat.memory_upto) return false;
  if (prev.time !== mc.time) return false;
  keepMemoryPrev(chat); // 清空之後手動加的記憶庫條目：留成上一版，不會不見
  if (chat.memory_prev === prev) delete chat.memory_prev;
  const len = chat.messages.length;
  const n = Math.max(0, Math.min(delCount(d), Number(mc.mem) || 0)), c = Math.max(0, Math.min(n, Number(mc.cut) || 0));
  chat.memory = String(prev.text || '');
  chat.memory_upto = Math.min(at + n, len);
  chat.memory_cut = Math.min(at + c, len);
  if (Array.isArray(prev.archive)) {
    // 記憶庫條目的來源範圍：上一版記的是刪除後移動過的，刪除時框上記了原本的範圍（arc），放回去
    const rec = new Map((d.arc || []).map(([id, f, t]) => [id, [f, t]]));
    chat.memory_archive = structuredClone(prev.archive);
    for (const e of chat.memory_archive) if (rec.has(e.id) && e.from != null && e.to != null) [e.from, e.to] = rec.get(e.id).map(v => v - d.i + at);
    memlib.shiftArchive(chat, v => Math.max(0, Math.min(v, len)));
    if (!chat.memory_archive.length) delete chat.memory_archive;
  }
  chat.memory_updated = Date.now();
  delete chat.memory_partial; delete chat.memory_error; delete chat.memory_stale;
  return true;
}
/** 整段對話換掉訊息（清空聊天以外，例如從較舊的回應重新生成時刪掉之後的訊息）：框的位置不能超過訊息數 */
function clampDeleted(chat) {
  if (!Array.isArray(chat.deleted)) return;
  const n = chat.messages.length;
  chat.deleted = chat.deleted.filter(d => d && typeof d.id === 'string' && (Array.isArray(d.msgs) || typeof d.trash === 'string') && delCount(d) > 0);
  for (const d of chat.deleted) d.i = Math.max(0, Math.min(Number.isInteger(d.i) ? d.i : n, n));
  if (!chat.deleted.length) delete chat.deleted;
}
/**
 * 生成到一半伺服器被強制結束（當機、從工作管理員結束、主控台關閉超過等待時間）：生成前先存進去的空白回覆、
 * 重新生成時先加上的空白版本（標著 gen_pending）會留在對話檔裡。這段對話沒有在生成時（打開對話、要生成前）：
 * 空白的部分拿掉；已經寫出一些內容的保留（只拿掉標記，可以按「繼續」接著寫）。回傳有沒有改動
 */
function cleanInterrupted(chat) {
  let changed = false;
  for (let i = chat.messages.length - 1; i >= 0; i--) {
    const m = chat.messages[i];
    if (!m?.gen_pending) continue;
    delete m.gen_pending; changed = true;
    if (String(m.content || '').trim()) continue;
    if (Array.isArray(m.swipes) && m.swipes.length > 1) {
      // 重新生成留下的空白版本：拿掉它（各版本的思考、耗時、狀態一起），回到上一個版本
      const k = Math.min(Math.max(0, m.swipe_id ?? m.swipes.length - 1), m.swipes.length - 1);
      for (const key of ['swipes', 'swipe_reasoning', 'swipe_timing', 'swipe_status', 'swipe_raw']) if (Array.isArray(m[key]) && m[key].length > k) m[key].splice(k, 1);
      m.swipe_id = m.swipes.length - 1;
      m.content = String(m.swipes[m.swipe_id] ?? '');
      if (m.swipe_reasoning?.[m.swipe_id]) m.reasoning = m.swipe_reasoning[m.swipe_id]; else delete m.reasoning;
      if (m.swipe_timing?.[m.swipe_id]) m.timing = m.swipe_timing[m.swipe_id]; else delete m.timing;
    } else { chat.messages.splice(i, 1); shiftOnRemove(chat, i, 1); } // 新的一則還沒寫出任何字：整則拿掉
  }
  return changed;
}
/** 這個框刪除之後才出現的訊息（在框之後、時間比刪除晚）：還原會回到刪除當時，這些要先處理掉 */
const newerThan = (chat, d) => chat.messages.map((m, j) => j).filter(j => j >= d.i && (chat.messages[j].time || 0) > d.time);
function newChatFor(ownerKey, greetingIndex = 0, turnMode) {
  const owner = resolveOwner(ownerKey);
  const messages = openingMessages(owner, greetingIndex);
  // 一律以角色／世界名稱命名，同名也不加編號（對話清單用時間區分；之後可以改名）
  const chat = { title: owner.name, messages };
  // 固定這段對話的使用者設定檔：之後在設定頁切換，這段對話的名字（開場白已經寫進去了）也不會前後不一致
  const pid = store.activePersonaId();
  if (pid && store.getPersona(pid)) chat.persona_id = pid;
  if (owner.kind === 'world') chat.turn_mode = ['turns', 'narrator'].includes(turnMode) ? turnMode : owner.world.turn_mode;
  return store.saveChat(ownerKey, chat);
}

/** 世界書：全域啟用的＋各角色內嵌的＋各角色連結的（大世界會合併所有成員的） */
function booksFor(chars, settings) {
  const books = [];
  const ids = new Set(settings.world_ids || []);
  for (const ch of chars) {
    if (ch.data.character_book) books.push({ name: ch.data.name + '（內嵌）', ...ch.data.character_book, _key: 'emb:' + ch.id });
    for (const wid of ch.world_ids || []) ids.add(wid); // 角色連結的全域世界書（可以好幾本）
  }
  for (const id of ids) { try { books.push({ ...store.getWorld(id), _key: 'w:' + id }); } catch { /* 已刪除 */ } }
  return books;
}

// ---------- 生成（SSE 串流） ----------
const jobs = new Map(); // 進行中的生成，key = 角色/對話
const jobKey = (charId, chatId) => `${charId}/${chatId}`;
function attachListener(job, res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  job.listeners.add(res);
  res.on('close', () => job.listeners.delete(res)); // 只是離開頁面，不中斷生成
}
function stopJobs(pred) {
  for (const job of jobs.values()) if (pred(job)) { job.deleted = true; job.ac.abort(); }
}

/**
 * 送給 AI 的聊天紀錄：壓縮切點（memory_cut）之前的舊對話已經整理進記憶，不再送出原文；
 * limit > 0 時只取最近 limit 則（導演用）；exclude：正在生成的那一則
 */
function historyFor(chat, settings, { exclude = null, limit = 0 } = {}) {
  const cut = memoryCutIndex(chat, settings);
  // idx：在整段對話裡的位置（記憶庫的回想用來判斷條目的來源是不是還在聊天紀錄裡）
  let list = chat.messages.slice(cut).map((m, j) => [m, cut + j]).filter(([m]) => m !== exclude);
  if (limit > 0) list = list.slice(-limit);
  // greeting：開場白；cut：這個版本被截斷或按了停止（timing.cut）。寫作提醒量測上一則時用（lib/writing.js）
  return list.map(([m, idx]) => ({ role: m.role, content: stripThinkText(m.content), speaker: m.speaker, npc: m.npc, narration: m.narration, idx,
    ...(m.greeting ? { greeting: true } : {}), ...(m.timing?.cut ? { cut: true } : {}) }));
}
/**
 * 你這一側的一則訊息：一般（你的角色）、你扮演的 NPC（npc：名字）、或你寫的旁白（narration）。
 * 用到新的 NPC 名字時，順便加進這段對話的 NPC 名單
 */
function userMessage(chat, content, { npc, narration } = {}) {
  const m = { role: 'user', content, time: Date.now() };
  const name = cleanNpc(npc);
  if (name) {
    m.npc = name;
    if (!(chat.npcs || []).includes(name)) chat.npcs = [...(chat.npcs || []), name];
  } else if (narration) m.narration = true;
  return m;
}
/**
 * 每個版本各自的思考過程（和 swipes 一一對應）。舊訊息沒有這個欄位：原本的思考算在當時顯示的那個版本上
 */
function swipeReasoning(m) {
  const n = Array.isArray(m.swipes) ? m.swipes.length : 1;
  if (Array.isArray(m.swipe_reasoning)) return Array.from({ length: n }, (_, k) => m.swipe_reasoning[k] || '');
  return Array.from({ length: n }, (_, k) => (k === (m.swipe_id || 0) ? m.reasoning || '' : ''));
}
/** 這張卡（這個世界）有沒有用到狀態欄：有欄位或有表情圖。沒有時回覆裡的 <status>、<expression> 原樣保留 */
const ownerUsesStatus = owner => !!(owner.kind === 'world' ? owner.hasStatus() : hasStatusFields(owner.status) || owner.expressions.length);
/**
 * 狀態欄：模型回覆完成（或「繼續」接完）後，拿掉回覆裡的 <status>、<expression>（卡片有用到狀態欄時），
 * 解析出的狀態和上一份合併，存在這個版本（swipe_status，和 swipes 對齊）。模型漏寫或格式錯時這個版本存 null（面板沿用上一份）。
 * 大世界：發言的角色只收他自己的狀態與玩家狀態；旁白（含旁白統一模式）可以一次寫好幾個角色。
 * src：要解析標籤的原文（大世界先拿掉標籤、才截掉替別人寫的台詞，所以另外傳進來；沒給就用 target.content）
 */
function settleStatus(owner, chat, target, prefix = '', src = target.content) {
  if (!chat.messages.includes(target)) return; // 沒產生內容、已經撤銷的不處理
  const userName = owner.settings.user_name || '';
  let r;
  if (owner.kind === 'world') {
    const self = owner.members.some(m => m.id === target.speaker) ? target.speaker : null;
    r = applyWorldReplyStatus(src, owner.status, owner.current(chat.messages, target), { members: owner.members.map(m => ({ id: m.id, name: m.card.name, exprs: m.exprs })), self, userName });
  } else r = applyReplyStatus(src, owner.status, currentStatus(chat.messages, target), { charName: owner.name, userName }, owner.expressions);
  const { status } = r;
  // 這張卡（這個世界）沒有狀態欄也沒有表情圖時不拿掉標籤：很多卡片自己會叫模型寫 <status>，那是正文的一部分
  const has = ownerUsesStatus(owner);
  if (has) {
    const text = extractTags(target.content).text;
    if (text !== target.content) {
      target.content = text;
      if (target.swipes) target.swipes[target.swipe_id ?? 0] = text;
    }
    // 詞彙替換前的原文也拿掉標籤（「看原文」只看正文）
    const k = target.swipe_id || 0;
    if (Array.isArray(target.swipe_raw) && target.swipe_raw[k]) target.swipe_raw[k] = extractTags(target.swipe_raw[k]).text;
  }
  if (!has && !Array.isArray(target.swipe_status)) return;
  const arr = swipeStatus(target);
  // 「繼續」：前半段的標籤已經拿掉了，接著寫的部分沒有新的狀態時，保留這個版本原本的狀態
  if (status || !prefix) arr[target.swipe_id || 0] = status;
  target.swipe_status = arr;
}
/**
 * 組提示詞時的參數：狀態欄的目前狀態（不算正在生成的那一則）、大世界的在場角色（旁白的狀態說明只列在場的）、
 * 這段對話的記憶庫（回想用）
 */
const statusOpts = (owner, chat, exclude = null) => ({ status: owner.current(chat.messages, exclude), present: Array.isArray(chat.present) ? chat.present : null,
  archive: Array.isArray(chat.memory_archive) ? chat.memory_archive : null });
/**
 * 生成完成：這次的思考過程記在目前的版本上。這次沒有思考（例如換成不會思考的模型）就清掉；
 * 「繼續」時（prefix）前半段已經有思考，這次沒有就保留原本的
 */
function setReasoning(m, reasoning, prefix) {
  if (reasoning) m.reasoning = prefix && m.reasoning ? `${m.reasoning}\n${reasoning}` : reasoning;
  else if (!prefix) delete m.reasoning;
  if (Array.isArray(m.swipe_reasoning)) m.swipe_reasoning[m.swipe_id || 0] = m.reasoning || '';
}
/** 每個版本各自的回應耗時（和 swipes 一一對應）。舊訊息沒有這個欄位：原本的耗時算在當時顯示的那個版本上 */
function swipeTiming(m) {
  const n = Array.isArray(m.swipes) ? m.swipes.length : 1;
  if (Array.isArray(m.swipe_timing)) return Array.from({ length: n }, (_, k) => m.swipe_timing[k] || null);
  return Array.from({ length: n }, (_, k) => (k === (m.swipe_id || 0) ? m.timing || null : null));
}
/**
 * 回應耗時（毫秒）記在目前的版本上：first＝送出到第一個字（含思考）、total＝到回應結束、
 * director＝這一輪導演規劃花的時間、tps＝輸出速度（tokens／秒，供應商有回報輸出量時）。
 * 「繼續」時累加在原本的耗時上
 */
function setTiming(m, t, prefix) {
  if (prefix && m.timing) t = { ...m.timing, total: (m.timing.total || 0) + t.total, ...(t.tps ? { tps: t.tps } : {}) };
  m.timing = t;
  if (Array.isArray(m.swipe_timing)) m.swipe_timing[m.swipe_id || 0] = t;
}
/**
 * 這個版本有沒有寫完：撞到最大回應 tokens、按了停止或出錯時記 timing.cut（跟著版本走，切換、刪除版本都不用另外處理）。
 * 寫作提醒看到上一則有這個標記，就不說「上一則太短」；按「繼續」寫完時拿掉
 */
function setCut(m, cut) {
  if (!m.timing) return;
  const t = { ...m.timing };
  if (cut) t.cut = true; else delete t.cut;
  m.timing = t;
  if (Array.isArray(m.swipe_timing)) m.swipe_timing[m.swipe_id || 0] = t;
}
/**
 * 詞彙替換（設定 text_replacements）：只換這次新寫的 text，不換 prefix（按「繼續」時前面已經換過，再換一次會變成「微微笑」）。
 * 有替換時，替換前的原文存在 swipe_raw（和 swipes 對齊；沒有替換的版本是空的），「看原文」用；
 * 次數記在 timing.replaced（跟著版本走，「繼續」時累加）。回傳替換後的 text
 */
function replaceWords(settings, m, prefix, text) {
  const k = m.swipe_id || 0;
  const oldRaw = prefix && Array.isArray(m.swipe_raw) ? m.swipe_raw[k] || '' : '';
  const { text: out, count } = writing.applyReplacements(text, writing.parseReplacements(settings.text_replacements));
  const n = Array.isArray(m.swipes) ? m.swipes.length : 1;
  const raws = Array.from({ length: n }, (_, j) => (Array.isArray(m.swipe_raw) && typeof m.swipe_raw[j] === 'string' ? m.swipe_raw[j] : ''));
  // 前半段換過（oldRaw）：原文接上這次寫的；前半段沒換過、這次才換：原文＝前半段＋這次的原文；都沒換：這個版本沒有原文
  raws[k] = count || oldRaw ? (oldRaw || prefix) + text : '';
  if (raws.some(Boolean)) m.swipe_raw = raws; else delete m.swipe_raw;
  if (count && m.timing) {
    m.timing = { ...m.timing, replaced: (m.timing.replaced || 0) + count };
    if (Array.isArray(m.swipe_timing)) m.swipe_timing[k] = m.timing;
  }
  return out;
}
/**
 * 編輯訊息時：版本的內容改了，替換前的原文就對不上了，拿掉；畫面送來的原文只認伺服器原本存的（不能從外面塞原文進來）
 */
function keepRaw(old, m) {
  if (!Array.isArray(m.swipe_raw)) return;
  const n = Array.isArray(m.swipes) ? m.swipes.length : 1;
  const text = (x, j) => (Array.isArray(x?.swipes) ? x.swipes[j] : j === (x?.swipe_id || 0) ? x?.content : undefined);
  const raws = Array.from({ length: n }, (_, j) => {
    const r = m.swipe_raw[j];
    return typeof r === 'string' && r && Array.isArray(old?.swipe_raw) && old.swipe_raw[j] === r && text(old, j) === text(m, j) ? r : '';
  });
  if (raws.some(Boolean)) m.swipe_raw = raws; else delete m.swipe_raw;
}
/** 你扮演的 NPC 名稱：只留可以用的名字（太長截斷、去掉換行） */
const cleanNpc = n => (typeof n === 'string' ? n.replace(/[\r\n]+/g, ' ').trim().slice(0, 40) : '');
/** 這段對話裡你扮演的 NPC：對話設定的名單＋訊息裡用過的 */
const chatNpcs = chat => [...new Set([...(chat.npcs || []), ...chat.messages.map(m => m.npc)].map(cleanNpc).filter(Boolean))];
/**
 * 累加實際用掉的 token（供應商有回報時）。b 是一次呼叫的用量（沒有 calls，算 1 次），
 * 或是已經累計過的用量（有 calls）
 */
const sumUsage = (a, b) => ({ input: (a?.input || 0) + (b?.input || 0), output: (a?.output || 0) + (b?.output || 0), calls: (a?.calls || 0) + (b?.calls ?? 1) });

async function handleGenerate(req, res) {
  const body = await readJsonBody(req);
  const { char_id, chat_id, mode = 'normal', user_message, speaker: forced, interrupt, npc, narration } = body;
  const bad = msg => Object.assign(new Error(msg), { status: 400 });
  if (user_message != null && typeof user_message !== 'string') throw bad('user_message 要是文字');
  if (!['normal', 'regenerate', 'continue'].includes(mode)) throw bad('mode 只能是 normal、regenerate 或 continue');
  if (forced != null && typeof forced !== 'string') throw bad('speaker 要是文字');
  if (jobs.has(jobKey(char_id, chat_id))) throw Object.assign(new Error('這段對話還在生成中，請等它完成或按「停止」'), { status: 409 });
  const owner = resolveOwner(char_id); // char_id 也可以是大世界的 world-<id>
  const chat = store.getChat(char_id, chat_id);
  const cleaned = cleanInterrupted(chat); // 上次生成到一半伺服器被強制結束留下的空白回覆（下面第一次存檔時一起寫回）
  // 生成結束時只送回這一則之後的訊息（之前的訊息生成期間不會變；清掉中斷的空白回覆時整段送回）
  const deltaFrom = cleaned ? 0 : Math.max(0, chat.messages.length - 1);
  const settings = owner.settings;
  applyChatSettings(owner, chat); // 這段對話專屬的設定（聊天紀錄上限、玩家名字與人設、停用的世界書…）
  const world = chatWorld(owner, chat);
  // 大世界的「輪流發言」模式：每段對話可以各自設定，沒設定就跟隨世界
  const turns = !!world && (chat.turn_mode || world.turn_mode) === 'turns';
  // 指定發言者：只能是旁白或這個世界的成員（不然不存在的 ID 會被當成角色存進訊息、加進在場名單）
  if (turns && forced && forced !== NARRATOR && !owner.members.some(m => m.id === forced)) throw bad('找不到這位發言的角色');

  const addedNpcs = new Set(); // 這次送出時新加進名單的 NPC
  if (mode === 'normal' && user_message && user_message.trim()) {
    const before = new Set(chat.npcs || []);
    chat.messages.push(userMessage(chat, user_message, { npc, narration })); // 也可以用你扮演的 NPC、或你寫的旁白的身分
    for (const n of chat.npcs || []) if (!before.has(n)) addedNpcs.add(n);
    applyChatSettings(owner, chat); // 新的 NPC 也要放進提示詞的說明
  }

  // 生成在背景進行：瀏覽器離開這段對話（切到首頁、設定、其他對話）不會中斷，
  // 只有按「停止」或刪除對話才會中斷；回到這段對話時可以重新接上串流
  const job = { char_id, chat_id, info: null, message_index: -1, speaker: null, prefix: '', text: '', reasoning: '', listeners: new Set(), ac: new AbortController(), deleted: false };
  job.done = new Promise(r => { job.resolveDone = r; }); // 結束伺服器前要等它存完
  jobs.set(jobKey(char_id, chat_id), job);
  const emit = obj => { for (const r of job.listeners) r.write(`data: ${JSON.stringify(obj)}\n\n`); };
  try { attachListener(job, res); } catch (e) { jobs.delete(jobKey(char_id, chat_id)); throw e; }

  // 存檔：保留生成期間改過的名稱、記憶與對話設定（生成中也可以在「對話設定」修改，不能被生成蓋回舊的）
  // 對話檔很長時，每次存檔都重讀、解析整個檔案很浪費：記下自己上次寫入後的檔案狀態（修改時間與大小），
  // 沒有變（這段時間沒有別人改過）就直接用記憶體裡的，不用重讀
  let lastWrite = null;
  const save = () => {
    if (job.deleted) return false;
    const st = store.chatStat(char_id, chat_id);
    if (!st || !lastWrite || st.mtimeMs !== lastWrite.mtimeMs || st.size !== lastWrite.size) {
      // 只有檔案真的不在了才當成「對話已被刪除」；暫時被鎖住會重試，還是讀不到就丟出錯誤（畫面會顯示，不會默默沒存到）
      const fresh = store.readChatForSave(char_id, chat_id);
      if (!fresh) return false; // 對話已被刪除
      chat.title = fresh.title;
      for (const k of MEMORY_KEYS) chat[k] = fresh[k];
      for (const k of CHAT_SETTING_KEYS) { if (k in fresh) chat[k] = fresh[k]; else delete chat[k]; }
      if ('deleted' in fresh) chat.deleted = fresh.deleted; else delete chat.deleted; // 背景重新整理記憶會改到它
      // 用量：以檔案裡的為準（背景整理記憶也會累加）
      chat.usage = fresh.usage;
    }
    // 這次送出時用到的新 NPC 名字要留著（讀回的名單可能還沒有它）
    if (addedNpcs.size) chat.npcs = [...new Set([...(chat.npcs || []), ...addedNpcs])];
    // 再加上這次還沒存的用量
    if (pendingUsage) chat.usage = sumUsage(chat.usage, pendingUsage);
    pendingUsage = null;
    store.saveChat(char_id, chat);
    lastWrite = store.chatStat(char_id, chat_id);
    return true;
  };
  /** 生成結束時送回畫面的對話：訊息只帶 deltaFrom 之後的（長對話不用整段送來送去），其他欄位照常 */
  const chatOut = () => {
    const { messages, ...meta } = chat;
    return { ...meta, msg_ver: msgVer(chat), messages_from: deltaFrom, messages_len: messages.length, messages_tail: messages.slice(deltaFrom) };
  };
  let pendingUsage = null;
  const finalize = (target, prefix, text) => {
    delete target.gen_pending; // 生成結束（完成、停止或出錯）：不再是「生成到一半」
    text = replaceWords(settings, target, prefix, text); // 詞彙替換（正常結束、停止或出錯都在這裡做）
    target.content = prefix + text;
    // 「繼續」接著寫的是畫面上這個版本：編輯前的「最初版」接不上新寫的部分，切回去會把接著寫的內容弄丟，所以拿掉這個版本的編輯紀錄
    if (prefix && text && target.edits && typeof target.edits === 'object') {
      delete target.edits[target.swipe_id || 0];
      if (!Object.keys(target.edits).length) delete target.edits;
    }
    if (target.swipes) target.swipes[target.swipe_id ?? 0] = target.content;
    target.time = Date.now();
    if (!target.content.trim() && !prefix) {
      // 沒產生任何內容：撤銷這次的空白訊息
      if (target.swipes && target.swipes.length > 1) {
        target.swipes.pop(); target.swipe_id = target.swipes.length - 1; target.content = target.swipes[target.swipe_id];
        if (Array.isArray(target.swipe_status)) target.swipe_status.length = target.swipes.length;
        if (Array.isArray(target.swipe_raw)) target.swipe_raw.length = target.swipes.length;
      }
      else chat.messages.splice(chat.messages.indexOf(target), 1);
    }
  };

  /** 呼叫 AI：連線失敗會自動重試（通知畫面），並累計這段對話實際用掉的 token */
  const callAI = async opts => {
    const r = await streamChat({ signal: job.ac.signal, onRetry: info => { job.retry = info; emit({ type: 'retry', ...info }); }, ...opts });
    job.retry = null;
    if (r.usage) pendingUsage = sumUsage(pendingUsage, r.usage);
    return r;
  };

  /** 記下這次呼叫的耗時（中斷時也記：到按下停止為止）；導演規劃的時間算在這一輪第一位發言的角色上 */
  let directorMs = 0;
  const recordTiming = (target, prefix, usage) => {
    if (job.t0 == null) return;
    const end = performance.now();
    const t = { first: Math.round((job.tFirst ?? end) - job.t0), total: Math.round(end - job.t0) };
    const gen = (end - (job.tFirst ?? end)) / 1000;
    if (usage?.output > 0 && gen >= 0.2) t.tps = Math.round(usage.output / gen * 10) / 10;
    if (directorMs) { t.director = directorMs; directorMs = 0; }
    setTiming(target, t, prefix);
    job.t0 = null;
  };
  let first = true, lastResult = null, current = null;
  /** 生成一則訊息到 target（speaker：大世界輪流發言時由誰說；note：插話之類的額外指示） */
  const generateInto = async (target, prefix, speaker, note) => {
    current = { target, prefix };
    const history = historyFor(chat, settings, { exclude: prefix ? null : target });
    // 狀態欄：目前狀態不算正在生成的這一則（重新生成時是前一份狀態）
    const { messages, info } = owner.build(history, chat.memory, turns || speaker ? { speaker, note } : null, { ...statusOpts(owner, chat, target), continuing: !!prefix });
    delete info.history_tokens; // 只有壓縮時用得到，不用送給畫面
    info.memory_cut = memoryCutIndex(chat, settings); // 已經整理進記憶、這次沒有送出的舊訊息數
    const estimated = messages.reduce((s, m) => s + estimateTokens(m.content), 0);
    if (prefix) messages.push({ role: 'user', content: '[請直接從上一則回應中斷的地方接著寫下去，不要重複已經寫過的內容，也不要加任何說明]' });
    Object.assign(job, { info, message_index: chat.messages.indexOf(target), speaker: speaker || null, prefix, text: '', reasoning: '' });
    emit({ type: first ? 'start' : 'msg_start', info, message_index: job.message_index, speaker: job.speaker, message: target });
    first = false;
    job.t0 = performance.now(); job.tFirst = null;
    const mark = () => { if (job.tFirst == null) job.tFirst = performance.now(); };
    const result = await callAI({
      settings, messages,
      onText: t => { mark(); job.text += t; emit({ type: 'text', text: t }); },
      onReasoning: t => { mark(); job.reasoning += t; emit({ type: 'reasoning', text: t }); },
    });
    recordTiming(target, prefix, result.usage);
    setCut(target, ['length', 'max_tokens'].includes(result.stop_reason));
    if (result.usage) {
      target.usage = result.usage;
      // 校正 token 估算：記下「實際輸入 ÷ 估算值」（逐次平滑，避免單次異常值影響太大）
      if (result.usage.input > 0 && estimated > 200) {
        const r = Math.min(4, Math.max(0.25, result.usage.input / estimated));
        chat.token_ratio = Math.round((chat.token_ratio > 0 ? chat.token_ratio * 0.6 + r * 0.4 : r) * 1000) / 1000;
      }
    }
    setReasoning(target, result.reasoning, prefix);
    let text = job.text;
    // 狀態欄的標籤先拿掉再截斷：旁白的 <expression> 一行一個「角色名：表情」，會被當成替別人寫的台詞截掉
    const src = prefix + text;
    if (turns && speaker) text = cleanSpeakerText(ownerUsesStatus(owner) ? extractTags(text).text : text, owner.speakerName(speaker), owner.otherNames(speaker));
    finalize(target, prefix, text);
    settleStatus(owner, chat, target, prefix, src);
    // 先清掉 current 再存檔：存檔失敗時，下面的錯誤處理只要再存一次，不會把已經整理好的內容（拿掉標籤、截掉替別人寫的台詞）又用原文蓋回去
    current = null;
    save();
    emit({ type: 'msg_end', message_index: chat.messages.indexOf(target), message: target });
    lastResult = result;
    return result;
  };

  try {
    // 上下文壓縮：聊天紀錄超過門檻時，先把較舊的對話整理進記憶（通常生成完就已經在背景做好，這裡只是保險）
    const cut = planCompress(chat, owner);
    // 先存下你剛送出的訊息：要先壓縮或等導演規劃時（會等一陣子），切走再回來畫面上也看得到。
    // 其他情況下面馬上就會存一次（加上空白的回覆），不用多寫一次整個對話檔（長對話每次存檔都是整份重寫）
    if (cut || turns) save();
    if (cut) {
      job.phase = 'compress';
      emit({ type: 'compress', status: 'start' });
      try {
        const fresh = await compressChat(char_id, chat_id, cut);
        for (const k of MEMORY_KEYS) chat[k] = fresh[k];
        if (fresh.usage) chat.usage = fresh.usage;
      } catch (e) { console.warn('[compress]', e.message || e); } // 壓縮失敗：照舊送出（舊訊息依上下文長度裁掉）
      finally { job.phase = null; emit({ type: 'compress', status: 'done' }); }
    }
    const last = chat.messages[chat.messages.length - 1];
    // 大世界：在場角色對回目前的訊息（重新生成原本離場的那則時，他回到在場；刪掉後面的訊息時，回到那時候的狀態）
    if (turns) restorePresent(chat, mode === 'regenerate');
    if (mode === 'regenerate' && last && last.role === 'assistant') {
      // 重新生成：同一位發言者再說一次（新增一個版本）
      last.swipes = last.swipes && last.swipes.length ? last.swipes : [last.content];
      // 思考過程跟著各自的版本（換成不會思考的模型重新生成時，舊版本的思考不會殘留在新版本上）
      last.swipe_reasoning = swipeReasoning(last);
      last.swipe_timing = swipeTiming(last);
      // 狀態欄：每個版本各自的狀態（和 swipes 對齊），新版本先放 null（生成完再解析）
      const hadStatus = Array.isArray(last.swipe_status);
      if (hadStatus) last.swipe_status = swipeStatus(last);
      if (Array.isArray(last.swipe_raw)) last.swipe_raw = last.swipes.map((_, k) => last.swipe_raw[k] || '').concat(''); // 詞彙替換前的原文：新版本先空著
      last.swipes.push(''); last.swipe_reasoning.push(''); last.swipe_timing.push(null); if (hadStatus) last.swipe_status.push(null); last.swipe_id = last.swipes.length - 1; last.content = ''; delete last.reasoning; delete last.timing;
      last.gen_pending = true; // 伺服器中途被強制結束時，下次打開對話會拿掉這個空白的版本（cleanInterrupted）
      save();
      await generateInto(last, '', turns ? last.speaker || NARRATOR : null);
      if (turns && 'present_before' in last) { last.present_after = Array.isArray(chat.present) ? [...chat.present] : null; save(); } // 新版本沒有離場
    } else if (mode === 'continue' && last && last.role === 'assistant') {
      save();
      await generateInto(last, last.content, turns ? last.speaker || NARRATOR : null);
    } else if (!turns) {
      const target = { role: 'assistant', content: '', swipes: [''], swipe_id: 0, time: Date.now(), gen_pending: true };
      chat.messages.push(target); save();
      await generateInto(target, '', null);
    } else {
      // 輪流發言：先由「導演」規劃這一輪的方向與順序，再由角色一位一位依照自己的意圖演出（流程在 lib/turns.js）
      // 你這一側最近的發言（可能是你的角色、你扮演的 NPC、你寫的旁白，好幾則連在一起）：標上身分交給導演
      const msgs = chat.messages;
      let from = msgs.length;
      while (from > 0 && msgs[from - 1].role === 'user') from--;
      const recent = from < msgs.length ? msgs.slice(from) : [[...msgs].reverse().find(m => m.role === 'user')].filter(Boolean);
      const user = settings.user_name || 'User';
      const userAction = recent.map(m => (npcLabel(m, user) || (recent.length > 1 ? `${user}：` : '')) + stripThinkText(m.content)).join('\n').slice(0, 600);
      await playRound({
        chat, owner, world, forced, interrupt, save, emit,
        user, userAction, narration: recent.some(m => m.narration),
        aborted: () => job.ac.signal.aborted,
        speak: async (sp, note) => {
          // present_before：說話前誰在場（重新生成這則時回到這個狀態）
          const target = { role: 'assistant', content: '', swipes: [''], swipe_id: 0, time: Date.now(), speaker: sp, present_before: Array.isArray(chat.present) ? [...chat.present] : null, gen_pending: true };
          chat.messages.push(target); save();
          await generateInto(target, '', sp, note);
          return target;
        },
        // 導演：知道所有角色，只輸出這一輪的重點與「誰、依序、要做什麼」，不寫台詞；回應上限壓低，思考型模型不會想太久
        direct: async instr => {
          job.phase = 'director';
          emit({ type: 'director', status: 'planning' });
          // 導演讀取的聊天紀錄：可以只讀最近幾則（省 token），或和角色們完全相同（本機模型可以共用快取）
          const { messages } = owner.build(historyFor(chat, settings, { limit: Number(settings.director_history) || 0 }), chat.memory, { speaker: null, director: true }, statusOpts(owner, chat));
          messages.push({ role: 'user', content: instr });
          let out = '';
          const t0 = performance.now();
          try {
            // 交給輔助模型時先用它規劃；出錯時（有開的話）改用主模型再規劃一次（重來前清掉寫到一半的規劃）
            await withAux('director', settings, s => { out = ''; return callAI({ settings: directorSettings(s), messages, onText: t => { out += t; } }); }, job.ac.signal);
          } finally { job.phase = null; directorMs += Math.round(performance.now() - t0); }
          const raw = stripThinkText(out);
          job.plan = raw;
          emit({ type: 'director', status: 'done', plan: raw });
          return raw;
        },
      });
    }

    const result = lastResult || {};
    const truncated = ['length', 'max_tokens'].includes(result.stop_reason);
    let notice = null;
    // 這段對話自己設定了最大回應 tokens 時，要到「對話設定」調整
    const where = Number.isFinite(chat.max_tokens) ? '「對話設定」把「最大回應 tokens」' : '「設定」把「最大回應 tokens」';
    if (truncated && !job.text.trim()) {
      notice = result.reasoning
        ? `模型把 ${settings.max_tokens} tokens 全花在「思考」上，還沒開始回答就到上限了。請到${where}調高（建議 8192 以上），或把「思考程度」設低／關閉。`
        : `回應長度上限（${settings.max_tokens} tokens）太小，或本機模型載入時的上下文長度不足。請到${where}調高，並把「上下文長度」設成不超過模型實際載入的長度。`;
    } else if (truncated) notice = `回應達到長度上限，可按「繼續」接著寫，或到${where}調高。`;
    if (turns) save(); // 輪流發言：最後一位說完之後的在場狀態（present_after）在這裡一起存
    // 編輯過已經整理進記憶的訊息：這次生成完成後才從頭重新整理（之後要壓縮時會等它整理完再接著做）
    // 量很大（'ask'）時不會自動整理：照常檢查要不要壓縮（壓縮只整理還沒整理的部分）
    const resum = chat.memory_stale ? autoResummarize(char_id, chat_id, chat) : false;
    // 'cleared'（記憶已清空）也回 true：畫面會重新讀一次記憶（這裡的 chat 還是清空前的）
    const memory_updating = resum === true || resum === 'cleared' || maybeAutoCompress(char_id, chat_id, chat, owner);
    finish({ type: 'done', stop_reason: result.stop_reason, model: result.model, notice, chat: chatOut(), memory_updating });
  } catch (err) {
    // 中斷或錯誤：保留已經產生的部分
    let saveErr = null;
    try {
      if (current) {
        if (job.reasoning && !current.target.reasoning) setReasoning(current.target, job.reasoning, current.prefix);
        if (job.text || job.reasoning) { recordTiming(current.target, current.prefix, null); setCut(current.target, true); }
        finalize(current.target, current.prefix, job.text);
        settleStatus(owner, chat, current.target, current.prefix);
        save();
      } else save(); // 兩位角色之間中斷、導演規劃完才出錯：在場狀態、用量照樣記下來
    } catch (e) { saveErr = e; console.warn('[generate] 存檔失敗：', e.message || e); } // 存檔失敗也一定要結束這次生成，不然這段對話會一直卡在「生成中」
    if (job.ac.signal.aborted && !saveErr) finish({ type: 'done', stopped: true, chat: chatOut() });
    else {
      const msg = saveErr ? `存檔失敗（${saveErr.message || saveErr}），已產生的內容可能沒有存到；檔案可能被防毒軟體或雲端同步鎖住，請稍後再試`
        : err.code === 'chat_locked' ? '存檔時對話檔暫時被其他程式（防毒軟體、雲端同步）鎖住，已再試一次並存好。畫面上的內容如果有缺漏，請重新整理頁面'
        : err.message || String(err);
      if (!saveErr) console.warn('[generate]', msg);
      finish({ type: 'error', error: msg, chat: chatOut() });
    }
  }

  function finish(obj) {
    jobs.delete(jobKey(char_id, chat_id));
    try { emit(obj); for (const r of job.listeners) r.end(); } catch { /* 瀏覽器已經斷線 */ }
    job.listeners.clear();
    job.resolveDone();
  }
}

// ---------- 記憶（每段對話的劇情摘要＋重點） ----------
// memory_stale：已經整理進記憶的訊息被編輯過，記憶裡還是舊的內容；下次生成完成後在背景從頭重新整理（見 autoResummarize）
// memory_archive：記憶庫（一則一則的過去細節，對話提到關鍵字時才回想；見 lib/memory.js）
// memory_error：上次整理記憶失敗的時間與原因（記憶狀態指示用；下次整理成功、手動編輯或換回上一版時拿掉）
const MEMORY_KEYS = ['memory', 'memory_upto', 'memory_updated', 'memory_cut', 'memory_prev', 'memory_partial', 'memory_stale', 'memory_archive', 'memory_error'];
// 對話設定（只對這段對話有效）：生成中也可以修改，生成存檔時以檔案裡的為準
// 這段對話自己的生成參數（沒設定＝跟隨目前的模型設定）：上下文長度、創意發散度（Temperature）、最大回應 tokens
const CHAT_GEN_KEYS = ['context_tokens', 'temperature', 'max_tokens'];
const CHAT_SETTING_KEYS = ['history_cap', 'persona_id', 'user_name', 'user_persona', 'books_off', 'max_replies', 'npcs', 'think', 'reply_length', 'dialogue_ratio', ...CHAT_GEN_KEYS];
// 這段對話的思考檔位（沒有＝跟隨模型設定）；送出前依供應商換成各自的參數
// sim＝模擬思考：在提示詞最後要求先在 <thinking> 裡規劃再回覆，並主動關閉原生思考（避免兩種思考疊在一起）。
// 只「不指定」不夠：預設就會思考的模型（新版 Claude、Gemini 3、推理模型）照樣會思考。
// 關不掉的模型由各供應商的退回機制處理（Claude 改用最低 Effort；Gemini、OpenAI 相容被拒絕就拿掉參數）
const CHAT_THINK = ['off', 'low', 'medium', 'high', 'sim'];
function applyThink(s, lvl) {
  if (!CHAT_THINK.includes(lvl)) return;
  const p = s.provider;
  if (lvl === 'sim') {
    s.sim_think = true;
    if (p === 'anthropic') s.anthropic = { ...s.anthropic, thinking: 'off' };
    else s[p] = { ...s[p], reasoning_effort: 'none' };
    return;
  }
  if (p === 'anthropic') s.anthropic = { ...s.anthropic, ...(lvl === 'off' ? { thinking: 'off' } : { thinking: 'on', effort: lvl }) };
  else s[p] = { ...s[p], reasoning_effort: lvl === 'off' ? 'none' : lvl };
}
const memJobs = new Map(); // 正在整理記憶的對話
const stripThinkText = s => stripThink(s).trim();

/**
 * 請 AI 把「目前的記憶」和尚未整理的訊息合併成新的記憶。
 * full = true 時從頭重新整理。訊息太多時會分段處理，每段完成就存檔。
 */
async function summarizeChat(charId, chatId, { full = false, until = Infinity, start = 0 } = {}) {
  const key = jobKey(charId, chatId);
  const running = memJobs.get(key);
  if (running) {
    // 已經在整理：涵蓋得到這次要的範圍就直接用它的結果；否則（例如背景壓縮只整理到切點，你按了「全部重新整理」）等它做完再整理一次
    // start（只整理近期）也要一起帶過去：漏掉的話，你選的「只整理近期」會變成全部整理
    if ((running.full || !full) && until <= running.until && !start) return running.promise;
    return running.promise.catch(() => {}).then(() => summarizeChat(charId, chatId, { full, until, start }));
  }
  const ac = new AbortController(); // 還原備份、刪除對話時中止，避免把舊記憶寫回去
  const run = (async () => {
    const owner = resolveOwner(charId); // 角色或大世界都有自己的對話記憶
    const settings = owner.settings;
    let chat = store.getChat(charId, chatId);
    applyChatSettings(owner, chat); // 這段對話自己的玩家名字
    const ctx = { char: owner.name, user: settings.user_name || 'User' };
    const msgs = chat.messages;
    // start：只整理近期（記憶視窗選的）：更早還沒整理的訊息跳過，不進記憶
    let upto = Math.max(full ? 0 : Math.min(chat.memory_upto || 0, msgs.length), Math.min(start, msgs.length));
    let memory = full ? '' : chat.memory || '';
    // 壓縮時只需要整理到切點；刪除訊息後自動從頭重新整理時，只整理到原本的進度
    const stop = Math.min(until, msgs.length);
    if (upto >= stop) return chat;
    // 全部重新整理會取代目前的記憶：先留一版，可以「換回上一版」
    // 上一次從頭整理到一半被中斷（memory_partial，例如連續刪了好幾則、每次都重新開始）：目前的記憶只是半成品，
    // 「上一版」要留住中斷前的那份，不能被半成品蓋掉
    const before = full && chat.memory?.trim() && !chat.memory_partial ? memorySnapshot(chat) : null;
    // 記憶庫：記錄員同一次呼叫另外寫出這一段的條目（關閉記憶庫時不要求，輸出整段就是記憶，和以前一樣）。
    // 全部重新整理：自動產生的條目從頭重建，手動新增或改過的（manual）保留
    const useArchive = settings.archive_enabled !== false;
    const names = [ctx.char, ctx.user, ...(owner.members || []).map(m => m.card.name)];
    let rebuilt = full && useArchive ? (chat.memory_archive || []).filter(e => e.manual) : null;

    const system = substitute(settings.memory_prompt || store.DEFAULT_SETTINGS.memory_prompt, ctx);
    // 每段送出的對話量：上下文長度扣掉回應、記憶與指令
    const chunkBudget = memoryChunkBudget(settings, estimateTokens(memory), estimateTokens(system));
    while (upto < stop) {
      const lines = [];
      let used = 0, end = upto;
      for (; end < stop; end++) {
        const m = msgs[end];
        // 大世界輪流發言時標上各自的名字
        // 你扮演的 NPC、你寫的旁白：標上身分，記錄員才不會把 NPC 的話記成 {{user}} 的
        const lbl = m.role === 'user' ? npcLabel(m, ctx.user) : '';
        const who = m.role === 'user' ? ctx.user : m.speaker && owner.speakerName ? owner.speakerName(m.speaker) : ctx.char;
        const line = lbl ? `${lbl}${stripThinkText(m.content)}` : `${who}：${stripThinkText(m.content)}`;
        const t = estimateTokens(line);
        if (used + t > chunkBudget && lines.length) break;
        used += t; lines.push(line);
      }
      const npcNote = settings.chat_npcs.length || settings.chat_narration
        ? `\n\n註：標註「（NPC，由${ctx.user}扮演）」的發言屬於那位 NPC，不是 ${ctx.user} 本人說的，相關資訊請歸到角色與關係，不要寫進 ${ctx.user} 的設定；標註「（旁白，由${ctx.user}撰寫）」的是場景描述。` : '';
      const user = `[目前的記憶]\n${memory.trim() || '（尚無）'}\n\n[新的對話內容]\n${lines.join('\n\n')}${npcNote}\n\n請輸出整合後的完整記憶。`
        + (useArchive ? '\n\n' + memlib.archiveNote(names) : '') // 記憶庫的格式說明（程式附加，改過記錄員提示詞照樣能用）
        + (languageNote(settings) ? '\n\n' + languageNote(settings) : ''); // 對話語言的提醒放在最後
      const aborted = () => Object.assign(new Error('已中止整理記憶（對話被清空、刪除訊息、刪除或還原）'), { status: 409 });
      // 交給輔助模型時先用它整理；出錯、被截斷或沒照格式寫完時（有開的話）改用主模型再整理一次
      let usage = null;
      const { out, entries } = await withAux('memory', settings, async (s, aux) => {
        let out = '';
        const r = await streamChat({ signal: ac.signal, settings: { ...s, temperature: 0.3 }, messages: [{ role: 'system', content: system }, { role: 'user', content: user }], onText: t => { out += t; } })
          .catch(e => { throw ac.signal.aborted ? aborted() : e; });
        if (ac.signal.aborted) throw aborted();
        if (r.usage) usage = sumUsage(usage, r.usage); // 輔助模型失敗、改用主模型時，兩次的用量都算
        out = stripThinkText(out);
        const truncated = ['length', 'max_tokens'].includes(r.stop_reason);
        let entries = [], complete = !truncated;
        if (useArchive) {
          const parsed = memlib.parseRecorderOutput(out, { names, common: owner.settingText(), truncated });
          out = parsed.memory; entries = memlib.autoEntries(parsed.entries, upto, end); complete = parsed.complete;
        }
        if (!out) throw new Error('AI 沒有回傳記憶內容，請稍後再試，或檢查「最大回應 tokens」是否太小');
        // 回覆被截斷、記憶沒寫完：不能拿半截的記憶取代原本的（進度也不前進），這次的結果放棄
        if (!complete) {
          const where = aux ? `「設定 → API 設定」把模型設定檔「${aux.name}」的「最大回應 tokens」`
            : Number.isFinite(chat.max_tokens) ? '「對話設定」把「最大回應 tokens」' : '「設定」把「最大回應 tokens」';
          throw new Error(`整理記憶的回覆達到長度上限（${s.max_tokens} tokens）被截斷，記憶沒有寫完。為了不讓殘缺的內容蓋掉原本的記憶，這次的結果沒有存。請到${where}調高後再整理一次`);
        }
        return { out, entries };
      }, ac.signal);
      // 只更新記憶欄位與用量，不動到訊息（生成或編輯可能同時進行）
      chat = store.getChat(charId, chatId);
      // 整理期間這一段的訊息被清空、刪除或改動（任何一則對不上，包括中間的）：這次的結果對不上，放棄不存
      const changed = (a, b) => !b || a.time !== b.time || a.content !== b.content;
      if (msgs.slice(upto, end).some((m, k) => changed(m, chat.messages[upto + k])))
        throw Object.assign(new Error('整理記憶期間對話內容有變動（清空、刪除或修改訊息），這次的整理結果已放棄，請重新整理'), { status: 409 });
      memory = out; upto = end;
      if (before) chat.memory_prev = before; // 每段都一樣：整理到一半中斷也留得住
      // 全部重新整理：刪掉的訊息不在新的記憶裡了，之後還原時要當成沒整理過
      if (full) {
        for (const d of chat.deleted || []) d.mem = d.cut = 0;
        if (upto < stop) chat.memory_partial = true; else { delete chat.memory_partial; delete chat.memory_stale; } // 從頭整理完：編輯過的內容也已經在記憶裡
      }
      chat.memory = memory; chat.memory_upto = upto; chat.memory_updated = Date.now();
      delete chat.memory_error; // 整理成功：之前的失敗紀錄拿掉（記憶狀態指示不再顯示失敗）
      // 記憶庫：這一段的條目接在後面（到上限就不再新增）。全部重新整理時以重建中的那份為準（第一段就換掉舊的自動條目）
      const baseArc = rebuilt || chat.memory_archive || [];
      const add = entries.slice(0, Math.max(0, memlib.ARCHIVE_MAX - baseArc.length));
      if (rebuilt) rebuilt = [...rebuilt, ...add];
      if (rebuilt || add.length) chat.memory_archive = memlib.sortArchive(rebuilt || [...baseArc, ...add]);
      if (usage) chat.usage = sumUsage(chat.usage, usage);
      chat = store.saveChat(charId, chat);
    }
    return chat;
  })().catch(e => {
    // 失敗（中止、對話內容有變動的除外）：記在對話裡，畫面上的記憶狀態指示顯示「整理失敗」，
    // 背景整理失敗時你才看得到（以前只印在伺服器記錄裡）。下次整理成功就拿掉
    if (!ac.signal.aborted && e?.status !== 409) {
      try {
        const c = store.getChat(charId, chatId);
        c.memory_error = { time: Date.now(), message: String(e?.message || e).slice(0, 500), full: !!full };
        store.saveChat(charId, c, { touch: false });
      } catch { /* 對話已經不在：不用記 */ }
    }
    throw e;
  }).finally(() => memJobs.delete(key));
  memJobs.set(key, { promise: run, ac, full, until });
  return run;
}
/**
 * 已經整理進記憶的訊息被刪掉（或放回記憶裡沒有的訊息、或被編輯過）：記憶的文字不會自己跟著改，
 * 在背景從頭重新整理到原本的進度（整理前的記憶留成「上一版」，可以換回來）。
 * 刪除、還原時馬上整理；編輯只先記下 memory_stale，等下次生成完成才整理（改錯字時不用每改一次就整理一次）。
 * 記憶關閉、關閉自動整理、還沒有記憶時不整理。回傳 true＝開始整理、'cleared'＝整理過的訊息全刪了、記憶已清空、
 * 'ask'＝要呼叫很多次 API，沒有自動整理（記成待重新整理，讓你決定）、false＝沒動
 */
function autoResummarize(charId, chatId, chat) {
  const owner = resolveOwner(charId);
  const s = owner.settings;
  if (!s.memory_enabled || !s.memory_auto || !chat.memory?.trim()) return false;
  const until = chat.memory_upto || 0;
  if (!until) {
    // 整理過的訊息全刪了：沒有東西可以整理，記憶清空（原本的留成上一版）；記憶庫只留手動新增或改過的條目
    const c = store.getChat(charId, chatId);
    keepMemoryPrev(c); c.memory = ''; c.memory_upto = 0; c.memory_cut = 0; c.memory_updated = Date.now(); delete c.memory_partial; delete c.memory_stale;
    if (c.memory_archive) c.memory_archive = c.memory_archive.filter(e => e.manual);
    for (const d of c.deleted || []) d.mem = d.cut = 0;
    store.saveChat(charId, c, { touch: false });
    return 'cleared';
  }
  // 從頭整理要呼叫很多次 API（長對話、匯入的對話）：不在背景自動花這筆錢。
  // 記成「記憶待重新整理」（memory_stale），畫面上的記憶狀態指示會提醒，由你在記憶視窗看過估算再決定
  const c = store.getChat(charId, chatId);
  applyChatSettings(owner, c); // 這段對話自己的上下文長度、回應長度
  const plan = summarizePlan(owner, c, 0, Math.min(until, c.messages.length), '');
  if (plan.all.chunks >= IMPORT_ASK_CHUNKS) {
    if (!c.memory_stale) { c.memory_stale = true; store.saveChat(charId, c, { touch: false }); }
    return 'ask';
  }
  summarizeChat(charId, chatId, { full: true, until }).catch(e => console.warn('[memory]', e.message || e));
  return true;
}
/**
 * 輔助模型（設定 → API 設定 → 輔助模型）：這項工作（task＝'director'／'memory'／'organize'）交給輔助模型時，先用它呼叫；
 * 出錯（被中止的除外）時，有開「改用主模型再試一次」就換主模型再呼叫一次，沒開就把錯誤加上輔助模型的名字丟出去。
 * call(settings, aux)：aux 是 { id, name }（主模型時是 null），回傳結果或丟出錯誤
 */
async function withAux(task, main, call, signal) {
  const aux = auxFor(main, task);
  if (!aux) return call(main, null);
  try { const r = await call(aux, aux._aux); auxDown.delete(aux._aux.id); return r; } catch (e) {
    if (signal?.aborted || e?.name === 'AbortError' || e?.status === 409) throw e; // 中止、對話被改動：換模型也沒用
    const msg = `輔助模型「${aux._aux.name}」${String(e?.message || e)}`;
    if (!store.getSettings().aux_fallback) { if (e instanceof Error) e.message = msg; throw e; }
    markAuxDown(aux, msg);
    return call(main, null);
  }
}
/**
 * 輔助模型出錯、改用主模型之後：這段時間內直接用主模型，不再每次都先等輔助模型失敗
 * （例如本機的 LM Studio 沒開時，大世界每一輪的導演規劃都要先連線失敗一次）。
 * 改設定（儲存設定、切換或刪除模型設定檔、改金鑰）時清掉，馬上再試輔助模型
 */
const AUX_COOLDOWN_MS = 5 * 60 * 1000;
const auxDown = new Map(); // 設定檔 id → 到什麼時候之前不用它
function markAuxDown(aux, msg) {
  auxDown.set(aux._aux.id, Date.now() + AUX_COOLDOWN_MS);
  console.warn('[aux]', msg, `→ 改用主模型再試一次（之後 ${AUX_COOLDOWN_MS / 60000} 分鐘內直接用主模型）`);
}
/**
 * 這項工作要用的輔助模型設定（沒有交給輔助模型、或剛失敗過還在等待時間內：null＝用主模型）。
 * 出錯會改用主模型時，輔助模型不自己重試（自動重試要等 2、4… 秒，不如直接換主模型）
 */
function auxFor(main, task) {
  const aux = store.auxSettings(main, task);
  if (!aux) return null;
  const fallback = !!store.getSettings().aux_fallback;
  if (fallback && (auxDown.get(aux._aux.id) || 0) > Date.now()) return null;
  return fallback ? { ...aux, retry_max: 0 } : aux;
}
/**
 * 整理記憶每段送出的對話量（tokens）：上下文長度扣掉回應、記憶與指令。
 * 交給輔助模型時照它的上下文長度；失敗會改用主模型再試時取兩者較小的（換主模型時同一段也放得下）
 */
function memoryChunkBudget(settings, memTokens, sysTokens) {
  const one = s => Math.max(1500, (s.context_tokens || 8000) - (s.max_tokens || 1024) - memTokens - sysTokens - 800);
  const aux = auxFor(settings, 'memory');
  if (!aux) return one(settings);
  return store.getSettings().aux_fallback ? Math.min(one(aux), one(settings)) : one(aux);
}
/**
 * 導演呼叫 AI 用的設定：固定溫度；回應上限壓低（只寫規劃）。
 * 有設定思考程度時（思考型模型），思考也算在上限裡：改用「低」思考程度、上限放寬到 6000，
 * 比較不會只想完就被截斷（規劃看不懂就只能改用規則挑選），思考的 token 也比較省
 */
const DIRECTOR_MAX_TOKENS_THINKING = 6000;
function directorSettings(settings) {
  const p = settings.provider;
  const key = p === 'anthropic' ? 'effort' : 'reasoning_effort';
  const cur = (settings[p] || {})[key];
  const thinking = !!cur && !['none', 'minimal'].includes(cur) && !(p === 'anthropic' && settings.anthropic?.thinking === 'off');
  const s = { ...settings, sim_think: false, temperature: DIRECTOR_TEMPERATURE, // 導演只寫規劃，不用模擬思考
    max_tokens: thinking ? DIRECTOR_MAX_TOKENS_THINKING : Math.min(settings.max_tokens || DIRECTOR_MAX_TOKENS, DIRECTOR_MAX_TOKENS) };
  if (thinking && cur !== 'low') s[p] = { ...settings[p], [key]: 'low' };
  return s;
}
/** 目前的記憶（含記憶庫）存成「上一版」的格式 */
function memorySnapshot(chat) {
  // archive 一律帶上（沒有記憶庫時是空的）：換回這一版時記憶庫也回到當時。舊版留下的上一版沒有 archive，換回時記憶庫不動
  return { text: chat.memory || '', upto: chat.memory_upto || 0, cut: chat.memory_cut || 0, time: chat.memory_updated || Date.now(),
    archive: structuredClone(chat.memory_archive || []) };
}
/** 記憶被取代前留一版（手動編輯、全部重新整理）；記憶與記憶庫都是空的就不留 */
function keepMemoryPrev(chat) {
  if (chat.memory?.trim() || chat.memory_archive?.length) chat.memory_prev = memorySnapshot(chat);
}
/** 中止背景整理記憶／壓縮，並等它們真的結束（還原備份、匯入、刪除對話前） */
async function stopMemoryJobs(pred = () => true) {
  const waits = [];
  for (const [key, job] of memJobs) if (pred(key)) { job.ac.abort(); waits.push(job.promise); }
  for (const [key, p] of compressJobs) if (pred(key)) waits.push(p);
  await Promise.allSettled(waits);
}
// ---------- 上下文壓縮：聊天紀錄快滿時，把較舊的一大批對話整理進記憶，再從提示詞移除 ----------
// 壓縮＝「整理記憶」＋「移動切點（memory_cut）」，一定一起發生：被移出的對話一定已經在記憶裡。
// 一次壓一大批（超過門檻才壓，壓到只剩保留比例），之後好一陣子提示詞開頭都不變，快取可以重用。
/** 這段對話的「實際用量 ÷ 估算值」比例，用來把上下文長度換算成估算值（沒有實際用量時是 1） */
const tokenScale = chat => (Number(chat.token_ratio) > 0 ? Number(chat.token_ratio) : 1);
/** 這段對話的聊天紀錄上限：對話設定有指定就用它（0 = 不限），否則用設定頁的預設（角色／大世界各自一個） */
function historyCap(owner, chat) {
  if (Number.isFinite(chat.history_cap) && chat.history_cap >= 0) return chat.history_cap;
  const key = owner.kind === 'world' ? 'history_cap_world' : 'history_cap_char';
  const v = Number(owner.settings[key] ?? store.DEFAULT_SETTINGS[key]);
  return v >= 0 ? v : 0;
}
/**
 * 組提示詞前套用這段對話專屬的設定（對話設定）：token 校正比例、聊天紀錄上限、
 * 這段對話的玩家名字與人設（沒填就用設定頁的）、停用的世界書
 */
function applyChatSettings(owner, chat) {
  const s = owner.settings;
  for (const k of CHAT_GEN_KEYS) if (Number.isFinite(chat[k])) s[k] = chat[k];
  applyThink(s, chat.think);
  writing.applyChatWriting(s, chat); // 這段對話的回覆長度、對白比例（沒指定＝跟隨設定頁）
  s.token_scale = tokenScale(chat);
  s.history_cap = historyCap(owner, chat);
  // 這段對話的你：名字用指定的使用者設定檔，否則用這段對話自訂的，都沒有就用設定頁的
  // 人設：這段對話自己的人設最優先（只換人設、不換名字，例如依世界觀改能力與外表），其次是設定檔的，最後是設定頁的
  const persona = chat.persona_id ? (s.personas || []).find(p => p.id === chat.persona_id) : null;
  if (persona) {
    s.user_name = owner.ctx.user = persona.user_name || s.user_name;
    s.user_persona = persona.user_persona || '';
  } else if (typeof chat.user_name === 'string' && chat.user_name.trim()) s.user_name = owner.ctx.user = chat.user_name.trim();
  if (typeof chat.user_persona === 'string' && chat.user_persona.trim()) s.user_persona = chat.user_persona;
  owner.booksOff.clear();
  for (const k of chat.books_off || []) owner.booksOff.add(k);
  // 你扮演的 NPC 與你寫的旁白（提示詞裡會加上說明，模型才不會替 NPC 說話、也不會當成你的角色說的）
  s.chat_npcs = chatNpcs(chat);
  s.chat_narration = chat.messages.some(m => m.role === 'user' && m.narration);
}
/** 大世界：這段對話的發言設定（對話設定可以另外指定每輪最多幾位角色接話） */
const chatWorld = (owner, chat) => (owner.kind !== 'world' ? null
  : Number.isInteger(chat.max_replies) ? { ...owner.world, max_replies: chat.max_replies } : owner.world);
/**
 * 需要壓縮時回傳新的切點（訊息索引），不需要時回傳 0。
 * 門檻一定低於 100%，所以聊天紀錄在被上下文裁掉之前就會先壓縮：被移出的對話一定已經整理進記憶
 */
function planCompress(chat, owner) {
  const settings = owner.settings;
  if (!settings.memory_enabled || !settings.memory_auto) return 0;
  applyChatSettings(owner, chat);
  const cut = memoryCutIndex(chat, settings);
  const msgs = chat.messages;
  if (msgs.length - cut < 4) return 0;
  const history = msgs.slice(cut).map((m, j) => ({ role: m.role, content: stripThinkText(m.content), speaker: m.speaker, idx: cut + j }));
  const turns = owner.kind === 'world' && (chat.turn_mode || owner.world.turn_mode) === 'turns' && owner.members.length;
  const { info } = owner.build(history, chat.memory, turns ? { speaker: owner.members[0].id } : null, statusOpts(owner, chat));
  const budget = info.history_budget, tokens = info.history_tokens;
  const total = tokens.reduce((s, t) => s + t, 0);
  const threshold = Math.min(95, Math.max(30, Number(settings.compress_threshold) || 70)) / 100;
  const keepRatio = Math.min(threshold - 0.1, Math.max(0.1, (Number(settings.compress_keep) || 35) / 100));
  if (!budget || total <= budget * threshold) return 0;
  // 從最新往回保留到「保留比例」為止，其餘的交給記憶；至少保留最後 2 則原文
  let i = tokens.length, acc = 0;
  while (i > 0 && acc + tokens[i - 1] <= budget * keepRatio) acc += tokens[--i];
  let target = cut + Math.min(i, tokens.length - 2);
  if (target <= cut) return 0;
  // 切在「你的發言」前面：不把一組你的發言和回應（大世界：一整輪的接話）拆開
  let aligned = 0;
  for (let k = target; k > cut; k--) if (msgs[k].role === 'user') { aligned = k; break; }
  if (!aligned) for (let k = target + 1; k < msgs.length - 1; k++) if (msgs[k].role === 'user') { aligned = k; break; }
  return aligned || target;
}
const compressJobs = new Map();
/** 壓縮到 newCut：還沒整理進記憶的部分先整理，再移動切點。回傳更新後的對話 */
function compressChat(charId, chatId, newCut) {
  const key = jobKey(charId, chatId);
  if (compressJobs.has(key)) return compressJobs.get(key);
  const run = (async () => {
    let chat = store.getChat(charId, chatId);
    if ((chat.memory_upto || 0) < newCut) chat = await summarizeChat(charId, chatId, { until: newCut });
    chat = store.getChat(charId, chatId); // 只改切點，不動到訊息（生成可能同時進行）
    if ((chat.memory_upto || 0) >= newCut && newCut > (chat.memory_cut || 0)) {
      chat.memory_cut = newCut;
      chat = store.saveChat(charId, chat);
    }
    return chat;
  })().finally(() => compressJobs.delete(key));
  compressJobs.set(key, run);
  return run;
}
/**
 * 匯入的長對話：送出前要先把多少舊訊息整理進記憶（只估算，不呼叫 API）。
 * 回傳 { cut, total, all, recent }：all＝從還沒整理的地方整理到切點；recent＝只整理切點前最近的一段（約 2 次呼叫的量，整段都在裡面時是 null）。
 * 各自是 { from, messages, chunks（呼叫次數）, tokens（輸入的估計量） }。
 * 不需要壓縮時回傳 null；ask = true 時，要整理的量不多（少於 IMPORT_ASK_CHUNKS 次呼叫）也回傳 null（不用問，照平常送出時整理）
 */
const IMPORT_ASK_CHUNKS = 3; // 整理要呼叫這麼多次以上，先問你要怎麼整理（匯入長對話、記憶視窗）
function importMemoryPlan(charId, chat, ask = false) {
  const owner = resolveOwner(charId);
  const cut = planCompress(chat, owner); // 也套用了這段對話自己的設定（上下文長度、回應長度）
  if (!cut) return null;
  const plan = summarizePlan(owner, chat, Math.min(chat.memory_upto || 0, cut), cut, '');
  if (ask && plan.all.chunks < IMPORT_ASK_CHUNKS) return null;
  return { cut, total: chat.messages.length, ...plan };
}
/**
 * 估算把 start～to（不含）的訊息整理進記憶要呼叫幾次、輸入多少 tokens（只估算，不呼叫 API）。
 * 和 summarizeChat 一樣的分段方式；owner.settings 要先套用這段對話自己的設定。memory：整理開始時已有的記憶。
 * 回傳 { all, recent }：all＝整段；recent＝只整理最近的一段（約 2 次呼叫的量；整段都在裡面時是 null）。
 * 各自是 { from, messages, chunks（呼叫次數）, tokens（輸入的估計量） }
 */
function summarizePlan(owner, chat, start, to, memory = '') {
  const s = owner.settings;
  const system = estimateTokens(substitute(s.memory_prompt || store.DEFAULT_SETTINGS.memory_prompt, owner.ctx));
  const mem = estimateTokens(memory);
  const chunkBudget = memoryChunkBudget(s, mem, system);
  const toks = chat.messages.map((m, i) => (i >= start && i < to ? estimateTokens(stripThinkText(m.content)) + 4 : 0));
  // 每次呼叫另外加上指令與逐漸變長的記憶（記憶粗估 1500，已有的記憶比較長時用它的長度）
  const est = from => {
    let chunks = 0, used = Infinity, sum = 0;
    for (let i = from; i < to; i++) {
      if (used + toks[i] > chunkBudget) { chunks++; used = 0; }
      used += toks[i]; sum += toks[i];
    }
    return { from, messages: to - from, chunks, tokens: sum + chunks * (system + Math.max(1500, mem)) };
  };
  const all = est(start);
  let from = to, acc = 0;
  while (from > start && acc + toks[from - 1] <= chunkBudget * 2) acc += toks[--from];
  if (from === to) from--; // 最後一則就超過：至少整理一則
  return { all, recent: from > start ? est(from) : null };
}
/** 生成完成後：聊天紀錄已經超過門檻就先在背景壓縮，下一次送出時就不用等 */
function maybeAutoCompress(charId, chatId, chat, owner) {
  let cut = 0;
  try { cut = planCompress(chat, owner); } catch (e) { console.warn('[compress]', e.message || e); }
  if (!cut) return false;
  compressChat(charId, chatId, cut).catch(e => console.warn('[compress]', e.message || e));
  return true;
}

// ---------- 路由 ----------
const routes = [];
const route = (method, pattern, handler) => {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  routes.push({ method, re, keys, handler });
};

// user_avatar：使用者頭像的版本號（0 = 沒有頭像），不會存進設定檔
// bg_ver：自訂背景圖的版本號（0 = 沒有）
// personas：使用者設定檔附上頭像版本號（avatar_ver，0 = 沒有頭像）
const withAvatar = s => ({ ...s, user_avatar: store.userAvatarVer(), bg_ver: store.backgroundVer(),
  personas: (s.personas || []).map(p => ({ ...p, avatar_ver: store.personaAvatarVer(p.id) })) });
// 程式的預設設定（設定頁「恢復預設」用；不含任何金鑰）
route('GET', '/api/settings/defaults', (req, res) => send(res, 200, store.DEFAULT_SETTINGS));
// 設定的數值欄位：允許的範圍（[最小, 最大, 名稱]）
const SETTING_RANGES = {
  max_tokens: [1, 1e6, '最大回應長度'], context_tokens: [256, 1e8, '上下文長度'], temperature: [0, 2, 'Temperature'], top_p: [0, 1, 'Top P'],
  repetition_penalty: [0, 3, '重複懲罰'], retry_max: [0, 5, '自動重試次數'], director_history: [0, 10000, '導演讀取的則數'],
  keep_status: [0, 1000, '保留狀態欄的則數'], history_cap_char: [0, 1e8, '角色對話的聊天紀錄上限'], history_cap_world: [0, 1e8, '大世界的聊天紀錄上限'],
  backup_keep: [0, 100, '自動備份保留份數'], trash_days: [1, 365, '垃圾桶保留天數'], compress_threshold: [20, 95, '壓縮門檻'],
  compress_keep: [5, 90, '壓縮後保留的原文'], chat_render: [0, 100000, '一開始顯示的訊息數'],
  archive_tokens: [500, 8000, '記憶庫每次回想的上限'], archive_scan: [1, 20, '記憶庫比對的訊息數'],
};
// 這些欄位要是整數（下拉選單的值；手動送出的小數、字串一律拒絕）
const INT_SETTINGS = new Set(['backup_keep', 'trash_days', 'compress_threshold', 'compress_keep', 'chat_render', 'retry_max', 'director_history', 'keep_status', 'archive_tokens', 'archive_scan']);
/** 數值欄位要是範圍內的數字（畫面上有擋，這裡再檢查一次，避免存進 "abc"、負數或小數，生成時送出錯誤的參數） */
function checkRanges(obj) {
  for (const [k, [lo, hi, label]] of Object.entries(SETTING_RANGES)) {
    if (!(k in obj)) continue;
    const v = obj[k];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi || (INT_SETTINGS.has(k) && !Number.isInteger(v)))
      throw Object.assign(new Error(`「${label}」要是 ${lo}～${hi} 之間的${INT_SETTINGS.has(k) ? '整數' : '數字'}`), { status: 400 });
  }
}
/**
 * 設定欄位的格式（畫面上不會送出錯的格式，這裡擋手動送出的）：格式錯的值存進去之後會一直留在設定檔裡，
 * 例如 openai: "xyz" 合併後會變成 { "0": "x", "1": "y", "2": "z", … }，之後也拿不掉
 */
const OBJ_SETTINGS = ['openai', 'gemini', 'anthropic', 'appearance'];
const BOOL_SETTINGS = ['memory_enabled', 'memory_auto', 'archive_enabled', 'use_card_system_prompt', 'first_run_done', 'update_check', 'external_images',
  'aux_director', 'aux_memory', 'aux_organize', 'aux_fallback'];
const TEXT_SETTINGS = ['main_prompt', 'world_prompt', 'memory_prompt', 'user_persona', 'user_name', 'update_notified'];
function checkShapes(obj) {
  const bad = msg => Object.assign(new Error(msg), { status: 400 });
  for (const k of OBJ_SETTINGS) {
    if (!(k in obj)) continue;
    const v = obj[k];
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw bad(`「${k}」的格式不對（要是物件）`);
    for (const [sk, sv] of Object.entries(v)) if (sv !== null && !['string', 'number', 'boolean'].includes(typeof sv)) throw bad(`「${k}.${sk}」的格式不對`);
  }
  if ('provider' in obj && !['openai', 'gemini', 'anthropic'].includes(obj.provider)) throw bad('未知的供應商');
  if ('world_ids' in obj && !(Array.isArray(obj.world_ids) && obj.world_ids.every(x => typeof x === 'string' && /^[\w-]{1,80}$/.test(x))))
    throw bad('全域世界書（world_ids）要是世界書 ID 的清單');
  for (const k of BOOL_SETTINGS) if (k in obj && typeof obj[k] !== 'boolean') throw bad(`${k} 要是 true 或 false`);
  // 輔助模型：空白（跟主模型相同）或一個存在的模型設定檔
  if ('aux_profile' in obj && obj.aux_profile !== '' && !(typeof obj.aux_profile === 'string' && (store.getSettings().profiles || []).some(p => p.id === obj.aux_profile)))
    throw bad('找不到輔助模型選的模型設定檔，請重新選擇');
  for (const k of TEXT_SETTINGS) if (k in obj && typeof obj[k] !== 'string') throw bad(`「${k}」要是文字`);
  // 寫作（lib/writing.js）：空白＝不指定
  if ('reply_length' in obj && obj.reply_length !== '' && !Object.hasOwn(writing.LENGTHS, obj.reply_length)) throw bad('未知的回覆長度');
  if ('dialogue_ratio' in obj && obj.dialogue_ratio !== '' && !Object.hasOwn(writing.DIALOGUE, obj.dialogue_ratio)) throw bad('未知的對白比例');
  if ('style_sample' in obj && (typeof obj.style_sample !== 'string' || obj.style_sample.length > writing.STYLE_MAX))
    throw bad(`文風範例要是文字，最多 ${writing.STYLE_MAX} 字`);
  if ('text_replacements' in obj && (typeof obj.text_replacements !== 'string' || obj.text_replacements.length > writing.REPLACE_TEXT_MAX))
    throw bad(`詞彙替換要是文字，最多 ${writing.REPLACE_TEXT_MAX} 字`);
}
/**
 * 開放區網（HOST=0.0.0.0）時，區網裡的其他裝置不能改 API 位址：
 * 不然可以把位址改成自己架的伺服器，酒館就會帶著這台電腦存的金鑰連過去（等於拿到金鑰）。
 * patch：{ openai: { base_url }, gemini: { base_url }, ... }；位址和目前存的一樣就放行（儲存設定時整份送出）
 */
function guardApiUrl(req, patch) {
  if (isLoopback(req) || !patch || typeof patch !== 'object') return;
  const cur = store.getSettings();
  for (const p of ['openai', 'gemini', 'anthropic']) {
    const v = patch[p];
    if (!v || typeof v !== 'object' || !('base_url' in v)) continue;
    if (String(v.base_url ?? '').trim() !== String((cur[p] || {}).base_url ?? '').trim())
      throw Object.assign(new Error('只有執行酒館的這台電腦可以修改 API 位址'), { status: 403 });
  }
}
// 程式版本：以 package.json 為準（exe 的版本資訊、打包的分享版也用同一個版本號）
const APP_VERSION = (() => { try { return require('./package.json').version || ''; } catch { return ''; } })();

// ---------- 檢查更新：讀 GitHub Releases 的最新版本，和目前的版本比較（只檢查、不下載） ----------
// 只連到 GitHub（不送出任何個人資料）；結果在記憶體裡留 6 小時，重新整理頁面不會一直連線。TAVERN_UPDATE_URL：測試用
const UPDATE_REPO = 'GornBear/Gorn-AITavern';
const UPDATE_URL = process.env.TAVERN_UPDATE_URL || `https://api.github.com/repos/${UPDATE_REPO}/releases/latest`;
const RELEASES_PAGE = `https://github.com/${UPDATE_REPO}/releases/latest`;
let updateCache = null; // { at, data }
async function checkUpdate(force) {
  if (!force && updateCache && Date.now() - updateCache.at < 6 * 3600e3) return updateCache.data;
  const base = { current: APP_VERSION, page: RELEASES_PAGE, checked: Date.now() };
  try {
    const r = await fetch(UPDATE_URL, { headers: { 'User-Agent': 'ai-tavern-update-check', Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error(r.status === 404 ? '還沒有發布任何版本' : r.status === 403 || r.status === 429 ? 'GitHub 暫時限制查詢次數，請稍後再試' : `GitHub 回應 ${r.status}`);
    const rel = await r.json();
    const latest = String(rel.tag_name || '').trim().replace(/^v/i, '');
    if (!/^\d+\.\d+/.test(latest)) throw new Error('讀不懂最新版本的版本號');
    // 連結只接受 GitHub 上這個儲存庫的頁面（回應被竄改時不會帶你到別的網站）
    const url = typeof rel.html_url === 'string' && rel.html_url.startsWith(`https://github.com/${UPDATE_REPO}/`) ? rel.html_url : RELEASES_PAGE;
    // highlights：只取 Release 說明裡「更新重點」的大標題（整篇說明有下載方式等其他段落，放進提醒視窗太長）；完整說明在 url 的頁面
    const data = { ...base, latest, newer: isNewerVersion(latest, APP_VERSION), url, name: String(rel.name || ''), highlights: releaseHighlights(rel.body), published: rel.published_at || null };
    updateCache = { at: Date.now(), data };
    return data;
  } catch (e) {
    const msg = e.name === 'TimeoutError' || e.name === 'AbortError' ? '連線逾時' : e.message === 'fetch failed' || ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET'].includes(e.cause?.code) ? '連不上 GitHub（沒有網路？）' : e.message;
    return { ...base, error: msg };
  }
}
// force=1：手動按「立即檢查」（不用暫存的結果）
route('GET', '/api/update-check', async (req, res, p, query) => send(res, 200, await checkUpdate(query.get('force') === '1')));
// 用系統的預設瀏覽器開 AI 酒館的 GitHub 頁面：應用程式視窗用的是獨立的瀏覽器設定檔，在視窗裡開會是沒有登入紀錄的新視窗
// 只開這個儲存庫底下的網址，而且只有執行酒館的這台電腦可以用；測試與預覽設 TAVERN_NO_OPEN_LINK=1，不真的開瀏覽器
function repoLink(s) {
  let u; try { u = new URL(String(s)); } catch { return null; }
  if (u.protocol !== 'https:' || u.host !== 'github.com' || u.username || u.password) return null;
  const root = '/' + UPDATE_REPO;
  return u.pathname === root || u.pathname.startsWith(root + '/') ? u.href : null; // URL 已經把 ../ 解開，不會跳到別的儲存庫
}
route('POST', '/api/open-link', async (req, res) => {
  localOnly(req, '用預設瀏覽器開啟連結');
  const href = repoLink((await readJsonBody(req))?.url);
  if (!href) return send(res, 400, { error: '只能開啟 AI 酒館的 GitHub 頁面' });
  await openWithSystem(process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', href]] : [null, [href]]);
  send(res, 200, { ok: true, url: href });
});
/**
 * 用系統的程式開啟（網址：預設瀏覽器；資料夾：檔案總管）。cmd 是 null 時用各平台的預設（macOS open、Linux xdg-open）。
 * hide：不顯示啟動它的那個程式的視窗。開網址的 rundll32 只是轉交給瀏覽器，可以藏起來；
 * 檔案總管（explorer）會照這個設定把資料夾視窗也藏起來（開了但看不到），所以開資料夾時不能用。
 * 回傳有沒有真的開（測試與預覽設 TAVERN_NO_OPEN_LINK=1：不真的開，回傳 false）
 */
async function openWithSystem([cmd, args], { hide = true } = {}) {
  if (process.env.TAVERN_NO_OPEN_LINK === '1') return false;
  if (!cmd) cmd = process.platform === 'darwin' ? 'open' : 'xdg-open';
  await new Promise((ok, bad) => {
    const c = spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: hide });
    c.once('error', bad); c.once('spawn', () => { c.unref(); ok(); });
  });
  return true;
}
// 用檔案總管開啟玩家資料夾（userdata：角色卡、對話、設定與金鑰；更新版本時整個複製到新的資料夾）。
// 只開這一個固定的資料夾，而且只有執行酒館的這台電腦可以用（區網的其他裝置開了也是開在這台電腦上）
route('POST', '/api/open-data-folder', async (req, res) => {
  localOnly(req, '開啟資料夾');
  const dir = store.DATA_DIR;
  fs.mkdirSync(dir, { recursive: true });
  // hide: false：檔案總管的視窗要看得到（藏起來的話資料夾開了也看不到，只剩「已開啟」的提示）
  const opened = await openWithSystem(process.platform === 'win32' ? ['explorer', [dir]] : [null, [dir]], { hide: false });
  send(res, 200, { ok: true, path: dir, opened }); // opened = false：預覽、測試時沒有真的開
});
// corrupt：損毀、讀不懂的設定檔（這時設定與金鑰會以預設值顯示，畫面上提示從備份還原）
// 讀不懂、從對話清單略過的對話檔（啟動時提示一次）
route('GET', '/api/broken-chats', (req, res) => send(res, 200, { files: store.brokenChatFiles() }));
// languages：各對話語言的預設提醒文字（設定頁選語言時帶進輸入框）
// local：這個請求是不是從執行酒館的這台電腦發出的（區網的其他裝置不顯示「開啟資料夾」這類只能在這台電腦做的按鈕）
route('GET', '/api/settings', (req, res) => send(res, 200, { settings: withAvatar(store.getSettings()), keys: store.keyStatus(), version: APP_VERSION, corrupt: store.corruptFiles(), languages: LANGUAGES, local: isLoopback(req),
  // 寫作：回覆長度的選項與估算需要的 tokens（設定頁、對話設定檢查最大回應 tokens 夠不夠用）
  writing: { lengths: writing.lengthTable(), dialogue: Object.fromEntries(Object.entries(writing.DIALOGUE).map(([k, v]) => [k, v.label])), style_max: writing.STYLE_MAX, replace_max: writing.REPLACE_TEXT_MAX },
  replace_errors: writing.parseReplacements(store.getSettings().text_replacements).errors }));
// 詞彙替換：檢查規則（設定頁邊打字邊顯示哪幾行不能用；不存檔）
route('POST', '/api/writing/check-replacements', async (req, res) => {
  const { text } = await readJsonBody(req);
  if (typeof text !== 'string' || text.length > writing.REPLACE_TEXT_MAX) throw Object.assign(new Error(`詞彙替換要是文字，最多 ${writing.REPLACE_TEXT_MAX} 字`), { status: 400 });
  const r = writing.parseReplacements(text);
  send(res, 200, { count: r.count, errors: r.errors });
});
// 重複寫法偵測器：「忽略」一個片語（之後所有對話都不再列出）。在伺服器加進清單，不會蓋掉別的視窗剛加的
route('POST', '/api/writing/repeat-ignore', async (req, res) => {
  const { text } = await readJsonBody(req);
  if (typeof text !== 'string' || !text.trim()) throw Object.assign(new Error('要忽略的片語要是文字'), { status: 400 });
  const saved = store.saveSettings({ repeat_ignore: writing.cleanIgnore([...(store.getSettings().repeat_ignore || []), text]) });
  send(res, 200, { repeat_ignore: saved.repeat_ignore });
});
/**
 * 重複寫法偵測器（對話設定的「重複的寫法」）：最近 12 則 AI 回覆裡重複出現的敘述片語。只讀不寫，也不會放進提示詞。
 * 不算的：開場白、台詞、人名，以及角色卡、世界設定、使用者人設、這段對話用的世界書、記憶、同一段範圍裡你自己寫的訊息裡本來就有的詞
 */
route('GET', '/api/characters/:id/chats/:chat/repeats', (req, res, p) => {
  const chat = store.getChat(p.id, p.chat);
  const owner = resolveOwner(p.id);
  applyChatSettings(owner, chat); // 這段對話的名字、NPC、停用的世界書
  const s = owner.settings, msgs = chat.messages;
  const ai = msgs.filter(m => m.role === 'assistant' && !m.greeting).slice(-12);
  const from = ai.length ? msgs.indexOf(ai[0]) : msgs.length;
  const strings = o => Object.values(o || {}).flatMap(v => (typeof v === 'string' ? [v] : Array.isArray(v) ? v.filter(x => typeof x === 'string') : []));
  const skip = [owner.settingText(), s.user_persona,
    ...owner.allBooks().filter(b => !owner.booksOff.has(b._key)).flatMap(b => (b.entries || []).filter(e => e.enabled !== false).flatMap(e => [e.content, ...(e.keys || [])])),
    chat.memory, ...(chat.memory_archive || []).flatMap(strings),
    ...msgs.slice(from).filter(m => m.role === 'user').map(m => m.content)].filter(x => typeof x === 'string').join('\n');
  const names = [owner.name, s.user_name, ...(owner.members || []).map(m => m.card.name), ...(s.chat_npcs || [])];
  send(res, 200, { ...writing.staleRuns(ai.map(m => m.content), skip, { names, ignore: s.repeat_ignore || [] }), english: s.reply_language === 'en' });
});
route('PUT', '/api/settings', async (req, res) => {
  // 使用者設定檔（清單與使用中的是哪一個）只能透過 /api/personas 修改，一定有一個在使用中
  // 模型設定檔（清單與使用中的是哪一個）只能透過 /api/profiles 修改：一定有一個在使用中，不能從這裡改成「不使用」
  const { user_avatar, bg_ver, personas: _personas, active_persona: _active, profiles: _profiles, active_profile: _activeProfile, ...patch } = await readJsonBody(req);
  checkRanges(patch);
  checkShapes(patch);
  guardApiUrl(req, patch);
  // 預設狀態：null＝還原成內建的；其他照角色卡欄位的規則整理（和內建相同時 settings.json 不另外存）
  if ('status_presets' in patch) {
    if (patch.status_presets !== null && !Array.isArray(patch.status_presets)) throw Object.assign(new Error('預設狀態（status_presets）要是分類的清單'), { status: 400 });
    patch.status_presets = patch.status_presets === null ? structuredClone(STATUS_PRESETS) : cleanPresets(patch.status_presets);
  }
  if ('reply_language' in patch && patch.reply_language !== 'custom' && !Object.hasOwn(LANGUAGES, patch.reply_language)) throw Object.assign(new Error('未知的對話語言'), { status: 400 });
  if ('language_custom' in patch && (typeof patch.language_custom !== 'string' || patch.language_custom.length > 4000)) throw Object.assign(new Error('自訂的語言提醒要是文字，最多 4000 字'), { status: 400 });
  if ('repeat_ignore' in patch) patch.repeat_ignore = writing.cleanIgnore(patch.repeat_ignore); // 不是文字清單時當成空的；太多、太長的截掉
  const saved = store.saveSettings(patch);
  auxDown.clear(); // 改過設定：輔助模型馬上再試（見 markAuxDown）
  if ('trash_days' in patch) { try { store.purgeTrash(); } catch { /* 下次再清 */ } } // 保留天數縮短：馬上清掉過期的
  // 詞彙替換有不能用的規則：照樣儲存（其他行照常套用），回傳是哪幾行、什麼原因
  send(res, 200, { settings: withAvatar(saved), ...('text_replacements' in patch ? { replace_errors: writing.parseReplacements(saved.text_replacements).errors } : {}) });
});
route('GET', '/api/user/avatar', (req, res) => {
  const f = store.getUserAvatarPath();
  if (!f) { res.writeHead(404); return res.end(); }
  sendFile(res, f);
});
route('PUT', '/api/user/avatar', async (req, res) => {
  const { image } = await readJsonBody(req);
  store.setUserAvatar(image ? decodeDataUrl(image) : null);
  send(res, 200, { user_avatar: store.userAvatarVer() });
});
route('GET', '/api/appearance/background', (req, res) => {
  const f = store.getBackgroundPath();
  if (!f) { res.writeHead(404); return res.end(); }
  sendFile(res, f);
});
route('PUT', '/api/appearance/background', async (req, res) => {
  const { image } = await readJsonBody(req);
  store.setBackground(image ? decodeDataUrl(image) : null);
  send(res, 200, { bg_ver: store.backgroundVer() });
});
// 應用程式視窗每 10 秒送一次「還開著」的訊號；launch.js 沒辦法追蹤視窗時（視窗交給既有的瀏覽器程序），用它判斷何時結束伺服器
let lastBeat = 0;
route('POST', '/api/heartbeat', (req, res) => { lastBeat = Date.now(); send(res, 200, { ok: true }); });
// 應用程式視窗的位置與大小（launch.js 下次開視窗時用）；是本機的顯示狀態，不是玩家存檔，所以放在 data/
route('PUT', '/api/window', async (req, res) => {
  const b = await readJsonBody(req);
  let old = null;
  try { old = JSON.parse(fs.readFileSync(WINDOW_FILE, 'utf8')); } catch { /* 第一次 */ }
  // 只送 { max: true }（一開就是最大化）：沿用上次記下的位置與大小
  const src = b.max && b.x === undefined && old ? { ...old, max: true } : b;
  const int = (v, lo, hi) => (v !== null && v !== '' && Number.isFinite(+v) && +v >= lo && +v <= hi ? Math.round(+v) : null);
  const win = { x: int(src.x, -20000, 20000), y: int(src.y, -20000, 20000), w: int(src.w, 300, 20000), h: int(src.h, 200, 20000), max: !!src.max };
  if (Object.values(win).includes(null)) return send(res, 400, { error: '無效的視窗位置' });
  // 螢幕縮放（例如 125%）時，開出來的視窗常比指定的大 1～2 像素；差這麼一點就不更新，免得每次開都慢慢變大
  const same = old && old.max === win.max && ['x', 'y', 'w', 'h'].every(k => Math.abs(old[k] - win[k]) <= 3);
  if (!same) {
    fs.mkdirSync(path.dirname(WINDOW_FILE), { recursive: true });
    store.writeFileAtomic(WINDOW_FILE, JSON.stringify(win)); // 先寫暫存檔再換名字：寫到一半中斷也不會壞掉
  }
  send(res, 200, { ok: true, saved: !same });
});
route('PUT', '/api/keys', async (req, res) => {
  // 開放區網時，只有這台電腦可以改金鑰（避免區網裡的其他裝置換掉或清掉你的金鑰）
  if (!isLoopback(req)) return send(res, 403, { error: '只有執行酒館的這台電腦可以修改 API 金鑰' });
  const { provider, api_key } = await readJsonBody(req);
  store.setApiKey(provider, api_key);
  auxDown.clear();
  send(res, 200, { keys: store.keyStatus() });
});
// 設定頁按「顯示」時才讀取已儲存的金鑰，讓使用者檢查有沒有打錯（只回傳存在 config.json 的；環境變數提供的不回傳）。
// 一般的設定 API 仍然不帶金鑰；其他網站的請求已由上方的來源檢查擋下
route('GET', '/api/keys/:provider', (req, res, p) => {
  // 開放區網（HOST=0.0.0.0）時，只有這台電腦自己可以讀金鑰明文（區網裡的其他裝置照樣可以用酒館，但讀不到金鑰）
  if (!isLoopback(req)) return send(res, 403, { error: '只有執行酒館的這台電腦可以查看已儲存的金鑰' });
  if (!['openai', 'gemini', 'anthropic'].includes(p.provider)) return send(res, 400, { error: '未知的 provider' });
  const st = store.keyStatus()[p.provider];
  send(res, 200, { source: st.source, key: st.source === 'config' ? store.getApiKey(p.provider) : '' });
});
route('GET', '/api/models', async (req, res) => send(res, 200, await listModels(store.getSettings())));
/**
 * 用畫面上「還沒儲存」的連線設定取得模型清單：不寫入任何設定。
 * 以前會先儲存再取清單，新增設定檔時（欄位是預設值）按「取得模型清單」，會把預設值寫進目前使用中的設定檔。
 * body：{ provider, base_url?（OpenAI 相容）, api_key?（畫面上新填的金鑰；沒給＝用已經存好的） }
 */
route('POST', '/api/models', async (req, res) => {
  const body = await readJsonBody(req);
  const cur = store.getSettings();
  const p = ['openai', 'gemini', 'anthropic'].includes(body.provider) ? body.provider : cur.provider;
  const s = { ...cur, provider: p, [p]: { ...cur[p] } };
  if (p === 'openai' && typeof body.base_url === 'string') {
    guardApiUrl(req, { openai: { base_url: body.base_url } }); // 區網裝置不能用存好的金鑰連自訂的位址
    s.openai.base_url = body.base_url.trim();
  }
  if (typeof body.api_key === 'string') s._key = body.api_key.trim();
  send(res, 200, await listModels(s)); // { models, context：平台有提供的上下文長度 }
});
// 全文搜尋：所有對話的訊息內容
route('GET', '/api/search', (req, res, p, query) => send(res, 200, store.searchMessages(query.get('q') || '')));

// 備份、匯出與匯入（API 金鑰不會被打包）
/**
 * 匯出的檔案交給瀏覽器下載（別台裝置、一般瀏覽器分頁用）。
 * out = { filename, type, data }，或 { filename, type, chunks }（備份、全部資料：一段一段 gzip 壓縮後送出，不先組成一整個檔案）
 */
const sendExport = async (res, out) => {
  const head = { 'Content-Type': out.type, 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(out.filename)}`, 'Cache-Control': 'no-store' };
  if (!out.chunks) {
    res.writeHead(200, { ...head, 'Content-Length': out.data.length });
    return res.end(out.data);
  }
  res.writeHead(200, head);
  // 已經開始送出了：中途出錯只能切斷連線（瀏覽器會顯示下載失敗），伺服器記錄原因
  try { await pipeline(Readable.from(out.chunks), zlib.createGzip(), res); }
  catch (e) { console.warn('[匯出] 下載中斷：', e.message || e); res.destroy(); }
};
/** 一段一段產生的 JSON（備份格式），gzip 壓縮後就是 .tavern 檔 */
const gz = (chunks, filename) => ({ filename, type: 'application/gzip', chunks });
/**
 * 各種匯出：角色卡（PNG／JSON）、世界書、備份、全部資料。下載（GET）和直接存檔（POST /api/export-save）共用同一份內容與檔名
 */
const EXPORTS = {
  char: ({ id, format }) => exportCard(id, format),
  // 一段對話：id 是「擁有者/對話 id」（擁有者可以是角色，或大世界的 world-<id>）
  chat: ({ id, format }) => {
    const m = /^([\w-]{1,90})\/([\w-]{1,80})$/.exec(String(id));
    if (!m) throw Object.assign(new Error('無效的對話 ID'), { status: 400 });
    return exportChat(m[1], m[2], format);
  },
  world: ({ id }) => {
    const { id: _, ...book } = store.getWorld(id);
    return { filename: `${book.name}.json`, type: 'application/json; charset=utf-8', data: Buffer.from(JSON.stringify(book, null, 2)) };
  },
  bigworld: ({ id }) => exportBigWorld(id),
  backup: ({ id }) => gz(backup.backupChunks(id), `AI酒館-${id}`), // 備份讀不到時這裡就丟出錯誤（還沒開始回應）
  all: () => gz(backup.exportAllChunks(), `AI酒館-全部資料-${today()}.tavern`),
};
// 在執行酒館的這台電腦上匯出：平常由畫面跳出「另存新檔」視窗（core.js 的 saveWithPicker）；
// 瀏覽器叫不出那個視窗時才用這裡：伺服器直接存到「下載」資料夾，回傳實際的路徑（畫面顯示「已匯出至『…』」）。
// 只有這台電腦可以用：別台裝置的檔案應該存在那台裝置上（照舊用瀏覽器下載）
route('POST', '/api/export-save', async (req, res) => {
  if (!isLoopback(req)) return send(res, 403, { error: '只有執行酒館的這台電腦可以直接存檔，請改用瀏覽器下載' });
  const body = await readJsonBody(req);
  const make = Object.hasOwn(EXPORTS, body.kind) ? EXPORTS[body.kind] : null;
  if (!make) throw Object.assign(new Error('不認得的匯出種類'), { status: 400 });
  const out = make({ id: typeof body.id === 'string' ? body.id : '', format: body.format });
  const ext = path.extname(out.filename), base = out.filename.slice(0, out.filename.length - ext.length);
  send(res, 200, { path: out.chunks
    ? await saveStreamToDownloads(base, ext, Readable.from(out.chunks).pipe(zlib.createGzip()))
    : saveToDownloads(base, ext, out.data) });
});
const today = () => new Date().toLocaleDateString('sv-SE'); // 2026-11-17
// 垃圾桶：刪除的角色、大世界、世界書與對話（超過保留天數自動清掉）
route('GET', '/api/trash', (req, res) => send(res, 200, store.listTrash()));
route('POST', '/api/trash/:kind/:name/restore', (req, res, p) => send(res, 200, { restored: store.restoreTrashItem(p.kind, p.name) }));
// 會永久刪掉或整份換掉資料的操作（永久刪除、清空垃圾桶、刪除與還原備份、匯入全部資料）：區網的其他裝置不能做，誤觸就救不回來
const localOnly = (req, what) => {
  if (!isLoopback(req)) throw Object.assign(new Error(`只有執行酒館的這台電腦可以${what}`), { status: 403 });
};
route('DELETE', '/api/trash/:kind/:name', (req, res, p) => { localOnly(req, '永久刪除垃圾桶裡的項目'); store.deleteTrashItem(p.kind, p.name); send(res, 200, store.listTrash()); });
route('DELETE', '/api/trash', (req, res) => { localOnly(req, '清空垃圾桶'); send(res, 200, { removed: store.emptyTrash(), ...store.listTrash() }); });
route('GET', '/api/backups',(req, res) => send(res, 200, { keep: store.getSettings().backup_keep, ...backup.backupStatus() }));
route('POST', '/api/backups', async (req, res) => {
  // 手動備份不會被輪替刪掉：區網的其他裝置不能建立（一直按會把硬碟塞滿，又只有這台電腦能刪）
  localOnly(req, '建立手動備份');
  // 手動備份：不參與自動輪替，也不會刪掉其他備份（自動備份關閉時也一樣）；不需要時在清單裡自己刪
  // 非同步：資料多的時候，備份期間其他對話照常生成、畫面照常回應
  const name = await backup.createBackupAsync({ force: true, kind: 'manual' });
  send(res, 200, { name, ...backup.backupStatus() });
});
route('DELETE', '/api/backups/:name', (req, res, p) => { localOnly(req, '刪除備份'); backup.deleteBackup(p.name); send(res, 200, backup.backupStatus()); });
route('GET', '/api/backups/:name/download', (req, res, p) => sendExport(res, EXPORTS.backup({ id: p.name })));
/**
 * 還原備份、匯入全部資料：非同步進行（資料多的時候，讀檔、壓縮還原前的備份、寫暫存檔要好一陣子，伺服器不會整個停住）。
 * 這段期間擋下其他會改資料的請求（見下方的伺服器），不然寫進去的東西會被換掉、或寫進換到一半的資料夾。
 * 開始前先停下進行中的生成與整理記憶，避免把舊資料寫回去
 */
let restoring = false;
async function withRestoreLock(run) {
  if (restoring) throw Object.assign(new Error('正在還原資料，請等它完成'), { status: 409 });
  restoring = true;
  try {
    stopJobs(() => true);
    await stopMemoryJobs();
    return await run();
  } finally { restoring = false; }
}
/** 還原期間還可以用的寫入：視窗回報（不是玩家資料） */
const RESTORE_ALLOWED = new Set(['/api/heartbeat', '/api/window']);
route('POST', '/api/backups/:name/restore', async (req, res, p) => {
  localOnly(req, '還原備份');
  const bundle = backup.readBackup(p.name); // 先確認備份讀得到，再停下進行中的工作
  send(res, 200, await withRestoreLock(() => backup.restoreAsync(bundle)));
});
route('GET', '/api/export', (req, res) => sendExport(res, EXPORTS.all()));
// 匯出全部資料、下載備份之前：估算檔案會不會大到匯不回來（kind=all，或 kind=backup&id=備份名稱）
route('GET', '/api/export/estimate', (req, res, p, q) => {
  const kind = q.get('kind') === 'backup' ? 'backup' : 'all';
  send(res, 200, backup.exportEstimate(kind, q.get('id') || ''));
});
route('POST', '/api/import', async (req, res) => {
  // 上限 600 MB：解壓縮後超過約 5 億字元就解析不了（lib/backup.js 的 IMPORT_MAX_CHARS），
  // 圖片的 base64 壓縮後大約剩四分之三，再大的檔案一定匯不進來，就不必整個讀進記憶體
  localOnly(req, '匯入全部資料（會取代目前所有資料）'); // 先檢查：不讀別台裝置送來的大檔案
  if (restoring) throw Object.assign(new Error('正在還原資料，請等它完成'), { status: 409 });
  let buf = await readBigBody(req, res, 600 * 1024 * 1024);
  // 先解開，原本的壓縮檔就放掉（可能好幾百 MB，不用在還原期間一直留在記憶體裡）
  const bundle = backup.decodeBundle(buf);
  buf = null;
  // 匯入的可能是別人的檔案：連線設定沿用目前的（不然你的金鑰會被送到檔案裡設定的 API 位址）
  send(res, 200, await withRestoreLock(() => backup.restoreAsync(bundle, { keepConnection: true })));
});

// 內附的 Node.js（runtime/node.exe，約 95 MB）：電腦上有安裝 Node.js 時用不到，可以在設定頁刪掉省空間；
// 打包分享版時會改從安裝的 Node.js 複製一份，不影響打包
const runtimeNode = require('./tools/runtime-node');
const runtimeStatus = () => {
  let size = 0;
  try { size = fs.statSync(runtimeNode.EXE).size; } catch { /* 沒有內附版本 */ }
  return { bundled: size > 0, size, using_bundled: runtimeNode.runningBundled(), installed_version: runtimeNode.runningBundled() ? '' : process.version, windows: process.platform === 'win32' };
};
route('GET', '/api/runtime', (req, res) => send(res, 200, runtimeStatus()));
// 刪除、重建只有這台電腦可以（和清理快取、直接存檔一樣；區網裡的其他裝置只能查看）
route('DELETE', '/api/runtime', (req, res) => {
  if (!isLoopback(req)) return send(res, 403, { error: '只有執行酒館的這台電腦可以刪除內附的 Node.js' });
  if (runtimeNode.runningBundled()) return send(res, 409, { error: '酒館現在就是用內附的 Node.js 在執行（這台電腦沒有安裝可用的 Node.js），不能刪除' });
  try { removePath(runtimeNode.EXE); } // README.txt 留著：打包時會換成實際複製的版本
  catch (e) { return send(res, 500, { error: `刪除失敗：${e.message}` }); }
  send(res, 200, runtimeStatus());
});
route('POST', '/api/runtime', (req, res) => {
  if (!isLoopback(req)) return send(res, 403, { error: '只有執行酒館的這台電腦可以重新建立內附的 Node.js' });
  if (process.platform !== 'win32') return send(res, 400, { error: '內附版本只支援 Windows' });
  if (runtimeNode.runningBundled()) return send(res, 409, { error: '酒館正在用內附的 Node.js 執行，不需要重新建立' });
  runtimeNode.copyInstalledNode();
  send(res, 200, runtimeStatus());
});
// 應用程式視窗的瀏覽器快取（data/app-profile，見 lib/app-cache.js）：只有這台電腦的視窗用得到
route('GET', '/api/app-cache', (req, res) => send(res, 200, appCache.status()));
route('POST', '/api/app-cache/clear', (req, res) => {
  if (!isLoopback(req)) return send(res, 403, { error: '只有執行酒館的這台電腦可以清理快取' });
  send(res, 200, { ...appCache.clear(), ...appCache.status() });
});

// 模型設定檔（金鑰只存在 config.json，不會回傳給瀏覽器）
route('GET', '/api/profiles', (req, res) => send(res, 200, store.listProfiles()));
// 新增模型設定檔並切換過去。fields：畫面上還沒儲存的連線設定與生成參數（沒給＝用目前的設定）；
// key：這個設定檔的金鑰（沒給＝用目前存好的）。原本使用中的設定檔不會被改到
route('POST', '/api/profiles', async (req, res) => {
  const { name, fields, key } = await readJsonBody(req);
  const clean = fields && typeof fields === 'object' ? Object.fromEntries(store.PROFILE_FIELDS.filter(k => k in fields).map(k => [k, fields[k]])) : null;
  if (clean) { checkRanges(clean); checkShapes(clean); guardApiUrl(req, clean); }
  // 區網裝置也不能改金鑰（和 PUT /api/keys 一樣）
  if (typeof key === 'string' && key.trim() && !isLoopback(req)) return send(res, 403, { error: '只有執行酒館的這台電腦可以修改 API 金鑰' });
  if (clean && 'provider' in clean && !['openai', 'gemini', 'anthropic'].includes(clean.provider)) throw Object.assign(new Error('未知的供應商'), { status: 400 });
  const p = store.createProfile(name, { fields: clean, key: typeof key === 'string' ? key.trim() : undefined });
  auxDown.clear();
  send(res, 200, { id: p.id, ...store.listProfiles() });
});
// 改名、刪除模型設定檔：區網的其他裝置不能做（刪除會連設定檔存的金鑰一起刪掉，救不回來）
route('PUT', '/api/profiles/:id', async (req, res, p) => {
  localOnly(req, '修改模型設定檔的名稱');
  const { name } = await readJsonBody(req);
  store.renameProfile(p.id, name);
  send(res, 200, store.listProfiles());
});
route('DELETE', '/api/profiles/:id', (req, res, p) => {
  localOnly(req, '刪除模型設定檔');
  store.deleteProfile(p.id); auxDown.clear();
  send(res, 200, store.listProfiles());
});
route('POST', '/api/profiles/:id/apply', (req, res, p) => {
  const settings = store.applyProfile(p.id);
  auxDown.clear();
  send(res, 200, { settings: withAvatar(settings), keys: store.keyStatus(), ...store.listProfiles() });
});

// 使用者設定檔（名字、人設與頭像）
route('GET', '/api/personas', (req, res) => send(res, 200, store.listPersonas()));
route('POST', '/api/personas', async (req, res) => {
  const body = await readJsonBody(req);
  // avatar：新增時另外選的頭像（PNG data URL；null＝不要頭像；沒給＝沿用目前的頭像）
  const avatar = !('avatar' in body) ? undefined : body.avatar ? decodeDataUrl(body.avatar) : null;
  // user_name、user_persona：新設定檔的名字與人設（沒給＝沿用目前的）
  const p = store.createPersona(body.name, { avatar, user_name: body.user_name, user_persona: body.user_persona });
  send(res, 200, { id: p.id, ...store.listPersonas() });
});
route('PUT', '/api/personas/:id', async (req, res, p) => {
  const { name } = await readJsonBody(req);
  store.renamePersona(p.id, name);
  send(res, 200, store.listPersonas());
});
route('DELETE', '/api/personas/:id', (req, res, p) => { store.deletePersona(p.id); send(res, 200, store.listPersonas()); });
route('POST', '/api/personas/:id/apply', (req, res, p) => {
  const settings = store.applyPersona(p.id);
  send(res, 200, { settings: withAvatar(settings), ...store.listPersonas() });
});
route('GET', '/api/personas/:id/avatar', (req, res, p) => {
  const f = store.getPersonaAvatarPath(p.id);
  if (!f) { res.writeHead(404); return res.end(); }
  sendFile(res, f);
});

// 角色
route('GET', '/api/characters', (req, res) => send(res, 200, store.listCharacters()));
// 圖片欄位：cover = 封面（角色卡圖），avatar = 對話頭像；remove_avatar = 移除頭像（改用封面）
const imagesFrom = body => {
  const images = {};
  if (body.cover) images.cover = decodeDataUrl(body.cover);
  if (body.avatar) images.avatar = decodeDataUrl(body.avatar);
  else if (body.remove_avatar) images.avatar = null;
  return images;
};
route('POST', '/api/characters', async (req, res) => {
  const body = await readJsonBody(req);
  const id = store.saveCharacter(null, normalizeCard(body.data), imagesFrom(body));
  send(res, 200, { id });
});
route('POST', '/api/characters/import', async (req, res) => {
  // .charx 會帶著圖片，比一般角色卡大：檔名是 .charx 時上限放寬
  let fname = '';
  try { fname = decodeURIComponent(String(req.headers['x-filename'] || '')); } catch { /* 檔名不重要 */ }
  const buf = /\.charx$/i.test(fname) ? await readBigBody(req, res, 200 * 1024 * 1024) : await readBody(req, MAX_BODY);
  let card, cover = null, files = null;
  const isZip = buf.length > 4 && buf.readUInt32LE(0) === 0x04034b50;
  if (png.isPng(buf)) { card = png.extractCard(buf); cover = buf; }
  else if (isZip) ({ card, files } = expr.readCharx(buf)); // .charx：card.json＋assets/ 裡的圖片
  else {
    try { card = JSON.parse(buf.toString('utf8').replace(/^﻿/, '')); }
    catch { throw Object.assign(new Error('無法辨識的檔案：請使用 PNG、JSON 或 .charx 角色卡'), { status: 400 }); }
  }
  // 格式不對的角色卡（沒有名字、PNG 裡沒有角色資料）回 400，不要變成伺服器錯誤
  let data;
  try { data = card && typeof card === 'object' ? normalizeCard(card) : null; } catch { data = null; }
  if (!data || typeof data.name !== 'string' || !data.name.trim())
    throw Object.assign(new Error(png.isPng(buf) ? '這張圖片裡沒有角色卡資料' : '檔案裡沒有角色卡資料（找不到角色名稱）'), { status: 400 });
  // 角色卡 V3 的 assets：表情圖（emotion）放進 expressions/；.charx 沒有 PNG 本體，封面用 icon（PNG 才用）
  const assets = expr.cardAssets(card, files);
  const skipped = [...assets.skipped];
  // 封面是 JPEG、WebP、GIF（RisuAI 匯出的常見）：交給瀏覽器轉成 PNG 再存（cover_convert，見 world.js 的匯入）
  let cover_convert = null;
  if (!cover && files && assets.icon) {
    const t = expr.imageType(assets.icon); // 看檔頭：png／webp／gif／jpg
    const mime = t && t !== 'png' ? (t === 'jpg' ? 'image/jpeg' : `image/${t}`) : null;
    if (png.isPng(assets.icon)) cover = assets.icon;
    else if (mime && assets.icon.length <= 20 * 1024 * 1024) cover_convert = `data:${mime};base64,${assets.icon.toString('base64')}`;
    else skipped.push({ file: '封面', reason: mime ? '圖片太大，沒有匯入' : '不是圖片，沒有匯入' });
  }
  const id = store.saveCharacter(null, data, { cover });
  const r = assets.emotions.length ? expr.importCardEmotions(store.getCharDir(id), assets.emotions) : { added: [] , skipped: [] };
  send(res, 200, { id, name: data.name, expressions: { added: r.added, skipped: [...skipped, ...r.skipped] }, ...(cover_convert ? { cover_convert } : {}) });
});
// 狀態欄：角色編輯頁顯示「送給 AI 的狀態欄說明」大約多少 token（說明文字以 lib/status.js 為準）
route('POST', '/api/status-note', async (req, res) => {
  const body = await readJsonBody(req);
  const def = cleanStatusDef(body.def) || { char_fields: [], user_fields: [] };
  const exprs = typeof body.id === 'string' && body.id ? store.expressionInfo(body.id).map(e => e.name) : []; // 有表情圖時說明也包含表情
  const text = statusNote(def, null, exprs);
  send(res, 200, { text, tokens: text ? estimateTokens(text) : 0 });
});
/**
 * 卡片同時在兩個地方編輯：打開編輯頁時拿到 ver（檔案內容的雜湊），存檔時帶 base_ver 回來；
 * 這段時間被別處改過（不一樣）就回 409（code: card_stale），畫面上讓你選「仍要覆蓋（force）」「重新讀取」或「取消」
 */
function checkCardVer(kind, id, body) {
  if (typeof body.base_ver !== 'string' || body.force === true) return;
  if (body.base_ver !== store.fileVer(kind, id))
    throw Object.assign(new Error('這張卡片在你打開編輯之後，已經在其他視窗或裝置被修改過'), { status: 409, code: 'card_stale' });
}
const withCardVer = (kind, id, obj) => ({ ...obj, ver: store.fileVer(kind, id) });
route('GET', '/api/characters/:id', (req, res, p) => send(res, 200, withCardVer('char', p.id, store.getCharacter(p.id))));
// 順序 ID（首頁「自訂ID排序」用）：order 是整數，null＝不指定。存在資料夾裡的 order.json，不改角色卡
route('PUT', '/api/characters/:id/order', async (req, res, p) => send(res, 200, { order: store.setOrder('char', p.id, (await readJsonBody(req)).order ?? null) }));
route('PUT', '/api/bigworlds/:id/order', async (req, res, p) => send(res, 200, { order: store.setOrder('bigworld', p.id, (await readJsonBody(req)).order ?? null) }));
route('PUT', '/api/characters/:id', async (req, res, p) => {
  const body = await readJsonBody(req);
  const cur = store.getCharacter(p.id);
  checkCardVer('char', p.id, body);
  // 連結的全域世界書：world_ids（清單）；舊的 world_id（一本或 null）也接受。先檢查，格式不對時整個不存
  const worldIds = body.world_ids !== undefined ? body.world_ids : body.world_id !== undefined ? (body.world_id ? [body.world_id] : []) : undefined;
  if (worldIds !== undefined && (!Array.isArray(worldIds) || worldIds.length > 50 || !worldIds.every(x => typeof x === 'string' && /^[\w-]{1,80}$/.test(x))))
    throw Object.assign(new Error('連結的世界書（world_ids）要是世界書 ID 的清單'), { status: 400 });
  const images = imagesFrom(body);
  if (body.data || Object.keys(images).length) store.saveCharacter(p.id, body.data ? normalizeCard(body.data) : cur.data, images);
  if (worldIds !== undefined) store.setCharacterWorlds(p.id, worldIds);
  send(res, 200, withCardVer('char', p.id, store.getCharacter(p.id)));
});
route('DELETE', '/api/characters/:id', async (req, res, p) => {
  stopJobs(j => j.char_id === p.id);
  await stopMemoryJobs(key => key.startsWith(p.id + '/'));
  store.deleteCharacter(p.id); send(res, 200, { ok: true });
});
for (const [kind, getter] of [['avatar', store.getAvatarPath], ['cover', store.getCoverPath]]) {
  route('GET', `/api/characters/:id/${kind}`, (req, res, p) => {
    const f = getter(p.id);
    if (!f) { res.writeHead(404); return res.end(); }
    sendFile(res, f);
  });
}
// ---------- 表情圖（狀態欄的圖片）：角色資料夾的 expressions/ ----------
const charDirOf = id => {
  store.getCharacter(id); // 找不到角色時回 404
  return store.getCharDir(id);
};
/** 卡片上的預設表情（extensions.ai_tavern_expressions.default） */
const defaultExprOf = data => data?.extensions?.[EXPR_KEY]?.default || null;
/** 改名、刪除表情時，預設表情跟著改（to＝null：清掉） */
function updateDefaultExpr(id, from, to) {
  const ch = store.getCharacter(id);
  const cur = defaultExprOf(ch.data);
  if (!cur || cur.toLowerCase() !== from.toLowerCase()) return;
  const ext = { ...(ch.data.extensions || {}) };
  if (to) ext[EXPR_KEY] = { default: to }; else delete ext[EXPR_KEY];
  store.saveCharacter(id, { ...ch.data, extensions: ext });
}
/** 刪掉、被取代的表情圖先放進垃圾桶（保留天數內可以在「設定 → 資料 → 垃圾桶」還原） */
const exprDiscard = id => (file, { keep = false, replaced = false } = {}) => store.trashImage(file,
  { target: 'char', id, sub: `${expr.DIR}/${path.basename(file)}`, label: `表情「${path.parse(file).name}」${replaced ? '（被取代前）' : ''}` }, { keep });
// card_ver：改名、刪除表情時預設表情可能跟著改到卡片，編輯頁要用新的版本，存檔時才不會誤判成被別處改過
const exprList = id => ({ expressions: store.expressionInfo(id), default: defaultExprOf(store.getCharacter(id).data), card_ver: store.fileVer('char', id) });
route('GET', '/api/characters/:id/expressions', (req, res, p) => send(res, 200, exprList(p.id)));
route('GET', '/api/characters/:id/expression', (req, res, p, q) => {
  const e = expr.find(charDirOf(p.id), q.get('name') || '');
  if (!e) { res.writeHead(404); return res.end(); }
  sendFile(res, e.file);
});
// 新增一張（內容是圖片本身；name＝表情名稱；replace=1：同名時取代，否則回 409）
route('POST', '/api/characters/:id/expressions', async (req, res, p, q) => {
  const dir = charDirOf(p.id);
  const buf = await readBody(req, expr.MAX_SIZE + 1024);
  const r = expr.save(dir, q.get('name') || '', buf, { replace: q.get('replace') === '1', discard: exprDiscard(p.id) });
  send(res, 200, { saved: r.name, ...exprList(p.id) });
});
// 匯入表情包（ZIP）：on_conflict＝ask（有同名時什麼都不寫，回傳 conflicts）／replace／skip
route('POST', '/api/characters/:id/expressions/zip', async (req, res, p, q) => {
  const dir = charDirOf(p.id);
  const buf = await readBigBody(req, res, 150 * 1024 * 1024);
  const mode = ['replace', 'skip'].includes(q.get('on_conflict')) ? q.get('on_conflict') : 'ask';
  send(res, 200, { ...expr.importZip(dir, buf, { onConflict: mode, discard: exprDiscard(p.id) }), ...exprList(p.id) });
});
route('PUT', '/api/characters/:id/expressions/rename', async (req, res, p) => {
  const { from, to } = await readJsonBody(req);
  // 這個角色（或它所在的大世界）有對話正在生成：生成存檔時會把舊名稱蓋回去，先擋下
  const worlds = store.listBigWorlds().filter(w => w.members.some(m => m.id === p.id));
  if ([...jobs.values()].some(j => j.char_id === p.id || worlds.some(w => w.key === j.char_id)))
    throw Object.assign(new Error('這個角色有對話正在生成，請等它完成再改表情的名稱'), { status: 409 });
  const r = expr.rename(charDirOf(p.id), String(from || ''), String(to || ''));
  updateDefaultExpr(p.id, String(from), r.name);
  // 這個角色的對話裡記著舊名稱的狀態也跟著改（不然面板找不到圖，退回預設表情）。
  // 不算對話有變動（touch: false）：對話清單的順序不變
  const old = String(from).toLowerCase();
  for (const c of store.listChats(p.id)) {
    const chat = store.getChat(p.id, c.id);
    let changed = false;
    for (const m of chat.messages) for (const s of Array.isArray(m.swipe_status) ? m.swipe_status : [])
      if (s && typeof s.expression === 'string' && s.expression.toLowerCase() === old) { s.expression = r.name; changed = true; }
    if (changed) store.saveChat(p.id, chat, { touch: false });
  }
  // 這個角色所在的大世界：對話裡記著這個角色的表情（exprs[角色 id]）也跟著改
  for (const w of worlds) {
    for (const c of store.listChats(w.key)) {
      const chat = store.getChat(w.key, c.id);
      let changed = false;
      for (const m of chat.messages) for (const s of Array.isArray(m.swipe_status) ? m.swipe_status : [])
        if (s?.exprs && typeof s.exprs[p.id] === 'string' && s.exprs[p.id].toLowerCase() === old) { s.exprs[p.id] = r.name; changed = true; }
      if (changed) store.saveChat(w.key, chat, { touch: false });
    }
  }
  send(res, 200, { renamed: r.name, ...exprList(p.id) });
});
route('DELETE', '/api/characters/:id/expressions', (req, res, p, q) => {
  const name = q.get('name') || '';
  expr.remove(charDirOf(p.id), name, { discard: exprDiscard(p.id) });
  updateDefaultExpr(p.id, name, null);
  send(res, 200, exprList(p.id));
});
/**
 * 匯出角色卡：PNG（封面＋角色資料；沒有封面用頭像，都沒有就是純色底圖）或 JSON（V3）。
 * 檔名：角色名-年月日-時分（24 小時制），例如 艾迪娜-20261119-0853（和備份、垃圾桶的時間格式一致，只到分鐘）
 */
function exportCard(id, format) {
  const ch = store.getCharacter(id);
  const base = `${ch.data.name}-${timeStamp().slice(0, 13)}`;
  if (format === 'json') return { filename: base + '.json', type: 'application/json; charset=utf-8', data: Buffer.from(JSON.stringify(toV3(ch.data), null, 2)) };
  if (format === 'charx') return { filename: base + '.charx', type: 'application/zip', data: exportCharx(id, ch.data) };
  const f = store.getCoverPath(id) || store.getAvatarPath(id);
  const img = f ? fs.readFileSync(f) : png.solidPng(400, 600, [40, 44, 70]);
  return { filename: base + '.png', type: 'image/png', data: png.embedCard(img, toV2(ch.data), toV3(ch.data)) };
}
/**
 * .charx（角色卡 V3 的 ZIP 格式）：card.json＋assets/ 裡的圖片。封面（沒有就用頭像）是 icon「main」，
 * 每張表情圖是一個 emotion（name＝表情名稱），其他程式（RisuAI、SillyTavern 等）與 AI 酒館自己匯入時都認得。
 * 卡片原本的 assets 裡指向網址、ccdefault: 的保留；指向舊 .charx 內部檔案的（這裡已經沒有那些檔案）拿掉
 */
function exportCharx(id, data) {
  const files = [], assets = [];
  const add = (type, name, file) => {
    const ext = path.extname(file).slice(1).toLowerCase() || 'png';
    const rel = `assets/${type}/image/${name}.${ext}`;
    files.push({ name: rel, data: fs.readFileSync(file) });
    assets.push({ type, uri: `embeded://${rel}`, name, ext });
  };
  const cover = store.getCoverPath(id) || store.getAvatarPath(id);
  if (cover) add('icon', 'main', cover);
  else assets.push({ type: 'icon', uri: 'ccdefault:', name: 'main', ext: 'png' });
  // 表情名稱：shy、nervous 改回 SillyTavern 通用的 embarrassment、nervousness（AI 酒館匯回來時會自動改回短的）；
  // 改了會和另一張同名時（例如自己另外存了 embarrassment）保留原本的名稱
  const list = expr.list(store.getCharDir(id));
  const taken = new Set(list.map(e => e.name.toLowerCase()));
  for (const e of list) {
    const st = expr.exportName(e.name);
    add('emotion', st !== e.name && !taken.has(st.toLowerCase()) ? st : e.name, e.file);
  }
  const keep = (Array.isArray(data.assets) ? data.assets : []).filter(a => a && /^(https?:|ccdefault:)/i.test(String(a.uri || '')) && !(a.type === 'icon' && a.name === 'main'));
  const card = toV3(data);
  card.data.assets = [...assets, ...keep];
  return writeZip([{ name: 'card.json', data: Buffer.from(JSON.stringify(card, null, 2)) }, ...files]);
}
/**
 * 匯出一段對話：md（Markdown，方便閱讀、貼到筆記）、txt（純文字）、jsonl（SillyTavern 的對話格式，可以帶到 SillyTavern 匯入）。
 * 每則訊息用目前顯示的版本，思考內容拿掉；發言者名字照這段對話的設定（使用者設定檔、你扮演的 NPC、大世界的成員）
 */
const CHAT_EXPORT_FORMATS = ['md', 'txt', 'jsonl'];
function exportChat(ownerKey, chatId, format) {
  if (!CHAT_EXPORT_FORMATS.includes(format)) throw Object.assign(new Error('對話只能匯出成 md、txt 或 jsonl'), { status: 400 });
  const owner = resolveOwner(ownerKey);
  const chat = store.getChat(ownerKey, chatId);
  applyChatSettings(owner, chat);
  const user = owner.settings.user_name || 'User';
  const nameOf = m => {
    if (m.role === 'user') return m.npc ? cleanNpc(m.npc) || user : m.narration ? '旁白' : user;
    if (m.role === 'system') return '系統';
    if (owner.kind === 'world') return owner.speakerName(m.speaker);
    return m.speaker === 'narrator' ? '旁白' : owner.name;
  };
  // 你扮演的 NPC、你寫的旁白：標上是你寫的
  const noteOf = m => (m.role === 'user' && m.npc ? `（NPC，由${user}扮演）` : m.role === 'user' && m.narration ? `（由${user}撰寫）` : '');
  const msgs = chat.messages.filter(m => m && typeof m.content === 'string');
  const title = String(chat.title || owner.name || '對話');
  const base = `${title}-${timeStamp().slice(0, 13)}`;
  const when = t => (t ? new Date(t).toLocaleString('zh-TW', { hour12: false }) : '');
  let text, type = 'text/plain; charset=utf-8';
  if (format === 'jsonl') {
    const lines = [JSON.stringify({ user_name: user, character_name: owner.name, create_date: when(chat.created), chat_metadata: {} })];
    for (const m of msgs) {
      const one = { name: nameOf(m), is_user: m.role === 'user', is_system: m.role === 'system', send_date: when(m.time), mes: stripThinkText(m.content), extra: {} };
      if (Array.isArray(m.swipes) && m.swipes.length > 1) { one.swipes = m.swipes.map(x => stripThinkText(String(x ?? ''))); one.swipe_id = m.swipe_id || 0; }
      lines.push(JSON.stringify(one));
    }
    text = lines.join('\n') + '\n';
    type = 'application/jsonl; charset=utf-8';
  } else if (format === 'md') {
    const head = [`# ${title}`, '', `- ${owner.kind === 'world' ? '世界' : '角色'}：${owner.name}`, `- 你：${user}`, `- 匯出時間：${when(Date.now())}`, '', '---', ''];
    text = head.join('\n') + msgs.map(m => `**${nameOf(m)}**${noteOf(m)}\n\n${stripThinkText(m.content)}\n`).join('\n') ;
    type = 'text/markdown; charset=utf-8';
  } else {
    text = `${title}\n${owner.kind === 'world' ? '世界' : '角色'}：${owner.name}　你：${user}　匯出時間：${when(Date.now())}\n\n`
      + msgs.map(m => `${nameOf(m)}${noteOf(m)}：\n${stripThinkText(m.content)}\n`).join('\n');
  }
  // txt 加上 BOM：Windows 的記事本才不會用錯編碼
  const data = format === 'txt' ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')]) : Buffer.from(text, 'utf8');
  return { filename: `${base}.${format}`, type, data };
}
/**
 * 匯入 SillyTavern 的對話（.jsonl：第一行是對話資訊，之後一則訊息一行）成這個角色（大世界）的一段新對話。
 * - 你說的（is_user）：名字是「旁白」＝你寫的旁白；和第一行的 user_name 不同＝你扮演的 NPC；其他＝你
 * - 角色說的：大世界依名字對回成員（對不上的、旁白、is_system 算旁白）；一般角色的 is_system 算旁白
 * - 每則的版本（swipes）一起帶過來；時間讀得懂就用，讀不懂用匯入的時間
 */
const IMPORT_MAX_MESSAGES = 20000;
function importSillyTavernChat(ownerKey, text, into = null) {
  const owner = resolveOwner(ownerKey);
  const lines = String(text).replace(/^﻿/, '').split(/\r?\n/).filter(l => l.trim());
  const rows = [];
  for (const [i, l] of lines.entries()) {
    let o;
    try { o = JSON.parse(l); } catch { throw Object.assign(new Error(`第 ${i + 1} 行不是 JSON：這不是 SillyTavern 的對話檔（.jsonl）`), { status: 400 }); }
    if (o && typeof o === 'object' && !Array.isArray(o)) rows.push(o);
  }
  const head = rows[0] && !('mes' in rows[0]) ? rows.shift() : {};
  const msgRows = rows.filter(o => typeof o.mes === 'string' || Array.isArray(o.swipes));
  if (!msgRows.length) throw Object.assign(new Error('檔案裡沒有任何訊息'), { status: 400 });
  if (msgRows.length > IMPORT_MAX_MESSAGES) throw Object.assign(new Error(`訊息太多（${msgRows.length} 則，上限 ${IMPORT_MAX_MESSAGES} 則）`), { status: 400 });
  const userName = typeof head.user_name === 'string' ? head.user_name.trim() : '';
  const now = Date.now();
  const timeOf = (v, k) => { const t = typeof v === 'number' ? v : Date.parse(String(v || '').replace(/(\d)(am|pm)$/i, '$1 $2')); return Number.isFinite(t) && t > 0 ? t : now + k; };
  const memberOf = name => owner.kind === 'world' ? owner.members.find(m => m.card.name === String(name || '').trim())?.id : null;
  const messages = msgRows.map((o, k) => {
    const swipes = Array.isArray(o.swipes) && o.swipes.length ? o.swipes.map(s => String(s ?? '')) : null;
    const sid = swipes ? Math.min(Math.max(0, o.swipe_id | 0), swipes.length - 1) : 0;
    const content = swipes ? swipes[sid] : String(o.mes ?? '');
    const time = timeOf(o.send_date, k);
    const name = typeof o.name === 'string' ? o.name.trim() : '';
    if (o.is_user && !o.is_system) {
      const m = { role: 'user', content, time };
      if (name === '旁白') m.narration = true;
      else if (name && userName && name !== userName) m.npc = cleanNpc(name);
      return m;
    }
    const m = { role: 'assistant', content, swipes: swipes || [content], swipe_id: sid, time };
    const member = memberOf(name);
    if (owner.kind === 'world') m.speaker = member || NARRATOR;
    else if (o.is_system || name === '旁白') m.speaker = NARRATOR;
    return m;
  });
  const npcs = [...new Set(messages.map(m => m.npc).filter(Boolean))].slice(0, 30);
  // 從對話設定匯入（into）：這段對話還停在開場白（沒有任何不是開場白的訊息）就直接帶入，不另外開一段
  if (into) {
    const cur = store.getChat(ownerKey, into);
    if (jobs.has(jobKey(ownerKey, into))) throw Object.assign(new Error('這段對話還在生成中，請等它完成或按「停止」再匯入'), { status: 409 });
    if (cur.messages.every(m => m.greeting)) {
      cur.messages = messages;
      if (npcs.length) cur.npcs = [...new Set([...(cur.npcs || []), ...npcs])].slice(0, 30);
      // 名字：檔案裡的玩家名字和這段對話目前的不一樣時，改成檔案裡的（舊訊息裡寫的是那個名字）
      const pname = cur.persona_id ? store.getPersona(cur.persona_id)?.user_name : null;
      const nowName = pname || (typeof cur.user_name === 'string' && cur.user_name.trim()) || store.getSettings().user_name;
      if (userName && userName !== nowName) { cur.user_name = userName.slice(0, 60); delete cur.persona_id; }
      cur.memory_upto = 0; cur.memory_cut = 0;
      delete cur.deleted;
      return { chat: store.saveChat(ownerKey, cur), replaced: true };
    }
  }
  const chat = { title: `${owner.name}（匯入）`, messages, created: now };
  if (npcs.length) chat.npcs = npcs;
  // 名字：檔案裡的玩家名字和目前的不一樣時，這段對話自訂成檔案裡的（舊訊息裡寫的是那個名字）
  const pid = store.activePersonaId();
  const cur = (pid && store.getPersona(pid)?.user_name) || store.getSettings().user_name;
  if (userName && userName !== cur) chat.user_name = userName.slice(0, 60);
  else if (pid && store.getPersona(pid)) chat.persona_id = pid;
  if (owner.kind === 'world') chat.turn_mode = owner.world.turn_mode;
  return { chat: store.saveChat(ownerKey, chat), replaced: false };
}
// ?into=對話 id：從那段對話的「對話設定」匯入（還停在開場白就直接帶入，否則開一段新的）
route('POST', '/api/characters/:id/chats/import', async (req, res, p, q) => {
  const buf = await readBody(req); // 上限 30 MB
  const into = q.get('into') || null;
  const { chat, replaced } = importSillyTavernChat(p.id, buf.toString('utf8'), into);
  // 很長的對話：舊訊息要整理進記憶的量很大時，回傳估算，讓你選要怎麼整理（見 import-memory）
  let memory_plan = null;
  try { memory_plan = importMemoryPlan(p.id, chat, true); } catch (e) { console.warn('[import]', e.message || e); }
  send(res, 200, { id: chat.id, title: chat.title, count: chat.messages.length, replaced, memory_plan });
});
/**
 * 匯入長對話後，舊訊息怎麼整理進記憶：
 * all＝全部整理（馬上在背景開始）；recent＝只整理最近一段（更早的不整理、也不送給 AI）；none＝不整理（切點前的都不送給 AI）
 */
route('POST', '/api/characters/:id/chats/:chat/import-memory', async (req, res, p) => {
  const { mode } = await readJsonBody(req);
  if (!['all', 'recent', 'none'].includes(mode)) throw Object.assign(new Error('整理方式不對'), { status: 400 });
  if (jobs.has(jobKey(p.id, p.chat))) throw Object.assign(new Error('這段對話正在生成中，請等它完成再選'), { status: 409 });
  const chat = store.getChat(p.id, p.chat);
  const plan = importMemoryPlan(p.id, chat);
  if (!plan) return send(res, 200, { memory_updating: false });
  if (mode !== 'all') {
    // 跳過的部分：當成已經處理過（不整理，也移出提示詞）
    const at = mode === 'none' ? plan.cut : (plan.recent || plan.all).from;
    if (at > (chat.memory_upto || 0)) {
      chat.memory_upto = at;
      chat.memory_cut = Math.max(chat.memory_cut || 0, at);
      store.saveChat(p.id, chat, { touch: false });
    }
  }
  if (mode === 'none') return send(res, 200, { memory_updating: false });
  compressChat(p.id, p.chat, plan.cut).catch(e => console.warn('[compress]', e.message || e));
  send(res, 200, { memory_updating: true });
});
route('GET', '/api/characters/:id/chats/:chat/export', (req, res, p, q) => sendExport(res, exportChat(p.id, p.chat, q.get('format') || 'md')));
// 瀏覽器下載（別台裝置、一般瀏覽器分頁用）：同一分鐘內再匯出時，瀏覽器會自己在後面加 (1)、(2)
// 在這台電腦上直接存檔：POST /api/export-save（kind: 'char'）
route('GET', '/api/characters/:id/export', (req, res, p, q) => sendExport(res, exportCard(p.id, q.get('format'))));

// 聊天
route('GET', '/api/chats', (req, res) => send(res, 200, store.listAllChats().map(c => ({ ...c, generating: jobs.has(jobKey(c.char.id, c.id)), memory_updating: memJobs.has(jobKey(c.char.id, c.id)) || compressJobs.has(jobKey(c.char.id, c.id)) }))));
route('POST', '/api/characters/:id/chats', async (req, res, p) => {
  const { greeting = 0, turn_mode, branch_from, upto } = await readJsonBody(req);
  if (typeof branch_from === 'string') return send(res, 200, branchChat(p.id, branch_from, upto));
  send(res, 200, newChatFor(p.id, greeting, turn_mode));
});
/**
 * 訊息的版本（訊息內容的雜湊）：前端整份送回訊息時帶上它讀到的版本，和伺服器上的不一樣就拒絕，
 * 避免同一段對話開在兩個視窗時，舊畫面把另一個視窗剛產生的訊息蓋掉。只看訊息：改名、記憶整理不影響
 */
// 一則一則餵給雜湊（結果和整份 JSON.stringify(messages) 一樣）：長對話不用另外組一個和對話檔一樣大的字串
const msgVer = c => {
  const h = crypto.createHash('sha1').update('[');
  (c.messages || []).forEach((m, i) => { if (i) h.update(','); h.update(JSON.stringify(m) ?? 'null'); });
  return h.update(']').digest('hex').slice(0, 16);
};
const withVer = c => (c && Array.isArray(c.messages) ? { ...c, msg_ver: msgVer(c) } : c);
route('GET', '/api/characters/:id/chats/:chat', (req, res, p) => {
  let chat = store.getChat(p.id, p.chat);
  // 沒有在生成，卻有「生成到一半」的空白回覆：上次伺服器被強制結束留下的，打開時清掉（不改對話清單的順序）
  if (!jobs.has(jobKey(p.id, p.chat)) && cleanInterrupted(chat)) {
    try { chat = store.saveChat(p.id, chat, { touch: false }); } catch (e) { console.warn('[對話] 清掉中斷留下的空白回覆時存檔失敗：', e.message || e); }
  }
  // memory_updating：背景正在整理記憶（打開對話時畫面的記憶狀態指示就顯示「整理中」）
  send(res, 200, { ...withVer(chat), memory_updating: memoryBusy(p.id, p.chat) });
});
/** 這段對話是不是正在背景整理記憶或壓縮 */
const memoryBusy = (owner, chatId) => memJobs.has(jobKey(owner, chatId)) || compressJobs.has(jobKey(owner, chatId));
// 記憶狀態指示輪詢用：只看記憶體裡的工作清單，不讀對話檔（長對話也不會每幾秒讀一次整個檔案）
route('GET', '/api/characters/:id/chats/:chat/memory-status', (req, res, p) => send(res, 200, { updating: memoryBusy(p.id, p.chat) }));
// 清空聊天用：角色卡／世界「目前」的開場白（改過或刪掉的開場白會重新帶入）；{{user}} 用這段對話自己的名字
route('GET', '/api/characters/:id/chats/:chat/opening', (req, res, p, query) => {
  const owner = resolveOwner(p.id);
  applyChatSettings(owner, store.getChat(p.id, p.chat));
  send(res, 200, openingMessages(owner, Number(query.get('greeting')) || 0));
});
// 更換名字前的預覽（不修改任何東西）
route('POST', '/api/characters/:id/chats/:chat/rename-preview', async (req, res, p) => {
  const { from, to } = await readJsonBody(req);
  if (typeof from !== 'string' || typeof to !== 'string' || !from.trim()) throw Object.assign(new Error('缺少名字'), { status: 400 });
  send(res, 200, renameScan(p.id, store.getChat(p.id, p.chat), from, to));
});
route('PUT', '/api/characters/:id/chats/:chat', async (req, res, p) => {
  const body = await readJsonBody(req);
  if ('messages' in body && !(Array.isArray(body.messages) && body.messages.every(store.isChatMessage)))
    throw Object.assign(new Error('訊息格式不對：每則訊息都要有 role 與文字 content'), { status: 400 });
  let chat = store.getChat(p.id, p.chat);
  // 生成中不能整份換掉訊息（生成存檔時會把它蓋回去）；名稱、記憶與對話設定照樣可以改
  if (Array.isArray(body.messages) && jobs.has(jobKey(p.id, p.chat)))
    throw Object.assign(new Error('這段對話還在生成中，請等它完成或按「停止」再修改訊息'), { status: 409 });
  // 訊息變少（清空聊天、刪除訊息）時，背景正在整理的記憶已經對不上：先中止並等它結束，再讀一次對話
  if (Array.isArray(body.messages) && body.messages.length < chat.messages.length
    && (memJobs.has(jobKey(p.id, p.chat)) || compressJobs.has(jobKey(p.id, p.chat)))) {
    await stopMemoryJobs(key => key === jobKey(p.id, p.chat));
    chat = store.getChat(p.id, p.chat);
  }
  // 前端讀到之後，這段對話的訊息已經被改過（例如另一個視窗剛產生了新訊息）：不覆蓋，請前端重新讀取
  if (Array.isArray(body.messages) && typeof body.base_ver === 'string' && body.base_ver !== msgVer(chat))
    throw Object.assign(new Error('這段對話在其他視窗有新的變動，為了不覆蓋掉它，這次的修改沒有存檔。已重新讀取最新內容，請再操作一次'), { status: 409, code: 'stale' });
  // 背景正在整理記憶時手動改記憶：整理完會用舊的記憶加新內容蓋回去，手動的修改會不見，所以先擋下
  // 更換名字也會改到記憶，一樣先擋下
  if ((typeof body.memory === 'string' || 'memory_archive' in body || body.rename_user) && (memJobs.has(jobKey(p.id, p.chat)) || compressJobs.has(jobKey(p.id, p.chat))))
    throw Object.assign(new Error('記憶正在背景整理中，請等整理完成再編輯記憶'), { status: 409 });
  // 記憶庫（記憶視窗按「儲存」、清空聊天時一起清空）：先檢查格式，不合格就整個不存
  const arcIn = 'memory_archive' in body ? memlib.cleanArchive(body.memory_archive, chat.memory_archive) : null;
  // 更換這段對話的你：開場白依模板重新套用新名字；記憶與送給 AI 的那段聊天紀錄，只改使用者勾選的位置
  if (body.rename_user && typeof body.rename_user.from === 'string' && typeof body.rename_user.to === 'string') {
    if (jobs.has(jobKey(p.id, p.chat))) throw Object.assign(new Error('這段對話還在生成中，請等它完成或按「停止」再更換名字'), { status: 409 });
    applyRename(p.id, chat, body.rename_user);
  }
  // 清空聊天、一次刪掉好幾則訊息：先把原本的對話完整留一份在垃圾桶（清錯、刪錯了可以還原）
  if (body.snapshot === 'clear' && chat.messages.length) store.snapshotChatToTrash(p.id, chat);
  else if (body.snapshot === 'delete' && Array.isArray(body.messages) && body.messages.length < chat.messages.length) store.snapshotChatToTrash(p.id, chat, '（刪除訊息前）');
  const oldUpto = chat.memory_upto || 0;
  // gen_pending 標記只由生成流程管理；版本欄位格式不對的整理掉（見 store.fixMessage）
  if (Array.isArray(body.messages)) { for (const m of body.messages) delete m.gen_pending; chat.messages = body.messages.map(store.fixMessage); }
  // 清空聊天：「訊息已刪除」的框一起清掉；其他整份換掉訊息的情況，框的位置不能超過訊息數
  if (body.snapshot === 'clear') {
    delete chat.deleted; delete chat.memory_stale; delete chat.memory_error;
    // 清空聊天、保留記憶：記憶庫條目的來源訊息已經不在了，之後都可以回想
    if (!arcIn) for (const e of chat.memory_archive || []) e.from = e.to = null;
  } else if (Array.isArray(body.messages)) {
    clampDeleted(chat);
    const len = chat.messages.length;
    memlib.shiftArchive(chat, v => Math.min(v, len)); // 整份換掉訊息：來源範圍不能超過訊息數
  }
  if (typeof body.title === 'string') chat.title = body.title;
  // 手動編輯記憶、記憶庫：改之前的內容留一版（同一次儲存只留一版），可以「換回上一版」
  const memChanged = typeof body.memory === 'string' && body.memory !== (chat.memory || '');
  const arcChanged = arcIn && JSON.stringify(arcIn) !== JSON.stringify(chat.memory_archive || []);
  if (memChanged || arcChanged) keepMemoryPrev(chat);
  if (typeof body.memory === 'string') {
    chat.memory = body.memory; chat.memory_updated = Date.now();
    delete chat.memory_partial; // 手動寫的記憶不是整理到一半的半成品
    delete chat.memory_stale; // 手動改過記憶：以你寫的為準，不再自動重新整理
    delete chat.memory_error;
  }
  if (arcChanged) {
    if (arcIn.length) chat.memory_archive = arcIn; else delete chat.memory_archive;
    chat.memory_updated = Date.now();
  }
  // 換回上一版記憶（和目前的互換，再按一次就換回來）。舊的上一版沒有記憶庫時，記憶庫不動
  if (body.memory_restore_prev === true) {
    if (!chat.memory_prev) throw Object.assign(new Error('沒有上一版的記憶'), { status: 404 });
    if (memJobs.has(jobKey(p.id, p.chat)) || compressJobs.has(jobKey(p.id, p.chat)))
      throw Object.assign(new Error('記憶正在背景整理中，請等整理完成再換回上一版'), { status: 409 });
    const prev = chat.memory_prev;
    chat.memory_prev = memorySnapshot(chat);
    chat.memory = prev.text; chat.memory_upto = Math.min(prev.upto || 0, chat.messages.length); chat.memory_cut = Math.min(prev.cut || 0, chat.messages.length);
    if (Array.isArray(prev.archive)) {
      const len = chat.messages.length;
      chat.memory_archive = prev.archive;
      memlib.shiftArchive(chat, v => Math.min(v, len));
      if (!chat.memory_archive.length) delete chat.memory_archive;
    }
    chat.memory_updated = Date.now();
    delete chat.memory_partial; delete chat.memory_error;
  }
  if (Number.isInteger(body.memory_upto)) chat.memory_upto = Math.max(0, body.memory_upto);
  if (Number.isInteger(body.memory_cut)) chat.memory_cut = Math.max(0, body.memory_cut); // 清空聊天、分支時重設壓縮的切點
  // 訊息變少（刪除訊息、清空聊天）：記憶進度與壓縮切點不能超過訊息數，不然之後的新訊息會被當成「已整理」而不送給 AI
  const n = chat.messages.length;
  if ((chat.memory_upto || 0) > n) chat.memory_upto = n;
  if ((chat.memory_cut || 0) > n) chat.memory_cut = n;
  // 對話設定：聊天紀錄上限（null = 跟隨預設，0 = 不限）
  if (body.history_cap === null) delete chat.history_cap;
  else if (Number.isInteger(body.history_cap) && body.history_cap >= 0) chat.history_cap = body.history_cap;
  // 這段對話的上下文長度、Temperature、最大回應 tokens（null＝跟隨目前的模型設定）
  for (const k of CHAT_GEN_KEYS) {
    if (!(k in body)) continue;
    if (body[k] === null) { delete chat[k]; continue; }
    const [lo, hi, label] = SETTING_RANGES[k], v = body[k];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi)
      throw Object.assign(new Error(`「${label}」要是 ${lo}～${hi} 之間的數字`), { status: 400 });
    chat[k] = k === 'temperature' ? Math.round(v * 100) / 100 : Math.round(v);
  }
  // 這段對話的思考檔位（null＝跟隨目前的模型設定）
  if ('think' in body) {
    if (body.think === null) delete chat.think;
    else if (CHAT_THINK.includes(body.think)) chat.think = body.think;
    else throw Object.assign(new Error('思考檔位只能是 off、low、medium、high、sim（或 null＝跟隨模型設定）'), { status: 400 });
  }
  // 這段對話的回覆長度、對白比例（null＝跟隨設定頁，'off'＝這段對話不指定）
  for (const k of Object.keys(writing.CHAT_WRITING)) {
    if (!(k in body)) continue;
    if (body[k] === null) delete chat[k];
    else if (writing.validChatWriting(k, body[k])) chat[k] = body[k];
    else throw Object.assign(new Error(`${k === 'reply_length' ? '回覆長度' : '對白比例'}只能是 ${['off', ...Object.keys(writing.CHAT_WRITING[k])].join('、')}（或 null＝跟隨設定頁）`), { status: 400 });
  }
  // 這段對話用哪個使用者設定檔（null＝不指定）
  if (body.persona_id === null) delete chat.persona_id;
  else if (typeof body.persona_id === 'string') {
    if (!store.getPersona(body.persona_id)) throw Object.assign(new Error('找不到這個使用者設定檔'), { status: 404 });
    chat.persona_id = body.persona_id;
  }
  // 這段對話的玩家名字與人設（空白＝用設定頁的）
  for (const k of ['user_name', 'user_persona']) {
    if (typeof body[k] !== 'string') continue;
    const v = k === 'user_name' ? body[k].trim().slice(0, 60) : body[k];
    if (v.trim()) chat[k] = v; else delete chat[k];
  }
  // 自訂了這段對話的名字、又沒有同時指定設定檔：改用自訂的名字（不然固定的使用者設定檔會蓋過）
  // 只給人設不用拿掉設定檔：這段對話的人設本來就優先於設定檔的人設，名字與頭像照用設定檔的
  if (!('persona_id' in body) && typeof body.user_name === 'string' && body.user_name.trim()) delete chat.persona_id;
  // 這段對話停用的世界書（key 見 resolveOwner）
  if (Array.isArray(body.books_off)) {
    const off = [...new Set(body.books_off.filter(k => typeof k === 'string' && /^(world|w:[\w-]{1,80}|emb:[\w-]{1,80})$/.test(k)))];
    if (off.length) chat.books_off = off; else delete chat.books_off;
  }
  // 你扮演的 NPC 名單（只存名字）
  if (Array.isArray(body.npcs)) {
    const list = [...new Set(body.npcs.map(cleanNpc).filter(Boolean))].slice(0, 30);
    if (list.length) chat.npcs = list; else delete chat.npcs;
  }
  // 大世界：每輪最多幾位角色接話（null＝跟隨世界）
  if (body.max_replies === null) delete chat.max_replies;
  else if (Number.isInteger(body.max_replies)) chat.max_replies = Math.min(5, Math.max(1, body.max_replies));
  // 清空聊天時重設在場角色：只收角色 id 的字串（其他格式的略過）
  if ('present' in body) chat.present = Array.isArray(body.present)
    ? [...new Set(body.present.filter(x => typeof x === 'string' && /^[\w-]{1,80}$/.test(x)))].slice(0, 100) : null;
  const saved = store.saveChat(p.id, chat);
  // 整份換掉訊息時拿掉了已經整理進記憶的訊息（例如從較舊的回應重新生成、刪掉之後的訊息）：背景重新整理記憶。
  // 清空聊天時選了「保留記憶」就照使用者的意思不動
  const re = Array.isArray(body.messages) && body.snapshot !== 'clear' && (chat.memory_upto || 0) < oldUpto ? autoResummarize(p.id, p.chat, saved) : false;
  // 'cleared'、'ask' 改過檔案裡的記憶欄位：回傳重新讀的；memory_ask＝量很大，沒有自動整理（記成待重新整理）
  send(res, 200, { ...withVer(re === 'cleared' || re === 'ask' ? store.getChat(p.id, p.chat) : saved),
    ...(re === true ? { memory_updating: true } : {}), ...(re === 'ask' ? { memory_ask: true } : {}) });
});
/**
 * 只改一則訊息（編輯內容、切換版本）：body = { message: 這則的完整內容, base_ver }。
 * 不用整段對話送來送去（對話很長時省流量）；檢查和整份存檔相同：生成中不能改、別的視窗改過就拒絕。
 * 回傳 { msg_ver }（新的訊息版本）
 */
route('PUT', '/api/characters/:id/chats/:chat/messages/:index', async (req, res, p) => {
  const body = await readJsonBody(req);
  const i = Number(p.index);
  if (!store.isChatMessage(body.message)) throw Object.assign(new Error('訊息格式不對：要有 role 與文字 content'), { status: 400 });
  if (jobs.has(jobKey(p.id, p.chat))) throw Object.assign(new Error('這段對話還在生成中，請等它完成或按「停止」再修改訊息'), { status: 409 });
  const chat = store.getChat(p.id, p.chat);
  if (!Number.isInteger(i) || i < 0 || i >= chat.messages.length) throw Object.assign(new Error('找不到這則訊息'), { status: 404 });
  if (typeof body.base_ver === 'string' && body.base_ver !== msgVer(chat))
    throw Object.assign(new Error('這段對話在其他視窗有新的變動，為了不覆蓋掉它，這次的修改沒有存檔。已重新讀取最新內容，請再操作一次'), { status: 409, code: 'stale' });
  // 改了已經整理進記憶的訊息內容：記憶先不動，下次生成完成後再重新整理
  const memory_stale = chat.messages[i].content !== body.message.content && i < (chat.memory_upto || 0) && !!chat.memory?.trim();
  if (memory_stale) chat.memory_stale = true;
  delete body.message.gen_pending; // 標記只由生成流程管理
  keepRaw(chat.messages[i], body.message); // 改了內容的版本：詞彙替換前的原文拿掉
  chat.messages[i] = store.fixMessage(body.message); // 版本欄位格式不對的整理掉（例如 swipes 不是清單）
  if (body.message.npc && !(chat.npcs || []).includes(cleanNpc(body.message.npc))) chat.npcs = [...(chat.npcs || []), cleanNpc(body.message.npc)].filter(Boolean).slice(0, 30);
  store.saveChat(p.id, chat);
  const s = resolveOwner(p.id).settings;
  // memory_stale：這次改到記憶裡的內容；memory_later：之後會自動重新整理（記憶與自動整理都有開）
  send(res, 200, { msg_ver: msgVer(chat), memory_stale, memory_later: memory_stale && !!(s.memory_enabled && s.memory_auto) });
});
/** 刪除、還原訊息共用的檢查：生成中不能改；背景整理記憶先中止（訊息位置會變）；別的視窗改過就拒絕 */
async function chatForMessageOp(p, body) {
  const key = jobKey(p.id, p.chat);
  if (jobs.has(key)) throw Object.assign(new Error('這段對話還在生成中，請等它完成或按「停止」再修改訊息'), { status: 409 });
  await stopMemoryJobs(k => k === key);
  const chat = store.getChat(p.id, p.chat);
  if (typeof body.base_ver === 'string' && body.base_ver !== msgVer(chat))
    throw Object.assign(new Error('這段對話在其他視窗有新的變動，為了不覆蓋掉它，這次的修改沒有存檔。已重新讀取最新內容，請再操作一次'), { status: 409, code: 'stale' });
  clampDeleted(chat);
  return chat;
}
/**
 * 刪除訊息：body = { all: 這則以及之後全部, base_ver }。在原本的位置留一個「訊息已刪除」的框（可以還原），
 * 一次刪好幾則時另外把刪除前的完整對話留一份在垃圾桶。
 * 記憶進度、壓縮切點跟著往前移（只移刪掉的則數：後面已經整理過的訊息不會被當成沒整理、再整理一次）。
 * 回傳 { chat, in_memory: 刪掉的訊息已經整理進記憶（記憶裡可能還留著那段劇情） }
 */
route('POST', '/api/characters/:id/chats/:chat/messages/:index/delete', async (req, res, p) => {
  const body = await readJsonBody(req);
  const chat = await chatForMessageOp(p, body);
  const i = Number(p.index);
  if (!Number.isInteger(i) || i < 0 || i >= chat.messages.length) throw Object.assign(new Error('找不到這則訊息'), { status: 404 });
  const k = body.all === true ? chat.messages.length - i : 1;
  // 刪掉的訊息裡，前幾則已經整理進記憶／已經壓縮（還原時加回去）
  const span = v => Math.max(0, Math.min(k, (v || 0) - i));
  const mem = span(chat.memory_upto), cut = span(chat.memory_cut);
  // 一次刪好幾則：刪除前的完整對話留一份在垃圾桶，框只記它的位置（見 DELETED_KEEP 上面的說明）
  const trash = k > 1 ? store.snapshotChatToTrash(p.id, chat, '（刪除訊息前）') : null;
  // 記憶庫：會被移動的條目記下原本的來源範圍（還原時放回去，見 shiftOnInsert）
  const arc = (chat.memory_archive || []).filter(e => e.from != null && e.to != null && e.to > i).map(e => [e.id, e.from, e.to]);
  const msgs = chat.messages.splice(i, k);
  shiftOnRemove(chat, i, k);
  if (String(p.id).startsWith('world-')) restorePresent(chat, false); // 大世界：在場角色回到剩下的最後一則訊息當時
  const head = m => ({ role: m.role, content: String(m.content || '').slice(0, 300) });
  const d = { id: crypto.randomBytes(6).toString('hex'), i, time: Date.now(), ...(trash ? { trash, from: i, n: k, head: head(msgs[0]) } : { msgs }), mem, cut, ...(arc.length ? { arc } : {}) };
  chat.deleted = [...(chat.deleted || []), d].slice(-DELETED_KEEP);
  const saved = store.saveChat(p.id, chat);
  // 刪掉的訊息已經整理進記憶：記憶的文字不會自己改掉，背景從頭重新整理
  const re = mem > 0 && chat.memory?.trim() ? autoResummarize(p.id, p.chat, saved) : false;
  let out = re === 'cleared' || re === 'ask' ? store.getChat(p.id, p.chat) : saved;
  if (re === 'cleared') {
    // 這次刪除把記憶清空了（原本的留成上一版）：框記下來，還原時把那一版換回來（見 restoreClearedMemory）。
    // 上一版記的進度已經是刪除後往前移過的，所以另外記下刪除前「刪掉的訊息裡有幾則整理過／壓縮過」（清空時框上的 mem、cut 會被歸零）
    const box = (out.deleted || []).find(x => x.id === d.id);
    if (box && out.memory_prev) {
      box.mem_cleared = { time: out.memory_prev.time || 0, mem, cut };
      out = store.saveChat(p.id, out, { touch: false });
    }
  }
  send(res, 200, { chat: withVer(out), in_memory: mem > 0 && !!chat.memory?.trim(),
    memory_updating: re === true, memory_cleared: re === 'cleared', memory_ask: re === 'ask' });
});
/**
 * 還原刪除的訊息：放回框的位置。刪除之後又有新訊息時要指定 mode：
 * branch＝目前的完整對話先存成分支、drop＝刪掉那些新訊息（刪除前的對話留一份在垃圾桶）。沒指定就回 409（code: newer, count）
 * 回傳 { chat, branch: 分支的 id, gap: 放回的訊息不在記憶裡（記憶進度已經超過它） }
 */
route('POST', '/api/characters/:id/chats/:chat/deleted/:did/restore', async (req, res, p) => {
  const body = await readJsonBody(req);
  const chat = await chatForMessageOp(p, body);
  const d = (chat.deleted || []).find(x => x.id === p.did);
  if (!d) throw Object.assign(new Error('找不到這筆刪除紀錄（可能已經關掉，或在其他視窗還原了）'), { status: 404 });
  const msgs = deletedMsgs(d); // 先讀：垃圾桶裡的已經清掉時，什麼都不動
  const newer = newerThan(chat, d);
  let branch = null;
  // 要拿掉的新訊息裡有已經整理進記憶的：記憶也要重新整理
  const dropMem = newer.some(j => j < (chat.memory_upto || 0));
  if (newer.length) {
    if (!['branch', 'drop'].includes(body.mode))
      throw Object.assign(new Error(`這則刪除之後又有 ${newer.length} 則訊息，還原會回到刪除當時的狀態`), { status: 409, code: 'newer', count: newer.length });
    if (body.mode === 'branch') branch = branchChat(p.id, p.chat, chat.messages.length - 1).id; // 檔案裡的就是現在的完整對話
    else store.snapshotChatToTrash(p.id, chat, '（還原刪除的訊息前）');
    for (const j of newer.reverse()) { chat.messages.splice(j, 1); shiftOnRemove(chat, j, 1); }
  }
  chat.deleted = chat.deleted.filter(x => x !== d);
  const at = Math.min(d.i, chat.messages.length);
  chat.messages.splice(at, 0, ...msgs);
  const gap = shiftOnInsert(chat, at, msgs.length, d);
  // 這筆刪除當初清空了記憶：記憶跟著訊息一起換回來（不用重新整理）
  const memory_restored = restoreClearedMemory(chat, d, at);
  if (!chat.deleted.length) delete chat.deleted;
  if (String(p.id).startsWith('world-')) restorePresent(chat, false);
  const saved = store.saveChat(p.id, chat);
  // 放回的訊息不在記憶裡（刪除後記憶重新整理過）、或拿掉了整理過的新訊息：背景重新整理記憶
  const re = !memory_restored && (gap || dropMem) ? autoResummarize(p.id, p.chat, saved) : false;
  send(res, 200, { chat: withVer(re === 'cleared' || re === 'ask' ? store.getChat(p.id, p.chat) : saved), branch, gap: gap && re !== true && re !== 'ask',
    memory_updating: re === true, memory_ask: re === 'ask', memory_restored });
});
// 關掉「訊息已刪除」的框（刪掉的訊息就不留了）。不算對話有變動：對話清單的順序不變
route('DELETE', '/api/characters/:id/chats/:chat/deleted/:did', (req, res, p) => {
  // 生成中：生成存檔時會用它讀到的那份對話（含這個框）蓋回去，先擋下
  if (jobs.has(jobKey(p.id, p.chat))) throw Object.assign(new Error('這段對話還在生成中，請等它完成再關掉'), { status: 409 });
  const chat = store.getChat(p.id, p.chat);
  const before = (chat.deleted || []).length;
  chat.deleted = (chat.deleted || []).filter(x => x?.id !== p.did);
  if (!chat.deleted.length) delete chat.deleted;
  if ((chat.deleted || []).length !== before) store.saveChat(p.id, chat, { touch: false });
  send(res, 200, { deleted: chat.deleted || [] });
});
// 狀態欄：面板上手動修改目前狀態（寫進「目前狀態」所在的那則訊息、那個版本，標 edited）。
// 生成中不能改（會和這次回覆的狀態互相覆蓋）；base_ver：畫面讀到的訊息版本，和伺服器上的不一樣就拒絕
route('PUT', '/api/characters/:id/chats/:chat/status', async (req, res, p) => {
  const body = await readJsonBody(req);
  const owner = resolveOwner(p.id);
  if (!hasStatusFields(owner.status)) throw Object.assign(new Error(owner.kind === 'world' ? '這個世界沒有設定狀態欄位' : '這張角色卡沒有設定狀態欄位'), { status: 400 });
  // 大世界：member＝要改的是哪個角色（玩家欄位不用指定）
  const member = owner.kind === 'world' && typeof body.member === 'string' ? body.member : null;
  if (owner.kind === 'world' && body.char && !owner.members.some(m => m.id === member)) throw Object.assign(new Error('這個角色不在世界裡'), { status: 400 });
  if (jobs.has(jobKey(p.id, p.chat))) throw Object.assign(new Error('這段對話還在生成中，請等它完成或按「停止」再修改狀態'), { status: 409 });
  const chat = store.getChat(p.id, p.chat);
  if (typeof body.base_ver === 'string' && body.base_ver !== msgVer(chat))
    throw Object.assign(new Error('這段對話在其他視窗有新的變動，為了不覆蓋掉它，這次的修改沒有存檔。已重新讀取最新內容，請再操作一次'), { status: 409, code: 'stale' });
  const vals = cleanManualEdit(owner.kind === 'world' ? memberDef(owner.status, member) : owner.status, body);
  if (owner.kind === 'world') applyWorldManualStatus(chat.messages, owner.status, member, vals);
  else applyManualStatus(chat.messages, owner.status, vals);
  send(res, 200, withVer(store.saveChat(p.id, chat)));
});
// 只加入一則你這一側的訊息、不讓 AI 回應（例如你的角色說完，再用 NPC 補一句，最後才讓 AI 接話）
route('POST', '/api/characters/:id/chats/:chat/messages', async (req, res, p) => {
  if (jobs.has(jobKey(p.id, p.chat))) throw Object.assign(new Error('這段對話還在生成中，請等它完成或按「停止」'), { status: 409 });
  const { content, npc, narration } = await readJsonBody(req);
  if (typeof content !== 'string' || !content.trim()) throw Object.assign(new Error('訊息是空的'), { status: 400 });
  const chat = store.getChat(p.id, p.chat);
  chat.messages.push(userMessage(chat, content, { npc, narration }));
  send(res, 200, withVer(store.saveChat(p.id, chat)));
});
// 對話設定：這段對話會用到的世界書（off＝這段對話停用）
route('GET', '/api/characters/:id/chats/:chat/books', (req, res, p) => {
  const chat = store.getChat(p.id, p.chat);
  const owner = resolveOwner(p.id);
  const off = new Set(chat.books_off || []);
  const global = new Set(owner.settings.world_ids || []);
  send(res, 200, owner.allBooks().map(b => ({
    key: b._key, name: b.name || '未命名世界書', count: (b.entries || []).length, off: off.has(b._key),
    source: b._key === 'world' ? '世界專屬' : b._key.startsWith('emb:') ? '角色卡內嵌' : global.has(b._key.slice(2)) ? '全域' : '連結',
  })));
});
// 請 AI 整理記憶（full = 從頭重新整理；from = 只整理近期：從這則開始，更早還沒整理的跳過）
route('POST', '/api/characters/:id/chats/:chat/memory', async (req, res, p) => {
  const { full, from } = await readJsonBody(req);
  if (from != null && !(Number.isInteger(from) && from >= 0)) throw Object.assign(new Error('整理的起點不對'), { status: 400 });
  send(res, 200, await summarizeChat(p.id, p.chat, { full: !!full, start: from || 0 }));
});
// 記憶視窗按「AI 整理新訊息」／「全部重新整理」之前：估算要呼叫幾次（ask＝量很大，先問你要怎麼整理）
route('GET', '/api/characters/:id/chats/:chat/memory-plan', (req, res, p, q) => {
  const full = q.get('full') === '1';
  const owner = resolveOwner(p.id);
  const chat = store.getChat(p.id, p.chat);
  applyChatSettings(owner, chat); // 這段對話自己的上下文長度、回應長度
  const to = chat.messages.length;
  const start = full ? 0 : Math.min(chat.memory_upto || 0, to);
  if (start >= to) return send(res, 200, { ask: false, total: to, all: null, recent: null });
  const plan = summarizePlan(owner, chat, start, to, full ? '' : chat.memory || '');
  send(res, 200, { ...plan, total: to, ask: plan.all.chunks >= IMPORT_ASK_CHUNKS });
});
route('DELETE', '/api/characters/:id/chats/:chat', async (req, res, p) => {
  stopJobs(j => j.char_id === p.id && j.chat_id === p.chat);
  await stopMemoryJobs(key => key === jobKey(p.id, p.chat));
  store.deleteChat(p.id, p.chat); send(res, 200, { ok: true });
});

route('POST', '/api/generate', handleGenerate);
// 重新接上進行中的生成：先送出目前為止的內容，之後繼續串流
route('GET', '/api/generate/:id/:chat', (req, res, p) => {
  const job = jobs.get(jobKey(p.id, p.chat));
  if (!job) return send(res, 404, { error: '沒有進行中的生成' });
  attachListener(job, res);
  // info 可能是 null：導演還在規劃、還沒開始任何一則訊息（phase = 'director'）
  res.write(`data: ${JSON.stringify({ type: 'start', info: job.info, phase: job.phase || null, message_index: job.message_index, text: job.text, reasoning: job.reasoning })}\n\n`);
  if (job.plan) res.write(`data: ${JSON.stringify({ type: 'director', status: 'done', plan: job.plan })}\n\n`);
});
route('POST', '/api/generate/stop', async (req, res) => {
  const { char_id, chat_id } = await readJsonBody(req);
  const job = jobs.get(jobKey(char_id, chat_id));
  if (job) job.ac.abort();
  send(res, 200, { ok: !!job });
});
route('POST', '/api/prompt-preview', async (req, res) => {
  const { char_id, chat_id } = await readJsonBody(req);
  const chat = store.getChat(char_id, chat_id);
  const owner = resolveOwner(char_id);
  applyChatSettings(owner, chat);
  // 大世界輪流發言：顯示第一位角色實際收到的樣子（共用的開頭＋他專用的最後一段）
  const turns = owner.kind === 'world' && (chat.turn_mode || owner.world.turn_mode) === 'turns' && owner.members.length;
  const r = owner.build(historyFor(chat, owner.settings), chat.memory, turns ? { speaker: owner.members[0].id } : null, statusOpts(owner, chat));
  delete r.info.history_tokens;
  r.info.memory_cut = memoryCutIndex(chat, owner.settings);
  r.info.history_cap = owner.settings.history_cap; // 這段對話實際套用的聊天紀錄上限（0 = 不限）
  if (turns) r.info.preview_note = `輪流發言：以下是輪到「${owner.members[0].card.name}」時送出的內容；其他角色只有最後一段不同。`;
  send(res, 200, r);
});

// 大世界
route('GET', '/api/bigworlds', (req, res) => send(res, 200, store.listBigWorlds()));
route('POST', '/api/bigworlds', async (req, res) => {
  const body = await readJsonBody(req);
  if (body.data != null && (typeof body.data !== 'object' || Array.isArray(body.data))) throw Object.assign(new Error('世界的資料（data）格式不對'), { status: 400 });
  const id = store.saveBigWorld(null, body.data, body.cover ? decodeDataUrl(body.cover) : undefined);
  send(res, 200, withCardVer('bigworld', id, store.getBigWorld(id))); // ver：編輯頁按「儲存」繼續編輯時，下次存檔要帶回來比對
});
route('GET', '/api/bigworlds/:id', (req, res, p) => send(res, 200, withCardVer('bigworld', p.id, store.getBigWorld(p.id))));
route('PUT', '/api/bigworlds/:id', async (req, res, p) => {
  const body = await readJsonBody(req);
  store.getBigWorld(p.id);
  checkCardVer('bigworld', p.id, body);
  // 沒帶 data 時不能存：會被整理成一個空白的「未命名世界」，蓋掉原本的設定與成員
  if (!body.data || typeof body.data !== 'object' || Array.isArray(body.data)) throw Object.assign(new Error('缺少世界的資料（data）'), { status: 400 });
  // cover：新圖片；remove_cover：改回預設封面
  store.saveBigWorld(p.id, body.data, body.cover ? decodeDataUrl(body.cover) : body.remove_cover ? null : undefined);
  send(res, 200, withCardVer('bigworld', p.id, store.getBigWorld(p.id)));
});
/**
 * 匯出世界卡（JSON）：存檔裡的世界設定（spec: tavern_bigworld_v1），成員多帶角色名稱方便辨認。
 * 不含封面、成員的角色卡與對話；成員的 id 只在這個酒館裡有意義
 */
function exportBigWorld(id) {
  const w = store.getBigWorld(id);
  const data = store.normalizeBigWorld(w);
  const names = new Map(w.members.map(m => [m.id, m.missing ? null : m.name]));
  data.members = data.members.map(m => ({ name: names.get(m.id) ?? null, ...m }));
  const json = { ...data, created: w.created || undefined, updated: w.updated || undefined };
  return { filename: `${data.name}.json`, type: 'application/json; charset=utf-8', data: Buffer.from(JSON.stringify(json, null, 2)) };
}
route('GET', '/api/bigworlds/:id/export', (req, res, p) => sendExport(res, exportBigWorld(p.id)));
route('DELETE', '/api/bigworlds/:id', async (req, res, p) => {
  stopJobs(j => j.char_id === store.WORLD_PREFIX + p.id);
  await stopMemoryJobs(key => key.startsWith(store.WORLD_PREFIX + p.id + '/'));
  store.deleteBigWorld(p.id); send(res, 200, { ok: true });
});
// 整理角色卡規則（世界設定 → 提示詞）：用世界編輯器目前（還沒存檔）的內容，請 AI 把共用規則挑出來。
// body：{ world_prompt, members: [{ id, sys_mode, sys_custom }], estimate_only }
// estimate_only：只回傳 API 是否設定好、使用的模型與預估用量，不呼叫 AI
const organize = require('./lib/organize');
/** API 有沒有設定好（沒有金鑰、沒有選模型時回傳原因；本機或區網自己架的模型不需要金鑰） */
function apiProblem(s) {
  const model = ((s[s.provider] || {}).model || '').trim();
  const local = s.provider === 'openai' && isSelfHosted(s.openai?.base_url);
  // 輔助模型帶著自己設定檔的金鑰（_key）
  const hasKey = typeof s._key === 'string' ? !!s._key : store.keyStatus()[s.provider]?.set;
  if (!local && !hasKey) return '尚未設定 API 金鑰';
  if (!model) return '尚未選擇模型';
  return '';
}
route('POST', '/api/bigworlds/organize-rules', async (req, res) => {
  const body = await readJsonBody(req);
  const settings = store.getSettings();
  const members = [];
  for (const m of Array.isArray(body.members) ? body.members : []) {
    if (!m || m.sys_mode === 'none') continue; // 不套用的角色沒有規則要整理
    let ch;
    try { ch = store.getCharacter(String(m.id)); } catch { continue; }
    const rules = m.sys_mode === 'custom' ? String(m.sys_custom || '') : ch.data.system_prompt || '';
    if (rules.trim()) members.push({ ref: `M${members.length + 1}`, id: ch.id, name: ch.data.name, rules });
  }
  const messages = organize.buildMessages(body.world_prompt, members, { main: settings.main_prompt, world: settings.world_prompt });
  // 交給輔助模型時先用它；輔助模型還沒設定好（沒有金鑰、沒選模型）而且有開「改用主模型再試」時，直接用主模型
  const aux = auxFor(settings, 'organize'); // 剛失敗過（等待時間內）：直接用主模型
  const auxProblem = aux ? apiProblem(aux) : '';
  const first = aux && !auxProblem ? aux : settings;
  const modelOf = s => (s[s.provider] || {}).model || '';
  const info = {
    problem: aux && auxProblem && !settings.aux_fallback ? `輔助模型「${aux._aux.name}」${auxProblem}` : apiProblem(first),
    provider: first.provider, model: modelOf(first), aux: first === aux ? aux._aux.name : '',
    members: members.map(m => ({ id: m.id, name: m.name })), input_tokens: organize.estimate(messages),
  };
  if (body.estimate_only) return send(res, 200, info);
  if (info.problem) return send(res, 400, { error: `${info.problem}，請先到「設定 → API 設定」設定好再整理` });
  if (!members.length) return send(res, 400, { error: '沒有需要整理的角色規則（角色卡沒有系統提示，或都設成「不套用」）' });
  let out = '', reasoning = '';
  const ac = new AbortController();
  // 關掉預覽或視窗：停止生成。要聽 res 的 close：新版 Node 讀完請求內容時 req 就已經觸發過 close，之後取消不會再通知
  res.on('close', () => { if (!res.writableEnded) ac.abort(); });
  // 回應上限至少 8192：思考型模型的思考也算在裡面，太小會只想完、沒寫出結果
  let r;
  const call = s => {
    out = ''; reasoning = '';
    return streamChat({ signal: ac.signal, settings: { ...s, temperature: 0.2, max_tokens: Math.max(s.max_tokens || 0, 8192) },
      messages, onText: t => { out += t; }, onReasoning: t => { reasoning += t; } });
  };
  try {
    try { r = await call(first); if (first === aux) auxDown.delete(aux._aux.id); } catch (err) {
      // 輔助模型出錯：有開「改用主模型再試」（而且主模型設定好了）就換主模型；沒開就在錯誤加上輔助模型的名字
      if (first !== aux || ac.signal.aborted) throw err;
      if (!settings.aux_fallback || apiProblem(settings)) { err.message = `輔助模型「${aux._aux.name}」${err.message || ''}`; throw err; }
      markAuxDown(aux, `輔助模型「${aux._aux.name}」${err.message || err}`);
      info.model = modelOf(settings); info.provider = settings.provider; info.aux = '';
      r = await call(settings);
    }
  } catch (err) {
    if (ac.signal.aborted) return; // 使用者取消（關掉預覽）：正常結束，畫面那邊已經不在等回應
    throw err;
  }
  // 原始回覆先存在 data/organize-last.txt：整理失敗（看不懂、被截斷、有角色沒拿到結果）時用來查原因，下次整理會覆蓋。
  // 每位角色都拿到結果就刪掉：裡面是角色設定與劇情內容，不必一直留在硬碟上
  const lastFile = path.join(path.dirname(WINDOW_FILE), 'organize-last.txt');
  try {
    fs.writeFileSync(lastFile,
      `時間：${new Date().toLocaleString('zh-TW', { hour12: false })}\n模型：${info.model}\n結束原因：${r.stop_reason || '（未提供）'}\n\n===== 回覆 =====\n${out}\n\n===== 思考內容 =====\n${reasoning || '（無）'}\n`);
  } catch { /* 存不了不影響整理 */ }
  const parsed = organize.parseResult(out, members.map(m => m.ref), { stopReason: r.stop_reason, reasoning });
  if (members.every(m => m.ref in parsed.keep)) { try { removePath(lastFile); } catch { /* 刪不掉：下次整理會覆蓋 */ } }
  send(res, 200, {
    ...info, usage: r.usage || null, shared: parsed.shared, conflicts: parsed.conflicts,
    // keep 為 null：AI 沒有回傳這位角色的結果（套用時保留原本的內容）
    results: members.map(m => ({ id: m.id, name: m.name, original: m.rules, keep: m.ref in parsed.keep ? parsed.keep[m.ref] : null })),
  });
});
route('GET', '/api/bigworlds/:id/cover', (req, res, p) => {
  sendFile(res, store.getBigWorldCoverPath(p.id) || path.join(PUBLIC, 'world-cover.svg'));
});

// 世界書
route('GET', '/api/worlds', (req, res) => send(res, 200, store.listWorlds()));
route('POST', '/api/worlds', async (req, res) => {
  const body = await readJsonBody(req);
  const book = normalizeBook(body.entries || body.name ? body : { entries: [] }) || { entries: [] };
  book.name = body.name || book.name || '新世界書';
  send(res, 200, { id: store.saveWorld(null, book) });
});
route('POST', '/api/worlds/import', async (req, res) => {
  const buf = await readBody(req);
  let obj;
  if (png.isPng(buf)) obj = normalizeCard(png.extractCard(buf)).character_book;
  else {
    try { obj = JSON.parse(buf.toString('utf8').replace(/^﻿/, '')); } catch { throw Object.assign(new Error('JSON 格式錯誤'), { status: 400 }); }
    if (obj.data && obj.data.character_book) obj = obj.data.character_book; // 從角色卡取出內嵌世界書
  }
  let book;
  try { book = obj && typeof obj === 'object' ? normalizeBook(obj) : null; } catch { book = null; }
  if (!book || !Object.keys(book.entries || {}).length) throw Object.assign(new Error('檔案中沒有世界書資料（找不到任何條目）'), { status: 400 });
  let fname = '匯入的世界書';
  try { fname = decodeURIComponent(req.headers['x-filename'] || fname); } catch { /* 檔名格式錯誤：用預設名稱 */ }
  book.name = book.name || fname.replace(/\.(json|png)$/i, '');
  send(res, 200, { id: store.saveWorld(null, book) });
});
route('GET', '/api/worlds/:id', (req, res, p) => send(res, 200, withCardVer('world', p.id, store.getWorld(p.id))));
route('PUT', '/api/worlds/:id', async (req, res, p) => {
  store.getWorld(p.id);
  const body = await readJsonBody(req);
  checkCardVer('world', p.id, body);
  const book = normalizeBook(body);
  if (!book) throw Object.assign(new Error('世界書格式錯誤'), { status: 400 });
  book.name = body.name || '未命名';
  store.saveWorld(p.id, book);
  send(res, 200, withCardVer('world', p.id, store.getWorld(p.id)));
});
route('DELETE', '/api/worlds/:id', (req, res, p) => { store.deleteWorld(p.id); send(res, 200, { ok: true }); });
route('GET', '/api/worlds/:id/export', (req, res, p) => sendExport(res, EXPORTS.world({ id: p.id })));

// ---------- 請求來源檢查 ----------
// 1. Host 必須是酒館自己的位址：擋掉 DNS rebinding（惡意網域把自己解析成 127.0.0.1 或這台電腦的區網位址，假裝是同一個網站）。
//    開放區網時也一樣要檢查（只多接受 IP 位址與這台電腦的名稱），不然這台電腦的瀏覽器開到惡意網頁時，
//    那個網頁的請求算「這台電腦自己」、不用存取碼，就能讀走金鑰（見 lib/lan-auth.js 的 hostAllowed）
// 2. 瀏覽器帶來的 Origin 必須是酒館自己：擋掉你瀏覽其他網站時，那個網頁偷偷對酒館送出請求
/** 這個請求是不是從這台電腦自己發出的（看連線的來源位址，不看可以偽造的標頭） */
function isLoopback(req) { return /^(127\.|::1$|::ffff:127\.)/.test(req.socket?.remoteAddress || ''); }
// 開放區網時（HOST 不是本機位址），其他裝置要先輸入存取碼（lib/lan-auth.js）；只允許本機時完全不用
const LAN_MODE = !['127.0.0.1', 'localhost', '::1'].includes(HOST);
const lanAuth = LAN_MODE ? createLanAuth({ file: path.join(path.dirname(WINDOW_FILE), 'lan-code.txt'), fixed: process.env.TAVERN_ACCESS_CODE }) : null;
function requestAllowed(req, isApi) {
  if (!hostAllowed(req.headers.host, { lan: LAN_MODE })) return false;
  if (!isApi) return true;
  if (req.headers['sec-fetch-site'] === 'cross-site') return false;
  const origin = req.headers.origin;
  if (!origin) return true; // 非瀏覽器的工具（例如 curl）或同源的 GET 不帶 Origin
  try { return new URL(origin).host === String(req.headers.host || '').toLowerCase(); } catch { return false; } // 包含 Origin: null
}

// ---------- 伺服器 ----------
const server = http.createServer(async (req, res) => {
  // 每個回應都帶：瀏覽器不要自己猜檔案類型（例如把上傳的圖片當成網頁執行）；
  // 開外部圖片、連結時不要送出 Referer（對方網站不會知道你在用 http://127.0.0.1:8000 的酒館）
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  try {
    const url = new URL(req.url, 'http://localhost');
    // 格式錯誤的網址（例如 /%E0）：回傳 400，不能讓伺服器當掉（任何網頁都能送出這種請求）
    let pathname;
    try { pathname = decodeURIComponent(url.pathname); } catch { return send(res, 400, { error: '網址格式錯誤' }); }
    if (!requestAllowed(req, pathname.startsWith('/api/'))) {
      console.warn(`[安全] 已拒絕來源不明的請求：${req.method} ${pathname}（Host: ${req.headers.host || '-'}，Origin: ${req.headers.origin || '-'}）`);
      return send(res, 403, { error: '拒絕來自其他網站的請求' });
    }
    if (lanAuth && await lanAuth.handle(req, res, pathname, isLoopback(req))) return;
    if (restoring && pathname.startsWith('/api/') && req.method !== 'GET' && !RESTORE_ALLOWED.has(pathname))
      return send(res, 503, { error: '正在還原資料，請等它完成再操作（完成後頁面會重新載入）' });
    if (pathname.startsWith('/api/')) {
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = r.re.exec(pathname);
        if (!m) continue;
        const params = Object.fromEntries(r.keys.map((k, i) => [k, m[i + 1]]));
        return await r.handler(req, res, params, url.searchParams);
      }
      return send(res, 404, { error: '找不到 API' });
    }
    // 靜態檔案
    const file = path.normalize(path.join(PUBLIC, pathname === '/' ? 'index.html' : pathname));
    if (!file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); return res.end('Not found'); }
    sendFile(res, file, file.endsWith('.html') ? { 'Content-Security-Policy': CSP } : {});
  } catch (err) {
    if (err.status === 502) console.warn('[API] ' + err.message);
    else if (!err.status || err.status >= 500) console.error(err);
    if (res.headersSent) return res.end();
    // code：預期中的狀況（有 status 的）才帶，例如 card_stale、stale，畫面依它決定要怎麼處理
    send(res, err.status || 500, { error: err.message || String(err), ...(err.status && typeof err.code === 'string' ? { code: err.code } : {}) });
  }
});

const urlFor = port => `http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${port}`;
// 認出「這個埠上的是不是 AI 酒館」用（埠被佔用時，問一下是不是另一個酒館在執行）
route('GET', '/api/ping', (req, res) => send(res, 200, { app: 'ai-tavern' }));
/**
 * 這個埠上的是不是 AI 酒館：問 /api/ping（舊版沒有這個 API，再看 /api/settings 的格式）。
 * 等最多 1.5 秒；連不上、回應不對都當成別的程式
 */
async function isTavernAt(port) {
  const get = async p => {
    const res = await fetch(urlFor(port) + p, { signal: AbortSignal.timeout(1500) });
    return res.ok ? res.json() : null;
  };
  try { if ((await get('/api/ping'))?.app === 'ai-tavern') return true; } catch { /* 繼續試舊版的判斷 */ }
  try { const j = await get('/api/settings'); return !!(j && j.settings && typeof j.settings === 'object' && 'personas' in j.settings && 'backup_keep' in j.settings); }
  catch { return false; }
}
/** 試著在這個埠啟動：成功回傳 true，埠被佔用回傳 false，其他錯誤丟出 */
const tryListen = port => new Promise((resolve, reject) => {
  const onErr = err => { server.off('listening', onOk); err.code === 'EADDRINUSE' ? resolve(false) : reject(err); };
  const onOk = () => { server.off('error', onErr); resolve(true); };
  server.once('error', onErr);
  server.once('listening', onOk);
  server.listen(port, HOST);
});
const PORT_TRIES = 20; // 8000 被別的程式佔用時，往後找 8001～8019
/**
 * resolve({ url, existing })：existing = true 表示已有另一個 AI 酒館在執行（直接打開它的視窗）。
 * 埠被佔用時先確認是不是酒館：是就打開它；不是（例如 SillyTavern 預設也用 8000、或其他開發工具）就改用下一個空的埠
 */
let startupBackupRun = null; // 啟動時的自動備份（Promise）：結束前要先等它做完
const ready = (async () => {
  let port = PORT;
  for (let i = 0; ; i++) {
    if (await tryListen(port)) break;
    if (await isTavernAt(port)) {
      console.log(`\n  埠 ${port} 上已經有 AI 酒館在執行，直接開啟它的視窗。\n`);
      return { url: urlFor(port), existing: true };
    }
    if (i + 1 >= PORT_TRIES) throw new Error(`埠 ${PORT}～${port} 都被其他程式佔用，請關掉其中一些程式，或用環境變數 PORT 指定別的埠`);
    console.log(`  埠 ${port} 被其他程式佔用（不是 AI 酒館），改用 ${port + 1}…`);
    port++;
  }
  const URL_BASE = urlFor(port);
  if (port !== PORT) console.log(`\n  注意：埠 ${PORT} 被其他程式佔用，這次改用 ${port}。在瀏覽器打開時請用下面的網址。`);
  console.log(`\n  AI 酒館已啟動： ${URL_BASE}\n`);
  if (lanAuth) console.log(`  區網模式：其他裝置第一次連線時要輸入存取碼  ${lanAuth.code()}\n  （存在 ${path.join(path.dirname(WINDOW_FILE), 'lan-code.txt')}；刪掉這個檔案再重新啟動會換一組，也可以用環境變數 TAVERN_ACCESS_CODE 指定）\n`);
  // 備份實際存放的位置（資料用 TAVERN_DATA_DIR 放在別處時也正確）：在程式資料夾裡就顯示相對路徑
  const backupPath = name => {
    const p = path.join(backup.BACKUP_DIR, name), rel = path.relative(__dirname, p);
    return rel.startsWith('..') || path.isAbsolute(rel) ? p : rel.replace(/\\/g, '/');
  };
  // 舊版的資料結構：整理成每個角色／世界一個資料夾（在處理任何請求之前同步完成）
  try {
    const n = store.migrateLayout();
    if (n) console.log(`  已把 ${n} 個角色／世界整理成各自的資料夾（對話一起搬進去；舊資料的原樣複本在 ${backupPath('before-folder-layout-*')}）`);
  } catch (e) { console.warn('[整理資料夾] 失敗：', e.message); }
  // 程式預設值改過的欄位：舊資料維持原本的值（例如 Temperature 0.9），不要在不知不覺中跟著變
  try { const p = store.pinChangedDefaults(); if (p.length) console.log(`  已保留原本的設定值：${p.join('、')}（程式的預設值改了，但你的設定維持不變）`); }
  catch (e) { console.warn('[設定] 保留原本的設定值失敗：', e.message); }
  // 舊版的對話沒有固定使用者設定檔（一律跟著設定頁）：一次性地固定到目前使用中的
  try { store.ensurePersonas(); const n = store.pinChatPersonas(); if (n) console.log(`  已把 ${n} 段對話固定使用目前的使用者設定檔（之後在設定頁切換不會影響它們）`); }
  catch (e) { console.warn('[設定] 固定對話的使用者設定檔失敗：', e.message); }
  // 一定有一個使用中的模型設定檔：舊資料沒有的話，用目前的設定（含金鑰）建立一個
  try { const p = store.ensureProfile(); if (p) console.log(`  已用目前的設定建立模型設定檔「${p.name}」`); }
  catch (e) { console.warn('[設定] 建立模型設定檔失敗：', e.message); }
  // 清掉垃圾桶裡超過保留天數的項目（在啟動訊息之後做：出問題時啟動紀錄裡看得到進行到哪裡）
  try { const n = store.purgeTrash(); if (n) console.warn(`[垃圾桶] 有 ${n} 個過期的項目刪不掉（可能正被其他程式使用），下次啟動時再試`); }
  catch (e) { console.warn('[垃圾桶] 清理過期項目失敗：', e.message); }
  // 每次啟動自動備份一次（和上一份完全相同時略過），並刪掉超過保留份數的舊備份
  // 非同步進行：讀檔、壓縮時伺服器照常回應（開程式時第一頁不會因為備份而變慢）
  startupBackupRun = backup.startupBackupAsync(store.getSettings().backup_keep)
    .then(name => { if (name) console.log(`  已自動備份：${backupPath(name)}`); })
    .catch(e => console.warn('[備份] 自動備份失敗：', e.message || e));
  return { url: URL_BASE, existing: false };
})();

/**
 * 結束伺服器前的收尾（關閉視窗時由 launch.js 呼叫）：
 * 1. 停下所有生成，已經產生的內容照樣存檔（每段最多等 5 秒）
 * 2. 中止背景整理記憶
 * 3. 再備份一次（程式開著好幾天時，關閉前的資料也有備份；和上一份相同時略過）
 */
async function shutdown() {
  const timeout = ms => new Promise(r => setTimeout(r, ms));
  const running = [...jobs.values()];
  for (const job of running) job.ac.abort();
  await Promise.race([Promise.allSettled(running.map(j => j.done)), timeout(5000)]);
  await Promise.race([stopMemoryJobs(), timeout(3000)]);
  await startupBackupRun; // 啟動時的備份還沒做完：先等它（兩份同時寫會互相干擾）
  try {
    const keep = store.getSettings().backup_keep;
    if (keep > 0) { const name = await backup.startupBackupAsync(keep); if (name) console.log(`  結束前已備份：${path.join(backup.BACKUP_DIR, name)}`); }
  } catch (e) { console.warn('[備份] 結束前備份失敗：', e.message || e); }
}

module.exports = { server, ready, WINDOW_FILE, lastHeartbeat: () => lastBeat, shutdown };
