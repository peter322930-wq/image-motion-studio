// 圖片序列動畫工作室：介面控制（模式 A：從圖片建立動畫）。
// 模組：core/（專案、匯入、排序、時間軸、繪製、對齊、儲存）、engines/（補幀引擎）、export/（輸出）。
// 之後的「影片拆幀」模式 B 會共用 core/ 和 export/，只換匯入來源。
import { t, applyDom, loadLang } from './i18n.js';
import { icon } from './ui/icons.js';
import { db } from './core/db.js';
import { importFiles, isImage, uid } from './core/importer.js';
import { Store, newProject, newFrame, demoFiles } from './core/project.js';
import { byName, byTime, reverseRange, natural } from './core/sorter.js';
import { buildSchedule, sampleAt, expandPlay, frameMs, indexAt, durations, genStale, srcPairs, rawFrames } from './core/timeline.js';
import { initCollab } from './collab.js';
import { featuresFromBitmap, distMatrix } from './core/features.js';
import { solvePath, weakLinks } from './core/path.js';
import { loadPose, poseLoaded, poseOf, poseMatrix, POSE_MB } from './core/pose.js';
import { flowEngine, CV_MB } from './engines/flow.js';
import { rifeEngine, RIFE_FILES, AI_MB } from './engines/rife.js';
import { genSize, frameImage, assetFromImage, timesFor, genFrames } from './core/gen.js';
import { renderSample, drawFrame, outputSize } from './core/render.js';
import { activeLayers, renderComposite, mainSampler, layerAssetsAt, LAYER_DEF, MAX_LAYERS, BLENDS } from './core/layers.js';
import { SourceCache } from './core/sources.js';
import { applyScenes, sceneMap, sceneRanges, validFps, validBg } from './core/scenes.js';
import { drawSubs, sortSubs, toSRT, toVTT, parseSubs, SUB_DEF, SUB_MAX } from './core/subs.js';
import { contentBox, alignFrame, refMetrics } from './core/align.js';
import { detect } from './core/capability.js';
import { exportAnim, probeFormats } from './export/exporter.js';

const $ = (s) => document.querySelector(s);
const root = $('#ims');
const WJ = window.WJ;
const pref = WJ.store('motion');
const store = new Store();
const P = () => store.p;
const toast = (m, ms) => WJ.toast(m, ms || 2600);

// 12-29 主人：桌機要往下捲才看得到時間軸 → 編輯器高度＝視窗高度扣掉它上面的頁首，整個編輯器（含時間軸）一打開就在畫面內
function fitHeight() {
  if (innerWidth <= 860) { root.style.removeProperty('--ims-h'); return; }
  const top = root.getBoundingClientRect().top + scrollY;
  root.style.setProperty('--ims-h', Math.round(Math.min(1100, Math.max(440, innerHeight - top - 10))) + 'px');
}
fitHeight();
addEventListener('resize', fitHeight);
addEventListener('load', fitHeight);   // 頁首的語言選單、字型載入後高度會變

let sel = new Set(), anchor = -1, multi = false;
let playT = 0, playing = false, lastNow = 0, speed = 1;
let caps = null, busyAbort = null;

// ---------- 圖片快取 ----------
const bitmapOf = async (blob) => (blob ? createImageBitmap(blob, { imageOrientation: 'from-image' }) : null);
let loadMs = 30;   // 最近載一張預覽圖大約花多久（播放預載要抓多遠用）
const prevCache = new SourceCache(48, async (id) => { const t0 = performance.now(), b = await bitmapOf(await store.blob(id, 'prev')); loadMs = loadMs * 0.7 + (performance.now() - t0) * 0.3; return b; });
const origCache = new SourceCache(4, async (id) => bitmapOf(await store.blob(id, 'orig')));
prevCache.onload = () => requestDraw();
const thumbUrls = new Map();
async function thumbUrl(id) {
  if (thumbUrls.has(id)) return thumbUrls.get(id);
  const b = await store.blob(id, 'thumb');
  const u = b ? URL.createObjectURL(b) : '';
  thumbUrls.set(id, u);
  return u;
}
// 縮圖延後載入（接力 2c）：捲到附近（前後 600px）才去 IndexedDB 拿；已經拿過的直接用
const mkThumbIO = () => new IntersectionObserver((es, io) => { for (const e of es) if (e.isIntersecting) { const img = e.target; io.unobserve(img); thumbUrl(img.dataset.a).then((u) => { img.src = u; }); } }, { rootMargin: '600px' });
const thumbIO = { tl: mkThumbIO(), lib: mkThumbIO() };
function lazyThumbs(root, which) { const io = thumbIO[which]; io.disconnect(); for (const img of root.querySelectorAll('img[data-a]')) { const u = thumbUrls.get(img.dataset.a); if (u) img.src = u; else io.observe(img); } }
function resetCaches() { mustShow = true; preAt = -1; prevCache.clear(); origCache.clear(); featCache.clear(); weakPairs = new Set(); for (const u of thumbUrls.values()) if (u) URL.revokeObjectURL(u); thumbUrls.clear(); }
// 相似度特徵（從縮圖算，存在記憶體）
const featCache = new Map();
let weakPairs = new Set();   // 「A 的 id|B 的 id」：排序或檢查後，差異明顯偏大的相鄰原始幀
async function featOf(id) {
  if (featCache.has(id)) return featCache.get(id);
  const bmp = await bitmapOf(await store.blob(id, 'thumb'));
  const f = featuresFromBitmap(bmp); bmp.close();
  featCache.set(id, f); return f;
}
let hideGen = false;   // 比較：暫時不看補幀產生的幀

// ---------- 小工具 ----------
const fmtT = (ms) => { ms = Math.max(0, ms); const m = Math.floor(ms / 60000), s = (ms % 60000) / 1000; return `${m}:${s.toFixed(2).padStart(5, '0')}`; };
const fmtB = (n) => (n >= 1 << 20 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB');
const frames = () => P().frames;
const assetOf = (f) => P().assets[f.asset];
const selIdx = () => frames().map((f, i) => (sel.has(f.id) ? i : -1)).filter((i) => i >= 0);
const scn = (list) => applyScenes(list, frames(), P().scenes);   // 場景的 fps／背景（3b）
function seq() { return expandPlay(scn(rawFrames(hideGen ? frames().filter((f) => f.kind !== 'gen') : frames(), P().st)), P().st.playMode); }   // 原始逐幀模式：不播補幀、過渡當硬切
function sched() { return buildSchedule(seq(), P().st); }
function origIndex(e) { const sq = seq(), f = sq[e]; return f ? frames().findIndex((x) => x.id === f.id) : -1; }   // 播放序列的位置 → 時間軸上的第幾張
function curIndex() { const s = sched(); return s.items.length ? origIndex(indexAt(s, playT)) : -1; }
function startOf(i) {
  const F = frames(), sq = seq(), s = sched();
  for (let j = i; j >= 0; j--) { const k = sq.findIndex((f) => f.id === F[j].id); if (k >= 0) return s.items[k].start; }
  return 0;
}
function outSize() { const f = frames()[0]; return outputSize(P().st, f && assetOf(f), 'orig'); }

// ---------- 預覽 ----------
const cv = $('#cv'), ctx = cv.getContext('2d');
// 先畫在背後的畫布，要用的圖都解碼好了才換到畫面上（12-29 修播放閃黑）。
//   之前直接在畫面上「先塗背景、再畫圖」，圖還沒解碼好的那一兩格只剩背景色；
//   超過快取張數（48）的專案每換一張都會閃一次，圖少的專案第一輪也會閃。
const back = document.createElement('canvas'), bctx = back.getContext('2d');
const HOLD_MS = 300;   // 圖還沒好時最多留著上一個畫面這麼久，超過就照實畫（圖真的壞掉時不會卡在舊畫面）
let holdFrom = 0, holdKey = '', holdTimer = 0, mustShow = true, preAt = -1;
// 播放時先把接下來約 0.6 秒（裝置解碼慢就抓遠一點；至少 4 張、最多 32 張，快取是 48 張）要用的圖解碼好，換幀時不用等
function preload(fr, s, i, p) {
  if (i === preAt) return; preAt = i;
  const n = fr.length, loop = p.st.playMode !== 'once', span = Math.max(600, loadMs * 2.5) * Math.max(1, speed);
  const hasL = activeLayers(p.st, p.layers).length > 0;
  let ahead = 0;
  for (let k = 1; k <= Math.min(32, n - 1); k++) {
    let j = i + k; if (j >= n) { if (!loop) break; j -= n; }
    if (k > 4 && ahead >= span) break;
    prevCache.ensure(fr[j].asset).catch(() => {});
    if (hasL) for (const id of layerAssetsAt(p.st, p.layers, s.items[j].start)) prevCache.ensure(id).catch(() => {});
    ahead += s.items[j].dur;
  }
}
let drawQueued = false;
function requestDraw() { if (!drawQueued) { drawQueued = true; requestAnimationFrame(frameLoop); } }
function frameLoop(now) {
  drawQueued = false;
  if (playing) {
    const s = sched();
    playT += (now - (lastNow || now)) * speed;   // 用真實經過的時間推進，電腦慢的時候會跳格、不會整體變慢
    lastNow = now;
    if (playT >= s.total) {
      if (P().st.playMode === 'once') { playT = s.total - 0.01; setPlaying(false); }
      else playT = s.total ? playT % s.total : 0;
    }
    requestDraw();
  }
  draw();
}
function draw() {
  const p = P(); if (!p) return;
  const fr = seq(), has = fr.length > 0;
  $('#empty').hidden = has; cv.style.visibility = has ? '' : 'hidden';
  if (!has) { updateTransport(); return; }
  const { W, H } = outSize(), stage = $('#stage');
  const dpr = Math.min(2, devicePixelRatio || 1);
  const k = Math.min(1, ((stage.clientWidth - 20) * dpr) / W, ((stage.clientHeight - 20) * dpr) / H);
  const cw = Math.max(2, Math.round(W * k)), ch = Math.max(2, Math.round(H * k));
  let resized = false;
  if (cv.width !== cw || cv.height !== ch) { cv.width = cw; cv.height = ch; resized = true; }
  if (back.width !== cw || back.height !== ch) { back.width = cw; back.height = ch; }
  const s = sched(), smp = sampleAt(s, fr, playT);
  const get = (f) => ({ src: prevCache.get(f.asset), asset: assetOf(f) });
  bctx.imageSmoothingQuality = 'high';
  let ok;
  if (activeLayers(p.st, p.layers).length) {   // 多圖層（3a）：預覽用播放時間、主序列＝正在播的序列
    const ms = mainSampler(fr, p.st);
    ok = renderComposite(bctx, cw, ch, smp, fr, get, p.st, k, { layers: p.layers, t: playT, getL: (id) => ({ src: prevCache.get(id), asset: p.assets[id] }), mainSample: ms.at });
  } else ok = renderSample(bctx, cw, ch, smp, fr, get, p.st, k);
  if (p.st.onion && !playing && smp) {   // 洋蔥皮：前一幀、後一幀半透明疊上來
    const i = origIndex(smp.i), F = frames();
    for (const j of [i - 1, i + 1]) if (F[j]) { const g = get(F[j]); drawFrame(bctx, g.src, g.asset, F[j], cw, ch, p.st.fit, { alpha: p.st.onionA, k }); }
  }
  if (p.subs && p.subs.length) drawSubs(bctx, cw, ch, p.subs, playT);   // 字幕（3c）
  // 圖都好了才換上畫面；還沒好就留著上一個畫面（prevCache.onload 會再叫一次 draw）
  //   計時是「同一格等了多久」：播放中換到別格就重新算，不然電腦慢、連續幾格都還沒好時，時間一到又會開始閃
  const now = performance.now(), hk = smp ? fr[smp.i].id + '|' + smp.j : '';
  if (ok) { holdFrom = 0; holdKey = ''; }
  else if (holdKey !== hk || !holdFrom) {
    holdKey = hk; holdFrom = now;
    clearTimeout(holdTimer); holdTimer = setTimeout(requestDraw, HOLD_MS + 30);   // 圖載入失敗不會有 onload，時間到自己再畫一次
  }
  if (ok || mustShow || resized || now - holdFrom > HOLD_MS) {
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalCompositeOperation = 'copy'; ctx.drawImage(back, 0, 0); ctx.globalCompositeOperation = 'source-over';
    mustShow = false;
  }
  if (playing && smp) preload(fr, s, smp.i, p);
  const f = smp && fr[smp.i];
  const b = $('#badge');
  b.hidden = !f; if (f) { b.textContent = f.kind === 'gen' ? t('補幀產生（{0}）', f.gen && f.gen.engine === 'ai' ? t('AI') : t('光流')) : (smp.j >= 0 ? t('過渡中（不是補幀）') : (hideGen ? t('比較：只看原圖') + '・' : '') + assetOf(f).name); b.className = 'badge' + (f.kind === 'gen' ? ' gen' : ''); }
  updateTransport();
}
let lastCur = -2;
function updateTransport() {
  const p = P(), s = sched();
  $('#tc').textContent = `${fmtT(playT)} / ${fmtT(s.total)}`;
  const sc = $('#scrub'); sc.max = Math.max(1, Math.round(s.total)); if (!scrubbing) sc.value = Math.round(playT);
  const ci = curIndex();
  if (ci !== lastCur) { lastCur = ci; markCur(); if (!playing) syncSide(); }
  $('#bPlay').innerHTML = icon(playing ? 'pause' : 'play');
  $('#bOnion').classList.toggle('on', !!p.st.onion);
  $('#bCompare').classList.toggle('on', hideGen);
}
function setPlaying(on) {
  if (!P()) { playing = false; return; }
  if (!frames().length) on = false;
  playing = on; lastNow = 0;
  if (on && P().st.playMode === 'once' && playT >= sched().total - 1) playT = 0;
  requestDraw();
  if (!on) syncSide();
}
function seekFrame(i) { const n = frames().length; if (!n) return; i = Math.max(0, Math.min(n - 1, i)); playT = startOf(i); setPlaying(false); requestDraw(); scrollToCell(i); }
let scrubbing = false;
$('#scrub').addEventListener('input', (e) => { scrubbing = true; playT = +e.target.value; playing = false; requestDraw(); });
$('#scrub').addEventListener('change', () => { scrubbing = false; syncSide(); });
$('#bPlay').onclick = () => setPlaying(!playing);
$('#bPrev').onclick = () => seekFrame(curIndex() - 1);
$('#bNext').onclick = () => seekFrame(curIndex() + 1);
$('#bFirst').onclick = () => seekFrame(0);
$('#bLast').onclick = () => seekFrame(frames().length - 1);
$('#speedSel').onchange = (e) => { speed = +e.target.value; };
$('#bOnion').onclick = () => store.commit((p) => { p.st.onion = !p.st.onion; });
$('#bFull').onclick = () => { const v = $('#viewPane'); if (document.fullscreenElement) document.exitFullscreen(); else if (v.requestFullscreen) v.requestFullscreen().catch(() => toast(t('這個瀏覽器不能全螢幕'))); };
new ResizeObserver(() => requestDraw()).observe($('#stage'));

// 在預覽上拖曳＝移動目前這幀
(() => {
  let d = null;
  cv.addEventListener('pointerdown', (e) => {
    const i = curIndex(); if (i < 0 || playing) return;
    const f = frames()[i]; if (!f) return;
    d = { x: e.clientX, y: e.clientY, tx: f.tx, ty: f.ty, i, w: cv.getBoundingClientRect().width, h: cv.getBoundingClientRect().height };
    cv.setPointerCapture(e.pointerId); store.begin();
  });
  cv.addEventListener('pointermove', (e) => {
    if (!d) return;
    store.live((p) => { const f = p.frames[d.i]; f.tx = d.tx + (e.clientX - d.x) / d.w; f.ty = d.ty + (e.clientY - d.y) / d.h; });
    requestDraw(); syncSide();
  });
  const up = () => { if (d) { d = null; store.end(); } };
  cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up);
})();

// ---------- 時間軸 ----------
const strip = $('#tl');
async function renderStrip() {
  const F = frames(), html = [], dur = durations(scn(F), P().st), st = P().st, scStart = new Map((P().scenes || []).map((s) => [s.start, s]));
  const weakAt = new Set();   // 哪個原始幀後面的接點差異偏大
  for (const pr of srcPairs(F)) if (weakPairs.has(F[pr.a].id + '|' + F[pr.b].id)) weakAt.add(pr.a);
  F.forEach((f, i) => {
    const a = assetOf(f), tr = f.trans && f.trans.type !== 'cut';
    const stale = f.kind === 'gen' && genStale(F, i), q = f.kind === 'gen' && f.gen && f.gen.q, qbad = q && q.bad;
    let tip = a ? a.name : '';
    if (f.kind === 'gen') tip = t('補幀產生（第 {0} 張和第 {1} 張中間，t={2}）', i, i + 2, f.gen ? f.gen.t.toFixed(2) : '?') + (q ? '\n' + t('移動量約 {0}px、被遮住的比例 {1}%', q.motionPx, Math.round(q.occl * 100)) : '') + (qbad ? '\n' + t('差異太大，可能變形或重影') : '') + (stale ? '\n' + t('原圖順序改過了，這張可能不對，建議刪掉重新補') : '');
    html.push(`<div class="cell${sel.has(f.id) ? ' sel' : ''}${f.kind === 'gen' ? ' gen' : ''}${stale ? ' stale' : ''}${qbad ? ' qbad' : ''}" data-i="${i}" data-id="${f.id}" title="${WJ.esc(tip)}">` +
      `<img alt="" loading="lazy" data-a="${f.asset}">` +
      (f.ms != null && f.kind !== 'gen' ? `<span class="hold">${Math.round(f.ms)}ms</span>` : '') +
      (f.locked ? `<span class="lk">${icon('lock')}</span>` : '') +
      (scStart.has(f.id) ? `<span class="scn" title="${WJ.esc(t('場景'))}">${WJ.esc(scStart.get(f.id).name || t('場景'))}</span>` : '') +
      (st.sortStart === f.id ? `<span class="pin">${WJ.esc(t('起點'))}</span>` : st.sortEnd === f.id ? `<span class="pin">${WJ.esc(t('終點'))}</span>` : '') +
      `<div class="meta"><span>${i + 1}</span><span>${(dur.get(f.id) / 1000).toFixed(2)}s</span></div></div>`);
    if (i < F.length - 1) {
      const wk = weakAt.has(i) && F[i + 1].kind !== 'gen' ? ' weak' : '';
      const ttl = (tr ? t('過渡') + '：' + trName(f.trans.type) : t('直接切換')) + (wk ? '\n' + t('這兩張差很多，銜接可能不自然') : '');
      html.push(`<div class="gap${wk}" data-g="${i + 1}"><button class="tr${tr ? ' on' : ''}" data-tr="${i}" title="${WJ.esc(ttl)}"></button></div>`);
    }
  });
  html.push(`<div class="gap" data-g="${F.length}"></div>`);
  strip.innerHTML = html.join('');
  lazyThumbs(strip, 'tl');
  lastCur = -2; markCur();
  selUi(F);
}
// 只有選取改變時（點一格、Ctrl+A、拖曳開始）：不重建整條時間軸，只換 class 和按鈕狀態（2000 格時重建要 0.1～0.2 秒）
function refreshSel() {
  for (const c of strip.querySelectorAll('.cell')) c.classList.toggle('sel', sel.has(c.dataset.id));
  markCur(); selUi(frames());
}
function selUi(F) {
  $('#selInfo').textContent = F.length ? t('{0} 張，選了 {1}', F.length, sel.size) : '';
  const none = !sel.size;
  for (const id of ['bDel', 'bDup', 'bLock', 'bMoveL', 'bMoveR']) $('#' + id).disabled = none;
  $('#bRev').disabled = sel.size < 2; $('#bReplace').disabled = sel.size !== 1;
  const allLocked = selIdx().every((i) => F[i].locked);
  $('#bLock').innerHTML = icon(none || !allLocked ? 'lock' : 'lock-open');
}
const trName = (k) => ({ fade: t('淡入淡出'), dip: t('先暗再亮'), slide: t('滑入'), push: t('推移'), zoom: t('縮放'), wipe: t('擦除'), cut: t('直接切換') }[k] || k);
function markCur() {
  const ci = curIndex();
  strip.querySelectorAll('.cell.cur').forEach((c) => c.classList.remove('cur'));
  const c = strip.querySelector(`.cell[data-i="${ci}"]`); if (c) c.classList.add('cur');
}
function scrollToCell(i) { const c = strip.querySelector(`.cell[data-i="${i}"]`); if (c) { const r = c.getBoundingClientRect(), sr = strip.getBoundingClientRect(); if (r.left < sr.left || r.right > sr.right) strip.scrollLeft += r.left - sr.left - sr.width / 2 + r.width / 2; } }

function clickCell(i, e) {
  const F = frames(), id = F[i].id;
  if (e.shiftKey && anchor >= 0) { sel = new Set(); const [a, b] = [Math.min(anchor, i), Math.max(anchor, i)]; for (let k = a; k <= b; k++) sel.add(F[k].id); }
  else if (e.ctrlKey || e.metaKey || multi) { if (sel.has(id)) sel.delete(id); else sel.add(id); anchor = i; }
  else { sel = new Set([id]); anchor = i; }
  seekFrame(i); refreshSel(); syncSide();
}

// 拖曳排序：滑鼠拖 6px 開始；觸控長按 0.35 秒才開始（不然是左右滑動時間軸）
(() => {
  let st = null, drag = null, lp = 0, ghost = null, gapEl = null, scrollT = 0;
  const cancelLp = () => { clearTimeout(lp); lp = 0; };
  strip.addEventListener('pointerdown', (e) => {
    const tr = e.target.closest('[data-tr]');
    if (tr) { const i = +tr.dataset.tr; sel = new Set([frames()[i].id]); anchor = i; seekFrame(i); refreshSel(); showTab('frame'); syncSide(); $('#fTr').focus(); return; }
    const c = e.target.closest('.cell'); if (!c || e.button > 0) return;
    st = { x: e.clientX, y: e.clientY, i: +c.dataset.i, pid: e.pointerId, touch: e.pointerType !== 'mouse', ev: { shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey } };
    if (st.touch) lp = setTimeout(() => { lp = 0; if (st) begin(e); }, 350);
  });
  strip.addEventListener('pointermove', (e) => {
    if (!st) return;
    const dx = e.clientX - st.x, dy = e.clientY - st.y, dist = Math.hypot(dx, dy);
    if (!drag) {
      if (st.touch) { if (dist > 10) { cancelLp(); st = null; } return; }
      if (dist > 6) begin(e); else return;
    }
    move(e);
  });
  strip.addEventListener('touchmove', (e) => { if (drag) e.preventDefault(); }, { passive: false });
  function begin(e) {
    const F = frames(), f = F[st.i];
    if (f.locked) { toast(t('這張鎖定了，先解除鎖定才能移動')); st = null; return; }
    if (!sel.has(f.id)) { sel = new Set([f.id]); anchor = st.i; refreshSel(); }
    drag = { ids: F.filter((x) => sel.has(x.id) && !x.locked).map((x) => x.id) };
    try { strip.setPointerCapture(st.pid); } catch (x) {}
    ghost = document.createElement('div'); ghost.className = 'dragimg';
    ghost.innerHTML = `<img src="${thumbUrls.get(f.asset) || ''}" alt="">` + (drag.ids.length > 1 ? `<span>${drag.ids.length}</span>` : '');
    document.body.appendChild(ghost);
    strip.querySelectorAll('.cell').forEach((c) => { if (sel.has(c.dataset.id)) c.classList.add('ghost'); });
    if (navigator.vibrate && st.touch) try { navigator.vibrate(15); } catch (x) {}
    move(e);
  }
  function move(e) {
    ghost.style.left = e.clientX - 40 + 'px'; ghost.style.top = e.clientY - 40 + 'px';
    const cells = [...strip.querySelectorAll('.cell')];
    let g = cells.length;
    for (let k = 0; k < cells.length; k++) { const r = cells[k].getBoundingClientRect(); if (e.clientX < r.left + r.width / 2) { g = k; break; } }
    if (gapEl) gapEl.classList.remove('drop');
    gapEl = strip.querySelector(`.gap[data-g="${g}"]`) || (g === 0 ? null : null);
    if (gapEl) gapEl.classList.add('drop');
    drag.to = g;
    const sr = strip.getBoundingClientRect();   // 拖到邊邊自動捲動
    clearInterval(scrollT);
    const edge = e.clientX < sr.left + 40 ? -1 : e.clientX > sr.right - 40 ? 1 : 0;
    if (edge) scrollT = setInterval(() => { strip.scrollLeft += edge * 14; }, 30);
  }
  function finish(e, ok) {
    cancelLp(); clearInterval(scrollT);
    if (drag) {
      ghost && ghost.remove(); ghost = null; if (gapEl) gapEl.classList.remove('drop'); gapEl = null;
      const to = drag.to, ids = new Set(drag.ids);
      drag = null; st = null;
      if (ok && to != null) {
        store.commit((p) => {
          const F = p.frames, pick = F.filter((f) => ids.has(f.id)), rest = [];
          let k = 0; F.forEach((f, i) => { if (!ids.has(f.id)) { rest.push(f); if (i < to) k++; } });
          p.frames = rest.slice(0, k).concat(pick, rest.slice(k));
        });
      } else renderStrip();
      return;
    }
    if (st && ok) clickCell(st.i, st.ev);
    st = null;
  }
  strip.addEventListener('pointerup', (e) => finish(e, true));
  strip.addEventListener('pointercancel', (e) => finish(e, false));
  strip.addEventListener('contextmenu', (e) => { if (e.target.closest('.cell')) e.preventDefault(); });
})();

function editSel(fn, what) {   // 對選取的幀做事（沒選就用目前這幀）
  let ids = new Set(sel); if (!ids.size) { const i = curIndex(); if (i >= 0) ids.add(frames()[i].id); }
  store.commit((p) => fn(p, ids), what);
}
$('#bDel').onclick = () => {
  if (!sel.size) return;
  store.commit((p) => { p.frames = p.frames.filter((f) => !sel.has(f.id)); const used = new Set(p.frames.map((f) => f.asset)); for (const [id, a] of Object.entries(p.assets)) if (a.gen && !used.has(id)) delete p.assets[id]; });
  sel.clear(); const n = frames().length; if (playT > sched().total) playT = 0; if (!n) playT = 0;
};
$('#bDup').onclick = () => {
  const idx = selIdx(); if (!idx.length) return;
  store.commit((p) => {
    const copies = idx.map((i) => ({ ...JSON.parse(JSON.stringify(p.frames[i])), id: newFrame('').id, locked: false }));
    p.frames.splice(idx[idx.length - 1] + 1, 0, ...copies);
    sel = new Set(copies.map((c) => c.id));
  });
};
$('#bRev').onclick = () => { const idx = selIdx(); if (idx.length < 2) return; store.commit((p) => { p.frames = reverseRange(p.frames, idx[0], idx[idx.length - 1]); }); toast(t('已反轉第 {0}～{1} 張（鎖定的不動）', idx[0] + 1, idx[idx.length - 1] + 1)); };
$('#bLock').onclick = () => { const idx = selIdx(); const all = idx.every((i) => frames()[i].locked); store.commit((p) => { idx.forEach((i) => { p.frames[i].locked = !all; }); }); };
function nudge(d) {
  const idx = selIdx(); if (!idx.length) return;
  store.commit((p) => {
    const F = p.frames, order = d < 0 ? idx : idx.slice().reverse();
    for (const i of order) { const j = i + d; if (j < 0 || j >= F.length || sel.has(F[j].id) || F[i].locked || F[j].locked) continue; [F[i], F[j]] = [F[j], F[i]]; }
  });
  const ni = selIdx(); if (ni.length) { playT = startOf(ni[0]); requestDraw(); }
}
$('#bMoveL').onclick = () => nudge(-1);
$('#bMoveR').onclick = () => nudge(1);
$('#bReplace').onclick = () => $('#replaceIn').click();
$('#replaceIn').onchange = async (e) => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  const idx = selIdx(); if (idx.length !== 1) return;
  const r = await runImport([f], { replaceAt: idx[0] });
  if (r) toast(t('已換成 {0}', f.name));
};
$('#bMulti') && ($('#bMulti').onclick = () => { multi = !multi; $('#bMulti').classList.toggle('on', multi); });

// ---------- 素材庫 ----------
async function renderLib() {
  const A = Object.values(P().assets).filter((a) => !a.gen), used = new Map();   // 補幀產生的圖不放素材庫
  frames().forEach((f) => used.set(f.asset, (used.get(f.asset) || 0) + 1));
  for (const l of P().layers || []) for (const f of l.frames || []) used.set(f.asset, (used.get(f.asset) || 0) + 1);   // 圖層用到的也算
  const seen = new Map(); let dups = 0;
  const ci = curIndex(), curA = ci >= 0 ? frames()[ci].asset : null;
  const html = A.map((a) => {
    const dupOf = seen.get(a.hash); if (!dupOf) seen.set(a.hash, a); else dups++;
    return `<div class="asset${a.id === curA ? ' cur' : ''}" data-a="${a.id}"><img alt="" loading="lazy" data-a="${a.id}"><div><div class="nm" title="${WJ.esc(a.name)}">${WJ.esc(a.name)}</div>` +
      `<div class="inf">${a.w}×${a.h} · ${fmtB(a.size)}${used.get(a.id) ? '' : ' · ' + t('沒用到')}</div>` +
      (dupOf ? `<div class="dup">${WJ.esc(t('跟「{0}」完全一樣', dupOf.name))}</div>` : '') + `</div></div>`;
  });
  $('#lib').innerHTML = html.join('');
  $('#libCount').textContent = A.length ? `(${A.length})` : '';
  $('#bDedup').hidden = !dups;
  lazyThumbs($('#lib'), 'lib');
}
$('#lib').addEventListener('click', (e) => {
  const el = e.target.closest('.asset'); if (!el) return;
  const i = frames().findIndex((f) => f.asset === el.dataset.a);
  if (i >= 0) { sel = new Set([frames()[i].id]); anchor = i; seekFrame(i); refreshSel(); renderLib(); }
  else if (confirm(t('這張圖不在時間軸上。要加到最後面嗎？'))) store.commit((p) => { p.frames.push(newFrame(el.dataset.a)); });
});
$('#bDedup').onclick = () => {
  const keep = new Map(), drop = new Set();
  for (const a of Object.values(P().assets)) { if (a.gen) continue; if (keep.has(a.hash)) drop.add(a.id); else keep.set(a.hash, a.id); }
  if (!drop.size) return;
  const to = new Map([...drop].map((id) => [id, keep.get(P().assets[id].hash)]));
  store.commit((p) => { p.frames = p.frames.filter((f) => !drop.has(f.asset)); for (const l of p.layers || []) for (const f of l.frames || []) if (to.has(f.asset)) f.asset = to.get(f.asset); for (const id of drop) delete p.assets[id]; });   // 圖層改指到留下來的那張
  toast(t('移除了 {0} 張重複的圖片', drop.size));
};

// ---------- 字幕（3c）----------
// 時間是整段動畫的秒數；輸出時燒進畫面（輸出視窗可以關），也可以另外下載 SRT／WebVTT
function renderSubs() {
  const el = $('#subList'); if (!el) return; const S = sortSubs(P().subs || []);
  $('#bSubSrt').disabled = $('#bSubVtt').disabled = !S.length;
  el.innerHTML = S.length ? S.map((s) => `<div class="sub" data-id="${s.id}"><div class="fr"><input type="number" data-f="start" step="0.05" min="0" value="${+(s.start_ms / 1000).toFixed(3)}" aria-label="${WJ.esc(t('開始（秒）'))}"><input type="number" data-f="end" step="0.05" min="0" value="${+(s.end_ms / 1000).toFixed(3)}" aria-label="${WJ.esc(t('結束（秒）'))}"><select data-f="pos" aria-label="${WJ.esc(t('位置'))}"><option value="bottom"${s.pos === 'bottom' ? ' selected' : ''}>${WJ.esc(t('下方'))}</option><option value="top"${s.pos === 'top' ? ' selected' : ''}>${WJ.esc(t('上方'))}</option><option value="middle"${s.pos === 'middle' ? ' selected' : ''}>${WJ.esc(t('中間'))}</option></select></div>` +
    `<div class="fr"><input type="text" data-f="text" maxlength="500" value="${WJ.esc(s.text)}" aria-label="${WJ.esc(t('字幕文字'))}"><button class="small" data-a="go" title="${WJ.esc(t('跳到這條字幕'))}">▶</button><button class="small" data-a="del">${WJ.esc(t('刪除'))}</button></div></div>`).join('')
    : `<div class="note">${WJ.esc(t('還沒有字幕。'))}</div>`;
}
$('#subList').addEventListener('change', (e) => {
  const row = e.target.closest('[data-id]'), f = e.target.dataset.f; if (!row || !f) return;
  store.commit((p) => { const s = p.subs.find((x) => x.id === row.dataset.id); if (!s) return;
    if (f === 'text') s.text = e.target.value.slice(0, 500); else if (f === 'pos') s.pos = e.target.value;
    else { const v = Math.max(0, +e.target.value * 1000 || 0); if (f === 'start') { s.start_ms = v; if (s.end_ms <= v) s.end_ms = v + 1000; } else s.end_ms = Math.max(s.start_ms + 1, v); } });
});
$('#subList').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-a]'), row = e.target.closest('[data-id]'); if (!b || !row) return;
  const s = (P().subs || []).find((x) => x.id === row.dataset.id); if (!s) return;
  if (b.dataset.a === 'go') { setPlaying(false); playT = Math.min(s.start_ms + 1, sched().total - 0.01); requestDraw(); }
  else store.commit((p) => { p.subs = p.subs.filter((x) => x.id !== s.id); });
});
$('#bSubAdd').onclick = () => { if ((P().subs || []).length >= SUB_MAX) return; const st = Math.round(playT); store.commit((p) => { p.subs ||= []; p.subs.push({ ...SUB_DEF, id: uid(), start_ms: st, end_ms: st + 2000, text: t('新字幕') }); }); };
$('#bSubImp').onclick = () => $('#subIn').click();
$('#subIn').onchange = async (e) => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  if (f.size > 5 * 1024 * 1024) { toast(t('字幕檔太大（上限 5 MB）')); return; }
  const { subs, skipped } = parseSubs(await f.text());
  if (!subs.length) { toast(t('讀不到任何字幕（支援 SRT、WebVTT）')); return; }
  store.commit((p) => { p.subs ||= []; for (const s of subs.slice(0, SUB_MAX - p.subs.length)) p.subs.push({ ...SUB_DEF, ...s, id: uid() }); });
  toast(t('匯入 {0} 條字幕', subs.length) + (skipped ? t('；{0} 段看不懂，略過', skipped) : ''));
};
const dlSubs = (vtt) => { const s = P().subs || []; if (!s.length) return; const name = (P().name || 'motion').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 60) + (vtt ? '.vtt' : '.srt'); WJ.download(new Blob([vtt ? toVTT(s) : toSRT(s)], { type: vtt ? 'text/vtt' : 'application/x-subrip' }), name, vtt ? 'text/vtt' : 'application/x-subrip'); };
$('#bSubSrt').onclick = () => dlSubs(false);
$('#bSubVtt').onclick = () => dlSubs(true);

// ---------- 場景（3b）----------
// 場景＝從某一格開始到下一個場景前；這一幀分頁顯示目前這格屬於哪個場景，可以從這格開始新場景、改名稱／每秒張數／背景
function syncScene(f) {
  const p = P(), m = sceneMap(frames(), p.scenes), s = f && m.get(f.id), isStart = !!(s && s.start === f.id);
  $('#scInfo').textContent = s ? t('場景：{0}', s.name) : t('這一格不屬於任何場景');
  $('#bScNew').hidden = isStart || !f; $('#scEdit').hidden = !s;
  if (s) { $('#scName').value = s.name || ''; $('#scFps').value = s.fps || ''; $('#scBgOn').checked = !!s.bg; $('#scBg').value = s.bg || '#000000'; $('#scBg').disabled = !s.bg; $('#bScDel').hidden = !isStart; }
}
const curScene = (p) => { const f = frames()[curIndex()]; return f && sceneMap(p.frames, p.scenes).get(f.id); };
$('#bScNew').onclick = () => { const f = frames()[curIndex()]; if (!f) return; store.commit((p) => { p.scenes ||= []; p.scenes.push({ id: uid(), name: t('場景 {0}', p.scenes.length + 1), start: f.id, fps: null, bg: null, note: '' }); }); };
$('#scName').onchange = (e) => store.commit((p) => { const s = curScene(p); if (s) s.name = e.target.value.slice(0, 60); });
$('#scFps').onchange = (e) => { const v = e.target.value === '' ? null : +e.target.value; if (!validFps(v)) { toast(t('每秒張數要在 0.2～240')); syncSide(); return; } store.commit((p) => { const s = curScene(p); if (s) s.fps = v; }); };
$('#scBgOn').onchange = (e) => store.commit((p) => { const s = curScene(p); if (s) s.bg = e.target.checked ? $('#scBg').value : null; });
$('#scBg').onchange = (e) => { if (validBg(e.target.value)) store.commit((p) => { const s = curScene(p); if (s) s.bg = e.target.value; }); };
$('#bScDel').onclick = () => store.commit((p) => { const s = curScene(p); if (s) p.scenes = p.scenes.filter((x) => x !== s); });

// ---------- 多圖層（3a）----------
const blendName = (b) => ({ normal: t('一般'), multiply: t('色彩增值'), screen: t('濾色'), overlay: t('覆蓋'), darken: t('變暗'), lighten: t('變亮'), add: t('相加'), difference: t('差異') })[b] || b;
function renderLayers() {
  const p = P(), L = p.layers || [], el = $('#lyList'); if (!el) return;
  $('#bLyAdd').disabled = $('#bLyGhost').disabled = L.length >= MAX_LAYERS;
  if (!L.length) { el.innerHTML = `<div class="note">${WJ.esc(t('還沒有圖層。可以加一串圖片疊在動畫上（例如特效、前景、浮水印），或加殘影圖層。'))}</div>`; return; }
  el.innerHTML = L.map((l, k) => {
    const info = l.source === 'main' ? t('殘影：引用主序列') : t('{0} 張', (l.frames || []).length);
    return `<div class="box ly" data-k="${k}">` +
      `<div class="fr"><label class="small"><input type="checkbox" data-f="visible"${l.visible !== false ? ' checked' : ''} aria-label="${WJ.esc(t('顯示'))}"></label><input type="text" data-f="name" value="${WJ.esc(l.name || '')}" maxlength="60" aria-label="${WJ.esc(t('圖層名稱'))}"><span class="small mute">${WJ.esc(info)}</span></div>` +
      `<div class="fr"><label>${WJ.esc(t('透明度'))}</label><input type="range" data-f="opacity" min="0" max="1" step="0.05" value="${l.opacity == null ? 1 : l.opacity}"><span class="small">${Math.round((l.opacity == null ? 1 : l.opacity) * 100)}%</span></div>` +
      `<div class="fr"><label>${WJ.esc(t('混合'))}</label><select data-f="blend">${Object.keys(BLENDS).map((b) => `<option value="${b}"${(l.blend || 'normal') === b ? ' selected' : ''}>${WJ.esc(blendName(b))}</option>`).join('')}</select><span></span></div>` +
      (l.source === 'main' ? `<div class="fr"><label>${WJ.esc(t('延遲'))}</label><input type="number" data-f="delay_ms" min="0" max="60000" step="10" value="${l.delay_ms || 0}"><span class="small mute">${WJ.esc(t('毫秒'))}</span></div>` : '') +
      `<div class="row2"><label class="small"><input type="checkbox" data-f="below"${l.below ? ' checked' : ''}> ${WJ.esc(t('墊在下面'))}</label>` +
      `<button class="small" data-a="up" title="${WJ.esc(t('往上一層'))}"${k === L.length - 1 ? ' disabled' : ''}>↑</button><button class="small" data-a="down" title="${WJ.esc(t('往下一層'))}"${k === 0 ? ' disabled' : ''}>↓</button><button class="small" data-a="del">${WJ.esc(t('刪除'))}</button></div></div>`;
  }).reverse().join('');   // 清單上面＝最上層
}
const lyK = (e) => { const b = e.target.closest('[data-k]'); return b ? +b.dataset.k : -1; };
$('#lyList').addEventListener('input', (e) => {
  const k = lyK(e), f = e.target.dataset.f; if (k < 0 || f !== 'opacity') return;
  if (!store._b) store.begin(); store.live((p) => { p.layers[k].opacity = +e.target.value; }); e.target.nextElementSibling.textContent = Math.round(e.target.value * 100) + '%'; requestDraw();
});
$('#lyList').addEventListener('change', (e) => {
  const k = lyK(e), f = e.target.dataset.f; if (k < 0 || !f) return;
  if (f === 'opacity') { store.end(); return; }
  const v = e.target.type === 'checkbox' ? e.target.checked : f === 'delay_ms' ? Math.max(0, +e.target.value || 0) : f === 'name' ? e.target.value.slice(0, 60) : e.target.value;
  store.commit((p) => { p.layers[k][f] = v; });
});
$('#lyList').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-a]'), k = lyK(e); if (!b || k < 0) return;
  const a = b.dataset.a;
  if (a === 'del') { if (confirm(t('要刪掉圖層「{0}」嗎？（圖片還留在素材庫）', P().layers[k].name || ''))) store.commit((p) => { p.layers.splice(k, 1); }); return; }
  const j = a === 'up' ? k + 1 : k - 1;
  store.commit((p) => { if (j < 0 || j >= p.layers.length) return; const [l] = p.layers.splice(k, 1); p.layers.splice(j, 0, l); });
});
$('#bLyAdd').onclick = () => $('#lyIn').click();
$('#lyIn').onchange = (e) => { const fs = [...e.target.files]; e.target.value = ''; if (fs.length) runImport(fs, { layer: t('圖層 {0}', (P().layers || []).length + 1) }); };
$('#bLyGhost').onclick = () => store.commit((p) => { p.layers ||= []; p.layers.push({ ...LAYER_DEF, id: uid(), name: t('殘影 {0}', p.layers.length + 1), source: 'main', delay_ms: Math.round(1000 / (p.st.fps || 12)), opacity: 0.4 }); });

// 進度遮罩（匯入用）
function busy(title, onCancel) {
  const el = document.createElement('div'); el.className = 'busy';
  el.innerHTML = `<div><b>${WJ.esc(title)}</b><div class="meter"><i></i></div><div class="small mute" data-t></div><div style="text-align:right;margin-top:10px"><button>${WJ.esc(t('取消'))}</button></div></div>`;
  root.appendChild(el);
  el.querySelector('button').onclick = () => onCancel && onCancel();
  return { set(x, s) { el.querySelector('i').style.width = Math.round(x * 100) + '%'; el.querySelector('[data-t]').textContent = s || ''; }, close() { el.remove(); } };
}

// ---------- 匯入 ----------
async function runImport(files, o = {}) {
  files = [...files].filter(isImage);
  if (!files.length) { toast(t('沒有可以用的圖片檔')); return null; }
  const ac = new AbortController();
  const done = busy(t('讀取圖片中…'), () => ac.abort());
  db.persist();
  const r = await importFiles(files, { signal: ac.signal, onProgress: (i, n, name) => done.set(i / n, t('{0}／{1}　{2}', i, n, name)) });
  try { for (const it of r.ok) await store.putAsset(it); }
  catch (e) { done.close(); toast(t('存不進瀏覽器（空間可能不夠）：{0}', e.message || e), 6000); return null; }
  done.close();
  const known = new Set(Object.values(P().assets).map((a) => a.hash));
  let dup = 0; for (const it of r.ok) { if (known.has(it.meta.hash)) dup++; known.add(it.meta.hash); }
  store.commit((p) => {
    for (const it of r.ok) p.assets[it.meta.id] = it.meta;
    if (o.replaceAt != null && r.ok[0]) { p.frames[o.replaceAt].asset = r.ok[0].meta.id; return; }
    if (o.layer) { const ok = [...r.ok].sort((a, b) => natural(a.meta.name, b.meta.name)); p.layers ||= []; p.layers.push({ ...LAYER_DEF, id: uid(), name: o.layer, frames: ok.map((it) => ({ asset: it.meta.id, ms: null })) }); return; }   // 加圖層：圖不放進時間軸
    const add = r.ok.map((it) => newFrame(it.meta.id));
    p.frames.push(...add);
    if (!p.st.w && p.frames.length === add.length && add.length) { /* 尺寸跟第一張 */ }
  });
  const msg = [];
  if (r.ok.length && o.replaceAt == null) msg.push(o.layer ? t('新增圖層「{0}」（{1} 張）', o.layer, r.ok.length) : t('匯入 {0} 張', r.ok.length));
  if (dup) msg.push(t('其中 {0} 張跟已有的圖片完全一樣（素材庫標了「重複」）', dup));
  if (r.bad.length) msg.push(t('{0} 張讀不到：{1}', r.bad.length, r.bad.slice(0, 3).map((b) => b.name).join('、')));
  if (msg.length) toast(msg.join('；'), 5000);
  return r;
}
const fileIn = $('#fileIn');
$('#bImport').onclick = $('#bImport2').onclick = $('#drop').onclick = () => fileIn.click();
fileIn.onchange = (e) => { const fs = [...e.target.files]; e.target.value = ''; if (fs.length) runImport(fs); };
WJ.onDrop(root, (fs) => runImport(fs));
const demo = async () => { const fs = await demoFiles(); await runImport(fs); toast(t('範例是故意打亂順序匯入的，按「排序」用檔名排回來'), 5000); };
$('#bDemo').onclick = $('#bDemo2').onclick = demo;

// ---------- 排序 ----------
// 排序前先拿掉範圍裡補幀產生的幀（排完順序就不對了），回傳 false＝使用者不要
function dropGenBeforeSort(a, b) {
  const F = frames(), n = F.slice(a, b + 1).filter((f) => f.kind === 'gen').length;
  if (!n) return true;
  if (!confirm(t('排序前要先移除範圍裡補幀產生的 {0} 張中間幀（排完可以再補）。要繼續嗎？', n))) return false;
  removeGen(new Set(F.slice(a, b + 1).filter((f) => f.kind === 'gen').map((f) => f.id)));
  return true;
}
function sortRange() {
  const F = frames(), idx = selIdx();
  return idx.length >= 2 ? [idx[0], idx[idx.length - 1], true] : [0, F.length - 1, false];
}
// 視覺相似度排序（mode：sim 整體／shape 輪廓）、或只檢查目前順序的銜接（check）
async function simSort(mode) {
  let [a, b, part] = sortRange();
  if (mode !== 'check') { if (!dropGenBeforeSort(a, b)) return; [a, b, part] = sortRange(); }
  const F = frames(), pick = [];
  for (let i = a; i <= b; i++) if (F[i].kind !== 'gen' && (mode === 'check' || !F[i].locked)) pick.push(i);
  if (pick.length < 3) { toast(t('至少要 3 張（沒鎖定的）才能自動排序')); return; }
  if (mode === 'pose' && !poseLoaded() && !confirm(t('姿勢排序要下載人體姿勢模型（MediaPipe）約 {0} MB（只有第一次，之後瀏覽器會記住），全部在你的裝置上計算。要繼續嗎？', POSE_MB))) return;
  const ac = new AbortController(), done = busy(t('分析圖片中…'), () => ac.abort());
  const feats = [], poses = [];
  try {
    if (mode === 'pose' && !poseLoaded()) { done.set(0, t('下載並啟動姿勢模型…')); await loadPose(); }
    for (let k = 0; k < pick.length; k++) {
      if (ac.signal.aborted) { done.close(); return; }
      done.set(k / pick.length, t('{0}／{1}', k + 1, pick.length));
      const id = F[pick[k]].asset;
      feats.push(await featOf(id));
      if (mode === 'pose') {
        const bmp = await bitmapOf((await store.blob(id, 'prev')) || (await store.blob(id, 'orig')));
        poses.push(poseOf(bmp, bmp.width, bmp.height)); bmp.close();
      }
      if (k % 8 === 7 || mode === 'pose') await new Promise((r) => setTimeout(r, 0));
    }
  } catch (e) { done.close(); toast(t('分析失敗：{0}', e.message || e)); return; }
  done.set(1, t('找最順的順序…')); await new Promise((r) => setTimeout(r, 0));
  const n = pick.length;
  let D = distMatrix(feats, mode === 'shape' ? 'shape' : 'sim'), poseNote = '', poseUsed = false;
  if (mode === 'pose') {
    const got = poses.filter(Boolean).length;
    window.__motionPose = { got, n };
    if (got < n * 0.6) { poseNote = t('只有 {0}／{1} 張找得到人物骨架，改用相似度排序。', got, n); }
    else { D = poseMatrix(poses, D, n); poseUsed = true; if (got < n) poseNote = t('{0} 張找不到人物骨架，那幾張用畫面相似度排。', n - got); }
  }
  let order;
  if (mode === 'check') order = [...Array(n).keys()];
  else {
    const st = P().st, si = pick.findIndex((i) => F[i].id === st.sortStart), ei = pick.findIndex((i) => F[i].id === st.sortEnd);
    order = solvePath(D, n, { start: si, end: ei === si ? -1 : ei }).order;
    if (si < 0 && ei < 0 && order[0] > order[n - 1]) order.reverse();   // 方向跟原本的大致一樣（相似度分不出正反）
  }
  done.close();
  const w = weakLinks(D, n, order);
  const ids = order.map((k) => F[pick[k]].id);
  for (const k of [...weakPairs]) if (ids.includes(k.split('|')[0])) weakPairs.delete(k);
  let nw = 0; w.weak.forEach((x, k) => { if (x) { weakPairs.add(ids[k] + '|' + ids[k + 1]); nw++; } });
  if (mode === 'check') { renderStrip(); toast(nw ? t('有 {0} 個接點差異明顯比較大（時間軸上的紅色驚嘆號），那裡可能少了中間的圖，或順序不對', nw) : t('沒有發現差異特別大的接點'), 6000); return; }
  store.commit((p) => { const out = p.frames.slice(); pick.forEach((slot, k) => { out[slot] = F[pick[order[k]]]; }); p.frames = out; });
  toast(poseNote + (poseUsed ? t('已照人物姿勢排好 {0} 張', n) : t('已照相似度排好 {0} 張', n)) + (part ? t('（只排選取的第 {0}～{1} 張）', a + 1, b + 1) : '') + (nw ? t('；{0} 個接點差異比較大（紅色驚嘆號）', nw) : '') + t('。自動排序不一定對：整段可能剛好相反（例如坐下和站起來），不對就用「反轉順序」或撤銷'), 8000);
}
$('#bSort').onclick = () => {
  const F = frames(); if (F.length < 2) return;
  const how = $('#sortSel').value;
  if (how === 'sim' || how === 'shape' || how === 'check' || how === 'pose') { simSort(how); return; }
  let [a0, b0] = sortRange(); if (how !== 'reverse' && !dropGenBeforeSort(a0, b0)) return;
  const idx = selIdx(), [a, b] = idx.length >= 2 ? [idx[0], idx[idx.length - 1]] : [0, frames().length - 1];
  const part = idx.length >= 2 ? t('（只排選取的第 {0}～{1} 張）', a + 1, b + 1) : '';
  if (how === 'reverse') { store.commit((p) => { p.frames = reverseRange(p.frames, a, b); }); toast(t('已反轉') + part); return; }
  if (how === 'name') { store.commit((p) => { p.frames = byName(p.frames, p.assets, a, b).frames; }); toast(t('已照檔名排序（數字照大小：1、2、10）') + part + t('，排錯可以按撤銷')); return; }
  const r = byTime(frames(), P().assets, a, b);
  if (r.note === 'none') { toast(t('有 {0} 張沒有拍攝時間也沒有修改時間，沒辦法照時間排', r.missing), 5000); return; }
  if (r.note === 'same') { toast(t('這些圖片的時間全部一樣（可能是下載或解壓縮時改掉了），沒辦法照時間排，建議改用檔名排序'), 6000); return; }
  store.commit((p) => { p.frames = r.frames; });
  toast((r.note === 'exif' ? t('已照拍攝時間（EXIF）排序') : r.note === 'mixed' ? t('已排序：有 EXIF 的用拍攝時間，其他用檔案修改時間（可能不準）') : t('已照檔案修改時間排序（圖片裡沒有拍攝時間，修改時間可能不準）')) + part, 5000);
};

// ---------- 右邊設定 ----------
function showTab(w) { $('#tabFrame').classList.toggle('on', w === 'frame'); $('#tabAnim').classList.toggle('on', w === 'anim'); $('#tabLayers').classList.toggle('on', w === 'layers'); $('#pFrame').hidden = w !== 'frame'; $('#pAnim').hidden = w !== 'anim'; $('#pLayers').hidden = w !== 'layers'; root.classList.remove('show-lib'); }
$('#tabFrame').onclick = () => showTab('frame');
$('#tabAnim').onclick = () => showTab('anim');
$('#tabLayers').onclick = () => showTab('layers');
$('#bLibM').onclick = () => root.classList.toggle('show-lib');
const num = (v, d = 2) => +(+v).toFixed(d);
function syncSide() {
  const p = P(); if (!p) return;
  const i = curIndex(), f = frames()[i];
  const on = !!f;
  $('#pFrame').querySelectorAll('input,select,button').forEach((el) => { el.disabled = !on; });
  if (f) {
    const a = assetOf(f);
    $('#frameInfo').textContent = t('第 {0} 張：{1}（{2}×{3}）', i + 1, a.name, a.w, a.h) + (sel.size > 1 ? t('；選了 {0} 張', sel.size) : '');
    $('#fMsAuto').checked = f.ms == null; $('#fMs').value = Math.round(frameMs(scn([f])[0], p.st));   // 12-31 主人要的：不鎖住，直接輸入就變成自訂時間
    $('#fX').value = f.tx; $('#fXn').value = num(f.tx * 100, 1);
    $('#fY').value = f.ty; $('#fYn').value = num(f.ty * 100, 1);
    $('#fS').value = f.sc; $('#fSn').value = Math.round(f.sc * 100);
    $('#fR').value = f.rot; $('#fRn').value = num(f.rot, 1);
    $('#fTr').value = f.trans.type; $('#fTrMs').value = f.trans.ms || 0; $('#fTrMs').disabled = f.trans.type === 'cut';
    $('#bSetStart').classList.toggle('on', p.st.sortStart === f.id); $('#bSetEnd').classList.toggle('on', p.st.sortEnd === f.id);
    $('#bSetStart').disabled = $('#bSetEnd').disabled = f.kind === 'gen';
    if (f.kind === 'gen' && f.gen && f.gen.keep) $('#fMs').disabled = $('#fMsAuto').disabled = true;   // 維持總長度的補幀幀時間跟著前一張原圖
    $('#pinInfo').textContent = pinText();
    syncScene(f);
    if (f.kind === 'gen') $('#frameInfo').textContent = t('第 {0} 張：補幀產生的中間幀（t={1}）。要改就刪掉重新補；原始圖片沒有被改。', i + 1, f.gen ? f.gen.t.toFixed(2) : '?');
  } else $('#frameInfo').textContent = t('時間軸上還沒有圖片');
  const st = p.st;
  $('#aFps').value = st.fps;
  const tot = buildSchedule(frames(), st).total;
  $('#aFpsNote').textContent = t('每張預設 {0} 毫秒；{1} 張共 {2} 秒', Math.round(1000 / st.fps), frames().length, (tot / 1000).toFixed(2));
  $('#aSize').value = st.w && st.h ? 'custom' : 'auto'; $('#aSizeCustom').hidden = !(st.w && st.h);
  const o = outSize(); $('#aW').value = o.W; $('#aH').value = o.H;
  $('#aFit').value = st.fit; $('#aBg').value = st.bg; $('#aTrans').checked = !!st.transparent;
  $('#aMode').value = st.playMode; $('#aOnion').value = st.onionA;
}
const curF = (p) => p.frames[curIndex()];
function bindRange(rid, nid, key, toN, fromN) {
  const r = $('#' + rid), n = $('#' + nid);
  r.addEventListener('pointerdown', () => store.begin());
  r.addEventListener('input', () => { if (!store._b) store.begin(); store.live((p) => { const f = curF(p); if (f) f[key] = +r.value; }); n.value = toN(+r.value); requestDraw(); });
  r.addEventListener('change', () => store.end());
  n.addEventListener('change', () => store.commit((p) => { const f = curF(p); if (f) f[key] = fromN(+n.value); }));
}
bindRange('fX', 'fXn', 'tx', (v) => num(v * 100, 1), (v) => v / 100);
bindRange('fY', 'fYn', 'ty', (v) => num(v * 100, 1), (v) => v / 100);
bindRange('fS', 'fSn', 'sc', (v) => Math.round(v * 100), (v) => Math.max(0.01, v / 100));
bindRange('fR', 'fRn', 'rot', (v) => num(v, 1), (v) => v);
$('#fMsAuto').onchange = (e) => { const ids = new Set(sel); store.commit((p) => { const v = e.target.checked ? null : Math.round(1000 / p.st.fps), f = curF(p); if (f) f.ms = v; p.frames.forEach((x) => { if (ids.has(x.id) && ids.size > 1) x.ms = v; }); }); };
$('#fMs').onchange = (e) => { const ids = new Set(sel); store.commit((p) => { const v = Math.max(10, Math.min(60000, +e.target.value || 100)); const f = curF(p); if (f) f.ms = v; p.frames.forEach((x) => { if (ids.has(x.id) && ids.size > 1) x.ms = v; }); }); };
$('#fTr').onchange = (e) => store.commit((p) => { const f = curF(p); if (!f) return; f.trans = { type: e.target.value, ms: e.target.value === 'cut' ? 0 : f.trans.ms || Math.min(300, Math.round(frameMs(f, p.st))) }; });
$('#fTrMs').onchange = (e) => store.commit((p) => { const f = curF(p); if (f) f.trans.ms = Math.max(0, +e.target.value || 0); });
$('#bTrAll').onclick = () => { const src = curF(P()); if (!src) return; const tr = { ...src.trans }; editSel((p, ids) => p.frames.forEach((f) => { if (ids.has(f.id)) f.trans = { ...tr }; })); toast(t('已套用到 {0} 張', Math.max(1, sel.size))); };
$('#bResetT').onclick = () => editSel((p, ids) => p.frames.forEach((f) => { if (ids.has(f.id)) Object.assign(f, { tx: 0, ty: 0, sc: 1, rot: 0 }); }));
$('#bCopyT').onclick = () => { const s = curF(P()); if (!s) return; const v = { tx: s.tx, ty: s.ty, sc: s.sc, rot: s.rot }; editSel((p, ids) => p.frames.forEach((f) => { if (ids.has(f.id)) Object.assign(f, v); })); toast(t('已套用到 {0} 張', Math.max(1, sel.size))); };

async function align(mode) {
  const ids = new Set(sel); const ci = curIndex(); if (!ids.size && ci >= 0) ids.add(frames()[ci].id);
  if (!ids.size) return;
  const { W, H } = outSize(), st = P().st, boxes = new Map();
  for (const f of frames()) if (ids.has(f.id) || (mode === 'ref' && f === frames()[ci])) {
    if (boxes.has(f.asset)) continue;
    const b = await prevCache.ensure(f.asset); boxes.set(f.asset, b ? contentBox(b, assetOf(f).alpha) : null);
  }
  let ref = null;
  if (mode === 'ref') { const rf = frames()[ci]; ref = refMetrics(rf, assetOf(rf), boxes.get(rf.asset), W, H, st.fit); if (!ref) { toast(t('目前這幀抓不到內容範圍，沒辦法當參考')); return; } }
  let n = 0, skip = 0;
  store.commit((p) => p.frames.forEach((f, i) => {
    if (!ids.has(f.id) || (mode === 'ref' && i === ci)) return;
    const r = alignFrame(f, p.assets[f.asset], boxes.get(f.asset), W, H, st.fit, mode, ref);
    if (r) { Object.assign(f, r); n++; } else skip++;
  }));
  toast(t('對齊了 {0} 張', n) + (skip ? t('，{0} 張抓不到內容範圍、略過', skip) : '') + (mode === 'ref' && ids.size <= 1 ? t('（先在時間軸多選要對齊的幀）') : ''), 4000);
}
$('#bAlCenter').onclick = () => align('center');
$('#bAlFeet').onclick = () => align('feet');
$('#bAlRef').onclick = () => align('ref');

const FPS = [6, 8, 12, 15, 24, 30];
$('#fpsPresets').innerHTML = FPS.map((v) => `<button class="small" data-fps="${v}">${v}</button>`).join('');
$('#fpsPresets').onclick = (e) => { const b = e.target.closest('[data-fps]'); if (b) store.commit((p) => { p.st.fps = +b.dataset.fps; }); };
$('#aFps').onchange = (e) => store.commit((p) => { p.st.fps = Math.max(0.2, Math.min(60, +e.target.value || 12)); });
$('#aSize').onchange = (e) => store.commit((p) => { if (e.target.value === 'auto') { p.st.w = 0; p.st.h = 0; } else { const o = outSize(); p.st.w = o.W; p.st.h = o.H; } });
for (const id of ['aW', 'aH']) $('#' + id).onchange = () => store.commit((p) => { p.st.w = Math.max(16, Math.min(4096, +$('#aW').value || 640)); p.st.h = Math.max(16, Math.min(4096, +$('#aH').value || 360)); });
$('#aFit').onchange = (e) => store.commit((p) => { p.st.fit = e.target.value; });
$('#aBg').addEventListener('input', (e) => { store.live((p) => { p.st.bg = e.target.value; }); requestDraw(); });
$('#aBg').addEventListener('change', (e) => store.commit((p) => { p.st.bg = e.target.value; }));
$('#aBg').addEventListener('pointerdown', () => store.begin());
$('#aTrans').onchange = (e) => store.commit((p) => { p.st.transparent = e.target.checked; });
$('#aMode').onchange = (e) => { store.commit((p) => { p.st.playMode = e.target.value; }); playT = 0; };
$('#aOnion').addEventListener('input', (e) => { store.live((p) => { p.st.onionA = +e.target.value; p.st.onion = true; }); requestDraw(); });
$('#aOnion').addEventListener('change', () => store.save());

// ---------- 自動排序的起點／終點 ----------
function setPin(key) {
  const f = frames()[curIndex()]; if (!f || f.kind === 'gen') return;
  store.commit((p) => { p.st[key] = p.st[key] === f.id ? '' : f.id; const other = key === 'sortStart' ? 'sortEnd' : 'sortStart'; if (p.st[other] === f.id) p.st[other] = ''; });
}
$('#bSetStart').onclick = () => setPin('sortStart');
$('#bSetEnd').onclick = () => setPin('sortEnd');
function pinText() {
  const st = P().st, F = frames(), s = F.findIndex((f) => f.id === st.sortStart), e = F.findIndex((f) => f.id === st.sortEnd);
  return t('相似度排序會從起點開始、排到終點結束。') + (s >= 0 ? t('起點：第 {0} 張', s + 1) : t('起點：自動')) + '；' + (e >= 0 ? t('終點：第 {0} 張', e + 1) : t('終點：自動'));
}

// ---------- 補幀產生的幀：移除、比較 ----------
function removeGen(ids) {   // ids＝要移除的補幀幀 id；連同只給它們用的圖一起刪
  store.commit((p) => {
    const drop = p.frames.filter((f) => ids.has(f.id)).map((f) => f.asset);
    p.frames = p.frames.filter((f) => !ids.has(f.id));
    const still = new Set(p.frames.map((f) => f.asset));
    for (const a of drop) if (p.assets[a] && p.assets[a].gen && !still.has(a)) delete p.assets[a];
  });
}
$('#bDelGen').onclick = () => {
  const F = frames(), idx = selIdx(), [a, b] = idx.length ? [idx[0], idx[idx.length - 1]] : [0, F.length - 1];
  const ids = new Set(F.slice(a, b + 1).filter((f) => f.kind === 'gen').map((f) => f.id));
  if (!ids.size) { toast(idx.length ? t('選取範圍裡沒有補幀產生的幀') : t('時間軸上沒有補幀產生的幀')); return; }
  removeGen(ids); sel.clear();
  toast(t('移除了 {0} 張補幀產生的幀，回到原本的圖片', ids.size));
};
$('#bCompare').onclick = () => {
  if (!frames().some((f) => f.kind === 'gen')) { toast(t('還沒有補幀產生的幀可以比較')); return; }
  hideGen = !hideGen; playT = 0; lastCur = -2; requestDraw();
  toast(hideGen ? t('比較模式：現在只播原始圖片（再按一次看補幀後的樣子）') : t('現在播補幀後的樣子'));
};

// ---------- 智慧補幀 ----------
const dlgI = $('#dlgInterp');
let interpAC = null;
const nOf = () => ($('#iMul').value === 'c' ? Math.max(1, Math.min(15, Math.round(+$('#iN').value || 1))) : +$('#iMul').value);
function interpPairs() {
  const F = frames(), idx = selIdx(), useSel = $('#iRange').value === 'sel' && idx.length >= 2;
  const [a, b] = useSel ? [idx[0], idx[idx.length - 1]] : [0, F.length - 1];
  let pairs = srcPairs(F, a, b);
  if ($('#iRedo').value === 'skip') pairs = pairs.filter((p) => !p.gens.length);
  return pairs;
}
function updInterp() {
  $('#iN').hidden = $('#iMul').value !== 'c';
  const pairs = interpPairs(), n = nOf(), { W, H } = outSize(), g = genSize(W, H);
  $('#iSum').textContent = pairs.length ? t('{0} 段，每段插 {1} 張，共產生 {2} 張（{3}×{4}）', pairs.length, n, pairs.length * n, g.w, g.h) : t('沒有要補的區間（至少要 2 張原始圖片；已補過的可以改成「重新產生」）');
  $('#iGo').disabled = !pairs.length || !!interpAC;
  const ai = $('#iEng').value === 'ai', gpu = caps ? caps.webgpu : !!navigator.gpu;
  $('#iFbRow').hidden = !ai;
  $('#iEngNote').textContent = ai
    ? (rifeEngine.loaded ? (rifeEngine.backend === 'webgpu' ? t('AI 引擎已經載入（用顯示卡 WebGPU 計算）。') : t('AI 引擎已經載入（這台裝置不能用顯示卡，用 CPU 計算，每張要好幾秒）。'))
      : t('第一次用要下載 AI 模型約 {0} MB＋執行引擎約 {1} MB（共約 {2} MB，之後瀏覽器會記住）。全部在你的裝置上計算，圖片不會上傳。', RIFE_FILES.modelMB, RIFE_FILES.ortMB, AI_MB) +
        (gpu ? '' : t('這台裝置沒有 WebGPU，AI 會用 CPU 算，非常慢（每張可能要好幾秒），建議改用光流。')))
    : (flowEngine.loaded ? t('光流引擎已經載入。') : t('第一次用要下載 OpenCV.js 約 {0} MB（之後瀏覽器會記住），全部在你的裝置上計算。', CV_MB));
}
$('#bInterp').onclick = () => {
  if (frames().filter((f) => f.kind !== 'gen').length < 2) { toast(t('先匯入至少 2 張圖片')); return; }
  $('#iRange').value = sel.size >= 2 ? 'sel' : 'all'; $('#iRange').disabled = sel.size < 2;
  if (!dlgI.dataset.engSet) { dlgI.dataset.engSet = 1; $('#iEng').value = caps && !caps.webgpu ? 'flow' : 'ai'; }
  $('#iProg').hidden = true; $('#iCancel').textContent = t('關閉');
  updInterp(); dlgI.showModal();
};
for (const id of ['iEng', 'iMul', 'iN', 'iRange', 'iRedo', 'iKeep']) $('#' + id).addEventListener('change', updInterp);
$('#iCancel').onclick = () => { if (interpAC) interpAC.abort(); else dlgI.close(); };
dlgI.addEventListener('cancel', (e) => { if (interpAC) { e.preventDefault(); interpAC.abort(); } });
// 差異過大的判斷（12-29 紅球實測）
//  光流：移動量超過畫面對角線約 17%、或有 30% 以上的變化光流解釋不了，結果就會裂開或重影
//  AI：背景執行緒自己量「走樣度」（stats.bad），見 engines/rife_worker.js
const isBad = (q) => (q.engine === 'ai' ? !!q.bad : q.motion > 0.17 || q.unexplained > 0.3 || q.occl > 0.3);
const abortWait = (signal) => new Promise((_, rej) => signal.addEventListener('abort', () => rej(Object.assign(new Error('cancelled'), { name: 'AbortError' })), { once: true }));
$('#iGo').onclick = async () => {
  const pairs = interpPairs(); if (!pairs.length) return;
  const n = nOf(), keep = $('#iKeep').value === 'keep', times = timesFor(n);
  const F = frames(), st = P().st, { W, H } = outSize(), g = genSize(W, H);
  let useAI = $('#iEng').value === 'ai';
  const fb = $('#iFb').checked;
  interpAC = new AbortController(); const signal = interpAC.signal;
  $('#iGo').disabled = true; $('#iCancel').textContent = t('取消'); $('#iProg').hidden = false;
  const bar = $('#iProg i'), txt = $('#iProgT'); bar.style.width = '0%';
  setPlaying(false);
  const t0 = performance.now(), results = [];
  let aiFail = '', fellBack = 0;
  const loadFlow = async () => { if (!flowEngine.loaded) { txt.textContent = t('下載並啟動 OpenCV.js（約 {0} MB，只有第一次）…', CV_MB); await Promise.race([flowEngine.load(), abortWait(signal)]); } };
  try {
    if (useAI && !rifeEngine.loaded) {
      txt.textContent = t('下載 AI 補幀引擎…');
      const got = { ort: 0, model: 0 };
      try {
        await Promise.race([rifeEngine.load((m) => {
          if (m.type === 'dl') { got[m.what] = m.got; const mb = (got.ort + got.model) / 1048576; bar.style.width = Math.min(100, (mb / AI_MB) * 100) + '%'; txt.textContent = t('下載 AI 補幀引擎：{0}／{1} MB（只有第一次）', mb.toFixed(1), AI_MB); }
          else if (m.stage === 'compile') txt.textContent = t('啟動 AI 模型（第一次要幾秒）…');
        }), abortWait(signal)]);
      } catch (e) {
        if (e && e.name === 'AbortError') { rifeEngine.unload(); throw e; }
        console.error(e); aiFail = (e && e.message) || String(e); useAI = false;   // 退回光流（照企劃：WebGPU → WASM → 光流）
      }
      bar.style.width = '0%';
    }
    if (!useAI) await loadFlow();
    for (let k = 0; k < pairs.length; k++) {
      const A = F[pairs[k].a], B = F[pairs[k].b];
      const [sa, sb] = [await origCache.ensure(A.asset), await origCache.ensure(B.asset)];
      if (!sa || !sb) throw new Error(t('讀不到原圖'));
      const ia = frameImage(sa, assetOf(A), A, g.w, g.h, st.fit, g.k), ib = frameImage(sb, assetOf(B), B, g.w, g.h, st.fit, g.k);
      const prog = (label) => (e) => {
        if (e.stage === 'frame') { bar.style.width = Math.round(((k + e.n / e.of) / pairs.length) * 100) + '%'; txt.textContent = t('第 {0}／{1} 段（{2}）：產生中間幀 {3}／{4}', k + 1, pairs.length, label, e.n, e.of); }
      };
      let r = null, engine = useAI ? 'ai' : 'flow', q;
      if (useAI) {
        txt.textContent = t('第 {0}／{1} 段：AI 計算中…', k + 1, pairs.length);
        r = await rifeEngine.generate(ia, ib, times, { signal, onProgress: prog(t('AI')) });
        q = { ...r.stats, engine: 'ai' };
        if (q.bad && fb) {   // AI 追不到 → 光流再試；光流也不好就留 AI 的（兩個都標警告）
          await loadFlow();
          txt.textContent = t('第 {0}／{1} 段：AI 追不到這段動作，改用光流再試…', k + 1, pairs.length);
          const r2 = await flowEngine.generate(ia, ib, times, { signal, onProgress: prog(t('光流')) });
          const q2 = { ...r2.stats, engine: 'flow', aiLoss: q.loss };
          if (!isBad(q2)) { r = r2; q = q2; engine = 'flow'; fellBack++; }
        }
      } else {
        txt.textContent = t('第 {0}／{1} 段：計算光流…', k + 1, pairs.length);
        r = await flowEngine.generate(ia, ib, times, { signal, onProgress: prog(t('光流')) });
        q = { ...r.stats, engine: 'flow' };
      }
      q.bad = isBad(q);
      const items = [];
      for (let m = 0; m < r.frames.length; m++) {
        const it = await assetFromImage(r.frames[m], `${assetOf(A).name}→${assetOf(B).name} t${times[m].toFixed(2)}`, { engine, from: A.asset, to: B.asset, t: times[m] });
        await store.putAsset(it); items.push(it);
      }
      results.push({ A, B, items, q, engine });
    }
    // 一次寫進時間軸（一步撤銷）：先拿掉那幾段舊的補幀，再插新的
    store.commit((p) => {
      for (const r of results) {
        const old = new Set(p.frames.filter((f) => f.kind === 'gen' && f.gen && f.gen.from === r.A.id && f.gen.to === r.B.id).map((f) => f.id));
        for (const f of p.frames) if (old.has(f.id) && p.assets[f.asset] && p.assets[f.asset].gen) delete p.assets[f.asset];
        p.frames = p.frames.filter((f) => !old.has(f.id));
        for (const it of r.items) p.assets[it.meta.id] = it.meta;
        const gf = genFrames(r.A, r.B, r.items.map((it) => it.meta.id), times, r.engine, keep);
        gf.forEach((f) => { f.gen.q = r.q; });
        const at = p.frames.findIndex((f) => f.id === r.A.id);
        p.frames.splice(at + 1, 0, ...gf);
      }
    });
    bar.style.width = '100%';
    const bad = results.filter((r) => r.q.bad).length, nAI = results.filter((r) => r.engine === 'ai').length;
    window.__motionInterp = results.map((r) => ({ engine: r.engine, q: r.q }));
    txt.textContent = t('完成：{0} 段，產生 {1} 張，花了 {2} 秒', results.length, results.length * n, ((performance.now() - t0) / 1000).toFixed(1)) +
      (nAI ? t('（AI：{0}）', rifeEngine.backend === 'webgpu' ? t('顯示卡') : t('CPU')) : '') +
      (aiFail ? t('。AI 引擎啟動失敗（{0}），這次改用光流', aiFail) : '') +
      (fellBack ? t('。{0} 段 AI 追不到動作，改用光流', fellBack) : '') +
      (bad ? t('。其中 {0} 段差異太大（時間軸上紅框），補出來可能變形或重影，建議補上原始圖片或改成直接切換', bad) : '');
    if (window.wjUsed) window.wjUsed();
  } catch (e) {
    if (e && e.name === 'AbortError') txt.textContent = t('已取消（已經算好的沒有加進去）');
    else { console.error(e); txt.textContent = t('補幀失敗：{0}', (e && e.message) || e); }
  } finally {
    interpAC = null; $('#iCancel').textContent = t('關閉'); updInterp();
  }
};
// ---------- 特徵點對齊（ORB，對齊到目前這幀） ----------
function grayOf(img) {
  const d = img.data, out = new Uint8Array(img.width * img.height);
  for (let i = 0; i < out.length; i++) { const a = d[i * 4 + 3] / 255; out[i] = (0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2]) * a + 128 * (1 - a); }
  return out;
}
$('#bAlFeat').onclick = async () => {
  const ci = curIndex(), F = frames(), ref = F[ci];
  const ids = new Set([...sel].filter((id) => id !== (ref && ref.id)));
  const targets = F.filter((f) => ids.has(f.id) && f.kind !== 'gen');
  if (!ref || !targets.length) { toast(t('先在時間軸多選要對齊的幀，再停在當參考的那一幀')); return; }
  if (!flowEngine.loaded && !confirm(t('特徵點對齊要下載 OpenCV.js 約 {0} MB（只有第一次，之後瀏覽器會記住）。要繼續嗎？', CV_MB))) return;
  const ac = new AbortController(), done = busy(t('特徵點對齊中…'), () => ac.abort());
  const { W, H } = outSize(), g = genSize(W, H, 720), st = P().st;
  const img = async (f) => frameImage(await prevCache.ensure(f.asset), assetOf(f), f, g.w, g.h, st.fit, g.k);
  const res = new Map(); let skip = 0;
  try {
    if (!flowEngine.loaded) { done.set(0, t('下載並啟動 OpenCV.js…')); await flowEngine.load(); }
    const gr = grayOf(await img(ref));
    for (let k = 0; k < targets.length; k++) {
      const f = targets[k]; done.set(k / targets.length, t('{0}／{1}', k + 1, targets.length));
      const r = await flowEngine.align(gr, grayOf(await img(f)), g.w, g.h, ac.signal);
      if (!r.ok || r.scale < 0.75 || r.scale > 1.33 || Math.abs(r.rot) > 20) { skip++; continue; }
      // r.T 把「這幀畫在畫面上的樣子」對到參考幀（工作解析度像素）；套到這幀的位置／縮放／旋轉上
      const { ca, sa } = r.T, tx = r.T.tx / g.k, ty = r.T.ty / g.k;
      const cx = W / 2 + f.tx * W, cy = H / 2 + f.ty * H;
      const nx = ca * cx - sa * cy + tx, ny = sa * cx + ca * cy + ty;
      res.set(f.id, { tx: (nx - W / 2) / W, ty: (ny - H / 2) / H, sc: f.sc * r.scale, rot: f.rot + r.rot, inl: r.inliers });
    }
  } catch (e) { done.close(); if (e.name !== 'AbortError') toast(t('對齊失敗：{0}', e.message || e), 5000); return; }
  done.close();
  if (res.size) store.commit((p) => p.frames.forEach((f) => { const r = res.get(f.id); if (r) Object.assign(f, { tx: r.tx, ty: r.ty, sc: r.sc, rot: r.rot }); }));
  window.__motionAlign = [...res.entries()];
  toast(t('特徵點對齊了 {0} 張', res.size) + (skip ? t('，{0} 張找不到足夠的共同特徵點（或差太多），沒有動', skip) : ''), 5000);
};

// ---------- 撤銷／重做／鍵盤 ----------
$('#bUndo').onclick = () => store.undo();
$('#bRedo').onclick = () => store.redo();
addEventListener('keydown', (e) => {
  if (!P() || (e.target.closest && e.target.closest('input,select,textarea,dialog[open]'))) return;
  const k = e.key.toLowerCase(), mod = e.ctrlKey || e.metaKey;
  if (mod && k === 'z' && !e.shiftKey) { e.preventDefault(); store.undo(); }
  else if (mod && (k === 'y' || (k === 'z' && e.shiftKey))) { e.preventDefault(); store.redo(); }
  else if (mod && k === 'a') { e.preventDefault(); sel = new Set(frames().map((f) => f.id)); refreshSel(); }
  else if (k === ' ' && !mod) { e.preventDefault(); setPlaying(!playing); }
  else if (k === 'arrowleft') { e.preventDefault(); seekFrame(curIndex() - 1); }
  else if (k === 'arrowright') { e.preventDefault(); seekFrame(curIndex() + 1); }
  else if ((k === 'delete' || k === 'backspace') && sel.size) { e.preventDefault(); $('#bDel').click(); }
});

// ---------- 輸出 ----------
let probe = null, exporting = null;
const dlgE = $('#dlgExport');
function expSize() { const f = frames()[0]; return outputSize(P().st, f && assetOf(f), $('#eRes').value); }
async function openExport() {
  if (!frames().length) { toast(t('先匯入圖片')); return; }
  const st = P().st;
  $('#eRes').value = st.outRes; $('#eFps').value = String(st.outFps); $('#eQ').value = String(st.quality); $('#eLoops').value = String(st.gifLoops);
  $('#eRange').value = sel.size > 1 ? 'sel' : 'all'; $('#eRange').disabled = sel.size < 2;
  $('#eSubsRow').hidden = !(P().subs || []).length;
  $('#eProg').hidden = true; $('#eGo').disabled = true; $('#eFmt').disabled = true;   // 檢查瀏覽器支援哪些格式時先不給選，不然檢查完選單重建會把剛選的蓋掉
  dlgE.showModal();
  const { W, H } = expSize();
  probe = await probeFormats(W, H);
  const opts = [
    ['mp4', 'MP4（H.264）', !!probe.mp4],
    ['webm', 'WebM', !!probe.webm],
    ['webmrec', t('WebM（即時錄製，比較慢）'), !probe.webm && probe.webmRec],
    ['gif', 'GIF', true],
    ['png', t('PNG 序列（ZIP）'), true],
  ].filter((o) => o[0] !== 'webmrec' || o[2]);
  $('#eFmt').innerHTML = opts.map(([v, n, ok]) => `<option value="${v}"${ok ? '' : ' disabled'}>${WJ.esc(n)}${ok ? '' : WJ.esc(t('（這個瀏覽器不支援）'))}</option>`).join('');
  const want = opts.find((o) => o[0] === st.outFmt && o[2]) || opts.find((o) => o[2]);
  $('#eFmt').value = want[0];
  $('#eGo').disabled = false; $('#eFmt').disabled = false;
  updExp();
}
function updExp() {
  const fmt = $('#eFmt').value, { W, H } = expSize(), fps = +$('#eFps').value;
  const fr = $('#eRange').value === 'sel' ? frames().filter((f) => sel.has(f.id)) : frames();
  const tot = buildSchedule(expandPlay(rawFrames(fr, P().st), P().st.playMode), P().st).total;
  const ofps = fmt === 'gif' ? Math.min(fps, 50) : fps;
  $('#eLoopRow').hidden = fmt !== 'gif';
  $('#eSum').textContent = t('{0}×{1}，{2} 秒，約 {3} 格畫面', W, H, (tot / 1000).toFixed(2), Math.max(1, Math.round((tot * ofps) / 1000)));
  const notes = {
    mp4: t('相容性最好，手機、社群網站都能播。不支援透明背景。'),
    webm: t('檔案小，瀏覽器都能播；iPhone 舊版相簿可能不能播。'),
    webmrec: t('這個瀏覽器沒有 WebCodecs，改用即時錄製：花的時間跟影片一樣長，畫格可能不太穩。'),
    gif: t('到處都能貼，但最多 256 色、檔案比較大；每秒最多 50 格。透明背景會保留（半透明會變成全透明或不透明）。'),
    png: t('每一格存成一張 PNG，打包成 ZIP；可以保留透明背景，適合再拿去別的軟體剪。'),
  };
  $('#eFmtNote').textContent = notes[fmt] || '';
  if (W * H > 3840 * 2160) $('#eFmtNote').textContent += t('　解析度很高，可能很久或記憶體不夠。');
}
for (const id of ['eFmt', 'eRes', 'eFps', 'eRange']) $('#' + id).addEventListener('change', async () => {
  if (id === 'eRes') { const { W, H } = expSize(); probe = await probeFormats(W, H); }
  updExp();
});
$('#bExport').onclick = openExport;
$('#eCancel').onclick = () => { if (exporting) exporting.abort(); else dlgE.close(); };
dlgE.addEventListener('cancel', (e) => { if (exporting) { e.preventDefault(); exporting.abort(); } });
$('#eGo').onclick = async () => {
  const fmt = $('#eFmt').value, { W, H } = expSize(), fps = +$('#eFps').value, q = +$('#eQ').value, loops = +$('#eLoops').value;
  store.commit((p) => Object.assign(p.st, { outFmt: fmt, outRes: $('#eRes').value, outFps: fps, quality: q, gifLoops: loops }), 'quiet');
  const fr = $('#eRange').value === 'sel' ? frames().filter((f) => sel.has(f.id)) : frames();
  const base = outSize();
  exporting = new AbortController();
  $('#eGo').disabled = true; $('#eCancel').textContent = t('取消'); $('#eProg').hidden = false;
  const bar = $('#eProg i'), txt = $('#eProgT'); bar.style.width = '0%';
  const t0 = performance.now(); setPlaying(false);
  const mainFr = scn(rawFrames(frames(), P().st)), nL = activeLayers(P().st, P().layers).length;
  origCache.max = 4 + nL * 2;   // 多圖層一格要同時用到好幾張原圖，快取太小會在畫之前就被釋放
  try {
    const r = await exportAnim({
      fmt, W, H, fps, frames: scn(rawFrames(fr, P().st)), st: P().st, loops, quality: q, signal: exporting.signal, k: W / base.W,
      codec: fmt === 'mp4' ? probe.mp4 : probe.webm,
      ensure: async (f) => ({ src: await origCache.ensure(f.asset), asset: assetOf(f) }),
      subs: P().subs, burnSubs: $('#eSubs').checked,
      layers: P().layers, mainFrames: mainFr, t0: mainSampler(mainFr, P().st).start(rawFrames(fr, P().st)[0]),
      ensureAsset: async (id) => ({ src: await origCache.ensure(id), asset: P().assets[id] }),
      onProgress: (x) => { bar.style.width = Math.round(x * 100) + '%'; txt.textContent = t('輸出中 {0}%', Math.round(x * 100)); },
    });
    bar.style.width = '100%';
    const name = (P().name || 'motion').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 60) + `_${W}x${H}.${r.ext}`;
    WJ.download(r.blob, name, r.blob.type);
    txt.textContent = t('完成：{0}，{1}，花了 {2} 秒', name, fmtB(r.blob.size), ((performance.now() - t0) / 1000).toFixed(1));
    if (window.wjUsed) window.wjUsed();
  } catch (e) {
    if (e && e.name === 'AbortError') txt.textContent = t('已取消');
    else { console.error(e); txt.textContent = t('輸出失敗：{0}', (e && e.message) || e); }
  } finally {
    exporting = null; origCache.max = 4; $('#eGo').disabled = false; $('#eCancel').textContent = t('關閉');
  }
};

// ---------- 專案 ----------
const dlgP = $('#dlgProj');
async function openProjects() {
  await store.save();
  const list = (await db.listProjects()).sort((a, b) => b.updated - a.updated);
  $('#plist').innerHTML = list.map((p) => `<div class="pi${p.id === P().id ? ' cur' : ''}" data-p="${p.id}"><span class="n">${WJ.esc(p.name)}</span><span class="small mute">${t('{0} 張', p.frames.length)} · ${new Date(p.updated).toLocaleString()}</span>` +
    `<button class="small" data-open="${p.id}">${t('打開')}</button><button class="ico small" data-del="${p.id}" title="${WJ.esc(t('刪除'))}">${icon('trash')}</button></div>`).join('');
  const u = await db.usage();
  $('#pUsage').textContent = !db.persistent ? t('這個瀏覽器不能存到本機（例如無痕模式），重新整理就會不見。') : u ? t('這個網站目前用了 {0}（瀏覽器給的上限約 {1}）', fmtB(u.used), fmtB(u.quota)) : '';
  if (!dlgP.open) dlgP.showModal();
}
$('#plist').addEventListener('click', async (e) => {
  const o = e.target.closest('[data-open]'), d = e.target.closest('[data-del]');
  if (o) { const p = await db.getProject(o.dataset.open); if (p) await openProject(p); dlgP.close(); }
  if (d) {
    const id = d.dataset.del, p = await db.getProject(id);
    if (!p || !confirm(t('刪除專案「{0}」？裡面的圖片也會從這台裝置刪掉，不能復原。', p.name))) return;
    await db.delProject(id);
    if (id === P().id) { const rest = (await db.listProjects()).sort((a, b) => b.updated - a.updated); await openProject(rest[0] || newProject(t('我的動畫'))); }
    openProjects();
  }
});
$('#pNew').onclick = async () => { const n = prompt(t('新專案的名字'), t('我的動畫')); if (n == null) return; await openProject(newProject(n.trim() || t('我的動畫'))); await store.save(); dlgP.close(); };
$('#pRename').onclick = () => { const n = prompt(t('專案名字'), P().name); if (n == null || !n.trim()) return; store.commit((p) => { p.name = n.trim().slice(0, 80); }); openProjects(); };
$('#pClose').onclick = () => dlgP.close();
$('#bProj').onclick = openProjects;
async function openProject(p) {
  setPlaying(false); resetCaches(); sel = new Set(); anchor = -1; playT = 0;
  await store.open(p);
  pref.set('last', p.id);
}

// ---------- 裝置能力、主題 ----------
$('#bCaps').onclick = async () => {
  const c = caps || (caps = await detect());
  const yes = (b) => `<span class="${b ? 'y' : 'n'}">${b ? t('可以') : t('不行')}</span>`;
  $('#capsList').innerHTML = [
    [t('WebGPU（AI 補幀加速）'), c.webgpu, c.gpuName], [t('WebAssembly'), c.wasm], [t('WebGL'), c.webgl], [t('WebCodecs（快速輸出影片）'), c.webcodecs],
    [t('背景執行緒（Web Worker）'), c.worker], [t('OffscreenCanvas'), c.offscreen], [t('本機儲存（IndexedDB）'), c.idb && db.persistent],
  ].map(([n, b, x]) => `<span>${WJ.esc(n)}</span><span>${yes(b)}${x ? ' <span class="small mute">' + WJ.esc(x) + '</span>' : ''}</span>`).join('');
  $('#capsMode').textContent = { high: t('判定：高效能模式（AI 補幀可以用顯示卡跑）'), standard: t('判定：標準模式（沒有 WebGPU，AI 補幀會很慢，建議用光流補幀）'), lite: t('判定：輕量模式（只能做基本編輯和輸出）') }[c.mode];
  $('#dlgCaps').showModal();
};
$('#cClose').onclick = () => $('#dlgCaps').close();
function applyTheme() { const light = pref.get('theme', 'dark') === 'light'; root.classList.toggle('light', light); $('#bTheme').innerHTML = icon(light ? 'moon' : 'sun'); }
$('#bTheme').onclick = () => { pref.set('theme', pref.get('theme', 'dark') === 'light' ? 'dark' : 'light'); applyTheme(); };
// 智慧補幀預設關（12-29 主人定：預設只排順序、照原圖播放，使用者自己勾選才補幀）；勾選狀態記在這台裝置
// 原始逐幀模式開著時智慧補幀整個關掉（不能勾）
function applyInterpOpt() {
  const raw = !!(P() && P().st.rawMode), on = pref.get('interp', '0') === '1' && !raw;
  $('#cInterp').checked = on; $('#cInterp').disabled = raw; $('#bInterp').hidden = !on;
}
$('#cInterp').onchange = () => {
  const on = $('#cInterp').checked; pref.set('interp', on ? '1' : '0'); applyInterpOpt();
  if (on) toast(t('已開啟智慧補幀：按上方「智慧補幀」在兩張圖中間補新畫面'));
  else if (frames().some((f) => f.kind === 'gen')) toast(t('已關閉智慧補幀。已經補好的幀還在，不要的話可以從時間軸移除。'));
};
applyInterpOpt();

// ---------- 專案變動 → 重畫 ----------
store.on((what) => {
  if (what === 'dirty') { $('#saveState').textContent = t('儲存中…'); return; }
  if (what === 'saved') { $('#saveState').textContent = db.persistent ? t('已存在本機') : t('沒存到（重新整理會不見）'); return; }
  if (what === 'savefail') { $('#saveState').textContent = t('存檔失敗'); return; }
  if (what === 'live') return;
  const ids = new Set(frames().map((f) => f.id)); for (const id of [...sel]) if (!ids.has(id)) sel.delete(id);
  const tot = sched().total; if (playT > tot) playT = 0;
  $('#pName').textContent = P().name;
  if (what === 'open') $('#saveState').textContent = db.persistent ? t('已存在本機') : t('沒存到（重新整理會不見）');
  $('#bUndo').disabled = !store.canUndo(); $('#bRedo').disabled = !store.canRedo();
  renderStrip(); renderLib(); syncSide(); renderLayers(); renderSubs(); requestDraw();
});
document.addEventListener('visibilitychange', () => { if (document.hidden) store.save(); });
addEventListener('pagehide', () => store.save());

// ---------- 開始 ----------
(async () => {
  await loadLang();
  applyDom(root);
  root.querySelectorAll('[data-ic]').forEach((el) => { el.outerHTML = icon(el.dataset.ic); });
  applyTheme();
  await db.ready();
  initCollab({ $, store, toast, busy, WJ, openProject, runImport, applyInterpOpt, outSize, ensureOrig: (id) => origCache.ensure(id), withCache: async (n, fn) => { origCache.max = Math.max(4, n); try { return await fn(); } finally { origCache.max = 4; } }, onExternal: () => { resetCaches(); requestDraw(); } });
  let p = null;
  const last = pref.get('last', '');
  if (last) p = await db.getProject(last);
  if (!p) { const all = await db.listProjects(); p = all.sort((a, b) => b.updated - a.updated)[0]; }
  await openProject(p || newProject(t('我的動畫')));
  if (!db.persistent) $('#saveState').textContent = t('沒存到（重新整理會不見）');
  detect().then((c) => { caps = c; window.__motionCaps = c; });
  window.__motion = { store, seekFrame, sched, get playT() { return playT; } };   // 測試用
})();
