"""氣象預報：向 Open-Meteo 拿某個位置接下來的風、雨、能見度，整理成網頁要用的樣子。

數字是電腦模型算的，不是現場量的。免費版限非商業用途，資料授權 CC BY 4.0，畫面上要註明出處。
"""
import datetime as dt
import json
import math
import threading
import time
import urllib.request

import airspace_update  # noqa: F401  （順便套用它的「IPv4 優先」）

TW = airspace_update.TW
API = "https://api.open-meteo.com/v1/forecast"
KEEP = 600          # 同一個位置 10 分鐘內不重抓
MAX_PLACES = 200
HOURS = {"gust": "wind_gusts_10m", "wind10": "wind_speed_10m", "wind80": "wind_speed_80m",
         "wind120": "wind_speed_120m", "dir": "wind_direction_10m", "rain": "precipitation",
         "pop": "precipitation_probability", "code": "weather_code", "vis": "visibility",
         "temp": "temperature_2m"}
NOW = ("gust", "wind10", "dir", "rain", "code", "temp")

_cache = {}
_lock = threading.Lock()


class BadPlace(ValueError):
    pass


def place(lat, lng):
    """座標只留到小數兩位（約 1 公里）：預報本來就沒那麼細，也不必把確切起飛點交給外面。"""
    try:
        lat, lng = float(lat), float(lng)
    except ValueError:
        raise BadPlace("座標看不懂") from None
    if not (math.isfinite(lat) and math.isfinite(lng) and 10 <= lat <= 27 and 114 <= lng <= 123):
        raise BadPlace("這個位置不在臺灣附近")
    return round(lat, 2), round(lng, 2)


def _num(v):
    return v if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) else None


def tidy(raw, now):
    """整理格式；單位不對或整份缺風的資料寧可不要。單一格沒有數字就留 null，由畫面說「沒有資料」。"""
    units, h = raw["hourly_units"], raw["hourly"]
    for k in ("gust", "wind10", "wind80", "wind120"):
        if units[HOURS[k]] != "m/s":
            raise ValueError("風速單位不對")
    if raw["current_units"][HOURS["gust"]] != "m/s":
        raise ValueError("風速單位不對")
    rows = [{"t": t, **{k: _num(h[v][i]) for k, v in HOURS.items()}} for i, t in enumerate(h["time"])]
    rows = [r for r in rows if r["t"] > now.timestamp() - 3600][:26]
    if len(rows) < 12 or all(r["gust"] is None for r in rows):
        raise ValueError("預報不完整")
    cur = raw["current"]
    return {"fetched": now.isoformat(timespec="seconds"),
            "now": {"t": cur["time"], **{k: _num(cur.get(HOURS[k])) for k in NOW}}, "hours": rows}


def download(lat, lng):
    url = (f"{API}?latitude={lat}&longitude={lng}&timezone=Asia%2FTaipei&timeformat=unixtime&wind_speed_unit=ms"
           f"&forecast_days=3&current={','.join(HOURS[k] for k in NOW)}&hourly={','.join(HOURS.values())}")
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=6) as r:
        return json.loads(r.read(2_000_000))


def forecast(lat, lng, get=download, now=None):
    """抓不到時，手上有舊的就給舊的（裡面有抓取時間，畫面會說它舊了）；完全沒有才丟例外。"""
    key, now = place(lat, lng), now or dt.datetime.now(TW)
    with _lock:
        old = _cache.get(key)
    if old and time.monotonic() - old[0] < KEEP:
        return old[1]
    try:
        fresh = tidy(get(*key), now)
    except Exception:
        if old:
            return old[1]
        raise
    with _lock:
        _cache.pop(key, None)
        _cache[key] = (time.monotonic(), fresh)
        while len(_cache) > MAX_PLACES:
            _cache.pop(next(iter(_cache)))
    return fresh
