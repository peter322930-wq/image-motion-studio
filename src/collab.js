// 人與 Agent 協作（12-29 Agent 操作升級 1b）：
//   1. 專案資料夾：開啟 Agent 做的專案資料夾（Chrome／Edge），之後自動雙向同步——你改的自動存回資料夾，
//      Agent 改了（project.json 的 rev 變大）自動載入；兩邊同時改就問要用哪一邊，不默默蓋掉。
//   2. 專案檔（.zip）：其他瀏覽器用，跟 Agent 的 pack_project／unpack_project 互通。
//   3. 原始逐幀模式：狀態提示＋開關；開著時智慧補幀按鈕關掉、播放和輸出都不補幀不混合（規則在 core/timeline.js 的 rawFrames）。
//   4. window.WJMotion：給用瀏覽器操作網站的 Agent 的 JavaScript API（不用模擬點擊）。結果格式跟 agent\ 一樣：{ ok, ... } 或 { ok:false, error:{code,message} }。
import { t } from './i18n.js';
import { db } from './core/db.js';
import { importKnown } from './core/importer.js';
import { readFolder, readFile, writeFolder, diskRev, permission, zipProject, unzipProject, Conflict } from './core/folder.js';
import { fflate, exportAnim, probeFormats } from './export/exporter.js';
import { buildSchedule, rawFrames, expandPlay } from './core/timeline.js';
import { renderSample, outputSize } from './core/render.js';
import { natural } from './core/sorter.js';
import { BLENDS, LAYER_DEF, MAX_LAYERS, activeLayers, mainSampler } from './core/layers.js';
import { uid } from './core/importer.js';
import { sortSubs, toSRT, toVTT, parseSubs, normSub, SUB_DEF, SUB_MAX, SUB_POS } from './core/subs.js';
import { applyScenes, sceneRanges, sceneMap, storyboardSheet, pickCells, validFps, validBg, SCENE_MAX } from './core/scenes.js';
import * as O from './core/observe.js';
import { icon } from './ui/icons.js';

export function initCollab(c) {
  const { $, store, toast, busy, WJ } = c;
  const P = () => store.p;
  let link = null;            // { h: 資料夾 handle, id: 專案 id, ok: 有讀寫權限 }
  let lastPushed = null, pushT = 0, pushing = false, again = false, paused = false;
  const hasPicker = typeof window.showDirectoryPicker === 'function';

  // ---------- 把磁碟／ZIP 上的專案讀進瀏覽器（只處理還沒有的素材）----------
  async function ingest(p, getFile) {
    const old = (store.p && store.p.id === p.id ? store.p : await db.getProject(p.id)) || { assets: {} };
    const list = Object.values(p.assets), miss = [];
    const ac = new AbortController(), b = busy(t('讀取專案中…'), () => ac.abort());
    try {
      for (let i = 0; i < list.length; i++) {
        if (ac.signal.aborted) throw Object.assign(new Error('abort'), { name: 'AbortError' });
        const a = list[i], o = old.assets[a.id];
        b.set(i / list.length, t('{0}／{1}　{2}', i, list.length, a.name));
        if (o && o.hash === a.hash && (await db.getBlob(`${p.id}/${a.id}/thumb`))) continue;
        const f = a.file ? await getFile(a.file) : null;
        if (!f) { miss.push(a.name); continue; }
        const it = await importKnown(f, a);
        await db.putBlob(`${p.id}/${a.id}/orig`, it.orig); await db.putBlob(`${p.id}/${a.id}/thumb`, it.thumb);
        if (it.prev) await db.putBlob(`${p.id}/${a.id}/prev`, it.prev);
        p.assets[a.id] = it.meta;
      }
    } finally { b.close(); }
    if (miss.length) toast(t('{0} 張圖讀不到：{1}', miss.length, miss.slice(0, 3).join('、')), 6000);
    return p;
  }

  // ---------- 資料夾 ----------
  async function openFolder(h) {
    if (!(await permission(h, true))) { toast(t('沒有拿到這個資料夾的讀寫權限')); return null; }
    let p;
    try { p = await readFolder(h); } catch (e) { toast(e.code === 'E_FORMAT' ? t('這個資料夾不是動畫工作室的專案') : t('這個資料夾裡沒有 project.json（要先用 Agent 的 create_project 建立，或用「存到資料夾」）'), 6000); return null; }
    await ingest(p, (rel) => readFile(h, rel).catch(() => null));
    p.link = true; p.linkName = h.name; p.synced = p.updated;
    await db.putProject(p); await db.putBlob(p.id + '/__dir', h);
    await c.openProject(p);
    link = { h, id: p.id, ok: true }; lastPushed = store.snap(); paused = false;
    showLink(); toast(t('已開啟資料夾「{0}」：之後的修改會自動存回去，Agent 改了也會自動載入', h.name), 5000);
    return p;
  }
  // 把目前這個瀏覽器裡的專案存到一個（空的或同一個專案的）資料夾
  async function saveToFolder(h) {
    if (!(await permission(h, true))) { toast(t('沒有拿到這個資料夾的讀寫權限')); return; }
    const r = await diskRev(h);
    if (r >= 0) { let other = null; try { other = await readFolder(h); } catch (e) {} if (other && other.id !== P().id && !confirm(t('這個資料夾裡已經有另一個專案「{0}」，要用目前的專案覆蓋嗎？（它的圖片檔不會被刪）', other.name))) return; }
    link = { h, id: P().id, ok: true }; P().link = true; P().linkName = h.name; await db.putBlob(P().id + '/__dir', h);
    P().rev = Math.max(P().rev || 0, r); paused = false;
    await push(true);
  }
  // 衝突要在「存檔中」解鎖之後才問：不然選「用你的版本覆蓋」時 push(true) 會被當成排隊的一般存檔，又撞衝突、一直重問（12-29 實測抓到）
  async function push(force) {
    if (!link || !link.ok || link.id !== P().id) return;
    if (pushing) { again = again || 'y'; if (force) again = 'force'; return; }
    pushing = true;
    let clash = false;
    const b = Object.keys(P().assets).length > 30 && force ? busy(t('存到資料夾中…')) : null;
    const upd0 = P().updated;   // 寫檔途中使用者又改了 → 這次不算同步完成，等一下再存一次
    try {
      const out = await writeFolder(link.h, P(), (id) => store.blob(id, 'orig'), { baseRev: P().rev || 0, force, onProgress: b && ((x) => b.set(x)) });
      P().rev = out.rev; for (const [k, a] of Object.entries(out.assets)) if (P().assets[k]) P().assets[k].file = a.file;
      P().format = out.format; P().formatVersion = out.formatVersion;
      if (P().updated === upd0) { P().synced = upd0; lastPushed = store.snap(); } else again = again || 'y';   // synced＝最後一次跟資料夾一致時的 updated（重新整理後用來判斷有沒有沒存回去的修改）
      await db.putProject(JSON.parse(JSON.stringify(P())));
      showLink();
    } catch (e) {
      if (e instanceof Conflict) clash = true;
      else { console.warn('[motion] 存回資料夾失敗', e); toast(t('存回資料夾失敗：{0}', e.message || e), 6000); }
    } finally { b && b.close(); pushing = false; }
    if (clash) { again = false; await conflict(); return; }
    if (again) { const f = again === 'force'; again = false; await push(f); }
  }
  async function pull() {
    const p2 = await ingest(await readFolder(link.h), (rel) => readFile(link.h, rel).catch(() => null));
    store.commit((p) => { for (const k of ['frames', 'assets', 'name', 'rev', 'scenes', 'layers', 'tasks', 'format', 'formatVersion']) p[k] = p2[k]; p.st = { ...p.st, ...p2.st }; }, 'external');
    P().synced = P().updated; lastPushed = store.snap(); await db.putProject(JSON.parse(JSON.stringify(P())));
    showLink(); c.onExternal && c.onExternal();
    toast(t('資料夾裡的專案有更新（第 {0} 版），已經載入', P().rev), 4000);
  }
  let resolving = false;
  async function conflict() {
    if (resolving) return;   // 同一個衝突只問一次
    resolving = true; paused = true; showLink();
    try {
      const useDisk = confirm(t('資料夾裡的專案被別的程式（例如 Agent）改過了，你這邊也有還沒存回去的修改。') + '\n\n' + t('按「確定」：載入資料夾的版本（你這邊的修改不要了）') + '\n' + t('按「取消」：用你的版本覆蓋資料夾'));
      paused = false;
      if (useDisk) await pull(); else await push(true);
    } finally { resolving = false; paused = false; showLink(); }
  }
  // 自動同步：本機存好後 1.2 秒存回資料夾；每 3 秒看一次資料夾有沒有被 Agent 改
  store.on((what) => {
    if (what === 'saved' && link && link.ok && !paused && link.id === P().id && store.snap() !== lastPushed) { clearTimeout(pushT); pushT = setTimeout(() => { if (store.snap() !== lastPushed) push(); }, 1200); }   // 等的這段時間可能已經載入資料夾版本，就不用再存
    if (what === 'open') { link = null; restoreLink(); applyRaw(); }
    if (what === 'change' || what === 'external') applyRaw();
  });
  setInterval(async () => {
    if (!link || !link.ok || paused || pushing || resolving || document.hidden || link.id !== P().id) return;
    const r = await diskRev(link.h);
    if (r > (P().rev || 0)) { if (store.snap() === lastPushed && store.saved) { try { await pull(); } catch (e) { console.warn(e); } } else await conflict(); }
  }, 3000);
  async function restoreLink() {
    const p = P(); if (!p || !p.link) { showLink(); return; }
    const h = await db.getBlob(p.id + '/__dir'); if (!h) { showLink(); return; }
    link = { h, id: p.id, ok: await permission(h, false) }; lastPushed = store.snap();
    showLink();
    if (link.ok) { const r = await diskRev(h); if (r > (p.rev || 0)) { if ((p.synced || 0) >= (p.updated || 0)) pull(); else conflict(); } else if ((p.synced || 0) < (p.updated || 0)) push(); }
  }
  function showLink() {
    const el = $('#linkState'); if (!el) return;
    if (!link) { el.hidden = true; return; }
    el.hidden = false; el.classList.toggle('warn', !link.ok || paused);
    // 工具列空間有限：按鈕上只放圖示＋資料夾名稱，完整狀態放滑鼠提示
    const name = link.h.name.length > 16 ? link.h.name.slice(0, 15) + '…' : link.h.name;
    el.innerHTML = icon(link.ok && !paused ? 'refresh-cw' : 'folder-open') + '<span></span>';
    el.lastChild.textContent = !link.ok ? t('重新連結資料夾「{0}」', name) : paused ? t('資料夾同步暫停') : name;
    el.title = (!link.ok ? t('重新整理後瀏覽器要你再按一次允許，才能繼續跟資料夾同步') : t('已同步到資料夾「{0}」（第 {1} 版）', link.h.name, P().rev || 0) + '\n' + t('你的修改會自動存回這個資料夾；Agent 改了資料夾裡的專案也會自動載入'));
  }
  $('#linkState').onclick = async () => { if (link && !link.ok && (await permission(link.h, true))) { link.ok = true; showLink(); const r = await diskRev(link.h); if (r > (P().rev || 0)) pull(); else push(); } };

  // ---------- 專案視窗的按鈕 ----------
  const pick = () => window.showDirectoryPicker({ mode: 'readwrite', id: 'wj-motion' });
  $('#pOpenDir').hidden = $('#pSaveDir').hidden = !hasPicker;
  $('#pOpenDir').onclick = async () => { try { const h = await pick(); $('#dlgProj').close(); await openFolder(h); } catch (e) { if (e.name !== 'AbortError') toast(String(e.message || e)); } };
  $('#pSaveDir').onclick = async () => { try { const h = await pick(); $('#dlgProj').close(); await saveToFolder(h); } catch (e) { if (e.name !== 'AbortError') toast(String(e.message || e)); } };
  $('#pExportZip').onclick = async () => {
    const b = busy(t('打包專案中…'));
    try { const { blob } = await zipProject(P(), (id) => store.blob(id, 'orig'), await fflate()); WJ.download(blob, (P().name || 'motion').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 60) + '.motion.zip', 'application/zip'); }
    catch (e) { toast(t('打包失敗：{0}', e.message || e), 6000); } finally { b.close(); }
  };
  const zipIn = $('#zipIn');
  $('#pImportZip').onclick = () => zipIn.click();
  zipIn.onchange = async (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) { $('#dlgProj').close(); await importZip(f); } };
  async function importZip(f) {
    let r;
    try { r = await unzipProject(f, await fflate()); } catch (e) { toast(e.code === 'E_NO_PROJECT_JSON' ? t('這個 ZIP 不是動畫工作室的專案檔（裡面沒有 project.json）') : t('讀不懂這個檔案：{0}', e.message || e), 6000); return null; }
    const cur = await db.getProject(r.p.id);
    if (cur && !confirm(t('這台裝置已經有同一個專案「{0}」，要換成專案檔裡的內容嗎？', cur.name))) return null;
    const p = await ingest(r.p, async (rel) => r.file(rel));
    delete p.link;
    await db.putProject(p); await c.openProject(p);
    toast(t('已匯入專案「{0}」（{1} 張）', p.name, p.frames.length));
    return p;
  }
  $('#pRaw').onchange = () => setRaw($('#pRaw').checked);

  // ---------- 原始逐幀模式 ----------
  function setRaw(on) { store.commit((p) => { p.st.rawMode = !!on; }); toast(on ? t('原始逐幀模式：不補幀、不產生中間畫，過渡效果當硬切') : t('已關閉原始逐幀模式')); }
  function applyRaw() {
    const p = P(); if (!p) return;
    const on = !!p.st.rawMode, gens = p.frames.filter((f) => f.kind === 'gen').length;
    $('#bRaw').hidden = !on; $('#pRaw').checked = on;
    $('#bRaw').title = t('原始逐幀模式：每一格都是匯入的圖片，不補幀、不插值、不混合') + (gens ? t('（補幀產生的 {0} 張不播放也不輸出）', gens) : '');
    c.applyInterpOpt();
  }
  $('#bRaw').onclick = () => { if (confirm(t('要關閉原始逐幀模式嗎？關掉之後可以用智慧補幀和過渡效果（會產生原圖以外的畫面）。'))) setRaw(false); };

  // ---------- window.WJMotion ----------
  const ok = (o = {}) => ({ ok: true, ...o, state: state() });
  const err = (code, message) => ({ ok: false, error: { code, message } });
  const wrap = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { return err(e.code || 'E_INTERNAL', e.message || String(e)); } };
  const fail = (code, m) => { throw Object.assign(new Error(m), { code }); };
  function state() {
    const p = P(), f = p.frames[0], { W, H } = outputSize(p.st, f && p.assets[f.asset], 'orig');
    return { name: p.name, id: p.id, frames: p.frames.length, width: W, height: H, fps: p.st.fps, output_fps: p.st.outFps, duration_ms: +buildSchedule(applyScenes(rawFrames(p.frames, p.st), p.frames, p.scenes), p.st).total.toFixed(3), scenes: (p.scenes || []).length, layers: (p.layers || []).length, raw_mode: !!p.st.rawMode, rev: p.rev || 0, folder: link ? { name: link.h.name, synced: link.ok && !paused } : null };
  }
  function idx(sel = {}, all = true) {
    const F = P().frames, at = (v) => { const i = typeof v === 'number' ? v : F.findIndex((f) => f.id === v); if (i < 0 || i >= F.length) fail('E_RANGE', 'frame not found: ' + v); return i; };
    if (sel.index != null || sel.id != null) return [at(sel.index != null ? sel.index : sel.id)];
    if (sel.indices) return sel.indices.map(at); if (sel.ids) return sel.ids.map(at);
    if (sel.from != null || sel.to != null) { const a = at(sel.from ?? 0), b = at(sel.to ?? F.length - 1); return Array.from({ length: b - a + 1 }, (_, k) => a + k); }
    return all ? F.map((_, i) => i) : fail('E_BAD_ARG', 'no frames selected');
  }
  function timeline({ offset = 0, limit = 500 } = {}) {
    const p = P(), pl = applyScenes(rawFrames(p.frames, p.st), p.frames, p.scenes), sc = buildSchedule(pl, p.st), pos = new Map(pl.map((f, i) => [f.id, sc.items[i]])), scm = sceneMap(p.frames, p.scenes);
    return p.frames.slice(offset, offset + limit).map((f, k) => { const it = pos.get(f.id), a = p.assets[f.asset]; return { index: offset + k, id: f.id, name: a ? a.name : null, scene: scm.get(f.id) ? scm.get(f.id).name : undefined, asset: f.asset, kind: f.kind, start_ms: it ? +it.start.toFixed(3) : null, dur_ms: it ? +it.dur.toFixed(3) : 0, exposure: it ? +((it.dur * p.st.outFps) / 1000).toFixed(3) : 0, locked: !!f.locked }; });
  }
  async function drawTo(fr, W, H, st = P().st) {
    const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
    const x = cv.getContext('2d', { willReadFrequently: true }); x.imageSmoothingQuality = 'high';
    const src = await c.ensureOrig(fr.asset);
    renderSample(x, W, H, { i: 0, j: -1, mix: 0, type: 'cut' }, [fr], () => ({ src, asset: P().assets[fr.asset] }), st, W / c.outSize().W);
    return cv;
  }
  // ---- 觀察工具（接力 2a，跟 Agent 的 onion_skin／compare_frames 同一份 core/observe.js）：只產生觀察圖，不改畫格 ----
  const mk = (w, h) => { const cv = document.createElement('canvas'); cv.width = w; cv.height = h; return cv; };
  const pxOf = async (fr, W, H, transparent = false) => (await drawTo(fr, W, H, transparent ? { ...P().st, transparent: true } : P().st)).getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
  const fit = (edge) => { const full = c.outSize(), k = Math.min(1, edge / Math.max(full.W, full.H)); return { W: Math.max(2, Math.round((full.W * k) / 2) * 2), H: Math.max(2, Math.round((full.H * k) / 2) * 2), full }; };
  const ref = (f) => ({ index: P().frames.indexOf(f), id: f.id, name: P().assets[f.asset] ? P().assets[f.asset].name : null });
  async function onionSkin(sel, o = {}) {
    const D = O.ONION_DEF, { before = D.before, after = D.after, opacity = D.opacity, falloff = D.falloff, mode = 'auto', prevColor = D.prevColor, nextColor = D.nextColor, maxEdge = 1024, legend = true } = o;
    if (![before, after].every((v) => Number.isInteger(v) && v >= 0 && v <= O.ONION_MAX)) fail('E_BAD_ARG', `before/after must be 0-${O.ONION_MAX}`);
    if (!(opacity > 0 && opacity <= 1) || !(falloff > 0 && falloff <= 1)) fail('E_BAD_ARG', 'opacity/falloff must be in (0,1]');
    if (!['auto', 'alpha', 'diff', 'whole'].includes(mode)) fail('E_BAD_ARG', 'mode must be auto|alpha|diff|whole');
    const p = P(), i = idx(typeof sel === 'object' ? sel : { index: sel })[0], f = p.frames[i], { W, H } = fit(maxEdge);
    const pl = rawFrames(p.frames, p.st), pos = pl.indexOf(f), seq = pos >= 0 ? pl : p.frames, p0 = pos >= 0 ? pos : i;
    const ghosts = [], extra = [], warnings = [];
    for (let d = 1; d <= before; d++) if (seq[p0 - d]) ghosts.push({ f: seq[p0 - d], d, side: 'prev' });
    for (let d = 1; d <= after; d++) if (seq[p0 + d]) ghosts.push({ f: seq[p0 + d], d, side: 'next' });
    const np = ghosts.filter((g) => g.side === 'prev').length, nn = ghosts.length - np;
    if (np < before) warnings.push(`only ${np} frame(s) before (asked ${before})`);
    if (nn < after) warnings.push(`only ${nn} frame(s) after (asked ${after})`);
    const alpha = !!(p.assets[f.asset] && p.assets[f.asset].alpha);
    if (mode === 'diff' || (mode === 'auto' && !alpha)) for (let d = Math.max(before, after) + 1; 1 + ghosts.length + extra.length < 5 && d < seq.length; d++) for (const q of [p0 - d, p0 + d]) if (seq[q] && 1 + ghosts.length + extra.length < 5) extra.push(seq[q]);
    for (const g of ghosts) g.data = await pxOf(g.f, W, H, true);
    const ext = []; for (const e of extra) ext.push(await pxOf(e, W, H, true));
    const r = O.onionCompose({ W, H, cur: await pxOf(f, W, H), curT: await pxOf(f, W, H, true), ghosts, extra: ext, opacity, falloff, prevColor, nextColor, mode, alpha });
    const info = (side) => ghosts.map((g, k) => ({ g, k })).filter((x) => x.g.side === side).map(({ g, k }) => ({ ...ref(g.f), distance: g.d, coverage: r.coverage[k] }));
    const prev = info('prev'), next = info('next');
    const cv = O.onionSheet(mk, { W, H, px: r.px, center: i, prev: prev.map((x) => x.index), next: next.map((x) => x.index), prevColor, nextColor, legend });
    return ok({ center: ref(f), prev, next, mode: r.mode, opacity, falloff, width: cv.width, height: cv.height, observe_only: true, warnings, dataUrl: cv.toDataURL('image/png') });
  }
  async function compareFrames(sel = {}, o = {}) {
    const { mode = 'side', threshold = O.DIFF_THRESHOLD } = o;
    if (!['side', 'diff'].includes(mode)) fail('E_BAD_ARG', 'mode must be side|diff');
    if (!(threshold >= 1 && threshold <= 255)) fail('E_BAD_ARG', 'threshold must be 1-255');
    const p = P(), pair = sel.a != null || sel.b != null, warnings = [];
    let ix;
    if (pair) { if (sel.a == null || sel.b == null) fail('E_BAD_ARG', 'need both a and b'); ix = [idx({ [typeof sel.a === 'number' ? 'index' : 'id']: sel.a })[0], idx({ [typeof sel.b === 'number' ? 'index' : 'id']: sel.b })[0]]; }
    else ix = idx(sel);
    if (ix.length < 2) fail('E_BAD_ARG', 'need at least 2 frames');
    if (ix.length > O.COMPARE_MAX) { warnings.push(`max ${O.COMPARE_MAX} frames per comparison; used ${ix[0]}-${ix[O.COMPARE_MAX - 1]}`); ix = ix.slice(0, O.COMPARE_MAX); }
    const { W, H, full } = fit(o.maxEdge || (pair ? 768 : o.cell || 320)), fr = ix.map((k) => p.frames[k]), px = [];
    for (const f of fr) px.push(await pxOf(f, W, H));
    const cells = fr.map((f, k) => ({ px: px[k], label: `#${ix[k]} ${p.assets[f.asset].name}` })), heats = [null], pairs = [];
    const s = (v) => Math.round((v * full.W) / W);
    for (let k = 1; k < fr.length; k++) {
      const d = O.diffPixels(px[k - 1], px[k], W, H, { threshold });
      pairs.push({ a: ref(fr[k - 1]), b: ref(fr[k]), mean_diff: d.mean_diff, max_diff: d.max_diff, changed_ratio: d.changed_ratio, identical: d.identical, bbox: d.bbox && { x: s(d.bbox.x), y: s(d.bbox.y), w: s(d.bbox.w), h: s(d.bbox.h) } });
      heats.push({ px: O.heatPixels(px[k - 1], d.d, W, H, { threshold }), label: d.identical ? 'identical' : `diff ${d.mean_diff.toFixed(1)}  ${(d.changed_ratio * 100).toFixed(1)}%` });
    }
    const cv = O.compareSheet(mk, { W, H, cells, heats, layout: pair ? 'pair' : 'range', onlyHeat: mode === 'diff' });
    return ok({ frames: fr.map(ref), pairs, threshold, compared_at: { width: W, height: H }, width: cv.width, height: cv.height, observe_only: true, warnings, dataUrl: cv.toDataURL('image/png') });
  }
  // 差異分析（接力 2b，跟 Agent 的 analyze_frames 同一份 core/observe.js）：只回傳清單和觀察圖，不改畫格
  async function analyze(sel = {}, o = {}) {
    const { edge = O.ANALYZE_DEF.edge, jumpK, minJump, window: win, heat = true, maxHeat = 6, includePairs = false } = o;
    if (!(edge >= 32 && edge <= 1024)) fail('E_BAD_ARG', 'edge must be 32-1024');
    if (jumpK != null && !(jumpK > 1 && jumpK <= 50)) fail('E_BAD_ARG', 'jumpK must be 1-50');
    if (minJump != null && !(minJump >= 0 && minJump <= 255)) fail('E_BAD_ARG', 'minJump must be 0-255');
    if (win != null && !(Number.isInteger(win) && win >= 2 && win <= 100)) fail('E_BAD_ARG', 'window must be an integer 2-100');
    const p = P(), warnings = [];
    let ix = idx(sel);
    if (p.st.rawMode) { const n0 = ix.length; ix = ix.filter((k) => p.frames[k].kind !== 'gen'); if (ix.length < n0) warnings.push(`raw mode: skipped ${n0 - ix.length} generated frame(s)`); }
    if (ix.length < 2) fail('E_BAD_ARG', 'need at least 2 frames');
    const { W, H, full } = fit(edge), fr = ix.map((k) => p.frames[k]);
    const frames = fr.map((f, k) => { const a = p.assets[f.asset] || {}; return { index: ix[k], id: f.id, name: a.name || null, asset: f.asset, w: a.w, h: a.h, hash: a.hash }; });
    const raw = async (k) => { const cv = mk(W, H), x = cv.getContext('2d', { willReadFrequently: true }); x.drawImage(await c.ensureOrig(fr[k].asset), 0, 0, W, H); return x.getImageData(0, 0, W, H).data; };
    const t0 = performance.now();
    const r = await O.analyzeSequence({ frames, W, H, getRender: (k) => pxOf(fr[k], W, H), getRaw: raw,
      verifyIdentical: async (a, b) => O.diffPixels(await pxOf(fr[a], full.W, full.H), await pxOf(fr[b], full.W, full.H), full.W, full.H).identical,
      opts: { ...(jumpK != null && { jumpK }), ...(minJump != null && { minJump }), ...(win != null && { window: win }) } });
    const elapsed_ms = Math.round(performance.now() - t0);
    let dataUrl = null;
    const pick = r.issues.filter((x) => x.level === 'warn' && x.code !== 'DUPLICATE_ELSEWHERE').slice(0, maxHeat);
    if (heat && pick.length) {
      const pos = new Map(frames.map((f, k) => [f.index, k])), cw = fit(200), cache = new Map();
      const px = async (k) => { if (!cache.has(k)) cache.set(k, await pxOf(fr[k], cw.W, cw.H)); return cache.get(k); };
      const rows = [];
      for (const it of pick) {
        const k = pos.get(it.index), ks = [k - 1, k, k + 1].filter((q) => q >= 0 && q < frames.length), cells = [], heats = [];
        for (const [j, q] of ks.entries()) {
          cells.push({ px: await px(q), label: `#${frames[q].index} ${frames[q].name || ''}` });
          if (!j) heats.push(null); else { const d = O.diffPixels(await px(ks[j - 1]), await px(q), cw.W, cw.H); heats.push({ px: O.heatPixels(await px(ks[j - 1]), d.d, cw.W, cw.H), label: d.identical ? 'identical' : `diff ${d.mean_diff.toFixed(1)}  ${(d.changed_ratio * 100).toFixed(1)}%` }); }
        }
        rows.push({ title: `${it.code}  #${it.index}`, cells, heats });
      }
      dataUrl = O.issuesSheet(mk, { W: cw.W, H: cw.H, rows }).toDataURL('image/png');
    }
    if (r.truncated) warnings.push(`too many issues; listed ${r.issues.length} of ${r.total_issues}`);
    if (!r.score_stats.jump_detection) warnings.push(`too few frames for jump detection (need ${O.ANALYZE_DEF.minPairs + 1})`);
    const pairs = includePairs ? r.pairs.map((q) => ({ a: frames[q.a].index, b: frames[q.b].index, score: q.score, mean_diff: q.mean_diff, changed_ratio: q.changed_ratio, identical: q.identical })) : undefined;
    return ok({ frames_analyzed: frames.length, clean: r.clean, summary: r.summary, issues: r.issues, total_issues: r.total_issues, score_stats: r.score_stats, top_pairs: r.top_pairs, majority: r.majority, analyzed_at: r.analyzed_at, elapsed_ms, ...(pairs && { pairs }), observe_only: true, warnings, dataUrl });
  }
  function sceneRows() {
    const p = P(), pl = applyScenes(rawFrames(p.frames, p.st), p.frames, p.scenes), sc = buildSchedule(pl, p.st), pos = new Map(pl.map((f, i) => [f.id, sc.items[i]]));
    const span = (a, b) => { let t0 = null, t1 = 0; for (let i = a; i <= b; i++) { const it = pos.get(p.frames[i].id); if (!it) continue; if (t0 == null) t0 = it.start; t1 = it.start + it.dur; } return t0 == null ? { start_ms: null, dur_ms: 0 } : { start_ms: +t0.toFixed(3), dur_ms: +(t1 - t0).toFixed(3) }; };
    const ord = sceneRanges(p.frames, p.scenes), rows = [];
    if (p.frames.length && (!ord.length || ord[0].from > 0)) { const to = ord.length ? ord[0].from - 1 : p.frames.length - 1; rows.push({ index: null, id: null, name: null, from: 0, to, frames: to + 1, fps: null, bg: null, ...span(0, to) }); }
    ord.forEach((r, k) => rows.push({ index: k, id: r.scene.id, name: r.scene.name, from: r.from, to: r.to, frames: r.to - r.from + 1, fps: r.scene.fps, bg: r.scene.bg, note: r.scene.note || undefined, ...span(r.from, r.to) }));
    return rows;
  }
  const subAt = (v) => { const S = sortSubs(P().subs || []); const s = typeof v === 'number' ? S[v] : (P().subs || []).find((x) => x.id === v); if (!s) fail('E_NOT_FOUND', 'subtitle not found: ' + v); return s; };
  function subCheck(o) {
    if (!(Number.isFinite(+o.start_ms) && +o.start_ms >= 0) || !(Number.isFinite(+o.end_ms) && +o.end_ms > +o.start_ms)) fail('E_BAD_ARG', 'need start_ms >= 0 and end_ms > start_ms');
    if (o.pos != null && !SUB_POS.includes(o.pos)) fail('E_BAD_ARG', 'pos must be bottom|top|middle');
    for (const k of ['color', 'outline']) if (o[k] != null && o[k] !== '' && !/^#[0-9a-fA-F]{6}$/.test(o[k])) fail('E_BAD_ARG', k + " must be '#rrggbb'");
    if (o.text != null && String(o.text).length > 500) fail('E_BAD_ARG', 'text max 500 chars');
  }
  const scenePick = (v) => { const ord = sceneRanges(P().frames, P().scenes); const sc = typeof v === 'number' ? ord[v] && ord[v].scene : (P().scenes || []).find((x) => x.id === v || x.name === v); if (!sc) fail('E_NOT_FOUND', 'scene not found: ' + v); return sc; };
  const layerInfo = (l, i) => ({ index: i, id: l.id, name: l.name, source: l.source, frames: l.source === 'main' ? null : (l.frames || []).length, visible: l.visible !== false, opacity: l.opacity, blend: l.blend, below: !!l.below, tx: l.tx, ty: l.ty, sc: l.sc, rot: l.rot, loop: l.loop !== false, delay_ms: l.delay_ms || 0, start_ms: l.start_ms || 0 });
  const layerAt = (v) => { const L = P().layers || []; const k = typeof v === 'number' ? v : L.findIndex((l) => l.id === v || l.name === v); if (!(k >= 0 && k < L.length)) fail('E_NOT_FOUND', 'layer not found: ' + v); return k; };
  function layerPatch(o) {
    const q = {};
    for (const k of ['name', 'visible', 'opacity', 'blend', 'below', 'tx', 'ty', 'sc', 'rot', 'fit', 'loop', 'delay_ms', 'start_ms']) if (o[k] !== undefined) q[k] = o[k];
    if (q.blend != null && !BLENDS[q.blend]) fail('E_BAD_ARG', 'blend must be ' + Object.keys(BLENDS).join('|'));
    if (q.opacity != null && !(+q.opacity >= 0 && +q.opacity <= 1)) fail('E_BAD_ARG', 'opacity must be 0-1');
    if (q.sc != null && !(+q.sc > 0 && +q.sc <= 100)) fail('E_BAD_ARG', 'sc must be 0-100');
    if (q.fit != null && !['contain', 'cover', 'none'].includes(q.fit)) fail('E_BAD_ARG', 'fit must be contain|cover|none');
    for (const k of ['opacity', 'tx', 'ty', 'sc', 'rot', 'delay_ms', 'start_ms']) if (q[k] != null) { q[k] = +q[k]; if (!Number.isFinite(q[k])) fail('E_BAD_ARG', k + ' must be a number'); }
    for (const k of ['visible', 'below', 'loop']) if (q[k] != null) q[k] = !!q[k];
    if (q.name != null) q.name = String(q.name).slice(0, 60);
    return q;
  }
  const api = {
    version: 1,
    help: () => ok({ methods: Object.keys(api), doc: 'agent/AGENT_GUIDE.md (section: web API)' }),
    info: wrap(async () => ok()),
    listFrames: wrap(async (o) => ok({ frames: timeline(o) })),
    getTimeline: wrap(async (o) => { const p = P(); const tot = buildSchedule(applyScenes(rawFrames(p.frames, p.st), p.frames, p.scenes), p.st).total; return ok({ total_ms: +tot.toFixed(3), output_frames: Math.max(1, Math.round((tot * p.st.outFps) / 1000)), frames: timeline(o) }); }),
    // files：File／Blob 陣列（Blob 要有 name）；at：插入位置（預設最後）
    importFiles: wrap(async (files, { at } = {}) => {
      const before = new Set(P().frames.map((f) => f.id));
      const r = await c.runImport([...files].map((f) => (f instanceof File ? f : new File([f], f.name || 'image.png', { type: f.type })))); if (!r) fail('E_DECODE', 'no usable images');
      const added = P().frames.filter((f) => !before.has(f.id)).map((f) => f.id);
      if (at != null && added.length) store.commit((p) => { const s = new Set(added), mv = p.frames.filter((f) => s.has(f.id)); p.frames = p.frames.filter((f) => !s.has(f.id)); p.frames.splice(Math.max(0, Math.min(p.frames.length, at)), 0, ...mv); });
      return ok({ imported: added.length, ids: added, failed: r.bad });
    }),
    deleteFrames: wrap(async (sel) => { const s = new Set(idx(sel, false).map((i) => P().frames[i].id)); store.commit((p) => { p.frames = p.frames.filter((f) => !s.has(f.id)); }); return ok({ changed: [...s] }); }),
    moveFrame: wrap(async (sel, to) => { const i = idx(sel)[0]; let id; store.commit((p) => { const [f] = p.frames.splice(i, 1); id = f.id; p.frames.splice(Math.max(0, Math.min(p.frames.length, to)), 0, f); }); return ok({ changed: [id] }); }),
    duplicateFrame: wrap(async (sel, count = 1) => { const i = idx(sel)[0], ids = []; store.commit((p) => { const f = p.frames[i]; const cp = Array.from({ length: count }, () => { const g = { ...JSON.parse(JSON.stringify(f)), id: Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4), locked: false }; ids.push(g.id); return g; }); p.frames.splice(i + 1, 0, ...cp); }); return ok({ changed: ids }); }),
    reorder: wrap(async (order) => { const F = P().frames, by = new Map(F.map((f) => [f.id, f])); if (!Array.isArray(order) || order.length !== F.length || new Set(order).size !== F.length || order.some((id) => !by.has(id))) fail('E_BAD_ARG', 'order must list every frame id exactly once'); store.commit((p) => { p.frames = order.map((id) => by.get(id)); }); return ok(); }),
    sortByName: wrap(async (sel = {}) => { const ix = idx(sel), F = P().frames; const slots = ix.filter((i) => !F[i].locked), pk = slots.map((i) => F[i]).sort((a, b) => natural(P().assets[a.asset].name, P().assets[b.asset].name)); store.commit((p) => { slots.forEach((s, k) => { p.frames[s] = pk[k]; }); }); return ok(); }),
    setFps: wrap(async ({ fps, output_fps } = {}) => { for (const v of [fps, output_fps]) if (v != null && !(v > 0 && v <= 240)) fail('E_BAD_ARG', 'fps must be 0-240'); store.commit((p) => { if (fps != null) p.st.fps = +fps; if (output_fps != null) p.st.outFps = +output_fps; }); return ok(); }),
    setFrameDuration: wrap(async ({ ms, exposure, reset, ...sel } = {}) => { const ix = idx(sel, false); const v = reset ? null : exposure != null ? (exposure * 1000) / P().st.outFps : ms != null ? +ms : fail('E_BAD_ARG', 'need ms, exposure or reset'); store.commit((p) => { for (const i of ix) p.frames[i].ms = v; }); return ok({ changed: ix.map((i) => P().frames[i].id) }); }),
    setRawMode: wrap(async (on = true) => { store.commit((p) => { p.st.rawMode = !!on; }); return ok(); }),
    // 實際畫出一格：回傳 PNG 的 dataUrl（看得到圖的 Agent 可以直接看）
    renderFrame: wrap(async (sel, { maxEdge = 1024 } = {}) => {
      const i = idx(typeof sel === 'object' ? sel : { index: sel })[0], fr = P().frames[i], full = c.outSize(), k = Math.min(1, maxEdge / Math.max(full.W, full.H));
      const cv = await drawTo(fr, Math.max(2, Math.round(full.W * k)), Math.max(2, Math.round(full.H * k)));
      return ok({ index: i, id: fr.id, name: P().assets[fr.asset].name, width: cv.width, height: cv.height, dataUrl: cv.toDataURL('image/png') });
    }),
    // 洋蔥皮：sel＝{index}｜{id}｜數字；o＝{ before, after, opacity, falloff, mode, prevColor, nextColor, maxEdge, legend }
    onionSkin: wrap(onionSkin),
    // 並排比較：sel＝{a,b}（兩格）｜{from,to}｜{indices}｜{ids}；o＝{ mode:'side'|'diff', threshold, cell, maxEdge }
    compareFrames: wrap(compareFrames),
    // 差異分析：sel＝{from,to}｜{indices}｜{ids}（預設全部）；o＝{ edge, jumpK, minJump, window, heat, maxHeat, includePairs }
    analyze: wrap(analyze),
    // 輸出：fmt mp4｜webm｜gif｜png；回傳 blob＋manifest（每個輸出格對應哪一張圖，取樣點跟輸出一樣在格子中間）
    exportAnimation: wrap(async ({ fmt = 'mp4', fps, from, to, download = false, burnSubs = true } = {}) => {
      const p = P(), ix = idx({ from, to }), fr = ix.map((i) => p.frames[i]), base = c.outSize(), { W, H } = outputSize(p.st, fr[0] && p.assets[fr[0].asset], p.st.outRes || 'orig'), ofps = +(fps || p.st.outFps);
      let codec = null; if (fmt === 'mp4' || fmt === 'webm') { const pr = await probeFormats(W, H); codec = fmt === 'mp4' ? pr.mp4 : pr.webm; if (!codec) fail('E_UNSUPPORTED', `this browser cannot encode ${fmt}`); }
      const mainFr = applyScenes(rawFrames(p.frames, p.st), p.frames, p.scenes), nL = activeLayers(p.st, p.layers).length, exFr = applyScenes(rawFrames(fr, p.st), p.frames, p.scenes);
      const r = await c.withCache(4 + nL * 2, () => exportAnim({ fmt, W, H, fps: ofps, frames: exFr, st: p.st, loops: p.st.gifLoops, quality: p.st.quality, k: W / base.W, codec, ensure: async (f) => ({ src: await c.ensureOrig(f.asset), asset: p.assets[f.asset] }),
        subs: p.subs, burnSubs: burnSubs !== false,
        layers: p.layers, mainFrames: mainFr, t0: mainSampler(mainFr, p.st).start(exFr[0]), ensureAsset: async (id) => ({ src: await c.ensureOrig(id), asset: p.assets[id] }) }));
      const pl = expandPlay(exFr, p.st.playMode), sc = buildSchedule(pl, p.st), gf = fmt === 'gif' ? Math.min(ofps, 50) : ofps, N = Math.max(1, Math.round((sc.total * gf) / 1000));
      const at = (tm) => { let lo = 0, hi = sc.items.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (sc.items[m].start <= tm) lo = m; else hi = m - 1; } return lo; };
      const manifest = Array.from({ length: N }, (_, i) => { const f = pl[at(Math.min(((i + 0.5) * 1000) / gf, sc.total - 0.001))]; return { out: i, frame: f.id, name: p.assets[f.asset].name }; });
      if (download) WJ.download(r.blob, (p.name || 'motion') + '.' + r.ext, r.blob.type);
      return ok({ blob: r.blob, ext: r.ext, size: r.blob.size, width: W, height: H, fps: gf, output_frames: N, raw_mode: !!p.st.rawMode, interpolation: p.st.rawMode || !fr.some((f) => f.kind === 'gen' || (f.trans && f.trans.type !== 'cut')) ? 'none' : 'present', manifest });
    }),
    // 字幕（3c，跟 Agent 的 add_subtitle 那組同一份資料；時間是整段動畫的毫秒）
    listSubtitles: wrap(async () => ok({ subtitles: sortSubs(P().subs || []).map((s, i) => ({ index: i, ...s })) })),
    addSubtitle: wrap(async ({ start_ms, end_ms, dur_ms, text, ...o } = {}) => {
      if (!text || !String(text).trim()) fail('E_BAD_ARG', 'need text'); if (end_ms == null && dur_ms != null) end_ms = +start_ms + +dur_ms;
      subCheck({ start_ms, end_ms, ...o }); if ((P().subs || []).length >= SUB_MAX) fail('E_LIMIT', 'too many subtitles');
      const s = normSub({ ...SUB_DEF, ...o, id: uid(), start_ms, end_ms, text }); store.commit((p) => { p.subs ||= []; p.subs.push(s); }); return ok({ subtitle: s });
    }),
    setSubtitle: wrap(async (sub, o = {}) => { const s = subAt(sub), y = { ...s, ...o }; subCheck(y); store.commit(() => { Object.assign(s, normSub(y)); }); return ok({ subtitle: s }); }),
    removeSubtitle: wrap(async (sub) => { const s = subAt(sub); store.commit((p) => { p.subs = p.subs.filter((x) => x !== s); }); return ok({ removed: s.id }); }),
    // text＝SRT 或 WebVTT 的內容
    importSubtitles: wrap(async (text, { offsetMs = 0, replace = false } = {}) => { const { subs, skipped } = parseSubs(text); if (!subs.length) fail('E_DECODE', 'no subtitles found (SRT / WebVTT)'); store.commit((p) => { const add = subs.map((s) => normSub({ ...SUB_DEF, ...s, id: uid(), start_ms: s.start_ms + offsetMs, end_ms: s.end_ms + offsetMs })); p.subs = (replace ? add : [...(p.subs || []), ...add]).slice(0, SUB_MAX); }); return ok({ imported: subs.length, skipped }); }),
    exportSubtitles: wrap(async (fmt = 'srt') => { if (!['srt', 'vtt'].includes(fmt)) fail('E_BAD_ARG', 'fmt must be srt|vtt'); const s = P().subs || []; return ok({ text: fmt === 'srt' ? toSRT(s) : toVTT(s), count: s.length }); }),
    // 場景／分鏡（3b，跟 Agent 的 list_scenes／add_scene／set_scene／remove_scene／storyboard 同一份資料）：scene＝照時間軸順序的編號（0 起）、id 或名稱
    listScenes: wrap(async () => ok({ scenes: sceneRows(), broken: (P().scenes || []).filter((x) => !P().frames.some((f) => f.id === x.start)).map((x) => ({ id: x.id, name: x.name })) })),
    addScene: wrap(async ({ start, name, fps = null, bg = null, note = '' } = {}) => {
      if (start == null) fail('E_BAD_ARG', 'need start (frame index or id)'); if ((P().scenes || []).length >= SCENE_MAX) fail('E_LIMIT', 'too many scenes');
      if (!validFps(fps)) fail('E_BAD_ARG', 'fps must be 0.2-240 or null'); if (!validBg(bg)) fail('E_BAD_ARG', "bg must be '#rrggbb' or null");
      const f = P().frames[idx(typeof start === 'number' ? { index: start } : { id: start })[0]]; if ((P().scenes || []).some((x) => x.start === f.id)) fail('E_EXISTS', 'that frame already starts a scene');
      const sc = { id: uid(), name: String(name || 'scene ' + ((P().scenes || []).length + 1)).slice(0, 60), start: f.id, fps: fps == null ? null : +fps, bg: bg || null, note: String(note || '').slice(0, 500) };
      store.commit((p) => { p.scenes ||= []; p.scenes.push(sc); }); return ok({ scene: sceneRows().find((r) => r.id === sc.id) });
    }),
    setScene: wrap(async (scene, o = {}) => {
      const sc = scenePick(scene); if (o.fps !== undefined && !validFps(o.fps)) fail('E_BAD_ARG', 'fps must be 0.2-240 or null'); if (o.bg !== undefined && !validBg(o.bg)) fail('E_BAD_ARG', "bg must be '#rrggbb' or null");
      let st = null; if (o.start != null) { st = P().frames[idx(typeof o.start === 'number' ? { index: o.start } : { id: o.start })[0]].id; if (P().scenes.some((x) => x !== sc && x.start === st)) fail('E_EXISTS', 'that frame already starts a scene'); }
      store.commit(() => { if (o.name !== undefined) sc.name = String(o.name).slice(0, 60); if (o.fps !== undefined) sc.fps = o.fps == null ? null : +o.fps; if (o.bg !== undefined) sc.bg = o.bg || null; if (o.note !== undefined) sc.note = String(o.note || '').slice(0, 500); if (st) sc.start = st; });
      return ok({ scene: sceneRows().find((r) => r.id === sc.id) });
    }),
    removeScene: wrap(async (scene) => { const sc = scenePick(scene); store.commit((p) => { p.scenes = p.scenes.filter((x) => x !== sc); }); return ok({ removed: { id: sc.id, name: sc.name } }); }),
    // 分鏡總覽圖（dataUrl）：每個場景一列縮圖；o＝{ perScene（預設 8）, cell（縮圖寬，預設 160）}
    storyboard: wrap(async ({ perScene = 8, cell = 160 } = {}) => {
      const rows = sceneRows(); if (!rows.length) fail('E_BAD_ARG', 'no frames');
      const n = Math.max(2, Math.min(24, +perScene || 8)), full = c.outSize(), cw = Math.max(48, Math.min(480, +cell || 160)), ch = Math.max(2, Math.round((cw * full.H) / full.W)), out = [];
      for (const r of rows) { const cells = []; for (const i of pickCells(r.from, r.to, n)) { const fr = P().frames[i]; const cv = await drawTo(applyScenes([fr], P().frames, P().scenes)[0], cw, ch); cells.push({ px: cv.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, cw, ch).data, label: `#${i} ${(P().assets[fr.asset] || {}).name || ''}` }); }
        out.push({ title: r.index == null ? '(no scene)' : `${r.index + 1}. ${r.name}`, sub: `${r.frames} · ${((r.dur_ms || 0) / 1000).toFixed(2)}s${r.fps ? ' · ' + r.fps + ' fps' : ''}${r.bg ? ' · ' + r.bg : ''}`, color: r.index == null ? '#33343a' : '#3b3326', cells }); }
      const cv = storyboardSheet(mk, { W: cw, H: ch, rows: out, cols: n });
      return ok({ scenes: rows, width: cv.width, height: cv.height, observe_only: true, dataUrl: cv.toDataURL('image/png') });
    }),
    // 多圖層（3a，跟 Agent 的 add_layer／set_layer／list_layers／remove_layer 同一份資料）：layer＝編號（0 起）或 id
    listLayers: wrap(async () => ok({ layers: (P().layers || []).map(layerInfo), max: MAX_LAYERS, blends: Object.keys(BLENDS) })),
    // files：File／Blob 陣列＝這層自己的圖（照檔名排序）；不給 files 而 o.source:'main'＝殘影（引用主序列晚 delay_ms）
    addLayer: wrap(async (files, o = {}) => {
      if ((P().layers || []).length >= MAX_LAYERS) fail('E_LIMIT', `max ${MAX_LAYERS} layers`);
      const src = o.source || (files && files.length ? 'own' : 'main'); if (!['own', 'main'].includes(src)) fail('E_BAD_ARG', "source must be 'own' or 'main'");
      const patch = layerPatch(o);
      if (src === 'own') {
        if (!files || !files.length) fail('E_BAD_ARG', 'need files for an own layer');
        const n = (P().layers || []).length; const r = await c.runImport([...files].map((f) => (f instanceof File ? f : new File([f], f.name || 'image.png', { type: f.type }))), { layer: o.name || 'layer ' + (n + 1) }); if (!r || !r.ok.length) fail('E_DECODE', 'no usable images');
        store.commit((p) => { Object.assign(p.layers[p.layers.length - 1], patch); });
      } else store.commit((p) => { p.layers ||= []; p.layers.push({ ...LAYER_DEF, id: uid(), name: 'ghost ' + (p.layers.length + 1), source: 'main', ...patch }); });
      const L = P().layers; return ok({ layer: layerInfo(L[L.length - 1], L.length - 1) });
    }),
    setLayer: wrap(async (layer, o = {}) => { const k = layerAt(layer), patch = layerPatch(o); let to = k; store.commit((p) => { Object.assign(p.layers[k], patch); if (o.to != null) { to = Math.max(0, Math.min(p.layers.length - 1, +o.to)); const [l] = p.layers.splice(k, 1); p.layers.splice(to, 0, l); } }); return ok({ layer: layerInfo(P().layers[to], to) }); }),
    removeLayer: wrap(async (layer) => { const k = layerAt(layer); let gone; store.commit((p) => { [gone] = p.layers.splice(k, 1); }); return ok({ removed: { id: gone.id, name: gone.name } }); }),
    exportProject: wrap(async () => ok({ blob: (await zipProject(P(), (id) => store.blob(id, 'orig'), await fflate())).blob })),
    importProject: wrap(async (blob) => { const p = await importZip(blob); return p ? ok() : err('E_CANCELLED', 'not imported'); }),
    openFolderHandle: wrap(async (h) => ((await openFolder(h)) ? ok() : err('E_FOLDER', 'cannot open folder'))),   // 測試／自動化用（例如 OPFS 的 handle）
    saveToFolderHandle: wrap(async (h) => { await saveToFolder(h); return ok(); }),
    syncNow: wrap(async () => { if (!link) fail('E_NO_FOLDER', 'project is not linked to a folder'); const r = await diskRev(link.h); if (r > (P().rev || 0)) await pull(); else await push(); return ok(); }),
    check: wrap(async () => {
      const p = P(), issues = [], first = p.frames[0] && p.assets[p.frames[0].asset];
      for (const [i, f] of p.frames.entries()) { const a = p.assets[f.asset]; if (!a) { issues.push({ code: 'NO_ASSET', index: i }); continue; } if (!(await db.getBlob(`${p.id}/${a.id}/orig`))) issues.push({ code: 'MISSING_IMAGE', index: i, name: a.name }); if (first && (a.w !== first.w || a.h !== first.h)) issues.push({ code: 'SIZE_MISMATCH', index: i, name: a.name }); if (p.st.rawMode && f.kind === 'gen') issues.push({ code: 'GEN_IN_RAW', index: i }); }
      const healthy = !issues.some((x) => x.code === 'NO_ASSET' || x.code === 'MISSING_IMAGE');
      // 差異分析摘要（500 格以內、素材都在才跑；詳細用 analyze()）
      let analysis = null;
      if (healthy && p.frames.length >= 2 && p.frames.length <= 500) { const a = await api.analyze({}, { heat: false }); analysis = a.ok ? { clean: a.clean, summary: a.summary, total_issues: a.total_issues, top: a.issues.filter((x) => x.level === 'warn').slice(0, 20), elapsed_ms: a.elapsed_ms } : { error: a.error }; }
      return ok({ healthy, issues, analysis });
    }),
    undo: wrap(async () => { store.undo(); return ok(); }),
    redo: wrap(async () => { store.redo(); return ok(); }),
    save: wrap(async () => { await store.save(); if (link && link.ok) await push(); return ok(); }),
  };
  window.WJMotion = api;
  applyRaw();
  return api;
}
