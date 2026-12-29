// ImageAnalyzer：從縮圖（長邊 160）算出比對用的特徵，給「視覺相似度排序」和「銜接檢查」用。
//   g＝32×32 灰階（減平均、除標準差，比整體明暗分布／構圖）
//   e＝邊緣強度 16×16（Sobel，比輪廓和姿勢的形狀）
//   h＝RGB 各 4 階的色彩直方圖（64 格，比顏色組成）
// 全部在本機算，不需要額外下載。
const G = 32, E = 64, EP = 16;

function canvas(w, h) {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
  return Object.assign(document.createElement('canvas'), { width: w, height: h });
}
function pixels(bmp, w, h) {
  const c = canvas(w, h), x = c.getContext('2d', { willReadFrequently: true });
  x.fillStyle = '#808080'; x.fillRect(0, 0, w, h);   // 透明的地方當成中灰色
  x.drawImage(bmp, 0, 0, w, h);
  return x.getImageData(0, 0, w, h).data;
}
const lum = (d, i) => 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];

export function featuresFromBitmap(bmp) {
  // 灰階 32×32，標準化
  const d1 = pixels(bmp, G, G), g = new Float32Array(G * G);
  let m = 0; for (let i = 0; i < G * G; i++) { g[i] = lum(d1, i * 4); m += g[i]; }
  const raw = g.slice();   // 原始灰階（給「會動的部分」用）
  m /= G * G; let v = 0; for (let i = 0; i < G * G; i++) { g[i] -= m; v += g[i] * g[i]; }
  const sd = Math.sqrt(v / (G * G)) || 1; for (let i = 0; i < G * G; i++) g[i] /= sd;
  // 灰階也加粗尺度（8×8、4×4 的區塊平均），理由同下面的邊緣
  const gp = (n) => { const o = new Float32Array(n * n), k = G / n; for (let y = 0; y < G; y++) for (let x = 0; x < G; x++) o[((y / k) | 0) * n + ((x / k) | 0)] += g[y * G + x] / (k * k); return o; };
  const gAll = new Float32Array(G * G + 64 + 16); gAll.set(g); gAll.set(gp(8), G * G); gAll.set(gp(4), G * G + 64);
  // 邊緣 64×64 → Sobel → 平均到 16×16，再做 L2 標準化
  const d2 = pixels(bmp, E, E), L = new Float32Array(E * E);
  for (let i = 0; i < E * E; i++) L[i] = lum(d2, i * 4);
  const e = new Float32Array(EP * EP), k = E / EP;
  for (let y = 1; y < E - 1; y++) for (let x = 1; x < E - 1; x++) {
    const p = y * E + x;
    const gx = L[p - E + 1] + 2 * L[p + 1] + L[p + E + 1] - L[p - E - 1] - 2 * L[p - 1] - L[p + E - 1];
    const gy = L[p + E - 1] + 2 * L[p + E] + L[p + E + 1] - L[p - E - 1] - 2 * L[p - E] - L[p - E + 1];
    e[((y / k) | 0) * EP + ((x / k) | 0)] += Math.sqrt(gx * gx + gy * gy);
  }
  // 多尺度：16×16、8×8、4×4 各自標準化後接在一起。只有細格子的話，小物體移開超過自己大小後距離就不再變大，
  // 粗格子讓「移得越遠＝越不像」（12-29 範例跳躍動畫實測：只用 16×16 會把左右對稱的兩張接在一起）
  const pool = (src, n) => { const o = new Float32Array((n / 2) * (n / 2)); for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) o[(y >> 1) * (n / 2) + (x >> 1)] += src[y * n + x]; return o; };
  const e8 = pool(e, 16), e4 = pool(e8, 8);
  const norm = (a) => { let s = 0; for (const x of a) s += x * x; s = Math.sqrt(s) || 1; for (let i = 0; i < a.length; i++) a[i] /= s; return a; };
  norm(e); norm(e8); norm(e4);
  const eAll = new Float32Array(e.length + e8.length + e4.length); eAll.set(e); eAll.set(e8, e.length); eAll.set(e4, e.length + e8.length);
  // 色彩直方圖
  const h = new Float32Array(64);
  for (let i = 0; i < E * E; i++) { const p = i * 4; h[(d2[p] >> 6) * 16 + (d2[p + 1] >> 6) * 4 + (d2[p + 2] >> 6)] += 1; }
  for (let i = 0; i < 64; i++) h[i] /= E * E;
  return { g: gAll, e: eAll, h, raw };
}

// 三種距離（越小越像）
export function partDist(a, b) {
  let dg = 0; for (let i = 0; i < a.g.length; i++) { const x = a.g[i] - b.g[i]; dg += x * x * (i < 1024 ? 1 : i < 1088 ? 16 : 64); }   // 三個尺度權重相同
  let de = 0; for (let i = 0; i < a.e.length; i++) { const x = a.e[i] - b.e[i]; de += x * x; }
  let dh = 0; for (let i = 0; i < 64; i++) dh += Math.abs(a.h[i] - b.h[i]);
  return [dg / 3072 / 4, Math.sqrt(de), dh / 2];
}

// 權重：[灰階, 邊緣, 顏色, 會動部分的分布, 會動部分的重心]
export const WEIGHTS = { sim: [0.2, 0.2, 0.1, 0.25, 0.25], shape: [0.1, 0.4, 0, 0.25, 0.25] };

// 「會動的部分」：每張跟整組的逐像素中位數（≈靜止的背景）差多少 → 模糊後的分布＋重心。
// 只看單張的特徵時，小物體一旦移開超過自己大小，距離就不會再變大（12-29 範例跳躍動畫會把左右對稱的頭尾接在一起）；
// 重心讓「移得越遠＝越不像」。鏡頭本身在動時這部分比較不準，其他三種特徵還在。
function motionParts(feats) {
  const n = feats.length, N = G * G, med = new Float32Array(N), col = new Float32Array(n);
  for (let i = 0; i < N; i++) { for (let k = 0; k < n; k++) col[k] = feats[k].raw[i]; col.sort(); med[i] = col[n >> 1]; }
  return feats.map((f) => {
    let m = new Float32Array(N);
    for (let i = 0; i < N; i++) m[i] = Math.abs(f.raw[i] - med[i]);
    for (let pass = 0; pass < 3; pass++) {   // 3 次 5×5 方框模糊 ≈ 高斯
      const o = new Float32Array(N);
      for (let y = 0; y < G; y++) for (let x = 0; x < G; x++) { let s = 0, c = 0; for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) { const yy = y + dy, xx = x + dx; if (yy >= 0 && xx >= 0 && yy < G && xx < G) { s += m[yy * G + xx]; c++; } } o[y * G + x] = s / c; }
      m = o;
    }
    let tot = 0, cx = 0, cy = 0;
    for (let y = 0; y < G; y++) for (let x = 0; x < G; x++) { const v = m[y * G + x]; tot += v; cx += v * x; cy += v * y; }
    let l2 = 0; for (const v of m) l2 += v * v; l2 = Math.sqrt(l2) || 1;
    for (let i = 0; i < N; i++) m[i] /= l2;
    return { map: m, cx: tot ? cx / tot / G : 0.5, cy: tot ? cy / tot / G : 0.5 };
  });
}

// 距離矩陣：每一種距離先除以它在所有配對裡的中位數（讓尺度差不多），再照權重加總
export function distMatrix(feats, mode = 'sim') {
  const n = feats.length, w = WEIGHTS[mode] || WEIGHTS.sim;
  const mp = motionParts(feats);
  const parts = [0, 1, 2, 3, 4].map(() => new Float32Array(n * n));
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
    const p = partDist(feats[i], feats[j]);
    let dm = 0; for (let k = 0; k < mp[i].map.length; k++) { const x = mp[i].map[k] - mp[j].map[k]; dm += x * x; }
    p.push(Math.sqrt(dm), Math.hypot(mp[i].cx - mp[j].cx, mp[i].cy - mp[j].cy));
    for (let k = 0; k < 5; k++) { parts[k][i * n + j] = p[k]; parts[k][j * n + i] = p[k]; }
  }
  const med = parts.map((P) => {
    const v = []; for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) v.push(P[i * n + j]);
    v.sort((x, y) => x - y); return v.length ? v[v.length >> 1] || 1e-6 : 1;
  });
  const D = new Float32Array(n * n);
  for (let i = 0; i < n * n; i++) { let s = 0; for (let k = 0; k < 5; k++) if (w[k]) s += (w[k] * parts[k][i]) / med[k]; D[i] = s; }
  return D;
}
