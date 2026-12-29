// AIInterpolationEngine 的背景執行緒（module worker）：RIFE v4.9（MIT）＋ onnxruntime-web（MIT），全部在本機推論。
// 顯示卡（WebGPU）優先；沒有就用 CPU（WebAssembly，很慢）。模型和執行引擎第一次用才下載，之後瀏覽器快取。
//
// 每一對 A、B：
//  1. 推論解析度：顯示卡最多長邊 1280、CPU 最多 512。RIFE 一次能追的位移（推論解析度的像素）有限，
//     所以先用 t=0.5 試原尺寸、1/2、1/4，量「走樣度」（移動的東西有沒有被壓扁、消失或疊成半透明），挑最乾淨的，算完再放大回原尺寸
//  2. 最乾淨的還是走樣很多 → 標「差異太大」（RIFE 追不到這段動作，不假裝成功）
//  3. 補到 32 的倍數（邊緣延伸），RIFE 直接吃任意時間點 t（4 倍、8 倍不用遞迴）
//  4. 有透明：RGB 用預乘 alpha 算一次，alpha 自己再算一次（兩張的 alpha 完全一樣就直接沿用，省一半時間）
let ort = null, sess = null, backend = '';

function post(m, tr) { self.postMessage(m, tr || []); }

// 模型和引擎另外存進 Cache Storage：伺服器送 no-cache，瀏覽器 HTTP 快取不一定留得住 21MB 的檔（12-29 正式站實測重新整理後 onnx 又整個重抓）
const CACHE = 'wj-motion-models';
async function fetchBin(url, what, approxMB) {
  let c = null;
  try {
    c = await caches.open(CACHE);
    const hit = await c.match(url);
    if (hit) { const b = new Uint8Array(await hit.arrayBuffer()); post({ type: 'dl', what, got: b.length, total: b.length }); return b; }
  } catch (e) { c = null; }
  const b = await download(url, what, approxMB);
  if (c) {
    try {
      await c.put(url, new Response(b, { headers: { 'Content-Type': 'application/octet-stream' } }));
      const path = new URL(url).pathname;   // 舊版本（?v= 不一樣）的同一個檔刪掉
      for (const k of await c.keys()) if (new URL(k.url).pathname === path && k.url !== new URL(url).href) await c.delete(k);
    } catch (e) { /* 空間不夠就算了，下次再下載 */ }
  }
  return b;
}

async function download(url, what, approxMB) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${what} HTTP ${r.status}`);
  const total = +r.headers.get('content-length') || Math.round(approxMB * 1048576);
  if (!r.body || !r.body.getReader) return new Uint8Array(await r.arrayBuffer());
  const rd = r.body.getReader(), parts = []; let got = 0, last = 0;
  for (;;) {
    const { done, value } = await rd.read(); if (done) break;
    parts.push(value); got += value.length;
    const now = performance.now(); if (now - last > 150) { last = now; post({ type: 'dl', what, got, total }); }
  }
  post({ type: 'dl', what, got, total: Math.max(total, got) });
  const out = new Uint8Array(got); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

async function init(m) {
  ort = await import(m.ortUrl);
  ort.env.logLevel = 'error';   // 不要把「部分節點放 CPU」這種正常警告印成紅字
  ort.env.wasm.wasmPaths = { mjs: m.mjsUrl, wasm: m.wasmUrl };
  ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;
  ort.env.wasm.wasmBinary = (await fetchBin(m.wasmUrl, 'ort', m.ortMB)).buffer;
  const model = await fetchBin(m.modelUrl, 'model', m.modelMB);
  post({ type: 'stage', stage: 'compile' });
  let gpuWhy = '';
  if (m.prefer !== 'wasm') {
    try {
      const ad = self.navigator.gpu ? await self.navigator.gpu.requestAdapter() : null;
      if (!ad) gpuWhy = 'nogpu';
      else { sess = await ort.InferenceSession.create(model, { executionProviders: ['webgpu'], logSeverityLevel: 3 }); backend = 'webgpu'; }
    } catch (e) { gpuWhy = String((e && e.message) || e).slice(0, 200); sess = null; }
  }
  if (!sess) { sess = await ort.InferenceSession.create(model, { executionProviders: ['wasm'], logSeverityLevel: 3 }); backend = 'wasm'; }
  post({ type: 'ready', backend, gpuWhy, inputs: sess.inputNames });
}

// ---------- 張量 ----------
function canvasOf(img) { const c = new OffscreenCanvas(img.width, img.height); c.getContext('2d').putImageData(img, 0, 0); return c; }
function resize(img, w, h) {
  if (img.width === w && img.height === h) return img;
  const c = new OffscreenCanvas(w, h), x = c.getContext('2d', { willReadFrequently: true });
  x.imageSmoothingQuality = 'high'; x.drawImage(canvasOf(img), 0, 0, w, h);
  return x.getImageData(0, 0, w, h);
}
// RGBA → [1,3,ph,pw]（預乘 alpha、邊緣延伸補到 32 倍數）；alphaOnly＝把 alpha 放進三個通道；flip＝左右鏡像（集成推論用）
function tensorOf(img, pw, ph, alphaOnly, flip) {
  const { width: w, height: h, data: d } = img, N = pw * ph, f = new Float32Array(3 * N);
  for (let y = 0; y < ph; y++) {
    const sy = Math.min(y, h - 1);
    for (let x = 0; x < pw; x++) {
      const sx = flip ? Math.max(0, w - 1 - x) : Math.min(x, w - 1);
      const p = (sy * w + sx) * 4, i = y * pw + x, a = d[p + 3] / 255;
      if (alphaOnly) f[i] = f[N + i] = f[2 * N + i] = a;
      else { f[i] = d[p] / 255 * a; f[N + i] = d[p + 1] / 255 * a; f[2 * N + i] = d[p + 2] / 255 * a; }
    }
  }
  return new ort.Tensor('float32', f, [1, 3, ph, pw]);
}
const hasAlpha = (d) => { for (let i = 3; i < d.length; i += 4) if (d[i] < 255) return true; return false; };
const sameAlpha = (a, b) => { for (let i = 3; i < a.length; i += 4) if (a[i] !== b[i]) return false; return true; };

async function run(t0, t1, t) {
  const r = await sess.run({ img0: t0, img1: t1, timestep: new ort.Tensor('float32', new Float32Array([t]), [1]) });
  return r[sess.outputNames[0]].data;
}
// 集成推論（試過、預設關）：原圖算一次、左右鏡像再算一次翻回來，兩個平均（Practical-RIFE 的 ensemble 做法）。
// 實測 PSNR 只多 0.1dB，但兩個結果位置差一點點時平均會變雙影，動漫線稿特別明顯。
async function runE(P, t) {
  const o1 = await run(P.A, P.B, t);
  if (!P.AF) return o1;
  const o2 = await run(P.AF, P.BF, t), { w, h, pw } = P, N = o1.length / 3;
  for (let c = 0; c < 3; c++) for (let y = 0; y < h; y++) {
    const r = c * N + y * pw;
    for (let x = 0; x < w; x++) o1[r + x] = (o1[r + x] + o2[r + (w - 1 - x)]) * 0.5;
  }
  return o1;
}

// 「沒在動的地方」用原圖：A、B 兩張完全一樣的區域（背景、椅子、桌子），而且離任何有變化的地方夠遠，就直接拿原尺寸的 A。
// 這樣背景不會因為推論縮小再放大而變糊，也不會被旁邊移動的東西拖歪；有變化的地方附近用羽化慢慢接到補幀結果。
// 「有變化」＝A、B 不一樣，或補出來的這張跟 A 差很多（東西移到 A、B 都是背景的中間位置時，靠這個保住，不會被抹掉）。
// 回傳每個像素「用補幀結果的比例」（0＝直接用 A）；整張都在動就回 null（不處理）。
function motionWeight(a, b, m, W, H) {
  const ad = a.data, bd = b.data, md = m.data, N = W * H, ch = new Uint8Array(N);
  let n = 0;
  for (let i = 0, p = 0; i < N; i++, p += 4) {
    const dd = Math.abs(ad[p] - bd[p]) + Math.abs(ad[p + 1] - bd[p + 1]) + Math.abs(ad[p + 2] - bd[p + 2]) + Math.abs(ad[p + 3] - bd[p + 3]);
    const dm = Math.abs(ad[p] - md[p]) + Math.abs(ad[p + 1] - md[p + 1]) + Math.abs(ad[p + 2] - md[p + 2]) + Math.abs(ad[p + 3] - md[p + 3]);
    // 24（0～1020）：吃掉 JPEG 壓縮雜訊；90：放大回原尺寸造成的輕微模糊不算，真的有東西才算
    if (dd > 24 || dm > 90) { ch[i] = 1; n++; }
  }
  if (n > N * 0.6 || n === 0) return null;
  const R = Math.max(4, Math.round(Math.max(W, H) * 0.012));   // 變化區外面再留一圈（1448 寬約 17px），補幀把東西推到的新位置也在這圈內
  // 方框模糊兩次（積分圖）＝「附近有多少變化」→ 有一點點就算在動
  const box = (src) => {
    const S = new Float64Array((W + 1) * (H + 1)), out = new Float32Array(N);
    for (let y = 0; y < H; y++) { let row = 0; for (let x = 0; x < W; x++) { row += src[y * W + x]; S[(y + 1) * (W + 1) + x + 1] = S[y * (W + 1) + x + 1] + row; } }
    for (let y = 0; y < H; y++) {
      const y0 = Math.max(0, y - R), y1 = Math.min(H, y + R + 1);
      for (let x = 0; x < W; x++) {
        const x0 = Math.max(0, x - R), x1 = Math.min(W, x + R + 1);
        out[y * W + x] = (S[y1 * (W + 1) + x1] - S[y0 * (W + 1) + x1] - S[y1 * (W + 1) + x0] + S[y0 * (W + 1) + x0]) / ((y1 - y0) * (x1 - x0));
      }
    }
    return out;
  };
  const d1 = box(ch);
  for (let i = 0; i < N; i++) d1[i] = d1[i] > 0 ? 1 : 0;   // 先往外擴一圈
  const w = box(d1);                                       // 再羽化一圈
  return w;
}

// 「走樣度」：RIFE 追不到動作時，移動的東西會被壓扁、消失，或變成兩張疊在一起的半透明顏色。
// 物體在畫面裡移動時，A、B、中間幀的「顏色分布」應該差不多（同一個東西只是換位置）；
// 量中間幀的顏色直方圖跟 A、B 平均差多少，再除以「直接疊加（淡入淡出）」會差多少
// → 0＝東西都還在、沒有混出新顏色；1＝跟淡入淡出一樣糟（或移動的東西整個不見）。
function lossOf(M, A, B, w, h, pw) {
  const N = A.length / 3, hm = new Float32Array(512), hab = new Float32Array(512), hc = new Float32Array(512);
  const q = (v) => (v <= 0 ? 0 : v >= 1 ? 7 : (v * 8) | 0);
  const bin = (r, g, b) => (q(r) << 6) | (q(g) << 3) | q(b);
  let changed = 0, n = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * pw + x, r = A[i], g = A[N + i], b = A[2 * N + i], r2 = B[i], g2 = B[N + i], b2 = B[2 * N + i];
    hm[bin(M[i], M[N + i], M[2 * N + i])] += 1;
    hab[bin(r, g, b)] += 0.5; hab[bin(r2, g2, b2)] += 0.5;
    hc[bin((r + r2) / 2, (g + g2) / 2, (b + b2) / 2)] += 1;
    if (Math.abs(r - r2) + Math.abs(g - g2) + Math.abs(b - b2) > 0.3) changed++;
    n++;
  }
  if (changed < n * 0.002) return 0;
  let tm = 0, tc = 0; for (let k = 0; k < 512; k++) { tm += Math.abs(hm[k] - hab[k]); tc += Math.abs(hc[k] - hab[k]); }
  return tc < 1 ? 0 : Math.min(1, tm / tc);
}
function prep(a, b, side) {
  const W = a.width, H = a.height, k = side / Math.max(W, H), w = Math.max(16, Math.round(W * k)), h = Math.max(16, Math.round(H * k));
  const pw = Math.ceil(w / 32) * 32, ph = Math.ceil(h / 32) * 32, sa = resize(a, w, h), sb = resize(b, w, h);
  return { w, h, pw, ph, sa, sb, A: tensorOf(sa, pw, ph), B: tensorOf(sb, pw, ph) };
}

async function interp(m) {
  const { W, H, times } = m, o = m.opts || {};
  const a = new ImageData(new Uint8ClampedArray(m.a), W, H), b = new ImageData(new Uint8ClampedArray(m.b), W, H);
  const long = Math.max(W, H), side0 = Math.min(long, o.maxSide || (backend === 'webgpu' ? 1280 : 512));
  // RIFE 一次能追的位移（以推論解析度的像素算）有限：縮小再算常常反而追得到。
  // 先用 t=0.5 試幾種解析度（原尺寸、1/2、1/4，最小 256），挑走樣最少的（差不多時選大的，細節比較多）。
  const sides = [...new Set([side0, Math.round(side0 / 2), Math.round(side0 / 4)].map((s) => Math.max(Math.min(256, side0), s)))];
  const tries = [];
  let best = null;
  for (const s of (o.side ? [o.side] : sides)) {
    const p = prep(a, b, s), out = await run(p.A, p.B, 0.5), g = lossOf(out, p.A.data, p.B.data, p.w, p.h, p.pw);
    tries.push({ side: Math.max(p.w, p.h), loss: +g.toFixed(3) });
    if (!best || g < best.g - 0.03) best = { p, g };
    if (g < 0.05) break;                                  // 已經很乾淨，不用再試更小的
  }
  // 12-29 主人的坐下測試圖實測：鏡像集成兩個結果平均後，臉和線條反而出現雙影（比不平均更糟）→ 預設關，只留著測試用。
  // 保留原圖（keepStatic）預設開。
  const ens = o.ensemble === true, keep = o.keepStatic !== false;
  if (ens) { best.p.AF = tensorOf(best.p.sa, best.p.pw, best.p.ph, false, true); best.p.BF = tensorOf(best.p.sb, best.p.pw, best.p.ph, false, true); }
  const { w, h, pw, ph, sa, sb } = best.p;
  const alpha = hasAlpha(a.data) || hasAlpha(b.data), same = alpha && sameAlpha(a.data, b.data);
  const BAD = o.badLoss || 0.48;   // 12-29 紅球實測：追到的 0.06～0.24（小位移 0.47），追不到的 0.51～0.57
  const stats = { loss: +best.g.toFixed(3), tries, side: Math.max(w, h), scaled: +(w / W).toFixed(3), backend, alpha, alphaSame: same, bad: best.g > BAD, ensemble: ens, keepStatic: keep };
  post({ type: 'stats', id: m.id, stats });
  const AA = alpha && !same ? tensorOf(sa, pw, ph, true) : null, BA = AA ? tensorOf(sb, pw, ph, true) : null;
  const T0 = performance.now();
  for (let n = 0; n < times.length; n++) {
    const t = times[n], rgb = await runE(best.p, t), al = AA ? await run(AA, BA, t) : null, N = pw * ph;
    const out = new ImageData(w, h), d = out.data, src = same ? sa.data : null;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * pw + x, p = (y * w + x) * 4;
      let al1 = al ? al[i] : src ? src[p + 3] / 255 : 1;
      al1 = al1 < 0 ? 0 : al1 > 1 ? 1 : al1;
      const inv = al1 > 0.004 ? 1 / al1 : 0;
      d[p] = rgb[i] * inv * 255; d[p + 1] = rgb[N + i] * inv * 255; d[p + 2] = rgb[2 * N + i] * inv * 255; d[p + 3] = al1 * 255;
    }
    let big = resize(out, W, H);
    if (same && (w !== W || h !== H)) { const bd = big.data, ad = a.data; for (let i = 3; i < bd.length; i += 4) bd[i] = ad[i]; }   // alpha 一樣：用原尺寸的 alpha（邊緣比較銳利）
    if (keep) {
      const wt = motionWeight(a, b, big, W, H);
      if (wt) {
        const bd = big.data, ad = a.data;
        for (let i = 0, p = 0; i < wt.length; i++, p += 4) {
          const k = wt[i];
          if (k >= 1) continue;
          for (let c = 0; c < 4; c++) bd[p + c] = ad[p + c] + (bd[p + c] - ad[p + c]) * k;
        }
      }
    }
    post({ type: 'frame', id: m.id, n, data: big.data.buffer }, [big.data.buffer]);
  }
  stats.msPerFrame = Math.round((performance.now() - T0) / Math.max(1, times.length));
  post({ type: 'done', id: m.id, stats });
}

self.onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.type === 'init') await init(m);
    else if (m.type === 'interp') await interp(m);
  } catch (err) { post({ type: 'error', id: m.id, msg: String((err && err.message) || err) }); }
};
