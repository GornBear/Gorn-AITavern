// 開發用的預覽伺服器（.claude/launch.json 用）：埠 8123，資料放在系統的暫存資料夾（ai-tavern-preview），
// 不會動到真正的 userdata/、不會在專案資料夾裡留下預覽資料，也不會和平常用的 8000 搶埠。
// 要換位置可以設定 TAVERN_PREVIEW_DIR（整個資料夾），或個別設定 PORT、TAVERN_DATA_DIR、TAVERN_CONFIG、TAVERN_WINDOW_FILE
'use strict';
const path = require('path');
const dir = process.env.TAVERN_PREVIEW_DIR || path.join(require('os').tmpdir(), 'ai-tavern-preview');
process.env.PORT ||= '8123';
process.env.TAVERN_DATA_DIR ||= path.join(dir, 'userdata');
process.env.TAVERN_CONFIG ||= path.join(dir, 'config.json');
process.env.TAVERN_WINDOW_FILE ||= path.join(dir, 'window.json');
process.env.TAVERN_DOWNLOAD_DIR ||= path.join(dir, 'downloads'); // 匯出時直接存檔：不寫進真正的下載資料夾
process.env.TAVERN_PROFILE_DIR ||= path.join(dir, 'app-profile'); // 清理快取：不碰真正的 data/app-profile
process.env.TAVERN_NO_OPEN_LINK ||= '1'; // 「用預設瀏覽器開啟」不真的開瀏覽器
console.log(`  預覽用的資料：${dir}`);
require('../server');
