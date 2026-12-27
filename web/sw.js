// 離線備援：平常一律抓最新的，連不上才用存起來的那份
// 名稱帶專案前綴：同一個 github.io 網域底下可能還有別的網站，只清自己的舊快取
// 程式（網頁本身）跟著版本換；圖資和氣象另外放，換程式版本時不會跟著被清掉
const V = '11';   // 程式版本：跟 index.html、app.js 的 import、下面的 SHELL 一致
const PREFIX = 'tccfddrone-preflight-', SHELL_CACHE = PREFIX + 'shell-11', DATA_CACHE = PREFIX + 'data';
const mine = k => k.startsWith(PREFIX);
// app.js、logic.js 帶版本號（跟 index.html、app.js 的 import 一致），換版時新舊程式不會混用
const SHELL = ['./', 'index.html', 'style.css', 'app.js?v=11', 'logic.js?v=11', 'icon.svg', 'icon-180.png', 'icon-512.png', 'parks.geojson', 'forts.json', 'manifest.webmanifest',
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css', 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js'];
const WX_HOST = 'api.open-meteo.com';
const isData = url => url.hostname === WX_HOST || (url.origin === location.origin && url.pathname.includes('/data/'));

// 網頁真的載入這一版程式：註解拿掉後，每個載入 app.js 的 <script src> 都要剛好是 app.js?v=這版
const pageIsThisVersion = html => {
  // 逐個屬性讀（引號裡的字不會被當成另一個屬性；沒加引號的值也認得）
  const srcOf = attrs => {
    for (const m of attrs.matchAll(/([^\s"'=<>\/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g))
      if (m[1].toLowerCase() === 'src') return m[2] ?? m[3] ?? m[4] ?? '';
    return null;
  };
  // 從頭一個個標籤讀：別的標籤屬性值裡寫的「<script」不算（整個標籤連引號一起吃掉），
  // 標籤名稱要剛好是 script（<script-example> 不算），<script>、<style> 裡面的文字是程式碼不是標籤，直接跳到結尾
  const text = String(html).replace(/<!--[\s\S]*?-->/g, ''), lower = text.toLowerCase(), srcs = [];
  const tag = /<([a-zA-Z][^\s\/>]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
  for (let m; (m = tag.exec(text));) {
    const name = m[1].toLowerCase();
    if (name === 'script') { const s = srcOf(m[2]); if (s != null) srcs.push(s.trim()); }   // 瀏覽器會去掉網址前後的空白
    if (name === 'script' || name === 'style') {
      const end = lower.indexOf(`</${name}`, tag.lastIndex);
      tag.lastIndex = end < 0 ? text.length : end;
    }
  }
  const apps = srcs.filter(s => /(^|\/)app\.js(\?|#|$)/.test(s));
  // 只認這兩種寫法（相對於網站所在的資料夾）；「/app.js」會跑到網域根目錄，不算
  return apps.length > 0 && apps.every(s => s === `app.js?v=${V}` || s === `./app.js?v=${V}`);
};
// 安裝時抓到的網頁要是這一版；部署中途拿到舊網頁就不裝，下次再試，舊版離線快取照常用
// 先裝進暫存的快取，確認無誤才搬進這一版的快取；這一版的快取已經在了就不動它（平常上網時會一份份更新）：
// 失敗時不會動到已經在用的離線程式，搬到一半失敗就把搬了一半的新快取刪掉
self.addEventListener('install', e => e.waitUntil((async () => {
  const tmp = SHELL_CACHE + '-installing', had = await caches.has(SHELL_CACHE);
  try {
    const c = await caches.open(tmp);
    await c.addAll(SHELL);
    for (const u of ['./', 'index.html']) {
      const page = await (await c.match(new URL(u, self.registration.scope).href))?.text();
      if (!page || !pageIsThisVersion(page)) throw new Error('網頁跟程式版本對不起來');
    }
    // 這一版的快取已經在：只補缺的（之前裝到一半留下的），已經有的不覆寫
    const shell = await caches.open(SHELL_CACHE);
    try {
      for (const req of await c.keys()) if (!had || !(await shell.match(req))) await shell.put(req, await c.match(req));
    } catch (err) { if (!had) await caches.delete(SHELL_CACHE); throw err; }
  } finally { await caches.delete(tmp); }
  await self.skipWaiting();
})()));
// 舊版程式的快取要清掉，但裡面的圖資和氣象先搬到圖資快取：換版當下剛好沒訊號，離線圖資也還在
self.addEventListener('activate', e => e.waitUntil((async () => {
  const data = await caches.open(DATA_CACHE);
  for (const k of (await caches.keys()).filter(k => mine(k) && k !== SHELL_CACHE && k !== DATA_CACHE)) {
    const old = await caches.open(k);
    for (const req of await old.keys()) {
      if (isData(new URL(req.url)) && !(await data.match(req))) await data.put(req, await old.match(req));
    }
    await caches.delete(k);
  }
  await self.clients.claim();
})()));

// 「上一次完整下載」的圖資清單：新版有哪一項還沒下載完就斷網時，那一項改用這份
const COMPLETE = new URL('data/status.json?complete=1', self.registration.scope).href;
const STATUS = new URL('data/status.json', self.registration.scope).href;
const fileURL = f => new URL('data/' + encodeURIComponent(f), self.registration.scope).href;
const listed = status => Object.values(status?.sources ?? {}).flatMap(s => (s.versions ?? []).map(v => v.file));
// 清單的新舊：看裡面最近一次檢查的時間（都是臺灣時間的 ISO 字串，直接比大小；沒有時間的算最舊）
const stamp = st => Object.values(st?.sources ?? {}).map(s => String(s?.last_try ?? '')).sort().at(-1) ?? '';
// 清單（status.json、完整版清單）的讀、比、寫一次只做一件，兩個同時進行的請求才不會互相蓋掉
let queue = Promise.resolve();
const inTurn = job => { const run = queue.then(job); queue = run.catch(() => {}); return run; };
// 只在比已存的新（或一樣新）時才存；回傳實際存著、比較新的那份（排隊版給一般請求用；已經在排隊中的工作直接呼叫 saveNewer）
async function saveNewer(cache, url, st) {
  const saved = await cache.match(url).then(r => r?.json()).catch(() => null);
  if (saved && stamp(saved) > stamp(st)) return saved;
  await cache.put(url, new Response(JSON.stringify(st), { headers: { 'Content-Type': 'application/json', 'X-Fetched': String(Date.now()) } }));
  return st;
}
const putNewer = (cache, url, st) => inTurn(() => saveNewer(cache, url, st));

// 圖資檔要像樣才存：規則跟 logic.js 的 goodFeature 一模一樣（tests/sw.test.mjs 會拿同一批例子對兩邊）
const KINDS = ['prohibited', 'restricted', 'danger', 'airport', 'airport200', 'heliport', 'park', 'county', 'port'];
const LOWER = /^(SFC|GND|FL ?\d+|\d+ ?FT( (AMSL|AGL))?)$/;
const ringOK = r => Array.isArray(r) && r.length >= 4 && r.every(c => Array.isArray(c) && c.length >= 2 && Number.isFinite(c[0]) && Number.isFinite(c[1]))
  && r[0][0] === r.at(-1)[0] && r[0][1] === r.at(-1)[1];
function okFeature(f, effective) {
  const g = f?.geometry, p = f?.properties;
  if (!p || !KINDS.includes(p.kind) || typeof p.id !== 'string' || !p.id.trim() || typeof p.lower !== 'string' || !LOWER.test(p.lower)
    || (effective !== undefined && p.effective !== effective)
    || !/^(Multi)?Polygon$/.test(g?.type) || !Array.isArray(g.coordinates)) return false;
  const polys = g.type === 'Polygon' ? [g.coordinates] : g.coordinates;
  return polys.length > 0 && polys.every(poly => Array.isArray(poly) && poly.length > 0 && poly.every(ringOK));
}
// entry：清單上這個檔的那一版（知道的話）：筆數要對、限航區每筆的生效日要對
const okGeo = (g, entry) => g?.type === 'FeatureCollection' && Array.isArray(g.features) && g.features.length > 0
  && (entry?.v.count == null || g.features.length === entry.v.count)
  && g.features.every(f => okFeature(f, entry?.key === 'restricted' ? entry.v.effective : undefined));
const sha256hex = async bytes => [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(x => x.toString(16).padStart(2, '0')).join('');
// 位元組摘要對不對（清單上沒寫、或這個環境算不了，就只看格式）
// 全零摘要：更新程式已經知道內容對不上，一律不收
const digestOK = async (bytes, v) => !/^0+$/.test(v?.file_sha ?? 'x') && (!v?.file_sha || !self.crypto?.subtle || await sha256hex(bytes) === v.file_sha);
const findIn = (st, name) => { for (const [key, s] of Object.entries(st?.sources ?? {})) { const v = (s?.versions ?? []).find(x => x.file === name); if (v) return { key, v }; } return null; };
// 清單上這個檔是哪一版：兩份清單（最新、完整版）都看，用比較新的那份；
// 位元組摘要只要任何一份有寫就要對（檔名帶內容碼，同一個檔名的內容本來就該一樣）
async function entryFor(cache, name) {
  const lists = (await Promise.all([STATUS, COMPLETE].map(u => cache.match(u).then(r => r?.json()).catch(() => null))))
    .filter(Boolean).sort((a, b) => (stamp(b) > stamp(a) ? 1 : -1));
  const found = lists.map(st => findIn(st, name)).filter(Boolean);
  if (!found.length) return null;
  const sha = found.find(e => e.v.file_sha)?.v.file_sha;
  return sha ? { ...found[0], v: { ...found[0].v, file_sha: sha } } : found[0];
}

// 畫面確認新版圖資都下載完整後才清舊檔；清單上（新版、上一份完整版）用得到的都留著
async function prune(cache, complete) {
  const now = await cache.match(STATUS).then(r => r?.json()).catch(() => null);
  const keep = new Set([...listed(complete), ...listed(now)]);
  for (const k of await cache.keys()) {
    const p = new URL(k.url).pathname;
    if (p.includes('/data/') && p.endsWith('.geojson') && !keep.has(decodeURIComponent(p.split('/').pop()))) await cache.delete(k);
  }
}

// 畫面說「這一版下載完整了」：先確認它說的每個檔真的都存在裝置裡，才記成完整版，並回覆畫面
self.addEventListener('message', e => {
  if (e.data?.type !== 'complete' || !e.data.status) return;
  const reply = ok => e.ports[0]?.postMessage({ ok });
  // 確認檔案、記成完整版、清舊檔整段排隊做：兩個分頁同時送來時，舊的那次清檔不會刪掉新完整版的檔
  e.waitUntil(inTurn(async () => {
    const cache = await caches.open(DATA_CACHE), files = Array.isArray(e.data.files) ? e.data.files : [];
    if (!files.length) return false;
    // 每個檔都要在、而且內容就是清單上那份（位元組摘要對得上）
    for (const f of files) {
      const got = await cache.match(fileURL(f));
      if (!got || !(await digestOK(await got.arrayBuffer(), findIn(e.data.status, f)?.v))) return false;
    }
    // 比較晚送到的舊訊息不能蓋掉比較新的完整版清單
    if (await saveNewer(cache, COMPLETE, e.data.status) !== e.data.status) return false;
    await prune(cache, e.data.status);
    return true;
  }).then(reply, () => reply(false)));
});

// 把網路上拿到的存起來，回傳要交給畫面的回應
async function keep(cache, req, r, url, wx) {
  // 記下抓取時間，離線時拿出來，畫面才知道它多舊
  const body = await r.clone().blob(), h = new Headers(r.headers);
  h.delete('Content-Encoding'); h.delete('Content-Length'); h.set('X-Fetched', String(Date.now()));
  if (req.url === STATUS) {
    // 兩次重讀同時進行、舊的那次比較晚回來：不能用舊清單蓋掉已經存好的新清單，也交給畫面比較新的那份
    const st = await body.text().then(JSON.parse).catch(() => null);
    if (!st?.sources) return r;
    const got = await putNewer(cache, STATUS, st);
    return got === st ? r : new Response(JSON.stringify(got), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  // 圖資檔看起來壞掉（不是 JSON、沒有範圍）就不存，免得蓋掉裝置裡原本完好的那份；裝置裡有完好的就交那份
  if (url.pathname.endsWith('.geojson')) {
    const name = decodeURIComponent(url.pathname.split('/').pop()), entry = await entryFor(cache, name);
    const bytes = await body.arrayBuffer();
    const ok = await (async () => okGeo(JSON.parse(new TextDecoder().decode(bytes)), entry) && await digestOK(bytes, entry?.v))().catch(() => false);
    if (!ok) {
      const old = await cache.match(req);
      if (!old) return r;
      const oh = new Headers(old.headers); oh.set('X-Offline', '1');
      return new Response(old.body, { status: 200, headers: oh });
    }
  }
  // 網頁本身：引用的程式版本跟這一版離線快取不一樣（部署中途拿到舊網頁），就不存，離線時才不會拿舊網頁配新程式
  if (url.origin === location.origin && (url.pathname.endsWith('/') || url.pathname.endsWith('.html'))
      && !pageIsThisVersion(await body.text())) return r;
  await cache.put(req, new Response(body, { status: 200, headers: h }));
  if (wx) {   // 看過的地點只留最近 20 個
    const old = (await cache.keys()).filter(k => new URL(k.url).hostname === WX_HOST);
    await Promise.all(old.slice(0, -20).map(k => cache.delete(k)));
  }
  return r;
}

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  const lib = url.hostname === 'unpkg.com', wx = url.hostname === WX_HOST;
  // 地圖底圖、地名搜尋不存在裝置裡
  if (e.request.method !== 'GET' || (!lib && !wx && url.origin !== location.origin)) return;
  e.respondWith((async () => {
    const cache = await caches.open(isData(url) ? DATA_CACHE : SHELL_CACHE);
    if (lib) return await cache.match(e.request.url) ?? fetch(e.request);
    if (e.request.url === COMPLETE) return await cache.match(COMPLETE) ?? new Response('{}', { status: 404 });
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
        // 存進裝置失敗（例如手機空間不夠）也照樣把剛下載的交給畫面；存不存得進去，畫面會由「完整版」確認知道
        try { return await keep(cache, e.request, r, url, wx); }
        catch { return r; }
      }
      // 網站暫時壞掉（404、500、503）也改用存起來的那份；沒存過才把錯誤交給畫面
      return await fallback(new Error(String(r.status))).catch(() => r);
    } catch (err) {
      return fallback(err);
    }
  })());
});
