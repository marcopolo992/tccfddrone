"""python -m unittest discover tests   （不連網）"""
import datetime as dt
import json
import sys
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import server
import weather as w

NOW = dt.datetime.fromisoformat("2026-12-25T09:30:00+08:00")


def raw(unit="m/s", n=72, gust=5.0):
    start = int(dt.datetime.fromisoformat("2026-12-25T00:00:00+08:00").timestamp())
    names = list(w.HOURS.values())
    units = {k: unit if "wind_speed" in k or "gust" in k else "x" for k in names}
    return {"current_units": units, "hourly_units": units,
            "current": {"time": int(NOW.timestamp()), **{k: 1.0 for k in names}, "wind_gusts_10m": gust},
            "hourly": {"time": [start + i * 3600 for i in range(n)], **{k: [1.0] * n for k in names}, "wind_gusts_10m": [gust] * n}}


class Weather(unittest.TestCase):
    def setUp(self):
        w._cache.clear()

    def test_tidy(self):
        r = w.tidy(raw(), NOW)
        self.assertEqual(r["hours"][0]["t"], int(NOW.timestamp()) - 1800)  # 09:00 那格
        self.assertEqual((len(r["hours"]), r["now"]["gust"]), (26, 5.0))

    def test_reject_bad(self):
        for bad in (raw(unit="km/h"), raw(n=12), raw(gust=None)):
            with self.assertRaises(ValueError):
                w.tidy(bad, NOW)

    def test_missing_cell_stays_null(self):
        d = raw()
        d["hourly"]["wind_gusts_10m"][10] = None
        self.assertIsNone(w.tidy(d, NOW)["hours"][1]["gust"])

    def test_place(self):
        self.assertEqual(w.place("25.03391", "121.56449"), (25.03, 121.56))
        for bad in (("", ""), ("nan", "121"), ("51", "0"), ("25", "inf")):
            with self.assertRaises(w.BadPlace):
                w.place(*bad)

    def test_cache_and_fallback(self):
        calls = []
        def get(*k):
            calls.append(k)
            if len(calls) > 1:
                raise OSError("斷線")
            return raw()
        a = w.forecast(25.031, 121.561, get, NOW)
        self.assertIs(w.forecast(25.029, 121.559, get, NOW), a)       # 同一格不重抓
        self.assertEqual(calls, [(25.03, 121.56)])                    # 外面只看得到約略位置
        key = next(iter(w._cache))
        w._cache[key] = (w._cache[key][0] - w.KEEP - 1, a)
        self.assertIs(w.forecast(25.03, 121.56, get, NOW), a)         # 斷線給舊的
        with self.assertRaises(OSError):
            w.forecast(24, 121, get, NOW)                             # 沒有舊的就老實說失敗

    def test_http(self):
        s = ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        threading.Thread(target=s.serve_forever, daemon=True).start()
        self.addCleanup(s.server_close)
        self.addCleanup(s.shutdown)
        base = f"http://127.0.0.1:{s.server_port}/api/weather?"
        def code(q):
            try:
                with urllib.request.urlopen(base + q) as r:
                    return r.status, json.load(r)
            except urllib.error.HTTPError as e:
                with e:
                    return e.code, json.load(e)
        real = w.forecast
        with mock.patch.object(w, "forecast", lambda a, b: real(a, b, lambda *k: raw(), NOW)):
            self.assertEqual(code("lat=25.03&lng=121.56")[1]["now"]["gust"], 5.0)
            self.assertEqual(code("lat=x&lng=121")[0], 400)
            self.assertEqual(code("")[0], 400)
        with mock.patch.object(w, "forecast", side_effect=OSError("x")):
            self.assertEqual(code("lat=25&lng=121"), (502, {"error": "連不上氣象服務"}))


if __name__ == "__main__":
    unittest.main()
