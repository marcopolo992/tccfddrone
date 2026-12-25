"""小伺服器：提供網頁、轉送氣象預報和地名搜尋，並且每天自動檢查一次空域圖資。

用法：python server.py [--port 8793] [--host 127.0.0.1]
"""
import argparse
import datetime as dt
import gzip
import json
import sys
import threading
import time
import urllib.parse
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import airspace_update as air
import places
import weather

WEB = Path(__file__).resolve().parent / "web"
EVERY = dt.timedelta(hours=24)      # 成功後隔多久再檢查
RETRY = dt.timedelta(hours=1)       # 失敗後隔多久重試
BUTTON_GAP = dt.timedelta(minutes=1)  # 「立即檢查」最短間隔，避免一直打擾民航局網站

_packed = {}   # 壓縮好的空域檔，檔案一改就重壓


def due(status, now):
    """任何一個來源該檢查了就回傳 True。"""
    for key in air.JOBS:
        s = status["sources"].get(key, {})
        if not s.get("last_try"):
            return True
        wait = RETRY if s.get("error") else EVERY
        if now - dt.datetime.fromisoformat(s["last_try"]) >= wait:
            return True
    return False


def keep_updating():
    while True:
        try:
            if due(air.load_status(), dt.datetime.now(air.TW)):
                s = air.update()["sources"]
                print("圖資檢查：" + "；".join(f"{k} {v['error'] or 'OK'}" for k, v in s.items()), flush=True)
        except Exception as e:  # 背景執行緒不能死，下次再試
            print("圖資檢查出錯：", repr(e), flush=True)
        time.sleep(600)


class Handler(SimpleHTTPRequestHandler):
    extensions_map = {**SimpleHTTPRequestHandler.extensions_map,
                      ".js": "text/javascript", ".geojson": "application/geo+json",
                      ".webmanifest": "application/manifest+json"}

    def __init__(self, *a, **k):
        super().__init__(*a, directory=str(WEB), **k)

    def translate_path(self, path):
        clean = urllib.parse.unquote(urllib.parse.urlsplit(path).path)
        if clean.startswith("/data/"):
            name = clean[6:]
            ok = name == "status.json" or (name.endswith(".geojson") and not set(name) & set('/\\:'))
            return str(air.DATA / name) if ok else str(WEB / "_not_found_")
        return super().translate_path(path)

    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")
        self.send_header("X-Content-Type-Options", "nosniff")
        super().end_headers()

    def reply(self, data, code=200):
        body = json.dumps(data, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def send_gzip(self):
        """空域檔有好幾 MB，壓縮後約五分之一，手機用行動網路才不會等太久。"""
        path = Path(self.translate_path(self.path))
        if not path.is_file():
            return False
        key = (str(path), path.stat().st_mtime_ns)
        body = _packed.get(key)
        if body is None:
            body = gzip.compress(path.read_bytes(), 6)
            if len(_packed) > 8:
                _packed.clear()
            _packed[key] = body
        self.send_response(200)
        self.send_header("Content-Type", "application/geo+json")
        self.send_header("Content-Encoding", "gzip")
        self.send_header("Vary", "Accept-Encoding")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
        return True

    def do_GET(self):
        url = urllib.parse.urlsplit(self.path)
        if url.path.endswith(".geojson") and "gzip" in self.headers.get("Accept-Encoding", "") and self.send_gzip():
            return
        q = dict(urllib.parse.parse_qsl(url.query))
        if url.path == "/api/search":
            try:
                return self.reply(places.search(q.get("q", "")))
            except Exception as e:
                print("地名搜尋失敗：", repr(e), flush=True)
                return self.reply({"error": "地名搜尋服務連不上，可以改貼座標或直接點地圖"}, 502)
        if url.path != "/api/weather":
            return super().do_GET()
        try:
            self.reply(weather.forecast(q.get("lat", ""), q.get("lng", "")))
        except weather.BadPlace as e:
            self.reply({"error": str(e)}, 400)
        except ValueError as e:
            self.reply({"error": f"氣象資料看不懂（{e}）"}, 502)
        except Exception as e:
            print("氣象抓取失敗：", repr(e), flush=True)
            self.reply({"error": "連不上氣象服務"}, 502)

    def do_POST(self):
        if self.path != "/api/update" or self.headers.get("X-Requested-With") != "app":
            return self.send_error(404)
        now, status = dt.datetime.now(air.TW), air.load_status()
        tries = [s["last_try"] for s in status["sources"].values() if s.get("last_try")]
        if not tries or now - dt.datetime.fromisoformat(max(tries)) >= BUTTON_GAP:
            status = air.update()
        self.reply(status)

    def log_message(self, *a):
        pass


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8793)
    ap.add_argument("--host", default="127.0.0.1")
    a = ap.parse_args()
    ThreadingHTTPServer.allow_reuse_address = False  # 不然 Windows 會讓兩個程式搶同一個埠
    try:
        server = ThreadingHTTPServer((a.host, a.port), Handler)
    except OSError:
        sys.exit(f"{a.port} 這個埠有別的程式在用，請改用：python server.py --port 其他數字")
    threading.Thread(target=keep_updating, daemon=True).start()
    print(f"開啟 http://localhost:{a.port}", flush=True)
    server.serve_forever()
