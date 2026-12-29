// 多圖層（接力 3a）：網站預覽、網站輸出、Agent 輸出共用這一份合成程式（不碰 DOM）。
// 專案 p.layers＝[{ id, name, visible, opacity, blend, below, tx, ty, sc, rot, fit, source, frames, loop, delay_ms, start_ms }]
//   source:'own'＝這層自己的畫格 frames:[{ asset, ms }]（ms＝null 跟專案每秒張數）；loop＝播完從頭（預設 true）；start_ms＝從第幾毫秒開始出現
//   source:'main'＝引用主序列，晚 delay_ms 毫秒（做殘影、雙重曝光之類）
// 原始逐幀模式：每層每個時間點都是「某一張原圖」照設定擺上去，不補幀、不混合相鄰的圖（透明度和混合模式是圖層疊在一起的方式，不會產生原圖以外的動作畫面）。
import { drawFrame, clearBg, renderSample } from './render.js';
import { buildSchedule, sampleAt } from './timeline.js';

export const BLENDS = { normal: 'source-over', multiply: 'multiply', screen: 'screen', overlay: 'overlay', darken: 'darken', lighten: 'lighten', add: 'lighter', difference: 'difference' };
export const LAYER_DEF = { visible: true, opacity: 1, blend: 'normal', below: false, tx: 0, ty: 0, sc: 1, rot: 0, fit: null, source: 'own', frames: [], loop: true, delay_ms: 0, start_ms: 0 };
export const MAX_LAYERS = 16;

export function normLayer(l) { const o = { ...LAYER_DEF, ...l }; o.frames = (o.frames || []).map((f) => ({ asset: f.asset, ms: f.ms == null ? null : +f.ms })); return o; }
export const activeLayers = (st, layers) => (layers || []).filter((l) => l && l.visible !== false && (l.opacity == null || l.opacity > 0) && (l.source === 'main' || (l.frames && l.frames.length)));

// 這層在時間 t（毫秒）要顯示哪一格：回傳 frames 的索引，-1＝這時候不顯示
export function layerIndexAt(l, t, st) {
  if (l.source === 'main') return -1;
  const fr = l.frames || []; if (!fr.length) return -1;
  const per = 1000 / (st.fps || 12);
  const lt = t - (l.start_ms || 0); if (lt < 0) return -1;
  let total = 0; for (const f of fr) total += f.ms == null ? per : f.ms;
  if (total <= 0) return -1;
  let x = lt; if (x >= total) { if (l.loop === false) return -1; x %= total; }
  for (let k = 0; k < fr.length; k++) { const d = fr[k].ms == null ? per : fr[k].ms; if (x < d) return k; x -= d; }
  return fr.length - 1;
}

// 每層在時間 t 的狀態字串（快取、局部重新輸出的雜湊用）
export function layerKey(st, layers, t, mainAt) {
  const act = activeLayers(st, layers); if (!act.length) return '';
  return act.map((l) => (l.source === 'main' ? 'm' + (mainAt ? mainAt(t - (l.delay_ms || 0)) : '') : layerIndexAt(l, t, st))).join(',');
}

// 畫一個時間點：layers 沒有可見的 → 完全照舊用 renderSample（舊專案輸出一個位元組都不變）
// getL(asset id) → { src, asset }；mainSample(t) → 主序列在時間 t 的 sample（source:'main' 用；可以帶 frame＝那一格的畫格物件）
export function renderComposite(ctx, W, H, s, frames, get, st, k, { layers, t = 0, getL, mainSample } = {}) {
  const act = activeLayers(st, layers);
  if (!act.length) return renderSample(ctx, W, H, s, frames, get, st, k);
  let ok = true;
  { const f0 = s && frames[s.i]; clearBg(ctx, W, H, f0 && f0._bg ? { ...st, bg: f0._bg } : st); }
  const drawLayer = (l) => {
    ctx.save();
    ctx.globalCompositeOperation = BLENDS[l.blend] || 'source-over';
    const op = l.opacity == null ? 1 : l.opacity;
    if (l.source === 'main') {
      const ms = mainSample ? mainSample(t - (l.delay_ms || 0)) : null;
      if (ms) { const f = ms.frame || frames[ms.i], A = get(f); if (A && A.src) { const ff = { ...f, tx: f.tx + l.tx, ty: f.ty + l.ty, sc: f.sc * l.sc, rot: (f.rot || 0) + l.rot }; drawFrame(ctx, A.src, A.asset, ff, W, H, st.fit, { k, alpha: op }); } else ok = false; }
    } else {
      const i = layerIndexAt(l, t, st);
      if (i >= 0) { const L = getL(l.frames[i].asset); if (L && L.src) drawFrame(ctx, L.src, L.asset, { tx: l.tx, ty: l.ty, sc: l.sc, rot: l.rot, fit: l.fit }, W, H, st.fit, { k, alpha: op }); else ok = false; }
    }
    ctx.restore();
  };
  for (const l of act) if (l.below) drawLayer(l);
  // 主序列：不再清背景（下面的圖層要留著）
  ok = renderSample(ctx, W, H, s, frames, get, { ...st, _keepBg: true }, k) && ok;
  for (const l of act) if (!l.below) drawLayer(l);
  return ok;
}

// 這個時間點各層要用到哪些素材（呼叫端先載好）
export function layerAssetsAt(st, layers, t) {
  const out = []; for (const l of activeLayers(st, layers)) { if (l.source === 'main') continue; const i = layerIndexAt(l, t, st); if (i >= 0) out.push(l.frames[i].asset); } return out;
}

// 主序列取樣器（source:'main' 圖層用）：frames＝主序列（rawFrames 之後）→ (t) => { i, j, mix, type, frame } 或 null；start(f)＝這格開始的毫秒
export function mainSampler(frames, st) {
  const sc = buildSchedule(frames, st), start = new Map(frames.map((f, i) => [f.id, sc.items[i] ? sc.items[i].start : 0]));
  const at = (tt) => { if (!(tt >= 0) || tt >= sc.total) return null; const s = sampleAt(sc, frames, tt); return s ? { ...s, frame: frames[s.i] } : null; };
  return { at, start: (f) => (f && start.has(f.id) ? start.get(f.id) : 0), total: sc.total };
}