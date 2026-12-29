// 讀 JPEG 的 EXIF 拍攝時間（DateTimeOriginal 0x9003，沒有就用 DateTime 0x0132）。讀不到回 null，不猜。
// 方向（Orientation）不用自己處理：createImageBitmap(..., { imageOrientation: 'from-image' }) 會照 EXIF 轉正。
export function exifDate(buf) {
  const v = new DataView(buf instanceof ArrayBuffer ? buf : buf.buffer);
  if (v.byteLength < 4 || v.getUint16(0) !== 0xffd8) return null;
  let p = 2;
  while (p + 4 <= v.byteLength) {
    if (v.getUint8(p) !== 0xff) return null;
    const m = v.getUint8(p + 1), len = v.getUint16(p + 2);
    if (m === 0xda || m === 0xd9) return null;   // 影像資料開始了，後面不會有 EXIF
    if (m === 0xe1 && len > 8 && v.getUint32(p + 4) === 0x45786966) return tiff(v, p + 10, len - 8);
    p += 2 + len;
  }
  return null;
}

function tiff(v, base, size) {
  const end = Math.min(v.byteLength, base + size);
  if (base + 8 > end) return null;
  const le = v.getUint16(base) === 0x4949;
  const u16 = (o) => v.getUint16(base + o, le), u32 = (o) => v.getUint32(base + o, le);
  const inRange = (o, n) => o >= 0 && base + o + n <= end;
  function ifd(off, want) {
    if (!inRange(off, 2)) return null;
    const n = u16(off), out = {};
    for (let i = 0; i < n; i++) {
      const e = off + 2 + i * 12;
      if (!inRange(e, 12)) break;
      const tag = u16(e);
      if (want.includes(tag)) out[tag] = { type: u16(e + 2), count: u32(e + 4), at: e + 8 };
    }
    return out;
  }
  function ascii(ent) {
    if (!ent || ent.type !== 2) return null;
    const at = ent.count > 4 ? u32(ent.at) : ent.at;
    if (!inRange(at, ent.count)) return null;
    let s = '';
    for (let i = 0; i < ent.count - 1; i++) s += String.fromCharCode(v.getUint8(base + at + i));
    return s;
  }
  const i0 = ifd(u32(4), [0x0132, 0x8769]);
  if (!i0) return null;
  let s = null;
  if (i0[0x8769]) { const ex = ifd(u32(i0[0x8769].at), [0x9003]); if (ex) s = ascii(ex[0x9003]); }
  if (!s) s = ascii(i0[0x0132]);
  const m = s && s.match(/^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  if (!m || m[1] === '0000') return null;
  const t = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
  return Number.isFinite(t) ? t : null;
}
