// 找一條「相鄰兩張差異總和最小」的路徑（開放路徑的旅行推銷員問題）：
//   最近鄰（試很多個起點）→ 2-opt 反轉區段改善。可以指定起點、終點。
// D＝n×n 的距離（Float32Array，D[i*n+j]），回傳 { order, cost }
export function solvePath(D, n, { start = -1, end = -1, maxStarts = 60 } = {}) {
  if (n <= 1) return { order: n ? [0] : [], cost: 0 };
  const d = (i, j) => D[i * n + j];
  const cost = (o) => { let c = 0; for (let k = 0; k + 1 < o.length; k++) c += d(o[k], o[k + 1]); return c; };
  function nn(s) {
    const used = new Uint8Array(n), o = [s]; used[s] = 1;
    if (end >= 0 && end !== s) used[end] = 1;
    while (o.length < n - (end >= 0 && end !== s ? 1 : 0)) {
      const a = o[o.length - 1]; let best = -1, bd = Infinity;
      for (let j = 0; j < n; j++) if (!used[j] && d(a, j) < bd) { bd = d(a, j); best = j; }
      used[best] = 1; o.push(best);
    }
    if (end >= 0 && end !== s) o.push(end);
    return o;
  }
  let starts = [];
  if (start >= 0) starts = [start];
  else if (n <= maxStarts) starts = [...Array(n).keys()].filter((i) => i !== end);
  else { for (let k = 0; k < maxStarts; k++) starts.push(Math.floor((k * n) / maxStarts)); starts = starts.filter((i) => i !== end); }
  if (end >= 0 && start < 0) {   // 只指定終點：反過來從終點出發找，最後再倒回來
    const r = solvePath(D, n, { start: end, maxStarts });
    return { order: r.order.reverse(), cost: r.cost };
  }
  let best = null, bc = Infinity;
  for (const s of starts) { const o = nn(s), c = cost(o); if (c < bc) { bc = c; best = o; } }
  // 2-opt：反轉 order[i..j]，看兩端的接點有沒有變短。固定的起點／終點不動。
  const lo = start >= 0 ? 1 : 0, hi = end >= 0 ? n - 2 : n - 1;
  const o = best;
  for (let pass = 0; pass < 60; pass++) {
    let improved = false;
    for (let i = lo; i < hi; i++) for (let j = i + 1; j <= hi; j++) {
      const before = (i > 0 ? d(o[i - 1], o[i]) : 0) + (j < n - 1 ? d(o[j], o[j + 1]) : 0);
      const after = (i > 0 ? d(o[i - 1], o[j]) : 0) + (j < n - 1 ? d(o[i], o[j + 1]) : 0);
      if (after < before - 1e-9) {
        for (let a = i, b = j; a < b; a++, b--) { const t = o[a]; o[a] = o[b]; o[b] = t; }
        improved = true;
      }
    }
    if (!improved) break;
  }
  return { order: o, cost: cost(o) };
}

// 銜接檢查：相鄰兩張的距離明顯比「每張跟最像的那張」的典型距離大 → 可能不自然
// 回傳每個接點（k 和 k+1 之間）是不是可疑
// 兩個條件都要成立：比「每張跟最像那張的典型距離」大 factor 倍，而且明顯偏離這條路徑上其他接點（中位數＋4×MAD）。
// 特徵距離會壓縮（12-29 範例少 2 張時那個接點只有平常的 1.56 倍），所以 factor 不能太大。
export function weakLinks(D, n, order, factor = 1.35) {
  const nn = [];
  for (let i = 0; i < n; i++) { let m = Infinity; for (let j = 0; j < n; j++) if (j !== i && D[i * n + j] < m) m = D[i * n + j]; if (isFinite(m)) nn.push(m); }
  nn.sort((a, b) => a - b);
  const typ = nn.length ? nn[nn.length >> 1] : 0;
  const ed = []; for (let k = 0; k + 1 < order.length; k++) ed.push(D[order[k] * n + order[k + 1]]);
  const s = ed.slice().sort((a, b) => a - b), med = s.length ? s[s.length >> 1] : 0;
  const dev = ed.map((x) => Math.abs(x - med)).sort((a, b) => a - b), mad = Math.max(dev.length ? dev[dev.length >> 1] : 0, med * 0.05);
  return { weak: ed.map((x) => typ > 0 && x > typ * factor && x > med + 4 * mad), typical: typ };
}
