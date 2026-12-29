// 場景／分鏡（接力 3b）：網站和 Agent 共用（不碰 DOM）。
// 專案 p.scenes＝[{ id, name, start: 畫格 id, fps: null|數字, bg: null|'#rrggbb', note }]
//   一個場景＝從 start 那一格開始，到下一個場景開始前（照時間軸順序）；第一個場景之前的畫格不屬於任何場景。
//   插入、刪除、移動畫格後場景範圍自動跟著變；start 那一格被刪掉的場景不算（check_project 會報）。
//   fps：這個場景裡「跟著每秒張數」的畫格改用這個速度（自己設了毫秒的畫格不變）；bg：這個場景的背景色。
// 做法：播放／輸出前把場景設定「烤」進畫格的副本（ms、_bg），時間軸計算本身不用改；
//   沒有場景設 fps／bg 時原樣回傳同一個陣列（舊專案輸出一個位元組都不變）。
export const SCENE_MAX = 500;

// 照時間軸順序：每個場景的範圍 [{ scene, from, to（索引，含）, ids }]；壞掉的（start 不在）略過
export function sceneRanges(frames, scenes) {
  const by = new Map((scenes || []).map((s) => [s.start, s]));
  const out = []; let cur = null;
  frames.forEach((f, i) => {
    const s = by.get(f.id);
    if (s) { if (cur) cur.to = i - 1; cur = { scene: s, from: i, to: frames.length - 1 }; out.push(cur); }
  });
  return out;
}
// 畫格 id → 場景
export function sceneMap(frames, scenes) {
  const m = new Map(); if (!scenes || !scenes.length) return m;
  for (const r of sceneRanges(frames, scenes)) for (let i = r.from; i <= r.to; i++) m.set(frames[i].id, r.scene);
  return m;
}
// list（要播／要輸出的那些格，可以是一部分）照 all（完整時間軸）找場景，套上場景的 fps／bg
export function applyScenes(list, all, scenes) {
  if (!scenes || !scenes.some((s) => s.fps || s.bg)) return list;
  const m = sceneMap(all, scenes);
  return list.map((f) => {
    const s = m.get(f.id); if (!s || (!s.fps && !s.bg)) return f;
    const g = { ...f };
    if (s.fps && f.ms == null) g.ms = 1000 / s.fps;
    if (s.bg) g._bg = s.bg;
    return g;
  });
}
export function normScene(s) {
  const o = { id: s.id, name: String(s.name || '').slice(0, 60), start: s.start, fps: s.fps == null || s.fps === '' ? null : +s.fps, bg: s.bg || null, note: s.note ? String(s.note).slice(0, 500) : '' };
  return o;
}
export const validFps = (v) => v == null || (Number.isFinite(+v) && +v >= 0.2 && +v <= 240);
export const validBg = (v) => v == null || /^#[0-9a-fA-F]{6}$/.test(v);

// 分鏡總覽圖：rows＝[{ title, sub, cells:[{ px:RGBA 或 canvas, label }] }]，每列一個場景
export function storyboardSheet(mk, { W, H, rows, cols }) {
  const pad = 8, head = 34, lab = 16, cw = W, ch = H;
  const C = Math.max(1, cols || Math.max(...rows.map((r) => r.cells.length), 1));
  const cv = mk(pad + C * (cw + pad), rows.length * (head + ch + lab + pad) + pad), x = cv.getContext('2d');
  x.fillStyle = '#16171b'; x.fillRect(0, 0, cv.width, cv.height);
  const tmp = mk(cw, ch), tx = tmp.getContext('2d');
  rows.forEach((r, ri) => {
    const Y = pad + ri * (head + ch + lab + pad);
    x.fillStyle = r.color || '#2a2c33'; x.fillRect(pad, Y, cv.width - pad * 2, head - 6);
    x.fillStyle = '#f2f2f2'; x.font = 'bold 15px sans-serif'; x.fillText(r.title, pad + 8, Y + 19);
    if (r.sub) { x.fillStyle = '#c9c9c9'; x.font = '12px sans-serif'; const w = x.measureText(r.sub).width; x.fillText(r.sub, cv.width - pad - 8 - w, Y + 19); }
    r.cells.forEach((c, k) => {
      const X = pad + k * (cw + pad);
      if (c.px) { const id = tx.createImageData(cw, ch); id.data.set(c.px); tx.putImageData(id, 0, 0); x.drawImage(tmp, X, Y + head); }
      x.strokeStyle = '#3a3c44'; x.strokeRect(X + 0.5, Y + head + 0.5, cw - 1, ch - 1);
      x.fillStyle = '#d8d8d8'; x.font = '11px sans-serif'; x.fillText(String(c.label || '').slice(0, 26), X + 2, Y + head + ch + 12);
    });
  });
  return cv;
}
// 一個場景挑哪幾格當縮圖：不超過 n 張就全部，超過就平均挑（頭尾一定有）
export function pickCells(from, to, n) {
  const len = to - from + 1; if (len <= n) return Array.from({ length: len }, (_, k) => from + k);
  return Array.from({ length: n }, (_, k) => from + Math.round((k * (len - 1)) / (n - 1)));
}
