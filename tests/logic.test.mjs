// node --test tests/logic.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { activeVersion, between, blocks, daylight, freshness, goodFeature, headline, judge, judgeWeather, looksLikeCoords, overall, parseCoords, placeRows, searchPlan, searchText, searchURL, whereText, EDGE_MIN_M, sunTimes, telHref, tidyWeather, twDate, weatherURL } from '../web/logic.js';

const at = s => new Date(s + '+08:00');
const src = (o = {}) => ({
  versions: [{ effective: '2026-12-24' }, { effective: '2027-01-21' }],
  announced: [{ effective: '2026-12-24' }, { effective: '2027-01-21' }],
  last_ok: '2026-12-25T09:00:00+08:00', error: null, ...o });

test('換版用臺灣日期，凌晨零點換', () => {
  assert.equal(twDate(at('2027-01-21T00:00:01')), '2027-01-21');
  assert.equal(activeVersion(src(), twDate(at('2027-01-20T23:59:59'))).effective, '2026-12-24');
  assert.equal(activeVersion(src(), twDate(at('2027-01-21T00:00:01'))).effective, '2027-01-21');
});

test('圖資新舊程度', () => {
  const lv = (o, t) => freshness(src(o), at(t)).level;
  assert.equal(lv({}, '2026-12-25T10:00:00'), 'ok');
  assert.equal(lv({ error: '連不上' }, '2026-12-25T10:00:00'), 'warn');
  assert.equal(lv({}, '2026-12-29T10:00:00'), 'warn');
  assert.equal(lv({}, '2027-01-23T10:00:00'), 'bad');
  assert.equal(lv({ last_ok: null }, '2026-12-25T10:00:00'), 'bad');
  assert.equal(freshness(undefined).level, 'bad');
  // 新版生效了但沒抓到：就算剛檢查過也不能信
  assert.equal(lv({ versions: [{ effective: '2026-12-24' }], last_ok: '2027-01-21T08:00:00+08:00' }, '2027-01-21T09:00:00'), 'bad');
});

const box = (kind, lower, x) => ({ properties: { kind, lower }, geometry: { coordinates: [[[x, 24], [x + .1, 24], [x + .1, 24.1], [x, 24.1], [x, 24]]] } });
test('燈號', () => {
  const F = [box('airport200', '200 FT AGL', 121), box('restricted', 'SFC', 121.05), box('restricted', 'FL181', 122)];
  assert.equal(judge([121.07, 24.05], F, ['ok']).light, 'red');
  assert.equal(judge([121.07, 24.05], F, ['ok']).hits[0].properties.kind, 'restricted');
  assert.equal(judge([121.02, 24.05], F, ['ok']).light, 'yellow');
  assert.equal(judge([122.05, 24.05], F, ['ok']).light, 'yellow');
  const none = judge([120, 23], F, ['ok']);
  assert.deepEqual([none.light, none.hits.length, none.stale], ['yellow', 0, false]);
  assert.equal(judge([120, 23], F, ['bad']).stale, true);
  assert.equal(judge([120.997, 24.05], F, ['ok']).near.length, 1);           // 約 300 公尺外
  assert.equal(judge([120.99, 24.05], F, ['ok']).near.length, 0);            // 約 1 公里外
  assert.equal(judge([120.99, 24.05], F, ['ok'], 800).near.length, 1);       // 定位誤差大就放寬
});

test('日出日落：跟預報服務的時刻差不到兩分鐘', () => {
  const near = (d, unix) => assert.ok(Math.abs(d / 1000 - unix) < 120, `${d.toISOString()} 差 ${d / 1000 - unix} 秒`);
  const a = sunTimes('2026-12-25', 25.03, 121.56);
  near(a.rise, 1798151782); near(a.set, 1798189883);
  near(sunTimes('2026-12-26', 25.03, 121.56).set, 1798276315);
  const lv = t => daylight(25.03, 121.56, at(t)).level;
  assert.deepEqual(['2026-12-25T00:30:00', '2026-12-25T06:30:00', '2026-12-25T06:45:00', '2026-12-25T16:30:00', '2026-12-25T17:15:00'].map(lv),
    ['red', 'red', 'ok', 'yellow', 'red']);
  assert.equal(twDate(daylight(25.03, 121.56, at('2026-12-25T20:00:00')).nextRise), '2026-12-26');
  assert.equal(twDate(daylight(25.03, 121.56, at('2026-12-25T02:00:00')).nextRise), '2026-12-25');
});

const T0 = at('2026-12-25T09:30:00');
const wx = (edit = {}, o = {}) => ({
  fetched: '2026-12-25T09:28:00+08:00',
  now: { t: T0 / 1000 - 600, gust: 3, wind10: 2 },
  hours: Array.from({ length: 24 }, (_, i) => ({ t: at('2026-12-25T09:00:00') / 1000 + i * 3600, gust: 4, wind10: 2, wind80: 3, wind120: 3, rain: 0, pop: 0, code: 1, vis: 20000, ...edit[i] })), ...o });
const jw = (e, o, t = T0) => judgeWeather(wx(e, o), 12, t);

test('風：門檻、時間範圍、高處的風', () => {
  assert.equal(jw().level, 'ok');
  assert.equal(jw({ 1: { gust: 12 } }).level, 'red');       // 剛好到上限就不行
  assert.equal(jw({ 1: { gust: 11.9 } }).level, 'yellow');
  assert.equal(jw({ 1: { gust: 8 } }).level, 'yellow');     // 上限的三分之二
  assert.equal(jw({ 1: { gust: 7.9 } }).level, 'ok');
  assert.deepEqual(jw({ 2: { wind120: 13 } }).peak, { at: 'wind120', v: 13 });
  assert.equal(jw({ 0: { gust: 20 } }).level, 'ok');        // 已經過去的一小時不算
  assert.equal(jw({}, { now: { t: T0 / 1000 - 600, gust: 13 } }).level, 'red');
  const l = jw({ 5: { gust: 9 }, 6: { gust: 15 } });
  assert.deepEqual([l.level, l.later.level, l.later.v], ['ok', 'yellow', 9]);
});

test('氣象缺資料或太舊，不會當成沒風', () => {
  assert.deepEqual([judgeWeather(null, 12).level, judgeWeather(null, 12).known], ['yellow', false]);
  assert.equal(judgeWeather({ error: 'x' }, 12).known, false);
  assert.equal(jw({ 1: { gust: null } }).known, false);
  assert.equal(jw({ 1: { wind120: null } }).known, false);
  assert.deepEqual([jw({}, { fetched: '2026-12-25T08:20:00+08:00' }).level, jw({}, { fetched: '2026-12-25T08:20:00+08:00' }).known], ['yellow', true]);
  assert.equal(jw({}, { fetched: '2026-12-25T06:00:00+08:00' }).known, false);
  assert.equal(jw({ 1: { gust: 15 } }, { fetched: '2026-12-25T06:00:00+08:00' }).level, 'red');
  assert.equal(jw({}, {}, at('2026-12-27T09:30:00')).known, false);
});

test('雨、打雷、能見度、合併燈號', () => {
  const w = jw({ 1: { rain: .5, pop: 60 }, 2: { rain: .2, pop: 80, code: 95, vis: 600 } });
  assert.deepEqual([w.rain.toFixed(1), w.pop, w.thunder, w.vis], ['0.7', 80, true, 600]);
  assert.equal(overall('yellow', 'ok', 'red'), 'red');
  assert.equal(overall('ok', 'ok', 'ok'), 'yellow');
});

test('多片、有洞的範圍', () => {
  const sq = (x, y, r) => [[x - r, y - r], [x + r, y - r], [x + r, y + r], [x - r, y + r], [x - r, y - r]];
  const F = [{ properties: { kind: 'county', lower: 'SFC', color: 'yellow' }, geometry: { type: 'MultiPolygon', coordinates: [[sq(121, 24, .1), sq(121, 24, .05)], [sq(122, 24, .1)]] } }];
  const hit = (x, y) => judge([x, y], F, ['ok']).hits.length;
  assert.deepEqual([hit(121.08, 24), hit(121, 24), hit(122, 24), hit(121.5, 24)], [1, 0, 1, 0]);
  assert.equal(judge([121.08, 24], F, ['ok']).light, 'yellow');
  assert.equal(judge([121.048, 24], F, ['ok']).near.length, 1);   // 洞的邊緣也算靠近
});

test('貼座標', () => {
  for (const t of ['24.137, 121.276', '24.137 121.276', '121.276,24.137', '(24.137，121.276)', '24.137N 121.276E'])
    assert.deepEqual(parseCoords(t), { lat: 24.137, lng: 121.276 }, t);
  for (const t of ['武嶺', '信義路五段7號', '35.6, 139.7', '24.137', '中山路 24 121 號']) assert.equal(parseCoords(t), null, t);
  assert.ok(Math.abs(between({ lat: 24, lng: 121 }, { lat: 24, lng: 121.01 }) - 1017) < 3);
});

test('紅區、黃區、還沒開始的活動', () => {
  const sq = x => ({ type: 'Polygon', coordinates: [[[x, 24], [x + .1, 24], [x + .1, 24.1], [x, 24.1], [x, 24]]] });
  const z = (x, p) => ({ properties: { kind: 'county', lower: 'SFC', color: 'red', ...p }, geometry: sq(x) });
  const F = [z(121), z(122, { color: 'yellow' }), z(123, { start: '2026-12-31', end: '2027-01-01' }), z(124, { kind: 'park', color: 'yellow' }), z(125, { kind: 'port', color: 'yellow' })];
  const at = (x, day = '2026-12-25') => judge([x + .05, 24.05], F, ['ok'], 0, day);
  assert.equal(at(121).light, 'red');
  assert.deepEqual([at(122).light, at(124).light, at(125).light], ['yellow', 'yellow', 'yellow']);
  assert.deepEqual([at(123).light, at(123).hits.length, at(123).soon.length], ['yellow', 0, 1]);
  assert.equal(at(123, '2026-12-31').light, 'red');
  assert.equal(at(123, '2027-01-05').light, 'red');   // 過期但官方還列著，照擋
  assert.equal(blocks({ properties: { kind: 'airport200', lower: '200 FT', color: 'yellow' } }), false);
});

test('每個來源可以有自己的過期天數', () => {
  const src = { versions: [{ effective: '2026-12-01' }], last_ok: '2026-12-20T09:00:00+08:00' };
  const now = new Date('2026-12-25T09:00:00+08:00');
  assert.equal(freshness(src, now).level, 'warn');
  assert.equal(freshness(src, now, { warn: 2, bad: 4 }).level, 'bad');
});

test('五千多塊也算得快', () => {
  const F = Array.from({ length: 6000 }, (_, i) => ({ properties: { kind: 'county', lower: 'SFC', color: 'red' },
    geometry: { type: 'Polygon', coordinates: [Array.from({ length: 41 }, (_, k) => [120 + i % 80 * .03 + .01 * Math.cos(k * Math.PI / 20), 22 + Math.floor(i / 80) * .05 + .01 * Math.sin(k * Math.PI / 20)])] } }));
  judge([121, 23], F, ['ok']);
  const t = performance.now();
  for (let i = 0; i < 20; i++) judge([120 + i * .1, 23 + i * .05], F, ['ok']);
  assert.ok((performance.now() - t) / 20 < 60, `${((performance.now() - t) / 20).toFixed(1)} ms`);
});

// Open-Meteo 的回應（假的）
const NOW = Date.parse('2026-12-25T09:30:00+08:00');
const WXK = ['wind_gusts_10m', 'wind_speed_10m', 'wind_speed_80m', 'wind_speed_120m', 'wind_direction_10m', 'precipitation',
  'precipitation_probability', 'weather_code', 'visibility', 'temperature_2m'];
function raw({ unit = 'm/s', n = 72, gust = 5 } = {}) {
  const start = Date.parse('2026-12-25T00:00:00+08:00') / 1000;
  const units = Object.fromEntries(WXK.map(k => [k, /wind_speed|gust/.test(k) ? unit : 'x']));
  return { current_units: units, hourly_units: units,
    current: { time: NOW / 1000, ...Object.fromEntries(WXK.map(k => [k, 1])), wind_gusts_10m: gust },
    hourly: { time: Array.from({ length: n }, (_, i) => start + i * 3600), ...Object.fromEntries(WXK.map(k => [k, Array(n).fill(1)])), wind_gusts_10m: Array(n).fill(gust) } };
}

test('氣象：整理格式、擋掉怪資料', () => {
  const r = tidyWeather(raw(), NOW);
  assert.equal(r.hours[0].t, NOW / 1000 - 1800);   // 09:00 那格
  assert.deepEqual([r.hours.length, r.now.gust, r.fetched], [26, 5, new Date(NOW).toISOString()]);
  for (const bad of [raw({ unit: 'km/h' }), raw({ n: 12 }), raw({ gust: null }), {}, null])
    assert.throws(() => tidyWeather(bad, NOW));
  const d = raw(); d.hourly.wind_gusts_10m[10] = null;
  assert.equal(tidyWeather(d, NOW).hours[1].gust, null);       // 缺一格就留空，不會當成沒風
  // 離線拿出兩小時前存的那份：抓取時間照實寫，過去的時段丟掉
  const old = tidyWeather(raw(), NOW + 2 * 3600000, NOW);
  assert.deepEqual([old.fetched, old.hours[0].t], [new Date(NOW).toISOString(), NOW / 1000 + 5400]);
});

test('氣象：只送約略位置，臺灣以外不問', () => {
  const u = new URL(weatherURL(25.03391, 121.56449));
  assert.equal(u.origin, 'https://api.open-meteo.com');
  assert.deepEqual([u.searchParams.get('latitude'), u.searchParams.get('longitude'), u.searchParams.get('wind_speed_unit')], ['25.03', '121.56', 'ms']);
  for (const [a, b] of [[35.6, 139.7], [NaN, 121], [25, Infinity]]) assert.equal(weatherURL(a, b), null);
});

test('地名搜尋', () => {
  assert.equal(searchText('  武嶺 \n 合歡山 '), '武嶺 合歡山');
  assert.equal(searchText('長'.repeat(100)).length, 80);
  const u = new URL(searchURL(' 武嶺 '));
  assert.deepEqual([u.hostname, u.searchParams.get('q'), u.searchParams.get('countrycodes')], ['nominatim.openstreetmap.org', '武嶺', 'tw']);
  assert.deepEqual(placeRows([{ name: '武嶺', display_name: '武嶺, 仁愛鄉, 南投縣, 臺灣', lat: '24.137', lon: '121.276' },
    { name: '', display_name: '某處, 臺灣', lat: '24', lon: '121' }, { display_name: '壞的', lat: 'x', lon: '1' }]),
  [{ name: '武嶺', where: '武嶺, 仁愛鄉, 南投縣, 臺灣', lat: 24.137, lng: 121.276 }, { name: '某處', where: '某處, 臺灣', lat: 24, lng: 121 }]);
  assert.deepEqual(placeRows({ error: 'x' }), []);
});

test('圖資還沒讀完：不能說沒碰到', () => {
  const r = judge([121.05, 24.05], [], []);
  assert.deepEqual([r.light, r.hits.length, r.stale], ['yellow', 0, true]);
});

test('定位誤差碰到紅區就亮紅燈', () => {
  const sq = x => ({ type: 'Polygon', coordinates: [[[x, 24], [x + .1, 24], [x + .1, 24.1], [x, 24.1], [x, 24]]] });
  const red = { properties: { kind: 'county', lower: 'SFC', color: 'red' }, geometry: sq(121) };
  const yellow = { properties: { kind: 'county', lower: 'SFC', color: 'yellow' }, geometry: sq(122) };
  const later = { properties: { kind: 'county', lower: 'SFC', color: 'red', start: '2026-12-31' }, geometry: sq(123) };
  const m = d => d / (111320 * Math.cos(24.05 * Math.PI / 180));   // 公尺換成經度
  const j = (pt, acc) => judge(pt, [red, yellow, later], ['ok'], acc, '2026-12-25');
  assert.equal(j([121.1, 24.05], 0).light, 'red');                  // 剛好在東邊邊界上
  assert.equal(j([121, 24.05], 0).light, 'red');                    // 西邊邊界
  assert.equal(j([121.1 + m(5), 24.05], 0).light, 'red');           // 外面 5 公尺，還在最少 10 公尺的誤差內
  const out = j([121.1 + m(25), 24.05], 30);                        // 外面 25 公尺，誤差 30 公尺
  assert.deepEqual([out.light, out.hits.length, out.edge.length], ['red', 0, 1]);
  assert.equal(j([121.1 + m(25), 24.05], 10).light, 'yellow');      // 誤差小，碰不到
  assert.equal(j([121.1 + m(25), 24.05], 10).near.length, 1);
  const y = j([122.1 + m(5), 24.05], 0);                            // 黃區邊界：列出來，但不變紅
  assert.deepEqual([y.light, y.edge.length], ['yellow', 1]);
  const s = j([123.1 + m(5), 24.05], 30);                           // 還沒開始的活動邊界：不擋
  assert.deepEqual([s.light, s.edge.length], ['yellow', 0]);
});

test('風：最後一段跨進兩小時內的也要算', () => {
  // 9:30 查，11–12 點那列（t = 12:00）有一半落在 11:30 前
  const r = jw({ 3: { gust: 16 } });
  assert.deepEqual([r.level, r.wind, r.peak.v], ['red', 'red', 16]);
  assert.equal(jw({ 4: { gust: 16 } }).level, 'ok');                // 12–13 點：完全在兩小時後
  assert.equal(jw({ 4: { gust: 16 } }).later.level, 'red');
});

test('檢查時間看不懂或在未來', () => {
  const lv = (o, t) => freshness(src(o), at(t));
  assert.equal(lv({ last_ok: 'x' }, '2026-12-25T10:00:00').level, 'bad');
  assert.equal(lv({ last_ok: '2026-12-28T10:00:00+08:00' }, '2026-12-25T10:00:00').level, 'warn');
  assert.equal(lv({ last_ok: '2026-12-25T10:30:00+08:00' }, '2026-12-25T10:00:00').level, 'ok');   // 差一點點是時鐘誤差
});

test('貼座標：方位字首、度分秒、中文', () => {
  for (const t of ['N24.137 E121.276', 'E121.276 N24.137', '北緯24.137 東經121.276', 'N 24.137°, E 121.276°', '２４．１３７，１２１．２７６'])
    assert.deepEqual(parseCoords(t), { lat: 24.137, lng: 121.276 }, t);
  const d = parseCoords(`24°08'13.2"N 121°16'33.6"E`);
  assert.deepEqual(d, { lat: 24.137, lng: 121.276 });
  assert.deepEqual(parseCoords('24度08分13.2秒 北緯, 121度16分33.6秒 東經'), { lat: 24.137, lng: 121.276 });
  assert.deepEqual(parseCoords('北緯24度08分13.2秒 東經121度16分33.6秒'), { lat: 24.137, lng: 121.276 });
  assert.equal(parseCoords('N121.276 E24.137'), null);              // 方位寫反：不自己對調
  for (const t of ['35.6, 139.7', 'N24.12345', '24.1 121.2 3']) {
    assert.equal(parseCoords(t), null, t);
    assert.equal(looksLikeCoords(t), true, t);                       // 看不懂也不送去外部搜尋
  }
  for (const t of ['武嶺', '信義路五段7號', '中山路 24 121 號', '7-11 新店']) assert.equal(looksLikeCoords(t), false, t);
});

test('座標：分隔符號、度數符號、方位衝突、分秒超過 60', () => {
  for (const t of ['24.137;121.276', '+24.137, +121.276', '24.137° 121.276°', '24.137N 121.276E', '２４.１３７，１２１.２７６'])
    assert.deepEqual(parseCoords(t), { lat: 24.137, lng: 121.276 }, t);
  // 南緯、西經不能被吃掉變成北緯、東經
  for (const t of ['N24.137 W121.276', 'E121.276 S24.137', `24°75'00"N 121°16'33.6"E`, `24°08'75"N 121°16'33"E`, `24.5°30'N 121°16'E`, '24.1N E121.2'])
    assert.equal(parseCoords(t), null, t);
  for (const t of ['24.137;121.276', '+24.137, +121.276', 'N24.137', '24.137N', '24.137', '[121.276,24.137]', '24.137,121.276。']) assert.equal(looksLikeCoords(t), true, t);
  for (const t of ['(N24.137, E121.276)', '(24.137N, 121.276E)', '[121.276,24.137]', '24.137,121.276。', '24.137°121.276°'])
    assert.deepEqual(parseCoords(t), { lat: 24.137, lng: 121.276 }, t);
  assert.equal(parseCoords('12124.137'), null);                       // 沒有分隔的兩個數字不能硬拆
});

test('圖資檢查：範圍要像樣、欄位要在', () => {
  const ring = [[121, 24], [121.1, 24], [121.1, 24.1], [121, 24]];
  const f = (geometry, props = { id: 'A', kind: 'county', lower: 'SFC' }) => ({ type: 'Feature', properties: props, geometry });
  assert.equal(goodFeature(f({ type: 'Polygon', coordinates: [ring] })), true);
  assert.equal(goodFeature(f({ type: 'MultiPolygon', coordinates: [[ring]] })), true);
  for (const g of [{ type: 'Polygon', coordinates: [[]] }, { type: 'Polygon', coordinates: [] }, { type: 'MultiPolygon', coordinates: [[]] },
    { type: 'Polygon', coordinates: [[[121, 24], [121, 'x'], [121.1, 24], [121, 24]]] }, { type: 'Point', coordinates: [121, 24] }, null])
    assert.equal(goodFeature(f(g)), false, JSON.stringify(g));
  assert.equal(goodFeature(f({ type: 'Polygon', coordinates: [ring] }, { id: 'A', lower: 'SFC', remarks: 'x' })), false);   // 缺種類
  assert.equal(goodFeature(f({ type: 'Polygon', coordinates: [ring] }, { id: 'A', kind: 'ufo', lower: 'SFC' })), false);    // 不認得的種類
  assert.equal(goodFeature(f({ type: 'Polygon', coordinates: [ring] }, { kind: 'county', lower: 'SFC' })), false);          // 缺代號
  for (const lower of ['SFC ', '', 'sfc'])                                                                                  // 高度寫法不對：紅區會被當成不是從地面起算
    assert.equal(goodFeature(f({ type: 'Polygon', coordinates: [ring] }, { id: 'A', kind: 'county', lower })), false, JSON.stringify(lower));
  for (const lower of ['SFC', 'GND', 'FL181', '200 FT', '4000 FT AMSL'])
    assert.equal(goodFeature(f({ type: 'Polygon', coordinates: [ring] }, { id: 'A', kind: 'county', lower })), true, lower);
  assert.equal(goodFeature(f({ type: 'Polygon', coordinates: [[[121, 24], [121.1, 24], [121.1, 24.1], [121, 24.1]]] })), false);   // 沒閉合
});

test('電話：分機不能黏在主號碼後面', () => {
  assert.equal(telHref('02-1234-5678 分機12'), 'tel:0212345678,12');
  assert.equal(telHref('(07)561-2311#123'), 'tel:075612311,123');
  assert.equal(telHref('04 2222 3333 轉 5'), 'tel:0422223333,5');
  assert.equal(telHref('07-5612311'), 'tel:075612311');
});

test('暫停使用的版本到了日子也不換上，畫面說不能當準', () => {
  const src = { last_ok: '2027-01-21T04:00:00+08:00', announced: [{ effective: '2026-12-24' }, { effective: '2027-01-21' }],
    versions: [{ effective: '2026-12-24', file: 'a' }, { effective: '2027-01-21', file: 'b', blocked: '少了 RCR9' }] };
  assert.equal(activeVersion(src, '2027-01-21').file, 'a');
  const f = freshness(src, new Date('2027-01-21T09:00:00+08:00'));
  assert.equal(f.level, 'bad');
  assert.match(f.text, /2027-01-21 的新版已經生效/);
});

test('氣象：缺一小時、重複、正在打雷、沒有降雨機率', () => {
  const drop = (i) => { const w = wx(); w.hours = w.hours.filter((_, k) => k !== i); return judgeWeather(w, 12, T0); };
  assert.equal(drop(2).known, false);                                  // 少了 11:00 那列
  const dup = wx(); dup.hours.splice(2, 1, { ...dup.hours[1] });       // 10:00 出現兩次、11:00 不見
  assert.equal(judgeWeather(dup, 12, T0).known, false);
  assert.equal(jw().known, true);
  const storm = jw({}, { now: { t: T0 / 1000 - 600, gust: 3, wind10: 2, code: 95, rain: 4 } });
  assert.deepEqual([storm.thunder, storm.rain], [true, 4]);            // 現在就在打雷下雨
  const noPop = wx(); noPop.hours.forEach(r => delete r.pop);
  assert.equal(judgeWeather(noPop, 12, T0).pop, null);
});

test('判斷卡標題：先講最要緊的', () => {
  const v = (o = {}) => ({ light: 'yellow', hits: [], edge: [], near: [], soon: [], stale: false, ...o });
  const w = (o = {}) => ({ wind: 'ok', known: true, thunder: false, rain: 0, pop: 0, vis: null, ...o });
  const sun = { level: 'ok' };
  assert.equal(headline({ v: v(), w: w(), sun }).tag, 'check');
  const storm = headline({ v: v(), w: w({ thunder: true }), sun });
  assert.deepEqual([storm.tag, storm.heading], ['limits', '兩小時內可能有雷雨，先確認天候']);   // 不會被「沒碰到」蓋過去
  assert.equal(headline({ v: v(), w: w(), sun, ready: false }).tag, 'data');
  assert.equal(headline({ v: v({ stale: true }), w: w(), sun }).tag, 'data');
  assert.equal(headline({ v: v({ light: 'red' }), w: w(), sun }).tag, 'stop');
  assert.equal(headline({ v: v(), w: w({ wind: 'red' }), sun }).light, 'red');
  assert.equal(headline({ v: v(), w: w({ known: false, why: 'gap' }), sun }).tag, 'data');
  // 旁邊只有國家公園：不說「旁邊就是管制範圍」
  assert.equal(headline({ v: v({ near: [{ f: { properties: { kind: 'park' } }, d: 100 }] }), w: w(), sun }).tag, 'check');
});

test('作業範圍設成只看起飛點，邊界誤差照樣算', () => {
  const sq = { type: 'Polygon', coordinates: [[[121, 24], [121.1, 24], [121.1, 24.1], [121, 24.1], [121, 24]]] };
  const red = { properties: { kind: 'county', lower: 'SFC', color: 'red' }, geometry: sq };
  const m = d => d / (111320 * Math.cos(24.05 * Math.PI / 180));
  const r = judge([121.1 + m(5), 24.05], [red], ['ok'], 0, '2026-12-25', 0);
  assert.deepEqual([r.light, r.near.length], ['red', 0]);
  const far = judge([121.1 + m(1500), 24.05], [red], ['ok'], 0, '2026-12-25', 2000);
  assert.deepEqual([far.light, far.near.length], ['yellow', 1]);     // 2 公里作業範圍內有禁飛區：列出來，燈號不變
});

test('從零呎起算的紅區也是從地面起就禁飛；限航區生效日不對、代號只有空白都不算正常資料', () => {
  const sq = { type: 'Polygon', coordinates: [[[121, 24], [121.1, 24], [121.1, 24.1], [121, 24]]] };
  const f = (lower, more = {}) => ({ type: 'Feature', geometry: sq, properties: { id: 'RCR9', kind: 'restricted', lower, color: 'red', ...more } });
  for (const lower of ['SFC', 'GND', '0 FT AGL', '0FT AGL', '0 FT', '0 FT AMSL']) assert.equal(blocks(f(lower)), true, lower);
  for (const lower of ['200 FT', 'FL 0', '10 FT AGL']) assert.equal(blocks(f(lower)), false, lower);
  assert.equal(goodFeature(f('SFC', { effective: '2027-01-21' }), '2027-01-21'), true);
  assert.equal(goodFeature(f('SFC', { effective: '2026-12-24' }), '2027-01-21'), false);
  assert.equal(goodFeature(f('SFC'), '2027-01-21'), false);
  assert.equal(goodFeature(f('SFC', { id: '  ' })), false);
});

test('同一天官方又更新、這次沒抓到：不能當準', () => {
  const now = new Date('2026-12-26T13:00:00+08:00');
  const src = { last_ok: '2026-12-26T12:17:00+08:00', error: '只拿到 1015 筆',
    versions: [{ file: 'z.geojson', effective: '2026-12-26', edited: '2026-12-26T04:00:00+08:00' }],
    announced: [{ effective: '2026-12-26', edited: '2026-12-26T11:00:00+08:00' }] };
  assert.equal(freshness(src, now).level, 'bad');
  src.announced[0].edited = '2026-12-26T04:00:00+08:00';
  assert.equal(freshness(src, now).level, 'warn');
});

test('舊清單的版本沒記編輯時間：官方在上次成功之後又改、這次沒抓到，一樣不能當準', () => {
  const now = new Date('2026-12-26T13:00:00+08:00');
  const src = { last_ok: '2026-12-26T04:17:00+08:00', error: '只拿到 1015 筆',
    versions: [{ file: 'z.geojson', effective: '2026-12-26' }],
    announced: [{ effective: '2026-12-26', edited: '2026-12-26T11:00:00+08:00' }] };
  assert.equal(freshness(src, now).level, 'bad');
  src.announced[0].edited = '2026-12-26T03:00:00+08:00';
  assert.equal(freshness(src, now).level, 'warn');
});

test('搜尋框：確定的座標才定位，其他像座標的都不送去外部地名搜尋', () => {
  const at = { lat: 24.137, lng: 121.276 };
  for (const t of ['24.137, 121.276', '121.276,24.137', '座標：24.137, 121.276', '位置：北緯24度08分13.2秒 東經121度16分33.6秒',
    '24.137°121.276°', '+24.137, +121.276', '24°08.22′,121°16.56′', '24°08.22′ 121°16.56′', '位置：24.\u200b13700 121.\u200b27600'])
    assert.equal(searchPlan(t).go?.lat.toFixed(3), '24.137', t);
  assert.ok(searchPlan('24°08′ 121°16′').go, '度分中間只有空白也認得');
  // 這個 App 摘要的位置行：定位誤差一起帶回來，另外多一點 pad；舊版五位小數的 pad 比較大
  assert.deepEqual(searchPlan('位置：24.137000, 121.276000（定位誤差約 100 公尺）'), { go: { ...at, accuracy: 100, pad: 0.1, digits: 6 } });
  assert.deepEqual(searchPlan('24.13700, 121.27600（手動選的位置）'), { go: { ...at, pad: 1.5, digits: 5 } });
  assert.deepEqual(searchPlan('位置：24.13700, 121.27600（定位誤差約 10 公尺）'), { go: { ...at, accuracy: 10, pad: 1.5, digits: 5 } });
  for (const t of [
    // 負號、南緯、西經、方位衝突、多出來的數字、只貼一半的度分、道路里程寫法：不自己定位
    '-24.13700, 121.27600', '南緯24.13700, 121.27600', 'S24.137,121.276E', 'N24.137,121.276W', '西經121.276, 24.137', '1024.137,121.276',
    '位置：24.137, 121.276 / 25.05000/121.50000', '座標 24.137,121.276 和 N25.052 E121.562', '24.13700, 121.27600（定位誤差約 abc 公尺）',
    '121°24.137', '位置：121°24.137', '121度16.560', '24+121', '位置：24+121',
    // 混著文字、別的寫法：看不懂也不送出去
    '起飛點 121.276,24.137 這裡', '座標：35.6895, 139.6917（東京）', '大概在 24.13700 附近', '位置 N24 08 13 E121 16 34', '座標：N240813 E1211634',
    '座標：２４。１３７００，１２１。２７６００', '２４。１３７００，１２１。２７６００', '座標：24,13700 121,27600', 'TWD97 X: 278000 Y: 2670000', '278000 2670000',
    'https://maps.google.com/?q=24%2E13700%2C121%2E27600', '座標：24.13/121.27', '座標：24.13-121.27', 'N24.13 E121.27（手動）', '24 08 13 121 16 34',
    `位置：24°08′13″N 121°16′34″E（手動）`, '24、13700 121、27600', '位置：24、13700 121、27600', '24 13700 121 27600', '起飛點：24 13700 121 27600',
    '24·13700 121·27600', '２４・１３７００ １２１・２７６００', '7QP347PG+RC', '47PG+RC 台北', '我在 24 13700 121 27600'])
    assert.deepEqual(searchPlan(t), { block: true }, t);
  // 一般地名、道路里程、85°C、門牌、郵遞區號、出口編號：照常搜尋
  for (const t of ['武嶺', '台64線', '101大樓', '中山路 24 121 號', '八里左岸 2.5 公里處', '台8線 24.137 公里處', '國道1號 121.276K', '國道1號 121.276KM',
    '台14甲線 14.500K', '85°C', '85℃ 台北店', '85度C台北店', '台中市北區 85°C', 'W Hotel 台北', '經緯科技', '台北車站 S1 出口', '台北101, 89樓',
    '100006 台北市中正區重慶南路一段122號', '台中市西屯區台灣大道3段99號12樓之1 2室'])
    assert.deepEqual(searchPlan(t), { send: true }, t);
});

test('摘要的位置行貼回來、再複製、再貼回來：原本是紅燈的一直是紅燈（v12 舊摘要也一樣）', () => {
  const F = [box('restricted', 'SFC', 121.05)], lat = 24.05, mPerDeg = 111320 * Math.cos(lat * Math.PI / 180);
  const edge = h => h.pad ? Math.max(h.accuracy ?? 0, EDGE_MIN_M) + h.pad : h.accuracy ?? 0;   // 跟 app.js 的 edgeOf 一樣
  // v12 真正的寫法：五位小數、誤差四捨五入
  const v12 = (la, ln, acc) => `位置：${la.toFixed(5)}, ${ln.toFixed(5)}` + (acc ? `（定位誤差約 ${Math.round(acc)} 公尺）` : '（手動選的位置）');
  let checked = 0;
  // 在邊界門檻附近掃過去（含第五輪的反例：手動 9.68 公尺、誤差 30.49 公尺離 30.31 公尺）
  for (const acc of [undefined, 9.99, 10, 12.3, 30.49, 100]) {
    const limit = Math.max(acc ?? 0, EDGE_MIN_M);
    for (let d = limit - 1.6; d <= limit; d += 0.013) for (const dy of [0, 0.0000031, 0.0000049]) {
      const lng = 121.05 - d / mPerDeg, la = lat + dy;
      if (judge([lng, la], F, ['ok'], acc ?? 0).light !== 'red') continue;
      for (const first of [v12(la, lng, acc), '位置：' + whereText(la, lng, acc)]) {
        let line = first;
        for (let round = 1; round <= 3; round++) {   // 貼回 → 再複製 → 再貼回 …
          const { go } = searchPlan(line);
          assert.ok(go, line);
          assert.equal(judge([go.lng, go.lat], F, ['ok'], edge(go)).light, 'red', `${first} 第 ${round} 次貼回`);
          const next = '位置：' + whereText(go.lat, go.lng, go.accuracy, go.digits);
          if (round > 1) assert.equal(next, line, '反覆貼不會一直變');
          line = next; checked++;
        }
      }
    }
  }
  assert.ok(checked > 500, `掃了 ${checked} 次`);
  assert.equal(whereText(24.05, 121.0495, 12.3), '24.050000, 121.049500（定位誤差約 13 公尺）');
});
