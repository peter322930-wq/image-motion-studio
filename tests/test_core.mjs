// node tests\test_core.mjs　純邏輯測試（排序、時間軸、EXIF）
import assert from 'node:assert/strict';
import { byName, byTime, reverseRange, natural } from '../src/core/sorter.js';
import { buildSchedule, sampleAt, expandPlay, indexAt, genStale, srcPairs } from '../src/core/timeline.js';
import { solvePath, weakLinks } from '../src/core/path.js';
import { exifDate } from '../src/core/exif.js';
import { poseDist, poseMatrix } from '../src/core/pose.js';

let n = 0; const ok = (name, fn) => { fn(); n++; console.log('ok', name); };
const mk = (names) => { const assets = {}, frames = names.map((nm, i) => { assets['a' + i] = { name: nm, shot: null, mtime: 1000 + i }; return { id: 'f' + i, asset: 'a' + i, locked: false, ms: null, trans: { type: 'cut', ms: 0 } }; }); return { assets, frames }; };
const names = (r, A) => r.map((f) => A[f.asset].name);

ok('自然排序 1 2 10', () => {
  const { assets, frames } = mk(['frame10.png', 'frame2.png', 'frame1.png', 'Frame3.png']);
  assert.deepEqual(names(byName(frames, assets).frames, assets), ['frame1.png', 'frame2.png', 'Frame3.png', 'frame10.png']);
  assert.ok(natural('img_9', 'img_10') < 0);
});
ok('鎖定的不動', () => {
  const { assets, frames } = mk(['c', 'b', 'a', 'd']); frames[1].locked = true;
  assert.deepEqual(names(byName(frames, assets).frames, assets), ['a', 'b', 'c', 'd']);
  frames[1].locked = false; frames[0].locked = true;
  assert.deepEqual(names(byName(frames, assets).frames, assets), ['c', 'a', 'b', 'd']);
});
ok('只排區間', () => {
  const { assets, frames } = mk(['z', 'c', 'b', 'a', 'y']);
  assert.deepEqual(names(byName(frames, assets, 1, 3).frames, assets), ['z', 'a', 'b', 'c', 'y']);
});
ok('反轉區間＋鎖定', () => {
  const { assets, frames } = mk(['1', '2', '3', '4', '5']); frames[2].locked = true;
  assert.deepEqual(names(reverseRange(frames, 0, 4), assets), ['5', '4', '3', '2', '1']);
  frames[2].locked = false; frames[1].locked = true;
  assert.deepEqual(names(reverseRange(frames, 0, 4), assets), ['5', '2', '4', '3', '1']);
});
ok('時間排序：EXIF 優先、全部一樣就不排、沒有時間回報', () => {
  const { assets, frames } = mk(['a', 'b', 'c']);
  assets.a0.shot = 300; assets.a1.shot = 100; assets.a2.shot = 200;
  const r = byTime(frames, assets); assert.equal(r.note, 'exif'); assert.deepEqual(names(r.frames, assets), ['b', 'c', 'a']);
  const m = mk(['a', 'b']); m.assets.a0.mtime = 5; m.assets.a1.mtime = 5; assert.equal(byTime(m.frames, m.assets).note, 'same');
  const z = mk(['a', 'b']); z.assets.a0.mtime = null; assert.equal(byTime(z.frames, z.assets).note, 'none');
});
ok('時間軸：每張時間、過渡在尾端', () => {
  const { frames } = mk(['a', 'b', 'c']);
  frames[1].ms = 500; frames[0].trans = { type: 'fade', ms: 50 };
  const st = { fps: 10 }, s = buildSchedule(frames, st);
  assert.equal(s.total, 700);
  assert.equal(indexAt(s, 0), 0); assert.equal(indexAt(s, 99.9), 0); assert.equal(indexAt(s, 100), 1); assert.equal(indexAt(s, 650), 2); assert.equal(indexAt(s, 9999), 2);
  assert.deepEqual(sampleAt(s, frames, 20), { i: 0, j: -1, mix: 0, type: 'cut' });
  const x = sampleAt(s, frames, 75); assert.equal(x.j, 1); assert.equal(x.type, 'fade'); assert.ok(Math.abs(x.mix - 0.5) < 1e-9);
});
ok('往返播放', () => {
  const { frames } = mk(['1', '2', '3', '4']);
  assert.deepEqual(expandPlay(frames, 'pingpong').map((f) => f.asset), ['a0', 'a1', 'a2', 'a3', 'a2', 'a1']);
  assert.equal(expandPlay(frames, 'loop').length, 4);
});
ok('EXIF 拍攝時間', () => {
  // 手做一個最小 JPEG：SOI + APP1(Exif, 大端序, IFD0 一筆 ExifIFD 指標 → DateTimeOriginal)
  const dt = '2024:05:06 07:08:09\0';
  const tiff = []; const u16 = (v) => tiff.push(v >> 8, v & 255), u32 = (v) => { u16(v >>> 16); u16(v & 65535); };
  tiff.push(0x4d, 0x4d); u16(42); u32(8);
  u16(1); u16(0x8769); u16(4); u32(1); u32(26); u32(0);          // IFD0 @8：1 筆，下一個 IFD 0
  u16(1); u16(0x9003); u16(2); u32(dt.length); u32(44); u32(0);  // Exif IFD @26
  for (const c of dt) tiff.push(c.charCodeAt(0));                 // @44
  const app1 = [0x45, 0x78, 0x69, 0x66, 0, 0, ...tiff], len = app1.length + 2;
  const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, len >> 8, len & 255, ...app1, 0xff, 0xd9]);
  assert.equal(exifDate(jpg.buffer), new Date(2024, 4, 6, 7, 8, 9).getTime());
  assert.equal(exifDate(new Uint8Array([0x89, 0x50, 0x4e, 0x47]).buffer), null);
});
ok('相似度路徑：亂序的一維點排回直線、固定起點終點', () => {
  const xs = [5, 1, 9, 3, 7, 2, 8, 0, 6, 4], n = xs.length, D = new Float32Array(n * n);
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) D[i * n + j] = Math.abs(xs[i] - xs[j]);
  const o = solvePath(D, n).order.map((i) => xs[i]);
  assert.ok(o.join() === '0,1,2,3,4,5,6,7,8,9' || o.join() === '9,8,7,6,5,4,3,2,1,0', o.join());
  const s = solvePath(D, n, { start: xs.indexOf(9) }).order.map((i) => xs[i]);
  assert.equal(s.join(), '9,8,7,6,5,4,3,2,1,0');
  const e = solvePath(D, n, { end: xs.indexOf(9) }).order.map((i) => xs[i]);
  assert.equal(e.join(), '0,1,2,3,4,5,6,7,8,9');
  // 有一個大跳躍 → 那個接點被標成可疑
  const ys = [0, 1, 2, 3, 20, 21, 22], m = ys.length, E = new Float32Array(m * m);
  for (let i = 0; i < m; i++) for (let j = 0; j < m; j++) E[i * m + j] = Math.abs(ys[i] - ys[j]);
  assert.deepEqual(weakLinks(E, m, [0, 1, 2, 3, 4, 5, 6]).weak, [false, false, false, true, false, false]);
});
ok('補幀：維持總長度＝原圖時間平分、慢動作＝各自的時間、過期偵測、原圖配對', () => {
  const st = { fps: 10 };
  const A = { id: 'A', kind: 'src', ms: null }, B = { id: 'B', kind: 'src', ms: null };
  const g = (id, keep) => ({ id, kind: 'gen', ms: null, gen: { from: 'A', to: 'B', keep } });
  let s = buildSchedule([A, g('g1', true), g('g2', true), g('g3', true), B], st);
  assert.deepEqual(s.items.map((x) => x.dur), [25, 25, 25, 25, 100]);
  s = buildSchedule([A, g('g1', false), B], st);
  assert.deepEqual(s.items.map((x) => x.dur), [100, 100, 100]);
  const F = [A, g('g1', true), B];
  assert.equal(genStale(F, 1), false);
  assert.equal(genStale([B, g('g1', true), A], 1), true);
  assert.deepEqual(srcPairs([A, g('g1', true), B, { id: 'C', kind: 'src' }]).map((p) => [p.a, p.b, p.gens.length]), [[0, 2, 1], [2, 3, 0]]);
});
ok('姿勢距離：左右認反也當成同一個姿勢、缺骨架退回相似度', () => {
  const mkp = (arr) => ({ p: Float32Array.from(arr), v: new Float32Array(13).fill(1) });
  const base = []; for (let k = 0; k < 13; k++) base.push((k % 2 ? 1 : -1) * (k + 1) * 0.1, k * 0.2);
  const sw = [0, 2, 1, 4, 3, 6, 5, 8, 7, 10, 9, 12, 11], swapped = []; for (let k = 0; k < 13; k++) swapped.push(base[sw[k] * 2], base[sw[k] * 2 + 1]);
  const a = mkp(base), b = mkp(swapped), c = mkp(base.map((x, i) => x + (i % 2 ? 0.5 : 0)));
  assert.ok(poseDist(a, b) < 1e-6);
  assert.ok(Math.abs(poseDist(a, c) - 0.5) < 1e-6);
  const Ds = Float32Array.from([0, 1, 2, 1, 0, 1, 2, 1, 0]);
  const D = poseMatrix([a, null, c], Ds, 3);
  assert.ok(Math.abs(D[1] - 1) < 1e-6);                      // 0、1：1 沒骨架 → 只用相似度（除中位數 1）
  assert.ok(Math.abs(D[2] - (0.75 * 1 + 0.25 * 2)) < 1e-6);  // 0、2：都有骨架 → 0.75 姿勢＋0.25 相似度
});console.log(`全部通過（${n} 項）`);
