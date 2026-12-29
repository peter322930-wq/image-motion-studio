// 觀察工具（接力 2a）：洋蔥皮、並排比較、差異熱圖。網站（WJMotion）和 Agent（agent/lib/motion.js）共用這一份。
// 規則：這裡只「讀」畫好的像素、產生觀察用的新圖和數字，絕不改任何畫格或專案資料。
// 像素一律是 RGBA 的 Uint8ClampedArray（ImageData.data）；要排版畫字時，呼叫端給 mk(w,h) 建 canvas
//（瀏覽器的 canvas 和 Node 的 @napi-rs/canvas 是同一套 Canvas 2D API）。

export const ONION_DEF = { before: 2, after: 2, opacity: 0.5, falloff: 0.6, prevColor: '#e53935', nextColor: '#1e88e5', mode: 'auto' };
export const ONION_MAX = 6;          // 前後最多各幾格
export const COMPARE_MAX = 16;       // 一段並排比較最多幾格
export const DIFF_THRESHOLD = 8;     // 0～255：差距超過這個才算「有變化」

export function hexRgb(c, fb = [255, 0, 255]) {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(c || '').trim());
  if (!m) return fb;
  let h = m[1]; if (h.length === 3) h = h.replace(/./g, (x) => x + x);
  const n = parseInt(h, 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

// 每像素中位數（3 張以上才有意義；用來估「不動的背景」）
export function medianRef(list) {
  const k = list.length, n = list[0].length, out = new Uint8ClampedArray(n), tmp = new Array(k);
  for (let p = 0; p < n; p++) {
    for (let a = 0; a < k; a++) { const v = list[a][p]; let b = a - 1; while (b >= 0 && tmp[b] > v) { tmp[b + 1] = tmp[b]; b--; } tmp[b + 1] = v; }
    out[p] = tmp[k >> 1];
  }
  return out;
}

// 畫面邊緣最常見的顏色（只有 1～2 張、算不了中位數時當背景）
export function borderColor(D, W, H) {
  const cnt = new Map(); let best = null, bn = 0;
  const add = (x, y) => { const i = (y * W + x) * 4; if (D[i + 3] < 128) return; const key = ((D[i] >> 3) << 10) | ((D[i + 1] >> 3) << 5) | (D[i + 2] >> 3); const c = (cnt.get(key) || 0) + 1; cnt.set(key, c); if (c > bn) { bn = c; best = [D[i], D[i + 1], D[i + 2]]; } };
  const st = Math.max(1, Math.round(Math.max(W, H) / 400));
  for (let x = 0; x < W; x += st) { add(x, 0); add(x, H - 1); }
  for (let y = 0; y < H; y += st) { add(0, y); add(W - 1, y); }
  return best || [0, 0, 0];
}

// 一格的「筆畫遮罩」0～1：哪些像素屬於這一格自己的內容（要染色疊上去的部分）
//   alpha：用透明度（去背的圖）；diff：跟背景（ref）差多少；whole：整張
export function inkMask(D, W, H, { mode = 'diff', ref = null, bg = null, lo = 12, hi = 60 } = {}) {
  const n = W * H, m = new Float32Array(n);
  if (mode === 'whole') { for (let p = 0; p < n; p++) m[p] = D[p * 4 + 3] / 255; return m; }
  if (mode === 'alpha') { for (let p = 0; p < n; p++) m[p] = D[p * 4 + 3] / 255; return m; }
  const c = bg || borderColor(D, W, H), span = hi - lo;
  for (let p = 0; p < n; p++) {
    const i = p * 4, a = D[i + 3]; if (!a) continue;
    const r = ref ? ref[i] : c[0], g = ref ? ref[i + 1] : c[1], b = ref ? ref[i + 2] : c[2];
    const d = Math.max(Math.abs(D[i] - r), Math.abs(D[i + 1] - g), Math.abs(D[i + 2] - b));
    m[p] = clamp01((d - lo) / span) * (a / 255);
  }
  return m;
}

// 洋蔥皮合成：cur＝這一格照專案設定畫出來的樣子（含背景）；ghosts＝[{ data(透明底畫的), d(距離 1、2…), side('prev'|'next') }]
// 回傳 { px, coverage:[每個 ghost 遮罩>0.5 的比例], mode }；cur 本身不會被改（另外開新陣列）
// extra＝不顯示、只拿來估背景的附近畫格（透明底畫的）：前後格太少時中位數才估得準
export function onionCompose({ W, H, cur, curT, ghosts, extra = [], opacity = ONION_DEF.opacity, falloff = ONION_DEF.falloff, prevColor = ONION_DEF.prevColor, nextColor = ONION_DEF.nextColor, mode = 'auto', alpha = false }) {
  const n = W * H, out = new Uint8ClampedArray(cur);
  const used = mode === 'auto' ? (alpha ? 'alpha' : 'diff') : mode;
  let ref = null;
  const refSet = [curT, ...ghosts.map((g) => g.data), ...extra];
  if (used === 'diff' && refSet.length >= 3) ref = medianRef(refSet);
  const bg = used === 'diff' && !ref ? borderColor(curT, W, H) : null;
  const masks = ghosts.map((g) => inkMask(g.data, W, H, { mode: used, ref, bg }));
  const coverage = masks.map((m) => { let c = 0; for (let p = 0; p < n; p++) if (m[p] > 0.5) c++; return +(c / n).toFixed(5); });
  const cP = hexRgb(prevColor), cN = hexRgb(nextColor);
  const order = ghosts.map((g, k) => k).sort((a, b) => ghosts[b].d - ghosts[a].d);   // 遠的先畫、近的蓋上面
  for (const k of order) {
    const g = ghosts[k], m = masks[k], w = clamp01(opacity * Math.pow(falloff, g.d - 1)), col = g.side === 'prev' ? cP : cN, D = g.data;
    for (let p = 0; p < n; p++) {
      const a = m[p] * w; if (a <= 0) continue;
      const i = p * 4;
      // whole：保留原圖細節再染色；其他：純色筆畫，最好認
      const r = used === 'whole' ? D[i] * 0.45 + col[0] * 0.55 : col[0], gg = used === 'whole' ? D[i + 1] * 0.45 + col[1] * 0.55 : col[1], b = used === 'whole' ? D[i + 2] * 0.45 + col[2] * 0.55 : col[2];
      out[i] = out[i] + (r - out[i]) * a; out[i + 1] = out[i + 1] + (gg - out[i + 1]) * a; out[i + 2] = out[i + 2] + (b - out[i + 2]) * a; out[i + 3] = 255;
    }
  }
  if (used !== 'whole') {   // 這一格自己的筆畫最後蓋回去，保持清楚
    const mc = inkMask(curT, W, H, { mode: used, ref, bg });
    for (let p = 0; p < n; p++) { const a = mc[p]; if (a <= 0) continue; const i = p * 4; for (let q = 0; q < 3; q++) out[i + q] = out[i + q] + (cur[i + q] - out[i + q]) * a; }
  }
  return { px: out, coverage, mode: used };
}

// 兩格的差異：d＝每像素四個通道裡最大的差（0～255）
export function diffPixels(A, B, W, H, { threshold = DIFF_THRESHOLD } = {}) {
  const n = W * H, d = new Uint8Array(n);
  let sum = 0, max = 0, changed = 0, x0 = W, y0 = H, x1 = -1, y1 = -1;
  for (let p = 0; p < n; p++) {
    const i = p * 4;
    const v = Math.max(Math.abs(A[i] - B[i]), Math.abs(A[i + 1] - B[i + 1]), Math.abs(A[i + 2] - B[i + 2]), Math.abs(A[i + 3] - B[i + 3]));
    d[p] = v; sum += v; if (v > max) max = v;
    if (v >= threshold) { changed++; const x = p % W, y = (p / W) | 0; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  return { d, mean_diff: +(sum / n).toFixed(3), max_diff: max, changed_ratio: +(changed / n).toFixed(5), identical: max === 0, bbox: x1 < 0 ? null : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 }, threshold };
}

// 熱圖：底下是 A 的暗灰階（看得出位置），有變化的地方藍→黃→紅（越紅差越多）
const HEAT = [[40, 90, 255], [255, 220, 0], [255, 30, 30]];
export function heatPixels(A, d, W, H, { threshold = DIFF_THRESHOLD } = {}) {
  const n = W * H, out = new Uint8ClampedArray(n * 4);
  for (let p = 0; p < n; p++) {
    const i = p * 4, g = (A[i] * 0.3 + A[i + 1] * 0.59 + A[i + 2] * 0.11) * 0.35 * (A[i + 3] / 255);
    let r = g, gg = g, b = g;
    const v = d[p];
    if (v >= threshold) {
      const t = Math.min(1, v / 128), s = t < 0.5 ? t * 2 : (t - 0.5) * 2, c0 = HEAT[t < 0.5 ? 0 : 1], c1 = HEAT[t < 0.5 ? 1 : 2], a = 0.45 + 0.55 * t;
      r += (c0[0] + (c1[0] - c0[0]) * s - r) * a; gg += (c0[1] + (c1[1] - c0[1]) * s - gg) * a; b += (c0[2] + (c1[2] - c0[2]) * s - b) * a;
    }
    out[i] = r; out[i + 1] = gg; out[i + 2] = b; out[i + 3] = 255;
  }
  return out;
}

// ---------- 差異分析（接力 2b）：一樣只讀像素、回傳數字和清單，不改畫格 ----------
// edge＝分析用的長邊（畫格先縮到這麼大再比）；motion＝動作分數用的更小尺寸（模糊後比，細線位移不會被當大變化）
// jumpK／minJump：分數比附近的基準大 K 倍、而且至少大 minJump 才算突變；window＝基準取前後幾對
export const ANALYZE_DEF = { edge: 160, motion: 48, jumpK: 2.5, minJump: 1, window: 8, minPairs: 4, blankTransparent: 0.995, blankDev: 0.002, alphaMajority: 0.6, orderRatio: 1.08, maxIssues: 300 };

// 素材原圖（拉到分析尺寸、不套位移縮放）的統計：全透明比例、半透明比例、是不是幾乎整張同一色
export function imageStats(D, W, H) {
  const n = W * H; let tr = 0, part = 0, sr = 0, sg = 0, sb = 0;
  for (let p = 0; p < n; p++) { const i = p * 4, a = D[i + 3]; if (!a) { tr++; continue; } if (a < 250) part++; sr += D[i]; sg += D[i + 1]; sb += D[i + 2]; }
  const vis = n - tr, mean = vis ? [sr / vis, sg / vis, sb / vis] : null;
  let dev = 0;
  if (vis) for (let p = 0; p < n; p++) { const i = p * 4; if (!D[i + 3]) continue; if (Math.max(Math.abs(D[i] - mean[0]), Math.abs(D[i + 1] - mean[1]), Math.abs(D[i + 2] - mean[2])) > 24) dev++; }
  const transparent_ratio = tr / n, dev_ratio = dev / n;
  return { transparent_ratio: +transparent_ratio.toFixed(5), partial_ratio: +(part / n).toFixed(5), dev_ratio: +dev_ratio.toFixed(5), mean: mean && mean.map(Math.round), blank: transparent_ratio >= ANALYZE_DEF.blankTransparent ? 'transparent' : transparent_ratio < ANALYZE_DEF.blankDev && dev_ratio < ANALYZE_DEF.blankDev ? 'solid' : null };
  // 去背的單色圖案（透明底＋一顆綠球）不算空白：透明和不透明的分界本身就是內容
}

// 動作分數用的縮圖：灰階（透明的地方當中灰）→ 縮到 motion 長邊 → 盒狀模糊兩次
export function motionPrep(D, W, H, edge = ANALYZE_DEF.motion) {
  const k = Math.min(1, edge / Math.max(W, H)), w = Math.max(2, Math.round(W * k)), h = Math.max(2, Math.round(H * k));
  const sum = new Float32Array(w * h), cnt = new Float32Array(w * h);
  for (let y = 0; y < H; y++) { const yy = Math.min(h - 1, (y * h / H) | 0); for (let x = 0; x < W; x++) { const i = (y * W + x) * 4, a = D[i + 3] / 255, g = (D[i] * 0.3 + D[i + 1] * 0.59 + D[i + 2] * 0.11) * a + 128 * (1 - a), q = yy * w + Math.min(w - 1, (x * w / W) | 0); sum[q] += g; cnt[q]++; } }
  let g = new Float32Array(w * h); for (let q = 0; q < g.length; q++) g[q] = cnt[q] ? sum[q] / cnt[q] : 128;
  const r = Math.max(1, Math.round(Math.max(w, h) * 0.03)), tmp = new Float32Array(w * h);
  for (let pass = 0; pass < 2; pass++) {
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { let s = 0, c = 0; for (let d = -r; d <= r; d++) { const xx = x + d; if (xx >= 0 && xx < w) { s += g[y * w + xx]; c++; } } tmp[y * w + x] = s / c; }
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { let s = 0, c = 0; for (let d = -r; d <= r; d++) { const yy = y + d; if (yy >= 0 && yy < h) { s += tmp[yy * w + x]; c++; } } g[y * w + x] = s / c; }
  }
  return g;
}
export function motionScore(a, b) { let s = 0; for (let q = 0; q < a.length; q++) s += Math.abs(a[q] - b[q]); return s / a.length; }
const median = (v) => { if (!v.length) return 0; const s = v.slice().sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const r3 = (v) => +v.toFixed(3);

// 整段分析。frames＝[{ index, id, name, asset, w, h, hash }]（照要分析的順序）
// getRender(k)＝第 k 個畫格照專案設定畫出來的 RGBA（W×H）；getRaw(k)＝素材原圖拉到 W×H 的 RGBA（同一個素材只會被要一次）
// verifyIdentical(ka, kb)（可省略）＝原尺寸再比一次是不是真的一模一樣（分析尺寸一樣不代表原圖一樣）
// 回傳 { issues, summary, pairs, score_stats, top_pairs, majority }；issues 每筆 { level, code, index|a,b, ... }，訊息是中文、程式碼看 code
export async function analyzeSequence({ frames, W, H, getRender, getRaw, verifyIdentical, opts = {}, onProgress, signal }) {
  const o = { ...ANALYZE_DEF, ...opts }, N = frames.length;
  const stats = new Map(), mot = new Array(N), pairs = [];
  let prev = null;
  for (let k = 0; k < N; k++) {
    if (signal && signal.aborted) throw Object.assign(new Error('cancelled'), { code: 'E_CANCELLED' });
    const f = frames[k];
    if (!stats.has(f.asset)) stats.set(f.asset, imageStats(await getRaw(k), W, H));
    const px = await getRender(k);
    mot[k] = motionPrep(px, W, H, o.motion);
    if (prev) { const d = diffPixels(prev, px, W, H); pairs.push({ a: k - 1, b: k, score: r3(motionScore(mot[k - 1], mot[k])), mean_diff: d.mean_diff, changed_ratio: d.changed_ratio, max_diff: d.max_diff, identical: d.identical }); }
    prev = px;
    if (onProgress && (k % 20 === 0 || k === N - 1)) onProgress((k + 1) / N);
  }
  const issues = [], ref = (k) => ({ index: frames[k].index, id: frames[k].id, name: frames[k].name });
  const st = (k) => stats.get(frames[k].asset);
  // 空白
  const blank = new Set();
  for (let k = 0; k < N; k++) { const s = st(k); if (s.blank) { blank.add(k); issues.push({ level: 'warn', code: 'BLANK', ...ref(k), kind: s.blank, transparent_ratio: s.transparent_ratio, color: s.mean, msg: s.blank === 'transparent' ? `#${frames[k].index} 幾乎整張透明（空白格）` : `#${frames[k].index} 幾乎整張同一個顏色（空白格？）` }); } }
  // 尺寸不一（跟大多數比）
  const sizeCount = new Map(); for (const f of frames) { const key = f.w + 'x' + f.h; sizeCount.set(key, (sizeCount.get(key) || 0) + 1); }
  const majSize = [...sizeCount.entries()].sort((a, b) => b[1] - a[1])[0][0];
  const odd = new Map();   // 畫格 → 它自己的問題（尺寸、透明度）；這種格子前後的突變算在它頭上
  for (let k = 0; k < N; k++) { const key = frames[k].w + 'x' + frames[k].h; if (key !== majSize) { odd.set(k, 'SIZE_MISMATCH'); issues.push({ level: 'warn', code: 'SIZE_MISMATCH', ...ref(k), size: key, majority: majSize, msg: `#${frames[k].index} 是 ${key}，大多數是 ${majSize}` }); } }
  // 透明度異常（跟大多數比；空白格不算）
  const nb = [...Array(N).keys()].filter((k) => !blank.has(k)), hasT = (k) => st(k).transparent_ratio > 0.02;
  const tShare = nb.length ? nb.filter(hasT).length / nb.length : 0, partMed = median(nb.map((k) => st(k).partial_ratio));
  for (const k of nb) {
    const s = st(k), i = frames[k].index;
    if (tShare >= o.alphaMajority && !hasT(k)) odd.has(k) || odd.set(k, 'ALPHA_MISSING'), issues.push({ level: 'warn', code: 'ALPHA_MISSING', ...ref(k), transparent_ratio: s.transparent_ratio, msg: `#${i} 沒有透明背景，其他大多有（存成 JPG 或背景沒去掉？）` });
    else if (tShare <= 1 - o.alphaMajority && hasT(k)) odd.has(k) || odd.set(k, 'ALPHA_UNEXPECTED'), issues.push({ level: 'warn', code: 'ALPHA_UNEXPECTED', ...ref(k), transparent_ratio: s.transparent_ratio, msg: `#${i} 有 ${(s.transparent_ratio * 100).toFixed(1)}% 是透明的，其他大多不透明` });
    if (s.partial_ratio > 0.3 && partMed < 0.05) odd.has(k) || odd.set(k, 'ALPHA_SEMI'), issues.push({ level: 'warn', code: 'ALPHA_SEMI', ...ref(k), partial_ratio: s.partial_ratio, msg: `#${i} 有 ${(s.partial_ratio * 100).toFixed(0)}% 是半透明的（整張被調淡？）` });
  }
  // 完全重複（相鄰）
  for (const p of pairs) {
    if (!p.identical) continue;
    const fa = frames[p.a], fb = frames[p.b];
    const same = fa.asset === fb.asset || (fa.hash && fa.hash === fb.hash);
    let kind = same ? 'same_image' : 'identical_at_analysis_size';
    if (!same && verifyIdentical) kind = (await verifyIdentical(p.a, p.b)) ? 'identical_pixels' : 'near_identical';
    p.dup = kind;
    issues.push({ level: kind === 'near_identical' ? 'info' : 'warn', code: 'DUPLICATE', ...ref(p.b), a: ref(p.a), kind, msg: kind === 'near_identical' ? `#${fb.index} 跟前一格 #${fa.index} 幾乎一樣（原尺寸有小差異）` : `#${fb.index} 跟前一格 #${fa.index} 一模一樣${same ? '（同一張圖）' : ''}；要停久一點用曝光（exposure）比複製畫格好` });
  }
  // 同一張圖在不相鄰的地方又出現（循環動作常見，只當參考）
  const byHash = new Map(); frames.forEach((f, k) => { const h = f.hash || f.asset; if (!byHash.has(h)) byHash.set(h, []); byHash.get(h).push(k); });
  let dupElse = 0;
  for (const ks of byHash.values()) { if (ks.length < 2) continue; const far = ks.filter((k, j) => j > 0 && k - ks[j - 1] > 1); if (!far.length) continue; dupElse++; if (dupElse <= 50) issues.push({ level: 'info', code: 'DUPLICATE_ELSEWHERE', ...ref(ks[0]), also: ks.slice(1).map((k) => frames[k].index), msg: `#${frames[ks[0]].index} 這張圖也出現在 ${ks.slice(1).map((k) => '#' + frames[k].index).join('、')}` }); }
  // 突變：動作分數跟附近的基準比（空白格、重複格旁邊的不算，它們已經有自己的問題）
  const valid = pairs.map((p) => !blank.has(p.a) && !blank.has(p.b) && !p.identical);
  const vs = pairs.filter((p, k) => valid[k]).map((p) => p.score), gm = median(vs);
  const base = pairs.map((p, k) => { const win = []; for (let j = Math.max(0, k - o.window); j <= Math.min(pairs.length - 1, k + o.window); j++) if (Math.abs(j - k) > 1 && valid[j]) win.push(pairs[j].score); return Math.max(win.length >= 2 ? median(win) : gm, gm * 0.5, 0.05); });
  const flag = pairs.map((p, k) => vs.length >= o.minPairs && valid[k] && p.score > base[k] * o.jumpK && p.score - base[k] > o.minJump);
  const used = new Set();
  for (let k = 0; k + 1 < pairs.length; k++) {   // pairs[k]＝(k→k+1)、pairs[k+1]＝(k+1→k+2)：兩邊都突變而且 k、k+2 彼此很像 → k+1 這張放錯位置
    if (!flag[k] || !flag[k + 1]) continue;
    const x = k + 1, around = motionScore(mot[k], mot[k + 2]), b = Math.max(base[k], base[k + 1]);
    if (around > b * o.jumpK * 0.7) continue;
    used.add(k); used.add(k + 1);
    if (odd.has(x)) { const s = issues.find((y) => y.code === odd.get(x) && y.index === frames[x].index); if (s) { s.looks_different = true; s.msg += '；畫出來跟前後兩格差很多'; } continue; }   // 尺寸／透明度不同造成的，不另外報放錯位置
    let best = -1, bc = Infinity;   // 最適合放哪裡：插進 j 和 j+1 之間多出來的「繞路」最小
    for (let j = 0; j + 1 < N; j++) { if (j === k || j === x || blank.has(j) || blank.has(j + 1)) continue; const c = motionScore(mot[j], mot[x]) + motionScore(mot[x], mot[j + 1]) - motionScore(mot[j], mot[j + 1]); if (c < bc) { bc = c; best = j; } }
    issues.push({ level: 'warn', code: 'OUT_OF_PLACE', ...ref(x), score_in: pairs[k].score, score_out: pairs[k + 1].score, neighbors_score: r3(around), baseline: r3(b), suggest_after: best >= 0 ? ref(best) : null, msg: `#${frames[x].index} 跟前後兩格都差很多，但前後兩格彼此很像 → 這張可能放錯位置${best >= 0 ? `（比較像接在 #${frames[best].index} 後面）` : ''}` });
  }
  for (let k = 0; k < pairs.length; k++) {
    if (!flag[k] || used.has(k)) continue;
    const p = pairs[k], cause = odd.get(p.b) || odd.get(p.a) || null;
    issues.push({ level: 'warn', code: 'JUMP', ...ref(p.b), a: ref(p.a), score: p.score, baseline: r3(base[k]), ratio: r3(p.score / base[k]), likely_cause: cause, msg: `#${frames[p.a].index}→#${frames[p.b].index} 變化突然變大（${(p.score / base[k]).toFixed(1)} 倍）：掉格、換場景或順序錯${cause ? '；可能是 ' + cause + ' 造成的' : ''}` });
  }
  // 整段順序：排好的動作「隔一格」通常比「相鄰」差更多；整段亂掉時兩者差不多（突變偵測是跟附近比，整段都亂反而抓不到）
  const d2 = []; for (let k = 0; k + 2 < N; k++) if (![k, k + 1, k + 2].some((q) => blank.has(q) || odd.has(q))) d2.push(motionScore(mot[k], mot[k + 2]));
  const order_ratio = d2.length >= 4 && gm > 0 ? r3(median(d2) / gm) : null;
  if (order_ratio != null && order_ratio < o.orderRatio && gm > o.minJump) issues.push({ level: 'warn', code: 'ORDER_SUSPECT', ...ref(0), order_ratio, msg: `整段順序可能是亂的：隔一格的差異（${median(d2).toFixed(2)}）沒有比相鄰（${gm.toFixed(2)}）大，試試排序（檔名、相似度或姿勢）` });
  const order = { ORDER_SUSPECT: -1, BLANK: 0, OUT_OF_PLACE: 1, JUMP: 2, DUPLICATE: 3, SIZE_MISMATCH: 4, ALPHA_MISSING: 5, ALPHA_UNEXPECTED: 6, ALPHA_SEMI: 7, DUPLICATE_ELSEWHERE: 9 };
  issues.sort((a, b) => (a.index - b.index) || ((order[a.code] ?? 8) - (order[b.code] ?? 8)));
  const summary = {}; for (const x of issues) summary[x.code] = (summary[x.code] || 0) + 1;
  const sorted = vs.slice().sort((a, b) => a - b);
  const score_stats = { median: r3(gm), p90: r3(sorted[Math.floor(sorted.length * 0.9)] || 0), max: r3(sorted[sorted.length - 1] || 0), pairs: pairs.length, jump_detection: vs.length >= o.minPairs, order_ratio };
  const top_pairs = pairs.map((p, k) => ({ k, p })).sort((x, y) => y.p.score - x.p.score).slice(0, 10).map(({ k, p }) => ({ a: frames[p.a].index, b: frames[p.b].index, score: p.score, baseline: r3(base[k]), mean_diff: p.mean_diff, changed_ratio: p.changed_ratio }));
  return { issues: issues.slice(0, o.maxIssues), truncated: issues.length > o.maxIssues, total_issues: issues.length, summary, clean: !issues.some((x) => x.level === 'warn'), score_stats, top_pairs, pairs, majority: { size: majSize, transparent_share: r3(tShare) }, analyzed_at: { width: W, height: H } };
}

// 把幾個問題各畫成一列（前一格｜這格｜後一格，下面是差異熱圖），疊成一張
export function issuesSheet(mk, { W, H, rows }) {
  const sheets = rows.map((r) => ({ title: r.title, c: compareSheet(mk, { W, H, cells: r.cells, heats: r.heats, layout: 'range' }) }));
  const head = 22, w = Math.max(...sheets.map((s) => s.c.width)), h = sheets.reduce((s, x) => s + x.c.height + head, 0);
  const c = mk(w, h), x = c.getContext('2d'); x.fillStyle = '#111215'; x.fillRect(0, 0, w, h);
  let Y = 0; for (const s of sheets) { x.fillStyle = '#ffb74d'; x.font = 'bold 14px sans-serif'; x.fillText(String(s.title).slice(0, 90), 6, Y + 16); x.drawImage(s.c, 0, Y + head); Y += s.c.height + head; }
  return c;
}

// ---------- 排版（要 canvas）----------
function toCanvas(mk, px, W, H) { const c = mk(W, H), x = c.getContext('2d'), im = x.createImageData(W, H); im.data.set(px); x.putImageData(im, 0, 0); return c; }
const label = (x, s, X, Y, col = '#e8e8e8') => { x.fillStyle = col; x.font = '13px sans-serif'; x.fillText(String(s).slice(0, 60), X, Y); };

// 洋蔥皮成品圖：上面一條說明（哪幾格、什麼顏色），下面是合成結果
export function onionSheet(mk, { W, H, px, center, prev, next, prevColor = ONION_DEF.prevColor, nextColor = ONION_DEF.nextColor, legend = true }) {
  const img = toCanvas(mk, px, W, H); if (!legend) return img;
  const top = 24, c = mk(W, H + top), x = c.getContext('2d');
  x.fillStyle = '#1b1c20'; x.fillRect(0, 0, W, top); x.drawImage(img, 0, top);
  let X = 6; const t = (s, col) => { label(x, s, X, 17, col); X += x.measureText(String(s).slice(0, 60)).width + 10; };
  const sw = (col) => { x.fillStyle = col; x.fillRect(X, 6, 12, 12); X += 16; };
  t(`#${center}`);
  if (prev.length) { sw(prevColor); t(`prev ${prev.join(',')}`); }
  if (next.length) { sw(nextColor); t(`next ${next.join(',')}`); }
  return c;
}

// 並排比較成品圖：cells＝[{ px, label }]（同尺寸），heats＝[{ px, label } | null]（第 k 格＝k-1→k 的差異；null＝空格）
// pair：一列 A｜B｜差異；range：上排畫格、下排「跟前一格的差異」
export function compareSheet(mk, { W, H, cells, heats, layout = 'pair', onlyHeat = false }) {
  const lab = 20;
  if (layout === 'pair') {
    const panels = onlyHeat ? [heats[1]] : [cells[0], cells[1], heats[1]];
    const c = mk(W * panels.length + 4 * (panels.length - 1), H + lab), x = c.getContext('2d');
    x.fillStyle = '#1b1c20'; x.fillRect(0, 0, c.width, c.height);
    panels.forEach((p, k) => { const X = k * (W + 4); x.drawImage(toCanvas(mk, p.px, W, H), X, 0); label(x, p.label, X + 4, H + 15); });
    return c;
  }
  const n = cells.length, rows = onlyHeat ? 1 : 2, c = mk(n * W + (n - 1) * 4, rows * (H + lab)), x = c.getContext('2d');
  x.fillStyle = '#1b1c20'; x.fillRect(0, 0, c.width, c.height);
  for (let k = 0; k < n; k++) {
    const X = k * (W + 4);
    if (!onlyHeat) { x.drawImage(toCanvas(mk, cells[k].px, W, H), X, 0); label(x, cells[k].label, X + 4, H + 15); }
    const Y = onlyHeat ? 0 : H + lab, h = heats[k];
    if (h) { x.drawImage(toCanvas(mk, h.px, W, H), X, Y); label(x, h.label, X + 4, Y + H + 15); }
    else label(x, '(start)', X + 4, Y + H / 2);
  }
  return c;
}
