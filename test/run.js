// 執行測試：npm test
// 啟動假的 AI 服務與一個使用暫存資料夾的酒館伺服器，跑完 api.test.js 後全部清掉；不會動到你的 userdata/（存檔與金鑰）
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');

const { removePath } = require('../lib/util'); // 不用 fs.rmSync：Node.js 23、25 在 Windows 上遇到中文路徑會無聲當掉

const ROOT = path.join(__dirname, '..');
// 以前的測試被中斷（Ctrl+C、當機）留下的暫存資料夾：超過一天的先清掉（正在跑的另一組測試不會被清到）
for (const n of fs.readdirSync(os.tmpdir()).filter(n => /^tavern-test-/.test(n))) {
  const p = path.join(os.tmpdir(), n);
  try { if (Date.now() - fs.statSync(p).mtimeMs > 86400000) removePath(p, { retries: 2, delay: 100 }); } catch { /* 清不掉：下次再試 */ }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-test-'));
const children = [];

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  s.on('error', reject);
});
const start = (args, env, readyText) => new Promise((resolve, reject) => {
  const p = spawn(process.execPath, args, { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(p);
  let out = '';
  const timer = setTimeout(() => reject(new Error(`啟動逾時：${args.join(' ')}\n${out}`)), 15000);
  const onData = d => {
    out += d;
    const m = readyText.exec(out);
    if (m) { clearTimeout(timer); resolve(m); }
  };
  p.stdout.on('data', onData);
  p.stderr.on('data', d => (out += d));
  p.on('exit', code => { clearTimeout(timer); reject(new Error(`程序提早結束（${code}）：${args.join(' ')}\n${out}`)); });
});
let cleaned = false;
function cleanup() {
  if (cleaned) return;
  cleaned = true;
  for (const p of children) { try { p.kill(); } catch { } }
  // 子程序剛結束時 Windows 可能還鎖著檔案：多試幾次
  try { removePath(tmp, { retries: 5, delay: 200 }); } catch (e) { console.warn(`暫存資料夾沒有清乾淨：${tmp}（${e.code || e.message}），下次跑測試時會清掉`); }
}
// 按 Ctrl+C、關掉主控台中斷測試：一樣停掉子程序、清掉暫存資料夾
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) { try { process.on(sig, () => { cleanup(); process.exit(130); }); } catch { /* 這個平台沒有這個訊號 */ } }

(async () => {
  const logDir = path.join(tmp, 'mock');
  fs.mkdirSync(logDir);
  const mockPort = Number((await start([path.join(__dirname, 'mock-openai.js')], { MOCK_LOG_DIR: logDir }, /MOCK_READY (\d+)/))[1]);
  const port = await freePort();
  await start(['server.js'], {
    PORT: String(port), HOST: '127.0.0.1',
    TAVERN_DATA_DIR: path.join(tmp, 'data'), TAVERN_CONFIG: path.join(tmp, 'config.json'), TAVERN_WINDOW_FILE: path.join(tmp, 'window.json'), TAVERN_RUNTIME_DIR: path.join(tmp, 'runtime'),
    TAVERN_DOWNLOAD_DIR: path.join(tmp, 'downloads'), // 匯出時直接存檔：寫到暫存資料夾，不碰真正的下載資料夾
    TAVERN_PROFILE_DIR: path.join(tmp, 'app-profile'), // 清理快取：不碰真正的 data/app-profile
    OPENAI_API_KEY: '', GEMINI_API_KEY: '', ANTHROPIC_API_KEY: '',
    TAVERN_GEMINI_URL: `http://127.0.0.1:${mockPort}/gemini`, // Gemini 原生 API 改連假的服務
    TAVERN_UPDATE_URL: `http://127.0.0.1:${mockPort}/github/releases/latest`, // 檢查更新改連假的服務
    TAVERN_NO_OPEN_LINK: '1', // 「用預設瀏覽器開啟」只檢查網址，不真的開瀏覽器
  },/http:\/\/127\.0\.0\.1:\d+/);
  // 伺服器記錄存成檔案：測試可以檢查某些操作不會印出錯誤
  const serverLog = path.join(tmp, 'server.log');
  const srv = children[children.length - 1];
  for (const s of [srv.stdout, srv.stderr]) s.on('data', d => fs.appendFileSync(serverLog, d));

  const code = await new Promise(resolve => {
    const t = spawn(process.execPath, [path.join(__dirname, 'api.test.js')], {
      cwd: ROOT, stdio: 'inherit',
      env: { ...process.env, TEST_BASE: `http://127.0.0.1:${port}`, MOCK_URL: `http://127.0.0.1:${mockPort}`, MOCK_LOG_DIR: logDir, SERVER_LOG: serverLog, TAVERN_DATA_DIR: path.join(tmp, 'data'), TAVERN_CONFIG: path.join(tmp, 'config.json'), TAVERN_WINDOW_FILE: path.join(tmp, 'window.json'), TAVERN_RUNTIME_DIR: path.join(tmp, 'runtime'), TAVERN_DOWNLOAD_DIR: path.join(tmp, 'downloads'), TAVERN_PROFILE_DIR: path.join(tmp, 'app-profile') },
    });
    t.on('exit', resolve);
  });
  cleanup();
  process.exit(code);
})().catch(e => { console.error(e.message || e); cleanup(); process.exit(1); });
