// 離線備援：平常一律抓最新的，連不上才用存起來的那份
// 名稱帶專案前綴：同一個 github.io 網域底下可能還有別的網站，只清自己的舊快取
const PREFIX = 'tccfddrone-preflight-', CACHE = PREFIX + '7';
const mine = k => k.startsWith(PREFIX);
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'logic.js', 'icon.svg', 'icon-180.png', 'icon-512.png', 'parks.geojson', 'forts.json', 'manifest.webmanifest',
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css', 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js'];

self.addEventListener('install', e => e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(
  caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE && mine(k)).map(k => caches.delete(k)))).then(() => self.clients.claim())));

const WX_HOST = 'api.open-meteo.com';

// 「上一次完整下載」的圖資清單：新版還沒下載完就斷網時，畫面改用這份
const COMPLETE = new URL('data/status.json?complete=1', self.registration.scope).href;
const listed = status => Object.values(status?.sources ?? {}).flatMap(s => (s.versions ?? []).map(v => v.file));

// 畫面確認新版圖資都下載完整後才清舊檔；清單上（新版、上一份完整版）用得到的都留著
async function prune(cache, complete) {
  const now = await cache.match(new URL('data/status.json', self.registration.scope).href).then(r => r?.json()).catch(() => null);
  const keep = new Set([...listed(complete), ...listed(now)]);
  for (const k of await cache.keys()) {
    const p = new URL(k.url).pathname;
    if (p.includes('/data/') && p.endsWith('.geojson') && !keep.has(decodeURIComponent(p.split('/').pop()))) await cache.delete(k);
  }
}

self.addEventListener('message', e => {
  if (e.data?.type !== 'complete' || !e.data.status) return;
  e.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.put(COMPLETE, new Response(JSON.stringify(e.data.status), { headers: { 'Content-Type': 'application/json', 'X-Fetched': String(Date.now()) } }));
    await prune(cache, e.data.status);
  })());
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  const lib = url.hostname === 'unpkg.com', wx = url.hostname === WX_HOST;
  // 地圖底圖、地名搜尋不存在裝置裡
  if (e.request.method !== 'GET' || (!lib && !wx && url.origin !== location.origin)) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    if (lib) return await cache.match(e.request.url) ?? fetch(e.request);
    if (e.request.url === COMPLETE) {
      const done = await cache.match(COMPLETE);
      if (done) return done;
      return new Response('{}', { status: 404 });
    }
    const fallback = async err => {
      const old = await cache.match(e.request);
      if (!old) throw err;
      const h = new Headers(old.headers); h.set('X-Offline', '1');
      return new Response(old.body, { status: 200, headers: h });
    };
    try {
      // 圖資檔有好幾 MB，網路慢的時候要多等一下；其他檔案 8 秒等不到就先用存起來的
      const r = await fetch(e.request, { signal: AbortSignal.timeout(wx ? 12000 : url.pathname.endsWith('.geojson') ? 120000 : 8000) });
      if (r.ok) {
        // 記下抓取時間，離線時拿出來，畫面才知道它多舊
        const body = await r.clone().blob(), h = new Headers(r.headers);
        h.delete('Content-Encoding'); h.delete('Content-Length'); h.set('X-Fetched', String(Date.now()));
        await cache.put(e.request, new Response(body, { status: 200, headers: h }));
        if (wx) {   // 看過的地點只留最近 20 個
          const old = (await cache.keys()).filter(k => new URL(k.url).hostname === WX_HOST);
          await Promise.all(old.slice(0, -20).map(k => cache.delete(k)));
        }
        return r;
      }
      // 網站暫時壞掉（404、500、503）也改用存起來的那份；沒存過才把錯誤交給畫面
      return await fallback(new Error(String(r.status))).catch(() => r);
    } catch (err) {
      return fallback(err);
    }
  })());
});
