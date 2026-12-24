// 離線備援：平常一律抓最新的，連不上才用存起來的那份
const CACHE = 'preflight-3';
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'logic.js', 'icon.svg', 'icon-180.png', 'icon-512.png', 'parks.geojson', 'forts.json', 'manifest.webmanifest',
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css', 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js'];

self.addEventListener('install', e => e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(
  caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())));

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (url.pathname.endsWith('/api/search')) return;   // 搜尋不存在裝置裡
  const lib = url.hostname === 'unpkg.com';
  if (e.request.method !== 'GET' || (!lib && url.origin !== location.origin)) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    if (lib) return await cache.match(e.request.url) ?? fetch(e.request);
    try {
      const r = await fetch(e.request, { signal: AbortSignal.timeout(8000) });
      if (r.ok) await cache.put(e.request, r.clone());
      if (r.ok && url.pathname.endsWith('/api/weather')) {   // 看過的地點只留最近 20 個
        const old = (await cache.keys()).filter(k => k.url.includes('/api/weather'));
        await Promise.all(old.slice(0, -20).map(k => cache.delete(k)));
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
