// 記憶庫（分層記憶）：記錄員的輸出格式與解析、條目的整理與檢查。設計見 docs/記憶庫設計稿.md
// 核心記憶（chat.memory）照舊每次都送；記憶庫（chat.memory_archive）是一則一則的過去細節，對話提到關鍵字時才回想（lib/prompt.js 的 recallArchive）
'use strict';
const crypto = require('crypto');

const ARCHIVE_MAX = 1000; // 每段對話最多幾則
const TITLE_MAX = 30;
const CONTENT_MAX = 1000;
const KEY_LEN_MAX = 30;
const AUTO_KEYS_MAX = 8; // 記錄員寫的關鍵字最多幾個
const MANUAL_KEYS_MAX = 20; // 手動編輯時最多幾個

const len = s => Array.from(String(s)).length;
const cut = (s, n) => (len(s) > n ? Array.from(String(s)).slice(0, n).join('') : String(s));
const newId = () => crypto.randomBytes(4).toString('hex');
/** 去掉前後的引號、括號與標題符號 */
const unquote = s => String(s).trim().replace(/^[\s#*「『"'“‘【《〈(（\[]+|[\s*」』"'”’】》〉)）\]]+$/g, '').trim();

/**
 * 整理記憶時接在 user 訊息最後的格式說明（語言提醒之前）。不寫進 memory_prompt：改過記錄員提示詞的人照樣能用。
 * names：不要當關鍵字的名字（角色、你、大世界的登場角色）
 */
function archiveNote(names = []) {
  const list = [...new Set(names.map(n => String(n || '').trim()).filter(Boolean))];
  return [
    '[記憶庫]',
    '除了更新記憶，也請把「新的對話內容」裡發生的事寫成記憶庫條目，把細節保存下來；之後的對話提到相關的事時，會再拿出來給角色回想。',
    '這次請照下面的格式輸出（以這裡為準），不要加其他說明：',
    '<memory>',
    '（整合後的完整記憶，內容與規則照上面的指示）',
    '</memory>',
    '<archive>',
    '## 條目標題',
    '關鍵字：關鍵字一、關鍵字二、關鍵字三',
    '條目內容',
    '## 下一則的標題',
    '……',
    '</archive>',
    '記憶庫條目的規則：',
    '- 只寫「新的對話內容」裡的事，依時間順序。一則涵蓋一整段場景或事件，同一件事（例如同一個謎團、同一個人物的事）寫在同一則，一次通常 1～4 則。',
    '- 打招呼、點餐、道別、閒聊這類沒有後續的日常互動不要寫成條目；但第一次出場、有名字的人物要記下（是誰、和主角的關係、特徵），可以併進同一段場景的條目。沒有值得記下的事，<archive> 就留空。',
    '- 每則 100～300 字，保留具體細節：誰、在哪裡、做了什麼、說了什麼關鍵的話、結果如何。',
    '- 標題 15 字以內。',
    '- 關鍵字 3～6 個，只用這件事專屬、之後提到它時一定會出現的名詞：人名（含暱稱、稱號）、地名、物品、事件名稱。這件事牽涉的主要人物和物品一定要列進去，就算別則也用過。',
    '- 不要用故事裡一直會出現的詞當關鍵字（角色的職業、常待的地點、常用的道具、每天做的事），也不要用形容詞、心情、時間或動作（例如「不安」「兩年」「打聽」「那天」）。'
      + (list.length ? `也不要用${list.map(n => `「${n}」`).join('')}這些名字（每段對話都會出現）。` : ''),
    '- 記憶裡的劇情摘要寫大綱就好，細節已經存進記憶庫。',
  ].join('\n');
}

/** 關鍵字的文字（字串或清單）拆成清單：「、，,;；/|」與換行都可以分隔 */
const splitKeys = v => (Array.isArray(v) ? v : String(v ?? '').split(/[、，,;；|\n]/)).map(k => String(k ?? '').trim()).filter(Boolean);

/**
 * 記錄員寫的關鍵字：去掉引號、少於 2 字的、太長的、重複的，以及每段對話都會出現的名字（不然每一則都會一直被觸發）；
 * 斜線包起來的（會被當成正規表示式）也不要。
 * common：角色卡／世界的設定文字。出現在裡面的詞（角色的職業、常待的地點、常用的道具）是故事的背景，
 * 幾乎每則訊息都會提到，當關鍵字會讓條目每次都被回想，也不要。
 * 但設定文字把這一則的關鍵字全部濾光時（卡片列了很多地名、勢力，事件剛好都發生在那些地方），保留這些詞：
 * 常被回想總比永遠回想不到好，而且只影響這一則。最多 AUTO_KEYS_MAX 個
 */
function cleanAutoKeys(keys, names = [], common = '') {
  const skip = new Set(names.map(n => String(n || '').trim().toLowerCase()).filter(Boolean));
  const bg = String(common || '').toLowerCase();
  const out = [], inCard = [];
  const add = (list, k) => { if (list.length < AUTO_KEYS_MAX && !list.some(x => x.toLowerCase() === k.toLowerCase())) list.push(k); };
  for (let k of splitKeys(keys)) {
    k = unquote(k);
    if (len(k) < 2 || len(k) > KEY_LEN_MAX || /^\/.+\/[a-z]*$/i.test(k) || skip.has(k.toLowerCase())) continue;
    add(bg && bg.includes(k.toLowerCase()) ? inCard : out, k);
  }
  return out.length ? out : inCard;
}

/** <archive> 的內容拆成條目：每則以 # 開頭的標題行開始，「關鍵字：」那一行是關鍵字，其餘是內容 */
function parseArchiveBody(body, names, common, dropLast = false) {
  const out = [];
  let cur = null;
  const flush = () => {
    if (!cur) return;
    const title = cut(unquote(cur.title), TITLE_MAX);
    const content = cut(cur.lines.join('\n').trim().replace(/^內容\s*[:：]\s*/, '').replace(/\n{3,}/g, '\n\n'), CONTENT_MAX);
    if (title && content) out.push({ title, keys: cleanAutoKeys(cur.keys, names, common), content });
    cur = null;
  };
  for (const line of String(body).split(/\r?\n/)) {
    const head = /^\s*#{1,4}\s*(.+?)\s*#*\s*$/.exec(line);
    if (head) { flush(); cur = { title: head[1].replace(/^標題\s*[:：]\s*/, ''), keys: [], lines: [] }; continue; }
    if (!cur) continue; // 第一個標題之前的文字：不是條目
    const kw = /^\s*[-*]?\s*(?:關鍵字|关键字|關鍵詞|keywords?)\s*[:：]\s*(.*)$/i.exec(line);
    if (kw && !cur.lines.some(l => l.trim())) { cur.keys.push(...splitKeys(kw[1])); continue; }
    cur.lines.push(line);
  }
  // dropLast：回應被截斷，最後一則可能沒寫完，不收（要在這裡丟：它如果還沒寫到內容，本來就不會收，不能改丟前一則寫完的）
  if (!dropLast) flush();
  return out;
}

/**
 * 記錄員的輸出拆成「核心記憶」與「記憶庫條目」。
 * - 有 <memory>…</memory>：裡面是核心記憶（多組取最後一組）。只有開頭沒有結尾：到 <archive> 之前（沒有 <archive> 就到最後）。
 * - 沒有 <memory>：拿掉 <archive> 那段後，其餘整段當核心記憶（模型不照格式寫時，就和以前一樣）。
 * - <archive> 沒有結尾、而且回應被截斷（truncated）：最後一則可能沒寫完，略過。
 * names：不要當關鍵字的名字；common：角色卡／世界的設定文字（出現在裡面的詞不當關鍵字，見 cleanAutoKeys）。
 * 回傳 { memory, entries: [{ title, keys, content }], complete }（complete＝核心記憶有寫完；沒被截斷時一定是 true）
 */
function parseRecorderOutput(text, { names = [], common = '', truncated = false } = {}) {
  const t = String(text || '');
  const aOpen = t.search(/<archive>/i);
  let entries = [];
  let rest = t;
  let close = -1;
  if (aOpen >= 0) {
    const after = t.slice(aOpen).replace(/^<archive>/i, '');
    close = after.search(/<\/archive>/i);
    entries = parseArchiveBody(close >= 0 ? after.slice(0, close) : after, names, common, close < 0 && truncated);
    rest = t.slice(0, aOpen) + (close >= 0 ? after.slice(close).replace(/^<\/archive>/i, '') : '');
  }
  const blocks = [...rest.matchAll(/<memory>([\s\S]*?)<\/memory>/gi)];
  let memory;
  if (blocks.length) memory = blocks[blocks.length - 1][1];
  else {
    const open = rest.search(/<memory>/i);
    memory = open >= 0 ? rest.slice(open).replace(/^<memory>/i, '') : rest;
  }
  memory = memory.replace(/<\/?memory>/gi, '').trim();
  // 回覆被截斷時，核心記憶是不是完整的：<memory> 有寫完，或截斷發生在後面的 <archive> 裡（記憶寫在它前面）。
  // 不完整的記憶不能拿來取代原本的記憶（會把劇情弄丟）
  const complete = !truncated || blocks.length > 0 || (aOpen >= 0 && close < 0);
  return { memory, entries, complete };
}

/** 新產生的條目：來源範圍是這一段整理的訊息 */
const autoEntries = (entries, from, to, time = Date.now()) =>
  entries.map(e => ({ id: newId(), title: e.title, keys: e.keys, content: e.content, from, to, time, enabled: true, manual: false }));

/** 依來源排序（沒有來源的，例如手動新增的，排最後）；同一段的照原本的順序 */
const sortArchive = list => list.map((e, i) => [e, i])
  .sort((a, b) => (a[0].from ?? Infinity) - (b[0].from ?? Infinity) || a[1] - b[1]).map(x => x[0]);

/**
 * 手動編輯（記憶視窗按「儲存」）送來的整份記憶庫：檢查格式並整理。
 * id 對得上原本的條目：來源範圍、建立時間沿用原本的（畫面不能改）；標題、關鍵字或內容改過就標 manual（全部重新整理時保留）。
 * 新的條目：產生 id，沒有來源範圍，標 manual。格式不對時丟出 400
 */
function cleanArchive(input, existing = []) {
  const bad = msg => Object.assign(new Error(msg), { status: 400 });
  if (!Array.isArray(input)) throw bad('記憶庫的格式不對（要是清單）');
  if (input.length > ARCHIVE_MAX) throw bad(`記憶庫最多 ${ARCHIVE_MAX} 則`);
  const old = new Map((existing || []).filter(e => e && e.id).map(e => [e.id, e]));
  const seen = new Set();
  const out = input.map((e, i) => {
    const n = `第 ${i + 1} 則`;
    if (!e || typeof e !== 'object' || Array.isArray(e)) throw bad(`記憶庫${n}的格式不對`);
    // 標題、內容太長時截短（畫面上的輸入框本來就有長度上限；更換名字後可能多出幾個字）
    const title = cut(typeof e.title === 'string' ? e.title.trim() : '', TITLE_MAX);
    const content = cut(typeof e.content === 'string' ? e.content.trim() : '', CONTENT_MAX);
    if (!title) throw bad(`記憶庫${n}沒有標題`);
    if (!content) throw bad(`記憶庫「${cut(title, 20)}」沒有內容`);
    if (e.keys != null && !Array.isArray(e.keys) && typeof e.keys !== 'string') throw bad(`記憶庫「${cut(title, 20)}」的關鍵字格式不對`);
    const keys = [];
    for (const k of splitKeys(e.keys)) if (!keys.some(x => x.toLowerCase() === k.toLowerCase())) keys.push(k);
    if (keys.length > MANUAL_KEYS_MAX) throw bad(`記憶庫「${cut(title, 20)}」的關鍵字最多 ${MANUAL_KEYS_MAX} 個`);
    if (keys.some(k => len(k) > KEY_LEN_MAX)) throw bad(`記憶庫「${cut(title, 20)}」的關鍵字每個最多 ${KEY_LEN_MAX} 字`);
    const prev = typeof e.id === 'string' && !seen.has(e.id) ? old.get(e.id) : null;
    if (prev) seen.add(prev.id);
    const changed = !prev || prev.title !== title || prev.content !== content || JSON.stringify(prev.keys || []) !== JSON.stringify(keys);
    return {
      id: prev ? prev.id : newId(),
      title, keys, content,
      from: prev ? prev.from ?? null : null,
      to: prev ? prev.to ?? null : null,
      time: prev ? prev.time || Date.now() : Date.now(),
      enabled: e.enabled !== false,
      manual: !!(prev?.manual || changed),
    };
  });
  return sortArchive(out);
}

/** 刪除、還原訊息、整份換掉訊息時：每則的來源範圍用同一個換算函式移動 */
function shiftArchive(chat, fix) {
  for (const e of chat.memory_archive || []) {
    if (e.from != null) e.from = fix(e.from, 'from');
    if (e.to != null) e.to = fix(e.to, 'to');
  }
}

module.exports = { ARCHIVE_MAX, TITLE_MAX, CONTENT_MAX, archiveNote, parseRecorderOutput, cleanAutoKeys, autoEntries, sortArchive, cleanArchive, shiftArchive };
