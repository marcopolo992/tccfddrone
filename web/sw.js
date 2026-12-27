// 離線備援：平常一律抓最新的，連不上才用存起來的那份
// 名稱帶專案前綴：同一個 github.io 網域底下可能還有別的網站，只清自己的舊快取
const PREFIX = 'tccfddrone-preflight-', CACHE = PREFIX + '6';
const mine = k => k.startsWith(PREFIX) || /^preflight-\d+$/.test(k);   // preflight-N 是改名前的舊名稱
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'logic.js', 'icon.svg', 'icon-180.png', 'icon-512.png', 'parks.geojson', 'forts.json', 'manifest.webmanifest',
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css', 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js'];

self.addEventListener('install', e => e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(
  caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE && mine(k)).map(k => caches.delete(k)))).then(() => self.clients.claim())));

const WX_HOST = 'api.open-meteo.com';

// 圖資換版後，舊版的檔就不用再占手機空間
async function prune(cache, status) {
  const keep = new Set(Object.values(status?.sources ?? {}).flatMap(s => (s.versions ?? []).map(v => v.file)));
  for (const k of await cache.keys()) {
    const p = new URL(k.url).pathname;
    if (p.includes('/data/') && p.endsWith('.geojson') && !keep.has(decodeURIComponent(p.split('/').pop()))) await cache.delete(k);
  }
}

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  const lib = url.hostname === 'unpkg.com', wx = url.hostname === WX_HOST;
  // 地圖底圖、地名搜尋不存在裝置裡
  if (e.request.method !== 'GET' || (!lib && !wx && url.origin !== location.origin)) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    if (lib) return await cache.match(e.request.url) ?? fetch(e.request);
    try {
      const r = await fetch(e.request, { signal: AbortSignal.timeout(wx ? 12000 : 8000) });
      if (r.ok) {
        // 記下抓取時間，離線時拿出來，畫面才知道它多舊
        const body = await r.clone().blob(), h = new Headers(r.headers);
        h.delete('Content-Encoding'); h.delete('Content-Length'); h.set('X-Fetched', String(Date.now()));
        await cache.put(e.request, new Response(body, { status: 200, headers: h }));
        if (wx) {   // 看過的地點只留最近 20 個
          const old = (await cache.keys()).filter(k => new URL(k.url).hostname === WX_HOST);
          await Promise.all(old.slice(0, -20).map(k => cache.delete(k)));
        }
        if (url.pathname.endsWith('/data/status.json')) await prune(cache, JSON.parse(await body.text()));
      }
      return r;
    } catch (err) {
      const old = await cache.match(e.request);
      if (!old) throw err;
      const h = new Headers(old.headers); h.set('X-Offline', '1');
      return new Response(old.body, { status: 200, headers: h });
    }
  })());
});
