"""給 GitHub Actions 用的：接回網站上現有的圖資、組出要發布的網站。

  python tools/build_site.py restore https://帳號.github.io/儲存庫/
      把網站上目前的 status.json 和圖資檔抓回「空域圖資/」，更新時才能跟上一版比對、保留可回退的版本。
      網站上還沒有圖資（第一次發布）就略過；其他錯誤直接失敗，網站維持原樣不會被蓋掉。
  python tools/build_site.py build
      把 web/ 和目前用得到的圖資組成 _site/，交給 GitHub Pages 發布。
      禁飛區、限航區任何一種沒有完整可用的圖資，就直接失敗，不發布（網站維持上一版）。
"""
import datetime as dt
import hashlib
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
REQUIRED = ("zones", "restricted")
TW = dt.timezone(dt.timedelta(hours=8))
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


def check(name, body, v):
    """圖資檔要是完整的：格式對、有內容、筆數和內容摘要都跟清單上寫的一樣。不對就丟出錯誤。"""
    geo = json.loads(body)
    feats = geo.get("features") if isinstance(geo, dict) and geo.get("type") == "FeatureCollection" else None
    if not isinstance(feats, list) or not feats:
        raise ValueError(f"{name} 不是正常的圖資檔")
    if "count" in v and len(feats) != v["count"]:
        raise ValueError(f"{name} 應該有 {v['count']} 筆，實際 {len(feats)} 筆")
    sha = hashlib.sha256(json.dumps(geo, ensure_ascii=False, sort_keys=True).encode()).hexdigest()[:16]
    if "sha" in v and sha != v["sha"]:
        raise ValueError(f"{name} 的內容跟清單上的摘要對不起來")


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
    versions = {v["file"]: v for s in status.get("sources", {}).values() for v in s.get("versions", [])}
    for name in files(status):
        body = get(site + "data/" + urllib.parse.quote(name), 40_000_000)
        check(name, body, versions[name])   # 網站上的檔壞了就停下來，不要拿壞檔當比對基準
        (DATA / name).write_bytes(body)
    for k in ("manual", "schedule"):
        status.pop(k, None)
    (DATA / "status.json").write_text(json.dumps(status, ensure_ascii=False, indent=1), encoding="utf-8")
    print("接回網站上的圖資：", "、".join(files(status)))


def usable(status, today):
    """只留下檔案在、而且完整的版本；禁飛區、限航區今天都要有能用的一版，不然就不發布。"""
    files(status)   # 先擋掉怪檔名
    problems = []
    for key, src in status.get("sources", {}).items():
        keep = []
        for v in src.get("versions", []):
            try:
                check(v["file"], (DATA / v["file"]).read_bytes(), v)
                keep.append(v)
            except (OSError, ValueError) as e:
                print(f"略過 {v['file']}：{e}")
        src["versions"] = keep
    for key in REQUIRED:
        if not any(v["effective"] <= today for v in status.get("sources", {}).get(key, {}).get("versions", [])):
            err = status.get("sources", {}).get(key, {}).get("error")
            problems.append(f"{key} 沒有今天能用的完整圖資" + (f"（{err}）" if err else ""))
    if problems:
        raise SystemExit("不發布，網站維持上一版：" + "；".join(problems))
    return status


def build(today=None):
    today = today or dt.datetime.now(TW).date().isoformat()
    status = usable(json.loads((DATA / "status.json").read_text(encoding="utf-8")), today)
    if OUT.exists():
        shutil.rmtree(OUT)
    shutil.copytree(WEB, OUT)
    (OUT / "data").mkdir()
    for name in files(status):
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
