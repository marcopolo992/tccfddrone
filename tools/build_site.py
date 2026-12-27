"""給 GitHub Actions 用的：接回網站上現有的圖資、組出要發布的網站。

  python tools/build_site.py restore https://帳號.github.io/儲存庫/ [--first]
      把網站上目前的 status.json 和圖資檔抓回「空域圖資/」，更新時才能跟上一版比對、保留可回退的版本。
      只有加 --first（這個儲存庫從來沒發布過）時，網站上沒有圖資才可以從頭抓；
      否則接不回來就失敗，網站維持原樣（免得網站暫時壞掉時，用沒有比對基準的新資料蓋過去）。
  python tools/build_site.py build [--ci]
      把 web/ 和目前用得到的圖資組成 _site/，交給 GitHub Pages 發布。
      禁飛區、限航區任何一種沒有今天能用的完整圖資，就直接失敗，不發布（網站維持上一版）。
      --ci：還要確認這次真的有跑過更新程式（每個來源的「上次嘗試」時間都在環境變數 UPDATE_STARTED 之後；
            沒有這個變數就看兩小時內）。
"""
import datetime as dt
import hashlib
import json
import os
import re
import shutil
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import airspace_update as air   # noqa: E402  欄位檢查跟更新程式用同一套

DATA, WEB, OUT = ROOT / "空域圖資", ROOT / "web", ROOT / "_site"
SAFE = re.compile(r"[^/\\:?#]+\.geojson")
REQUIRED = ("zones", "restricted")
LOWER, KINDS, shape_ok = air.LOWER, air.KINDS, air.shape_ok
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


def check(name, body, v, key=None):
    """圖資檔要是完整的：清單欄位齊全、格式對、每筆都是面、筆數和內容摘要都跟清單上寫的一樣。不對就丟出錯誤。"""
    if not all(v.get(k) for k in ("count", "sha", "effective")):
        raise ValueError(f"{name} 在清單上缺了筆數、摘要或生效日")
    geo = json.loads(body)
    feats = geo.get("features") if isinstance(geo, dict) and geo.get("type") == "FeatureCollection" else None
    if not isinstance(feats, list) or not feats:
        raise ValueError(f"{name} 不是正常的圖資檔")
    for f in feats:
        if not shape_ok(f.get("geometry") if isinstance(f, dict) else None):
            raise ValueError(f"{name} 裡有不是正常範圍（面）的資料")
        # 判斷燈號要用到的欄位都要在；限航區每筆的生效日要跟清單上的一樣
        if not air.feature_ok(f, v["effective"] if key == "restricted" else None) \
                or ("effective" in f["properties"] and f["properties"]["effective"] != v["effective"]):
            raise ValueError(f"{name} 裡有缺欄位或欄位不對的資料")
    if len(feats) != v["count"]:
        raise ValueError(f"{name} 應該有 {v['count']} 筆，實際 {len(feats)} 筆")
    sha = hashlib.sha256(json.dumps(geo, ensure_ascii=False, sort_keys=True).encode()).hexdigest()[:16]
    if sha != v["sha"] or (v.get("file_sha") and air.file_sha(body) != v["file_sha"]):
        raise ValueError(f"{name} 的內容跟清單上的摘要對不起來")


def restore(site, get=get, first=False):
    site = site.rstrip("/") + "/"
    try:
        status = json.loads(get(site + "data/status.json", 2_000_000))
    except urllib.error.HTTPError as e:
        if e.code == 404 and first:
            print("第一次發布，網站上還沒有圖資，從頭抓。")
            return
        raise
    # 清單要有禁飛區、限航區，而且各有版本：網站回了空白清單也接下去的話，更新程式會從頭抓，失去上一版的比對基準
    lacking = [k for k in REQUIRED if not (status.get("sources") or {}).get(k, {}).get("versions")]
    if lacking:
        raise ValueError(f"網站上的圖資清單缺了 {'、'.join(lacking)}，接不回來")
    DATA.mkdir(exist_ok=True)
    versions = {v["file"]: (k, v) for k, s in status.get("sources", {}).items() for v in s.get("versions", [])}
    for name in files(status):
        body = get(site + "data/" + urllib.parse.quote(name), 40_000_000)
        check(name, body, versions[name][1], versions[name][0])   # 網站上的檔壞了就停下來，不要拿壞檔當比對基準
        (DATA / name).write_bytes(body)
    for k in ("manual", "schedule"):
        status.pop(k, None)
    (DATA / "status.json").write_text(json.dumps(status, ensure_ascii=False, indent=1), encoding="utf-8")
    print("接回網站上的圖資：", "、".join(files(status)))


def usable(status, today):
    """只留下檔案在、而且完整的版本；禁飛區、限航區今天都要有能用的一版，不然就不發布。"""
    files(status)   # 先擋掉怪檔名
    problems, warns = [], []
    pick = lambda vs: [v for v in vs if isinstance(v, dict) and isinstance(v.get("effective"), str)
                       and v["effective"] <= today and not v.get("blocked")][-1:]
    for key, src in status.get("sources", {}).items():
        meant, keep = pick(src.get("versions", [])), []
        # 禁飛區、限航區任何一版缺了生效日：判斷不出它是不是今天該用的，不能悄悄略過改用別版
        if key in REQUIRED and any(not isinstance(v, dict) or not isinstance(v.get("effective"), str) for v in src.get("versions", [])):
            problems.append(f"{key} 有版本缺了生效日，判斷不出今天該用哪一版")
        for v in src.get("versions", []):
            try:
                check(v["file"], (DATA / v["file"]).read_bytes(), v, key)
                keep.append(v)
            except (OSError, ValueError) as e:
                print(f"略過 {v['file']}：{e}")
        src["versions"] = keep
        # 更新程式選好今天要用的那版檔案不合格：不能悄悄改用同一天的舊版，還留著「剛檢查成功」的時間
        if key in REQUIRED and meant and meant[0] not in keep:
            problems.append(f"{key} 今天該用的 {meant[0]['file']} 不完整")
    for key in REQUIRED:
        src = status.get("sources", {}).get(key, {})
        now = [v for v in src.get("versions", []) if v["effective"] <= today and not v.get("blocked")]
        err = f"（{src['error']}）" if src.get("error") else ""
        # 跟手機用同一套規則：今天該用的是「已生效裡最新的」；官方已經生效的新版沒抓到，就不能拿舊版充數
        missed = [a["effective"] for a in src.get("announced", []) if a["effective"] <= today and (not now or a["effective"] > now[-1]["effective"])]
        if not src.get("versions"):
            problems.append(f"{key} 沒有完整的圖資檔{err}")
        elif not now:
            # 有檔案，但今天該用的那版暫停使用了：照樣發布，暫停的標記和另一項的新資料（例如新的紅區）才送得到手機，
            # 手機會顯示沒有能用的圖資、不能當準。不發布的話，網站上的舊清單還把那版當成可以用
            warns.append(f"{key} 今天沒有能用的版本（都暫停使用或還沒生效）{err}；網頁會顯示不能當準")
        elif missed:
            # 照樣發布：手機用同一套規則，會顯示「新版已經生效，但還沒更新到」（不能當準）。
            # 不發布的話，網站上還是昨天那份清單，先抓好、現在沒通過檢查的這版在那份裡還沒標暫停，會被當成目前最新
            warns.append(f"{key} 的 {missed[-1]} 新版已經生效，手上沒有完整的檔{err}；網頁會顯示不能當準")
    for w in warns:
        print("注意：" + w)
    if problems:
        raise SystemExit("不發布，網站維持上一版：" + "；".join(problems))
    return status


def tried(status, now, since=None, hours=2):
    """這次真的有跑更新程式：每個來源的「上次嘗試」都在這次開始更新之後（沒給開始時間就看兩小時內）、而且不比現在晚。
    更新程式半路當掉時，不要把舊狀態再發布一次。"""
    for key in REQUIRED:
        t = status.get("sources", {}).get(key, {}).get("last_try")
        try:
            at = dt.datetime.fromisoformat(t) if t else None
            ok = at is not None and at <= now and (at >= since if since else now - at < dt.timedelta(hours=hours))
        except (TypeError, ValueError):
            ok = False
        if not ok:
            raise SystemExit(f"不發布：{key} 這次沒有跑到更新（上次嘗試 {t or '沒有紀錄'}）")


def build(today=None, ci=False, now=None, since=None):
    now = now or dt.datetime.now(TW)
    today = today or now.date().isoformat()
    status = json.loads((DATA / "status.json").read_text(encoding="utf-8"))
    if ci:
        tried(status, now, since)
    status = usable(status, today)
    if OUT.exists():
        shutil.rmtree(OUT)
    shutil.copytree(WEB, OUT)
    (OUT / "data").mkdir()
    for name in files(status):
        shutil.copy2(DATA / name, OUT / "data" / name)
    # 每個檔的位元組摘要（手機和離線快取用來確認下載到的就是清單上那份）
    for src in status["sources"].values():
        for v in src["versions"]:
            v["file_sha"] = air.file_sha((OUT / "data" / v["file"]).read_bytes())
    status.update(manual=False, schedule=SCHEDULE)
    (OUT / "data" / "status.json").write_text(json.dumps(status, ensure_ascii=False), encoding="utf-8")
    (OUT / ".nojekyll").write_text("")
    print("網站組好了：", sorted(p.name for p in (OUT / "data").iterdir()))


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    if sys.argv[1:2] == ["restore"] and len(sys.argv) in (3, 4) and sys.argv[3:] in ([], ["--first"]):
        restore(sys.argv[2], first=sys.argv[3:] == ["--first"])
    elif sys.argv[1:] in (["build"], ["build", "--ci"]):
        # GitHub Actions 會把「這次開始更新的時間」放在 UPDATE_STARTED
        started = os.environ.get("UPDATE_STARTED")
        build(ci=sys.argv[2:] == ["--ci"], since=dt.datetime.fromisoformat(started) if started else None)
    else:
        sys.exit(__doc__)
