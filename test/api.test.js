// API 端對端測試：由 test/run.js 啟動假的 AI 服務與伺服器後執行（npm test）
const fs = require('fs');
const path = require('path');
const B = process.env.TEST_BASE; // 測試用的酒館伺服器
const MOCK = process.env.MOCK_URL; // 假的 OpenAI 相容 API
const LOGDIR = process.env.MOCK_LOG_DIR; // 假 API 記錄收到的請求
const CARD = path.join(__dirname, 'fixtures', 'sample-card.json');
const PROJ = path.join(__dirname, '..');
const TD = process.env.TAVERN_DATA_DIR;
// 刪除測試用的檔案、資料夾：和程式一樣用 removePath，不用 fs.rmSync（Node.js 23、25 在 Windows 上遇到中文路徑會無聲當掉）
const rmTree = p => require('../lib/util').removePath(p, { retries: 3, delay: 100 });
let pass = 0, failN = 0;
const ok = (cond, name, extra) => { if (cond) { pass++; console.log('PASS', name); } else { failN++; console.log('FAIL', name, extra ?? ''); } };

async function j(method, url, body, headers) {
  const r = await fetch(B + url, { method, headers: { ...(body && !(body instanceof Buffer) ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body instanceof Buffer ? body : body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  try { return { status: r.status, data: JSON.parse(t) }; } catch { return { status: r.status, data: t }; }
}
async function gen(body, abortAfter) {
  const ac = new AbortController();
  const r = await fetch(B + '/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ac.signal });
  const events = []; let buf = '', stopped = false;
  try {
    for await (const c of r.body) {
      buf += Buffer.from(c).toString('utf8');
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        if (line.startsWith('data: ')) events.push(JSON.parse(line.slice(6)));
        // 停止：呼叫伺服器的停止 API（斷線不再中斷生成）
        if (abortAfter && !stopped && events.filter(e => e.type === 'text').length >= abortAfter) {
          stopped = true;
          await fetch(B + '/api/generate/stop', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ char_id: body.char_id, chat_id: body.chat_id }) });
        }
      }
    }
  } catch (e) { if (e.name !== 'AbortError') throw e; }
  return events;
}
const lastReq = () => JSON.parse(fs.readFileSync(path.join(LOGDIR, 'last-request.json'), 'utf8'));

/** 用 http 模組送請求（fetch 不能自訂 Host 標頭） */
function rawReq(method, url, headers = {}, body) {
  const u = new URL(B + url);
  return new Promise((resolve, reject) => {
    const rq = require('http').request({ hostname: u.hostname, port: u.port, path: u.pathname, method, headers }, res => {
      let t = ''; res.on('data', c => (t += c)); res.on('end', () => resolve({ status: res.statusCode, text: t }));
    });
    rq.on('error', reject);
    rq.end(body);
  });
}

(async () => {
  // ===== 請求來源檢查（S1） =====
  const hostHdr = new URL(B).host;
  let sq = await rawReq('GET', '/api/settings', { Host: 'evil.example:' + new URL(B).port });
  ok(sq.status === 403, 'DNS rebinding：Host 不是本機時拒絕', sq.status);
  sq = await rawReq('POST', '/api/characters', { Host: hostHdr, Origin: 'https://evil.example', 'Content-Type': 'text/plain' }, '{"data":{"name":"x"}}');
  ok(sq.status === 403, '其他網站送來的請求被拒絕', sq.status);
  sq = await rawReq('POST', '/api/characters', { Host: hostHdr, Origin: 'null' }, '{}');
  ok(sq.status === 403, 'Origin: null 也被拒絕', sq.status);
  sq = await rawReq('GET', '/api/settings', { Host: hostHdr, 'Sec-Fetch-Site': 'cross-site' });
  ok(sq.status === 403, 'Sec-Fetch-Site: cross-site 被拒絕', sq.status);
  sq = await rawReq('GET', '/api/settings', { Host: hostHdr, Origin: 'http://' + hostHdr });
  ok(sq.status === 200, '酒館自己的頁面照常使用', sq.status);
  sq = await rawReq('GET', '/', { Host: 'localhost:' + new URL(B).port });
  ok(sq.status === 200, '用 localhost 開啟也可以', sq.status);

  // 第一次啟動的引導：全新安裝時還沒看過
  let r = await j('GET', '/api/settings');
  ok(r.data.settings.first_run_done === false, '全新安裝：第一次啟動的引導還沒看過');
  r = await j('PUT', '/api/settings', { first_run_done: true });
  ok(r.data.settings.first_run_done === true, '按「知道了」後記下來，之後不再出現');

  // 啟動時沒有使用者設定檔：自動建立並套用預設的 User
  r = await j('GET', '/api/personas');
  ok(r.data.personas.length === 1 && r.data.personas[0].id === r.data.active && r.data.personas[0].name === 'User' && r.data.personas[0].user_name === 'User'
    && (await j('GET', '/api/settings')).data.settings.user_name === 'User', '啟動時自動建立並套用預設的 User 使用者設定檔', JSON.stringify(r.data));

  // 設定
  r = await j('PUT', '/api/settings', { provider: 'openai', openai: { base_url: MOCK + '/v1', model: 'mock-a' }, user_name: '旅人', memory_auto: false });
  ok(r.status === 200 && r.data.settings.openai.model === 'mock-a', '儲存設定');
  r = await j('GET', '/api/settings');
  ok(!JSON.stringify(r.data).includes('api_key'), '設定 API 不回傳金鑰');
  r = await j('GET', '/api/models');
  ok(r.data.models && r.data.models[0] === 'mock-a', '取得模型清單', JSON.stringify(r.data));
  // 用畫面上還沒儲存的位址與金鑰取清單：不寫入任何設定（以前會先儲存，新增設定檔時把預設值寫進使用中的設定檔）
  {
    const before = JSON.stringify((await j('GET', '/api/settings')).data.settings);
    r = await j('POST', '/api/models', { provider: 'openai', base_url: MOCK + '/v1', api_key: 'sk-not-saved' });
    const after = JSON.stringify((await j('GET', '/api/settings')).data.settings);
    ok(r.status === 200 && r.data.models[0] === 'mock-a' && before === after, '取得模型清單（畫面上的位址與金鑰）：不會改動任何設定', `${r.status}`);
    r = await j('POST', '/api/models', { provider: 'openai', base_url: 'http://127.0.0.1:1/v1' });
    ok(r.status >= 400 && JSON.stringify((await j('GET', '/api/settings')).data.settings) === before, '取清單失敗時也不會改動設定');
  }

  // 匯入 JSON 角色卡
  r = await j('POST', '/api/characters/import', fs.readFileSync(CARD), { 'X-Filename': 'adina.json' });
  ok(r.status === 200 && r.data.name === '艾迪娜', '匯入 JSON 角色卡', JSON.stringify(r.data));
  const id = r.data.id;
  const ch = (await j('GET', `/api/characters/${id}`)).data;
  ok(ch.data.first_mes.startsWith('在艾迪娜經營的小咖啡館裡'), '從 chat_history 取得開場白');
  ok(ch.data.system_prompt.includes('[保持角色]') && ch.data.tags.includes('占星'), '保留系統提示與標籤');
  ok(ch.data.character_book === null, '空的內嵌世界書轉為 null');

  // 新對話
  r = await j('POST', `/api/characters/${id}/chats`, {});
  const chatId = r.data.id;
  ok(r.data.messages.length === 1 && r.data.messages[0].role === 'assistant', '新對話含開場白');

  // 世界書
  r = await j('POST', '/api/worlds', { name: '測試世界', entries: [] });
  const wid = r.data.id;
  r = await j('PUT', `/api/worlds/${wid}`, { name: '測試世界', scan_depth: 4, token_budget: 2048, entries: [
    { comment: '石榴', keys: ['石榴'], content: 'WI_POMEGRANATE {{char}}', enabled: true, position: 'at_depth', depth: 0, insertion_order: 100 },
    { comment: '常駐', keys: [], content: 'WI_CONST', enabled: true, constant: true, position: 'before_char', insertion_order: 10 },
    { comment: '不會觸發', keys: ['/汽車$/'], content: 'WI_NEVER', enabled: true, position: 'after_char' },
    { comment: '選擇性', keys: ['汽水'], secondary_keys: ['不存在的字'], selective: true, content: 'WI_SELECTIVE', enabled: true, position: 'after_char' },
  ] });
  ok(r.status === 200 && r.data.entries.length === 4, '儲存世界書');
  r = await j('PUT', `/api/characters/${id}`, { world_id: wid });
  ok(r.data.world_ids?.length === 1 && r.data.world_ids[0] === wid && !('world_id' in r.data), '角色連結世界書（舊的 world_id 寫法也接受，存成 world_ids 清單）');

  // 生成
  let ev = await gen({ char_id: id, chat_id: chatId, mode: 'normal', user_message: '我想喝石榴汽水' });
  const text = ev.filter(e => e.type === 'text').map(e => e.text).join('');
  const done = ev.find(e => e.type === 'done');
  ok(text === '啊啦……晚上好呀～「要喝點石榴汽水嗎？」 呵呵～', '串流文字完整', text);
  ok(done && done.chat.messages_len === 3, '生成後存檔（3 則）', JSON.stringify(ev.find(e => e.type === 'error')));
  // 生成結束只送回這次動到的訊息（之前的訊息不重送），畫面拼回整段；msg_ver 和完整讀取的一樣
  {
    const full = (await j('GET', `/api/characters/${id}/chats/${chatId}`)).data;
    ok(!('messages' in done.chat) && done.chat.messages_from === 0 && done.chat.messages_tail.length === 3 && done.chat.msg_ver === full.msg_ver,
      '生成結束：只送回最後一則之後的訊息，版本號和完整讀取相同', JSON.stringify({ f: done.chat.messages_from, t: done.chat.messages_tail?.length, v: done.chat.msg_ver === full.msg_ver }));
  }
  const req = lastReq();
  const all = req.messages.map(m => m.content).join('\n');
  ok(req.stream === true && req.model === 'mock-a' && req.temperature === 0.7, '請求參數（新安裝的預設 Temperature 0.7）');
  ok(!('repetition_penalty' in req), '重複懲罰預設 1：不送出');
  ok(all.includes('WI_POMEGRANATE 艾迪娜') && all.includes('WI_CONST'), '世界書：關鍵字與常駐觸發');
  ok(!all.includes('WI_NEVER') && !all.includes('WI_SELECTIVE'), '世界書：不該觸發的沒有觸發');
  ok(req.messages[0].role === 'system' && req.messages[0].content.includes('[保持角色]') && req.messages[0].content.includes('艾迪娜·薩維奇'), '系統提示含角色卡內容');
  ok(!all.includes('{{user}}') && !all.includes('{{char}}'), '巨集已替換');
  ok(req.messages.filter(m => m.role === 'system').length === 1, '只有開頭一則 system（本機模型相容）');
  const lastM = req.messages.at(-1);
  ok(lastM.role === 'user' && lastM.content.startsWith('我想喝石榴汽水') && lastM.content.indexOf('WI_POMEGRANATE') > 0, '深度 0 注入併在最後的使用者訊息後', lastM.content);
  ok(req.messages.every((m, i) => i < 2 || m.role !== req.messages[i - 1].role), 'user/assistant 交替');

  // 重新生成（順便測重複懲罰）
  await j('PUT', '/api/settings', { repetition_penalty: 1.05 });
  ev = await gen({ char_id: id, chat_id: chatId, mode: 'regenerate' });
  ok(lastReq().repetition_penalty === 1.05, '重複懲罰：設定後送出', JSON.stringify(lastReq().repetition_penalty));
  await j('PUT', '/api/settings', { repetition_penalty: 1 });
  let c = (await j('GET', `/api/characters/${id}/chats/${chatId}`)).data;
  ok(c.messages.length === 3 && c.messages[2].swipes.length === 2 && c.messages[2].swipe_id === 1, '重新生成新增版本');
  ok(!lastReq().messages.some(m => m.role === 'assistant' && m.content === ''), '重新生成不送空白訊息');

  // 繼續
  ev = await gen({ char_id: id, chat_id: chatId, mode: 'continue' });
  c = (await j('GET', `/api/characters/${id}/chats/${chatId}`)).data;
  ok(c.messages.length === 3 && c.messages[2].content.length > 40, '繼續生成接在後面');

  // 中斷
  ev = await gen({ char_id: id, chat_id: chatId, mode: 'normal', user_message: '再一杯' }, 2);
  await new Promise(r => setTimeout(r, 500));
  c = (await j('GET', `/api/characters/${id}/chats/${chatId}`)).data;
  ok(c.messages.length === 5 && c.messages[4].content.startsWith('啊啦……晚上好呀～') && c.messages[4].content.length < 25, '停止時保存部分內容', JSON.stringify(c.messages.at(-1)));

  // 後置指令（中途的 system）不會讓本機模型報錯
  await j('PUT', `/api/characters/${id}`, { data: { ...ch.data, post_history_instructions: '用第三人稱描寫' } });
  ev = await gen({ char_id: id, chat_id: chatId, mode: 'normal', user_message: '後置指令測試' });
  ok(!ev.some(e => e.type === 'error') && lastReq().messages.at(-1).content.includes('[系統備註：用第三人稱描寫]'), '後置指令：本機模型不報錯', JSON.stringify(ev.find(e => e.type === 'error')));

  // 背景生成：離開頁面（斷線）不中斷，可重新接上
  await j('PUT', '/api/settings', { openai: { model: 'slow' } });
  const ac2 = new AbortController();
  const r2 = await fetch(B + '/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ char_id: id, chat_id: chatId, mode: 'normal', user_message: '背景測試' }), signal: ac2.signal });
  const rd = r2.body.getReader(); await rd.read(); ac2.abort(); // 收到第一段就離開
  await new Promise(r => setTimeout(r, 1000));
  let list = (await j('GET', '/api/chats')).data;
  ok(list.find(x => x.id === chatId).generating === true, '離開後仍在生成（清單標示生成中）');
  r = await j('POST', '/api/generate', { char_id: id, chat_id: chatId, mode: 'normal', user_message: 'x' });
  ok(r.status === 409, '同一段對話不能同時生成兩次');
  const r3 = await fetch(`${B}/api/generate/${id}/${chatId}`);
  let buf3 = ''; for await (const chunk of r3.body) buf3 += Buffer.from(chunk).toString('utf8');
  const ev3 = buf3.split('\n\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6)));
  ok(ev3[0].type === 'start' && ev3[0].text.length > 0 && ev3.at(-1).type === 'done', '重新接上：補上已產生內容並收到完成', buf3.slice(0, 200));
  c = (await j('GET', `/api/characters/${id}/chats/${chatId}`)).data;
  ok(c.messages.at(-1).content === '啊啦……晚上好呀～「要喝點石榴汽水嗎？」 呵呵～' && c.messages.at(-2).content === '背景測試', '背景生成完整存檔');
  list = (await j('GET', '/api/chats')).data;
  ok(list.find(x => x.id === chatId).generating === false, '完成後清單不再標示生成中');
  // 生成中改對話設定：完成存檔時不會被蓋掉；生成中改訊息：拒絕
  const r4 = await fetch(B + '/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ char_id: id, chat_id: chatId, mode: 'normal', user_message: '生成中改設定' }) });
  const rd4 = r4.body.getReader(); await rd4.read();
  r = await j('PUT', `/api/characters/${id}/chats/${chatId}`, { history_cap: 12345, user_name: 'MID_GEN_NAME' });
  ok(r.status === 200, '生成中可以改對話設定', r.status);
  const curMsgs = (await j('GET', `/api/characters/${id}/chats/${chatId}`)).data.messages;
  r = await j('PUT', `/api/characters/${id}/chats/${chatId}`, { messages: curMsgs });
  ok(r.status === 409, '生成中不能改訊息（避免被生成結果蓋掉）', r.status);
  while (!(await rd4.read()).done) { /* 等生成完成 */ }
  await new Promise(r => setTimeout(r, 300));
  c = (await j('GET', `/api/characters/${id}/chats/${chatId}`)).data;
  ok(c.history_cap === 12345 && c.user_name === 'MID_GEN_NAME' && c.messages.at(-2).content === '生成中改設定', '生成中改的對話設定在完成後保留', JSON.stringify({ h: c.history_cap, u: c.user_name }));
  await j('PUT', `/api/characters/${id}/chats/${chatId}`, { history_cap: null, user_name: '' });
  await j('PUT', '/api/settings', { openai: { model: 'mock-a' } });

  // ===== 記憶 =====
  r = await j('PUT', `/api/characters/${id}/chats/${chatId}`, { memory: 'MEM_MANUAL 手寫的記憶' });
  ok(r.data.memory === 'MEM_MANUAL 手寫的記憶' && r.data.memory_updated > 0, '手動編輯記憶');
  r = await j('POST', '/api/prompt-preview', { char_id: id, chat_id: chatId });
  ok(r.data.messages[0].content.includes('[長期記憶') && r.data.messages[0].content.includes('MEM_MANUAL') && r.data.info.memory_tokens > 0, '記憶放進提示詞');
  ev = await gen({ char_id: id, chat_id: chatId, mode: 'normal', user_message: '記憶測試' });
  ok(lastReq().messages[0].content.includes('MEM_MANUAL'), '生成時送出記憶');
  {
    const lm = lastReq().messages;
    ok(lm.at(-1).content.includes('【語言】正文與思考過程都使用台灣用語的繁體中文') && lm.at(-1).content.trim().endsWith('保留原文。]') && !lm[0].content.includes('【語言】'),
      '語言提醒放在送出內容的最後面（不在系統提示開頭）', lm.at(-1).content.slice(-120));
    ok((await j('PUT', '/api/settings', { reply_language: 'xx' })).status === 400, '對話語言：未知的選項被拒絕');
    await j('PUT', '/api/settings', { reply_language: 'en' });
    const pv = (await j('POST', '/api/prompt-preview', { char_id: id, chat_id: chatId })).data.messages;
    ok(pv.at(-1).content.includes('[Language] Write both your reply and your thinking in English') && !JSON.stringify(pv).includes('【語言】'), '對話語言改成 English：提醒換成英文版', pv.at(-1).content.slice(-80));
    await j('PUT', '/api/settings', { reply_language: 'zh-TW' });
  }
  c = (await j('GET', `/api/characters/${id}/chats/${chatId}`)).data;
  ok(c.memory === 'MEM_MANUAL 手寫的記憶', '生成後記憶沒被覆蓋');
  r = await j('POST', `/api/characters/${id}/chats/${chatId}/memory`, {});
  let mreq = lastReq();
  ok(r.status === 200 && r.data.memory.includes('石榴汽水') && r.data.memory_upto === c.messages.length, 'AI 整理記憶', JSON.stringify(r.data).slice(0, 200));
  ok(mreq.messages[0].content.includes('記錄員') && mreq.messages[1].content.includes('MEM_MANUAL') && mreq.messages[1].content.includes('旅人：記憶測試'), '整理時帶入舊記憶與新訊息');
  ok(mreq.messages[1].content.trim().endsWith('只有人名、地名等專有名詞可以保留原文。'), '整理記憶：語言提醒放在最後');
  r = await j('POST', `/api/characters/${id}/chats/${chatId}/memory`, {});
  ok(r.data.memory_upto === c.messages.length, '沒有新訊息時不重複整理');
  r = await j('POST', `/api/characters/${id}/chats/${chatId}/memory`, { full: true });
  ok(!lastReq().messages[1].content.includes('MEM_MANUAL'), '全部重新整理不帶舊記憶');
  // 自動壓縮：聊天紀錄沒超過門檻時不會整理（詳細測試見「上下文壓縮」）
  await j('PUT', '/api/settings', { memory_auto: true });
  ev = await gen({ char_id: id, chat_id: chatId, mode: 'normal', user_message: '自動1' });
  ok(ev.find(e => e.type === 'done').memory_updating === false && !ev.some(e => e.type === 'compress'), '聊天紀錄還很短時不壓縮');
  await j('PUT', '/api/settings', { memory_auto: false, memory_enabled: false });
  r = await j('POST', '/api/prompt-preview', { char_id: id, chat_id: chatId });
  ok(!r.data.messages[0].content.includes('[長期記憶'), '關閉記憶後不放進提示詞');
  await j('PUT', '/api/settings', { memory_enabled: true });

  // ===== 記憶庫 =====
  {
    const mem = require(path.join(PROJ, 'lib/memory.js'));
    const { buildPrompt, estimateTokens } = require(path.join(PROJ, 'lib/prompt.js'));
    // --- 解析記錄員的輸出 ---
    let pr = mem.parseRecorderOutput('<memory>\n核心\n</memory>\n<archive>\n## 「初遇」\n關鍵字：雨夜、黑貓酒館, 艾迪娜，劍；/x+/\n內容一\n第二行\n### 第二則\n- 關鍵字: 懷錶\n內容二\n</archive>', { names: ['艾迪娜', '旅人'] });
    ok(pr.memory === '核心' && pr.entries.length === 2 && pr.entries[0].title === '初遇' && pr.entries[0].content === '內容一\n第二行'
      && JSON.stringify(pr.entries[0].keys) === '["雨夜","黑貓酒館"]' && JSON.stringify(pr.entries[1].keys) === '["懷錶"]',
    '記憶庫解析：核心記憶與條目分開；關鍵字去掉角色名、1 個字的與正規表示式，各種分隔符號都認得', JSON.stringify(pr));
    pr = mem.parseRecorderOutput('只寫了記憶，沒照格式');
    ok(pr.memory === '只寫了記憶，沒照格式' && !pr.entries.length, '記憶庫解析：沒有 <memory> 時整段當記憶（和以前一樣）、不產生條目');
    pr = mem.parseRecorderOutput('前言<archive>\n## 甲\n關鍵字：AA\n內容\n</archive>\n記憶本體');
    ok(pr.memory === '前言\n記憶本體' && pr.entries.length === 1, '記憶庫解析：沒有 <memory>、有 <archive>：拿掉條目那段，其餘當記憶', JSON.stringify(pr));
    const trunc = '<memory>核心</memory><archive>\n## 甲\n關鍵字：AA\n完整的\n## 乙\n關鍵字：BB\n寫到一半';
    ok(mem.parseRecorderOutput(trunc, { truncated: true }).entries.map(e => e.title).join() === '甲' && mem.parseRecorderOutput(trunc).entries.length === 2,
      '記憶庫解析：回應被截斷時，沒寫完的最後一則略過（沒被截斷時照收）');
    ok(mem.parseRecorderOutput(trunc, { truncated: true }).complete === true && mem.parseRecorderOutput('<memory>\n寫到一半', { truncated: true }).complete === false
      && mem.parseRecorderOutput('沒照格式寫到一半', { truncated: true }).complete === false && mem.parseRecorderOutput('<memory>\n寫到一半').complete === true
      && mem.parseRecorderOutput('記憶本體\n<archive>\n## 甲\n關鍵字：AA\n寫到一', { truncated: true }).complete === true
      && mem.parseRecorderOutput('<memory>核心</memory><archive>\n## 甲\n關鍵字：AA\n完整的\n## 乙\n關鍵字：BB', { truncated: true }).entries.map(e => e.title).join() === '甲',
    '記憶庫解析：被截斷時，記憶有寫完（</memory> 或截斷在 <archive> 裡）才算完整；沒被截斷一律完整');
    ok(mem.parseRecorderOutput('<memory>核心</memory><archive>\n## 只有標題\n## \n關鍵字：AA\n沒標題\n</archive>').entries.length === 0, '記憶庫解析：沒有內容、沒有標題的條目略過');
    ok(mem.archiveNote(['艾迪娜', '旅人', '']).includes('不要用「艾迪娜」「旅人」這些名字'), '記憶庫格式說明：列出不要當關鍵字的名字');
    const note = mem.archiveNote([]);
    ok(note.includes('一次通常 1～4 則') && note.includes('道別') && note.includes('角色的職業、常待的地點'),
      '記憶庫格式說明：一整段場景寫一則、日常寒暄不寫、不用故事裡一直出現的詞當關鍵字');
    ok(JSON.stringify(mem.cleanAutoKeys('咖啡館、占卜、霜港、銀鷗號、Crystal', [], '她在十字路口開了一間咖啡館，擅長占卜，桌上有 crystal ball')) === '["霜港","銀鷗號"]',
      '記憶庫關鍵字：出現在角色卡設定裡的詞（故事背景，每則訊息都會提到）不用，大小寫不分');
    ok(JSON.stringify(mem.cleanAutoKeys('王都、黑森林、艾迪娜、王都', ['艾迪娜'], '王國有王都與黑森林')) === '["王都","黑森林"]',
      '記憶庫關鍵字：設定文字把關鍵字全部濾光時保留原本的（名字、重複的照樣去掉），不會變成永遠回想不到');
    pr = mem.parseRecorderOutput('<memory>核心</memory><archive>\n## 甲\n關鍵字：咖啡館、霜港\n內容\n</archive>', { common: '咖啡館的老闆' });
    ok(JSON.stringify(pr.entries[0]?.keys) === '["霜港"]', '記憶庫解析：關鍵字也套用角色卡設定的過濾', JSON.stringify(pr));
    // --- 手動編輯的檢查 ---
    const old = [{ id: 'a1', title: '甲', keys: ['AA'], content: '內容', from: 0, to: 4, time: 1, enabled: true, manual: false }];
    let ca = mem.cleanArchive([{ id: 'a1', title: '甲', keys: 'AA', content: '內容', from: 99, to: 99, enabled: false }, { title: '新的', keys: ['BB', 'bb', 'CC'], content: '手寫' }], old);
    ok(ca[0].from === 0 && ca[0].to === 4 && ca[0].manual === false && ca[0].enabled === false && ca[1].from === null && ca[1].manual === true && ca[1].id && JSON.stringify(ca[1].keys) === '["BB","CC"]',
      '記憶庫檢查：原本的條目沿用來源範圍（畫面不能改）、只改開關不算修改；新條目沒有來源、標成手動', JSON.stringify(ca));
    ca = mem.cleanArchive([{ id: 'a1', title: '甲改', keys: ['AA'], content: '內容' }], old);
    ok(ca[0].manual === true && ca[0].from === 0, '記憶庫檢查：改了標題、關鍵字或內容就標成手動（全部重新整理時保留）');
    const thrown = f => { try { f(); return null; } catch (e) { return e.status; } };
    ok(thrown(() => mem.cleanArchive([{ title: '', content: 'x' }])) === 400 && thrown(() => mem.cleanArchive([{ title: 'x', content: ' ' }])) === 400
      && thrown(() => mem.cleanArchive('x')) === 400 && thrown(() => mem.cleanArchive([{ title: 'x', content: 'y', keys: Array.from({ length: 21 }, (_, i) => 'k' + i) }])) === 400,
    '記憶庫檢查：沒有標題、沒有內容、格式不對、關鍵字太多時拒絕');
    // --- 回想：挑選、排序、預算、位置 ---
    const card = { name: '測試角色', description: '設定' };
    const hist = [{ role: 'user', content: '說到甲和乙', idx: 5 }];
    const st = { memory_enabled: true, archive_enabled: true, archive_tokens: 1500, archive_scan: 4, context_tokens: 8000, max_tokens: 100, main_prompt: 'SYS' };
    const arc = [
      { id: 'A', title: 'A條', keys: ['甲'], content: '內容A', from: 0, to: 2 },
      { id: 'B', title: 'B條', keys: ['甲', '乙'], content: '內容B', from: 2, to: 4 },
      { id: 'C', title: 'C條', keys: ['甲'], content: '內容C', from: 0, to: 2, enabled: false },
      { id: 'D', title: 'D條', keys: ['甲'], content: '內容D', from: 4, to: 8 }, // 來源還在聊天紀錄裡（第 5 則開始送）
      { id: 'E', title: 'E條', keys: ['丙'], content: '內容E', from: null, to: null },
    ];
    let bp = buildPrompt({ card, history: hist, settings: st, books: [], memory: '核心', archive: arc });
    ok(bp.info.recalled.map(e => e.id).join() === 'A,B' && bp.messages.at(-1).content.includes('【A條】內容A\n【B條】內容B') && !bp.messages[0].content.includes('【A條】'),
      '記憶庫回想：關鍵字命中才送；停用的、來源還在聊天紀錄裡的不送；放在聊天紀錄之後、依時間順序', JSON.stringify(bp.info.recalled));
    const room = estimateTokens('【B條】內容B') + estimateTokens(bp.messages.at(-1).content.split('\n')[0]);
    bp = buildPrompt({ card, history: hist, settings: { ...st, archive_tokens: room }, books: [], memory: '核心', archive: arc });
    ok(bp.info.recalled.map(e => e.id).join() === 'B', '記憶庫回想：放不下時，命中關鍵字多的優先', JSON.stringify(bp.info.recalled));
    const none = buildPrompt({ card, history: [{ role: 'user', content: '無關', idx: 5 }], settings: st, books: [], memory: '核心', archive: arc });
    const hit = buildPrompt({ card, history: hist, settings: st, books: [], memory: '核心', archive: arc });
    ok(!none.info.recalled.length && none.info.archive_reserve > 0 && none.info.history_budget === hit.info.history_budget,
      '記憶庫回想：沒命中時不加；聊天紀錄的空間固定預留，觸發幾則都一樣', `${none.info.history_budget} / ${hit.info.history_budget}`);
    const empty = buildPrompt({ card, history: hist, settings: st, books: [], memory: '核心', archive: [] });
    const noArc = buildPrompt({ card, history: hist, settings: st, books: [], memory: '核心' });
    const off = buildPrompt({ card, history: hist, settings: { ...st, archive_enabled: false }, books: [], memory: '核心', archive: arc });
    ok(JSON.stringify(empty.messages) === JSON.stringify(noArc.messages) && JSON.stringify(off.messages) === JSON.stringify(noArc.messages)
      && empty.info.history_budget === noArc.info.history_budget && off.info.archive_reserve === 0,
    '記憶庫是空的、或關閉記憶庫時：提示詞和沒有記憶庫時一字不差、不預留空間');

    // --- 整理記憶時產生條目（端對端） ---
    await j('PUT', '/api/settings', { openai: { model: 'archivist' } });
    const ac = (await j('POST', `/api/characters/${id}/chats`, {})).data;
    const aurl = `/api/characters/${id}/chats/${ac.id}`;
    for (const t of ['我推開黑貓酒館的門', '外面下著大雨', '老闆在擦杯子']) await j('POST', `${aurl}/messages`, { content: t });
    let an = (await j('GET', aurl)).data.messages.length;
    r = await j('POST', `${aurl}/memory`, {});
    const areq = lastReq().messages[1].content;
    ok(r.status === 200 && r.data.memory === 'ARC_MEM 旅人在黑貓酒館遇見了艾迪娜。' && r.data.memory_archive?.length === 2,
      '整理記憶：核心記憶與記憶庫條目分開存（沒有標題的略過）', JSON.stringify(r.data.memory_archive));
    const [e1, e2] = r.data.memory_archive || [];
    ok(e1 && e1.title === '雨夜初遇' && JSON.stringify(e1.keys) === '["雨夜","黑貓酒館"]' && e1.from === 0 && e1.to === an && e1.manual === false && e1.enabled === true && e2?.title === '懷錶的主人',
      '整理記憶：條目記下來源範圍；關鍵字去掉角色名、你的名字與 1 個字的', JSON.stringify(e1));
    ok(areq.includes('[記憶庫]') && areq.includes('也不要用「艾迪娜」「旅人」這些名字') && areq.trim().endsWith('只有人名、地名等專有名詞可以保留原文。'),
      '整理記憶：格式說明由程式附加在最後（語言提醒之前）');
    {
      // 角色卡的設定裡寫了「雨夜」：記錄員寫的這個關鍵字不用（卡片改回原狀，不影響後面的測試）
      const card0 = (await j('GET', `/api/characters/${id}`)).data.data;
      await j('PUT', `/api/characters/${id}`, { data: { ...card0, scenario: `${card0.scenario || ''}故事總是發生在雨夜` } });
      const bc = (await j('POST', `/api/characters/${id}/chats`, {})).data;
      const burl = `/api/characters/${id}/chats/${bc.id}`;
      await j('POST', `${burl}/messages`, { content: '我推開黑貓酒館的門' });
      const br = await j('POST', `${burl}/memory`, {});
      await j('PUT', `/api/characters/${id}`, { data: card0 });
      await j('DELETE', burl);
      ok(JSON.stringify(br.data.memory_archive?.[0]?.keys) === '["黑貓酒館"]', '整理記憶：出現在角色卡設定裡的關鍵字不用', JSON.stringify(br.data.memory_archive?.[0]));
    }
    // 回想：來源還在聊天紀錄裡時不送；壓縮之後（切點移到條目後面）才回想
    await j('POST', `${aurl}/messages`, { content: '那只銀色懷錶還在嗎？' });
    r = await j('POST', '/api/prompt-preview', { char_id: id, chat_id: ac.id });
    ok(!r.data.info.recalled.length && r.data.info.archive_reserve > 0, '記憶庫回想：條目的來源還在聊天紀錄裡時不重複送', JSON.stringify(r.data.info.recalled));
    await j('PUT', aurl, { memory_cut: an });
    r = await j('POST', '/api/prompt-preview', { char_id: id, chat_id: ac.id });
    {
      const pm = r.data.messages;
      const ri = pm.findIndex(m => m.content.includes('[相關的過去片段'));
      ok(r.data.info.recalled.map(e => e.title).join() === '懷錶的主人' && ri > pm.findLastIndex(m => m.role === 'user') && pm[ri].content.includes('【懷錶的主人】'),
        '記憶庫回想：壓縮掉的部分，提到關鍵字時放在聊天紀錄之後', JSON.stringify(r.data.info.recalled));
    }
    await j('PUT', '/api/settings', { openai: { model: 'mock-a' } });
    ev = await gen({ char_id: id, chat_id: ac.id, mode: 'normal', user_message: '老鐘匠後來怎麼了' });
    const gm = lastReq().messages;
    ok(ev.find(e => e.type === 'start').info.recalled.length === 1 && gm.some((m, k) => k > 0 && m.content.includes('【懷錶的主人】')) && !gm[0].content.includes('【懷錶的主人】'),
      '記憶庫回想：生成時一樣送出，提示詞開頭不變', JSON.stringify(ev.find(e => e.type === 'start').info.recalled));

    // --- 手動編輯、上一版、全部重新整理 ---
    let cur = (await j('GET', aurl)).data;
    const edited = cur.memory_archive.map((e, k) => (k === 0 ? { ...e, content: e.content + '（我補充的）' } : e));
    r = await j('PUT', aurl, { memory_archive: [...edited, { title: '手寫的條目', keys: ['秘密'], content: '只有我知道的事' }] });
    ok(r.status === 200 && r.data.memory_archive.length === 3 && r.data.memory_archive[0].manual === true && r.data.memory_archive[0].from === 0
      && r.data.memory_archive[2].title === '手寫的條目' && r.data.memory_archive[2].from === null && r.data.memory_prev?.archive?.length === 2,
    '記憶庫手動編輯：改過的標成手動、新增的排最後；改之前的整份留在上一版', JSON.stringify(r.data.memory_archive.map(e => [e.title, e.manual, e.from])));
    ok((await j('PUT', aurl, { memory_archive: [{ title: '', content: 'x' }] })).status === 400, '記憶庫手動編輯：格式不對時整個不存（400）');
    await j('PUT', '/api/settings', { openai: { model: 'archivist' } });
    r = await j('POST', `${aurl}/memory`, { full: true });
    const titles = (r.data.memory_archive || []).map(e => e.title);
    ok(titles.length === 4 && titles.filter(t => t === '雨夜初遇').length === 2 && titles.includes('手寫的條目') && r.data.memory_archive.some(e => e.content.includes('（我補充的）')),
      '全部重新整理：AI 寫的條目重建，你改過、新增的條目保留', JSON.stringify(titles));
    ok(r.data.memory_prev?.archive?.length === 3, '全部重新整理：整理前的記憶庫留在上一版');
    r = await j('PUT', aurl, { memory_restore_prev: true });
    ok(r.data.memory_archive?.length === 3 && r.data.memory_prev?.archive?.length === 4, '換回上一版：記憶庫一起換（再按一次換回來）');
    await j('PUT', '/api/settings', { openai: { model: 'mock-a' } });

    // --- 刪除、還原訊息：來源範圍跟著移 ---
    cur = (await j('GET', aurl)).data;
    const before = cur.memory_archive.find(e => e.title === '懷錶的主人');
    r = await j('POST', `${aurl}/messages/0/delete`, { base_ver: cur.msg_ver });
    let moved = r.data.chat.memory_archive.find(e => e.id === before.id);
    ok(moved.from === 0 && moved.to === before.to - 1, '刪除訊息：記憶庫條目的來源範圍跟著往前移', JSON.stringify([before.from, before.to, moved.from, moved.to]));
    r = await j('POST', `${aurl}/deleted/${r.data.chat.deleted.at(-1).id}/restore`, { base_ver: r.data.chat.msg_ver });
    moved = r.data.chat.memory_archive.find(e => e.id === before.id);
    ok(moved.from === before.from && moved.to === before.to, '還原訊息：來源範圍移回原本的位置', JSON.stringify([moved.from, moved.to]));
    // 分支：記憶庫一起帶過去
    cur = (await j('GET', aurl)).data;
    const br = (await j('POST', `/api/characters/${id}/chats`, { branch_from: ac.id, upto: cur.messages.length - 1 })).data;
    ok(br.memory_archive?.length === cur.memory_archive.length, '分支：記憶庫一起帶過去');
    await j('DELETE', `/api/characters/${id}/chats/${br.id}`);
    // 更換名字：記憶庫條目的內容也列進去勾選
    r = await j('POST', `${aurl}/rename-preview`, { from: '旅人', to: '行者' });
    const arcHits = r.data.items.filter(x => x.i === -2);
    ok(arcHits.length >= 1 && arcHits.every(x => x.a && x.f && x.t), '更換名字：記憶庫的條目也列出來', JSON.stringify(arcHits[0]));
    r = await j('PUT', aurl, { rename_user: { from: '旅人', to: '行者', edits: arcHits.map(x => ({ i: x.i, a: x.a, f: x.f, at: x.at })) } });
    ok(r.data.memory_archive.every(e => !e.content.includes('旅人')) && r.data.memory_archive.some(e => e.content.includes('行者')), '更換名字：勾選的記憶庫位置換成新名字');
    // 清空聊天：保留記憶時條目的來源清掉（之後都可以回想）；一起清空時記憶庫也清空
    cur = (await j('GET', aurl)).data;
    r = await j('PUT', aurl, { messages: cur.messages.slice(0, 1), base_ver: cur.msg_ver, memory_upto: 1, memory_cut: 0, snapshot: 'clear' });
    ok(r.data.memory_archive.length === 3 && r.data.memory_archive.every(e => e.from === null && e.to === null), '清空聊天、保留記憶：記憶庫條目保留，來源範圍清掉');
    r = await j('PUT', aurl, { messages: r.data.messages, base_ver: r.data.msg_ver, memory: '', memory_archive: [], memory_upto: 0, memory_cut: 0, snapshot: 'clear' });
    ok(!('memory_archive' in r.data) && !r.data.memory, '清空聊天、一起清空：記憶庫也清空');
    // 關閉記憶庫：整理時不要求格式、不新增條目
    await j('PUT', '/api/settings', { archive_enabled: false, openai: { model: 'archivist' } });
    await j('POST', `${aurl}/messages`, { content: '關閉記憶庫之後的訊息' });
    r = await j('POST', `${aurl}/memory`, {});
    ok(!lastReq().messages[1].content.includes('[記憶庫]') && !r.data.memory_archive, '關閉記憶庫：整理記憶時不要求條目、也不新增');
    // 整理記憶的回覆被截斷、記憶沒寫完：原本的記憶與進度都不動
    {
      const keep = (await j('GET', aurl)).data;
      await j('POST', `${aurl}/messages`, { content: '截斷測試的訊息' });
      await j('PUT', '/api/settings', { openai: { model: 'memtrunc' } });
      r = await j('POST', `${aurl}/memory`, {});
      let after = (await j('GET', aurl)).data;
      ok(r.status >= 400 && /被截斷/.test(r.data.error) && after.memory === keep.memory && after.memory_upto === keep.memory_upto && keep.memory,
        '整理記憶被截斷（關閉記憶庫）：不存半截的記憶、進度不前進', r.data.error);
      await j('PUT', '/api/settings', { archive_enabled: true });
      r = await j('POST', `${aurl}/memory`, {});
      after = (await j('GET', aurl)).data;
      ok(r.status >= 400 && /被截斷/.test(r.data.error) && after.memory === keep.memory && after.memory_upto === keep.memory_upto && !after.memory_archive?.length,
        '整理記憶被截斷（記憶庫）：<memory> 沒寫完就不存、也不新增條目', r.data.error);
      await j('PUT', '/api/settings', { openai: { model: 'memtrunc-arc' } });
      r = await j('POST', `${aurl}/memory`, {});
      ok(r.status === 200 && r.data.memory === '完整的新記憶' && r.data.memory_upto === after.messages.length && r.data.memory_archive?.map(e => e.title).join() === '寫完的條目',
        '整理記憶被截斷在記憶庫裡：記憶寫完了照存，沒寫完的條目略過', JSON.stringify(r.data.memory_archive));
      await j('PUT', '/api/settings', { archive_enabled: false });
    }
    await j('PUT', '/api/settings', { archive_enabled: true, openai: { model: 'mock-a' } });
    // 設定的檢查
    ok((await j('PUT', '/api/settings', { archive_tokens: 100 })).status === 400 && (await j('PUT', '/api/settings', { archive_scan: 1.5 })).status === 400
      && (await j('PUT', '/api/settings', { archive_enabled: 'yes' })).status === 400, '記憶庫設定：超出範圍、格式不對時拒絕');
    const ds = (await j('GET', '/api/settings/defaults')).data;
    ok(ds.archive_enabled === true && ds.archive_tokens === 1500 && ds.archive_scan === 4, '記憶庫預設開啟、每次回想 1500 tokens、比對最近 4 則');
    await j('DELETE', aurl);
  }

  // ===== 新對話與清空不會消失；刪除才會 =====
  let n1 = (await j('POST', `/api/characters/${id}/chats`, {})).data;
  let n2 = (await j('POST', `/api/characters/${id}/chats`, {})).data;
  list = (await j('GET', '/api/chats')).data;
  ok(list.some(x => x.id === n1.id) && list.some(x => x.id === n2.id), '還沒說話的新對話也保留並列出');
  ok(n1.title === n2.title && n1.id !== n2.id, '新對話都用角色名稱（同名不加編號，各自是不同的對話）', `${n1.title} / ${n2.title}`);
  await j('PUT', `/api/characters/${id}/chats/${n1.id}`, { messages: n1.messages.slice(0, 1), memory_upto: 0 });
  list = (await j('GET', '/api/chats')).data;
  ok(list.some(x => x.id === n1.id), '清空後的對話仍然存在');
  await j('PUT', `/api/characters/${id}/chats/${n2.id}`, { memory: '要被刪除的記憶' });
  await j('DELETE', `/api/characters/${id}/chats/${n2.id}`);
  list = (await j('GET', '/api/chats')).data;
  r = await j('GET', `/api/characters/${id}/chats/${n2.id}`);
  ok(!list.some(x => x.id === n2.id) && r.status === 404, '刪除後對話與記憶都消失');
  await j('DELETE', `/api/characters/${id}/chats/${n1.id}`);

  // ===== 大世界 =====
  await j('PUT', '/api/settings', { memory_auto: false });
  const card2 = (await j('POST', '/api/characters', { data: { name: '蘿亞', description: 'ROA_DESC 蘿亞是 {{char}}', personality: 'ROA_PERS', scenario: 'ROA_SCENARIO', first_mes: 'ROA_GREETING', system_prompt: 'ROA_SYS 規則', mes_example: '<START>\n{{char}}: ROA_EXAMPLE' } })).data;
  r = await j('POST', '/api/bigworlds', { data: { name: '星之鎮', intro: '介紹', setting: 'WORLD_SETTING 浮空島嶼 {{world}}', system_prompt: 'WORLD_RULES {{world}}', first_mes: '歡迎 {{user}} 來到 {{world}}', turn_mode: 'narrator', members: [{ id }, { id: card2.id, sys_mode: 'none' }] } });
  ok(r.status === 200 && r.data.members.length === 2 && r.data.members[0].name === '艾迪娜', '建立世界（含兩位角色）', JSON.stringify(r.data).slice(0, 200));
  const wid2 = r.data.id, wkey = 'world-' + wid2;
  // 建立時就回傳版本：編輯頁按「儲存」繼續編輯，下次存檔帶回來比對，不會被當成別處改過
  const wver = r.data.ver;
  r = await j('PUT', `/api/bigworlds/${wid2}`, { data: { ...r.data, members: r.data.members.map(m => ({ id: m.id, sys_mode: m.sys_mode })) }, base_ver: wver });
  ok(typeof wver === 'string' && wver && r.status === 200, '建立世界時回傳版本，接著用它更新不會被擋', JSON.stringify({ wver, s: r.status }));
  ok(fs.existsSync(path.join(TD, 'bigworld', `星之鎮-${wid2}`, 'world.json')), '世界存在自己的資料夾（名稱-ID）');
  const wfile = fs.readFileSync(path.join(TD, 'bigworld', `星之鎮-${wid2}`, 'world.json'), 'utf8');
  ok(!wfile.includes('ROA_DESC') && wfile.includes(card2.id), '世界卡只存角色 ID，不複製角色卡內容');
  r = await j('GET', '/api/bigworlds');
  ok(r.data.some(x => x.id === wid2 && x.members.length === 2), '世界清單');
  let wc = (await j('POST', `/api/characters/${wkey}/chats`, {})).data;
  ok(wc.title === '星之鎮' && wc.messages[0].content === '歡迎 旅人 來到 星之鎮', '世界對話：使用自己寫的開場白', JSON.stringify(wc.messages[0]));
  ev = await gen({ char_id: wkey, chat_id: wc.id, mode: 'normal', user_message: '大家好' });
  ok(ev.some(e => e.type === 'done') && !ev.some(e => e.type === 'error'), '世界對話：生成', JSON.stringify(ev.find(e => e.type === 'error')));
  let sys0 = lastReq().messages[0].content;
  ok(sys0.includes('星之鎮') && sys0.includes('WORLD_RULES 星之鎮') && sys0.includes('[角色：艾迪娜]') && sys0.includes('ROA_DESC 蘿亞是 蘿亞') && sys0.includes('ROA_PERS'), '世界提示詞：含世界規則與各角色設定');
  ok(sys0.includes('[世界「星之鎮」的世界設定]\nWORLD_SETTING 浮空島嶼 星之鎮') && sys0.indexOf('WORLD_SETTING') < sys0.indexOf('WORLD_RULES'), '世界設定（世界觀）送給 AI，放在規則前面');
  ok(!sys0.includes('ROA_SCENARIO') && !sys0.includes('ROA_GREETING'), '世界提示詞：不含角色的情境、開場白');
  ok(sys0.includes('蘿亞: ROA_EXAMPLE'), '世界提示詞：含角色的台詞範例（{{char}} 換成該角色）');
  ok(sys0.includes('[保持角色]') && !sys0.includes('ROA_SYS'), '角色卡系統提示：完整套用／不套用');
  await j('PUT', `/api/bigworlds/${wid2}`, { data: { name: '星之鎮', turn_mode: 'narrator', members: [{ id }, { id: card2.id, sys_mode: 'custom', sys_custom: 'ROA_CUSTOM_RULE' }] } });
  r = await j('POST', '/api/prompt-preview', { char_id: wkey, chat_id: wc.id });
  ok(r.data.messages[0].content.includes('ROA_CUSTOM_RULE') && !r.data.messages[0].content.includes('ROA_SYS'), '角色卡系統提示：自訂');
  list = (await j('GET', '/api/chats')).data;
  ok(list.some(x => x.id === wc.id && x.char.is_world && x.char.id === wkey), '所有對話清單包含世界對話');
  r = await j('POST', `/api/characters/${wkey}/chats/${wc.id}/memory`, {});
  ok(r.status === 200 && r.data.memory && r.data.memory_upto === r.data.messages.length, '世界對話也有記憶', JSON.stringify(r.data).slice(0, 150));
  const covRes = await fetch(`${B}/api/bigworlds/${wid2}/cover`);
  ok(covRes.status === 200 && covRes.headers.get('content-type').includes('svg'), '預設風景封面');
  // 匯出世界卡（JSON）：存檔裡的設定，成員多帶名稱；不含角色卡內容、對話與執行時才有的欄位
  const wexRes = await fetch(`${B}/api/bigworlds/${wid2}/export`);
  const wex = await wexRes.json();
  ok(wexRes.status === 200 && decodeURIComponent(wexRes.headers.get('content-disposition')).includes('星之鎮.json'), '匯出世界卡：檔名是世界名稱', wexRes.headers.get('content-disposition'));
  ok(wex.spec === 'tavern_bigworld_v1' && wex.name === '星之鎮' && wex.members.length === 2 && wex.members[0].name === '艾迪娜' && wex.members[1].sys_mode === 'custom' && wex.members[1].sys_custom === 'ROA_CUSTOM_RULE',
    '匯出世界卡：設定與成員（含名稱）', JSON.stringify(wex).slice(0, 200));
  ok(!('id' in wex) && !('key' in wex) && !('ver' in wex) && !('img_ver' in wex) && !JSON.stringify(wex).includes('ROA_DESC') && !('expressions' in wex.members[0]), '匯出世界卡：不含 id、版本、角色卡內容與表情圖', Object.keys(wex).join());
  r = await j('POST', '/api/export-save', { kind: 'bigworld', id: wid2 });
  ok(r.status === 200 && r.data.path.endsWith('.json'), '匯出世界卡：直接存檔', JSON.stringify(r.data));
  if (r.data.path) try { fs.unlinkSync(r.data.path); } catch { /* 沒存成就不用刪 */ }
  ok((await fetch(`${B}/api/bigworlds/no-such-world/export`)).status === 404, '匯出不存在的世界：404');
  // ===== 大世界：輪流發言 =====
  await j('PUT', `/api/bigworlds/${wid2}`, { data: { name: '星之鎮', first_mes: '開場', turn_mode: 'turns', max_replies: 3, narrator: 'round', allow_interrupt: false, members: [{ id }, { id: card2.id }] } });
  let tc = (await j('POST', `/api/characters/${wkey}/chats`, {})).data;
  ok(tc.messages[0].speaker === 'narrator' && tc.messages[0].greeting, '舊格式的開場白：由旁白發言');
  r = await j('GET', `/api/bigworlds/${wid2}`);
  ok(r.data.cut_interrupt === true, '輪流發言：插話截斷預設開啟', JSON.stringify({ c: r.data.cut_interrupt }));
  // 多人開場白：旁白、角色、玩家各自一則；已移出的角色略過
  await j('PUT', `/api/bigworlds/${wid2}`, { data: { name: '星之鎮', turn_mode: 'turns', members: [{ id }, { id: card2.id }], opening: [
    { speaker: 'narrator', content: '夜晚的 {{world}}' }, { speaker: card2.id, content: '{{user}}，你來啦' }, { speaker: 'user', content: '嗯，我來了' },
    { speaker: 'gone-member', content: '不該出現' }, { speaker: id, content: '   ' }] } });
  let oc = (await j('POST', `/api/characters/${wkey}/chats`, {})).data;
  ok(oc.messages.length === 3 && oc.messages[0].speaker === 'narrator' && oc.messages[0].content === '夜晚的 星之鎮'
    && oc.messages[1].speaker === card2.id && oc.messages[1].content === '旅人，你來啦' && oc.messages[2].role === 'user' && oc.messages[2].content === '嗯，我來了'
    && oc.messages.every(m => m.greeting), '多人開場白：各自的發言者、巨集替換、略過已移出的角色與空白', JSON.stringify(oc.messages.map(m => [m.role, m.speaker, m.content])));
  ev = await gen({ char_id: wkey, chat_id: oc.id, mode: 'normal', user_message: '開場後第一句' });
  ok(ev.some(e => e.type === 'done') && !ev.some(e => e.type === 'error') && lastReq().messages.filter(m => m.role === 'system').length === 1, '開場白以玩家訊息結尾時也能正常生成', JSON.stringify(ev.find(e => e.type === 'error')));
  await j('PUT', `/api/bigworlds/${wid2}`, { data: { name: '星之鎮', first_mes: '開場', turn_mode: 'turns', max_replies: 3, allow_interrupt: false, members: [{ id }, { id: card2.id }] } });
  ev = await gen({ char_id: wkey, chat_id: tc.id, mode: 'normal', user_message: '大家晚安' });
  tc = (await j('GET', `/api/characters/${wkey}/chats/${tc.id}`)).data;
  const after = tc.messages.slice(2);
  ok(ev.filter(e => e.type === 'start' || e.type === 'msg_start').length === after.length && ev.some(e => e.type === 'done'), '一次生成多則訊息（每則各有開始事件）', `${after.length} 則`);
  ok(after.length >= 2 && after.every(m => [id, card2.id].includes(m.speaker)), '角色各自發言（輪流發言不安排旁白）', JSON.stringify(after.map(m => m.speaker)));
  ok(after.every((m, i, a) => i === 0 || m.speaker !== a[i - 1].speaker), '同一個角色不會連續發言');
  let lr = lastReq();
  ok(/現在輪到「(艾迪娜|蘿亞)」發言/.test(lr.messages.at(-1).content) && lr.messages.some(m => m.role === 'assistant' && /(艾迪娜|蘿亞)：/.test(m.content)), '聊天紀錄標上發言者，發言指令在最後');
  ev = await gen({ char_id: wkey, chat_id: tc.id, mode: 'normal', user_message: '', speaker: card2.id });
  tc = (await j('GET', `/api/characters/${wkey}/chats/${tc.id}`)).data;
  ok(tc.messages.at(-1).speaker === card2.id && lastReq().messages.at(-1).content.includes('現在輪到「蘿亞」發言'), '指定角色發言（只生成一則）');
  ev = await gen({ char_id: wkey, chat_id: tc.id, mode: 'normal', user_message: '', speaker: id, interrupt: true });
  ok(lastReq().messages.at(-1).content.includes('打斷了 蘿亞'), '插話：提示中說明打斷了誰');
  const nBefore = tc.messages.length + 1;
  ev = await gen({ char_id: wkey, chat_id: tc.id, mode: 'regenerate' });
  tc = (await j('GET', `/api/characters/${wkey}/chats/${tc.id}`)).data;
  ok(tc.messages.length === nBefore && tc.messages.at(-1).speaker === id && tc.messages.at(-1).swipes.length === 2, '重新生成：同一位角色、新增版本');
  let nMsg = tc.messages.length;
  ev = await gen({ char_id: wkey, chat_id: tc.id, mode: 'normal', user_message: '', speaker: 'narrator' });
  tc = (await j('GET', `/api/characters/${wkey}/chats/${tc.id}`)).data;
  ok(tc.messages.length === nMsg + 1 && tc.messages.at(-1).speaker === 'narrator' && lastReq().messages.at(-1).content.includes('以旁白描寫場景'), '輪流發言：玩家可以呼叫旁白');
  await j('PUT', '/api/settings', { openai: { model: 'leaky' } });
  ev = await gen({ char_id: wkey, chat_id: tc.id, mode: 'normal', user_message: '', speaker: card2.id });
  tc = (await j('GET', `/api/characters/${wkey}/chats/${tc.id}`)).data;
  ok(tc.messages.at(-1).content === '我先說', '去掉自己的名字，並截掉替別人寫的台詞', tc.messages.at(-1).content);
  await j('PUT', '/api/settings', { openai: { model: 'mention' } });
  await j('PUT', `/api/bigworlds/${wid2}`, { data: { name: '星之鎮', turn_mode: 'turns', max_replies: 2, narrator: 'off', allow_interrupt: true, interrupt_rate: 100, cut_interrupt: true, members: [{ id }, { id: card2.id }] } });
  const cnt0 = tc.messages.length;
  ev = await gen({ char_id: wkey, chat_id: tc.id, mode: 'normal', user_message: '你們好' });
  tc = (await j('GET', `/api/characters/${wkey}/chats/${tc.id}`)).data;
  const two = tc.messages.slice(cnt0 + 1);
  ok(two.length === 2 && two[0].interrupted && two[0].content.endsWith('——') && ev.some(e => e.type === 'msg_update'), '插話截斷：上一位的話被切斷', JSON.stringify(two.map(m => m.content.slice(-6))));
  ok(lastReq().messages.at(-1).content.includes('說到一半時打斷了對方'), '截斷插話的提示');
  await j('PUT', '/api/settings', { openai: { model: 'mock-a' } });
  r = await j('POST', `/api/characters/${wkey}/chats/${tc.id}/memory`, { full: true });
  ok(lastReq().messages[1].content.includes('蘿亞：') && lastReq().messages[1].content.includes('旁白：'), '記憶整理時標上各自的名字');
  // ===== 導演規劃＋銜接 =====
  const logFile = path.join(LOGDIR, 'requests.log');
  const logLines = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean) : []);
  const reqsSince = n => logLines().slice(n).map(l => JSON.parse(l));
  await j('PUT', `/api/bigworlds/${wid2}`, { data: { name: '星之鎮', turn_mode: 'turns', max_replies: 3, narrator: 'round', allow_interrupt: false, members: [{ id }, { id: card2.id }] } });
  let dc = (await j('POST', `/api/characters/${wkey}/chats`, {})).data;
  let n0 = logLines().length;
  ev = await gen({ char_id: wkey, chat_id: dc.id, mode: 'normal', user_message: '我推開門走進來' });
  let rs = reqsSince(n0);
  dc = (await j('GET', `/api/characters/${wkey}/chats/${dc.id}`)).data;
  const sps = dc.messages.slice(-2).map(m => m.speaker);
  ok(rs[0].messages.at(-1).content.includes('[導演指示') && ev.some(e => e.type === 'director' && e.plan), '每輪先由導演規劃');
  const allText = q => q.messages.map(m => m.content).join('\n');
  ok(allText(rs[0]).includes('艾迪娜·薩維奇') && allText(rs[0]).includes('ROA_DESC'), '導演知道所有角色');
  ok(rs[0].temperature === 0.75 && rs[1].temperature !== 0.75, '導演固定用 0.75 的溫度，角色照設定', `${rs[0].temperature} / ${rs[1].temperature}`);
  ok(rs.length === 3 && sps[0] === card2.id && sps[1] === id, '依導演安排的順序發言（導演寫了旁白也不安排）', JSON.stringify(sps));
  const roaReq = rs[1].messages.at(-1).content, adiReq = rs[2].messages.at(-1).content;
  ok(roaReq.includes('可以一起寫出配角的動作與台詞') && roaReq.includes('不要每次都用問句把話題丟回給'), '輪到角色發言：可以順手帶出配角，也不要一直用問句丟回給玩家');
  ok(rs[0].messages.at(-1).content.includes('有角色發言時不要安排旁白') && rs[0].messages.at(-1).content.includes('配角不用另外安排'), '導演：配角由發言的角色帶出，不另外安排旁白');
  ok(roaReq.includes('提醒大家小心') && !roaReq.includes('接著回應蘿亞'), '每個角色只看到自己的那一行');
  ok(roaReq.includes('【語言】') && !allText(rs[0]).includes('【語言】'), '大世界：角色有語言提醒，導演沒有');
  ok(roaReq.includes('我推開門走進來') && roaReq.includes('第一位回應') && roaReq.includes('不要重新描寫'), '第一位回應玩家的行動、不要重新描寫場景');
  ok(adiReq.includes('接著回應蘿亞') && adiReq.includes('接續上一則訊息') && !adiReq.includes('打斷'), '後面的角色接續前一位（未開啟插話時不插話）');
  ok(adiReq.includes('在你之前，蘿亞 已經接著發言') && adiReq.includes('以已經發生的事為準') && adiReq.includes('這一輪開始時 旅人 的行動') && !adiReq.includes('旅人 最新的行動')
    && !roaReq.includes('在你之前'), '後面的角色：知道前面誰已經行動、以已發生的事為準，玩家的行動標成這一輪開始時的', adiReq.slice(0, 200));
  // B：同一輪的每次呼叫開頭完全相同（本機模型可以重用快取）
  const lines = q => q.messages.map(m => m.role + '|' + m.content);
  const [dq, s1, s2] = [lines(rs[0]), lines(rs[1]), lines(rs[2])];
  ok(new Set(rs.map(q => q.messages[0].content)).size === 1, 'B：導演、各角色、旁白的系統訊息完全相同');
  ok(dq.length === s1.length && dq.slice(0, -1).every((x, i) => x === s1[i]) && dq.at(-1).startsWith('user|我推開門走進來') && s1.at(-1).startsWith('user|我推開門走進來'), 'B：導演與第一位角色共用整段聊天紀錄');
  ok(s2.slice(0, s1.length - 1).every((x, i) => x === s1[i]) && s2[s1.length - 1] === 'user|我推開門走進來', 'B：第二位角色沿用前一位的開頭，只多了新的訊息');
  ok(!rs[1].messages[0].content.includes('ROA_DESC') && rs[1].messages.at(-1).content.includes('ROA_DESC') && !rs[1].messages.at(-1).content.includes('艾迪娜·薩維奇'), 'B：完整角色卡只在最後一段，而且只有發言者自己的');
  await j('PUT', `/api/bigworlds/${wid2}`, { data: { name: '星之鎮', turn_mode: 'turns', director: false, max_replies: 2, narrator: 'manual', members: [{ id }, { id: card2.id }] } });
  n0 = logLines().length;
  ev = await gen({ char_id: wkey, chat_id: dc.id, mode: 'normal', user_message: '再一次' });
  rs = reqsSince(n0);
  ok(rs[0].messages.at(-1).content.includes('[導演指示') && ev.some(e => e.type === 'director'), '輪流發言一律使用導演（舊設定 director: false 不再生效）');
  ok(!rs[0].messages.at(-1).content.includes('旁白寫的事已經發生了') && !rs[1].messages.at(-1).content.includes('你剛剛做的事'), '沒有你寫的旁白時，不加旁白的說明');
  // 你寫的旁白描寫角色的動作：導演讓那位角色先發言並延續，角色從那個動作接著演
  n0 = logLines().length;
  await gen({ char_id: wkey, chat_id: dc.id, mode: 'normal', user_message: '蘿亞拿起水晶球，開始占卜。', narration: true });
  rs = reqsSince(n0);
  ok(rs[0].messages.at(-1).content.includes('旁白寫的事已經發生了') && rs[0].messages.at(-1).content.includes('就讓那位角色先發言'), '旁白：導演知道旁白寫的事已經發生，由那位角色延續');
  ok(rs[1].messages.at(-1).content.includes('（旁白，由旅人撰寫）蘿亞拿起水晶球') && rs[1].messages.at(-1).content.includes('那就是你剛剛做的事') && rs[1].messages.at(-1).content.includes('回應 旅人 剛才的行動與旁白'),
    '旁白：發言的角色從旁白寫的動作接著演', rs[1].messages.at(-1).content.slice(0, 400));
  ok(rs[1].messages[0].content.includes('那就是角色剛剛做的事'), '旁白：系統提示也說明旁白寫的動作要延續');

  // ===== 在場角色：導演先判斷誰在場，不在場的不發言 =====
  await j('PUT', `/api/bigworlds/${wid2}`, { data: { name: '星之鎮', turn_mode: 'turns', director: true, max_replies: 3, narrator: 'off', allow_interrupt: false, members: [{ id }, { id: card2.id }] } });
  let pc = (await j('POST', `/api/characters/${wkey}/chats`, {})).data;
  await j('PUT', '/api/settings', { openai: { model: 'presence' } });
  n0 = logLines().length;
  await gen({ char_id: wkey, chat_id: pc.id, mode: 'normal', user_message: '只有蘿亞在嗎' });
  rs = reqsSince(n0);
  pc = (await j('GET', `/api/characters/${wkey}/chats/${pc.id}`)).data;
  let newMsgs = pc.messages.slice(pc.messages.findIndex(m => m.content === '只有蘿亞在嗎') + 1);
  ok(rs[0].messages.at(-1).content.includes('在場：（此刻在場'), '導演先判斷在場角色');
  ok(newMsgs.length === 1 && newMsgs[0].speaker === card2.id, '不在場的角色不發言（旁白關閉時也不收尾）', JSON.stringify(newMsgs.map(m => m.speaker)));
  ok(JSON.stringify(pc.present) === JSON.stringify([card2.id]), '在場角色存進對話', JSON.stringify(pc.present));
  ok(rs[1].messages.at(-1).content.includes('目前在場：旅人、蘿亞'), '發言的角色知道誰在場');
  await j('PUT', '/api/settings', { openai: { model: 'enter' } });
  n0 = logLines().length;
  await gen({ char_id: wkey, chat_id: pc.id, mode: 'normal', user_message: '叫艾迪娜來' });
  rs = reqsSince(n0);
  pc = (await j('GET', `/api/characters/${wkey}/chats/${pc.id}`)).data;
  newMsgs = pc.messages.slice(pc.messages.findIndex(m => m.content === '叫艾迪娜來') + 1);
  ok(rs[0].messages.at(-1).content.includes('上一輪記錄的在場角色：蘿亞'), '導演參考上一輪的在場角色');
  ok(newMsgs.length === 2 && newMsgs[1].speaker === id && rs[2].messages.at(-1).content.includes('你這一輪才登場'), '標了（登場）的角色才出現', JSON.stringify(newMsgs.map(m => m.speaker)));
  ok(pc.present.length === 2 && pc.present.includes(id), '登場後列入在場');
  // 離場後重新生成：回到那則說話前的在場狀態；刪掉後面的訊息再生成：回到那時候的狀態
  await j('PUT', '/api/settings', { openai: { model: 'leave' } });
  await gen({ char_id: wkey, chat_id: pc.id, mode: 'normal', user_message: '艾迪娜要走了嗎' });
  pc = (await j('GET', `/api/characters/${wkey}/chats/${pc.id}`)).data;
  ok(pc.messages.at(-1).speaker === id && JSON.stringify(pc.present) === JSON.stringify([card2.id]) && pc.messages.at(-1).present_before.includes(id), '離場：說完之後移出在場', JSON.stringify(pc.present));
  await j('PUT', '/api/settings', { openai: { model: 'mock-a' } });
  await gen({ char_id: wkey, chat_id: pc.id, mode: 'regenerate' });
  pc = (await j('GET', `/api/characters/${wkey}/chats/${pc.id}`)).data;
  ok(pc.present.length === 2 && pc.present.includes(id) && pc.messages.at(-1).swipes.length === 2 && pc.messages.at(-1).present_after.includes(id), '重新生成離場的那則：恢復成在場', JSON.stringify(pc.present));
  {
    const cut = pc.messages.findIndex(m => m.content === '艾迪娜要走了嗎');
    const before = pc.messages.slice(0, cut + 1);
    await j('PUT', `/api/characters/${wkey}/chats/${pc.id}`, { messages: before, base_ver: pc.msg_ver, present: [] }); // 刪掉這一輪（在場故意改成空的）
    await j('PUT', '/api/settings', { openai: { model: 'presence' } });
    const n1 = logLines().length;
    await gen({ char_id: wkey, chat_id: pc.id, mode: 'normal' });
    const dr = reqsSince(n1)[0].messages.at(-1).content;
    ok(dr.includes('上一輪記錄的在場角色：蘿亞、艾迪娜') || dr.includes('上一輪記錄的在場角色：艾迪娜、蘿亞'), '刪掉後面的訊息再生成：在場回到最後一則角色訊息當時的狀態', dr.slice(dr.indexOf('上一輪'), dr.indexOf('上一輪') + 30));
    pc = (await j('GET', `/api/characters/${wkey}/chats/${pc.id}`)).data;
  }
  await j('PUT', '/api/settings', { openai: { model: 'nobody' } });
  n0 = logLines().length;
  await gen({ char_id: wkey, chat_id: pc.id, mode: 'normal', user_message: '大家都走了' });
  rs = reqsSince(n0);
  pc = (await j('GET', `/api/characters/${wkey}/chats/${pc.id}`)).data;
  ok(pc.messages.at(-1).speaker === 'narrator' && rs.length === 2 && rs[1].messages.at(-1).content.includes('沒有角色在場') && pc.present.length === 0, '沒有人在場時由旁白描寫');
  await j('PUT', `/api/bigworlds/${wid2}`, { data: { name: '星之鎮', turn_mode: 'turns', max_replies: 2, members: [{ id }, { id: card2.id }] } });
  await j('PUT', '/api/settings', { openai: { model: 'noplan' } });
  await gen({ char_id: wkey, chat_id: pc.id, mode: 'normal', user_message: '還是沒人' });
  pc = (await j('GET', `/api/characters/${wkey}/chats/${pc.id}`)).data;
  ok(pc.messages.at(-1).speaker === 'narrator' && pc.messages.at(-2).content === '還是沒人', '導演規劃失敗、改用規則時也只從在場角色挑（沒人就旁白）');
  await j('PUT', '/api/settings', { openai: { model: 'mock-a' } });
  await gen({ char_id: wkey, chat_id: pc.id, mode: 'normal', speaker: card2.id });
  pc = (await j('GET', `/api/characters/${wkey}/chats/${pc.id}`)).data;
  ok(pc.present.includes(card2.id) && lastReq().messages.at(-1).content.includes('你原本不在現場'), '指定不在場的角色發言＝讓他登場');
  r = await j('PUT', `/api/characters/${wkey}/chats/${pc.id}`, { present: null });
  ok(r.data.present === null, '清空聊天時重設在場角色');

  // 導演規劃中途重新接上（切換對話後再回來）：start 事件標示導演階段，沒有 info 也不會出錯
  await j('PUT', `/api/bigworlds/${wid2}`, { data: { name: '星之鎮', turn_mode: 'turns', director: true, max_replies: 1, narrator: 'manual', members: [{ id }, { id: card2.id }] } });
  await j('PUT', '/api/settings', { openai: { model: 'slow' } });
  const acD = new AbortController();
  const rD = await fetch(B + '/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ char_id: wkey, chat_id: dc.id, mode: 'normal', user_message: '導演中途測試' }), signal: acD.signal });
  const rdD = rD.body.getReader(); await rdD.read(); acD.abort(); // 收到導演開始規劃就離開
  const midChat = (await j('GET', `/api/characters/${wkey}/chats/${dc.id}`)).data;
  ok(midChat.messages.at(-1).content === '導演中途測試', '導演規劃期間，剛送出的訊息已經存檔（切回來看得到）');
  const rAttach = await fetch(`${B}/api/generate/${wkey}/${dc.id}`);
  let bufA = ''; for await (const chunk of rAttach.body) bufA += Buffer.from(chunk).toString('utf8');
  const evA = bufA.split('\n\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6)));
  ok(evA[0].type === 'start' && evA[0].phase === 'director' && evA[0].info === null && evA.some(e => e.type === 'director' && e.plan) && evA.at(-1).type === 'done',
    '導演規劃中重新接上：標示導演階段，之後照常收到分鏡與完成', JSON.stringify(evA[0]).slice(0, 150));
  await j('PUT', '/api/settings', { openai: { model: 'mock-a' } });

  // ===== 角色知識的界線（輪流發言） =====
  await j('PUT', `/api/bigworlds/${wid2}`, { data: { name: '星之鎮', turn_mode: 'turns', narrator: 'manual', members: [{ id, public_info: 'ADINA_PUBLIC 咖啡館店長' }, { id: card2.id }] } });
  let kc = (await j('POST', `/api/characters/${wkey}/chats`, {})).data;
  await gen({ char_id: wkey, chat_id: kc.id, mode: 'normal', user_message: '石榴汽水好喝嗎', speaker: id });
  let reqA = lastReq();
  ok(allText(reqA).includes('艾迪娜·薩維奇') && allText(reqA).includes('WI_POMEGRANATE'), '艾迪娜發言：有自己的完整角色卡與自己的世界書');
  ok(!allText(reqA).includes('ROA_DESC') && !allText(reqA).includes('ROA_EXAMPLE'), '艾迪娜發言：看不到蘿亞角色卡的內容');
  kc = (await j('GET', `/api/characters/${wkey}/chats/${kc.id}`)).data;
  kc.messages.at(-1).content += '\n<details><summary>【狀態】</summary><p>內心活動：ADINA_SECRET</p></details>';
  await j('PUT', `/api/characters/${wkey}/chats/${kc.id}`, { messages: kc.messages });
  await gen({ char_id: wkey, chat_id: kc.id, mode: 'normal', user_message: '', speaker: card2.id });
  let reqR = lastReq(), allR = reqR.messages.map(m => m.content).join('\n');
  ok(allR.includes('ROA_DESC') && allR.includes('ADINA_PUBLIC') && !allR.includes('艾迪娜·薩維奇'), '蘿亞發言：只看到艾迪娜的公開資訊');
  ok(!allR.includes('ADINA_SECRET') && !allR.includes('WI_POMEGRANATE'), '蘿亞發言：看不到艾迪娜的狀態欄與艾迪娜的世界書');
  ok(reqR.messages[0].content.includes('[角色知識的界線]'), '提示中有角色知識的界線');
  await gen({ char_id: wkey, chat_id: kc.id, mode: 'normal', user_message: '', speaker: 'narrator' });
  let reqN = allText(lastReq());
  ok(reqN.includes('艾迪娜·薩維奇') && reqN.includes('ROA_DESC') && reqN.includes('ADINA_SECRET'), '旁白：知道所有角色，也看得到大家最近的狀態欄');

  // ===== 世界卡的世界書 =====
  const wbEntry = { comment: '世界專屬', keys: ['石榴'], content: 'WORLD_ONLY_BOOK', enabled: true, position: 'before_char', insertion_order: 5 };
  await j('PUT', `/api/bigworlds/${wid2}`, { data: { name: '星之鎮', turn_mode: 'turns', members: [{ id, book_linked: false }, { id: card2.id }], character_book: { name: '星之鎮', entries: [wbEntry] } } });
  r = await j('GET', `/api/bigworlds/${wid2}`);
  ok(r.data.members[0].book_linked === false && r.data.members[1].book_linked === true && r.data.character_book.entries.length === 1, '儲存成員世界書開關與世界專屬世界書');
  await gen({ char_id: wkey, chat_id: kc.id, mode: 'normal', user_message: '石榴', speaker: id });
  let allW = lastReq().messages.map(m => m.content).join('\n');
  ok(!allW.includes('WI_POMEGRANATE') && allW.includes('WORLD_ONLY_BOOK'), '關掉角色卡的連結世界書；世界專屬的世界書生效');
  await gen({ char_id: wkey, chat_id: kc.id, mode: 'normal', user_message: '石榴', speaker: card2.id });
  ok(lastReq().messages.map(m => m.content).join('\n').includes('WORLD_ONLY_BOOK'), '世界專屬的世界書對每個角色都生效');
  // 個別關掉角色卡世界書的某個條目
  const w0 = (await j('GET', `/api/worlds/${wid}`)).data;
  const pom = w0.entries.find(e => e.comment === '石榴');
  await j('PUT', `/api/bigworlds/${wid2}`, { data: { name: '星之鎮', turn_mode: 'turns', members: [{ id, book_off: ['lnk:' + pom.id] }, { id: card2.id }] } });
  await gen({ char_id: wkey, chat_id: kc.id, mode: 'normal', user_message: '石榴', speaker: id });
  allW = lastReq().messages.map(m => m.content).join('\n');
  ok(!allW.includes('WI_POMEGRANATE') && allW.includes('WI_CONST'), '角色卡世界書：可以個別關掉某個條目，其他條目照常');
  ok((await j('GET', `/api/bigworlds/${wid2}`)).data.members[0].book_off[0] === 'lnk:' + pom.id, '儲存個別關掉的條目');
  // ===== 角色連結好幾本全域世界書 =====
  {
    const w3 = (await j('POST', '/api/worlds', { name: '第二本', entries: [{ comment: '第二本的石榴', keys: ['石榴'], content: 'WI_SECOND_BOOK', enabled: true, position: 'before_char', insertion_order: 50 }] })).data.id;
    const e3 = (await j('GET', `/api/worlds/${w3}`)).data.entries[0];
    r = await j('PUT', `/api/characters/${id}`, { world_ids: [wid, w3, w3] });
    ok(r.status === 200 && JSON.stringify(r.data.world_ids) === JSON.stringify([wid, w3]), '角色可以連結好幾本世界書（重複的只留一個）');
    const before = (await j('GET', `/api/characters/${id}`)).data;
    r = await j('PUT', `/api/characters/${id}`, { data: { ...before.data, name: '不該存進去' }, world_ids: 'abc', base_ver: before.ver });
    const after = (await j('GET', `/api/characters/${id}`)).data;
    ok(r.status === 400 && after.data.name === before.data.name && after.world_ids.length === 2, '連結的世界書格式不對：400，角色卡也不會存');
    // 單獨對話：兩本都會用到
    const mc = (await j('POST', `/api/characters/${id}/chats`, {})).data;
    await gen({ char_id: id, chat_id: mc.id, mode: 'normal', user_message: '石榴' });
    let all = allText(lastReq());
    ok(all.includes('WI_POMEGRANATE') && all.includes('WI_SECOND_BOOK'), '單獨對話：連結的每一本世界書都會用到');
    // 對話設定的世界書清單：兩本都列出來
    const bl = (await j('GET', `/api/characters/${id}/chats/${mc.id}/books`)).data;
    ok(bl.some(b => b.key === 'w:' + wid) && bl.some(b => b.key === 'w:' + w3), '對話設定：連結的每一本世界書都可以個別停用');
    // 大世界：每本連結的世界書可以各自關掉（lnkbook:<id>），條目用 lnk:<世界書 id>:<條目 id>
    await j('PUT', `/api/bigworlds/${wid2}`, { data: { name: '星之鎮', turn_mode: 'turns', members: [{ id, book_off: ['lnkbook:' + w3] }, { id: card2.id }] } });
    await gen({ char_id: wkey, chat_id: kc.id, mode: 'normal', user_message: '石榴', speaker: id });
    all = allText(lastReq());
    ok(all.includes('WI_POMEGRANATE') && !all.includes('WI_SECOND_BOOK'), '大世界：連結的世界書可以只關掉其中一本');
    await j('PUT', `/api/bigworlds/${wid2}`, { data: { name: '星之鎮', turn_mode: 'turns', members: [{ id, book_off: [`lnk:${w3}:${e3.id}`, `lnk:${wid}:${pom.id}`] }, { id: card2.id }] } });
    ok(JSON.stringify((await j('GET', `/api/bigworlds/${wid2}`)).data.members[0].book_off) === JSON.stringify([`lnk:${w3}:${e3.id}`, `lnk:${wid}:${pom.id}`]), '儲存每本世界書各自的條目開關');
    await gen({ char_id: wkey, chat_id: kc.id, mode: 'normal', user_message: '石榴', speaker: id });
    all = allText(lastReq());
    ok(!all.includes('WI_POMEGRANATE') && !all.includes('WI_SECOND_BOOK') && all.includes('WI_CONST'), '大世界：每本連結的世界書的條目可以個別關掉');
    // 舊資料 lnk:<條目 id> 只套用在第一本：第二本同 id 的條目不受影響
    await j('PUT', `/api/bigworlds/${wid2}`, { data: { name: '星之鎮', turn_mode: 'turns', members: [{ id, book_off: ['lnk:' + e3.id] }, { id: card2.id }] } });
    await gen({ char_id: wkey, chat_id: kc.id, mode: 'normal', user_message: '石榴', speaker: id });
    all = allText(lastReq());
    ok(all.includes('WI_SECOND_BOOK'), '舊資料的條目開關只套用在第一本連結的世界書');
    await j('PUT', `/api/characters/${id}`, { world_ids: [wid] });
    await j('DELETE', `/api/characters/${id}/chats/${mc.id}`);
    await j('DELETE', `/api/worlds/${w3}`);
  }
  await j('PUT', `/api/bigworlds/${wid2}`, { data: { name: '星之鎮', turn_mode: 'turns', members: [{ id: card2.id }], world_ids: [wid] } });
  await gen({ char_id: wkey, chat_id: kc.id, mode: 'normal', user_message: '石榴', speaker: card2.id });
  ok(lastReq().messages.map(m => m.content).join('\n').includes('WI_POMEGRANATE'), '世界專屬：連結全域世界書');

  // 每段對話各自的發言模式：建立時決定，之後不變
  await j('PUT', `/api/bigworlds/${wid2}`, { data: { name: '星之鎮', turn_mode: 'turns', members: [{ id }, { id: card2.id }] } });
  let nc = (await j('POST', `/api/characters/${wkey}/chats`, { turn_mode: 'narrator' })).data;
  ok(nc.turn_mode === 'narrator', '開始對話時選擇旁白統一');
  ev = await gen({ char_id: wkey, chat_id: nc.id, mode: 'normal', user_message: '嗨' });
  nc = (await j('GET', `/api/characters/${wkey}/chats/${nc.id}`)).data;
  ok(nc.messages.at(-2).content === '嗨' && nc.messages.at(-1).role === 'assistant' && !nc.messages.at(-1).speaker && ev.filter(e => e.type === 'msg_start').length === 0, '旁白統一的對話：一次一則，不分角色（世界預設是輪流發言）');
  await j('PUT', `/api/characters/${wkey}/chats/${nc.id}`, { turn_mode: 'turns' });
  ok((await j('GET', `/api/characters/${wkey}/chats/${nc.id}`)).data.turn_mode === 'narrator', '開始後不能更改發言模式');
  nc = (await j('POST', `/api/characters/${wkey}/chats`, {})).data;
  ok(nc.turn_mode === 'turns', '沒有選擇時使用世界的預設');
  await j('PUT', `/api/bigworlds/${wid2}`, { data: { name: '星之鎮', members: [{ id }, { id: card2.id }] } });

  await j('DELETE', `/api/characters/${card2.id}`);
  r = await j('GET', `/api/bigworlds/${wid2}`);
  ev = await gen({ char_id: wkey, chat_id: wc.id, mode: 'normal', user_message: '角色被刪了' });
  ok(!ev.some(e => e.type === 'error') && !lastReq().messages[0].content.includes('蘿亞'), '成員角色被刪除後世界仍可對話');
  await j('DELETE', `/api/bigworlds/${wid2}`);
  ok((await j('GET', `/api/characters/${wkey}/chats/${wc.id}`)).status === 404 && (await j('GET', `/api/bigworlds/${wid2}`)).status === 404, '刪除世界連同對話');

  // 提示詞預覽
  r = await j('POST', '/api/prompt-preview', { char_id: id, chat_id: chatId });
  ok(r.data.messages && r.data.info.world_entries.length === 2, '提示詞預覽', JSON.stringify(r.data.info));

  // 匯出 PNG → 再匯入
  let res = await fetch(`${B}/api/characters/${id}/export?format=png`);
  const pngBuf = Buffer.from(await res.arrayBuffer());
  ok(res.status === 200 && pngBuf.subarray(1, 4).toString() === 'PNG', '匯出 PNG');
  const expName = decodeURIComponent((res.headers.get('content-disposition').match(/filename\*=UTF-8''(.+)$/) || [])[1] || '');
  ok(/^艾迪娜-\d{8}-\d{4}\.png$/.test(expName), '匯出的檔名：角色名-年月日-時分（24 小時制）', expName);
  const { readTextChunks, extractCard } = require(path.join(PROJ, 'lib/png.js'));
  const t = readTextChunks(pngBuf);
  ok(t.chara && t.ccv3, 'PNG 含 chara 與 ccv3');
  ok(extractCard(pngBuf).data.name === '艾迪娜', 'PNG 內資料正確');
  r = await j('POST', '/api/characters/import', pngBuf);
  ok(r.data.name === '艾迪娜', '重新匯入 PNG');
  const id2 = r.data.id;
  r = await j('GET', `/api/characters/${id2}`);
  ok(r.data.has_cover && !r.data.has_avatar, '匯入 PNG 後作為封面');
  res = await fetch(`${B}/api/characters/${id2}/avatar`);
  ok(res.status === 200 && res.headers.get('content-type') === 'image/png', '頭像可讀取');

  // 匯出 JSON
  res = await fetch(`${B}/api/characters/${id}/export?format=json`);
  const jc = await res.json();
  ok(jc.spec === 'chara_card_v3' && jc.data.name === '艾迪娜', '匯出 JSON (V3)');
  ok(/^艾迪娜-\d{8}-\d{4}\.json$/.test(decodeURIComponent((res.headers.get('content-disposition').match(/filename\*=UTF-8''(.+)$/) || [])[1] || '')), '匯出 JSON 的檔名也加上日期時間');

  // 建立角色（含頭像與內嵌世界書）
  r = await j('POST', '/api/characters', { data: { name: '測試角色', description: 'desc', first_mes: '嗨 {{user}}', alternate_greetings: ['備用 {{char}}'], character_book: { entries: [{ keys: ['貓'], content: 'EMBED_CAT', position: 'after_char' }] } }, avatar: 'data:image/png;base64,' + pngBuf.toString('base64') });
  const id3 = r.data.id;
  ok(r.status === 200 && id3, '建立新角色', JSON.stringify(r.data));
  r = await j('POST', `/api/characters/${id3}/chats`, { greeting: 1 });
  ok(r.data.messages[0].content === '備用 測試角色' && r.data.messages[0].swipes.length === 2, '選擇備用開場白');
  const chat3 = r.data.id;
  await gen({ char_id: id3, chat_id: chat3, mode: 'normal', user_message: '我養了一隻貓' });
  ok(lastReq().messages.map(m => m.content).join('\n').includes('EMBED_CAT'), '內嵌世界書觸發');
  r = await j('POST', '/api/characters', { data: { name: 'x' }, avatar: 'data:image/jpeg;base64,/9j/4AAQ' });
  ok(r.status === 400, '拒絕非 PNG 頭像');

  // 匯入 SillyTavern 世界書格式
  const st = { entries: { 0: { uid: 0, key: ['龍'], keysecondary: [], comment: '龍', content: 'ST_DRAGON', constant: false, selective: false, order: 100, position: 4, depth: 2, disable: false } } };
  r = await j('POST', '/api/worlds/import', Buffer.from(JSON.stringify(st)), { 'X-Filename': encodeURIComponent('龍之書.json') });
  const w2 = (await j('GET', `/api/worlds/${r.data.id}`)).data;
  ok(w2.name === '龍之書' && w2.entries[0].position === 'at_depth' && w2.entries[0].depth === 2 && w2.entries[0].keys[0] === '龍', '匯入 ST 世界書', JSON.stringify(w2));

  // 錯誤處理
  r = await j('POST', '/api/characters/import', Buffer.from('not a card'));
  ok(r.status === 400, '錯誤檔案回 400');
  // 格式錯誤的角色卡、世界書：回 400（不是伺服器錯誤），也不會建立空的資料
  for (const [what, body] of [['沒有名字的 JSON', JSON.stringify({ description: 'x' })], ['JSON 陣列', '[1,2]'], ['沒有角色資料的 PNG', require(path.join(PROJ, 'lib/png.js')).solidPng(4, 4, [1, 2, 3])]]) {
    r = await j('POST', '/api/characters/import', Buffer.isBuffer(body) ? body : Buffer.from(body));
    ok(r.status === 400 && r.data.error, `角色卡格式錯誤回 400：${what}`, `${r.status} ${r.data.error}`);
  }
  const wbCount = (await j('GET', '/api/worlds')).data.length;
  for (const body of ['[1,2]', '{}', '"text"', JSON.stringify({ entries: [] })]) {
    r = await j('POST', '/api/worlds/import', Buffer.from(body));
    ok(r.status === 400, '世界書沒有任何條目：拒絕匯入 ' + body, r.status);
  }
  ok((await j('GET', '/api/worlds')).data.length === wbCount, '拒絕匯入時不會建立空的世界書');
  r = await j('GET', '/api/characters/..%2F..%2Fconfig');
  ok(r.status === 400 || r.status === 404, '路徑穿越被擋', r.status);
  res = await fetch(`${B}/../config.json`);
  ok(res.status === 404, '靜態檔案不外洩 config', res.status);
  // 格式錯誤的網址不能讓伺服器當掉（任何網頁都能送出這種請求）
  let bad = await rawReq('GET', '/%E0%A4%A');
  ok(bad.status === 400 && (await j('GET', '/api/settings')).status === 200, '格式錯誤的網址回傳 400，伺服器照常運作', bad.status);
  bad = await rawReq('GET', '/api/characters/%E0');
  ok(bad.status === 400 && (await j('GET', '/api/settings')).status === 200, 'API 網址格式錯誤也一樣', bad.status);
  r = await j('POST', '/api/worlds', { name: '格式測試' });
  const bad3 = await j('PUT', `/api/worlds/${r.data.id}`, 'not a book');
  ok(bad3.status === 400, '世界書格式錯誤回傳 400', bad3.status);
  await j('DELETE', `/api/worlds/${r.data.id}`);
  const wbTrash = path.join(TD, 'trash', 'worlds');
  ok(!fs.existsSync(path.join(TD, 'worlds', r.data.id + '.json')) && fs.existsSync(wbTrash) && fs.readdirSync(wbTrash).some(f => f.startsWith(r.data.id) && f.endsWith('.json')), '刪除世界書：移到 userdata/trash/worlds');

  // 刪除
  r = await j('DELETE', `/api/characters/${id2}`);
  ok((await j('GET', `/api/characters/${id2}`)).status === 404, '刪除角色');
  r = await j('GET', '/api/characters');
  ok(r.data.length === 2, '角色列表', r.data.length);

  // Claude 訊息轉換
  const { toClaudeMessages } = require(path.join(PROJ, 'lib/providers.js'));
  const cm = toClaudeMessages([{ role: 'system', content: 'S' }, { role: 'assistant', content: 'hi' }, { role: 'user', content: 'u' }, { role: 'system', content: 'note' }]);
  ok(cm.system === 'S' && cm.messages[0].role === 'user' && cm.messages.at(-1).role === 'user' && cm.messages.length === 3, 'Claude 訊息轉換', JSON.stringify(cm));
  // Claude 串流：送出一段文字後就停住（不再有任何事件）→ 超過閒置時間自動中斷，已產生的內容保留在錯誤裡的提示中
  {
    const { streamAnthropic } = require(path.join(PROJ, 'lib/providers.js'));
    const sdkPath = require.resolve('@anthropic-ai/sdk', { paths: [path.join(PROJ, 'lib')] });
    const realSdk = require.cache[sdkPath];
    let mode = 'hang';
    const sent = [];
    class FakeSDK {
      constructor() {
        this.messages = { stream: (params, { signal }) => ({
          async *[Symbol.asyncIterator]() {
            sent.push(structuredClone({ thinking: params.thinking, output_config: params.output_config }));
            // 模擬不能關閉思考的模型
            if (mode === 'nodisable' && params.thinking && params.thinking.type !== 'adaptive')
              throw Object.assign(new Error(`"thinking.type.${params.thinking.type}" is not supported for this model`), { status: 400 });
            if (mode === 'think') yield { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: '先想想' } };
            yield { type: 'content_block_delta', delta: { type: 'text_delta', text: '一半' } };
            if (mode !== 'hang') return;
            await new Promise((_, rej) => signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
          },
          finalMessage: async () => ({ stop_reason: 'end_turn', model: 'fake', usage: { input_tokens: 1, output_tokens: 1 } }),
        }) };
      }
    }
    require.cache[sdkPath] = { id: sdkPath, filename: sdkPath, loaded: true, exports: FakeSDK };
    const oldKey = process.env.ANTHROPIC_API_KEY, oldIdle = process.env.TAVERN_STREAM_IDLE_MS;
    process.env.ANTHROPIC_API_KEY = 'fake'; process.env.TAVERN_STREAM_IDLE_MS = '300';
    const settings = { max_tokens: 100, anthropic: { model: 'fake-model' } };
    let got = '', err = null; const t0 = Date.now();
    try { await streamAnthropic({ settings, messages: [{ role: 'user', content: 'hi' }], onText: t => (got += t) }); } catch (e) { err = e; }
    ok(err && /5 分鐘沒有送出新內容/.test(err.message) && got === '一半' && err.retryable === false && Date.now() - t0 < 5000, 'Claude 串流停住：超過閒置時間自動中斷（已有內容時不重試）', err && err.message);
    const ac = new AbortController(); err = null;
    const p = streamAnthropic({ settings, messages: [{ role: 'user', content: 'hi' }], signal: ac.signal, onText: () => {} }).catch(e => (err = e));
    setTimeout(() => ac.abort(), 50); await p;
    ok(err && err.name === 'AbortError' && !/5 分鐘/.test(err.message), 'Claude 串流：按「停止」照樣中止，不會被當成逾時', err && err.message);
    mode = 'ok';
    const done = await streamAnthropic({ settings, messages: [{ role: 'user', content: 'hi' }], onText: () => {} });
    ok(done.text === '一半' && done.stop_reason === 'end_turn', 'Claude 串流：正常結束不受影響');
    ok(!sent.at(-1).thinking, 'Claude：沒指定思考時不送 thinking（模型預設）');
    // 開啟思考：新模型用 adaptive 並要求顯示思考摘要；思考內容另外回傳
    mode = 'think'; let thought = '';
    const on = await streamAnthropic({ settings: { max_tokens: 8000, anthropic: { model: 'claude-opus-5-5', thinking: 'on', effort: 'high' } },
      messages: [{ role: 'user', content: 'hi' }], onText: () => {}, onReasoning: t => (thought += t) });
    ok(sent.at(-1).thinking?.type === 'adaptive' && sent.at(-1).thinking.display === 'summarized' && sent.at(-1).output_config?.effort === 'high'
      && on.reasoning === '先想想' && thought === '先想想' && on.text === '一半', 'Claude 開啟思考：adaptive＋effort，思考內容會顯示', JSON.stringify(sent.at(-1)));
    // 舊模型：改用思考預算，而且預算一定小於回應上限
    const { claudeThinkPlans } = require(path.join(PROJ, 'lib/providers.js'));
    const old = claudeThinkPlans({ model: 'claude-sonnet-4-5', thinking: 'on', effort: 'high' }, 4096)[0];
    ok(old.thinking.type === 'enabled' && old.thinking.budget_tokens === 3072 && !old.effort, 'Claude 舊模型：用思考預算（小於回應上限）', JSON.stringify(old));
    ok(!claudeThinkPlans({ model: 'claude-sonnet-4-5', thinking: 'on' }, 1500)[0].thinking, 'Claude 舊模型：回應上限太小時不開思考');
    // 關閉思考：模型不接受 disabled／between_tools 時，自動改成不送 thinking、effort 調到最低，並記住
    mode = 'nodisable'; sent.length = 0;
    const offSet = { max_tokens: 4000, anthropic: { model: 'claude-opus-5-5', thinking: 'off', effort: 'high' } };
    const off = await streamAnthropic({ settings: offSet, messages: [{ role: 'user', content: 'hi' }], onText: () => {} });
    ok(off.text === '一半' && sent.length === 3 && sent[0].thinking.type === 'disabled' && sent[1].thinking.type === 'between_tools'
      && !sent[2].thinking && sent[2].output_config.effort === 'low', 'Claude 關閉思考被拒絕：依序換寫法，最後改用最低 effort', JSON.stringify(sent));
    sent.length = 0;
    await streamAnthropic({ settings: offSet, messages: [{ role: 'user', content: 'hi' }], onText: () => {} });
    ok(sent.length === 1 && !sent[0].thinking, 'Claude：記住這個模型能用的寫法，下次不再試錯');
    if (realSdk) require.cache[sdkPath] = realSdk; else delete require.cache[sdkPath];
    if (oldKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = oldKey;
    if (oldIdle === undefined) delete process.env.TAVERN_STREAM_IDLE_MS; else process.env.TAVERN_STREAM_IDLE_MS = oldIdle;
  }

  // ===== 清空聊天：開場白依角色卡目前的內容重新帶入 =====
  {
    const gc = (await j('POST', '/api/characters', { data: { name: '開場白測試', first_mes: '你好 {{user}}', alternate_greetings: ['備用開場 B'] } })).data;
    const gchat = (await j('POST', `/api/characters/${gc.id}/chats`, { greeting: 1 })).data;
    // 在對話裡把開場白改掉、再加幾則訊息
    await j('PUT', `/api/characters/${gc.id}/chats/${gchat.id}`, { messages: [{ ...gchat.messages[0], content: '被改掉的開場白' }, { role: 'user', content: '嗨' }] });
    await j('PUT', `/api/characters/${gc.id}/chats/${gchat.id}`, { user_name: '小明' });
    r = await j('GET', `/api/characters/${gc.id}/chats/${gchat.id}/opening?greeting=1`);
    ok(r.status === 200 && r.data.length === 1 && r.data[0].content === '備用開場 B' && r.data[0].swipe_id === 1 && r.data[0].greeting && r.data[0].swipes[0] === '你好 小明',
      '清空聊天：依角色卡目前的開場白重新帶入（沿用原本選的版本；{{user}} 用這段對話的名字）', JSON.stringify(r.data));
    const gcard = (await j('GET', `/api/characters/${gc.id}`)).data.data;
    await j('PUT', `/api/characters/${gc.id}`, { data: { ...gcard, first_mes: '新的開場白', alternate_greetings: [] } });
    r = await j('GET', `/api/characters/${gc.id}/chats/${gchat.id}/opening?greeting=1`);
    ok(r.data.length === 1 && r.data[0].content === '新的開場白' && r.data[0].swipe_id === 0, '角色卡改過開場白：帶入新的；原本選的版本不在了就用第一個', JSON.stringify(r.data));
    const gchat2 = (await j('POST', `/api/characters/${gc.id}/chats`, {})).data;
    ok(gchat.title === '開場白測試' && gchat2.title === '開場白測試', '同一個角色開新對話：名稱維持角色名稱，不加編號', gchat2.title);
    await j('DELETE', `/api/characters/${gc.id}`);
  }

  // ===== 角色卡的多則開場白：旁白、{{user}} 的台詞（結構存在 extensions，first_mes 存合併後的文字） =====
  {
    const blocks = [
      [{ speaker: 'narrator', content: '霧起了。' }, { speaker: 'char', content: '{{char}}：歡迎' }, { speaker: 'user', content: '我是 {{user}}' }],
      [{ speaker: 'char', content: '備用一則' }],
    ];
    const flat = b => b.map(o => (o.speaker === 'user' ? `{{user}}：${o.content}` : o.content)).join('\n\n');
    const mc = (await j('POST', '/api/characters', { data: { name: '多則開場', first_mes: flat(blocks[0]), alternate_greetings: [flat(blocks[1])], extensions: { ai_tavern_openings: blocks } } })).data;
    const m0 = (await j('POST', `/api/characters/${mc.id}/chats`, { greeting: 0 })).data;
    ok(m0.messages.length === 3 && m0.messages[0].speaker === 'narrator' && m0.messages[0].role === 'assistant' && m0.messages[0].greeting_idx === 0
      && m0.messages[1].content === '多則開場：歡迎' && !m0.messages[1].speaker && m0.messages[2].role === 'user' && m0.messages[2].content === '我是 旅人'
      && m0.messages.every(m => m.greeting), '多則開場白：旁白、角色、你各自一則訊息（巨集替換）', JSON.stringify(m0.messages));
    const m1 = (await j('POST', `/api/characters/${mc.id}/chats`, { greeting: 1 })).data;
    ok(m1.messages.length === 1 && m1.messages[0].content === '備用一則' && m1.messages[0].greeting_idx === 1, '選備用開場白：只帶入那一個，記下是第幾個', JSON.stringify(m1.messages));
    r = await j('GET', `/api/characters/${mc.id}/chats/${m1.id}/opening?greeting=1`);
    ok(r.data.length === 1 && r.data[0].content === '備用一則', '清空聊天：沿用原本選的開場白');
    const exp = await fetch(`${B}/api/characters/${mc.id}/export?format=json`).then(x => x.json());
    ok(exp.data.first_mes === flat(blocks[0]) && exp.data.extensions.ai_tavern_openings.length === 2, '匯出：first_mes 是合併後的文字，結構保留在 extensions');
    // 在別的程式改過開場白（合併後的文字對不上）：忽略結構，改用文字
    const card = (await j('GET', `/api/characters/${mc.id}`)).data.data;
    await j('PUT', `/api/characters/${mc.id}`, { data: { ...card, first_mes: '別的程式改過的開場白' } });
    const m2 = (await j('POST', `/api/characters/${mc.id}/chats`, {})).data;
    ok(m2.messages.length === 1 && m2.messages[0].content === '別的程式改過的開場白' && m2.messages[0].swipes.length === 2, '開場白在別處被改過：改用文字（一般的開場白）', JSON.stringify(m2.messages));
    await j('DELETE', `/api/characters/${mc.id}`);
  }

  // ===== 大世界：整理角色卡規則（AI 把共用規則移到世界提示詞） =====
  {
    const orgChar = (await j('POST', '/api/characters', { data: { name: '規則測試', system_prompt: 'ROA_SYS 規則' } })).data;
    const card2 = { id: orgChar.id };
    const orgBody = (extra = {}) => ({ world_prompt: '世界原本的規則', members: [{ id: card2.id, sys_mode: 'full' }, { id, sys_mode: 'custom', sys_custom: '自訂的規則 B' }, { id: 'nope', sys_mode: 'full' }], ...extra });
    r = await j('POST', '/api/bigworlds/organize-rules', orgBody({ estimate_only: true }));
    ok(r.status === 200 && r.data.problem === '' && r.data.members.length === 2 && r.data.members[0].name === '規則測試' && r.data.input_tokens > 0,
      '整理角色卡規則：預估（本機模型不需要金鑰；不存在的角色略過）', JSON.stringify(r.data));
    const prevProvider = (await j('GET', '/api/settings')).data.settings.provider;
    await j('PUT', '/api/settings', { provider: 'anthropic' });
    r = await j('POST', '/api/bigworlds/organize-rules', orgBody({ estimate_only: true }));
    ok(r.data.problem === '尚未設定 API 金鑰', '整理角色卡規則：沒有金鑰時回報原因（畫面上提醒先設定 API）', JSON.stringify(r.data));
    r = await j('POST', '/api/bigworlds/organize-rules', orgBody());
    ok(r.status === 400 && /API 金鑰/.test(r.data.error), '沒有金鑰時不會呼叫 AI');
    await j('PUT', '/api/settings', { provider: prevProvider });
    r = await j('POST', '/api/bigworlds/organize-rules', orgBody());
    const sent = JSON.parse(fs.readFileSync(path.join(LOGDIR, 'last-request.json'), 'utf8'));
    const sentUser = sent.messages.at(-1).content;
    ok(r.status === 200 && r.data.shared === '不要替 {{user}} 說話或決定行動。' && JSON.stringify(r.data.conflicts) === '["回應長度要求不同"]'
      && r.data.results.length === 2 && r.data.results[0].keep === 'M1_KEEP 說話帶口癖\n第二條規則' && r.data.results[0].original.includes('ROA_SYS')
      && r.data.results[1].keep === null && r.data.results[1].original === '自訂的規則 B',
      '整理角色卡規則：解析 AI 的結果（容許多餘文字；沒回傳的角色保留原本內容）', JSON.stringify(r.data).slice(0, 400));
    ok(sentUser.includes('世界原本的規則') && sentUser.includes('ROA_SYS') && sentUser.includes('自訂的規則 B'), '送出世界提示詞與每位角色目前套用的規則');
    const stNow = (await j('GET', '/api/settings')).data.settings;
    ok(sentUser.includes('[主要系統提示]\n' + stNow.main_prompt.trim()) && sentUser.includes('[大世界系統提示]\n' + stNow.world_prompt.trim()),
      '也送出主要系統提示與大世界系統提示（已經寫在裡面的規則不會重複放）');
    r = await j('POST', '/api/bigworlds/organize-rules', { world_prompt: '', members: [{ id: card2.id, sys_mode: 'none' }] });
    ok(r.status === 400 && /沒有需要整理/.test(r.data.error), '「不套用」的角色不整理；沒有規則時不呼叫 AI');
    await j('PUT', '/api/settings', { openai: { model: 'badjson' } });
    r = await j('POST', '/api/bigworlds/organize-rules', orgBody());
    ok(r.status === 502 && /看不懂/.test(r.data.error), 'AI 回傳看不懂的內容：清楚的錯誤訊息');
    ok(fs.readFileSync(path.join(path.dirname(process.env.TAVERN_WINDOW_FILE), 'organize-last.txt'), 'utf8').includes('我整理不出來'), '最近一次的原始回覆存在 data/organize-last.txt（方便查原因）');
    await j('PUT', '/api/settings', { openai: { model: 'jsonorg' } });
    r = await j('POST', '/api/bigworlds/organize-rules', orgBody());
    ok(r.status === 200 && r.data.shared === '不要替 {{user}} 說話。\n保持角色。' && r.data.results[0].keep === 'M1_JSON\n第二行', '模型回 JSON 且字串裡直接換行：照樣讀得懂', JSON.stringify(r.data).slice(0, 300));
    ok(r.data.results.every(x => x.keep !== null) ? !fs.existsSync(path.join(path.dirname(process.env.TAVERN_WINDOW_FILE), 'organize-last.txt')) : true,
      '整理成功（每位角色都有結果）：不留 organize-last.txt（裡面是角色設定與劇情）');
    await j('PUT', '/api/settings', { openai: { model: 'thinkorg' } });
    r = await j('POST', '/api/bigworlds/organize-rules', orgBody());
    ok(r.status === 502 && /只輸出了思考內容/.test(r.data.error), '只想完、沒寫出結果（用完回應長度）：說明原因與調整方式', r.data.error);
    // 使用者關掉預覽（取消請求）：伺服器要中止對 AI 的呼叫，不再白白消耗 token
    await j('PUT', '/api/settings', { openai: { model: 'sloworg' } });
    const slowLog = path.join(LOGDIR, 'sloworg.log');
    const orgAc = new AbortController();
    const orgReq = fetch(B + '/api/bigworlds/organize-rules', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(orgBody()), signal: orgAc.signal }).catch(() => null);
    await new Promise(res => setTimeout(res, 800));
    orgAc.abort(); await orgReq;
    await new Promise(res => setTimeout(res, 500));
    const slowNote = fs.existsSync(slowLog) ? fs.readFileSync(slowLog, 'utf8') : '';
    ok(slowNote.includes('aborted') && !slowNote.includes('done'), '取消整理角色卡規則：伺服器立刻中止 AI 呼叫', JSON.stringify(slowNote));
    const srvLog = process.env.SERVER_LOG && fs.existsSync(process.env.SERVER_LOG) ? fs.readFileSync(process.env.SERVER_LOG, 'utf8') : '';
    ok(process.env.SERVER_LOG && !/AbortError|This operation was aborted/.test(srvLog), '取消整理是正常操作：伺服器記錄不印錯誤堆疊', srvLog.slice(-300));
    await j('PUT', '/api/settings', { openai: { model: 'mock-a' } });
    // 世界書的掃描深度與 Token 預算：照填的數字（以前最少固定 4 則／2048，設小沒有效果）
    {
      const { scanWorldInfo } = require(path.join(PROJ, 'lib/prompt.js'));
      const hist = ['提到魔法學院', '其他', '其他', '現在'].map(content => ({ role: 'user', content }));
      const entry = { keys: ['魔法學院'], content: '學院設定' };
      const bookOf = (o = {}) => ({ name: 'B', entries: [entry], ...o });
      ok(scanWorldInfo([bookOf({ scan_depth: 2 })], hist).length === 0 && scanWorldInfo([bookOf({ scan_depth: 4 })], hist).length === 1, '世界書掃描深度設 2：只看最近 2 則（不再固定至少 4 則）');
      ok(scanWorldInfo([bookOf({ scan_depth: 2 }), bookOf({ scan_depth: 5, entries: [] })], hist).length === 1, '好幾本世界書：掃描深度取最大的');
      ok(scanWorldInfo([bookOf({})], hist).length === 1, '沒填掃描深度：預設 4 則');
      const mid = n => ({ keys: ['現在'], content: '中'.repeat(n), insertion_order: 1 }), hi = { keys: ['現在'], content: '短', insertion_order: 9 };
      const lenOf = r => JSON.stringify(r.map(e => e.content.length));
      let got = scanWorldInfo([bookOf({ token_budget: 1500, entries: [mid(1200), hi] })], hist);
      ok(got.length === 2, 'Token 預算 1500：放得下 1200 的條目', lenOf(got));
      got = scanWorldInfo([bookOf({ token_budget: 1100, entries: [mid(1200), hi] })], hist);
      ok(got.length === 1 && got[0].content === hi.content, 'Token 預算照填的數字：超過時保留排序大的、太長的條目略過', lenOf(got));
      got = scanWorldInfo([bookOf({ token_budget: 100, entries: [mid(600), hi] })], hist);
      ok(got.length === 2, 'Token 預算低於 1024（舊資料、匯入）：以 1024 計算，一般條目不會全部失效', lenOf(got));
      // 遞迴：各本照自己的設定，條目可個別排除
      const names = r => r.map(e => e.content).sort().join(',');
      const kingdom = { keys: ['魔法學院'], content: '學院位於王都' }, capital = { keys: ['王都'], content: '王都很大' };
      ok(names(scanWorldInfo([bookOf({ recursive_scanning: true, entries: [kingdom, capital] })], hist)) === '學院位於王都,王都很大', '遞迴掃描：條目內容帶出其他條目');
      ok(names(scanWorldInfo([bookOf({ recursive_scanning: false, entries: [kingdom, capital] })], hist)) === '學院位於王都', '沒開遞迴：只看聊天訊息');
      ok(names(scanWorldInfo([bookOf({ recursive_scanning: true, entries: [kingdom, { ...capital, exclude_recursion: true }] })], hist)) === '學院位於王都', '條目設「不會被遞迴觸發」');
      ok(names(scanWorldInfo([bookOf({ recursive_scanning: true, entries: [{ ...kingdom, prevent_recursion: true }, capital] })], hist)) === '學院位於王都', '條目設「內容不觸發其他條目」');
      ok(names(scanWorldInfo([bookOf({ recursive_scanning: false, entries: [kingdom] }), { name: 'C', recursive_scanning: true, entries: [capital] }], hist)) === '學院位於王都,王都很大'
        && names(scanWorldInfo([bookOf({ recursive_scanning: true, entries: [kingdom] }), { name: 'C', recursive_scanning: false, entries: [capital] }], hist)) === '學院位於王都',
        '多本世界書：遞迴各本照自己的設定（沒開的那本只被聊天訊息觸發）');
      const { normalizeBook, toV2 } = require(path.join(PROJ, 'lib/cards.js'));
      const nb = normalizeBook({ entries: { 0: { key: ['a'], content: 'x', excludeRecursion: true }, 1: { keys: ['b'], content: 'y', extensions: { prevent_recursion: true } } } });
      ok(nb.entries[0].exclude_recursion && !nb.entries[0].prevent_recursion && nb.entries[1].prevent_recursion, '匯入 SillyTavern 的遞迴設定');
      ok(toV2({ name: 'x', character_book: nb }).data.character_book.entries[1].extensions.prevent_recursion === true, '匯出時遞迴設定寫進條目的 extensions');
      // 正規表示式關鍵字：會災難性回溯的寫法不比對（不會卡住伺服器），一般的照常觸發
      const reBook = { name: 'R', entries: [{ keys: ['/^(a+)+$/'], content: 'EVIL' }, { keys: ['/(\\w+\\s?)*$/'], content: 'EVIL2' }, { keys: ['/貓|狗/'], content: 'PET' }, { keys: ['/a{2,}/i'], content: 'AA' }] };
      const t0 = Date.now();
      const reHit = names(scanWorldInfo([reBook], [{ role: 'user', content: 'a'.repeat(40) + '! 有貓 AAA' }]));
      ok(Date.now() - t0 < 500 && reHit.includes('PET') && reHit.includes('AA') && !reHit.includes('EVIL'), '世界書的正規表示式：危險的寫法不比對、不會卡住；一般的照常觸發', `${Date.now() - t0}ms ${reHit}`);
      // 並排的 .*、a*a*a*b 這類擋不完的寫法：最多跑 50 毫秒就中止，之後也不再比對
      const slowBook = { name: 'S', entries: [{ keys: ['/.*.*.*.*z/'], content: 'SLOW1' }, { keys: ['/a*a*a*a*a*b/'], content: 'SLOW2' }, { keys: ['/貓/'], content: 'PET' }] };
      const t1 = Date.now();
      const slowHit = names(scanWorldInfo([slowBook], [{ role: 'user', content: 'a'.repeat(3000) + ' 貓' }]));
      const firstMs = Date.now() - t1, t2 = Date.now();
      scanWorldInfo([slowBook], [{ role: 'user', content: 'a'.repeat(3000) + ' 貓' }]);
      ok(slowHit === 'PET' && firstMs < 1000 && Date.now() - t2 < 50, '跑太久的正規表示式：中止並停用，下次直接略過', `${firstMs}ms / ${Date.now() - t2}ms ${slowHit}`);
      // 名字裡有 $ 符號：照原樣替換（不會被當成特殊替換語法）
      const { substitute } = require(path.join(PROJ, 'lib/prompt.js'));
      ok(substitute('{{char}}對{{user}}說', { char: 'A$&B', user: "$$錢$'" }) === "A$&B對$$錢$'說", '名字裡有 $ 符號時照原樣替換');
      const { buildWorldPrompt } = require(path.join(PROJ, 'lib/prompt.js'));
      const wp = buildWorldPrompt({ world: { name: '世界$&名', setting: '這裡是{{world}}', members: [] }, members: [], history: [{ role: 'user', content: 'hi' }], settings: { user_name: 'U', context_tokens: 8000, max_tokens: 100 }, books: [] });
      ok(JSON.stringify(wp.messages).includes('這裡是世界$&名'), '{{world}}：世界名稱裡有 $ 符號時照原樣替換');
      // 配角：導演標了（配角）的旁白保留一行、放在安排的位置、不佔角色名額；沒標的旁白照舊拿掉
      const { parsePlan, NARRATOR } = require(path.join(PROJ, 'lib/turns.js'));
      const pm = [{ id: 'a', card: { name: '蘿亞' } }, { id: 'b', card: { name: '艾迪娜' } }];
      let pp = parsePlan('在場：蘿亞、艾迪娜\n重點：市集\n1. 旁白：攤販招呼旅人買包子（配角）\n2. 蘿亞：回應攤販\n3. 艾迪娜：吐槽\n4. 旁白：另一個路人經過（配角）', pm, 2);
      ok(pp.steps.map(s => s.speaker).join() === `${NARRATOR},a,b` && pp.steps[0].npc && pp.steps[0].intent === '攤販招呼旅人買包子',
        '導演標了（配角）的旁白：保留一行、放在安排的位置、不佔角色名額（第二行配角旁白拿掉）', JSON.stringify(pp.steps));
      pp = parsePlan('在場：蘿亞\n重點：x\n1. 蘿亞：說話\n2. 旁白：收尾', pm, 2);
      ok(pp.steps.map(s => s.speaker).join() === 'a', '沒標（配角）的旁白：有角色發言時照舊拿掉');
      pp = parsePlan('在場：無\n重點：x\n1. 旁白：描寫空蕩的街道', pm, 2);
      ok(pp.steps.length === 1 && pp.steps[0].speaker === NARRATOR, '沒有角色在場：照舊由旁白描寫場景');
      const { DEFAULT_SETTINGS } = require(path.join(PROJ, 'lib/storage.js'));
      ok(DEFAULT_SETTINGS.world_prompt.includes('【配角】') && DEFAULT_SETTINGS.world_prompt.includes('配角稱呼：「台詞」'), '大世界系統提示的預設值有配角的規則');
      // Temperature 預設改成 0.7：已經有 settings.json、又沒存 temperature 的舊資料，維持原本的 0.9
      {
        const store = require(path.join(PROJ, 'lib/storage.js'));
        const SF = path.join(TD, 'settings.json'), orig = fs.readFileSync(SF, 'utf8');
        // 模擬舊版的資料：沒有 temperature、max_tokens，也還沒處理過
        const raw = JSON.parse(orig); delete raw.temperature; delete raw.max_tokens; delete raw.context_tokens; delete raw.pinned_defaults;
        fs.writeFileSync(SF, JSON.stringify(raw));
        const pinned = store.pinChangedDefaults();
        const after = JSON.parse(fs.readFileSync(SF, 'utf8'));
        ok(DEFAULT_SETTINGS.temperature === 0.7 && DEFAULT_SETTINGS.max_tokens === 8192 && pinned.includes('temperature') && pinned.includes('max_tokens')
          && after.temperature === 0.9 && after.max_tokens === 4096, '預設 Temperature 0.7、最大回應 8192；舊資料沒存這些值時保留原本的 0.9、4096', JSON.stringify(after.pinned_defaults));
        ok(DEFAULT_SETTINGS.context_tokens === 64000 && pinned.includes('context_tokens') && after.context_tokens === 32000, '預設上下文長度 64000；舊資料沒存時保留原本的 32000');
        ok(store.pinChangedDefaults().length === 0, '已經處理過就不再改動');
        // 之後自己改回新的預設（不會存進設定檔）：下次啟動不會又被改回舊值
        const reset = JSON.parse(fs.readFileSync(SF, 'utf8')); delete reset.temperature;
        fs.writeFileSync(SF, JSON.stringify(reset));
        ok(store.pinChangedDefaults().length === 0 && !('temperature' in JSON.parse(fs.readFileSync(SF, 'utf8'))), '自己改回新的預設後，不會又被改回舊值');
        fs.writeFileSync(SF, orig);
      }
    }
    // 分段格式的各種寫法
    const { parseResult } = require(path.join(PROJ, 'lib/organize.js'));
    const pr = parseResult('### [共用規則]\n（無）\n**【M1】** 只有一行\n[M2]\n- A\n- B\n【衝突】\n（無）', ['M1', 'M2']);
    ok(pr.shared === '' && pr.keep.M1 === '只有一行' && pr.keep.M2 === '- A\n- B' && pr.conflicts.length === 0, '分段格式：容許 [ ]、###、粗體、同一行內文與「（無）」', JSON.stringify(pr));
  }

  // ===== 模型設定檔 =====
  const authLog = () => fs.readFileSync(path.join(LOGDIR, 'last-auth.txt'), 'utf8');
  // 一定有一個使用中的設定檔：啟動時自動用目前的設定建立；設定 API 不能改成「不使用設定檔」
  ok(!!(await j('GET', '/api/profiles')).data.active, '一開始就有使用中的模型設定檔');
  await j('PUT', '/api/settings', { active_profile: null });
  ok(!!(await j('GET', '/api/profiles')).data.active, '設定 API 不能改成不使用設定檔');
  await j('PUT', '/api/settings', { provider: 'openai', openai: { base_url: MOCK + '/v1', model: 'mock-a' }, temperature: 0.9 });
  await j('PUT', '/api/keys', { provider: 'openai', api_key: 'KEY_PROFILE_A' });
  r = await j('POST', '/api/profiles', { name: '平台A' });
  const pA = r.data.id;
  ok(r.data.active === pA && r.data.profiles.some(p => p.id === pA && p.name === '平台A' && p.model === 'mock-a' && p.has_key), '另存新設定檔（含金鑰）並設為使用中', JSON.stringify(r.data));
  // 用畫面上還沒儲存的內容另存新設定檔：直接放進新設定檔，原本的平台A不會被改到
  r = await j('POST', '/api/profiles', { name: '平台B', fields: { openai: { model: 'mock-b' }, context_tokens: 16000 }, key: 'KEY_PROFILE_B' });
  const pB = r.data.id;
  ok(r.data.active === pB && r.data.profiles.find(p => p.id === pA).model === 'mock-a' && r.data.profiles.find(p => p.id === pB).model === 'mock-b', '另存新設定檔（畫面上的內容）：切換過去，原本的設定檔不變', JSON.stringify(r.data.profiles.map(p => [p.name, p.model])));
  r = await j('POST', '/api/profiles', { name: 'bad', fields: { temperature: 9 } });
  ok(r.status === 400, '新設定檔的參數超出範圍：拒絕');
  r = await j('POST', '/api/profiles', { name: 'bad', fields: { retry_max: 2.5 } });
  ok(r.status === 400, '新設定檔的整數欄位是小數：拒絕（和設定 API 一致）', r.status);
  r = await j('POST', `/api/profiles/${pA}/apply`);
  ok(r.data.settings.openai.model === 'mock-a' && r.data.settings.context_tokens === 64000 && r.data.active === pA, '切換設定檔：模型與生成參數一起切換', JSON.stringify({ m: r.data.settings.openai.model, c: r.data.settings.context_tokens }));
  await j('GET', '/api/models');
  ok(authLog().endsWith('Bearer KEY_PROFILE_A'), '切換設定檔：金鑰也換成它存的那一把');
  await j('PUT', '/api/settings', { temperature: 0.55 }); // 使用中的設定檔跟著更新
  await j('PUT', '/api/keys', { provider: 'openai', api_key: 'KEY_PROFILE_A2' });
  await j('POST', `/api/profiles/${pB}/apply`);
  await j('GET', '/api/models');
  ok(authLog().endsWith('Bearer KEY_PROFILE_B'), '切到另一個設定檔用它自己的金鑰');
  r = await j('POST', `/api/profiles/${pA}/apply`);
  await j('GET', '/api/models');
  ok(r.data.settings.temperature === 0.55 && authLog().endsWith('Bearer KEY_PROFILE_A2'), '使用中的設定檔在儲存設定、更新金鑰時一起更新');
  const pubText = JSON.stringify((await j('GET', '/api/settings')).data) + JSON.stringify((await j('GET', '/api/profiles')).data);
  ok(!pubText.includes('KEY_PROFILE'), '設定檔的金鑰不會回傳給瀏覽器');
  ok(!fs.readFileSync(path.join(TD, 'settings.json'), 'utf8').includes('KEY_PROFILE'), '金鑰不寫進 settings.json');
  r = await j('PUT', `/api/profiles/${pB}`, { name: '平台B改名' });
  ok(r.data.profiles.find(p => p.id === pB).name === '平台B改名', '設定檔重新命名');
  r = await j('DELETE', `/api/profiles/${pA}`);
  const nextActive = r.data.profiles.find(p => p.id === r.data.active);
  ok(r.data.active && r.data.active !== pA && nextActive && (await j('GET', '/api/settings')).data.settings.openai.model === nextActive.model, '刪除使用中的設定檔：切換到清單裡的另一個', JSON.stringify(r.data.active));
  // 刪到一個都不剩：用目前的設定重新建立一個
  for (const p of r.data.profiles) await j('DELETE', `/api/profiles/${p.id}`);
  r = await j('GET', '/api/profiles');
  ok(r.data.profiles.length === 1 && r.data.active === r.data.profiles[0].id, '設定檔刪光時，自動用目前的設定建立一個', JSON.stringify(r.data));
  r = await j('POST', '/api/profiles/nope/apply');
  ok(r.status === 404, '套用不存在的設定檔回傳 404');
  await j('PUT', '/api/settings', { openai: { model: 'mock-a' }, temperature: 0.9, context_tokens: 32000 });
  await j('PUT', '/api/keys', { provider: 'openai', api_key: '' });

  // ===== 金鑰：設定頁按「顯示」時才讀取 =====
  await j('PUT', '/api/keys', { provider: 'openai', api_key: 'SHOW_ME_KEY' });
  r = await j('GET', '/api/keys/openai');
  ok(r.status === 200 && r.data.key === 'SHOW_ME_KEY' && r.data.source === 'config', '顯示金鑰：讀得到已儲存的金鑰', JSON.stringify(r.data));
  ok((await j('GET', '/api/keys/nope')).status === 400, '顯示金鑰：未知的供應商回傳 400');
  sq = await rawReq('GET', '/api/keys/openai', { Host: hostHdr, 'Sec-Fetch-Site': 'cross-site' });
  ok(sq.status === 403 && !sq.text.includes('SHOW_ME_KEY'), '顯示金鑰：其他網站讀不到', sq.status);
  sq = await rawReq('GET', '/api/keys/openai', { Host: 'evil.example:' + new URL(B).port });
  ok(sq.status === 403, '顯示金鑰：DNS rebinding 讀不到', sq.status);
  await j('PUT', '/api/keys', { provider: 'openai', api_key: '' });
  r = await j('GET', '/api/keys/openai');
  ok(r.data.key === '' && r.data.source === 'none', '沒有金鑰時回傳空白');

  // ===== Gemini 原生 API：安全審查只把色情類別設為 OFF =====
  {
    await j('PUT', '/api/settings', { provider: 'gemini', gemini: { model: 'gemini-mock', reasoning_effort: '' }, active_profile: null });
    await j('PUT', '/api/keys', { provider: 'gemini', api_key: 'GM_TEST_KEY' });
    r = await j('GET', '/api/models');
    ok(JSON.stringify(r.data.models) === '["gemini-mock"]', 'Gemini：用原生 API 取得模型清單（只留可對話的）', JSON.stringify(r.data));
    const gchat = (await j('POST', `/api/characters/${id}/chats`, {})).data.id;
    const gLast = () => JSON.parse(fs.readFileSync(path.join(LOGDIR, 'gemini-request.json'), 'utf8'));
    let gev = await gen({ char_id: id, chat_id: gchat, mode: 'normal', user_message: '你好' });
    let gdone = gev.find(e => e.type === 'done');
    const greq = gLast();
    ok(gev.filter(e => e.type === 'text').map(e => e.text).join('') === '雙子星回覆', 'Gemini：串流文字完整', JSON.stringify(gev.find(e => e.type === 'error')));
    const cats = greq.body.safetySettings.map(s => s.category).sort().join();
    ok(cats === 'HARM_CATEGORY_DANGEROUS_CONTENT,HARM_CATEGORY_HARASSMENT,HARM_CATEGORY_HATE_SPEECH,HARM_CATEGORY_SEXUALLY_EXPLICIT'
      && greq.body.safetySettings.every(s => s.threshold === 'OFF'), 'Gemini：四個安全審查類別都設為 OFF（不送公民誠信）', JSON.stringify(greq.body.safetySettings));
    ok(greq.key === 'GM_TEST_KEY' && !greq.url.includes('GM_TEST_KEY'), 'Gemini：金鑰放在標頭，不放網址');
    ok(greq.body.systemInstruction?.parts[0].text.includes('艾迪娜') && greq.body.contents[0].role === 'user' && greq.body.contents.some(c => c.role === 'model')
      && greq.body.contents.at(-1).parts[0].text.includes('你好'), 'Gemini：系統提示放在 systemInstruction，對話用 user／model', JSON.stringify(greq.body.contents.map(c => c.role)));
    ok(greq.body.generationConfig.maxOutputTokens > 0 && greq.body.generationConfig.thinkingConfig?.includeThoughts === true && !('thinkingLevel' in greq.body.generationConfig.thinkingConfig),
      'Gemini：生成參數與思考設定（沒指定思考程度就不送）', JSON.stringify(greq.body.generationConfig));
    const gmsg = gdone?.chat.messages_tail.at(-1);
    ok(gmsg?.reasoning === 'GEM_THOUGHT' && gmsg.content === '雙子星回覆', 'Gemini：思考內容另外存，不混進回覆', JSON.stringify(gmsg));
    // 思考程度：Gemini 3 以後用 thinkingLevel；不支援思考的模型自動拿掉思考設定重試
    await j('PUT', '/api/settings', { gemini: { model: 'gemini-mock', reasoning_effort: 'high' } });
    await gen({ char_id: id, chat_id: gchat, mode: 'normal', user_message: '思考一下' });
    ok(gLast().body.generationConfig.thinkingConfig?.thinkingLevel === 'high', 'Gemini：思考程度送 thinkingLevel');
    await j('PUT', '/api/settings', { gemini: { model: 'gemini-nothink', reasoning_effort: 'high' } });
    gev = await gen({ char_id: id, chat_id: gchat, mode: 'normal', user_message: '不會思考' });
    ok(gev.some(e => e.type === 'done') && !gLast().body.generationConfig.thinkingConfig, 'Gemini：模型不支援思考時自動拿掉思考設定重試', JSON.stringify(gev.find(e => e.type === 'error')));
    // 被擋下：顯示是哪一類
    await j('PUT', '/api/settings', { gemini: { model: 'gemini-blocked', reasoning_effort: '' } });
    gev = await gen({ char_id: id, chat_id: gchat, mode: 'normal', user_message: '被擋' });
    const gerr = gev.find(e => e.type === 'error');
    ok(gerr && gerr.error.includes('安全審查') && gerr.error.includes('騷擾') && gerr.error.includes('送出的內容'), 'Gemini：被擋下時說明是哪一類、是輸入觸發的', JSON.stringify(gerr));
    await j('PUT', '/api/settings', { gemini: { model: 'gemini-prohibited', reasoning_effort: '' } });
    gev = await gen({ char_id: id, chat_id: gchat, mode: 'normal', user_message: '政策' });
    const perr = gev.find(e => e.type === 'error');
    ok(perr && perr.error.includes('PROHIBITED_CONTENT') && perr.error.includes('無法用安全設定關閉'), 'Gemini：PROHIBITED_CONTENT 說明無法用安全設定關閉', JSON.stringify(perr));
    await j('PUT', '/api/settings', { gemini: { model: 'gemini-cut', reasoning_effort: '' } });
    gev = await gen({ char_id: id, chat_id: gchat, mode: 'normal', user_message: '寫一半' });
    const gtext = gev.filter(e => e.type === 'text').map(e => e.text).join('');
    ok(gtext.startsWith('寫到一半') && gtext.includes('危險內容') && gev.some(e => e.type === 'done'), 'Gemini：寫到一半被擋下時保留內容並註明原因', gtext);
    await j('PUT', '/api/settings', { provider: 'openai', gemini: { model: '', reasoning_effort: '' } });
    await j('PUT', '/api/keys', { provider: 'gemini', api_key: '' });
  }

  // ===== 上下文壓縮：聊天紀錄超過門檻時，把較舊的對話整理進記憶，再從提示詞移除 =====
  // 40 則、每則約 64 tokens（約 2600）；上下文 4000、回應 500，留給聊天紀錄的空間約 3000 → 超過 70% 門檻
  await j('PUT', '/api/settings', { openai: { model: 'mock-a' }, memory_enabled: true, memory_auto: true, compress_threshold: 70, compress_keep: 35, context_tokens: 4000, max_tokens: 500, retry_max: 2 });
  const tcid = (await j('POST', `/api/characters/${id}/chats`, {})).data.id;
  const many = Array.from({ length: 40 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `第${i}則 MSG_${i} ` + '字'.repeat(56) }));
  await j('PUT', `/api/characters/${id}/chats/${tcid}`, { messages: many, memory: '前情提要 MEMTOKEN', memory_upto: 0 });
  let rq0 = logLines().length;
  ev = await gen({ char_id: id, chat_id: tcid, mode: 'normal', user_message: '繼續吧' });
  let reqs = reqsSince(rq0);
  let tc2 = (await j('GET', `/api/characters/${id}/chats/${tcid}`)).data;
  ok(ev.some(e => e.type === 'compress' && e.status === 'start') && reqs.length === 2 && reqs[0].messages[0].content.includes('記錄員') && JSON.stringify(reqs[0]).includes('MSG_0'),
    '超過門檻：送出前先把舊對話整理進記憶', `${reqs.length} 個請求`);
  const cutAt = tc2.memory_cut;
  ok(cutAt > 0 && tc2.memory_upto >= cutAt && tc2.messages[cutAt].role === 'user', '切點在「你的發言」前面，而且記憶已經整理到切點', `cut=${cutAt} upto=${tc2.memory_upto}`);
  let sent = lastReq().messages.map(m => m.content).join('\n');
  ok(!sent.includes(`MSG_${cutAt - 1} `) && sent.includes(`MSG_${cutAt} `) && sent.includes('MSG_39') && sent.includes('[長期記憶'), '壓縮後：切點之前的原文不再送出，最近的原文與記憶照常送出');
  ok(ev.find(e => e.type === 'start').info.memory_cut === cutAt, '狀態列知道有幾則交給記憶');
  ok(tc2.token_ratio > 0, '用 API 回報的實際用量校正 token 估算', String(tc2.token_ratio));
  r = await j('POST', '/api/prompt-preview', { char_id: id, chat_id: tcid });
  ok(r.data.info.memory_cut === cutAt && !r.data.messages.some(m => m.content.includes(`MSG_${cutAt - 1} `)) && !('history_tokens' in r.data.info), '提示詞預覽和實際送出的一致');
  rq0 = logLines().length;
  await gen({ char_id: id, chat_id: tcid, mode: 'regenerate' });
  ok(reqsSince(rq0).length === 1 && (await j('GET', `/api/characters/${id}/chats/${tcid}`)).data.memory_cut === cutAt, '壓縮完之後：沒超過門檻就不再壓縮，切點不變（提示詞開頭不變）');
  await j('PUT', '/api/settings', { memory_enabled: false });
  await gen({ char_id: id, chat_id: tcid, mode: 'regenerate' });
  ok(lastReq().messages.some(m => m.content.includes('MSG_39')) && !lastReq().messages[0].content.includes('[長期記憶'), '關閉記憶時不使用切點與記憶');
  // 關閉自動壓縮：照舊依上下文長度裁掉最舊的
  await j('PUT', '/api/settings', { memory_enabled: true, memory_auto: false });
  const tcid2 = (await j('POST', `/api/characters/${id}/chats`, {})).data.id;
  await j('PUT', `/api/characters/${id}/chats/${tcid2}`, { messages: many });
  ev = await gen({ char_id: id, chat_id: tcid2, mode: 'normal', user_message: '繼續吧' });
  ok(!ev.some(e => e.type === 'compress') && !(await j('GET', `/api/characters/${id}/chats/${tcid2}`)).data.memory_cut, '關閉自動壓縮時不壓縮');
  // 清空聊天時切點歸零
  r = await j('PUT', `/api/characters/${id}/chats/${tcid}`, { memory_cut: 0 });
  ok(r.data.memory_cut === 0, '可以重設切點（清空聊天時）');
  await j('PUT', `/api/characters/${id}/chats/${tcid}`, { memory_cut: cutAt });
  // 回應完成後在背景壓縮：這次送出時還沒超過門檻；回應後依實際用量校正（這個假模型回報的用量特別大），超過門檻就在背景先壓縮
  await j('PUT', '/api/settings', { openai: { model: 'bigusage' }, memory_auto: true });
  const tcid3 = (await j('POST', `/api/characters/${id}/chats`, {})).data.id;
  await j('PUT', `/api/characters/${id}/chats/${tcid3}`, { messages: many.slice(0, 20) });
  ev = await gen({ char_id: id, chat_id: tcid3, mode: 'normal', user_message: '繼續吧' });
  ok(!ev.some(e => e.type === 'compress') && ev.find(e => e.type === 'done').memory_updating === true, '送出時沒超過門檻；回應完成後發現超過，在背景壓縮');
  for (let k = 0; k < 40 && (await j('GET', '/api/chats')).data.find(x => x.id === tcid3)?.memory_updating; k++) await new Promise(r => setTimeout(r, 100));
  const bg = (await j('GET', `/api/characters/${id}/chats/${tcid3}`)).data;
  ok(bg.memory_cut > 0 && bg.memory_upto >= bg.memory_cut && bg.memory.trim() && bg.messages[bg.memory_cut].role === 'user', '背景壓縮完成：記憶與切點都存好了', `cut=${bg.memory_cut}`);
  await j('PUT', '/api/settings', { openai: { model: 'mock-a' }, memory_auto: false, context_tokens: 32000, max_tokens: 4096 });

  // 埠被佔用時，用 /api/ping 認出另一個 AI 酒館（不是的話換下一個埠）
  r = await j('GET', '/api/ping');
  ok(r.status === 200 && r.data.app === 'ai-tavern', '/api/ping：讓新啟動的酒館認出這個埠上的是 AI 酒館');
  // ===== 自訂順序 ID：存在資料夾的 order.json，不改角色卡、不改資料夾名稱 =====
  {
    const oc = (await j('POST', '/api/characters', { data: { name: '順序測試' } })).data.id;
    const odir = () => fs.readdirSync(path.join(TD, 'char')).find(n => n.endsWith('-' + oc));
    r = await j('PUT', `/api/characters/${oc}/order`, { order: 12 });
    const card0 = JSON.parse(fs.readFileSync(path.join(TD, 'char', odir(), 'card.json'), 'utf8'));
    ok(r.status === 200 && r.data.order === 12 && JSON.parse(fs.readFileSync(path.join(TD, 'char', odir(), 'order.json'), 'utf8')).order === 12 && !('order' in card0),
      '順序 ID 存在資料夾的 order.json（角色卡不變）');
    ok((await j('GET', '/api/characters')).data.find(c => c.id === oc).order === 12 && (await j('GET', `/api/characters/${oc}`)).data.order === 12, '角色清單與詳情都帶著順序 ID');
    await j('PUT', `/api/characters/${oc}`, { data: { name: '順序測試改名' } });
    ok(odir().startsWith('順序測試改名-') && (await j('GET', `/api/characters/${oc}`)).data.order === 12, '改名（資料夾改名）後順序 ID 照樣保留');
    for (const bad of [1.5, 'abc', 10000, -1]) {
      r = await j('PUT', `/api/characters/${oc}/order`, { order: bad });
      ok(r.status === 400, '順序 ID 要是整數 ' + JSON.stringify(bad));
    }
    // 手動改 order.json：超出範圍的值收進 0～9999；文字數字、只寫一個數字也接受；看不懂的當成沒指定
    const ofile = () => path.join(TD, 'char', odir(), 'order.json');
    const readBack = async () => (await j('GET', `/api/characters/${oc}`)).data.order;
    const cases = [['{"order": 123456}', 9999], ['{"order": -50}', 0], ['{"order": 7.6}', 8], ['{"order": "42"}', 42], ['15', 15], ['{"order": "abc"}', null], ['{ broken', null]];
    for (const [text, want] of cases) {
      fs.writeFileSync(ofile(), text);
      const got = await readBack();
      ok(got === want && (await j('GET', '/api/characters')).data.find(c => c.id === oc).order === want, `手動改 order.json：${text} → ${want}`, String(got));
    }
    r = await j('PUT', `/api/characters/${oc}/order`, { order: null });
    ok(r.data.order === null && !fs.existsSync(path.join(TD, 'char', odir(), 'order.json')) && (await j('GET', `/api/characters/${oc}`)).data.order === null, '留空＝不指定（刪掉 order.json）');
    const wo = (await j('POST', '/api/bigworlds', { data: { name: '順序世界', members: [] } })).data;
    r = await j('PUT', `/api/bigworlds/${wo.id}/order`, { order: 3 });
    ok(r.data.order === 3 && (await j('GET', '/api/bigworlds')).data.find(w => w.id === wo.id).order === 3, '世界也可以設定順序 ID');
    ok((await j('PUT', '/api/characters/nope123/order', { order: 1 })).status === 404, '找不到角色：404');
    await j('DELETE', `/api/bigworlds/${wo.id}`);
    await j('DELETE', `/api/characters/${oc}`);
  }

  // ===== 聊天紀錄上限（預設：角色 16k、大世界 32k；每段對話可以另外指定） =====
  r = await j('GET', '/api/settings');
  ok(r.data.settings.history_cap_char === 16000 && r.data.settings.history_cap_world === 32000, '聊天紀錄上限的預設：角色 16k、大世界 32k');
  await j('PUT', '/api/settings', { memory_enabled: false });
  r = await j('POST', '/api/prompt-preview', { char_id: id, chat_id: tcid2 });
  ok(r.data.info.history_cap === 16000 && r.data.info.history_used === r.data.info.history_total, '角色對話套用預設上限（短對話全部送出）', JSON.stringify(r.data.info.history_cap));
  r = await j('PUT', `/api/characters/${id}/chats/${tcid2}`, { history_cap: 300 });
  ok(r.data.history_cap === 300, '對話設定：這段對話自己指定上限');
  r = await j('POST', '/api/prompt-preview', { char_id: id, chat_id: tcid2 });
  const capSent = r.data.messages.map(m => m.content).join('\n');
  ok(r.data.info.history_cap === 300 && r.data.info.history_used < r.data.info.history_total && capSent.includes('MSG_39') && !capSent.includes('MSG_0 '), '上限生效：只送最近、放得下的聊天紀錄', `${r.data.info.history_used}/${r.data.info.history_total}`);
  ev = await gen({ char_id: id, chat_id: tcid2, mode: 'regenerate' });
  ok(!lastReq().messages.some(m => m.content.includes('MSG_0 ')), '實際送出時也套用這段對話的上限');
  r = await j('POST', '/api/prompt-preview', { char_id: id, chat_id: tcid });
  ok(r.data.info.history_cap === 16000, '只對那段對話有效，其他對話不受影響');
  r = await j('PUT', `/api/characters/${id}/chats/${tcid2}`, { history_cap: null });
  ok(!('history_cap' in r.data), '改回「跟隨預設」');
  r = await j('PUT', `/api/characters/${id}/chats/${tcid2}`, { history_cap: 0 });
  ok(r.data.history_cap === 0 && (await j('POST', '/api/prompt-preview', { char_id: id, chat_id: tcid2 })).data.info.history_cap === 0, '可以設成「不限」');
  await j('PUT', `/api/characters/${id}/chats/${tcid2}`, { history_cap: null });
  // 對話設定：這段對話自己的上下文長度、Temperature、回覆長度
  r = await j('PUT', `/api/characters/${id}/chats/${tcid2}`, { context_tokens: 9000, temperature: 0.425, max_tokens: 777.4 });
  ok(r.data.context_tokens === 9000 && r.data.temperature === 0.43 && r.data.max_tokens === 777, '對話設定：存下這段對話的上下文長度、Temperature、回覆長度', JSON.stringify(r.data));
  ok((await j('POST', '/api/prompt-preview', { char_id: id, chat_id: tcid2 })).data.info.context_tokens === 9000, '組提示詞時用這段對話的上下文長度');
  await gen({ char_id: id, chat_id: tcid2, mode: 'normal', user_message: '對話專屬參數' });
  ok(lastReq().temperature === 0.43 && lastReq().max_tokens === 777, '實際送出時用這段對話的 Temperature 與回覆長度', JSON.stringify({ t: lastReq().temperature, m: lastReq().max_tokens }));
  const genOther = (await j('POST', `/api/characters/${id}/chats`, {})).data.id; // 另開一段（不影響後面計算用量的那段對話）
  await gen({ char_id: id, chat_id: genOther, mode: 'normal', user_message: '其他對話' });
  ok(lastReq().temperature === 0.9 && lastReq().max_tokens === 4096, '其他對話照樣用模型設定的參數', JSON.stringify({ t: lastReq().temperature, m: lastReq().max_tokens }));
  await j('DELETE', `/api/characters/${id}/chats/${genOther}`);
  for (const bad of [{ temperature: 3 }, { max_tokens: 0 }, { context_tokens: 'abc' }]) {
    r = await j('PUT', `/api/characters/${id}/chats/${tcid2}`, bad);
    ok(r.status === 400, '對話設定：超出範圍的參數被拒絕 ' + JSON.stringify(bad));
  }
  r = await j('PUT', `/api/characters/${id}/chats/${tcid2}`, { context_tokens: null, temperature: null, max_tokens: null });
  ok(!('context_tokens' in r.data) && !('temperature' in r.data) && !('max_tokens' in r.data), '對話設定：改回跟隨模型設定');
  // 對話設定：這段對話的思考檔位（送出前換成各供應商的參數）
  const thinkChat = (await j('POST', `/api/characters/${id}/chats`, {})).data.id;
  r = await j('PUT', `/api/characters/${id}/chats/${thinkChat}`, { think: 'high' });
  ok(r.data.think === 'high', '對話設定：存下這段對話的思考檔位');
  await gen({ char_id: id, chat_id: thinkChat, mode: 'normal', user_message: '想深一點' });
  ok(lastReq().reasoning_effort === 'high', 'OpenAI 相容：送出這段對話的思考程度', JSON.stringify(lastReq().reasoning_effort));
  await j('PUT', `/api/characters/${id}/chats/${thinkChat}`, { think: 'off' });
  await gen({ char_id: id, chat_id: thinkChat, mode: 'normal', user_message: '不用想' });
  ok(lastReq().reasoning_effort === 'none', '「關閉」送出 none');
  const thinkOther = (await j('POST', `/api/characters/${id}/chats`, {})).data.id;
  await gen({ char_id: id, chat_id: thinkOther, mode: 'normal', user_message: '其他對話' });
  ok(!('reasoning_effort' in lastReq()), '其他對話照樣跟隨模型設定（沒指定就不送）');
  // 模擬思考：關閉原生思考（送 none），提示詞最後要求先在 <thinking> 裡規劃；之前回覆裡的思考不會再送出
  await j('PUT', '/api/settings', { openai: { reasoning_effort: 'high' } });
  await j('PUT', `/api/characters/${id}/chats/${thinkChat}`, { think: 'sim' });
  const simChat = (await j('GET', `/api/characters/${id}/chats/${thinkChat}`)).data;
  simChat.messages.push({ role: 'user', content: '問題', time: Date.now() }, { role: 'assistant', content: '<thinking>舊的思考SECRET</thinking>舊的回覆', time: Date.now() + 1 },
    { role: 'user', content: '再問', time: Date.now() + 2 }, { role: 'assistant', content: '<think>原生SECRET2</think>第二則回覆', time: Date.now() + 3 });
  await j('PUT', `/api/characters/${id}/chats/${thinkChat}`, { messages: simChat.messages });
  await gen({ char_id: id, chat_id: thinkChat, mode: 'normal', user_message: '模擬一下' });
  const simReq = lastReq(), simAll = simReq.messages.map(m => m.content).join('\n');
  ok(simReq.reasoning_effort === 'none' && /\[回覆前先思考\][\s\S]*<\/thinking>/.test(simReq.messages.at(-1).content + simReq.messages.at(-2).content)
    && !simAll.includes('SECRET') && simAll.includes('舊的回覆') && simAll.includes('第二則回覆'), '模擬思考：關閉原生思考（模型設定檔是 high 也一樣）、提示詞要求先思考、舊的思考不再送出', JSON.stringify({ effort: simReq.reasoning_effort, tail: simReq.messages.slice(-2) }));
  // 不認得 reasoning_effort 的模型：被拒絕後拿掉參數重送，並記住（之後一開始就不送）
  {
    const nrLog = path.join(LOGDIR, 'noreason.log');
    try { fs.unlinkSync(nrLog); } catch {}
    await j('PUT', '/api/settings', { openai: { model: 'noreason' } });
    r = await gen({ char_id: id, chat_id: thinkChat, mode: 'normal', user_message: '不會思考的模型' });
    const first = fs.readFileSync(nrLog, 'utf8').split('\n').filter(Boolean);
    await gen({ char_id: id, chat_id: thinkChat, mode: 'normal', user_message: '再一次' });
    const all = fs.readFileSync(nrLog, 'utf8').split('\n').filter(Boolean);
    ok(first.join('') === 'R-' && all.join('') === 'R--' && !('reasoning_effort' in lastReq()),
      '不認得 reasoning_effort 的模型：被拒絕後拿掉重送、之後不再送', JSON.stringify(all));
    await j('PUT', '/api/settings', { openai: { model: 'mock-a' } });
  }
  await j('PUT', '/api/settings', { openai: { reasoning_effort: '' } });
  r = await j('PUT', `/api/characters/${id}/chats/${thinkChat}`, { think: 'max' });
  ok(r.status === 400, '對話設定：不認得的思考檔位被拒絕');
  r = await j('PUT', `/api/characters/${id}/chats/${thinkChat}`, { think: null });
  ok(!('think' in r.data), '思考檔位改回跟隨模型設定');
  for (const c of [thinkChat, thinkOther]) await j('DELETE', `/api/characters/${id}/chats/${c}`);
  // 兩個視窗開著同一段對話：舊畫面整份送回訊息時，不能把另一個視窗剛產生的訊息蓋掉
  {
    const vc = (await j('POST', `/api/characters/${id}/chats`, {})).data.id;
    const url = `/api/characters/${id}/chats/${vc}`;
    const oldView = (await j('GET', url)).data; // 視窗 A 讀到的
    ok(typeof oldView.msg_ver === 'string', '讀取對話時附上訊息的版本');
    await gen({ char_id: id, chat_id: vc, mode: 'normal', user_message: '視窗 B 的新訊息' }); // 視窗 B 產生新訊息
    const edited = oldView.messages.map(m => ({ ...m, content: m.content + '（A 改的）' }));
    r = await j('PUT', url, { messages: edited, base_ver: oldView.msg_ver });
    const now = (await j('GET', url)).data;
    ok(r.status === 409 && now.messages.some(m => m.content.includes('視窗 B 的新訊息')), '舊畫面存檔：版本對不上就拒絕，不會蓋掉新訊息', r.status);
    r = await j('PUT', url, { messages: now.messages.map(m => ({ ...m })), base_ver: now.msg_ver });
    ok(r.status === 200 && r.data.msg_ver === now.msg_ver, '版本對得上就照常存檔');
    r = await j('PUT', url, { title: '只改名稱' });
    ok(r.status === 200 && r.data.msg_ver === now.msg_ver, '只改名稱、記憶等：訊息版本不變（不會害另一個視窗存不了檔）');
    // 一次刪掉好幾則：刪除前的完整對話留一份在垃圾桶
    const trash0 = (await j('GET', '/api/trash')).data.items.filter(t => t.kind === 'chats').length;
    r = await j('PUT', url, { messages: now.messages.slice(0, 1), base_ver: now.msg_ver, snapshot: 'delete' });
    const trash1 = (await j('GET', '/api/trash')).data.items.filter(t => t.kind === 'chats');
    ok(r.status === 200 && trash1.length === trash0 + 1 && trash1.some(t => /刪除訊息前/.test(t.title)), '刪除此則及之後：刪除前的完整對話留一份在垃圾桶', JSON.stringify(trash1.map(t => t.title)));
    await j('DELETE', url);
  }
  // 對話設定：這段對話的你（名字與人設）
  r = await j('PUT', `/api/characters/${id}/chats/${tcid2}`, { user_name: '  阿明  ', user_persona: 'CHAT_PERSONA 這段對話的身分' });
  ok(r.data.user_name === '阿明' && r.data.user_persona.startsWith('CHAT_PERSONA'), '對話設定：這段對話的名字與人設');
  r = await j('POST', '/api/prompt-preview', { char_id: id, chat_id: tcid2 });
  ok(r.data.messages[0].content.includes('[阿明 的人設]\nCHAT_PERSONA'), '這段對話的名字與人設放進提示詞（取代設定頁的）');
  ok(!(await j('POST', '/api/prompt-preview', { char_id: id, chat_id: tcid })).data.messages[0].content.includes('CHAT_PERSONA'), '其他對話照樣用設定頁的');
  r = await j('PUT', `/api/characters/${id}/chats/${tcid2}`, { user_name: '', user_persona: ' ' });
  ok(!('user_name' in r.data) && !('user_persona' in r.data), '清空＝改回用設定頁的');
  // 對話設定：這段對話停用某本世界書（角色連結的世界書有常駐條目 WI_CONST）
  r = await j('GET', `/api/characters/${id}/chats/${tcid2}/books`);
  ok(r.data.some(b => b.key === 'w:' + wid && b.source === '連結' && b.count === 4 && !b.off), '對話設定：列出這段對話會用到的世界書', JSON.stringify(r.data));
  ok(JSON.stringify((await j('POST', '/api/prompt-preview', { char_id: id, chat_id: tcid2 })).data.messages).includes('WI_CONST'), '世界書預設啟用');
  r = await j('PUT', `/api/characters/${id}/chats/${tcid2}`, { books_off: ['w:' + wid, '../壞掉的'] });
  ok(JSON.stringify(r.data.books_off) === JSON.stringify(['w:' + wid]), '停用世界書（不合法的 key 會被忽略）');
  ok(!JSON.stringify((await j('POST', '/api/prompt-preview', { char_id: id, chat_id: tcid2 })).data.messages).includes('WI_CONST')
    && (await j('GET', `/api/characters/${id}/chats/${tcid2}/books`)).data.find(b => b.key === 'w:' + wid).off, '停用後這段對話不再送出那本世界書');
  ok(JSON.stringify((await j('POST', '/api/prompt-preview', { char_id: id, chat_id: tcid })).data.messages).includes('WI_CONST'), '只影響這段對話');
  r = await j('PUT', `/api/characters/${id}/chats/${tcid2}`, { books_off: [] });
  ok(!('books_off' in r.data), '全部重新啟用');
  // ===== 使用者設定檔（名字、人設與頭像） =====
  r = await j('GET', '/api/personas');
  const psDef = r.data.active;
  ok(r.data.personas.length === 1 && r.data.personas[0].user_name === '旅人', '改名字時，使用中的預設設定檔一起更新', JSON.stringify(r.data));
  r = await j('PUT', '/api/settings', { user_name: '   ' });
  ok(r.status === 400 && (await j('GET', '/api/settings')).data.settings.user_name === '旅人', '使用者名稱不能空白');
  r = await j('POST', '/api/personas', { name: '空白', user_name: '' });
  ok(r.status === 400 && (await j('GET', '/api/personas')).data.personas.length === 1, '新增使用者設定檔：名字空白時拒絕');
  await j('PUT', '/api/settings', { active_persona: null });
  ok((await j('GET', '/api/personas')).data.active === psDef, '設定 API 不能取消使用中的設定檔');
  await j('PUT', '/api/settings', { user_name: '騎士', user_persona: 'PERSONA_KNIGHT' });
  await j('PUT', '/api/user/avatar', { image: 'data:image/png;base64,' + pngBuf.toString('base64') });
  r = await j('POST', '/api/personas', { name: '冒險者' });
  const psA = r.data.id;
  ok(r.data.active === psA && r.data.personas.some(p => p.id === psA && p.user_name === '騎士' && p.user_persona === 'PERSONA_KNIGHT' && p.avatar_ver > 0), '把目前的名字、人設與頭像存成使用者設定檔', JSON.stringify(r.data));
  ok(fs.existsSync(path.join(TD, 'personas', psA + '.png')), '使用者設定檔的頭像另外存一份');
  ok(!fs.existsSync(path.join(TD, 'user-avatar.png')) && fs.existsSync(path.join(TD, 'personas', psDef + '.png')) && (await fetch(B + '/api/user/avatar')).status === 200,
    '你的頭像就是使用中設定檔的頭像：不再另外存 user-avatar.png');
  await j('PUT', '/api/settings', { user_persona: 'PERSONA_KNIGHT2' });
  ok((await j('GET', '/api/personas')).data.personas.find(p => p.id === psA).user_persona === 'PERSONA_KNIGHT2', '使用中時，改了人設會一起更新設定檔');
  r = await j('POST', '/api/personas', { name: '旅人本人', user_name: ' 旅人 ', user_persona: '' });
  const psB = r.data.id;
  ok(r.data.active === psB && r.data.personas.find(p => p.id === psB).user_name === '旅人'
    && r.data.personas.find(p => p.id === psA).user_name === '騎士', '用指定的名字與人設建立新設定檔：原本使用中的不會被改到');
  r = await j('POST', `/api/personas/${psA}/apply`);
  ok(r.status === 200 && r.data.settings.user_name === '騎士' && r.data.settings.user_persona === 'PERSONA_KNIGHT2' && r.data.active === psA, '切換使用者設定檔：名字與人設換成它的');
  r = await j('PUT', `/api/personas/${psA}`, { name: '冒險者二號' });
  ok(r.data.personas.find(p => p.id === psA).name === '冒險者二號', '重新命名使用者設定檔');
  await j('POST', `/api/personas/${psB}/apply`);
  ok((await j('GET', '/api/settings')).data.settings.user_name === '旅人', '切回另一個設定檔');
  // 對話設定：這段對話用某個使用者設定檔
  r = await j('PUT', `/api/characters/${id}/chats/${tcid2}`, { persona_id: psA });
  ok(r.data.persona_id === psA, '對話設定：這段對話指定使用者設定檔');
  r = await j('POST', '/api/prompt-preview', { char_id: id, chat_id: tcid2 });
  ok(r.data.messages[0].content.includes('[騎士 的人設]\nPERSONA_KNIGHT2'), '這段對話用那個設定檔的名字與人設');
  // 只在這段對話換人設：設定檔與名字不變，提示詞用這段對話的人設
  r = await j('PUT', `/api/characters/${id}/chats/${tcid2}`, { user_persona: 'WORLD_PERSONA 魔法學院的騎士' });
  ok(r.data.persona_id === psA && !('user_name' in r.data) && r.data.user_persona.startsWith('WORLD_PERSONA'), '只給人設：保留指定的使用者設定檔');
  r = await j('POST', '/api/prompt-preview', { char_id: id, chat_id: tcid2 });
  ok(r.data.messages[0].content.includes('[騎士 的人設]\nWORLD_PERSONA') && !r.data.messages[0].content.includes('PERSONA_KNIGHT2'), '這段對話的人設取代設定檔的人設，名字照用設定檔的');
  ok((await j('GET', '/api/personas')).data.personas.find(p => p.id === psA).user_persona === 'PERSONA_KNIGHT2', '使用者設定檔本身的人設沒被改');
  r = await j('PUT', `/api/characters/${id}/chats/${tcid2}`, { persona_id: psA, user_persona: '' });
  ok(r.data.persona_id === psA && !('user_persona' in r.data), '清空這段對話的人設：改回用設定檔的');
  ok((await j('POST', '/api/prompt-preview', { char_id: id, chat_id: tcid2 })).data.messages[0].content.includes('[騎士 的人設]\nPERSONA_KNIGHT2'), '清空後提示詞用回設定檔的人設');
  {
    // 其他對話不受影響：建立時固定的設定檔（psDef：騎士／PERSONA_KNIGHT），設定頁已經切到「旅人」也一樣
    const other = (await j('POST', '/api/prompt-preview', { char_id: id, chat_id: tcid })).data.messages[0].content;
    ok(!other.includes('PERSONA_KNIGHT2') && other.includes('PERSONA_KNIGHT') && (await j('GET', `/api/characters/${id}/chats/${tcid}`)).data.persona_id === psDef,
      '其他對話用自己固定的設定檔，不跟著設定頁切換');
    // 新對話：固定當時使用中的設定檔
    const nc = (await j('POST', `/api/characters/${id}/chats`, {})).data;
    ok(nc.persona_id === psB, '新對話開始時固定使用中的使用者設定檔', nc.persona_id);
    // 自訂這段對話的名字（沒有同時指定設定檔）：改用自訂的，不被固定的設定檔蓋過
    r = await j('PUT', `/api/characters/${id}/chats/${nc.id}`, { user_name: '臨時名' });
    ok(!('persona_id' in r.data) && r.data.user_name === '臨時名', '自訂名字時不再固定設定檔');
    // 舊版的對話（沒有 persona_id）：一次性固定到目前使用中的；自訂名字的不動、對話清單的順序不變
    const store = require(path.join(PROJ, 'lib/storage.js'));
    const nc2 = (await j('POST', `/api/characters/${id}/chats`, {})).data;
    const file = id2 => fs.readdirSync(path.join(TD, 'char')).map(d => path.join(TD, 'char', d, 'chats', id2 + '.json')).find(p => fs.existsSync(p));
    const f2 = file(nc2.id), raw = JSON.parse(fs.readFileSync(f2, 'utf8'));
    delete raw.persona_id; fs.writeFileSync(f2, JSON.stringify(raw));
    const SF = path.join(TD, 'settings.json'), sraw = JSON.parse(fs.readFileSync(SF, 'utf8'));
    delete sraw.chat_persona_pinned; fs.writeFileSync(SF, JSON.stringify(sraw)); store.clearCaches();
    const n = store.pinChatPersonas();
    const after = JSON.parse(fs.readFileSync(f2, 'utf8')), custom = JSON.parse(fs.readFileSync(file(nc.id), 'utf8'));
    ok(n >= 1 && after.persona_id === psB && after.updated === raw.updated && !custom.persona_id && custom.user_name === '臨時名',
      '舊版的對話：固定到使用中的設定檔（自訂名字的不動、不改更新時間）', JSON.stringify({ n, p: after.persona_id }));
    ok(store.pinChatPersonas() === 0 && JSON.parse(fs.readFileSync(SF, 'utf8')).chat_persona_pinned === true, '只做一次');
    await j('DELETE', `/api/characters/${id}/chats/${nc.id}`); await j('DELETE', `/api/characters/${id}/chats/${nc2.id}`);
  }
  r = await j('PUT', `/api/characters/${id}/chats/${tcid2}`, { persona_id: 'nope' });
  ok(r.status === 404, '指定不存在的使用者設定檔：拒絕');
  r = await j('PUT', '/api/settings', { personas: [] });
  ok(r.data.settings.personas.length === 3, '設定 API 不能直接覆寫使用者設定檔清單');
  r = await j('DELETE', `/api/personas/${psA}`);
  ok(!r.data.personas.some(p => p.id === psA) && !fs.existsSync(path.join(TD, 'personas', psA + '.png')), '刪除使用者設定檔（連同頭像）');
  ok(!(await j('POST', '/api/prompt-preview', { char_id: id, chat_id: tcid2 })).data.messages[0].content.includes('PERSONA_KNIGHT'), '設定檔刪掉後，指定它的對話改回用設定頁的');
  // 新增使用者設定檔時另外選頭像：存成它自己的頭像（也成為目前的頭像）；選「移除」就沒有頭像
  r = await j('POST', '/api/personas', { name: '新頭像', avatar: 'data:image/png;base64,' + pngBuf.toString('base64') });
  const psC = r.data.id;
  ok(r.data.personas.find(p => p.id === psC).avatar_ver > 0 && (await j('GET', '/api/settings')).data.settings.user_avatar > 0, '新增時選的頭像存成那個設定檔的頭像');
  r = await j('POST', '/api/personas', { name: '沒頭像', avatar: null });
  const psD = r.data.id;
  ok(r.data.personas.find(p => p.id === psD).avatar_ver === 0 && r.data.personas.find(p => p.id === psC).avatar_ver > 0
    && (await j('GET', '/api/settings')).data.settings.user_avatar === 0, '新增時選「移除」：這個設定檔沒有頭像，其他設定檔的頭像不受影響');
  await j('POST', `/api/personas/${psC}/apply`);
  ok((await j('GET', '/api/settings')).data.settings.user_avatar > 0, '切回有頭像的設定檔：頭像跟著換回來');
  await j('DELETE', `/api/personas/${psC}`); await j('DELETE', `/api/personas/${psD}`);
  await j('PUT', `/api/characters/${id}/chats/${tcid2}`, { persona_id: null });
  r = await j('DELETE', `/api/personas/${psB}`);
  ok(r.data.active === psDef && (await j('GET', '/api/settings')).data.settings.user_name === '騎士', '刪掉使用中的設定檔：改用剩下的第一個');
  await j('PUT', '/api/user/avatar', { image: 'data:image/png;base64,' + pngBuf.toString('base64') });
  r = await j('DELETE', `/api/personas/${psDef}`);
  const stDef = (await j('GET', '/api/settings')).data.settings;
  ok(r.data.personas.length === 1 && r.data.active !== psDef && r.data.personas[0].name === 'User' && r.data.personas[0].avatar_ver === 0
    && stDef.user_name === 'User' && stDef.user_persona === '' && stDef.user_avatar === 0, '設定檔全部刪光：自動還原並套用預設的 User', JSON.stringify(r.data));
  await j('PUT', '/api/settings', { user_name: '旅人' }); // 後面的測試用這個名字
  await j('PUT', '/api/settings', { memory_enabled: true });

  // ===== 檢查更新（連到假的 GitHub Releases） =====
  {
    const ver = JSON.parse(fs.readFileSync(path.join(PROJ, 'package.json'), 'utf8')).version;
    r = await j('GET', '/api/update-check?force=1');
    ok(r.status === 200 && r.data.current === ver && r.data.latest === '99.0.0' && r.data.newer === true, '檢查更新：讀到最新版本並和目前的比較', JSON.stringify(r.data).slice(0, 200));
    // 更新提醒只顯示「更新重點」的大標題：細項、緊接著的詳細說明、下載表格都不放
    ok(JSON.stringify(r.data.highlights) === JSON.stringify(['UI 改動與優化', '加入預設狀態編輯功能']) && !('notes' in r.data),
      '檢查更新：只回傳「更新重點」的大標題（不是整篇 Release 說明）', JSON.stringify(r.data.highlights));
    {
      const { releaseHighlights } = require(path.join(PROJ, 'lib/util.js'));
      // 舊的寫法（v2.2.0 以前）：段落叫「這一版的重點」，每個重點是一行粗體標題，下面接細項
      const old = '### 下載\n- 不要這個\n\n### 這一版的重點\n\n**匯出時自己選存檔位置**\n- 細項一\n- 細項二\n\n**世界卡**\n- 細項\n\n完整說明請看 [README](https://x)。';
      ok(JSON.stringify(releaseHighlights(old)) === '["匯出時自己選存檔位置","世界卡"]', '更新重點：舊的寫法取粗體標題，細項不取', JSON.stringify(releaseHighlights(old)));
      ok(JSON.stringify(releaseHighlights('## 更新內容\n- 測試')) === '[]' && JSON.stringify(releaseHighlights(null)) === '[]',
        '更新重點：沒有「更新重點」這一段時是空的（畫面只放完整說明的連結）');
      // Release 說明的寫法：更新重點後面緊接著詳細說明（詳細說明的粗體小標不能被當成重點）
      const tpl = '## AI 酒館 v9.9.9\n\n### 更新重點\n\n- 重點一\n- 重點二\n\n### 詳細說明\n\n**重點一**\n- 細項\n\n### 下載\n\n| 檔案 | 說明 |\n';
      ok(JSON.stringify(releaseHighlights(tpl)) === '["重點一","重點二"]',
        '更新重點：「更新重點 → 詳細說明 → 下載」的寫法只取更新重點的清單', JSON.stringify(releaseHighlights(tpl)));
      ok(JSON.stringify(releaseHighlights('### 這一版的重點\r\n- 看 [說明](https://x) 與 `code`\r\n### 下一段\r\n- 不要')) === '["看 說明 與 code"]',
        '更新重點：拿掉連結網址與程式碼記號，到下一個標題為止');
    }
    const cjs = fs.readFileSync(path.join(PROJ, 'public/js/core.js'), 'utf8'), sjs = fs.readFileSync(path.join(PROJ, 'public/js/settings.js'), 'utf8');
    ok(/function updateHighlights\(u\)/.test(cjs) && (cjs.match(/updateHighlights\(u\)/g) || []).length >= 2 && /updateHighlights\(u\)/.test(sjs) && !/u\.notes/.test(cjs + sjs),
      '更新提醒視窗與「設定 → 關於」：只列出更新重點＋完整說明的連結');
    ok(/h\('div', \{ class: 'update-box' \}, h\('div', \{ class: 'update-notes-title' \}/.test(cjs)
      && /\.update-box \{ border: 1px solid color-mix\(in srgb, var\(--accent\)/.test(fs.readFileSync(path.join(PROJ, 'public/style.css'), 'utf8')),
      '更新內容：標題與清單放在有外框的區塊裡（跟著主題色）');
    ok(r.data.url === 'https://github.com/GornBear/Gorn-AITavern/releases/latest', '下載連結不是這個儲存庫的頁面時：換成儲存庫的 Releases 頁面', r.data.url);
    const again = await j('GET', '/api/update-check');
    ok(again.data.checked === r.data.checked, '沒有按「立即檢查」時用暫存的結果（不會一直連線）');
    // 用預設瀏覽器開啟：只開這個儲存庫底下的 GitHub 網址
    r = await j('POST', '/api/open-link', { url: r.data.url });
    ok(r.status === 200 && r.data.url === 'https://github.com/GornBear/Gorn-AITavern/releases/latest', '「前往下載」：用預設瀏覽器開 Releases 頁面', JSON.stringify(r.data));
    r = await j('POST', '/api/open-link', { url: 'https://github.com/GornBear/Gorn-AITavern' });
    ok(r.status === 200, '用預設瀏覽器開啟：專案首頁也可以');
    for (const bad of ['https://evil.example.com/x', 'http://github.com/GornBear/Gorn-AITavern', 'https://github.com/GornBear/Gorn-AITavernX',
      'https://github.com/GornBear/Gorn-AITavern/../other', 'https://x@github.com/GornBear/Gorn-AITavern', 'file:///C:/Windows/system32/calc.exe', 'javascript:alert(1)', '', 123]) {
      r = await j('POST', '/api/open-link', { url: bad });
      ok(r.status === 400, `用預設瀏覽器開啟：不是 AI 酒館 GitHub 頁面的網址不開（${bad}）`, r.status);
    }
    r = await j('POST', '/api/open-link', null);
    ok(r.status === 400, '用預設瀏覽器開啟：沒有網址時回 400', r.status);
    ok(require(path.join(PROJ, 'lib/storage.js')).DEFAULT_SETTINGS.update_check === true, '預設每次啟動時檢查更新');
    r = await j('PUT', '/api/settings', { update_check: 'yes' });
    ok(r.status === 400, '自動檢查更新的設定只能是 true 或 false');
    r = await j('PUT', '/api/settings', { update_check: false });
    ok(r.data.settings.update_check === false, '可以關閉自動檢查更新');
    await j('PUT', '/api/settings', { update_check: true });
    // 第一次檢測到新版本：跳出提醒視窗，關掉後記下版本（update_notified），之後只顯示小紅點與小提示
    ok((await j('GET', '/api/settings')).data.settings.update_notified === '', '更新提醒視窗：一開始還沒跳過');
    r = await j('PUT', '/api/settings', { update_notified: 99 });
    ok(r.status === 400, '更新提醒視窗：記下的版本要是文字', r.status);
    r = await j('PUT', '/api/settings', { update_notified: '99.0.0' });
    ok(r.status === 200 && (await j('GET', '/api/settings')).data.settings.update_notified === '99.0.0', '更新提醒視窗：關掉後記下這個版本');
    await j('PUT', '/api/settings', { update_notified: '' });
    {
      const mainJs = fs.readFileSync(path.join(PROJ, 'public/js/main.js'), 'utf8');
      const coreJs = fs.readFileSync(path.join(PROJ, 'public/js/core.js'), 'utf8');
      ok(/update_notified !== u\.latest\) openUpdatePopup\(u\)/.test(mainJs) && /!guide && !r\.corrupt/.test(mainJs)
        && /function openUpdatePopup[\s\S]{0,400}update_notified: u\.latest/.test(coreJs),
      '更新提醒視窗：每個新版本只跳一次（引導開著、設定損毀時不跳），關掉時記下版本');
    }
    // 版本號比較：後面帶 -beta 的比正式版舊（beta 版的使用者才收得到正式版的更新）
    const { isNewerVersion: nv } = require(path.join(PROJ, 'lib/version.js'));
    ok(nv('2.0.0', '2.0.0-beta') && !nv('2.0.0-beta', '2.0.0') && nv('2.0.0-beta', '1.9.9') && nv('v2.0.1', '2.0.0') && !nv('2.0.0', '2.0.0')
      && nv('2.0.0-beta.2', '2.0.0-beta') && nv('2.0.0-rc', '2.0.0-beta') && !nv('1.10.0-beta', '1.10.0') && nv('1.10.0', '1.9.0') && !nv('2.0.0+build5', '2.0.0'),
    '版本號比較：2.0.0-beta 比 2.0.0 舊、比 1.9.9 新；beta.2 比 beta 新；「+」後面的不比');
  }

  // ===== 對話語言：選好的語言提醒可以改寫（自訂） =====
  {
    const st = (await j('GET', '/api/settings')).data;
    ok(st.languages?.['zh-TW']?.includes('繁體中文') && st.languages.en.startsWith('[Language]'), '設定頁拿得到各語言的預設提醒（選語言時帶進輸入框）');
    r = await j('PUT', '/api/settings', { reply_language: 'custom', language_custom: '【語言】請用台語漢字寫 LANGX' });
    ok(r.status === 200 && r.data.settings.reply_language === 'custom' && r.data.settings.language_custom.includes('LANGX'), '對話語言可以存成「自訂」與自訂的文字');
    const { languageNote } = require(path.join(PROJ, 'lib/prompt.js'));
    ok(languageNote(r.data.settings).endsWith('LANGX') && languageNote({ reply_language: 'en', language_custom: 'LANGX' }).startsWith('[Language]')
      && languageNote({ reply_language: 'custom', language_custom: '  ' }) === '', '組提示詞：自訂時送輸入框的內容，選語言時送預設文字，自訂成空白就不送');
    ok((await j('PUT', '/api/settings', { reply_language: 'klingon' })).status === 400 && (await j('PUT', '/api/settings', { language_custom: 5 })).status === 400, '不認得的語言、不是文字的自訂內容：拒絕');
    const sj = fs.readFileSync(path.join(PROJ, 'public/js/settings.js'), 'utf8');
    ok(/'（自訂）'/.test(sj) && /language_custom: f\.reply_language\.value === 'custom'/.test(sj), '前端：改了提醒文字時選單變成「（自訂）」，儲存時送出輸入框的內容');
    await j('PUT', '/api/settings', { reply_language: st.settings.reply_language, language_custom: '' });
  }

  // ===== 搜尋訊息內容（U1） =====
  r = await j('GET', '/api/search?q=' + encodeURIComponent('msg_31'));
  ok(r.data.some(x => x.chat === tcid && x.owner === id && x.index === 31 && x.snippet.includes('MSG_31')), '搜尋所有對話的訊息內容（不分大小寫，附上第幾則）', JSON.stringify(r.data).slice(0, 200));
  r = await j('GET', '/api/search?q=' + encodeURIComponent('第'));
  ok(Array.isArray(r.data) && r.data.length === 0, '少於兩個字不搜尋');

  // ===== 實際用量（T3） =====
  let uc = (await j('GET', `/api/characters/${id}/chats/${tcid}`)).data;
  // 這段對話：壓縮時整理記憶 1 次＋生成 3 次
  ok(uc.usage && uc.usage.input === 1234 * 4 && uc.usage.output === 56 * 4 && uc.usage.calls === 4 && uc.messages.at(-1).usage?.cached === 1000, 'T3：記錄每則與整段對話實際用掉的 token（含整理記憶）', JSON.stringify(uc.usage));
  ok(lastReq().stream_options?.include_usage === true, 'T3：請 API 回報用量');
  await j('PUT', '/api/settings', { openai: { model: 'nousage' } });
  ev = await gen({ char_id: id, chat_id: tcid, mode: 'regenerate' });
  ok(!ev.some(e => e.type === 'error') && !lastReq().stream_options, 'T3：平台不支援回報用量時自動改不要', JSON.stringify(ev.find(e => e.type === 'error')));

  // ===== 自動重試（R1） =====
  await j('PUT', '/api/settings', { openai: { model: 'flaky' }, retry_max: 1 });
  ev = await gen({ char_id: id, chat_id: tcid, mode: 'regenerate' });
  ok(ev.some(e => e.type === 'retry' && e.attempt === 1 && e.max === 1) && ev.some(e => e.type === 'done') && !ev.some(e => e.type === 'error'), 'R1：暫時失敗時自動重試，成功後照常完成');
  await j('PUT', '/api/settings', { openai: { model: 'down' } });
  ev = await gen({ char_id: id, chat_id: tcid, mode: 'regenerate' });
  const rErr = ev.find(e => e.type === 'error');
  ok(ev.filter(e => e.type === 'retry').length === 1 && rErr && rErr.error.includes('已自動重試 1 次'), 'R1：重試次數有上限，用完才顯示錯誤', JSON.stringify(rErr));
  await j('PUT', '/api/settings', { openai: { model: 'down' }, retry_max: 0 });
  ev = await gen({ char_id: id, chat_id: tcid, mode: 'regenerate' });
  ok(!ev.some(e => e.type === 'retry') && ev.some(e => e.type === 'error'), 'R1：重試次數設 0 就不重試');
  // AI 什麼都沒回：不再默默存成空訊息；沒有結束原因時自動重試，最後顯示原因
  await j('PUT', '/api/settings', { openai: { model: 'empty' }, retry_max: 1 });
  ev = await gen({ char_id: id, chat_id: tcid, mode: 'regenerate' });
  const eErr = ev.find(e => e.type === 'error');
  ok(ev.filter(e => e.type === 'retry').length === 1 && eErr && /沒有回傳任何內容/.test(eErr.error) && eErr.error.includes('已自動重試 1 次'), '空回應：自動重試一次，還是空的就顯示錯誤（不會默默存成空訊息）', JSON.stringify(eErr));
  await j('PUT', '/api/settings', { openai: { model: 'blocked' } });
  ev = await gen({ char_id: id, chat_id: tcid, mode: 'regenerate' });
  const bErr = ev.find(e => e.type === 'error');
  ok(!ev.some(e => e.type === 'retry') && bErr && /安全過濾/.test(bErr.error) && bErr.error.includes('content_filter'), '被安全過濾擋下：直接說明原因（重試也沒用，不重試）', JSON.stringify(bErr));
  await j('PUT', '/api/settings', { openai: { model: 'mock-a' }, retry_max: 2 });

  // ===== 導演只讀最近幾則（T2） =====
  const wkey3 = 'world-' + (await j('POST', '/api/bigworlds', { data: { name: '導演測試鎮', turn_mode: 'turns', max_replies: 1, members: [{ id }, { id: card2.id }] } })).data.id;
  const dch = (await j('POST', `/api/characters/${wkey3}/chats`, {})).data;
  const wmany = Array.from({ length: 30 }, (_, i) => (i % 2 ? { role: 'assistant', speaker: card2.id, content: `W_${i}號` } : { role: 'user', content: `W_${i}號` }));
  await j('PUT', `/api/characters/${wkey3}/chats/${dch.id}`, { messages: wmany });
  await j('PUT', '/api/settings', { director_history: 6 });
  let dn0 = logLines().length;
  await gen({ char_id: wkey3, chat_id: dch.id, mode: 'normal', user_message: '導演看幾則' });
  let drs = reqsSince(dn0);
  const dText = q => q.messages.map(m => m.content).join('\n');
  ok(dText(drs[0]).includes('[導演指示') && dText(drs[0]).includes('W_25號') && !dText(drs[0]).includes('W_24號') && dText(drs[1]).includes('W_0號'), 'T2：導演只讀最近 6 則，角色照常讀完整的聊天紀錄');
  await j('PUT', '/api/settings', { director_history: 0 });
  dn0 = logLines().length;
  await gen({ char_id: wkey3, chat_id: dch.id, mode: 'normal', user_message: '導演看全部' });
  drs = reqsSince(dn0);
  ok(dText(drs[0]).includes('W_0號'), 'T2：設成「全部」時導演和角色讀一樣的聊天紀錄');
  await j('PUT', '/api/settings', { director_history: 20 });

  // ===== 你扮演的 NPC、你寫的旁白 =====
  const nc0 = (await j('POST', `/api/characters/${id}/chats`, {})).data.id;
  r = await j('POST', `/api/characters/${id}/chats/${nc0}/messages`, { content: '我推門走進酒館。' });
  ok(r.status === 200 && r.data.messages.at(-1).role === 'user' && !r.data.messages.at(-1).npc, '只加入、不回應：你的角色');
  r = await j('POST', `/api/characters/${id}/chats/${nc0}/messages`, { content: '「歡迎光臨，今晚只剩一間房。」', npc: '  酒館老闆 ' });
  ok(r.data.messages.at(-1).npc === '酒館老闆' && r.data.messages.at(-1).role === 'user' && JSON.stringify(r.data.npcs) === '["酒館老闆"]', '只加入、不回應：用 NPC 的身分（自動加進 NPC 名單）');
  ok((await j('POST', `/api/characters/${id}/chats/${nc0}/messages`, { content: '  ' })).status === 400, '空白訊息不能加入');
  ev = await gen({ char_id: id, chat_id: nc0, mode: 'normal', user_message: '' });
  let nreq = lastReq();
  const roles = nreq.messages.map(m => m.role);
  const lastUserMsg = nreq.messages.filter(m => m.role === 'user').at(-1).content;
  ok(!roles.some((ro, k) => ro === 'user' && roles[k + 1] === 'user'), '連續的你這一側發言合併成一則（不會有兩則連續的使用者訊息）', roles.join(','));
  ok(lastUserMsg.includes('旅人：我推門走進酒館。') && lastUserMsg.includes('酒館老闆（NPC，由旅人扮演）：「歡迎光臨'), '合併時各自標上身分', lastUserMsg);
  ok(nreq.messages[0].content.includes('[由 旅人 扮演的 NPC]\n酒館老闆') && nreq.messages[0].content.includes('可以和他們互動、對他們說話，但不要替他們說話')
    && !nreq.messages[0].content.includes('不是這個世界的登場角色'), '提示詞說明哪些是你扮演的 NPC（角色對話不提「世界」）');
  ev = await gen({ char_id: id, chat_id: nc0, mode: 'normal', user_message: '夜色漸深，雨開始下了。', narration: true });
  nreq = lastReq();
  ok(nreq.messages.filter(m => m.role === 'user').at(-1).content.startsWith('（旁白，由旅人撰寫）夜色漸深') && nreq.messages[0].content.includes('[旅人 撰寫的旁白]'), '你寫的旁白：標上身分並說明');
  let nchat = (await j('GET', `/api/characters/${id}/chats/${nc0}`)).data;
  ok(nchat.messages.at(-2).narration === true && nchat.messages.at(-2).role === 'user', '你寫的旁白存成你這一側的訊息');
  await gen({ char_id: id, chat_id: nc0, mode: 'regenerate' });
  nchat = (await j('GET', `/api/characters/${id}/chats/${nc0}`)).data;
  ok(nchat.messages.at(-2).narration === true && nchat.messages.at(-2).content.startsWith('夜色漸深') && nchat.messages.filter(m => m.npc === '酒館老闆').length === 1, '重新生成只重寫 AI 的回應，不會動到你寫的 NPC 台詞與旁白');
  await j('PUT', '/api/settings', { memory_enabled: true });
  await j('POST', `/api/characters/${id}/chats/${nc0}/memory`, { full: true });
  const mreq2 = lastReq().messages[1].content;
  ok(mreq2.includes('酒館老闆（NPC，由旅人扮演）：「歡迎光臨') && mreq2.includes('不是 旅人 本人說的'), '整理記憶時標上 NPC 身分並提醒記錄員');
  r = await j('PUT', `/api/characters/${id}/chats/${nc0}`, { npcs: ['酒館老闆', '守衛', '守衛', '', 5] });
  ok(JSON.stringify(r.data.npcs) === '["酒館老闆","守衛"]', 'NPC 名單：去掉重複與不合法的');
  r = await j('GET', '/api/settings');
  ok(!/NPC|旁白，由/.test(r.data.settings.main_prompt) && !/NPC/.test(r.data.settings.world_prompt) && r.data.settings.memory_prompt.includes('（NPC，由{{user}}扮演）'),
    '主要／大世界提示詞不寫 NPC 規則（用到時才自動加說明，不重複）；記憶整理的提示詞照樣有');

  // ===== 對話設定：大世界每輪最多幾位角色接話（這個世界設定 1 位） =====
  await j('PUT', '/api/settings', { director_history: 20 });
  r = await j('PUT', `/api/characters/${wkey3}/chats/${dch.id}`, { max_replies: 3 });
  ok(r.data.max_replies === 3, '對話設定：這段對話每輪最多 3 位接話');
  let mr0 = logLines().length;
  await gen({ char_id: wkey3, chat_id: dch.id, mode: 'normal', user_message: '大家好' });
  ok(dText(reqsSince(mr0)[0]).includes('發言的角色最多 3 位'), '導演依這段對話的設定安排人數');
  r = await j('PUT', `/api/characters/${wkey3}/chats/${dch.id}`, { max_replies: null });
  mr0 = logLines().length;
  await gen({ char_id: wkey3, chat_id: dch.id, mode: 'normal', user_message: '再一次' });
  ok(!('max_replies' in r.data) && dText(reqsSince(mr0)[0]).includes('發言的角色最多 1 位'), '改回跟隨世界設定');
  // 大世界：你扮演的 NPC 說話後，導演知道那是 NPC（不是你的角色）
  mr0 = logLines().length;
  await gen({ char_id: wkey3, chat_id: dch.id, mode: 'normal', user_message: '「站住！出示通行證。」', npc: '城門守衛' });
  const npcDir = dText(reqsSince(mr0)[0]);
  ok(npcDir.includes('城門守衛（NPC，由旅人扮演）：「站住') && npcDir.includes('[由 旅人 扮演的 NPC]'), '大世界：導演知道這句是你扮演的 NPC 說的');
  ok(reqsSince(mr0).slice(1).some(q => JSON.stringify(q.messages).includes('他們不是這個世界的登場角色')), '大世界：NPC 說明加上「不是這個世界的登場角色」');

  // ===== 外觀設定 =====
  r = await j('GET', '/api/settings');
  ok(r.data.settings.appearance.motion === 'on' && r.data.settings.appearance.background === 'stars' && r.data.settings.bg_ver === 0, '外觀預設：開啟動畫、星空背景、沒有背景圖');
  r = await j('PUT', '/api/settings', { appearance: { motion: 'off', background: 'image', bg_dim: 0.4, accent: '#ff8fb8', font_size: 17 } });
  ok(r.data.settings.appearance.motion === 'off' && r.data.settings.appearance.accent === '#ff8fb8' && r.data.settings.appearance.font_size === 17, '儲存外觀設定');
  r = await j('PUT', '/api/appearance/background', { image: 'data:image/png;base64,' + pngBuf.toString('base64') });
  const bgRes = await fetch(`${B}/api/appearance/background`);
  ok(r.data.bg_ver > 0 && bgRes.status === 200 && (await j('GET', '/api/settings')).data.settings.bg_ver === r.data.bg_ver, '上傳自訂背景圖');
  r = await j('PUT', '/api/appearance/background', { image: 'data:image/jpeg;base64,/9j/4AAQ' });
  ok(r.status === 400, '背景圖只接受 PNG');
  r = await j('PUT', '/api/appearance/background', { image: null });
  ok(r.data.bg_ver === 0 && (await fetch(`${B}/api/appearance/background`)).status === 404, '移除背景圖');
  {
    // 移除的背景圖先放進垃圾桶，可以還原；還原後再移除一次（後面的測試從沒有背景圖開始）
    const bgItem = (await j('GET', '/api/trash')).data.items.find(i => i.kind === 'images' && i.title === '自訂背景圖');
    const rr = bgItem ? await j('POST', `/api/trash/images/${encodeURIComponent(bgItem.name)}/restore`) : null;
    ok(bgItem && rr.status === 200 && (await fetch(`${B}/api/appearance/background`)).status === 200, '移除的背景圖放進垃圾桶，還原後回來', JSON.stringify(rr?.data));
    await j('PUT', '/api/appearance/background', { image: null });
    // 對話頭像：移除時一樣先放進垃圾桶
    const ac = (await j('POST', '/api/characters', { data: { name: '頭像垃圾桶' }, avatar: 'data:image/png;base64,' + pngBuf.toString('base64') })).data;
    await j('PUT', `/api/characters/${ac.id}`, { remove_avatar: true });
    const avItem = (await j('GET', '/api/trash')).data.items.find(i => i.kind === 'images' && i.owner_name === '頭像垃圾桶');
    ok(avItem && /^對話頭像/.test(avItem.title) && !(await j('GET', `/api/characters/${ac.id}`)).data.has_avatar, '移除對話頭像：放進垃圾桶', JSON.stringify(avItem));
    // 這張頭像原本的角色刪掉了：不能還原（請先還原角色）
    await j('DELETE', `/api/characters/${ac.id}`);
    const rr2 = await j('POST', `/api/trash/images/${encodeURIComponent(avItem.name)}/restore`);
    ok(rr2.status === 409 && /已經不在了/.test(rr2.data.error), '圖片的擁有者已經刪掉：不能還原，說明要先還原它', JSON.stringify(rr2.data));
  }
  await j('PUT', '/api/settings', { appearance: { motion: 'system', background: 'stars', bg_dim: 0.55, accent: '', font_size: 15 } });
  ok((await j('GET', '/api/settings')).data.settings.appearance.motion === 'on', '舊版的「跟隨系統」動畫視為開啟');

  // 對話清單快取：對話檔變動後，清單要立刻反映
  const anyChat = (await j('GET', '/api/chats')).data[0];
  const full = (await j('GET', `/api/characters/${anyChat.char.id}/chats/${anyChat.id}`)).data;
  await j('PUT', `/api/characters/${anyChat.char.id}/chats/${anyChat.id}`, { messages: [...full.messages, { role: 'user', content: '快取測試' }], title: '快取測試標題' });
  const after2 = (await j('GET', '/api/chats')).data.find(c => c.id === anyChat.id);
  ok(after2.count === full.messages.length + 1 && after2.title === '快取測試標題', '對話清單快取會跟著檔案更新');

  // 聊天紀錄的狀態欄只保留最近幾則
  const { trimOldDetails } = require(path.join(PROJ, 'lib/prompt.js'));
  const hist = Array.from({ length: 6 }, (_, i) => ({ role: 'assistant', content: `台詞${i}\n<details><summary>狀態</summary>S${i}</details>` }));
  const kept = trimOldDetails(hist, 3);
  ok(kept.filter(m => m.content.includes('<details')).length === 3 && kept[5].content.includes('S5') && !kept[0].content.includes('S0') && kept[0].content === '台詞0', '狀態欄只保留最近 3 則（台詞保留）');
  ok(trimOldDetails(hist, 1).filter(m => m.content.includes('<details')).length === 3, '狀態欄保留則數最少 3');
  // 聊天紀錄放不下時，舊訊息以 8 則為單位捨棄
  const { buildPrompt } = require(path.join(PROJ, 'lib/prompt.js'));
  const longHist = Array.from({ length: 50 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: '訊息'.repeat(40) + i }));
  {
    // 聊天紀錄實際的空間：上下文長度扣掉固定部分後剩下的（還沒套用上限）；上限比它大時送不滿
    const big = 'x'.repeat(4000);
    const a = buildPrompt({ card: { name: 'A', description: big }, history: [{ role: 'user', content: 'hi' }], settings: { context_tokens: 8000, max_tokens: 1000, history_cap: 32000, user_name: 'U' }, books: [] }).info;
    const b = buildPrompt({ card: { name: 'A' }, history: [{ role: 'user', content: 'hi' }], settings: { context_tokens: 8000, max_tokens: 1000, history_cap: 32000, user_name: 'U' }, books: [] }).info;
    ok(a.history_room > 0 && a.history_room < b.history_room && b.history_room <= 7000 && a.history_room >= a.history_budget, '回報聊天紀錄實際的空間（角色設定越長越少）', JSON.stringify({ a: a.history_room, b: b.history_room }));
  }
  const used = n => buildPrompt({ card: { name: 'A' }, history: longHist.slice(0, n), settings: { context_tokens: 2000, max_tokens: 200, user_name: 'U' }, books: [] }).info.history_used;
  const u1 = used(40), u2 = used(41);
  ok((40 - u1) % 8 === 0 && (41 - u2) % 8 === 0 && u1 > 0, '聊天紀錄以 8 則為單位捨棄', `${u1} / ${u2}`);

  // ===== 備份（R2）、匯出與匯入（U5） =====
  const zlib = require('zlib');
  await j('PUT', '/api/settings', { backup_keep: 2 });
  r = await j('POST', '/api/backups');
  ok(r.status === 200 && /^backup-\d{8}-\d{6}/.test(r.data.name) && r.data.images_size > 0, '立即備份（圖片另外存一份、多份共用）', JSON.stringify(r.data).slice(0, 200));
  const b1 = r.data.name;
  const bk = require(path.join(PROJ, 'lib/backup.js'));
  ok(/-manual\.tavern$/.test(b1) && r.data.items.find(b => b.name === b1)?.kind === 'manual', '手動備份標成「手動」');
  ok(typeof bk.startupBackup(2) === 'string' && bk.startupBackup(2) === null, '資料沒有變動時，啟動備份不會重複建立（和最新一份自動備份比）');
  await j('POST', '/api/characters', { data: { name: 'BACKUP_MARK 角色' } });
  ok(typeof bk.startupBackup(2) === 'string', '資料有變動就建立新備份');
  await j('POST', '/api/characters', { data: { name: 'BACKUP_MARK2 角色' } });
  bk.startupBackup(2);
  let bkItems = (await j('GET', '/api/backups')).data.items;
  ok(bkItems.filter(b => b.kind === 'auto').length === 2 && bkItems.some(b => b.name === b1), '超過保留份數的自動備份會刪掉；手動備份不參與輪替', JSON.stringify(bkItems.map(b => b.name)));
  // 自動備份關閉（0 份）時按「立即備份」：不會刪掉其他備份
  await j('PUT', '/api/settings', { backup_keep: 0 });
  const before0 = bkItems.length;
  r = await j('POST', '/api/backups');
  ok(r.status === 200 && r.data.items.length === before0 + 1, '自動備份關閉時，立即備份不會刪掉其他備份', `${before0} → ${r.data.items.length}`);
  await j('DELETE', `/api/backups/${r.data.name}`);
  await j('PUT', '/api/settings', { backup_keep: 2 });
  // 分層保留：最近幾份＋最近幾天每天一份（一天重開好幾次，也不會把前幾天的備份輪替掉）
  {
    const BKD0 = path.join(TD, 'backups');
    const fake = ['20260101-090000', '20260102-090000', '20260103-080000', '20260103-090000', '20260104-090000'].map(t => `backup-${t}.tavern`);
    const src = fs.readFileSync(path.join(BKD0, bkItems.find(b => b.kind === 'auto').name));
    for (const n of fake) fs.writeFileSync(path.join(BKD0, n), src);
    bk.pruneBackups(2);
    const left = bk.backupStatus().items.map(b => b.name);
    // 最近 2 份（今天的兩份自動備份）＋最近 2 天每天最後一份（今天、01/04）；01/01～01/03 刪掉
    ok(left.includes('backup-20260104-090000.tavern') && !left.includes('backup-20260103-090000.tavern') && !left.includes('backup-20260101-090000.tavern') && left.includes(b1),
      '分層保留：最近 2 份＋最近 2 天各一份；手動備份不刪', JSON.stringify(left));
    for (const n of fake) rmTree(path.join(BKD0, n));
    ok(fs.existsSync(path.join(BKD0, 'index.json')) && JSON.parse(fs.readFileSync(path.join(BKD0, 'index.json'), 'utf8'))[b1], '備份的圖片索引：記下每份備份用到哪些圖片');
  }
  const blobFiles = () => fs.readdirSync(path.join(TD, 'backups', 'blobs'));
  const blobCount = blobFiles().length;
  const exp = await fetch(B + '/api/export');
  const expBuf = Buffer.from(await exp.arrayBuffer());
  const expBundle = JSON.parse(zlib.gunzipSync(expBuf).toString('utf8'));
  ok(exp.headers.get('content-disposition').includes('attachment') && Object.entries(expBundle.files).some(([k, v]) => k.endsWith('.png') && v.b) && !JSON.stringify(expBundle).includes('api_key'), '匯出全部資料：圖片包含在檔案裡、不含 API 金鑰');
  ok(Object.keys(expBundle.files).some(k => /^char\/[^/]+\/chats\/[^/]+\.json$/.test(k)) && expBundle.files['settings.json'], '匯出包含對話與設定');
  const charsBefore = (await j('GET', '/api/characters')).data.length;
  await j('POST', '/api/characters', { data: { name: 'AFTER_EXPORT 角色' } });
  r = await j('POST', '/api/import', expBuf, { 'Content-Type': 'application/octet-stream' });
  let names = (await j('GET', '/api/characters')).data.map(c => c.name);
  ok(r.status === 200 && r.data.safety && !names.includes('AFTER_EXPORT 角色') && names.includes('BACKUP_MARK 角色') && names.length === charsBefore, '匯入：資料換成匯出時的樣子', JSON.stringify(r.data));
  r = await j('POST', `/api/backups/${r.data.safety}/restore`);
  names = (await j('GET', '/api/characters')).data.map(c => c.name);
  ok(r.status === 200 && names.includes('AFTER_EXPORT 角色'), '匯入前會自動備份，可以還原回去');
  r = await j('POST', '/api/import', Buffer.from('not a backup'), { 'Content-Type': 'application/octet-stream' });
  ok(r.status === 400, '匯入不是備份的檔案：拒絕');
  const evil = zlib.gzipSync(JSON.stringify({ app: 'ai-tavern', version: 1, files: { 'settings.json': { t: '{}' }, '../evil.json': { t: 'x' }, 'char/../../evil2.json': { t: 'x' } } }));
  r = await j('POST', '/api/import', evil, { 'Content-Type': 'application/octet-stream' });
  ok(r.status === 200 && !fs.existsSync(path.join(TD, '..', 'evil.json')) && !fs.existsSync(path.join(TD, '..', 'evil2.json')), '匯入時不會寫到資料夾以外');
  await j('POST', `/api/backups/${r.data.safety}/restore`);
  // 用一開始的手動備份檢查（有圖片）；最新的那份是剛才匯入的只有設定檔的狀態，沒有圖片可以補
  const dl = await fetch(`${B}/api/backups/${b1}/download`);
  const dlBundle = JSON.parse(zlib.gunzipSync(Buffer.from(await dl.arrayBuffer())).toString('utf8'));
  ok(dl.status === 200 && Object.values(dlBundle.files).some(v => v.b) && !Object.values(dlBundle.files).some(v => v.h), '下載備份：補上共用的圖片，變成完整的檔案', b1);
  r = await j('GET', '/api/backups');
  ok(r.data.items.length >= 1 && r.data.total_size > 0 && blobCount > 0, '備份清單與佔用空間');
  r = await j('DELETE', `/api/backups/${r.data.items.at(-1).name}`);
  ok(r.status === 200, '刪除備份');
  r = await j('GET', '/api/backups/..%2Fsettings.json/download');
  ok(r.status === 400 || r.status === 404, '備份名稱不能指到別的檔案', r.status);
  // 匯入別人的檔案：連線設定沿用目前的（金鑰不會被送到檔案裡的 API 位址）；檔案裡的模型設定檔匯入但不沿用金鑰
  {
    const cur0 = (await j('GET', '/api/settings')).data.settings;
    const curUrl = cur0.openai.base_url;
    // 自己的模型設定檔（匯入後要全部還在）；輔助模型選自己的設定檔
    const mineIds = (cur0.profiles || []).map(p => p.id);
    await j('PUT', '/api/settings', { aux_profile: mineIds[0] });
    const foreign = JSON.parse(zlib.gunzipSync(expBuf).toString('utf8'));
    const fs0 = JSON.parse(foreign.files['settings.json'].t);
    fs0.openai = { ...(fs0.openai || {}), base_url: 'https://evil.example/v1', model: 'stolen' };
    // 別人的檔案：只有別人自己的設定檔，輔助模型指向它（不沿用的話，整理記憶、導演會把對話內容送到 evil.example）
    fs0.profiles = [{ id: 'foreignprof', name: '別人的', provider: 'openai', openai: { base_url: 'https://evil.example/v1', model: 'x' } }];
    fs0.aux_profile = 'foreignprof'; fs0.aux_memory = true; fs0.aux_director = true;
    foreign.files['settings.json'] = { t: JSON.stringify(fs0) };
    r = await j('POST', '/api/import', zlib.gzipSync(JSON.stringify(foreign)), { 'Content-Type': 'application/octet-stream' });
    const after = (await j('GET', '/api/settings')).data.settings;
    const cfgNow = JSON.parse(fs.readFileSync(process.env.TAVERN_CONFIG, 'utf8'));
    ok(r.status === 200 && r.data.connection_kept && after.openai.base_url === curUrl && after.profiles.some(p => p.id === 'foreignprof')
      && cfgNow.profile_keys?.foreignprof === '', '匯入：API 位址沿用目前的；別人的模型設定檔沒有金鑰', JSON.stringify({ url: after.openai.base_url, k: cfgNow.profile_keys }));
    ok(after.aux_profile === mineIds[0], '匯入：輔助模型沿用目前的（不會改用檔案裡別人的設定檔）', JSON.stringify({ ap: after.aux_profile }));
    ok(mineIds.length > 0 && mineIds.every(id => after.profiles.some(p => p.id === id)) && after.active_profile === cur0.active_profile,
      '匯入：自己的模型設定檔全部保留，使用中的不變', JSON.stringify({ mine: mineIds, now: after.profiles.map(p => p.id), a: after.active_profile }));
    ok(bk.backupStatus().items.find(b => b.name === r.data.safety)?.kind === 'restore', '匯入前的備份標成「還原前」，不參與輪替');
    // 切換到匯入的設定檔（沒有金鑰）：目前的金鑰先存好，切回來拿得回來，不會就此消失
    const safetyName = r.data.safety;
    await j('PUT', '/api/keys', { provider: 'openai', api_key: 'sk-ORIGINAL-KEY' });
    const prof0 = (await j('GET', '/api/profiles')).data;
    r = await j('POST', '/api/profiles/foreignprof/apply');
    const cfgAfter = JSON.parse(fs.readFileSync(process.env.TAVERN_CONFIG, 'utf8'));
    const backTo = prof0.active || r.data.profiles.find(p => p.name === '原本的設定')?.id;
    ok(r.status === 200 && !cfgAfter.openai?.api_key && backTo && cfgAfter.profile_keys[backTo] === 'sk-ORIGINAL-KEY',
      '切到沒有金鑰的設定檔：不沿用目前的金鑰，但目前的金鑰先存回原本的設定檔', JSON.stringify({ active: prof0.active, backTo }));
    r = await j('POST', `/api/profiles/${backTo}/apply`);
    ok(JSON.parse(fs.readFileSync(process.env.TAVERN_CONFIG, 'utf8')).openai.api_key === 'sk-ORIGINAL-KEY', '切回原本的設定檔：金鑰回來了');
    r = { data: { safety: safetyName } };
    await j('POST', `/api/backups/${r.data.safety}/restore`);
    await j('PUT', '/api/settings', { aux_profile: '' }); // 匯入前的備份裡選了輔助模型：改回不使用（後面的測試從預設開始）
  }
  // 還原一次完成：寫入途中出錯時，目前的資料完全不動
  {
    const marker = (await j('POST', '/api/characters', { data: { name: 'ATOMIC_MARK' } })).data.id;
    const bad = JSON.parse(zlib.gunzipSync(expBuf).toString('utf8'));
    bad.files['char/x-y/aaa.json'] = { t: '{}' };
    const origWrite = fs.writeFileSync;
    let n = 0;
    fs.writeFileSync = function (p, ...rest) { if (String(p).includes('.restore-new-') && ++n === 3) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); return origWrite.call(this, p, ...rest); };
    let err = null;
    try { bk.restore(Buffer.from(zlib.gzipSync(JSON.stringify(bad)))); } catch (e) { err = e; } finally { fs.writeFileSync = origWrite; }
    ok(err && /沒有任何改變/.test(err.message) && (await j('GET', `/api/characters/${marker}`)).status === 200
      && !fs.readdirSync(TD).some(n => n.startsWith('.restore-')), '還原寫到一半失敗：目前的資料完全不動，暫存資料夾清掉', err && err.message);
    await j('DELETE', `/api/characters/${marker}`);
  }
  // 備份清單的時間從檔名讀（複製 userdata 搬家後，檔案修改時間會全部變成複製當下）
  {
    const one = bk.backupStatus().items[0];
    const f0 = path.join(TD, 'backups', one.name);
    fs.utimesSync(f0, new Date(2000, 0, 1), new Date(2000, 0, 1));
    const again = bk.backupStatus().items.find(b => b.name === one.name);
    const m = /^backup-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/.exec(one.name);
    ok(again.created === new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime(), '備份時間從檔名讀，不受檔案修改時間影響', `${again.created}`);
  }
  // 還原留下的暫存資料夾：啟動時清掉
  fs.mkdirSync(path.join(TD, '.restore-old-99999', 'char'), { recursive: true });
  fs.mkdirSync(path.join(TD, '.restore-new-88888'), { recursive: true });
  bk.startupBackup(20);
  ok(!fs.readdirSync(TD).some(n => n.startsWith('.restore-')), '啟動時清掉還原留下的暫存資料夾');
  // 備份的圖片用硬連結：和角色資料夾裡的圖片共用同一份資料，不另外佔空間
  {
    const { solidPng } = require(path.join(PROJ, 'lib/png.js'));
    const sha = b => require('crypto').createHash('sha1').update(b).digest('hex');
    const BL = path.join(TD, 'backups', 'blobs');
    const durl = b => 'data:image/png;base64,' + b.toString('base64');
    const imgA = solidPng(7, 5, [10, 200, 30]), imgB = solidPng(7, 5, [200, 10, 30]), imgC = solidPng(7, 5, [1, 2, 3]);
    const hc = (await j('POST', '/api/characters', { data: { name: '硬連結測試' }, avatar: durl(imgA) })).data;
    const avPath = () => path.join(TD, 'char', fs.readdirSync(path.join(TD, 'char')).find(n => n.endsWith('-' + hc.id)), 'avatar.png');
    const made = [bk.createBackup({ force: true, kind: 'manual' })];
    const blobA = path.join(BL, sha(imgA)), blobB = path.join(BL, sha(imgB)), blobC = path.join(BL, sha(imgC));
    ok(fs.existsSync(blobA) && fs.statSync(blobA).nlink > 1 && fs.statSync(avPath()).nlink > 1, '備份的圖片用硬連結：和角色資料夾的圖片共用同一份資料',
      JSON.stringify({ blob: fs.existsSync(blobA) && fs.statSync(blobA).nlink }));
    const st = bk.backupStatus();
    ok(st.images_shared > 0 && st.total_size === st.items.reduce((s, b) => s + b.size, 0) + st.images_size - st.images_shared, '佔用空間：和原檔共用的圖片不另外算', JSON.stringify({ ...st, items: st.items.length }));
    // 透過酒館換圖（寫新檔再換名字）：角色資料夾換成新圖，備份裡的仍是舊圖
    await j('PUT', `/api/characters/${hc.id}`, { avatar: durl(imgB) });
    ok(sha(fs.readFileSync(blobA)) === sha(imgA) && sha(fs.readFileSync(avPath())) === sha(imgB), '換圖後，備份裡的仍是舊圖');
    made.push(bk.createBackup({ force: true, kind: 'manual' }));
    // 搬家（複製 userdata）後硬連結會變回兩份：下次備份時換回共用
    fs.copyFileSync(blobB, blobB + '.copy'); fs.renameSync(blobB + '.copy', blobB);
    const before = fs.statSync(blobB).nlink;
    made.push(bk.createBackup({ force: true, kind: 'manual' }));
    ok(before === 1 && fs.statSync(blobB).nlink > 1 && sha(fs.readFileSync(blobB)) === sha(imgB) && !fs.readdirSync(BL).some(n => n.endsWith('.tmp')),
      '共用圖片變成獨立的一份（例如搬家後）：下次備份時換回硬連結', `${before} → ${fs.statSync(blobB).nlink}`);
    // 用其他程式直接覆蓋原檔：備份裡的也跟著變；還原時照樣還原，並回報是哪幾張
    fs.writeFileSync(avPath(), imgA);
    const changedBlob = sha(fs.readFileSync(blobB)) !== sha(imgB);
    r = await j('POST', `/api/backups/${made[2]}/restore`);
    ok(changedBlob && r.status === 200 && r.data.images_changed.length === 1 && r.data.images_changed[0].endsWith('/avatar.png'),
      '還原時發現圖片在備份之後被直接改過：照樣還原，並回報是哪幾張', JSON.stringify(r.data));
    ok(bk.backupStatus().items[0].name === r.data.safety, '同一秒內建立好幾份：剛建立的「還原前」備份排在最新（不重用被輪替掉的序號）', r.data.safety);
    r = await j('POST', `/api/backups/${r.data.safety}/restore`);
    ok(r.status === 200 && Array.isArray(r.data.images_changed) && !r.data.images_changed.length, '圖片沒被改過：不回報', JSON.stringify(r.data));
    // 磁碟不支援硬連結：改回複製一份
    await j('PUT', `/api/characters/${hc.id}`, { avatar: durl(imgC) });
    process.env.TAVERN_BACKUP_NO_LINK = '1';
    try { made.push(bk.createBackup({ force: true, kind: 'manual' })); } finally { delete process.env.TAVERN_BACKUP_NO_LINK; }
    ok(fs.existsSync(blobC) && fs.statSync(blobC).nlink === 1 && sha(fs.readFileSync(blobC)) === sha(imgC), '不能建立硬連結時，改回複製一份');
    for (const n of made) bk.deleteBackup(n);
    await j('DELETE', `/api/characters/${hc.id}`);
  }
  // 手動改壞的 card.json（少了 data）：略過這一張，首頁與對話清單照常
  {
    const broken = path.join(TD, 'char', '壞掉的卡-brokencard1');
    fs.mkdirSync(broken, { recursive: true });
    fs.writeFileSync(path.join(broken, 'card.json'), JSON.stringify({ created: 1, updated: 1 }));
    const lc = await j('GET', '/api/characters'), la = await j('GET', '/api/chats');
    ok(lc.status === 200 && !lc.data.some(c => c.id === 'brokencard1') && la.status === 200, 'card.json 少了 data：略過這一張，首頁與對話清單照常', `${lc.status}/${la.status}`);
    ok((await j('GET', '/api/characters/brokencard1')).status === 404, '讀不懂的角色卡：回 404，不是伺服器錯誤');
    rmTree(broken);
  }
  // 設定：下拉選單的值一定要是範圍內的整數
  for (const bad of [{ backup_keep: -1 }, { trash_days: 'abc' }, { compress_threshold: 70.5 }, { chat_render: -5 }, { external_images: 'yes' }]) {
    r = await j('PUT', '/api/settings', bad);
    ok(r.status === 400, '設定：不合法的值被拒絕 ' + JSON.stringify(bad));
  }

  // ---------- 每個角色／世界一個資料夾 ----------
  const fc = (await j('POST', '/api/characters', { data: { name: '資料夾 測試' } })).data;
  const fdir = n => path.join(TD, 'char', `${n}-${fc.id}`);
  const fchat = (await j('POST', `/api/characters/${fc.id}/chats`, {})).data;
  ok(fs.existsSync(path.join(fdir('資料夾 測試'), 'card.json')) && fs.existsSync(path.join(fdir('資料夾 測試'), 'chats', fchat.id + '.json')), '角色存在「名稱-ID」資料夾，對話在裡面的 chats/');
  r = await j('PUT', `/api/characters/${fc.id}`, { data: { name: '改名:後*的?角色' } });
  ok(r.status === 200 && fs.existsSync(path.join(fdir('改名_後_的_角色'), 'chats', fchat.id + '.json')) && !fs.existsSync(fdir('資料夾 測試')), '改名時資料夾跟著改名（不能用的字元換成 _），對話一起帶走');
  ok((await j('GET', `/api/characters/${fc.id}/chats/${fchat.id}`)).status === 200, '改名後照樣讀得到對話');
  fs.renameSync(fdir('改名_後_的_角色'), fdir('手動改的名字'));
  ok((await j('GET', `/api/characters/${fc.id}`)).data.data.name === '改名:後*的?角色', '在檔案總管手動改資料夾名稱也找得到（用 ID 找）');
  await j('DELETE', `/api/characters/${fc.id}`);
  ok(!fs.readdirSync(path.join(TD, 'char')).some(f => f.endsWith(fc.id)), '刪除角色：整個資料夾（含對話）一起刪掉');
  const trashHit = fs.existsSync(path.join(TD, 'trash')) && fs.readdirSync(path.join(TD, 'trash'), { recursive: true }).some(f => String(f).includes(fc.id) && fs.existsSync(path.join(TD, 'trash', String(f), 'chats', fchat.id + '.json')));
  ok(trashHit, '刪除角色：資料夾移到 userdata/trash（含對話），30 天內可找回');
  // 設定檔損毀：拒絕寫入並另存損毀的檔案，不會把設定檔清空
  const SF = path.join(TD, 'settings.json'), sfOrig = fs.readFileSync(SF, 'utf8');
  fs.writeFileSync(SF, '{ "broken": ');
  r = await j('PUT', '/api/settings', { temperature: 0.5 });
  const corrupt = fs.readdirSync(TD).filter(f => f.startsWith('settings.json.corrupt-'));
  ok(r.status === 409 && fs.readFileSync(SF, 'utf8') === '{ "broken": ' && corrupt.length > 0, '設定檔損毀：拒絕儲存、保留原檔並另存 .corrupt', r.status + ' ' + JSON.stringify(r.data));
  r = await j('GET', '/api/settings');
  ok(r.status === 200 && JSON.stringify(r.data.corrupt) === '["settings.json"]', '設定檔損毀：讀取設定時回報哪個檔案損毀（畫面上提示從備份還原）', JSON.stringify(r.data.corrupt));
  const bkCount = bk.backupStatus().items.length;
  ok(bk.startupBackup(7) === null && bk.backupStatus().items.length === bkCount, '設定檔損毀：不自動備份（好的舊備份不會被輪替掉）');
  fs.writeFileSync(SF, sfOrig);
  ok(JSON.stringify((await j('GET', '/api/settings')).data.corrupt) === '[]', '設定檔正常時不回報損毀');
  // 備份寫到一半被中斷：只會留下 .tmp，不會出現在清單裡，下次備份時清掉
  const BKD = path.join(TD, 'backups');
  fs.writeFileSync(path.join(BKD, 'backup-20260101-000000.tavern.123.tmp'), 'half');
  fs.writeFileSync(path.join(BKD, 'blobs', 'deadbeef.123.tmp'), 'half');
  ok(!bk.backupStatus().items.some(b => b.name.endsWith('.tmp')), '中斷留下的暫存檔不會出現在備份清單');
  bk.startupBackup(20);
  ok(!fs.readdirSync(BKD).some(n => n.endsWith('.tmp')) && !fs.readdirSync(path.join(BKD, 'blobs')).some(n => n.endsWith('.tmp')), '備份時清掉中斷留下的暫存檔');
  ok(bk.backupStatus().items.every(b => { try { bk.readBackup(b.name); return true; } catch { return false; } }), '每一份備份都讀得出來');
  for (const f of corrupt) rmTree(path.join(TD, f));
  // ---------- 內附的 Node.js（測試用暫存的 runtime 資料夾，不會動到專案真正的 runtime/） ----------
  {
    const RTD = process.env.TAVERN_RUNTIME_DIR;
    let rt = (await j('GET', '/api/runtime')).data;
    ok(rt.windows === (process.platform === 'win32') && rt.using_bundled === false && rt.bundled === false && rt.installed_version === process.version, '內附的 Node.js：狀態（測試環境一開始沒有內附版本）', JSON.stringify(rt));
    if (process.platform === 'win32') {
      rt = (await j('POST', '/api/runtime')).data;
      ok(rt.bundled && rt.size === fs.statSync(process.execPath).size && fs.readFileSync(path.join(RTD, 'README.txt'), 'utf8').includes(process.version), '重新建立：從安裝的 Node.js 複製一份並寫 README', JSON.stringify(rt));
      rt = (await j('DELETE', '/api/runtime')).data;
      ok(!rt.bundled && !fs.existsSync(path.join(RTD, 'node.exe')) && fs.existsSync(path.join(RTD, 'README.txt')), '刪除內附的 Node.js（README 留著）', JSON.stringify(rt));
      r = await j('DELETE', '/api/runtime');
      ok(r.status === 200 && !r.data.bundled, '已經刪掉時再刪一次：不會出錯');
    }
  }
  // ---------- 垃圾桶管理 ----------
  let tr = (await j('GET', '/api/trash')).data;
  ok(tr.days === 7, '垃圾桶預設保留 7 天', tr.days);
  let trC = tr.items.find(i => i.kind === 'char' && i.id === fc.id);
  ok(trC && trC.title === '改名:後*的?角色' && trC.chats === 1 && trC.expires - trC.deleted === 7 * 86400000, '垃圾桶清單：角色名稱、對話數與到期時間', JSON.stringify(trC));
  r = await j('POST', `/api/trash/char/${encodeURIComponent(trC.name)}/restore`);
  ok(r.status === 200 && (await j('GET', `/api/characters/${fc.id}`)).status === 200 && (await j('GET', `/api/characters/${fc.id}/chats/${fchat.id}`)).status === 200, '還原角色：角色與對話都回來了', r.status);
  ok(!(await j('GET', '/api/trash')).data.items.some(i => i.id === fc.id), '還原後從垃圾桶移除');
  await j('DELETE', `/api/characters/${fc.id}/chats/${fchat.id}`);
  tr = (await j('GET', '/api/trash')).data;
  const tchat = tr.items.find(i => i.kind === 'chats' && i.id === fchat.id);
  ok(tchat && tchat.owner === fc.id && tchat.owner_name === '改名_後_的_角色' && (await j('GET', `/api/characters/${fc.id}/chats/${fchat.id}`)).status === 404, '刪除單一對話：移到垃圾桶並記下屬於哪個角色', JSON.stringify(tchat));
  await j('DELETE', `/api/characters/${fc.id}`);
  r = await j('POST', `/api/trash/chats/${encodeURIComponent(tchat.name)}/restore`);
  ok(r.status === 409 && /已經不在/.test(r.data.error), '角色也被刪了：還原對話會提示先還原角色', JSON.stringify(r.data));
  trC = (await j('GET', '/api/trash')).data.items.find(i => i.kind === 'char' && i.id === fc.id);
  await j('POST', `/api/trash/char/${encodeURIComponent(trC.name)}/restore`);
  r = await j('POST', `/api/trash/chats/${encodeURIComponent(tchat.name)}/restore`);
  ok(r.status === 200 && (await j('GET', `/api/characters/${fc.id}/chats/${fchat.id}`)).status === 200, '先還原角色，再還原對話');
  r = await j('POST', '/api/trash/char/..%2F..%2Fsettings.json/restore');
  ok(r.status === 404, '垃圾桶：不能用路徑跳出垃圾桶', r.status);
  // 永久刪除單一項目
  await j('DELETE', `/api/characters/${fc.id}`);
  trC = (await j('GET', '/api/trash')).data.items.find(i => i.kind === 'char' && i.id === fc.id);
  r = await j('DELETE', `/api/trash/char/${encodeURIComponent(trC.name)}`);
  ok(r.status === 200 && !r.data.items.some(i => i.id === fc.id) && !fs.existsSync(path.join(TD, 'trash', 'char', trC.name)), '永久刪除垃圾桶裡的一項');
  // 縮短保留天數：超過天數的馬上清掉
  const oldC = (await j('POST', '/api/characters', { data: { name: '過期角色' } })).data;
  await j('DELETE', `/api/characters/${oldC.id}`);
  const oldItem = (await j('GET', '/api/trash')).data.items.find(i => i.id === oldC.id);
  const metaF = path.join(TD, 'trash', 'char', oldItem.name + '.trash.json');
  fs.writeFileSync(metaF, JSON.stringify({ ...JSON.parse(fs.readFileSync(metaF, 'utf8')), deleted: Date.now() - 5 * 86400000 }));
  ok((await j('GET', '/api/trash')).data.items.some(i => i.id === oldC.id), '5 天前刪的：保留 7 天時還在');
  await j('PUT', '/api/settings', { trash_days: 3 });
  ok(!fs.existsSync(path.join(TD, 'trash', 'char', oldItem.name)) && !fs.existsSync(metaF), '改成保留 3 天：5 天前刪的馬上清掉');
  await j('PUT', '/api/settings', { trash_days: 7 });
  // 清空垃圾桶
  r = await j('DELETE', '/api/trash');
  ok(r.status === 200 && r.data.removed > 0 && r.data.items.length === 0, '清空垃圾桶', JSON.stringify({ removed: r.data.removed, left: r.data.items?.length }));
  // 刪除檔案、資料夾不用 fs.rmSync（Node.js 23、25 在 Windows 上遇到中文路徑會讓程式無聲當掉），改用 lib/util.js 的 removePath
  {
    const { removePath } = require('../lib/util');
    const { knownBadNode } = require('../lib/version');
    const os = require('os');
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-rm-酒館-'));
    const target = path.join(base, '🌸角色ゆめ简体（刪除於 20261204-002915）');
    fs.mkdirSync(path.join(target, 'chats', '子資料夾'), { recursive: true });
    fs.writeFileSync(path.join(target, 'card.json'), '{}');
    fs.writeFileSync(path.join(target, 'chats', '子資料夾', '對話.json'), '{}');
    const ro = path.join(target, 'chats', '唯讀.json');
    fs.writeFileSync(ro, '{}'); fs.chmodSync(ro, 0o444);
    const outside = path.join(base, '不能刪的資料');
    fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, '重要.txt'), 'x');
    let linked = false; // 連到外面的 junction（Windows）／符號連結：只能刪連結本身
    try { fs.symlinkSync(outside, path.join(target, '連結'), 'junction'); linked = true; } catch { /* 沒有權限建立連結：略過這部分 */ }
    let err = null;
    try { removePath(target); removePath(path.join(base, '本來就不存在')); } catch (e) { err = e; }
    ok(!err && !fs.existsSync(target) && fs.existsSync(path.join(outside, '重要.txt')),
      `removePath：刪掉含 emoji、日文、簡體、唯讀檔的資料夾${linked ? '，連結只刪連結本身' : ''}；不存在的不報錯`, err && err.message);
    // 刪不掉時丟出錯誤（不會讓程式當掉）；暫時被鎖住的會照 retries 重試
    const f = path.join(base, '鎖住.json');
    fs.writeFileSync(f, '{}');
    const origUnlink = fs.unlinkSync;
    let calls = 0;
    fs.unlinkSync = function (p, ...rest) { if (String(p) === f && ++calls <= 2) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return origUnlink.call(this, p, ...rest); };
    let e1 = null;
    try { removePath(f); } catch (e) { e1 = e; }
    try { removePath(f, { retries: 3, delay: 1 }); } catch { /* 下面檢查 */ }
    fs.unlinkSync = origUnlink;
    ok(e1 && e1.code === 'EBUSY' && !fs.existsSync(f), 'removePath：被鎖住時丟出錯誤；有設定重試時，解鎖後就刪掉', `${e1 && e1.code}/${fs.existsSync(f)}`);
    rmTree(base);
    // 程式裡不再用 fs.rmSync；測試與預覽伺服器也不用（在 Node.js 23、25 上跑測試時，清暫存資料夾也會當掉）。打包工具只在開發的電腦上執行，不受影響
    const srcFiles = ['server.js', 'launch.js', 'test/run.js', 'test/api.test.js', 'tools/preview.js', ...fs.readdirSync(path.join(PROJ, 'lib')).filter(n => n.endsWith('.js')).map(n => 'lib/' + n)];
    const users = srcFiles.filter(n => /\bfs\.(promises\.)?rmSync\s*\(|\brmSync\s*\(/.test(fs.readFileSync(path.join(PROJ, n), 'utf8').replace(/\/\/.*$/gm, '')));
    ok(!users.length, '執行時的程式、測試與預覽伺服器不用 fs.rmSync', users.join(', '));
    ok(knownBadNode('v23.11.0', 'win32') && knownBadNode('v25.5.0', 'win32') && !knownBadNode('v22.24.0', 'win32') && !knownBadNode('v24.24.0', 'win32')
      && !knownBadNode('v26.13.1', 'win32') && !knownBadNode('v23.11.0', 'darwin'), 'Node.js 23、25 在 Windows 上算有問題的版本，其他版本不算');
  }
  // 生成存檔前重讀對話檔：檔案不在＝已刪除（null）；暫時讀不到（這裡用同名的資料夾模擬）要重試後丟出錯誤，不能當成已刪除
  {
    const store = require('../lib/storage');
    const cid = (await j('POST', '/api/characters', { data: { name: 'READ_FOR_SAVE' } })).data.id;
    const cdir = path.join(store.getCharDir(cid), 'chats');
    fs.mkdirSync(path.join(cdir, 'lockedchat.json'), { recursive: true });
    let err = null;
    const t0 = Date.now();
    try { store.readChatForSave(cid, 'lockedchat'); } catch (e) { err = e; }
    ok(store.readChatForSave(cid, 'nochat') === null && err?.code === 'chat_locked' && err.status === 503 && Date.now() - t0 >= 300,
      '生成存檔前重讀：不存在回傳 null；讀不到時重試後回報錯誤（不會當成已刪除、默默不存）', JSON.stringify({ code: err?.code, ms: Date.now() - t0 }));
    require('../lib/util').removePath(path.join(cdir, 'lockedchat.json'));
    await j('DELETE', `/api/characters/${cid}`);
  }
  // 清過期的垃圾桶項目：一項刪不掉不影響其他項（以前整個種類都會略過），回傳刪不掉的數目
  {
    const store = require('../lib/storage');
    const mk = name => {
      const c = path.join(TD, 'trash', 'chats', `${name}（刪除於 20200101-000000）.json`);
      fs.mkdirSync(path.dirname(c), { recursive: true });
      fs.writeFileSync(c, '{}');
      fs.writeFileSync(c + '.trash.json', JSON.stringify({ id: name, kind: 'chats', deleted: Date.now() - 400 * 86400000 }));
      return c;
    };
    const a = mk('aaapurge1'), b = mk('bbbpurge2');
    const origUnlink = fs.unlinkSync;
    fs.unlinkSync = function (p, ...rest) { if (String(p) === a) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return origUnlink.call(this, p, ...rest); };
    let n;
    try { n = store.purgeTrash(); } finally { fs.unlinkSync = origUnlink; }
    ok(n === 1 && fs.existsSync(a) && !fs.existsSync(b) && !fs.existsSync(b + '.trash.json'), '清垃圾桶：一項刪不掉，其他過期的照樣清掉', `${n}/${fs.existsSync(a)}/${fs.existsSync(b)}`);
    ok(store.purgeTrash() === 0 && !fs.existsSync(a), '清垃圾桶：下次再清就刪掉了');
    // 載入 lib/storage.js 時不清（那時還沒有任何輸出，出事時啟動紀錄會是空的）：由伺服器啟動後才清
    const os = require('os'), { execFileSync } = require('child_process');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-purge-'));
    const data = path.join(dir, 'data');
    const c = path.join(data, 'trash', 'chats', 'old1（刪除於 20200101-000000）.json');
    fs.mkdirSync(path.dirname(c), { recursive: true });
    fs.writeFileSync(c, '{}');
    fs.utimesSync(c, new Date(2020, 0, 1), new Date(2020, 0, 1)); // 沒有 .trash.json：用修改時間判斷過期
    let out = '';
    try {
      out = execFileSync(process.execPath, ['-e', `const s = require(${JSON.stringify(path.join(PROJ, 'lib/storage.js'))}); console.log(require('fs').existsSync(${JSON.stringify(c)}) ? 'KEPT' : 'GONE'); s.purgeTrash(); console.log(require('fs').existsSync(${JSON.stringify(c)}) ? 'KEPT' : 'GONE')`],
        { cwd: PROJ, encoding: 'utf8', env: { ...process.env, TAVERN_DATA_DIR: data, TAVERN_CONFIG: path.join(dir, 'config.json'), TAVERN_WINDOW_FILE: path.join(dir, 'window.json') }, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) { out = String(e.stdout || '') + String(e.stderr || e.message); }
    ok(/KEPT\s+GONE/.test(out), '載入 lib/storage.js 時不清垃圾桶，呼叫 purgeTrash 才清', out.slice(-200));
    rmTree(dir);
  }
  // 舊版結構的備份：匯入後自動整理成新結構
  const oldCard = JSON.stringify({ data: { name: '舊版角色', tags: [] }, created: 1, updated: 1 });
  const oldChat = id => JSON.stringify({ id, title: '舊對話', messages: [{ role: 'assistant', content: 'OLD_LAYOUT_MSG' }], created: 1, updated: 1 });
  const oldBundle = zlib.gzipSync(JSON.stringify({ app: 'ai-tavern', version: 1, files: {
    'settings.json': { t: '{}' }, 'char/oldchar1.json': { t: oldCard }, 'char/oldchar1.png': { b: pngBuf.toString('base64') },
    'chats/oldchar1/oldc1.json': { t: oldChat('oldc1') },
    'bigworld/oldw1.json': { t: JSON.stringify({ name: '舊世界', members: [{ id: 'oldchar1' }] }) }, 'chats/world-oldw1/oldc2.json': { t: oldChat('oldc2') },
  } }));
  r = await j('POST', '/api/import', oldBundle, { 'Content-Type': 'application/octet-stream' });
  const oldSafety = r.data.safety;
  ok(r.status === 200 && fs.existsSync(path.join(TD, 'char', '舊版角色-oldchar1', 'card.json')) && fs.existsSync(path.join(TD, 'char', '舊版角色-oldchar1', 'cover.png'))
    && fs.existsSync(path.join(TD, 'bigworld', '舊世界-oldw1', 'chats', 'oldc2.json')) && !fs.existsSync(path.join(TD, 'chats')), '匯入舊版結構的備份：自動整理成各自的資料夾', JSON.stringify(r.data));
  r = await j('GET', '/api/characters/oldchar1/chats/oldc1');
  ok(r.status === 200 && r.data.messages[0].content === 'OLD_LAYOUT_MSG' && (await j('GET', '/api/bigworlds')).data.some(w => w.id === 'oldw1' && w.members.length === 1), '整理後角色、世界與對話都讀得到');
  await j('POST', `/api/backups/${oldSafety}/restore`);
  ok((await j('GET', '/api/characters')).data.some(c => c.name === 'AFTER_EXPORT 角色'), '還原新結構的備份');

  // ===== 深度檢查報告的修正 =====
  {
    const rc = (await j('POST', '/api/characters', { data: { name: '名字測試', first_mes: '{{user}}，歡迎回來。你真可愛。' } })).data;
    const rcId = rc.id;
    let rch = (await j('POST', `/api/characters/${rcId}/chats`, {})).data;
    const curName = (await j('GET', '/api/settings')).data.settings.user_name;
    const chUrl = `/api/characters/${rcId}/chats/${rch.id}`;
    ok(rch.messages[0].content === `${curName}，歡迎回來。你真可愛。`, '開場白建立時把 {{user}} 換成當時的名字');
    // 換名字：開場白依模板自動換（只有 {{user}} 的位置）
    r = await j('PUT', chUrl, { user_name: '可愛', rename_user: { from: curName, to: '可愛', edits: [] } });
    ok(r.status === 200 && r.data.messages[0].content === '可愛，歡迎回來。你真可愛。' && r.data.messages[0].swipes[0] === r.data.messages[0].content, '更換名字：開場白依模板換成新名字', JSON.stringify(r.data.messages[0]));
    // 名字是有意義的詞（可愛）：預覽列出記憶與送給 AI 的訊息裡每一處，開場白自動處理、不會誤改「你真可愛」
    await j('PUT', chUrl, { messages: [...r.data.messages, { role: 'user', content: '我是可愛' }, { role: 'assistant', content: '可愛你好，你真可愛', swipes: ['可愛你好，你真可愛'], swipe_id: 0 }], memory: '可愛來到店裡。' });
    r = await j('POST', `${chUrl}/rename-preview`, { from: '可愛', to: '可憐' });
    ok(r.status === 200 && r.data.greetings === 1 && r.data.items.length === 4 && r.data.older === 0 && r.data.items.some(x => x.i === -1),
      '更換名字的預覽：開場白自動處理，其餘列出每一處（含記憶）', JSON.stringify(r.data));
    const pick = r.data.items.filter(x => !(x.i === 2 && x.before.endsWith('真'))); // 「你真可愛」不是名字：不勾
    r = await j('PUT', chUrl, { user_name: '可憐', rename_user: { from: '可愛', to: '可憐', edits: pick.map(x => ({ i: x.i, at: x.at })) } });
    ok(r.data.messages[0].content === '可憐，歡迎回來。你真可愛。' && r.data.messages[1].content === '我是可憐' && r.data.messages[2].content === '可憐你好，你真可愛'
      && r.data.messages[2].swipes[0] === '可憐你好，你真可愛' && r.data.memory === '可憐來到店裡。', '只改勾選的位置：形容詞「可愛」保留', JSON.stringify(r.data.messages.map(m => m.content)));
    // 更早、已經不送給 AI 的訊息：不列出、不改，只回報數量
    await j('PUT', chUrl, { memory_upto: 2, memory_cut: 2 });
    r = await j('POST', `${chUrl}/rename-preview`, { from: '可憐', to: '小華' });
    ok(r.data.older === 1 && r.data.items.every(x => x.i === -1 || x.i >= 2), '更早的訊息（壓縮進記憶、不送給 AI）不列出，只回報還有幾處', JSON.stringify(r.data));
    await j('PUT', chUrl, { memory_upto: 0, memory_cut: 0 });
    // 訊息變少：記憶進度與壓縮切點不能超過訊息數
    await j('PUT', `/api/characters/${rcId}/chats/${rch.id}`, { memory_upto: 3, memory_cut: 3 });
    r = await j('PUT', `/api/characters/${rcId}/chats/${rch.id}`, { messages: (await j('GET', chUrl)).data.messages.slice(0, 1) });
    ok(r.data.memory_upto === 1 && r.data.memory_cut === 1, '刪掉訊息後，記憶進度與切點自動限制在訊息數以內', `${r.data.memory_upto}/${r.data.memory_cut}`);
    r = await j('PUT', `/api/characters/${rcId}/chats/${rch.id}`, { messages: [], memory_upto: 0, memory_cut: 0, memory: '' });
    ok(r.status === 200 && r.data.memory_upto === 0 && r.data.messages.length === 0, '訊息與記憶進度可以一次存好（清空聊天、刪除訊息不再分兩次存）');
    // 背景整理記憶時，不能手動改記憶（整理完會蓋掉）
    await j('PUT', `/api/characters/${rcId}/chats/${rch.id}`, { messages: [{ role: 'user', content: 'A' }, { role: 'assistant', content: 'B' }, { role: 'user', content: 'C' }] });
    const prevModel = (await j('GET', '/api/settings')).data.settings.openai.model;
    await j('PUT', '/api/settings', { openai: { model: 'slowstart' } });
    const memRun = j('POST', `/api/characters/${rcId}/chats/${rch.id}/memory`, { full: true });
    await new Promise(res => setTimeout(res, 400));
    r = await j('PUT', `/api/characters/${rcId}/chats/${rch.id}`, { memory: '手動的修改' });
    ok(r.status === 409 && /背景整理/.test(r.data.error), '背景整理記憶時手動改記憶：先擋下並說明', r.status + ' ' + r.data.error);
    await memRun;
    // OpenAI 推理型模型：自動改用 max_completion_tokens、不送 temperature
    const rlog = path.join(LOGDIR, 'reasoner.log');
    await j('PUT', '/api/settings', { openai: { model: 'reasoner' } });
    rch = (await j('POST', `/api/characters/${rcId}/chats`, {})).data;
    let evs = await gen({ char_id: rcId, chat_id: rch.id, mode: 'normal', user_message: '哈囉' });
    const rl = fs.readFileSync(rlog, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    ok(!evs.some(e => e.type === 'error') && rl.length === 3 && rl[2].mct > 0 && rl[2].max_tokens === undefined && rl[2].temperature === undefined,
      '推理型模型拒絕 max_tokens／temperature：自動調整參數後重試成功', JSON.stringify(rl));
    evs = await gen({ char_id: rcId, chat_id: rch.id, mode: 'normal', user_message: '再一次' });
    const rl2 = fs.readFileSync(rlog, 'utf8').trim().split('\n');
    ok(!evs.some(e => e.type === 'error') && rl2.length === 4, '記住調整過的參數：之後第一次就送對', rl2.length);
    await j('PUT', '/api/settings', { openai: { model: prevModel } });
    // 設定的數值要在範圍內
    r = await j('PUT', '/api/settings', { temperature: 'abc' });
    ok(r.status === 400 && /Temperature/.test(r.data.error), '設定值檢查：temperature 不是數字時拒絕', r.status);
    r = await j('PUT', '/api/settings', { max_tokens: -5 });
    ok(r.status === 400, '設定值檢查：max_tokens 是負數時拒絕', r.status);
    ok((await j('GET', '/api/settings')).data.settings.temperature !== 'abc', '被拒絕的設定沒有存進去');
    // 檔案太大：回 413 與看得懂的訊息（不是連線被切斷）
    const big = await fetch(B + '/api/characters/import', { method: 'POST', headers: { 'X-Filename': 'big.png' }, body: Buffer.alloc(31 * 1024 * 1024) }).then(async x => ({ status: x.status, data: await x.json() })).catch(e => ({ status: 0, data: { error: String(e.cause?.code || e.message) } }));
    ok(big.status === 413 && /檔案太大/.test(big.data.error), '檔案超過上限：回應「檔案太大」而不是切斷連線', JSON.stringify(big));
    // 世界書匯入的檔名格式錯誤：用預設名稱，不會 500
    r = await j('POST', '/api/worlds/import', Buffer.from(JSON.stringify({ entries: [{ keys: ['a'], content: 'b' }] })), { 'X-Filename': '%E0%A4%A' });
    ok(r.status === 200, '世界書匯入：檔名格式錯誤時改用預設名稱', r.status + ' ' + JSON.stringify(r.data));
    // 分支：伺服器一次複製訊息、對話設定、發言模式與記憶
    rch = (await j('POST', `/api/characters/${rcId}/chats`, {})).data;
    await j('PUT', `/api/characters/${rcId}/chats/${rch.id}`, { messages: [{ role: 'assistant', content: 'A' }, { role: 'user', content: 'B' }, { role: 'assistant', content: 'C' }], user_name: '分支名', history_cap: 4000, memory: '記憶 M', memory_upto: 2 });
    r = await j('POST', `/api/characters/${rcId}/chats`, { branch_from: rch.id, upto: 1 });
    ok(r.status === 200 && r.data.title === '名字測試（分支）' && r.data.messages.length === 2 && r.data.messages[1].content === 'B' && r.data.user_name === '分支名' && r.data.history_cap === 4000 && r.data.memory === '記憶 M',
      '開分支：複製到那一則為止的訊息、對話設定與記憶', JSON.stringify(r.data).slice(0, 300));
    r = await j('POST', `/api/characters/${rcId}/chats`, { branch_from: rch.id, upto: 0 });
    ok(r.data.messages.length === 1 && !r.data.memory, '分支點在記憶涵蓋的範圍之前：記憶不帶過去');
    // 記憶換回上一版
    r = await j('PUT', `/api/characters/${rcId}/chats/${rch.id}`, { memory: '記憶 N' });
    ok(r.data.memory_prev?.text === '記憶 M', '手動修改記憶：留下上一版');
    r = await j('PUT', `/api/characters/${rcId}/chats/${rch.id}`, { memory_restore_prev: true });
    ok(r.data.memory === '記憶 M' && r.data.memory_prev.text === '記憶 N', '換回上一版：和目前的互換（再按一次就換回來）');
    // 清空聊天：原本的對話留一份在垃圾桶
    r = await j('PUT', `/api/characters/${rcId}/chats/${rch.id}`, { messages: [], memory_upto: 0, memory_cut: 0, snapshot: 'clear' });
    const trashNow = (await j('GET', '/api/trash')).data.items;
    ok(r.status === 200 && r.data.messages.length === 0 && trashNow.some(t => t.kind === 'chats' && t.title === '名字測試（清空前）' && t.messages === 3), '清空聊天前，原本的對話完整放進垃圾桶（可以還原）', JSON.stringify(trashNow.map(t => t.title)));
    // 搜尋結果用這段對話自己的名字
    await j('PUT', `/api/characters/${rcId}/chats/${rch.id}`, { messages: [{ role: 'user', content: '搜尋名字測試ZQ' }] });
    r = await j('GET', '/api/search?q=' + encodeURIComponent('搜尋名字測試ZQ'));
    ok(r.data.length === 1 && r.data[0].user_name === '分支名', '搜尋結果：你的訊息顯示這段對話自己的名字', JSON.stringify(r.data));
    // 提示詞太長：固定的部分就超過上下文長度時回報
    const stBefore = (await j('GET', '/api/settings')).data.settings;
    await j('PUT', '/api/settings', { context_tokens: 300, max_tokens: 250 });
    r = await j('POST', '/api/prompt-preview', { char_id: rcId, chat_id: rch.id });
    ok(r.data.info.overflow > 0 && r.data.info.context_tokens === 300, '提示詞太長：回報超過多少（預覽與生成時提醒）', JSON.stringify({ overflow: r.data.info.overflow }));
    await j('PUT', '/api/settings', { context_tokens: stBefore.context_tokens, max_tokens: stBefore.max_tokens });
    r = await j('POST', '/api/prompt-preview', { char_id: rcId, chat_id: rch.id });
    ok(r.data.info.overflow === 0, '上下文足夠時不提醒');
    // 導演：有設定思考程度時用「低」、上限 6000
    const dw = (await j('POST', '/api/bigworlds', { data: { name: '導演測試', turn_mode: 'turns', max_replies: 1, members: [{ id: rcId }] } })).data;
    const dkey = 'world-' + dw.id;
    const dchat = (await j('POST', `/api/characters/${dkey}/chats`, {})).data;
    await j('PUT', '/api/settings', { openai: { reasoning_effort: 'high' } });
    const dn0 = logLines().length;
    await gen({ char_id: dkey, chat_id: dchat.id, mode: 'normal', user_message: '開始' });
    const dReq = reqsSince(dn0).find(q => String(q.messages.at(-1).content).includes('[導演指示'));
    const sReq = reqsSince(dn0).find(q => !String(q.messages.at(-1).content).includes('[導演指示'));
    ok(dReq && dReq.reasoning_effort === 'low' && dReq.max_tokens === 6000 && sReq?.reasoning_effort === 'high', '導演：思考型模型改用低思考程度、上限 6000（角色照設定）', JSON.stringify({ d: dReq && [dReq.reasoning_effort, dReq.max_tokens], s: sReq?.reasoning_effort }));
    await j('PUT', '/api/settings', { openai: { reasoning_effort: '' } });
    await j('DELETE', `/api/bigworlds/${dw.id}`);
    // 設定檔只存改過的欄位
    const rawSettings = JSON.parse(fs.readFileSync(path.join(process.env.TAVERN_DATA_DIR, 'settings.json'), 'utf8'));
    ok(!('main_prompt' in rawSettings) && !('memory_prompt' in rawSettings) && 'first_run_done' in rawSettings && 'profiles' in rawSettings,
      'settings.json 只存改過的欄位（沒改過的提示詞跟隨預設）', Object.keys(rawSettings).join(','));
    await j('PUT', '/api/settings', { main_prompt: '自訂的主要提示' });
    const raw2 = JSON.parse(fs.readFileSync(path.join(process.env.TAVERN_DATA_DIR, 'settings.json'), 'utf8'));
    ok(raw2.main_prompt === '自訂的主要提示' && (await j('GET', '/api/settings')).data.settings.memory_prompt.length > 50, '改過的欄位照樣保留；讀取時沒存的欄位用預設');
    await j('PUT', '/api/settings', { main_prompt: (await j('GET', '/api/settings/defaults')).data.main_prompt });
    ok(!('main_prompt' in JSON.parse(fs.readFileSync(path.join(process.env.TAVERN_DATA_DIR, 'settings.json'), 'utf8'))), '改回預設的內容：又變成跟隨預設');
    // 預設狀態（status_presets）：內建三個分類，有「時間」；說明都在 200 字以內
    {
      const readRaw = () => JSON.parse(fs.readFileSync(path.join(process.env.TAVERN_DATA_DIR, 'settings.json'), 'utf8'));
      const ps = (await j('GET', '/api/settings')).data.settings.status_presets;
      const names = c => [...c.char_fields, ...c.user_fields].map(f => f.name);
      ok(Array.isArray(ps) && ps.map(c => c.id).join() === 'daily,rpg,simple' && names(ps[0]).includes('時間') && names(ps[2]).includes('時間')
        && JSON.stringify(ps) === JSON.stringify((await j('GET', '/api/settings/defaults')).data.status_presets),
        '預設狀態：內建戀愛／日常、冒險／RPG、簡易，日常與簡易有「時間」', JSON.stringify(ps?.map(c => [c.id, names(c)])));
      const all = ps.flatMap(c => [...c.char_fields, ...c.user_fields]);
      ok(all.every(f => f.hint.length >= 40 && f.hint.length <= 200) && all.find(f => f.name === '好感度').hint.includes('一次最多變動 5'),
        '預設狀態：每個說明都具體寫出填寫規則（40～200 字）', all.map(f => `${f.name}:${f.hint.length}`).join(','));
      // 修改：整理過再存（沒名稱的分類拿掉、id 補上、同名欄位只留一個、欄位 key 補上）
      let r = await j('PUT', '/api/settings', { status_presets: [
        { name: '  我的分類 ', char_fields: [{ name: '體力', type: 'number', max: 50, hint: '跑步時減少', initial: '50' }, { name: '體力', type: 'text' }], user_fields: [{ name: '天氣', hint: '晴、雨' }] },
        { name: '', char_fields: [{ name: '沒分類名' }] },
        { id: 'x y', name: '第二類' }] });
      const saved = r.data.settings?.status_presets;
      ok(r.status === 200 && saved.length === 2 && saved[0].name === '我的分類' && saved[0].id === 'c1' && saved[1].id === 'c2'
        && saved[0].char_fields.length === 1 && saved[0].char_fields[0].key === 'f1' && saved[0].char_fields[0].max === 50 && saved[0].user_fields[0].key === 'u1'
        && saved[1].char_fields.length === 0 && JSON.stringify(readRaw().status_presets) === JSON.stringify(saved),
        '預設狀態：修改後整理過再存進 settings.json', JSON.stringify(saved));
      r = await j('PUT', '/api/settings', { status_presets: 'abc' });
      ok(r.status === 400 && JSON.stringify((await j('GET', '/api/settings')).data.settings.status_presets) === JSON.stringify(saved), '預設狀態：格式不對時拒絕，原本的不變');
      r = await j('PUT', '/api/settings', { status_presets: null });
      ok(r.status === 200 && JSON.stringify(r.data.settings.status_presets) === JSON.stringify(ps) && !('status_presets' in readRaw()),
        '預設狀態：還原內建預設後 settings.json 不另外存（之後跟著新版的內建預設）');
    }
    // 思考過程跟著各自的版本：先用思考型模型生成，再換成不會思考的模型重新生成，舊的思考不會殘留
    {
      const tc = (await j('POST', `/api/characters/${rcId}/chats`, {})).data;
      const tUrl = `/api/characters/${rcId}/chats/${tc.id}`;
      const prevM = (await j('GET', '/api/settings')).data.settings.openai.model;
      await j('PUT', '/api/settings', { openai: { model: 'thinker' } });
      await gen({ char_id: rcId, chat_id: tc.id, mode: 'normal', user_message: '想一想' });
      let tm = (await j('GET', tUrl)).data.messages.at(-1);
      ok(tm.reasoning === 'THINKER_THOUGHT', '思考型模型：記下思考過程', JSON.stringify(tm));
      const t1 = tm.timing;
      ok(t1 && Number.isInteger(t1.first) && Number.isInteger(t1.total) && t1.first >= 0 && t1.total >= t1.first,
        '回應耗時：記下第一個字與總共的毫秒數', JSON.stringify(t1));
      await j('PUT', '/api/settings', { openai: { model: 'mock-a' } });
      await gen({ char_id: rcId, chat_id: tc.id, mode: 'regenerate' });
      tm = (await j('GET', tUrl)).data.messages.at(-1);
      ok(!tm.reasoning && tm.swipes.length === 2 && JSON.stringify(tm.swipe_reasoning) === JSON.stringify(['THINKER_THOUGHT', '']),
        '換成不會思考的模型重新生成：新版本沒有思考過程，舊版本的思考留在舊版本', JSON.stringify(tm));
      ok(tm.timing && tm.swipe_timing?.length === 2 && JSON.stringify(tm.swipe_timing[0]) === JSON.stringify(t1) && JSON.stringify(tm.swipe_timing[1]) === JSON.stringify(tm.timing),
        '回應耗時跟著各自的版本', JSON.stringify(tm.swipe_timing));
      const t2 = tm.timing;
      await gen({ char_id: rcId, chat_id: tc.id, mode: 'continue' });
      tm = (await j('GET', tUrl)).data.messages.at(-1);
      ok(tm.timing.first === t2.first && tm.timing.total >= t2.total && tm.swipe_timing[1].total === tm.timing.total,
        '「繼續」：耗時累加在原本的版本上', JSON.stringify(tm.timing));
      await j('PUT', '/api/settings', { openai: { model: prevM } });
    }
    await j('DELETE', `/api/characters/${rcId}`);
  }

  // ---------- 記住視窗位置與大小 ----------
  r = await j('PUT', '/api/window', { x: 150, y: 120, w: 1000, h: 700, max: false });
  ok(r.status === 200 && r.data.saved, '記住視窗位置');
  r = await j('PUT', '/api/window', { x: 150, y: 120, w: 1002, h: 701, max: false });
  ok(r.status === 200 && !r.data.saved, '差 1～2 像素不更新（避免縮放時每次開都變大）');
  r = await j('PUT', '/api/window', { x: 150, y: 120, w: 1000, h: 700, max: true });
  ok(r.status === 200 && r.data.saved, '最大化會記下來');
  r = await j('PUT', '/api/window', { max: false });
  ok(r.status === 400, '沒有位置又不是最大化：拒絕', r.status);
  r = await j('PUT', '/api/window', { max: true });
  ok(r.status === 200, '只送「最大化」：沿用上次的位置與大小');
  ok(JSON.parse(fs.readFileSync(path.join(path.dirname(TD), 'window.json'), 'utf8')).w === 1000, '最大化時保留原本的大小');
  r = await j('PUT', '/api/window', { x: 'a', y: 0, w: 50, h: 700 });
  ok(r.status === 400, '無效的視窗位置：拒絕', r.status);

  // ===== 背景整理記憶時清空或修改訊息：記憶進度不能被寫回舊的數字 =====
  {
    const prevModel = (await j('GET', '/api/settings')).data.settings.openai.model;
    await j('PUT', '/api/settings', { provider: 'openai', openai: { model: 'slow' }, memory_enabled: true, memory_auto: false });
    const mk = n => Array.from({ length: n }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `記憶競態 ${i}`, time: 1000 + i }));
    const mc = (await j('POST', `/api/characters/${id}/chats`, {})).data.id;
    const url = `/api/characters/${id}/chats/${mc}`;
    await j('PUT', url, { messages: mk(10), memory: '', memory_upto: 0 });
    // 1. 整理中清空聊天（保留記憶）：整理被中止，記憶進度不超過剩下的訊息
    let memP = j('POST', url + '/memory', {});
    await new Promise(res => setTimeout(res, 400));
    const t0 = Date.now();
    r = await j('PUT', url, { messages: mk(1), memory_cut: 0, snapshot: 'clear' });
    const quick = Date.now() - t0 < 2500;
    let mr = await memP;
    let after = (await j('GET', url)).data;
    ok(r.status === 200 && quick && mr.status === 409 && after.messages.length === 1 && (after.memory_upto || 0) <= 1,
      '整理記憶中清空聊天：中止整理，記憶進度不會被寫回舊的數字', JSON.stringify({ put: r.status, quick, mem: mr.status, upto: after.memory_upto }));
    // 2. 整理中修改了要整理的訊息（訊息數不變，不會中止）：存檔前發現對不上，放棄這次結果
    const msgs = mk(10);
    await j('PUT', url, { messages: msgs, memory: 'OLD_MEM', memory_upto: 0 });
    memP = j('POST', url + '/memory', {});
    await new Promise(res => setTimeout(res, 400));
    msgs[9] = { ...msgs[9], content: '改過的內容' };
    await j('PUT', url, { messages: msgs });
    mr = await memP;
    after = (await j('GET', url)).data;
    ok(mr.status === 409 && after.memory === 'OLD_MEM' && (after.memory_upto || 0) === 0, '整理記憶中修改訊息：放棄對不上的整理結果', JSON.stringify({ mem: mr.status, memory: after.memory, upto: after.memory_upto }));
    // 2b. 改的是這一段中間的訊息（最後一則沒變）：一樣放棄
    msgs[9] = { ...msgs[9], content: 'm9' };
    await j('PUT', url, { messages: msgs, memory: 'OLD_MEM', memory_upto: 0 });
    memP = j('POST', url + '/memory', {});
    await new Promise(res => setTimeout(res, 400));
    msgs[4] = { ...msgs[4], content: '改過中間這則' };
    await j('PUT', url, { messages: msgs });
    mr = await memP;
    after = (await j('GET', url)).data;
    ok(mr.status === 409 && after.memory === 'OLD_MEM', '整理記憶中修改中間的訊息：一樣放棄', JSON.stringify({ mem: mr.status, memory: after.memory }));
    // 3. 沒有變動：照常存檔
    mr = await j('POST', url + '/memory', {});
    ok(mr.status === 200 && mr.data.memory_upto === 10, '沒有變動時照常整理到最後', JSON.stringify({ s: mr.status, upto: mr.data.memory_upto }));
    // 4. 整理中更換名字（會改到記憶）：先擋下
    memP = j('POST', url + '/memory', { full: true });
    await new Promise(res => setTimeout(res, 300));
    r = await j('PUT', url, { rename_user: { from: '旅人', to: '新名字', edits: [] } });
    await memP;
    ok(r.status === 409, '整理記憶中更換名字：先擋下', r.status);
    await j('DELETE', url);
    await j('PUT', '/api/settings', { openai: { model: prevModel } });
  }

  // ===== 狀態欄：欄位定義的整理、開場白寫入初始值 =====
  {
    const { cleanStatusDef, initialStatus } = require(path.join(PROJ, 'lib/status.js'));
    const many = Array.from({ length: 15 }, (_, i) => ({ name: '欄位' + i }));
    let def = cleanStatusDef({ char_fields: many, user_fields: [] });
    ok(def.char_fields.length === 12, '狀態欄：每邊最多 12 個欄位', def.char_fields.length);
    def = cleanStatusDef({ char_fields: [
      { key: 'f1', name: '  心情：\n現在 ', type: 'text', hint: 'x'.repeat(300), initial: '平靜' },
      { key: 'f1', name: '好感度', type: 'number', max: 100, initial: '30' }, // key 重複：重新編號
      { name: '心情 現在' }, // 整理後和第一個同名：拿掉
      { name: '   ' }, // 沒有名稱：拿掉
      { key: '壞 key!', name: '金錢', type: 'number', max: 'abc', initial: '很多' }, // 不是數字的最大值、初始值：拿掉
      { name: '這個名稱非常非常非常非常非常非常非常長超過二十個字', type: 'weird', max: 5 },
    ] });
    const cf = def.char_fields;
    ok(cf.length === 4 && cf[0].name === '心情 現在' && cf[0].hint.length === 200, '狀態欄：名稱拿掉冒號與換行、說明截到 200 字、空白與重複名稱略過', JSON.stringify(cf.map(f => f.name)));
    ok(new Set(cf.map(f => f.key)).size === 4 && cf[0].key === 'f1' && cf.every(f => /^[\w-]+$/.test(f.key)), '狀態欄：key 重複或不合法時重新編號', JSON.stringify(cf.map(f => f.key)));
    ok(cf[1].type === 'number' && cf[1].max === 100 && !('max' in cf[2]) && cf[2].initial === '', '狀態欄：數值欄位的最大值、初始值不是數字時拿掉', JSON.stringify(cf.slice(1, 3)));
    ok(cf[3].name.length === 20 && cf[3].type === 'text' && !('max' in cf[3]), '狀態欄：名稱最多 20 字；未知類型當成文字，文字欄位沒有最大值', JSON.stringify(cf[3]));
    ok(cleanStatusDef({ char_fields: [], user_fields: [{ name: '' }] }) === null && cleanStatusDef('x') === null, '狀態欄：沒有有效欄位時不留定義');
    ok(JSON.stringify(initialStatus(def)) === JSON.stringify({ char: { f1: '平靜', f2: '30' }, user: {}, edited: false }), '狀態欄：初始狀態只放有初始值的欄位', JSON.stringify(initialStatus(def)));

    // 存角色卡：伺服器整理欄位定義；沒有欄位就不留這個擴充
    const status = { char_fields: [{ key: 'f1', name: '心情', type: 'text', initial: '平靜' }, { key: 'f2', name: '好感度', type: 'number', max: 100, initial: '30' }, { name: '位置', type: 'text' }],
      user_fields: [{ key: 'u1', name: 'HP', type: 'number', max: 100, initial: '100' }] };
    const sc = (await j('POST', '/api/characters', { data: { name: '狀態測試', first_mes: '你好', alternate_greetings: ['嗨'], extensions: { ai_tavern_status: status } } })).data;
    let card = (await j('GET', `/api/characters/${sc.id}`)).data;
    const sd = card.data.extensions.ai_tavern_status;
    ok(sd && sd.char_fields.length === 3 && sd.char_fields[2].key === 'f3' && sd.user_fields[0].key === 'u1', '存角色卡：狀態欄位存在 extensions.ai_tavern_status，缺少的 key 自動補上', JSON.stringify(sd));
    await j('PUT', `/api/characters/${sc.id}`, { data: { ...card.data, extensions: { ...card.data.extensions, ai_tavern_status: { char_fields: [], user_fields: [] } } } });
    ok(!('ai_tavern_status' in (await j('GET', `/api/characters/${sc.id}`)).data.data.extensions), '存角色卡：欄位全部刪掉時不留這個擴充');
    await j('PUT', `/api/characters/${sc.id}`, { data: card.data });

    // 開新對話：開場白的每個版本都帶初始狀態（和 swipes 一一對應）
    const sChat = (await j('POST', `/api/characters/${sc.id}/chats`, { greeting: 1 })).data;
    const g = sChat.messages[0];
    ok(Array.isArray(g.swipe_status) && g.swipe_status.length === g.swipes.length && g.swipes.length === 2, '開場白：swipe_status 和 swipes 一樣長', JSON.stringify(g.swipe_status));
    ok(JSON.stringify(g.swipe_status[1]) === JSON.stringify({ char: { f1: '平靜', f2: '30' }, user: { u1: '100' }, edited: false }), '開場白：寫入各欄位的初始值', JSON.stringify(g.swipe_status[1]));
    const op = (await j('GET', `/api/characters/${sc.id}/chats/${sChat.id}/opening?greeting=0`)).data;
    ok(Array.isArray(op[0].swipe_status) && op[0].swipe_status[0].char.f1 === '平靜', '清空聊天用的開場白也帶初始狀態');
    // 開場白是一串訊息（角色、旁白、你）時：初始狀態放在最後一則 assistant 訊息
    await j('PUT', `/api/characters/${sc.id}`, { data: { ...card.data, first_mes: '旁白\n\n{{user}}：嗨\n\n你好', alternate_greetings: [],
      extensions: { ...card.data.extensions, ai_tavern_openings: [[{ speaker: 'narrator', content: '旁白' }, { speaker: 'user', content: '嗨' }, { speaker: 'char', content: '你好' }]] } } });
    const mChat = (await j('POST', `/api/characters/${sc.id}/chats`, {})).data;
    ok(mChat.messages.length === 3 && !mChat.messages[0].swipe_status && mChat.messages[2].swipe_status?.[0]?.user?.u1 === '100', '多則開場白：初始狀態放在最後一則角色訊息', JSON.stringify(mChat.messages.map(m => !!m.swipe_status)));
    // 匯出、匯入：欄位定義跟著角色卡走
    const exp = (await j('GET', `/api/characters/${sc.id}/export?format=json`)).data;
    ok(exp.data?.extensions?.ai_tavern_status?.char_fields?.length === 3, '匯出 JSON：帶著狀態欄位定義');
    const imp = (await j('POST', '/api/characters/import', Buffer.from(JSON.stringify({ ...exp, data: { ...exp.data, name: '狀態匯入', extensions: { ai_tavern_status: { char_fields: [{ name: 'A：B' }, { name: 'A B' }] } } } })))).data;
    const impDef = (await j('GET', `/api/characters/${imp.id}`)).data.data.extensions.ai_tavern_status;
    ok(impDef?.char_fields.length === 1 && impDef.char_fields[0].name === 'A B', '匯入角色卡：狀態欄位一樣經過整理', JSON.stringify(impDef));
    // 舊卡片（沒有狀態欄位）：開場白不帶 swipe_status
    const plain = (await j('POST', '/api/characters', { data: { name: '沒有狀態', first_mes: '哈囉' } })).data;
    const pChat = (await j('POST', `/api/characters/${plain.id}/chats`, {})).data;
    ok(pChat.messages.length === 1 && !('swipe_status' in pChat.messages[0]), '沒有狀態欄位的角色卡：開場白不帶狀態');
    for (const id of [sc.id, imp.id, plain.id]) await j('DELETE', `/api/characters/${id}`);
  }

  // ===== 狀態欄：模型輸出的解析 =====
  {
    const st = require(path.join(PROJ, 'lib/status.js'));
    const def = st.cleanStatusDef({ char_fields: [{ key: 'f1', name: '心情' }, { key: 'f2', name: '好感度', type: 'number', max: 100, initial: '30' }],
      user_fields: [{ key: 'u1', name: 'HP', type: 'number', max: 100, initial: '100' }, { key: 'u2', name: '心情' }] });
    let x = st.extractTags('<thinking>先想 <status>[角色]\n心情：假的</status></thinking>\n正文。\n\n\n<status>\n心情：A\n</status>\n<status>\n心情：B\n</status>\n<expression>害羞</expression>');
    ok(x.status.includes('心情：B') && x.expression === '害羞', '解析：同一則有兩個 <status> 取最後一個', JSON.stringify(x));
    ok(x.text.startsWith('<thinking>先想 <status>') && x.text.endsWith('正文。') && !/<status>\s*心情：[AB]/.test(x.text), '解析：思考裡的假標籤不算也不動，正文的標籤拿掉', JSON.stringify(x.text));
    x = st.extractTags('寫到一半\n<status>\n心情：');
    ok(x.text === '寫到一半' && x.status === null, '解析：沒寫完的標籤（被截斷）拿掉，不算狀態', JSON.stringify(x));
    const plain = '一般的回覆  \n\n\n\n不動';
    ok(st.extractTags(plain).text === plain, '解析：沒有標籤的回覆原封不動');
    let p = st.parseStatusBody('[角色]\n 心情 ： 緊張\n* 好感度:  約 42 點\n不存在：1\n[玩家]\n- HP：120\n心情：還好', def);
    ok(p && p.char.f1 === '緊張' && p.char.f2 === '42' && p.user.u1 === '100' && p.user.u2 === '還好' && Object.keys(p.char).length === 2,
      '解析：全形半形冒號、前後空白、條列符號、數值只取數字並限制在最大值內；分區對回角色／玩家的同名欄位', JSON.stringify(p));
    p = st.parseStatusBody('[艾琳]\n心情：開心\n[旅人]\nHP：80', def, { charName: '艾琳', userName: '旅人' });
    ok(p?.char.f1 === '開心' && p.user.u1 === '80', '解析：分區標題寫成角色名、玩家名也認得', JSON.stringify(p));
    ok(st.parseStatusBody('好感度：很多\n不存在：1', def) === null, '解析：一個欄位都對不上時當作沒寫');
    const prev = { char: { f1: '平靜', f2: '30' }, user: { u1: '100' }, edited: true };
    const r = st.applyReplyStatus('好。\n<status>\n好感度：35\n</status>', def, prev);
    ok(r.text === '好。' && JSON.stringify(r.status) === JSON.stringify({ char: { f1: '平靜', f2: '35' }, user: { u1: '100' }, edited: false }), '解析：只寫部分欄位時和上一份合併', JSON.stringify(r));
    ok(st.applyReplyStatus('好。', def, prev).status === null, '解析：模型漏寫時這個版本存 null');
    const msgs = [{ role: 'assistant', swipes: ['a', 'b'], swipe_id: 1, swipe_status: [{ char: { f1: 'A' } }, null] }, { role: 'user' },
      { role: 'assistant', swipes: ['c', 'd'], swipe_id: 0, swipe_status: [{ char: { f1: 'C' } }, { char: { f1: 'D' } }] }];
    ok(st.currentStatus(msgs).char.f1 === 'C', '目前狀態：看最新一則目前顯示的版本');
    msgs[2].swipe_id = 1;
    ok(st.currentStatus(msgs).char.f1 === 'D', '目前狀態：切換版本後跟著換');
    msgs[0].swipe_id = 0; msgs.pop();
    ok(st.currentStatus(msgs).char.f1 === 'A', '目前狀態：刪掉最後一則後回到前一份');
    msgs[0].swipe_id = 1;
    ok(st.currentStatus(msgs) === null, '目前狀態：目前的版本沒有狀態時往前找，都沒有就是 null');
    const note = st.statusNote(def, prev);
    ok(note.includes('<status>') && note.split('[目前狀態]').length === 2 && note.includes('好感度：30') && note.includes('HP：100'), '提示詞：輸出格式說明＋目前狀態（只出現一次）', note);
    ok(st.statusNote(st.statusDefOf({}), null) === '', '提示詞：沒有欄位時完全不加這段');
  }

  // ===== 狀態欄：生成時送出說明、完成後解析存檔 =====
  {
    const prevModel = (await j('GET', '/api/settings')).data.settings.openai?.model;
    const status = { char_fields: [{ key: 'f1', name: '心情', type: 'text', hint: '一兩個詞', initial: '平靜' }, { key: 'f2', name: '好感度', type: 'number', max: 100, initial: '30' }],
      user_fields: [{ key: 'u1', name: 'HP', type: 'number', max: 100, initial: '100' }] };
    const sc = (await j('POST', '/api/characters', { data: { name: '狀態生成', first_mes: '你好', extensions: { ai_tavern_status: status } } })).data;
    const sChat = (await j('POST', `/api/characters/${sc.id}/chats`, {})).data;
    const url = `/api/characters/${sc.id}/chats/${sChat.id}`;
    await j('PUT', '/api/settings', { openai: { model: 'status' } });
    await gen({ char_id: sc.id, chat_id: sChat.id, mode: 'normal', user_message: '出發吧' });
    let req = lastReq();
    // 聊天紀錄之後的 system 會變成「[系統備註：…]」的 user 訊息（lib/providers.js 的 normalizeMessages）
    const tailText = req.messages.slice(1).map(m => m.content).join('\n');
    ok(tailText.includes('[狀態欄]') && tailText.split('[目前狀態]').length === 2 && /\[目前狀態\][\s\S]*心情：平靜[\s\S]*好感度：30[\s\S]*HP：100/.test(tailText), '生成：送出狀態欄說明與目前狀態（初始值）', tailText.slice(-400));
    ok(!req.messages[0].content.includes('[狀態欄]') && req.messages.at(-1).content.includes('[狀態欄]'), '生成：狀態欄說明放在聊天紀錄之後（系統提示開頭不變）');
    let c = (await j('GET', url)).data;
    let a = c.messages.at(-1);
    ok(!/<status/i.test(a.content.replace(/<thinking>[\s\S]*?<\/thinking>/, '')) && a.content.endsWith('好的，我們出發吧。') && a.swipes[0] === a.content, '生成：存檔的內容與版本都拿掉了狀態標籤（思考裡的不動）', JSON.stringify(a.content));
    ok(JSON.stringify(a.swipe_status) === JSON.stringify([{ char: { f1: '緊張但期待', f2: '35' }, user: { u1: '92' }, edited: false }]), '生成：解析出的狀態存在 swipe_status', JSON.stringify(a.swipe_status));
    // 下一次送出：聊天紀錄裡沒有標籤，目前狀態是剛才那份（只出現一次）
    await gen({ char_id: sc.id, chat_id: sChat.id, mode: 'normal', user_message: '繼續走' });
    req = lastReq();
    const all = req.messages.map(m => m.content).join('\n');
    ok(all.split('[目前狀態]').length === 2 && /\[目前狀態\][\s\S]*心情：緊張但期待/.test(all) && !req.messages.filter(m => m.role === 'assistant').some(m => /<status/i.test(m.content.replace(/<thinking>[\s\S]*?<\/thinking>/g, ''))),
      '生成：聊天紀錄裡不含狀態標籤，目前狀態只送一份');
    // 重新生成（只寫部分欄位）：新版本和前一份狀態合併；目前狀態不算正在重新生成的這一則
    await j('PUT', '/api/settings', { openai: { model: 'status-partial' } });
    await gen({ char_id: sc.id, chat_id: sChat.id, mode: 'regenerate' });
    req = lastReq();
    ok(/\[目前狀態\][\s\S]*心情：緊張但期待/.test(req.messages.map(m => m.content).join('\n')), '重新生成：目前狀態是前一則的狀態（不算正在重新生成的這一則）');
    c = (await j('GET', url)).data; a = c.messages.at(-1);
    ok(a.swipes.length === 2 && a.swipe_status.length === 2 && a.swipe_status[1]?.char.f2 === '100' && a.swipe_status[1].char.f1 === '緊張但期待' && a.swipe_status[1].user.u1 === '92',
      '重新生成：swipe_status 和 swipes 對齊，部分欄位合併、數值限制在最大值', JSON.stringify(a.swipe_status));
    // 被截斷：拿掉半截標籤，這個版本沒有狀態；「繼續」接完後重新解析整則
    await j('PUT', '/api/settings', { openai: { model: 'status-trunc' } });
    await gen({ char_id: sc.id, chat_id: sChat.id, mode: 'normal', user_message: '然後呢' });
    c = (await j('GET', url)).data; a = c.messages.at(-1);
    ok(a.content === '寫到一半' && a.swipe_status?.[0] === null, '被截斷：半截的標籤拿掉，這個版本存 null（面板沿用上一份）', JSON.stringify([a.content, a.swipe_status]));
    await j('PUT', '/api/settings', { openai: { model: 'status-partial' } });
    await gen({ char_id: sc.id, chat_id: sChat.id, mode: 'continue' });
    c = (await j('GET', url)).data; a = c.messages.at(-1);
    ok(a.content.startsWith('寫到一半') && !/<status/i.test(a.content) && a.swipe_status?.[0]?.char.f2 === '100', '「繼續」：接完後對整則重新解析', JSON.stringify([a.content, a.swipe_status]));
    // 提示詞預覽看得到狀態欄這段
    const pv = (await j('POST', '/api/prompt-preview', { char_id: sc.id, chat_id: sChat.id })).data;
    ok(pv.messages.some(m => m.content.includes('[狀態欄]')), '提示詞預覽：看得到狀態欄說明與目前狀態');
    // 沒有狀態欄位的角色：不加說明，模型自己寫了標籤也照樣拿掉、不存狀態
    const plainC = (await j('POST', '/api/characters', { data: { name: '沒有狀態欄', first_mes: '嗨' } })).data;
    const plainChat = (await j('POST', `/api/characters/${plainC.id}/chats`, {})).data;
    await j('PUT', '/api/settings', { openai: { model: 'status' } });
    await gen({ char_id: plainC.id, chat_id: plainChat.id, mode: 'normal', user_message: '你好' });
    req = lastReq();
    const pc = (await j('GET', `/api/characters/${plainC.id}/chats/${plainChat.id}`)).data.messages.at(-1);
    // 標籤原樣保留：很多卡片自己會叫模型寫 <status>，那是正文的一部分（以前會被拿掉，回覆就少了一段）
    ok(!req.messages.some(m => m.content.includes('[狀態欄]')) && !('swipe_status' in pc) && pc.content.includes('好的，我們出發吧。\n<status>') && pc.content.endsWith('</status>'),
      '沒有狀態欄位也沒有表情圖：不加說明、不存狀態，回覆裡的 <status> 原樣保留', JSON.stringify(pc));
    // 編輯頁的 token 估算
    const sn = (await j('POST', '/api/status-note', { def: status })).data;
    ok(sn.tokens > 20 && sn.text.includes('[狀態欄]') && (await j('POST', '/api/status-note', { def: {} })).data.tokens === 0, '編輯頁：狀態欄說明的 token 估算', JSON.stringify(sn.tokens));
    await j('PUT', '/api/settings', { openai: { model: prevModel } });
    for (const id of [sc.id, plainC.id]) await j('DELETE', `/api/characters/${id}`);
  }

  // ===== 狀態欄：面板上手動編輯 =====
  {
    const st = require(path.join(PROJ, 'lib/status.js'));
    const def = st.cleanStatusDef({ char_fields: [{ key: 'f1', name: '心情', initial: '平靜' }, { key: 'f2', name: '好感度', type: 'number', max: 100, initial: '30' }],
      user_fields: [{ key: 'u1', name: '金錢', type: 'number' }] });
    const v = st.cleanManualEdit(def, { char: { f1: '  開心  ', f2: '45', zz: 'x' }, user: { u1: '-20' } });
    ok(JSON.stringify(v) === JSON.stringify({ char: { f1: '開心', f2: '45' }, user: { u1: '-20' } }), '手動編輯：不認得的欄位略過；沒有最大值的數值可以是負數', JSON.stringify(v));
    const err = b => { try { st.cleanManualEdit(def, b); return null; } catch (e) { return e; } };
    ok(err({ char: { f2: '很多' } })?.status === 400 && err({ char: { f2: '101' } })?.status === 400 && err({ char: { f2: '-1' } })?.status === 400 && !err({ char: { f2: '' } }),
      '手動編輯：數值不是數字、超出 0～最大值時拒絕（400），可以留空');
    // 寫到「目前狀態」所在的那則訊息、那個版本
    const msgs = [{ role: 'assistant', swipes: ['a'], swipe_id: 0, swipe_status: [{ char: { f1: '平靜', f2: '30' }, user: {}, edited: false }] },
      { role: 'user' }, { role: 'assistant', swipes: ['b', 'c'], swipe_id: 1, swipe_status: [{ char: { f1: 'B' } }, null] }];
    let idx = st.applyManualStatus(msgs, def, { char: { f2: '50' }, user: {} });
    ok(idx === 0 && msgs[0].swipe_status[0].char.f2 === '50' && msgs[0].swipe_status[0].char.f1 === '平靜' && msgs[0].swipe_status[0].edited === true && msgs[2].swipe_status[1] === null,
      '手動編輯：寫進目前狀態所在的訊息與版本（目前版本沒有狀態時往前找），沒改的欄位沿用，標 edited', JSON.stringify(msgs[0].swipe_status));
    const old = [{ role: 'assistant', content: '舊', swipes: ['舊', '舊2'], swipe_id: 1 }, { role: 'user', content: '嗨' }];
    idx = st.applyManualStatus(old, def, { char: { f1: '累' }, user: {} });
    ok(idx === 0 && old[0].swipe_status.length === 2 && old[0].swipe_status[0] === null && old[0].swipe_status[1].char.f1 === '累' && old[0].swipe_status[1].char.f2 === '30',
      '手動編輯：舊對話（沒有任何狀態）寫到最後一則 assistant 訊息，其他欄位用初始值', JSON.stringify(old[0].swipe_status));
    let threw = null; try { st.applyManualStatus([{ role: 'user' }], def, { char: {}, user: {} }); } catch (e) { threw = e; }
    ok(threw?.status === 400, '手動編輯：沒有 assistant 訊息時拒絕');

    // API
    const prevModel = (await j('GET', '/api/settings')).data.settings.openai?.model;
    const sc = (await j('POST', '/api/characters', { data: { name: '手動編輯', first_mes: '嗨', extensions: { ai_tavern_status: {
      char_fields: [{ key: 'f1', name: '心情', initial: '平靜' }, { key: 'f2', name: '好感度', type: 'number', max: 100, initial: '30' }], user_fields: [{ key: 'u1', name: 'HP', type: 'number', max: 100, initial: '100' }] } } } })).data;
    const ch = (await j('POST', `/api/characters/${sc.id}/chats`, {})).data;
    const url = `/api/characters/${sc.id}/chats/${ch.id}`;
    let r = await j('PUT', url + '/status', { char: { f2: '77' }, base_ver: ch.msg_ver ?? (await j('GET', url)).data.msg_ver });
    ok(r.status === 200 && r.data.messages[0].swipe_status[0].char.f2 === '77' && r.data.messages[0].swipe_status[0].edited === true && r.data.msg_ver, 'PUT …/status：寫進開場白的狀態並回傳新的訊息版本', JSON.stringify(r.data.messages?.[0]?.swipe_status));
    r = await j('PUT', url + '/status', { char: { f2: '200' } });
    ok(r.status === 400 && /0～100/.test(r.data.error), 'PUT …/status：超出範圍時回 400', JSON.stringify(r.data));
    r = await j('PUT', url + '/status', { user: { u1: '50' }, base_ver: 'stale-version' });
    ok(r.status === 409, 'PUT …/status：畫面上的訊息版本過期時回 409');
    // 下一次送出時，模型看到的是改過的值
    await j('PUT', '/api/settings', { openai: { model: 'mock-a' } });
    await gen({ char_id: sc.id, chat_id: ch.id, mode: 'normal', user_message: '你好' });
    ok(/\[目前狀態\][\s\S]*好感度：77/.test(lastReq().messages.map(m => m.content).join('\n')), '手動編輯後送出：模型看到改過的值');
    // 生成中不能改
    await j('PUT', '/api/settings', { openai: { model: 'slow' } });
    const running = gen({ char_id: sc.id, chat_id: ch.id, mode: 'normal', user_message: '慢慢說' });
    await new Promise(res => setTimeout(res, 400));
    r = await j('PUT', url + '/status', { char: { f1: '生氣' } });
    await running;
    ok(r.status === 409, 'PUT …/status：生成中拒絕（409）', r.status);
    // 沒有欄位的卡、大世界：拒絕
    const plain = (await j('POST', '/api/characters', { data: { name: '沒欄位', first_mes: '嗨' } })).data;
    const pch = (await j('POST', `/api/characters/${plain.id}/chats`, {})).data;
    r = await j('PUT', `/api/characters/${plain.id}/chats/${pch.id}/status`, { char: {} });
    ok(r.status === 400, 'PUT …/status：沒有狀態欄位的角色卡回 400');
    await j('PUT', '/api/settings', { openai: { model: prevModel } });
    for (const id of [sc.id, plain.id]) await j('DELETE', `/api/characters/${id}`);
  }

  // ===== 表情圖 =====
  {
    const ex = require(path.join(PROJ, 'lib/expressions.js'));
    const { readZip } = require(path.join(PROJ, 'lib/zip.js'));
    const zlib = require('zlib');
    const { solidPng } = require(path.join(PROJ, 'lib/png.js'));
    const PNG = solidPng(8, 8, [200, 100, 50]);
    const GIF = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(20, 1)]);
    const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20, 2)]);
    const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(20, 3)]);
    ok(ex.imageType(PNG) === 'png' && ex.imageType(GIF) === 'gif' && ex.imageType(JPG) === 'jpg' && ex.imageType(WEBP) === 'webp' && ex.imageType(Buffer.from('hello, this is text')) === null,
      '表情圖：用檔頭判斷 PNG、GIF、JPEG、WebP，不是圖片回傳 null');
    ok(ex.cleanName('../../x/joy.png', { stripExt: true }) === 'joy' && ex.cleanName('a:b*c?') === 'abc' && ex.cleanName('..') === '' && ex.cleanName('CON') === '' && [...ex.cleanName('長'.repeat(50))].length === 40,
      '表情名稱：拿掉路徑、不允許的字元、保留名稱，最多 40 字');
    // 自己做一個 ZIP（CRC 用不到：讀取時不檢查）
    const zip = items => {
      const locals = [], cds = []; let off = 0;
      for (const it of items) {
        const name = Buffer.from(it.name, 'utf8');
        const data = it.method === 8 ? zlib.deflateRawSync(it.data) : it.data;
        const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(0x800, 6); lh.writeUInt16LE(it.method || 0, 8);
        lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(it.usize ?? it.data.length, 22); lh.writeUInt16LE(name.length, 26);
        const cd = Buffer.alloc(46); cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(0x800, 8); cd.writeUInt16LE(it.method || 0, 10);
        cd.writeUInt32LE(data.length, 20); cd.writeUInt32LE(it.usize ?? it.data.length, 24); cd.writeUInt16LE(name.length, 28); cd.writeUInt32LE(off, 42);
        locals.push(lh, name, data); cds.push(cd, name); off += 30 + name.length + data.length;
      }
      const cdBuf = Buffer.concat(cds), end = Buffer.alloc(22);
      end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(items.length, 8); end.writeUInt16LE(items.length, 10); end.writeUInt32LE(cdBuf.length, 12); end.writeUInt32LE(off, 16);
      return Buffer.concat([...locals, cdBuf, end]);
    };
    const z = readZip(zip([{ name: 'a.png', data: PNG }, { name: '難過.png', data: PNG, method: 8 }, { name: 'dir/', data: Buffer.alloc(0) }]));
    ok(z.length === 2 && z[0].data.equals(PNG) && z[1].name === '難過.png' && z[1].data.equals(PNG), 'ZIP：讀得出不壓縮與 Deflate 的檔案（UTF-8 檔名），資料夾略過', JSON.stringify(z.map(x => x.name)));
    const bomb = readZip(zip([{ name: 'bomb.png', data: Buffer.alloc(6 * 1024 * 1024), method: 8, usize: 100 }]));
    ok(bomb[0].error === 'too_big' && !bomb[0].data, 'ZIP 炸彈：目錄寫的大小是假的，解壓超過上限也會中止');
    let zErr = null; try { readZip(zip(Array.from({ length: 5 }, (_, i) => ({ name: i + '.png', data: PNG }))), { files: 3 }); } catch (e) { zErr = e; }
    ok(zErr?.status === 400, 'ZIP：檔案數超過上限時拒絕');
    zErr = null; try { readZip(Buffer.from('not a zip file at all, just text')); } catch (e) { zErr = e; }
    ok(zErr?.status === 400, 'ZIP：不是 ZIP 檔時回 400');

    // API
    const raw = (method, url, body) => fetch(B + url, { method, body }).then(async r => ({ status: r.status, data: await r.json().catch(() => null) }));
    const ec = (await j('POST', '/api/characters', { data: { name: '表情測試', first_mes: '你好', extensions: { ai_tavern_status: { char_fields: [{ key: 'f1', name: '心情', initial: '平靜' }] } } } })).data;
    const base = `/api/characters/${ec.id}/expressions`;
    let r = await raw('POST', `${base}?name=joy`, PNG);
    ok(r.status === 200 && r.data.expressions.map(e => e.name).join() === 'joy', '表情圖：新增一張', JSON.stringify(r.data));
    const img = await fetch(B + `/api/characters/${ec.id}/expression?name=JOY`);
    ok(img.status === 200 && img.headers.get('content-type') === 'image/png', '表情圖：讀取圖片（名稱不分大小寫）', img.headers.get('content-type'));
    r = await raw('POST', `${base}?name=note`, Buffer.from('這是一段文字，不是圖片'));
    ok(r.status === 400, '表情圖：不是圖片時拒絕');
    r = await raw('POST', `${base}?name=Joy`, GIF);
    ok(r.status === 409, '表情圖：同名（不分大小寫）不取代時回 409');
    r = await raw('POST', `${base}?name=joy&replace=1`, GIF);
    const dir = path.join(TD, 'char', fs.readdirSync(path.join(TD, 'char')).find(d => d.endsWith(ec.id)), 'expressions');
    ok(r.status === 200 && fs.readdirSync(dir).join() === 'joy.gif', '表情圖：取代時換成新格式，舊檔拿掉', fs.readdirSync(dir).join());
    r = await raw('POST', `${base}?name=${encodeURIComponent('../../evil')}`, PNG);
    ok(r.status === 200 && fs.existsSync(path.join(dir, 'evil.png')) && !fs.existsSync(path.join(dir, '..', '..', 'evil.png')), '表情圖：檔名裡的路徑拿掉，只會存在 expressions/ 裡');
    r = await raw('POST', `${base}?name=big`, Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024)]));
    ok(r.status === 400 || r.status === 413, '表情圖：超過 5 MB 拒絕', r.status);
    // 預設表情：改名、刪除時跟著改
    let card = (await j('GET', `/api/characters/${ec.id}`)).data;
    ok(Array.isArray(card.expressions) && card.expressions.some(e => e.name === 'joy' && e.ver > 0), '讀取角色：帶著表情清單與版本');
    await j('PUT', `/api/characters/${ec.id}`, { data: { ...card.data, extensions: { ...card.data.extensions, ai_tavern_expressions: { default: 'joy' } } } });
    r = await j('PUT', `${base}/rename`, { from: 'joy', to: '開心' });
    ok(r.status === 200 && r.data.default === '開心' && r.data.expressions.some(e => e.name === '開心') && !r.data.expressions.some(e => e.name === 'joy'), '表情改名：預設表情跟著改', JSON.stringify(r.data));
    r = await j('PUT', `${base}/rename`, { from: 'evil', to: '開心' });
    ok(r.status === 409, '表情改名：新名稱已經有了時回 409');
    r = await j('DELETE', `${base}?name=${encodeURIComponent('開心')}`);
    ok(r.status === 200 && r.data.default === null && !fs.existsSync(path.join(dir, '開心.gif')), '刪除表情：預設表情跟著清掉', JSON.stringify(r.data));
    // 刪掉、被取代的表情圖先放進垃圾桶，可以還原
    {
      const imgs = (await j('GET', '/api/trash')).data.items.filter(i => i.kind === 'images' && i.owner_name === '表情測試');
      ok(imgs.some(i => i.title === '表情「joy」（被取代前）') && imgs.some(i => i.title === '表情「開心」'), '表情圖：刪掉、被取代的舊圖放進垃圾桶', JSON.stringify(imgs.map(i => i.title)));
      let t = imgs.find(i => i.title === '表情「開心」');
      r = await j('POST', `/api/trash/images/${encodeURIComponent(t.name)}/restore`);
      ok(r.status === 200 && fs.existsSync(path.join(dir, '開心.gif')), '垃圾桶：還原刪掉的表情圖', JSON.stringify(r.data));
      t = imgs.find(i => i.title === '表情「joy」（被取代前）');
      r = await j('POST', `/api/trash/images/${encodeURIComponent(t.name)}/restore`);
      ok(r.status === 200 && fs.existsSync(path.join(dir, 'joy.png')), '垃圾桶：還原被取代前的舊圖（名字沒被佔用時）', JSON.stringify(r.data));
      // 同一個檔案被取代：舊的複製一份到垃圾桶；原本的位置有圖片時不能還原
      r = await raw('POST', `${base}?name=evil&replace=1`, PNG);
      t = (await j('GET', '/api/trash')).data.items.find(i => i.kind === 'images' && i.title === '表情「evil」（被取代前）');
      ok(r.status === 200 && t && fs.existsSync(path.join(dir, 'evil.png')) && !fs.readdirSync(dir).some(n => n.endsWith('.tmp')), '表情圖：同一個檔案被取代時，舊的複製一份到垃圾桶、不留暫存檔');
      r = await j('POST', `/api/trash/images/${encodeURIComponent(t.name)}/restore`);
      ok(r.status === 409, '垃圾桶：原本的位置已經有圖片時不能還原', r.status);
      // 改名到一半中斷留下的 .renaming：讀清單時搬回原名
      fs.renameSync(path.join(dir, 'joy.png'), path.join(dir, 'joy.png.renaming'));
      r = await j('GET', base);
      ok(r.data.expressions.some(e => e.name === 'joy') && fs.existsSync(path.join(dir, 'joy.png')), '表情圖：改名中斷留下的 .renaming 自動搬回原名');
      await j('DELETE', `${base}?name=${encodeURIComponent('開心')}`); await j('DELETE', `${base}?name=joy`);
    }
    // 匯入表情包（ZIP）
    const pack = zip([{ name: 'sad.png', data: PNG, method: 8 }, { name: 'evil.png', data: JPG }, { name: 'sub/x.png', data: PNG }, { name: 'readme.txt', data: Buffer.from('說明文字說明文字') },
      { name: '__MACOSX/._sad.png', data: PNG }, { name: 'huge.png', data: Buffer.alloc(6 * 1024 * 1024), method: 8 }]);
    r = await raw('POST', `${base}/zip?on_conflict=ask`, pack);
    ok(r.status === 200 && r.data.conflicts.join() === 'evil' && r.data.added.length === 0 && !fs.existsSync(path.join(dir, 'sad.png')), '匯入表情包：有同名時先問，什麼都不寫', JSON.stringify(r.data));
    r = await raw('POST', `${base}/zip?on_conflict=skip`, pack);
    const reasons = Object.fromEntries(r.data.skipped.map(s => [s.file, s.reason]));
    ok(r.data.added.join() === 'sad' && reasons['sub/x.png'] === '在子資料夾裡' && reasons['readme.txt'] === '不是圖片' && reasons['huge.png'] === '超過 5 MB' && reasons.evil && !reasons['__MACOSX/._sad.png'],
      '匯入表情包：子資料夾、非圖片、太大的略過並說明原因；系統檔不回報', JSON.stringify(r.data.skipped));
    ok(fs.existsSync(path.join(dir, 'evil.png')) && !fs.existsSync(path.join(dir, 'evil.jpg')), '匯入表情包：選略過時同名的不動');
    r = await raw('POST', `${base}/zip?on_conflict=replace`, pack);
    ok(r.data.added.includes('evil') && fs.existsSync(path.join(dir, 'evil.jpg')), '匯入表情包：選取代時換掉同名的');
    // SillyTavern 的 embarrassment、nervousness → 預設表情格子的 shy、nervous
    r = await raw('POST', `${base}/zip?on_conflict=replace`, zip([{ name: 'Embarrassment.png', data: PNG }, { name: 'nervousness.png', data: PNG }]));
    const r2 = await raw('POST', `${base}?name=embarrassment&replace=1`, GIF);
    ok(r.data.added.join() === 'shy,nervous' && fs.existsSync(path.join(dir, 'nervous.png')) && !fs.existsSync(path.join(dir, 'nervousness.png'))
      && r2.status === 200 && fs.existsSync(path.join(dir, 'shy.gif')) && !fs.existsSync(path.join(dir, 'embarrassment.gif')),
      '表情圖：embarrassment、nervousness 自動存成 shy、nervous（匯入表情包與單張新增都一樣）', JSON.stringify(r.data.added));
    // 提示詞與解析：有表情圖時要求 <expression>，只認清單裡的名稱
    const prevModel = (await j('GET', '/api/settings')).data.settings.openai?.model;
    const ch = (await j('POST', `/api/characters/${ec.id}/chats`, {})).data;
    const curl = `/api/characters/${ec.id}/chats/${ch.id}`;
    await j('PUT', '/api/settings', { openai: { model: 'expr' } });
    await gen({ char_id: ec.id, chat_id: ch.id, mode: 'normal', user_message: '怎麼了' });
    let all = lastReq().messages.map(m => m.content).join('\n');
    ok(all.includes('<expression>表情名稱</expression>') && /表情名稱只能從這些裡面選一個[^\n]*evil[^\n]*sad/.test(all), '提示詞：有表情圖時要求 <expression> 並列出表情名稱', all.slice(-600));
    let c = (await j('GET', curl)).data, a = c.messages.at(-1);
    ok(a.swipe_status?.[0]?.expression === 'sad' && a.swipe_status[0].char.f1 === '低落' && !/<expression/.test(a.content), '解析：表情存進狀態（大小寫、括號不同也認得），標籤拿掉', JSON.stringify(a.swipe_status));
    await j('PUT', '/api/settings', { openai: { model: 'expr-bad' } });
    await gen({ char_id: ec.id, chat_id: ch.id, mode: 'normal', user_message: '然後' });
    all = lastReq().messages.map(m => m.content).join('\n');
    c = (await j('GET', curl)).data; a = c.messages.at(-1);
    ok(/\[目前狀態\]\n表情：sad/.test(all) && a.swipe_status?.[0] === null && !/<expression/.test(a.content), '解析：不在清單裡的表情忽略（這個版本沒有狀態，沿用上一份）；目前狀態帶著表情', JSON.stringify([a.swipe_status, all.slice(-200)]));
    // 只有表情圖、沒有狀態欄位的卡
    await j('PUT', `/api/characters/${ec.id}`, { data: { ...card.data, extensions: {} } });
    await j('PUT', '/api/settings', { openai: { model: 'expr' } });
    await gen({ char_id: ec.id, chat_id: ch.id, mode: 'normal', user_message: '再一次' });
    all = lastReq().messages.map(m => m.content).join('\n');
    c = (await j('GET', curl)).data; a = c.messages.at(-1);
    ok(all.includes('<expression>表情名稱</expression>') && !all.includes('<status>\n[角色]') && a.swipe_status?.[0]?.expression === 'sad', '只有表情圖：只要求 <expression>，照樣存表情', JSON.stringify(a.swipe_status));
    // 表情改名：對話裡記著舊名稱的狀態也跟著改
    r = await j('PUT', `${base}/rename`, { from: 'sad', to: 'sadness' });
    c = (await j('GET', curl)).data;
    const exprs = c.messages.flatMap(m => (m.swipe_status || []).filter(Boolean).map(s => s.expression)).filter(Boolean);
    ok(r.status === 200 && exprs.length >= 2 && exprs.every(e => e === 'sadness'), '表情改名：對話裡的狀態也換成新名稱', JSON.stringify(exprs));
    // 備份會帶上表情圖
    const bk = (await j('POST', '/api/backups')).data;
    const bundle = JSON.parse(zlib.gunzipSync(Buffer.from(await (await fetch(B + `/api/backups/${bk.name}/download`)).arrayBuffer())).toString('utf8'));
    ok(Object.keys(bundle.files).some(k => k.endsWith('/expressions/sadness.png')), '備份：表情圖也包含在內');
    await j('DELETE', `/api/backups/${bk.name}`);
    await j('PUT', '/api/settings', { openai: { model: prevModel } });
    await j('DELETE', `/api/characters/${ec.id}`);

    // 角色卡 V3 的 assets：emotion 放進表情圖（.charx 是 ZIP：card.json＋assets/）
    const v3 = (name, assets) => ({ spec: 'chara_card_v3', spec_version: '3.0', data: { name, first_mes: '嗨', assets } });
    const imp = buf => fetch(B + '/api/characters/import', { method: 'POST', body: buf }).then(async r => ({ status: r.status, data: await r.json() }));
    const exDir = cid => path.join(TD, 'char', fs.readdirSync(path.join(TD, 'char')).find(d => d.endsWith('-' + cid)), 'expressions');
    const ICON = solidPng(6, 6, [1, 2, 3]);
    const charx = zip([
      { name: 'card.json', data: Buffer.from(JSON.stringify(v3('卡X', [
        { type: 'icon', uri: 'embeded://assets/icon/images/main.png', name: 'main', ext: 'png' },
        { type: 'emotion', uri: 'embeded://assets/other/image/joy.png', name: 'joy', ext: 'png' },
        { type: 'emotion', uri: 'embeded://assets/other/image/x.webp', name: 'Embarrassment', ext: 'webp' },
        { type: 'emotion', uri: `data:image/gif;base64,${GIF.toString('base64')}`, name: '驚訝', ext: 'gif' },
        { type: 'emotion', uri: 'https://example.com/a.png', name: 'remote', ext: 'png' },
        { type: 'emotion', uri: 'embeded://assets/missing.png', name: 'lost', ext: 'png' },
        { type: 'emotion', uri: 'embeded://assets/readme.txt', name: 'notimg', ext: 'png' },
        { type: 'emotion', uri: 'embeded://assets/other/image/joy.png', name: 'JOY', ext: 'png' },
        { type: 'emotion', uri: 'ccdefault:', name: 'default', ext: 'png' },
      ]))), method: 8 },
      { name: 'assets/icon/images/main.png', data: ICON },
      { name: 'assets/other/image/joy.png', data: PNG, method: 8 },
      { name: 'assets/other/image/x.webp', data: WEBP },
      { name: 'assets/readme.txt', data: Buffer.from('說明文字說明文字') },
    ]);
    let ir = await imp(charx);
    const why = Object.fromEntries((ir.data.expressions?.skipped || []).map(s => [s.file, s.reason]));
    ok(ir.status === 200 && ir.data.name === '卡X' && ir.data.expressions.added.join() === 'joy,shy,驚訝'
      && /網址/.test(why.remote) && /找不到/.test(why.lost) && why.notimg === '不是圖片' && /同名/.test(why.JOY) && !why.default,
      '匯入 .charx：emotion 圖片放進表情圖（embeded://、data:；別名照樣換成 shy），網址、找不到、不是圖片、同名的略過並說明', JSON.stringify(ir.data));
    const xc = (await j('GET', `/api/characters/${ir.data.id}`)).data;
    ok(xc.has_cover && fs.readFileSync(path.join(path.dirname(exDir(ir.data.id)), 'cover.png')).equals(ICON) && xc.expressions.map(e => e.name).sort().join() === ['joy', 'shy', '驚訝'].sort().join()
      && !('assets' in xc.data), '匯入 .charx：icon（main）當封面；卡片資料不留 assets', JSON.stringify(xc.expressions));
    await j('DELETE', `/api/characters/${ir.data.id}`);
    // 封面是 WebP（RisuAI 常見）：回傳 cover_convert，讓瀏覽器轉成 PNG 再存；不是圖片的照樣略過
    ir = await imp(zip([{ name: 'card.json', data: Buffer.from(JSON.stringify(v3('卡W', [{ type: 'icon', uri: 'embeded://assets/icon/main.webp', name: 'main', ext: 'webp' }]))) },
      { name: 'assets/icon/main.webp', data: WEBP }]));
    ok(ir.status === 200 && ir.data.cover_convert === `data:image/webp;base64,${WEBP.toString('base64')}` && !ir.data.expressions.skipped.length
      && /fileToCover\(blob/.test(fs.readFileSync(path.join(PROJ, 'public/js/world.js'), 'utf8')),
    '匯入 .charx：WebP 封面交給瀏覽器轉成 PNG（不再直接略過）', JSON.stringify(ir.data).slice(0, 200));
    await j('DELETE', `/api/characters/${ir.data.id}`);
    ir = await imp(zip([{ name: 'card.json', data: Buffer.from(JSON.stringify(v3('卡T', [{ type: 'icon', uri: 'embeded://assets/icon/main.png', name: 'main', ext: 'png' }]))) },
      { name: 'assets/icon/main.png', data: Buffer.from('不是圖片的內容不是圖片的內容') }]));
    ok(ir.status === 200 && !ir.data.cover_convert && ir.data.expressions.skipped.some(s => s.file === '封面'), '匯入 .charx：封面不是圖片時略過並說明', JSON.stringify(ir.data.expressions));
    await j('DELETE', `/api/characters/${ir.data.id}`);
    // PNG／JSON 的 V3 卡：data: 的 emotion 一樣匯入，封面照舊用 PNG 本身
    const pcard = v3('卡P', [{ type: 'emotion', uri: `data:image/png;base64,${PNG.toString('base64')}`, name: 'sad', ext: 'png' }]);
    const pbuf = require(path.join(PROJ, 'lib/png.js')).embedCard(ICON, { spec: 'chara_card_v2', data: { name: '卡P' } }, pcard);
    ir = await imp(pbuf);
    ok(ir.status === 200 && ir.data.expressions.added.join() === 'sad' && fs.existsSync(path.join(exDir(ir.data.id), 'sad.png')), '匯入 PNG 的 V3 卡：assets 裡的表情圖一起匯入');
    await j('DELETE', `/api/characters/${ir.data.id}`);
    ir = await imp(Buffer.from(JSON.stringify(v3('卡J', []))));
    ok(ir.status === 200 && ir.data.expressions.added.length === 0 && ir.data.expressions.skipped.length === 0, '沒有 assets 的卡照常匯入');
    await j('DELETE', `/api/characters/${ir.data.id}`);
    ir = await imp(zip([{ name: 'assets/a.png', data: PNG }]));
    ok(ir.status === 400 && /card\.json/.test(ir.data.error), '匯入 .charx：沒有 card.json 時回 400', JSON.stringify(ir.data));
  }

  // ===== 狀態欄：大世界（欄位在世界卡上，每個角色各自一份） =====
  {
    const st = require(path.join(PROJ, 'lib/status.js'));
    const { solidPng } = require(path.join(PROJ, 'lib/png.js'));
    const PNG = solidPng(4, 4, [10, 20, 30]);
    const prevModel = (await j('GET', '/api/settings')).data.settings.openai?.model;
    const ca = (await j('POST', '/api/characters', { data: { name: '狀甲', description: 'A' } })).data;
    const cb = (await j('POST', '/api/characters', { data: { name: '狀乙', description: 'B' } })).data;
    for (const [cid, names] of [[ca.id, ['joy', 'shy']], [cb.id, ['sad']]])
      for (const n of names) await fetch(B + `/api/characters/${cid}/expressions?name=${n}`, { method: 'POST', body: PNG });
    const status = {
      char_fields: [{ key: 'f1', name: '心情', type: 'text', hint: '{{char}} 此刻的情緒', initial: '平靜' }],
      user_fields: [{ key: 'u1', name: 'HP', type: 'number', max: 100, hint: '', initial: '100' }],
    };
    const mk = async turn_mode => (await j('POST', '/api/bigworlds', { data: { name: '狀態鎮', turn_mode, opening: [{ speaker: 'narrator', content: '故事開始' }], members: [{ id: ca.id }, { id: cb.id }], status } })).data.id;
    const wid = await mk('narrator'), wkey = 'world-' + wid;
    let w = (await j('GET', `/api/bigworlds/${wid}`)).data;
    ok(w.status?.char_fields?.[0]?.name === '心情' && w.members.find(m => m.id === ca.id)?.expressions?.length === 2, '世界卡存著狀態欄位；成員帶著各自的表情圖', JSON.stringify([w.status, w.members.map(m => m.expressions)]));
    // 開場白：每個成員各自一份初始值
    let ch = (await j('POST', `/api/characters/${wkey}/chats`, {})).data;
    const curl = `/api/characters/${wkey}/chats/${ch.id}`;
    let c = (await j('GET', curl)).data;
    let s0 = c.messages.at(-1).swipe_status?.[0];
    ok(s0?.chars?.[ca.id]?.f1 === '平靜' && s0?.chars?.[cb.id]?.f1 === '平靜' && s0.user?.u1 === '100', '大世界開場白：每個角色各自寫入初始值', JSON.stringify(s0));
    // 旁白統一：一次寫好幾個角色，用角色名當分區
    await j('PUT', '/api/settings', { openai: { model: 'wstatus-narr' } });
    await gen({ char_id: wkey, chat_id: ch.id, mode: 'normal', user_message: '大家好' });
    let all = lastReq().messages.map(m => m.content).join('\n');
    ok(/\[狀甲\]\n心情：…/.test(all) && /- 狀甲：joy、shy/.test(all) && /- 狀乙：sad/.test(all) && /\[目前狀態\]\n\[狀甲\]\n表情：（未定）\n心情：平靜/.test(all) && all.includes('此刻的情緒') && !all.includes('{{char}}'),
      '提示詞（旁白統一）：角色名當分區、列出每個角色自己的表情與目前狀態', all.slice(-900));
    c = (await j('GET', curl)).data;
    let a = c.messages.at(-1), s = a.swipe_status?.[0];
    ok(s?.chars?.[ca.id]?.f1 === '開心' && s.chars[cb.id]?.f1 === '難過' && s.user?.u1 === '50' && s.exprs?.[ca.id] === 'joy' && s.exprs?.[cb.id] === 'sad' && s.focus === cb.id && !/<status|<expression/.test(a.content),
      '解析（旁白統一）：每個角色的狀態與表情各自存下，面板顯示表情區塊最後一個角色', JSON.stringify(s));
    // 輪流發言：角色只收自己的分區＋玩家
    const wid2 = await mk('turns'), wkey2 = 'world-' + wid2;
    const ch2 = (await j('POST', `/api/characters/${wkey2}/chats`, {})).data;
    const curl2 = `/api/characters/${wkey2}/chats/${ch2.id}`;
    await j('PUT', '/api/settings', { openai: { model: 'wstatus-narr' } });
    await gen({ char_id: wkey2, chat_id: ch2.id, mode: 'normal', user_message: '旁白請說', speaker: 'narrator' });
    c = (await j('GET', curl2)).data; a = c.messages.at(-1); s = a.swipe_status?.[0];
    ok(a.speaker === 'narrator' && s?.exprs?.[ca.id] === 'joy' && s?.exprs?.[cb.id] === 'sad' && a.content.trim() === '兩人相視一笑。',
      '輪流發言的旁白：表情的「角色名：表情」不會被當成替別人寫的台詞截掉', JSON.stringify([a.content, s]));
    await j('PUT', '/api/settings', { openai: { model: 'wstatus-char' } });
    await gen({ char_id: wkey2, chat_id: ch2.id, mode: 'normal', user_message: '狀甲你呢', speaker: ca.id });
    all = lastReq().messages.map(m => m.content).join('\n');
    const tailText = lastReq().messages.slice(-3).map(m => m.content).join('\n');
    ok(/\[目前狀態\]\n表情：joy\n\[角色\]\n心情：開心\n\[玩家\]\nHP：50/.test(all) && !/難過/.test(tailText) && /表情名稱只能從這些裡面選一個[^\n]*joy、shy/.test(all),
      '提示詞（角色發言）：只看到自己的目前狀態、表情與玩家狀態', tailText.slice(-700));
    c = (await j('GET', curl2)).data; a = c.messages.at(-1); s = a.swipe_status?.[0];
    let cur = st.worldCurrentStatus(c.messages);
    ok(a.speaker === ca.id && s?.chars?.[ca.id]?.f1 === '害羞' && !s.chars[cb.id] && s.user?.u1 === '70' && s.exprs?.[ca.id] === 'shy' && cur.chars[cb.id]?.f1 === '難過',
      '解析（角色發言）：只收自己的分區與玩家，寫到別人的略過；別人的狀態維持原本的', JSON.stringify([s, cur.chars]));
    // 手動編輯：角色欄位寫進那個角色目前狀態所在的訊息，玩家欄位寫進玩家的
    let r = await j('PUT', `${curl2}/status`, { member: cb.id, char: { f1: '手改' }, user: { u1: '33' }, base_ver: c.msg_ver });
    cur = st.worldCurrentStatus(r.data.messages);
    ok(r.status === 200 && cur.chars[cb.id]?.f1 === '手改' && cur.chars[ca.id]?.f1 === '害羞' && cur.user?.u1 === '33' && cur.at[cb.id] === r.data.messages.length - 3,
      '大世界手動編輯：寫到該角色與玩家各自目前狀態所在的訊息', JSON.stringify(cur));
    r = await j('PUT', `${curl2}/status`, { member: 'nobody', char: { f1: 'x' } });
    ok(r.status === 400, '大世界手動編輯：不在世界裡的角色回 400', r.status);
    // 表情改名：大世界對話裡記著這個角色的表情也跟著改
    const updBefore = (await j('GET', curl)).data.updated;
    await j('PUT', `/api/characters/${cb.id}/expressions/rename`, { from: 'sad', to: 'sadness' });
    c = (await j('GET', curl)).data;
    ok(st.worldCurrentStatus(c.messages).exprs[cb.id] === 'sadness' && c.updated === updBefore, '表情改名：大世界對話裡的表情也換成新名稱，對話的更新時間不變（清單順序不亂）');
    // 沒有欄位、沒有表情的世界：不加狀態欄說明
    ok(st.worldStatusNote({ char_fields: [], user_fields: [] }, null, [{ id: 'x', name: 'X', exprs: [] }]) === '', '沒有欄位也沒有表情的世界：不加狀態欄說明');
    // 解析的細節：旁白沒有分區標題的角色欄位略過、不認得的角色略過
    const def = st.cleanStatusDef(status);
    const p = st.parseWorldStatusBody('心情：沒分區\n[路人]\n心情：x\n[狀甲]\n心情：好\nHP：20', def, { members: [{ id: 'a', name: '狀甲' }] });
    ok(p && !p.chars.x && p.chars.a?.f1 === '好' && p.user.u1 === '20' && Object.keys(p.chars).length === 1, '解析（旁白）：沒有分區的角色欄位、不認得的角色略過；玩家欄位寫在角色分區裡也認得', JSON.stringify(p));
    await j('PUT', '/api/settings', { openai: { model: prevModel } });
    await j('DELETE', `/api/bigworlds/${wid}`); await j('DELETE', `/api/bigworlds/${wid2}`);
    await j('DELETE', `/api/characters/${ca.id}`); await j('DELETE', `/api/characters/${cb.id}`);
  }

  // ===== 狀態欄：大世界每位角色各自的欄位（「所有角色同步」關閉時） =====
  {
    const st = require(path.join(PROJ, 'lib/status.js'));
    const prevModel = (await j('GET', '/api/settings')).data.settings.openai?.model;
    const cx = (await j('POST', '/api/characters', { data: { name: '各甲', description: 'X' } })).data;
    const cy = (await j('POST', '/api/characters', { data: { name: '各乙', description: 'Y' } })).data;
    const MOOD = { key: 'f1', name: '心情', type: 'text', hint: '{{char}} 的情緒', initial: '平靜' };
    const HP = { key: 'f1', name: 'HP', type: 'number', max: 100, hint: '生命值', initial: '100' };
    const MONEY = { key: 'u1', name: '金錢', type: 'number', hint: '', initial: '10' };
    const data = { name: '各自鎮', turn_mode: 'turns', opening: [{ speaker: 'narrator', content: '開始' }], status_sync: false,
      status: { char_fields: [MOOD], user_fields: [MONEY] },
      members: [{ id: cx.id, status_fields: [MOOD, { name: '壞:名稱' }, { name: '' }] }, { id: cy.id, status_fields: [HP] }] };
    const wid = (await j('POST', '/api/bigworlds', { data })).data.id, wkey = 'world-' + wid;
    let w = (await j('GET', `/api/bigworlds/${wid}`)).data;
    const fx = w.members.find(m => m.id === cx.id).status_fields, fy = w.members.find(m => m.id === cy.id).status_fields;
    ok(w.status_sync === false && fx.length === 2 && fx[0].name === '心情' && fx[1].name === '壞 名稱' && fy[0].name === 'HP',
      '世界卡：存下同步開關與每位角色自己的欄位（整理過名稱，沒有名稱的拿掉）', JSON.stringify([w.status_sync, fx, fy]));
    // 舊世界卡沒有 status_sync：視為同步開啟（和以前一樣共用欄位）
    const oldId = (await j('POST', '/api/bigworlds', { data: { name: '舊鎮', members: [{ id: cx.id, status_fields: [HP] }], status: { char_fields: [MOOD], user_fields: [] } } })).data.id;
    const oldW = (await j('GET', `/api/bigworlds/${oldId}`)).data;
    const oldDef = st.worldDefOf(oldW);
    ok(oldW.status_sync === true && oldDef.chars[cx.id][0].name === '心情', '沒有同步開關的世界卡：同步開啟，角色用共用的欄位', JSON.stringify(oldDef));
    // 解析成每位角色各自的定義
    const def = st.worldDefOf(w);
    ok(def.char_fields.length === 0 && def.chars[cx.id].map(f => f.name).join() === '心情,壞 名稱' && def.chars[cy.id][0].name === 'HP' && st.hasStatusFields(def),
      'worldDefOf：同步關閉時每位角色用自己的欄位', JSON.stringify(def));
    // 開場白：每位角色寫入自己欄位的初始值
    const ch = (await j('POST', `/api/characters/${wkey}/chats`, {})).data;
    const curl = `/api/characters/${wkey}/chats/${ch.id}`;
    let c = (await j('GET', curl)).data;
    const s0 = c.messages.at(-1).swipe_status?.[0];
    ok(s0?.chars?.[cx.id]?.f1 === '平靜' && s0?.chars?.[cy.id]?.f1 === '100' && s0.user?.u1 === '10', '開場白：每位角色各自用自己欄位的初始值', JSON.stringify(s0));
    // 角色發言：提示詞只有自己的欄位
    await j('PUT', '/api/settings', { openai: { model: 'wstatus-char' } });
    await gen({ char_id: wkey, chat_id: ch.id, mode: 'normal', user_message: '各乙你好', speaker: cy.id });
    const tail = lastReq().messages.slice(-3).map(m => m.content).join('\n');
    ok(/\[目前狀態\]\n\[角色\]\nHP：100\n\[玩家\]\n金錢：10/.test(tail) && !/心情：/.test(tail), '提示詞（角色發言）：只有這位角色自己的欄位', tail.slice(-500));
    // 旁白：欄位不同的角色分開說明，目前狀態各自列自己的欄位
    const members = [{ id: cx.id, name: '各甲', exprs: [] }, { id: cy.id, name: '各乙', exprs: [] }];
    const note = st.worldStatusNote(def, st.worldCurrentStatus(c.messages), members);
    ok(note.includes('各甲 的欄位（各自一份）：\n- 心情（文字）：該角色的情緒') && note.includes('各乙 的欄位（各自一份）：\n- HP（數值，最大 100）：生命值')
      && /\[目前狀態\]\n\[各甲\]\n心情：平靜\n壞 名稱：（未定）\n\[各乙\]\nHP：100/.test(note), '旁白的狀態欄說明：欄位不同的角色分開說明', note);
    const same = st.worldStatusNote(oldDef, null, [{ id: cx.id, name: '各甲', exprs: [] }]);
    ok(same.includes('- [角色名] 心情（文字，每個角色各自一份）'), '旁白的狀態欄說明：大家欄位相同時只說明一次（和以前一樣）', same);
    // 解析：每位角色的分區對回自己的欄位
    const p = st.parseWorldStatusBody('[各甲]\n心情：好\nHP：5\n[各乙]\nHP：40\n心情：壞\n[玩家]\n金錢：3', def, { members });
    ok(p.chars[cx.id]?.f1 === '好' && p.chars[cy.id]?.f1 === '40' && p.user.u1 === '3' && Object.keys(p.chars[cx.id]).length === 1,
      '解析（旁白）：每位角色只收自己的欄位，別人的欄位名稱略過', JSON.stringify(p));
    // 手動編輯：依那位角色自己的欄位檢查（各乙的 HP 要是數字）
    c = (await j('GET', curl)).data;
    let r = await j('PUT', `${curl}/status`, { member: cy.id, char: { f1: '很多' }, base_ver: c.msg_ver });
    ok(r.status === 400 && /HP/.test(r.data.error), '手動編輯：用那位角色自己的欄位檢查（數值欄位要是數字）', JSON.stringify(r.data));
    r = await j('PUT', `${curl}/status`, { member: cx.id, char: { f1: '開心' }, base_ver: c.msg_ver });
    ok(r.status === 200 && st.worldCurrentStatus(r.data.messages).chars[cx.id]?.f1 === '開心', '手動編輯：各甲的文字欄位照常存下', r.status);
    // 匯出的世界卡帶著同步開關與每位角色的欄位
    const ex = await (await fetch(B + `/api/bigworlds/${wid}/export`)).json();
    ok(ex.status_sync === false && ex.members.find(m => m.id === cy.id)?.status_fields?.[0]?.name === 'HP', '匯出世界卡：包含同步開關與每位角色的欄位', JSON.stringify(ex.members));
    // 前端：世界編輯器有同步開關、頭像列與帶入角色卡欄位的流程
    const wjs = fs.readFileSync(path.join(PROJ, 'public/js/world.js'), 'utf8');
    ok(wjs.includes("'所有角色同步'") && wjs.includes('adoptMemberStatus(m)') && wjs.includes('status_sync: statusSync'), '世界編輯器：同步開關、加入角色時帶入角色卡的狀態欄位');
    await j('PUT', '/api/settings', { openai: { model: prevModel } });
    await j('DELETE', `/api/bigworlds/${wid}`); await j('DELETE', `/api/bigworlds/${oldId}`);
    await j('DELETE', `/api/characters/${cx.id}`); await j('DELETE', `/api/characters/${cy.id}`);
  }

  // ===== 匯出角色卡：直接存到下載資料夾（測試時是暫存資料夾） =====
  {
    const { safeFileName, downloadsDir } = require(path.join(PROJ, 'lib/util.js'));
    ok(safeFileName('a/b:c*?"<>|.') === 'a_b_c______' && safeFileName('  ..  ') === '未命名', '匯出檔名：拿掉 Windows 不能用的字元與前後的句點', safeFileName('a/b:c*?"<>|.'));
    ok(downloadsDir() === path.resolve(process.env.TAVERN_DOWNLOAD_DIR), '匯出：測試時寫到暫存的下載資料夾');
    const ec = (await j('POST', '/api/characters', { data: { name: '匯出:測試', first_mes: '嗨' } })).data;
    let r1 = await j('POST', '/api/export-save', { kind: 'char', id: ec.id, format: 'json' });
    const r2 = await j('POST', '/api/export-save', { kind: 'char', id: ec.id, format: 'json' });
    const inDir = p => typeof p === 'string' && path.dirname(p) === path.resolve(process.env.TAVERN_DOWNLOAD_DIR);
    ok(r1.status === 200 && inDir(r1.data.path) && path.basename(r1.data.path).startsWith('匯出_測試-') && r1.data.path.endsWith('.json')
      && JSON.parse(fs.readFileSync(r1.data.path, 'utf8')).data.name === '匯出:測試', '匯出 JSON：存到下載資料夾並回傳完整路徑', JSON.stringify(r1.data));
    ok(r2.status === 200 && r2.data.path !== r1.data.path && /\(\d+\)\.json$/.test(r2.data.path) && fs.existsSync(r1.data.path), '匯出：同名時加 (1)，不會蓋掉前一個檔案', JSON.stringify(r2.data));
    r1 = await j('POST', '/api/export-save', { kind: 'char', id: ec.id, format: 'png' });
    const { extractCard } = require(path.join(PROJ, 'lib/png.js'));
    ok(r1.status === 200 && r1.data.path.endsWith('.png') && extractCard(fs.readFileSync(r1.data.path))?.data?.name === '匯出:測試', '匯出 PNG：存到下載資料夾，圖片裡帶著角色資料', JSON.stringify(r1.data));
    const dl = await fetch(B + `/api/characters/${ec.id}/export?format=json`);
    ok(dl.status === 200 && /filename\*=UTF-8''/.test(dl.headers.get('content-disposition') || '') && (await dl.json()).data.name === '匯出:測試', '瀏覽器下載的匯出照舊可以用');
    const cdHead = (await fetch(B + `/api/characters/${ec.id}/export?format=png`)).headers.get('content-disposition') || '';
    ok(/filename\*=UTF-8''[^;]+\.png$/.test(cdHead) && decodeURIComponent(cdHead.split("''")[1]).startsWith('匯出:測試'), '匯出：下載的檔名放在 filename*（另存新檔視窗的預設檔名）', cdHead);
    await j('DELETE', `/api/characters/${ec.id}`);
    // 其他匯出：世界書、備份、全部資料（下載和直接存檔是同一份內容與檔名）
    const wb = (await j('POST', '/api/worlds', { name: '匯出世界書', entries: [{ keys: ['k'], content: 'c' }] })).data;
    let r = await j('POST', '/api/export-save', { kind: 'world', id: wb.id });
    ok(r.status === 200 && inDir(r.data.path) && path.basename(r.data.path).startsWith('匯出世界書') && JSON.parse(fs.readFileSync(r.data.path, 'utf8')).name === '匯出世界書',
      '匯出世界書：直接存到下載資料夾', JSON.stringify(r.data));
    const wdl = await fetch(B + `/api/worlds/${wb.id}/export`);
    ok(wdl.status === 200 && (await wdl.json()).name === '匯出世界書', '世界書的瀏覽器下載照舊可以用');
    await j('DELETE', `/api/worlds/${wb.id}`);
    const bk = (await j('POST', '/api/backups')).data;
    r = await j('POST', '/api/export-save', { kind: 'backup', id: bk.name });
    ok(r.status === 200 && inDir(r.data.path) && r.data.path.endsWith('.tavern') && fs.statSync(r.data.path).size > 0, '下載備份：直接存到下載資料夾', JSON.stringify(r.data));
    r = await j('POST', '/api/export-save', { kind: 'all' });
    ok(r.status === 200 && inDir(r.data.path) && path.basename(r.data.path).startsWith('AI酒館-全部資料-') && r.data.path.endsWith('.tavern'), '匯出全部資料：直接存到下載資料夾', JSON.stringify(r.data));
    await j('DELETE', `/api/backups/${bk.name}`);
    // 不認得的種類、奇怪的 ID：拒絕，不會寫到別的地方
    const bad = await Promise.all([{ kind: 'nope' }, { kind: 'toString' }, { kind: 'world', id: '../../x' }, { kind: 'backup', id: '../secret.tavern' }].map(b => j('POST', '/api/export-save', b)));
    ok(bad.every(x => x.status === 400), '直接存檔：不認得的種類、不合法的 ID 回 400', JSON.stringify(bad.map(x => x.status)));
    // 另存新檔：畫面先開始下載、從 Content-Disposition 拿檔名，再跳出視窗；叫不出視窗才改用伺服器直接存檔
    const coreJs = fs.readFileSync(path.join(PROJ, 'public/js/core.js'), 'utf8');
    const exportFn = coreJs.slice(coreJs.indexOf('async function exportFile('));
    ok(/showSaveFilePicker\(opts\)/.test(coreJs) && /filename\\\*=UTF-8''/.test(coreJs)
      && exportFn.indexOf('saveWithPicker(url)') > 0 && exportFn.indexOf('saveWithPicker(url)') < exportFn.indexOf("'/api/export-save'"),
      '匯出：這台電腦上先用另存新檔視窗，叫不出來才直接存到下載資料夾');
  }

  // ===== 前端：狀態欄面板外框、用到的圖示都存在 =====
  {
    const page = (await j('GET', '/')).data;
    const panel = String(page).match(/<aside id="statusPanel"[\s\S]*?<\/aside>/)?.[0] || '';
    ok(/id="btnStatusPanel"/.test(page) && /id="btnSpExpand"/.test(page) && /id="btnSpCollapse"/.test(page) && /id="spMask"/.test(page), '對話頁有狀態欄的開關按鈕、右側的展開／收合按鈕與手機版遮罩');
    ok(/html\[data-motion="off"\][^{]*#statusPanel[^{]*\{[^}]*transition:\s*none/.test(fs.readFileSync(path.join(PROJ, 'public/style.css'), 'utf8')), '狀態欄的滑動動畫跟著「動畫」設定關閉');
    const iImg = panel.indexOf('id="spImg"'), iChar = panel.indexOf('id="spChar"'), iUser = panel.indexOf('id="spUser"');
    ok(iImg > 0 && iImg < iChar && iChar < iUser, '狀態欄由上到下：圖片 → 角色狀態 → 使用者狀態', JSON.stringify({ iImg, iChar, iUser }));
    // 面板在頁首下方（#chatBody 裡），不佔頁首的寬度
    const pg = String(page), iHeadEnd = pg.indexOf('</header>', pg.indexOf('id="chatHead"'));
    ok(iHeadEnd > 0 && pg.indexOf('id="chatBody"') > iHeadEnd && pg.indexOf('id="statusPanel"') > pg.indexOf('id="chatBody"'), '狀態欄面板在頁首下方，不影響頁首');
    const css = fs.readFileSync(path.join(PROJ, 'public/style.css'), 'utf8');
    ok(/\.sp-char\s*\{[^}]*flex:\s*1 1 0/.test(css) && /\.sp-user\s*\{[^}]*flex:\s*1 1 0/.test(css) && /\.sp-blank\s*\{[^}]*visibility:\s*hidden/.test(css),
      '角色、玩家狀態平分空間，沒有欄位的一區留著空位（玩家狀態從固定位置開始）');
    // 圖示名稱打錯時畫面上只會是空白：掃過 HTML 與前端程式，確認每個名稱都在 icons.js 裡
    const ICONS = new Function(fs.readFileSync(path.join(PROJ, 'public/icons.js'), 'utf8') + '; return ICONS;')();
    const used = new Set();
    for (const m of String(page).matchAll(/data-icon="([\w-]+)"/g)) used.add(m[1]);
    for (const f of fs.readdirSync(path.join(PROJ, 'public/js'))) {
      const src = fs.readFileSync(path.join(PROJ, 'public/js', f), 'utf8');
      for (const m of src.matchAll(/\b(?:icon|ic)\(\s*'([\w-]+)'/g)) used.add(m[1]);
    }
    const missing = [...used].filter(n => !ICONS[n]);
    ok(used.has('panel-right') && !missing.length, '前端用到的圖示都在 icons.js 裡', missing.join(', '));
  }

  // ===== 程式碼審查後的修正 =====
  {
    // 狀態標籤：<status-bar> 這種卡片自訂的 HTML、正文裡的「<expression 很怪」不能被當成標籤吃掉
    const { extractTags } = require(path.join(PROJ, 'lib/status.js'));
    let t = extractTags('<status-bar>心情：好</status-bar>\n後面還有很多正文');
    ok(t.text === '<status-bar>心情：好</status-bar>\n後面還有很多正文' && t.status === null, '狀態標籤：<status-bar> 不算 <status>，原樣保留', JSON.stringify(t));
    t = extractTags('角色說：「我的 <expression 很怪」然後繼續說下去。');
    ok(t.text === '角色說：「我的 <expression 很怪」然後繼續說下去。', '狀態標籤：正文裡沒寫完的「<expression 很怪」不會截掉後面的內容', JSON.stringify(t));
    t = extractTags('正文。\n<status>\n[角色]\n心情：好');
    ok(t.text === '正文。', '狀態標籤：回覆被截斷、<status> 沒有結尾時照樣拿掉', JSON.stringify(t));
    t = extractTags('正文。\n<expres');
    ok(t.text === '正文。\n<expres', '狀態標籤：只有半截名稱（<expres）的不算標籤', JSON.stringify(t));
    t = extractTags('正文。\n<expression');
    ok(t.text === '正文。', '狀態標籤：結尾是完整名稱、標籤還沒寫完（<expression）時拿掉', JSON.stringify(t));
    t = extractTags('正文。<status class="x">[角色]\n心情：好</status>');
    ok(t.text === '正文。' && t.status.includes('心情：好'), '狀態標籤：<status> 帶屬性時照樣認得', JSON.stringify(t));
    // 前端串流時的隱藏和伺服器用同一套規則
    const core = fs.readFileSync(path.join(PROJ, 'public/js/core.js'), 'utf8'), stSrc = fs.readFileSync(path.join(PROJ, 'lib/status.js'), 'utf8');
    ok(core.includes(String.raw`<(status|expression)(?:(?=[\s>/])[^<>]*>[\s\S]*|[\w\s="'-]*)$`) && stSrc.includes(String.raw`<(status|expression)(?:(?=[\s>/])[^<>]*>[\s\S]*|[\w\s="'-]*)$`)
      && /usesStatus\(state\.char\) \? hideStatusTags/.test(fs.readFileSync(path.join(PROJ, 'public/js/chat.js'), 'utf8')),
    '前端：串流時隱藏標籤的規則和伺服器相同，卡片沒有狀態欄時不隱藏');

    // 卡片與 AI 回覆 HTML 的樣式：超大的數值、負數、calc() 這類函式、以視窗為單位的寫法拿掉（core.js 標記起來的那一段＋cleanStyle）
    {
      const cssOk = core.slice(core.indexOf('const CSS_OK'), core.indexOf('\n', core.indexOf('const CSS_OK')));
      const cleanSrc = core.slice(core.indexOf('// ---- 樣式數值檢查開始'), core.indexOf('/** 外部圖片的佔位'));
      const { cleanStyle } = require('vm').runInNewContext(cssOk + '\n' + cleanSrc + ';({ cleanStyle })');
      const gone = s => cleanStyle(s) === '', kept = s => cleanStyle(s) === s;
      // 使用者提供的 6 段範例：寬度、grid、不換行交給畫面的 CSS（泡泡裡左右捲動），數值過大的直接拿掉
      ok(kept('width: 5000px; background-color: #335') && kept('display: grid; width: 3000px') && kept('white-space: nowrap'),
        '樣式：寬度、grid、不換行照樣保留（由訊息區的 CSS 關在泡泡裡）', [cleanStyle('width: 5000px; background-color: #335'), cleanStyle('display: grid; width: 3000px')].join(' / '));
      ok(gone('font-size: 600px') && gone('margin-bottom: 8000px') && cleanStyle('border: 200px solid red; padding: 300px') === '',
        '樣式：超大字、超大留白、粗邊框加內距都拿掉', [cleanStyle('font-size: 600px'), cleanStyle('margin-bottom: 8000px'), cleanStyle('border: 200px solid red; padding: 300px')].join(' / '));
      ok(gone('font: 600px serif') && gone('font: 16px/50 serif') && kept('font: italic 600 16px/1.5 serif') && kept("font: 14px 'Noto Sans TC', serif"),
        '樣式：font 簡寫的字級與行高一起檢查（粗細 600、字型名稱裡的字不算）');
      ok(['font-size: calc(10 * 60px)', 'font-size: clamp(500px, 50vw, 900px)', 'width: var(--x)', 'padding: min(10px, 500px)', 'margin: max(1px, 9000px)'].every(gone),
        '樣式：calc()、clamp()、min()、max()、var() 整條拿掉（能算出任何數值）');
      ok(['width: 100vw', 'font-size: 5vh', 'margin-top: 10dvh', 'padding: 3vmin'].every(gone), '樣式：以視窗為單位的寫法拿掉');
      ok(['margin-top: -500px', 'text-indent: -9999px', 'letter-spacing: -3px', 'margin: 0 -1em'].every(gone) && kept('text-shadow: -1px -1px 0 #000, 1px 1px 0 #000'),
        '樣式：負數拿掉（文字陰影的位移可以是負的）');
      ok(gone('font-size: 3em') && kept('font-size: 1.5em') && kept('font-size: 3rem') && gone('font-size: 4rem') && kept('font-size: 150%') && gone('font-size: 200%') && kept('font-size: 36pt') && gone('font-size: 40pt'),
        '樣式：字級上限（px 48、em 1.5、rem 3、% 150：em 和 % 會一層一層相乘）');
      ok(kept('margin: 1em 0') && kept('padding: 4px 8px') && kept('border: 1px solid #c9a') && kept('border-radius: 50%') && kept('line-height: 1.8') && kept('letter-spacing: 2px')
        && kept('color: rgb(255, 0, 0)') && kept('background-color: hsl(200 50% 30%)') && kept('text-shadow: 0 0 8px rgba(255, 200, 100, .8)'),
        '樣式：一般排版的數值照樣保留（顏色函式裡的數字不算）');
      ok(gone('line-height: 50') && gone('line-height: 500px') && gone('border-width: 1e5px') && gone('padding: 60%'), '樣式：行高、看不懂的單位、過大的百分比也拿掉');
      const css = fs.readFileSync(path.join(PROJ, 'public/style.css'), 'utf8');
      ok(/\.msg \.mtext \{ overflow-x: auto; overflow-y: hidden;/.test(css) && /\.mtext \*, \.greet-preview \* \{ max-width: 100%; \}/.test(css)
        && /\.msg \.mtext \{ white-space: pre-wrap; overflow-wrap: break-word; \}/.test(css) && !/\.(mtext|detail-intro|greet-preview)[^{]*\{[^}]*word-break: break-word/.test(css),
        '訊息區：內容關在泡泡裡（太寬的左右捲動、不出現垂直捲軸），斷行不會把表格擠成一字一行');
    }
    // 對話的 Markdown：core.js 裡標記起來的那一段是純字串函式，單獨載入測試
    {
      const mdSrc = core.slice(core.indexOf('// ---- Markdown 開始'), core.indexOf('// ---- Markdown 結束'));
      const md = require('vm').runInNewContext(mdSrc + ';({ mdBlocks, mdInline })');
      const inl = s => md.mdInline(s);
      ok(inl('**粗體**') === '<strong>粗體</strong>', 'Markdown：**粗體** 不留星號', inl('**粗體**'));
      ok(inl('*動作*') === '<em>動作</em>', 'Markdown：*斜體* 不留星號', inl('*動作*'));
      ok(inl('***兩者***') === '<strong><em>兩者</em></strong>', 'Markdown：***粗斜體***', inl('***兩者***'));
      ok(inl('**有 *斜體* 在裡面**') === '<strong>有 <em>斜體</em> 在裡面</strong>', 'Markdown：粗體裡面可以有斜體', inl('**有 *斜體* 在裡面**'));
      ok(inl('*她說「你好」*') === '<em>她說<q>「你好」</q></em>', 'Markdown：斜體裡的台詞照樣上色', inl('*她說「你好」*'));
      ok(inl('2 * 3 * 4') === '2 * 3 * 4' && inl('\\*不是斜體\\*') === '*不是斜體*', 'Markdown：星號旁邊有空白、或用 \\* 時照原樣顯示', inl('2 * 3 * 4') + ' / ' + inl('\\*不是斜體\\*'));
      ok(inl('[說明](https://example.com/a?b=1&amp;c=2)') === '<a href="https://example.com/a?b=1&amp;c=2" target="_blank" rel="noopener noreferrer">說明</a>'
        && inl('[x](javascript:alert(1))') === '[x](javascript:alert(1))', 'Markdown：連結只接受 http(s)', inl('[說明](https://example.com/a?b=1&amp;c=2)'));
      const bl = s => md.mdBlocks(s);
      ok(bl('# 標題\n## 第二層 ##\n#不是標題') === '<h1>標題</h1>\n<h2>第二層</h2>\n#不是標題', 'Markdown：標題（# 後面要有空白）', bl('# 標題\n## 第二層 ##\n#不是標題'));
      ok(bl('前\n---\n* * *\n後') === '前\n<hr>\n<hr>\n後', 'Markdown：分隔線', bl('前\n---\n* * *\n後'));
      ok(bl('> 第一行\n> **第二行**\n>_<') === '<blockquote>第一行\n**第二行**</blockquote>\n>_<', 'Markdown：引言（>_< 這類表情不算）', bl('> 第一行\n> **第二行**\n>_<'));
      ok(bl('- 甲\n- 乙\n  - 乙一\n- 丙') === '<ul><li>甲</li><li>乙<ul><li>乙一</li></ul></li><li>丙</li></ul>', 'Markdown：清單與巢狀清單', bl('- 甲\n- 乙\n  - 乙一\n- 丙'));
      ok(bl('3. 三\n4. 四\n*動作*') === '<ol start="3"><li>三</li><li>四</li></ol>\n*動作*', 'Markdown：編號清單從第幾號開始；*動作* 不是清單', bl('3. 三\n4. 四\n*動作*'));
      ok(bl('| 名稱 | 數值 |\n|:--|--:|\n| 血量 | 80 |\n| 魔力 |') === '<table><thead><tr><th style="text-align: left">名稱</th><th style="text-align: right">數值</th></tr></thead><tbody>'
        + '<tr><td style="text-align: left">血量</td><td style="text-align: right">80</td></tr><tr><td style="text-align: left">魔力</td><td style="text-align: right"></td></tr></tbody></table>', 'Markdown：表格（對齊、缺欄補空）', bl('| 名稱 | 數值 |\n|:--|--:|\n| 血量 | 80 |\n| 魔力 |'));
      ok(bl('一般的一行 | 有直線\n下一行') === '一般的一行 | 有直線\n下一行', 'Markdown：有直線但沒有分隔列的不是表格');
      ok(['(*^▽^*)', '（*≧ω≦*）', '*^_^*', '(*´∀`*)', '(*´ω`*)', '(*ﾟ∀ﾟ*)', '*・ー・*'].every(k => inl(k) === k) && inl('(*^▽^*) *揮手*') === '(*^▽^*) <em>揮手</em>',
        'Markdown：顏文字（中間沒有中文、假名、英文或數字）的星號照原樣顯示，旁邊的動作照樣是斜體', ['(*´ω`*)', '(*ﾟ∀ﾟ*)', '(*^▽^*) *揮手*'].map(inl).join(' / '));
      ok(inl('（*小聲*）') === '（<em>小聲</em>）' && inl('(*waves*)') === '(<em>waves</em>)' && inl('*3*') === '<em>3</em>' && inl('*あ*') === '<em>あ</em>' && inl('(\\*´艸`\\*)') === '(*´艸`*)',
        'Markdown：括號裡的動作照樣是斜體，要顯示星號用 \\*', ['（*小聲*）', '(*waves*)', '(\\*´艸`\\*)'].map(inl).join(' / '));
      const html = '<div\n  class="x"\n>\n# 標題\n</div>\n<pre>\n- 不是清單\n> 不是引言\n</pre>\n<!--\n---\n-->\n- 清單';
      ok(bl(html) === '<div\n  class="x"\n>\n<h1>標題</h1>\n</div>\n<pre>\n- 不是清單\n> 不是引言\n</pre>\n<!--\n---\n-->\n<ul><li>清單</li></ul>',
        'Markdown：寫成好幾行的 HTML 標籤、<pre>、註解裡面不套用（標籤之間照樣可以用）', bl(html));
      ok(/s = mdBlocks\(s\)/.test(core) && /mdInline\(before\)/.test(core), 'Markdown：formatText 先處理區塊、文字節點再處理行內語法');
    }

    // 導演：名字超過 20 字的角色不能被略過
    const { parsePlan, NARRATOR } = require(path.join(PROJ, 'lib/turns.js'));
    const longMembers = [{ id: 'sera', card: { name: 'Seraphina the Forest Guardian' } }, { id: 'b', card: { name: '艾迪娜' } }];
    let pp = parsePlan('在場：Seraphina the Forest Guardian、艾迪娜\n重點：x\n1. Seraphina the Forest Guardian：守護森林\n2. 艾迪娜：吐槽', longMembers, 2);
    ok(pp.steps.map(s => s.speaker).join() === 'sera,b', '導演：名字超過 20 字的角色照樣安排發言', JSON.stringify(pp.steps));
    pp = parsePlan('在場：Seraphina the Forest Guardian\n重點：x\n1. **Seraphina the Forest Guardian**：說話', [longMembers[0]], 2);
    ok(pp.steps.length === 1 && pp.steps[0].speaker === 'sera' && pp.steps[0].speaker !== NARRATOR, '導演：只有長名字角色的世界不會變成只剩旁白', JSON.stringify(pp.steps));

    // API 的輸入檢查
    const c = (await j('POST', '/api/characters', { data: { name: '審查測試', first_mes: '你好' } })).data;
    const ch = (await j('POST', `/api/characters/${c.id}/chats`, {})).data;
    const ver = (await j('GET', `/api/characters/${c.id}/chats/${ch.id}`)).data.msg_ver;
    r = await j('PUT', `/api/characters/${c.id}/chats/${ch.id}`, { messages: [null, 'x', 5], base_ver: ver });
    ok(r.status === 400, '存對話：訊息格式不對時回 400，不存進去', r.status);
    r = await j('PUT', `/api/characters/${c.id}/chats/${ch.id}`, { messages: 'abc' });
    ok(r.status === 400, '存對話：messages 不是陣列時回 400', r.status);
    r = await j('POST', '/api/generate', { char_id: c.id, chat_id: ch.id, mode: 'normal', user_message: 123 });
    ok(r.status === 400 && /user_message/.test(r.data.error), '生成：user_message 不是文字時回 400（不是 500）', JSON.stringify(r));
    r = await j('POST', '/api/generate', { char_id: c.id, chat_id: ch.id, mode: 'xyz' });
    ok(r.status === 400, '生成：不認得的 mode 回 400', r.status);
    // 檔案裡已經有壞掉的訊息（手動改過、匯入的備份）：讀取時略過，照樣可以預覽提示詞
    {
      const store = require(path.join(PROJ, 'lib/storage.js'));
      const raw = store.getChat(c.id, ch.id);
      store.saveChat(c.id, { ...raw, messages: [...raw.messages, null, 'x', { role: 'user', content: 5 }] });
      const got = (await j('GET', `/api/characters/${c.id}/chats/${ch.id}`)).data;
      ok(got.messages.every(m => m && typeof m.content === 'string') && got.messages.some(m => m.content === '5'), '讀對話：格式不對的訊息略過，內容不是文字的轉成文字', JSON.stringify(got.messages));
      r = await j('POST', '/api/prompt-preview', { char_id: c.id, chat_id: ch.id });
      ok(r.status === 200, '讀對話：有壞掉的訊息時照樣可以預覽提示詞', JSON.stringify(r.data).slice(0, 200));
    }
    await j('DELETE', `/api/characters/${c.id}`);
    // 大世界：PUT 沒帶 data 時不能把世界重設成空白
    const w = (await j('POST', '/api/bigworlds', { data: { name: '審查測試世界', setting: '設定內容' } })).data;
    r = await j('PUT', `/api/bigworlds/${w.id}`, { remove_cover: true });
    const w2 = (await j('GET', `/api/bigworlds/${w.id}`)).data;
    ok(r.status === 400 && w2.name === '審查測試世界' && w2.setting === '設定內容', '大世界：PUT 沒帶 data 時回 400，世界不會被重設', JSON.stringify({ s: r.status, n: w2.name }));
    r = await j('POST', '/api/bigworlds', { data: 'abc' });
    ok(r.status === 400, '大世界：新增時 data 格式不對回 400', r.status);
    await j('DELETE', `/api/bigworlds/${w.id}`);

    // 設定檔：讀取失敗（例如被防毒軟體暫時鎖住）不能放進快取，不然下一次存檔會把設定檔清空
    {
      const os = require('os'), { execFileSync } = require('child_process');
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-settings-'));
      const script = `
        const fs = require('fs'), path = require('path');
        const store = require(${JSON.stringify(path.join(PROJ, 'lib/storage.js'))});
        const SF = path.join(process.env.TAVERN_DATA_DIR, 'settings.json');
        const good = JSON.stringify({ user_name: 'Keep', profiles: [{ id: 'p1', name: '留著' }] });
        const t = new Date(Date.now() - 60000);
        fs.writeFileSync(SF, 'x'.repeat(good.length)); fs.utimesSync(SF, t, t);
        const first = store.getSettings().user_name;
        fs.writeFileSync(SF, good); fs.utimesSync(SF, t, t); // 同樣的大小與修改時間
        const second = store.getSettings();
        let blocked = false;
        fs.writeFileSync(SF, '{壞掉'); try { store.saveSettings({ temperature: 0.5 }); } catch (e) { blocked = e.status === 409; }
        console.log(JSON.stringify({ first, second: second.user_name, profiles: (second.profiles || []).length, blocked }));`;
      let out = {};
      try {
        out = JSON.parse(execFileSync(process.execPath, ['-e', script], { cwd: PROJ, encoding: 'utf8',
          env: { ...process.env, TAVERN_DATA_DIR: path.join(dir, 'data'), TAVERN_CONFIG: path.join(dir, 'config.json'), TAVERN_WINDOW_FILE: path.join(dir, 'window.json') } }).trim().split('\n').pop());
      } catch (e) { out = { error: String(e.stdout || e.message).slice(-300) }; }
      ok(out.second === 'Keep' && out.profiles === 1 && out.blocked, '設定檔：讀取失敗不放進快取（檔案恢復後讀得到）；損毀時拒絕存檔', JSON.stringify(out));
      rmTree(dir);
    }

    // 區網模式的存取碼（lib/lan-auth.js）：用一個小伺服器模擬「不是這台電腦」發出的請求
    {
      const os = require('os'), http = require('http');
      const { createLanAuth, COOKIE } = require(path.join(PROJ, 'lib/lan-auth.js'));
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-lan-'));
      const codeFile = path.join(dir, 'lan-code.txt');
      const auto = createLanAuth({ file: codeFile });
      const code = auto.code();
      ok(/^\d{6}$/.test(code) && fs.readFileSync(codeFile, 'utf8').trim() === code && createLanAuth({ file: codeFile }).code() === code,
        '區網：沒有指定存取碼時產生 6 位數字並存起來，下次沿用', code);
      ok(createLanAuth({ file: codeFile, fixed: ' 2468 ' }).code() === '2468', '區網：環境變數指定的存取碼優先');
      let loop = false;
      const lan = createLanAuth({ file: codeFile, fixed: '135790' });
      const srv = http.createServer(async (req, res) => {
        const pathname = new URL(req.url, 'http://x').pathname;
        if (await lan.handle(req, res, pathname, loop)) return;
        res.end('ok');
      });
      await new Promise(rs => srv.listen(0, '127.0.0.1', rs));
      const base = `http://127.0.0.1:${srv.address().port}`;
      const go = (p, opt = {}) => fetch(base + p, { redirect: 'manual', ...opt });
      const login = codeIn => go('/lan-login', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'code=' + encodeURIComponent(codeIn) });
      let rr = await go('/');
      const html = await rr.text();
      ok(rr.status === 401 && html.includes('存取碼') && /form-action 'self'/.test(rr.headers.get('content-security-policy') || ''), '區網：沒有存取碼時顯示輸入存取碼的頁面', rr.status);
      rr = await go('/api/settings');
      ok(rr.status === 401 && (await rr.json()).error.includes('存取碼'), '區網：沒有存取碼時 API 回 401', rr.status);
      rr = await login('000000');
      ok(rr.status === 401 && !rr.headers.get('set-cookie'), '區網：存取碼不對時不發 cookie', rr.status);
      rr = await login('135790');
      const cookie = (rr.headers.get('set-cookie') || '').split(';')[0];
      ok(rr.status === 303 && cookie.startsWith(COOKIE + '=') && /HttpOnly/.test(rr.headers.get('set-cookie')) && /SameSite=Strict/.test(rr.headers.get('set-cookie')), '區網：存取碼正確時發 cookie 並回到首頁', rr.status);
      rr = await go('/api/settings', { headers: { Cookie: cookie } });
      ok(rr.status === 200 && (await rr.text()) === 'ok', '區網：有 cookie 之後可以正常使用', rr.status);
      rr = await go('/api/settings', { headers: { Cookie: COOKIE + '=' + 'a'.repeat(64) } });
      ok(rr.status === 401, '區網：偽造的 cookie 不算數', rr.status);
      ok(await createLanAuth({ file: codeFile, fixed: '999999' }).handle({ headers: { cookie }, method: 'GET', socket: {} }, { writeHead() {}, end() {} }, '/api/x', false) === true,
        '區網：存取碼換了，舊的 cookie 失效');
      loop = true;
      rr = await go('/api/settings');
      ok(rr.status === 200, '區網：這台電腦自己不用存取碼', rr.status);
      loop = false;
      for (let i = 0; i < 5; i++) await login('111111');
      rr = await login('135790');
      ok(rr.status === 429, '區網：連續錯 5 次後暫時鎖住（正確的存取碼也要等）', rr.status);
      {
        // 很多位址輪流亂試：記住的位址數有上限，鎖定中的位址留著
        const flood = createLanAuth({ file: codeFile, fixed: '135790' });
        const fakeReq = ip => ({ method: 'POST', headers: {}, socket: { remoteAddress: ip }, async *[Symbol.asyncIterator]() { yield Buffer.from('code=000000'); } });
        const fakeRes = { writeHead() {}, end() {} };
        for (let k = 0; k < 5; k++) await flood.handle(fakeReq('10.9.9.9'), fakeRes, '/lan-login', false);
        const warn0 = console.warn; console.warn = () => {}; // 每次錯誤都會印一行，這裡不用看
        try { for (let k = 0; k < 1500; k++) await flood.handle(fakeReq(`10.0.${k >> 8}.${k & 255}`), fakeRes, '/lan-login', false); } finally { console.warn = warn0; }
        let st = 0;
        await flood.handle(fakeReq('10.9.9.9'), { writeHead(s) { st = s; }, end() {} }, '/lan-login', false);
        ok(flood.failCount() <= 1000 && st === 429, '區網：記住錯誤次數的位址最多 1000 個，鎖定中的不會被清掉', `${flood.failCount()} / ${st}`);
      }
      await new Promise(rs => srv.close(rs));
      rmTree(dir);
    }
    ok(fs.readFileSync(path.join(PROJ, 'server.js'), 'utf8').includes("if (lanAuth && await lanAuth.handle(req, res, pathname, isLoopback(req))) return;"), '伺服器：開放區網時每個請求都先檢查存取碼');

    // ===== 2026-11 檢查報告的修正 =====
    // #1 區網模式也要檢查 Host：DNS rebinding 時 Host 是攻擊者的網域，請求卻是這台電腦的瀏覽器送出的（不用存取碼）
    {
      const { hostAllowed } = require(path.join(PROJ, 'lib/lan-auth.js'));
      ok(hostAllowed('127.0.0.1:8000') && hostAllowed('localhost:8000') && hostAllowed('[::1]:8000') && !hostAllowed('192.168.1.5:8000') && !hostAllowed('evil.example:8000') && !hostAllowed(''),
        'Host 檢查：只允許本機時只接受 127.0.0.1、localhost、[::1]');
      const lan = { lan: true, machine: 'MyPC' };
      ok(hostAllowed('192.168.1.5:8000', lan) && hostAllowed('[fe80::1]:8000', lan) && hostAllowed('mypc:8000', lan) && hostAllowed('MyPC.local:8000', lan) && hostAllowed('localhost:8000', lan),
        'Host 檢查（區網）：IP 位址、這台電腦的名稱與 .local 可以連');
      ok(!hostAllowed('evil.example:8000', lan) && !hostAllowed('192.168.1.5.evil.example', lan) && !hostAllowed('999.1.1.1:8000', lan) && !hostAllowed('mypc.evil.example', lan),
        'Host 檢查（區網）：其他網域一律拒絕');
      ok(/if \(!hostAllowed\(req\.headers\.host, \{ lan: LAN_MODE \}\)\) return false;/.test(fs.readFileSync(path.join(PROJ, 'server.js'), 'utf8')), '伺服器：只允許本機與開放區網都檢查 Host');
      // 實際開一個區網模式的伺服器（只綁 127.0.0.2，不會真的對外）：攻擊者網域的 Host 從這台電腦送出也讀不到金鑰
      if (process.platform !== 'darwin') {
        const os = require('os'), net = require('net'), { spawn } = require('child_process');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-lan-'));
        fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ openai: { api_key: 'sk-LAN-TEST' } }));
        const port = await new Promise(rs => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => rs(p)); }); });
        const child = spawn(process.execPath, ['server.js'], { cwd: PROJ, stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, PORT: String(port), HOST: '127.0.0.2', TAVERN_DATA_DIR: path.join(dir, 'data'), TAVERN_CONFIG: path.join(dir, 'config.json'), TAVERN_WINDOW_FILE: path.join(dir, 'window.json'), OPENAI_API_KEY: '' } });
        let out = '';
        const up = await new Promise(rs => {
          const t = setTimeout(() => rs(false), 15000);
          const on = d => { out += d; if (/已啟動/.test(out)) { clearTimeout(t); rs(true); } };
          child.stdout.on('data', on); child.stderr.on('data', on);
        });
        const req2 = host => new Promise(rs => {
          const q = require('http').request({ hostname: '127.0.0.2', port, path: '/api/keys/openai', headers: { Host: host, Origin: `http://${host}` } }, res => { let t = ''; res.on('data', c => (t += c)); res.on('end', () => rs({ status: res.statusCode, text: t })); });
          q.on('error', e => rs({ status: 0, text: e.message })); q.end();
        });
        if (up) {
          const evil = await req2(`evil.example:${port}`);
          ok(evil.status === 403 && !evil.text.includes('sk-LAN-TEST'), '區網模式：攻擊者網域的 Host 從這台電腦送出也被拒絕，讀不到金鑰', JSON.stringify(evil));
          const good = await req2(`127.0.0.2:${port}`);
          ok(good.status === 200 && good.text.includes('sk-LAN-TEST'), '區網模式：用 IP 位址連線的這台電腦照常可以讀金鑰', good.status);
        } else ok(false, '區網模式的測試伺服器沒有啟動', out.slice(-300));
        child.kill();
        await new Promise(rs => child.once('exit', rs).once('error', rs));
        try { rmTree(dir); } catch { /* Windows 偶爾還鎖著 */ }
      }
    }
    // 對話設定的 present（在場角色）：只收角色 id 的字串
    {
      const pc0 = (await j('POST', '/api/characters', { data: { name: '在場檢查' } })).data;
      const pch = (await j('POST', `/api/characters/${pc0.id}/chats`, {})).data;
      let rr = await j('PUT', `/api/characters/${pc0.id}/chats/${pch.id}`, { present: [1, { a: 2 }, 'x'.repeat(200), 'roa', 'roa', 'edi-2', '../x'] });
      ok(rr.status === 200 && JSON.stringify(rr.data.present) === '["roa","edi-2"]', '對話設定：在場角色只收角色 id 的字串（其他格式、重複的略過）', JSON.stringify(rr.data.present));
      rr = await j('PUT', `/api/characters/${pc0.id}/chats/${pch.id}`, { present: 'abc' });
      ok(rr.status === 200 && rr.data.present === null, '對話設定：在場角色不是清單時當成沒有設定');
      await j('DELETE', `/api/characters/${pc0.id}`);
    }
    // 區網的其他裝置不能做會永久刪掉或整份換掉資料的操作
    {
      const src = fs.readFileSync(path.join(PROJ, 'server.js'), 'utf8');
      const guarded = ["route('DELETE', '/api/trash/:kind/:name'", "route('DELETE', '/api/trash'", "route('DELETE', '/api/backups/:name'", "route('POST', '/api/backups/:name/restore'", "route('POST', '/api/import'", "route('POST', '/api/open-link'"]
        .filter(r => { const at = src.indexOf(r); return at >= 0 && /localOnly\(req,/.test(src.slice(at, src.indexOf('\nroute(', at + 1))); });
      ok(guarded.length === 6, '區網：永久刪除、清空垃圾桶、刪除與還原備份、匯入全部資料、用預設瀏覽器開連結只有這台電腦可以做', guarded.join(' | '));
    }
    // #3 縮短垃圾桶保留天數：先說會刪幾項、問一次
    ok(/縮短並刪除/.test(fs.readFileSync(path.join(PROJ, 'public/js/settings.js'), 'utf8')), '縮短垃圾桶保留天數前先確認會永久刪除哪些項目');
    // #5 區網另一台電腦的 LM Studio／Ollama 也算自己架的（不需要金鑰）
    {
      const { isSelfHosted } = require(path.join(PROJ, 'lib/providers.js'));
      ok(isSelfHosted('http://localhost:1234/v1') && isSelfHosted('http://192.168.1.20:1234/v1') && isSelfHosted('http://10.0.0.5:11434/v1') && isSelfHosted('http://mypc.local:1234/v1')
        && !isSelfHosted('https://api.openai.com/v1') && !isSelfHosted('不是網址'), '自己架的 API 位址：本機與區網都算（整理角色卡規則不再要求金鑰）');
      ok(/isSelfHostedUrl\(s\.openai\?\.base_url\)/.test(fs.readFileSync(path.join(PROJ, 'public/js/main.js'), 'utf8')), '第一次啟動的引導：區網的本機模型也算設定好了');
    }
    // #7 生成到一半伺服器被強制結束：空白的回覆／空白的版本在打開對話時清掉，寫出一半的保留
    {
      const ic = (await j('POST', '/api/characters', { data: { name: '中斷測試' } })).data;
      const icc = (await j('POST', `/api/characters/${ic.id}/chats`, {})).data;
      const f = fs.readdirSync(path.join(TD, 'char')).map(d => path.join(TD, 'char', d, 'chats', icc.id + '.json')).find(p => fs.existsSync(p));
      const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
      raw.messages.push(
        { role: 'user', content: '一', time: 1 },
        { role: 'assistant', content: '', swipes: ['舊的回應', ''], swipe_id: 1, swipe_reasoning: ['舊的思考', ''], swipe_timing: [{ first: 1, total: 5 }, null], time: 2, gen_pending: true },
        { role: 'user', content: '二', time: 3 },
        { role: 'assistant', content: '寫到一半', swipes: ['寫到一半'], swipe_id: 0, time: 4, gen_pending: true },
        { role: 'user', content: '三', time: 5 },
        { role: 'assistant', content: '', swipes: [''], swipe_id: 0, time: 6, gen_pending: true });
      raw.updated = 12345;
      fs.writeFileSync(f, JSON.stringify(raw));
      r = await j('GET', `/api/characters/${ic.id}/chats/${icc.id}`);
      const ms = r.data.messages || [];
      const a1 = ms.find(m => m.time === 2), a2 = ms.find(m => m.time === 4);
      ok(a1?.swipes?.length === 1 && a1.content === '舊的回應' && a1.swipe_id === 0 && a1.reasoning === '舊的思考' && a1.timing?.total === 5 && a1.swipe_reasoning.length === 1,
        '中斷的重新生成：空白版本拿掉，回到上一個版本（思考、耗時跟著）', JSON.stringify(a1));
      ok(a2?.content === '寫到一半' && !('gen_pending' in a2), '中斷時已經寫出一些內容：保留（可以按「繼續」）', JSON.stringify(a2));
      ok(!ms.some(m => m.time === 6) && ms.at(-1)?.content === '三', '中斷時還沒寫出任何字的新回覆：整則拿掉', JSON.stringify(ms.at(-1)));
      const saved = JSON.parse(fs.readFileSync(f, 'utf8'));
      ok(!JSON.stringify(saved).includes('gen_pending') && saved.updated === 12345, '清掉的結果寫回檔案（不改對話清單的順序）');
      // 正常生成完成後不會留下標記
      // 另一個位址：前面的測試把 MOCK/v1 記成「不支援回報用量」（NO_USAGE_OPTION），這裡要檢查用量
      await j('PUT', '/api/settings', { provider: 'openai', openai: { base_url: MOCK + '/u7/v1', model: 'mock-a' } });
      const ev7 =await gen({ char_id: ic.id, chat_id: icc.id, mode: 'normal', user_message: '四' });
      const d7 = ev7.find(e => e.type === 'done');
      ok(d7 && !JSON.stringify(fs.readFileSync(f, 'utf8')).includes('gen_pending') && !d7.chat.messages_tail.some(m => 'gen_pending' in m), '生成完成後對話檔裡沒有「生成到一半」的標記', JSON.stringify(ev7.at(-1)).slice(0, 200));
      // 生成結束只送回最後一則之後的訊息：from 是生成前最後一則的位置
      ok(d7?.chat.messages_from === ms.length - 1 && d7.chat.messages_len === ms.length + 2 && d7.chat.messages_tail.length === 3, '生成結束：送回的訊息從生成前最後一則開始', JSON.stringify({ f: d7?.chat.messages_from, l: d7?.chat.messages_len, n: ms.length }));
      // 停止後再存檔：檔案沒被別人改過時不重讀，用量照樣累加
      r = await j('GET', `/api/characters/${ic.id}/chats/${icc.id}`);
      ok(r.data.usage?.calls >= 1 && r.data.messages.at(-1).role === 'assistant', '生成存檔：用量照常累加', JSON.stringify(r.data.usage));
      await j('DELETE', `/api/characters/${ic.id}`);
    }
    // #10 設定的格式：物件欄位、清單、開關要是對的型別（錯的格式會一直留在設定檔裡）
    {
      for (const [patch, what] of [[{ openai: 'xyz' }, 'openai 是文字'], [{ appearance: [1] }, 'appearance 是清單'], [{ world_ids: 'abc' }, 'world_ids 是文字'], [{ memory_enabled: 'yes' }, '開關是文字'],
        [{ provider: 'nope' }, '未知的供應商'], [{ openai: { base_url: { x: 1 } } }, '巢狀欄位是物件'], [{ main_prompt: 5 }, '提示詞是數字']]) {
        r = await j('PUT', '/api/settings', patch);
        ok(r.status === 400, `設定格式錯誤時拒絕：${what}`, r.status);
      }
      r = await j('GET', '/api/settings');
      ok(!('0' in r.data.settings.openai), '格式錯誤的設定沒有寫進設定檔');
    }
    // #11 內附 Node.js 的刪除、重建只有這台電腦可以
    {
      const sv = fs.readFileSync(path.join(PROJ, 'server.js'), 'utf8');
      ok(/route\('DELETE', '\/api\/runtime'[^\n]*\n[^\n]*\n?\s*if \(!isLoopback\(req\)\)/.test(sv) && /route\('POST', '\/api\/runtime'[^\n]*\n\s*if \(!isLoopback\(req\)\)/.test(sv), '內附 Node.js 的刪除、重建：區網裝置不行');
    }
    // #12 每個回應都帶 nosniff 與不送 Referer
    {
      const rr = await fetch(B + '/');
      const ra = await fetch(B + '/api/ping');
      ok(rr.headers.get('x-content-type-options') === 'nosniff' && rr.headers.get('referrer-policy') === 'no-referrer' && ra.headers.get('x-content-type-options') === 'nosniff',
        '回應標頭：nosniff、Referrer-Policy: no-referrer');
      ok(/<meta name="referrer" content="no-referrer">/.test(fs.readFileSync(path.join(PROJ, 'public/index.html'), 'utf8')), '網頁也宣告不送出 Referer');
    }
    // #16 金鑰裡有中文、全形或空白：給看得懂的錯誤（不是「Cannot convert argument to a ByteString」）
    {
      r = await j('POST', '/api/models', { provider: 'openai', base_url: MOCK + '/v1', api_key: 'OpenAI 相容 API 的金鑰' });
      ok(r.status === 400 && /不能用的字元/.test(r.data.error || ''), '金鑰有不能用的字元：說明要重新貼上金鑰', JSON.stringify(r.data));
      const ex = JSON.parse(fs.readFileSync(path.join(PROJ, 'config.example.json'), 'utf8'));
      ok(['openai', 'gemini', 'anthropic'].every(p => ex[p]?.api_key === ''), 'config.example.json：金鑰欄位是空的（照著複製不會被當成金鑰）');
    }
    // #2 方案 A：太大的匯入檔給正確的原因（不是「不是備份檔」）、解壓縮有上限（壓縮炸彈）、匯出前估算會不會匯不回來
    {
      const os = require('os'), zlib = require('zlib'), { execFileSync } = require('child_process');
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-import-'));
      const try1 = buf => {
        const f = path.join(dir, 'in.tavern'); fs.writeFileSync(f, buf);
        try {
          return execFileSync(process.execPath, ['-e', `try { require(${JSON.stringify(path.join(PROJ, 'lib/backup.js'))}).restore(require('fs').readFileSync(${JSON.stringify(f)})); console.log('OK') } catch (e) { console.log(e.status + ' ' + e.message) }`],
            { cwd: PROJ, encoding: 'utf8', env: { ...process.env, TAVERN_DATA_DIR: path.join(dir, 'data'), TAVERN_CONFIG: path.join(dir, 'config.json'), TAVERN_WINDOW_FILE: path.join(dir, 'window.json'), TAVERN_IMPORT_MAX_CHARS: '20000' }, stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (e) { return String(e.stdout || '') + String(e.stderr || e.message); }
      };
      const big = zlib.gzipSync(Buffer.from(JSON.stringify({ app: 'ai-tavern', version: 1, files: { 'settings.json': { t: 'x'.repeat(50000) } } })));
      let out = try1(big);
      ok(/^413 /.test(out) && out.includes('超過匯入能處理的上限') && out.includes('userdata'), '匯入：解壓縮後太大時說明是超過上限（不是「不是備份檔」），並建議複製資料夾', out.slice(0, 200));
      out = try1(zlib.gzipSync(Buffer.alloc(30 * 1024 * 1024))); // 30 MB 的 0 壓縮後只有幾十 KB
      ok(/^413 /.test(out), '匯入：壓縮炸彈解壓到上限就停下，不會把記憶體吃光', out.slice(0, 200));
      out = try1(zlib.gzipSync(Buffer.from('{壞掉')));
      ok(/^400 /.test(out) && out.includes('內容格式不對'), '匯入：解壓縮得了但內容不是 JSON：說是格式不對', out.slice(0, 200));
      rmTree(dir);
      r = await j('GET', '/api/export/estimate?kind=all');
      ok(r.status === 200 && r.data.chars > 0 && r.data.limit > 5e8 && r.data.too_big === false, '匯出前估算（全部資料）：大小與上限', JSON.stringify(r.data));
      const bkName = (await j('GET', '/api/backups')).data.items?.[0]?.name;
      r = bkName ? await j('GET', `/api/export/estimate?kind=backup&id=${encodeURIComponent(bkName)}`) : { status: 0 };
      ok(r.status === 200 && r.data.chars > 0 && r.data.too_big === false, '匯出前估算（下載備份）', JSON.stringify(r.data));
      r = await j('GET', '/api/export/estimate?kind=backup&id=..%5Cx');
      ok(r.status === 400, '匯出前估算：備份名稱不對時回 400', r.status);
      ok(/\/api\/export\/estimate/.test(fs.readFileSync(path.join(PROJ, 'public/js/core.js'), 'utf8')), '前端：匯出全部資料、下載備份之前先估算，太大就提醒匯不回來');
    }
    // 古卷軸（羊皮紙）主題：淺底深字，文字顏色的對比度夠（WCAG 一般文字至少 4.5:1）
    {
      const css = fs.readFileSync(path.join(PROJ, 'public/style.css'), 'utf8');
      const blk = /html\[data-bg="paper"\] \{([\s\S]*?)\n\}/.exec(css)?.[1] || '';
      const v = k => (new RegExp(`--${k}:\\s*(#[0-9a-f]{6})`, 'i').exec(blk) || [])[1];
      const lum = hex => { const c = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(x => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4)); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
      const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
      const bgs = ['#fbf5e4', '#e9d7ae', '#f4e8cb', '#dcc28b']; // 對話框、牛皮紙對話框、視窗、最深的紙色
      const low = ['text', 'muted', 'quote', 'accent', 'user-name', 'danger'].flatMap(k => bgs.map(b => [k, b, v(k) ? ratio(v(k), b) : 0])).filter(x => x[2] < 4.5);
      ok(blk && /color-scheme: light/.test(blk) && !low.length, '古卷軸主題：文字顏色在各種紙色上的對比度都至少 4.5:1', JSON.stringify(low));
      ok(/\['paper', '古卷軸/.test(fs.readFileSync(path.join(PROJ, 'public/js/settings.js'), 'utf8')) && /a\.background === 'paper'/.test(fs.readFileSync(path.join(PROJ, 'public/js/core.js'), 'utf8')),
        '古卷軸主題：外觀設定可以選，自選的主題色在紙上會調深');
      // 按鈕底色用你選的原色，上面的字依深淺挑深褐或米白（inkOn），對比度至少 4.5:1
      const core = fs.readFileSync(path.join(PROJ, 'public/js/core.js'), 'utf8');
      const fnSrc = name => /function NAME\([^)]*\) \{[\s\S]*?\n\}/.source.replace('NAME', name);
      const libSrc = ['contrastRatio', 'inkOn', 'readableOn'].map(n => new RegExp(fnSrc(n)).exec(core)?.[0] || '').join('\n');
      const lib = /function inkOn/.test(libSrc) && /function readableOn/.test(libSrc) ? new Function(`${libSrc}; return { inkOn, readableOn };`)() : {};
      const inkOn = lib.inkOn || null;
      const presets = [...fs.readFileSync(path.join(PROJ, 'public/js/settings.js'), 'utf8').matchAll(/\['(#[0-9a-f]{6})', '[^']+'\]/g)].map(m => m[1]);
      const bad = inkOn ? [...presets, '#222222', '#ffffff', '#7a3a10'].map(c => [c, inkOn(c), ratio(c, inkOn(c))]).filter(x => x[2] < 4.5) : ['沒有 inkOn'];
      ok(presets.length === 6 && inkOn && !bad.length && inkOn('#ff8fb8') === '#2b1606' && inkOn('#222222') === '#fff8ea',
        '古卷軸主題：按鈕用自選的原色，上面的字自動挑深褐或米白，對比度都至少 4.5:1', JSON.stringify(bad));
      // 文字用的主題色：古卷軸上調深、星空上調亮，只調到 4.5:1 為止；胡桃木在紙上維持原本的赭褐色
      const readableOn = lib.readableOn || null;
      const all = [...presets, '#222222', '#ffffff'];
      const badText = readableOn ? all.flatMap(c => [[c, 'paper', readableOn(c, '#dcc28b', '#2b1606'), '#dcc28b'], [c, 'stars', readableOn(c, '#1e2c58', '#ffffff'), '#1e2c58']])
        .filter(x => ratio(x[2], x[3]) < 4.5) : ['沒有 readableOn'];
      ok(readableOn && !badText.length && readableOn('#7a3a10', '#dcc28b', '#2b1606') === '#7a3a10' && readableOn('#79a8ff', '#1e2c58', '#ffffff') === '#79a8ff',
        '主題色：文字在古卷軸與星空上都至少 4.5:1，本來就清楚的不改（胡桃木在紙上維持原色）', JSON.stringify(badText));
      ok(/\['#7a3a10', '胡桃木'\]/.test(fs.readFileSync(path.join(PROJ, 'public/js/settings.js'), 'utf8')), '主題色多了「胡桃木」（古卷軸原本的棕色）');
      ok(/--accent-fill/.test(blk) && /html\[data-bg="paper"\] button\.primary \{[^}]*var\(--accent-fill\)[^}]*var\(--on-accent\)/.test(css) && /setProperty\('--accent-fill', a\.accent\)/.test(core),
        '古卷軸主題：按鈕、切換開關的底色跟著自選的主題色（不調深）');
    }
    // 版面：視窗中等寬度（左邊有對話清單）時，頁首標題不會被選單擠成 0 寬、狀態欄蓋在訊息區上而不是把它擠窄
    {
      const css = fs.readFileSync(path.join(PROJ, 'public/style.css'), 'utf8'), cj = fs.readFileSync(path.join(PROJ, 'public/js/chat.js'), 'utf8');
      ok(/\.head-info \{ flex: 1 1 180px; min-width: 120px; \}/.test(css) && /\.chat-sub \{[^}]*white-space: nowrap/.test(css), '頁首：標題至少留 120px，副標題不換行');
      ok(/@media \(min-width: 761px\) and \(max-width: 1099px\) \{\s*#chatView\.sp-open #chatCol \{ margin-right: 0; \}/.test(css) && /matchMedia\('\(max-width: 1099px\)'\)/.test(cj),
        '狀態欄：中等寬度時蓋在訊息區上（CSS 與 chat.js 的界線一致）');
      ok(/#composer \{[^}]*container-type: inline-size/.test(css) && /@container \(max-width: 540px\)/.test(css), '輸入區：依自己的寬度收起 token 紀錄、縮小按鈕');
    }

    // ===== 可有可無的修正 =====
    // 世界書沒有名稱（手動改過的檔案）：清單照樣列得出來
    {
      const wdir = path.join(TD, 'worlds');
      fs.writeFileSync(path.join(wdir, 'noname-test.json'), JSON.stringify({ entries: [{ keys: ['a'], content: 'x' }] }));
      r = await j('GET', '/api/worlds');
      ok(r.status === 200 && r.data.some(w => w.id === 'noname-test' && w.name === 'noname-test' && w.count === 1), '世界書沒有名稱時：清單用檔名代替，不會整份出錯', JSON.stringify(r).slice(0, 200));
      fs.unlinkSync(path.join(wdir, 'noname-test.json'));
    }
    // 損毀的對話檔：提示一次（不會從清單無聲消失）
    {
      const bc = (await j('POST', '/api/characters', { data: { name: '損毀對話測試' } })).data;
      const bch = (await j('POST', `/api/characters/${bc.id}/chats`, {})).data;
      // 找到這段對話的檔案：在角色資料夾的 chats/ 裡
      const find = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) { const f = find(p); if (f) return f; } else if (e.name === bch.id + '.json') return p; } return null; };
      const f = find(path.join(TD, 'char'));
      fs.writeFileSync(f, '{壞掉的 JSON');
      r = await j('GET', '/api/broken-chats');
      ok(r.status === 200 && r.data.files.some(x => x.endsWith(bch.id + '.json')), '損毀的對話檔：/api/broken-chats 列得出來', JSON.stringify(r.data));
      ok(/api\/broken-chats/.test(fs.readFileSync(path.join(PROJ, 'public/js/main.js'), 'utf8')), '前端啟動時提示損毀的對話檔');
      fs.unlinkSync(f);
      r = await j('GET', '/api/broken-chats');
      ok(!r.data.files.some(x => x.endsWith(bch.id + '.json')), '損毀的對話檔刪掉之後不再提示');
      await j('DELETE', `/api/characters/${bc.id}`);
    }
    // 還原中斷（換上新資料的途中當機）：啟動時先把缺少的資料夾從 .restore-old-* 搬回來，再清暫存資料夾
    {
      const os = require('os'), { execFileSync } = require('child_process');
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-restore-'));
      const data = path.join(dir, 'data');
      fs.mkdirSync(path.join(data, '.restore-old-123', 'char', 'a-1'), { recursive: true });
      fs.writeFileSync(path.join(data, '.restore-old-123', 'char', 'a-1', 'card.json'), '{"data":{"name":"A"}}');
      fs.mkdirSync(path.join(data, '.restore-old-123', 'worlds'), { recursive: true });
      fs.writeFileSync(path.join(data, '.restore-old-123', 'worlds', 'old.json'), '{}');
      fs.mkdirSync(path.join(data, 'worlds'), { recursive: true }); // worlds 已經換上新的
      fs.writeFileSync(path.join(data, 'worlds', 'new.json'), '{}');
      fs.mkdirSync(path.join(data, '.restore-new-123'), { recursive: true });
      let out = '';
      try {
        out = execFileSync(process.execPath, ['-e', `require(${JSON.stringify(path.join(PROJ, 'lib/backup.js'))}).startupBackup(0); console.log('DONE')`], { cwd: PROJ, encoding: 'utf8',
          env: { ...process.env, TAVERN_DATA_DIR: data, TAVERN_CONFIG: path.join(dir, 'config.json'), TAVERN_WINDOW_FILE: path.join(dir, 'window.json') }, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (e) { out = String(e.stdout || '') + String(e.stderr || e.message); }
      ok(out.includes('DONE') && fs.existsSync(path.join(data, 'char', 'a-1', 'card.json')) && fs.existsSync(path.join(data, 'worlds', 'new.json'))
        && !fs.existsSync(path.join(data, 'worlds', 'old.json')) && !fs.readdirSync(data).some(n => n.startsWith('.restore-')),
      '還原中斷：缺少的資料夾搬回原位、已經換上的不動，暫存資料夾清掉', out.slice(-300));
      rmTree(dir);
    }
    // 還原完成、但舊資料清不掉（被防毒軟體鎖住）：留下「已完成」標記，下次啟動不會把被換掉的舊資料搬回來
    {
      const os = require('os'), { execFileSync } = require('child_process');
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-restore-done-'));
      const data = path.join(dir, 'data');
      fs.mkdirSync(path.join(data, 'char', 'a-1'), { recursive: true });
      fs.writeFileSync(path.join(data, 'char', 'a-1', 'card.json'), '{"data":{"name":"A"}}');
      fs.writeFileSync(path.join(data, 'background.png'), Buffer.from('89504e470d0a1a0a0000', 'hex')); // 還原的備份裡沒有背景圖
      const env = { ...process.env, TAVERN_DATA_DIR: data, TAVERN_CONFIG: path.join(dir, 'config.json'), TAVERN_WINDOW_FILE: path.join(dir, 'window.json') };
      const run = code => { try { return execFileSync(process.execPath, ['-e', code], { cwd: PROJ, encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { return String(e.stdout || '') + String(e.stderr || e.message); } };
      const bkPath = JSON.stringify(path.join(PROJ, 'lib/backup.js'));
      const out1 = run(`const fs = require('fs'); const bk = require(${bkPath});
        const orig = fs.unlinkSync; fs.unlinkSync = function (p, ...r) { if (/\\.restore-old-\\d+[\\\\/]/.test(String(p))) throw Object.assign(new Error('locked'), { code: 'EBUSY' }); return orig.call(this, p, ...r); };
        bk.restore({ app: 'ai-tavern', version: 1, files: { 'settings.json': { t: '{}' }, 'char/b-2/card.json': { t: '{"data":{"name":"B"}}' } } });
        fs.unlinkSync = orig; console.log('LEFT ' + fs.readdirSync(process.env.TAVERN_DATA_DIR).filter(n => n.startsWith('.restore-')).join(','));`);
      const left = /LEFT (.*)/.exec(out1)?.[1] || '';
      ok(/\.restore-old-\d+(,|$)/.test(left) && /\.restore-old-\d+\.done/.test(left), '還原後舊資料清不掉：留下「已完成」標記', out1.slice(-300));
      const out2 = run(`require(${bkPath}).startupBackup(0); console.log('DONE')`);
      ok(out2.includes('DONE') && !fs.existsSync(path.join(data, 'background.png')) && fs.existsSync(path.join(data, 'char', 'b-2', 'card.json'))
        && !fs.existsSync(path.join(data, 'char', 'a-1')) && !fs.readdirSync(data).some(n => n.startsWith('.restore-')),
      '下次啟動：有「已完成」標記的不搬回來，舊資料與標記都清掉', out2.slice(-300) + ' | ' + fs.readdirSync(data).join(','));
      rmTree(dir);
    }
    // 自動備份：最新一份的雜湊記在索引裡，資料沒變時不必解壓縮舊備份就能略過
    {
      const os = require('os'), { execFileSync } = require('child_process');
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-bk-'));
      const data = path.join(dir, 'data');
      fs.mkdirSync(path.join(data, 'char', 'a-1'), { recursive: true });
      fs.writeFileSync(path.join(data, 'char', 'a-1', 'card.json'), '{"data":{"name":"A"}}');
      fs.writeFileSync(path.join(data, 'char', 'a-1', 'cover.png'), Buffer.from('89504e470d0a1a0a0000', 'hex'));
      const script = `
        const fs = require('fs'), path = require('path'), zlib = require('zlib');
        const bk = require(${JSON.stringify(path.join(PROJ, 'lib/backup.js'))});
        const a = bk.createBackup();
        const idx = JSON.parse(fs.readFileSync(path.join(bk.BACKUP_DIR, 'index.json'), 'utf8'));
        // 讓解壓縮會失敗：如果還去讀舊備份比對，就會當成「舊備份壞掉」而建立新的一份
        const orig = zlib.gunzipSync; let unzipped = 0; zlib.gunzipSync = (...x) => { unzipped++; return orig(...x); };
        const b = bk.createBackup();
        fs.writeFileSync(path.join(process.env.TAVERN_DATA_DIR, 'char', 'a-1', 'card.json'), '{"data":{"name":"B"}}');
        const c = bk.createBackup();
        // 沒有變動：只看檔案的大小與修改時間，不讀內容
        const origR = fs.readFileSync; let reads = 0;
        fs.readFileSync = (p, ...x) => { if (/card\\.json|cover\\.png/.test(String(p))) reads++; return origR(p, ...x); };
        const d = bk.createBackup();
        fs.readFileSync = origR;
        bk.pruneBackups(Infinity);
        const blobs = fs.readdirSync(path.join(bk.BACKUP_DIR, 'blobs')).length;
        console.log(JSON.stringify({ a: !!a, latest: idx._latest_auto && idx._latest_auto.name === a, b, unzipped, c: !!c, d, reads, blobs }));`;
      let out = {};
      try {
        out = JSON.parse(execFileSync(process.execPath, ['-e', script], { cwd: PROJ, encoding: 'utf8',
          env: { ...process.env, TAVERN_DATA_DIR: data, TAVERN_CONFIG: path.join(dir, 'config.json'), TAVERN_WINDOW_FILE: path.join(dir, 'window.json') } }).trim().split('\n').pop());
      } catch (e) { out = { error: String(e.stdout || e.message).slice(-300) }; }
      ok(out.a && out.latest && out.b === null && out.unzipped === 0 && out.c && out.blobs === 1,
        '自動備份：最新一份的雜湊記在索引裡（沒變時不解壓縮舊備份就略過）；清圖片時不會誤刪', JSON.stringify(out));
      ok(out.d === null && out.reads === 0, '自動備份：檔案的大小與修改時間都沒變時，不讀檔案內容就略過', JSON.stringify(out));
      rmTree(dir);
    }
    // 世界書：大小寫不分的比對照常（同一段文字只轉一次小寫）
    {
      const { scanWorldInfo } = require(path.join(PROJ, 'lib/prompt.js'));
      const got = scanWorldInfo([{ name: 'b', entries: [{ keys: ['DRAGON'], content: '龍的設定' }, { keys: ['elf'], content: '精靈', case_sensitive: true }, { keys: ['Sword'], content: '劍' }] }],
        [{ role: 'user', content: 'a dragon with a sword' }, { role: 'user', content: 'An ELF' }]);
      ok(got.map(e => e.content).sort().join() === ['劍', '龍的設定'].sort().join(), '世界書：不分大小寫的關鍵字照常觸發，分大小寫的照常不觸發', JSON.stringify(got.map(e => e.content)));
    }
    // 清掉的重複程式：settings.js 不再自己定義 download（用 core.js 的）、沒用到的 CSS 拿掉
    ok(!/const download = /.test(fs.readFileSync(path.join(PROJ, 'public/js/settings.js'), 'utf8')) && !/\.app-credit/.test(fs.readFileSync(path.join(PROJ, 'public/style.css'), 'utf8')),
      '清掉重複的 download 與沒用到的 .app-credit');

    // ===== 新功能：模型的上下文長度、.charx 匯出、對話匯出 =====
    {
      // LM Studio：/v1/models 沒有長度時，問 /api/v0/models（目前載入的長度）；清單裡沒有的模型不列
      r = await j('POST', '/api/models', { provider: 'openai', base_url: MOCK + '/v1' });
      ok(r.status === 200 && r.data.context?.['mock-a']?.loaded === 32768 && r.data.context['mock-a'].max === 131072 && !('not-in-list' in r.data.context),
        '模型清單：LM Studio 附上目前載入與最多支援的上下文長度', JSON.stringify(r.data));
      r = await j('POST', '/api/models', { provider: 'openai', base_url: MOCK + '/ctx/v1' });
      ok(r.status === 200 && r.data.context['or-model']?.max === 200000 && r.data.context['or-small']?.max === 8192 && !('or-none' in r.data.context) && r.data.models.length === 3,
        '模型清單：OpenRouter 風格的 context_length／top_provider 也讀得到', JSON.stringify(r.data));
      // Ollama：每個模型問 /api/show（模型上限；Modelfile 有寫 num_ctx 的才有實際長度）
      r = await j('POST', '/api/models', { provider: 'openai', base_url: MOCK + '/ollama/v1' });
      ok(r.status === 200 && r.data.context['llama3:8b']?.max === 131072 && r.data.context['llama3:8b'].loaded === 8192 && r.data.context['llama3:8b'].ollama === true
        && r.data.context['qwen:7b']?.max === 32768 && !('loaded' in r.data.context['qwen:7b']),
        '模型清單：Ollama 的上下文長度（模型上限與 num_ctx）', JSON.stringify(r.data));
      ok(/info\.ollama/.test(fs.readFileSync(path.join(PROJ, 'public/js/settings.js'), 'utf8')), '設定頁：Ollama 沒設定 num_ctx 時提醒實際長度看 Ollama 的設定');
      const st = fs.readFileSync(path.join(PROJ, 'public/js/settings.js'), 'utf8');
      ok(/modelCtx\[p\] = context/.test(st) && /function showCtxNote/.test(st), '設定頁：取得模型清單後在上下文長度下面顯示模型的長度');

      // .charx 匯出：card.json＋封面＋表情圖；匯回來表情圖照樣在
      const { solidPng } = require(path.join(PROJ, 'lib/png.js'));
      const { readZip } = require(path.join(PROJ, 'lib/zip.js'));
      const xc = (await j('POST', '/api/characters', { data: { name: 'Charx 測試', description: '描述' }, cover: 'data:image/png;base64,' + solidPng(6, 6, [9, 9, 9]).toString('base64') })).data;
      for (const n of ['joy', '開心', 'shy', 'nervous']) await fetch(B + `/api/characters/${xc.id}/expressions?name=${encodeURIComponent(n)}`, { method: 'POST', body: solidPng(4, 4, [n.length * 40, 0, 0]) });
      const xr = await fetch(B + `/api/characters/${xc.id}/export?format=charx`);
      const xbuf = Buffer.from(await xr.arrayBuffer());
      const zipFiles = new Map(readZip(xbuf).map(e => [e.name, e.data]));
      const card = JSON.parse(zipFiles.get('card.json').toString('utf8'));
      const emo = card.data.assets.filter(a => a.type === 'emotion').map(a => a.name).sort();
      const icon = card.data.assets.find(a => a.type === 'icon' && a.name === 'main');
      ok(xr.status === 200 && /\.charx/.test(decodeURIComponent(xr.headers.get('content-disposition') || '')) && card.spec === 'chara_card_v3' && card.data.name === 'Charx 測試'
        && JSON.stringify(emo) === JSON.stringify(['joy', '開心', 'embarrassment', 'nervousness'].sort()) && card.data.assets.every(a => !/^embeded:\/\//.test(a.uri) || zipFiles.has(a.uri.slice('embeded://'.length))),
        '匯出 .charx：card.json 的 assets 列出表情圖，每個檔案都在 ZIP 裡', JSON.stringify(card.data.assets));
      ok(icon && /^embeded:\/\//.test(icon.uri), '匯出 .charx：封面是 icon「main」', JSON.stringify(icon));
      ok(zipFiles.has('assets/emotion/image/embarrassment.png') && zipFiles.has('assets/emotion/image/nervousness.png') && ![...zipFiles.keys()].some(k => /\/(shy|nervous)\.png$/.test(k)),
        '匯出 .charx：shy、nervous 改成 SillyTavern 通用的 embarrassment、nervousness', [...zipFiles.keys()].join(', '));
      const back = await j('POST', '/api/characters/import', xbuf, { 'X-Filename': encodeURIComponent('x.charx') });
      ok(back.status === 200 && back.data.name === 'Charx 測試' && [...back.data.expressions.added].sort().join() === ['joy', '開心', 'shy', 'nervous'].sort().join() && (await j('GET', `/api/characters/${back.data.id}`)).data.has_cover === true,
        '匯出的 .charx 匯回來：表情圖與封面都在', JSON.stringify(back.data));
      // 編輯頁有「匯出 .charx」
      ok(/exportCharFile\(ch\.id, 'charx'\)/.test(fs.readFileSync(path.join(PROJ, 'public/js/editors.js'), 'utf8')), '角色編輯頁有「匯出 .charx」按鈕');
      for (const id of [xc.id, back.data.id]) await j('DELETE', `/api/characters/${id}`);

      // 對話匯出：Markdown、純文字、SillyTavern jsonl
      const ec = (await j('POST', '/api/characters', { data: { name: '匯出角色', first_mes: '開場白' } })).data;
      const ech = (await j('POST', `/api/characters/${ec.id}/chats`, {})).data;
      const cur = (await j('GET', `/api/characters/${ec.id}/chats/${ech.id}`)).data;
      await j('PUT', `/api/characters/${ec.id}/chats/${ech.id}`, { base_ver: cur.msg_ver, user_name: '小明', messages: [
        ...cur.messages,
        { role: 'user', content: '你好', time: Date.now() },
        { role: 'user', content: '店長走過來', narration: true, time: Date.now() },
        { role: 'user', content: '要點什麼？', npc: '店長', time: Date.now() },
        { role: 'assistant', content: '<think>想一下</think>第二版回答', swipes: ['第一版', '<think>想一下</think>第二版回答'], swipe_id: 1, time: Date.now() },
      ] });
      // 用原始位元組解碼（fetch 的 text() 會自動拿掉 BOM）
      const ex = async fmt => { const rr = await fetch(B + `/api/characters/${ec.id}/chats/${ech.id}/export?format=${fmt}`); const raw = Buffer.from(await rr.arrayBuffer()); return { status: rr.status, raw, text: raw.toString('utf8'), cd: decodeURIComponent(rr.headers.get('content-disposition') || '') }; };
      const md = await ex('md');
      ok(md.status === 200 && md.cd.endsWith('.md') && md.text.includes('**小明**\n\n你好') && md.text.includes('**旁白**（由小明撰寫）') && md.text.includes('**店長**（NPC，由小明扮演）')
        && md.text.includes('**匯出角色**\n\n第二版回答') && !md.text.includes('想一下'), '匯出對話（Markdown）：名字照對話設定、用目前的版本、不含思考', md.text);
      const txt = await ex('txt');
      ok(txt.status === 200 && txt.raw[0] === 0xef && txt.raw[1] === 0xbb && txt.raw[2] === 0xbf && txt.text.includes('小明：\n你好') && !txt.text.includes('想一下'), '匯出對話（純文字）：有 BOM，記事本開得對', txt.text.slice(0, 200));
      const jl = await ex('jsonl');
      const rows = jl.text.trim().split('\n').map(l => JSON.parse(l));
      const last = rows.at(-1);
      ok(jl.status === 200 && rows[0].user_name === '小明' && rows[0].character_name === '匯出角色' && rows[1].mes === '開場白' && rows[2].is_user === true
        && last.name === '匯出角色' && last.mes === '第二版回答' && last.swipe_id === 1 && last.swipes.length === 2 && !jl.text.includes('想一下'),
        '匯出對話（SillyTavern jsonl）：第一行是對話資訊，之後一則一行', jl.text.slice(0, 400));
      ok((await ex('pdf')).status === 400, '匯出對話：不認得的格式回 400');
      r = await j('POST', '/api/export-save', { kind: 'chat', id: `${ec.id}/${ech.id}`, format: 'md' });
      ok(r.status === 200 && fs.existsSync(r.data.path) && r.data.path.endsWith('.md'), '匯出對話：在這台電腦上直接存到下載資料夾', JSON.stringify(r.data));
      r = await j('POST', '/api/export-save', { kind: 'chat', id: '../x', format: 'md' });
      ok(r.status === 400, '匯出對話：不合法的 ID 回 400', r.status);
      ok(/kind: 'chat'/.test(fs.readFileSync(path.join(PROJ, 'public/js/chat.js'), 'utf8')), '對話設定裡有「匯出這段對話」');
      // 匯入 SillyTavern 的對話：剛才匯出的 jsonl 匯回來，名字、旁白、NPC、版本都對得上
      r = await j('POST', `/api/characters/${ec.id}/chats/import`, jl.raw);
      const imp = r.status === 200 ? (await j('GET', `/api/characters/${ec.id}/chats/${r.data.id}`)).data : {};
      const im = imp.messages || [];
      ok(r.status === 200 && r.data.count === 5 && im[1]?.role === 'user' && im[1].content === '你好' && im[2]?.narration === true && im[3]?.npc === '店長'
        && im[4]?.role === 'assistant' && im[4].swipes.length === 2 && im[4].swipe_id === 1 && im[4].content === '第二版回答' && imp.user_name === '小明' && (imp.npcs || []).includes('店長'),
        '匯入 SillyTavern 對話：你、旁白、NPC、角色與版本都還原', JSON.stringify(imp).slice(0, 600));
      // SillyTavern 自己的格式：send_date 是「November 27, 2026 3:04pm」這種字串、is_system 的訊息算旁白
      const stText = [JSON.stringify({ user_name: 'Me', character_name: '匯出角色' }),
        JSON.stringify({ name: '匯出角色', is_user: false, send_date: 'November 27, 2026 3:04pm', mes: 'Hi' }),
        JSON.stringify({ name: 'Me', is_user: true, send_date: 'November 27, 2026 3:05pm', mes: 'Hello' }),
        JSON.stringify({ name: 'System', is_user: false, is_system: true, mes: '（場景切換）' })].join('\n');
      r = await j('POST', `/api/characters/${ec.id}/chats/import`, Buffer.from(stText));
      const st2 = (await j('GET', `/api/characters/${ec.id}/chats/${r.data.id}`)).data;
      ok(r.status === 200 && st2.messages.length === 3 && st2.messages[0].time === new Date('November 27, 2026 3:04 pm').getTime() && st2.messages[2].speaker === 'narrator',
        '匯入 SillyTavern 對話：讀得懂它的時間格式，is_system 算旁白', JSON.stringify(st2.messages));
      r = await j('POST', `/api/characters/${ec.id}/chats/import`, Buffer.from('不是 JSON\n'));
      ok(r.status === 400 && /不是 JSON/.test(r.data.error), '匯入對話：不是 jsonl 時回 400', JSON.stringify(r.data));
      r = await j('POST', `/api/characters/${ec.id}/chats/import`, Buffer.from(JSON.stringify({ user_name: 'x' })));
      ok(r.status === 400, '匯入對話：沒有訊息時回 400', r.status);
      const worldJs = fs.readFileSync(path.join(PROJ, 'public/js/world.js'), 'utf8'), chatJs = fs.readFileSync(path.join(PROJ, 'public/js/chat.js'), 'utf8');
      ok(!/importChatFile/.test(fs.readFileSync(path.join(PROJ, 'public/js/editors.js'), 'utf8')) && /cardTokens\(d, importChatBtn\(id\)\)/.test(worldJs)
        && /importChatBtn\(WORLD_PREFIX \+ id\)/.test(worldJs) && /importChatFile\(charId, \{ into: chatId \}\)/.test(chatJs),
        '「匯入對話」在角色與世界的檢視頁、對話設定裡（不在編輯頁）');
      // 從對話設定匯入：還停在開場白就直接帶入這段，已經有內容就開一段新的
      const fresh = (await j('POST', `/api/characters/${ec.id}/chats`, {})).data;
      r = await j('POST', `/api/characters/${ec.id}/chats/import?into=${fresh.id}`, Buffer.from(stText));
      const intoChat = (await j('GET', `/api/characters/${ec.id}/chats/${fresh.id}`)).data;
      ok(r.status === 200 && r.data.replaced === true && r.data.id === fresh.id && intoChat.messages.length === 3 && intoChat.messages[0].content === 'Hi' && intoChat.user_name === 'Me' && !intoChat.persona_id,
        '對話設定匯入：還停在開場白時直接帶入這段對話（名字改成檔案裡的）', JSON.stringify(r.data));
      r = await j('POST', `/api/characters/${ec.id}/chats/import?into=${fresh.id}`, Buffer.from(stText));
      const still = (await j('GET', `/api/characters/${ec.id}/chats/${fresh.id}`)).data;
      ok(r.status === 200 && r.data.replaced === false && r.data.id !== fresh.id && still.messages.length === 3, '對話設定匯入：已經有內容時開一段新的，這段不受影響', JSON.stringify(r.data));
      ok(r.data.memory_plan === null, '匯入短對話：不用問怎麼整理記憶');
      // 匯入很長的對話：回傳整理記憶的估算，讓你選全部整理／只整理近期／不整理
      {
        const s0 = (await j('GET', '/api/settings')).data.settings;
        await j('PUT', '/api/settings', { openai: { model: 'mock-a' }, memory_enabled: true, memory_auto: true, context_tokens: 4000, max_tokens: 500 });
        const longText = [JSON.stringify({ user_name: 'Me', character_name: '匯出角色' }),
          ...Array.from({ length: 200 }, (_, i) => JSON.stringify(i % 2 ? { name: '匯出角色', is_user: false, mes: `第 ${i} 則回應，`.padEnd(150, '劇') } : { name: 'Me', is_user: true, mes: `第 ${i} 則發言` }))].join('\n');
        r = await j('POST', `/api/characters/${ec.id}/chats/import`, Buffer.from(longText));
        const plan = r.data.memory_plan;
        ok(r.status === 200 && plan && plan.total === 200 && plan.all.from === 0 && plan.all.messages === plan.cut && plan.all.chunks >= 3 && plan.all.tokens > 0
          && plan.recent && plan.recent.from > 0 && plan.recent.messages < plan.all.messages && plan.recent.chunks < plan.all.chunks,
        '匯入長對話：回傳全部整理與只整理近期的估算（呼叫次數、tokens）', JSON.stringify(plan));
        const noneId = r.data.id;
        const reqs0 = fs.readFileSync(path.join(LOGDIR, 'requests.log'), 'utf8').length;
        r = await j('POST', `/api/characters/${ec.id}/chats/${noneId}/import-memory`, { mode: 'none' });
        let c = (await j('GET', `/api/characters/${ec.id}/chats/${noneId}`)).data;
        ok(r.status === 200 && r.data.memory_updating === false && c.memory_upto === plan.cut && c.memory_cut === plan.cut && !c.memory
          && fs.readFileSync(path.join(LOGDIR, 'requests.log'), 'utf8').length === reqs0,
        '匯入長對話選「不整理」：不呼叫 API，舊訊息移出提示詞', JSON.stringify({ upto: c.memory_upto, cut: c.memory_cut }));
        ok((await j('POST', `/api/characters/${ec.id}/chats/${noneId}/import-memory`, { mode: 'x' })).status === 400, '整理方式不對時回 400');
        r = await j('POST', `/api/characters/${ec.id}/chats/import`, Buffer.from(longText));
        const recentId = r.data.id;
        r = await j('POST', `/api/characters/${ec.id}/chats/${recentId}/import-memory`, { mode: 'recent' });
        for (let i = 0; i < 100 && (await j('GET', '/api/chats')).data.find(x => x.id === recentId)?.memory_updating; i++) await new Promise(res => setTimeout(res, 100));
        c = (await j('GET', `/api/characters/${ec.id}/chats/${recentId}`)).data;
        ok(r.status === 200 && r.data.memory_updating === true && c.memory && c.memory_upto >= plan.cut && c.memory_cut === plan.cut,
          '匯入長對話選「只整理近期」：在背景整理最近一段，完成後移出提示詞', JSON.stringify({ upto: c.memory_upto, cut: c.memory_cut }));
        await j('PUT', '/api/settings', { memory_enabled: s0.memory_enabled, memory_auto: s0.memory_auto, context_tokens: s0.context_tokens, max_tokens: s0.max_tokens, openai: { model: s0.openai.model } });
      }
      await j('DELETE', `/api/characters/${ec.id}`);
    }

    // ===== 備份非同步、匯出改成串流 =====
    {
      // 非同步的自動備份：結果和同步的一樣（沒變就略過），而且備份期間伺服器照常處理其他工作
      const os = require('os'), { execFileSync } = require('child_process');
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-abk-'));
      const data = path.join(dir, 'data');
      for (let i = 0; i < 60; i++) {
        fs.mkdirSync(path.join(data, 'char', `c${i}-x`), { recursive: true });
        fs.writeFileSync(path.join(data, 'char', `c${i}-x`, 'card.json'), JSON.stringify({ data: { name: 'C' + i, description: 'x'.repeat(20000) } }));
      }
      const script = `
        const fs = require('fs'), path = require('path');
        const bk = require(${JSON.stringify(path.join(PROJ, 'lib/backup.js'))});
        (async () => {
          let ticks = 0; const t = setInterval(() => ticks++, 0);
          const a = await bk.startupBackupAsync(5);
          clearInterval(t);
          const b = await bk.startupBackupAsync(5);
          fs.writeFileSync(path.join(process.env.TAVERN_DATA_DIR, 'char', 'c0-x', 'card.json'), '{"data":{"name":"改了"}}');
          const c = await bk.startupBackupAsync(5);
          const content = bk.readBackup(c);
          console.log(JSON.stringify({ a: !!a, b, c: !!c, ticks, name: JSON.parse(content.files['char/c0-x/card.json'].t).data.name, n: Object.keys(content.files).length }));
        })().catch(e => { console.log(JSON.stringify({ error: e.message })); });`;
      let out = {};
      try {
        out = JSON.parse(execFileSync(process.execPath, ['-e', script], { cwd: PROJ, encoding: 'utf8',
          env: { ...process.env, TAVERN_DATA_DIR: data, TAVERN_CONFIG: path.join(dir, 'config.json'), TAVERN_WINDOW_FILE: path.join(dir, 'window.json') } }).trim().split('\n').pop());
      } catch (e) { out = { error: String(e.stdout || e.message).slice(-300) }; }
      ok(out.a && out.b === null && out.c && out.name === '改了' && out.n >= 61, '非同步自動備份：沒變時略過、有變動就建立，內容完整', JSON.stringify(out));
      ok(out.ticks > 0, '非同步自動備份：備份期間伺服器照常處理其他工作（不會整個停住）', JSON.stringify(out));
      rmTree(dir);
      const srv = fs.readFileSync(path.join(PROJ, 'server.js'), 'utf8');
      ok(/startupBackupRun = backup\.startupBackupAsync/.test(srv) && /await startupBackupRun/.test(srv) && /await backup\.startupBackupAsync\(keep\)/.test(srv) && /await backup\.createBackupAsync\(\{ force: true, kind: 'manual' \}\)/.test(srv),
        '伺服器：啟動、關閉與手動備份都用非同步的版本；關閉前先等啟動時的備份做完');

      // 匯出全部資料：一段一段產生，解壓縮後是完整的備份格式，可以再匯入
      const zlib = require('zlib');
      const er = await fetch(B + '/api/export');
      const ebuf = Buffer.from(await er.arrayBuffer());
      let bundle = null;
      try { bundle = JSON.parse(zlib.gunzipSync(ebuf).toString('utf8')); } catch { /* 下面會失敗 */ }
      ok(er.status === 200 && !er.headers.get('content-length') && bundle?.app === 'ai-tavern' && /^[0-9a-f]{40}$/.test(bundle.hash) && Object.keys(bundle.files).some(k => k === 'settings.json')
        && Object.values(bundle.files).every(v => typeof v.t === 'string' || typeof v.b === 'string'),
        '匯出全部資料：串流送出（沒有 Content-Length），內容是完整的備份格式', JSON.stringify({ s: er.status, keys: bundle && Object.keys(bundle) }));
      r = await j('POST', '/api/export-save', { kind: 'all' });
      let saved = null;
      try { saved = JSON.parse(zlib.gunzipSync(fs.readFileSync(r.data.path)).toString('utf8')); } catch { /* 下面會失敗 */ }
      ok(r.status === 200 && saved?.app === 'ai-tavern' && Object.keys(saved.files).length === Object.keys(bundle.files).length, '匯出全部資料：直接存檔也是串流寫入，檔案完整', JSON.stringify(r.data));
      // 下載不存在的備份：還沒開始送出就回錯誤（不是送到一半斷掉）
      r = await j('GET', '/api/backups/backup-20000101-000000.tavern/download');
      ok(r.status >= 400 && r.status < 500 && typeof r.data.error === 'string', '下載不存在的備份：回錯誤訊息', JSON.stringify(r));
      const bl = (await j('GET', '/api/backups')).data.items;
      if (bl.length) {
        const dr = await fetch(B + `/api/backups/${bl[0].name}/download`);
        let db = null;
        try { db = JSON.parse(zlib.gunzipSync(Buffer.from(await dr.arrayBuffer())).toString('utf8')); } catch { /* 下面會失敗 */ }
        ok(dr.status === 200 && db?.app === 'ai-tavern' && Object.values(db.files).every(v => !v.h), '下載備份：串流送出，共用的圖片換成實際內容', JSON.stringify(db && Object.keys(db)));
      }
      ok(typeof require(path.join(PROJ, 'lib/backup.js')).exportAll === 'undefined', '舊的一次組成整個字串的 exportAll 已經拿掉');
    }
    // 大世界的對話匯入：名字對得上成員的算那位角色，其他算旁白
    {
      const m1 = (await j('POST', '/api/characters', { data: { name: '甲' } })).data;
      const wd = (await j('POST', '/api/bigworlds', { data: { name: '匯入世界', members: [{ id: m1.id }] } })).data;
      const wl = [JSON.stringify({ user_name: 'U' }), JSON.stringify({ name: '甲', is_user: false, mes: '我是甲' }), JSON.stringify({ name: '路人', is_user: false, mes: '路過' }), JSON.stringify({ name: 'U', is_user: true, mes: '嗨' })].join('\n');
      r = await j('POST', `/api/characters/world-${wd.id}/chats/import`, Buffer.from(wl));
      const wc = r.status === 200 ? (await j('GET', `/api/characters/world-${wd.id}/chats/${r.data.id}`)).data : {};
      ok(r.status === 200 && wc.messages?.[0]?.speaker === m1.id && wc.messages[1].speaker === 'narrator' && wc.messages[2].role === 'user' && !!wc.turn_mode,
        '大世界匯入對話：成員對回角色，對不上的算旁白', JSON.stringify(wc.messages || r.data));
      await j('DELETE', `/api/bigworlds/${wd.id}`); await j('DELETE', `/api/characters/${m1.id}`);
    }

    // ===== Node.js 22、快取清理、卡片同時編輯、單一訊息存檔 =====
    {
      // 最低 Node.js 版本：各處一致是 22
      const lc = fs.readFileSync(path.join(PROJ, 'tools/launcher/Launcher.cs'), 'utf8');
      ok(JSON.parse(fs.readFileSync(path.join(PROJ, 'package.json'), 'utf8')).engines.node === '>=22' && /const int MinNode = 22;/.test(lc)
        && /< 22 \? 1 : 0/.test(fs.readFileSync(path.join(PROJ, 'start.bat'), 'utf8')) && /< 22 \? 1 : 0/.test(fs.readFileSync(path.join(PROJ, 'start.sh'), 'utf8'))
        && /process\.versions\.node\.split\('\.'\)\[0\] < 22/.test(fs.readFileSync(path.join(PROJ, 'launch.js'), 'utf8')),
        '最低 Node.js 版本：package.json、啟動程式、start.bat、start.sh、launch.js 都是 22');
      ok(/版本太舊/.test(lc) && /oldVersion/.test(lc), '啟動程式：安裝的 Node.js 太舊、改用內附版本時，說明是版本太舊（不是找不到）');

      // 快取清理：只清快取，Local Storage（草稿）不動
      const prof = process.env.TAVERN_PROFILE_DIR;
      for (const [d, f] of [['Default/Cache', 'a'], ['Default/Code Cache', 'b'], ['GrShaderCache', 'c'], ['Default/Local Storage', 'keep']]) {
        fs.mkdirSync(path.join(prof, d), { recursive: true }); fs.writeFileSync(path.join(prof, d, f), 'x'.repeat(5000));
      }
      r = await j('GET', '/api/app-cache');
      ok(r.status === 200 && r.data.exists && r.data.cache >= 15000 && r.data.size >= 20000, '快取清理：算得出整個資料夾與可以清掉的大小', JSON.stringify(r.data));
      r = await j('POST', '/api/app-cache/clear');
      ok(r.status === 200 && r.data.freed >= 15000 && !r.data.pending && !fs.existsSync(path.join(prof, 'Default/Cache')) && fs.existsSync(path.join(prof, 'Default/Local Storage/keep')),
        '快取清理：清掉快取，Local Storage（輸入框的草稿）保留', JSON.stringify(r.data));
      ok(/clearPending\(\)/.test(fs.readFileSync(path.join(PROJ, 'launch.js'), 'utf8')) && /清理快取/.test(fs.readFileSync(path.join(PROJ, 'public/js/settings.js'), 'utf8')),
        '快取清理：設定頁有按鈕；當時清不掉的下次啟動時清');
      ok(/file\.size > 300 \* MB/.test(fs.readFileSync(path.join(PROJ, 'public/js/settings.js'), 'utf8')), '匯入資料：檔案很大時建議改用直接複製 userdata 資料夾');

      // 卡片同時編輯：版本不一樣時回 409 card_stale；force 才覆蓋；表情改名後的新版本照樣能存
      const cc = (await j('POST', '/api/characters', { data: { name: '版本測試' } })).data;
      const v1 = (await j('GET', `/api/characters/${cc.id}`)).data;
      r = await j('PUT', `/api/characters/${cc.id}`, { data: { ...v1.data, description: '別的視窗改的' }, base_ver: v1.ver });
      const v2 = r.data.ver;
      ok(r.status === 200 && typeof v2 === 'string' && v2 !== v1.ver, '角色卡：版本對得上時照常儲存，回傳新的版本');
      r = await j('PUT', `/api/characters/${cc.id}`, { data: { ...v1.data, description: '舊畫面的內容' }, base_ver: v1.ver });
      ok(r.status === 409 && r.data.code === 'card_stale' && (await j('GET', `/api/characters/${cc.id}`)).data.data.description === '別的視窗改的', '角色卡：打開之後被別處改過時回 409，不會蓋掉', JSON.stringify(r.data));
      r = await j('PUT', `/api/characters/${cc.id}`, { data: { ...v1.data, description: '仍要覆蓋' }, base_ver: v1.ver, force: true });
      ok(r.status === 200 && (await j('GET', `/api/characters/${cc.id}`)).data.data.description === '仍要覆蓋', '角色卡：選「仍要覆蓋」（force）時照樣存');
      const { solidPng } = require(path.join(PROJ, 'lib/png.js'));
      await fetch(B + `/api/characters/${cc.id}/expressions?name=joy`, { method: 'POST', body: solidPng(4, 4, [1, 2, 3]) });
      const cur = (await j('GET', `/api/characters/${cc.id}`)).data;
      await j('PUT', `/api/characters/${cc.id}`, { data: { ...cur.data, extensions: { ai_tavern_expressions: { default: 'joy' } } }, base_ver: cur.ver });
      r = await j('PUT', `/api/characters/${cc.id}/expressions/rename`, { from: 'joy', to: 'happy' }); // 預設表情跟著改 → 卡片版本變了
      const after = await j('PUT', `/api/characters/${cc.id}`, { data: { ...cur.data, extensions: { ai_tavern_expressions: { default: 'happy' } } }, base_ver: r.data.card_ver });
      ok(typeof r.data.card_ver === 'string' && after.status === 200, '角色卡：表情改名順便改到卡片時回傳新的版本，編輯頁用它存檔不會誤判', JSON.stringify(after.data).slice(0, 200));
      ok(/askCardStale\('角色卡'\)/.test(fs.readFileSync(path.join(PROJ, 'public/js/editors.js'), 'utf8')) && /askCardStale\('世界書'\)/.test(fs.readFileSync(path.join(PROJ, 'public/js/editors.js'), 'utf8'))
        && /askCardStale\('世界卡'\)/.test(fs.readFileSync(path.join(PROJ, 'public/js/world.js'), 'utf8')) && /仍要覆蓋[\s\S]*重新讀取|重新讀取[\s\S]*仍要覆蓋/.test(fs.readFileSync(path.join(PROJ, 'public/js/core.js'), 'utf8')),
        '三個編輯頁：被別處改過時跳出「取消／重新讀取／仍要覆蓋」');
      {
        // 世界書編輯：視窗和角色編輯一樣大；左側條目清單、右側編輯（世界書條目、記憶庫、預設狀態共用 sideListEditor）
        const read = f => fs.readFileSync(path.join(PROJ, 'public', f), 'utf8');
        const ed = read('js/editors.js'), core = read('js/core.js'), chatJs = read('js/chat.js'), css = read('style.css');
        ok(/openModal\('編輯世界書'[\s\S]*?\{ wide: 'xl', fixed: true, back: openWorlds/.test(ed), '世界書編輯：視窗大小和角色編輯相同');
        const sle = core.slice(core.indexOf('function sideListEditor(o)'));
        ok(/draggable: 'true'/.test(sle) && /addEventListener\('drop'/.test(sle) && /function moveTo\(e, target, after/.test(sle) && /function shift\(dir\)/.test(sle)
          && /btn\('chevron-up'/.test(sle) && /btn\('chevron-down'/.test(sle) && /btn\('trash-2'/.test(sle) && /class: 'se-x'/.test(sle),
          '左側清單：可以拖曳換順序，右上角有上移、下移、刪除，清單上有 × 刪除');
        ok(/h\('div', \{ class: 'se-side' \}, search, items, h\('div', \{ class: 'se-foot' \}, addBtn\)\)/.test(sle) && /\.se-list \{[^}]*overflow-y: auto/.test(css)
          && /\.se-foot \{[^}]*flex: none/.test(css), '左側清單：搜尋欄在最上方，新增按鈕固定在最下方（不跟著清單捲動）');
        ok(/\.se-pane \{[^}]*scrollbar-gutter: stable/.test(css), '右側編輯區：先留好捲軸的位置，欄位寬度不會跟著變');
        ok(/function entriesEditor[\s\S]*?sideListEditor\(\{[\s\S]*?search: '搜尋條目/.test(ed) && /function openStatusPresetEditor[\s\S]*?sideListEditor\(\{[\s\S]*?addLabel: '新增分類'/.test(ed)
          && /function archiveEditor[\s\S]*?sideListEditor\(\{[\s\S]*?search: '搜尋記憶庫/.test(chatJs), '世界書條目、預設狀態、記憶庫都用左側清單＋右側編輯');
        ok(/class: 'wi-place'/.test(ed) && /\.form \.wi-place \.wi-num \{ width: 170px; \}/.test(css) && /depth\.disabled = pos\.value !== 'at_depth'/.test(ed),
          '世界書條目：插入位置、深度、排序、遞迴設定排成一行；深度只在插入聊天紀錄時可以填');
        ok(/head: h\('div', \{ class: 'wi-head' \},[\s\S]*?'名稱／備註'[\s\S]*?class: 'wi-switches'[\s\S]*?'觸發方式'\), modeSwitch\),\s*enSwitch\)\)/.test(ed)
          && /\.wi-head \{[^}]*flex-wrap: wrap/.test(css) && !/mode-row/.test(ed),
          '世界書條目：名稱／備註、觸發方式、停用／啟用在同一行（按鈕在最右邊），視窗窄時切換鈕自動換行');
        ok(/class: 'row check-row' \},\s*h\('label', \{ class: 'check' \}, bind\(h\('input', \{ type: 'checkbox', checked: e\.selective/.test(ed)
          && /\.form \.row\.check-row \{ display: flex;/.test(css), '世界書條目：選擇性、區分大小寫兩個勾選框靠左排在一起');
        ok(/class: 'form turn-pane'/.test(read('js/world.js')) && /\.turn-pane \{ max-width: 860px; \}/.test(css), '大世界發言分頁：限制寬度，選單和數字欄位不會拉滿整個視窗');
        ok(/\.book-who \{[^}]*width: 180px; flex: none/.test(css) && /\.book-entries \{[^}]*grid-template-columns: repeat\(auto-fill, minmax\(280px, 1fr\)\)/.test(css),
          '大世界世界書分頁：角色名稱欄固定寬度（世界書區塊對齊），條目多欄排列');
        ok(/class: 'mem-core'/.test(chatJs) && /textarea\.mem-core \{ height: max\(240px, calc\(min\(100vh - 32px, 1080px\) - 380px\)\)/.test(css), '核心記憶的內容框填滿記憶視窗的高度');
        ok(/const want = Math\.max\(320,/.test(read('js/core.js')), '左側清單＋右側編輯：最少 320px，1366×768 的小螢幕不會多出外層捲軸');
        ok(/entriesEditor\(wbook, \{ fill: 'page' \}\)/.test(read('js/world.js')) && /'角色內嵌世界書'\), entriesEditor\(book, \{ fill: 'page' \}\)/.test(ed)
          && /function entriesEditor\(book, \{ fill = true \} = \{\}\)/.test(ed)
          && /o\.fill === 'page'\s*\? body\.clientHeight - stuck - 8 - below - padB/.test(core) && /ss\.position === 'sticky'/.test(core)
          && /if \(o\.fill === 'page'\) el\.addEventListener\('wheel'/.test(core),
          '大世界與角色編輯的世界書：整頁高、外層捲動（往下捲先把上方內容捲走），捲到底時貼齊分頁列下方，搜尋欄與條目都看得到');
        ok(!/wi-chip/.test(ed + chatJs + css), '舊的橫向條目標籤已經拿掉');
        const worldJs = read('js/world.js');
        ok(/worldLinkPicker\(worlds, worldIds,/.test(ed) && /world_ids: worldIds \}/.test(ed) && /worldLinkPicker\(lorebooks, worldIds,/.test(worldJs) && /world_ids: \[\.\.\.worldIds\]/.test(worldJs)
          && !/world_id\b(?!s)/.test(ed.replace(/world_id(?=s)/g, '') + worldJs.replace(/world_id(?=s)/g, '')), '角色、大世界：連結全域世界書改成一行的標籤選擇器（可以好幾本）');
        ok(/lnkbook:/.test(worldJs) && /\`lnk:\$\{b\.id\}:\`/.test(worldJs), '大世界：角色連結的每本世界書各自開關，條目用 lnk:<世界書>:<條目>');
        ok(/class: 'wi-search pick-search'/.test(worldJs) && /'pick-member'\)/.test(worldJs) && /\.crop-box\.pick-box\.pick-member \{ width: min\(680px/.test(css), '大世界加入角色：視窗放大，加上搜尋欄');
      }
      // 世界書與大世界一樣
      const wb = (await j('POST', '/api/worlds', { name: '版本世界書', entries: [] })).data;
      const wv = (await j('GET', `/api/worlds/${wb.id}`)).data;
      await j('PUT', `/api/worlds/${wb.id}`, { ...wv, name: '改過', base_ver: wv.ver });
      r = await j('PUT', `/api/worlds/${wb.id}`, { ...wv, name: '舊的', base_ver: wv.ver });
      ok(r.status === 409 && r.data.code === 'card_stale' && (await j('GET', `/api/worlds/${wb.id}`)).data.name === '改過', '世界書：被別處改過時回 409');
      r = await j('GET', `/api/worlds/${wb.id}/export`);
      ok(r.status === 200 && !('ver' in r.data) && !('base_ver' in r.data), '世界書：匯出的檔案不含版本欄位', JSON.stringify(r.data).slice(0, 100));
      await j('DELETE', `/api/worlds/${wb.id}`);
      const bw = (await j('POST', '/api/bigworlds', { data: { name: '版本世界' } })).data;
      const bv = (await j('GET', `/api/bigworlds/${bw.id}`)).data;
      await j('PUT', `/api/bigworlds/${bw.id}`, { data: { name: '改過的世界' }, base_ver: bv.ver });
      r = await j('PUT', `/api/bigworlds/${bw.id}`, { data: { name: '舊畫面' }, base_ver: bv.ver });
      ok(r.status === 409 && r.data.code === 'card_stale' && (await j('GET', `/api/bigworlds/${bw.id}`)).data.name === '改過的世界', '大世界：被別處改過時回 409');
      r = await j('PUT', `/api/bigworlds/${bw.id}`, { data: { name: '覆蓋' }, base_ver: bv.ver, force: true });
      ok(r.status === 200 && r.data.name === '覆蓋', '大世界：仍要覆蓋時照樣存');
      await j('DELETE', `/api/bigworlds/${bw.id}`);

      // 只存一則訊息（編輯、切換版本）；對話檔不縮排
      const sch = (await j('POST', `/api/characters/${cc.id}/chats`, {})).data;
      const sc = (await j('GET', `/api/characters/${cc.id}/chats/${sch.id}`)).data;
      await j('PUT', `/api/characters/${cc.id}/chats/${sch.id}`, { base_ver: sc.msg_ver, messages: [{ role: 'assistant', content: 'A', swipes: ['A', 'B'], swipe_id: 0 }, { role: 'user', content: '嗨' }] });
      const sc2 = (await j('GET', `/api/characters/${cc.id}/chats/${sch.id}`)).data;
      r = await j('PUT', `/api/characters/${cc.id}/chats/${sch.id}/messages/1`, { message: { role: 'user', content: '改過的嗨', npc: '店員' }, base_ver: sc2.msg_ver });
      const sc3 = (await j('GET', `/api/characters/${cc.id}/chats/${sch.id}`)).data;
      ok(r.status === 200 && r.data.msg_ver === sc3.msg_ver && sc3.messages[1].content === '改過的嗨' && sc3.messages[0].content === 'A' && (sc3.npcs || []).includes('店員'),
        '只存一則訊息：其他訊息不動，回傳新的訊息版本，新的 NPC 加進名單', JSON.stringify(r.data));
      r = await j('PUT', `/api/characters/${cc.id}/chats/${sch.id}/messages/0`, { message: { role: 'assistant', content: 'B', swipes: ['A', 'B'], swipe_id: 1 }, base_ver: sc2.msg_ver });
      ok(r.status === 409 && r.data.code === 'stale', '只存一則訊息：別的視窗改過時回 409');
      ok((await j('PUT', `/api/characters/${cc.id}/chats/${sch.id}/messages/9`, { message: { role: 'user', content: 'x' } })).status === 404
        && (await j('PUT', `/api/characters/${cc.id}/chats/${sch.id}/messages/0`, { message: { content: 'x' } })).status === 400, '只存一則訊息：位置不對 404、格式不對 400');
      ok(/saveMessage\(i\)/.test(fs.readFileSync(path.join(PROJ, 'public/js/chat.js'), 'utf8')), '前端：編輯訊息、切換版本只送那一則');
      const find = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) { const f = find(p); if (f) return f; } else if (e.name === sch.id + '.json') return p; } return null; };
      const raw = fs.readFileSync(find(path.join(TD, 'char')), 'utf8');
      ok(!raw.includes('\n') && JSON.parse(raw).messages.length === 2, '對話檔不縮排（整份重寫時少寫三成）');

      // 刪除訊息的復原：在原本的位置留「訊息已刪除」的框，可以放回去
      const durl = `/api/characters/${cc.id}/chats/${sch.id}`;
      const autoWas = (await j('GET', '/api/settings')).data.memory_auto;
      await j('PUT', '/api/settings', { memory_auto: false }); // 先測位置的挪動（不在背景重新整理記憶），自動整理另外測
      const t0 = Date.now() - 100000;
      const six = Array.from({ length: 6 }, (_, k) => ({ role: k % 2 ? 'user' : 'assistant', content: `第${k}則`, time: t0 + k }));
      let dv = (await j('GET', durl)).data;
      await j('PUT', durl, { base_ver: dv.msg_ver, messages: six, memory: '記憶內容', memory_upto: 4, memory_cut: 3 });
      dv = (await j('GET', durl)).data;
      r = await j('POST', `${durl}/messages/1/delete`, { base_ver: dv.msg_ver });
      let dc = r.data.chat;
      ok(r.status === 200 && dc.messages.length === 5 && dc.messages[1].content === '第2則' && dc.deleted?.length === 1 && dc.deleted[0].i === 1 && dc.deleted[0].msgs[0].content === '第1則' && r.data.in_memory,
        '刪除訊息：留下「訊息已刪除」的框（位置、刪掉的內容），提醒已經整理進記憶', JSON.stringify(r.data).slice(0, 300));
      ok(dc.memory_upto === 3 && dc.memory_cut === 2, '刪除一則：記憶進度與壓縮切點只往前移一則（後面整理過的訊息不會再整理一次）', `${dc.memory_upto}/${dc.memory_cut}`);
      r = await j('GET', `${durl}/export?format=jsonl`);
      const md = await (await fetch(B + `${durl}/export?format=md`)).text();
      ok(!md.includes('第1則') && !JSON.stringify(r.data ?? '').includes('第1則'), '刪除的訊息不會出現在匯出的對話裡');
      const br = (await j('POST', `/api/characters/${cc.id}/chats`, { branch_from: sch.id, upto: 4 })).data;
      ok(!('deleted' in br) && br.messages.length === 5, '分支：不帶「訊息已刪除」的框');
      r = await j('POST', `${durl}/deleted/${dc.deleted[0].id}/restore`, { base_ver: dc.msg_ver });
      dc = r.data.chat;
      ok(r.status === 200 && dc.messages.map(m => m.content).join() === six.map(m => m.content).join() && !dc.deleted && dc.memory_upto === 4 && dc.memory_cut === 3 && !r.data.gap,
        '還原（之後沒有新訊息）：放回原本的位置，記憶進度與切點加回去', JSON.stringify(r.data).slice(0, 300));
      // 刪掉最後一則（在記憶進度上）、之後又有新訊息：要選怎麼處理新訊息
      r = await j('POST', `${durl}/messages/3/delete`, { base_ver: dc.msg_ver, all: true });
      dc = r.data.chat;
      ok(dc.messages.length === 3 && !dc.deleted[0].msgs && dc.deleted[0].n === 3 && typeof dc.deleted[0].trash === 'string' && dc.deleted[0].head?.content === '第3則'
        && dc.memory_upto === 3 && dc.memory_cut === 3, '刪除此則及之後：框只記則數與垃圾桶的位置（訊息不存在對話檔裡），記憶進度退回刪除的位置', `${dc.memory_upto}/${dc.memory_cut}`);
      const did = dc.deleted[0].id;
      await j('PUT', durl, { base_ver: dc.msg_ver, messages: [...dc.messages, { role: 'user', content: '新的訊息', time: Date.now() + 5000 }] });
      dv = (await j('GET', durl)).data;
      r = await j('POST', `${durl}/deleted/${did}/restore`, { base_ver: dv.msg_ver });
      ok(r.status === 409 && r.data.code === 'newer' && /又有 1 則訊息/.test(r.data.error), '還原：刪除之後有新訊息時，沒指定怎麼處理就不動', JSON.stringify(r.data));
      r = await j('POST', `${durl}/deleted/${did}/restore`, { base_ver: dv.msg_ver, mode: 'branch' });
      dc = r.data.chat;
      const brc = r.data.branch && (await j('GET', `/api/characters/${cc.id}/chats/${r.data.branch}`)).data;
      ok(r.status === 200 && dc.messages.length === 6 && !dc.messages.some(m => m.content === '新的訊息') && brc?.messages.at(-1).content === '新的訊息' && !('deleted' in brc) && dc.memory_upto === 4 && dc.memory_cut === 3,
        '還原（存成分支）：目前的對話另存分支，這裡回到刪除當時；剛好在記憶進度上的也算回已整理', JSON.stringify(r.data).slice(0, 200));
      r = await j('POST', `${durl}/messages/5/delete`, { base_ver: dc.msg_ver });
      dc = r.data.chat;
      await j('PUT', durl, { base_ver: dc.msg_ver, messages: [...dc.messages, { role: 'user', content: '又一則', time: Date.now() + 5000 }] });
      dv = (await j('GET', durl)).data;
      r = await j('POST', `${durl}/deleted/${dv.deleted[0].id}/restore`, { base_ver: dv.msg_ver, mode: 'drop' });
      ok(r.status === 200 && r.data.chat.messages.length === 6 && r.data.chat.messages[5].content === '第5則' && !r.data.branch, '還原（刪除之後的新訊息）：新訊息刪掉，放回刪除的訊息');
      dc = r.data.chat;
      // 一次刪好幾則、垃圾桶裡的那份被清掉了：還原時回 410，對話不動
      {
        const fsz = () => fs.statSync(find(path.join(TD, 'char'))).size;
        dc = (await j('POST', `${durl}/messages/2/delete`, { base_ver: dc.msg_ver, all: true })).data.chat;
        const tr = (await j('GET', '/api/trash')).data.items.find(x => x.id === dc.deleted.at(-1).trash);
        ok(tr && tr.messages === 6 && fsz() < 2000, '一次刪好幾則：刪除前的對話在垃圾桶，對話檔不存刪掉的訊息', JSON.stringify(tr));
        await j('DELETE', `/api/trash/chats/${encodeURIComponent(tr.name)}`);
        r = await j('POST', `${durl}/deleted/${dc.deleted.at(-1).id}/restore`, { base_ver: dc.msg_ver });
        const still = (await j('GET', durl)).data;
        ok(r.status === 410 && /垃圾桶/.test(r.data.error) && still.messages.length === 2 && still.deleted.length === dc.deleted.length,
          '垃圾桶裡的那份清掉了：還原失敗、對話不動（框還在，可以關掉）', r.data.error);
        dc = (await j('PUT', durl, { base_ver: still.msg_ver, messages: [...still.messages, ...six.slice(2)] })).data;
      }
      // 每段對話只留最近 10 筆
      for (let k = 0; k < 12; k++) {
        if (dc.messages.length < 2) { await j('PUT', durl, { base_ver: dc.msg_ver, messages: [...dc.messages, ...six] }); dc = (await j('GET', durl)).data; }
        dc = (await j('POST', `${durl}/messages/0/delete`, { base_ver: dc.msg_ver })).data.chat;
      }
      ok(dc.deleted.length === 10, '「訊息已刪除」的框每段對話只留最近 10 筆', dc.deleted.length);
      // 關掉框：不留了，對話清單的順序不變（不算對話有變動）
      const upd = dc.updated;
      r = await j('DELETE', `${durl}/deleted/${dc.deleted[0].id}`);
      const afterX = (await j('GET', durl)).data;
      ok(r.status === 200 && r.data.deleted.length === 9 && afterX.deleted.length === 9 && afterX.updated === upd, '關掉「訊息已刪除」的框：拿掉這筆，對話的更新時間不變');
      r = await j('PUT', durl, { base_ver: afterX.msg_ver, messages: [], snapshot: 'clear' });
      ok(r.status === 200 && !('deleted' in r.data), '清空聊天：「訊息已刪除」的框一起清掉');

      // 刪掉已經整理進記憶的訊息：背景從頭重新整理到原本的進度（舊的記憶留成上一版）
      await j('PUT', '/api/settings', { memory_auto: true });
      const memDone = async () => { for (let k = 0; k < 60 && (await j('GET', '/api/chats')).data.find(x => x.id === sch.id)?.memory_updating; k++) await new Promise(res => setTimeout(res, 100)); return (await j('GET', durl)).data; };
      dv = (await j('GET', durl)).data;
      await j('PUT', durl, { base_ver: dv.msg_ver, messages: six, memory: '舊記憶', memory_upto: 4, memory_cut: 3 });
      dv = (await j('GET', durl)).data;
      r = await j('POST', `${durl}/messages/1/delete`, { base_ver: dv.msg_ver });
      ok(r.status === 200 && r.data.memory_updating === true, '刪掉整理過的訊息：自動在背景重新整理記憶', JSON.stringify(r.data).slice(-120));
      dc = await memDone();
      const memReq = JSON.stringify(lastReq().messages);
      ok(dc.memory && dc.memory !== '舊記憶' && dc.memory_prev?.text === '舊記憶' && dc.memory_upto === 3 && dc.memory_cut === 2 && dc.deleted[0].mem === 0 && !dc.memory_partial,
        '重新整理完成：舊記憶留成上一版，進度回到原本的位置，框標成「不在記憶裡」', JSON.stringify({ m: dc.memory, u: dc.memory_upto, c: dc.memory_cut, d: dc.deleted?.[0]?.mem }));
      ok(memReq.includes('第3則') && !memReq.includes('第1則') && !memReq.includes('第4則'), '重新整理只送剩下的、原本整理到的訊息（刪掉的不送、還沒整理的不送）', memReq.slice(0, 200));
      r = await j('POST', `${durl}/deleted/${dc.deleted[0].id}/restore`, { base_ver: dc.msg_ver });
      ok(r.status === 200 && r.data.memory_updating === true && r.data.chat.memory_upto === 4, '還原記憶裡沒有的訊息：進度挪回去，並自動重新整理', JSON.stringify(r.data).slice(-150));
      dc = await memDone();
      ok(JSON.stringify(lastReq().messages).includes('第1則') && dc.memory_upto === 4, '還原後重新整理：放回的訊息也整理進記憶');
      // 整理過的訊息全刪了：記憶清空（原本的留成上一版）
      await j('PUT', durl, { base_ver: dc.msg_ver, memory: '只記了第一則', memory_upto: 1, memory_cut: 0 });
      dc = (await j('GET', durl)).data;
      r = await j('POST', `${durl}/messages/0/delete`, { base_ver: dc.msg_ver });
      ok(r.data.memory_cleared && r.data.chat.memory === '' && r.data.chat.memory_prev?.text === '只記了第一則', '整理過的訊息全刪了：記憶清空，原本的留成上一版', JSON.stringify(r.data).slice(-150));
      // 按「還原」：清掉的記憶跟著訊息一起換回來（不用重新整理，也不會只剩在「上一版」裡）
      {
        const box = r.data.chat.deleted.at(-1);
        const calls0 = (await j('GET', durl)).data.usage?.calls || 0;
        r = await j('POST', `${durl}/deleted/${box.id}/restore`, { base_ver: r.data.chat.msg_ver });
        const c = r.data.chat;
        ok(r.status === 200 && r.data.memory_restored === true && !r.data.memory_updating && c.memory === '只記了第一則' && c.memory_upto === 1
          && c.messages[0].content === dc.messages[0].content && !c.memory_prev, '還原清空記憶的那次刪除：記憶也換回來', JSON.stringify({ s: r.status, mr: r.data.memory_restored, m: c.memory, u: c.memory_upto, p: c.memory_prev }));
        ok(((await j('GET', durl)).data.usage?.calls || 0) === calls0, '換回記憶不用呼叫 API');
        // 記憶在刪除之後又有新內容：還原時不蓋掉
        dc = (await j('GET', durl)).data;
        r = await j('POST', `${durl}/messages/0/delete`, { base_ver: dc.msg_ver });
        const box2 = r.data.chat.deleted.at(-1);
        await j('PUT', durl, { base_ver: r.data.chat.msg_ver, memory: '之後自己寫的記憶' });
        dc = (await j('GET', durl)).data;
        r = await j('POST', `${durl}/deleted/${box2.id}/restore`, { base_ver: dc.msg_ver });
        ok(r.status === 200 && !r.data.memory_restored && r.data.chat.memory === '之後自己寫的記憶', '刪除之後又寫了新記憶：還原訊息時不蓋掉', JSON.stringify({ m: r.data.chat.memory, mr: r.data.memory_restored }));
      }
      // 編輯已經整理進記憶的訊息：當下只提醒，記憶不動；下次生成完成後才從頭重新整理
      dc = (await j('GET', durl)).data;
      await j('PUT', durl, { base_ver: dc.msg_ver, messages: six, memory: '編輯前的記憶', memory_upto: 4, memory_cut: 0 });
      dc = (await j('GET', durl)).data;
      r = await j('PUT', `${durl}/messages/5`, { message: { ...dc.messages[5], content: '改了沒整理的' }, base_ver: dc.msg_ver });
      ok(r.status === 200 && r.data.memory_stale === false && !(await j('GET', durl)).data.memory_stale, '編輯還沒整理進記憶的訊息：不用重新整理');
      dc = (await j('GET', durl)).data;
      r = await j('PUT', `${durl}/messages/1`, { message: { ...dc.messages[1], content: '第1則（改過 EDITMEM）' }, base_ver: dc.msg_ver });
      dc = (await j('GET', durl)).data;
      ok(r.status === 200 && r.data.memory_stale === true && r.data.memory_later === true && dc.memory_stale === true && dc.memory === '編輯前的記憶' && !dc.memory_updating,
        '編輯整理過的訊息：記憶先不動，記下「待重新整理」', JSON.stringify(r.data));
      const evE = await gen({ char_id: cc.id, chat_id: sch.id, mode: 'normal', user_message: '編輯後送出' });
      ok(evE.find(e => e.type === 'done')?.memory_updating === true, '下次生成完成後：在背景重新整理記憶', JSON.stringify(evE.find(e => e.type === 'done') || evE.at(-1)).slice(0, 150));
      dc = await memDone();
      ok(!dc.memory_stale && dc.memory !== '編輯前的記憶' && dc.memory_prev?.text === '編輯前的記憶' && dc.memory_upto === 4 && JSON.stringify(lastReq().messages).includes('EDITMEM'),
        '重新整理用的是改過的內容，整理完拿掉「待重新整理」', JSON.stringify({ s: dc.memory_stale, m: dc.memory, u: dc.memory_upto }));
      // 手動改記憶：以你寫的為準，不再自動重新整理
      r = await j('PUT', `${durl}/messages/1`, { message: { ...dc.messages[1], content: '再改一次' }, base_ver: dc.msg_ver });
      r = await j('PUT', durl, { memory: '我自己寫的記憶' });
      ok(!r.data.memory_stale, '手動修改記憶：拿掉「待重新整理」');
      await j('PUT', '/api/settings', { memory_auto: autoWas });
      // 編輯紀錄：只留最初版與最後送出的版本，編輯過的訊息有「還原」按鈕切換
      const cj = fs.readFileSync(path.join(PROJ, 'public/js/chat.js'), 'utf8');
      ok(/function setEdited/.test(cj) && /toggleEdited\(i\)/.test(cj) && /deletedAt\(i\)/.test(cj) && /存成分支並還原/.test(cj), '前端：編輯過的訊息可以切換最初版，刪除的位置有可以還原的框');
      ok(!/[^.]deleted\b/.test(fs.readFileSync(path.join(PROJ, 'lib/prompt.js'), 'utf8')), '「訊息已刪除」的框不會送給 AI（組提示詞不讀它）');

      // 大世界：第一輪整輪刪掉、從玩家的訊息重新生成時，不能沿用被刪掉那一輪留下的在場名單（有人離場就只會安排一位）
      const { restorePresent } = require(path.join(PROJ, 'lib/turns.js'));
      const rp = { messages: [{ role: 'assistant', content: '開場', greeting: true }, { role: 'user', content: '大家好' }], present: ['roa'] };
      restorePresent(rp, false);
      ok(rp.present === null, '在場角色：只剩開場白與玩家的訊息時回到「還不知道」，由導演重新判斷');
      const rp2 = { messages: [{ role: 'assistant', content: '舊回應', speaker: 'roa' }, { role: 'user', content: '嗨' }], present: ['roa'] };
      restorePresent(rp2, false);
      ok(rp2.present?.[0] === 'roa', '在場角色：舊對話（角色訊息沒有記錄）維持原本的名單');
      const rp3 = { messages: [{ role: 'assistant', content: '開場', greeting: true }, { role: 'user', content: 'a' }, { role: 'assistant', content: 'b', speaker: 'roa', present_after: ['roa', 'edi'] }, { role: 'user', content: 'c' }], present: ['roa'] };
      restorePresent(rp3, false);
      ok(rp3.present?.length === 2, '在場角色：刪掉後面幾輪時回到剩下的最後一則角色訊息當時');
      // 版面：對話區先留好捲軸的位置；狀態欄的圖片框不會因為換表情而在 3:4 和 16:9 之間跳
      ok(/#messages \{[^}]*scrollbar-gutter: stable/.test(fs.readFileSync(path.join(PROJ, 'public/style.css'), 'utf8')), '對話區先留好捲軸的位置（出現捲軸時對話框不會變窄）');
      ok(/classList\.toggle\('wide', !!\(/.test(cj), '狀態欄圖片框：wide 一定給 true／false（undefined 會變成來回切換）');
      await j('DELETE', `/api/characters/${cc.id}`);
    }

    // 封面：會動的圖片（GIF、WebP、APNG）在瀏覽器轉成 APNG，角色與大世界的封面都用
    {
      const core = fs.readFileSync(path.join(PROJ, 'public/js/core.js'), 'utf8');
      ok(/ImageDecoder/.test(core) && /pngChunk\('acTL'/.test(core) && /pngChunk\('fdAT'/.test(core)
        && /pickImage\(900, \{ cover: true \}\)/.test(fs.readFileSync(path.join(PROJ, 'public/js/editors.js'), 'utf8'))
        && /pickImage\(1280, \{ cover: true \}\)/.test(fs.readFileSync(path.join(PROJ, 'public/js/world.js'), 'utf8')),
      '封面：會動的圖片轉成 APNG（角色、大世界的封面都用）');
      // APNG 是合法的 PNG：寫進角色資料時動畫的 chunk 原樣保留
      const pngLib = require(path.join(PROJ, 'lib/png.js'));
      const base = pngLib.solidPng(4, 4, [9, 9, 9]);
      const chunks = []; for (let o = 8; o < base.length;) { const len = base.readUInt32BE(o); chunks.push(base.subarray(o, o + 12 + len)); o += 12 + len; }
      const mk = (type, data) => { const b = Buffer.alloc(12 + data.length); b.writeUInt32BE(data.length); b.write(type, 4, 'latin1'); data.copy(b, 8); b.writeUInt32BE(0, 8 + data.length); return b; };
      const apng = Buffer.concat([base.subarray(0, 8), chunks[0], mk('acTL', Buffer.from([0, 0, 0, 1, 0, 0, 0, 0])), ...chunks.slice(1)]);
      const card = pngLib.embedCard(apng, { spec: 'chara_card_v2', data: { name: 'A' } });
      ok(card.includes(Buffer.from('acTL')) && pngLib.extractCard(card).data.name === 'A', '角色卡寫進 APNG 封面：動畫的 chunk 保留、角色資料讀得回來');
    }
    // 開發用的預覽設定不能用 8000 與真正的 userdata/
    const launch = JSON.parse(fs.readFileSync(path.join(PROJ, '.claude/launch.json'), 'utf8'));
    const pv = fs.readFileSync(path.join(PROJ, 'tools/preview.js'), 'utf8');
    ok(launch.configurations.every(cf => cf.port !== 8000) && /TAVERN_DATA_DIR/.test(pv) && /TAVERN_CONFIG/.test(pv) && /8123/.test(pv)
      && /os'\)\.tmpdir\(\)/.test(pv) && !/'data', 'preview'/.test(pv), '預覽設定：用 8123 與暫存資料夾（不寫進專案的 data/）');
  }

  // ===== 輔助模型：導演、整理記憶、整理角色卡規則改用另一個模型設定檔（自己的位址、金鑰、模型） =====
  {
    const callsFile = path.join(LOGDIR, 'calls.log');
    const calls = () => (fs.existsSync(callsFile) ? fs.readFileSync(callsFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
    const callsSince = n => calls().slice(n);
    const isAux = c => c.url.startsWith('/aux/') && c.auth === 'Bearer KEY_AUX' && c.model === 'mock-aux';
    const isMain = c => c.url === '/v1/chat/completions' && c.model === 'mock-a' && c.auth !== 'Bearer KEY_AUX';
    await j('PUT', '/api/settings', { provider: 'openai', openai: { base_url: MOCK + '/v1', model: 'mock-a' }, memory_enabled: true, memory_auto: false, archive_enabled: true });
    const mainId = (await j('GET', '/api/profiles')).data.active;
    // 建立設定檔會切換過去：建好再切回主模型
    const mkProf = async (name, fields, key) => {
      const pid = (await j('POST', '/api/profiles', { name, fields: { retry_max: 0, ...fields }, key })).data.id;
      await j('POST', `/api/profiles/${mainId}/apply`);
      return pid;
    };
    const auxId = await mkProf('快速', { provider: 'openai', openai: { base_url: MOCK + '/aux/v1', model: 'mock-aux' }, max_tokens: 2000, context_tokens: 9000 }, 'KEY_AUX');
    const downId = await mkProf('會壞', { provider: 'openai', openai: { base_url: MOCK + '/aux/v1', model: 'down' } }, 'KEY_AUX');
    const nokeyId = await mkProf('沒金鑰', { provider: 'anthropic', anthropic: { model: 'claude-haiku-5-5' } }, '');
    let st = (await j('GET', '/api/settings')).data.settings;
    ok(st.active_profile === mainId && st.openai.model === 'mock-a' && st.aux_profile === '' && st.aux_director && st.aux_memory && !st.aux_organize && st.aux_fallback,
      '輔助模型：預設不使用，勾選導演與整理記憶、失敗時改用主模型', JSON.stringify({ a: st.active_profile === mainId, m: st.openai.model, ap: st.aux_profile }));
    r = await j('PUT', '/api/settings', { aux_profile: 'nope' });
    ok(r.status === 400, '輔助模型：不存在的設定檔被拒絕', r.status);
    r = await j('PUT', '/api/settings', { aux_memory: 'yes' });
    ok(r.status === 400, '輔助模型：勾選欄位要是 true／false', r.status);
    r = await j('PUT', '/api/settings', { aux_profile: auxId });
    ok(r.status === 200 && r.data.settings.aux_profile === auxId, '輔助模型：選好設定檔');
    // 切換主模型的設定檔不會改到輔助模型（不存進設定檔）
    await j('POST', `/api/profiles/${downId}/apply`); await j('POST', `/api/profiles/${mainId}/apply`);
    st = (await j('GET', '/api/settings')).data.settings;
    ok(st.aux_profile === auxId && st.openai.model === 'mock-a' && !(st.profiles.find(p => p.id === mainId) || {}).aux_profile, '輔助模型：切換主模型的設定檔不會改到它', JSON.stringify({ ap: st.aux_profile }));

    // 導演交給輔助模型，角色照樣用主模型
    const auxChar = (await j('POST', '/api/characters', { data: { name: '輔助測試', first_mes: '你好' } })).data;
    const aw = (await j('POST', '/api/bigworlds', { data: { name: '輔助模型鎮', turn_mode: 'turns', max_replies: 1, members: [{ id: auxChar.id }] } })).data;
    const akey = 'world-' + aw.id;
    const achat = (await j('POST', `/api/characters/${akey}/chats`, {})).data;
    let n0 = calls().length;
    await gen({ char_id: akey, chat_id: achat.id, mode: 'normal', user_message: '開始吧' });
    let cs = callsSince(n0);
    const dirCall = cs.find(c => c.last.includes('[導演指示'));
    const spkCall = cs.find(c => !c.last.includes('[導演指示'));
    ok(dirCall && isAux(dirCall) && spkCall && isMain(spkCall), '輔助模型：導演用輔助模型（自己的位址與金鑰），角色用主模型', JSON.stringify(cs.map(c => [c.url, c.model, c.auth])));
    // 不勾導演：導演也用主模型
    await j('PUT', '/api/settings', { aux_director: false });
    n0 = calls().length;
    await gen({ char_id: akey, chat_id: achat.id, mode: 'normal', user_message: '繼續' });
    cs = callsSince(n0);
    ok(cs.length >= 2 && cs.every(isMain), '輔助模型：沒勾導演時，導演用主模型', JSON.stringify(cs.map(c => [c.url, c.model])));
    await j('PUT', '/api/settings', { aux_director: true });

    // 整理記憶交給輔助模型
    const mk = k => Array.from({ length: 6 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `輔助記憶 ${k} ${i}`, time: 5000 + i }));
    const mchat = (await j('POST', `/api/characters/${auxChar.id}/chats`, {})).data.id;
    const murl = `/api/characters/${auxChar.id}/chats/${mchat}`;
    await j('PUT', murl, { messages: mk('a'), memory: '', memory_upto: 0 });
    n0 = calls().length;
    let mr = await j('POST', murl + '/memory', {});
    cs = callsSince(n0);
    ok(mr.status === 200 && mr.data.memory_upto === 6 && cs.length === 1 && isAux(cs[0]) && cs[0].last.includes('[目前的記憶]'),
      '輔助模型：整理記憶用輔助模型', JSON.stringify({ s: mr.status, upto: mr.data.memory_upto, cs: cs.map(c => [c.url, c.model]) }));
    // 輔助模型出錯：改用主模型再整理一次
    await j('PUT', '/api/settings', { aux_profile: downId });
    await j('PUT', murl, { messages: mk('b'), memory: '', memory_upto: 0 });
    n0 = calls().length;
    mr = await j('POST', murl + '/memory', {});
    cs = callsSince(n0);
    ok(mr.status === 200 && mr.data.memory_upto === 6 && cs.length === 2 && cs[0].model === 'down' && cs[0].url.startsWith('/aux/') && isMain(cs[1]),
      '輔助模型出錯：改用主模型再整理一次', JSON.stringify({ s: mr.status, cs: cs.map(c => [c.url, c.model]) }));
    // 剛失敗過：等待時間內直接用主模型（不再每次先等輔助模型失敗一次）
    await j('PUT', murl, { messages: mk('b2'), memory: '', memory_upto: 0 });
    n0 = calls().length;
    mr = await j('POST', murl + '/memory', {});
    cs = callsSince(n0);
    ok(mr.status === 200 && cs.length === 1 && isMain(cs[0]), '輔助模型剛失敗過：之後幾分鐘直接用主模型，不再每次先等它失敗', JSON.stringify(cs.map(c => [c.url, c.model])));
    // 會改用主模型時，輔助模型不自己重試（設定檔的自動重試是 2 次也一樣，不用多等 2、4 秒）；改設定會清掉等待時間
    const down2 = await mkProf('會壞2', { retry_max: 2, provider: 'openai', openai: { base_url: MOCK + '/aux/v1', model: 'down' } }, 'KEY_AUX');
    await j('PUT', '/api/settings', { aux_profile: down2 });
    await j('PUT', murl, { messages: mk('b3'), memory: '', memory_upto: 0 });
    n0 = calls().length;
    const tAux = Date.now();
    mr = await j('POST', murl + '/memory', {});
    cs = callsSince(n0);
    ok(mr.status === 200 && cs.length === 2 && cs[0].model === 'down' && isMain(cs[1]) && Date.now() - tAux < 1800,
      '輔助模型出錯會改用主模型時不自己重試；改了設定馬上再試輔助模型', JSON.stringify({ ms: Date.now() - tAux, cs: cs.map(c => [c.url, c.model]) }));
    await j('PUT', '/api/settings', { aux_profile: downId });
    await j('DELETE', `/api/profiles/${down2}`);
    // 關閉「改用主模型」：直接回報錯誤，錯誤訊息寫出是哪個輔助模型
    await j('PUT', '/api/settings', { aux_fallback: false });
    await j('PUT', murl, { messages: mk('c'), memory: '', memory_upto: 0 });
    n0 = calls().length;
    mr = await j('POST', murl + '/memory', {});
    cs = callsSince(n0);
    ok(mr.status >= 400 && /輔助模型「會壞」/.test(mr.data.error) && cs.length === 1 && (await j('GET', murl)).data.memory_upto === 0,
      '輔助模型出錯而且不改用主模型：回報錯誤（寫出設定檔名稱），記憶不動', JSON.stringify({ s: mr.status, e: mr.data.error, n: cs.length }));
    await j('PUT', '/api/settings', { aux_fallback: true, aux_profile: auxId, aux_memory: false });
    await j('PUT', murl, { messages: mk('d'), memory: '', memory_upto: 0 });
    n0 = calls().length;
    mr = await j('POST', murl + '/memory', {});
    cs = callsSince(n0);
    ok(mr.status === 200 && cs.length === 1 && isMain(cs[0]), '輔助模型：沒勾整理記憶時用主模型', JSON.stringify(cs.map(c => [c.url, c.model])));
    await j('PUT', '/api/settings', { aux_memory: true });
    // 選的就是使用中的設定檔：等於跟主模型相同
    await j('PUT', '/api/settings', { aux_profile: mainId });
    await j('PUT', murl, { messages: mk('e'), memory: '', memory_upto: 0 });
    n0 = calls().length;
    mr = await j('POST', murl + '/memory', {});
    cs = callsSince(n0);
    ok(mr.status === 200 && cs.length === 1 && isMain(cs[0]), '輔助模型：選的是使用中的設定檔時，就用主模型', JSON.stringify(cs.map(c => [c.url, c.model])));

    // 整理角色卡規則：預設不交給輔助模型；勾選後用輔助模型
    const orgBody = (extra = {}) => ({ world_prompt: '', members: [{ id: auxChar.id, sys_mode: 'custom', sys_custom: '輔助規則' }], ...extra });
    await j('PUT', '/api/settings', { aux_profile: auxId });
    r = await j('POST', '/api/bigworlds/organize-rules', orgBody({ estimate_only: true }));
    ok(r.data.model === 'mock-a' && !r.data.aux, '整理角色卡規則：預設用主模型', JSON.stringify(r.data));
    await j('PUT', '/api/settings', { aux_organize: true });
    r = await j('POST', '/api/bigworlds/organize-rules', orgBody({ estimate_only: true }));
    ok(r.data.problem === '' && r.data.model === 'mock-aux' && r.data.aux === '快速', '整理角色卡規則：勾選後預估顯示輔助模型', JSON.stringify(r.data));
    n0 = calls().length;
    r = await j('POST', '/api/bigworlds/organize-rules', orgBody());
    cs = callsSince(n0);
    ok(r.status === 200 && cs.length === 1 && isAux(cs[0]), '整理角色卡規則：用輔助模型呼叫', JSON.stringify({ s: r.status, cs: cs.map(c => [c.url, c.model]) }));
    // 輔助模型沒有金鑰：有開「改用主模型」就直接用主模型；沒開就回報是輔助模型沒設定好
    await j('PUT', '/api/settings', { aux_profile: nokeyId });
    r = await j('POST', '/api/bigworlds/organize-rules', orgBody({ estimate_only: true }));
    ok(r.data.problem === '' && r.data.model === 'mock-a' && !r.data.aux, '整理角色卡規則：輔助模型沒有金鑰時改用主模型', JSON.stringify(r.data));
    await j('PUT', '/api/settings', { aux_fallback: false });
    r = await j('POST', '/api/bigworlds/organize-rules', orgBody({ estimate_only: true }));
    ok(/輔助模型「沒金鑰」尚未設定 API 金鑰/.test(r.data.problem), '整理角色卡規則：輔助模型沒有金鑰、也不改用主模型時回報原因', JSON.stringify(r.data));
    await j('PUT', '/api/settings', { aux_fallback: true, aux_organize: false });

    // 刪掉輔助模型用的設定檔：改回「不使用」
    await j('PUT', '/api/settings', { aux_profile: auxId });
    await j('DELETE', `/api/profiles/${auxId}`);
    st = (await j('GET', '/api/settings')).data.settings;
    ok(st.aux_profile === '' && st.active_profile === mainId, '刪掉輔助模型用的設定檔：輔助模型改回不使用', JSON.stringify({ ap: st.aux_profile }));
    for (const pid of [downId, nokeyId]) await j('DELETE', `/api/profiles/${pid}`);
    await j('DELETE', `/api/bigworlds/${aw.id}`);
    await j('DELETE', `/api/characters/${auxChar.id}`);

    // 設定頁：輔助模型由「儲存設定」存，不放進模型設定檔的欄位
    const sj = fs.readFileSync(path.join(PROJ, 'public/js/settings.js'), 'utf8');
    const profFields = src => /const PROFILE_FIELDS = \[([^\]]*)\]/.exec(src)[1];
    ok(/aux_profile: f\.aux_profile\.value/.test(sj) && !/aux_/.test(profFields(sj)) && !/aux_/.test(profFields(fs.readFileSync(path.join(PROJ, 'lib/storage.js'), 'utf8'))),
      '設定頁：輔助模型存成全域設定（不在模型設定檔的欄位裡）');
  }

  // ===== 記憶狀態：自動從頭整理量很大時不自動進行、失敗紀錄、只整理近期的起點、最初版跟著換名字 =====
  {
    const callsFile = path.join(LOGDIR, 'calls.log');
    const nCalls = () => (fs.existsSync(callsFile) ? fs.readFileSync(callsFile, 'utf8').split('\n').filter(Boolean).length : 0);
    const before = (await j('GET', '/api/settings')).data.settings;
    await j('PUT', '/api/settings', { provider: 'openai', openai: { base_url: MOCK + '/v1', model: 'mock-a' }, memory_enabled: true, memory_auto: true, aux_profile: '' });
    const ch = (await j('POST', '/api/characters', { data: { name: '記憶狀態', first_mes: '開場' } })).data;
    const newChat = async () => { const c = (await j('POST', `/api/characters/${ch.id}/chats`, {})).data; return `/api/characters/${ch.id}/chats/${c.id}`; };
    const long = Array.from({ length: 40 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `長訊息${i}：` + '劇情'.repeat(150), time: 9000 + i }));

    // 很長的對話（上下文又小，從頭整理要分很多段）：刪掉整理過的訊息時不自動花錢從頭整理，記成「待更新」
    const url = await newChat();
    await j('PUT', url, { messages: long, memory: '舊的記憶', memory_upto: 40, context_tokens: 2000, max_tokens: 200 });
    let n0 = nCalls();
    let r = await j('POST', `${url}/messages/3/delete`, {});
    let cur = (await j('GET', url)).data;
    ok(r.status === 200 && r.data.memory_ask === true && !r.data.memory_updating && r.data.chat.memory_stale === true && cur.memory === '舊的記憶' && cur.memory_stale === true && nCalls() === n0,
      '記憶：刪掉整理過的訊息、從頭整理要呼叫很多次時不自動進行，記成「待更新」', JSON.stringify({ s: r.status, ask: r.data.memory_ask, upd: r.data.memory_updating, calls: nCalls() - n0 }));
    ok(cur.memory_updating === false && (await j('GET', `${url}/memory-status`)).data.updating === false, '記憶狀態：打開對話與輪詢都會說有沒有在背景整理');
    // 一次刪好幾則：刪除前的完整對話留在垃圾桶，存成不縮排的格式
    r = await j('POST', `${url}/messages/30/delete`, { all: true });
    const tid = (r.data.chat.deleted || []).find(d => d.trash)?.trash;
    const tdir = path.join(TD, 'trash', 'chats');
    const tf = tid && fs.readdirSync(tdir).find(f => f.startsWith(tid) && f.endsWith('.json') && !f.endsWith('.trash.json'));
    ok(tf && !fs.readFileSync(path.join(tdir, tf), 'utf8').includes('\n'), '垃圾桶裡的對話副本不縮排（和對話檔一樣，長對話省三成空間）', tf);

    // 整理失敗：原因記在對話裡（記憶狀態指示顯示），下次成功就拿掉
    const url2 = await newChat();
    await j('PUT', url2, { messages: long.slice(0, 4), memory: '', memory_upto: 0 });
    await j('PUT', '/api/settings', { openai: { model: 'down' }, retry_max: 0 });
    r = await j('POST', url2 + '/memory', {});
    cur = (await j('GET', url2)).data;
    ok(r.status >= 400 && typeof cur.memory_error?.message === 'string' && cur.memory_error.message && cur.memory_error.time > 0 && cur.memory_upto === 0,
      '記憶：整理失敗時把原因記在對話裡（記憶狀態指示用）', JSON.stringify(cur.memory_error));
    await j('PUT', '/api/settings', { openai: { model: 'mock-a' }, retry_max: before.retry_max ?? 2 });
    r = await j('POST', url2 + '/memory', {});
    ok(r.status === 200 && r.data.memory_upto === 4 && !('memory_error' in r.data), '記憶：下次整理成功就拿掉失敗紀錄', JSON.stringify({ s: r.status, e: r.data.memory_error }));
    const srv = fs.readFileSync(path.join(PROJ, 'server.js'), 'utf8');
    ok(/summarizeChat\(charId, chatId, \{ full, until, start \}\)/.test(srv), '記憶：只整理近期排在背景整理後面時，起點一起帶過去（不會變成全部整理）');

    // 編輯過的訊息：換名字時「最初版」一起換；「繼續」接著寫之後拿掉最初版（接不上新寫的部分）
    const url3 = await newChat();
    await j('PUT', url3, { user_name: '舊名', messages: [{ role: 'user', content: '我是舊名', time: 1 },
      { role: 'assistant', content: '舊名你好', swipes: ['舊名你好'], swipe_id: 0, time: 2, edits: { 0: { other: '舊名，歡迎' } } }] });
    r = await j('PUT', url3, { user_name: '新名', rename_user: { from: '舊名', to: '新名', edits: [{ i: 1, at: 0 }] } });
    const m1 = r.data.messages?.[1];
    ok(m1?.content === '新名你好' && m1.edits?.[0]?.other === '新名，歡迎' && r.data.messages[0].content === '我是舊名', '換名字：編輯過的訊息的最初版也一起換', JSON.stringify(m1));
    await gen({ char_id: ch.id, chat_id: url3.split('/').pop(), mode: 'continue' });
    cur = (await j('GET', url3)).data;
    ok(cur.messages[1].content.startsWith('新名你好') && cur.messages[1].content.length > 4 && !cur.messages[1].edits, '繼續接著寫之後：拿掉這個版本的最初版', JSON.stringify(cur.messages[1].edits));

    // 記憶庫預留的空間：上下文小時最多上下文長度的 1/10
    const P = require(path.join(PROJ, 'lib/prompt.js'));
    const bigArc = Array.from({ length: 10 }, (_, i) => ({ id: 'z' + i, title: 'T' + i, keys: ['甲'], content: '內容'.repeat(200), from: 0, to: 1 }));
    const arcSet = ctx => ({ memory_enabled: true, archive_enabled: true, archive_tokens: 1500, archive_scan: 4, context_tokens: ctx, max_tokens: 100 });
    const small = P.buildPrompt({ card: { name: 'A' }, history: [{ role: 'user', content: '甲', idx: 5 }], settings: arcSet(8000), books: [], memory: 'm', archive: bigArc });
    const large = P.buildPrompt({ card: { name: 'A' }, history: [{ role: 'user', content: '甲', idx: 5 }], settings: arcSet(64000), books: [], memory: 'm', archive: bigArc });
    ok(small.info.archive_reserve === 800 && large.info.archive_reserve === 1500, '記憶庫：上下文小時最多預留上下文長度的 1/10', `${small.info.archive_reserve} / ${large.info.archive_reserve}`);

    // 開啟 userdata 資料夾：開的是玩家資料夾（測試不真的開）；設定回傳是不是這台電腦
    r = await j('POST', '/api/open-data-folder');
    ok(r.status === 200 && path.resolve(r.data.path) === path.resolve(TD) && r.data.opened === false, '開啟 userdata 資料夾：開的是玩家資料夾（測試時回報沒有真的開）', JSON.stringify(r.data));
    // 檔案總管不能用 windowsHide：它會把資料夾視窗也藏起來（開了但看不到，只剩「已開啟」的提示）
    const odf = srv.slice(srv.indexOf("route('POST', '/api/open-data-folder',"), srv.indexOf('\nroute(', srv.indexOf("route('POST', '/api/open-data-folder',") + 1));
    ok(/\['explorer', \[dir\]\][^\n]*\{ hide: false \}/.test(odf) && /windowsHide: hide/.test(srv), '開啟 userdata 資料夾：檔案總管的視窗不能藏起來');
    // 設定 → 資料：按鈕在最上方（警告下面、資料備份與搬家上面）
    ok(/const dataPane = h\('div', \{ class: 'form' \}, keyWarning\(\), dataFolderBtn\(\), backupBox/.test(fs.readFileSync(path.join(PROJ, 'public/js/settings.js'), 'utf8')),
      '設定 → 資料：開啟 userdata 資料夾的按鈕在警告下面、資料備份與搬家上面');
    ok((await j('GET', '/api/settings')).data.local === true, '設定：回傳是不是執行酒館的這台電腦（區網裝置不顯示開資料夾的按鈕）');
    // 區網的其他裝置不能改名、刪除模型設定檔、建立手動備份、開資料夾
    const guarded = ["route('PUT', '/api/profiles/:id',", "route('DELETE', '/api/profiles/:id',", "route('POST', '/api/backups',", "route('POST', '/api/open-data-folder',"]
      .filter(x => { const at = srv.indexOf(x); return at >= 0 && /localOnly\(req,/.test(srv.slice(at, srv.indexOf('\nroute(', at + 1))); });
    ok(guarded.length === 4, '區網：改名或刪除模型設定檔、建立手動備份、開啟資料夾只有這台電腦可以做', guarded.join(' | '));
    // 畫面：記憶狀態指示與開資料夾的按鈕
    const html = fs.readFileSync(path.join(PROJ, 'public/index.html'), 'utf8');
    const cj = fs.readFileSync(path.join(PROJ, 'public/js/chat.js'), 'utf8');
    ok(/id="memBadge"/.test(html) && /function renderMemBadge/.test(cj) && /memory-status/.test(cj) && /dataFolderBtn\(\)/.test(fs.readFileSync(path.join(PROJ, 'public/js/settings.js'), 'utf8')),
      '畫面：頁首有記憶狀態指示（輪詢只問這段對話），設定頁有開啟 userdata 資料夾的按鈕');

    // 自訂背景圖：畫在固定的獨立圖層，不用 background-attachment: fixed（有些顯示卡重畫時會留下白色細絲）
    const css = fs.readFileSync(path.join(PROJ, 'public/style.css'), 'utf8');
    const imgRule = /html\[data-bg="image"\]::before \{([^}]*)\}/.exec(css)?.[1] || '';
    ok(/var\(--bg-image/.test(imgRule) && /translateZ\(0\)/.test(imgRule) && !/var\(--bg-image[^;]*\bfixed\b/.test(css) && /:not\(\[data-bg="image"\]\)::before \{ display: none; \}/.test(css),
      '自訂背景圖：用固定的獨立圖層顯示（不用 background-attachment: fixed）');

    // 視窗尺寸：角色／世界編輯、對話設定用大尺寸；角色卡、世界卡預覽用 1100px
    {
      const read = f => fs.readFileSync(path.join(PROJ, 'public/js', f), 'utf8');
      const core = read('core.js'), chatJs = read('chat.js'), worldJs = read('world.js'), edJs = read('editors.js');
      const optsOf = (src, re) => (re.exec(src)?.[1] || '');
      ok(/wide === 'xl' \? 'min\(1600px, 100%\)'/.test(core) && /\.modal-box\.xl\.fixed-size \{ height:/.test(css)
        && /角色設定：\$\{ch\.data\.name\}`.*wide: 'xl', fixed: true/.test(edJs)
        && /世界設定：\$\{w\.name\}`.*wide: 'xl', fixed: true/.test(worldJs)
        && /對話設定：\$\{c\.title\}`.*\{ esc: true, wide: true, fixed: true \}/.test(chatJs)
        && /'儲存'\)\)\], \{ wide: 'xl', fixed: true, dirty, back \}\)/.test(chatJs),
        '視窗尺寸：角色編輯、世界編輯、記憶 1600px，對話設定 1100×975');
      // 點外面關閉：只有預覽與提示詞檢視；編輯器、對話設定不行
      const charDetail = optsOf(worldJs, /openModal\(d\.name, body, \[\], \{([^}]*)\}\)/);
      const worldDetail = optsOf(worldJs, /openModal\(w\.name, body, \[\], \{([^}]*)\}\)/);
      const promptView = optsOf(chatJs, /openModal\('組裝後的提示詞'[^\n]*\{([^}]*)\}\);/);
      ok([charDetail, worldDetail, promptView].every(o => /backdrop: true/.test(o) && /wide: true/.test(o)),
        '點外面關閉：角色卡預覽、世界卡預覽、提示詞檢視（預覽頁 1100px）');
      ok(/modalBackdrop && modalDownOutside && e\.target === e\.currentTarget\) closeModal\(\)/.test(core)
        && /closeModal = \(\) => \{[^}]*modalBackdrop = false/.test(core)
        && !/backdrop/.test(edJs) && !/backdrop/.test(optsOf(worldJs, /世界設定：[^\n]*\{([^}]*)\}\);/)) && !/backdrop/.test(optsOf(chatJs, /對話設定：[^\n]*\{([^}]*)\}\);/)),
        '點外面關閉：按下與放開都在外面才算；編輯器與對話設定不會因為點外面關閉');
      ok(/const content = bind\(h\('textarea', \{ rows: 13,/.test(edJs), '世界書條目：內容欄位初始 13 行（原本 5 行的約 2.4 倍）');
      // 狀態欄分頁：名稱欄位減半、文字的初始值拉寬；預設狀態一個一個加入，不取代原本的欄位
      ok(/\.sf-main \.sf-name \{ flex: 0 1 150px;/.test(css) && /\.sf-lab\.sf-init \{ flex: 1 1 /.test(css),
        '狀態欄分頁：名稱欄位 150px（原本 300px），文字的初始值拉寬到右邊');
      ok(!/套用範本|STATUS_TEMPLATES/.test(edJs) && /\(!dup && hasName\(k, f\.name\)\)\) return false;\s*const \{ key: _key, \.\.\.rest \} = structuredClone\(f\);\s*list\.push\(\{ \.\.\.rest, name: freeName\(k, f\.name\)/.test(edJs)
        && !/lists\[k\] = \[\]/.test(edJs) && /全部加入/.test(edJs),
        '狀態欄分頁：預設狀態點一下加入一個（不取代原本的欄位），分類可以「全部加入」');
      // 打勾用名稱比對、改名時馬上更新；打勾的可以再點一次重複加入（名稱加編號），「全部加入」只加還沒有的
      ok(/if \(prop === 'name' && !preset\) paintPick\(\)/.test(edJs) && /class: 'pst-chip' \+ \(has \? ' added' : ''\), disabled: full,/.test(edJs)
        && /onclick: \(\) => \{ if \(addPreset\(k, prefix, f, true\)\) render\(\); \}/.test(edJs)
        && /if \(hasName\(k, f\.name\)\) continue;\s*if \(addPreset\(k, prefix, f\)\) added\+\+/.test(edJs),
        '從預設加入：打勾跟著欄位名稱即時更新，打勾的可以重複加入，「全部加入」只加還沒有的');
      const setJs = read('settings.js');
      ok(/async function openStatusPresetEditor/.test(edJs) && /openStatusPresetEditor\(\{ onSaved/.test(edJs) && /openStatusPresetEditor\(\)/.test(setJs)
        && /api\('PUT', '\/api\/settings', \{ status_presets: cats \}\)/.test(edJs),
        '預設狀態編輯器：狀態欄分頁右上角與「設定 → 提示詞設定」都能打開，儲存到設定');
      ok(/class: 'wi-strip pst-strip'/.test(edJs) && /openCat = on \? null : cat\.id/.test(edJs) && /catBox\.hidden = !cat/.test(edJs),
        '從預設加入：分類排成一行橫向捲動，點分類才在下面展開，再點一次收起');
      ok(/\.pst-tab \.lab \{[^}]*min-width: calc\(3em \+ 1\.6em\);/.test(css) && /h\('span', \{ class: 'n' \}, `\(\$\{n\}\)`\)/.test(edJs),
        '從預設加入：分類標籤的名稱最少三個字寬，後面只顯示數量（例如「簡易(3)」）');
      // 存檔前的檢查：所有問題一次列出（每則一個提醒），不是只講第一個
      ok(/function statusListErrors/.test(edJs) && /function toastErrors/.test(edJs) && !/checkStatusLists/.test(edJs)
        && /errs\.add\(`有多個分類都叫「\$\{dup\}」`\)/.test(edJs) && /return toastErrors\(\[\.\.\.errs\]\)/.test(edJs)
        && /if \(statusErrs\.length\) return toastErrors\(statusErrs/.test(edJs) && /if \(statusErrs\.length\) return toastErrors\(statusErrs/.test(worldJs),
        '狀態欄與預設狀態：有好幾個衝突時一次顯示多則提醒');
      // 提醒消失時淡出；關閉動畫時直接消失
      ok(/if \(!motionOn\(\)\) return el\.remove\(\);\s*el\.classList\.add\('out'\)/.test(core) && /#toast div\.out \{ animation: toast-out/.test(css),
        '提醒：消失時淡出（跟著「設定 → 外觀」的動畫開關）');
      const iSys = setJs.indexOf("'系統提示詞'"), iWorld = setJs.indexOf("'大世界系統提示詞'"), iPre = setJs.indexOf("h('legend', {}, '預設狀態')"), iMem = setJs.indexOf("'記憶與上下文壓縮'");
      ok(iSys > 0 && iSys < iWorld && iWorld < iPre && iPre < iMem, '設定 → 提示詞設定：「預設狀態」在兩個系統提示詞後面，不夾在中間');
    }

    await j('PUT', '/api/settings', { memory_auto: before.memory_auto, memory_enabled: before.memory_enabled });
    await j('DELETE', `/api/characters/${ch.id}`);
  }

  // ---------- 訊息版本的雜湊：逐則計算，和以前整份 JSON.stringify(messages) 的結果一樣（舊畫面拿到的 msg_ver 照樣對得上） ----------
  {
    const crypto = require('crypto');
    const hc = (await j('POST', '/api/characters', { data: { name: 'MSGVER', first_mes: '嗨' } })).data;
    const hchat = (await j('POST', `/api/characters/${hc.id}/chats`, {})).data;
    await j('POST', `/api/characters/${hc.id}/chats/${hchat.id}/messages`, { content: '第二則 "引號" 與 \\ 反斜線' });
    const got = (await j('GET', `/api/characters/${hc.id}/chats/${hchat.id}`)).data;
    const want = crypto.createHash('sha1').update(JSON.stringify(got.messages)).digest('hex').slice(0, 16);
    ok(got.msg_ver === want, '訊息版本：逐則計算的雜湊和整份 JSON 的一樣', `${got.msg_ver} / ${want}`);
    // 一般送出（不用先壓縮、不是大世界）：開頭不另外先存一次，回覆照樣完整存好
    const g = await (await fetch(B + '/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ char_id: hc.id, chat_id: hchat.id, user_message: '你好' }) })).text();
    const after = (await j('GET', `/api/characters/${hc.id}/chats/${hchat.id}`)).data;
    ok(/"type":"done"/.test(g) && after.messages.at(-2).content === '你好' && after.messages.at(-1).role === 'assistant' && after.messages.at(-1).content.trim() && !after.messages.some(m => m.gen_pending),
      '一般送出：你的訊息與回覆都存好', JSON.stringify(after.messages.slice(-2)).slice(0, 200));
    await j('DELETE', `/api/characters/${hc.id}`);
  }
  // ---------- 還原、匯入前自動留的備份：只留最近 RESTORE_KEEP 份（以前一直累積） ----------
  {
    const BKD = path.join(TD, 'backups');
    const src = bk.backupStatus().items[0];
    const fakes = Array.from({ length: bk.RESTORE_KEEP + 3 }, (_, k) => `backup-2020010${k + 1}-000000-restore.tavern`);
    for (const n of fakes) fs.copyFileSync(path.join(BKD, src.name), path.join(BKD, n));
    const manualFake = 'backup-20200101-000000-manual.tavern';
    fs.copyFileSync(path.join(BKD, src.name), path.join(BKD, manualFake));
    bk.startupBackup(0); // 自動備份關閉時一樣會整理還原前的備份
    const restores = bk.backupStatus().items.filter(b => b.kind === 'restore').map(b => b.name);
    ok(restores.length === bk.RESTORE_KEEP && !restores.includes(fakes[0]) && fs.existsSync(path.join(BKD, manualFake)),
      `還原前的備份只留最近 ${bk.RESTORE_KEEP} 份（最舊的先刪），手動備份不動`, JSON.stringify(restores));
    for (const n of [...fakes, manualFake]) rmTree(path.join(BKD, n));
    const srvJs = fs.readFileSync(path.join(PROJ, 'server.js'), 'utf8');
    ok(/await withRestoreLock\(\(\) => backup\.restoreAsync\(bundle\)\)/.test(srvJs) && /backup\.restoreAsync\(bundle, \{ keepConnection: true \}\)/.test(srvJs)
      && /if \(restoring && pathname\.startsWith\('\/api\/'\) && req\.method !== 'GET'/.test(srvJs) && !/backup\.restore\(/.test(srvJs),
      '還原與匯入：非同步進行，期間擋下其他會改資料的請求');
  }
  // ---------- settings.json 讀不到或損毀：設定以預設值顯示，但不拿預設值呼叫 AI（金鑰不會被送到預設的 API 位址） ----------
  {
    const os = require('os'), { execFileSync } = require('child_process');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-settings2-'));
    const script = `
      const fs = require('fs'), path = require('path');
      const store = require(${JSON.stringify(path.join(PROJ, 'lib/storage.js'))});
      const { streamChat } = require(${JSON.stringify(path.join(PROJ, 'lib/providers.js'))});
      const SF = path.join(process.env.TAVERN_DATA_DIR, 'settings.json');
      const okBefore = store.settingsProblem();
      fs.writeFileSync(SF, '{壞掉');
      const broken = store.settingsProblem();
      let err = null;
      streamChat({ settings: store.getSettings(), messages: [{ role: 'user', content: 'hi' }], onText() {} }).catch(e => { err = e; }).finally(() => {
        fs.writeFileSync(SF, JSON.stringify({ user_name: 'Back' }));
        console.log(JSON.stringify({ okBefore, broken, status: err && err.status, msg: err && err.message, after: store.settingsProblem(), name: store.getSettings().user_name }));
      });`;
    let out = {};
    try {
      out = JSON.parse(execFileSync(process.execPath, ['-e', script], { cwd: PROJ, encoding: 'utf8',
        env: { ...process.env, TAVERN_DATA_DIR: path.join(dir, 'data'), TAVERN_CONFIG: path.join(dir, 'config.json'), TAVERN_WINDOW_FILE: path.join(dir, 'window.json'), OPENAI_API_KEY: 'sk-test-not-real' } }).trim().split('\n').pop());
    } catch (e) { out = { error: String(e.stdout || e.message).slice(-300) }; }
    ok(out.okBefore === '' && /損毀/.test(out.broken) && out.status === 503 && /暫停呼叫 AI/.test(out.msg) && out.after === '' && out.name === 'Back',
      'settings.json 損毀時暫停呼叫 AI（不用預設的 API 位址送出金鑰），修好後恢復', JSON.stringify(out));
    rmTree(dir);
  }
  // ---------- 本機模型遲遲沒有開始回應：說明可能的原因，不自動重試（重送只會讓它從頭再讀一次提示詞） ----------
  {
    const os = require('os'), { execFileSync } = require('child_process');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-localwait-'));
    const shLog = path.join(LOGDIR, 'slowheaders.log');
    try { fs.unlinkSync(shLog); } catch { /* 還沒有 */ }
    const script = `
      const store = require(${JSON.stringify(path.join(PROJ, 'lib/storage.js'))});
      const { streamChat } = require(${JSON.stringify(path.join(PROJ, 'lib/providers.js'))});
      const s = store.getSettings();
      const settings = { ...s, provider: 'openai', openai: { ...s.openai, base_url: process.env.MOCK_URL + '/v1', model: 'slowheaders' }, retry_max: 2 };
      let err = null, retries = 0;
      streamChat({ settings, messages: [{ role: 'user', content: 'hi' }], onText() {}, onRetry() { retries++; } }).catch(e => { err = e; })
        .finally(() => console.log(JSON.stringify({ msg: err && err.message, retries })));`;
    let out = {};
    try {
      out = JSON.parse(execFileSync(process.execPath, ['-e', script], { cwd: PROJ, encoding: 'utf8',
        env: { ...process.env, TAVERN_DATA_DIR: path.join(dir, 'data'), TAVERN_CONFIG: path.join(dir, 'config.json'), TAVERN_WINDOW_FILE: path.join(dir, 'window.json'),
          OPENAI_API_KEY: 'sk-test-not-real', TAVERN_LOCAL_CONNECT_MS: '800' } }).trim().split('\n').pop());
    } catch (e) { out = { error: String(e.stdout || e.message).slice(-300) }; }
    const reqs = fs.existsSync(shLog) ? fs.readFileSync(shLog, 'utf8').trim().split('\n').length : 0;
    ok(/本機模型超過 1 秒沒有開始回應/.test(out.msg || '') && /上下文長度調小/.test(out.msg || '') && out.retries === 0 && reqs === 1,
      '本機模型遲遲沒有開始回應：說明原因（提示詞太長、上下文長度調小），不自動重試', JSON.stringify({ ...out, reqs }));
    const pj = fs.readFileSync(path.join(PROJ, 'lib/providers.js'), 'utf8');
    ok(/local \? 270000 : 90000/.test(pj), '等待開始回應：雲端 90 秒、本機模型 4 分半（Node.js 內建 fetch 最多等 5 分鐘）');
    rmTree(dir);
  }
  // ---------- 設定頁：恢復預設保留你自己的內容；「放棄修改」按鈕；分頁列固定在上方 ----------
  {
    const sj = fs.readFileSync(path.join(PROJ, 'public/js/settings.js'), 'utf8');
    const reset = sj.slice(sj.indexOf("把「提示詞設定」這一頁填回程式的預設值"), sj.indexOf("toast('已填入預設值", sj.indexOf("把「提示詞設定」這一頁填回程式的預設值")));
    ok(reset.length > 0 && !/setLang\(|style_sample\.value|text_replacements\.value/.test(reset) && /不會改變：對話語言、文風範例、詞彙替換/.test(reset),
      '提示詞設定的恢復預設：不動對話語言、文風範例、詞彙替換，確認視窗也寫明');
    ok(/ic\('undo-2', '放棄修改'\)/.test(sj) && !/按「還原」/.test(sj), '設定頁底部是「放棄修改」（迴轉箭頭圖示），說明文字一致');
    const css = fs.readFileSync(path.join(PROJ, 'public/style.css'), 'utf8');
    const html = fs.readFileSync(path.join(PROJ, 'public/index.html'), 'utf8');
    ok(/<div id="settingsTabs" class="settings-tabs"><\/div>\s*<main class="settings-main">/.test(html) && /\$\('#settingsTabs'\)\.append\(tabBar\)/.test(sj)
      && !/#settingsBody \.tabs/.test(css) && /\.settings-main \{[^}]*mask-image/.test(css),
      '設定頁的分頁列在捲動區外面（固定在上方、背景透明），內容捲到上緣時淡出');
  }
  // ---------- 區網：所有位址加起來錯太多次，整個區網登入暫停；IPv6 以網段計算 ----------
  {
    const { createLanAuth, addrKey } = require(path.join(PROJ, 'lib/lan-auth.js'));
    const os = require('os');
    const codeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-lan2-'));
    const la = createLanAuth({ file: path.join(codeDir, 'code.txt'), fixed: '246810' });
    const fakeReq = (ip, code) => ({ method: 'POST', headers: {}, socket: { remoteAddress: ip }, async *[Symbol.asyncIterator]() { yield Buffer.from('code=' + code); } });
    const statusOf = async (ip, code) => { let st = 0; await la.handle(fakeReq(ip, code), { writeHead(x) { st = x; }, end() {} }, '/lan-login', false); return st; };
    const warn0 = console.warn; console.warn = () => {};
    try { for (let k = 0; k < 30; k++) await statusOf(`10.1.${k}.1`, '000000'); } finally { console.warn = warn0; }
    ok(la.locked() && (await statusOf('10.2.0.1', '246810')) === 429, '區網：所有位址加起來錯 30 次，連正確的存取碼也要等（換位址也猜不完）');
    ok(addrKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd') === addrKey('2001:db8:1:2::9') && addrKey('::ffff:192.168.1.5') === '192.168.1.5' && addrKey('192.168.1.5') !== addrKey('192.168.1.6'),
      '區網：IPv6 同一個網段算同一個來源，IPv4 各自計算');
    rmTree(codeDir);
  }
  // ---------- 大型上傳（.charx、表情包 ZIP、匯入全部資料）一次只處理一個 ----------
  {
    const http = require('http');
    const bc = (await j('POST', '/api/characters', { data: { name: 'BIGUP' } })).data;
    const u = new URL(B);
    let firstStatus = 0;
    const first = new Promise(resolve => {
      const rq = http.request({ host: u.hostname, port: u.port, method: 'POST', path: `/api/characters/${bc.id}/expressions/zip?on_conflict=skip` }, rs => { firstStatus = rs.statusCode; rs.resume(); rs.on('end', resolve); });
      rq.on('error', resolve);
      rq.write(Buffer.alloc(1024)); // 先送一點，還沒送完
      setTimeout(async () => {
        const second = await fetch(B + `/api/characters/${bc.id}/expressions/zip`, { method: 'POST', body: Buffer.alloc(10) });
        const body = await second.json();
        ok(second.status === 429 && /另一個大型檔案/.test(body.error), '大型上傳：同時只處理一個，第二個收到「請等它完成」', second.status);
        rq.end();
      }, 300);
    });
    await first;
    const third = await fetch(B + `/api/characters/${bc.id}/expressions/zip`, { method: 'POST', body: Buffer.alloc(10) });
    ok(firstStatus === 400 && third.status === 400, '大型上傳：前一個處理完就放開（壞掉的 ZIP 照常回 400）', `${firstStatus} / ${third.status}`);
    await j('DELETE', `/api/characters/${bc.id}`);
  }
  // ---------- 清掉沒用到的匯出 ----------
  {
    ok(!('CACHE_DIRS' in require(path.join(PROJ, 'lib/app-cache.js'))) && !('TITLE_MAX' in require(path.join(PROJ, 'lib/memory.js')))
      && !('verParts' in require(path.join(PROJ, 'lib/version.js'))), '沒有任何地方用到的匯出已拿掉');
  }
  // ---------- 訊息的版本欄位格式不對（手改過的檔案、舊備份、直接呼叫 API）：讀取與存檔時整理，重新生成不會卡住 ----------
  {
    const fc = (await j('POST', '/api/characters', { data: { name: 'FIX_SWIPES', first_mes: '嗨' } })).data;
    const chat = (await j('POST', `/api/characters/${fc.id}/chats`, {})).data;
    const url = `/api/characters/${fc.id}/chats/${chat.id}`;
    let r = await j('PUT', `${url}/messages/0`, { message: { ...chat.messages[0], swipes: 'abc', swipe_status: 'x' } });
    let m = (await j('GET', url)).data.messages[0];
    ok(r.status === 200 && !('swipes' in m) && !('swipe_status' in m) && m.content === chat.messages[0].content, '單則存檔：swipes 不是清單時拿掉，只留 content', JSON.stringify(m));
    const cur = (await j('GET', url)).data;
    r = await j('PUT', url, { base_ver: cur.msg_ver, messages: [{ role: 'assistant', content: 'B', swipes: ['A', 'B', 7], swipe_id: 9, time: 1 }] });
    m = (await j('GET', url)).data.messages[0];
    ok(r.status === 200 && m.swipes.join() === 'A,B,7' && m.swipe_id === 2, '整份存檔：swipes 裡的數字轉成文字，超出範圍的 swipe_id 改成最後一個', JSON.stringify(m));
    // 檔案裡本來就壞掉的：讀取時整理，重新生成照常完成
    const file = path.join(TD, 'char', fs.readdirSync(path.join(TD, 'char')).find(d => d.endsWith(fc.id)), 'chats', chat.id + '.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    raw.messages[0] = { role: 'assistant', content: '壞掉的', swipes: 'abc', swipe_id: 0, time: 1 };
    fs.writeFileSync(file, JSON.stringify(raw));
    const g = await (await fetch(B + '/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ char_id: fc.id, chat_id: chat.id, mode: 'regenerate' }) })).text();
    m = (await j('GET', url)).data.messages[0];
    ok(/"type":"done"/.test(g) && !/is not a function/.test(g) && Array.isArray(m.swipes) && m.swipes.length === 2 && m.swipe_id === 1, '檔案裡 swipes 壞掉的訊息：重新生成照常完成', g.slice(-200));
    await j('DELETE', `/api/characters/${fc.id}`);
  }
  // ---------- 寫作：回覆長度、對白比例、文風範例（lib/writing.js） ----------
  {
    const W = require(path.join(PROJ, 'lib/writing.js'));
    const P = require(path.join(PROJ, 'lib/prompt.js'));
    // 量測：拿掉狀態欄、思考、HTML、Markdown 與空白；English 算單字
    ok(W.measureLength('<details><summary>狀態</summary>很長的狀態欄內容</details>你好，世界。\n**粗體** <status>心情：好</status>', false) === 8
      && W.measureLength('<thinking>想很多想很多</thinking>Hello there, my friend.', true) === 4, '寫作：量測長度時拿掉狀態欄、思考、標籤與符號');
    ok(Math.abs(W.dialogueRatio('他說：「你好」') - 2 / 7) < 1e-9 && W.dialogueRatio('『心想心想』他說。') === 0
      && Math.abs(W.dialogueRatio('“Hi” he said.') - 2 / 11) < 1e-9, '寫作：對白比例算「」與 “”，『』不算');
    const hist0 = [{ role: 'assistant', content: '開場', greeting: true }, { role: 'user', content: '嗨' }];
    ok(W.lastReply(hist0) === null && W.lastReply([...hist0, { role: 'assistant', content: 'A', speaker: 'x' }, { role: 'assistant', content: 'B', speaker: 'y' }], 'x').content === 'A',
      '寫作：上一則是開場白時不量；輪流發言只看同一位發言者');
    const none = W.writingParts({ settings: {}, history: hist0 });
    ok(!none.head.length && !none.tail.length && !Object.keys(none.info).length, '寫作：全部不指定時什麼都不加');

    // 大世界：各種發言者拿到的規則（直接組提示詞）
    const wm = [{ id: 'a', card: { name: '甲甲' } }, { id: 'b', card: { name: '乙乙' } }];
    const wset = { main_prompt: 'MAIN', world_prompt: 'WORLD', reply_length: 'mid', dialogue_ratio: 'half', style_sample: 'STYLE_SAMPLE_W', reply_language: 'zh-TW', context_tokens: 64000, max_tokens: 4096 };
    const whist = [{ role: 'assistant', content: '開場', greeting: true, speaker: 'narrator' }, { role: 'user', content: '嗨' },
      { role: 'assistant', content: '甲甲一直看著窗外沒說話。', speaker: 'a' }, { role: 'assistant', content: '「好啊好啊好啊好啊好啊」', speaker: 'b' }, { role: 'user', content: '然後呢' }];
    const wb = turn => P.buildWorldPrompt({ world: { name: '世界' }, members: wm, history: whist, settings: wset, books: [], memory: '', turn, speakerName: id => wm.find(m => m.id === id)?.card.name || '旁白' });
    const all = r => r.messages.map(m => m.content).join('\n');
    const headOf = r => r.messages[0].content;
    const tailOf = r => { let i = r.messages.length; while (i > 0 && r.messages[i - 1].role === 'system') i--; return r.messages.slice(i).map(m => m.content).join('\n'); };
    const uni = wb(null), dir = wb({ speaker: null, director: true }), nar = wb({ speaker: 'narrator' }), ca = wb({ speaker: 'a' }), cb = wb({ speaker: 'b' });
    ok(headOf(uni).includes('【回覆長度】') && headOf(uni).includes('【對白比例】') && headOf(uni).includes('STYLE_SAMPLE_W') && tailOf(uni).includes('對白和敘述約各半'),
      '寫作：大世界旁白統一時規則在開頭、提醒在最後');
    ok(headOf(dir) === headOf(nar) && headOf(nar) === headOf(ca) && headOf(ca) === headOf(cb) && headOf(ca).includes('STYLE_SAMPLE_W') && !headOf(ca).includes('【回覆長度】') && !headOf(ca).includes('對白比例'),
      '寫作：輪流發言時共用的開頭完全相同，只有文風範例（快取照樣重用）');
    ok(!all(dir).includes('對白比例') && !all(dir).includes('回覆長度') && !all(nar).includes('對白比例') && !all(nar).includes('回覆長度'), '寫作：輪流發言的導演與旁白沒有長度與對白比例');
    ok(tailOf(ca).includes('[對白比例]') && tailOf(ca).includes('甲甲') && tailOf(ca).includes('上一則幾乎沒有對白') && ca.info.writing.last_ratio === 0
      && tailOf(cb).includes('[對白比例]') && !tailOf(cb).includes('上一則') && cb.info.writing.last_ratio > 0.8 && !all(ca).includes('【回覆長度】'),
      '寫作：輪流發言的角色在自己的最後一段拿到對白比例，量測只看自己的上一則，不套用回覆長度');
    ok(tailOf(ca).trim().endsWith(P.LANGUAGES['zh-TW']), '寫作：語言提醒仍然是最後一段');
    const caCont = P.buildWorldPrompt({ world: { name: '世界' }, members: wm, history: whist, settings: wset, books: [], memory: '', turn: { speaker: 'a' }, speakerName: id => id, continuing: true });
    ok(tailOf(caCont).includes('[對白比例]') && !tailOf(caCont).includes('上一則'), '寫作：按「繼續」時不加量測上一則的提醒');

    // 經由 API：設定驗證、提示詞預覽、生成
    let r = await j('GET', '/api/settings');
    ok(r.data.writing?.lengths?.mid?.tokens_zh === 1050 && r.data.writing.style_max === W.STYLE_MAX && r.data.settings.reply_length === '' && r.data.settings.dialogue_ratio === '' && r.data.settings.style_sample === '',
      '寫作：預設全部不指定，設定 API 帶回選項表', JSON.stringify(r.data.writing));
    ok((await j('PUT', '/api/settings', { reply_length: 'huge' })).status === 400 && (await j('PUT', '/api/settings', { dialogue_ratio: 'all' })).status === 400
      && (await j('PUT', '/api/settings', { style_sample: 'x'.repeat(W.STYLE_MAX + 1) })).status === 400 && (await j('PUT', '/api/settings', { style_sample: 3 })).status === 400,
      '寫作：不認得的選項、太長或不是文字的文風範例被拒絕');
    await j('PUT', '/api/settings', { provider: 'openai', openai: { base_url: MOCK + '/v1', model: 'mock-a' }, reply_length: '', dialogue_ratio: '', style_sample: '', reply_language: 'zh-TW' });
    const wc = (await j('POST', '/api/characters', { data: { name: 'WRITE_T', description: 'WRITE_DESC', first_mes: '開場白很短。' } })).data;
    const mk = async msgs => {
      const c = (await j('POST', `/api/characters/${wc.id}/chats`, {})).data;
      await j('PUT', `/api/characters/${wc.id}/chats/${c.id}`, { messages: [c.messages[0], ...msgs] });
      return c.id;
    };
    const pv = async cid => (await j('POST', '/api/prompt-preview', { char_id: wc.id, chat_id: cid })).data;
    const U = t => ({ role: 'user', content: t, time: 1 });
    const A = (t, extra = {}) => ({ role: 'assistant', content: t, swipes: [t], swipe_id: 0, time: 1, ...extra });
    const cShort = await mk([U('嗨'), A('短短的回覆。'), U('然後呢')]);
    const before = await pv(cShort);
    ok(!before.info.writing && !all(before).includes('【回覆長度】') && !all(before).includes('【對白比例】') && !all(before).includes('【文風參考】'),
      '寫作：沒設定時提示詞裡完全沒有寫作規則');

    await j('PUT', '/api/settings', { reply_length: 'mid' });
    let p = await pv(cShort);
    ok(headOf(p).includes('【回覆長度】') && headOf(p).includes('約 700 字') && tailOf(p).includes('上一則回覆大約寫了 6 字，這次照約 700 字寫') && p.info.writing.length === 700 && p.info.writing.length_hint,
      '寫作：回覆長度的規則在開頭；上一則太短時最後提醒', tailOf(p));
    const cGreet = await mk([U('嗨')]);
    p = await pv(cGreet);
    ok(headOf(p).includes('【回覆長度】') && !tailOf(p).includes('上一則') && p.info.writing.last_length === undefined, '寫作：上一則是開場白時不提醒長度');
    const cCut = await mk([U('嗨'), A('寫到一半', { timing: { total: 5, cut: true } }), U('然後呢')]);
    p = await pv(cCut);
    ok(!tailOf(p).includes('上一則') && p.info.writing.last_length === 4, '寫作：上一則被截斷或停止時不提醒「太短」');
    const cLong = await mk([U('嗨'), A('長'.repeat(1200)), U('然後呢')]);
    const pLong = await pv(cLong);
    ok(tailOf(pLong).includes('上一則回覆大約寫了 1200 字') && headOf(pLong) === headOf(await pv(cShort)), '寫作：太長也提醒；量測結果只在最後，開頭不變（快取照樣重用）');

    await j('PUT', '/api/settings', { dialogue_ratio: 'half', style_sample: '雨下了一整夜。STYLE_SAMPLE_X' });
    p = await pv(cShort);
    ok(headOf(p).includes('【對白比例】') && headOf(p).includes('寡言') && headOf(p).includes('【文風參考】') && headOf(p).includes('STYLE_SAMPLE_X')
      && headOf(p).indexOf('【文風參考】') < headOf(p).indexOf('WRITE_DESC') && tailOf(p).includes('對白和敘述約各半') && !tailOf(p).includes('環境描寫精簡') && tailOf(p).includes('上一則幾乎沒有對白'),
      '寫作：對白比例與文風範例在開頭（接在系統提示之後）；對白太少時加碼提醒', tailOf(p));
    ok(p.messages.at(-1).content === P.LANGUAGES['zh-TW'], '寫作：語言提醒仍然是最後一則系統訊息');
    const cTalk = await mk([U('嗨'), A('「好呀好呀好呀好呀好呀」她笑著說。'), U('然後呢')]);
    p = await pv(cTalk);
    ok(!tailOf(p).includes('多開口') && p.info.writing.last_ratio > 0.5, '寫作：對白夠多時不加碼');
    await j('PUT', '/api/settings', { dialogue_ratio: 'more' });
    p = await pv(cTalk);
    ok(tailOf(p).includes('環境描寫精簡') && headOf(p).includes('約六到七成'), '寫作：以對白為主時才提醒環境描寫精簡');

    // 生成：送出的內容有寫作提醒；按「繼續」時沒有量測上一則的提醒
    await gen({ char_id: wc.id, chat_id: cShort, mode: 'normal', user_message: '再說一次' });
    let q = lastReq();
    ok(q.messages[0].content.includes('【回覆長度】') && q.messages.at(-1).content.includes('上一則回覆大約寫了'), '寫作：生成時送出規則與提醒');
    await gen({ char_id: wc.id, chat_id: cShort, mode: 'continue' });
    q = lastReq();
    ok(q.messages[0].content.includes('【回覆長度】') && !JSON.stringify(q.messages).includes('上一則回覆大約寫了') && !JSON.stringify(q.messages).includes('這次讓角色多開口'),
      '寫作：按「繼續」時開頭照常、沒有量測上一則的提醒', JSON.stringify(q.messages.slice(1)));
    // 按停止：這個版本記下沒寫完（cut），下次不說太短；按「繼續」寫完後拿掉
    const cStop = await mk([U('嗨')]);
    await gen({ char_id: wc.id, chat_id: cStop, mode: 'normal', user_message: '說點什麼' }, 2);
    let sc = (await j('GET', `/api/characters/${wc.id}/chats/${cStop}`)).data;
    ok(sc.messages.at(-1).timing?.cut === true, '寫作：按停止時記下這個版本沒寫完', JSON.stringify(sc.messages.at(-1).timing));
    await j('PUT', `/api/characters/${wc.id}/chats/${cStop}`, { messages: [...sc.messages, U('繼續說')] });
    p = await pv(cStop);
    ok(!tailOf(p).includes('上一則回覆大約寫了'), '寫作：上一則按了停止時不提醒太短', tailOf(p));
    sc = (await j('GET', `/api/characters/${wc.id}/chats/${cStop}`)).data;
    await j('PUT', `/api/characters/${wc.id}/chats/${cStop}`, { messages: sc.messages.slice(0, -1) });
    await gen({ char_id: wc.id, chat_id: cStop, mode: 'continue' });
    sc = (await j('GET', `/api/characters/${wc.id}/chats/${cStop}`)).data;
    ok(sc.messages.at(-1).timing && !sc.messages.at(-1).timing.cut, '寫作：按「繼續」寫完後拿掉沒寫完的標記', JSON.stringify(sc.messages.at(-1).timing));

    // 對話設定：只對這段對話有效的回覆長度、對白比例（沒有＝跟隨設定頁，'off'＝這段對話不指定）
    const s1 = { reply_length: 'mid', dialogue_ratio: 'half' }, s2 = { reply_length: 'mid' };
    W.applyChatWriting(s1, { reply_length: 'off', dialogue_ratio: 'more' });
    W.applyChatWriting(s2, { reply_length: 'bogus' });
    ok(s1.reply_length === '' && s1.dialogue_ratio === 'more' && s1.writing_own.reply_length && s1.writing_own.dialogue_ratio
      && s2.reply_length === 'mid' && !s2.writing_own.reply_length, '寫作：對話的設定蓋過設定頁；「不指定」清掉設定頁的；不認得的值不理');
    const cu = `/api/characters/${wc.id}/chats/${cShort}`;
    ok((await j('PUT', cu, { reply_length: 'huge' })).status === 400 && (await j('PUT', cu, { dialogue_ratio: 'mid' })).status === 400, '寫作：對話設定不認得的選項被拒絕');
    r = await j('PUT', cu, { reply_length: 'xlong', dialogue_ratio: 'off' });
    ok(r.data.reply_length === 'xlong' && r.data.dialogue_ratio === 'off', '寫作：存下這段對話的回覆長度與對白比例', JSON.stringify(r.data));
    p = await pv(cShort);
    ok(headOf(p).includes('約 1500 字') && !all(p).includes('【對白比例】') && !tailOf(p).includes('多開口')
      && p.info.writing.length === 1500 && p.info.writing.length_own && p.info.writing.dialogue_own && !p.info.writing.dialogue,
      '寫作：這段對話指定的長度蓋過設定頁；對白比例「不指定」時設定頁的也不加', JSON.stringify(p.info.writing));
    p = await pv(cTalk);
    ok(headOf(p).includes('約 700 字') && headOf(p).includes('【對白比例】') && !p.info.writing.length_own && !p.info.writing.dialogue_own, '寫作：其他對話仍跟隨設定頁');
    await gen({ char_id: wc.id, chat_id: cShort, mode: 'normal', user_message: '再一次' });
    ok(lastReq().messages[0].content.includes('約 1500 字') && !lastReq().messages[0].content.includes('【對白比例】'), '寫作：生成時用這段對話的設定');
    ok((await j('GET', cu)).data.reply_length === 'xlong', '寫作：生成存檔後這段對話的設定還在');
    r = await j('PUT', cu, { reply_length: null, dialogue_ratio: null });
    ok(!('reply_length' in r.data) && !('dialogue_ratio' in r.data) && headOf(await pv(cShort)).includes('約 700 字'), '寫作：改回跟隨設定頁');

    await j('PUT', '/api/settings', { reply_length: '', dialogue_ratio: '', style_sample: '' });
    p = await pv(cShort);
    ok(!p.info.writing && !all(p).includes('【回覆長度】') && !all(p).includes('【文風參考】'), '寫作：改回不指定後完全不加');
    await j('DELETE', `/api/characters/${wc.id}`);
  }
  // ---------- 詞彙替換（E）：生成後把舊詞換成新詞，原文存在 swipe_raw ----------
  {
    const W = require(path.join(PROJ, 'lib/writing.js'));
    // 解析：一般、多個舊詞、刪除、正規表示式、註解；錯誤回報行數與原因
    const rules = W.parseReplacements('# 註解\n眼中閃過一絲 → 眼裡透出\n一絲 →\n嘴角|唇角 => 嘴邊\n/(他|她)輕笑了一聲/i -> $1笑了\n/(a+)+/ → x\n/x*/ → y\n沒有箭頭\n/abc → z\n/a/q → b\n → 空的');
    ok(rules.count === 4 && rules.regex.length === 1 && rules.words.get('唇角') === '嘴邊' && rules.words.get('一絲') === ''
      && JSON.stringify(rules.errors.map(e => e.line)) === '[6,7,8,9,10,11]' && /巢狀/.test(rules.errors[0].reason) && /空字串/.test(rules.errors[1].reason),
      '詞彙替換：解析規則；不能用的行回報行數與原因', JSON.stringify(rules.errors));
    const out = W.applyReplacements('她眼中閃過一絲驚訝，嘴角上揚，一絲不苟。她輕笑了一聲。<status>\n心情：一絲\n</status>\n```一絲```<thinking>一絲</thinking>', rules);
    ok(out.text === '她眼裡透出驚訝，嘴邊上揚，不苟。她笑了。<status>\n心情：一絲\n</status>\n```一絲```<thinking>一絲</thinking>' && out.count === 4,
      '詞彙替換：長的詞優先、正規表示式可以用 $1；狀態欄、程式碼、思考區塊不動', JSON.stringify(out));
    ok(W.applyReplacements('笑 微笑', W.parseReplacements('笑 → 微笑\n微笑 → 大笑')).text === '微笑 大笑', '詞彙替換：一般詞彙一次換好，換上去的字不會再被換');
    ok(W.applyReplacements('<status>寫到一半一絲', rules).text === '<status>寫到一半一絲', '詞彙替換：沒有結尾的狀態欄保護到最後');

    // 設定與檢查 API
    ok((await j('PUT', '/api/settings', { text_replacements: 3 })).status === 400 && (await j('PUT', '/api/settings', { text_replacements: 'x'.repeat(W.REPLACE_TEXT_MAX + 1) })).status === 400,
      '詞彙替換：不是文字或太長被拒絕');
    let r = await j('POST', '/api/writing/check-replacements', { text: 'a → b\n沒有箭頭' });
    ok(r.data.count === 1 && r.data.errors.length === 1 && r.data.errors[0].line === 2, '詞彙替換：檢查 API 回報不能用的行', JSON.stringify(r.data));
    r = await j('PUT', '/api/settings', { provider: 'openai', openai: { base_url: MOCK + '/v1', model: 'mock-a' }, text_replacements: '晚上好 → 早安\n石榴汽水|啊啦 → 熱茶\n/呵+/ → 嘿\n壞掉的一行' });
    ok(r.status === 200 && r.data.settings.text_replacements.includes('晚上好') && r.data.replace_errors.length === 1 && r.data.replace_errors[0].line === 4,
      '詞彙替換：有不能用的行照樣儲存，回傳是哪幾行', JSON.stringify(r.data.replace_errors));
    ok((await j('GET', '/api/settings')).data.replace_errors.length === 1, '詞彙替換：讀取設定時也帶回不能用的行');

    // 生成：存下替換後的內容與原文（假 API 的回覆：啊啦……晚上好呀～「要喝點石榴汽水嗎？」 呵呵～）
    const rc = (await j('POST', '/api/characters', { data: { name: 'REPLACE_T', first_mes: '開場。' } })).data;
    const ch = (await j('POST', `/api/characters/${rc.id}/chats`, {})).data;
    const url = `/api/characters/${rc.id}/chats/${ch.id}`;
    const RAW = '啊啦……晚上好呀～「要喝點石榴汽水嗎？」 呵呵～', NEW = '熱茶……早安呀～「要喝點熱茶嗎？」 嘿～';
    let ev = await gen({ char_id: rc.id, chat_id: ch.id, mode: 'normal', user_message: '嗨' });
    let c = (await j('GET', url)).data, m = c.messages.at(-1);
    ok(m.content === NEW && m.swipes[0] === NEW && m.swipe_raw?.[0] === RAW && m.timing?.replaced === 4 && ev.find(e => e.type === 'msg_end')?.message.content === NEW,
      '詞彙替換：生成後存替換後的內容，原文存在 swipe_raw，次數記在耗時裡', JSON.stringify({ c: m.content, raw: m.swipe_raw, t: m.timing }));
    await gen({ char_id: rc.id, chat_id: ch.id, mode: 'normal', user_message: '再一次' });
    ok(JSON.stringify(lastReq().messages).includes(NEW) && !JSON.stringify(lastReq().messages).includes('石榴汽水'), '詞彙替換：送給 AI 的聊天紀錄是替換後的文字');
    // 重新生成：新版本有自己的原文；規則清空後再生成的版本沒有原文，對齊不會亂
    await j('PUT', '/api/settings', { text_replacements: '' });
    await gen({ char_id: rc.id, chat_id: ch.id, mode: 'regenerate' });
    c = (await j('GET', url)).data; m = c.messages.at(-1);
    ok(m.swipes.length === 2 && m.content === RAW && JSON.stringify(m.swipe_raw) === JSON.stringify([RAW, '']) && !m.timing.replaced,
      '詞彙替換：沒有替換的版本沒有原文，swipe_raw 和版本對齊', JSON.stringify(m.swipe_raw));
    // 手動編輯：改了內容的版本拿掉原文；畫面送來的原文不認
    const edited = { ...m, swipe_id: 0, content: '我改過了', swipes: ['我改過了', m.swipes[1]] };
    await j('PUT', `${url}/messages/${c.messages.length - 1}`, { message: edited });
    m = (await j('GET', url)).data.messages.at(-1);
    ok(!m.swipe_raw, '詞彙替換：手動編輯後那個版本的原文拿掉', JSON.stringify(m.swipe_raw));
    await j('PUT', `${url}/messages/${c.messages.length - 1}`, { message: { ...m, swipe_raw: ['假的原文', ''] } });
    ok(!(await j('GET', url)).data.messages.at(-1).swipe_raw, '詞彙替換：不能從外面塞原文進來');

    // 按停止：留下的部分也替換；「繼續」只換接著寫的部分，原文接得起來
    await j('PUT', '/api/settings', { text_replacements: '晚上好 → 早安\n石榴汽水|啊啦 → 熱茶\n/呵+/ → 嘿\n早安 → 不該再換' });
    const ch2 = (await j('POST', `/api/characters/${rc.id}/chats`, {})).data;
    const url2 = `/api/characters/${rc.id}/chats/${ch2.id}`;
    await gen({ char_id: rc.id, chat_id: ch2.id, mode: 'normal', user_message: '嗨' }, 2);
    m = (await j('GET', url2)).data.messages.at(-1);
    const stopRaw = m.swipe_raw?.[0] || '';
    ok(m.content.startsWith('熱茶') && !m.content.includes('啊啦') && stopRaw.startsWith('啊啦') && m.timing?.cut, '詞彙替換：按停止時留下的部分也替換', JSON.stringify({ c: m.content, raw: m.swipe_raw }));
    const before = m.content;
    await gen({ char_id: rc.id, chat_id: ch2.id, mode: 'continue' });
    m = (await j('GET', url2)).data.messages.at(-1);
    ok(m.content === before + NEW && m.swipe_raw[0] === stopRaw + RAW && !m.content.includes('不該再換'),
      '詞彙替換：「繼續」只換接著寫的部分（前面不會再換一次），原文接得起來', JSON.stringify({ c: m.content, raw: m.swipe_raw }));
    // 前半段沒換過、「繼續」才換：原文＝前半段＋這次的原文
    const ch3 = (await j('POST', `/api/characters/${rc.id}/chats`, {})).data;
    const url3 = `/api/characters/${rc.id}/chats/${ch3.id}`;
    await j('PUT', url3, { messages: [ch3.messages[0], { role: 'user', content: '嗨', time: 1 }, { role: 'assistant', content: '前半段。', swipes: ['前半段。'], swipe_id: 0, time: 1 }] });
    await gen({ char_id: rc.id, chat_id: ch3.id, mode: 'continue' });
    m = (await j('GET', url3)).data.messages.at(-1);
    ok(m.content === '前半段。' + NEW && m.swipe_raw?.[0] === '前半段。' + RAW, '詞彙替換：前半段沒換過時，原文是前半段加上這次的原文', JSON.stringify(m.swipe_raw));
    await j('PUT', '/api/settings', { text_replacements: '' });
    await j('DELETE', `/api/characters/${rc.id}`);
  }
  // ---------- 重複寫法偵測器（C）：只列給使用者看，不放進提示詞 ----------
  {
    const W = require(path.join(PROJ, 'lib/writing.js'));
    ok(W.staleRuns(['眼中閃過一絲', '眼中閃過一絲']).items.length === 0 && W.staleRuns(['眼中閃過一絲', '眼中閃過一絲']).replies === 2, '重複寫法：不到 3 則回覆時回傳空清單');
    const many = Array.from({ length: 3 }, () => Array.from({ length: 25 }, (_, i) => '第' + '一二三四五六七八九十'[i % 10] + '組' + '甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥天地人'[i] + '的片語').join('。'));
    ok(W.staleRuns(many).items.length === 20, '重複寫法：最多 20 個');
    ok(JSON.stringify(W.cleanIgnore('x')) === '[]' && W.cleanIgnore(['a', 'a', 3, 'b'.repeat(80)]).join() === 'a,' + 'b'.repeat(50) && W.cleanIgnore(Array.from({ length: 600 }, (_, i) => 'k' + i)).length === 500,
      '重複寫法：忽略清單不是文字清單時當成空的，太多、太長的截掉');

    await j('PUT', '/api/settings', { provider: 'openai', openai: { base_url: MOCK + '/v1', model: 'mock-a' }, reply_language: 'zh-TW', repeat_ignore: [] });
    const rc = (await j('POST', '/api/characters', { data: { name: '艾拉', description: '她常看著窗外的霓虹燈閃爍。', first_mes: '開場白的句子在這裡。' } })).data;
    const ch = (await j('POST', `/api/characters/${rc.id}/chats`, {})).data;
    const url = `/api/characters/${rc.id}/chats/${ch.id}`;
    const U = t => ({ role: 'user', content: t, time: 1 });
    const A = t => ({ role: 'assistant', content: t, swipes: [t], swipe_id: 0, time: 1 });
    await j('PUT', url, { memory: '記憶裡的片語在此。', messages: [ch.messages[0],
      U('嗨'), A('艾拉眼中閃過一絲驚訝的神色。「重複的台詞重複的台詞」窗外的霓虹燈閃爍。開場白的句子。忽略掉的片語。<status>狀態欄的重複</status>'),
      U('你說的話題很有趣'), A('他眼中閃過一絲驚訝的神色。「重複的台詞重複的台詞」窗外的霓虹燈閃爍。只出現兩次的句子。記憶裡的片語在此。你說的話題。忽略掉的片語。<status>狀態欄的重複</status>'),
      U('然後'), A('艾拉眼中閃過一絲驚訝的神色，沒有說話。窗外的霓虹燈閃爍。開場白的句子。只出現兩次的句子。記憶裡的片語在此。你說的話題。忽略掉的片語。<status>狀態欄的重複</status>'),
      U('再來'), A('記憶裡的片語在此。你說的話題。')] });
    const before = (await j('GET', url)).data;
    const pv0 = (await j('POST', '/api/prompt-preview', { char_id: rc.id, chat_id: ch.id })).data;
    let r = (await j('GET', `${url}/repeats`)).data;
    const texts = r.items.map(x => x.text);
    const hit = r.items.find(x => x.text === '眼中閃過一絲驚訝的神色');
    ok(r.replies === 4 && hit?.count === 3 && hit.sample.before === '艾拉' && hit.sample.after.startsWith('，沒有說話'),
      '重複寫法：出現在 3 則以上的敘述片語列出來（片語接回完整的一句），附上最新一次的例句', JSON.stringify(r.items));
    ok(!texts.some(t => /台詞|霓虹|兩次|記憶裡|話題|開場白|艾拉|狀態欄/.test(t)),
      '重複寫法：台詞、人名、開場白、只出現 2 次的、角色卡、記憶、使用者訊息、狀態欄裡的都不算', JSON.stringify(texts));
    ok(texts.includes('忽略掉的片語'), '重複寫法：還沒忽略的片語會列出來');
    r = await j('POST', '/api/writing/repeat-ignore', { text: '忽略掉的片語' });
    ok(r.data.repeat_ignore.includes('忽略掉的片語') && !(await j('GET', `${url}/repeats`)).data.items.some(x => x.text === '忽略掉的片語'), '重複寫法：按過忽略的片語不再列出');
    ok((await j('POST', '/api/writing/repeat-ignore', { text: '' })).status === 400, '重複寫法：忽略空白被拒絕');
    const after = (await j('GET', url)).data;
    ok(JSON.stringify(after) === JSON.stringify(before), '重複寫法：找重複不會改動對話檔');
    ok(JSON.stringify((await j('POST', '/api/prompt-preview', { char_id: rc.id, chat_id: ch.id })).data.messages) === JSON.stringify(pv0.messages),
      '重複寫法：送給 AI 的提示詞完全不受影響');
    r = await j('PUT', '/api/settings', { repeat_ignore: 'not-a-list' });
    ok(r.status === 200 && JSON.stringify(r.data.settings.repeat_ignore) === '[]', '重複寫法：清除忽略清單（不是清單時當成空的）');
    await j('DELETE', `/api/characters/${rc.id}`);
  }
  // ---------- 預覽伺服器：資料、內附的 Node.js、瀏覽器快取都放在暫存資料夾；每次從乾淨的資料開始 ----------
  {
    const pv = fs.readFileSync(path.join(PROJ, 'tools/preview.js'), 'utf8');
    ok(['TAVERN_DATA_DIR', 'TAVERN_CONFIG', 'TAVERN_WINDOW_FILE', 'TAVERN_DOWNLOAD_DIR', 'TAVERN_PROFILE_DIR', 'TAVERN_RUNTIME_DIR'].every(k => new RegExp(`process\\.env\\.${k} \\|\\|= path\\.join\\(dir,`).test(pv)),
      '預覽伺服器：所有資料位置（含內附的 Node.js）都指到預覽資料夾，不碰專案的 userdata、runtime、data');
    ok(/TAVERN_PREVIEW_KEEP/.test(pv) && /!custom && .*!\(await portInUse/.test(pv) && /removePath\(dir/.test(pv),
      '預覽伺服器：每次從乾淨的資料開始（自己指定的資料夾、埠上已經有預覽在跑、設了 TAVERN_PREVIEW_KEEP 時不清）');
    const chatJs = fs.readFileSync(path.join(PROJ, 'public/js/chat.js'), 'utf8');
    ok(/if \(!st\) \{ if \(\+\+fails >= 5\) break; continue; \}/.test(chatJs), '記憶狀態輪詢：一時問不到不算整理完，連續 5 次才放棄');
  }

  console.log(`\n${pass} passed, ${failN} failed`);
  process.exit(failN ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
