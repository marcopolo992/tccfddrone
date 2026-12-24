"""python -m unittest discover tests   （不連網，用仿真的小網頁測）"""
import datetime as dt
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import airspace_update as air
import server

DAY = lambda s: dt.datetime.fromisoformat(s + "T09:00:00+08:00")


def index(cur, nxt=()):
    def table(title, days):
        rows = "".join(
            f'<tr><td><a href="AMDT {d:%Y_%m_%d}\\index.html">{d:%d %b %Y}</a></td><td>01 Jan 2026</td><td>AMDT {d:%m/%y}</td></tr>'
            for d in map(dt.date.fromisoformat, days))
        return f"<h2>{title}</h2><table><tr><th>Effective date</th></tr>{rows}</table>"
    return table("Currently Effective Issue", [cur]) + table("Next Issues", nxt)


def area(name, body, note="晝夜連續限航。", low="SFC", span=1, first=""):
    return (f'<tr><td rowspan="1"><p>{name}</p>{first}<p>{body}</p></td><td><p>4000 FT AMSL / <br/>{low}</p></td>'
            f'<td rowspan="{span}"><p>{note}</p></td></tr>')


def enr(rows):
    nil = "<tr><td>1</td></tr><tr><td>NIL</td></tr></table>"
    return f"<body><h4>禁航區</h4><table>{nil}<h4>限航區</h4><table>{''.join(rows)}</table><h4>危險區</h4><table>{nil}</body>"


SQUARE = "250000N 1210000E - 250000N 1211000E - 251000N 1211000E - 251000N 1210000E - 250000N 1210000E."
CIRCLE = "Circle, radius 5KM, centre 242953N 1210417E."
AREAS = [area("RCR1", SQUARE), area("RCR2", CIRCLE), area("RCR3", CIRCLE), area("RCR4", CIRCLE)]


def ring(cx, cy, r, n):
    return " ".join(f"{x},{y},0" for x, y in (air._dest((cx, cy), 360 * i / n, r) for i in [*range(n), 0]))


def kml(outer=9000):
    pm = lambda shape, c: f"<Placemark><{shape}><coordinates>{c}</coordinates></{shape}></Placemark>"
    return f"""<kml><Folder><name>機場四周禁止UAS範圍</name><Document><name>測試機場</name>
      {pm('Polygon', ring(121, 24, outer, 40))}{pm('Polygon', ring(121, 24, 4000, 40))}</Document></Folder>
      <Folder><name>直昇機場</name><Document><name>測試直昇機場</name>{pm('LineString', ring(121, 23, 1000, 72))}
      {pm('LineString', ring(121, 23, 50, 99))}</Document></Folder></kml>""".encode()


class Site:
    """假的民航局網站"""
    def __init__(self):
        self.index, self.enr, self.kml = index("2026-12-24", ["2027-01-21"]), {}, kml()
        self.kml_day, self.att, self.down = "2024/04/10", "1", False
        self.log = []

    def __call__(self, url):
        self.log.append(url)
        if self.down:
            raise OSError("timed out")
        if url == air.EAIP:
            return self.index.encode()
        if "ENR" in url:
            return next((v for k, v in self.enr.items() if k in url), enr(AREAS)).encode()
        if url == air.KML_PAGE:
            return f'<a href="../FileAtt.ashx?lang=1&id={self.att}" title="圖資.kml">x</a>最後更新日期：<b>{self.kml_day}</b>'.encode()
        return self.kml


class UpdateTest(unittest.TestCase):
    def setUp(self):
        t = tempfile.TemporaryDirectory()
        self.addCleanup(t.cleanup)
        self.dir, self.site = Path(t.name), Site()

    def run_update(self, day="2026-12-25"):
        return air.update(self.dir, DAY(day), self.site)["sources"]

    def days(self, src):
        return [v["effective"] for v in src["versions"]]

    def test_first_run_keeps_current_and_next(self):
        s = self.run_update()
        self.assertIsNone(s["restricted"]["error"])
        self.assertIsNone(s["aerodrome"]["error"])
        self.assertEqual(self.days(s["restricted"]), ["2026-12-24", "2027-01-21"])
        self.assertEqual(self.days(s["aerodrome"]), ["2024-04-10"])

    def test_network_down_keeps_old_data_and_date(self):
        ok = self.run_update()["restricted"]["last_ok"]
        self.site.down = True
        s = self.run_update("2026-12-30")["restricted"]
        self.assertIn("連不上", s["error"])
        self.assertEqual(s["last_ok"], ok)
        self.assertTrue((self.dir / s["versions"][0]["file"]).exists())

    def test_broken_pages_are_rejected_and_old_file_untouched(self):
        f = self.dir / self.run_update()["restricted"]["versions"][0]["file"]
        before = f.read_bytes()
        bad = {"沒閉合": [area("RCR1", SQUARE.replace("- 250000N 1210000E.", "")), *AREAS[1:]],
               "座標寫法變了": [area("RCR1", SQUARE + " 25-00-00N 250000 N"), *AREAS[1:]],
               "名稱不見": [area("範圍", SQUARE), *AREAS[1:]],
               "少一半": AREAS[:2],
               "整頁空白": []}
        for why, rows in bad.items():
            with self.subTest(why):
                self.site.enr = {"2026_12_24": enr(rows)}
                self.assertTrue(self.run_update()["restricted"]["error"])
                self.assertEqual(f.read_bytes(), before)

    def test_one_source_failing_does_not_block_other(self):
        self.site.kml = b"<kml></kml>"
        s = self.run_update()
        self.assertTrue(s["aerodrome"]["error"])
        self.assertIsNone(s["restricted"]["error"])

    def test_changes_and_retention(self):
        self.site.enr = {"2027_01_21": enr([area("RCR1", SQUARE, note="改了"), *AREAS[1:], area("RCR9", CIRCLE)])}
        s = self.run_update()["restricted"]
        self.assertEqual(s["versions"][1]["changes"], ["新增 RCR9", "RCR1 的說明有變"])
        oldest = self.dir / s["versions"][0]["file"]
        self.site.index = index("2027-01-21", ["2027-03-18"])
        s = self.run_update("2027-01-22")["restricted"]
        self.assertEqual(self.days(s), ["2026-12-24", "2027-01-21", "2027-03-18"])  # 上一版留著可回退
        self.site.index = index("2027-03-18")
        s = self.run_update("2027-03-19")["restricted"]
        self.assertEqual(self.days(s), ["2027-01-21", "2027-03-18"])
        self.assertFalse(oldest.exists())

    def test_correction_published_under_same_date(self):
        self.run_update()
        self.site.enr = {"2026_12_24": enr([area("RCR1", SQUARE, low="1000 FT AMSL"), *AREAS[1:]])}
        s = self.run_update("2026-12-26")["restricted"]
        geo = json.loads((self.dir / s["versions"][0]["file"]).read_text(encoding="utf-8"))
        self.assertEqual(geo["features"][0]["properties"]["lower"], "1000 FT AMSL")

    def test_split_rows_belong_to_same_area(self):
        two = ('<tr><td rowspan="1"><p>RCR7</p><p>石礁/Shihjiao</p></td><td></td><td rowspan="2">晝夜</td></tr>'
               f'<tr><td>{CIRCLE} {SQUARE}</td><td>FL150 / SFC</td></tr>')
        geo = air.parse_enr51(enr([two, AREAS[1]]), {"amdt": "x", "effective": "2026-12-24"})
        self.assertEqual([f["properties"]["id"] for f in geo["features"]], ["RCR7-1", "RCR7-2", "RCR2"])
        self.assertEqual({f["properties"]["kind"] for f in geo["features"]}, {"restricted"})

    def test_new_kml_replaces_and_same_kml_is_not_downloaded_again(self):
        self.run_update()
        n = len(self.site.log)
        self.run_update()
        self.assertFalse(any(u.startswith(air.KML_FILE) for u in self.site.log[n:]))
        self.site.kml_day, self.site.att, self.site.kml = "2027/02/01", "2", kml(9500)
        s = self.run_update("2027-02-02")["aerodrome"]
        self.assertEqual(self.days(s), ["2024-04-10", "2027-02-01"])
        self.assertIn("測試機場（200 呎） 的範圍有變", s["versions"][1]["changes"])

    def test_schedule(self):
        s = {"sources": self.run_update()}
        t = DAY("2026-12-25")
        self.assertFalse(server.due(s, t + dt.timedelta(hours=23)))
        self.assertTrue(server.due(s, t + dt.timedelta(hours=24)))
        s["sources"]["restricted"]["error"] = "x"
        self.assertTrue(server.due(s, t + dt.timedelta(hours=1)))
        self.assertTrue(server.due({"sources": {}}, t))


if __name__ == "__main__":
    unittest.main()
