// 時間軸計算（預覽和輸出共用同一套，所以預覽看到的＝輸出的）。
// 幀：{ id, asset, kind:'src'|'gen', ms:null|毫秒（null＝跟著「每秒張數」）, tx, ty, sc, rot, locked, trans:{type, ms} }
//   kind 'gen'＝補幀產生的中間幀（第二、三階段），gen:{ engine, from, to, t }；原始幀永遠不被改寫。
//   trans＝這一幀「結束時」切到下一幀的基礎過渡（淡入淡出、滑動…），佔用這一幀尾端的時間。**這不是智慧補幀**。
export const TRANS = ['cut', 'fade', 'dip', 'slide', 'push', 'zoom', 'wipe'];

export const frameMs = (f, st) => Math.max(1, f.ms != null ? f.ms : 1000 / st.fps);

// 原始逐幀模式（st.rawMode）：補幀產生的幀不播、過渡一律硬切 → 每一格都是匯入的原圖，不產生任何中間／混合畫面。
// 網站預覽、網站輸出、Agent 輸出都走這裡（12-29 Agent 操作升級）。
export function rawFrames(frames, st) {
  if (!st || !st.rawMode) return frames;
  return frames.filter((f) => f.kind !== 'gen').map((f) => (f.trans && f.trans.type !== 'cut' ? { ...f, trans: { type: 'cut', ms: 0 } } : f));
}

// 播放方式：loop／once 照原順序；pingpong＝往返（尾端接反向，頭尾不重複）
export function expandPlay(frames, mode) {
  if (mode !== 'pingpong' || frames.length < 3) return frames;
  return frames.concat(frames.slice(1, -1).reverse().map((f) => ({ ...f, trans: { type: 'cut', ms: 0 } })));
}

// 每一幀實際顯示多久（依 id）。補幀選「維持總長度」（gen.keep）時，原始幀 A 原本的時間
// 平分給 A 和它後面那幾張中間幀（等於提高播放幀率）；選「慢動作」的中間幀照自己的 ms。
export function durations(frames, st) {
  const d = new Map();
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i]; if (d.has(f.id)) continue;
    if (f.kind !== 'gen') {
      let n = 0;
      while (i + 1 + n < frames.length) { const g = frames[i + 1 + n]; if (g.kind === 'gen' && g.gen && g.gen.from === f.id && g.gen.keep) n++; else break; }
      const base = frameMs(f, st);
      if (n) { const each = base / (n + 1); d.set(f.id, each); for (let k = 1; k <= n; k++) d.set(frames[i + k].id, each); i += n; }
      else d.set(f.id, base);
    } else d.set(f.id, frameMs(f, st));
  }
  return d;
}

export function buildSchedule(frames, st) {
  const items = []; let t = 0;
  const dm = durations(frames, st);
  for (let i = 0; i < frames.length; i++) { const d = dm.get(frames[i].id); items.push({ start: t, dur: d }); t += d; }
  return { items, total: t };
}

// 補幀產生的中間幀還在不在原本那兩張原始幀中間（使用者重排順序後可能跑掉）
export function genStale(frames, i) {
  const g = frames[i]; if (g.kind !== 'gen' || !g.gen) return false;
  let a = i - 1; while (a >= 0 && frames[a].kind === 'gen') a--;
  let b = i + 1; while (b < frames.length && frames[b].kind === 'gen') b++;
  return !(frames[a] && frames[a].id === g.gen.from && frames[b] && frames[b].id === g.gen.to);
}

// 時間軸上相鄰的原始幀配對（中間可能夾著補幀）：[{ a, b, gens:[索引] }]；from／to 限制範圍（索引）
export function srcPairs(frames, from = 0, to = frames.length - 1) {
  const out = []; let last = -1;
  for (let i = from; i <= to; i++) {
    if (frames[i].kind === 'gen') continue;
    if (last >= 0) { const gens = []; for (let k = last + 1; k < i; k++) gens.push(k); out.push({ a: last, b: i, gens }); }
    last = i;
  }
  return out;
}

export function indexAt(sched, t) {
  const it = sched.items; if (!it.length) return -1;
  let lo = 0, hi = it.length - 1;
  if (t >= sched.total) return hi;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (it[m].start <= t) lo = m; else hi = m - 1; }
  return lo;
}

// 時間 t（毫秒）要畫什麼：{ i, j（下一幀或 -1）, mix 0～1, type }
export function sampleAt(sched, frames, t) {
  const i = indexAt(sched, t);
  if (i < 0) return null;
  const it = sched.items[i], f = frames[i], tr = f.trans || { type: 'cut', ms: 0 };
  if (tr.type !== 'cut' && tr.ms > 0 && i + 1 < frames.length) {
    const tms = Math.min(tr.ms, it.dur), local = t - it.start;
    if (local >= it.dur - tms) return { i, j: i + 1, mix: Math.min(1, (local - (it.dur - tms)) / tms), type: tr.type };
  }
  return { i, j: -1, mix: 0, type: 'cut' };
}

export const sampleKey = (s) => (s ? s.i + '|' + s.j + '|' + s.mix.toFixed(4) : '-');
