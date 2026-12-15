"""建立背單字用的單字表 site/vocab.json。

來源（下載後快取在 .cache/vocab/，已 gitignore）：
- 國立國語院〈한국어 학습용 어휘 목록〉(2003)：選字、等級（A 初級／B 中級）、詞頻順序。公共누리 第 1 類。
- tano-word-list（改編自國立國語院《한국어기초사전》，CC BY-SA 4.0）：韓文例句、英文釋義（翻譯參考）。
- scripts/vocab_zh.tsv：繁體中文意思與例句翻譯（id、中文、例句中譯、可選的自訂韓文例句）。

用法:
  python scripts/build_vocab.py                  # 產生 site/vocab.json
  python scripts/build_vocab.py --todo 200       # 列出尚未有中文的前 200 筆
  python scripts/build_vocab.py --translate 400  # 用 Gemini 翻譯尚未有中文的前 400 筆（省略數字＝全部）
                                                 # 金鑰讀環境變數 GEMINI_API_KEY 或 worker/.dev.vars
"""
import csv
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from collections import defaultdict
from pathlib import Path

import xlrd

PROJECT = Path(__file__).resolve().parent.parent
CACHE = PROJECT / ".cache" / "vocab"
ZH = PROJECT / "scripts" / "vocab_zh.tsv"
OUT = PROJECT / "site" / "vocab.json"
DEV_VARS = PROJECT / "worker" / ".dev.vars"
BATCH = 40          # 每次請求翻譯幾個字
PAUSE = 7           # 每次請求間隔（秒），配合免費額度的每分鐘請求數限制

SOURCES = {
    "nikl.xls": "https://raw.githubusercontent.com/giannakoreanteacher-create/kja_study/"
    "778a8e6be735390393ca2b34c62a841bfa9741a0/%ED%95%9C%EA%B5%AD%EC%96%B4%20%ED%95%99%EC%8A%B5%EC%9A%A9%20%EC%96%B4%ED%9C%98%20%EB%AA%A9%EB%A1%9D.xls",
    "tano.json": "https://raw.githubusercontent.com/iryna-dolid/tano-word-list/"
    "eb570d294b95fce660762606513aecddd973846f/words.json",
}

# 原表詞性縮寫 → (tano 詞性, 中文)
POS = {
    "명": ("noun", "名詞"), "동": ("verb", "動詞"), "형": ("adjective", "形容詞"),
    "부": ("adverb", "副詞"), "의": ("dependent noun", "依存名詞"), "관": ("determiner", "冠形詞"),
    "대": ("pronoun", "代名詞"), "수": ("numeral", "數詞"), "감": ("interjection", "感嘆詞"),
    "보": ("verb", "補助用言"), "고": ("noun", "專有名詞"), "불": ("", "縮略語"),
}


def fetch(name: str) -> Path:
    p = CACHE / name
    if not p.exists():
        CACHE.mkdir(parents=True, exist_ok=True)
        print(f"下載 {name}")
        urllib.request.urlretrieve(SOURCES[name], p)
    return p


def load_nikl():
    """回傳 A、B 級詞條，依等級、詞頻排名排序。id 為原表的列號（固定不變）。"""
    sheet = xlrd.open_workbook(fetch("nikl.xls")).sheet_by_index(0)
    rows = []
    for i in range(1, sheet.nrows):
        rank, word, pos, note, level = sheet.row_values(i)
        if level not in ("A", "B"):
            continue
        rows.append({
            "id": i, "word": word, "ko": re.sub(r"\d+$", "", word), "pos": pos,
            "note": note, "level": level, "rank": rank if rank != "" else 99999,
        })
    rows.sort(key=lambda r: (r["level"], r["rank"], r["id"]))
    return rows


def load_tano():
    idx = defaultdict(list)
    for x in json.loads(fetch("tano.json").read_text()):
        idx[(x["korean"], x["pos"])].append(x)
    for v in idx.values():
        v.sort(key=lambda x: x.get("frequency_rank") or 99999)
    return idx


def load_zh():
    if not ZH.exists():
        return {}
    out = {}
    with ZH.open(encoding="utf-8") as f:
        for row in csv.reader(f, delimiter="\t"):
            if not row or row[0].startswith("#"):
                continue
            row += [""] * (4 - len(row))
            out[int(row[0])] = {"zh": row[1].strip(), "exZh": row[2].strip(), "ex": row[3].strip()}
    return out


def dev_var(name: str) -> str:
    if os.environ.get(name):
        return os.environ[name]
    if DEV_VARS.exists():
        for line in DEV_VARS.read_text(encoding="utf-8").splitlines():
            k, sep, v = line.partition("=")
            if sep and k.strip() == name:
                return v.split(" #")[0].strip().strip("\"'")
    return ""


TRANSLATE_PROMPT = """你是韓語詞典編輯，讀者是母語為繁體中文（台灣用語）的韓語學習者。
以下每個韓語單字附有詞性、漢字或用法提示、英文釋義、韓文例句（可能為空）。請為每個字輸出：
- zh：精簡的繁體中文意思，20 字以內，多個意思用「；」分隔，依提示選擇正確的詞義（同形詞以漢字提示為準）
- ex：若提供的例句為空，寫一句簡短、適合初中級的韓文例句；否則輸出空字串
- exZh：例句（提供的或你寫的）的自然繁體中文翻譯
id 必須原樣輸出，每個輸入都要有一筆輸出。

{items}"""

SCHEMA = {
    "type": "ARRAY",
    "items": {
        "type": "OBJECT",
        "properties": {"id": {"type": "INTEGER"}, "zh": {"type": "STRING"}, "ex": {"type": "STRING"}, "exZh": {"type": "STRING"}},
        "required": ["id", "zh", "ex", "exZh"],
    },
}


def gemini(key: str, model: str, prompt: str):
    body = {
        "contents": [{"role": "user", "parts": [{"text": prompt}]}],
        "generationConfig": {"responseMimeType": "application/json", "responseSchema": SCHEMA, "temperature": 0.2},
    }
    req = urllib.request.Request(
        f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent",
        data=json.dumps(body).encode(), headers={"Content-Type": "application/json", "x-goog-api-key": key})
    with urllib.request.urlopen(req, timeout=120) as r:
        data = json.load(r)
    return json.loads("".join(p.get("text", "") for p in data["candidates"][0]["content"]["parts"]))


def translate(words, limit):
    key = dev_var("GEMINI_API_KEY")
    if not key:
        sys.exit("找不到 GEMINI_API_KEY：請設定環境變數或填入 worker/.dev.vars")
    model = dev_var("GEMINI_MODEL") or "gemini-flash-latest"
    todo = [w for w in words if not w["zh"]][:limit]
    batches = [todo[i:i + BATCH] for i in range(0, len(todo), BATCH)]
    if not batches:
        print("沒有需要翻譯的字")
        return
    # 流量提醒
    print(f"要翻譯 {len(todo)} 個字，分 {len(batches)} 次請求（模型 {model}），每次間隔 {PAUSE} 秒，約 {len(batches) * PAUSE // 60 + 1} 分鐘")
    print("免費額度有每分鐘與每日請求數限制；遇到 429／503 會等待後重試，額度用完會停止，已完成的部分會保留，重跑會接著做")
    clean = lambda s: re.sub(r"[\t\r\n]+", " ", str(s)).strip()
    done = 0
    for n, batch in enumerate(batches, 1):
        items = "\n".join(json.dumps({k: w[k] for k in ("id", "ko", "pos")} | {"hint": w["_note"], "en": w["_en"], "ex": w["ex"]},
                                       ensure_ascii=False) for w in batch)
        for attempt in range(4):
            try:
                out = gemini(key, model, TRANSLATE_PROMPT.format(items=items))
                break
            except urllib.error.HTTPError as e:
                if e.code in (429, 500, 503) and attempt < 3:
                    wait = 60 if e.code == 429 else 20 * (attempt + 1)
                    why = "請求太頻繁" if e.code == 429 else "Gemini 太忙"
                    print(f"  {e.code} {why}，{wait} 秒後重試（{attempt + 1}/3）")
                    time.sleep(wait)
                    continue
                err = {}
                try:
                    err = json.load(e).get("error", {})
                except Exception:  # noqa: BLE001
                    pass
                sys.exit(f"Gemini 錯誤 HTTP {e.code} {err.get('status', '')}：{err.get('message', '')[:200]}\n已完成 {done} 個")
            except (json.JSONDecodeError, KeyError, IndexError):
                if attempt == 3:
                    sys.exit(f"第 {n} 批回傳格式無法解析，已完成 {done} 個")
        ids = {w["id"]: w for w in batch}
        lines = []
        for o in out:
            w = ids.get(o.get("id"))
            if not w or not clean(o.get("zh", "")):
                continue
            ex = clean(o.get("ex", "")) if not w["ex"] else ""
            if not w["ex"] and not ex:
                continue
            lines.append("\t".join([str(w["id"]), clean(o["zh"]), clean(o.get("exZh", "")), ex]).rstrip("\t"))
        with ZH.open("a", encoding="utf-8") as f:
            f.write("".join(l + "\n" for l in lines))
        done += len(lines)
        print(f"  {n}/{len(batches)}：完成 {len(lines)}/{len(batch)}（累計 {done}）", flush=True)
        if n < len(batches):
            time.sleep(PAUSE)


def main():
    nikl, tano, zh = load_nikl(), load_tano(), load_zh()
    words = []
    for r in nikl:
        cands = tano.get((r["ko"], POS[r["pos"]][0]), [])
        t = cands[0] if cands else {}
        z = zh.get(r["id"], {})
        words.append({
            "id": r["id"], "ko": r["ko"], "pos": POS[r["pos"]][1], "level": r["level"],
            "zh": z.get("zh", ""), "ex": z.get("ex") or t.get("example_ko", ""), "exZh": z.get("exZh", ""),
            "_note": r["note"], "_en": t.get("gloss_en", ""), "_exEn": t.get("example_en", ""),
        })

    if "--translate" in sys.argv:
        i = sys.argv.index("--translate")
        limit = int(sys.argv[i + 1]) if i + 1 < len(sys.argv) and sys.argv[i + 1].isdigit() else 10**9
        translate(words, limit)
        return main_rebuild()

    if "--todo" in sys.argv:
        n = int(sys.argv[sys.argv.index("--todo") + 1])
        print("# id\t韓文\t詞性\t漢字/附註\t英文\t例句")
        for w in [w for w in words if not w["zh"]][:n]:
            print("\t".join(str(w[k]) for k in ("id", "ko", "pos", "_note", "_en", "ex")))
        return

    for w in words:
        for k in [k for k in w if k.startswith("_")]:
            del w[k]
    OUT.write_text(json.dumps(words, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
    levels = {lv: sum(w["level"] == lv for w in words) for lv in "AB"}
    print(f"輸出 {len(words)} 筆（初級 {levels['A']}、中級 {levels['B']}）→ {OUT.relative_to(PROJECT)}")
    for k, label in (("zh", "中文意思"), ("ex", "例句"), ("exZh", "例句翻譯")):
        miss = sum(not w[k] for w in words)
        if miss:
            print(f"  缺少{label} {miss} 筆")


def main_rebuild():
    """翻譯完重新產生 vocab.json。"""
    sys.argv = [sys.argv[0]]
    main()


if __name__ == "__main__":
    main()
