"""空域圖資更新程式：抓民航局最新圖資 → 轉檔 → 檢查 → 沒問題才換上。

用法：python airspace_update.py        （手動更新一次）
平常由 server.py 每天自動呼叫，不必自己跑。

原則：新資料只要有一點看不懂就不採用，保留手上的舊版並把原因寫進 status.json，
畫面會提醒使用者。寧可說「我不確定」，也不要默默少畫一塊禁區。
"""
import datetime as dt
import hashlib
import html
import http.client
import json
import math
import os
import re
import socket
import sys
import threading
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

DATA = Path(__file__).resolve().parent / "空域圖資"
TW = dt.timezone(dt.timedelta(hours=8))

EAIP = "https://ais.caa.gov.tw/eaip/"
GIS = "https://dronegis.caa.gov.tw/server/rest/services/Hosted/"
PAGE = 1000
AGENT = "preflight-check/1.0"  # 照實報自己的名字；民航局圖台會擋 curl、Python 這類工具的預設名稱

_lock = threading.Lock()


class DataProblem(Exception):
    """抓到的資料跟預期不同，不能採用。"""


class Shrunk(DataProblem):
    """比前一版少了範圍（代號不見、少了一片、數量大減）"""


# ---------- 每筆範圍的欄位檢查（存檔前、發布前都用這一套；手機上 logic.js 的 goodFeature 是同樣的規則） ----------
LOWER = re.compile(r"SFC|GND|FL ?[0-9]+|[0-9]+ ?FT(?: (?:AMSL|AGL))?")   # 高度下限的寫法；多一個空白都不行，不然紅區會被當成不是從地面起算
KINDS = {"prohibited", "restricted", "danger", "airport", "airport200", "heliport", "park", "county", "port"}


def _ring_ok(r):
    return isinstance(r, list) and len(r) >= 4 and r[0] == r[-1] and all(
        isinstance(c, list) and len(c) == 2 and all(isinstance(x, (int, float)) and not isinstance(x, bool) and abs(x) < 1000 for x in c)
        for c in r)


def shape_ok(g):
    """Polygon／MultiPolygon，每一圈至少四個點、頭尾相接、都是數字"""
    if not isinstance(g, dict) or g.get("type") not in ("Polygon", "MultiPolygon") or not isinstance(g.get("coordinates"), list):
        return False
    polys = [g["coordinates"]] if g["type"] == "Polygon" else g["coordinates"]
    return bool(polys) and all(isinstance(p, list) and p and all(map(_ring_ok, p)) for p in polys)


def feature_ok(f, effective=None):
    """判斷燈號要用到的欄位都在、格式對；給了 effective（限航區）就要每筆的生效日都一樣"""
    p = f.get("properties") if isinstance(f, dict) else None
    return isinstance(p, dict) and shape_ok(f.get("geometry")) and p.get("kind") in KINDS \
        and isinstance(p.get("id"), str) and bool(p["id"].strip()) \
        and isinstance(p.get("lower"), str) and bool(LOWER.fullmatch(p["lower"])) \
        and (effective is None or p.get("effective") == effective)


def validate(geo, effective=None):
    """整份都要合格才採用：不合格的存進去，發布時會被擋下，等於這次的新資料（例如新的紅區）不見了"""
    bad = [f for f in geo["features"] if not feature_ok(f, effective)]
    if bad:
        p = bad[0].get("properties") if isinstance(bad[0], dict) else None
        raise DataProblem(f"有 {len(bad)} 筆範圍的欄位不完整或格式不對（例如「{str((p or {}).get('id', ''))[:30]}」），先不採用")


# 民航局主站的 IPv6 連不通，先試它會白等 21 秒，所以讓 IPv4 排前面
_lookup = socket.getaddrinfo
socket.getaddrinfo = lambda *a, **k: sorted(_lookup(*a, **k), key=lambda x: x[0] != socket.AF_INET)


def fetch(url, limit=40_000_000):
    req = urllib.request.Request(url, headers={"User-Agent": AGENT})
    try:
        with urllib.request.urlopen(req, timeout=40) as r:
            body = r.read(limit + 1)
            sizes = r.headers.get_all("Content-Length")   # 沒有這個標頭是 None；有好幾行就全拿
    except http.client.HTTPException as e:
        # 傳到一半斷掉（IncompleteRead 之類）：算連線問題，不是內容有問題
        raise ConnectionError(f"連線中斷（{type(e).__name__}）") from e
    if len(body) > limit:
        raise DataProblem("檔案大得不正常")
    # 指定讀取長度時，傳到一半斷掉不一定會報錯：跟伺服器說的大小對一下，少了就當這次沒下載成功
    # （少見的寫法「100, 100」、好幾行都拆開來看；有寫卻是空的、不是 0-9 的數字、彼此對不起來，一樣當這次沒下載成功）
    if sizes is not None:
        parts = [x.strip(" \t") for line in sizes for x in str(line).split(",")]
        # 用字串比（前面的 0 拿掉），再長的數字也不會出錯
        nums = {x.lstrip("0") or "0" for x in parts if re.fullmatch(r"[0-9]+", x)}
        if len(nums) != 1 or len(parts) != sum(1 for x in parts if re.fullmatch(r"[0-9]+", x)):
            raise ConnectionError(f"伺服器說的檔案大小看不懂（{', '.join(map(str, sizes))[:40]}）")
        want = next(iter(nums))
        if want != str(len(body)):
            raise ConnectionError(f"下載不完整（應有 {want[:20]} 位元組，只收到 {len(body)}）")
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
            # 每 1 度取一點：半徑 30 浬的圓，折線最多內縮約 2 公尺（3 度時會到 9 公尺以上，邊界附近可能漏判）
            out.append([_dest(_dms(g[2], g[3]), i, float(g[0]) * _UNIT[g[1]]) for i in range(361)])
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
                n = max(2, math.ceil(abs(sweep)))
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
    # 一個範圍都沒讀到（包括有代號、座標格式全部認不得）先判：這一版整份不能用，要暫停
    if not feats:
        raise Shrunk("一個限航區都沒讀到" + ("（內文提到 " + "、".join(sorted(lost)) + "）" if lost else ""))
    if lost:
        raise DataProblem("內文提到但沒有範圍：" + "、".join(sorted(lost)))
    return {"type": "FeatureCollection", "features": feats}


# ---------- 民航局圖台（紅黃區、機場、商港、國家公園） ----------
_PHONE = re.compile(r"\(?0\d{1,3}\)?[\s\-－]*\d{3,4}[\s\-－]?\d{3,4}(?:\s*(?:#|＃|轉|分機|ext\.?)\s*\d+)?"
                    r"|(?<![\d\-－])\d{4}[\-－]?\d{4}(?!\d)(?:\s*(?:#|＃|轉|分機)\s*\d+)?")


def phones(text):
    """只留公務電話；承辦人姓名、信箱、手機屬個人資料，不收。"""
    found = [m[0].strip() for m in _PHONE.finditer(re.sub(r"[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+", " ", text or ""))]
    return list(dict.fromkeys(x for x in found if not re.sub(r"\D", "", x).startswith("09")))


def tidy_date(text):
    """官方日期有西元、民國混寫；999 年那種代表沒有期限，回傳 None。"""
    m = re.fullmatch(r"\s*(\d{2,4})[/.\-](\d{1,2})[/.\-](\d{1,2})\s*", str(text or ""))
    if not m:
        return None
    y, mo, d = map(int, m.groups())
    y += 1911 if y < 1000 else 0
    try:
        return dt.date(y, mo, d).isoformat() if y < 2200 else None
    except ValueError:
        return None


def _outline(geom, name):
    if not geom or geom.get("type") not in ("Polygon", "MultiPolygon"):
        raise DataProblem(f"{name} 沒有範圍")
    polys = [geom["coordinates"]] if geom["type"] == "Polygon" else geom["coordinates"]
    out = []
    for poly in polys:
        rings = [[[round(x, 5), round(y, 5)] for x, y in ring] for ring in poly]
        for ring in rings:
            if len(ring) < 4 or ring[0] != ring[-1]:
                raise DataProblem(f"{name} 的範圍沒有閉合")
            if not all(110 < x < 125 and 9 < y < 28 for x, y in ring):
                raise DataProblem(f"{name} 的座標跑到臺灣附近以外")
        outer, holes = rings[0], [r for r in rings[1:] if not _flat(r)]   # 縮成線或點的洞直接拿掉（範圍只會變大）
        if _flat(outer):
            outer = _box(outer)   # 範圍取整數後縮成一點或一條線：改用外框再往外加約 10 公尺，不要整塊消失
        out.append([outer, *holes])
    if not out:
        raise DataProblem(f"{name} 沒有範圍")
    return {"type": "MultiPolygon", "coordinates": out}


def _flat(ring):
    """少於三個不同的點、或面積幾乎是零（縮成一條線）"""
    if len({tuple(c) for c in ring}) < 3:
        return True
    area = sum(x0 * y1 - x1 * y0 for (x0, y0), (x1, y1) in zip(ring, ring[1:]))
    return abs(area) < 1e-10


def _box(ring, d=0.0001):
    """整個外框（點就是小方塊、線就是包住整條線的長方形），範圍只會變大，原本的邊界都還在裡面"""
    x0, x1 = round(min(c[0] for c in ring) - d, 5), round(max(c[0] for c in ring) + d, 5)
    y0, y1 = round(min(c[1] for c in ring) - d, 5), round(max(c[1] for c in ring) + d, 5)
    return [[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]


def zone(f):
    """紅黃區一筆。顏色看不懂就當紅區，寧可多擋。限航區另外用飛航指南的，回傳 None。"""
    p = f["properties"]
    name, sort = p["空域名稱"].strip(), int(p["空域類型"])
    if sort == 6:
        return None
    kind = {4: "heliport" if "直昇機" in name or "直升機" in name else "airport", 5: "airport200"}.get(sort, "county")
    return {"type": "Feature", "geometry": _outline(f["geometry"], name), "properties": {
        "id": name, "name": name, "kind": kind, "color": "yellow" if p["限制區"] == "黃區" else "red",
        "upper": "", "lower": "200 FT" if sort == 5 else "SFC", "remarks": (p["空域說明"] or "").replace("\r", "").strip(),
        "agency": p["主管機關名稱"] or "", "consult": p.get("會商機關名稱") or "", "phones": phones(p["聯絡方式"]),
        "start": tidy_date(p["有效日期起"]), "end": tidy_date(p["有效日期迄"])}}


def port(f):
    p = f["properties"]
    return {"type": "Feature", "geometry": _outline(f["geometry"], p["name"]), "properties": {
        "id": p["name"], "name": p["name"], "kind": "port", "color": "red" if "禁止" in (p["條件"] or "禁止") else "yellow",
        "upper": "", "lower": "SFC", "remarks": p["說明"] or "", "agency": p["管理_及會商_機關"] or "", "consult": "",
        "phones": phones(p["管理_及會商_機關聯絡方式"]), "start": None, "end": None}}


_DEAD = ("www.ktnp.gov.tw", "np.cpami.gov.tw")   # 圖台上還列著、但已經連不到的網站


def park(f):
    p = f["properties"]
    link = p.get("相關規") or ""
    if any(h in link for h in _DEAD):
        link = ""     # 畫面會改用國家公園署的連結
    return {"type": "Feature", "geometry": _outline(f["geometry"], p["name_full"]), "properties": {
        "id": p["name_full"], "name": p["name_full"], "kind": "park", "color": "yellow", "upper": "", "lower": "SFC",
        "remarks": "", "agency": "", "consult": "", "phones": [], "start": None, "end": None,
        "link": link if link.startswith("https://") else ""}}


def merge(features):
    """照名稱排好；同名的（一個園區分好幾塊）加編號，才能逐塊比對變動。"""
    features = sorted(features, key=lambda f: (f["properties"]["id"], json.dumps(f["geometry"])))
    seen = {}
    for f in features:
        i = f["properties"]["id"]
        seen[i] = seen.get(i, 0) + 1
        if seen[i] > 1:
            f["properties"]["id"] = f"{i}（{seen[i]}）"
    return {"type": "FeatureCollection", "features": features}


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
            ("管制", p.get("color") != q.get("color")),
            ("期限", (p.get("start"), p.get("end")) != (q.get("start"), q.get("end"))),
            ("說明", p["remarks"] != q["remarks"])) if diff]
        if what:
            out.append(f"{i} 的{'、'.join(what)}有變")
    return out


def _area(f):
    return re.sub(r"-\d+$", "", f["properties"]["id"])   # RCR7-1、RCR7-2 都算 RCR7


def guard(old, new, strict=False, effective=None):
    """突然少掉兩成以上，多半是網頁改版而不是真的解禁，先不採用。
    strict（限航區）：任何一個代號不見、或分成幾塊的少了一塊，都不採用，
    除非已經人工確認過、寫進 CONFIRMED_GONE（只對寫明的那個生效日有效）。"""
    n, o = len(new["features"]), len(old["features"])
    if n < o * 0.8:
        raise Shrunk(f"區域數量從 {o} 掉到 {n}，需要人工確認")
    if strict:
        before, after = {}, {}
        for f in old["features"]:
            before[_area(f)] = before.get(_area(f), 0) + 1
        for f in new["features"]:
            after[_area(f)] = after.get(_area(f), 0) + 1
        lost = sorted(a for a, k in before.items() if after.get(a, 0) < k and CONFIRMED_GONE.get(a) != effective)
        if lost:
            raise Shrunk(f"新版少了 {'、'.join(lost)}（整塊不見或少了其中一片），先不採用；"
                              f"確定官方取消了，要把代號和生效日加進 CONFIRMED_GONE")


# 限航區：飛航指南平常有 29 個代號左右，一下子少很多多半是網頁改版、沒讀完整（算代號，不算片數）
MIN_RESTRICTED = 25
# 人工確認過、官方真的取消的限航區：{"代號": "取消的那一版生效日"}，例如 {"RCR99": "2027-03-18"}
# 只對寫明的那一版有效；之後的版本又不見，還是會擋下來
CONFIRMED_GONE = {}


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


def file_sha(data):
    return hashlib.sha256(data).hexdigest()


def _matches(path, sha):
    """檔案內容的摘要跟清單上寫的一樣"""
    try:
        return _digest(_load(path)) == sha
    except (OSError, ValueError):
        return False


def _digest(obj):
    return hashlib.sha256(json.dumps(obj, ensure_ascii=False, sort_keys=True).encode()).hexdigest()[:16]


def _store(folder, versions, geo, meta, strict=False):
    """檢查後存一版；內容沒變就只更新中繼資料。versions 依生效日排序。"""
    same = next((v for v in versions if v["effective"] == meta["effective"] and (folder / v["file"]).exists()), None)
    older = [v for v in versions if v["effective"] < meta["effective"] and (folder / v["file"]).exists()]
    good = [v for v in older if not v.get("blocked")]
    # 比對基準：前面最近一個能用的版本（變動也跟它比）；前面最近的如果是暫停使用的，也要跟它比；同一天的舊檔也比
    base = _load(folder / good[-1]["file"]) if good else None
    refs = [base] + [_load(folder / v["file"]) for v in ([older[-1]] if older and older[-1].get("blocked") else []) + ([same] if same else [])]
    for ref in refs:
        if ref:
            guard(ref, geo, strict, meta["effective"])
    _write(folder / meta["file"], geo)
    entry = {**meta, "count": len(geo["features"]), "sha": _digest(geo),
             "changes": compare(base, geo) if base else None}
    return sorted([v for v in versions if v["effective"] != meta["effective"]] + [entry], key=lambda v: v["effective"])


def update_restricted(folder, src, today, get):
    idx = parse_index(get(EAIP).decode("utf-8", "replace"))
    # 依生效日排好再處理：前一版被暫停使用了，後一版才會改跟更前面能用的版本比（官方網頁的列出順序不一定照日期）
    issues = sorted(idx["current"] + idx["next"], key=lambda i: i["effective"])
    src["announced"] = [{k: i[k] for k in ("effective", "published", "amdt")} for i in issues]
    versions, problems = src.get("versions", []), []
    # 比官方「目前有效版」還新、卻不在公告裡的（撤回、延期）先拿掉，就算日期已經到了也一樣：
    # 不然撤回的那版會被當成後面版本的比對基準，後一版少了一塊也看不出來
    official, listed = idx["current"][0]["effective"], {i["effective"] for i in issues}
    versions = [v for v in versions if v["effective"] <= official or v["effective"] in listed]
    link = lambda i: EAIP + urllib.parse.quote(i["folder"]) + "/eAIP/RC-ENR%205.1-zh-TW.html"
    with ThreadPoolExecutor(2) as pool:
        pages = [pool.submit(get, link(i)) for i in issues]
    for i, page in zip(issues, pages):
        try:
            url = link(i)
            raw = page.result()
            # 官方網頁一定以 </html> 結尾：沒有結尾，就是沒拿到整份（或格式變了），後面少掉的限航區會被當成不存在
            if not re.search(rb"</html>\s*$", raw, re.I):
                raise DataProblem("官方網頁不完整（沒有結尾），先不採用")
            geo = parse_enr51(raw.decode("utf-8"), i)
            validate(geo, i["effective"])
            if len({_area(f) for f in geo["features"]}) < MIN_RESTRICTED:
                raise Shrunk(f"只讀到 {len({_area(f) for f in geo['features']})} 個限航區代號，平常有 29 個左右，先不採用")
            versions = _store(folder, versions, geo, {
                # 檔名帶內容碼：官方同一天發修正版時網址會變，手機不會拿到舊快取
                "file": f"限航區_飛航指南_{i['effective']}生效_{_digest(geo)}.geojson",
                "effective": i["effective"], "published": i["published"], "amdt": i["amdt"], "url": url}, strict=True)
        except Exception as e:
            problems.append(f"{i['amdt']}：{_why(e)}")
            # 還沒生效的下一版這次內容沒通過檢查：之前先抓好的那份標成「暫停使用」，到日子也不會自動換上
            # （畫面會寫「新版已經生效但還沒更新到」）。檔案留著當比對基準：下次官方網頁一樣少一塊，還是擋得下來
            # 只是連不上（網路問題）就不動它。官方還列在「下一版」的，就算今天剛好是生效日也一樣。
            # 已經是目前版的也一樣：官方網頁拿到了、內容卻看不懂（例如座標改了寫法）或少了範圍，
            # 就不能確定手上這份還是官方現在的內容，先暫停（畫面判不能當準）；下次讀得懂就會換上新的一筆、自動恢復
            if not isinstance(e, OSError):
                versions = [{**v, "blocked": _why(e)} if v["effective"] == i["effective"] else v for v in versions]
    # 全部處理完，從目前版開始照日期每一版再跟「前面最近一個能用的版本」比一次（前一版剛被暫停，後一版就改跟更前面的比）：
    # 目前版更正、多了一塊，中間那版這次下載逾時、後一版又只跟中間那版比過，都會在這裡擋下
    for k, v in enumerate(versions):
        if v["effective"] < official or v.get("blocked"):
            continue
        base = [x for x in versions[:k] if not x.get("blocked") and (folder / x["file"]).exists()]
        if base and (folder / v["file"]).exists():
            try:
                guard(_load(folder / base[-1]["file"]), _load(folder / v["file"]), True, v["effective"])
            except Shrunk as e:
                problems.append(f"{v.get('amdt', v['effective'])}：{_why(e)}")
                versions[k] = {**v, "blocked": _why(e)}
    # 保留：目前能用的這版加上一個舊版可回退，再加上還在公告裡的之後版本、暫停使用的版本
    ok_now = [v for v in versions if v["effective"] <= today and not v.get("blocked")][-2:]
    src["versions"] = sorted(ok_now + [v for v in versions if v not in ok_now and v["effective"] in listed
                                       and (v["effective"] > today or v.get("blocked"))], key=lambda v: v["effective"])
    if problems:
        raise DataProblem("；".join(problems))


def _ask(get, layer, **q):
    data = json.loads(get(GIS + layer + "/query?" + urllib.parse.urlencode({"where": "1=1", **q})))
    if "error" in data:
        raise DataProblem(f"民航局圖台回報錯誤（{data['error'].get('message')}）")
    return data


def _layer(get, layer, pool, may_be_empty=False):
    """整層抓完，筆數一定要跟官方說的一樣。"""
    n = _ask(get, layer, returnCountOnly="true", f="json")["count"]
    if n == 0 and may_be_empty:
        return []
    pages = [pool.submit(_ask, get, layer, outFields="*", f="geojson", orderByFields="objectid", geometryPrecision=6,
                         maxAllowableOffset=0.00001, resultOffset=o, resultRecordCount=PAGE) for o in range(0, n, PAGE)]
    rows = [f for p in pages for f in p.result()["features"]]
    if not n or len({f["properties"]["objectid"] for f in rows}) != n or len(rows) != n:
        raise DataProblem(f"民航局圖台說有 {n} 筆，只拿到 {len(rows)} 筆")
    return rows


def update_zones(folder, src, today, get):
    # 先問官方的更新日期並記下來：後面哪一層沒抓完整、內容沒通過檢查，手機才知道官方已經有新版、手上的不能當準
    stat = _ask(get, "NFZ/FeatureServer/0", f="json", outStatistics=json.dumps([
        {"statisticType": "max", "onStatisticField": "last_edited_date", "outStatisticFieldName": "d"}]))
    when = dt.datetime.fromtimestamp(stat["features"][0]["attributes"]["d"] / 1000, TW)
    day, edited = when.date().isoformat(), when.isoformat(timespec="seconds")
    if day > today:
        raise DataProblem(f"民航局圖台的更新日期 {day} 比今天還晚")
    # 連確切的編輯時間也記：同一天官方改了第二次、這次又沒抓完整，手機才知道手上的不是最新的
    src["announced"] = [{"effective": max([day] + [v["effective"] for v in src.get("versions", [])[-1:]]), "edited": edited}]
    with ThreadPoolExecutor(3) as pool:   # 一次最多三個連線，不要給民航局添麻煩
        main, ports, parks = (_layer(get, x, pool) for x in (
            "UAV_fs/FeatureServer/3", "Commercial_Port_fs/FeatureServer/4", "National_Park_fs/FeatureServer/0"))
        extra = _layer(get, "Temporary_Area/FeatureServer/19", pool, may_be_empty=True)   # 臨時空域沒有活動時可能是空的
    # 「臨時空域」平常都已經併在紅黃區裡，沒併到的才補。名稱、範圍、紅黃、類型、有效期間全都一樣才算重複：
    # 同一場活動分好幾塊時名稱相同；臨時圖層是紅區、主圖層同名同範圍卻是黃區時，紅區也要留著
    shape = lambda f: (f["properties"]["空域名稱"].strip(), *(str(f["properties"].get(k)) for k in ("限制區", "空域類型", "有效日期起", "有效日期迄")),
                       tuple(float(v) for poly in _outline(f["geometry"], "")["coordinates"] for r in poly for c in r for v in c))
    known = {shape(f) for f in main}
    main += [f for f in extra if shape(f) not in known]
    geo = merge([z for z in map(zone, main) if z] + [port(f) for f in ports] + [park(f) for f in parks])
    validate(geo)
    for kind, least in (("airport", 10), ("airport200", 10), ("county", 1000), ("port", 1), ("park", 1)):
        if sum(f["properties"]["kind"] == kind for f in geo["features"]) < least:
            raise DataProblem(f"民航局圖台的資料少了「{kind}」這一類，需要人工確認")

    versions, sha = src.get("versions", []), _digest(geo)
    last = versions[-1] if versions and (folder / versions[-1]["file"]).exists() else None
    if last and last["sha"] == sha:      # 內容沒變，只把官方更新日期往前推
        if not _matches(folder / last["file"], sha):   # 裝置上的檔被改過：用剛檢查過的官方內容重寫
            _write(folder / last["file"], geo)
        last["effective"], last["edited"] = max(day, last["effective"]), edited
        return
    base = _load(folder / last["file"]) if last else None
    if base:
        guard(base, geo)
        day = max(day, last["effective"])
    file = f"空拍機紅黃區_{sha}.geojson"
    _write(folder / file, geo)
    changes = compare(base, geo) if base else None
    if changes:
        src["log"] = ([{"date": today, "changes": changes[:200], "total": len(changes)}] + src.get("log", []))[:30]
    entry = {"file": file, "effective": day, "edited": edited, "count": len(geo["features"]), "sha": sha, "changes": (changes or [])[:200] if base else None}
    src["versions"] = [v for v in versions if v["file"] != file][-1:] + [entry]




def _why(e):
    if isinstance(e, DataProblem):
        return str(e)
    if isinstance(e, OSError):  # 含連線失敗、逾時、HTTP 錯誤
        return f"連不上民航局網站（{e}）"
    return f"資料格式跟以前不一樣（{type(e).__name__}: {e}）"


JOBS = {"zones": update_zones, "restricted": update_restricted}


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
        # 以前用過、現在換掉的來源（2024 年的機場 KML）：新來源成功了才收掉
        if not status["sources"]["zones"]["error"]:
            for key in set(status["sources"]) - set(JOBS):
                stale += [v["file"] for v in status["sources"].pop(key)["versions"]]
                stale += [f.name for f in folder.glob("民航局_無人機禁限航圖資_*.kml")]
        # 每個檔的位元組摘要：手機下載後對一下，網址對、內容卻是別份（快取錯配）時才擋得下來
        # 內容跟清單上的摘要對不起來的檔（被改過、壞掉）不給它正確的位元組摘要，手機下載後就會擋下來
        for s in status["sources"].values():
            for v in s.get("versions", []):
                if (folder / v["file"]).exists():
                    v["file_sha"] = file_sha((folder / v["file"]).read_bytes()) if _matches(folder / v["file"], v.get("sha")) else "0" * 64
        _write(folder / "status.json", status)
        # 只刪自己產生、而且已經不在清單上的舊版
        for name in stale:
            print("刪除過舊的圖資：", name)
            (folder / name).unlink(missing_ok=True)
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
