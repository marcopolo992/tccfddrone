"""python -m unittest discover tests   （不連網，用仿真的小網頁測）"""
import datetime as dt
import json
import sys
import tempfile
import urllib.parse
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
    return f"<body><h4>禁航區</h4><table>{nil}<h4>限航區</h4><table>{''.join(rows)}</table><h4>危險區</h4><table>{nil}</body>\n</html>"


SQUARE = "250000N 1210000E - 250000N 1211000E - 251000N 1211000E - 251000N 1210000E - 250000N 1210000E."
CIRCLE = "Circle, radius 5KM, centre 242953N 1210417E."
AREAS = [area("RCR1", SQUARE), area("RCR2", CIRCLE), area("RCR3", CIRCLE), area("RCR4", CIRCLE)]


def square(x, y, d=0.01):
    return {"type": "Polygon", "coordinates": [[[x, y], [x + d, y], [x + d, y + d], [x, y + d], [x, y]]]}


def row(name, sort=1, color="紅區", **more):
    p = {"空域名稱": name, "空域類型": sort, "限制區": color, "空域說明": f"{name}禁止飛航", "主管機關名稱": "測試縣政府",
         "會商機關名稱": "", "聯絡方式": "承辦人王小明 02-1234-5678 分機12、0912-345-678、ab@test.gov.tw",
         "有效日期起": "113/1/1", "有效日期迄": "999/12/31", **more}
    return p


class Gis:
    """假的民航局圖台：照官方的分頁和筆數回答"""
    def __init__(self):
        county = [(row(f"縣{i}"), square(120.5 + i % 40 * 0.02, 23 + i // 40 * 0.02)) for i in range(1000)]
        air_ = [(row(f"機場{i}", 4), square(121, 24 + i * 0.05)) for i in range(10)]
        a200 = [(row(f"機場{i}200呎", 5, "黃區"), square(121.2, 24 + i * 0.05)) for i in range(10)]
        rcr = [(row("限航區RCR1", 6), square(122, 22))]
        self.layers = {
            "UAV_fs/FeatureServer/3": county + air_ + a200 + rcr,
            "Temporary_Area/FeatureServer/19": [(row("縣0"), square(120.5, 23)), (row("跨年晚會", 2, 有效日期起="115/12/31", 有效日期迄="2027/1/1"), square(121.5, 25))],
            "Commercial_Port_fs/FeatureServer/4": [({"name": "商港-測試港", "條件": "管制飛行區域", "說明": "管制", "管理_及會商_機關": "港務公司",
                                                    "管理_及會商_機關聯絡方式": "07-5612311"}, square(120.2, 22.6))],
            "National_Park_fs/FeatureServer/0": [({"name_full": "測試國家公園", "相關規": "https://www.ktnp.gov.tw/x"}, square(120.8, 22))],
        }
        self.edited = dt.datetime(2026, 12, 24, 10, tzinfo=air.TW)
        self.short = 0     # 故意少給幾筆

    def __call__(self, url):
        layer, q = url[len(air.GIS):].split("/query?")
        q = dict(urllib.parse.parse_qsl(q))
        if layer == "NFZ/FeatureServer/0":
            return json.dumps({"features": [{"attributes": {"d": self.edited.timestamp() * 1000}}]}).encode()
        rows = self.layers[layer]
        if q.get("returnCountOnly"):
            return json.dumps({"count": len(rows)}).encode()
        o, n = int(q["resultOffset"]), int(q["resultRecordCount"])
        page = [{"type": "Feature", "properties": {**p, "objectid": i}, "geometry": g}
                for i, (p, g) in enumerate(rows) if o <= i < o + n]
        return json.dumps({"type": "FeatureCollection", "features": page[:len(page) - self.short]}, ensure_ascii=False).encode()


class Site:
    """假的民航局網站"""
    def __init__(self):
        self.index, self.enr, self.gis = index("2026-12-24", ["2027-01-21"]), {}, Gis()
        self.down = self.gis_down = False
        self.fail = set()     # 網址含這些字的連不上
        self.log = []

    def __call__(self, url):
        self.log.append(url)
        if self.down or any(k in url for k in self.fail):
            raise OSError("timed out")
        if url == air.EAIP:
            return self.index.encode()
        if "ENR" in url:
            return next((v for k, v in self.enr.items() if k in url), enr(AREAS)).encode()
        if url.startswith(air.GIS):
            if self.gis_down:
                raise OSError("HTTP Error 503")
            return self.gis(url)
        raise AssertionError(url)


class UpdateTest(unittest.TestCase):
    def setUp(self):
        t = tempfile.TemporaryDirectory()
        self.addCleanup(t.cleanup)
        self.dir, self.site = Path(t.name), Site()
        # 仿真網頁只有 4 塊限航區；真的下限（25）另外測
        old = air.MIN_RESTRICTED
        air.MIN_RESTRICTED = 3
        self.addCleanup(setattr, air, "MIN_RESTRICTED", old)

    def run_update(self, day="2026-12-25"):
        return air.update(self.dir, DAY(day), self.site)["sources"]

    def days(self, src):
        return [v["effective"] for v in src["versions"]]

    def test_first_run_keeps_current_and_next(self):
        s = self.run_update()
        self.assertIsNone(s["restricted"]["error"])
        self.assertIsNone(s["zones"]["error"])
        self.assertEqual(self.days(s["restricted"]), ["2026-12-24", "2027-01-21"])
        self.assertEqual(self.days(s["zones"]), ["2026-12-24"])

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

    def test_missing_restricted_area_is_rejected(self):
        # 只少一塊（RCR3），數量還在八成以上，也不能採用：少一塊就可能把紅燈變黃燈
        self.site.enr = {"2027_01_21": enr([*AREAS, area("RCR9", CIRCLE)])}
        self.run_update()
        self.site.enr = {"2027_01_21": enr([AREAS[0], AREAS[1], AREAS[3], area("RCR9", CIRCLE)])}
        s = self.run_update("2026-12-26")["restricted"]
        self.assertIn("少了 RCR3", s["error"])
        # 先前抓好的 1/21 版標成暫停使用：到日子畫面會說「新版已生效但還沒更新到」，不會默默換上
        self.assertEqual(self.days(s), ["2026-12-24", "2027-01-21"])
        self.assertIn("少了 RCR3", s["versions"][1]["blocked"])
        old = air.CONFIRMED_GONE
        self.addCleanup(setattr, air, "CONFIRMED_GONE", old)
        air.CONFIRMED_GONE = {"RCR3": "2027-03-18"}                         # 確認的是別的生效日：不算數
        self.assertIn("少了 RCR3", self.run_update("2026-12-27")["restricted"]["error"])
        air.CONFIRMED_GONE = {"RCR3": "2027-01-21"}                         # 人工確認：1/21 這版官方真的取消
        s = self.run_update("2026-12-28")["restricted"]
        self.assertIsNone(s["error"])
        self.assertEqual(s["versions"][1]["count"], 4)

    def test_lost_piece_of_split_area_is_rejected(self):
        # RCR7 分兩片，新版只剩一片、還改名叫 RCR7：代號都在，但少了一片，不能採用
        two = [area("RCR7", SQUARE + " " + SQUARE.replace("1210000E", "1220000E").replace("1211000E", "1221000E")), *AREAS[1:]]
        self.site.enr = {"2026_12_24": enr(two), "2027_01_21": enr(two)}
        s = self.run_update()["restricted"]
        self.assertIsNone(s["error"])
        self.site.enr = {"2026_12_24": enr([area("RCR7", SQUARE), *AREAS[1:]]), "2027_01_21": enr(two)}
        s = self.run_update("2026-12-26")["restricted"]
        self.assertIn("少了 RCR7", s["error"])

    def test_bad_next_issue_drops_preloaded_copy(self):
        # 目前版新增 RCR9；下一版沒有 RCR9（官方漏了或沒讀完整）：之前先抓的下一版不能留著到日子自動換上
        self.run_update()
        self.site.enr = {"2026_12_24": enr([*AREAS, area("RCR9", CIRCLE)])}
        s = self.run_update("2026-12-26")["restricted"]
        self.assertIn("少了 RCR9", s["error"])
        self.assertTrue(s["versions"][1]["blocked"])

    def test_rejected_next_issue_stays_rejected(self):
        # 12/25 下一版有 RCR9；12/26、12/27 官方網頁同樣少了 RCR9：第二次也要擋下來，不能因為比對基準不見就通過
        self.site.enr = {"2027_01_21": enr([*AREAS, area("RCR9", CIRCLE)])}
        self.assertEqual(self.run_update()["restricted"]["versions"][1]["count"], 5)
        self.site.enr = {}
        for day in ("2026-12-26", "2026-12-27", "2027-01-21"):
            s = self.run_update(day)["restricted"]
            self.assertIn("少了 RCR9", s["error"], day)
            self.assertTrue(s["versions"][-1]["blocked"], day)
            self.assertEqual(s["versions"][-1]["count"], 5, day)                     # 留著的還是有 RCR9 的那份
        # 官方補回 RCR9：恢復正常
        self.site.enr = {"2027_01_21": enr([*AREAS, area("RCR9", CIRCLE)])}
        s = self.run_update("2027-01-22")["restricted"]
        self.assertIsNone(s["error"])
        self.assertFalse(any(v.get("blocked") for v in s["versions"]))

    def test_blocked_issue_does_not_hide_the_good_baseline(self):
        # 12/24 更正加了 RCR9；1/21、2/18 都沒有 RCR9：2/18 不能只跟暫停使用的 1/21 比就通過
        self.site.index = index("2026-12-24", ["2027-01-21", "2027-02-18"])
        self.run_update()
        self.site.enr = {"2026_12_24": enr([*AREAS, area("RCR9", CIRCLE)])}
        s = self.run_update("2026-12-26")["restricted"]
        self.assertEqual([bool(v.get("blocked")) for v in s["versions"]], [False, True, True])
        self.assertIn("2027-02-18", s["error"].replace("AMDT 02/27", "2027-02-18"))

    def test_next_issues_out_of_date_order_still_use_good_baseline(self):
        # 官方首頁把 2/18 列在 1/21 前面：照日期處理，2/18 不能拿還沒被暫停的 1/21 當基準就通過
        self.site.index = index("2026-12-24", ["2027-02-18", "2027-01-21"])
        self.run_update()
        self.site.enr = {"2026_12_24": enr([*AREAS, area("RCR9", CIRCLE)])}
        s = self.run_update("2026-12-26")["restricted"]
        self.assertEqual([(v["effective"], bool(v.get("blocked"))) for v in s["versions"]],
                         [("2026-12-24", False), ("2027-01-21", True), ("2027-02-18", True)])

    def test_zone_without_name_is_not_stored(self):
        # 新的一筆紅區沒有名稱（代號）：整份先不採用、記成沒成功，不能存進去之後在發布時被悄悄丟掉；
        # 官方的新更新日期要記下來，手機才知道已經有新版、手上的不能當準
        first = self.run_update()["zones"]
        self.site.gis.layers["UAV_fs/FeatureServer/3"].append((row("  "), square(119.6, 23.5)))
        self.site.gis.edited = dt.datetime(2026, 12, 26, 8, tzinfo=air.TW)
        s = self.run_update("2026-12-26")["zones"]
        self.assertIn("欄位不完整", s["error"])
        self.assertEqual([v["file"] for v in s["versions"]], [v["file"] for v in first["versions"]])
        self.assertEqual(s["announced"][0]["effective"], "2026-12-26")

    def test_withdrawn_middle_issue_is_not_a_baseline(self):
        # 原本有 12/24、1/15、1/21 三版；官方撤回 1/15、12/24 更正加了 RCR9、1/21 沒有 RCR9：
        # 1/21 不能拿撤回的 1/15（也沒有 RCR9）當比對基準就通過
        self.site.index = index("2026-12-24", ["2027-01-15", "2027-01-21"])
        self.run_update()
        self.site.index = index("2026-12-24", ["2027-01-21"])
        self.site.enr = {"2026_12_24": enr([*AREAS, area("RCR9", CIRCLE)])}
        s = self.run_update("2026-12-26")["restricted"]
        self.assertEqual([(v["effective"], bool(v.get("blocked"))) for v in s["versions"]],
                         [("2026-12-24", False), ("2027-01-21", True)])

    def test_current_issue_missing_an_area_is_blocked(self):
        # 1/20 先抓好的 1/21 版有 RCR9；1/21 生效當天官方網頁上的 1/21 版少了 RCR9：已經是目前版也要暫停，不能當成最新
        self.site.enr = {"2026_12_24": enr([*AREAS, area("RCR9", CIRCLE)]), "2027_01_21": enr([*AREAS, area("RCR9", CIRCLE)])}
        self.run_update("2027-01-20")
        self.site.index = index("2027-01-21")
        self.site.enr = {"2026_12_24": enr([*AREAS, area("RCR9", CIRCLE)])}
        s = self.run_update("2027-01-21")["restricted"]
        self.assertIn("少了 RCR9", s["error"])
        self.assertTrue(next(v for v in s["versions"] if v["effective"] == "2027-01-21").get("blocked"))
        self.assertFalse(next(v for v in s["versions"] if v["effective"] == "2026-12-24").get("blocked"))

    def test_preloaded_next_issue_rechecked_when_its_download_fails(self):
        # 目前版更正、多了 RCR9；下一版這次下載逾時：先抓好的下一版沒有 RCR9，也要暫停
        self.run_update()
        self.site.enr = {"2026_12_24": enr([*AREAS, area("RCR9", CIRCLE)])}
        self.site.fail = {"2027_01_21"}
        s = self.run_update("2026-12-26")["restricted"]
        self.assertTrue(next(v for v in s["versions"] if v["effective"] == "2027-01-21").get("blocked"))
        # 只是連不上、基準沒變：不暫停
        t = UpdateTest("test_network_error_does_not_block_next_issue"); t.setUp(); t.test_network_error_does_not_block_next_issue()

    def test_three_issues_middle_timeout_later_one_still_checked(self):
        # 目前版更正多了 RCR9；中間版（1/21）這次逾時；最後一版（2/18）抓到了但沒有 RCR9：兩版都要暫停
        self.site.index = index("2026-12-24", ["2027-01-21", "2027-02-18"])
        self.run_update()
        self.site.enr = {"2026_12_24": enr([*AREAS, area("RCR9", CIRCLE)])}
        self.site.fail = {"2027_01_21"}
        s = self.run_update("2026-12-26")["restricted"]
        self.assertEqual([(v["effective"], bool(v.get("blocked"))) for v in s["versions"]],
                         [("2026-12-24", False), ("2027-01-21", True), ("2027-02-18", True)])

    def test_current_issue_page_with_no_areas_is_blocked(self):
        self.run_update()
        self.site.enr = {"2026_12_24": enr([])}
        s = self.run_update("2026-12-26")["restricted"]
        self.assertIn("一個限航區都沒讀到", s["error"])
        self.assertTrue(next(v for v in s["versions"] if v["effective"] == "2026-12-24").get("blocked"))

    def test_codes_present_but_no_readable_area_blocks_current(self):
        # 官方改了座標寫法：頁面還有 RCR1–RCR4，但一個範圍都認不得 → 目前版暫停
        self.run_update()
        self.site.enr = {"2026_12_24": enr([area(c, "座標格式改了") for c in ("RCR1", "RCR2", "RCR3", "RCR4")])}
        s = self.run_update("2026-12-26")["restricted"]
        self.assertIn("一個限航區都沒讀到", s["error"])
        self.assertTrue(next(v for v in s["versions"] if v["effective"] == "2026-12-24").get("blocked"))

    def test_current_issue_unreadable_coordinates_blocks_current(self):
        # 官方把座標改成「250000N, 1210000E」：讀不懂 → 目前版暫停；下次讀得懂就恢復；只是連不上不暫停
        self.run_update()
        self.site.enr = {"2026_12_24": enr([area("RCR1", SQUARE.replace("N 121", "N, 121")), *AREAS[1:]])}
        s = self.run_update("2026-12-26")["restricted"]
        self.assertTrue(next(v for v in s["versions"] if v["effective"] == "2026-12-24").get("blocked"))
        self.site.enr = {}
        s = self.run_update("2026-12-27")["restricted"]
        self.assertFalse(next(v for v in s["versions"] if v["effective"] == "2026-12-24").get("blocked"))
        self.site.fail = {"2026_12_24"}
        s = self.run_update("2026-12-28")["restricted"]
        self.assertFalse(next(v for v in s["versions"] if v["effective"] == "2026-12-24").get("blocked"))

    def test_page_without_end_is_not_used(self):
        # 沒有 </html> 結尾（沒拿到整份）：這份不採用，目前版暫停，下次完整就恢復
        self.run_update()
        self.site.enr = {"2026_12_24": enr([*AREAS, area("RCR9", CIRCLE)]).split("<h4>危險區")[0]}
        s = self.run_update("2026-12-26")["restricted"]
        self.assertIn("沒有結尾", s["error"])
        self.assertTrue(next(v for v in s["versions"] if v["effective"] == "2026-12-24").get("blocked"))

    def test_fetch_short_body_is_a_network_problem(self):
        class Resp:
            def __init__(self, body, size):
                # 跟真的回應一樣的標頭物件；size 是 list 就當成好幾行
                self.body, self.headers = body, air.http.client.HTTPMessage()
                for x in ([] if size is None else size if isinstance(size, list) else [size]):
                    self.headers["Content-Length"] = x
            def __enter__(self): return self
            def __exit__(self, *a): return False
            def read(self, n): return self.body
        real = air.urllib.request.urlopen
        try:
            air.urllib.request.urlopen = lambda *a, **k: Resp(b"x" * 80, "100")
            with self.assertRaises(OSError):
                air.fetch("https://example.invalid/")
            air.urllib.request.urlopen = lambda *a, **k: Resp(b"x" * 100, "100")
            self.assertEqual(len(air.fetch("https://example.invalid/")), 100)
            air.urllib.request.urlopen = lambda *a, **k: Resp(b"x" * 100, "100, 100")
            self.assertEqual(len(air.fetch("https://example.invalid/")), 100)
            for size in ("100, 100", "100, 80", "abc", "", " ", "\u00b2, \u00b2", "1" * 4301, ["100", "80"], ["15", ""]):
                air.urllib.request.urlopen = lambda *a, **k: Resp(b"x" * 15, size)
                with self.assertRaises(OSError, msg=size):
                    air.fetch("https://example.invalid/")
            air.urllib.request.urlopen = lambda *a, **k: Resp(b"x" * 15, ["15", "015"])
            self.assertEqual(len(air.fetch("https://example.invalid/")), 15)
            air.urllib.request.urlopen = lambda *a, **k: Resp(b"x" * 15, None)
            self.assertEqual(len(air.fetch("https://example.invalid/")), 15)
            def broken(*a, **k): raise air.http.client.IncompleteRead(b"x")
            air.urllib.request.urlopen = broken
            with self.assertRaises(OSError):
                air.fetch("https://example.invalid/")
        finally:
            air.urllib.request.urlopen = real

    def test_official_edit_time_is_kept(self):
        # 同一天官方改第二次：版本記下內容是哪個編輯時間的，公告記下官方最新的編輯時間
        self.run_update()
        self.site.gis.edited = dt.datetime(2026, 12, 24, 15, tzinfo=air.TW)
        self.site.gis.short = 3
        s = self.run_update("2026-12-25")["zones"]
        self.assertEqual(s["announced"][0]["edited"], "2026-12-24T15:00:00+08:00")
        self.assertEqual(s["versions"][-1]["edited"], "2026-12-24T10:00:00+08:00")

    def test_current_issue_with_too_few_codes_is_blocked(self):
        # 目前版這次只讀到很少的代號：先前存好的目前版也暫停，手機顯示不能當準
        self.run_update()
        air.MIN_RESTRICTED = 4
        self.site.enr = {"2026_12_24": enr(AREAS[:3])}
        s = self.run_update("2026-12-26")["restricted"]
        self.assertIn("只讀到 3 個", s["error"])
        self.assertTrue(next(v for v in s["versions"] if v["effective"] == "2026-12-24").get("blocked"))

    def test_short_page_still_records_new_official_date(self):
        self.run_update()
        self.site.gis.edited = dt.datetime(2026, 12, 26, 8, tzinfo=air.TW)
        self.site.gis.short = 3
        s = self.run_update("2026-12-26")["zones"]
        self.assertIn("只拿到", s["error"])
        self.assertEqual(s["announced"][0]["effective"], "2026-12-26")

    def test_tampered_local_file_gets_no_valid_digest(self):
        # 裝置上的紅區檔被改成黃區（檔名、筆數不變），官方內容沒變：用官方內容重寫，不替改過的檔產生正確摘要
        s = self.run_update()["zones"]
        path = self.dir / s["versions"][-1]["file"]
        geo = json.loads(path.read_text(encoding="utf-8"))
        next(f for f in geo["features"] if f["properties"].get("color") == "red")["properties"]["color"] = "yellow"
        path.write_text(json.dumps(geo, ensure_ascii=False), encoding="utf-8")
        s = self.run_update("2026-12-26")["zones"]
        self.assertEqual(air._digest(json.loads(path.read_text(encoding="utf-8"))), s["versions"][-1]["sha"])
        self.assertEqual(s["versions"][-1]["file_sha"], air.file_sha(path.read_bytes()))

    def test_every_version_carries_file_digest(self):
        s = self.run_update()
        for src in s.values():
            for v in src["versions"]:
                self.assertEqual(v["file_sha"], air.file_sha((self.dir / v["file"]).read_bytes()))

    def test_fullwidth_digits_are_not_a_height(self):
        self.assertIsNone(air.LOWER.fullmatch("\uff10 FT AGL"))
        self.assertTrue(air.LOWER.fullmatch("0 FT AGL"))

    def test_next_issue_failing_on_its_effective_day_is_blocked(self):
        # 1/20 先抓好 1/21 版；1/21 當天官方首頁還把它列為下一版，才發現 12/24 更正加了 RCR9：1/21 版不能換上
        self.run_update("2027-01-20")
        self.site.enr = {"2026_12_24": enr([*AREAS, area("RCR9", CIRCLE)])}
        s = self.run_update("2027-01-21")["restricted"]
        self.assertIn("少了 RCR9", s["error"])
        self.assertTrue(next(v for v in s["versions"] if v["effective"] == "2027-01-21").get("blocked"))

    def test_network_error_does_not_block_next_issue(self):
        self.run_update()
        self.site.down = True
        s = self.run_update("2026-12-26")["restricted"]
        self.assertFalse(any(v.get("blocked") for v in s["versions"]))
        self.assertEqual(self.days(s), ["2026-12-24", "2027-01-21"])

    def test_withdrawn_on_its_effective_day(self):
        # 1/20 先抓好 1/21 版；官方撤回，1/21 當天才看到撤回後的首頁（目前版還是 12/24）：1/21 版不能用
        self.run_update("2027-01-20")
        self.site.index = index("2026-12-24")
        s = self.run_update("2027-01-21")["restricted"]
        self.assertEqual(self.days(s), ["2026-12-24"])

    def test_too_few_restricted_areas_on_first_run(self):
        air.MIN_RESTRICTED = 25
        s = self.run_update()["restricted"]
        self.assertIn("只讀到 4 個", s["error"])
        self.assertEqual(s["versions"], [])

    def test_withdrawn_next_issue_is_dropped(self):
        s = self.run_update()["restricted"]
        self.assertEqual(self.days(s), ["2026-12-24", "2027-01-21"])
        self.assertRegex(s["versions"][0]["file"], r"_[0-9a-f]{16}\.geojson$")   # 檔名帶內容碼
        self.site.index = index("2026-12-24")                                    # 官方把 1/21 那版撤掉了
        s = self.run_update("2026-12-26")["restricted"]
        self.assertEqual(self.days(s), ["2026-12-24"])

    def test_correction_gets_a_new_file_name(self):
        old = self.run_update()["restricted"]["versions"][0]["file"]
        self.site.enr = {"2026_12_24": enr([area("RCR1", SQUARE, note="更正"), *AREAS[1:]])}
        new = self.run_update("2026-12-26")["restricted"]["versions"][0]["file"]
        self.assertNotEqual(old, new)
        self.assertFalse((self.dir / old).exists())

    def test_one_source_failing_does_not_block_other(self):
        self.site.gis_down = True
        s = self.run_update()
        self.assertTrue(s["zones"]["error"])
        self.assertIsNone(s["restricted"]["error"])

    def test_changes_and_retention(self):
        jan = enr([area("RCR1", SQUARE, note="改了"), *AREAS[1:], area("RCR9", CIRCLE)])
        self.site.enr = {"2027_01_21": jan, "2027_03_18": jan}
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

    def test_circles_are_drawn_finely(self):
        # 每 1 度一點：半徑 5 公里的圓，折線離真正的圓最多差約 0.2 公尺
        geo = air.parse_enr51(enr(AREAS), {"amdt": "x", "effective": "2026-12-24"})
        g = geo["features"][1]["geometry"]
        ring = g["coordinates"][0] if g["type"] == "Polygon" else g["coordinates"][0][0]
        self.assertGreaterEqual(len(ring), 361)

    def test_split_rows_belong_to_same_area(self):
        two = ('<tr><td rowspan="1"><p>RCR7</p><p>石礁/Shihjiao</p></td><td></td><td rowspan="2">晝夜</td></tr>'
               f'<tr><td>{CIRCLE} {SQUARE}</td><td>FL150 / SFC</td></tr>')
        geo = air.parse_enr51(enr([two, AREAS[1]]), {"amdt": "x", "effective": "2026-12-24"})
        self.assertEqual([f["properties"]["id"] for f in geo["features"]], ["RCR7-1", "RCR7-2", "RCR2"])
        self.assertEqual({f["properties"]["kind"] for f in geo["features"]}, {"restricted"})

    def zones(self, day="2026-12-25"):
        s = self.run_update(day)["zones"]
        geo = json.loads((self.dir / s["versions"][-1]["file"]).read_text(encoding="utf-8"))
        return s, {f["properties"]["id"]: f["properties"] for f in geo["features"]}

    def test_official_map_layers(self):
        s, z = self.zones()
        self.assertIsNone(s["error"])
        kinds = {}
        for p in z.values():
            kinds[p["kind"]] = kinds.get(p["kind"], 0) + 1
        self.assertEqual(kinds, {"county": 1001, "airport": 10, "airport200": 10, "port": 1, "park": 1})
        self.assertNotIn("限航區RCR1", z)                 # 限航區用飛航指南的
        p = z["縣3"]
        self.assertEqual((p["color"], p["lower"], p["agency"]), ("red", "SFC", "測試縣政府"))
        self.assertEqual(p["phones"], ["02-1234-5678 分機12"])  # 手機、信箱、姓名都不收
        self.assertNotIn("王小明", json.dumps(z, ensure_ascii=False))
        self.assertEqual((p["start"], p["end"]), ("2024-01-01", None))
        self.assertEqual((z["跨年晚會"]["start"], z["跨年晚會"]["end"]), ("2026-12-31", "2027-01-01"))
        self.assertEqual((z["機場0200呎"]["lower"], z["機場0200呎"]["color"]), ("200 FT", "yellow"))
        self.assertEqual(z["商港-測試港"]["color"], "yellow")
        self.assertEqual(z["測試國家公園"]["link"], "")    # 連不到的網站不給

    def test_same_name_temporary_zone_with_other_shape_is_kept(self):
        # 同一場活動分兩塊：主圖層只有一塊，臨時圖層另一塊同名，不能當成重複丟掉
        self.site.gis.layers["Temporary_Area/FeatureServer/19"].append((row("縣5"), square(121.9, 23.5)))
        s, z = self.zones()
        self.assertIsNone(s["error"])
        self.assertIn("縣5（2）", z)
        self.assertNotIn("縣0（2）", z)                  # 名稱和範圍都一樣的才算重複

    def test_temporary_red_zone_is_not_eaten_by_same_shape_yellow(self):
        # 主圖層是黃區、臨時圖層同名同範圍卻是紅區：紅區要留著
        layers = self.site.gis.layers
        layers["UAV_fs/FeatureServer/3"].append((row("演習區", color="黃區"), square(121.8, 23.8)))
        layers["Temporary_Area/FeatureServer/19"].append((row("演習區"), square(121.8, 23.8)))
        s, z = self.zones()
        self.assertIsNone(s["error"])
        self.assertEqual(sorted(p["color"] for i, p in z.items() if i.startswith("演習區")), ["red", "yellow"])

    def test_empty_temporary_layer_is_fine(self):
        self.site.gis.layers["Temporary_Area/FeatureServer/19"] = []
        s, z = self.zones()
        self.assertIsNone(s["error"])

    def test_tiny_shapes_are_kept(self):
        dot = [[121.000001, 24.000001]] * 4
        hole = [[121.002, 24.002], [121.003, 24.003], [121.002, 24.002], [121.002, 24.002]]
        outer = [[121, 24], [121.01, 24], [121.01, 24.01], [121, 24.01], [121, 24]]
        g = air._outline({"type": "MultiPolygon", "coordinates": [[outer, hole], [dot]]}, "測試")["coordinates"]
        self.assertEqual(len(g[0]), 1)                                 # 縮成線的洞拿掉，範圍只會變大
        self.assertEqual(len({tuple(c) for c in g[1][0]}), 4)          # 縮成一點的範圍變成小方塊
        xs = [c[0] for c in g[1][0]]
        self.assertAlmostEqual(max(xs) - min(xs), 0.0002, places=6)
        # 縮成一條長線（兩端相距約 400 公尺）：要包住整條線，不能只剩中間一小塊
        line = [[121.1, 24.1], [121.104, 24.1], [121.1, 24.1], [121.1, 24.1]]
        box = air._outline({"type": "Polygon", "coordinates": [line]}, "測試")["coordinates"][0][0]
        xs = [c[0] for c in box]
        self.assertLessEqual(min(xs), 121.1)
        self.assertGreaterEqual(max(xs), 121.104)

    def test_dates(self):
        for raw, want in (("115/12/31", "2026-12-31"), ("2027/1/1", "2027-01-01"), ("999/12/31", None),
                          ("", None), (None, None), ("115/2/30", None), ("2026-03-04 ", "2026-03-04")):
            self.assertEqual(air.tidy_date(raw), want, raw)

    def test_incomplete_download_is_rejected(self):
        s, _ = self.zones()
        f = self.dir / s["versions"][0]["file"]
        before = f.read_bytes()
        self.site.gis.short = 3
        s = self.run_update("2026-12-26")["zones"]
        self.assertIn("筆", s["error"])
        self.assertEqual(f.read_bytes(), before)

    def test_changes_are_logged(self):
        self.zones()
        rows = self.site.gis.layers["UAV_fs/FeatureServer/3"]
        rows[5] = (row("縣5", color="黃區"), rows[5][1])
        rows.append((row("新的禁飛區"), square(121.9, 23)))
        self.site.gis.edited += dt.timedelta(days=2)
        s, z = self.zones("2026-12-27")
        self.assertEqual(s["versions"][-1]["effective"], "2026-12-26")
        self.assertEqual(s["log"][0]["changes"], ["新增 新的禁飛區", "縣5 的管制有變"])
        self.assertEqual(len(s["versions"]), 2)           # 上一版留著可以回退
        self.zones("2026-12-28")
        self.assertEqual(len(self.run_update("2026-12-28")["zones"]["log"]), 1)   # 沒變就不記

    def test_old_airport_file_is_removed_only_after_new_source_works(self):
        old = self.dir / "機場與直升機場_2024-04-10.geojson"
        kml = self.dir / "民航局_無人機禁限航圖資_2024-04-10.kml"
        self.dir.mkdir(exist_ok=True)
        for f in (old, kml):
            f.write_text("{}", encoding="utf-8")
        (self.dir / "status.json").write_text(json.dumps({"sources": {"aerodrome": {"versions": [
            {"file": old.name, "effective": "2024-04-10"}]}}}), encoding="utf-8")
        self.site.gis_down = True
        self.run_update()
        self.assertTrue(old.exists() and kml.exists())
        self.site.gis_down = False
        s = self.run_update("2026-12-26")
        self.assertFalse(old.exists() or kml.exists())
        self.assertNotIn("aerodrome", s)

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
