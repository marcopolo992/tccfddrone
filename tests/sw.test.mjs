// node --test tests/sw.test.mjs   （模擬瀏覽器的離線快取，不連網）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SCOPE = 'https://x.github.io/r/';
const CODE = readFileSync(new URL('../web/sw.js', import.meta.url), 'utf8');
const keyOf = r => typeof r === 'string' ? r : r.url;

// 每個測試一套乾淨的環境：快取、網路、事件
function world() {
  const stores = new Map(), handlers = {};
  class Store {
    constructor() { this.m = new Map(); this.fail = false; this.gate = null; }
    async match(r) { const v = this.m.get(keyOf(r)); return v ? v.clone() : undefined; }
    async put(r, res) { if (this.fail) throw new Error('QuotaExceededError'); this.m.set(keyOf(r), res.clone()); }
    async delete(r) { return this.m.delete(keyOf(r)); }
    async keys() { if (this.gate) { const g = this.gate; this.gate = null; await g; } return [...this.m.keys()].map(url => ({ url })); }
    async addAll(list) { for (const u of list) this.m.set(new URL(u, SCOPE).href, new Response('x')); }
  }
  const caches = {
    async open(k) { if (!stores.has(k)) stores.set(k, new Store()); return stores.get(k); },
    async keys() { return [...stores.keys()]; },
    async delete(k) { return stores.delete(k); },
  };
  const w = { stores, caches, net: async () => { throw new TypeError('offline'); } };
  const self = { registration: { scope: SCOPE }, addEventListener: (t, f) => { handlers[t] = f; }, skipWaiting() {}, clients: { claim: async () => {} } };
  vm.runInNewContext(CODE, { self, caches, location: new URL(SCOPE), fetch: (...a) => w.net(...a), Response, Headers, URL, AbortSignal, Promise, JSON, String, Date, Set, Array, Number });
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
  assert.deepEqual((await w.caches.keys()).sort(), ['someone-else', 'tccfddrone-preflight-data', 'tccfddrone-preflight-shell-8']);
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
