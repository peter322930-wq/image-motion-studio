// ImageAligner（第一階段：基礎對齊）。找每張圖的「內容框」：
//   有透明的圖＝不透明像素；沒透明＝跟四個角平均色差很多的像素（背景大致單色時有效）。
// 用內容框算出位移，讓每張的內容置中／腳底對齊／跟參考幀同一位置同一大小。
// 第二階段的特徵點（ORB）自動對齊、人體骨架對齊會接在這個模組後面。
import { fitScale } from './render.js';

const N = 128;   // 在 128px 小圖上算，夠快
function grab(src) {
  const k = N / Math.max(src.width, src.height);
  const w = Math.max(1, Math.round(src.width * k)), h = Math.max(1, Math.round(src.height * k));
  const c = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(w, h) : Object.assign(document.createElement('canvas'), { width: w, height: h });
  const x = c.getContext('2d', { willReadFrequently: true });
  x.drawImage(src, 0, 0, w, h);
  return { d: x.getImageData(0, 0, w, h).data, w, h };
}

// 回傳內容框（0～1 的比例，相對於原圖）或 null（整張都是內容／找不到）
export function contentBox(src, alpha) {
  const { d, w, h } = grab(src);
  let bg = null;
  if (!alpha) {
    const pts = [0, w - 1, (h - 1) * w, h * w - 1];
    bg = [0, 1, 2].map((c) => pts.reduce((s, p) => s + d[p * 4 + c], 0) / 4);
  }
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const p = (y * w + x) * 4;
    const on = alpha ? d[p + 3] > 40 : Math.abs(d[p] - bg[0]) + Math.abs(d[p + 1] - bg[1]) + Math.abs(d[p + 2] - bg[2]) > 60;
    if (on) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  if (x1 < 0) return null;
  const box = { x: x0 / w, y: y0 / h, w: (x1 - x0 + 1) / w, h: (y1 - y0 + 1) / h };
  if (box.w > 0.97 && box.h > 0.97) return null;
  return box;
}

// 給一幀和它的內容框，算出要設的 tx／ty／sc（只改這幀的位置大小，不動圖片本身）
// mode：center＝內容置中；feet＝內容底部對齊到畫面下方 8%；ref＝跟參考幀內容框的中心底部和高度一致
export function alignFrame(f, asset, box, W, H, fit, mode, ref) {
  if (!box) return null;
  const base = fitScale(asset.w, asset.h, W, H, fit);
  const sc = mode === 'ref' && ref ? (ref.hPx / (box.h * asset.h * base)) : f.sc;
  const iw = asset.w * base * sc, ih = asset.h * base * sc;   // 畫面上的圖大小
  const cx = (box.x + box.w / 2 - 0.5) * iw, cy = (box.y + box.h / 2 - 0.5) * ih, by = (box.y + box.h - 0.5) * ih;
  // 不處理旋轉（有旋轉的幀先轉回 0 再對齊）
  if (mode === 'center') return { tx: -cx / W, ty: -cy / H, sc, rot: 0 };
  if (mode === 'feet') return { tx: -cx / W, ty: (H * 0.42 - by) / H, sc, rot: 0 };
  if (mode === 'ref' && ref) return { tx: (ref.cx - cx) / W, ty: (ref.by - by) / H, sc, rot: 0 };
  return null;
}

// 參考幀在畫面上的內容中心 x、內容底部 y（相對畫面中心，像素）和內容高度
export function refMetrics(f, asset, box, W, H, fit) {
  if (!box) return null;
  const base = fitScale(asset.w, asset.h, W, H, fit);
  const iw = asset.w * base * f.sc, ih = asset.h * base * f.sc;
  return { cx: f.tx * W + (box.x + box.w / 2 - 0.5) * iw, by: f.ty * H + (box.y + box.h - 0.5) * ih, hPx: box.h * ih };
}
