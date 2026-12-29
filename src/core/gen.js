// 補幀產生的中間幀：把原始幀「照時間軸上的樣子」（位置、縮放、旋轉都套上）畫成輸出尺寸的圖，
// 交給補幀引擎，結果存成新素材（kind 'gen'）插在兩張原始幀中間。原始幀和原圖都不改。
// 之後的 AI 補幀（RIFE）、影片拆幀模式都用這裡。
import { drawFrame } from './render.js';
import { uid, canvasBlob, THUMB, PREV } from './importer.js';
import { newFrame } from './project.js';

function canvas(w, h) {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
  return Object.assign(document.createElement('canvas'), { width: w, height: h });
}

// 補幀用的解析度：照輸出尺寸，但長邊最多 maxSide（太大很慢，畫面上會再放大）
export function genSize(W, H, maxSide = 1920) {
  const k = Math.min(1, maxSide / Math.max(W, H));
  return { w: Math.max(16, Math.round(W * k)), h: Math.max(16, Math.round(H * k)), k };
}

// 透明背景畫一幀 → ImageData（背景色最後輸出時才畫，換背景色不用重新補幀）
export function frameImage(src, asset, f, w, h, fit, k) {
  const c = canvas(w, h), x = c.getContext('2d', { willReadFrequently: true });
  x.imageSmoothingQuality = 'high';
  drawFrame(x, src, asset, f, w, h, fit, { k });
  return x.getImageData(0, 0, w, h);
}

async function shrink(c, w, h, edge) {
  const k = Math.min(1, edge / Math.max(w, h));
  const s = canvas(Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k)));
  const x = s.getContext('2d'); x.imageSmoothingQuality = 'high'; x.drawImage(c, 0, 0, s.width, s.height);
  let b = await canvasBlob(s, 'image/webp', 0.9);
  if (b.type !== 'image/webp') b = await canvasBlob(s, 'image/png');
  return b;
}

// ImageData → { meta, orig, thumb, prev }（跟 importer 的格式一樣，store.putAsset 直接收）
export async function assetFromImage(img, name, info) {
  const c = canvas(img.width, img.height); c.getContext('2d').putImageData(img, 0, 0);
  const orig = await canvasBlob(c, 'image/png');
  const thumb = await shrink(c, img.width, img.height, THUMB);
  const prev = Math.max(img.width, img.height) > PREV ? await shrink(c, img.width, img.height, PREV) : null;
  const meta = { id: uid(), name, type: 'image/png', size: orig.size, w: img.width, h: img.height, mtime: null, shot: null, hash: 'gen_' + uid(), alpha: true, gen: info };
  return { meta, orig, thumb, prev };
}

// 時間點：插 n 張 → 1/(n+1), 2/(n+1), …
export const timesFor = (n) => Array.from({ length: n }, (_, i) => (i + 1) / (n + 1));

// 產生要插進時間軸的幀（已經算好位置：產生的圖就是輸出畫面大小，所以位置歸零、用「完整放進」剛好填滿）
export function genFrames(A, B, assetIds, times, engine, keep) {
  return assetIds.map((id, i) => ({
    ...newFrame(id), kind: 'gen', fit: 'contain', ms: keep ? null : A.ms,
    gen: { engine, from: A.id, to: B.id, t: times[i], keep: !!keep },
  }));
}
