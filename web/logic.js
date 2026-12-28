// 判斷邏輯（不碰畫面，方便測試）
const DAY = 86400000;
export const CHECK_WARN_DAYS = 3;   // 超過幾天沒檢查就提醒
export const CHECK_BAD_DAYS = 28;   // 超過一個飛航指南改版週期，就不能再當準
export const NEAR_M = 500;          // 離禁區多近要提醒

export const twDate = (now = new Date()) => new Date(now.getTime() + 8 * 3600000).toISOString().slice(0, 10);

// 今天該用哪一版：已生效的裡面最新的（沒通過檢查、暫停使用的不算）
export function activeVersion(src, today) {
  return (src?.versions ?? []).filter(v => v.effective <= today && !v.blocked).at(-1) ?? null;
}

// 圖資還能不能信：level = ok / warn / bad
export function freshness(src, now = new Date(), { warn = CHECK_WARN_DAYS, bad = CHECK_BAD_DAYS } = {}) {
  const today = twDate(now), active = activeVersion(src, today);
  if (!active) return { level: 'bad', active: null, text: '還沒有可用的圖資' };
  const missed = (src.announced ?? []).filter(a => a.effective <= today && a.effective > active.effective).at(-1);
  if (missed) return { level: 'bad', active, text: `${missed.effective} 的新版已經生效，但還沒更新到` };
  // 同一天官方又改了一次（編輯時間比手上這版晚），這次卻沒抓到：一樣不能當準
  // 舊清單的版本沒記編輯時間：改跟上次檢查成功的時間比（官方在那之後才改，手上這版一定沒有）
  const last = (src.announced ?? []).at(-1), base = active.edited ?? src.last_ok;
  if (last?.edited && base && Date.parse(last.edited) > Date.parse(base) && last.effective <= today)
    return { level: 'bad', active, text: `官方 ${last.edited.slice(5, 16).replace('T', ' ')} 又更新過，但還沒抓到` };
  const days = src.last_ok ? (now - new Date(src.last_ok)) / DAY : Infinity;
  if (Number.isNaN(days)) return { level: 'bad', active, text: '看不懂上次檢查的時間' };
  if (days < -2 / 24) return { level: 'warn', active, text: '上次檢查的時間比現在還晚，手機時間可能不對' };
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

// 使用者貼上的座標：24.13, 121.27、121.27 24.13、N24.13 E121.27、24.13N 121.27E、24°07'48"N 121°16'12"E、
// 北緯24.13 東經121.27、24.13° 121.27° 都認得。方位字母要嘛都寫在數字前面、要嘛都寫在後面
// 不是座標、方位寫錯（南緯、西經）、分秒超過 60、或不在臺灣附近就回傳 null
const NUM = String.raw`(\d{1,3}(?:\.\d+)?)(?:\s*°\s*(\d{1,2}(?:\.\d+)?)\s*'(?:\s*(\d{1,2}(?:\.\d+)?)(?!\d)\s*"?)?)?\s*°?`;
const STYLE = { pre: new RegExp(String.raw`([NSEW])\s*` + NUM, 'gi'), post: new RegExp(NUM + String.raw`\s*([NSEW])`, 'gi'), bare: new RegExp(NUM, 'g') };
// 外層的括號、引號、句尾標點先拿掉：(N24.137, E121.276)、[121.276,24.137]、24.137,121.276。
const tidyCoords = text => text.normalize('NFKC').replace(/[()[\]{}【】「」『』〔〕<>]/g, ' ').replace(/[。.,;、\s]+$/, '').trim()
  .replace(/北緯/g, 'N').replace(/南緯/g, 'S').replace(/東經/g, 'E').replace(/西經/g, 'W')
  .replace(/[度]/g, '°').replace(/[′’分]/g, "'").replace(/[″”秒]|''/g, '"');
export function parseCoords(text) {
  const t = tidyCoords(text);
  if (/\d\s*\+\s*\d/.test(t)) return null;   // 24+121 是道路里程的寫法，不是座標（+ 只能放在數字前面當正號）
  const style = /^[NSEW]/i.test(t) ? 'pre' : /[NSEW]$/i.test(t) ? 'post' : /[NSEW]/i.test(t) ? null : 'bare';
  if (!style) return null;
  const re = STYLE[style], parts = [...t.matchAll(re)];
  if (parts.length !== 2 || t.replace(re, '').replace(/[\s,;、()+]/g, '')) return null;
  // 沒有方位字母時，兩個數字中間一定要有分隔（12124.137 不是 121, 24.137）
  if (style === 'bare' && parts[1].index === parts[0].index + parts[0][0].length && !/[\s°]$/.test(parts[0][0])) return null;
  // 沒有方位字母時，兩個數字要嘛都有度數符號、要嘛都沒有（121°24.137 是只貼了一半的度分，不是 24.137, 121）
  if (style === 'bare' && parts[0][0].includes('°') !== parts[1][0].includes('°')) return null;
  const val = m => {
    const [h = '', d, mi, sec] = style === 'pre' ? [m[1], m[2], m[3], m[4]] : style === 'post' ? [m[4], m[1], m[2], m[3]] : ['', m[1], m[2], m[3]];
    // 度分秒：分、秒要小於 60，前一格有小數就不能再接下一格
    if (mi != null && (+mi >= 60 || d.includes('.'))) return null;
    if (sec != null && (+sec >= 60 || mi.includes('.'))) return null;
    const H = h.toUpperCase(), v = +d + (+mi || 0) / 60 + (+sec || 0) / 3600;
    return { v: H === 'S' || H === 'W' ? -v : v, h: H === 'N' || H === 'S' ? 'lat' : H ? 'lng' : null };
  };
  let [a, b] = parts.map(val);
  if (!a || !b) return null;
  if (a.h === 'lng' || b.h === 'lat') [a, b] = [b, a];
  if ((a.h && a.h !== 'lat') || (b.h && b.h !== 'lng')) return null;
  const ok = (lat, lng) => lat >= 10 && lat <= 27 && lng >= 114 && lng <= 123;
  const r = v => Math.round(v * 1e6) / 1e6;
  if (ok(a.v, b.v)) return { lat: r(a.v), lng: r(b.v) };
  return !a.h && !b.h && ok(b.v, a.v) ? { lat: r(b.v), lng: r(a.v) } : null;
}

// 看起來像座標（只有數字、方位、度分秒符號和分隔符號），就算看不懂也不要拿去外部地名搜尋
// 兩組以上的數字、帶小數點的數字、或方位字母緊貼著數字（N24.1、24.1N）都算
export function looksLikeCoords(text) {
  const t = tidyCoords(text);
  return /^[\s\d.,;:、()°'"NSEW+\-/]+$/i.test(t) && /\d/.test(t)
    && ((t.match(/\d+(?:\.\d+)?/g) ?? []).length >= 2 || /\d\.\d/.test(t) || /[NSEW]\s*\d|\d\s*°?\s*[NSEW]/i.test(t));
}

// 檢查摘要的位置那一行。座標六位小數、定位誤差無條件進位，貼回搜尋框時 searchPlan 認得。
// 從舊版（v12 以前：五位小數、誤差四捨五入）摘要貼回來的位置，再複製時照樣寫五位（digits = 5），下一個人貼回來才知道要用舊版的 pad
export const whereText = (lat, lng, accuracy, digits = 6) => `${lat.toFixed(digits)}, ${lng.toFixed(digits)}` + (accuracy ? `（定位誤差約 ${Math.ceil(accuracy)} 公尺）` : '（手動選的位置）');

// 搜尋框的字怎麼處理。只有兩種會直接定位：
// 1. 整段就是座標（parseCoords 看得懂），前面可以加「位置：」「座標：」這類標籤；
// 2. 這個 App 檢查摘要的位置那一行：定位誤差一起帶回來，另外多一點「pad」補座標四捨五入的誤差，
//    離邊界多近才不會比原本寬鬆。pad 不寫回摘要，所以反覆複製貼上也不會越加越大。
// 其他的只要有一點像座標，就留在手機裡（不送去外部地名搜尋，免得把精確位置送出去），也不自己挑數字去定位。
const LABEL = /^(?:位置|座標|坐標|起飛點)\s*:?\s*/;
const OWN = /^(\d{1,2}\.(\d{5,6})), (\d{3}\.(\d{5,6}))\((?:手動選的位置|定位誤差約 (\d{1,5}) 公尺)\)$/;
const clean = text => String(text).normalize('NFKC').replace(/\p{Cf}/gu, '').trim();   // 零寬空白這類看不見的字拿掉
export function searchPlan(text) {
  const t = clean(text), bare = t.replace(LABEL, '');
  const at = parseCoords(t) ?? (bare !== t ? parseCoords(bare) : null);
  if (at) return { go: at };
  const own = bare.match(OWN), here = own && parseCoords(`${own[1]}, ${own[3]}`);
  // 六位小數最多差約 0.08 公尺 → pad 0.1；五位小數（舊版）座標最多差約 0.75 公尺、誤差四捨五入最多少 0.5 公尺 → pad 1.5
  const old = own?.[2].length === 5 || own?.[4].length === 5;
  if (here) return { go: { ...here, ...(own[5] ? { accuracy: +own[5] } : {}), pad: old ? 1.5 : 0.1, digits: old ? 5 : 6 } };
  return mayBeCoords(t) || mayBeCoords(bare) || (bare !== t && (bare.match(/\d+/g) ?? []).length >= 2) ? { block: true } : { send: true };
}
// 有沒有一點像座標。道路里程（24.137 公里、121.276K）、「85°C」、門牌（3段99號12樓）、開頭的郵遞區號先拿掉，不算。
const MILE = /\d+(?:\.\d+)?\s*(?:公里|km|k)(?![a-z])/gi, TEMP = /\d+\s*(?:°|度)\s*C(?![a-z])/gi;
const ADDR = /\d+(?=\s*[段巷弄號樓之室鄰])/g, ZIP = /^\d{3,6}\s*(?=\S{0,4}?[縣市])/;
const PLUS = /(?:^|[^0-9a-z])[2-9cfghjmpqrvwx]{4,8}\+[2-9cfghjmpqrvwx]{2,3}(?![0-9a-z])/i;   // Google 的 Plus Code（7QP347PG+RC）
export function mayBeCoords(text) {
  const t = clean(text);
  if (/:\/\/|%[0-9a-f]{2}/i.test(t) || PLUS.test(t)) return true;   // 網址、編碼過的字、Plus Code
  if (!/\d/.test(t)) return false;                                 // 沒有數字就不會有座標（「經緯科技」照常搜尋）
  if (looksLikeCoords(t)) return true;
  if (/座標|坐標|經緯|經度|緯度|北緯|南緯|東經|西經|TWD|WGS|\b(?:lat|lng|lon)\b/i.test(t)) return true;
  const s = t.replace(MILE, ' ').replace(TEMP, ' ').replace(ZIP, ' ').replace(ADDR, ' ');
  return /\d\s*[.。·・･]\s*\d/.test(s)                             // 小數（句號、中間點當小數點也算）
    || /\d\s*[,，、]\s*\d{3,}/.test(s)                             // 24,13700、24、13700
    || /\d{6,}/.test(s) || /\d{1,3}\s+\d{4,}/.test(s)              // 一長串數字（度分秒連寫、TWD97、24 13700）
    || /\d\s*(?:°|度|′|″|')/.test(s)                               // 度分秒符號
    || /(?:^|[^a-z])[NSEW]\s*\d{2}|\d{2}\s*[NSEW](?![a-z])/i.test(s) // 方位字母貼著數字（S1 出口不算）
    || (s.match(/\d+/g) ?? []).length >= 5;                        // 很多組數字（24 08 13 121 16 34）
}

// 圖資裡的一筆是不是正常的範圍：Polygon／MultiPolygon、每一圈至少四個點、都是數字、頭尾相接；
// 種類要認得、有名稱代號、高度下限寫法正確（"SFC " 多一個空白，紅區就會被當成不是從地面起算）
const KINDS = ['prohibited', 'restricted', 'danger', 'airport', 'airport200', 'heliport', 'park', 'county', 'port'];
const LOWER = /^(SFC|GND|FL ?\d+|\d+ ?FT( (AMSL|AGL))?)$/;
const ringOK = r => Array.isArray(r) && r.length >= 4 && r.every(c => Array.isArray(c) && c.length >= 2 && Number.isFinite(c[0]) && Number.isFinite(c[1]))
  && r[0][0] === r.at(-1)[0] && r[0][1] === r.at(-1)[1];
// effective（限航區）：每筆的生效日要跟清單上這一版的一樣，不然就是拿錯檔
export function goodFeature(f, effective) {
  const g = f?.geometry, p = f?.properties;
  if (!p || !KINDS.includes(p.kind) || typeof p.id !== 'string' || !p.id.trim() || typeof p.lower !== 'string' || !LOWER.test(p.lower)
    || (effective !== undefined && p.effective !== effective)
    || !/^(Multi)?Polygon$/.test(g?.type) || !Array.isArray(g.coordinates)) return false;
  const polys = g.type === 'Polygon' ? [g.coordinates] : g.coordinates;
  return polys.length > 0 && polys.every(poly => Array.isArray(poly) && poly.length > 0 && poly.every(ringOK));
}

// 檔案位元組的 SHA-256（十六進位），跟發布時清單上寫的 file_sha 比對
export async function sha256hex(bytes) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(x => x.toString(16).padStart(2, '0')).join('');
}

// 電話按鈕：「02-1234-5678 分機12」撥主號碼，等接通再自動按分機（逗號是停頓）；分機不能黏在主號碼後面
export function telHref(text) {
  const [main, ext] = String(text).split(/\s*(?:#|＃|轉|分機|ext\.?)\s*/i);
  const digits = s => (s ?? '').normalize('NFKC').replace(/\D/g, '');
  return digits(main) ? 'tel:' + digits(main) + (digits(ext) ? ',' + digits(ext) : '') : null;
}

// 要塞堡壘：第二區外緣最遠是 600 + 4000 公尺（要塞堡壘地帶法第 3 條）
export const FORT_M = 4600;

// 從地面起算：SFC、GND，還有「0 FT」「0FT AGL」這種從零呎開始的寫法
export const fromGround = lower => /^(SFC|GND|0+ ?FT( (AMSL|AGL))?)$/.test(lower ?? '');
// 從地面起算、而且是紅區（禁止）的才擋；黃區是有條件、國家公園是要另外申請
export const blocks = f => fromGround(f.properties.lower) && f.properties.color !== 'yellow' && f.properties.kind !== 'park';

// 定位點離邊界這麼近，就當成已經在裡面（手機定位有誤差，邊界線上也算不準）
export const EDGE_MIN_M = 10;

// 不亮綠燈：警特報還沒接，最後一定要人看過官方圖台
// 還沒開始的短期活動（跨年、升旗）放在 soon，不算在 hits
// edge：人不在範圍裡，但定位誤差碰得到；碰到紅區一樣亮紅燈
// freshLevels 是空的（圖資還沒讀完）也當成不能當準
// reach：作業範圍，起飛點附近多遠內的要列在 near（只是提醒，不影響燈號）
export function judge(pt, features, freshLevels, accuracy = 0, today = twDate(), reach = NEAR_M) {
  const hits = [], near = [], soon = [], close = [], edgeM = Math.max(accuracy, EDGE_MIN_M);
  for (const f of features) {
    if (farFrom(pt, f.geometry, Math.max(reach + accuracy, edgeM) + 50)) continue;
    if (inside(pt, f.geometry)) (f.properties.start > today ? soon : hits).push(f);
    else if (!(f.properties.start > today)) {   // 還沒開始的活動不算「旁邊」，等到日子再說
      const d = edgeDistance(pt, f.geometry);
      if (d <= edgeM) close.push({ f, d });
      if (d <= reach + accuracy) near.push({ f, d });
    }
  }
  near.sort((a, b) => a.d - b.d);
  const edge = close.sort((a, b) => a.d - b.d).map(n => n.f);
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
  // 接下來每一個整點都要剛好有一列、數字齊全；缺一小時或重複都當成資料不完整
  const want = [];
  for (let t = Math.floor(s / 3600) * 3600 + 3600; inSoon({ t }); t += 3600) want.push(t);
  const full = soon.length === want.length && want.every(t => soon.filter(r => r.t === t).length === 1)
    && soon.every(r => [r.gust, r.wind80, r.wind120].every(Number.isFinite));
  const wind = peak.v < 0 ? 'ok' : windLevel(peak.v, limit);
  const why = !full ? 'gap' : age > WX_BAD_MIN || age < -10 ? 'old' : null;
  const sum = (k, f) => soon.reduce((a, r) => f(a, Number.isFinite(r[k]) ? r[k] : 0), 0);
  const pops = soon.map(r => r.pop).filter(Number.isFinite);
  const vis = Math.min(...soon.map(r => r.vis ?? Infinity));
  const order = { ok: 0, yellow: 1, red: 2 };
  return {
    level: wind === 'red' ? 'red' : why || age > WX_WARN_MIN ? 'yellow' : wind,
    known: !why, why, wind, peak, age,
    // 現在正在下的雨、正在打的雷也算（預報從下一個整點才開始）；降雨機率沒資料就是 null，不當成 0%
    rain: sum('rain', (a, b) => a + b) + (Number.isFinite(recent[0]?.rain) ? recent[0].rain : 0),
    pop: pops.length ? Math.max(...pops) : null, thunder: [...recent, ...soon].some(r => r.code >= 95),
    vis: Number.isFinite(vis) ? vis : null,
    // 之後第一個比現在更糟的時段
    later: later.map(r => ({ t: r.t, ...worstWind(r) })).map(r => ({ ...r, level: windLevel(r.v, limit) }))
      .find(r => order[r.level] > order[wind]) ?? null,
  };
}

// 判斷卡最上面的狀態和標題：先講最要緊的那一件事
// tag：stop = 暫勿起飛、data = 資料不足、limits = 有限制要先確認、check = 沒發現限制但還要人工確認
export const TAGS = { stop: '⛔ 暫勿起飛', data: '⚠️ 資料不足，先別起飛', limits: '⚠️ 有限制，先確認再飛', check: '⚠️ 初步檢查完成，還要人工確認' };
export function headline({ v, w, sun, ready = true, warned = false, fort = false }) {
  const near = v.near.some(n => n.f.properties.kind !== 'park');
  const AIP = ['prohibited', 'restricted', 'danger'];
  const pick = (tag, heading) => ({ tag, heading, light: tag === 'stop' ? 'red' : 'yellow' });
  if (v.light === 'red') return pick('stop', v.hits.some(blocks) ? '這裡不能直接飛' : '你在禁飛範圍的邊界上，當成在裡面');
  if (sun.level === 'red') return pick('stop', '現在天黑，不能飛');
  if (w.wind === 'red') return pick('stop', '風太大，現在別飛');
  if (!ready) return pick('data', '空域圖資讀取中，先別起飛');
  if (v.stale) return pick('data', '圖資不能當準，先別靠這個結果');
  if (w.thunder) return pick('limits', '兩小時內可能有雷雨，先確認天候');
  if (v.edge.length) return pick('limits', '你在管制範圍的邊界上');
  if (v.hits.length) return pick('limits', v.hits.some(f => f.properties.kind === 'airport200' || (AIP.includes(f.properties.kind) && !blocks(f))) ? '這裡有高度限制'
    : v.hits.some(f => f.properties.kind !== 'park') ? '這裡有條件限制，先照規定申請' : '在國家公園裡，要另外申請');
  if (w.vis != null && w.vis < 1000) return pick('limits', '能見度差，要一直看得到飛機才能飛');
  if (near) return pick('limits', '旁邊就是管制範圍，別飛過去');
  if (v.soon.length) return pick('limits', '這裡之後會禁飛，注意日期');
  if (warned) return pick('data', '圖資最近沒更新成功，要對官方圖台');
  if (!w.known) return pick('data', w.why === 'none' ? '氣象還沒讀到' : '氣象資料不完整');
  if (w.wind === 'yellow') return pick('limits', '風偏大，要小心');
  if (w.rain >= 0.1 || w.pop >= 50) return pick('limits', '可能下雨，機器不能淋雨就先別飛');
  if (sun.level === 'yellow') return pick('limits', '快日落了，要在日落前降落');
  if (fort) return pick('limits', '附近有要塞堡壘，拍攝前先確認');
  return pick('check', '起飛點沒碰到已知的管制範圍');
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
