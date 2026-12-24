import { freshness, judge, twDate } from './logic.js';

const $ = id => document.getElementById(id);
const el = (tag, text, attrs = {}) => { const e = document.createElement(tag); e.textContent = text ?? ''; Object.assign(e, attrs); return e; };
const LABEL = { restricted: '限航區', aerodrome: '機場與直升機場' };
const DATEWORD = { restricted: '生效', aerodrome: '檔案日期' };
const OFFICIAL = 'https://dronegis.caa.gov.tw/portal/apps/webappviewer/index.html?id=807bd21438ba4208b4a7e28569fe41aa';

let status = null, state = { fresh: {}, features: [] }, here = null, today = twDate();
let map = null, zones = null, pin = null;

const when = iso => iso ? new Date(iso).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) : '還沒有';

async function getJSON(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url} ${r.status}`);
  return [await r.json(), r.headers.get('X-Offline') === '1'];
}

// ---- 讀圖資 ----
async function load() {
  let offline = false;
  try { [status, offline] = await getJSON('data/status.json'); }
  catch { $('sync').textContent = '讀不到圖資。第一次使用要先連上網路。'; }
  await apply(offline);
}

let round = 0;
async function apply(offline) {
  // 可能同時有兩次重讀，先各自算好，只讓最後一次上畫面
  const mine = ++round, fresh = {}, features = [];
  for (const key of Object.keys(LABEL)) {
    const src = status?.sources?.[key];
    fresh[key] = freshness(src);
    // 連還沒生效的下一版也先抓，手機離線時到了生效日照樣能換版
    const files = (src?.versions ?? []).filter(v => v.effective >= (fresh[key].active?.effective ?? ''));
    await Promise.all(files.map(async v => {
      try {
        const [geo] = await getJSON('data/' + encodeURIComponent(v.file));
        if (v === fresh[key].active) features.push(...geo.features);
      } catch {
        if (v === fresh[key].active) fresh[key] = { level: 'bad', active: null, text: '圖資檔讀不到' };
      }
    }));
  }
  if (mine !== round) return;
  today = twDate(); state = { fresh, features };
  renderDates(offline); renderZones(); renderVerdict();
}

// ---- 圖資日期 ----
function renderDates(offline) {
  const { fresh } = state;
  const levels = Object.values(fresh).map(f => f.level);
  const worst = levels.includes('bad') ? 'bad' : levels.includes('warn') ? 'warn' : 'ok';
  const r = fresh.restricted.active?.effective, a = fresh.aerodrome.active?.effective;
  $('stamp').dataset.level = worst;
  $('stamp').replaceChildren(...[{ ok: '圖資日期', warn: '圖資要注意', bad: '圖資不能當準' }[worst], `限航區 ${r ?? '沒有'}`, `機場 ${a ?? '沒有'}`].map(t => el('span', t)));
  if (status) $('sync').textContent = offline ? '現在離線，用的是這台裝置裡存的圖資。' : '每天自動檢查一次，有新版會自己換上。';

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
    if (key === 'aerodrome' && f.level === 'ok') box.append(el('p', '民航局網站目前就是提供這一版。'));
    box.append(el('p', `上次檢查成功：${when(src.last_ok)}`));
    if (src.error) box.append(el('p', `最近一次（${when(src.last_try)}）沒成功：${src.error}`));
    return box;
  }));
  const c = el('div', '', { className: 'src' });
  c.append(el('h3', '縣市公告的禁飛區'), el('div', '這裡沒有，要看官方圖台', { className: 'state' }));
  c.lastChild.dataset.level = 'warn';
  c.append(el('p', '民航局還沒開放程式直接讀取，所以每次都要點進官方圖台確認。'));
  $('sources').append(c);
}

// ---- 燈號 ----
const KIND = { prohibited: '禁航區', restricted: '限航區', danger: '危險區', airport: '機場禁飛範圍', airport200: '機場外圍', heliport: '直升機場周圍' };
const title = p => `${KIND[p.kind]}：${p.name && p.id !== p.name && !p.kind.startsWith('airport') ? `${p.id} ${p.name}` : p.name || p.id}`;
function reason(f) {
  const p = f.properties, li = el('li');
  li.append(el('strong', title(p)));
  const ground = ['SFC', 'GND'].includes(p.lower);
  li.append(el('p', p.kind === 'airport200' ? '離地 200 呎（約 60 公尺）以上禁飛。' : ground ? '從地面起就禁飛，沒核准不能飛。' : `管制從 ${p.lower} 開始，往上到 ${p.upper}。`));
  if (p.remarks) {
    const d = el('details');
    d.append(el('summary', '管理單位和時段'), el('p', p.remarks + (/UTC/.test(p.remarks) ? '\n（UTC 時間加 8 小時就是臺灣時間）' : '')));
    li.append(d);
  }
  return li;
}

function renderVerdict() {
  if (!here) return;
  const { fresh, features } = state;
  const v = judge([here.lng, here.lat], features, Object.values(fresh).map(f => f.level), here.accuracy ?? 0);
  $('verdict').dataset.light = v.light;
  $('verdict-title').textContent = v.light === 'red' ? '這裡不能直接飛' : v.stale ? '圖資不能當準，先別靠這個結果' : v.hits.length ? '這裡有高度限制' : v.near.length ? '旁邊就是管制範圍' : '還差一步：看官方圖台';
  $('verdict-where').textContent = `${here.lat.toFixed(5)}, ${here.lng.toFixed(5)}` + (here.accuracy ? `（定位誤差約 ${Math.round(here.accuracy)} 公尺）` : '（手動選的位置）');
  const items = v.hits.map(reason);
  if (v.stale) items.unshift(el('li', Object.entries(fresh).filter(([, f]) => f.level === 'bad').map(([k, f]) => `${LABEL[k]}：${f.text}`).join('；')));
  for (const n of v.near.slice(0, 3)) items.push(el('li', n.d <= Math.max(here.accuracy ?? 0, 10)
    ? `你就在邊界上：${title(n.f.properties)}。定位有誤差，請當成已經在範圍裡。`
    : `${Math.round(n.d / 10) * 10} 公尺外就是${title(n.f.properties)}，別飛過去。`));
  if (!v.hits.length && !v.stale) items.push(el('li', '沒有碰到限航區、機場或直升機場。縣市公告的禁飛區不在圖資裡，要點下面的按鈕確認。'));
  $('reasons').replaceChildren(...items);
  $('official').href = `${OFFICIAL}&center=${here.lng.toFixed(6)},${here.lat.toFixed(6)}&level=13`;
  $('official').hidden = false;
}

function setHere(lat, lng, accuracy) {
  here = { lat, lng, accuracy };
  if (map) {
    pin ??= L.marker([lat, lng], { draggable: true, title: '起飛點，可以拖曳', icon: L.divIcon({ className: '', iconSize: [26, 26], html: '<svg width="26" height="26"><circle cx="13" cy="13" r="10" fill="#1769aa" stroke="#fff" stroke-width="4"/></svg>' }) })
      .on('dragend', () => { const p = pin.getLatLng(); setHere(p.lat, p.lng); }).addTo(map);
    pin.setLatLng([lat, lng]);
  }
  renderVerdict();
}

// ---- 地圖 ----
const COLOR = { airport200: '#c98200' };
function renderZones() {
  if (!map) return;
  zones?.remove();
  const order = [...state.features].sort((a, b) => (b.properties.kind === 'airport200') - (a.properties.kind === 'airport200'));
  zones = L.geoJSON(order, { interactive: false, style: f => ({ color: COLOR[f.properties.kind] ?? '#b3201b', weight: 1.5, fillOpacity: f.properties.kind === 'airport200' ? .12 : .25 }) }).addTo(map);
}

function startMap() {
  if (!window.L) { $('map').textContent = '地圖載入不了，定位和判斷還是能用。'; return; }
  const tile = (layer, z) => L.tileLayer(`https://wmts.nlsc.gov.tw/wmts/${layer}/default/GoogleMapsCompatible/{z}/{y}/{x}`, { maxZoom: z, attribution: '底圖：內政部國土測繪中心｜空域：民航局' });
  const base = [tile('EMAP', 19), tile('PHOTO2', 19)];
  let photo = 0;
  map = L.map('map').setView([23.7, 121], 7);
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
  const fail = e => { done('再定位一次'); $('verdict-where').textContent = e?.code === 1 ? '沒有開放定位權限。可以到瀏覽器設定打開，或直接在地圖上點起飛點。' : '定位不到。請到空曠處再試，或直接在地圖上點起飛點。'; };
  if (!navigator.geolocation) return fail();
  navigator.geolocation.getCurrentPosition(p => {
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
document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });
setInterval(load, 30 * 60000);

addEventListener('load', () => { startMap(); renderZones(); if (here) setHere(here.lat, here.lng, here.accuracy); });
navigator.serviceWorker?.register('sw.js').catch(() => {});
load();
