"""地名搜尋：轉送給 OpenStreetMap 的 Nominatim（免費，規定一秒最多一次、要記住結果、註明出處）。"""
import json
import threading
import time
import urllib.parse
import urllib.request

import airspace_update  # noqa: F401  （順便套用它的「IPv4 優先」）

API = "https://nominatim.openstreetmap.org/search?"
MAX_KEEP = 500

_cache = {}
_lock = threading.Lock()
_last = 0.0


def download(text):
    url = API + urllib.parse.urlencode({"q": text, "format": "jsonv2", "limit": 6, "countrycodes": "tw", "accept-language": "zh-TW"})
    with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "preflight-check/1.0"}), timeout=6) as r:
        return json.loads(r.read(1_000_000))


def search(text, get=download):
    global _last
    text = " ".join(text.split())[:80]
    if not text:
        return []
    with _lock:   # 排隊問，不超過一秒一次
        if text in _cache:
            return _cache[text]
        time.sleep(max(0, _last + 1 - time.monotonic()))
        _last = time.monotonic()
        rows = get(text)
        out = [{"name": r.get("name") or r["display_name"].split(",")[0], "where": r["display_name"],
                "lat": float(r["lat"]), "lng": float(r["lon"])} for r in rows]
        _cache[text] = out
        while len(_cache) > MAX_KEEP:
            _cache.pop(next(iter(_cache)))
        return out
