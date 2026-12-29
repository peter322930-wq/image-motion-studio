// GIF 編碼（Web Worker，不卡畫面）。自己寫的：每幀中位切割量化成 ≤256 色＋LZW 壓縮（GIF89a 規格）。
// 訊息：{ cmd:'start', w, h, loops } → { cmd:'frame', rgba(ArrayBuffer), delay(1/100 秒), transparent } × N → { cmd:'end' }
// 回覆：{ cmd:'done', parts:[ArrayBuffer…] } 或 { cmd:'error', msg }；每幀回 { cmd:'ack' }
let W = 0, H = 0, parts = [];

class Bytes {
  constructor(n = 1 << 16) { this.b = new Uint8Array(n); this.n = 0; }
  need(k) { if (this.n + k > this.b.length) { const nb = new Uint8Array(Math.max(this.b.length * 2, this.n + k)); nb.set(this.b); this.b = nb; } }
  u8(v) { this.need(1); this.b[this.n++] = v; }
  u16(v) { this.need(2); this.b[this.n++] = v & 255; this.b[this.n++] = (v >> 8) & 255; }
  str(s) { for (let i = 0; i < s.length; i++) this.u8(s.charCodeAt(i)); }
  arr(a) { this.need(a.length); this.b.set(a, this.n); this.n += a.length; }
  out() { return this.b.slice(0, this.n).buffer; }
}

// 中位切割：15 位元色（每色 5 位元）直方圖 → 切成 max 個盒子 → 每盒加權平均色
function quantize(d, max) {
  const cnt = new Uint32Array(32768), sr = new Float64Array(32768), sg = new Float64Array(32768), sb = new Float64Array(32768);
  for (let p = 0; p < d.length; p += 4) {
    if (d[p + 3] < 128) continue;
    const k = ((d[p] >> 3) << 10) | ((d[p + 1] >> 3) << 5) | (d[p + 2] >> 3);
    cnt[k]++; sr[k] += d[p]; sg[k] += d[p + 1]; sb[k] += d[p + 2];
  }
  const cols = []; for (let k = 0; k < 32768; k++) if (cnt[k]) cols.push(k);
  if (!cols.length) cols.push(0);
  const ch = (k, c) => (c === 0 ? k >> 10 : c === 1 ? (k >> 5) & 31 : k & 31);
  function box(list) {
    let lo = [31, 31, 31], hi = [0, 0, 0], n = 0;
    for (const k of list) { n += cnt[k]; for (let c = 0; c < 3; c++) { const v = ch(k, c); if (v < lo[c]) lo[c] = v; if (v > hi[c]) hi[c] = v; } }
    const r = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]];
    const axis = r[0] >= r[1] && r[0] >= r[2] ? 0 : r[1] >= r[2] ? 1 : 2;
    return { list, n, axis, range: r[axis] };
  }
  const boxes = [box(cols)];
  while (boxes.length < max) {
    let bi = -1, best = 0;
    for (let i = 0; i < boxes.length; i++) { const b = boxes[i]; const s = b.range * Math.sqrt(b.n); if (b.list.length > 1 && b.range > 0 && s > best) { best = s; bi = i; } }
    if (bi < 0) break;
    const b = boxes[bi];
    b.list.sort((x, y) => ch(x, b.axis) - ch(y, b.axis));
    let half = b.n / 2, acc = 0, cut = 1;
    for (let i = 0; i < b.list.length - 1; i++) { acc += cnt[b.list[i]]; if (acc >= half) { cut = i + 1; break; } cut = i + 1; }
    boxes.splice(bi, 1, box(b.list.slice(0, cut)), box(b.list.slice(cut)));
  }
  const pal = [];
  for (const b of boxes) {
    let r = 0, g = 0, bl = 0, n = 0;
    for (const k of b.list) { r += sr[k]; g += sg[k]; bl += sb[k]; n += cnt[k]; }
    pal.push(n ? [Math.round(r / n), Math.round(g / n), Math.round(bl / n)] : [0, 0, 0]);
  }
  return pal;
}

function lzw(minCode, idx, out) {
  out.u8(minCode);
  const clear = 1 << minCode, eoi = clear + 1;
  let size = minCode + 1, next = eoi + 1, dict = new Map();
  let cur = 0, bits = 0;
  const block = new Uint8Array(255); let bn = 0;
  const byte = (v) => { block[bn++] = v; if (bn === 255) { out.u8(255); out.arr(block); bn = 0; } };
  const emit = (c) => { cur |= c << bits; bits += size; while (bits >= 8) { byte(cur & 255); cur >>>= 8; bits -= 8; } };
  emit(clear);
  let prefix = idx[0];
  for (let i = 1; i < idx.length; i++) {
    const k = idx[i], key = (prefix << 8) | k, hit = dict.get(key);
    if (hit !== undefined) { prefix = hit; continue; }
    emit(prefix);
    if (next === 4096) { emit(clear); dict = new Map(); size = minCode + 1; next = eoi + 1; }
    else { if (next >= 1 << size) size++; dict.set(key, next++); }
    prefix = k;
  }
  emit(prefix); emit(eoi);
  if (bits > 0) byte(cur & 255);
  if (bn) { out.u8(bn); out.arr(block.subarray(0, bn)); }
  out.u8(0);
}

function frame(rgba, delay, transparent) {
  const d = new Uint8ClampedArray(rgba);
  let hasT = false;
  if (transparent) for (let p = 3; p < d.length; p += 4) if (d[p] < 128) { hasT = true; break; }
  const pal = quantize(d, hasT ? 255 : 256);
  const tIdx = hasT ? pal.length : -1;
  if (hasT) pal.push([0, 0, 0]);
  let bitsN = 1; while ((1 << bitsN) < pal.length) bitsN++;
  const tableN = 1 << bitsN;
  // 15 位元色 → 調色盤索引（用到才算最近色）
  const look = new Int16Array(32768).fill(-1);
  const near = (k) => {
    const r = ((k >> 10) << 3) | 4, g = (((k >> 5) & 31) << 3) | 4, b = ((k & 31) << 3) | 4;
    let bi = 0, bd = 1e9;
    for (let i = 0; i < pal.length; i++) { if (i === tIdx) continue; const p = pal[i]; const dd = (p[0] - r) ** 2 * 2 + (p[1] - g) ** 2 * 4 + (p[2] - b) ** 2 * 3; if (dd < bd) { bd = dd; bi = i; } }
    return bi;
  };
  const idx = new Uint8Array(W * H);
  for (let i = 0, p = 0; i < idx.length; i++, p += 4) {
    if (hasT && d[p + 3] < 128) { idx[i] = tIdx; continue; }
    const k = ((d[p] >> 3) << 10) | ((d[p + 1] >> 3) << 5) | (d[p + 2] >> 3);
    let v = look[k]; if (v < 0) v = look[k] = near(k);
    idx[i] = v;
  }
  const o = new Bytes(W * H / 2 + 1024);
  o.u8(0x21); o.u8(0xf9); o.u8(4);
  o.u8(((transparent ? 2 : 1) << 2) | (hasT ? 1 : 0));   // 有透明時每幀先清掉（disposal 2），不然會疊影
  o.u16(Math.max(2, Math.round(delay))); o.u8(hasT ? tIdx : 0); o.u8(0);
  o.u8(0x2c); o.u16(0); o.u16(0); o.u16(W); o.u16(H); o.u8(0x80 | (bitsN - 1));
  for (let i = 0; i < tableN; i++) { const p = pal[i] || [0, 0, 0]; o.u8(p[0]); o.u8(p[1]); o.u8(p[2]); }
  lzw(Math.max(2, bitsN), idx, o);
  parts.push(o.out());
}

self.onmessage = (e) => {
  const m = e.data;
  try {
    if (m.cmd === 'start') {
      W = m.w; H = m.h; parts = [];
      const o = new Bytes(64);
      o.str('GIF89a'); o.u16(W); o.u16(H); o.u8(0); o.u8(0); o.u8(0);
      if (m.loops !== 1) { o.u8(0x21); o.u8(0xff); o.u8(11); o.str('NETSCAPE2.0'); o.u8(3); o.u8(1); o.u16(m.loops > 1 ? m.loops - 1 : 0); o.u8(0); }
      parts.push(o.out());
    } else if (m.cmd === 'frame') {
      frame(m.rgba, m.delay, m.transparent);
      self.postMessage({ cmd: 'ack' });
    } else if (m.cmd === 'end') {
      parts.push(new Uint8Array([0x3b]).buffer);
      self.postMessage({ cmd: 'done', parts }, parts);
      parts = [];
    }
  } catch (err) { self.postMessage({ cmd: 'error', msg: String(err && err.message || err) }); }
};
