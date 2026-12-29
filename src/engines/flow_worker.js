// OpticalFlowEngine 的背景執行緒（classic worker）：OpenCV.js（Apache-2.0）在本機算光流，
// 依像素的移動向量產生中間畫面（不是把兩張疊在一起）。另外也負責 ORB 特徵點對齊。
//
// 補幀流程（每一對 A、B）：
//  1. 縮到工作解析度（長邊約 448）轉灰階，Farnebäck 雙向光流：F（A→B）、R（B→A）
//  2. 前後向一致性檢查：A 的像素照 F 走到 B，再照 R 走回來，回不到原位＝被遮住／估錯 → 權重降低
//  3. 對每個時間點 t：把 A 的像素沿 t·F「推」到 t 時刻的位置（記下回 A 的向量），B 同理沿 (1-t)·R，
//     推不到的洞用金字塔（push-pull）補；回到原解析度後，各自從 A、B 取樣（反向變形），
//     依時間遠近和可見度加權混合。遮住的區域只從看得到的那一張取。
let cv = null;

async function loadCv(url) {
  if (cv) return cv;
  importScripts(url);
  let m = self.cv;
  // OpenCV.js 4.10 的 cv 是 Promise，解出來的模組本身也有 then()；直接 await 會無限遞迴卡住，所以包一層物件
  if (m && typeof m.then === 'function' && !m.Mat) m = (await new Promise((res) => m.then((mod) => res({ mod })))).mod;
  if (m && typeof m.then === 'function') try { delete m.then; } catch (e) {}
  if (!m.Mat) await new Promise((res) => { m.onRuntimeInitialized = res; });
  cv = m;
  return cv;
}

// RGBA（未預乘）→ 工作解析度灰階（透明當中灰）
function grayDown(rgba, W, H, w, h) {
  const out = new Uint8Array(w * h), sx = W / w, sy = H / h;
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor(y * sy), y1 = Math.max(y0 + 1, Math.floor((y + 1) * sy));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor(x * sx), x1 = Math.max(x0 + 1, Math.floor((x + 1) * sx));
      let s = 0, n = 0;
      for (let yy = y0; yy < y1 && yy < H; yy++) for (let xx = x0; xx < x1 && xx < W; xx++) {
        const p = (yy * W + xx) * 4, a = rgba[p + 3] / 255;
        s += (0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2]) * a + 128 * (1 - a); n++;
      }
      out[y * w + x] = n ? s / n : 128;
    }
  }
  return out;
}

function farneback(g0, g1, w, h, o) {
  const a = new cv.Mat(h, w, cv.CV_8UC1), b = new cv.Mat(h, w, cv.CV_8UC1), f = new cv.Mat();
  a.data.set(g0); b.data.set(g1);
  cv.calcOpticalFlowFarneback(a, b, f, 0.5, o.levels, o.win, o.iters, o.polyN, o.polySigma, 0);
  const out = new Float32Array(f.data32F);
  a.delete(); b.delete(); f.delete();
  return out;   // 交錯 x,y
}

// 流場整理：Farnebäck 的視窗很大，靜止的背景常被旁邊移動的東西「拖著走」。
// 每個像素在幾個候選向量（自己的、零位移、上下左右 3／8／16px 外鄰居的）裡挑 5×5 區塊最吻合的那個，跑兩輪（類似 PatchMatch 的傳播）。
// 大位移用：縮小到約 128px 寬，8×8 區塊在 ±30% 畫面寬的範圍裡全搜尋，得到每個區塊的粗略向量（當成候選）
function blockMatch(ga, gb, w, h) {
  const s = Math.max(1, Math.round(w / 128)), cw = Math.floor(w / s), ch = Math.floor(h / s);
  const down = (g) => { const o = new Float32Array(cw * ch); for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) { let t = 0; for (let yy = 0; yy < s; yy++) for (let xx = 0; xx < s; xx++) t += g[(y * s + yy) * w + x * s + xx]; o[y * cw + x] = t / (s * s); } return o; };
  const a = down(ga), b = down(gb), B = 8, bw = Math.ceil(cw / B), bh = Math.ceil(ch / B), S = Math.round(cw * 0.3);
  const vec = new Float32Array(bw * bh * 2), tex = new Float32Array(bw * bh);
  for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) {
    const x0 = bx * B, y0 = by * B, x1 = Math.min(cw, x0 + B), y1 = Math.min(ch, y0 + B);
    let mean = 0, n = 0; for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { mean += a[y * cw + x]; n++; } mean /= n;
    let v = 0; for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) v += Math.abs(a[y * cw + x] - mean);
    tex[by * bw + bx] = v / n;
    let best = Infinity, vx = 0, vy = 0;
    for (let dy = -S; dy <= S; dy++) for (let dx = -S; dx <= S; dx++) {
      if (x0 + dx < 0 || y0 + dy < 0 || x1 + dx > cw || y1 + dy > ch) continue;
      let sad = 0.6 * Math.hypot(dx, dy) * n / 64;   // 一樣像時選位移小的
      for (let y = y0; y < y1 && sad < best; y++) for (let x = x0; x < x1; x++) sad += Math.abs(a[y * cw + x] - b[(y + dy) * cw + x + dx]);
      if (sad < best) { best = sad; vx = dx; vy = dy; }
    }
    vec[(by * bw + bx) * 2] = vx * s; vec[(by * bw + bx) * 2 + 1] = vy * s;
  }
  return { vec, bw, bh, cell: B * s };
}

function refine(F, ga, gb, w, h) {
  const R = 3, offs = [[0, 0], [3, 0], [-3, 0], [0, 3], [0, -3], [8, 0], [-8, 0], [0, 8], [0, -8], [16, 0], [-16, 0], [0, 16], [0, -16]];
  const bm = blockMatch(ga, gb, w, h);
  const sad = (x, y, fx, fy, lim) => {
    let s = 0;
    for (let dy = -R; dy <= R; dy++) {
      const ya = Math.min(h - 1, Math.max(0, y + dy)), yb = Math.min(h - 1, Math.max(0, Math.round(y + dy + fy)));
      for (let dx = -R; dx <= R; dx++) {
        const xa = Math.min(w - 1, Math.max(0, x + dx)), xb = Math.min(w - 1, Math.max(0, Math.round(x + dx + fx)));
        s += Math.abs(ga[ya * w + xa] - gb[yb * w + xb]);
      }
      if (s >= lim) return s;
    }
    return s;
  };
  let cur = F;
  for (let pass = 0; pass < 3; pass++) {
    const nxt = new Float32Array(cur.length);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x;
      let bx = cur[i * 2], by = cur[i * 2 + 1], best = sad(x, y, bx, by, Infinity) - 8;   // 自己的向量稍微優先（少跳動）
      const z = sad(x, y, 0, 0, best); if (z < best) { best = z; bx = 0; by = 0; }
      if (pass === 0) {   // 區塊比對的候選（自己這格＋上下左右格）
        const cx0 = Math.min(bm.bw - 1, (x / bm.cell) | 0), cy0 = Math.min(bm.bh - 1, (y / bm.cell) | 0);
        for (const [ox, oy] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const cx = cx0 + ox, cy = cy0 + oy; if (cx < 0 || cy < 0 || cx >= bm.bw || cy >= bm.bh) continue;
          const vx = bm.vec[(cy * bm.bw + cx) * 2], vy = bm.vec[(cy * bm.bw + cx) * 2 + 1];
          const s = sad(x, y, vx, vy, best); if (s < best) { best = s; bx = vx; by = vy; }
        }
      }
      for (let k = 1; k < offs.length; k++) {
        const xx = x + offs[k][0], yy = y + offs[k][1]; if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
        const j = yy * w + xx, cx = cur[j * 2], cy = cur[j * 2 + 1];
        if (Math.abs(cx - bx) + Math.abs(cy - by) < 0.5) continue;
        const s = sad(x, y, cx, cy, best); if (s < best) { best = s; bx = cx; by = cy; }
      }
      nxt[i * 2] = bx; nxt[i * 2 + 1] = by;
    }
    cur = nxt;
  }
  return cur;
}

// 雙線性取樣（2 通道交錯的流場）
function samp2(F, w, h, x, y, out) {
  if (x < 0) x = 0; else if (x > w - 1) x = w - 1;
  if (y < 0) y = 0; else if (y > h - 1) y = h - 1;
  const x0 = x | 0, y0 = y | 0, x1 = Math.min(w - 1, x0 + 1), y1 = Math.min(h - 1, y0 + 1), fx = x - x0, fy = y - y0;
  const i00 = (y0 * w + x0) * 2, i10 = (y0 * w + x1) * 2, i01 = (y1 * w + x0) * 2, i11 = (y1 * w + x1) * 2;
  const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
  out[0] = F[i00] * w00 + F[i10] * w10 + F[i01] * w01 + F[i11] * w11;
  out[1] = F[i00 + 1] * w00 + F[i10 + 1] * w10 + F[i01 + 1] * w01 + F[i11 + 1] * w11;
}
function samp1(C, w, h, x, y) {
  if (x < 0) x = 0; else if (x > w - 1) x = w - 1;
  if (y < 0) y = 0; else if (y > h - 1) y = h - 1;
  const x0 = x | 0, y0 = y | 0, x1 = Math.min(w - 1, x0 + 1), y1 = Math.min(h - 1, y0 + 1), fx = x - x0, fy = y - y0;
  return C[y0 * w + x0] * (1 - fx) * (1 - fy) + C[y0 * w + x1] * fx * (1 - fy) + C[y1 * w + x0] * (1 - fx) * fy + C[y1 * w + x1] * fx * fy;
}

// 前後向一致性：回傳每個像素的可信度 0.02～1，和「不一致」的比例
function consistency(F, R, w, h) {
  const c = new Float32Array(w * h), t = [0, 0];
  let bad = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, fx = F[i * 2], fy = F[i * 2 + 1], qx = x + fx, qy = y + fy;
    if (qx < -0.5 || qy < -0.5 || qx > w - 0.5 || qy > h - 0.5) { c[i] = 0.3; continue; }   // 走出畫面
    samp2(R, w, h, qx, qy, t);
    const e2 = (fx + t[0]) ** 2 + (fy + t[1]) ** 2, thr = 0.01 * (fx * fx + fy * fy + t[0] * t[0] + t[1] * t[1]) + 0.5;
    if (e2 <= thr) c[i] = 1; else { c[i] = Math.max(0.02, thr / e2); bad++; }
  }
  return { c, bad: bad / (w * h) };
}

// 把來源的像素沿向量 s·V 推到新位置，在那裡記下「回到來源」的向量 -s·V（雙線性分攤）
function splat(V, conf, w, h, s) {
  const vx = new Float32Array(w * h), vy = new Float32Array(w * h), wt = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, dx = V[i * 2] * s, dy = V[i * 2 + 1] * s, c = conf[i];
    const tx = x + dx, ty = y + dy, x0 = Math.floor(tx), y0 = Math.floor(ty), fx = tx - x0, fy = ty - y0;
    for (let k = 0; k < 4; k++) {
      const xx = x0 + (k & 1), yy = y0 + (k >> 1);
      if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
      const ww = ((k & 1) ? fx : 1 - fx) * ((k >> 1) ? fy : 1 - fy) * c;
      if (ww <= 0) continue;
      const j = yy * w + xx; vx[j] -= dx * ww; vy[j] -= dy * ww; wt[j] += ww;
    }
  }
  const vis = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) { if (wt[i] > 1e-6) { vx[i] /= wt[i]; vy[i] /= wt[i]; } vis[i] = Math.min(1, wt[i]); }
  pushPull([vx, vy], vis.slice(), w, h);
  const out = new Float32Array(w * h * 2);
  for (let i = 0; i < w * h; i++) { out[i * 2] = vx[i]; out[i * 2 + 1] = vy[i]; }
  return { V: out, vis };
}

// 金字塔補洞：可信度不到 1 的地方，用下一層（較粗）的平均值補
function pushPull(ch, c, w, h) {
  if (w <= 1 && h <= 1) return;
  const w2 = Math.ceil(w / 2), h2 = Math.ceil(h / 2), c2 = new Float32Array(w2 * h2), ch2 = ch.map(() => new Float32Array(w2 * h2));
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, j = (y >> 1) * w2 + (x >> 1), a = c[i];
    c2[j] += a; for (let k = 0; k < ch.length; k++) ch2[k][j] += ch[k][i] * a;
  }
  for (let j = 0; j < w2 * h2; j++) { const s = c2[j]; if (s > 1e-6) for (let k = 0; k < ch.length; k++) ch2[k][j] /= s; c2[j] = Math.min(1, s); }
  if (w2 > 1 || h2 > 1) pushPull(ch2, c2, w2, h2);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, a = c[i]; if (a >= 1) continue;
    const u = (x + 0.5) / 2 - 0.5, v = (y + 0.5) / 2 - 0.5;
    for (let k = 0; k < ch.length; k++) ch[k][i] = ch[k][i] * a + samp1(ch2[k], w2, h2, u, v) * (1 - a);
  }
}

function premul(rgba) {
  const n = rgba.length, f = new Float32Array(n);
  for (let i = 0; i < n; i += 4) { const a = rgba[i + 3] / 255; f[i] = rgba[i] * a; f[i + 1] = rgba[i + 1] * a; f[i + 2] = rgba[i + 2] * a; f[i + 3] = rgba[i + 3]; }
  return f;
}
function sampRGBA(P, W, H, x, y, out) {
  if (x < 0) x = 0; else if (x > W - 1) x = W - 1;
  if (y < 0) y = 0; else if (y > H - 1) y = H - 1;
  const x0 = x | 0, y0 = y | 0, x1 = Math.min(W - 1, x0 + 1), y1 = Math.min(H - 1, y0 + 1), fx = x - x0, fy = y - y0;
  const a = (y0 * W + x0) * 4, b = (y0 * W + x1) * 4, c = (y1 * W + x0) * 4, d = (y1 * W + x1) * 4;
  const wa = (1 - fx) * (1 - fy), wb = fx * (1 - fy), wc = (1 - fx) * fy, wd = fx * fy;
  for (let k = 0; k < 4; k++) out[k] = P[a + k] * wa + P[b + k] * wb + P[c + k] * wc + P[d + k] * wd;
}

const DEF = { work: 448, levels: 5, win: 25, iters: 5, polyN: 7, polySigma: 1.5 };

async function interp(m) {
  const o = { ...DEF, ...(m.opts || {}) };
  const { W, H } = m, A = new Uint8ClampedArray(m.a), B = new Uint8ClampedArray(m.b);
  const k = Math.min(1, o.work / Math.max(W, H)), w = Math.max(8, Math.round(W * k)), h = Math.max(8, Math.round(H * k));
  const kx = w / W, ky = h / H;
  post({ type: 'stage', id: m.id, stage: 'flow' });
  const g0 = grayDown(A, W, H, w, h), g1 = grayDown(B, W, H, w, h);
  const F = refine(farneback(g0, g1, w, h, o), g0, g1, w, h), R = refine(farneback(g1, g0, w, h, o), g1, g0, w, h);
  const cA = consistency(F, R, w, h), cB = consistency(R, F, w, h);
  // 移動量（工作解析度）：第 95 百分位，換成畫面對角線的比例
  const mags = new Float32Array(w * h); for (let i = 0; i < w * h; i++) mags[i] = cA.c[i] >= 1 ? Math.hypot(F[i * 2], F[i * 2 + 1]) : 0;   // 只算前後向一致（可信）的像素
  // 用第 99 百分位（移動的東西常常只佔畫面一小塊）
  const sorted = mags.slice().sort(), p95 = sorted[Math.floor(sorted.length * 0.99)], diag = Math.hypot(w, h);
  // 解釋不了的變化：A、B 有變的像素裡，照光流移過去還是對不上的比例（光流整個失敗時這個會很高）
  let changed = 0, unexpl = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x; if (Math.abs(g0[i] - g1[i]) <= 20) continue; changed++;
    const qx = Math.min(w - 1, Math.max(0, Math.round(x + F[i * 2]))), qy = Math.min(h - 1, Math.max(0, Math.round(y + F[i * 2 + 1])));
    if (Math.abs(g0[i] - g1[qy * w + qx]) > 20) unexpl++;
  }
  const stats = { occl: +((cA.bad + cB.bad) / 2).toFixed(3), motion: +(p95 / diag).toFixed(3), motionPx: +(p95 / k).toFixed(1), changed: +(changed / (w * h)).toFixed(3), unexplained: changed ? +(unexpl / changed).toFixed(3) : 0, work: [w, h] };
  post({ type: 'stats', id: m.id, stats });
  const PA = premul(A), PB = premul(B), sa = [0, 0, 0, 0], sb = [0, 0, 0, 0], v = [0, 0];
  for (let n = 0; n < m.times.length; n++) {
    const t = m.times[n];
    const s0 = splat(F, cA.c, w, h, t), s1 = splat(R, cB.c, w, h, 1 - t);
    const out = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) {
      const u = (y + 0.5) * ky - 0.5;
      for (let x = 0; x < W; x++) {
        const q = (x + 0.5) * kx - 0.5;
        samp2(s0.V, w, h, q, u, v); sampRGBA(PA, W, H, x + v[0] / kx, y + v[1] / ky, sa);
        samp2(s1.V, w, h, q, u, v); sampRGBA(PB, W, H, x + v[0] / kx, y + v[1] / ky, sb);
        let a0 = (1 - t) * samp1(s0.vis, w, h, q, u), a1 = t * samp1(s1.vis, w, h, q, u);
        if (a0 + a1 < 1e-3) { a0 = 1 - t; a1 = t; }
        const z = 1 / (a0 + a1), i = (y * W + x) * 4;
        const al = (sa[3] * a0 + sb[3] * a1) * z;
        if (al < 0.5) { out[i + 3] = 0; continue; }
        const ia = 255 / al;
        out[i] = (sa[0] * a0 + sb[0] * a1) * z * ia; out[i + 1] = (sa[1] * a0 + sb[1] * a1) * z * ia; out[i + 2] = (sa[2] * a0 + sb[2] * a1) * z * ia; out[i + 3] = al;
      }
    }
    post({ type: 'frame', id: m.id, n, data: out.buffer }, [out.buffer]);
  }
  post({ type: 'done', id: m.id, stats });
}

// ORB 特徵點對齊：找出把 B 對到 A 的相似變換（縮放、旋轉、平移），用自己的 RANSAC（兩點決定一個相似變換）
function alignOrb(m) {
  const { w, h } = m;
  const a = new cv.Mat(h, w, cv.CV_8UC1), b = new cv.Mat(h, w, cv.CV_8UC1);
  a.data.set(new Uint8Array(m.a)); b.data.set(new Uint8Array(m.b));
  const orb = new cv.ORB(1500), ka = new cv.KeyPointVector(), kb = new cv.KeyPointVector(), da = new cv.Mat(), dbm = new cv.Mat(), none = new cv.Mat();
  orb.detectAndCompute(a, none, ka, da); orb.detectAndCompute(b, none, kb, dbm);
  const pairs = [];
  if (da.rows >= 8 && dbm.rows >= 8) {
    const bf = new cv.BFMatcher(cv.NORM_HAMMING, false), mv = new cv.DMatchVectorVector();
    bf.knnMatch(dbm, da, mv, 2);
    for (let i = 0; i < mv.size(); i++) {
      const v = mv.get(i); if (v.size() < 2) continue;
      const m0 = v.get(0), m1 = v.get(1);
      if (m0.distance < 0.75 * m1.distance) { const p = kb.get(m0.queryIdx).pt, q = ka.get(m0.trainIdx).pt; pairs.push([p.x, p.y, q.x, q.y]); }
    }
    bf.delete(); mv.delete();
  }
  const nA = ka.size(), nB = kb.size();
  [a, b, orb, ka, kb, da, dbm, none].forEach((x) => x.delete());
  if (pairs.length < 8) return { ok: false, why: 'few', matches: pairs.length, keypoints: [nA, nB] };
  // RANSAC：隨機挑兩對點算相似變換，數有幾對落在 3px 內
  const fit = (p1, p2) => {
    const dx = p2[0] - p1[0], dy = p2[1] - p1[1], ex = p2[2] - p1[2], ey = p2[3] - p1[3];
    const den = dx * dx + dy * dy; if (den < 25) return null;
    const ca = (dx * ex + dy * ey) / den, sa = (dx * ey - dy * ex) / den;   // s·cosθ, s·sinθ
    return { ca, sa, tx: p1[2] - (ca * p1[0] - sa * p1[1]), ty: p1[3] - (sa * p1[0] + ca * p1[1]) };
  };
  const thr = Math.max(2.5, Math.hypot(w, h) * 0.006);
  let best = null, bestIn = [];
  let seed = 12345; const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  for (let it = 0; it < 600; it++) {
    const i = Math.floor(rnd() * pairs.length), j = Math.floor(rnd() * pairs.length); if (i === j) continue;
    const T = fit(pairs[i], pairs[j]); if (!T) continue;
    const inl = [];
    for (let k = 0; k < pairs.length; k++) { const p = pairs[k], X = T.ca * p[0] - T.sa * p[1] + T.tx, Y = T.sa * p[0] + T.ca * p[1] + T.ty; if (Math.hypot(X - p[2], Y - p[3]) < thr) inl.push(k); }
    if (inl.length > bestIn.length) { best = T; bestIn = inl; }
  }
  if (!best || bestIn.length < 8) return { ok: false, why: 'few', matches: pairs.length, inliers: bestIn.length };
  // 用所有內點重算（最小平方相似變換）
  let mx = 0, my = 0, nx = 0, ny = 0; for (const k of bestIn) { const p = pairs[k]; mx += p[0]; my += p[1]; nx += p[2]; ny += p[3]; }
  const N = bestIn.length; mx /= N; my /= N; nx /= N; ny /= N;
  let sxx = 0, sxy = 0, ss = 0;
  for (const k of bestIn) { const p = pairs[k], x = p[0] - mx, y = p[1] - my, u = p[2] - nx, v = p[3] - ny; sxx += x * u + y * v; sxy += x * v - y * u; ss += x * x + y * y; }
  const ca = sxx / ss, sa = sxy / ss;
  const T = { ca, sa, tx: nx - (ca * mx - sa * my), ty: ny - (sa * mx + ca * my) };
  return { ok: true, scale: Math.hypot(ca, sa), rot: (Math.atan2(sa, ca) * 180) / Math.PI, T, inliers: N, matches: pairs.length };
}

const post = (m, tr) => self.postMessage(m, tr || []);
self.onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.type === 'init') { const t0 = performance.now(); await loadCv(m.cvUrl); post({ type: 'ready', ms: Math.round(performance.now() - t0) }); }
    else if (m.type === 'interp') await interp(m);
    else if (m.type === 'align') post({ type: 'aligned', id: m.id, r: alignOrb(m) });
  } catch (err) { post({ type: 'error', id: m.id, msg: String((err && err.message) || err) }); }
};
