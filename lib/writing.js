// 寫作品質控制：回覆長度、對白比例、文風範例、詞彙替換（設定頁「提示詞設定 → 寫作」）。
// 純函式、不讀檔（不要 require storage.js）：lib/prompt.js 呼叫 writingParts()，把結果放到正確的位置。
//   head（系統提示，只隨設定改變）：文風範例、回覆長度與對白比例的規則
//   tail（聊天紀錄之後，每次可能不同）：對白比例的短提醒、量測上一則之後的加碼提醒
'use strict';
const util = require('./util'); // 正規表示式的安全檢查與時間上限（util 不會載入 storage.js）

/** 回覆長度的目標：中文、日文用「字」，English 用 words；tokens 是估算需要的回應 tokens（檢查 max_tokens 夠不夠用） */
const LENGTHS = {
  short: { label: '短', zh: 400, en: 250 },
  mid: { label: '中', zh: 700, en: 400 },
  long: { label: '長', zh: 1000, en: 600 },
  xlong: { label: '很長', zh: 1500, en: 850 },
};
const TOKENS_PER_CHAR = 1.5, TOKENS_PER_WORD = 1.4;
/** 上一則的長度低於目標的 LOW、或高於 HIGH 倍時，下一次提醒 */
const LEN_LOW = 0.6, LEN_HIGH = 1.6;
/** 對白比例的選項與「上一則對白太少」的門檻 */
const DIALOGUE = { half: { label: '約一半', min: 0.35 }, more: { label: '以對白為主（約六到七成）', min: 0.5 } };
const STYLE_MAX = 1500; // 文風範例最多幾個字（伺服器驗證、設定頁輸入框都用這個）

const isEn = settings => settings.reply_language === 'en';
/** 這次的目標長度：{ n, unit, en }；沒指定回傳 null */
function lengthTarget(settings) {
  const row = LENGTHS[settings.reply_length];
  if (!row) return null;
  const en = isEn(settings);
  return { n: en ? row.en : row.zh, unit: en ? ' words' : ' 字', en };
}
/** 給畫面用的長度表（含估算需要的 tokens） */
const lengthTable = () => Object.fromEntries(Object.entries(LENGTHS).map(([k, r]) => [k,
  { ...r, tokens_zh: Math.ceil(r.zh * TOKENS_PER_CHAR), tokens_en: Math.ceil(r.en * TOKENS_PER_WORD) }]));

/**
 * 量測前的清理：拿掉狀態欄、表情、思考區塊、HTML 標籤、Markdown 符號。
 * 回傳的文字保留標點與空白（算字時再拿掉空白；英文要靠空白分詞）
 */
function cleanText(text) {
  return String(text || '')
    .replace(/<(details|status|expression|thinking|think)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<\/?[a-z][^>]*>/gi, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[*_#>`~|]/g, '');
}
/** 長度：中日文算字數（不含空白），English 算單字數 */
function measureLength(text, en) {
  const t = cleanText(text);
  if (en) return (t.match(/[A-Za-z0-9'’-]+/g) || []).length;
  return t.replace(/\s+/g, '').length;
}
/** 對白比例：「」、""、“” 裡的字數 ÷ 全文字數（不含空白）。『』不算：中文小說常用來寫內心獨白或引用 */
const QUOTE_RE = /「([^「」]*)」|“([^“”]*)”|"([^"\n]*)"/g;
function dialogueRatio(text) {
  const t = cleanText(text).replace(/\s+/g, '');
  if (!t) return 0;
  let said = 0;
  for (const m of t.matchAll(QUOTE_RE)) said += (m[1] ?? m[2] ?? m[3] ?? '').length;
  return said / t.length;
}

/**
 * 上一則 AI 回覆（量測用）：從最後往回找第一則 AI 訊息；speaker 有給時只找那位發言者的（大世界輪流發言）。
 * 找到的是開場白（greeting）就當成沒有：開場白不是 AI 寫的，不能拿來算「上一則太短、對白太少」
 */
function lastReply(history, speaker) {
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m.role !== 'assistant') continue;
    if (speaker !== undefined && (m.speaker || 'narrator') !== speaker) continue;
    return m.greeting ? null : m;
  }
  return null;
}

// ---------- 規則與提醒的文字 ----------
const lengthRule = t => `【回覆長度】每次回覆寫到約 ${t.n}${t.unit}（不含狀態欄與思考）。用具體的動作、對白與反應把眼前的場景寫完整，`
  + '不要用重複或空泛的形容湊字數；段落長短自然變化，不要一句一段。回覆長度以這一條為準，前面提到的段落數不適用。';
const lengthHint = (t, got) => `上一則回覆大約寫了 ${got}${t.unit}，這次照約 ${t.n}${t.unit}寫。`;
const DIALOGUE_RULE = {
  half: '【對白比例】對白和敘述約各占一半：讓角色多開口，用台詞推動互動，敘述以角色本人的動作、神情與反應為主。',
  more: '【對白比例】以對白為主（約六到七成）：讓角色多開口，用台詞推動互動，敘述以角色本人的動作、神情與反應為主，環境描寫精簡。',
};
const DIALOGUE_COMMON = '感官細節照樣要寫，但盡量透過角色的動作、反應和對話帶出來，不要整段只有描寫。'
  + '個性寡言、說話簡短的角色，台詞照樣簡短，用動作和反應補足篇幅，不要為了比例讓他一直說話。';
const DIALOGUE_TAIL = { half: '對白和敘述約各半。', more: '以對白為主；敘述以角色本人的動作和反應為主，環境描寫精簡。' };
/** 大世界輪流發言：角色自己的最後一段放的精簡版規則（共用的開頭不能放只給角色的規則） */
const turnDialogueRule = (mode, name) => (mode === 'more'
  ? `[對白比例] 這次以 ${name} 的台詞為主（約六到七成），動作與神情穿插其間。`
  : `[對白比例] 這次 ${name} 的台詞和動作、神情描寫約各占一半。`)
  + `${name} 個性寡言、說話簡短時，台詞照樣簡短，用動作和神情補足。`;
const ratioHint = r => (r < 0.05 ? '上一則幾乎沒有對白，這次讓角色多開口。' : `上一則對白只佔約 ${Math.max(1, Math.round(r * 10))} 成，這次讓角色多開口。`);
const styleBlock = sample => '【文風參考】下面是一段文風範例，只模仿它的敘事筆法：句子長短、節奏、描寫方式，以及對白和敘述交錯的方式。'
  + '不要使用其中的人物、物品、地點或情節。角色怎麼說話（語氣、用詞、口頭禪）仍以角色設定與台詞範例為準。\n'
  + `＜範例開始＞\n${sample}\n＜範例結束＞`;

/**
 * 這次要加的寫作規則與提醒。
 * mode：'single'（一般角色）、'world'（大世界旁白統一）、'turn-char'（輪流發言的角色）、'turn-narrator'（輪流發言的旁白）、'director'（導演）
 * speaker：輪流發言的角色 id（量測只看他自己的上一則）；name：他的名字
 * continuing：按「繼續」接著寫：不加量測上一則的提醒（會讓模型以為要再寫一整則）
 * 回傳 { head: [文字], tail: [文字], info }
 */
function writingParts({ settings, history = [], mode = 'single', speaker, name = '', continuing = false }) {
  const head = [], tail = [];
  const info = {};
  const sample = String(settings.style_sample || '').trim();
  // 文風範例：所有模式都放（大世界輪流發言時導演、旁白、角色的開頭是同一段，才能重用快取）
  if (sample) { head.push(styleBlock(sample)); info.style = true; }
  if (mode === 'turn-narrator' || mode === 'director') return { head, tail, info };

  const dmode = DIALOGUE[settings.dialogue_ratio] ? settings.dialogue_ratio : '';
  if (mode === 'turn-char') {
    // 輪流發言：不套用回覆長度（每位角色每次 1～2 段，整輪長度由導演控制）；對白比例只放在角色自己的最後一段
    if (settings.writing_own?.dialogue_ratio) info.dialogue_own = true;
    if (dmode) {
      info.dialogue = dmode;
      tail.push(turnDialogueRule(dmode, name || '你'));
      const last = continuing ? null : lastReply(history, speaker);
      if (last) {
        const r = dialogueRatio(last.content);
        info.last_ratio = Math.round(r * 100) / 100;
        if (r < DIALOGUE[dmode].min) { tail.push(ratioHint(r)); info.ratio_hint = true; }
      }
    }
    return { head, tail, info };
  }

  // 一般角色、大世界旁白統一
  const target = lengthTarget(settings);
  const own = settings.writing_own || {};
  if (target) { head.push(lengthRule(target)); info.length = target.n; info.unit = target.unit.trim(); }
  if (dmode) { head.push(DIALOGUE_RULE[dmode] + DIALOGUE_COMMON); tail.push(DIALOGUE_TAIL[dmode]); info.dialogue = dmode; }
  // 這段對話自己指定的（對話設定）：提示詞預覽註明；指定「不指定」也要說，不然看起來像設定頁的沒有生效
  if (own.reply_length) info.length_own = true;
  if (own.dialogue_ratio) info.dialogue_own = true;
  const last = continuing || (!target && !dmode) ? null : lastReply(history);
  if (last) {
    if (target) {
      const got = measureLength(last.content, target.en);
      info.last_length = got;
      // 上一則被截斷或按了停止（cut）：短是因為沒寫完，不提醒「太短」
      if ((got < target.n * LEN_LOW && !last.cut) || got > target.n * LEN_HIGH) { tail.push(lengthHint(target, got)); info.length_hint = true; }
    }
    if (dmode) {
      const r = dialogueRatio(last.content);
      info.last_ratio = Math.round(r * 100) / 100;
      if (r < DIALOGUE[dmode].min) { tail.push(ratioHint(r)); info.ratio_hint = true; }
    }
  }
  return { head, tail, info };
}

/**
 * 對話設定的回覆長度、對白比例（只對這段對話有效，存在對話裡）：
 * 沒有這個欄位＝跟隨設定頁；'off'＝這段對話不指定（設定頁有選也不加）；其他＝選項的 key。
 * 套用到這次生成用的設定（settings 是複本），並記下哪幾項是這段對話自己指定的（writing_own，提示詞預覽顯示）
 */
const CHAT_WRITING = { reply_length: LENGTHS, dialogue_ratio: DIALOGUE };
const validChatWriting = (k, v) => v === 'off' || Object.hasOwn(CHAT_WRITING[k], v);
function applyChatWriting(settings, chat) {
  const own = {};
  for (const k of Object.keys(CHAT_WRITING)) {
    const v = chat[k];
    if (typeof v !== 'string' || !validChatWriting(k, v)) continue;
    settings[k] = v === 'off' ? '' : v;
    own[k] = true;
  }
  settings.writing_own = own;
}

// ===================== E. 詞彙替換（生成後把模型愛用的套話換掉或刪掉，存檔與之後送出的都是替換後的） =====================
/**
 * 設定 text_replacements：多行文字，每行一條（空白行、# 開頭的註解略過）：
 *   舊詞 → 新詞          （也接受 ->、=>）
 *   舊詞A|舊詞B → 新詞   （多個舊詞）
 *   舊詞 →              （箭頭後面空白＝刪除）
 *   /正則/旗標 → 新詞     （正規表示式；旗標只能用 i、m、s、u，g 會自動加；新詞可以用 $1、$& 這類寫法）
 * 正規表示式依寫的順序先套用，一般詞彙再一次套用（長的優先：「眼中閃過一絲」比「一絲」先換；換上去的字不會再被換）
 */
const REPLACE_TEXT_MAX = 20000, REPLACE_MAX_RULES = 300;
const RE_LINE = /^\/(.+?)\/([a-z]*)\s*(?:→|->|=>)(.*)$/;
const WORD_LINE = /^(.*?)\s*(?:→|->|=>)(.*)$/;
const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
let parsedCache = { src: null, out: null };
/** 解析替換規則：回傳 { regex: [{ re, to, line }], words: Map(舊詞 → 新詞), wordRe, count, errors: [{ line, text, reason }] } */
function parseReplacements(src) {
  src = typeof src === 'string' ? src : '';
  if (parsedCache.src === src) return parsedCache.out;
  const out = { regex: [], words: new Map(), wordRe: null, count: 0, errors: [] };
  const lines = src.replace(/\r/g, '').split('\n');
  lines.forEach((raw, i) => {
    const line = raw.trim(), err = reason => out.errors.push({ line: i + 1, text: line.slice(0, 80), reason });
    if (!line || line.startsWith('#')) return;
    if (out.count >= REPLACE_MAX_RULES) return err(`最多 ${REPLACE_MAX_RULES} 條，這條沒有套用`);
    const m = line.startsWith('/') ? RE_LINE.exec(line) : null;
    if (m) {
      const flags = [...new Set(m[2].replace(/g/g, ''))].join('');
      if (/[^imsu]/.test(flags)) return err('旗標只能用 i、m、s、u');
      const problem = util.regexProblem(m[1], flags);
      if (problem) return err(problem);
      const re = new RegExp(m[1], flags + 'g');
      if (new RegExp(m[1], flags).test('')) return err('這條會比對到空字串（例如只有 a* 或 a?），請改成至少要有一個字');
      out.regex.push({ re, to: m[3].trim(), line: i + 1 });
      out.count++;
      return;
    }
    if (line.startsWith('/')) return err('正規表示式要寫成「/表示式/旗標 → 新詞」（旗標可以不寫）');
    const w = WORD_LINE.exec(line);
    if (!w) return err('缺少箭頭（→、-> 或 =>）');
    const olds = w[1].split('|').map(s => s.trim()).filter(Boolean);
    if (!olds.length) return err('箭頭左邊沒有要替換的詞');
    for (const o of olds) out.words.set(o, w[2].trim());
    out.count++;
  });
  if (out.words.size) out.wordRe = new RegExp([...out.words.keys()].sort((a, b) => b.length - a.length).map(escapeRe).join('|'), 'g');
  parsedCache = { src, out };
  return out;
}
/** 不能動到的內容：狀態欄、表情、<details>、思考、程式碼區塊（沒有結尾時保護到最後，例如按了停止） */
const PROTECT_RE = /<(status|expression|details|thinking|think)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)|```[\s\S]*?(?:```|$)/gi;
/** 套用替換：回傳 { text, count }。跑太久的正規表示式（超過 50 毫秒）跳過，之後也不再用 */
function applyReplacements(text, rules) {
  if (!text || !rules || (!rules.regex.length && !rules.wordRe)) return { text, count: 0 };
  let count = 0;
  const run = seg => {
    for (const r of rules.regex) {
      if (r.dead) continue;
      const got = util.timedReplace(r.re, seg, r.to);
      if (!got) { r.dead = true; console.warn(`[詞彙替換] 第 ${r.line} 行的正規表示式超過 ${util.REGEX_TIMEOUT} 毫秒，已停用（改過設定後會再試）`); continue; }
      seg = got.text; count += got.count;
    }
    if (rules.wordRe) seg = seg.replace(rules.wordRe, m => { count++; return rules.words.get(m); });
    return seg;
  };
  let out = '', pos = 0;
  for (const m of text.matchAll(PROTECT_RE)) {
    out += run(text.slice(pos, m.index)) + m[0];
    pos = m.index + m[0].length;
  }
  out += run(text.slice(pos));
  return { text: out, count };
}

// ===================== C. 重複寫法偵測器（列給使用者看，不放進提示詞；一鍵加進詞彙替換） =====================
const REPEAT_DOCS = 12, REPEAT_MIN = 3, REPEAT_MAX = 20, REPEAT_SEED = 4, REPEAT_LONGEST = 24;
const REPEAT_IGNORE_MAX = 500, REPEAT_IGNORE_LEN = 50;
const CJK = '\\u3040-\\u30ff\\u3400-\\u9fff\\uf900-\\ufaff々〆ー';
const NOT_CJK = new RegExp(`[^${CJK}]+`, 'g');
/** 忽略清單整理：只留文字、去掉重複，每個最長 50 字、最多 500 個（不是清單時當成空的） */
const cleanIgnore = list => (Array.isArray(list)
  ? [...new Set(list.filter(s => typeof s === 'string').map(s => s.trim().slice(0, REPEAT_IGNORE_LEN)).filter(Boolean))].slice(-REPEAT_IGNORE_MAX) : []);
/**
 * 找出最近 AI 回覆裡重複出現的敘述片語。
 * texts：最近的 AI 回覆（舊到新，已排除開場白）；skipText：背景裡本來就有的文字（角色卡、世界書、記憶、使用者的訊息），出現在裡面的不算；
 * opts.names：人名（換成分隔，不算進片語）；opts.ignore：使用者按過「忽略」的片語。
 * 做法：每則拿掉狀態欄等標籤與引號裡的台詞，只看中日文的連續片段；4 個字的片段出現在 3 則以上當起點，
 * 往前後延伸到出現的則數不再減少為止，被別的片語包含（而且則數沒有比較多）的去掉，依「則數 × 長度」排序，最多 20 個。
 * 回傳 { items: [{ text, count, sample: { before, after } }], replies: 看了幾則 }
 */
function staleRuns(texts, skipText = '', { names = [], ignore = [] } = {}) {
  texts = texts.slice(-REPEAT_DOCS);
  if (texts.length < REPEAT_MIN) return { items: [], replies: texts.length };
  const nameList = [...new Set(names.filter(n => typeof n === 'string' && n.trim()).map(n => n.trim()))].sort((a, b) => b.length - a.length);
  const clean = texts.map(t => cleanText(t));
  const docs = clean.map(t => {
    let s = t.replace(QUOTE_RE, '\n').replace(/『[^『』]*』/g, '\n');
    for (const n of nameList) s = s.split(n).join('\n');
    return s.replace(NOT_CJK, '\n');
  });
  const skip = String(skipText || '');
  const support = p => docs.reduce((n, d) => n + (d.includes(p) ? 1 : 0), 0);
  // 起點：4 個字的片段（同一則裡重複只算一次）
  const seen = new Map();
  docs.forEach(d => {
    const mine = new Set();
    for (const seg of d.split('\n')) for (let i = 0; i + REPEAT_SEED <= seg.length; i++) mine.add(seg.slice(i, i + REPEAT_SEED));
    for (const g of mine) seen.set(g, (seen.get(g) || 0) + 1);
  });
  const found = new Map();
  for (const [g, n] of seen) {
    if (n < REPEAT_MIN || skip.includes(g) || found.has(g)) continue;
    // 往前後延伸：多一個字之後出現的則數不變才延伸（不會把常見的短片語拉成只出現幾次的長句）
    let p = g;
    for (let grew = true; grew && p.length < REPEAT_LONGEST;) {
      grew = false;
      for (const side of [1, -1]) {
        const next = new Map();
        for (const d of docs) {
          const at = d.indexOf(p);
          if (at < 0) continue;
          const c = side > 0 ? d[at + p.length] : d[at - 1];
          if (c && c !== '\n') next.set(c, (next.get(c) || 0) + 1);
        }
        const best = [...next].sort((a, b) => b[1] - a[1])[0];
        if (!best) continue;
        const q = side > 0 ? p + best[0] : best[0] + p;
        if (support(q) === support(p)) { p = q; grew = true; }
      }
    }
    if (!skip.includes(p)) found.set(p, support(p));
  }
  const ign = cleanIgnore(ignore);
  let list = [...found].filter(([p]) => !ign.some(x => x.includes(p) || p.includes(x)));
  list = list.filter(([p, n]) => !list.some(([q, m]) => q !== p && q.includes(p) && m >= n));
  list.sort((a, b) => b[1] * b[0].length - a[1] * a[0].length || b[1] - a[1]);
  const items = list.slice(0, REPEAT_MAX).map(([text, count]) => {
    // 例句：最新一次出現的那句話，前後各約 20 字
    const src = [...clean].reverse().find(t => t.includes(text)) || '';
    const at = src.lastIndexOf(text);
    const before = src.slice(Math.max(0, at - 20), at), after = src.slice(at + text.length, at + text.length + 20);
    return { text, count, sample: { before: (at > 20 ? '…' : '') + before, after: after + (at + text.length + 20 < src.length ? '…' : '') } };
  });
  return { items, replies: texts.length };
}

module.exports = { LENGTHS, DIALOGUE, STYLE_MAX, CHAT_WRITING, REPLACE_TEXT_MAX, parseReplacements, applyReplacements,
  REPEAT_IGNORE_MAX, REPEAT_IGNORE_LEN, cleanIgnore, staleRuns, lengthTarget, lengthTable, cleanText, measureLength, dialogueRatio, lastReply, writingParts, validChatWriting, applyChatWriting };
