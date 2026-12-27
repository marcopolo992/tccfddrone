import { between, blocks, daylight, FORT_M, freshness, judge, judgeWeather, LATER_H, overall, parseCoords, placeRows, searchText, searchURL, tidyWeather, twDate, weatherURL, windLevel, worstWind, WX_WARN_MIN } from './logic.js';

const $ = id => document.getElementById(id);
const el = (tag, text, attrs = {}) => { const e = document.createElement(tag); e.textContent = text ?? ''; Object.assign(e, attrs); return e; };
const LABEL = { zones: '禁飛區、機場、商港、國家公園', restricted: '限航區' };
const DATEWORD = { zones: '官方圖台更新', restricted: '生效' };
// 縣市的短期禁飛（跨年、活動）常常變，太久沒更新就不能當準；限航區照飛航指南週期
const LIMITS = { zones: { warn: 2, bad: 7 }, restricted: {} };
const NPS = 'https://www.nps.gov.tw/';
const OFFICIAL = 'https://dronegis.caa.gov.tw/portal/apps/webappviewer/index.html?id=807bd21438ba4208b4a7e28569fe41aa';

// ready：兩種空域圖資都讀過一遍了（成功或失敗都算），在那之前不下任何空域結論
let status = null, state = { fresh: {}, features: [], ready: false }, here = null, today = twDate(), reloadNote = '';
let map = null, zones = null, pin = null, paper = null;

const when = iso => iso ? new Date(iso).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) : '還沒有';

async function getJSON(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url} ${r.status}`);
  return [await r.json(), r.headers.get('X-Offline') === '1'];
}

// ---- 讀圖資 ----
async function load() {
  let offline = false;
  try { [status, offline] = await getJSON('data/status.json'); reloadNote = ''; }
  catch { reloadNote = status ? '剛剛重讀圖資沒成功，先用之前讀到的版本（日期見下方）。' : '讀不到圖資。第一次使用要先連上網路。'; }
  await apply(offline);
}

// 國家公園和要塞堡壘很少變動，跟著程式一起放，不用每天檢查
let parks = null, forts = null;
async function loadFixed() {
  const one = async f => { try { return (await getJSON(f))[0]; } catch { return null; } };
  parks ??= (await one('parks.geojson'))?.features ?? null; forts ??= await one('forts.json');
}

let round = 0;
async function apply(offline) {
  // 可能同時有兩次重讀，先各自算好，只讓最後一次上畫面
  const mine = ++round, fresh = {}, features = [];
  await loadFixed();
  for (const key of Object.keys(LABEL)) {
    const src = status?.sources?.[key];
    fresh[key] = freshness(src, undefined, LIMITS[key]);
    // 連還沒生效的下一版也先抓，手機離線時到了生效日照樣能換版
    const files = (src?.versions ?? []).filter(v => v.effective >= (fresh[key].active?.effective ?? ''));
    await Promise.all(files.map(async v => {
      try {
        const [geo] = await getJSON('data/' + encodeURIComponent(v.file));
        // 筆數要跟清單上寫的一樣，少了就是檔案壞掉或沒下載完整
        if (!Array.isArray(geo?.features) || !geo.features.length || (v.count != null && geo.features.length !== v.count)) throw new Error('不完整');
        if (v === fresh[key].active) features.push(...geo.features);
      } catch {
        if (v === fresh[key].active) fresh[key] = { level: 'bad', active: null, text: '圖資檔讀不到或不完整' };
      }
    }));
  }
  // 民航局圖台的國家公園讀不到時，改用跟程式一起放的範圍檔
  if (!features.some(f => f.properties.kind === 'park')) features.push(...parks ?? []);
  if (mine !== round) return;
  today = twDate(); state = { fresh, features, ready: true };
  renderDates(offline); renderZones(); renderVerdict();
}

// ---- 圖資日期 ----
function renderDates(offline) {
  const { fresh } = state;
  const levels = Object.values(fresh).map(f => f.level);
  const worst = levels.includes('bad') ? 'bad' : levels.includes('warn') ? 'warn' : 'ok';
  const r = fresh.restricted.active?.effective, z = fresh.zones.active?.effective;
  $('stamp').dataset.level = worst;
  $('stamp').replaceChildren(...[{ ok: '圖資日期', warn: '圖資要注意', bad: '圖資不能當準' }[worst], `禁飛區 ${z ?? '沒有'}`, `限航區 ${r ?? '沒有'}`].map(t => el('span', t)));
  // 線上版由 GitHub 定時更新，沒有「立即檢查」
  $('refresh').hidden = !status || status.manual === false;
  if (reloadNote) $('sync').textContent = reloadNote;
  else if (status) $('sync').textContent = offline ? '現在離線，用的是這台裝置裡存的圖資。' : status.schedule ?? '每天自動檢查一次，有新版會自己換上。';

  $('sources').replaceChildren(...Object.keys(LABEL).map(key => {
    const src = status?.sources?.[key] ?? {}, f = fresh[key], box = el('div', '', { className: 'src' });
    box.append(el('h3', LABEL[key]));
    if (f.active) box.append(el('div', `${f.active.effective} ${DATEWORD[key]}`, { className: 'day' }));
    const s = el('div', f.text, { className: 'state' }); s.dataset.level = f.level; box.append(s);
    if (f.active?.amdt) box.append(el('p', `版次：${f.active.amdt}`));
    if (f.active?.changes?.length) box.append(el('p', `這版的變動：${f.active.changes.join('、')}`));
    for (const n of (src.announced ?? []).filter(x => x.effective > today)) {
      const got = src.versions.find(v => v.effective === n.effective);
      const diff = !got ? '還沒抓到' : got.changes?.length ? `會變動：${got.changes.join('、')}` : got.changes ? '內容跟這版一樣' : '已經先抓好';
      box.append(el('p', `下一版 ${n.effective} 生效，${diff}`));
    }
    if (key === 'zones') box.append(el('p', f.active ? `共 ${f.active.count} 塊。資料：交通部民用航空局無人機圖台（政府開放資料）。` : '還沒抓到，請看官方圖台。'));
    if (key === 'restricted') box.append(el('p', '用民航局飛航指南公布的範圍，比圖台上畫的細。'));
    if (src.log?.length) {
      const d = el('details');
      d.append(el('summary', '最近的變動'), ...src.log.slice(0, 10).map(x => el('p', `${x.date}：${x.changes.slice(0, 6).join('、')}${x.total > 6 ? `…共 ${x.total} 項` : ''}`)));
      box.append(d);
    }
    box.append(el('p', `上次檢查成功：${when(src.last_ok)}`));
    if (src.error) box.append(el('p', `最近一次（${when(src.last_try)}）沒成功：${src.error}`));
    return box;
  }));
  const k = el('div', '', { className: 'src' });
  k.append(el('h3', '要塞堡壘'), el('p', forts ? `${forts.points.length} 處。${forts.note}` : '清單讀不到，請自己確認附近有沒有要塞堡壘。'));
  k.append(el('p', '國家公園用民航局圖台的範圍；讀不到時改用內政部國家公園署的範圍檔' + (parks ? `（${parks.length} 座）。` : '。')));
  $('sources').append(k);
}

// ---- 燈號 ----
const KIND = { prohibited: '禁航區', restricted: '限航區', danger: '危險區', airport: '機場禁飛範圍', airport200: '機場外圍', heliport: '直升機場周圍', park: '國家公園', county: '縣市禁飛區', port: '商港' };
const AIP = ['prohibited', 'restricted', 'danger'];
const title = p => `${KIND[p.kind]}：${AIP.includes(p.kind) && p.name && p.id !== p.name ? `${p.id} ${p.name}` : p.name || p.id}`;
const span = p => p.start || p.end ? `${p.start ?? '（沒寫）'} 到 ${p.end ?? '沒有期限'}` : '';

// 每一區的官方備註：管制說明、有效期間、主管機關、會商機關、公務電話
function notes(p) {
  const d = el('details'), rows = [];
  if (p.remarks && p.remarks !== p.name) rows.push(el('p', p.remarks + (/UTC/.test(p.remarks) ? '\n（UTC 時間加 8 小時就是臺灣時間）' : '')));
  if (span(p)) rows.push(el('p', `有效期間：${span(p)}`));
  if (p.agency) rows.push(el('p', `主管機關：${p.agency}`));
  if (p.consult && p.consult !== p.agency) rows.push(el('p', `會商機關：${p.consult}`));
  if (p.phones?.length) {
    const t = el('p', '電話：');
    p.phones.forEach((n, i) => t.append(i ? '、' : '', el('a', n, { href: 'tel:' + n.replace(/[^\d#]/g, '').replace('#', ',') })));
    rows.push(t);
  }
  if (!rows.length) return null;
  d.append(el('summary', p.kind.startsWith('airport') || AIP.includes(p.kind) ? '管理單位和時段' : '官方說明、主管機關和電話'), ...rows);
  return d;
}

function reason(f) {
  const p = f.properties, li = el('li');
  if (p.kind === 'park') {
    const link = p.link || parks?.find(x => x.properties.name === p.name)?.properties.link || NPS;
    li.append(el('strong', `在${p.name}裡`), el('p', '空拍要另外向管理處申請，跟民航局的規定分開算。'), el('a', '到主管機關網站看怎麼申請', { href: link, target: '_blank', rel: 'noopener' }));
    return li;
  }
  li.append(el('strong', title(p)));
  li.append(el('p', p.kind === 'airport200' ? '離地 200 呎（約 60 公尺）以上禁飛。'
    : p.color === 'yellow' ? '有條件限制，照下面的官方說明做；看不懂就先打電話問主管機關。'
    : ['SFC', 'GND'].includes(p.lower) ? '從地面起就禁飛，沒核准不能飛。' : `管制從 ${p.lower} 開始，往上到 ${p.upper}。`));
  if (p.end && p.end < today) li.append(el('p', `官方寫的期限（${p.end}）已經過了，但圖台上還列著，先當作還有效，有疑問請問主管機關。`));
  const n = notes(p); if (n) li.append(n);
  return li;
}

// ---- 機型 ----
// 抗風數字取自各家官網規格頁（2026-12-25 查）。沒選就用裡面最低的
const MODELS = [['x10', 'Skydio X10', 12.8], ['air3', 'DJI Air 3／Air 3S', 12], ['mavic', 'DJI Mavic 3 系列／Mavic 4 Pro', 12],
  ['matrice', 'DJI Matrice 4／30／300／350／400', 12], ['mini4', 'DJI Mini 4 Pro', 10.7], ['mini5', 'DJI Mini 5 Pro', 12]];
const LOWEST = Math.min(...MODELS.map(m => m[2]));
const saved = { get: k => { try { return localStorage.getItem(k) ?? ''; } catch { return ''; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* 存不了就算了 */ } } };
$('model').append(new Option('還沒選', ''), ...MODELS.map(([id, name, v]) => new Option(`${name}（${v} m/s）`, id)), new Option('其他，自己填', 'own'));
$('model').value = saved.get('model'); if ($('model').selectedIndex < 0) $('model').value = '';
$('own').value = saved.get('own');
// known = false 表示用的是保守預設值
function limitNow() {
  const id = $('model').value, own = parseFloat($('own').value), m = MODELS.find(x => x[0] === id);
  if (m) return { limit: m[2], known: true };
  return id === 'own' && own >= 3 && own <= 25 ? { limit: own, known: true } : { limit: LOWEST, known: false };
}
function modelChanged() {
  saved.set('model', $('model').value); saved.set('own', $('own').value);
  $('own-box').hidden = $('model').value !== 'own'; renderWeather(); renderVerdict();
}
$('model').onchange = $('own').oninput = modelChanged;

// ---- 氣象 ----
const WX_KEEP = 10 * 60000;
let wx = null, wxRound = 0;   // wx：{ key, data, error, offline, loading, at }
const wxKey = () => `lat=${here.lat.toFixed(2)}&lng=${here.lng.toFixed(2)}`;

async function loadWeather() {
  if (!here) return;
  const key = wxKey(), old = wx?.key === key ? wx : null;
  if (old?.loading || (old?.data && !old.error && !old.offline && Date.now() - old.at < WX_KEEP)) return;
  const mine = ++wxRound;
  wx = { ...old, key, loading: true };
  if (!old) { renderWeather(); renderVerdict(); }
  let next;
  const url = weatherURL(here.lat, here.lng);
  try {
    if (!url) throw new RangeError('這個位置不在臺灣附近，沒有預報');
    const r = await fetch(url, { signal: AbortSignal.timeout(12000) });
    if (!r.ok) throw new Error(`氣象服務回應 ${r.status}`);
    const fetched = Number(r.headers.get('X-Fetched')) || Date.now();
    next = { data: tidyWeather(await r.json(), Date.now(), fetched), offline: r.headers.get('X-Offline') === '1' };
  } catch (e) {
    next = { data: old?.data, error: e instanceof TypeError || e.name === 'TimeoutError' ? '連不上氣象服務' : e instanceof RangeError ? e.message : `氣象資料看不懂（${e.message}）` };
  }
  if (mine !== wxRound) return;   // 等的時候已經換地點了
  wx = { key, at: Date.now(), ...next };
  renderWeather(); renderVerdict();
}

const hm = t => new Date(t).toLocaleTimeString('zh-TW', { timeZone: 'Asia/Taipei', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const hour = t => hm(t).slice(0, 2);
const ms = v => Number.isFinite(v) ? v.toFixed(1) : '—';
const WHERE = { gust: '地面陣風', wind10: '地面風速', wind80: '80 公尺高的風', wind120: '120 公尺高的風' };
const sky = c => c == null ? '—' : c >= 95 ? '雷雨' : c >= 85 ? '陣雪' : c >= 80 ? '陣雨' : c >= 71 && c <= 77 ? '下雪' : c >= 61 ? '下雨' : c >= 51 ? '毛毛雨' : c >= 45 ? '有霧' : c === 3 ? '陰天' : c === 2 ? '多雲' : '晴';

function renderWeather() {
  if (!here) return;
  const { limit, known } = limitNow(), d = wx?.data, sun = daylight(here.lat, here.lng), out = [];
  if (d) {
    const n = d.now;
    out.push(el('p', `陣風 ${ms(n.gust)} m/s`, { className: 'big' }),
      el('p', `上限 ${limit} m/s${known ? '' : `（${$('model').value ? '還沒填好上限' : '還沒選機型'}，先用最保守的數字）`}｜${sky(n.code)}｜${Number.isFinite(n.temp) ? Math.round(n.temp) + '°C' : '—'}`));
  }
  out.push(el('p', `今天日出 ${hm(sun.rise)}，日落 ${hm(sun.set)}`));
  if (d) out.push(el('p', `預報抓取時間：${when(d.fetched)}${wx.offline ? '（現在離線，用存起來的）' : ''}`));
  if (wx?.loading && !d) out.push(el('p', '氣象讀取中…'));
  if (wx?.error) out.push(el('p', `這次沒抓到新的氣象：${wx.error}`));
  $('wx-now').replaceChildren(...out);

  $('wx-table').replaceChildren();
  const s = Date.now() / 1000, rows = (d?.hours ?? []).filter(r => r.t > s && r.t <= s + LATER_H * 3600);
  if (!rows.length) return;
  const t = el('table'), head = el('tr'), body = el('tbody');
  t.append(el('caption', `接下來 ${LATER_H} 小時（風速單位 m/s，每秒幾公尺）`));
  for (const h of ['時段', '陣風', '120 公尺', '降雨', '天氣']) head.append(el('th', h, { scope: 'col' }));
  const wind = v => {
    const c = el('td', ms(v)), lv = Number.isFinite(v) ? windLevel(v, limit) : 'ok';
    if (lv !== 'ok') { c.dataset.level = lv; c.append(el('small', lv === 'red' ? '超過' : '偏大')); }
    return c;
  };
  for (const r of rows) {
    const tr = el('tr');
    tr.append(el('th', `${hour((r.t - 3600) * 1000)}–${hour(r.t * 1000)}`, { scope: 'row' }), wind(r.gust), wind(r.wind120),
      el('td', r.pop == null ? '—' : `${r.pop}%`), el('td', r.pop >= 60 && r.code < 51 ? '可能下雨' : sky(r.code)));
    body.append(tr);
  }
  const th = el('thead'); th.append(head); t.append(th, body); $('wx-table').append(t);
}

// 氣象和天色的原因：[燈色, 文字]
function skyReasons(w, sun, limit) {
  const out = [];
  if (sun.level === 'red') out.push(['red', `現在是日落後、日出前，沒有申請核准不能飛。下一次日出 ${hm(sun.nextRise)}。`]);
  if (sun.level === 'yellow') out.push(['yellow', `再 ${sun.left} 分鐘就日落（${hm(sun.set)}），要在那之前降落。`]);
  const wind = `接下來兩小時${WHERE[w.peak?.at]}最大 ${ms(w.peak?.v)} m/s`;
  if (w.wind === 'red') out.push(['red', `${wind}，超過上限 ${limit} m/s，別起飛。`]);
  else if (w.wind === 'yellow') out.push(['yellow', `${wind}，已經到上限 ${limit} m/s 的三分之二以上，要小心。`]);
  if (!w.known) out.push(['yellow', wx?.loading && !wx.data ? '氣象讀取中…' : w.why === 'old' ? '氣象資料超過 3 小時，不能當準，請連上網路再看一次。'
    : w.why === 'gap' ? '預報有缺數字，不能確定風有多大。' : `抓不到氣象（${wx?.error ?? '還沒讀取'}），風和雨要自己確認。`]);
  else if (w.age > WX_WARN_MIN) out.push(['yellow', `氣象是 ${Math.floor(w.age)} 分鐘前抓的，可能已經變了。`]);
  if (w.thunder) out.push(['yellow', '兩小時內可能有雷雨，聽到雷聲就別飛。']);
  else if (w.rain >= 0.1 || w.pop >= 50) out.push(['yellow', `兩小時內可能下雨（機率 ${w.pop}%${w.rain >= 0.1 ? `，約 ${w.rain.toFixed(1)} 毫米` : ''}）。機器不能淋雨的話先別飛。`]);
  if (w.vis != null && w.vis < 1000) out.push(['yellow', `能見度可能只有 ${Math.round(w.vis / 100) * 100} 公尺，要能一直看得到飛機才能飛。`]);
  if (w.known && w.later) out.push(['yellow', `${hour((w.later.t - 3600) * 1000)} 點以後${WHERE[w.later.at]}會到 ${ms(w.later.v)} m/s，${w.later.level === 'red' ? '會超過上限' : '會變得偏大'}。`]);
  if (w.level === 'ok') out.push(['ok', `${wind}，風還好（上限 ${limit} m/s）。`]);
  return out;
}

let shown = '';
function renderVerdict() {
  if (!here) return;
  const { fresh, features, ready } = state;
  const v = judge([here.lng, here.lat], features, Object.values(fresh).map(f => f.level), here.accuracy ?? 0, twDate());
  const { limit } = limitNow(), w = judgeWeather(wx?.data, limit), sun = daylight(here.lat, here.lng), sky = skyReasons(w, sun, limit);
  const light = overall(v.light, sun.level, w.level);
  const warned = Object.entries(fresh).filter(([, f]) => f.level === 'warn');
  const heading = v.light === 'red' ? '這裡不能直接飛' : sun.level === 'red' ? '現在天黑，不能飛' : w.wind === 'red' ? '風太大，現在別飛' : !ready ? '空域圖資讀取中，先別起飛' : v.stale ? '圖資不能當準，先別靠這個結果' : v.edge.length ? '你在管制範圍的邊界上' : v.hits.length ? (v.hits.some(f => f.properties.kind === 'airport200' || (AIP.includes(f.properties.kind) && !blocks(f))) ? '這裡有高度限制' : v.hits.some(f => f.properties.kind !== 'park') ? '這裡有條件限制' : '這裡要另外申請') : v.near.length ? '旁邊就是管制範圍' : warned.length ? '圖資最近沒更新成功，要對官方圖台' : !w.known ? (wx?.loading && !wx.data ? '氣象讀取中…' : '氣象還沒確認') : w.wind === 'yellow' ? '風偏大，要小心' : sun.level === 'yellow' ? '快日落了' : '還差一步：看官方圖台';
  const where = `${here.lat.toFixed(5)}, ${here.lng.toFixed(5)}` + (here.accuracy ? `（定位誤差約 ${Math.round(here.accuracy)} 公尺）` : '（手動選的位置）');
  const items = v.hits.map(reason);
  for (const f of v.edge) {
    const li = reason(f);
    li.prepend(el('p', `你就在邊界上（離邊界不到 ${Math.round(Math.max(here.accuracy ?? 0, 10))} 公尺），位置可能有誤差，請當成已經在這個範圍裡：`));
    items.push(li);
  }
  if (!ready) items.unshift(el('li', '空域圖資還沒讀完，讀完才知道這裡能不能飛。網路慢的話請稍等；一直讀不完就先看官方圖台。', { className: 'yellow' }));
  else if (!v.stale && warned.length) items.unshift(el('li', warned.map(([k, f]) => `${LABEL[k]}：${f.text}`).join('；') + '。這段時間新公告的臨時禁飛區可能沒包含在內。', { className: 'yellow' }));
  if (ready && v.stale) items.unshift(el('li', Object.entries(fresh).filter(([, f]) => f.level === 'bad').map(([k, f]) => `${LABEL[k]}：${f.text}`).join('；')));
  const fort = (forts?.points ?? []).map(p => ({ ...p, d: between(here, p) })).filter(p => p.d <= FORT_M + (here.accuracy ?? 0)).sort((a, b) => a.d - b.d)[0];
  if (fort) {
    const li = el('li');
    li.append(el('strong', `約 ${(fort.d / 1000).toFixed(1)} 公里外是要塞堡壘：${fort.name}`), el('p', '國防部公告的要塞堡壘附近，沒經過許可就拍攝、測量有刑責。這裡標的位置只是大概，實際範圍要先問國防部。'));
    items.push(li);
  }
  for (const f of v.soon) {
    const li = el('li'), n = notes(f.properties);
    li.append(el('strong', `${title(f.properties)}`), el('p', `${span(f.properties)} 會禁飛，那段時間別在這裡飛。`));
    if (n) li.append(n);
    items.push(li);
  }
  for (const n of v.near.filter(n => n.f.properties.kind !== 'park' && !v.edge.includes(n.f)).slice(0, 3)) items.push(el('li', `${Math.round(n.d / 10) * 10} 公尺外就是${title(n.f.properties)}，別飛過去。`));
  if (ready && !v.hits.length && !v.edge.length && !v.stale) items.push(el('li', warned.length
    ? '用手上這版圖資看，沒有碰到民航局圖台上的禁飛區、限航區、機場、商港或國家公園；但圖資最近沒更新成功，一定要點下面的按鈕對一下官方圖台。'
    : '沒有碰到民航局圖台上的禁飛區、限航區、機場、商港或國家公園。圖資每天自動更新，起飛前還是點下面的按鈕對一下官方圖台。'));
  // 會擋下來的排最前面，其他接在空域後面
  const line = ([lv, t]) => el('li', t, { className: lv });
  items.unshift(...sky.filter(r => r[0] === 'red').map(line)); items.push(...sky.filter(r => r[0] !== 'red').map(line));
  // 每分鐘會重算一次；內容沒變就別重畫，免得展開的說明被收起來、報讀軟體一直念
  const now = [light, heading, where, ...items.map(i => i.textContent)].join('\n');
  if (now === shown) return;
  shown = now;
  $('verdict').dataset.light = light; $('verdict-title').textContent = heading; $('verdict-where').textContent = where;
  $('reasons').replaceChildren(...items);
  $('official').href = `${OFFICIAL}&center=${here.lng.toFixed(6)},${here.lat.toFixed(6)}&level=13`;
  $('official').hidden = false;
}

let posRound = 0;   // 每換一次位置加一，晚回來的 GPS 不能蓋掉使用者剛選的點
function setHere(lat, lng, accuracy) {
  posRound++;
  here = { lat, lng, accuracy };
  if (map) {
    pin ??= L.marker([lat, lng], { draggable: true, title: '起飛點，可以拖曳', icon: L.divIcon({ className: '', iconSize: [26, 26], html: '<svg width="26" height="26"><circle cx="13" cy="13" r="10" fill="#1769aa" stroke="#fff" stroke-width="4"/></svg>' }) })
      .on('dragend', () => { const p = pin.getLatLng(); setHere(p.lat, p.lng); }).addTo(map);
    pin.setLatLng([lat, lng]);
  }
  renderWeather(); renderVerdict(); loadWeather();
}

// ---- 地圖 ----
const LAYERS = [
  { id: 'restricted', name: '限航區', color: '#7b2d8e', kinds: ['restricted', 'prohibited', 'danger'] },
  { id: 'airport', name: '機場', color: '#b3201b', kinds: ['airport', 'heliport'] },
  { id: 'airport200', name: '機場外圍', color: '#c98200', kinds: ['airport200'] },
  { id: 'county', name: '縣市禁飛區', color: '#d0342c', kinds: ['county'] },
  { id: 'port', name: '商港', color: '#1f5fa8', kinds: ['port'] },
  { id: 'park', name: '國家公園', color: '#3d7a1f', kinds: ['park'] },
  { id: 'fort', name: '要塞堡壘', color: '#1d4f5c', kinds: [] },
];
const hidden = new Set(saved.get('hidden').split(',').filter(Boolean));
$('layers').append(...LAYERS.map(l => {
  const b = el('button', '', { type: 'button' }), i = el('i');
  i.style.setProperty('--c', l.color); b.append(i, l.name); b.setAttribute('aria-pressed', !hidden.has(l.id));
  b.onclick = () => {
    hidden.has(l.id) ? hidden.delete(l.id) : hidden.add(l.id);
    b.setAttribute('aria-pressed', !hidden.has(l.id)); saved.set('hidden', [...hidden].join(',')); renderZones();
  };
  return b;
}));

function renderZones() {
  if (!map) return;
  zones?.remove(); zones = L.layerGroup();
  // 大塊的先畫，小塊的疊上面
  for (const id of ['park', 'county', 'port', 'airport200', 'restricted', 'airport']) {
    const l = LAYERS.find(x => x.id === id);
    if (hidden.has(id)) continue;
    // 黃區（有條件）畫黃色；五千多塊用 canvas 畫，手機才跑得動
    L.geoJSON(state.features.filter(f => l.kinds.includes(f.properties.kind)), { interactive: false, renderer: paper,
      style: f => ({ color: f.properties.color === 'yellow' && id !== 'park' ? '#d99a00' : l.color, weight: id === 'county' ? 1 : 1.5,
        fillOpacity: id === 'park' || id === 'airport200' ? .12 : .25 }) }).addTo(zones);
  }
  if (!hidden.has('fort')) for (const p of forts?.points ?? []) {
    L.circle([p.lat, p.lng], { radius: FORT_M, interactive: false, color: '#1d4f5c', weight: 1, dashArray: '5 5', fillOpacity: .06 }).addTo(zones);
    L.marker([p.lat, p.lng], { interactive: false, keyboard: false, icon: L.divIcon({ className: 'fort', html: '▲', iconSize: [14, 14] }) }).addTo(zones);
  }
  zones.addTo(map);
}

// ---- 搜尋 ----
function goTo(lat, lng) { $('found').hidden = true; setHere(lat, lng); map?.setView([lat, lng], 15); }
let asked = 0, lastAsk = 0;
const found = new Map();   // 同樣的字不重問
async function askPlaces(text) {
  if (found.has(text)) return found.get(text);
  const wait = lastAsk + 1100 - Date.now();   // 一秒最多問一次
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  lastAsk = Date.now();
  const r = await fetch(searchURL(text), { signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error('地名搜尋服務現在不能用，可以改貼座標或直接點地圖。');
  const rows = placeRows(await r.json());
  found.set(text, rows); if (found.size > 100) found.delete(found.keys().next().value);
  return rows;
}
$('search').onsubmit = async e => {
  e.preventDefault();
  const text = searchText($('q').value), box = $('found'), at = parseCoords(text), mine = ++asked;
  if (!text) return;
  if (at) return goTo(at.lat, at.lng);
  const say = t => { const li = el('li'); li.append(el('p', t)); box.replaceChildren(li); };
  box.hidden = false; say('搜尋中…');
  let rows;
  try { rows = await askPlaces(text); }
  catch (err) { if (mine === asked) say(err instanceof TypeError || err.name === 'TimeoutError' ? '連不上地名搜尋服務。可以改貼座標，或直接點地圖。' : err.message); return; }
  if (mine !== asked) return;
  if (!rows.length) return say('找不到。換個短一點的名稱試試（門牌號碼常常找不到），也可以貼座標或直接點地圖。');
  box.replaceChildren(...rows.map(r => {
    const li = el('li'), b = el('button', r.name, { type: 'button' }); b.append(el('small', r.where)); b.onclick = () => goTo(r.lat, r.lng); li.append(b); return li;
  }));
  box.append(Object.assign(el('li'), { innerHTML: '<p class="small">地名資料 © OpenStreetMap 貢獻者</p>' }));
};

function startMap() {
  if (!window.L) { $('map').textContent = '地圖載入不了，定位和判斷還是能用。'; return; }
  const tile = (layer, z) => L.tileLayer(`https://wmts.nlsc.gov.tw/wmts/${layer}/default/GoogleMapsCompatible/{z}/{y}/{x}`, { maxZoom: z, attribution: '底圖：內政部國土測繪中心｜空域：民航局' });
  const base = [tile('EMAP', 19), tile('PHOTO2', 19)];
  let photo = 0;
  map = L.map('map').setView([23.7, 121], 7);
  paper = L.canvas({ padding: .5 });
  base[0].addTo(map);
  map.attributionControl.setPrefix('Leaflet');
  map.on('click', e => setHere(e.latlng.lat, e.latlng.lng));
  $('basemap').onclick = () => {
    base[photo].remove(); photo = 1 - photo; base[photo].addTo(map);
    $('basemap').textContent = photo ? '換成電子地圖' : '換成空照圖'; $('basemap').setAttribute('aria-pressed', !!photo);
  };
}

$('locate').onclick = () => {
  const b = $('locate'), done = t => { b.disabled = false; b.textContent = t; };
  b.disabled = true; b.textContent = '定位中…';
  const mine = posRound;
  // 定位失敗就把上一個位置的結果整個收掉，免得把舊地點的判斷當成現場的
  const fail = e => {
    done('再定位一次');
    if (mine !== posRound) return;   // 等的時候使用者已經自己選了點
    here = null; shown = ''; pin?.remove(); pin = null; wx = null; wxRound++;
    $('verdict').dataset.light = 'none'; $('verdict-title').textContent = '還不知道你在哪';
    $('verdict-where').textContent = e?.code === 1 ? '沒有開放定位權限。可以到瀏覽器設定打開，或直接在地圖上點起飛點。' : '定位不到。請到空曠處再試，或直接在地圖上點起飛點。';
    $('reasons').replaceChildren(); $('official').hidden = true;
    $('wx-now').replaceChildren(el('p', '選好起飛點就會顯示。')); $('wx-table').replaceChildren();
  };
  if (!navigator.geolocation) return fail();
  navigator.geolocation.getCurrentPosition(p => {
    if (mine !== posRound) return done('重新定位');
    done('重新定位'); setHere(p.coords.latitude, p.coords.longitude, p.coords.accuracy);
    map?.setView([p.coords.latitude, p.coords.longitude], 14);
  }, fail, { enableHighAccuracy: true, timeout: 20000, maximumAge: 0 });
};

$('refresh').onclick = async () => {
  const b = $('refresh'); b.disabled = true; b.textContent = '檢查中…';
  let msg = '';
  try {
    const r = await fetch('api/update', { method: 'POST', headers: { 'X-Requested-With': 'app' } });
    if (!r.ok) throw 0;
    status = await r.json(); await apply(false);
    msg = Object.values(status.sources).some(s => s.error) ? '檢查完了，但有項目沒成功，原因寫在下面。' : '檢查完了。';
  } catch { msg = '連不上伺服器，先用手上的圖資。'; }
  $('sync').textContent = msg; b.disabled = false; b.textContent = '立即檢查';
};

// 畫面一直開著也要會跨日換版；從背景切回來就重讀
document.addEventListener('visibilitychange', () => { if (!document.hidden) { load(); tick(); } });
// 時間一直走：日落、過了整點、氣象變舊都要跟著改
const tick = () => { if (here && !document.hidden) { renderWeather(); renderVerdict(); loadWeather(); } };
setInterval(tick, 60000);
setInterval(load, 30 * 60000);

addEventListener('load', () => { startMap(); renderZones(); if (here) setHere(here.lat, here.lng, here.accuracy); });
navigator.serviceWorker?.register('sw.js').catch(() => {});
modelChanged();
load();
