// 字幕時間軸（接力 3c）：網站和 Agent 共用（不碰 DOM）。
// 專案 p.subs＝[{ id, start_ms, end_ms, text, pos:'bottom'|'top'|'middle', size（字高＝畫面高的比例，預設 0.06）, color, outline }]
//   時間用整段動畫的毫秒（跟多圖層一樣）；輸出時燒進畫面（可以關），另存 SRT／WebVTT。
//   字幕是疊在畫面上的文字，不改任何畫格的圖、不產生中間畫。
export const SUB_DEF = { pos: 'bottom', size: 0.06, color: '#ffffff', outline: '#000000' };
export const SUB_MAX = 5000, SUB_TEXT_MAX = 500;
export const SUB_POS = ['bottom', 'top', 'middle'];

export function normSub(s) {
  const o = { ...SUB_DEF, ...s };
  o.start_ms = Math.max(0, +o.start_ms || 0); o.end_ms = Math.max(o.start_ms + 1, +o.end_ms || 0);
  o.text = String(o.text == null ? '' : o.text).replace(/\r/g, '').slice(0, SUB_TEXT_MAX);
  if (!SUB_POS.includes(o.pos)) o.pos = 'bottom';
  o.size = Math.max(0.02, Math.min(0.3, +o.size || SUB_DEF.size));
  return o;
}
export const sortSubs = (subs) => [...(subs || [])].sort((a, b) => a.start_ms - b.start_ms || a.end_ms - b.end_ms);
// 時間 t 要顯示哪些字幕（開始 ≤ t < 結束）
export const subsAt = (subs, t) => (subs || []).filter((s) => s.text && t >= s.start_ms && t < s.end_ms);
// 快取／雜湊用：時間 t 畫面上的字幕內容
export const subKey = (subs, t) => subsAt(subs, t).map((s) => [s.text, s.pos, s.size, s.color, s.outline].join('\u0001')).join('\u0002');

const FONT = '"Noto Sans TC","Noto Sans CJK TC","Microsoft JhengHei","PingFang TC","Noto Sans JP","Malgun Gothic",sans-serif';
// 自動換行：中日韓逐字斷、英文盡量在空白斷；手動換行（\n）保留
function wrap(ctx, text, maxW) {
  const out = [];
  for (const para of String(text).split('\n')) {
    let line = '';
    const toks = para.match(/[　-鿿가-힯＀-￯]|[^\s　-鿿가-힯＀-￯]+|\s+/g) || [''];
    for (const tk of toks) {
      const next = line + tk;
      if (line && ctx.measureText(next.trimEnd()).width > maxW) { out.push(line.trimEnd()); line = tk.trimStart(); }
      else line = next;
    }
    out.push(line.trimEnd());
  }
  return out;
}
// 把時間 t 的字幕畫上去（畫在 ctx 目前內容的上面）
export function drawSubs(ctx, W, H, subs, t) {
  const list = subsAt(subs, t); if (!list.length) return 0;
  const slot = { bottom: [], top: [], middle: [] };
  for (const s of list) slot[s.pos || 'bottom'].push(s);
  ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
  ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic'; ctx.lineJoin = 'round';
  for (const [pos, arr] of Object.entries(slot)) {
    if (!arr.length) continue;
    const blocks = arr.map((s) => { const px = Math.max(8, Math.round(H * (s.size || SUB_DEF.size))); ctx.font = `700 ${px}px ${FONT}`; return { s, px, lines: wrap(ctx, s.text, W * 0.92) }; });
    const total = blocks.reduce((a, b) => a + b.lines.length * b.px * 1.25, 0);
    let y = pos === 'top' ? H * 0.05 : pos === 'middle' ? (H - total) / 2 : H * 0.95 - total;
    for (const b of blocks) {
      ctx.font = `700 ${b.px}px ${FONT}`;
      for (const ln of b.lines) {
        y += b.px * 1.25; const by = y - b.px * 0.3;
        if (b.s.outline) { ctx.strokeStyle = b.s.outline; ctx.lineWidth = Math.max(2, b.px * 0.16); ctx.strokeText(ln, W / 2, by); }
        ctx.fillStyle = b.s.color || '#fff'; ctx.fillText(ln, W / 2, by);
      }
    }
  }
  ctx.restore();
  return list.length;
}

// ---- SRT／WebVTT ----
const pad = (n, w = 2) => String(Math.floor(n)).padStart(w, '0');
const ts = (ms, sep) => { ms = Math.max(0, Math.round(ms)); return `${pad(ms / 3600000)}:${pad((ms / 60000) % 60)}:${pad((ms / 1000) % 60)}${sep}${pad(ms % 1000, 3)}`; };
export function toSRT(subs) { return sortSubs(subs).filter((s) => s.text).map((s, i) => `${i + 1}\n${ts(s.start_ms, ',')} --> ${ts(s.end_ms, ',')}\n${s.text}\n`).join('\n'); }
export function toVTT(subs) { return 'WEBVTT\n\n' + sortSubs(subs).filter((s) => s.text).map((s) => `${ts(s.start_ms, '.')} --> ${ts(s.end_ms, '.')}${s.pos === 'top' ? ' line:5%' : s.pos === 'middle' ? ' line:50%' : ''}\n${s.text}\n`).join('\n'); }
const parseTs = (x) => { const m = String(x).trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2})[,.](\d{1,3})$/); if (!m) return null; return (+(m[1] || 0)) * 3600000 + (+m[2]) * 60000 + (+m[3]) * 1000 + +m[4].padEnd(3, '0'); };
// SRT 或 WebVTT 文字 → [{ start_ms, end_ms, text, pos }]；讀不懂的段落略過（回傳 skipped 數）
export function parseSubs(text) {
  const src = String(text).replace(/^﻿/, '').replace(/\r/g, '');
  const out = []; let skipped = 0;
  for (const blk of src.split(/\n\s*\n/)) {
    const ls = blk.split('\n').filter((l) => l.trim() !== ''); if (!ls.length) continue;
    const k = ls.findIndex((l) => l.includes('-->'));
    if (k < 0) { if (!/^WEBVTT|^NOTE|^STYLE|^\d+$/.test(ls[0].trim())) skipped++; continue; }
    const [a, rest] = ls[k].split('-->'), b = rest.trim().split(/\s+/)[0], s = parseTs(a), e = parseTs(b);
    if (s == null || e == null || e <= s) { skipped++; continue; }
    const line = (rest.match(/line:(\d+)%/) || [])[1];
    out.push({ start_ms: s, end_ms: e, text: ls.slice(k + 1).join('\n').replace(/<[^>]+>/g, ''), pos: line != null ? (+line < 30 ? 'top' : +line < 70 ? 'middle' : 'bottom') : 'bottom' });
  }
  return { subs: out, skipped };
}
