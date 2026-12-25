"""給 GitHub Actions 用的：接回網站上現有的圖資、組出要發布的網站。

  python tools/build_site.py restore https://帳號.github.io/儲存庫/
      把網站上目前的 status.json 和圖資檔抓回「空域圖資/」，更新時才能跟上一版比對、保留可回退的版本。
      網站上還沒有圖資（第一次發布）就略過；其他錯誤直接失敗，網站維持原樣不會被蓋掉。
  python tools/build_site.py build
      把 web/ 和目前用得到的圖資組成 _site/，交給 GitHub Pages 發布。
"""
import json
import re
import shutil
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DATA, WEB, OUT = ROOT / "空域圖資", ROOT / "web", ROOT / "_site"
SAFE = re.compile(r"[^/\\:?#]+\.geojson")
SCHEDULE = "每天自動檢查兩次（清晨 4 點、中午 12 點左右），有新版會自己換上。"


def get(url, limit):
    req = urllib.request.Request(url, headers={"User-Agent": "preflight-check/1.0"})
    with urllib.request.urlopen(req, timeout=60) as r:
        body = r.read(limit + 1)
    if len(body) > limit:
        raise ValueError(f"{url} 太大")
    return body


def files(status):
    names = [v["file"] for s in status.get("sources", {}).values() for v in s.get("versions", [])]
    bad = [n for n in names if not SAFE.fullmatch(n)]
    if bad:
        raise ValueError(f"檔名怪怪的：{bad}")
    return names


def restore(site, get=get):
    site = site.rstrip("/") + "/"
    try:
        status = json.loads(get(site + "data/status.json", 2_000_000))
    except urllib.error.HTTPError as e:
        if e.code == 404:
            print("網站上還沒有圖資，從頭抓。")
            return
        raise
    DATA.mkdir(exist_ok=True)
    for name in files(status):
        (DATA / name).write_bytes(get(site + "data/" + urllib.parse.quote(name), 40_000_000))
    for k in ("manual", "schedule"):
        status.pop(k, None)
    (DATA / "status.json").write_text(json.dumps(status, ensure_ascii=False, indent=1), encoding="utf-8")
    print("接回網站上的圖資：", "、".join(files(status)))


def build():
    status = json.loads((DATA / "status.json").read_text(encoding="utf-8"))
    if OUT.exists():
        shutil.rmtree(OUT)
    shutil.copytree(WEB, OUT)
    (OUT / "data").mkdir()
    for name in files(status):
        if (DATA / name).exists():
            shutil.copy2(DATA / name, OUT / "data" / name)
    status.update(manual=False, schedule=SCHEDULE)
    (OUT / "data" / "status.json").write_text(json.dumps(status, ensure_ascii=False), encoding="utf-8")
    (OUT / ".nojekyll").write_text("")
    print("網站組好了：", sorted(p.name for p in (OUT / "data").iterdir()))


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    if sys.argv[1:2] == ["restore"] and len(sys.argv) == 3:
        restore(sys.argv[2])
    elif sys.argv[1:] == ["build"]:
        build()
    else:
        sys.exit(__doc__)
