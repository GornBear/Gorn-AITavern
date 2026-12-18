'use strict';
// AI 酒館 前端 — 共用：小工具、圖示、API、文字排版、對話框、圖片、外觀、頁面切換
// 這些檔案依序載入（見 index.html），共用同一個全域範圍；最後由 main.js 啟動
// ===================== AI 酒館 前端 =====================

const $ = (s, el = document) => el.querySelector(s);
const h = (tag, attrs = {}, ...children) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = !!v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
};
// ---------- 圖示（Lucide，見 icons.js） ----------
function icon(name, cls = '') {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) s.setAttribute(k, v);
  s.setAttribute('class', ('ic ' + cls).trim());
  s.innerHTML = ICONS[name] || '';
  return s;
}
/** 圖示＋文字（給 h() 當子元素用） */
const ic = (name, text) => (text ? [icon(name), text] : icon(name));
// 把 HTML 裡的 <i data-icon="…"> 換成圖示
for (const el of document.querySelectorAll('i[data-icon]')) el.replaceWith(icon(el.dataset.icon, el.className));

const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const state = {
  settings: null, keys: null,
  chars: [], char: null, chatId: null, chat: null,
  generating: false, abort: null, worlds: [],
};

// ---------- API ----------
async function api(method, url, body, raw) {
  const opt = { method, headers: {} };
  if (raw) { opt.body = body; if (raw !== true) Object.assign(opt.headers, raw); }
  else if (body !== undefined) { opt.body = JSON.stringify(body); opt.headers['Content-Type'] = 'application/json'; }
  const res = await fetch(url, opt);
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(j.error || `HTTP ${res.status}`), { status: res.status, code: j.code }); // status、code：呼叫端分辨衝突（409、card_stale）用
  return j;
}

// 應用程式視窗（launch.js 開的，網址帶 ?app=1）用的是獨立的瀏覽器設定檔，在裡面開新分頁會是沒有登入紀錄的視窗：
// AI 酒館自己的 GitHub 頁面改請伺服器用系統的預設瀏覽器開；不是應用程式視窗（一般瀏覽器、區網裝置）或失敗時照常開新分頁
const IN_APP_WINDOW = new URLSearchParams(location.search).has('app');
async function openLink(url) {
  if (IN_APP_WINDOW) { try { await api('POST', '/api/open-link', { url }); return; } catch { /* 改用新分頁 */ } }
  window.open(url, '_blank', 'noopener');
}

/** 畫面下方的提醒：時間到時淡出再移除（「設定 → 外觀」關閉動畫時直接消失） */
function toast(msg, err, ms) {
  const el = h('div', { class: err ? 'err' : '' }, msg);
  $('#toast').append(el);
  setTimeout(() => {
    if (!motionOn()) return el.remove();
    el.classList.add('out');
    el.addEventListener('animationend', () => el.remove(), { once: true });
    setTimeout(() => el.remove(), 800); // 保險：動畫沒有播（例如視窗在背景）也照樣移除
  }, ms || (err ? 6000 : 2500));
}

// 把 <think>…</think>、<thinking>…</thinking>（模擬思考）從內容中分離出來
function splitThink(s) {
  let think = '';
  const vis = String(s || '').replace(/<(think|thinking)>([\s\S]*?)(<\/\1>|$)/gi, (_, _tag, t) => { think += t; return ''; });
  return { think: think.trim(), vis: vis.replace(/^\s+/, '') };
}
/**
 * 串流中先不顯示狀態欄的標籤：<status>…</status>、<expression>…</expression>，還沒寫完的標籤（含最後半截的「<sta」）也藏起來。
 * 生成完成後伺服器會把標籤拿掉、解析成面板上的狀態（lib/status.js）
 */
// 和 lib/status.js 的 TAG_RE、OPEN_TAG_RE 相同（<status-bar> 這種卡片自訂的 HTML 不算）
const hideStatusTags = s => String(s || '')
  .replace(/<(status|expression)(?=[\s>/])[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
  .replace(/<(status|expression)(?:(?=[\s>/])[^<>]*>[\s\S]*|[\w\s="'-]*)$/i, '')
  .replace(/<(?:s(?:t(?:a(?:t(?:u)?)?)?)?|e(?:x(?:p(?:r(?:e(?:s(?:s(?:i(?:o)?)?)?)?)?)?)?)?)?$/i, '');
const thinkBox = (text, label = '思考過程') => h('details', { class: 'think' }, h('summary', {}, icon('lightbulb'), h('span', { class: 'lbl' }, label)), h('div', { class: 'think-body' }, text));
const fail = e => { console.error(e); toast(e.message || String(e), true); };

// 粗估 token（與伺服器相同算法）
// 估算 tokens：和伺服器的 estimateTokens（lib/prompt.js）同一套算法，畫面上的數字和送出時的估算一致
// （伺服器每則多算 4，是訊息本身的格式開銷；這裡估的是一段文字，所以不加）
const estTok = t => { if (!t) return 0; const c = (t.match(/[　-鿿가-힯＀-￯]/g) || []).length; return Math.ceil(c + (t.length - c) / 3.5); };
/** 目前這段對話指定的使用者設定檔（對話設定 → 這段對話的你）；沒有指定或已刪除時是 null */
const chatPersona = () => {
  const id = state.chat?.persona_id;
  return id ? (state.settings?.personas || []).find(p => p.id === id) || null : null;
};
/** 你在目前這段對話的名字：使用者設定檔 → 這段對話自訂的 → 設定頁的 */
const userName = () => chatPersona()?.user_name || state.chat?.user_name || state.settings?.user_name || 'User';
// 替換值用函式回傳：名字裡有 $&、$$ 這類符號時照原樣顯示
const sub = t => String(t || '').replace(/\{\{char\}\}|<BOT>/gi, () => state.char?.data.name || '').replace(/\{\{user\}\}|<USER>/gi, () => userName());

// ---------- 文字格式 ----------
// ---- 安全 HTML：允許排版用標籤，移除腳本與事件屬性 ----
const HTML_ALLOWED = new Set(('details summary p br hr b strong i em u s del ins mark small big sub sup span div blockquote ' +
  'ul ol li dl dt dd h1 h2 h3 h4 h5 h6 table thead tbody tfoot tr th td caption colgroup col code pre font center a img ruby rt rp q abbr kbd figure figcaption').split(' '));
const HTML_DROP = new Set('script style iframe frame frameset object embed link meta base form input button textarea select option noscript svg math template video audio source track canvas portal dialog'.split(' '));
const HTML_ATTRS = { '*': ['title', 'style', 'align'], details: ['open'], td: ['colspan', 'rowspan'], th: ['colspan', 'rowspan'], a: ['href'], img: ['src', 'alt', 'width', 'height'], font: ['color', 'size', 'face'], ol: ['start', 'type', 'reversed'], li: ['value'], col: ['span'] };
const CSS_OK = /^(color|background(-color)?|font(-weight|-style|-size|-family|-variant)?|text-(align|decoration|shadow|transform|indent)|letter-spacing|line-height|border(-[a-z]+)*|padding(-[a-z]+)?|margin(-[a-z]+)?|opacity|white-space|vertical-align|width|max-width|min-width|display|list-style(-type)?)$/;
const BLOCK = new Set('details summary p hr div blockquote ul ol li dl dt dd h1 h2 h3 h4 h5 h6 table thead tbody tfoot tr th td caption pre center figure figcaption'.split(' '));

// ---- 樣式數值檢查開始（純字串函式，測試會單獨載入這一段） ----
// 卡片與 AI 回覆的 HTML 可以排版，但不能用超大的數值撐破畫面，也不能用負數把內容疊到別的訊息上
const CSS_FUNC_BAD = /\b(calc|clamp|min|max|var|env|attr)\s*\(/i; // 這些函式能算出任何數值，繞過下面的檢查
const CSS_VIEWPORT = /\d\s*(?:[sld]?v(?:w|h|i|b|min|max)|cq(?:w|h|i|b|min|max))\b/i; // 以視窗為單位：不管泡泡多寬都照整個視窗算
// 換算成 px 來比較（em、rem 以 16px 估算）；不在這裡的單位一律不接受
const CSS_PX = { px: 1, pt: 4 / 3, pc: 16, in: 96, cm: 96 / 2.54, mm: 96 / 25.4, q: 96 / 101.6, em: 16, rem: 16, lh: 16, rlh: 16, ex: 8, ch: 8 };
const CSS_SPACE_MAX = 100; // 外距、內距、外框、字距、縮排、文字陰影：最多 100px（百分比最多 50%）
const CSS_FONT_MAX = 48; // 字級最多 48px；em 和 % 會一層一層相乘，另外限制在 1.5em／150%（rem 以根元素為準、不會相乘，最多 3rem）
/** 一個長度（數字＋單位）合不合理：kind＝'font'／'line'／'space' */
function cssLenOk(kind, x, unit) {
  if (kind === 'font') {
    if (unit === '%') return x <= 150;
    if (unit === 'em' || unit === 'lh') return x <= 1.5;
    if (unit === 'rem' || unit === 'rlh') return x <= 3;
    return unit in CSS_PX && x * CSS_PX[unit] <= CSS_FONT_MAX;
  }
  if (unit === '%') return x <= (kind === 'line' ? 300 : 50);
  return unit in CSS_PX && x * CSS_PX[unit] <= CSS_SPACE_MAX;
}
/** 一條樣式的數值合不合理（prop 已經是小寫、在白名單裡的屬性） */
function cssValueOk(prop, val) {
  if (CSS_FUNC_BAD.test(val) || CSS_VIEWPORT.test(val)) return false;
  const kind = prop === 'font' || prop === 'font-size' ? 'font' : prop === 'line-height' ? 'line'
    : /^(margin|padding|border|letter-spacing|text-indent|text-shadow)/.test(prop) ? 'space' : '';
  if (!kind) return true; // 寬度交給畫面的 CSS 限制（.mtext 的 max-width），顏色、粗細等沒有大小問題
  // 只看數值：引號裡的字型名稱、顏色（#abc、rgb() 這類）裡的數字不算
  let v = val.replace(/(["'])[\s\S]*?\1/g, ' ').replace(/#[0-9a-f]+/gi, ' ')
    .replace(/\b(rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\s*\([^)]*\)/gi, ' ');
  // font 簡寫的行高（「16px/1.5」斜線後面那個）照行高的規則檢查
  if (prop === 'font') {
    const k = v.indexOf('/');
    if (k >= 0) {
      const [lh, ...rest] = v.slice(k + 1).trim().split(/\s+/);
      if (!cssValueOk('line-height', lh)) return false;
      v = v.slice(0, k) + ' ' + rest.join(' ');
    }
  }
  for (const [, neg, n, u] of v.matchAll(/(-?)(\d*\.?\d+)([a-z%]*)/gi)) {
    const x = Number(n), unit = u.toLowerCase();
    if (neg && x && prop !== 'text-shadow') return false; // 負數：把內容拉到泡泡外面、疊到別的訊息上（文字陰影的位移可以是負的）
    if (!unit) { if (kind === 'line' && x > 3) return false; continue; } // 沒有單位：font 的粗細（600）、行高的倍數
    if (!cssLenOk(kind, x, unit)) return false;
  }
  return true;
}
// ---- 樣式數值檢查結束 ----

function cleanStyle(v) {
  return String(v).split(';').map(d => {
    const i = d.indexOf(':'); if (i < 0) return '';
    const prop = d.slice(0, i).trim().toLowerCase(), val = d.slice(i + 1).trim();
    // 會載入外部圖片的寫法一律拿掉：url()、image-set()／-webkit-image-set()、cross-fade()、image()、element()，
    // 以及任何寫著網址的字串（image-set('http://…') 不用 url() 也能載入）。border-image、list-style-image 整個不允許
    if (!CSS_OK.test(prop) || /^(border-image|list-style-image)/.test(prop)
      || /url\s*\(|image-set|cross-fade|\bimage\s*\(|element\s*\(|https?:|\/\/|expression|javascript:|@import|\\/i.test(val)) return '';
    if (prop === 'display' && !/^(block|inline|inline-block|none|flex|grid)$/i.test(val)) return '';
    if (!cssValueOk(prop, val)) return ''; // 超大的數值、負數、calc() 這類函式、以視窗為單位
    return `${prop}: ${val}`;
  }).filter(Boolean).join('; ');
}
/** 外部圖片的佔位：顯示網站名稱，點一下才換成圖片 */
function extImgHolder(src, alt) {
  let host = '';
  try { host = new URL(src).host; } catch { /* 網址格式錯誤：只顯示文字 */ }
  const el = document.createElement('span');
  el.className = 'ext-img';
  el.dataset.src = src;
  if (alt) el.dataset.alt = alt;
  el.setAttribute('role', 'button'); el.tabIndex = 0;
  el.title = `外部圖片：${src}\n點一下載入（對方網站會知道你的 IP）`;
  el.textContent = `🖼 外部圖片${host ? `（${host}）` : ''}：點一下載入`;
  return el;
}
// 這次開啟期間已經點過載入的外部圖片：畫面重畫（串流中、切換版本、編輯後）時直接顯示，不會又變回佔位框
const allowedExtImgs = new Set();
const loadExtImg = el => {
  allowedExtImgs.add(el.dataset.src);
  const img = document.createElement('img');
  img.src = el.dataset.src; img.alt = el.dataset.alt || ''; img.loading = 'lazy';
  el.replaceWith(img);
};
document.addEventListener('click', e => { const el = e.target.closest?.('.ext-img'); if (el) { e.preventDefault(); e.stopPropagation(); loadExtImg(el); } }, true);
document.addEventListener('keydown', e => { if ((e.key === 'Enter' || e.key === ' ') && e.target.classList?.contains('ext-img')) { e.preventDefault(); loadExtImg(e.target); } });
function sanitizeNode(node) {
  for (const child of [...node.childNodes]) {
    if (child.nodeType === 8) { child.remove(); continue; } // 註解
    if (child.nodeType !== 1) continue;
    const tag = child.tagName.toLowerCase();
    if (HTML_DROP.has(tag)) { child.remove(); continue; }
    if (!HTML_ALLOWED.has(tag)) { sanitizeNode(child); child.replaceWith(...child.childNodes); continue; } // 未知標籤：保留內容
    const allow = [...HTML_ATTRS['*'], ...(HTML_ATTRS[tag] || [])];
    for (const a of [...child.attributes]) {
      const name = a.name.toLowerCase();
      if (!allow.includes(name)) { child.removeAttribute(a.name); continue; }
      if (name === 'style') { const s = cleanStyle(a.value); s ? child.setAttribute('style', s) : child.removeAttribute('style'); }
      if (name === 'href' && !/^https?:\/\//i.test(a.value.trim())) child.removeAttribute('href');
      if (name === 'src' && !/^(https?:\/\/|data:image\/(png|jpe?g|gif|webp);)/i.test(a.value.trim())) child.removeAttribute('src');
    }
    if (tag === 'a') { child.setAttribute('target', '_blank'); child.setAttribute('rel', 'noopener noreferrer'); }
    if (tag === 'img') {
      child.setAttribute('loading', 'lazy');
      // 外部圖片：設定沒有開啟「自動載入」時，先換成「點一下載入」的佔位（不會連到對方的網站）
      const src = child.getAttribute('src') || '';
      if (/^https?:\/\//i.test(src) && !state.settings?.external_images && !allowedExtImgs.has(src)) { child.replaceWith(extImgHolder(src, child.getAttribute('alt'))); continue; }
    }
    sanitizeNode(child);
  }
}
const isBlock = n => n && n.nodeType === 1 && BLOCK.has(n.tagName.toLowerCase());
/** 區塊標籤前後的換行在 pre-wrap 下會變成多餘空行，把它們修掉 */
function tidyWhitespace(node) {
  for (const child of [...node.childNodes]) {
    if (child.nodeType === 1) { if (!/^(pre|code)$/i.test(child.tagName)) tidyWhitespace(child); continue; }
    if (child.nodeType !== 3) continue;
    const parentBlockList = node.nodeType === 1 && /^(ul|ol|dl|table|thead|tbody|tfoot|tr|colgroup)$/i.test(node.tagName);
    if (!child.data.trim() && (parentBlockList || isBlock(child.previousSibling) || isBlock(child.nextSibling))) { child.remove(); continue; }
    if (isBlock(child.previousSibling) || (node.nodeType === 1 && isBlock(node) && child === node.firstChild)) child.data = child.data.replace(/^[ \t]*\n/, '');
    if (isBlock(child.nextSibling) || (node.nodeType === 1 && isBlock(node) && child === node.lastChild)) child.data = child.data.replace(/\n[ \t]*$/, '');
  }
}
// ---- Markdown 開始（純字串函式，測試會單獨載入這一段） ----
// 區塊語法（標題、清單、引言、分隔線、表格）在解析 HTML 之前轉成標籤；
// 行內語法（粗體、斜體、連結）在 decorateText 裡對文字節點處理，程式碼與既有連結不受影響
const MD_HR = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const MD_H = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;
const MD_QUOTE = /^ {0,3}>(?:[ \t]|$)/; // 「>」後面要有空白，避免 >_< 這類表情被當成引言
const MD_LI = /^([ \t]*)([-*+]|\d{1,9}[.)])[ \t]+(.*)$/;
const MD_TSEP = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
const MD_WORD = /(?!\p{Lm})[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}\p{sc=Latin}\p{N}]/u; // 長音符號、ﾟ 這類修飾字母不算
const mdIndent = s => s.replace(/\t/g, '    ').length;
const mdCells = l => l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());

function mdListHtml(items) {
  let html = '';
  const stack = []; // 目前開著的清單：{ ind, tag }
  const open = it => { const tag = it.ord ? 'ol' : 'ul'; stack.push({ ind: it.ind, tag }); return `<${tag}${it.ord && it.num !== 1 ? ` start="${it.num}"` : ''}>`; };
  for (const it of items) {
    while (stack.length > 1 && it.ind < stack.at(-1).ind) html += `</li></${stack.pop().tag}>`;
    const top = stack.at(-1), tag = it.ord ? 'ol' : 'ul';
    if (!top || it.ind > top.ind) html += open(it); // 縮排比較深：巢狀清單
    else if (top.tag !== tag) { html += `</li></${stack.pop().tag}>`; html += open(it); } // 同一層換了清單種類
    else html += '</li>';
    html += `<li>${it.text}`;
  }
  while (stack.length) html += `</li></${stack.pop().tag}>`;
  return html;
}

/** 每一行開頭是不是在 HTML 裡面（寫到一半的標籤、註解、<pre>）：這些行不套 Markdown，免得拆壞卡片自己的 HTML */
function mdRawLines(lines) {
  const st = { tag: false, comment: false, pre: 0 };
  return lines.map(line => {
    const raw = st.tag || st.comment || st.pre > 0;
    for (let k = 0; k < line.length; k++) {
      if (st.comment) { const e = line.indexOf('-->', k); if (e < 0) break; st.comment = false; k = e + 2; continue; }
      if (st.tag) { const e = line.indexOf('>', k); if (e < 0) break; st.tag = false; k = e; continue; }
      if (line.startsWith('<!--', k)) { st.comment = true; k += 3; continue; }
      const m = line[k] === '<' && /^<(\/?)([a-z][\w-]*)/i.exec(line.slice(k, k + 40));
      if (!m) continue;
      if (/^pre$/i.test(m[2])) st.pre = Math.max(0, st.pre + (m[1] ? -1 : 1));
      st.tag = true; k += m[0].length - 1;
    }
    return raw;
  });
}

/** 把一段文字裡的 Markdown 區塊語法換成 HTML 標籤（其他行原樣保留） */
function mdBlocks(text) {
  const lines = String(text).split('\n'), out = [], raw = mdRawLines(lines);
  const md = k => k < lines.length && !raw[k];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    let m;
    if (raw[i]) { out.push(line); i++; continue; }
    if (MD_HR.test(line)) { out.push('<hr>'); i++; continue; }
    if ((m = line.match(MD_H))) { out.push(`<h${m[1].length}>${m[2]}</h${m[1].length}>`); i++; continue; }
    if (MD_QUOTE.test(line)) {
      const inner = [];
      while (md(i) && MD_QUOTE.test(lines[i])) inner.push(lines[i++].replace(/^ {0,3}>[ \t]?/, ''));
      out.push(`<blockquote>${mdBlocks(inner.join('\n'))}</blockquote>`);
      continue;
    }
    if (line.includes('|') && md(i + 1) && lines[i + 1].includes('|') && MD_TSEP.test(lines[i + 1])) {
      const head = mdCells(line);
      const align = mdCells(lines[i + 1]).map(c => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : c.startsWith(':') ? 'left' : ''));
      const cell = (tag, c, k) => `<${tag}${align[k] ? ` style="text-align: ${align[k]}"` : ''}>${c}</${tag}>`;
      let html = `<table><thead><tr>${head.map((c, k) => cell('th', c, k)).join('')}</tr></thead><tbody>`;
      i += 2;
      while (md(i) && lines[i].includes('|') && lines[i].trim()) {
        const row = mdCells(lines[i++]);
        html += `<tr>${head.map((_, k) => cell('td', row[k] ?? '', k)).join('')}</tr>`;
      }
      out.push(html + '</tbody></table>');
      continue;
    }
    if (MD_LI.test(line)) {
      const items = [];
      while (md(i)) {
        const l = lines[i];
        if (!MD_HR.test(l) && (m = l.match(MD_LI))) { items.push({ ind: mdIndent(m[1]), ord: /\d/.test(m[2]), num: parseInt(m[2], 10), text: m[3] }); i++; continue; }
        // 縮排的接續行：接在上一個項目後面
        if (/^[ \t]{2,}\S/.test(l)) { items.at(-1).text += '\n' + l.trim(); i++; continue; }
        break;
      }
      out.push(mdListHtml(items));
      continue;
    }
    out.push(line); i++;
  }
  return out.join('\n');
}

/** 行內語法：s 是已經轉義過 & < > 的文字 */
function mdInline(s) {
  s = s.replace(/\\\*/g, '\u0001'); // \* 顯示成星號本身
  // 星號內側不能是空白，所以「* 項目」「2 * 3」不會被當成斜體
  s = s.replace(/\*\*\*(?!\s)(.+?)(?<!\s)\*\*\*/g, '<strong><em>$1</em></strong>');
  s = s.replace(/\*\*(?!\s)(.+?)(?<!\s)\*\*/g, '<strong>$1</strong>');
  // 顏文字不算斜體：星號中間沒有中文、假名、韓文、英文字母或數字的（*^_^*、(*≧ω≦*)、(*ﾟ∀ﾟ*)）照原樣顯示；
  // ω、∀、ﾟ 這類顏文字常用的希臘字母與符號不算文字。真的要顯示星號時寫 \*
  s = s.replace(/\*(?!\s)([^*\n]+?)(?<!\s)\*/g, (all, c) => (MD_WORD.test(c) ? `<em>${c}</em>` : all));
  // 台詞：半形 "…"、彎引號 “…”、全形 ＂…＂、「…」、『…』
  s = s.replace(/("[^"\n]+"|“[^”\n]+”|＂[^＂\n]+＂|「[^」\n]+」|『[^』\n]+』)/g, '<q>$1</q>');
  // 連結放最後：href 裡的引號不會被上面的台詞規則包住
  s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s()<>"]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  return s.replace(/\u0001/g, '*');
}
// ---- Markdown 結束 ----

/** 對話上色（Markdown 行內語法、引號台詞）只套用在文字節點上 */
function decorateText(node) {
  for (const child of [...node.childNodes]) {
    if (child.nodeType === 1) { if (!/^(code|pre|a|summary)$/i.test(child.tagName)) decorateText(child); continue; }
    if (child.nodeType !== 3 || !child.data.trim()) continue;
    // 只轉義 & < >：這段只會成為標籤之間的文字（不會放進屬性），引號保持原樣，下面才比對得到 "…"
    const before = String(child.data).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const s = mdInline(before);
    if (s === before) continue;
    const t = document.createElement('template'); t.innerHTML = s;
    child.replaceWith(t.content);
  }
}
function formatText(text) {
  // 程式碼先換成佔位符號（內容轉義，不當作 HTML，也不套 Markdown），處理完區塊語法再放回去
  const codes = [];
  const keep = html => `\u0000${codes.push(html) - 1}\u0000`;
  let s = String(text || '').replace(/\u0000/g, '')
    .replace(/```[\w-]*\n?([\s\S]*?)```/g, (_, c) => keep(`<pre><code>${esc(c.replace(/\n$/, ''))}</code></pre>`))
    .replace(/`([^`\n]+)`/g, (_, c) => keep(`<code>${esc(c)}</code>`));
  s = mdBlocks(s).replace(/\u0000(\d+)\u0000/g, (_, n) => codes[n]);
  const t = document.createElement('template'); // template 內的內容不會執行或載入
  t.innerHTML = s;
  sanitizeNode(t.content);
  tidyWhitespace(t.content);
  decorateText(t.content);
  const div = document.createElement('div');
  div.append(t.content);
  return div.innerHTML;
}

// ---------- 對話框（只能按 ✕、取消或儲存關閉，點外面或滑鼠移出都不會關；檢視類的視窗例外，見 backdrop） ----------
/** fixed：固定大小（例如有分頁的編輯器，切換分頁時視窗不會忽大忽小） */
// backdrop：點視窗外面就關閉（角色卡、世界卡預覽與提示詞檢視；編輯器不行，免得誤點丟掉修改）
// dirty：回傳「有沒有還沒儲存的修改」的函式。有的話，按 ✕、取消或返回時先問要不要放棄
// back：按上一頁（滑鼠側鍵、Alt+←）時回到哪個視窗（例如世界書編輯 → 世界書清單）；沒有就關閉視窗
// esc：可以按 Esc 關閉（檢視類的視窗；編輯器不行，免得誤按丟掉修改）
let modalDirty = null, modalBack = null, modalEsc = false, modalBackdrop = false;
// 開著視窗時多一筆瀏覽紀錄（網址相同），按上一頁就是用掉這一筆、回到上一層視窗，不會吃掉頁面本身的紀錄
// （沒有這一筆時，瀏覽紀錄退到最前面就按不動上一頁）
const MODAL_GUARD = 'tavernModal';
const pushGuard = () => { if (!history.state?.[MODAL_GUARD]) history.pushState({ [MODAL_GUARD]: true }, '', location.href); };
function openModal(title, body, buttons = [], { wide, fixed, dirty, back, esc, backdrop } = {}) {
  modalDirty = dirty || null; modalBack = back || null; modalEsc = !!esc; modalBackdrop = !!backdrop;
  $('.modal-box').classList.toggle('fixed-size', !!fixed);
  $('#modalTitle').textContent = title;
  const mb = $('#modalBody'); mb.innerHTML = ''; mb.append(body); mb.scrollTop = 0;
  const mf = $('#modalFoot'); mf.innerHTML = '';
  for (const b of buttons) mf.append(b);
  // wide：true＝1100px（預覽、提示詞檢視、對話設定）；'xl'＝1600px 且高度拉長（角色／世界編輯、世界書編輯、記憶）
  $('.modal-box').style.width = wide === 'xl' ? 'min(1600px, 100%)' : wide ? 'min(1100px, 100%)' : '';
  $('.modal-box').classList.toggle('xl', wide === 'xl');
  $('#modal').hidden = false;
  pushGuard();
}
const closeModal = () => { modalDirty = null; modalBack = null; modalEsc = false; modalBackdrop = false; $('#modal').hidden = true; };
/** 有還沒儲存的修改時先確認；回傳 true＝可以離開（沒修改，或選了放棄） */
async function confirmDiscard() {
  let d = false;
  try { d = !!modalDirty?.(); } catch { /* 判斷不了就當作沒改 */ }
  return !d || askConfirm('放棄還沒儲存的修改？\n關閉後，這次的修改不會保存。', { okText: '放棄修改', cancelText: '繼續編輯', danger: true });
}
/** 按 ✕ 或「取消」：有修改時先確認再關 */
async function tryCloseModal() { if (await confirmDiscard()) closeModal(); }
/** 上一頁：回到上一層視窗（有修改時先確認）；沒有上一層就關閉 */
async function modalGoBack() {
  const back = modalBack;
  if (!await confirmDiscard()) return;
  if (!back) return closeModal();
  try { await back(); } catch (e) { closeModal(); fail(e); }
}
// Esc：只關閉允許的視窗（角色、世界的檢視、對話設定）；上面疊著確認框之類的小視窗時由它自己處理
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || !modalEsc || $('#modal').hidden || document.querySelector('.crop-overlay')) return;
  e.preventDefault(); closeModal();
});

/** 分頁：tabs = [[標籤, 內容], …]，回傳 { bar, panes, show(i) }；onShow(i) 在切換時呼叫 */
/** 動畫開關（設定 → 外觀）：關閉時所有轉場都直接切換 */
const motionOn = () => document.documentElement.dataset.motion !== 'off';
function tabsUI(tabs, start = 0, onShow) {
  const bar = h('div', { class: 'tabs' });
  const panes = tabs.map(t => t[1]);
  const btns = tabs.map(([label], i) => h('button', { type: 'button', onclick: () => show(i, true) }, label));
  // 選取標示：一條線在分頁之間滑動（只移動、伸縮這條線，不需要重新排版）
  const ind = h('span', { class: 'tab-ind', 'aria-hidden': 'true' });
  bar.append(...btns, ind);
  let cur = start;
  const place = animate => {
    const b = btns[cur];
    if (!b || !b.offsetWidth) return; // 還沒放進畫面：等 ResizeObserver
    ind.classList.toggle('no-anim', !animate || !motionOn());
    ind.style.width = b.offsetWidth + 'px';
    ind.style.transform = `translate(${b.offsetLeft}px, ${b.offsetTop + b.offsetHeight - 2}px)`;
  };
  // 第一次出現、視窗縮放、分頁換行時：直接放到正確位置，不滑動
  let seen = false; // 放進畫面過，之後被移除（視窗關掉、頁面重畫）就停止觀察
  const ro = new ResizeObserver(() => {
    if (!bar.isConnected) { if (seen) ro.disconnect(); return; }
    seen = true; place(false);
  });
  ro.observe(bar);
  const show = (i, user) => {
    if (user && i === cur) return; // 點目前的分頁：什麼都不做（不重播動畫）
    cur = i;
    panes.forEach((p, j) => (p.hidden = j !== i));
    btns.forEach((b, j) => b.classList.toggle('active', j === i));
    place(!!user);
    // 視窗裡、設定頁切換分頁：捲回最上方。分頁列固定在上方，不捲回來的話新分頁會沿用上一頁捲到的位置，從中間開始顯示
    if (user) { const sc = bar.closest('.modal-body') || bar.closest('#settingsView')?.querySelector('.settings-main'); if (sc) sc.scrollTop = 0; }
    // 內容淡入（點分頁切換時才有；開啟視窗時直接顯示）
    if (user && motionOn() && panes[i]?.animate)
      panes[i].animate([{ opacity: 0, transform: 'translateY(4px)' }, { opacity: 1, transform: 'none' }], { duration: 160, easing: 'ease-out' });
    onShow?.(i);
  };
  show(start);
  return { bar, panes, show };
}
// ===================== 左側清單＋右側編輯（世界書條目、記憶庫、預設狀態共用） =====================
/**
 * 左邊：搜尋欄（有 search 時）→ 可以捲動的清單（名稱、小標籤、× 刪除；按住拖曳可以換順序）→ 固定在最下方的「新增」按鈕。
 * 右邊：選中那一項的編輯區，自己捲動（先留好捲軸的位置，欄位寬度不會因為有沒有捲軸而變）；
 *       上方左邊放 editor 回傳的 head（例如名稱欄位），右邊是複製（有 copy 時）、上移、下移、刪除。
 * o：
 *   list()            目前的陣列（直接修改；可以每次回傳不同的陣列）
 *   titleOf(e)        清單上的名稱；badgesOf(e)：名稱下面的小標籤（選用）；isOff(e)：清單上顯示成停用（變淡）
 *   search            搜尋欄的提示文字（沒有＝不顯示搜尋欄）；matches(e, q)：q 是轉成小寫的搜尋字
 *   itemName          按鈕說明裡的稱呼（條目、分類…）；addLabel：新增按鈕的文字
 *   create()          新的項目（加在最後面）；canAdd()：false 時新增按鈕停用，addLimit 是停用時的說明
 *   confirmDelete(e)  刪除前確認（回傳 true 才刪；沒有就直接刪）
 *   copy(e)           有的話顯示「複製」按鈕：回傳複製出來的項目（插在原本那個的後面）
 *   editor(e)         回傳 { head, body, dispose }：右邊的內容（dispose 在換成別的項目時呼叫）
 *   empty             沒有項目時右邊顯示的文字
 *   onChange()        新增、刪除、換順序之後呼叫
 *   fill              true：放在視窗（.modal-body）裡時，高度填滿視窗剩下的空間（左右兩邊各自捲動）
 *                     'page'：高度等於視窗看得到的整個高度（扣掉固定的分頁列）；整個視窗往下捲，
 *                             捲到底時上方的內容捲走，編輯器貼齊分頁列下方，左右兩邊完整顯示（搜尋欄、條目不會被捲出畫面）
 * 回傳 { el, select(i), render(), paintItem(e), selected() }
 */
function sideListEditor(o) {
  const { list, titleOf, badgesOf = () => [], isOff = () => false, matches = () => true, itemName = '條目' } = o;
  let sel = 0, query = '', dispose = null, dragE = null;
  const nodes = new Map(); // 項目 → 清單上的那一列
  const search = o.search ? h('input', { type: 'search', class: 'wi-search se-search', placeholder: o.search }) : null;
  const items = h('div', { class: 'se-list', role: 'listbox', 'aria-label': `${itemName}清單` });
  const addBtn = h('button', { type: 'button', class: 'se-add', onclick: () => add() }, ic('plus', o.addLabel || `新增${itemName}`));
  const pane = h('div', { class: 'se-pane' });
  const el = h('div', { class: 'side-ed' }, h('div', { class: 'se-side' }, search, items, h('div', { class: 'se-foot' }, addBtn)), pane);
  const visible = e => !query || matches(e, query);

  const paintItem = e => {
    const c = nodes.get(e); if (!c) return;
    const b = badgesOf(e) || [];
    c.replaceChildren(h('span', { class: 't' }, titleOf(e)), b.length ? h('span', { class: 'b' }, ...b) : null,
      h('button', { type: 'button', class: 'se-x', tabindex: '-1', title: `刪除這個${itemName}`, 'aria-label': `刪除這個${itemName}`,
        onclick: ev => { ev.stopPropagation(); remove(list().indexOf(e)); } }, '×'));
    c.title = titleOf(e); c.classList.toggle('off', !!isOff(e));
  };
  /** 捲動左邊的清單，讓選中的那一列看得到（只捲清單，不會捲動整個視窗） */
  const keepInView = () => {
    const c = nodes.get(list()[sel]); if (!c) return;
    if (c.offsetTop < items.scrollTop) items.scrollTop = c.offsetTop - 4;
    else if (c.offsetTop + c.offsetHeight > items.scrollTop + items.clientHeight) items.scrollTop = c.offsetTop + c.offsetHeight - items.clientHeight + 4;
  };
  const clearMarks = () => items.querySelectorAll('.drop-before, .drop-after').forEach(x => x.classList.remove('drop-before', 'drop-after'));
  function renderList() {
    const keep = items.scrollTop;
    nodes.clear();
    const rows = [];
    list().forEach((e, i) => {
      if (!visible(e)) return;
      // 列裡有刪除鈕（按鈕不能包按鈕），所以列本身是可以用鍵盤操作的 div
      // 按住拖曳可以換順序；鍵盤：↑↓ 換到上一個、下一個，Alt＋↑↓ 移動選中的項目
      const c = h('div', { class: 'se-item' + (i === sel ? ' on' : ''), role: 'option', tabindex: '0', 'aria-selected': String(i === sel), draggable: 'true',
        onclick: () => { if (i !== sel) select(i); },
        onkeydown: ev => {
          if (ev.target !== c) return;
          if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); select(i); }
          else if (ev.key === 'ArrowUp' || ev.key === 'ArrowDown') {
            ev.preventDefault();
            const dir = ev.key === 'ArrowUp' ? -1 : 1;
            if (ev.altKey) { if (i !== sel) select(i, false); shift(dir); nodes.get(list()[sel])?.focus(); return; }
            const n = neighbor(i, dir); if (n) nodes.get(n)?.focus();
          }
        } });
      // ---- 拖曳換順序：拖到別的項目上，滑鼠在它的上半部＝放到它前面，下半部＝放到它後面 ----
      c.addEventListener('dragstart', ev => {
        dragE = e;
        ev.dataTransfer.effectAllowed = 'move';
        ev.dataTransfer.setData('text/plain', titleOf(e)); // Firefox 要有資料才能拖
        c.classList.add('dragging');
      });
      c.addEventListener('dragend', () => { dragE = null; c.classList.remove('dragging'); clearMarks(); });
      c.addEventListener('dragover', ev => {
        if (!dragE || dragE === e) return;
        ev.preventDefault(); ev.dataTransfer.dropEffect = 'move';
        const r = c.getBoundingClientRect(), after = ev.clientY > r.top + r.height / 2;
        if (!c.classList.contains(after ? 'drop-after' : 'drop-before')) { clearMarks(); c.classList.add(after ? 'drop-after' : 'drop-before'); }
      });
      c.addEventListener('dragleave', ev => { if (!c.contains(ev.relatedTarget)) c.classList.remove('drop-before', 'drop-after'); });
      c.addEventListener('drop', ev => {
        if (!dragE || dragE === e) return;
        ev.preventDefault();
        const after = c.classList.contains('drop-after');
        clearMarks();
        moveTo(dragE, e, after);
      });
      nodes.set(e, c); paintItem(e); rows.push(c);
    });
    if (query && !nodes.size) rows.push(h('p', { class: 'muted se-none' }, `沒有符合的${itemName}`));
    items.replaceChildren(...rows);
    items.scrollTop = keep; // 重畫後維持原本的捲動位置
    const can = !o.canAdd || o.canAdd();
    addBtn.disabled = !can; addBtn.title = can ? '' : (o.addLimit || '');
    paintMove();
  }
  // 拖到清單上下兩端時自動捲動（拖到看不到的位置）
  items.addEventListener('dragover', ev => {
    if (!dragE) return;
    const r = items.getBoundingClientRect();
    if (ev.clientY < r.top + 36) items.scrollTop -= 12;
    else if (ev.clientY > r.bottom - 36) items.scrollTop += 12;
  });

  // ---- 換順序：拖曳，或用右上角的上移、下移（搜尋時是和旁邊「看得到的」項目交換位置） ----
  /** 把 e 移到 target 的前面（after＝後面），選中移動的那一個 */
  function moveTo(e, target, after = false) {
    if (e === target) return;
    const a = list(), cur = a[sel];
    a.splice(a.indexOf(e), 1);
    a.splice(a.indexOf(target) + (after ? 1 : 0), 0, e);
    // 拖的是正在編輯的那一個：編輯區不重畫（輸入到一半的內容和捲動位置都保留）；拖別的就改成選它
    if (e === cur) { sel = a.indexOf(e); renderList(); keepInView(); } else select(a.indexOf(e));
    o.onChange?.();
  }
  const neighbor = (from, dir) => {
    const a = list();
    for (let j = from + dir; j >= 0 && j < a.length; j += dir) if (visible(a[j])) return a[j];
    return null;
  };
  function shift(dir) {
    const e = list()[sel], n = e && visible(e) ? neighbor(sel, dir) : null;
    if (!n) return false;
    const a = list();
    a.splice(sel, 1);
    a.splice(a.indexOf(n) + (dir > 0 ? 1 : 0), 0, e);
    sel = a.indexOf(e);
    renderList(); keepInView(); // 編輯區還是同一個項目：不重畫，輸入到一半的內容和捲動位置都保留
    o.onChange?.();
    return true;
  }
  const btn = (name, title, onclick) => h('button', { type: 'button', class: 'icon', title, 'aria-label': title, onclick }, icon(name));
  const upBtn = btn('chevron-up', `上移（也可以直接拖曳左邊的${itemName}，或在清單上按 Alt＋↑）`, () => shift(-1));
  const downBtn = btn('chevron-down', `下移（也可以直接拖曳左邊的${itemName}，或在清單上按 Alt＋↓）`, () => shift(1));
  const copyBtn = o.copy ? btn('copy', `複製這個${itemName}（放在它的下面）`, () => {
    const e = list()[sel]; if (!e) return;
    if (o.canAdd && !o.canAdd()) return toast(o.addLimit || '', true);
    list().splice(sel + 1, 0, o.copy(e));
    select(sel + 1); o.onChange?.();
  }) : null;
  const delBtn = btn('trash-2', `刪除這個${itemName}`, () => remove(sel));
  function paintMove() {
    const e = list()[sel], ok = !!e && visible(e);
    upBtn.disabled = !ok || !neighbor(sel, -1);
    downBtn.disabled = !ok || !neighbor(sel, 1);
    if (copyBtn) copyBtn.disabled = !!o.canAdd && !o.canAdd();
  }
  function renderPane() {
    dispose?.(); dispose = null;
    const e = list()[sel];
    if (!e) { pane.replaceChildren(h('p', { class: 'muted se-empty' }, o.empty || '')); return; }
    const r = o.editor(e);
    dispose = r.dispose || null;
    pane.replaceChildren(
      h('div', { class: 'se-head' }, h('div', { class: 'se-head-main' }, r.head), h('div', { class: 'sf-btns se-btns' }, copyBtn, upBtn, downBtn, delBtn)),
      ...[r.body].flat());
    pane.scrollTop = 0;
  }
  function select(i, scroll = true) {
    sel = Math.max(0, Math.min(i, list().length - 1));
    renderList(); renderPane();
    if (scroll) keepInView();
  }
  function add() {
    if (o.canAdd && !o.canAdd()) return toast(o.addLimit || '', true);
    list().push(o.create());
    query = ''; if (search) search.value = '';
    select(list().length - 1);
    const f = pane.querySelector('input:not([type=checkbox]), textarea');
    f?.focus(); f?.select?.();
    o.onChange?.();
  }
  async function remove(i) {
    const e = list()[i]; if (!e) return;
    if (o.confirmDelete && !await o.confirmDelete(e)) return;
    const a = list(), at = a.indexOf(e); // 確認的期間清單可能換過
    if (at < 0) return;
    a.splice(at, 1);
    select(at < sel ? sel - 1 : sel, false);
    o.onChange?.();
  }
  search?.addEventListener('input', () => { query = search.value.trim().toLowerCase(); renderList(); keepInView(); });

  // ---- 高度填滿視窗剩下的空間：視窗大小、上方的內容（例如展開說明）改變時重新計算；最少 320px（1366×768 的小螢幕也放得下），不夠時整個視窗捲動 ----
  if (o.fill) {
    let body = null, bodyRO = null, seen = false;
    const fit = () => {
      if (!el.isConnected) { if (seen) { ro.disconnect(); bodyRO?.disconnect(); } return; }
      seen = true;
      if (!body) {
        body = el.closest('.modal-body'); if (!body) return;
        bodyRO = new ResizeObserver(fit); bodyRO.observe(body);
        if (body.firstElementChild) bodyRO.observe(body.firstElementChild);
      }
      if (!el.offsetParent) return; // 所在的分頁沒有顯示
      const br = body.getBoundingClientRect(), top = el.getBoundingClientRect().top - br.top + body.scrollTop;
      const wrap = body.firstElementChild, cs = getComputedStyle(body);
      // 清單下面還有的東西（外框的內距、token 數…）也要留位置
      const below = wrap ? Math.max(0, wrap.getBoundingClientRect().bottom - el.getBoundingClientRect().bottom) : 0;
      const padB = parseFloat(cs.paddingBottom) || 0;
      // 整頁高：捲到底時，編輯器的頂端剛好貼在固定的分頁列（position: sticky）下面，搜尋欄和條目都看得到
      let stuck = 0;
      if (o.fill === 'page') for (const s of body.querySelectorAll('.tabs')) {
        const ss = getComputedStyle(s);
        // 黏住時的位置＝視窗內距的上緣＋top（.modal-body .tabs 是 top: -16px）
        if (ss.position === 'sticky' && s.offsetParent) stuck = Math.max(stuck, (parseFloat(cs.paddingTop) || 0) + (parseFloat(ss.top) || 0) + s.getBoundingClientRect().height);
      }
      const want = Math.max(320, Math.floor(o.fill === 'page'
        ? body.clientHeight - stuck - 8 - below - padB
        : body.clientHeight - top - below - padB));
      if (Math.abs((parseFloat(el.style.height) || 0) - want) > 1) el.style.height = want + 'px';
    };
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    // 整頁高：往下捲時先捲外層，把上方的內容捲走、整個編輯器露出來之後，才捲左右兩邊的內容；
    // 往上捲時照一般方式（裡面捲到頂才換外層捲）
    if (o.fill === 'page') el.addEventListener('wheel', ev => {
      if (ev.deltaY <= 0 || ev.ctrlKey || !body) return;
      const rest = body.scrollHeight - body.clientHeight - body.scrollTop;
      if (rest <= 1) return;
      ev.preventDefault();
      body.scrollTop += Math.min(rest, ev.deltaMode === 1 ? ev.deltaY * 40 : ev.deltaY);
    }, { passive: false });
  }

  select(0, false);
  return { el, select, render: () => select(sel, false), paintItem, selected: () => sel };
}
/** 表單欄位產生器：rows 有值時是多行（附 token 估計）；輸入框存到 f[key]，初始值取自 d[key] */
const fieldMaker = (f, d) => (key, label, rows, hint) => {
  const el = f[key] = rows ? h('textarea', { rows, value: d[key] || '' }) : h('input', { type: 'text', value: d[key] || '' });
  const kids = [h('span', {}, label)];
  if (hint) kids.push(h('span', { class: 'muted' }, hint));
  kids.push(el);
  if (rows) {
    const tok = h('div', { class: 'tok' }, `約 ${estTok(el.value)} tokens`);
    el.addEventListener('input', () => (tok.textContent = `約 ${estTok(el.value)} tokens`));
    kids.push(tok);
  }
  return h('label', {}, ...kids);
};
// 點視窗外面（backdrop 的視窗才會關）：按下與放開都要在外面，在視窗裡選文字拖到外面放開不算
let modalDownOutside = false;
$('#modal').addEventListener('pointerdown', e => { modalDownOutside = e.target === e.currentTarget; });
$('#modal').addEventListener('click', e => {
  if (e.target.closest('[data-close]')) return tryCloseModal();
  if (modalBackdrop && modalDownOutside && e.target === e.currentTarget) closeModal();
});
/**
 * 放大檢視圖片：滾輪以游標位置為中心縮放（1～8 倍）、可以拖曳移動、雙擊切換原尺寸／2.5 倍；
 * 點一下（沒有拖曳）：縮放或移動過就先還原，否則關閉；按 Esc 或上一頁直接關閉。
 * 還原與關閉有縮放動畫（跟著「設定 → 外觀」的動畫開關）；from：原本的縮圖，關閉時縮回它的位置
 */
function viewImage(src, from) {
  const img = h('img', { src, alt: '', draggable: 'false' });
  const ov = h('div', { class: 'crop-overlay img-view' }, img, h('div', { class: 'img-view-hint' }, '滾輪縮放・拖曳移動・雙擊切換大小・點一下還原（再點一下或 Esc 關閉）'));
  let s = 1, tx = 0, ty = 0;
  const apply = () => { img.style.transform = `translate(${tx}px, ${ty}px) scale(${s})`; ov.classList.toggle('zoomed', s !== 1 || !!tx || !!ty); };
  /** 縮放到 next 倍，(px, py) 這一點（視窗座標）保持在游標下 */
  const zoomAt = (next, px, py) => {
    next = Math.min(8, Math.max(1, next));
    if (next === 1) { s = 1; tx = ty = 0; return apply(); }
    const cx = innerWidth / 2, cy = innerHeight / 2; // 圖片置中，縮放以圖片中心為基準
    const ix = (px - cx - tx) / s, iy = (py - cy - ty) / s;
    s = next; tx = px - cx - ix * s; ty = py - cy - iy * s;
    apply();
  };
  /** 用動畫過渡到新的大小與位置（還原、雙擊切換；滾輪與拖曳要即時跟手，不用動畫） */
  const smooth = fn => {
    if (!motionOn()) return fn();
    img.style.transition = 'transform .22s ease';
    fn();
    clearTimeout(img._t); img._t = setTimeout(() => { img.style.transition = ''; }, 240);
  };
  ov.addEventListener('wheel', e => { e.preventDefault(); img.style.transition = ''; zoomAt(s * (e.deltaY < 0 ? 1.2 : 1 / 1.2), e.clientX, e.clientY); }, { passive: false });
  // 拖曳移動（放大時）；拖曳過就不算「點一下關閉」
  let drag = null, moved = false;
  ov.addEventListener('pointerdown', e => { if (e.button !== 0) return; img.style.transition = ''; moved = false; drag = { x: e.clientX, y: e.clientY, tx, ty }; });
  ov.addEventListener('pointermove', e => {
    if (!drag) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 4) moved = true;
    if (moved) { ov.setPointerCapture?.(e.pointerId); tx = drag.tx + dx; ty = drag.ty + dy; apply(); }
  });
  const endDrag = () => { drag = null; };
  ov.addEventListener('pointerup', endDrag); ov.addEventListener('pointercancel', endDrag);
  let clickTimer = null;
  ov.addEventListener('click', e => {
    if (moved) return;
    // 等一下看是不是雙擊：雙擊不關閉。縮放或移動過時，點一下先回到原本的大小與位置，再點一下才關閉
    clearTimeout(clickTimer);
    clickTimer = setTimeout(() => { if (s !== 1 || tx || ty) smooth(() => zoomAt(1)); else close(); }, 220);
  });
  ov.addEventListener('dblclick', e => { clearTimeout(clickTimer); smooth(() => zoomAt(s > 1 ? 1 : 2.5, e.clientX, e.clientY)); });
  let closing = false;
  const close = () => {
    if (closing) return;
    closing = true; clearTimeout(clickTimer); document.removeEventListener('keydown', onKey, true);
    if (!motionOn()) return ov.remove();
    // 縮回原本縮圖的位置（縮圖不在畫面上時，原地縮小淡出），背景同時淡出
    let to = `translate(${tx}px, ${ty}px) scale(${s * 0.85})`;
    const r = from?.isConnected ? from.getBoundingClientRect() : null;
    if (r && r.width && img.offsetWidth) {
      const dx = r.left + r.width / 2 - innerWidth / 2, dy = r.top + r.height / 2 - innerHeight / 2;
      to = `translate(${dx}px, ${dy}px) scale(${r.width / img.offsetWidth})`;
    }
    ov.style.pointerEvents = 'none'; img.style.transition = '';
    img.animate([{ transform: img.style.transform || 'none' }, { transform: to }], { duration: 220, easing: 'ease-in', fill: 'forwards' });
    ov.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 220, easing: 'ease-in', fill: 'forwards' }).onfinish = () => ov.remove();
    setTimeout(() => ov.remove(), 300); // 保險：視窗在背景時動畫不會播完，照樣移除
  };
  const onKey = e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } };
  ov._close = close; // 上一頁時關閉（見 hashchange）
  document.addEventListener('keydown', onKey, true);
  document.body.append(ov);
  pushGuard();
}
/** 讓圖片可以點擊放大（沒有圖片、只是預設圖示的就不處理） */
const zoomable = el => {
  if (el.tagName !== 'IMG') return el;
  el.classList.add('zoomable'); el.title = '點一下放大';
  el.onclick = () => viewImage(el.src, el);
  return el;
};
// 直接關掉視窗時：編輯器或設定頁有還沒儲存的修改，就讓瀏覽器先問一次
window.addEventListener('beforeunload', e => {
  let d = false;
  try { d = (!$('#modal').hidden && !!modalDirty?.()) || (!$('#settingsView').hidden && !!state.settingsDirty?.()); } catch { /* 判斷不了就不問 */ }
  if (d) { e.preventDefault(); e.returnValue = ''; }
});

// 圖片轉 PNG（data URL），可順便縮放
function fileToPng(file, maxW = 800) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, maxW / img.width);
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(img.src);
      resolve(c.toDataURL('image/png'));
    };
    img.onerror = () => reject(new Error('無法讀取圖片'));
    img.src = URL.createObjectURL(file);
  });
}
// ---------- 會動的圖片（GIF、WebP、APNG）轉成 APNG ----------
// 封面同時是 PNG 角色卡（角色資料寫在 PNG 裡），只能存 PNG：會動的圖片用瀏覽器的 ImageDecoder 逐格解開
// （GIF 的疊加、清除規則由瀏覽器處理好，每一格都是完整的畫面），每格用 canvas 存成 PNG，再把各格的影像資料組成一張 APNG。
// 不支援 ImageDecoder 的瀏覽器（例如 Safari）、格數或大小超過上限：回傳 { url: null, reason }，呼叫端改存第一格
const ANIM_MAX_FRAMES = 300;
const ANIM_MAX_BYTES = 20 * 1024 * 1024; // 伺服器一次最多收 30 MB，base64 會大三分之一
const PNG_CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const pngCrc = bytes => { let c = 0xffffffff; for (let i = 0; i < bytes.length; i++) c = PNG_CRC[(c ^ bytes[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
/** PNG 的一個 chunk（長度＋類型＋資料＋CRC） */
function pngChunk(type, data) {
  const out = new Uint8Array(12 + data.length), dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, pngCrc(out.subarray(4, 8 + data.length)));
  return out;
}
/** 拆開 canvas 存出來的 PNG：IHDR 的內容與所有 IDAT 接起來的影像資料 */
function pngParts(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let off = 8, ihdr = null; const idat = [];
  while (off + 8 <= bytes.length) {
    const len = dv.getUint32(off), type = String.fromCharCode(...bytes.subarray(off + 4, off + 8));
    const data = bytes.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') ihdr = data; else if (type === 'IDAT') idat.push(data); else if (type === 'IEND') break;
    off += 12 + len;
  }
  const all = new Uint8Array(idat.reduce((n, d) => n + d.length, 0));
  let p = 0; for (const d of idat) { all.set(d, p); p += d.length; }
  return { ihdr, idat: all };
}
const u32 = (...vals) => { const b = new Uint8Array(vals.length * 4), dv = new DataView(b.buffer); vals.forEach((v, i) => dv.setUint32(i * 4, v)); return b; };
/**
 * 圖片會動（GIF、WebP、APNG 有 2 格以上）：轉成 APNG 的 data URL，寬度超過 maxW 時等比例縮小。
 * 回傳 { url }（不會動時 url 是 null、沒有 reason）或 { url: null, reason }（會動但轉不了，呼叫端改存第一格並提示）
 */
async function animatedToApng(file, maxW) {
  const type = file.type;
  if (!/^image\/(gif|webp|png|apng)$/.test(type)) return { url: null };
  if (typeof ImageDecoder === 'undefined' || !await ImageDecoder.isTypeSupported(type).catch(() => false))
    return /gif|webp/.test(type) ? { url: null, reason: '這個瀏覽器不支援轉換會動的圖片，只存了第一格' } : { url: null };
  const dec = new ImageDecoder({ data: await file.arrayBuffer(), type });
  try {
    await dec.tracks.ready;
    const track = dec.tracks.selectedTrack;
    if (!track?.animated) return { url: null };
    await dec.completed; // 格數要整個檔案讀完才確定
    const n = track.frameCount;
    if (n < 2) return { url: null };
    if (n > ANIM_MAX_FRAMES) return { url: null, reason: `動畫有 ${n} 格，超過 ${ANIM_MAX_FRAMES} 格的上限，只存了第一格` };
    const c = document.createElement('canvas'), ctx = c.getContext('2d');
    const parts = [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])];
    let seq = 0, size = 0, ihdr0 = null;
    for (let i = 0; i < n; i++) {
      const { image } = await dec.decode({ frameIndex: i });
      if (!i) {
        const scale = Math.min(1, maxW / image.displayWidth);
        c.width = Math.max(1, Math.round(image.displayWidth * scale)); c.height = Math.max(1, Math.round(image.displayHeight * scale));
      }
      ctx.clearRect(0, 0, c.width, c.height);
      ctx.drawImage(image, 0, 0, c.width, c.height);
      const ms = Math.round((image.duration || 0) / 1000); // 微秒；太短的照瀏覽器播放 GIF 的習慣當成 0.1 秒
      image.close();
      const blob = await new Promise(r => c.toBlob(r, 'image/png'));
      const { ihdr, idat } = pngParts(new Uint8Array(await blob.arrayBuffer()));
      if (!i) {
        ihdr0 = ihdr;
        parts.push(pngChunk('IHDR', ihdr));
        parts.push(pngChunk('acTL', u32(n, track.repetitionCount === Infinity ? 0 : track.repetitionCount + 1)));
      } else if (!ihdr || ihdr.join() !== ihdr0.join()) return { url: null, reason: '動畫轉換失敗，只存了第一格' }; // 每一格的格式要一樣
      // fcTL：整張畫面（瀏覽器已經疊好了），覆蓋上一格（blend SOURCE）；停留時間以毫秒記
      const fc = new Uint8Array(26), dv = new DataView(fc.buffer);
      dv.setUint32(0, seq++); dv.setUint32(4, c.width); dv.setUint32(8, c.height); dv.setUint32(12, 0); dv.setUint32(16, 0);
      dv.setUint16(20, ms > 10 ? ms : 100); dv.setUint16(22, 1000); fc[24] = 0; fc[25] = 0;
      parts.push(pngChunk('fcTL', fc));
      if (!i) parts.push(pngChunk('IDAT', idat));
      else { const fd = new Uint8Array(4 + idat.length); new DataView(fd.buffer).setUint32(0, seq++); fd.set(idat, 4); parts.push(pngChunk('fdAT', fd)); }
      size += idat.length + 64;
      if (size > ANIM_MAX_BYTES) return { url: null, reason: `動畫轉成 PNG 後超過 ${ANIM_MAX_BYTES / 1048576} MB，只存了第一格` };
    }
    parts.push(pngChunk('IEND', new Uint8Array(0)));
    const url = await new Promise((resolve, reject) => {
      const r = new FileReader(); r.onload = () => resolve(r.result); r.onerror = () => reject(r.error);
      r.readAsDataURL(new Blob(parts, { type: 'image/png' }));
    });
    return { url };
  } finally { dec.close(); }
}
/**
 * 封面用：會動的圖片轉成 APNG（保留動畫），其他的轉成 PNG（同 fileToPng）。
 * 會動但轉不了時存第一格並提示原因
 */
async function fileToCover(file, maxW) {
  let r = { url: null };
  try { r = await animatedToApng(file, maxW); } catch (e) { r = { url: null, reason: '動畫轉換失敗，只存了第一格' }; console.warn('[封面]', e); }
  if (r.url) return r.url;
  if (r.reason) toast(r.reason, true, 6000);
  return fileToPng(file, maxW);
}
/**
 * 頭像裁切：在正方形框內拖曳移動、用滑桿或滾輪縮放，回傳裁好的 PNG data URL（取消回傳 null）。
 * 疊在對話框之上，不會關掉正在編輯的角色。
 */
function cropImage(src, { out = 400, title = '調整頭像範圍' } = {}) {
  return new Promise(resolve => {
    const S = Math.min(320, innerWidth - 80); // 裁切框大小
    const im = h('img', { class: 'crop-img', alt: '', draggable: 'false' });
    const zoom = h('input', { type: 'range', min: 1, max: 5, step: 0.01, value: 1 });
    // 九宮格輔助線：方便把臉放在中間、眼睛對齊上方的橫線
    const grid = h('div', { class: 'crop-grid' });
    const stage = h('div', { class: 'crop-stage', style: `width:${S}px;height:${S}px` }, im, h('div', { class: 'crop-ring' }), grid);
    let w = 0, ht = 0, base = 1, k = 1, x = 0, y = 0;
    const clamp = () => {
      const sw = w * base * k, sh = ht * base * k;
      x = Math.min(0, Math.max(S - sw, x)); y = Math.min(0, Math.max(S - sh, y));
    };
    const draw = () => { clamp(); im.style.width = w * base * k + 'px'; im.style.transform = `translate(${x}px, ${y}px)`; };
    // 以裁切框中心為基準縮放
    const setZoom = nk => {
      nk = Math.min(5, Math.max(1, nk));
      const cx = (S / 2 - x) / (base * k), cy = (S / 2 - y) / (base * k);
      k = nk; x = S / 2 - cx * base * k; y = S / 2 - cy * base * k;
      zoom.value = k; draw();
    };
    im.onload = () => {
      w = im.naturalWidth; ht = im.naturalHeight;
      base = Math.max(S / w, S / ht); // 最小倍率：圖片剛好填滿框
      x = (S - w * base) / 2; y = -(ht * base - S) * 0.15; // 預設偏上（人像的臉通常在上方）
      draw();
    };
    im.onerror = () => { done(null); toast('無法讀取圖片', true); };
    im.src = src;
    zoom.oninput = () => setZoom(+zoom.value);
    stage.addEventListener('wheel', e => { e.preventDefault(); setZoom(k * (e.deltaY < 0 ? 1.08 : 1 / 1.08)); }, { passive: false });
    let drag = null;
    stage.addEventListener('pointerdown', e => { drag = { px: e.clientX, py: e.clientY, x, y }; stage.setPointerCapture(e.pointerId); stage.classList.add('dragging'); });
    stage.addEventListener('pointermove', e => { if (!drag) return; x = drag.x + e.clientX - drag.px; y = drag.y + e.clientY - drag.py; draw(); });
    const end = () => { drag = null; stage.classList.remove('dragging'); };
    stage.addEventListener('pointerup', end); stage.addEventListener('pointercancel', end);

    const overlay = h('div', { class: 'crop-overlay' },
      h('div', { class: 'crop-box' },
        h('h3', {}, title),
        stage,
        h('label', { class: 'crop-zoom' }, icon('zoom-in'), zoom),
        h('p', { class: 'muted small-note' }, '拖曳圖片調整位置，用滑桿或滑鼠滾輪縮放。圓圈內是對話中顯示的範圍；九宮格可以幫你把臉放在中間、眼睛對齊上方那條橫線。'),
        h('div', { class: 'crop-btns' },
          h('button', { type: 'button', onclick: () => done(null) }, '取消'),
          h('button', { type: 'button', class: 'primary', onclick: () => {
            const c = document.createElement('canvas'); c.width = c.height = out;
            const sc = base * k;
            c.getContext('2d').drawImage(im, -x / sc, -y / sc, S / sc, S / sc, 0, 0, out, out);
            done(c.toDataURL('image/png'));
          } }, '套用'))));
    function done(v) { overlay.remove(); resolve(v); }
    document.body.append(overlay);
  });
}

// 封面 = 角色卡圖片；頭像 = 對話中使用（沒有專屬頭像時伺服器會回傳封面）
const hasImg = c => c && (c.has_cover || c.has_avatar);
// 大世界在對話中以 world-<id> 當作擁有者 key
const WORLD_PREFIX = 'world-';
const isWorldKey = id => typeof id === 'string' && id.startsWith(WORLD_PREFIX);
const worldCoverUrl = (id, ver) => `/api/bigworlds/${id}/cover?v=${ver || 0}`;
const imgUrl = (c, kind) => isWorldKey(c.id) ? worldCoverUrl(c.id.slice(WORLD_PREFIX.length), c.img_ver)
  : `/api/characters/${c.id}/${kind}?v=${c.img_ver || 0}`;
/**
 * 選一張圖片，轉成 PNG data URL（取消時回傳 null）。頭像、封面、背景圖都用這個。
 * crop：給了就接著開啟裁切框（例如 { title: '調整頭像範圍' }），回傳裁好的圖；
 * cover：封面用，會動的圖片（GIF、WebP、APNG）轉成 APNG 保留動畫
 */
function pickImage(maxW = 1280, { crop, cover = false } = {}) {
  return new Promise(resolve => {
    const input = h('input', { type: 'file', accept: 'image/*', hidden: true });
    const finish = v => { input.remove(); resolve(v); };
    input.addEventListener('cancel', () => finish(null)); // 關掉選檔視窗
    input.addEventListener('change', async e => {
      const fl = e.target.files[0];
      if (!fl) return finish(null);
      try {
        const url = cover ? await fileToCover(fl, maxW) : await fileToPng(fl, maxW); // 封面：會動的圖片保留動畫（存成 APNG）
        finish(crop ? await cropImage(url, crop) : url);
      } catch (err) { fail(err); finish(null); }
    });
    document.body.append(input); input.click();
  });
}
const charName = c => c.name || c.data?.name || '?';
// ---------- 表情圖（狀態欄的圖片；角色資料夾的 expressions/） ----------
// 預設表情：表情圖分頁固定排出的 8 個格子。檔名用英文（大多和 SillyTavern 表情包相同；害羞、緊張用比較短的 shy、nervous，
// 匯入時 embarrassment、nervousness 會自動改成這兩個名稱，見 lib/expressions.js 的 ALIASES），
// 畫面顯示「開心（joy）」；送給模型與存檔一律用檔名。自訂的表情照原本的名稱顯示
const EXPR_PRESETS = [['neutral', '平常'], ['joy', '開心'], ['sadness', '難過'], ['anger', '生氣'],
  ['shy', '害羞'], ['surprise', '驚訝'], ['fear', '害怕'], ['nervous', '緊張']].map(([name, zh]) => ({ name, zh }));
const exprPreset = name => EXPR_PRESETS.find(p => p.name === String(name).toLowerCase()) || null;
/** 表情的顯示名稱：預設表情是「開心（joy）」，自訂的照原本的名稱 */
const exprLabel = name => { const p = exprPreset(name); return p ? `${p.zh}（${name}）` : String(name); };
const exprUrl = (charId, e) => `/api/characters/${charId}/expression?name=${encodeURIComponent(e.name)}&v=${e.ver || 0}`;
/** 卡片上的預設表情（角色卡 extensions.ai_tavern_expressions.default） */
const defaultExpr = ch => ch?.data?.extensions?.ai_tavern_expressions?.default || null;
/** 找表情（不分大小寫）；沒有就是 null */
const findExpr = (ch, name) => (name ? (ch?.expressions || []).find(e => e.name.toLowerCase() === String(name).toLowerCase()) || null : null);
const avatarEl = (c, cls = '') => hasImg(c) ? h('img', { src: imgUrl(c, 'avatar'), class: cls, alt: '' }) : h('div', { class: 'avatar-ph ' + cls }, charName(c).slice(0, 1));
const coverEl = (c, cls = '', attrs = {}) => hasImg(c) ? h('img', { src: imgUrl(c, c.has_cover ? 'cover' : 'avatar'), class: cls, alt: '', ...attrs }) : h('div', { class: 'avatar-ph ' + cls, ...attrs }, charName(c).slice(0, 1));
// 使用者頭像（設定 → 使用者 可以更換）；對話指定了使用者設定檔時用它的頭像（global：一律用設定頁的，例如設定頁的預覽）
// 使用者沒有頭像時：內建的人像剪影（顏色跟著主題色）；角色沒有頭像時仍然顯示名字的第一個字
const USER_SILHOUETTE = '<svg viewBox="0 0 64 64" aria-hidden="true"><circle cx="32" cy="24" r="12"/><path d="M8 60c0-13.3 10.7-22 24-22s24 8.7 24 22z"/></svg>';
const defaultUserAv = cls => { const el = h('div', { class: 'avatar-ph user-ph ' + cls }); el.innerHTML = USER_SILHOUETTE; return el; };
// 你的頭像：這段對話指定的使用者設定檔 → 設定頁的頭像 → 剪影。global：不看這段對話的設定（設定頁、其他對話用）
const userAvatarEl = (cls, { global = false } = {}) => {
  const p = global ? null : chatPersona();
  if (p) return p.avatar_ver
    ? h('img', { src: `/api/personas/${p.id}/avatar?v=${p.avatar_ver}`, class: cls, alt: '' })
    : defaultUserAv(cls);
  return state.settings?.user_avatar
    ? h('img', { src: `/api/user/avatar?v=${state.settings.user_avatar}`, class: cls, alt: '' })
    : defaultUserAv(cls);
};
const fmtTime = t => t ? new Date(t).toLocaleString('zh-TW', { hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';

function download(url) { const a = h('a', { href: url, download: '' }); document.body.append(a); a.click(); a.remove(); }
/** 這個畫面是在執行酒館的這台電腦上開的（應用程式視窗、或本機瀏覽器）：匯出時可以由伺服器直接存檔 */
const onHostMachine = () => ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(location.hostname);
/** API 位址是不是自己架的（本機或區網的 LM Studio、Ollama，通常不需要金鑰）；和伺服器 lib/providers.js 的 isLocalHost 相同 */
const isSelfHostedUrl = u => { try { return /^(localhost|127\.|\[?::1\]?$|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|[\w-]+\.local$)/i.test(new URL(String(u || '')).hostname); } catch { return false; } };
// 另存新檔視窗的檔案類型（副檔名 → 說明與 MIME）；沒列到的用 application/octet-stream
const SAVE_TYPES = {
  '.png': ['PNG 圖片', 'image/png'], '.json': ['JSON 檔', 'application/json'], '.charx': ['角色卡（.charx）', 'application/zip'],
  '.md': ['Markdown', 'text/markdown'], '.txt': ['純文字', 'text/plain'], '.jsonl': ['SillyTavern 對話（.jsonl）', 'application/jsonl'],
  '.tavern': ['AI 酒館資料（.tavern）', 'application/gzip'],
};
const SAVE_PICKER_USED = 'tavern.savePickerUsed'; // 用過一次之後，另存新檔視窗從上次存的資料夾開始
/**
 * 用「另存新檔」視窗存匯出的檔案（Edge／Chrome 的 showSaveFilePicker，只有在這台電腦上開的畫面能用）。
 * 先開始下載拿到伺服器給的檔名，再讓你選位置與檔名，下載的內容邊收邊寫進選好的檔案（大檔案不會整份放在記憶體裡）。
 * 瀏覽器只告訴網頁檔名、不告訴資料夾，所以只顯示「已儲存『檔名』」。
 * 回傳 'saved'、'cancel'（按了取消，或下載出錯已經顯示原因）、'fallback'（叫不出視窗：改用伺服器直接存到「下載」）
 */
async function saveWithPicker(url) {
  const ctl = new AbortController();
  let res;
  try { res = await fetch(url, { signal: ctl.signal, cache: 'no-store' }); } catch { return 'fallback'; }
  if (!res.ok) {
    const err = await res.json().catch(() => null);
    toast(`匯出失敗：${err?.error || `HTTP ${res.status}`}`, true);
    return 'cancel';
  }
  const cd = res.headers.get('content-disposition') || '';
  let name = 'export';
  try { name = decodeURIComponent((/filename\*=UTF-8''([^;]+)/i.exec(cd) || [])[1] || name); } catch { /* 檔名解不開：用預設名稱 */ }
  const ext = (/\.[a-z0-9]{1,15}$/i.exec(name) || [''])[0].toLowerCase();
  const [desc, mime] = SAVE_TYPES[ext] || ['匯出的檔案', 'application/octet-stream'];
  const opts = { suggestedName: name, id: 'tavern-export', ...(ext ? { types: [{ description: desc, accept: { [mime]: [ext] } }] } : {}) };
  // 第一次從「下載」資料夾開始；之後不指定，瀏覽器會記得上次存的資料夾（id 相同的視窗共用）
  if (!lsGet(SAVE_PICKER_USED)) opts.startIn = 'downloads';
  let handle;
  try { handle = await window.showSaveFilePicker(opts); } catch (e) {
    ctl.abort();
    return e.name === 'AbortError' ? 'cancel' : 'fallback'; // AbortError＝按了取消；其他（例如等太久、不能再開視窗）改用直接存檔
  }
  lsSet(SAVE_PICKER_USED, '1');
  try {
    const out = await handle.createWritable();
    await res.body.pipeTo(out); // 寫完會自己關檔；中途出錯會丟掉寫到一半的內容
    toast(`已儲存「${handle.name}」`, false, 6000);
    return 'saved';
  } catch (e) {
    ctl.abort();
    toast(`存檔失敗：${e.message || e}`, true, 8000);
    return 'cancel';
  }
}
/**
 * 匯出（角色卡、世界卡、世界書、對話、備份、全部資料）。在這台電腦上：跳出「另存新檔」視窗，自己選位置與檔名；
 * 瀏覽器叫不出那個視窗時，伺服器直接存到「下載」資料夾並顯示存檔路徑。
 * 別台裝置（手機、區網）或直接存檔失敗時：照舊讓瀏覽器下載（url）。
 * what = { kind: 'char'|'bigworld'|'world'|'chat'|'backup'|'all', id, format }（見 server.js 的 EXPORTS）
 */
async function exportFile(what, url) {
  // 全部資料、備份：太大的檔案匯出得了、卻匯不回來（解壓縮後超過約 5 億字元就解析不了），先提醒
  if (what.kind === 'all' || what.kind === 'backup') {
    const est = await api('GET', `/api/export/estimate?kind=${what.kind}${what.id ? `&id=${encodeURIComponent(what.id)}` : ''}`).catch(() => null);
    if (est?.too_big && !await askConfirm(`這個檔案太大，匯出後沒辦法用「匯入資料」還原\n`
      + `解壓縮後大約 ${Math.round(est.chars / 1048576)} MB，超過匯入能處理的上限（約 ${Math.round(est.limit / 1048576)} MB）。檔案本身照樣可以保存、當作封存。\n\n`
      + '要搬到另一台電腦，請改用直接複製資料夾：先關掉兩台電腦的酒館，把 AI 酒館資料夾裡的 userdata 整個複製過去（取代原本的 userdata），再開啟酒館。', { okText: '仍要匯出', danger: false })) return;
  }
  if (!onHostMachine()) { download(url); return toast('已開始下載，檔案會存在這台裝置的下載資料夾'); }
  if (typeof window.showSaveFilePicker === 'function' && await saveWithPicker(url) !== 'fallback') return;
  try {
    const r = await api('POST', '/api/export-save', what);
    toast(`已匯出至「${r.path}」`, false, 8000);
  } catch (e) {
    toast(`無法直接存檔（${e.message}），改用瀏覽器下載`, true);
    download(url);
  }
}
/**
 * 匯入 SillyTavern 的對話（.jsonl）成這個角色（大世界：world-<id>）的對話，完成後打開它。
 * into：從某段對話的「對話設定」匯入時傳那段對話的 id，還停在開場白就直接帶入，已經有內容就開一段新的
 */
function importChatFile(ownerKey, { into = null } = {}) {
  const input = h('input', { type: 'file', accept: '.jsonl,application/jsonl,application/json,text/plain' });
  input.onchange = async () => {
    const file = input.files[0];
    if (!file) return;
    try {
      const r = await api('POST', `/api/characters/${ownerKey}/chats/import${into ? `?into=${encodeURIComponent(into)}` : ''}`, await file.arrayBuffer(), true);
      closeModal();
      toast(r.replaced ? `已把「${file.name}」帶入這段對話：${r.count} 則訊息` : `已匯入「${file.name}」成一段新對話：${r.count} 則訊息`);
      // 很長的對話：先問舊訊息要怎麼整理進記憶（會呼叫 API）
      const mem = r.memory_plan ? await askImportMemory(r.memory_plan) : null;
      const m = mem ? await api('POST', `/api/characters/${ownerKey}/chats/${r.id}/import-memory`, { mode: mem }).catch(e => { fail(e); return null; }) : null;
      const hash = `#/chat/${ownerKey}/${r.id}`;
      if (location.hash === hash) await route(); else go(hash); // 帶入目前這段：重新讀取
      // 背景整理（m.memory_updating）：打開對話時伺服器會說還在整理，記憶狀態指示顯示「整理中」（見 enterChat）
      if (m?.memory_updating) setTimeout(() => watchMemory(ownerKey, r.id), 800); // 換頁比較慢時也接得上
    } catch (e) { fail(e); }
  };
  input.click();
}
/**
 * 匯入很長的對話後：舊訊息要怎麼整理進記憶。回傳 'all'、'recent' 或 'none'（按 Esc、點外面＝不整理，不花費用；之後還能補做）
 */
/** 整理記憶的估算量：1 萬以上寫成「15.3 萬」 */
const fmtWan = n => (n >= 10000 ? `${+(n / 10000).toFixed(1)} 萬` : String(n));
function askImportMemory(plan) {
  const k = fmtWan;
  const { all, recent } = plan;
  const lines = [
    '這段對話很長，舊訊息要整理進記憶嗎？',
    `共 ${plan.total} 則訊息，超出上下文長度的前 ${all.messages} 則要先整理進記憶，AI 才會記得前面的劇情。整理要呼叫 API，會花費用和時間（在背景進行）。`,
    '',
    `・全部整理：整理這 ${all.messages} 則，約 ${all.chunks} 次呼叫、輸入約 ${k(all.tokens)} tokens。`,
    recent ? `・只整理近期：只整理其中最近的 ${recent.messages} 則，約 ${recent.chunks} 次呼叫、輸入約 ${k(recent.tokens)} tokens。更早的劇情不會進記憶。` : null,
    `・不整理：不呼叫 API。這 ${all.messages} 則不會送給 AI，AI 只看得到最近的對話。`,
    '',
    '之後都可以在「記憶」視窗按「全部重新整理」補做。',
  ].filter(l => l !== null);
  return askChoice(lines.join('\n'), [
    { value: 'none', label: '不整理' },
    ...(recent ? [{ value: 'recent', label: '只整理近期' }] : []),
    { value: 'all', label: '全部整理', primary: true },
  ], 'none');
}
/** 檢視頁用的小按鈕：匯入 SillyTavern 的對話（開一段新對話） */
const importChatBtn = ownerKey => h('button', { type: 'button', class: 'small import-chat', title: '把 SillyTavern 的對話檔（.jsonl）匯入成一段新對話',
  onclick: e => { e.stopPropagation(); importChatFile(ownerKey); } }, ic('import', '匯入對話'));
const exportCharFile = (id, format) =>exportFile({ kind: 'char', id, format }, `/api/characters/${id}/export?format=${format}`);

/**
 * 酒館自己的文字輸入視窗（取代瀏覽器的 prompt()：那個會顯示「127.0.0.1:8000 顯示」，樣式也改不了）。
 * 回傳輸入的文字；按「取消」、Esc 或點外面回傳 null。
 */
function askText(title, { note = '', value = '', placeholder = '', okText = '確定' } = {}) {
  return new Promise(resolve => {
    const input = h('input', { type: 'text', value, placeholder });
    const close = v => { ov.remove(); resolve(v); };
    const ok = () => close(input.value);
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); ok(); }
      if (e.key === 'Escape') { e.preventDefault(); close(null); }
    });
    const ov = h('div', { class: 'crop-overlay', onmousedown: e => { if (e.target === ov) close(null); } },
      h('div', { class: 'crop-box ask-box', role: 'dialog' },
        h('h3', {}, title),
        note ? h('p', { class: 'ask-note' }, note) : null,
        input,
        h('div', { class: 'ask-btns' },
          h('button', { type: 'button', onclick: () => close(null) }, '取消'),
          h('button', { type: 'button', class: 'primary', onclick: ok }, okText))));
    document.body.append(ov);
    input.focus(); input.select();
  });
}

// API 金鑰外流提醒：第一次啟動引導、API 設定頁、資料頁共用
const keyWarning = () => h('div', { class: 'key-warning', role: 'note' },
  h('b', {}, '⚠ 保護你的 API 金鑰'),
  h('p', {}, '請勿將 userdata 資料夾底下的 config.json（或整個 userdata 資料夾）分享給他人，裡面以明文存著你的 API 金鑰。要分享角色卡請用角色編輯裡的「匯出 PNG／JSON」，要搬家請用「設定 → 資料 → 匯出全部資料」，這兩種都不含金鑰。'),
  h('p', {}, '若不慎傳出，請立即到 API 供應商的網站撤銷（刪除）這把金鑰並重新產生一把，再回到這裡填入新的金鑰，以免被他人盜用而產生費用。'));
/** 刪除確認用的說明：垃圾桶保留幾天、去哪裡還原 */
const trashDaysText = () => `${state.settings?.trash_days ?? 7} 天內可以在「設定 → 資料 → 垃圾桶」還原，之後自動清除。`;
/**
 * 酒館自己的確認視窗（取代瀏覽器的 confirm()）。message 的第一行是標題，其餘是說明；
 * danger：確定按鈕用紅色（刪除、清空這類無法復原的動作）。回傳 true／false
 */
function askConfirm(message, { okText, cancelText = '取消', danger, okOnly = false } = {}) {
  // okOnly：只是告知（只有一個「確定」按鈕）
  if (okOnly) return askChoice(message, [{ value: true, label: okText || '確定', primary: true }], true);
  const [title, ...rest] = String(message).split('\n');
  const body = rest.join('\n').trim();
  const isDanger = danger ?? /刪除|清空|無法復原/.test(message);
  return new Promise(resolve => {
    const close = v => { document.removeEventListener('keydown', onKey, true); ov.remove(); resolve(v); };
    const onKey = e => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(false); }
      // 危險操作（刪除、清空）：Enter 按的是目前選中的按鈕，預設是「取消」，避免順手按 Enter 就刪掉
      if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); e.stopPropagation(); close(isDanger ? document.activeElement === okBtn : true); }
    };
    const label = okText || (/^[^\n]*刪除/.test(message) ? '刪除' : /^[^\n]*清空/.test(message) ? '清空' : '確定');
    const okBtn = h('button', { type: 'button', class: isDanger ? 'danger' : 'primary', onclick: () => close(true) }, label);
    const cancelBtn = h('button', { type: 'button', onclick: () => close(false) }, cancelText);
    const ov = h('div', { class: 'crop-overlay', onmousedown: e => { if (e.target === ov) close(false); } },
      h('div', { class: 'crop-box ask-box', role: 'alertdialog' },
        h('h3', {}, title),
        body ? h('p', { class: 'ask-note ask-body' }, body) : null,
        h('div', { class: 'ask-btns' }, cancelBtn, okBtn)));
    document.addEventListener('keydown', onKey, true);
    document.body.append(ov);
    (isDanger ? cancelBtn : okBtn).focus();
  });
}
/**
 * 存卡片（角色卡、大世界、世界書）時，伺服器說「打開編輯之後在別處改過」（409 card_stale）：問要怎麼辦。
 * 回傳 'force'（仍要覆蓋）、'reload'（重新讀取最新的內容）、'cancel'（關閉編輯視窗），按 Esc 是 null（回到編輯，什麼都不做）
 */
const askCardStale = what => askChoice(`這張${what}已經在其他地方改過\n你打開編輯之後，這張${what}在別的視窗或裝置存過。\n・仍要覆蓋：用你現在的內容存檔，那邊的修改會不見。\n・重新讀取：載入最新的內容重新編輯，你在這裡還沒存的修改會不見。\n・取消：關閉編輯視窗，什麼都不存。`, [
  { value: 'cancel', label: '取消（關閉編輯視窗）' },
  { value: 'reload', label: '重新讀取', primary: true },
  { value: 'force', label: '仍要覆蓋', danger: true },
]);
/**
 * 有好幾個選擇的視窗：buttons = [{ value, label, primary?, danger? }]，由左到右排列；回傳按下的那個 value。
 * 按 Esc、點外面回傳 dismiss（預設 null）
 */
function askChoice(message, buttons, dismiss = null) {
  const [title, ...rest] = String(message).split('\n');
  const body = rest.join('\n').trim();
  return new Promise(resolve => {
    const close = v => { document.removeEventListener('keydown', onKey, true); ov.remove(); resolve(v); };
    const onKey = e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(dismiss); } };
    const btns = buttons.map(b => h('button', { type: 'button', class: b.danger ? 'danger' : b.primary ? 'primary' : '', onclick: () => close(b.value) }, b.label));
    const ov = h('div', { class: 'crop-overlay', onmousedown: e => { if (e.target === ov) close(dismiss); } },
      h('div', { class: 'crop-box ask-box', role: 'alertdialog' },
        h('h3', {}, title),
        body ? h('p', { class: 'ask-note ask-body' }, body) : null,
        h('div', { class: 'ask-btns' }, ...btns)));
    document.addEventListener('keydown', onKey, true);
    document.body.append(ov);
    (btns[buttons.findIndex(b => b.primary)] || btns[btns.length - 1]).focus();
  });
}

// 聊天紀錄上限的選項（設定頁的預設值、對話設定共用）；0 = 不限（只受上下文長度限制）
const HISTORY_CAP_OPTS = [[0, '不限（只受上下文長度限制）'], [8000, '8k'], [16000, '16k'], [24000, '24k'], [32000, '32k'], [48000, '48k'], [64000, '64k'], [96000, '96k'], [128000, '128k']];
/** 有新版本時（state.update，見 main.js 與設定頁「關於」）：底部的「設定」與「關於」分頁顯示小紅點 */
function markUpdateDot() {
  const on = !!state.update?.newer;
  document.querySelector('#tabbar [data-tab="settings"]')?.classList.toggle('has-dot', on);
  document.querySelector('.tabs .about-tab')?.classList.toggle('has-dot', on);
}
/**
 * 第一次檢測到某個新版本時跳出的提醒視窗（見 main.js）：版本、更新內容與「前往下載」。
 * 用任何方式關掉（按鈕、Esc、點外面）都記下這個版本（update_notified），之後只顯示小紅點與小提示；再出更新的版本時會再跳一次
 */
/** 這一版的更新重點：伺服器從 Release 說明抽出的大標題清單＋「完整說明」連結（用預設瀏覽器開 Releases 頁面）；提醒視窗與「設定 → 關於」共用 */
function updateHighlights(u) {
  const more = h('p', { class: 'muted small-note' }, '詳細內容請看 ',
    h('a', { href: u.url, onclick: e => { e.preventDefault(); openLink(u.url); } }, '完整更新說明'), '（GitHub Releases）。');
  if (!u.highlights?.length) return h('div', { class: 'update-notes' }, more);
  // 更新內容放在一個有外框的區塊裡，和上下的說明文字分開
  return h('div', { class: 'update-notes' },
    h('div', { class: 'update-box' }, h('div', { class: 'update-notes-title' }, '更新內容：'),
      h('ul', { class: 'update-highlights' }, u.highlights.map(t => h('li', {}, t)))), more);
}
function openUpdatePopup(u) {
  const close = () => {
    document.removeEventListener('keydown', onKey, true); ov.remove();
    api('PUT', '/api/settings', { update_notified: u.latest }).then(r => { state.settings = r.settings; }).catch(() => {});
  };
  const onKey = e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } };
  const dl = h('button', { type: 'button', class: 'primary', title: u.url, onclick: () => { openLink(u.url); close(); } }, ic('download', '前往下載'));
  const ov = h('div', { class: 'crop-overlay', onmousedown: e => { if (e.target === ov) close(); } },
    h('div', { class: 'crop-box ask-box update-popup', role: 'alertdialog' },
      h('h3', {}, `有新版本：v${u.latest}`),
      h('p', { class: 'ask-note' }, `目前使用的是 v${u.current}。`),
      // 只列出 Release 說明「更新重點」的標題（純文字），完整說明在 GitHub 的頁面
      updateHighlights(u),
      h('p', { class: 'ask-note' }, '更新方式：下載新版解壓縮到新的資料夾，再把舊資料夾裡的 userdata/ 整個複製過去（角色卡、對話、設定與金鑰都在裡面）。'),
      dataFolderBtn(),
      h('p', { class: 'ask-note' }, '這個視窗只會出現一次；之後可以到「設定 → 關於」查看（有新版本時會有小紅點）。'),
      h('div', { class: 'ask-btns' }, h('button', { type: 'button', onclick: close }, '稍後再說'), dl)));
  document.addEventListener('keydown', onKey, true);
  document.body.append(ov);
  dl.focus();
}
const fmtCap = v => (v > 0 ? `${Math.round(v / 1000)}k tokens` : '不限');
/** 用檔案總管開啟玩家資料夾（userdata）：更新版本、搬到別台電腦時要整個複製它 */
async function openDataFolder() {
  try {
    const r = await api('POST', '/api/open-data-folder');
    toast(r.opened === false ? `預覽／測試模式不會真的開啟資料夾：${r.path}` : `已用檔案總管開啟：${r.path}`, false, 5000);
  } catch (e) { fail(e); }
}
/** 「開啟 userdata 資料夾」按鈕：只在執行酒館的這台電腦顯示（區網的其他裝置按了也是開在那台電腦上） */
const dataFolderBtn = (label = '開啟 userdata 資料夾') => (state.local
  ? h('div', { class: 'prof-row' }, h('button', { type: 'button', title: '用檔案總管開啟玩家資料夾：角色卡、對話、設定、備份與金鑰都在裡面', onclick: openDataFolder }, ic('folder-open', label)))
  : null);

// ===================== 寫作（回覆長度、對白比例；選項表由 GET /api/settings 的 writing 帶來，見 lib/writing.js） =====================
/** 回覆長度選項的文字，例如「中（約 700 字／400 words）」 */
const lengthLabel = (k, row = state.writing?.lengths?.[k]) => (row ? `${row.label}（約 ${row.zh} 字／${row.en} words）` : k);
/**
 * 回覆長度需要的回應 tokens 和最大回應 tokens 比較：不夠時回傳提醒文字，夠用回傳 ''。
 * 思考也會佔用最大回應 tokens，但各家的思考設定不一樣、很難判斷這次會不會思考，所以不到兩倍時只提醒「使用思考時可能不夠」
 */
function lengthTokenWarn(len, lang, maxTokens) {
  const row = state.writing?.lengths?.[len];
  if (!row || !(maxTokens > 0)) return '';
  const need = lang === 'en' ? row.tokens_en : row.tokens_zh;
  const up = n => Math.ceil(n / 1024) * 1024;
  if (maxTokens < need) return `⚠ 回覆長度「${row.label}」大約需要 ${need} tokens，但最大回應 tokens 只有 ${maxTokens}，回覆會寫不完而被截斷。建議調到 ${up(need * 2)} 以上（思考也會佔用最大回應 tokens）。`;
  if (maxTokens < need * 2) return `回覆長度「${row.label}」大約需要 ${need} tokens。使用會思考的模型時，思考也會佔用最大回應 tokens（目前 ${maxTokens}），可能不夠；回覆常被截斷時，調到 ${up(need * 2)} 以上。`;
  return '';
}
/** 提示詞預覽：這次的寫作規則與提醒（info.writing）；length_own／dialogue_own＝這段對話自己指定的（對話設定） */
function writingSummary(w) {
  if (!w) return '';
  const parts = [];
  const own = '（這段對話指定）';
  if (w.length) parts.push(`回覆長度約 ${w.length} ${w.unit}${w.length_own ? own : ''}` + (w.last_length != null ? `（上一則約 ${w.last_length} ${w.unit}${w.length_hint ? '，這次會提醒' : ''}）` : ''));
  else if (w.length_own) parts.push('回覆長度：這段對話不指定');
  if (w.dialogue) parts.push(`對白比例：${state.writing?.dialogue?.[w.dialogue] || w.dialogue}${w.dialogue_own ? own : ''}` + (w.last_ratio != null ? `（上一則約 ${Math.round(w.last_ratio * 100)}%${w.ratio_hint ? '，這次會加碼提醒' : ''}）` : ''));
  else if (w.dialogue_own) parts.push('對白比例：這段對話不指定');
  if (w.style) parts.push('文風範例');
  return parts.length ? '寫作：' + parts.join('｜') : '';
}

// ===================== 外觀（動畫、背景、主題色、字級） =====================
const APPEARANCE_DEFAULT = { motion: 'on', background: 'stars', bg_dim: 0.55, accent: '', font_size: 15 };
const APPEARANCE_CACHE = 'tavern-appearance'; // 記在瀏覽器裡，下次開啟時一載入就套用，不會先閃一下預設主題
/**
 * 這個底色上的字要用深褐還是米白：比較兩種的對比度（WCAG 的算法），挑高的那個。
 * 設定頁的六個主題色都是亮色，會挑深褐（對比度 6.6～9.9:1）；用調色盤選了很深的顏色時會挑米白
 */
function inkOn(hex) {
  return contrastRatio(hex, '#2b1606') >= contrastRatio(hex, '#fff8ea') ? '#2b1606' : '#fff8ea';
}
/** 兩個顏色（#rrggbb）的對比度（WCAG 的算法，1～21） */
function contrastRatio(a, b) {
  const lum = h => { const c = [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255).map(x => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4)); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}
/**
 * 把 hex 一點一點混入 toward（調深用深褐、調亮用白），直到放在 bg 上的對比度有 4.5:1（一般文字的最低標準）；
 * 本來就夠清楚的原樣回傳。bg 是這個主題裡最不利的底色（古卷軸：最深的紙色；星空：最亮的對話框）
 */
function readableOn(hex, bg, toward) {
  const mix = p => '#' + [1, 3, 5].map(i => Math.round(parseInt(hex.slice(i, i + 2), 16) * p + parseInt(toward.slice(i, i + 2), 16) * (1 - p)).toString(16).padStart(2, '0')).join('');
  for (let p = 1; p > 0; p -= 0.02) { const c = mix(p); if (contrastRatio(c, bg) >= 4.5) return c; }
  return toward;
}
function applyAppearance(a, bgVer, remember = true) {
  a = { ...APPEARANCE_DEFAULT, ...(a || {}) };
  const root = document.documentElement;
  root.dataset.motion = a.motion === 'off' ? 'off' : 'on';
  root.dataset.bg = a.background === 'image' && !bgVer ? 'stars' : a.background; // 選了圖片但還沒上傳：先用星空
  const custom = /^#[0-9a-f]{6}$/i.test(a.accent || '');
  // 文字用的主題色要看得清楚：古卷軸（淺色紙）上太亮就調深、星空（深色）上太暗就調亮，只調到夠清楚為止（保留最多原本的顏色）
  if (custom) root.style.setProperty('--accent', a.background === 'paper' ? readableOn(a.accent, '#dcc28b', '#2b1606') : readableOn(a.accent, '#1e2c58', '#ffffff'));
  else root.style.removeProperty('--accent');
  // 古卷軸：按鈕、切換開關這類底色用你選的原色（不調深），上面的字依底色深淺用深褐或米白（style.css 的 --accent-fill、--on-accent）
  if (custom && a.background === 'paper') {
    root.style.setProperty('--accent-fill', a.accent);
    root.style.setProperty('--on-accent', inkOn(a.accent));
  } else { root.style.removeProperty('--accent-fill'); root.style.removeProperty('--on-accent'); }
  root.style.setProperty('--font-size', (Number(a.font_size) || 15) + 'px');
  root.style.setProperty('--bg-dim', String(Math.min(0.9, Math.max(0, Number(a.bg_dim) || 0))));
  if (bgVer) root.style.setProperty('--bg-image', `url("/api/appearance/background?v=${bgVer}")`); else root.style.removeProperty('--bg-image');
  if (remember) try { localStorage.setItem(APPEARANCE_CACHE, JSON.stringify({ a, bgVer })); } catch { /* 無法記住也沒關係 */ }
}
/** 套用已儲存的外觀（離開設定頁時用，取消尚未儲存的預覽） */
const applySavedAppearance = () => state.settings && applyAppearance(state.settings.appearance, state.settings.bg_ver);
try { const c = JSON.parse(localStorage.getItem(APPEARANCE_CACHE) || 'null'); if (c) applyAppearance(c.a, c.bgVer, false); } catch { /* 沒有記錄 */ }

// 視窗標題：首頁與設定頁用這個；進入對話時換成「AI酒館－角色名稱」（AI 酒館.exe 也靠「AI酒館」開頭辨認 App 視窗）
const APP_TITLE = 'AI酒館－by 葛恩 with Claude';

// ===================== 頁面切換（網址 #/ 首頁、#/chat/角色/對話） =====================
// 程式裡換頁一律經過 go()；其他的網址變化是瀏覽器的上一頁／下一頁（滑鼠側鍵、Alt+←）
let appNav = false;
const go = hash => { if (location.hash === hash) route(); else { appNav = true; location.hash = hash; } };
async function route() {
  detachStream(); // 只斷開畫面上的串流，AI 會在背景繼續生成
  if (location.hash !== '#/settings') applySavedAppearance(); // 外觀預覽沒有儲存就離開：還原
  const m = location.hash.match(/^#\/chat\/([\w-]+)(?:\/([\w-]+))?/);
  try {
    if (m) await enterChat(m[1], m[2]);
    else if (location.hash === '#/settings') { showView('settings'); document.title = APP_TITLE; await openSettings(); }
    else await showHome();
  } catch (e) { fail(e); if (m) go('#/'); }
}
// 離開設定頁（下方分頁列、滑鼠側鍵、Alt+←、程式裡的 go()）：有還沒儲存的修改時先確認；
// 選「留在設定頁」就把網址換回設定頁（畫面與修改都不動）；之後再按上一頁會再問一次
let curHash = location.hash; // 目前畫面上的頁面
// 把網址換回原本的頁面：用 replaceState，不會觸發 hashchange、不會多一筆瀏覽紀錄，也不會蓋掉「下一頁」的紀錄
const restoreHash = hash => { if (location.hash !== hash) history.replaceState(history.state, '', hash || location.pathname + location.search); };
const overlayOpen = () => !$('#modal').hidden || !!document.querySelector('.crop-overlay');
/**
 * 開著視窗時按上一頁／下一頁：放大的圖片就關掉它；確認框之類的小視窗擋下；一般視窗回到上一層或關閉。
 * 處理完還有視窗開著（回到上一層、選了繼續編輯）：補回一筆紀錄，下次上一頁照樣有效
 */
async function overlayBack() {
  const view = document.querySelector('.img-view');
  if (view) view._close();
  else if (!document.querySelector('.crop-overlay')) await modalGoBack();
  if (!$('#modal').hidden || document.querySelector('.crop-overlay:not(.img-view)')) pushGuard();
}
// 上一頁／下一頁到網址相同的紀錄（開視窗時加的那一筆）：瀏覽器不會發 hashchange，這裡處理
// （網址有變的交給下面的 hashchange；程式換頁一定會換網址，不會走到這裡）
window.addEventListener('popstate', () => {
  if (location.hash !== curHash) return;
  if (overlayOpen()) return overlayBack();
  // 視窗已經用按鈕關掉、留下用不到的那一筆：直接跳過，不要讓這次上一頁／下一頁白按
  if (history.state?.[MODAL_GUARD]) history.forward(); else history.back();
});
window.addEventListener('hashchange', async () => {
  const byApp = appNav; appNav = false;
  const target = location.hash; // 要前往的頁面：先記下來（確認框開著時網址可能又被上一頁改掉）
  // 開著視窗（編輯器、對話設定…）時按上一頁／下一頁：背後的頁面不換，改成回到上一層視窗或關閉視窗（有修改時先問）；
  // 開著確認框、裁切圖片之類的小視窗時直接擋下
  if (!byApp && overlayOpen()) {
    restoreHash(curHash);
    overlayBack();
    return;
  }
  if (target !== '#/settings' && !$('#settingsView').hidden && state.settingsDirty?.()) {
    if (!await askConfirm('離開設定頁，放棄還沒儲存的修改？\n要保留修改，請先按下方的「儲存設定」。', { okText: '放棄修改', cancelText: '留在設定頁', danger: true })) {
      restoreHash('#/settings');
      return;
    }
    restoreHash(target); // 選了放棄：前往原本要去的頁面（確認框開著時又按了上一頁也一樣）
  }
  curHash = target;
  route();
});
function showView(name) {
  for (const v of ['home', 'chat', 'settings']) $(`#${v}View`).hidden = name !== v;
  for (const b of document.querySelectorAll('#tabbar button')) b.classList.toggle('active', b.dataset.tab === name);
  // 頁面本身直接切換；只有選取標示滑過去（第一次顯示時直接放好）
  placeNavInd(navIndAt !== undefined && navIndAt !== name);
  navIndAt = name;
}
// 下方首頁／對話／設定的選取標示：一條線在按鈕之間滑動
const navInd = h('span', { class: 'nav-ind', 'aria-hidden': 'true' });
$('#tabbar').append(navInd);
let navIndAt;
function placeNavInd(animate) {
  const b = $('#tabbar button.active');
  navInd.hidden = !b;
  if (!b || !b.offsetWidth) return;
  navInd.classList.toggle('no-anim', !animate || !motionOn());
  navInd.style.width = b.offsetWidth + 'px';
  navInd.style.transform = `translateX(${b.offsetLeft}px)`;
}
new ResizeObserver(() => placeNavInd(false)).observe($('#tabbar'));

// 底部快速切換欄
const LAST_CHAT_KEY = 'tavern.lastChat';
const lsGet = k => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch { } };
$('#tabbar').addEventListener('click', async e => {
  const tab = e.target.closest('button')?.dataset.tab;
  if (!tab) return;
  if ((tab === 'home' && location.hash.replace(/^#\/?$/, '') === '' && !$('#homeView').hidden)
    || (tab === 'settings' && location.hash === '#/settings' && !$('#settingsView').hidden)) return; // 點目前的頁面：不重新載入（避免畫面閃一下）
  // 離開設定頁時的未儲存確認在 hashchange 裡統一處理
  if (tab === 'home') go('#/');
  else if (tab === 'settings') go('#/settings');
  else if (tab === 'chat') {
    if (!$('#chatView').hidden) return;
    // 回到上次開啟的對話；沒有的話打開最近更新的對話
    const last = lsGet(LAST_CHAT_KEY);
    const all = await api('GET', '/api/chats').catch(() => []);
    const target = (last && all.find(c => `${c.char.id}/${c.id}` === last)) || all[0];
    if (target) go(`#/chat/${target.char.id}/${target.id}`);
    else { toast('還沒有任何對話，先從首頁選一個角色吧'); go('#/'); }
  }
});

