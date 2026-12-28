import { between, blocks, daylight, FORT_M, freshness, fromGround, goodFeature, headline, judge, judgeWeather, LATER_H, overall, placeRows, searchPlan, searchText, searchURL, sha256hex, telHref, tidyWeather, TAGS, twDate, weatherURL, whereText, windLevel, WX_WARN_MIN, EDGE_MIN_M } from './logic.js?v=13';

const $ = id => document.getElementById(id);
const el = (tag, text, attrs = {}) => { const e = document.createElement(tag); e.textContent = text ?? ''; Object.assign(e, attrs); return e; };
const LABEL = { zones: '禁飛區、機場、商港、國家公園', restricted: '限航區' };
const DATEWORD = { zones: '官方圖台更新', restricted: '生效' };
// 縣市的短期禁飛（跨年、活動）常常變，太久沒更新就不能當準；限航區照飛航指南週期
const LIMITS = { zones: { warn: 2, bad: 7 }, restricted: {} };
const NPS = 'https://www.nps.gov.tw/';
const OFFICIAL = 'https://dronegis.caa.gov.tw/portal/apps/webappviewer/index.html?id=807bd21438ba4208b4a7e28569fe41aa';

// ready：兩種空域圖資都讀過一遍了（成功或失敗都算），在那之前不下任何空域結論
let status = null, state = { fresh: {}, features: [], ready: false, offline: false }, here = null, today = twDate(), reloadNote = '';
let map = null, zones = null, pin = null, paper = null;

const when = iso => iso ? new Date(iso).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) : '還沒有';

async function getJSON(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url} ${r.status}`);
  return [await r.json(), r.headers.get('X-Offline') === '1'];
}

// ---- 讀圖資 ----
// 每次重讀都拿一個號碼；慢的舊請求晚回來，不能蓋掉新的結果
// loading：正在幫哪一天重讀、是第幾次（過了午夜讀比較久時不要每分鐘重來；被別的重讀取代了就不算）
// latest：最近一次拿到的官方清單（原樣，不含回退）。讀不到清單時拿它重算，回退的原因才不會不見
// applied：畫面上這份結果是用哪個時間的清單算的；done：最後一次重讀做完了沒（做完時的號碼）
let loadRound = 0, loading = null, latest = null, applied = 0, doneRound = 0;
// 清單的新舊：看裡面最近一次檢查的時間（跟離線快取用同一套）
const stamp = st => Object.values(st?.sources ?? {}).map(s => Date.parse(s?.last_try ?? '') || 0).reduce((a, b) => Math.max(a, b), 0);
// 讀到任何一份清單（一般的、完整版的）都先過這裡：比較新就記住，而且畫面上的結論是用更舊的清單算的，就先停用，
// 新圖資下載完之前不能再拿舊範圍下結論（這次重讀就算後來被取代了也一樣）
function heard(list) {
  if (!list?.sources || stamp(list) <= stamp(latest)) return;
  latest = list;
  if (state.ready && stamp(list) > applied) pause();
}
// 舊圖資先停用（拿到更新的清單、換日了）：判斷卡暫停，最下面「已經存好」也先撤下，新的下載確認完再出現
function pause(note) {
  state = { ...state, ready: false }; renderVerdict();
  try { renderDates(); } catch { /* 下次重讀再畫 */ }
  if (note) { $('datanote').hidden = false; $('datanote').firstChild.textContent = note; }
}
async function load() {
  const mine = ++loadRound, now = new Date(), day = twDate(now);
  loading = { day, mine };
  if (!state.ready) { $('datanote').hidden = false; $('datanote').firstChild.textContent = '空域圖資讀取中…'; }
  let st = null, offline = false, prev = null, note = '';
  try { [st, offline] = await getJSON('data/status.json'); } catch { /* 下面改用別份 */ }
  // 一拿到比較新的清單就記住（還沒讀完整版清單、圖資還沒下載完也算）：同時進行的另一次重讀拿到舊清單時，才蓋不掉它
  const known = latest;
  heard(st);
  // 這台裝置上次完整下載的那一版：新版哪一項沒下載完整，那一項就改用這份
  try { [prev] = await getJSON('data/status.json?complete=1'); } catch { /* 沒有 */ }
  if (!prev?.sources) prev = null;
  heard(prev);
  if (mine !== loadRound) {
    // 這次被後來的重讀取代了：後來那次已經做完、用的卻是比較舊的清單（這次拿到的新清單晚到），要再讀一次
    if (doneRound === loadRound && stamp(latest) > applied) load();
    return;
  }
  // 剛拿到的、之前讀過的、這台裝置上次完整下載的，三份裡用最新的那份決定哪些版本能用
  // （手機空間不夠、新清單沒存進離線快取時，離線只拿得到舊清單；已經暫停使用、撤掉的版本不能又被拿出來用）
  const newest = [st, latest, prev].filter(x => x?.sources).reduce((a, b) => (a && stamp(a) >= stamp(b) ? a : b), null);
  if (!st?.sources) note = !newest ? '讀不到圖資。第一次使用要先連上網路。'
    : newest === prev && !known ? '讀不到最新的圖資清單，先用這台裝置上次完整下載的版本（日期見下方）。' : '剛剛重讀圖資沒成功，先用之前讀到的版本（日期見下方）。';
  else if (newest !== st) note = '拿到的圖資清單比之前讀過的舊，先用之前讀到的版本（日期見下方）。';
  if (newest && stamp(newest) > stamp(latest)) latest = newest;
  st = newest;
  try { await apply(st, offline, mine, prev, now, note); }
  catch (e) {
    // 清單格式怪到算不出來：不能留著上一次的結論，改成「圖資不能當準」
    if (mine !== loadRound) return;
    const bad = { level: 'bad', active: null, text: `圖資清單看不懂（${e.message}）` };
    state = { fresh: { zones: bad, restricted: { ...bad } }, features: [...parks ?? []], ready: true, offline }; applied = stamp(st);
    reloadNote = '圖資清單看不懂，這次的結果不能當準，請按「重新讀取」或看官方圖台。';
    show();
  }
  if (mine === loadRound) doneRound = mine;
  if (mine === loadRound && twDate() !== day) load();   // 讀的時候剛好過了午夜：用新的日期再選一次版本
}

// 換上新結果時三塊分開畫：圖資日期或地圖畫不出來，燈號照樣要更新
function show() {
  for (const draw of [renderDates, renderZones]) try { draw(); } catch (e) { console.error(e); }
  renderVerdict();
}

// 這台裝置存好的是哪一份清單的離線圖資（離線快取確認每個檔都在才算；畫面上的清單換了就不算）
let offlineFor = null;
function tellOffline(st, files) {
  const sw = navigator.serviceWorker?.controller;
  if (!sw || !files.length) return;
  const ch = new MessageChannel();
  ch.port1.onmessage = e => { if (e.data?.ok) { offlineFor = st; if (status === st) try { renderDates(); } catch { /* 下次重讀再畫 */ } } };
  sw.postMessage({ type: 'complete', status: st, files }, [ch.port2]);
}

// 國家公園和要塞堡壘很少變動，跟著程式一起放，不用每天檢查
let parks = null, forts = null;
async function loadFixed() {
  const one = async f => { try { return (await getJSON(f))[0]; } catch { return null; } };
  parks ??= (await one('parks.geojson'))?.features ?? null; forts ??= await one('forts.json');
}

// 一個來源：今天該用的那版，加上還沒生效的下一版（手機離線時到了生效日照樣能換版），全部下載、檢查
async function fetchSource(src, key, now) {
  if (!src) return { f: freshness(src, now, LIMITS[key]), feats: null, all: false, files: [] };
  const f = freshness(src, now, LIMITS[key]);
  // 今天沒有能用的版本：還沒生效的下一版照樣先下載（明天離線也有得用），今天的判斷維持不能當準
  const files = (src.versions ?? []).filter(v => !v.blocked && (f.active ? v.effective >= f.active.effective : v.effective > twDate(now)));
  if (!f.active && !files.length) return { f, feats: null, all: false, files: [] };
  const got = await Promise.all(files.map(async v => {
    try {
      const r = await fetch('data/' + encodeURIComponent(v.file));
      if (!r.ok) return null;
      const bytes = await r.arrayBuffer();
      // 位元組摘要要跟清單上的一樣：網址對、內容卻是別份（快取錯配）時，筆數、格式都對也看不出來
      // （沒加密的本機區網版不能算摘要，只能跳過）
      // 摘要是全零：更新程式已經知道這個檔的內容跟清單對不上，不管能不能算摘要都不收
      if (/^0+$/.test(v.file_sha ?? '') || (v.file_sha && globalThis.crypto?.subtle && await sha256hex(bytes) !== v.file_sha)) return null;
      const geo = JSON.parse(new TextDecoder().decode(bytes));
      // 筆數要跟清單上寫的一樣、每筆都是正常的範圍，不然就是檔案壞掉或沒下載完整
      // 限航區每筆的生效日也要跟清單上這版的一樣
      const eff = key === 'restricted' ? v.effective : undefined;
      if (!Array.isArray(geo?.features) || !geo.features.length || (v.count != null && geo.features.length !== v.count) || !geo.features.every(x => goodFeature(x, eff))) return null;
      return geo.features;
    } catch { return null; }
  }));
  return { f, feats: f.active ? got[files.indexOf(f.active)] : null, all: got.every(Boolean), files: files.map(v => v.file) };
}

// 回退用的舊清單，只能用新清單還認得的版本：新清單標成暫停使用的、已經撤掉的，舊清單裡那份也不能用
// 新清單公告的生效日也照新清單算，今天該生效的新版沒拿到就是「不能當準」
// 新清單沒有這一項、或一個版本都沒有：認不出哪些能用，就不回退
function trusted(back, src) {
  const now = (src?.versions ?? []).filter(v => !v.blocked), first = src?.versions?.[0]?.effective;
  if (!back || !first) return null;
  const files = new Map(now.map(v => [v.file, v])), days = new Set(now.map(v => v.effective));
  // 同一個檔（檔名帶內容碼）就整筆用新清單的：位元組摘要、官方編輯時間都照新清單，
  // 舊清單沒寫摘要時，新清單已經發現對不上的檔才不會又被收下
  return { ...back, announced: src.announced ?? back.announced,
    versions: (back.versions ?? []).filter(v => !v.blocked && (files.has(v.file) || days.has(v.effective) || v.effective < first))
      .map(v => files.get(v.file) ?? v) };
}

// 先在旁邊把新的一份完整算好，確定是最新一次重讀才一次換上畫面
// 哪一項新版沒下載完整，就只有那一項改用上次完整下載的版本；讀到的新資料（例如新的紅區）一定留著
async function apply(st, offline, mine, prev, now = new Date(), note = '') {
  const fresh = {}, features = [], sources = {}, files = [], fell = [];
  let complete = !!st?.sources;
  await loadFixed();
  for (const key of Object.keys(LABEL)) {
    const src = st?.sources?.[key];
    let r = await fetchSource(src, key, now), use = src;
    const back = prev?.sources?.[key], safe = trusted(back, src);
    if (!r.feats && safe && JSON.stringify(back) !== JSON.stringify(src)) {
      const b = await fetchSource(safe, key, now);
      if (b.feats) {
        // 只有跟新清單今天該用的是同一個檔，才算「同一份資料」（要注意）；檔案不一樣，內容就可能少了新的紅區，不能當準。
        // 地圖上還是先畫出來，讓人有個參考
        const same = r.f.active && r.f.active.file === b.f.active.file && r.f.active.file_sha && r.f.active.file_sha === b.f.active.file_sha;
        // 同一個檔：新不新照新清單算（新清單本來就判不能當準的，回退也不能變好），最多是「要注意」
        r = { ...b, f: { ...(same ? r.f : b.f), level: same && r.f.level !== 'bad' ? 'warn' : 'bad',
          text: same && r.f.level === 'bad' ? r.f.text : same ? '新版圖資沒下載完整，先用這台裝置上次完整下載的同一版'
            : `新版圖資沒下載完整，地圖上先畫這台裝置上次完整下載的版本，不能當準${r.f.active ? `；今天該用的是 ${r.f.active.effective} 的版本` : ''}` } };
        // 同一個檔：清單上的檢查時間、錯誤紀錄也照新清單顯示，跟判斷用的一致
        use = same ? src : safe; fell.push(LABEL[key]);
      }
    }
    if (r.feats) { fresh[key] = r.f; features.push(...r.feats); }
    else fresh[key] = r.f.active ? { level: 'bad', active: null, text: '圖資檔讀不到或不完整' } : r.f;
    if (r.all) files.push(...r.files); else complete = false;
    if (use) sources[key] = use;
  }
  // 民航局圖台的國家公園讀不到時，改用跟程式一起放的範圍檔
  if (!features.some(f => f.properties.kind === 'park')) features.push(...parks ?? []);
  if (mine !== loadRound) return;
  // 讀的時候過了午夜：昨天選的版本不能拿來下結論，先暫停判斷，load() 會用新的日期再讀一次
  if (twDate() !== twDate(now)) { pause('換日了，正在確認今天該用的圖資…'); return; }
  // 下載圖資的時候又拿到了比較新的清單（另一次重讀）：這次的結果不能用，用新清單再算一次
  if (latest && stamp(st) < stamp(latest)) { load(); return; }
  if (st?.sources && stamp(st) >= stamp(latest)) latest = st;
  applied = stamp(st);
  status = st && { ...st, sources: { ...st.sources, ...sources } };
  today = twDate(now); state = { fresh, features, ready: true, offline };
  // 清單本身的狀況和哪一項回退了，兩件事都要寫，不能只留一個
  reloadNote = [note, fell.length ? `${fell.join('、')}的新版沒下載完整，先用這台裝置上次完整下載的版本${Object.values(fresh).some(f => f.level === 'bad') ? '，這次的結果不能當準' : ''}（原因見下方）。` : ''].filter(Boolean).join('');
  // 這一版每個要用的檔都下載完整了，才告訴離線快取「這一版可以留著當備援、更舊的可以清」
  if (complete && !fell.length) tellOffline(status, files);
  show();
}

// ---- 圖資日期 ----
function renderDates() {
  const { fresh, offline } = state;
  const levels = Object.values(fresh).map(f => f.level);
  const worst = levels.includes('bad') ? 'bad' : levels.includes('warn') ? 'warn' : 'ok';
  const r = fresh.restricted.active?.effective, z = fresh.zones.active?.effective;
  $('stamp').dataset.level = worst;
  $('stamp').replaceChildren(...[{ ok: '圖資日期', warn: '圖資要注意', bad: '圖資不能當準' }[worst], `禁飛區 ${z ?? '沒有'}`, `限航區 ${r ?? '沒有'}`].map(t => el('span', t)));
  // 線上版由 GitHub 定時更新，沒有「立即檢查」
  $('refresh').hidden = !status || status.manual === false;
  // 資料狀態集中寫在判斷卡上面，不用滑到最下面才知道現在用的是哪份資料
  const note = reloadNote || (offline ? '現在離線，用的是這台裝置裡存的圖資。' : worst === 'bad' ? '圖資不能當準，原因寫在最下面「圖資日期」。' : worst === 'warn' ? '圖資要注意，原因寫在最下面「圖資日期」。' : '');
  $('datanote').hidden = !note; $('datanote').firstChild.textContent = note;
  if (reloadNote) $('sync').textContent = reloadNote;
  else if (status) $('sync').textContent = (offline ? '現在離線，用的是這台裝置裡存的圖資。' : status.schedule ?? '每天自動檢查一次，有新版會自己換上。')
    + (offlineFor === status && !offline ? (state.ready && today === twDate() ? '這台裝置已經存好離線用的圖資，沒訊號也能看。' : '正在確認今天的離線圖資…') : '');

  $('sources').replaceChildren(...Object.keys(LABEL).map(key => {
    const src = status?.sources?.[key] ?? {}, f = fresh[key], box = el('div', '', { className: 'src' });
    box.append(el('h3', LABEL[key]));
    if (f.active) box.append(el('div', `${f.active.effective} ${DATEWORD[key]}`, { className: 'day' }));
    const s = el('div', f.text, { className: 'state' }); s.dataset.level = f.level; box.append(s);
    if (f.active?.amdt) box.append(el('p', `版次：${f.active.amdt}`));
    if (f.active?.changes?.length) box.append(el('p', `這版的變動：${f.active.changes.join('、')}`));
    for (const n of (src.announced ?? []).filter(x => x.effective > today)) {
      const got = src.versions.find(v => v.effective === n.effective);
      const diff = !got ? '還沒抓到' : got.blocked ? `這版沒通過檢查，先不採用（${got.blocked}）` : got.changes?.length ? `會變動：${got.changes.join('、')}` : got.changes ? '內容跟這版一樣' : '已經先抓好';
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
  if (!rows.length) return null;
  d.append(el('summary', p.kind.startsWith('airport') || AIP.includes(p.kind) ? '管理單位和時段' : '官方說明、有效期間、主管機關'), ...rows);
  return d;
}

// 主管機關電話直接放成按鈕，不用打開說明才找得到
function calls(li, p) {
  if (!p.phones?.length) return;
  const row = el('div', '', { className: 'row calls' });
  for (const n of p.phones.slice(0, 3)) {
    const href = telHref(n);
    if (href) row.append(el('a', `📞 ${p.agency ? p.agency + ' ' : ''}${n}`, { className: 'button', href }));
  }
  li.append(row);
}

function reason(f) {
  const p = f.properties, li = el('li');
  if (p.kind === 'park') {
    const link = p.link || parks?.find(x => x.properties.name === p.name)?.properties.link || NPS;
    li.append(el('strong', `在${p.name}裡`), el('p', '空拍要另外向管理處申請，跟民航局的規定分開算。'), el('a', '到主管機關網站看怎麼申請', { href: link, target: '_blank', rel: 'noopener' }));
    return li;
  }
  li.append(el('strong', title(p)));
  li.append(el('p', p.kind === 'airport200' ? '離地約 60 公尺（200 呎）以上禁飛。'
    : p.color === 'yellow' ? `有條件限制，照下面的官方說明做；看不懂就先${p.phones?.length ? '打電話' : ''}問主管機關。`
    : fromGround(p.lower) ? '從地面起就禁飛，沒核准不能飛。' : `管制從 ${p.lower} 開始，往上到 ${p.upper}。`));
  if (p.end && p.end < today) li.append(el('p', `官方寫的期限（${p.end}）已經過了，但圖台上還列著，先當作還有效，有疑問請問主管機關。`));
  calls(li, p);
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

// force：按「重新讀取」時不管十分鐘內抓過，但新的沒抓到前，舊的（包括已知的強風紅燈）照樣留著
async function loadWeather(force = false) {
  if (!here) return;
  const key = wxKey(), old = wx?.key === key ? wx : null;
  if (old?.loading || (!force && old?.data && !old.error && !old.offline && Date.now() - old.at < WX_KEEP)) return;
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

// 一段畫面的內容（文字）沒變就不重畫
function same(box, nodes) {
  const key = nodes.map(n => n.textContent).join('\n');
  if (box.dataset.key === key) return false;
  box.dataset.key = key; box.replaceChildren(...nodes);
  return true;
}

const hm = t => new Date(t).toLocaleTimeString('zh-TW', { timeZone: 'Asia/Taipei', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const hour = t => hm(t).slice(0, 2);
const ms = v => Number.isFinite(v) ? v.toFixed(1) : '—';
const WHERE = { gust: '地面陣風', wind10: '地面風速', wind80: '80 公尺高的風', wind120: '120 公尺高的風' };
const sky = c => c == null ? '—' : c >= 95 ? '雷雨' : c >= 85 ? '陣雪' : c >= 80 ? '陣雨' : c >= 71 && c <= 77 ? '下雪' : c >= 61 ? '下雨' : c >= 51 ? '毛毛雨' : c >= 45 ? '有霧' : c === 3 ? '陰天' : c === 2 ? '多雲' : '晴';

// 預報時段的標題：跨過午夜的寫「明天」，免得 23–00、00–01 看錯
const slot = t => `${twDate(new Date((t - 3600) * 1000)) !== twDate() ? '明天 ' : ''}${hour((t - 3600) * 1000)}–${hour(t * 1000)}`;
// 最近兩小時真正拿來判斷的風
const peakText = w => w.peak?.at ? `${ms(w.peak.v)} m/s（${WHERE[w.peak.at]}）` : '—';

function renderWeather() {
  if (!here) return;
  const { limit, known } = limitNow(), d = wx?.data, sun = daylight(here.lat, here.lng), out = [];
  if (d) {
    const n = d.now, w = judgeWeather(d, limit);
    // 大字放「判斷燈號用的那個數字」：接下來兩小時、地面到 120 公尺最大的風
    out.push(el('p', `接下來 2 小時最大風 ${peakText(w)}`, { className: 'big' }),
      el('p', `機型上限 ${limit} m/s${known ? '' : `（${$('model').value ? '還沒填好上限' : '還沒選機型'}，先用清單裡最低的數字）`}`),
      el('p', `現在地面陣風 ${ms(n.gust)} m/s｜${sky(n.code)}｜${Number.isFinite(n.temp) ? Math.round(n.temp) + '°C' : '—'}`));
  }
  out.push(el('p', `今天日出 ${hm(sun.rise)}，日落 ${hm(sun.set)}`));
  if (d) out.push(el('p', `預報抓取時間：${when(d.fetched)}${wx.offline ? '（現在離線，用存起來的）' : ''}`));
  if (wx?.loading && !d) out.push(el('p', '氣象讀取中…'));
  if (wx?.error) out.push(el('p', `這次沒抓到新的氣象：${wx.error}`));
  same($('wx-now'), out);

  const s = Date.now() / 1000, rows = (d?.hours ?? []).filter(r => r.t > s && r.t <= s + LATER_H * 3600);
  // 每分鐘會重算；內容沒變就不重畫，正在看的表格、鍵盤停的位置才不會跳掉
  const tableKey = [limit, ...rows.map(r => [r.t, r.gust, r.wind120, r.pop, r.code].join())].join('|');
  if ($('wx-table').dataset.key === tableKey) return;
  $('wx-table').dataset.key = tableKey;
  const open = $('wx-table').querySelector('details')?.open ?? false;
  $('wx-table').replaceChildren();
  if (!rows.length) return;
  const box = el('details'), t = el('table'), head = el('tr'), body = el('tbody');
  box.open = open;
  box.append(el('summary', `看接下來 ${LATER_H} 小時的預報`));
  t.append(el('caption', '風速單位 m/s（每秒幾公尺）'));
  for (const h of ['時段', '陣風', '120 公尺', '降雨', '天氣']) head.append(el('th', h, { scope: 'col' }));
  const wind = v => {
    const c = el('td', ms(v)), lv = Number.isFinite(v) ? windLevel(v, limit) : 'ok';
    if (lv !== 'ok') { c.dataset.level = lv; c.append(el('small', lv === 'red' ? '超過' : '偏大')); }
    return c;
  };
  for (const r of rows) {
    const tr = el('tr');
    tr.append(el('th', slot(r.t), { scope: 'row' }), wind(r.gust), wind(r.wind120),
      el('td', r.pop == null ? '—' : `${r.pop}%`), el('td', r.pop >= 60 && r.code < 51 ? '可能下雨' : sky(r.code)));
    body.append(tr);
  }
  const th = el('thead'); th.append(head); t.append(th, body); box.append(t); $('wx-table').append(box);
}

// 氣象和天色的原因：[燈色, 文字]
function skyReasons(w, sun, limit) {
  const out = [];
  if (sun.level === 'red') out.push(['red', `現在是日落後、日出前，沒有申請核准不能飛。下一次日出 ${hm(sun.nextRise)}。`]);
  if (sun.level === 'yellow') out.push(['yellow', `再 ${sun.left} 分鐘就日落（${hm(sun.set)}），要在那之前降落。`]);
  const wind = `接下來兩小時${WHERE[w.peak?.at] ?? '的風'}最大 ${ms(w.peak?.v)} m/s`;
  if (w.wind === 'red') out.push(['red', `${wind}，已經達到或超過上限 ${limit} m/s，別起飛。`]);
  else if (w.wind === 'yellow') out.push(['yellow', `${wind}，已經到上限 ${limit} m/s 的三分之二以上，要小心。`]);
  if (!w.known) out.push(['yellow', wx?.loading && !wx.data ? '氣象讀取中…' : w.why === 'old' ? '氣象資料超過 3 小時，不能當準，請連上網路再看一次。'
    : w.why === 'gap' ? '預報有缺時段或缺數字，不能確定風有多大。' : `抓不到氣象（${wx?.error ?? '還沒讀取'}），風和雨要自己確認。`]);
  else if (w.age > WX_WARN_MIN) out.push(['yellow', `氣象是 ${Math.floor(w.age)} 分鐘前抓的，可能已經變了。`]);
  if (w.thunder) out.push(['yellow', '現在或兩小時內可能有雷雨，聽到雷聲、看到閃電就別飛。']);
  else if (w.rain >= 0.1 || w.pop >= 50) out.push(['yellow', `兩小時內可能下雨（${[w.pop != null ? `機率 ${w.pop}%` : '', w.rain >= 0.1 ? `約 ${w.rain.toFixed(1)} 毫米` : ''].filter(Boolean).join('，')}）。機器不能淋雨的話先別飛。`]);
  if (w.vis != null && w.vis < 1000) out.push(['yellow', `能見度可能只有 ${Math.round(w.vis / 100) * 100} 公尺，要能一直看得到飛機才能飛。`]);
  if (w.known && w.later) out.push(['yellow', `${slot(w.later.t)} 點${WHERE[w.later.at]}會到 ${ms(w.later.v)} m/s，${w.later.level === 'red' ? '會超過上限' : '會變得偏大'}。`]);
  return out;
}

// 判斷卡上的幾行摘要：每次都在同一個位置，熟了掃一眼就好
function summaryRows({ v, w, sun, ready, limit, known }) {
  const red = v.near.find(n => n.f.properties.kind !== 'park' && blocks(n.f)), cond = v.near.find(n => n.f.properties.kind !== 'park' && !blocks(n.f));
  const park = v.near.find(n => n.f.properties.kind === 'park');
  const m = n => `${Math.round(n.d / 10) * 10} 公尺`;
  const redNear = red && !v.edge.includes(red.f) ? `，約 ${m(red)}外有禁飛範圍` : '';
  const air = !ready ? '讀取中…' : v.stale ? '圖資不能當準' : v.light === 'red' ? (v.hits.some(blocks) ? '⛔ 在禁飛範圍裡' : '⛔ 在禁飛範圍邊界上')
    : v.edge.length ? '⚠️ 在管制範圍邊界上' + redNear : v.hits.length ? (v.hits.every(f => f.properties.kind === 'park') ? '⚠️ 在國家公園裡' : '⚠️ 在有限制的範圍裡') + redNear
    : red || cond || park ? '⚠️ ' + [red && `約 ${m(red)}外有禁飛範圍`, cond && `約 ${m(cond)}外有有條件的範圍`, park && `約 ${m(park)}外有國家公園`].filter(Boolean).join('，') : '沒碰到已知管制範圍';
  const model = $('model').value === 'own' ? '自己填的' : MODELS.find(m => m[0] === $('model').value)?.[1];
  return [
    ['空域', air],
    ['風', w.known || w.peak?.at ? `最大 ${ms(w.peak?.v)}／上限 ${limit} m/s${w.wind === 'red' ? ' ⛔' : w.wind === 'yellow' ? ' ⚠️' : ''}${w.known ? '' : '（資料不完整）'}` : wx?.loading ? '讀取中…' : '⚠️ 還沒拿到氣象'],
    ['天色', sun.level === 'red' ? `⛔ 天黑了，日出 ${hm(sun.nextRise)}` : `日落 ${hm(sun.set)}（還有 ${Math.floor(sun.left / 60) ? `${Math.floor(sun.left / 60)} 小時 ` : ''}${sun.left % 60} 分）${sun.level === 'yellow' ? ' ⚠️' : ''}`],
    ['機型', known ? `${model}，上限 ${limit} m/s` : `⚠️ 還沒選，先用 ${limit} m/s`, 'model'],
  ];
}

let shown = '', lastText = '';
function renderVerdict() {
  if (!here) return;
  try { drawVerdict(); }
  catch (e) {
    // 圖資或氣象怪到畫不出來：清掉上一個結論，改說「資料不足」，絕不留著舊的燈號
    shown = '';
    $('verdict').dataset.light = 'yellow';
    $('verdict-tag').textContent = TAGS.data; $('verdict-tag').hidden = false;
    $('verdict-title').textContent = '畫面算不出結果，先別靠這個工具';
    $('summary').hidden = true; $('summary').dataset.key = '';
    $('verdict-where').textContent = `${here.lat.toFixed(5)}, ${here.lng.toFixed(5)}`;
    $('official').href = `${OFFICIAL}&center=${here.lng.toFixed(6)},${here.lat.toFixed(6)}&level=13`; $('official').hidden = false;
    $('copy').hidden = true; $('copied').textContent = '';
    $('reasons').replaceChildren(el('li', `出了點問題（${e.message}）。請按「重新讀取」，或直接看民航局官方圖台。`, { className: 'red' }));
    lastText = '';
  }
}
function drawVerdict() {
  const { fresh, features } = state;
  // 過了午夜、今天的版本還沒選好：每次判斷都檢查，不等每分鐘一次的計時器
  const ready = state.ready && today === twDate();
  if (state.ready && !ready) {
    // 換日了：最下面「已經存好」也馬上撤下（renderDates 只看 state 和日期，不會回頭呼叫這裡）
    try { renderDates(); } catch { /* 下次重讀再畫 */ }
    $('datanote').hidden = false; $('datanote').firstChild.textContent = '換日了，正在確認今天該用的圖資…';
    if (!(loading?.day === twDate() && loading.mine === loadRound)) setTimeout(load);
  }
  let v;
  try {
    // 圖資還沒讀好（含換日後還沒選好今天的版本）：不拿手上的舊範圍下結論
    v = judge([here.lng, here.lat], ready ? features : [], ready ? Object.values(fresh).map(f => f.level) : [], edgeOf(here), twDate(), reach());
  } catch (e) {
    // 圖資格式怪到算不出來：不要留著上一個位置的結論
    v = { light: 'yellow', hits: [], edge: [], near: [], soon: [], stale: true };
    fresh.zones = { level: 'bad', active: null, text: `圖資算不出來（${e.message}）` };
  }
  const { limit, known } = limitNow(), w = judgeWeather(wx?.data, limit), sun = daylight(here.lat, here.lng), sky = skyReasons(w, sun, limit);
  const warned = Object.entries(fresh).filter(([, f]) => f.level === 'warn');
  const fort = (forts?.points ?? []).map(p => ({ ...p, d: between(here, p) })).filter(p => p.d <= FORT_M + (here.accuracy ?? 0) + (here.pad ?? 0)).sort((a, b) => a.d - b.d)[0];
  const head = headline({ v, w, sun, ready, warned: warned.length > 0, fort: !!fort });
  const light = overall(head.light, sun.level, w.level);
  const where = whereText(here.lat, here.lng, here.accuracy, here.digits);

  // 摘要每分鐘更新（日落倒數），跟下面的原因清單分開畫，展開的說明才不會被收起來
  const rows = summaryRows({ v, w, sun, ready, limit, known });
  same($('summary'), rows.flatMap(([k, t, id]) => {
    const dd = el('dd', t);
    if (id === 'model') dd.append(' ', el('button', '換', { type: 'button', className: 'link', onclick: () => { $('model').scrollIntoView({ block: 'center' }); $('model').focus(); } }));
    return [el('dt', k), dd];
  }));
  $('summary').hidden = false;

  const items = [];
  const top = (text, cls = 'yellow') => items.push(el('li', text, { className: cls }));
  if (!ready) top('空域圖資還沒讀完，讀完才知道這裡能不能飛。網路慢的話請稍等；一直讀不完就按上面的「重新讀取」，或先看官方圖台。');
  else if (v.stale) top(Object.entries(fresh).filter(([, f]) => f.level === 'bad').map(([k, f]) => `${LABEL[k]}：${f.text}`).join('；') || '圖資不能當準。', 'red');
  else if (warned.length) top(warned.map(([k, f]) => `${LABEL[k]}：${f.text}`).join('；') + '。' + (warned.some(([k]) => k === 'zones') ? '這段時間新公告的臨時禁飛區可能沒包含在內。' : ''));
  items.push(...sky.filter(r => r[0] === 'red').map(([lv, t]) => el('li', t, { className: lv })));
  items.push(...v.hits.map(reason));
  for (const f of v.edge) {
    const li = reason(f);
    li.prepend(el('p', `你就在邊界上（離邊界不到 ${Math.ceil(Math.max(edgeOf(here), EDGE_MIN_M))} 公尺），位置可能有誤差，請當成已經在這個範圍裡：`));
    items.push(li);
  }
  for (const f of v.soon) {
    const li = el('li'), n = notes(f.properties);
    li.append(el('strong', title(f.properties)), el('p', `${span(f.properties)} 會禁飛，那段時間別在這裡飛。`));
    calls(li, f.properties);
    if (n) li.append(n);
    items.push(li);
  }
  // 附近的管制範圍：最近的一處寫出來，其他收起來
  // 附近的管制範圍：最近的禁飛範圍、最近的有條件範圍各寫一行，全部的清單收起來（禁飛的排前面）
  const near = v.near.filter(n => n.f.properties.kind !== 'park' && !v.edge.includes(n.f));
  const nearParks = v.near.filter(n => n.f.properties.kind === 'park' && !v.hits.includes(n.f));
  const m = n => `${Math.round(n.d / 10) * 10} 公尺`;
  if (near.length) {
    const li = el('li'), red = near.filter(n => blocks(n.f)), cond = near.filter(n => !blocks(n.f));
    if (red.length) li.append(el('strong', `${m(red[0])}外就是${title(red[0].f.properties)}`), el('p', '禁飛範圍，航線別飛過去。'));
    if (cond.length) li.append(el(red.length ? 'p' : 'strong', `${m(cond[0])}外有${title(cond[0].f.properties)}`), el('p', '有條件限制，飛過去前先看規定。'));
    if (near.length > 1) {
      const d = el('details');
      d.append(el('summary', `作業範圍內全部 ${near.length} 處（禁飛 ${red.length}、有條件 ${cond.length}）`),
        ...[...red, ...cond].map(n => el('p', `${m(n)}：${title(n.f.properties)}${blocks(n.f) ? '' : '（有條件）'}`)));
      li.append(d);
    }
    items.push(li);
  }
  for (const n of nearParks) items.push(el('li', `${m(n)}外是${n.f.properties.name}，飛進去要另外向管理處申請。`));
  if (fort) {
    const li = el('li');
    li.append(el('strong', `約 ${(fort.d / 1000).toFixed(1)} 公里外是要塞堡壘：${fort.name}`), el('p', '國防部公告的要塞堡壘附近，沒經過許可就拍攝、測量有刑責。這裡標的位置只是大概，實際範圍要先問國防部。'));
    items.push(li);
  }
  if (ready && !v.hits.length && !v.edge.length && !v.stale) items.push(el('li', (warned.length ? '用手上這版圖資看，' : '')
    + `起飛點沒落在民航局圖台上的禁飛區、限航區、機場、商港或國家公園裡${reach() ? `，${reach() >= 1000 ? reach() / 1000 + ' 公里' : reach() + ' 公尺'}內${near.length || nearParks.length ? '有上面列的範圍' : '也沒有'}` : ''}。飛行路線和作業範圍要另外確認，起飛前請對一下官方圖台。`));
  items.push(...sky.filter(r => r[0] !== 'red').map(([lv, t]) => el('li', t, { className: lv })));

  // 每分鐘會重算一次；內容沒變就別重畫，免得展開的說明被收起來、報讀軟體一直念
  const key = [light, head.tag, head.heading, where, ...items.map(i => i.textContent)].join('\n');
  lastText = [`空域小幫手｜${new Date().toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', hour12: false })}`, `位置：${where}`,
    `判斷：${TAGS[head.tag]}｜${head.heading}`, ...rows.map(([k, t]) => `${k}：${t}`),
    ...($('datanote').hidden ? [] : [`圖資：${$('datanote').firstChild.textContent}`]),
    '民航局官方圖台、氣象署警特報、現場狀況要人工確認。'].join('\n');
  if (key === shown) return;
  shown = key;
  $('verdict').dataset.light = light;
  $('verdict-tag').textContent = TAGS[head.tag]; $('verdict-tag').hidden = false;
  $('verdict-title').textContent = head.heading; $('verdict-where').textContent = where;
  $('reasons').replaceChildren(...items);
  $('official').href = `${OFFICIAL}&center=${here.lng.toFixed(6)},${here.lat.toFixed(6)}&level=13`;
  $('official').hidden = false; $('checklist').hidden = false; $('copy').hidden = false; $('reach-box').hidden = false;
  $('locate').textContent = here.accuracy ? '📍 重新定位' : '📍 改用我現在的位置';
}

// 作業範圍：起飛點附近多遠內的管制範圍要列出來（只列出來提醒，不改變起飛點的燈號）
const reach = () => +$('reach').value;
$('reach').value = saved.get('reach') || '500'; if ($('reach').selectedIndex < 0) $('reach').value = '500';
$('reach').onchange = () => { saved.set('reach', $('reach').value); shown = ''; renderVerdict(); };

let posRound = 0;   // 每換一次位置加一，晚回來的 GPS 不能蓋掉使用者剛選的點
function placePin() {
  if (!map || !here) return;
  pin ??= L.marker([here.lat, here.lng], { draggable: true, title: '起飛點，可以拖曳', icon: L.divIcon({ className: 'pin', iconSize: [44, 44], html: '<svg width="44" height="44"><circle cx="22" cy="22" r="12" fill="#1769aa" stroke="#fff" stroke-width="4"/></svg>' }) })
    .on('dragend', () => { const p = pin.getLatLng(); setHere(p.lat, p.lng); }).addTo(map);
  pin.setLatLng([here.lat, here.lng]);
}
// 判斷用的定位誤差：貼回摘要的位置另外多 pad（補座標四捨五入），最少也照邊界門檻再加 pad
function edgeOf(h) { return h.pad ? Math.max(h.accuracy ?? 0, EDGE_MIN_M) + h.pad : h.accuracy ?? 0; }
// pad、digits：從摘要貼回來的位置才有（見 logic.js 的 searchPlan）
function setHere(lat, lng, accuracy, pad, digits) {
  posRound++;
  here = { lat, lng, accuracy, ...(pad ? { pad, digits } : {}) };
  for (const c of $('checklist').querySelectorAll('input')) c.checked = false;   // 換地點就要重新確認
  placePin(); renderWeather(); renderVerdict(); loadWeather();
}

// 把判斷卡收回「還沒有位置」：重新定位中、定位失敗都用這個，免得把舊地點的結果當成現場的
function clearHere(heading, text) {
  here = null; shown = ''; pin?.remove(); pin = null; wx = null; wxRound++;
  $('verdict').dataset.light = 'none'; $('verdict-tag').hidden = true;
  $('verdict-title').textContent = heading; $('verdict-where').textContent = text;
  for (const id of ['summary', 'official', 'checklist', 'copy', 'reach-box']) $(id).hidden = true;
  $('reasons').replaceChildren();
  $('wx-now').replaceChildren(el('p', '選好起飛點就會顯示。')); $('wx-table').replaceChildren();
  for (const id of ['wx-now', 'wx-table', 'summary']) $(id).dataset.key = '';
}

$('copy').onclick = async () => {
  renderVerdict();   // 複製前重算一次：過了午夜、清單換了，不能複製到舊的結論
  if (!lastText) { $('copied').textContent = '現在沒有可以複製的結果。'; return; }
  try { await navigator.clipboard.writeText(lastText); $('copied').textContent = '已複製，可以貼到群組。裡面有精確座標，傳出去前想一下。'; }
  catch { $('copied').textContent = '這個瀏覽器不能自動複製，請直接截圖。'; }
};
$('reload').onclick = () => { load(); loadWeather(true); };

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
function goTo(lat, lng, accuracy, pad, digits) { $('found').hidden = true; setHere(lat, lng, accuracy, pad, digits); map?.setView([lat, lng], 15); }
let asked = 0, lastAsk = 0, line = Promise.resolve();
const found = new Map();   // 同樣的字不重問
// 一個接一個問，前後至少隔 1.1 秒（地名搜尋服務規定一秒最多一次）；排隊時又按了新的搜尋，舊的就不送了
function askPlaces(text, mine) {
  const turn = line.then(async () => {
    if (found.has(text)) return found.get(text);
    const wait = lastAsk + 1100 - Date.now();
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    if (mine !== asked) return null;
    lastAsk = Date.now();
    return send(text);
  });
  line = turn.catch(() => {});
  return turn;
}
async function send(text) {
  const r = await fetch(searchURL(text), { signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error('地名搜尋服務現在不能用，可以改貼座標或直接點地圖。');
  const rows = placeRows(await r.json());
  found.set(text, rows); if (found.size > 100) found.delete(found.keys().next().value);
  return rows;
}
$('search').onsubmit = async e => {
  e.preventDefault();
  const text = searchText($('q').value), box = $('found'), plan = searchPlan(text), mine = ++asked;
  if (!text) return;
  if (plan.go) return goTo(plan.go.lat, plan.go.lng, plan.go.accuracy, plan.go.pad, plan.go.digits);   // 貼回摘要的位置行，定位誤差也帶回來
  const say = t => { const li = el('li'); li.append(el('p', t)); box.replaceChildren(li); };
  box.hidden = false;
  // 座標不送到外面：看不懂或不在臺灣附近，就在這裡說
  if (plan.block) return say('看起來有座標，但看不懂或不在臺灣附近，所以沒有送去地名搜尋。請只貼「24.137, 121.276」或「24°08\'13"N 121°16\'34"E」這種寫法；要找地名，請把數字拿掉再搜。');
  say('搜尋中…');
  let rows;
  try { rows = await askPlaces(text, mine); }
  catch (err) { if (mine === asked) say(err instanceof TypeError || err.name === 'TimeoutError' ? '連不上地名搜尋服務。可以改貼座標，或直接點地圖。' : err.message); return; }
  if (mine !== asked || !rows) return;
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
  // 一按就先收掉上一個位置的結果：消防車移動到下一個現場時，等定位的這段時間不能還看著舊結論
  if (here) clearHere('正在重新定位，請稍候', '上一個位置的判斷先暫停使用。');
  const mine = posRound;
  const fail = e => {
    done('📍 再定位一次');
    if (mine !== posRound) return;   // 等的時候使用者已經自己選了點
    clearHere('還不知道你在哪', e?.code === 1
      ? '沒有開放定位權限。可以到瀏覽器設定打開，或在地圖上點起飛點、在搜尋框輸入地名或座標（例如 24.137, 121.276）。'
      : '定位不到。請到空曠處再試，或在地圖上點起飛點、在搜尋框輸入地名或座標（例如 24.137, 121.276）。');
  };
  if (!navigator.geolocation) return fail();
  navigator.geolocation.getCurrentPosition(p => {
    if (mine !== posRound) return done('📍 重新定位');
    done('📍 重新定位'); setHere(p.coords.latitude, p.coords.longitude, p.coords.accuracy);
    map?.setView([p.coords.latitude, p.coords.longitude], 14);
  }, fail, { enableHighAccuracy: true, timeout: 20000, maximumAge: 0 });
};

$('refresh').onclick = async () => {
  const b = $('refresh'); b.disabled = true; b.textContent = '檢查中…';
  let msg = '';
  try {
    const r = await fetch('api/update', { method: 'POST', headers: { 'X-Requested-With': 'app' } });
    if (!r.ok) throw 0;
    const st = await r.json();
    // 更新完照一般流程重讀一次：清單會經過離線快取存起來，之後沒訊號時才不會拿到更新前的舊清單
    await load();
    msg = Object.values(st.sources ?? {}).some(s => s.error) ? '檢查完了，但有項目沒成功，原因寫在下面。' : '檢查完了。';
  } catch { msg = '連不上伺服器，先用手上的圖資。'; }
  finally { b.disabled = false; b.textContent = '立即檢查'; }
  $('sync').textContent = msg;
};

// 畫面一直開著也要會跨日換版；從背景切回來就重讀
document.addEventListener('visibilitychange', () => { if (!document.hidden) { load(); tick(); } });
// 時間一直走：日落、過了整點、氣象變舊都要跟著改
// 過了午夜要馬上換成當天生效的版本（例如 00:00 生效的新限航區），不等半小時一次的重讀
const tick = () => {
  if (twDate() !== today) {
    // 換日了：今天的版本還沒選好之前，不能拿昨天的圖資下結論（網路慢時新版可能要等很久）
    if (state.ready) pause('換日了，正在確認今天該用的圖資…');
    if (!(loading?.day === twDate() && loading.mine === loadRound)) load();
  }
  if (here && !document.hidden) { renderWeather(); renderVerdict(); loadWeather(); } };
setInterval(tick, 60000);
setInterval(load, 30 * 60000);

// 地圖晚一點才好：補畫起飛點就好，不算換位置（不然等 GPS 時剛好地圖好了，回來的定位會被當成過期）
addEventListener('load', () => { startMap(); renderZones(); placePin(); });
navigator.serviceWorker?.register('sw.js').catch(() => {});
// 第一次打開時離線快取還沒接手，圖資沒存到裝置裡；接手後重讀一次，才真的存起來
navigator.serviceWorker?.addEventListener('controllerchange', () => load());
modelChanged();
load();
