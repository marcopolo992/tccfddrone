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
export function freshness(src, now = new Date()) {
  const today = twDate(now), active = activeVersion(src, today);
  if (!active) return { level: 'bad', active: null, text: '還沒有可用的圖資' };
  const missed = (src.announced ?? []).filter(a => a.effective <= today && a.effective > active.effective).at(-1);
  if (missed) return { level: 'bad', active, text: `${missed.effective} 的新版已經生效，但還沒更新到` };
  const days = src.last_ok ? (now - new Date(src.last_ok)) / DAY : Infinity;
  if (days > CHECK_BAD_DAYS) return { level: 'bad', active, text: `超過 ${CHECK_BAD_DAYS} 天沒有成功檢查，可能已經過期` };
  if (days > CHECK_WARN_DAYS) return { level: 'warn', active, text: `已經 ${Math.floor(days)} 天沒有成功檢查` };
  if (src.error) return { level: 'warn', active, text: '最近一次檢查沒成功，先用手上這版' };
  return { level: 'ok', active, text: '目前最新' };
}

const rad = d => d * Math.PI / 180;

export function inside([x, y], ring) {
  let hit = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) hit = !hit;
  }
  return hit;
}

// 點到邊界的距離（公尺）；範圍小，用平面近似就夠
export function edgeDistance([x, y], ring) {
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

// 地面到 400 呎之間會不會碰到：下限從地面起算就是全禁，否則是高度限制
const fromGround = f => ['SFC', 'GND'].includes(f.properties.lower);

// 綠燈不會在這裡出現：縣市公告不在圖資裡，一定要人看過官方圖台
export function judge(pt, features, freshLevels, accuracy = 0) {
  const hits = [], near = [];
  for (const f of features) {
    const ring = f.geometry.coordinates[0];
    if (inside(pt, ring)) hits.push(f);
    else {
      const d = edgeDistance(pt, ring);
      if (d <= NEAR_M + accuracy) near.push({ f, d });
    }
  }
  near.sort((a, b) => a.d - b.d);
  const red = hits.some(fromGround);
  const stale = freshLevels.includes('bad');
  return { light: red ? 'red' : 'yellow', hits: hits.sort((a, b) => fromGround(b) - fromGround(a)), near, stale };
}
