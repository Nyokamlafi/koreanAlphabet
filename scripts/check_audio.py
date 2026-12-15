"""檢查 site/audio 是否齊全：3,192 代表音音節 + 19 子音名稱 + 背單字的單字與例句，且每檔皆為有效、非靜音的 mp3。"""
import hashlib
import json
import subprocess
import sys
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent / "site" / "audio"
REP_FINALS = (0, 1, 4, 7, 8, 16, 17, 21)
expected = [f"{cp:04X}.mp3" for cp in range(0xAC00, 0xD7A4) if (cp - 0xAC00) % 28 in REP_FINALS] + [f"name{i}.mp3" for i in range(19)]

# 背單字：已有中文意思的字（同形詞發音相同，不檢查重複）
VOCAB = OUT.parent / "vocab.json"
words = []
if VOCAB.exists():
    for w in json.loads(VOCAB.read_text(encoding="utf-8")):
        if w["zh"]:
            words.append(f"words/{w['id']}.mp3")
            if w["ex"]:
                words.append(f"words/{w['id']}e.mp3")


def duration(p: Path) -> float:
    r = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "json", str(p)],
        capture_output=True, text=True,
    )
    try:
        return float(json.loads(r.stdout)["format"]["duration"])
    except Exception:  # noqa: BLE001
        return 0


missing = [f for f in expected + words if not (OUT / f).exists()]
bad, hashes = [], {}
for f in words:
    if (OUT / f).exists() and not 0.2 < (d := duration(OUT / f)) < 20:
        bad.append((f, d))
for f in expected:
    p = OUT / f
    if not p.exists():
        continue
    hashes.setdefault(hashlib.md5(p.read_bytes()).hexdigest(), []).append(f)
    d = duration(p)
    if not 0.2 < d < 6:
        bad.append((f, d))

dups = [v for v in hashes.values() if len(v) > 1]
print(f"缺少 {len(missing)}，長度異常 {len(bad)}，內容重複 {len(dups)} 組")
for x in missing[:20] + bad[:20] + dups[:20]:
    print(" ", x)
sys.exit(1 if missing or bad or dups else 0)
