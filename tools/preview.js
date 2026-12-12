// 開發用的預覽伺服器（.claude/launch.json 用）：埠 8123，資料放在系統的暫存資料夾（ai-tavern-preview），
// 不會動到真正的 userdata/、runtime/（內附的 Node.js）、data/app-profile，不會在專案資料夾裡留下預覽資料，也不會和平常用的 8000 搶埠。
// 每次啟動都從乾淨的資料開始（上一次預覽留下的角色、垃圾桶、備份清掉），測試結果不會被舊資料影響；
// 要沿用上一次的預覽資料時設定 TAVERN_PREVIEW_KEEP=1。
// 要換位置可以設定 TAVERN_PREVIEW_DIR（整個資料夾；自己指定的資料夾不會被清掉），或個別設定 PORT、TAVERN_DATA_DIR、TAVERN_CONFIG、TAVERN_WINDOW_FILE
'use strict';
const path = require('path');
const net = require('net');
const { removePath } = require('../lib/util');
const custom = !!process.env.TAVERN_PREVIEW_DIR;
const dir = custom ? path.resolve(process.env.TAVERN_PREVIEW_DIR) : path.join(require('os').tmpdir(), 'ai-tavern-preview');
process.env.PORT ||= '8123';
process.env.TAVERN_DATA_DIR ||= path.join(dir, 'userdata');
process.env.TAVERN_CONFIG ||= path.join(dir, 'config.json');
process.env.TAVERN_WINDOW_FILE ||= path.join(dir, 'window.json');
process.env.TAVERN_DOWNLOAD_DIR ||= path.join(dir, 'downloads'); // 匯出時直接存檔：不寫進真正的下載資料夾
process.env.TAVERN_PROFILE_DIR ||= path.join(dir, 'app-profile'); // 清理快取：不碰真正的 data/app-profile
process.env.TAVERN_RUNTIME_DIR ||= path.join(dir, 'runtime'); // 刪除／重建內附的 Node.js：不碰專案真正的 runtime/
process.env.TAVERN_NO_OPEN_LINK ||= '1'; // 「用預設瀏覽器開啟」不真的開瀏覽器

/** 這個埠上已經有程式在執行（例如上一個預覽還開著）：這時不能清資料，伺服器會直接接上那一個 */
const portInUse = port => new Promise(resolve => {
  const s = net.connect(port, '127.0.0.1');
  s.once('connect', () => { s.destroy(); resolve(true); });
  s.once('error', () => resolve(false));
});

(async () => {
  // 只清預設的暫存資料夾：自己指定的 TAVERN_PREVIEW_DIR 可能放著別的東西
  if (!custom && process.env.TAVERN_PREVIEW_KEEP !== '1' && !(await portInUse(Number(process.env.PORT)))) {
    try { removePath(dir, { retries: 3, delay: 100 }); } catch (e) { console.warn(`  清不掉上一次的預覽資料（${e.code || e.message}），沿用舊資料`); }
  }
  console.log(`  預覽用的資料：${dir}${process.env.TAVERN_PREVIEW_KEEP === '1' ? '（沿用上一次的）' : ''}`);
  require('../server');
})();
