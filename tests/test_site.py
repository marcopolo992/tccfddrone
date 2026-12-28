"""python -m unittest discover tests   （不連網）"""
import hashlib
import json
import sys
import tempfile
import unittest
import urllib.error
import urllib.parse
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
import build_site as b


def geo(n, effective=None):
    more = {"effective": effective} if effective else {}   # 限航區每一筆都帶生效日
    return {"type": "FeatureCollection", "features": [
        {"type": "Feature", "properties": {"id": f"A{i}", "kind": "restricted" if effective else "county", "lower": "SFC", **more},
         "geometry": {"type": "Polygon", "coordinates": [[[121, 24], [121.1, 24], [121.1, 24.1], [121, 24]]]}} for i in range(n)]}


def ver(name, g, effective="2026-01-01"):
    sha = hashlib.sha256(json.dumps(g, ensure_ascii=False, sort_keys=True).encode()).hexdigest()[:16]
    return {"file": name, "effective": effective, "count": len(g["features"]), "sha": sha}


def q(name):
    return urllib.parse.quote(name)


class Site(unittest.TestCase):
    def setUp(self):
        t = tempfile.TemporaryDirectory()
        self.addCleanup(t.cleanup)
        root = Path(t.name)
        self.old = b.DATA, b.WEB, b.OUT
        self.addCleanup(lambda: setattr(b, "DATA", self.old[0]) or setattr(b, "WEB", self.old[1]) or setattr(b, "OUT", self.old[2]))
        b.DATA, b.WEB, b.OUT = root / "data", root / "web", root / "_site"
        b.WEB.mkdir()
        (b.WEB / "index.html").write_text("x")
        self.geo = {"空拍機紅黃區_ab.geojson": geo(3), "限航區_1.geojson": geo(2, "2026-01-01"), "限航區_2.geojson": geo(4, "2099-01-01")}
        self.status = {"sources": {"zones": {"versions": [ver("空拍機紅黃區_ab.geojson", self.geo["空拍機紅黃區_ab.geojson"])]},
                                   "restricted": {"versions": [ver("限航區_1.geojson", self.geo["限航區_1.geojson"]),
                                                               ver("限航區_2.geojson", self.geo["限航區_2.geojson"], "2099-01-01")]}},
                       "manual": False, "schedule": "x"}

    def site(self, files):
        def get(url, limit):
            name = url.split("/data/")[-1]
            if name not in files:
                raise urllib.error.HTTPError(url, 404, "not found", {}, None)
            return files[name]
        return get

    def files(self):
        out = {q(n): json.dumps(g).encode() for n, g in self.geo.items()}
        out["status.json"] = json.dumps(self.status).encode()
        return out

    def save(self):
        b.DATA.mkdir(exist_ok=True)
        for n, g in self.geo.items():
            (b.DATA / n).write_text(json.dumps(g), encoding="utf-8")
        (b.DATA / "status.json").write_text(json.dumps(self.status), encoding="utf-8")

    def test_first_run_starts_fresh(self):
        b.restore("https://x.github.io/r", self.site({}), first=True)
        self.assertFalse(b.DATA.exists())

    def test_missing_site_after_first_publish_stops(self):
        # 發布過了卻抓不到 status.json（網站暫時壞掉）：不能當成第一次、從頭抓
        with self.assertRaises(urllib.error.HTTPError):
            b.restore("https://x.github.io/r", self.site({}))

    def test_restore_then_build(self):
        b.restore("https://x.github.io/r/", self.site(self.files()))
        saved = json.loads((b.DATA / "status.json").read_text(encoding="utf-8"))
        self.assertNotIn("manual", saved)                       # 線上版的標記不帶回去
        self.assertEqual(json.loads((b.DATA / "限航區_2.geojson").read_bytes()), self.geo["限航區_2.geojson"])
        (b.DATA / "舊的_x.geojson").write_text("{}")             # 不在清單上的不發布
        b.build("2026-06-01")
        out = json.loads((b.OUT / "data" / "status.json").read_text(encoding="utf-8"))
        self.assertEqual((out["manual"], out["schedule"]), (False, b.SCHEDULE))
        self.assertEqual(sorted(p.name for p in (b.OUT / "data").iterdir()),
                         sorted(["status.json", "空拍機紅黃區_ab.geojson", "限航區_1.geojson", "限航區_2.geojson"]))
        self.assertTrue((b.OUT / "index.html").exists())

    def test_restore_refuses_broken_files(self):
        for broken in (b'{"type":"FeatureCollection","features":[]}', json.dumps(geo(1, "2026-01-01")).encode(), b"not json"):
            files = self.files()
            files[q("限航區_1.geojson")] = broken
            with self.assertRaises(ValueError):
                b.restore("https://x.github.io/r/", self.site(files))

    def test_no_publish_without_both_airspace_sources(self):
        # 第一次發布、民航局又剛好連不上：status 裡沒有任何版本，不能發布空白網站
        b.DATA.mkdir()
        (b.DATA / "status.json").write_text(json.dumps({"sources": {
            "zones": {"versions": [], "error": "連不上民航局網站"}, "restricted": {"versions": []}}}), encoding="utf-8")
        with self.assertRaises(SystemExit) as e:
            b.build("2026-06-01")
        self.assertIn("連不上民航局網站", str(e.exception))
        self.assertFalse(b.OUT.exists())

    def test_no_publish_when_current_file_is_broken(self):
        self.save()
        (b.DATA / "空拍機紅黃區_ab.geojson").write_text(json.dumps(geo(2)), encoding="utf-8")   # 筆數不對
        with self.assertRaises(SystemExit):
            b.build("2026-06-01")
        self.assertFalse(b.OUT.exists())

    def test_same_count_but_changed_content_is_refused(self):
        self.save()
        g = geo(3); g["features"][0]["geometry"]["coordinates"][0][1] = [121.2, 24]   # 筆數一樣、範圍被改
        (b.DATA / "空拍機紅黃區_ab.geojson").write_text(json.dumps(g), encoding="utf-8")
        with self.assertRaises(SystemExit):
            b.build("2026-06-01")

    def test_versions_must_carry_count_sha_and_date(self):
        del self.status["sources"]["zones"]["versions"][0]["sha"]
        self.save()
        with self.assertRaises(SystemExit):
            b.build("2026-06-01")

    def test_bad_shapes_and_missing_fields_are_refused(self):
        # 範圍是空的、沒閉合、座標不是數字、缺種類、限航區生效日跟清單不一樣：都不能發布
        def broken(change):
            g = geo(3); change(g["features"][1]); return g
        cases = {
            "空範圍": lambda f: f["geometry"].update(coordinates=[[]]),
            "沒閉合": lambda f: f["geometry"].update(coordinates=[[[121, 24], [121.1, 24], [121.1, 24.1], [121, 24.2]]]),
            "不是數字": lambda f: f["geometry"].update(coordinates=[[[121, 24], [121.1, "24"], [121.1, 24.1], [121, 24]]]),
            "缺種類": lambda f: f["properties"].pop("kind"),
            "生效日不同": lambda f: f["properties"].update(effective="2025-01-01"),
            "高度多一個空白": lambda f: f["properties"].update(lower="SFC "),
            "代號空白": lambda f: f["properties"].update(id=""),
        }
        for why, change in cases.items():
            with self.subTest(why):
                g = broken(change)
                with self.assertRaises(ValueError):
                    b.check("x.geojson", json.dumps(g).encode(), ver("x.geojson", g))
        # 限航區每一筆都要寫生效日
        g = geo(2)
        with self.assertRaises(ValueError):
            b.check("x.geojson", json.dumps(g).encode(), ver("x.geojson", g), "restricted")
        g = geo(2, "2026-01-01")
        b.check("x.geojson", json.dumps(g).encode(), ver("x.geojson", g), "restricted")

    def test_blocked_version_is_never_today_version(self):
        # 3/1 那版沒通過檢查、暫停使用：到了 3/1 手上只有 1 月那版，照樣發布（帶著暫停的標記），
        # 手機才知道先抓好的 3/1 版不能用、會顯示不能當準；不發布的話，網站上的舊清單還把它當成目前最新
        self.geo["限航區_2.geojson"] = geo(4, "2026-03-01")
        self.status["sources"]["restricted"]["versions"][1] = {**ver("限航區_2.geojson", self.geo["限航區_2.geojson"], "2026-03-01"), "blocked": "少了 RCR9"}
        self.status["sources"]["restricted"]["announced"] = [{"effective": "2026-01-01"}, {"effective": "2026-03-01"}]
        self.save()
        b.build("2026-02-01")                                  # 還沒到日子：照常發布，暫停的檔也帶著（下次比對要用）
        out = json.loads((b.OUT / "data" / "status.json").read_text(encoding="utf-8"))
        self.assertTrue(out["sources"]["restricted"]["versions"][1]["blocked"])
        b.build("2026-06-01")
        out = json.loads((b.OUT / "data" / "status.json").read_text(encoding="utf-8"))
        self.assertTrue(out["sources"]["restricted"]["versions"][1]["blocked"])
        self.assertEqual([a["effective"] for a in out["sources"]["restricted"]["announced"]], ["2026-01-01", "2026-03-01"])

    def test_points_are_not_airspace(self):
        g = geo(3); g["features"][1]["geometry"] = {"type": "Point", "coordinates": [121, 24]}
        self.geo["空拍機紅黃區_ab.geojson"] = g
        self.status["sources"]["zones"]["versions"][0] = ver("空拍機紅黃區_ab.geojson", g)
        self.save()
        with self.assertRaises(SystemExit):
            b.build("2026-06-01")

    def test_only_restricted_missing(self):
        self.save()
        for n in ("限航區_1.geojson", "限航區_2.geojson"):
            (b.DATA / n).unlink()
        with self.assertRaises(SystemExit) as e:
            b.build("2026-06-01")
        self.assertIn("restricted", str(e.exception))

    def test_announced_version_in_effect_must_be_present(self):
        # 官方 2026-03-01 的新版已經生效，手上只有 1 月那版：照樣發布，手機用同一套規則會判「不能當準」
        self.status["sources"]["restricted"]["announced"] = [{"effective": "2026-01-01"}, {"effective": "2026-03-01"}]
        self.save()
        b.build("2026-06-01")
        out = json.loads((b.OUT / "data" / "status.json").read_text(encoding="utf-8"))
        self.assertEqual(out["sources"]["restricted"]["announced"][-1]["effective"], "2026-03-01")

    def test_today_version_failing_check_is_not_replaced_by_same_day_older_one(self):
        # 同一天兩版禁飛區，新的那版（多一個新紅區）欄位不合格：不能悄悄改用舊的那版發布
        old, new = geo(3), geo(4)
        new["features"][3]["properties"]["id"] = " "
        self.geo = {"空拍機紅黃區_old.geojson": old, "空拍機紅黃區_new.geojson": new, "限航區_1.geojson": self.geo["限航區_1.geojson"]}
        self.status["sources"]["zones"]["versions"] = [ver("空拍機紅黃區_old.geojson", old), ver("空拍機紅黃區_new.geojson", new)]
        self.status["sources"]["restricted"]["versions"] = self.status["sources"]["restricted"]["versions"][:1]
        self.save()
        with self.assertRaises(SystemExit) as e:
            b.build("2026-06-01")
        self.assertIn("空拍機紅黃區_new.geojson", str(e.exception))

    def test_version_without_date_refuses_not_crash(self):
        # 缺生效日的版本：判斷不出是不是今天該用的，不發布（也不能當掉）
        for key, i in (("restricted", 1), ("zones", 0)):
            self.setUp()
            del self.status["sources"][key]["versions"][i]["effective"]
            self.save()
            with self.assertRaises(SystemExit) as e:
                b.build("2026-06-01")
            self.assertIn("缺了生效日", str(e.exception))

    def test_only_current_version_blocked_still_publishes(self):
        # 唯一的目前版暫停使用，另一項有新資料：照樣發布，暫停的標記和新資料才送得到手機
        self.status["sources"]["restricted"]["versions"][0]["blocked"] = "少了 RCR9"
        self.save()
        b.build("2026-06-01")
        out = json.loads((b.OUT / "data" / "status.json").read_text(encoding="utf-8"))
        self.assertTrue(out["sources"]["restricted"]["versions"][0]["blocked"])

    def test_published_versions_carry_file_digest_and_mismatch_is_refused(self):
        self.save()
        b.build("2026-06-01")
        out = json.loads((b.OUT / "data" / "status.json").read_text(encoding="utf-8"))
        for src in out["sources"].values():
            for v in src["versions"]:
                self.assertEqual(v["file_sha"], hashlib.sha256((b.OUT / "data" / v["file"]).read_bytes()).hexdigest())
        # 清單上的位元組摘要跟檔案對不起來：當成壞檔
        self.status["sources"]["zones"]["versions"][0]["file_sha"] = "0" * 64
        self.save()
        with self.assertRaises(SystemExit):
            b.build("2026-06-01")

    def test_restore_refuses_empty_list(self):
        # 網站回了正常的 JSON，卻少了禁飛區或限航區：不接，免得更新程式從頭抓、失去比對基準
        for broken in ({"sources": {}}, {"sources": {"zones": self.status["sources"]["zones"]}},
                       {"sources": {**self.status["sources"], "restricted": {"versions": []}}}):
            files = self.files(); files["status.json"] = json.dumps(broken).encode()
            with self.assertRaises(ValueError):
                b.restore("https://x.github.io/r/", self.site(files))

    def test_ci_requires_a_fresh_update_run(self):
        now = b.dt.datetime(2026, 6, 1, 12, tzinfo=b.TW)
        for src in self.status["sources"].values():
            src["last_try"] = "2026-06-01T11:30:00+08:00"
        self.save()
        b.build("2026-06-01", ci=True, now=now)
        self.status["sources"]["zones"]["last_try"] = "2026-05-31T11:30:00+08:00"   # 更新程式這次沒跑到
        self.save()
        with self.assertRaises(SystemExit):
            b.build("2026-06-01", ci=True, now=now)
        self.status["sources"]["zones"]["last_try"] = "2026-06-01T12:00:01+08:00"   # 比現在還晚（就算只晚一秒）：不算
        self.save()
        with self.assertRaises(SystemExit):
            b.build("2026-06-01", ci=True, now=now)
        # 有給這次開始更新的時間：半小時前上一次發布寫的也不算
        self.status["sources"]["zones"]["last_try"] = "2026-06-01T11:30:00+08:00"
        self.save()
        with self.assertRaises(SystemExit):
            b.build("2026-06-01", ci=True, now=now, since=b.dt.datetime(2026, 6, 1, 11, 55, tzinfo=b.TW))
        b.build("2026-06-01", ci=True, now=now, since=b.dt.datetime(2026, 6, 1, 3, 25, tzinfo=b.dt.timezone.utc))

    def test_broken_future_version_is_dropped(self):
        self.save()
        (b.DATA / "限航區_2.geojson").unlink()
        b.build("2026-06-01")
        out = json.loads((b.OUT / "data" / "status.json").read_text(encoding="utf-8"))
        self.assertEqual([v["file"] for v in out["sources"]["restricted"]["versions"]], ["限航區_1.geojson"])

    def test_strange_names_and_broken_site_fail(self):
        self.status["sources"]["zones"]["versions"][0]["file"] = "../../evil.geojson"
        with self.assertRaises(ValueError):
            b.restore("https://x.github.io/r/", self.site({"status.json": json.dumps(self.status).encode()}))

        def down(url, limit):
            raise urllib.error.HTTPError(url, 503, "busy", {}, None)
        with self.assertRaises(urllib.error.HTTPError):
            b.restore("https://x.github.io/r/", down)


class HelpPage(unittest.TestCase):
    """真的 web/ 裡的使用說明頁：有入口、目錄連得到、不載入任何程式或外部資源"""
    WEB = Path(__file__).resolve().parents[1] / "web"

    def test_help_page_is_linked_and_complete(self):
        import re
        index = (self.WEB / "index.html").read_text(encoding="utf-8")
        help_ = (self.WEB / "help.html").read_text(encoding="utf-8-sig")   # 開頭有 BOM 也算（離線程式也這樣認）
        self.assertIn('href="help.html"', index)
        self.assertTrue((self.WEB / "help.css").exists())
        self.assertIn('href="./"', help_)                                  # 回到首頁
        ids = set(re.findall(r'\bid="([^"]+)"', help_))
        for target in re.findall(r'href="#([^"]+)"', help_):            # 目錄和內部連結都找得到
            self.assertIn(target, ids)
        for sec in ("start", "place", "card", "lights", "reasons", "check", "map", "weather", "data", "home", "offline", "faq"):
            self.assertIn(sec, ids)
        self.assertNotIn("<script", help_)                                  # 說明頁不跑程式
        self.assertNotIn(" style=", help_)                                  # 連線限制不允許行內樣式
        self.assertIsNone(re.search(r'(?:src|href)="(?:https?:)?//(?!marcopolo992\.github\.io/tccfddrone/)', help_))
        self.assertIn("script-src 'none'", help_)
        self.assertIn('<link rel="stylesheet" href="help.css">', help_)        # 樣式表真的有載入
        toc = re.search(r'<nav aria-label="說明目錄">(.*?)</nav>', help_, re.S)   # 目錄要在，而且 12 段都連得到
        self.assertIsNotNone(toc)
        sections = re.findall(r'<section id="([^"]+)">(.*?)</section>', help_, re.S)
        self.assertEqual(len(sections), 12)
        for sid, body in sections:
            self.assertIn(f'href="#{sid}"', toc.group(1))
            self.assertIn("<svg", body, f"第 {sid} 段沒有示意圖")
        # 離線程式認說明頁的方式：開頭五行一字不差，版本標記整頁只有一個（版本號由 sw.test.mjs 對 sw.js）
        self.assertTrue(re.match(r'<!doctype html>\n<html lang="zh-Hant">\n<head>\n<meta charset="utf-8">\n<meta name="help-version" content="\d+">\n',
                                 help_.replace("\r\n", "\n")))
        self.assertEqual(help_.lower().count("help-version"), 1)


if __name__ == "__main__":
    unittest.main()
