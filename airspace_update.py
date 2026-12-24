"""空域圖資更新程式：抓民航局最新圖資 → 轉檔 → 檢查 → 沒問題才換上。

用法：python airspace_update.py        （手動更新一次）
平常由 server.py 每天自動呼叫，不必自己跑。

原則：新資料只要有一點看不懂就不採用，保留手上的舊版並把原因寫進 status.json，
畫面會提醒使用者。寧可說「我不確定」，也不要默默少畫一塊禁區。
"""
import datetime as dt
import hashlib
import html
import json
import math
import os
import re
import socket
import sys
import threading
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

DATA = Path(__file__).resolve().parent / "空域圖資"
TW = dt.timezone(dt.timedelta(hours=8))

EAIP = "https://ais.caa.gov.tw/eaip/"
KML_PAGE = "https://www.caa.gov.tw/Article.aspx?a=4138&lang=1"
PARSER = 1  # 改了轉檔方式就加一，已經抓過的檔會重轉
KML_FILE = "https://www.caa.gov.tw/FileAtt.ashx?lang=1&id="

_lock = threading.Lock()


class DataProblem(Exception):
    """抓到的資料跟預期不同，不能採用。"""


# 民航局主站的 IPv6 連不通，先試它會白等 21 秒，所以讓 IPv4 排前面
_lookup = socket.getaddrinfo
socket.getaddrinfo = lambda *a, **k: sorted(_lookup(*a, **k), key=lambda x: x[0] != socket.AF_INET)


def fetch(url, limit=20_000_000):
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=40) as r:
        body = r.read(limit + 1)
    if len(body) > limit:
        raise DataProblem("檔案大得不正常")
    return body


# ---------- 幾何 ----------
R_EARTH = 6371008.8


def _dest(c, brg, d):
    x, y = map(math.radians, c)
    d /= R_EARTH
    b = math.radians(brg)
    y2 = math.asin(math.sin(y) * math.cos(d) + math.cos(y) * math.sin(d) * math.cos(b))
    x2 = x + math.atan2(math.sin(b) * math.sin(d) * math.cos(y), math.cos(d) - math.sin(y) * math.sin(y2))
    return math.degrees(x2), math.degrees(y2)


def _bearing(c, p):
    x1, y1, x2, y2 = map(math.radians, (*c, *p))
    return math.degrees(math.atan2(
        math.sin(x2 - x1) * math.cos(y2),
        math.cos(y1) * math.sin(y2) - math.sin(y1) * math.cos(y2) * math.cos(x2 - x1))) % 360


def km2(ring):
    k = math.cos(math.radians(sum(p[1] for p in ring) / len(ring))) * 111.195 ** 2
    return abs(sum(a[0] * b[1] - b[0] * a[1] for a, b in zip(ring, ring[1:] + ring[:1]))) / 2 * k


def _feature(props, ring):
    ring = [[round(x, 6), round(y, 6)] for x, y in ring]
    if ring[0] != ring[-1]:
        ring.append(ring[0])
    if len(ring) < 4 or km2(ring) < 0.01:
        raise DataProblem(f"{props['id']} 的範圍形狀不正常")
    if not all(110 < x < 125 and 9 < y < 28 for x, y in ring):
        raise DataProblem(f"{props['id']} 的座標跑到臺灣附近以外")
    return {"type": "Feature", "properties": props, "geometry": {"type": "Polygon", "coordinates": [ring]}}


# ---------- 飛航指南（限航區） ----------
def parse_index(page):
    """讀 eAIP 首頁，回傳目前有效與下一版的清單。"""
    found = {}
    for key, title in (("current", "Currently Effective Issue"), ("next", "Next Issues")):
        m = re.search(re.escape(title) + r"(.*?)</table>", page, re.S)
        if not m:
            raise DataProblem(f"飛航指南首頁找不到「{title}」")
        items = []
        for row in re.findall(r"<tr\b.*?</tr>", m[1], re.S):
            link = re.search(r'href="([^"]+?)[\\/]index\.html"', row)
            if not link:
                continue
            cells = [html.unescape(re.sub(r"<[^>]+>", "", c)).strip() for c in re.split(r"<td\b[^>]*>", row)[1:]]
            day = lambda s: dt.datetime.strptime(s, "%d %b %Y").date().isoformat()
            item = {"folder": link[1], "effective": day(cells[0]), "published": day(cells[1]), "amdt": cells[2]}
            if not item["folder"].endswith(item["effective"].replace("-", "_")):
                raise DataProblem("飛航指南首頁的日期跟資料夾名稱對不起來")
            items.append(item)
        found[key] = items
    if len(found["current"]) != 1:
        raise DataProblem("飛航指南首頁的「目前有效版本」不是剛好一個")
    return found


_C = r"(\d{6}(?:\.\d+)?)N\s*(\d{7}(?:\.\d+)?)E"
_TOK = re.compile(
    r"Circle, radius ([\d.]+)\s*(NM|KM|M), centre " + _C
    + r"|(Counter Clockwise|Clockwise) Arc \(radius ([\d.]+)\s*(NM|KM|M), centre " + _C + r"\)|" + _C)
_UNIT = {"NM": 1852, "KM": 1000, "M": 1}
_KINDS = {"禁航區": "prohibited", "限航區": "restricted", "危險區": "danger"}


def _dms(lat, lon):
    f = lambda s, n: int(s[:n]) + int(s[n:n + 2]) / 60 + float(s[n + 2:]) / 3600
    return f(lon, 3), f(lat, 2)


def _shapes(area, text):
    out, cur, arc = [], [], None
    for m in _TOK.finditer(text):
        g = m.groups()
        if g[0]:
            out.append([_dest(_dms(g[2], g[3]), i * 3, float(g[0]) * _UNIT[g[1]]) for i in range(121)])
        elif g[4]:
            if not cur:
                raise DataProblem(f"{area} 的弧線沒有起點")
            arc = (g[4] == "Clockwise", float(g[5]) * _UNIT[g[6]], _dms(g[7], g[8]))
        else:
            p = _dms(g[9], g[10])
            if arc:
                cw, r, c = arc
                a, z = _bearing(c, cur[-1]), _bearing(c, p)
                sweep = (z - a) % 360 if cw else -((a - z) % 360)
                n = max(2, int(abs(sweep) / 3))
                cur += [_dest(c, a + sweep * i / n, r) for i in range(1, n)]
                arc = None
            cur.append(p)
            if len(cur) > 2 and cur[0] == p:
                out.append(cur)
                cur = []
    if cur or arc:
        raise DataProblem(f"{area} 的邊界沒有閉合")
    if re.search(r"\d{6}(?:\.\d+)?\s*[NS]|\d{7}(?:\.\d+)?\s*[EW]", _TOK.sub("", text)):
        raise DataProblem(f"{area} 有看不懂的座標寫法")
    if not out:
        raise DataProblem(f"{area} 沒有範圍座標")
    return out


def parse_enr51(page, issue):
    """把 ENR 5.1 網頁轉成圖資。逐列讀表格，任何一列看不懂就整份退回。"""
    t = re.sub(r"(?s)<(script|style|head)\b.*?</\1>|<del\b.*?</del>", "", page)
    # 跨列儲存格（rowspan）代表同一個空域分好幾列寫，先併回一列
    rows, left = [], 0
    for r in re.split(r"<tr\b[^>]*>", t):
        if left:
            rows[-1] += "\n" + r
            left -= 1
        else:
            rows.append(r)
            left = max(map(int, re.findall(r'rowspan="(\d+)"', r)), default=1) - 1
    feats, kind, seen = [], None, {}
    for row in rows:
        row, _, after = row.rpartition("</tr>") if "</tr>" in row else (row, "", "")
        body = re.sub(r"<br[^>]*>|</p>|</td>|</div>", "\n", row)
        body = html.unescape(re.sub(r"<[^>]+>", "", body))
        lines = [x for x in (re.sub(r"\s+", " ", l).strip() for l in body.split("\n")) if x]
        text = "\n".join(lines)
        # 有座標的才是空域；標題列（禁航區／限航區／危險區）會接在前一列尾端
        if re.search(r"\d{6}(?:\.\d+)?\s*N", text):
            area = lines[0]
            if not re.fullmatch(r"[A-Z][A-Z0-9-]{2,15}", area) or not kind:
                raise DataProblem(f"看不懂這一列的名稱：{area[:30]}")
            if area in seen:
                raise DataProblem(f"{area} 重複出現")
            shapes = _shapes(area, text)
            limits = re.findall(r"(FL\s?\d+|\d+\s?FT(?: (?:AMSL|AGL))?|UNL)\s*/\s*(SFC|GND|FL\s?\d+|\d+\s?FT(?: (?:AMSL|AGL))?)", text)
            if len(limits) not in (1, len(shapes)):
                raise DataProblem(f"{area} 的高度上下限數量跟範圍對不起來")
            name = re.search(r"^([\u4e00-\u9fff][^/\n]*)/", text, re.M)
            zh = [l for l in lines if re.search(r"[\u4e00-\u9fff]", l) and "/" not in l[:12]]
            seen[area] = len(shapes)
            for i, ring in enumerate(shapes):
                up, low = limits[i if len(limits) > 1 else 0]
                feats.append(_feature({
                    "id": area if len(shapes) == 1 else f"{area}-{i + 1}", "kind": kind,
                    "name": name[1].strip() if name else "", "upper": up, "lower": low,
                    "remarks": "\n".join(zh),
                    "source": f"民航局電子式飛航指南 ENR 5.1, {issue['amdt']}", "effective": issue["effective"]}, ring))
        # 「禁航區／限航區／危險區」的標題寫在上一張表格後面，或自己一列
        for l in lines + re.sub(r"<[^>]+>", "\n", after).split("\n"):
            kind = _KINDS.get(l.strip(), kind)
    codes = set(re.findall(r"\bRC[PRD]\d+[A-Z]?\b", re.sub(r"<[^>]+>", " ", t)))
    lost = {c for c in codes if c not in seen and not any(s.startswith(c) for s in seen)}
    if lost:
        raise DataProblem("內文提到但沒有範圍：" + "、".join(sorted(lost)))
    if not feats:
        raise DataProblem("一個限航區都沒讀到")
    return {"type": "FeatureCollection", "features": feats}


# ---------- 民航局 KML（機場與直升機場） ----------
_tag = lambda e: e.tag.split("}")[-1]


def _txt(e, name):
    return " ".join((next((x.text for x in e if _tag(x) == name), "") or "").split())


def _coords(e):
    return [tuple(map(float, c.split(",")[:2])) for y in e.iter() if _tag(y) == "coordinates" for c in (y.text or "").split()]


def parse_kml(raw, file_date):
    root = ET.fromstring(raw)
    folder = lambda n: next((x for x in root.iter() if _tag(x) in ("Folder", "Document") and _txt(x, "name") == n), None)
    airports, heliports = folder("機場四周禁止UAS範圍"), folder("直昇機場")
    if airports is None or heliports is None:
        raise DataProblem("檔案裡找不到機場或直升機場的資料夾")
    src = "民航局 無人機禁限航圖資電子檔"
    feats = []

    def contact(e):
        for p in e.iter():
            if _tag(p) == "Placemark" and re.search(r"\d-\d{5}", _txt(p, "description")) and "FID" not in _txt(p, "description"):
                return _txt(p, "description")
        return ""

    for d in airports:
        if _tag(d) not in ("Document", "Folder"):
            continue
        name = _txt(d, "name")
        rings = sorted((_coords(p) for p in d.iter() if _tag(p) == "Polygon"), key=km2)
        # 每座機場應該有兩圈：小圈全禁、大圈離地 200 呎以上禁，而且小圈在大圈裡面
        if len(rings) != 2:
            raise DataProblem(f"{name} 的範圍不是兩圈")
        inner, outer = rings
        # 有些外圈畫成甜甜圈，所以比四邊的極值，不比中心點
        within = all(min(p[k] for p in outer) <= min(p[k] for p in inner) and max(p[k] for p in inner) <= max(p[k] for p in outer) for k in (0, 1))
        if not within or km2(outer) < 2 * km2(inner):
            raise DataProblem(f"{name} 的內外圈關係不正常")
        for kind, ring, up, low in (("airport", inner, "UNL", "SFC"), ("airport200", outer, "UNL", "200 FT AGL")):
            feats.append(_feature({"id": name if kind == "airport" else name + "（200 呎）", "kind": kind, "name": name,
                                   "upper": up, "lower": low, "remarks": contact(d), "source": src, "effective": file_date}, ring))

    def leaves(e):
        kids = [x for x in e if _tag(x) in ("Folder", "Document")]
        return [l for k in kids for l in leaves(k)] if kids else [e]

    for d in leaves(heliports):
        name = _txt(d, "name")
        # 小圈是停機坪，要的是半徑 1 公里的禁止範圍
        rings = [c for c in (_coords(l) for l in d.iter() if _tag(l) == "LineString") if len(c) >= 30 and c[0] == c[-1] and km2(c) > 1]
        if len(rings) != 1:
            raise DataProblem(f"{name} 的邊界圓圈不是剛好一個")
        feats.append(_feature({"id": name, "kind": "heliport", "name": name, "upper": "UNL", "lower": "SFC",
                               "remarks": contact(d), "source": src, "effective": file_date}, rings[0]))
    return {"type": "FeatureCollection", "features": feats}


def parse_kml_page(page):
    hits = re.findall(r'FileAtt\.ashx\?lang=1&(?:amp;)?id=(\d+)"[^>]*title="([^"]*\.km[lz])".*?最後更新日期：<b>(\d{4})/(\d\d)/(\d\d)', page, re.S)
    if len(hits) != 1:
        raise DataProblem("民航局圖資頁面上的 KML 檔不是剛好一個")
    i, _, y, m, d = hits[0]
    return i, f"{y}-{m}-{d}"


# ---------- 比對、存檔 ----------
def compare(old, new):
    """列出兩版差在哪，給畫面顯示。"""
    a = {f["properties"]["id"]: f for f in old["features"]}
    b = {f["properties"]["id"]: f for f in new["features"]}
    out = [f"新增 {i}" for i in b if i not in a] + [f"取消 {i}" for i in a if i not in b]
    for i in b:
        if i not in a:
            continue
        p, q = a[i]["properties"], b[i]["properties"]
        what = [n for n, diff in (
            ("範圍", a[i]["geometry"] != b[i]["geometry"]),
            ("高度", (p["upper"], p["lower"]) != (q["upper"], q["lower"])),
            ("說明", p["remarks"] != q["remarks"])) if diff]
        if what:
            out.append(f"{i} 的{'、'.join(what)}有變")
    return out


def guard(old, new):
    """突然少掉兩成以上，多半是網頁改版而不是真的解禁，先不採用。"""
    n, o = len(new["features"]), len(old["features"])
    if n < o * 0.8:
        raise DataProblem(f"區域數量從 {o} 掉到 {n}，需要人工確認")


def _write(path, obj):
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(obj, ensure_ascii=False, indent=1 if path.name == "status.json" else None), encoding="utf-8")
    os.replace(tmp, path)


def _load(path):
    return json.loads(path.read_text(encoding="utf-8"))


def load_status(folder=DATA):
    try:
        return _load(folder / "status.json")
    except (OSError, ValueError):
        return {"sources": {}}


def _digest(obj):
    return hashlib.sha256(json.dumps(obj, ensure_ascii=False, sort_keys=True).encode()).hexdigest()[:16]


def _store(folder, versions, geo, meta):
    """檢查後存一版；內容沒變就只更新中繼資料。versions 依生效日排序。"""
    same = next((v for v in versions if v["effective"] == meta["effective"] and (folder / v["file"]).exists()), None)
    older = [v for v in versions if v["effective"] < meta["effective"] and (folder / v["file"]).exists()]
    base = _load(folder / older[-1]["file"]) if older else None
    for ref in (base, _load(folder / same["file"]) if same else None):
        if ref:
            guard(ref, geo)
    _write(folder / meta["file"], geo)
    entry = {**meta, "count": len(geo["features"]), "sha": _digest(geo),
             "changes": compare(base, geo) if base else None}
    return sorted([v for v in versions if v["effective"] != meta["effective"]] + [entry], key=lambda v: v["effective"])


def update_restricted(folder, src, today, get):
    idx = parse_index(get(EAIP).decode("utf-8", "replace"))
    issues = idx["current"] + idx["next"]
    src["announced"] = [{k: i[k] for k in ("effective", "published", "amdt")} for i in issues]
    versions, problems = src.get("versions", []), []
    link = lambda i: EAIP + urllib.parse.quote(i["folder"]) + "/eAIP/RC-ENR%205.1-zh-TW.html"
    with ThreadPoolExecutor(2) as pool:
        pages = [pool.submit(get, link(i)) for i in issues]
    for i, page in zip(issues, pages):
        try:
            url = link(i)
            geo = parse_enr51(page.result().decode("utf-8"), i)
            versions = _store(folder, versions, geo, {
                "file": f"限航區_飛航指南_{i['effective']}生效.geojson",
                "effective": i["effective"], "published": i["published"], "amdt": i["amdt"], "url": url})
        except Exception as e:
            problems.append(f"{i['amdt']}：{_why(e)}")
    # 保留：目前這版、之後的版本，加上一個舊版可回退
    now = [v for v in versions if v["effective"] <= today]
    src["versions"] = now[-2:] + [v for v in versions if v["effective"] > today]
    if problems:
        raise DataProblem("；".join(problems))


def update_aerodrome(folder, src, today, get):
    att, day = parse_kml_page(get(KML_PAGE).decode("utf-8", "replace"))
    src["announced"] = [{"effective": day}]
    versions = src.get("versions", [])
    if any(v["effective"] == day and v["att"] == att and v.get("parser") == PARSER and (folder / v["file"]).exists() for v in versions):
        return
    url = KML_FILE + att
    raw = get(url)
    versions = _store(folder, versions, parse_kml(raw, day), {
        "file": f"機場與直升機場_{day}.geojson", "effective": day, "att": att, "parser": PARSER, "url": KML_PAGE})
    (folder / f"民航局_無人機禁限航圖資_{day}.kml").write_bytes(raw)
    src["versions"] = versions[-2:]


def _why(e):
    if isinstance(e, DataProblem):
        return str(e)
    if isinstance(e, OSError):  # 含連線失敗、逾時、HTTP 錯誤
        return f"連不上民航局網站（{e}）"
    return f"資料格式跟以前不一樣（{type(e).__name__}: {e}）"


JOBS = {"restricted": update_restricted, "aerodrome": update_aerodrome}


def update(folder=DATA, now=None, get=fetch):
    """更新全部圖資，回傳 status。單一來源失敗不影響另一個。"""
    now = now or dt.datetime.now(TW)
    with _lock:
        folder.mkdir(exist_ok=True)
        status = load_status(folder)

        def run(key):
            job = JOBS[key]
            src = status["sources"].setdefault(key, {"versions": []})
            before = {v["file"] for v in src["versions"]}
            src["last_try"] = now.isoformat(timespec="seconds")
            try:
                job(folder, src, now.date().isoformat(), get)
                src["last_ok"], src["error"] = src["last_try"], None
            except Exception as e:
                src["error"] = _why(e)
            return before - {v["file"] for v in src["versions"]}

        for key in JOBS:
            status["sources"].setdefault(key, {"versions": []})
        with ThreadPoolExecutor(len(JOBS)) as pool:
            stale = [name for names in pool.map(run, JOBS) for name in names]
        _write(folder / "status.json", status)
        # 只刪自己產生、而且已經不在清單上的舊版
        for name in stale:
            print("刪除過舊的圖資：", name)
            (folder / name).unlink(missing_ok=True)
            if name.startswith("機場"):
                (folder / f"民航局_無人機禁限航圖資_{name[-18:-8]}.kml").unlink(missing_ok=True)
        return status


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    bad = False
    for k, s in update()["sources"].items():
        print(f"\n[{k}] " + (f"有問題：{s['error']}" if s["error"] else "檢查完成"))
        bad |= bool(s["error"])
        for v in s["versions"]:
            print(f"  {v['effective']}  {v.get('amdt', '')}  {v['count']} 個範圍  變動：{'第一版，無從比較' if v['changes'] is None else '、'.join(v['changes']) or '無'}")
    sys.exit(bad)
