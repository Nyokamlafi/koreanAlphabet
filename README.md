# koreanAlphabet 韓文字母發音表

給中文使用者的韓文（한글）發音學習網站，每個字都能點擊聽發音，並附羅馬拼音與注音近似音。

👉 **https://koreanalphabet.iansu231201.workers.dev/**（含雲端同步）・GitHub Pages：https://nyokamlafi.github.io/koreanAlphabet/

## 功能

### 發音
依類別分頁，點卡片即播放發音。
- **子音（19）**：基本子音與雙子音，附子音名稱（기역、니은…）、平音／激音／緊音分類
- **母音（21）**：基本母音與複合母音
- **尾音（27）**：依 7 種代表音 [k] [n] [t] [l] [m] [p] [ng] 分組，標示實際讀法（例：앍 讀 [악]）
- **子音＋母音（399）**：19 個子音 × 21 個母音的組合表，可逐列查看或顯示全表

### 組合
選擇「子音＋母音＋尾音」即時組出字並播放，涵蓋全部 11,172 個韓文音節，並顯示組成、羅馬拼音、注音近似音與實際發音。

### 練習
字卡亂序出現一個字，看到先自己唸，再顯示答案聽正確發音並查看組成、讀音、羅馬拼音與注音；選「再練」的字會在幾題後再出現。
範圍可選「無尾音（399）」、「常用字（2,350，KS X 1001）」或「全部（11,172）」。

### 背單字
仿照 Anki 的間隔重複（SM-2）背韓語單字。先看韓文想意思，再顯示中文、詞性、例句和發音，依記得的程度評「重來／困難／良好／簡單」，系統會安排下次複習的時間（學習步驟 1 分 → 10 分，之後 1 天、數天、數週…）。
- 單字表：國立國語院〈한국어 학습용 어휘 목록〉初級 982 詞、中級 2,111 詞（中級的中文翻譯以 `build_vocab.py --translate` 產生）
- 設定：每日新字上限、每日複習上限、新字來源（初級 → 中級／只背中級）；每天凌晨 4 點換日
- 進度存在瀏覽器，可匯出／匯入 JSON 備份；設定 Cloudflare Worker 後同步到 Turso，手機和電腦進度一致，離線時評分會暫存、恢復連線後補送
- 閱讀文章：背完後用今天新學的字，透過 Gemini 生成一篇短文；新字醒目標示、點了顯示意思，可切換中文翻譯、逐句播放（Google TTS）
- 流量提醒：頁面顯示今日文章與語音用量／上限，用到 80% 提醒、用完停用；上限可在設定調整（不超過 Worker 設定的天花板）

## 發音說明

- 語音為 Google Cloud Text-to-Speech 的 `ko-KR-Standard-D`（男聲），事先產生成 mp3 放在網站中，**瀏覽時不需呼叫任何外部服務**。
- 單獨一個字時，尾音只有 7 種代表音（닭→[닥]、값→[갑]），所以複合尾音的字播放其代表音字的錄音，以符合韓語標準發音。
- 羅馬拼音採用韓國文化觀光部的「國語羅馬字表記法」。
- 注音僅為近似音，韓語的平音、激音、緊音在注音上無法區分，請以實際聲音為準。
- 背單字的單字與例句同樣以 `ko-KR-Standard-D` 事先產生，放在 `site/audio/words/<id>.mp3`（例句為 `<id>e.mp3`）。
- 已知限制：部分罕用字和相近的常用字被語音引擎讀成相同聲音（例如 썍／섹、뚁／똑、킈／퀴），罕用字的發音可能不準。

## 構建方式

使用 Nix flake 建立開發環境，網站為純靜態 HTML／CSS／JavaScript，不需建置。

```bash
nix develop                        # 進入開發環境（python、ffmpeg、gh）
python scripts/build_vocab.py      # 產生背單字的單字表 site/vocab.json
python scripts/gen_audio.py        # 產生缺少的語音檔（需 Google Cloud TTS 金鑰，見下方）
python scripts/check_audio.py      # 檢查語音檔是否齊全、長度正常
python -m http.server -d site 8000 # 本機預覽 http://localhost:8000
node --test scripts/test_srs.mjs   # 間隔重複計算的測試
```

- 單字表：`build_vocab.py` 下載原始資料到 `.cache/vocab/`（已 gitignore），合併 `scripts/vocab_zh.tsv` 的中文意思與例句翻譯後輸出 `site/vocab.json`；`--todo N` 列出尚未翻譯的字
- 流量提醒：`gen_audio.py` 送出前會顯示本次要合成的字元數與佔每月免費額度的比例，超過 80% 時要求確認（`--yes` 略過）

- 語音金鑰：在 Google Cloud 啟用 Cloud Text-to-Speech API 並建立 API 金鑰（API 限制只開 Text-to-Speech），填入 `worker/.dev.vars` 的 `GOOGLE_TTS_KEY=`（已 gitignore）或設定環境變數 `GOOGLE_TTS_KEY`；`python3 scripts/check_vars.py` 可檢查各金鑰是否可用（只顯示結果，不顯示金鑰）
- 部署：push 到 `main` 後，GitHub Actions 會自動將 `site/` 發佈到 GitHub Pages

## 雲端同步與閱讀文章（Cloudflare Worker）

`worker/` 是背單字的後端，保管所有金鑰，代為存取 Turso（進度）、Gemini（文章）、Google TTS（文章語音）。所有請求都要帶通關密碼；同一 IP 每天密碼錯 20 次會暫時封鎖；文章與語音有每日上限。

1. 準備金鑰（建議每把只開需要的 API）
   - `GEMINI_API_KEY`：Google AI Studio。免費額度只適用於**未啟用帳單**的專案
   - `GOOGLE_TTS_KEY`：已啟用 Cloud Text-to-Speech 的 Google Cloud 專案，API 限制只開 Text-to-Speech
   - `TURSO_URL`、`TURSO_AUTH_TOKEN`：`turso db create`、`turso db tokens create <資料庫>`
   - `APP_TOKEN`：自訂通關密碼，建議 20 字以上（`openssl rand -base64 24`）
2. 本機：把上面五項寫進 `worker/.dev.vars`（已 gitignore），`python3 scripts/check_vars.py` 檢查是否都能用（只顯示結果）
3. 本機測試：`cd worker && npm install && npx wrangler dev`（http://localhost:8787）
4. 部署：Cloudflare 串接 GitHub（Workers Builds），push 到 `main` 且 `worker/` 有變動時自動部署
   - Cloudflare 主控台 → Workers & Pages → 建立 → 匯入 Git 存放庫 → 選 `Nyokamlafi/koreanAlphabet`
   - 專案名稱 `koreanalphabet`（必須與 `worker/wrangler.toml` 的 `name` 相同）、正式分支 `main`、根目錄 `worker`、部署指令 `npx wrangler deploy`
   - 建置監看路徑包含 `worker/*` 與 `site/*`（Worker 也提供網站，網站變動時要一起部署）
   - Worker → 設定 → 變數和祕密：以「祕密」類型加入上面五項金鑰（不要放在建置變數）
5. Worker 網址同時是網站首頁（`site/` 由 Worker 的靜態資源提供，API 在 `/api/*`）。在 Worker 網址上開背單字頁時只需填通關密碼；在 GitHub Pages 上則填入 Worker 網址與通關密碼，按「儲存並同步」。第一次同步時，若雲端還沒有進度，會把這台裝置的進度搬上去

資料表在第一次請求時自動建立。非機密設定（模型、語音、允許的網址、每日上限天花板、時區）在 `worker/wrangler.toml`。

## 資料來源

- 單字選字與等級：國立國語院〈한국어 학습용 어휘 목록〉（2003），[公共누리 第 1 類（出處標示）](https://www.kogl.or.kr/info/license.do)
- 韓文例句：[tano-word-list](https://github.com/iryna-dolid/tano-word-list)，改編自國立國語院《한국어기초사전》（[krdict.korean.go.kr](https://krdict.korean.go.kr)），CC BY-SA 4.0。`site/vocab.json` 依同一授權（CC BY-SA 4.0）釋出；本專案加上繁體中文意思與例句翻譯，並為部分詞條改寫例句
