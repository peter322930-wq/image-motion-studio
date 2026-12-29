// ImageImporter：一張一張讀（不會一次解碼一大堆讓瀏覽器卡死），每張產生
//   原圖 Blob（照舊保留，輸出時才用）、縮圖（時間軸用，長邊 160）、預覽圖（長邊 1024，編輯／預覽用）、
//   SHA-256（完全重複偵測）、尺寸、EXIF 拍攝時間、檔案修改時間。
import { exifDate } from './exif.js';

export const THUMB = 160, PREV = 1024;
const OK_EXT = /\.(png|jpe?g|webp|bmp|avif|gif)$/i;

export function isImage(f) { return (f.type && f.type.startsWith('image/')) || OK_EXT.test(f.name || ''); }

export const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);

function makeCanvas(w, h) {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
  const c = document.createElement('canvas'); c.width = w; c.height = h; return c;
}
export function canvasBlob(c, type = 'image/png', q) {
  if (c.convertToBlob) return c.convertToBlob({ type, quality: q });
  return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('toBlob'))), type, q));
}

async function scaled(bmp, edge, alpha) {
  const k = Math.min(1, edge / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * k)), h = Math.max(1, Math.round(bmp.height * k));
  const c = makeCanvas(w, h), x = c.getContext('2d');
  x.imageSmoothingQuality = 'high';
  x.drawImage(bmp, 0, 0, w, h);
  let b = await canvasBlob(c, 'image/webp', alpha ? 0.92 : 0.85);
  if (b.type !== 'image/webp') b = await canvasBlob(c, alpha ? 'image/png' : 'image/jpeg', 0.88);   // Safari 不會產 WebP
  return b;
}

function hasAlpha(bmp) {   // 看小樣本有沒有透明像素（決定預覽圖要不要保留透明）
  const c = makeCanvas(64, 64), x = c.getContext('2d', { willReadFrequently: true });
  x.drawImage(bmp, 0, 0, 64, 64);
  const d = x.getImageData(0, 0, 64, 64).data;
  for (let i = 3; i < d.length; i += 4) if (d[i] < 250) return true;
  return false;
}

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

// 讀進「已經有素材資訊」的圖（打開 Agent 做的專案資料夾／專案檔時）：id、檔名、雜湊照舊，只重做縮圖和預覽圖
export async function importKnown(file, meta) {
  const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
  try {
    const alpha = meta.alpha != null ? meta.alpha : hasAlpha(bmp);
    const thumb = await scaled(bmp, THUMB, alpha);
    const prev = Math.max(bmp.width, bmp.height) > PREV ? await scaled(bmp, PREV, alpha) : null;
    return { meta: { ...meta, w: bmp.width, h: bmp.height, alpha, size: file.size }, orig: file, thumb, prev };
  } finally { bmp.close(); }
}

// 回傳 { ok:[{meta, orig, thumb, prev}], bad:[{name, why}] }；onProgress(完成數, 總數, 檔名)
export async function importFiles(files, { onProgress, signal } = {}) {
  const ok = [], bad = [];
  const list = [...files];
  for (let i = 0; i < list.length; i++) {
    if (signal && signal.aborted) break;
    const f = list[i];
    onProgress && onProgress(i, list.length, f.name);
    if (!isImage(f)) { bad.push({ name: f.name, why: 'type' }); continue; }
    try {
      const buf = await f.arrayBuffer();
      let hash = '';
      try { hash = hex(await crypto.subtle.digest('SHA-256', buf)); } catch (e) { hash = 'n' + f.size + '_' + f.name; }
      const shot = /jpe?g$/i.test(f.type) || /\.jpe?g$/i.test(f.name) ? exifDate(buf) : null;
      const bmp = await createImageBitmap(f, { imageOrientation: 'from-image' });
      const alpha = hasAlpha(bmp);
      const thumb = await scaled(bmp, THUMB, alpha);
      const prev = Math.max(bmp.width, bmp.height) > PREV ? await scaled(bmp, PREV, alpha) : null;
      const meta = { id: uid(), name: f.name || 'image', type: f.type || '', size: f.size, w: bmp.width, h: bmp.height, mtime: f.lastModified || null, shot, hash, alpha };
      bmp.close();
      ok.push({ meta, orig: f, thumb, prev });
    } catch (e) {
      console.warn('[motion] 讀不到', f.name, e);
      bad.push({ name: f.name, why: 'decode' });
    }
    await new Promise((r) => setTimeout(r, 0));   // 讓畫面有機會更新
  }
  onProgress && onProgress(list.length, list.length, '');
  return { ok, bad };
}
