"""python -m unittest discover tests   （不連網）"""
import sys
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import places

ROW = {"name": "武嶺", "display_name": "武嶺, 仁愛鄉, 南投縣, 臺灣", "lat": "24.137", "lon": "121.276"}


class Places(unittest.TestCase):
    def setUp(self):
        places._cache.clear()
        places._last = 0.0

    def test_result_cache_and_pace(self):
        asked = []
        get = lambda t: asked.append((t, time.monotonic())) or [ROW]
        self.assertEqual(places.search("  武嶺 ", get)[0], {"name": "武嶺", "where": ROW["display_name"], "lat": 24.137, "lng": 121.276})
        places.search("武嶺", get)
        self.assertEqual(len(asked), 1)
        places.search("合歡山", get)
        self.assertGreaterEqual(asked[1][1] - asked[0][1], 0.98)   # 一秒最多問一次
        self.assertEqual(places.search("", get), [])

    def test_failure_is_not_remembered(self):
        def down(t):
            raise OSError("斷線")
        with self.assertRaises(OSError):
            places.search("武嶺", down)
        self.assertEqual(len(places.search("武嶺", lambda t: [ROW])), 1)


if __name__ == "__main__":
    unittest.main()
