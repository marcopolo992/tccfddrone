// 判斷邏輯（不碰畫面，方便測試）
const DAY = 86400000;
export const CHECK_WARN_DAYS = 3;   // 超過幾天沒檢查就提醒
export const CHECK_BAD_DAYS = 28;   // 超過一個飛航指南改版週期，就不能再當準
export const NEAR_M = 500;          // 離禁區多近要提醒

export const twDate = (now = new Date()) => new Date(now.getTime() + 8 * 3600000).toISOString().slice(0, 10);

// 今天該用哪一版：已生效的裡面最新的
export function activeVersion(src, today) {
  return (src?.versions ?? []).filter(v => v.effective <= today).at(-1) ?? null;
}

// 圖資還能不能信：level = ok / warn / bad
export function freshness(src, now = new Date(), { warn = CHECK_WARN_DAYS, bad = CHECK_BAD_DAYS } = {}) {
  const today = twDate(now), active = activeVersion(src, today);
  if (!active) return { level: 'bad', active: null, text: '還沒有可用的圖資' };
  const missed = (src.announced ?? []).filter(a => a.effective <= today && a.effective > active.effective).at(-1);
  if (missed) return { level: 'bad', active, text: `${missed.effective} 的新版已經生效，但還沒更新到` };
  const days = src.last_ok ? (now - new Date(src.last_ok)) / DAY : Infinity;
  if (Number.isNaN(days)) return { level: 'bad', active, text: '看不懂上次檢查的時間' };
  if (days < -1) return { level: 'warn', active, text: '上次檢查的時間比現在還晚，手機時間可能不對' };
  if (days > bad) return { level: 'bad', active, text: `超過 ${bad} 天沒有成功檢查，可能已經過期` };
  if (days > warn) return { level: 'warn', active, text: `已經 ${Math.floor(days)} 天沒有成功檢查` };
  if (src.error) return { level: 'warn', active, text: '最近一次檢查沒成功，先用手上這版' };
  return { level: 'ok', active, text: '目前最新' };
}

const rad = d => d * Math.PI / 180;

function inRing([x, y], ring) {
  let hit = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) hit = !hit;
  }
  return hit;
}

// 點到邊界的距離（公尺）；範圍小，用平面近似就夠
function ringDistance([x, y], ring) {
  const kx = 111320 * Math.cos(rad(y)), ky = 110574;
  let best = Infinity;
  for (let i = 1; i < ring.length; i++) {
    const ax = (ring[i - 1][0] - x) * kx, ay = (ring[i - 1][1] - y) * ky;
    const dx = (ring[i][0] - x) * kx - ax, dy = (ring[i][1] - y) * ky - ay;
    const t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (dx * dx + dy * dy || 1)));
    best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
  }
  return best;
}

// 一塊範圍可能分成好幾片，中間也可能挖洞
const pieces = g => g.type === 'MultiPolygon' ? g.coordinates : [g.coordinates];
export const inside = (pt, g) => pieces(g).some(([outer, ...holes]) => inRing(pt, outer) && !holes.some(h => inRing(pt, h)));
export const edgeDistance = (pt, g) => Math.min(...pieces(g).flat().map(r => ringDistance(pt, r)));

// 每塊範圍的外框，先用它把遠的排掉，五千多塊也算得快
const boxes = new WeakMap();
function bbox(g) {
  let b = boxes.get(g);
  if (!b) {
    b = [Infinity, Infinity, -Infinity, -Infinity];
    for (const [x, y] of pieces(g).flat(2)) b = [Math.min(b[0], x), Math.min(b[1], y), Math.max(b[2], x), Math.max(b[3], y)];
    boxes.set(g, b);
  }
  return b;
}
const farFrom = ([x, y], g, m) => {
  const [x0, y0, x1, y1] = bbox(g), dx = m / (111320 * Math.cos(rad(y))), dy = m / 110574;
  return x < x0 - dx || x > x1 + dx || y < y0 - dy || y > y1 + dy;
};

// 兩點距離（公尺）
export const between = (a, b) => Math.hypot((a.lng - b.lng) * 111320 * Math.cos(rad(a.lat)), (a.lat - b.lat) * 110574);

// 使用者貼上的座標：24.13, 121.27 或 121.27 24.13 都認得；不是座標就回傳 null
export function parseCoords(text) {
  const m = text.trim().match(/^\(?\s*(-?\d{1,3}(?:\.\d+)?)\s*°?\s*[NE]?\s*[,，、\s]\s*(-?\d{1,3}(?:\.\d+)?)\s*°?\s*[NE]?\s*\)?$/i);
  if (!m) return null;
  const [a, b] = [+m[1], +m[2]], ok = (lat, lng) => lat >= 10 && lat <= 27 && lng >= 114 && lng <= 123;
  return ok(a, b) ? { lat: a, lng: b } : ok(b, a) ? { lat: b, lng: a } : null;
}

// 要塞堡壘：第二區外緣最遠是 600 + 4000 公尺（要塞堡壘地帶法第 3 條）
export const FORT_M = 4600;

// 從地面起算、而且是紅區（禁止）的才擋；黃區是有條件、國家公園是要另外申請
export const blocks = f => ['SFC', 'GND'].includes(f.properties.lower) && f.properties.color !== 'yellow' && f.properties.kind !== 'park';

// 定位點離邊界這麼近，就當成已經在裡面（手機定位有誤差，邊界線上也算不準）
export const EDGE_MIN_M = 10;

// 不亮綠燈：警特報還沒接，最後一定要人看過官方圖台
// 還沒開始的短期活動（跨年、升旗）放在 soon，不算在 hits
// edge：人不在範圍裡，但定位誤差碰得到；碰到紅區一樣亮紅燈
// freshLevels 是空的（圖資還沒讀完）也當成不能當準
export function judge(pt, features, freshLevels, accuracy = 0, today = twDate()) {
  const hits = [], near = [], soon = [];
  for (const f of features) {
    if (farFrom(pt, f.geometry, NEAR_M + accuracy + 50)) continue;
    if (inside(pt, f.geometry)) (f.properties.start > today ? soon : hits).push(f);
    else {
      const d = edgeDistance(pt, f.geometry);
      if (d <= NEAR_M + accuracy) near.push({ f, d });
    }
  }
  near.sort((a, b) => a.d - b.d);
  const edge = near.filter(n => n.d <= Math.max(accuracy, EDGE_MIN_M) && !(n.f.properties.start > today)).map(n => n.f);
  const stale = !freshLevels.length || freshLevels.includes('bad');
  const red = hits.some(blocks) || edge.some(blocks);
  return { light: red ? 'red' : 'yellow', hits: hits.sort((a, b) => blocks(b) - blocks(a)), edge: edge.sort((a, b) => blocks(b) - blocks(a)), near, soon, stale };
}

// ---------- 日出日落（自己算，離線也有；跟官方時刻差一分鐘左右） ----------
export const DUSK_WARN_MIN = 60;    // 日落前多久開始提醒

export function sunTimes(day, lat, lng) {
  const n = Date.parse(day + 'T00:00:00Z') / DAY - 10957, J = n - lng / 360 + 0.0008;
  const M = rad((357.5291 + 0.98560028 * J) % 360);
  const L = M + rad(1.9148 * Math.sin(M) + 0.02 * Math.sin(2 * M) + 0.0003 * Math.sin(3 * M) + 180 + 102.9372);
  const noon = 946728000000 + (J + 0.0053 * Math.sin(M) - 0.0069 * Math.sin(2 * L)) * DAY;
  const sinD = Math.sin(L) * Math.sin(rad(23.44));
  const half = Math.acos((Math.sin(rad(-0.833)) - Math.sin(rad(lat)) * sinD) / (Math.cos(rad(lat)) * Math.cos(Math.asin(sinD)))) / (2 * Math.PI) * DAY;
  return { rise: new Date(noon - half), set: new Date(noon + half) };
}

// level：red = 日落後到日出前，yellow = 快日落，ok = 白天
export function daylight(lat, lng, now = new Date()) {
  const { rise, set } = sunTimes(twDate(now), lat, lng);
  const next = sunTimes(twDate(new Date(now.getTime() + DAY)), lat, lng).rise;
  const left = Math.floor((set - now) / 60000);
  const level = now < rise || now >= set ? 'red' : left <= DUSK_WARN_MIN ? 'yellow' : 'ok';
  return { level, rise, set, left, nextRise: now < rise ? rise : next };
}

// ---------- 風和雨 ----------
export const LOOK_AHEAD_H = 2;      // 這趟飛行要看多遠：現在到兩小時後
export const LATER_H = 12;          // 更晚的變化也先提醒
export const WX_WARN_MIN = 60;      // 氣象抓下來超過多久算舊
export const WX_BAD_MIN = 180;      // 超過多久就不能當準

// 地面陣風、80 公尺、120 公尺高的風，取最大的那個
export function worstWind(r) {
  return [['gust', r.gust], ['wind10', r.wind10], ['wind80', r.wind80], ['wind120', r.wind120]]
    .filter(([, v]) => Number.isFinite(v)).reduce((a, [at, v]) => v > a.v ? { at, v } : a, { at: null, v: -1 });
}
export const windLevel = (v, limit) => v >= limit ? 'red' : v >= limit * 2 / 3 ? 'yellow' : 'ok';

// level：red = 風超過上限；yellow = 風偏大，或資料缺、太舊；ok = 風沒問題
export function judgeWeather(wx, limit, now = new Date()) {
  if (!wx?.hours) return { level: 'yellow', known: false, why: 'none' };
  const s = now / 1000, age = (now - new Date(wx.fetched)) / 60000;
  // 每一列的陣風和雨量是「到那個整點為止的一小時」
  // 只要那一小時有一部分落在接下來兩小時內就算進來（9:30 查，11–12 點那列也要看）
  const inSoon = r => r.t > s && r.t - 3600 < s + LOOK_AHEAD_H * 3600;
  const soon = wx.hours.filter(inSoon);
  const later = wx.hours.filter(r => r.t > s && !inSoon(r) && r.t <= s + LATER_H * 3600);
  const recent = wx.now && Math.abs(s - wx.now.t) < 3600 ? [wx.now] : [];
  const peak = [...recent, ...soon].map(worstWind).reduce((a, b) => b.v > a.v ? b : a, { at: null, v: -1 });
  const full = soon.length >= LOOK_AHEAD_H && soon.every(r => [r.gust, r.wind80, r.wind120].every(Number.isFinite));
  const wind = peak.v < 0 ? 'ok' : windLevel(peak.v, limit);
  const why = !full ? 'gap' : age > WX_BAD_MIN || age < -10 ? 'old' : null;
  const sum = (k, f) => soon.reduce((a, r) => f(a, Number.isFinite(r[k]) ? r[k] : 0), 0);
  const vis = Math.min(...soon.map(r => r.vis ?? Infinity));
  const order = { ok: 0, yellow: 1, red: 2 };
  return {
    level: wind === 'red' ? 'red' : why || age > WX_WARN_MIN ? 'yellow' : wind,
    known: !why, why, wind, peak, age,
    rain: sum('rain', (a, b) => a + b), pop: sum('pop', Math.max), thunder: soon.some(r => r.code >= 95),
    vis: Number.isFinite(vis) ? vis : null,
    // 之後第一個比現在更糟的時段
    later: later.map(r => ({ t: r.t, ...worstWind(r) })).map(r => ({ ...r, level: windLevel(r.v, limit) }))
      .find(r => order[r.level] > order[wind]) ?? null,
  };
}

// 三種結果合在一起取最嚴的；這裡永遠不會給綠燈
export const overall = (...levels) => levels.includes('red') ? 'red' : 'yellow';

// ---------- 氣象：手機直接問 Open-Meteo（免費版限非商業用途，CC BY 4.0） ----------
const WX = { gust: 'wind_gusts_10m', wind10: 'wind_speed_10m', wind80: 'wind_speed_80m', wind120: 'wind_speed_120m',
  dir: 'wind_direction_10m', rain: 'precipitation', pop: 'precipitation_probability', code: 'weather_code',
  vis: 'visibility', temp: 'temperature_2m' };
const WX_NOW = ['gust', 'wind10', 'dir', 'rain', 'code', 'temp'];

// 座標只送到小數兩位（約 1 公里）：預報本來就沒那麼細，也不必把確切起飛點交出去
export function weatherURL(lat, lng) {
  if (!(Number.isFinite(lat) && Number.isFinite(lng) && lat >= 10 && lat <= 27 && lng >= 114 && lng <= 123)) return null;
  return 'https://api.open-meteo.com/v1/forecast?' + new URLSearchParams({
    latitude: lat.toFixed(2), longitude: lng.toFixed(2), timezone: 'Asia/Taipei', timeformat: 'unixtime',
    wind_speed_unit: 'ms', forecast_days: 3, current: WX_NOW.map(k => WX[k]).join(','), hourly: Object.values(WX).join(',') });
}

const num = v => typeof v === 'number' && Number.isFinite(v) ? v : null;

// 單位不對或整份缺風的資料寧可不要；單一格沒數字就留 null，畫面會說「沒有資料」
// fetched：真正抓下來的時間（離線時拿出存著的那份，才不會被當成新的）
export function tidyWeather(raw, now = Date.now(), fetched = now) {
  const u = raw?.hourly_units ?? {}, h = raw?.hourly ?? {};
  if (['gust', 'wind10', 'wind80', 'wind120'].some(k => u[WX[k]] !== 'm/s') || raw?.current_units?.[WX.gust] !== 'm/s') throw new Error('風速單位不對');
  const rows = (h.time ?? []).map((t, i) => ({ t, ...Object.fromEntries(Object.entries(WX).map(([k, v]) => [k, num(h[v]?.[i])])) }))
    .filter(r => r.t > now / 1000 - 3600).slice(0, 26);
  if (rows.length < 12 || rows.every(r => r.gust === null)) throw new Error('預報不完整');
  const cur = raw.current ?? {};
  return { fetched: new Date(fetched).toISOString(), now: { t: cur.time, ...Object.fromEntries(WX_NOW.map(k => [k, num(cur[WX[k]])])) }, hours: rows };
}

// ---------- 地名：手機直接問 OpenStreetMap 的 Nominatim（規定一秒最多一次、註明出處） ----------
export const searchText = text => text.split(/\s+/).filter(Boolean).join(' ').slice(0, 80);
export const searchURL = text => 'https://nominatim.openstreetmap.org/search?' +
  new URLSearchParams({ q: searchText(text), format: 'jsonv2', limit: 6, countrycodes: 'tw', 'accept-language': 'zh-TW' });
export const placeRows = rows => (Array.isArray(rows) ? rows : [])
  .map(r => ({ name: r.name || String(r.display_name ?? '').split(',')[0], where: r.display_name ?? '', lat: +r.lat, lng: +r.lon }))
  .filter(r => Number.isFinite(r.lat) && Number.isFinite(r.lng));
