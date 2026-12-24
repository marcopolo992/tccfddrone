"""把國家公園署開放資料的範圍檔（SHP）轉成 web/parks.geojson。

國家公園範圍好幾年才改一次，所以不自動更新；有新的通盤檢討公告時，改下面的清單再跑一次。
用法：python tools/build_parks.py 暫存資料夾      （需要 shapely，和 WinRAR：有些檔案包成 rar）
清單：https://data.gov.tw/dataset/174421 （政府資料開放授權條款第 1 版）
"""
import csv
import io
import json
import math
import os
import re
import struct
import subprocess
import sys
import tempfile
import urllib.parse
import urllib.request
import zipfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from shapely import make_valid
from shapely.geometry import Polygon, mapping
from shapely.ops import transform, unary_union

INDEX = ("https://opdadm.moi.gov.tw/api/v1/no-auth/resource/api/dataset/407B981C-2AE5-478B-9140-0FB1EB2F7366"
         "/resource/0682B4DA-A7A8-46C1-9143-D88944D7B614/download")
WINRAR = Path(os.environ.get("ProgramFiles", "")) / "WinRAR" / "WinRAR.exe"
OUT = Path(__file__).resolve().parents[1] / "web" / "parks.geojson"
# 公園：（清單裡的檔名關鍵字、民國年、申請說明網址、合理面積平方公里）
PARKS = {
    "墾丁國家公園": (["墾丁國家公園細部計畫圖(SHP)(第4次"], "https://www.nps.gov.tw/", (300, 360)),
    "玉山國家公園": (["玉山國家公園範圍圖(SHP)(第4次"], "https://www.ysnp.gov.tw/", (1000, 1080)),
    "陽明山國家公園": (["陽明山國家公園計畫範圍圖(SHP)(第4次"], "https://www.ymsnp.gov.tw/", (105, 120)),
    "太魯閣國家公園": (["太魯閣國家公園計畫圖(SHP)(第3次"], "https://www.taroko.gov.tw/", (900, 1000)),
    "雪霸國家公園": (["雪霸國家公園計畫分區圖(SHP)(第3次"], "https://www.spnp.gov.tw/", (750, 840)),
    "金門國家公園": (["金門國家公園計畫範圍圖(SHP)(第3次"], "https://www.kmnp.gov.tw/", (30, 45)),
    "東沙環礁國家公園": (["東沙環礁國家公園計畫圖(SHP)(第2次"], "https://www.marine.gov.tw/", (3300, 3800)),
    "澎湖南方四島國家公園": (["澎湖南方四島國家公園計畫圖(SHP)"], "https://www.marine.gov.tw/", (340, 380)),
    "台江國家公園": (["台江國家公園海域土地使用分區圖", "台江國家公園陸域土地使用分區圖"], "https://www.tjnp.gov.tw/", (380, 420)),
    "壽山國家自然公園": (["壽山國家自然公園計畫範圍圖(SHP)(第1次"], "https://www.nnp.gov.tw/", (9, 14)),
}


def get(url):
    p = urllib.parse.urlsplit(url)
    url = urllib.parse.urlunsplit((p.scheme, p.netloc, urllib.parse.quote(urllib.parse.unquote(p.path)), p.query, ""))
    with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "preflight-check/1.0"}), timeout=60) as r:
        return r.read()


def to_wgs84(x, y, lon0):
    """TWD97 二度分帶 → 經緯度（跟 WGS84 差不到一公尺）。"""
    a, f, k0 = 6378137.0, 1 / 298.257222101, 0.9999
    e2 = f * (2 - f)
    ep, x = e2 / (1 - e2), x - 250000
    m = y / k0
    mu = m / (a * (1 - e2 / 4 - 3 * e2 ** 2 / 64 - 5 * e2 ** 3 / 256))
    e1 = (1 - math.sqrt(1 - e2)) / (1 + math.sqrt(1 - e2))
    p = (mu + (3 * e1 / 2 - 27 * e1 ** 3 / 32) * math.sin(2 * mu) + (21 * e1 ** 2 / 16 - 55 * e1 ** 4 / 32) * math.sin(4 * mu)
         + 151 * e1 ** 3 / 96 * math.sin(6 * mu))
    c, t = ep * math.cos(p) ** 2, math.tan(p) ** 2
    n = a / math.sqrt(1 - e2 * math.sin(p) ** 2)
    r = a * (1 - e2) / (1 - e2 * math.sin(p) ** 2) ** 1.5
    d = x / (n * k0)
    lat = p - n * math.tan(p) / r * (d ** 2 / 2 - (5 + 3 * t + 10 * c - 4 * c ** 2 - 9 * ep) * d ** 4 / 24)
    lon = (d - (1 + 2 * t + c) * d ** 3 / 6 + (5 - 2 * c + 28 * t - 3 * c ** 2 + 8 * ep + 24 * t ** 2) * d ** 5 / 120) / math.cos(p)
    return lon0 + math.degrees(lon), math.degrees(lat)


def polygons(shp):
    """讀 SHP 的多邊形；內外圈用「奇數層算裡面」的規則疊起來。"""
    pos = 100
    while pos < len(shp):
        size = struct.unpack(">i", shp[pos + 4:pos + 8])[0] * 2
        rec, pos = shp[pos + 8:pos + 8 + size], pos + 8 + size
        kind = struct.unpack("<i", rec[:4])[0]
        if kind not in (0, 5, 15, 25):
            raise ValueError(f"不是多邊形（{kind}）")
        if not kind:
            continue
        parts, n = struct.unpack("<2i", rec[36:44])
        starts = [*struct.unpack(f"<{parts}i", rec[44:44 + 4 * parts]), n]
        at = 44 + 4 * parts
        pts = [struct.unpack("<2d", rec[at + 16 * i:at + 16 * i + 16]) for i in range(n)]
        shape = Polygon()
        for a, b in zip(starts, starts[1:]):
            if b - a >= 4:
                shape = shape.symmetric_difference(make_valid(Polygon(pts[a:b])))
        yield shape


def read(blob):
    out = []
    z = zipfile.ZipFile(io.BytesIO(blob))
    if not any(n.lower().endswith(".shp") for n in z.namelist()):   # 有些包了兩層：zip 裡面是 rar
        with tempfile.TemporaryDirectory() as tmp:
            for i, n in enumerate(n for n in z.namelist() if n.lower().endswith(".rar")):
                box = Path(tmp) / str(i)
                box.mkdir()
                raw = z.read(n)
                pack = "a.7z" if raw[:2] == b"7z" else "a.rar"   # 台江的檔名寫 rar，裡面其實是 7z
                (box / pack).write_bytes(raw)
                subprocess.run([str(WINRAR), "x", "-ibck", "-inul", "-y", pack], cwd=box, check=True, timeout=60)
            buf = io.BytesIO()
            with zipfile.ZipFile(buf, "w") as z2:
                for f in Path(tmp).rglob("*"):
                    if f.suffix.lower() in (".shp", ".prj"):
                        z2.write(f, f.relative_to(tmp).as_posix())
        z = zipfile.ZipFile(buf)
    for name in z.namelist():
        if name.lower().endswith(".shp"):
            prj = next((z.read(n).decode("utf8", "replace") for n in z.namelist() if n.lower() == name.lower()[:-4] + ".prj"), "")
            m = re.search(r'Central_Meridian"?,\s*([\d.]+)', prj, re.I)
            out.append((name, float(m[1]) if m else None, list(polygons(z.read(name)))))
    return out


def main(work):
    work.mkdir(parents=True, exist_ok=True)
    rows = list(csv.DictReader(io.StringIO(get(INDEX).decode("utf-8-sig"))))
    jobs = []
    for park, (keys, _, _) in PARKS.items():
        for key in keys:
            hit = [r for r in rows if r["File_Name"].startswith(key)]
            assert len(hit) == 1, (park, key, len(hit))
            jobs.append((park, hit[0]))

    def load(job):
        file = work / re.sub(r"\W+", "_", job[1]["File_Name"] + ".zip")
        if not file.exists():
            file.write_bytes(get(job[1]["File_URL"]))
        return file.read_bytes()
    with ThreadPoolExecutor(4) as pool:
        blobs = list(pool.map(load, jobs))
    features, bad = [], []
    for park, (_, link, (lo, hi)) in PARKS.items():
        shapes, date = [], ""
        for (p, row), blob in zip(jobs, blobs):
            if p != park:
                continue
            date = max(date, row["YYY_ROC"])
            layers = read(blob)
            print(park, row["File_Name"], [(lon, len(s), round(sum(x.area for x in s) / 1e6, 1)) for _, lon, s in layers])
            for _, lon0, polys in layers:
                box = unary_union(polys).bounds
                if max(map(abs, box)) > 180:
                    lon0 = lon0 or 121.0
                    shapes += [(s, lon0) for s in polys]
                else:
                    shapes += [(s, None) for s in polys]
        metric = {lon: unary_union([s for s, l in shapes if l == lon]).buffer(1).buffer(-1) for lon in {l for _, l in shapes}}
        geo = unary_union([s if lon is None else transform(lambda x, y, z=None, L=lon: tuple(zip(*(to_wgs84(a, b, L) for a, b in zip(x, y)))) if hasattr(x, "__len__") else to_wgs84(x, y, L), s) for lon, s in metric.items()])
        k = 111.32 * math.cos(math.radians(geo.centroid.y)) * 110.7
        size = geo.area * k
        print(f"  → {size:.1f} 平方公里，範圍 {[round(v, 3) for v in geo.bounds]}")
        if not lo <= size <= hi:
            bad.append(f"{park} 面積 {size:.1f} 不合理")
        geo = geo.simplify(0.00005)   # 約 5 公尺
        coords = json.loads(json.dumps(mapping(geo)["coordinates"]), parse_float=lambda v: round(float(v), 5))
        features.append({"type": "Feature", "properties": {"id": park, "name": park, "kind": "park", "year": int(date) + 1911, "link": link},
                         "geometry": {"type": "MultiPolygon", "coordinates": coords if geo.geom_type == "MultiPolygon" else [coords]}})
    if bad:
        sys.exit("；".join(bad))
    OUT.write_text(json.dumps({"type": "FeatureCollection", "features": features}, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(OUT, OUT.stat().st_size)


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main(Path(sys.argv[1]))
