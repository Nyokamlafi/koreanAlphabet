"""建立背單字用的單字表 site/vocab.json。

來源（下載後快取在 .cache/vocab/，已 gitignore）：
- 國立國語院〈한국어 학습용 어휘 목록〉(2003)：選字、等級（A 初級／B 中級）、詞頻順序。公共누리 第 1 類。
- tano-word-list（改編自國立國語院《한국어기초사전》，CC BY-SA 4.0）：韓文例句、英文釋義（翻譯參考）。
- scripts/vocab_zh.tsv：繁體中文意思與例句翻譯（id、中文、例句中譯、可選的自訂韓文例句）。

用法:
  python scripts/build_vocab.py              # 產生 site/vocab.json
  python scripts/build_vocab.py --todo 200   # 列出尚未有中文的前 200 筆（翻譯用）
"""
import csv
import json
import re
import sys
import urllib.request
from collections import defaultdict
from pathlib import Path

import xlrd

PROJECT = Path(__file__).resolve().parent.parent
CACHE = PROJECT / ".cache" / "vocab"
ZH = PROJECT / "scripts" / "vocab_zh.tsv"
OUT = PROJECT / "site" / "vocab.json"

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


if __name__ == "__main__":
    main()
