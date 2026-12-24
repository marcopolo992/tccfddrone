// node --test tests/logic.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { activeVersion, freshness, judge, twDate } from '../web/logic.js';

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
