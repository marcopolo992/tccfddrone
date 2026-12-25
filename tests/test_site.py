"""python -m unittest discover tests   （不連網）"""
import json
import sys
import tempfile
import unittest
import urllib.error
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
import build_site as b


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
        self.status = {"sources": {"zones": {"versions": [{"file": "空拍機紅黃區_ab.geojson"}]},
                                   "restricted": {"versions": [{"file": "限航區_1.geojson"}, {"file": "限航區_2.geojson"}]}},
                       "manual": False, "schedule": "x"}

    def site(self, files):
        def get(url, limit):
            name = url.split("/data/")[-1]
            if name not in files:
                raise urllib.error.HTTPError(url, 404, "not found", {}, None)
            return files[name]
        return get

    def test_first_run_starts_fresh(self):
        b.restore("https://x.github.io/r", self.site({}))
        self.assertFalse(b.DATA.exists())

    def test_restore_then_build(self):
        files = {"status.json": json.dumps(self.status).encode(), "%E7%A9%BA%E6%8B%8D%E6%A9%9F%E7%B4%85%E9%BB%83%E5%8D%80_ab.geojson": b"{}",
                 "%E9%99%90%E8%88%AA%E5%8D%80_1.geojson": b"1", "%E9%99%90%E8%88%AA%E5%8D%80_2.geojson": b"2"}
        b.restore("https://x.github.io/r/", self.site(files))
        saved = json.loads((b.DATA / "status.json").read_text(encoding="utf-8"))
        self.assertNotIn("manual", saved)                       # 線上版的標記不帶回去
        self.assertEqual((b.DATA / "限航區_2.geojson").read_bytes(), b"2")
        (b.DATA / "舊的_x.geojson").write_text("{}")             # 不在清單上的不發布
        b.build()
        out = json.loads((b.OUT / "data" / "status.json").read_text(encoding="utf-8"))
        self.assertEqual((out["manual"], out["schedule"]), (False, b.SCHEDULE))
        self.assertEqual(sorted(p.name for p in (b.OUT / "data").iterdir()),
                         sorted(["status.json", "空拍機紅黃區_ab.geojson", "限航區_1.geojson", "限航區_2.geojson"]))
        self.assertTrue((b.OUT / "index.html").exists())

    def test_strange_names_and_broken_site_fail(self):
        self.status["sources"]["zones"]["versions"][0]["file"] = "../../evil.geojson"
        with self.assertRaises(ValueError):
            b.restore("https://x.github.io/r/", self.site({"status.json": json.dumps(self.status).encode()}))

        def down(url, limit):
            raise urllib.error.HTTPError(url, 503, "busy", {}, None)
        with self.assertRaises(urllib.error.HTTPError):
            b.restore("https://x.github.io/r/", down)


if __name__ == "__main__":
    unittest.main()
