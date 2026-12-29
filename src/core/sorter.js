// SequenceSorter：檔名自然排序、時間排序（第二階段再加相似度、姿勢）。
// 規則：鎖定的幀留在原位，其他幀排好後依序填回沒鎖的位置；有給區間就只排區間裡面。
const coll = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
export const natural = (a, b) => coll.compare(a, b);

// 依 keyFn 排；回傳新陣列
export function sortSlots(frames, cmp, from = 0, to = frames.length - 1) {
  const out = frames.slice();
  const slots = [], pick = [];
  for (let i = from; i <= to; i++) if (!frames[i].locked) { slots.push(i); pick.push(frames[i]); }
  pick.sort(cmp);
  slots.forEach((s, k) => { out[s] = pick[k]; });
  return out;
}

export function byName(frames, assets, from, to) {
  return { frames: sortSlots(frames, (a, b) => natural(assets[a.asset].name, assets[b.asset].name) || 0, from, to) };
}

// 拍攝時間（EXIF）優先；沒有就用檔案修改時間；都沒有就不排、回報原因。note: exif｜mixed｜mtime｜none
export function byTime(frames, assets, from = 0, to = frames.length - 1) {
  let ex = 0, mt = 0, none = 0;
  const key = (f) => { const a = assets[f.asset]; return a.shot != null ? a.shot : a.mtime; };
  for (let i = from; i <= to; i++) {
    const a = assets[frames[i].asset];
    if (a.shot != null) ex++; else if (a.mtime) mt++; else none++;
  }
  if (none) return { frames, note: 'none', missing: none };
  const note = ex && !mt ? 'exif' : ex ? 'mixed' : 'mtime';
  // 修改時間全部一樣（例如解壓縮、從雲端下載）＝沒有參考價值
  const ts = new Set(); for (let i = from; i <= to; i++) ts.add(key(frames[i]));
  if (ts.size <= 1 && to > from) return { frames, note: 'same' };
  return { frames: sortSlots(frames, (a, b) => key(a) - key(b) || natural(assets[a.asset].name, assets[b.asset].name), from, to), note };
}

export function reverseRange(frames, from, to) {
  return sortSlots(frames.map((f, i) => ({ f, i, locked: f.locked })), (a, b) => b.i - a.i, from, to).map((x) => x.f);
}
