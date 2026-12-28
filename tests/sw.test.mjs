// node --test tests/sw.test.mjs   （模擬瀏覽器的離線快取，不連網）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { goodFeature, sha256hex } from '../web/logic.js';

const SCOPE = 'https://x.github.io/r/';
const CODE = readFileSync(new URL('../web/sw.js', import.meta.url), 'utf8');
const keyOf = r => typeof r === 'string' ? r : r.url;
const HELP_HEAD = v => `<!doctype html>\n<html lang="zh-Hant">\n<head>\n<meta charset="utf-8">\n<meta name="help-version" content="${v}">\n`;
const HELP_OK = HELP_HEAD(13) + '</head><svg></svg>說明';

// 每個測試一套乾淨的環境：快取、網路、事件
function world() {
  const stores = new Map(), handlers = {};
  class Store {
    constructor() { this.m = new Map(); this.fail = false; this.gate = null; }
    async match(r) { const v = this.m.get(keyOf(r)); return v ? v.clone() : undefined; }
    async put(r, res) { if (this.fail) throw new Error('QuotaExceededError'); this.m.set(keyOf(r), res.clone()); }
    async delete(r) { return this.m.delete(keyOf(r)); }
    async keys() { if (this.gate) { const g = this.gate; this.gate = null; await g; } return [...this.m.keys()].map(url => ({ url })); }
    // 說明頁另外給（w.help），其他網址都給 w.page
    async addAll(list) { for (const u of list) { const href = new URL(u, SCOPE).href;
      this.m.set(href, new Response(href === SCOPE + 'help.html' ? w.help ?? HELP_OK : href === SCOPE + 'help.css' ? 'body{}' : w.page ?? '<script src="app.js?v=13">')); } }
  }
  const caches = {
    async open(k) { if (!stores.has(k)) stores.set(k, new Store()); return stores.get(k); },
    async keys() { return [...stores.keys()]; },
    async delete(k) { return stores.delete(k); },
    async has(k) { return stores.has(k); },
  };
  const w = { stores, caches, net: async () => { throw new TypeError('offline'); } };
  const self = { registration: { scope: SCOPE }, addEventListener: (t, f) => { handlers[t] = f; }, skipWaiting() {}, clients: { claim: async () => {} } };
  self.crypto = globalThis.crypto;
  w.ctx = { self, caches, location: new URL(SCOPE), fetch: (...a) => w.net(...a), Response, Headers, URL, AbortSignal, Promise, JSON, String, Date, Set, Array, Number, Object, TextDecoder, Uint8Array, crypto: globalThis.crypto };
  vm.runInNewContext(CODE, w.ctx);
  w.run = async (type, e = {}) => { let p; handlers[type]({ ...e, waitUntil: x => { p = x; }, respondWith: x => { p = x; } }); return p; };
  w.get = url => w.run('fetch', { request: { url, method: 'GET' } });
  w.data = () => caches.open('tccfddrone-preflight-data');
  w.done = async (status, files) => { const got = []; await w.run('message', { data: { type: 'complete', status, files }, ports: [{ postMessage: m => got.push(m) }] }); return got[0]; };
  return w;
}
const st = (t, file) => ({ sources: { zones: { last_try: `2026-12-27T${t}:00+08:00`, versions: [{ file }] } } });
const json = o => new Response(JSON.stringify(o), { status: 200 });
// 像樣的圖資檔（n 筆）
const GEO = n => JSON.stringify({ type: 'FeatureCollection', features: Array.from({ length: n }, (_, i) => ({ type: 'Feature',
  properties: { id: 'Z' + i, kind: 'county', lower: 'SFC' }, geometry: { type: 'Polygon', coordinates: [[[121, 24], [121.1, 24], [121.1, 24.1], [121, 24]]] } })) });
const G1 = GEO(1), G2 = GEO(2);
const tick = () => new Promise(r => setTimeout(r, 5));

test('換程式版本：圖資和完整清單搬過來，舊程式清掉，別人的快取不動', async () => {
  const w = world();
  const old = await w.caches.open('tccfddrone-preflight-7');
  await old.put(SCOPE + 'data/a.geojson', new Response('{"features":[1]}'));
  await old.put(SCOPE + 'data/status.json?complete=1', json(st('04:00', 'a.geojson')));
  await old.put(SCOPE + 'app.js', new Response('old app'));
  await (await w.caches.open('someone-else')).put('k', new Response('keep'));
  await w.run('install'); await w.run('activate');
  assert.deepEqual((await w.caches.keys()).sort(), ['someone-else', 'tccfddrone-preflight-data', 'tccfddrone-preflight-shell-13']);
  const data = await w.data();
  assert.ok(await data.match(SCOPE + 'data/a.geojson'));
  assert.ok(await data.match(SCOPE + 'data/status.json?complete=1'));
  assert.ok(!(await data.match(SCOPE + 'app.js')));
  assert.equal((await w.get(SCOPE + 'data/a.geojson')).headers.get('X-Offline'), '1');   // 沒網路時從裝置拿
});

test('清單：晚回來的舊清單不蓋掉新的，畫面拿到的也是新的；同時兩個請求也一樣', async () => {
  const w = world();
  w.net = async () => json(st('12:00', 'b.geojson'));
  await w.get(SCOPE + 'data/status.json');
  w.net = async () => json(st('04:00', 'a.geojson'));
  const r = await w.get(SCOPE + 'data/status.json');
  assert.equal((await r.json()).sources.zones.versions[0].file, 'b.geojson');
  const data = await w.data();
  assert.equal((await (await data.match(SCOPE + 'data/status.json')).json()).sources.zones.versions[0].file, 'b.geojson');
  // 同時兩個：舊的那個比較慢
  const w2 = world();
  let n = 0;
  w2.net = async () => (n++ === 0 ? new Promise(res => setTimeout(() => res(json(st('04:00', 'a.geojson'))), 30)) : json(st('12:00', 'b.geojson')));
  await Promise.all([w2.get(SCOPE + 'data/status.json'), w2.get(SCOPE + 'data/status.json')]);
  assert.equal((await (await (await w2.data()).match(SCOPE + 'data/status.json')).json()).sources.zones.last_try, '2026-12-27T12:00:00+08:00');
});

test('完整版：檔案真的存到才算；比較晚送到的舊訊息不能蓋掉比較新的完整版', async () => {
  const w = world();
  assert.equal((await w.done(st('12:00', 'b.geojson'), ['b.geojson'])).ok, false);   // b 還沒存到
  w.net = async () => new Response(G1, { status: 200 });
  await w.get(SCOPE + 'data/b.geojson'); await w.get(SCOPE + 'data/a.geojson');
  assert.equal((await w.done(st('12:00', 'b.geojson'), ['b.geojson'])).ok, true);
  await w.get(SCOPE + 'data/a.geojson');                                                     // a 也在裝置裡
  assert.equal((await w.done(st('04:00', 'a.geojson'), ['a.geojson'])).ok, false);
  const data = await w.data();
  assert.equal((await (await data.match(SCOPE + 'data/status.json?complete=1')).json()).sources.zones.versions[0].file, 'b.geojson');
  assert.equal((await w.done(st('12:00', 'b.geojson'), [])).ok, false);             // 沒說哪些檔：不算
});

test('存不進裝置（空間不夠）：剛下載的新資料照樣交給畫面', async () => {
  const w = world();
  (await w.data()).fail = true;
  w.net = async () => new Response(G1, { status: 200 });
  const r = await w.get(SCOPE + 'data/new.geojson');
  assert.equal(r.status, 200);
  assert.equal(await r.text(), G1);
  w.net = async () => json(st('12:00', 'b.geojson'));
  assert.equal((await (await w.get(SCOPE + 'data/status.json')).json()).sources.zones.versions[0].file, 'b.geojson');
});

test('下載到壞掉的圖資檔：不蓋掉裝置裡完好的那份，交完好的給畫面', async () => {
  const w = world();
  w.net = async () => new Response(G2, { status: 200 });
  await w.get(SCOPE + 'data/a.geojson');
  for (const bad of ['{"features":[]}', '{"type":"FeatureCollection","features":[null]}', GEO(1).replace('"id":"Z0"', '"id":" "')]) {
    w.net = async () => new Response(bad, { status: 200 });
    const r = await w.get(SCOPE + 'data/a.geojson');
    assert.equal(await r.text(), G2, bad);
    assert.equal(r.headers.get('X-Offline'), '1');
  }
  w.net = async () => new Response('nope', { status: 404 });                               // 網站暫時 404 也用存著的
  assert.equal(await (await w.get(SCOPE + 'data/a.geojson')).text(), G2);
});

test('兩個分頁同時確認完整版：舊的那次清檔，不會刪掉新完整版的檔', async () => {
  const w = world();
  w.net = async () => new Response(G1, { status: 200 });
  await w.get(SCOPE + 'data/a.geojson');
  const data = await w.data();
  let open; data.gate = new Promise(r => { open = r; });
  const A = w.done(st('04:00', 'a.geojson'), ['a.geojson']);          // 舊分頁：停在清檔前
  await tick();
  const B = (async () => {                                               // 新分頁：拿到新清單、下載新檔、確認完整
    w.net = async () => json(st('12:00', 'b.geojson'));
    await w.get(SCOPE + 'data/status.json');
    w.net = async () => new Response(G1, { status: 200 });
    await w.get(SCOPE + 'data/b.geojson');
    return w.done(st('12:00', 'b.geojson'), ['b.geojson']);
  })();
  await tick(); open();
  await A;
  assert.equal((await B).ok, true);
  assert.ok(await data.match(SCOPE + 'data/b.geojson'));
  assert.equal((await (await data.match(SCOPE + 'data/status.json?complete=1')).json()).sources.zones.versions[0].file, 'b.geojson');
});

// 清單上寫著這個檔（含筆數、位元組摘要）
const listing = async (file, body, key = 'zones', more = {}) => ({ sources: { [key]: { last_try: '2026-12-27T12:00:00+08:00',
  versions: [{ file, count: JSON.parse(body).features.length, file_sha: await sha256hex(new TextEncoder().encode(body)), ...more }] } } });

test('網址對、內容卻是別份（筆數、格式都對）：不蓋掉裝置裡的，確認完整版也不算', async () => {
  const w = world();
  const A = GEO(2), B = GEO(2).replace('"Z1"', '"Z9"');
  w.net = async () => json(await listing('a.geojson', A));
  await w.get(SCOPE + 'data/status.json');
  w.net = async () => new Response(A, { status: 200 });
  await w.get(SCOPE + 'data/a.geojson');
  w.net = async () => new Response(B, { status: 200 });                   // 錯配：拿到別份
  const r = await w.get(SCOPE + 'data/a.geojson');
  assert.equal(await r.text(), A);
  assert.equal(r.headers.get('X-Offline'), '1');
  // 裝置裡的檔跟要確認的清單摘要對不起來：不算完整
  assert.equal((await w.done(await listing('a.geojson', B), ['a.geojson'])).ok, false);
  assert.equal((await w.done(await listing('a.geojson', A), ['a.geojson'])).ok, true);
});

test('各種壞檔都不蓋掉裝置裡完好的那份（跟畫面同一套規則）', async () => {
  const good = GEO(2), bads = [
    good.replace('[121,24]]]', '[121.2,24]]]'),                 // 頭尾沒接起來
    good.replace('"kind":"county",', ''),                         // 沒有種類
    good.replace('"lower":"SFC"', '"lower":"SFC "'),              // 高度下限多一個空白
    GEO(3),                                                       // 筆數跟清單不一樣
  ];
  for (const bad of bads) {
    const w = world();
    w.net = async () => json({ sources: { zones: { last_try: '2026-12-27T12:00:00+08:00', versions: [{ file: 'a.geojson', count: 2 }] } } });
    await w.get(SCOPE + 'data/status.json');
    w.net = async () => new Response(good, { status: 200 });
    await w.get(SCOPE + 'data/a.geojson');
    w.net = async () => new Response(bad, { status: 200 });
    assert.equal(await (await w.get(SCOPE + 'data/a.geojson')).text(), good, bad.slice(0, 80));
  }
  // 限航區：每筆的生效日要跟清單上這版一樣
  const w = world();
  const eff = d => GEO(1).replace('"lower":"SFC"', `"lower":"SFC","effective":"${d}"`).replace('"kind":"county"', '"kind":"restricted"');
  w.net = async () => json({ sources: { restricted: { last_try: '2026-12-27T12:00:00+08:00', versions: [{ file: 'r.geojson', effective: '2027-01-21', count: 1 }] } } });
  await w.get(SCOPE + 'data/status.json');
  w.net = async () => new Response(eff('2027-01-21'), { status: 200 });
  await w.get(SCOPE + 'data/r.geojson');
  w.net = async () => new Response(eff('2026-12-24'), { status: 200 });
  assert.equal(await (await w.get(SCOPE + 'data/r.geojson')).text(), eff('2027-01-21'));
});

test('離線快取的範圍檢查跟畫面的 goodFeature 判斷一致', () => {
  const { okFeature } = world().ctx;
  const sq = [[121, 24], [121.1, 24], [121.1, 24.1], [121, 24]];
  const f = (p = {}, g = { type: 'Polygon', coordinates: [sq] }) => ({ type: 'Feature', geometry: g, properties: { id: 'A', kind: 'county', lower: 'SFC', ...p } });
  const cases = [f(), f({ lower: '0 FT AGL' }), f({ lower: 'SFC ' }), f({ kind: 'x' }), f({ id: ' ' }), f({ id: 3 }), f({ lower: 'FL 50' }),
    f({}, { type: 'MultiPolygon', coordinates: [[sq]] }), f({}, { type: 'Polygon', coordinates: [sq.slice(0, 3)] }), f({}, { type: 'Point', coordinates: [121, 24] }),
    f({}, { type: 'Polygon', coordinates: [[...sq.slice(0, 3), [121.2, 24]]] }), null, {}];
  for (const c of cases) assert.equal(!!okFeature(c), goodFeature(c), JSON.stringify(c));
  for (const [c, eff] of [[f({ effective: '2027-01-21' }), '2027-01-21'], [f({ effective: '2026-12-24' }), '2027-01-21'], [f(), '2027-01-21']])
    assert.equal(!!okFeature(c, eff), goodFeature(c, eff));
});

test('程式的版本號：index.html、app.js 的 import、sw.js 的快取清單都一樣', () => {
  const read = f => readFileSync(new URL('../web/' + f, import.meta.url), 'utf8');
  const v = read('index.html').match(/app\.js\?v=(\d+)/)[1];
  assert.match(read('app.js'), new RegExp(`from './logic\\.js\\?v=${v}'`));
  assert.ok(CODE.includes(`'app.js?v=${v}'`) && CODE.includes(`'logic.js?v=${v}'`) && CODE.includes(`'shell-${v}'`));
  assert.ok(CODE.includes(`const V = '${v}'`) && CODE.includes(`'help.html', 'help.css'`));
  assert.match(read('help.html'), new RegExp(`<meta name="help-version" content="${v}">`));
});

test('兩份清單都看：一般清單舊、沒寫摘要，完整版清單新、有摘要，錯配的檔照樣擋下', async () => {
  const w = world();
  const A = GEO(2), B = GEO(2).replace('"Z1"', '"Z9"');
  const data = await w.data();
  await data.put(SCOPE + 'data/status.json', json({ sources: { zones: { last_try: '2026-12-27T04:00:00+08:00', versions: [{ file: 'a.geojson', count: 2 }] } } }));
  await data.put(SCOPE + 'data/status.json?complete=1', json(await listing('a.geojson', A)));
  w.net = async () => new Response(A, { status: 200 });
  await w.get(SCOPE + 'data/a.geojson');
  w.net = async () => new Response(B, { status: 200 });
  assert.equal(await (await w.get(SCOPE + 'data/a.geojson')).text(), A);
});

test('部署中途拿到舊網頁：不存進離線快取；安裝時網頁版本不對就不裝', async () => {
  const w = world();
  await w.run('install');
  w.net = async () => new Response('<script src="app.js">', { status: 200 });
  await w.get(SCOPE + 'index.html');
  assert.match(await (await (await w.caches.open('tccfddrone-preflight-shell-13')).match(SCOPE + 'index.html')).text(), /app\.js\?v=13/);
  const w2 = world(); w2.page = '<script src="app.js">';
  await assert.rejects(w2.run('install'));
  assert.ok(!(await w2.caches.keys()).includes('tccfddrone-preflight-shell-13'));
});

test('安裝失敗不動到已經在用的離線程式；v=130 不算 v=13', async () => {
  const w = world();
  await w.run('install');
  const shell = await w.caches.open('tccfddrone-preflight-shell-13');
  await shell.put(SCOPE + 'app.js?v=13', new Response('在用的程式'));
  w.page = '<script src="app.js?v=130">';
  await assert.rejects(w.run('install'));
  assert.equal(await (await shell.match(SCOPE + 'app.js?v=13')).text(), '在用的程式');
  assert.ok(!(await w.caches.keys()).some(k => k.endsWith('-installing')));
});

test('清單上摘要是全零（更新程式知道內容對不上）：算不了摘要的環境也不收、不蓋掉', async () => {
  const w = world();
  w.ctx.self.crypto = undefined;
  const A = GEO(2);
  w.net = async () => new Response(A, { status: 200 });
  await w.get(SCOPE + 'data/a.geojson');
  w.net = async () => json({ sources: { zones: { last_try: '2026-12-27T12:00:00+08:00', versions: [{ file: 'a.geojson', count: 2, file_sha: '0'.repeat(64) }] } } });
  await w.get(SCOPE + 'data/status.json');
  w.net = async () => new Response(GEO(2).replace('"Z1"', '"Z9"'), { status: 200 });
  const r = await w.get(SCOPE + 'data/a.geojson');
  assert.equal(r.headers.get('X-Offline'), '1');
});

test('網頁版本看真的 <script src>：v=13-beta、註解裡的 v=13 都不算', async () => {
  for (const page of ['<script src="app.js?v=13-beta" type="module">', '<!-- app.js?v=13 --><script src="app.js?v=9" type="module">', '<p>app.js?v=13</p>']) {
    const w = world(); w.page = page;
    await assert.rejects(w.run('install'), undefined, page);
  }
  const ok = world(); ok.page = '<!-- 註解 --><script src="./app.js?v=13" type="module"></script>';
  await ok.run('install');
});

test('同一版的離線程式已經在：再裝一次不覆寫；第一次裝搬到一半失敗，搬了一半的新快取刪掉', async () => {
  const w = world();
  await w.run('install');
  const shell = await w.caches.open('tccfddrone-preflight-shell-13');
  await shell.put(SCOPE + 'index.html', new Response('<script src="app.js?v=13">在用的網頁'));
  w.page = '<script src="app.js?v=13">新抓的網頁';
  await w.run('install');
  assert.match(await (await shell.match(SCOPE + 'index.html')).text(), /在用的網頁/);
  const w2 = world();
  const open = w2.caches.open.bind(w2.caches);
  w2.caches.open = async k => { const s = await open(k); if (k === 'tccfddrone-preflight-shell-13') s.fail = true; return s; };
  await assert.rejects(w2.run('install'));
  assert.ok(!(await w2.caches.keys()).includes('tccfddrone-preflight-shell-13'));
});

test('網頁版本：data-src、根目錄的 /app.js、同時載入舊版都不算', async () => {
  for (const page of ['<script data-src="app.js?v=13"></script>', '<script src="app.js?v=9" data-src="app.js?v=13"></script>',
    '<script src="/app.js?v=13"></script>', '<script src="app.js?v=13"></script><script src="app.js?v=9"></script>']) {
    const w = world(); w.page = page;
    await assert.rejects(w.run('install'), undefined, page);
  }
});

test('之前裝到一半留下的同版快取：再裝時補齊缺的，已經有的不覆寫', async () => {
  const w = world();
  const shell = await w.caches.open('tccfddrone-preflight-shell-13');
  await shell.put(SCOPE + 'index.html', new Response('<script src="app.js?v=13">在用的網頁'));
  await w.run('install');
  assert.match(await (await shell.match(SCOPE + 'index.html')).text(), /在用的網頁/);
  assert.ok(await shell.match(SCOPE + 'app.js?v=13'));
});

test('網頁版本：沒加引號的舊版 src、藏在別的屬性值裡的 src 都看得出來', async () => {
  for (const page of ['<script src="app.js?v=13"></script><script src=app.js></script>',
    `<script title=' src="app.js?v=13"' src='app.js?v=9'></script>`]) {
    const w = world(); w.page = page;
    await assert.rejects(w.run('install'), undefined, page);
  }
  const ok = world(); ok.page = '<script type=module src=app.js?v=13></script>';
  await ok.run('install');
});

test('網頁版本：網址前後的空白、不是 script 的標籤、藏在別的標籤屬性裡的 script 都看得出來', async () => {
  for (const page of ['<script type="module" src="app.js?v=13"></script><script type="module" src=" app.js?v=10 "></script>',
    '<script-example src="app.js?v=13"></script-example>',
    `<div title='<script src=app.js?v=13>'></div>`,
    '<script>document.write("<script src=app.js?v=13>")</script>']) {
    const w = world(); w.page = page;
    await assert.rejects(w.run('install'), undefined, page);
  }
  for (const page of ['<script src=" app.js?v=13 "></script>', '<style>p{}</style><script src="app.js?v=13"></script>']) {
    const ok = world(); ok.page = page;
    await ok.run('install');
  }
});

test('真的 index.html 通過離線程式的版本檢查', async () => {
  const w = world(); w.page = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  await w.run('install');
});

test('網頁版本：照瀏覽器規則找 </script> 結尾、註解和 <!-- 裡的 <script>，藏起來的舊版都看得出來', async () => {
  const cur = '<script src="app.js?v=13"></script>', v10 = '<script src="app.js?v=10"></script>';
  for (const page of [
    cur + '<script type="application/json">"</script-example><style>"</script>' + v10,   // Codex 給的反例
    cur + '<script><!--<script>"</script><!--"</script>' + v10 + '-->',                // <!-- 裡又遇到 <script
    cur + '<title><!--</title>' + v10 + '-->',                                           // <title> 裡的 <!-- 不是註解
    cur + '<!x <style> >' + v10 + '</style>',                                            // <!x ...> 到 > 就結束
    cur + '</p title="><style>">' + v10,                                                 // 結尾標籤引號裡的 <style> 不算
    cur + '<a b"><script src="app.js?v=10"></script>',                                   // 屬性名稱裡的引號
    cur + '<!-->' + v10 + '-->',                                                         // <!--> 本身就是空註解
    cur + '<script src="&#97;pp.js?v=10"></script>', cur + '<script src="app%2Ejs?v=10"></script>',
    '<base href="old/">' + cur, cur + '<svg><style></style></svg>']) {
    const w = world(); w.page = page;
    await assert.rejects(w.run('install'), undefined, page);
  }
  for (const page of ['<script>if (a </script-x>) {}</script>' + cur, '<script><!--<script></script>"</script>"--></script>' + cur,
    '<!-- ' + v10 + ' -->' + cur, '<!DOCTYPE html><title>a</title><style>p{}</style><noscript>' + v10 + '</noscript>' + cur]) {
    const ok = world(); ok.page = page;
    await ok.run('install');
  }
});

test('同一版的離線快取裡存著不合格的網頁：再裝時換成剛確認過的這份，其他檔案照樣不覆寫', async () => {
  const w = world();
  await w.run('install');
  const shell = await w.caches.open('tccfddrone-preflight-shell-13');
  await shell.put(SCOPE + 'index.html', new Response('<script src="app.js?v=13"></script><script>"</script-x><style>"</script><script src="app.js?v=10"></script>'));
  await shell.put(SCOPE + 'style.css', new Response('在用的樣式'));
  w.page = '<script src="app.js?v=13"></script>新抓的網頁';
  await w.run('install');
  assert.match(await (await shell.match(SCOPE + 'index.html')).text(), /新抓的網頁/);
  assert.equal(await (await shell.match(SCOPE + 'style.css')).text(), '在用的樣式');
});

test('使用說明頁：真的 help.html 裝得起來、沒網路也打得開', async () => {
  const w = world(); w.page = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  w.help = readFileSync(new URL('../web/help.html', import.meta.url), 'utf8');
  await w.run('install'); await w.run('activate');
  const r = await w.get(SCOPE + 'help.html');
  assert.equal(r.headers.get('X-Offline'), '1');
  assert.match(await r.text(), /使用說明/);
});

test('使用說明頁：舊版、沒標版本、標記藏在註解或文字裡、多一個別種寫法的標記，都不裝', async () => {
  const body = '</head><body>說明</body>';
  for (const help of [
    HELP_HEAD(12) + body, HELP_HEAD(130) + body, HELP_HEAD('13 ') + body, '<p>沒標版本</p>',
    HELP_HEAD(13).replace('<meta name="help-version" content="13">', '<!-- <meta name="help-version" content="13"> -->') + body,   // 只在註解裡
    '<!doctype html>\n<html lang="zh-Hant">\n<head>\n<meta charset="utf-8">\n<title><meta name="help-version" content="13"></title>\n' + body,   // 只在標題文字裡
    HELP_HEAD(13) + '<meta content="12" name="help-version">' + body,          // 屬性順序相反的舊版
    HELP_HEAD(13) + "<meta name='help-version' content='12'>" + body,          // 單引號的舊版
    HELP_HEAD(13) + '<META NAME="HELP-VERSION" CONTENT="12">' + body,          // 大寫的舊版
    HELP_HEAD(13) + HELP_HEAD(13) + body,                                       // 兩個一樣的
    '\n' + HELP_HEAD(13) + body,                                                // 開頭多了東西
  ]) {
    const w = world(); w.help = help;
    await assert.rejects(w.run('install'), undefined, help);
  }
  const crlf = world(); crlf.help = '\uFEFF' + HELP_OK.replace(/\n/g, '\r\n');   // Windows 換行、BOM 照樣認得
  await crlf.run('install');
});

test('使用說明頁：上網時抓到舊版不存，已經存好的不被蓋掉；新版才換上', async () => {
  const w = world();
  await w.run('install');
  w.net = async () => new Response(HELP_HEAD(12) + '舊說明', { status: 200 });
  await w.get(SCOPE + 'help.html');
  w.net = async () => { throw new TypeError('offline'); };
  assert.equal(await (await w.get(SCOPE + 'help.html')).text(), HELP_OK);
  w.net = async () => new Response(HELP_OK + '新說明', { status: 200 });
  await w.get(SCOPE + 'help.html');
  w.net = async () => { throw new TypeError('offline'); };
  assert.match(await (await w.get(SCOPE + 'help.html')).text(), /新說明/);
});

test('使用說明頁：網址後面帶 ?x、#y，沒網路也打得開；上網時存的也是同一份', async () => {
  const w = world();
  await w.run('install');
  for (const u of ['help.html?x', 'help.html?from=line', 'help.html#home']) {
    const r = await w.get(SCOPE + u);
    assert.equal(r.headers.get('X-Offline'), '1', u);
    assert.equal(await r.text(), HELP_OK, u);
  }
  w.net = async () => new Response(HELP_OK + '新說明', { status: 200 });
  await w.get(SCOPE + 'help.html?utm=1');
  w.net = async () => { throw new TypeError('offline'); };
  assert.match(await (await w.get(SCOPE + 'help.html')).text(), /新說明/);
  assert.equal(await (await w.get(SCOPE + 'help.css')).text(), 'body{}');
  // 別的資料夾裡同名的 help.html 不算說明頁
  await assert.rejects(w.get(SCOPE + 'sub/help.html'));
});

test('使用說明頁的規則只用在說明頁：主頁標了說明版本也不算', async () => {
  const w = world(); w.page = HELP_OK;
  await assert.rejects(w.run('install'));
});

test('同一版快取裡存著不合格的說明頁：重裝時換成這次確認過的', async () => {
  const w = world();
  const shell = await w.caches.open('tccfddrone-preflight-shell-13');
  await shell.put(SCOPE + 'help.html', new Response('<p>壞掉的說明</p>'));
  await w.run('install');
  assert.equal(await (await shell.match(SCOPE + 'help.html')).text(), HELP_OK);
});
