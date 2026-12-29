// VideoExporter：MP4／WebM（WebCodecs＋Mediabunny 封裝）、WebM 備案（MediaRecorder 即時錄製）、GIF（自己的編碼器）、PNG ZIP（fflate）。
// 輸入是「幀陣列＋設定」，跟圖片從哪來無關（之後影片拆幀模式也直接用這裡輸出）。
import { buildSchedule, sampleAt, sampleKey, expandPlay } from '../core/timeline.js';
import { renderSample } from '../core/render.js';
import { drawSubs, subKey } from '../core/subs.js';
import { activeLayers, renderComposite, layerAssetsAt, mainSampler, layerKey } from '../core/layers.js';
import { canvasBlob } from '../core/importer.js';

const LIB = new URL('../../lib/', import.meta.url).href;
let MB = null;
export async function mediabunny() { if (!MB) MB = await import(LIB + 'mediabunny.min.mjs?v=1'); return MB; }
function loadScript(src) { return new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = rej; document.head.appendChild(s); }); }
export async function fflate() { if (!window.fflate) await loadScript(LIB + 'fflate.js?v=1'); return window.fflate; }

// 這台裝置能輸出什麼：{ mp4:codec|null, webm:codec|null, webmRec:bool }
export async function probeFormats(W, H) {
  const r = { mp4: null, webm: null, webmRec: false };
  if (typeof VideoEncoder !== 'undefined') {
    try {
      const M = await mediabunny();
      const opt = { width: W, height: H };
      r.mp4 = await M.getFirstEncodableVideoCodec(['avc', 'hevc', 'av1'].filter((c) => new M.Mp4OutputFormat().getSupportedVideoCodecs().includes(c)), opt).catch(() => null);
      r.webm = await M.getFirstEncodableVideoCodec(['vp9', 'vp8', 'av1'], opt).catch(() => null);
    } catch (e) { console.warn('[motion] 探測編碼器失敗', e); }
  }
  try { r.webmRec = typeof MediaRecorder !== 'undefined' && ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].some((t) => MediaRecorder.isTypeSupported(t)); } catch (e) {}
  return r;
}

const cancelErr = () => Object.assign(new Error('cancelled'), { name: 'AbortError' });

// job：{ fmt:'mp4'|'webm'|'webmrec'|'gif'|'png', W, H, fps, frames, assets, st, loops, quality(0～1), signal, onProgress(0～1, 文字), ensure(frame)→Promise<{src,asset}>, layers?, mainFrames?, t0?, ensureAsset(id)→Promise<{src,asset}>（多圖層用） }
export async function exportAnim(job) {
  const { W, H, signal } = job;
  const frames = expandPlay(job.frames, job.st.playMode);
  const sched = buildSchedule(frames, job.st);
  const fps = job.fmt === 'gif' ? Math.min(job.fps, 50) : job.fps;   // GIF 最快 1/50 秒一格，再快瀏覽器會放慢
  const N = Math.max(1, Math.round((sched.total * fps) / 1000));
  const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
  const ctx = cv.getContext('2d', { alpha: true, willReadFrequently: job.fmt === 'gif' });
  ctx.imageSmoothingQuality = 'high';
  const act = activeLayers(job.st, job.layers), main = act.length ? mainSampler(job.mainFrames || frames, job.st) : null;
  async function draw(t) {   // job.ensure 背後是只留幾張的原圖快取（用完的會被釋放）
    // 取每個輸出格的「中間」時間點（12-29）：取開頭的話，12→24 這類剛好倍數的曝光會因為浮點誤差（長片累積）偶爾取到前一張；Agent 端也是取中間
    const s = sampleAt(sched, frames, Math.min(t + 500 / fps, sched.total - 0.001));
    const got = new Map();
    for (const k of [s.i, s.j]) if (k >= 0) got.set(frames[k], await job.ensure(frames[k]));
    // 字幕（3c）：時間跟多圖層一樣用整段動畫的毫秒；job.burnSubs:false 不燒
    const subs = job.burnSubs !== false && job.subs && job.subs.length ? job.subs : null, tS = (job.t0 || 0) + Math.min(t + 500 / fps, sched.total - 0.001);
    if (!act.length) { renderSample(ctx, W, H, s, frames, (f) => got.get(f), job.st, job.k || 1); if (!subs) return s; drawSubs(ctx, W, H, subs, tS); return { ...s, lk: 'S' + subKey(subs, tS) }; }
    // 多圖層（3a）：時間用整段動畫的毫秒（job.t0＝這次輸出的第一格在主序列裡的開始時間），跟 Agent 一樣
    const tg = (job.t0 || 0) + Math.min(t + 500 / fps, sched.total - 0.001), lg = new Map();
    for (const id of layerAssetsAt(job.st, job.layers, tg)) if (!lg.has(id)) lg.set(id, await job.ensureAsset(id));
    for (const l of act) if (l.source === 'main') { const ms = main.at(tg - (l.delay_ms || 0)); if (ms && !got.has(ms.frame)) got.set(ms.frame, await job.ensure(ms.frame)); }
    renderComposite(ctx, W, H, s, frames, (f) => got.get(f), job.st, job.k || 1, { layers: job.layers, t: tg, getL: (id) => lg.get(id), mainSample: main.at });
    if (subs) drawSubs(ctx, W, H, subs, tg);
    return { ...s, lk: (subs ? 'S' + subKey(subs, tg) + '|' : '') + layerKey(job.st, job.layers, tg, (tt) => { const m = main.at(tt); return m ? m.i : -1; }) };   // GIF 合併相同畫面時要連圖層一起比
  }
  const step = (i) => { if (signal && signal.aborted) throw cancelErr(); job.onProgress && job.onProgress(i / N); };

  if (job.fmt === 'mp4' || job.fmt === 'webm') {
    const M = await mediabunny();
    const mp4 = job.fmt === 'mp4';
    const output = new M.Output({ format: mp4 ? new M.Mp4OutputFormat({ fastStart: 'in-memory' }) : new M.WebMOutputFormat(), target: new M.BufferTarget() });
    const codec = job.codec;
    const q = job.quality >= 0.8 ? M.QUALITY_VERY_HIGH : job.quality >= 0.5 ? M.QUALITY_HIGH : M.QUALITY_MEDIUM;
    const src = new M.CanvasSource(cv, { codec, bitrate: q, keyFrameInterval: 2 });
    output.addVideoTrack(src, { frameRate: fps });
    await output.start();
    try {
      for (let i = 0; i < N; i++) { step(i); await draw((i * 1000) / fps); await src.add(i / fps, 1 / fps); }
      await output.finalize();
    } catch (e) { try { await output.cancel(); } catch (x) {} throw e; }
    return { blob: new Blob([output.target.buffer], { type: mp4 ? 'video/mp4' : 'video/webm' }), ext: mp4 ? 'mp4' : 'webm', frames: N };
  }

  if (job.fmt === 'webmrec') {   // 沒有 WebCodecs 的備案：即時錄製（花的時間＝影片長度）
    const type = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].find((t) => MediaRecorder.isTypeSupported(t));
    const stream = cv.captureStream(0), track = stream.getVideoTracks()[0];
    const rec = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: Math.round(W * H * fps * 0.15 * (0.5 + job.quality)) });
    const chunks = []; rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    const stopped = new Promise((r) => { rec.onstop = r; });
    rec.start(250);
    const t0 = performance.now();
    try {
      for (let i = 0; i < N; i++) {
        step(i); await draw((i * 1000) / fps); track.requestFrame && track.requestFrame();
        const wait = t0 + ((i + 1) * 1000) / fps - performance.now(); if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      }
    } finally { rec.stop(); }
    await stopped;
    if (signal && signal.aborted) throw cancelErr();
    return { blob: new Blob(chunks, { type: 'video/webm' }), ext: 'webm', frames: N };
  }

  if (job.fmt === 'gif') {
    const wk = new Worker(new URL('./gif_worker.js', import.meta.url));
    let ackWait = null, inflight = 0;
    const done = new Promise((res, rej) => {
      wk.onmessage = (e) => {
        const m = e.data;
        if (m.cmd === 'ack') { inflight--; if (ackWait) { const r = ackWait; ackWait = null; r(); } }
        else if (m.cmd === 'done') res(m.parts);
        else if (m.cmd === 'error') rej(new Error(m.msg));
      };
      wk.onerror = (e) => rej(new Error(e.message || 'worker'));
    });
    done.catch(() => {});
    wk.postMessage({ cmd: 'start', w: W, h: H, loops: job.loops || 0 });
    // 一樣的畫面（停留、沒過渡）合併成一格、拉長時間，檔案小很多；時間用累積四捨五入，總長度不會飄
    let pend = null, out = 0;
    const flush = async (endMs) => {
      if (!pend) return;
      const c0 = Math.round(pend.t / 10), c1 = Math.round(endMs / 10);
      while (inflight >= 2) await new Promise((r) => { ackWait = r; });
      inflight++; out++;
      wk.postMessage({ cmd: 'frame', rgba: pend.rgba, delay: Math.max(2, c1 - c0), transparent: !!job.st.transparent }, [pend.rgba]);
      pend = null;
    };
    try {
      for (let i = 0; i < N; i++) {
        step(i);
        const t = (i * 1000) / fps, s = await draw(t), key = sampleKey(s) + '|' + (s.lk || '');
        if (pend && pend.key === key) continue;
        await flush(t);
        pend = { key, t, rgba: ctx.getImageData(0, 0, W, H).data.buffer };
      }
      await flush(sched.total);
      wk.postMessage({ cmd: 'end' });
      const parts = await done;
      return { blob: new Blob(parts, { type: 'image/gif' }), ext: 'gif', frames: out };
    } finally { wk.terminate(); }
  }

  if (job.fmt === 'png') {
    const ff = await fflate();
    const chunks = []; let fail = null, end;
    const finished = new Promise((r) => { end = r; });
    const zip = new ff.Zip((err, chunk, final) => { if (err) fail = err; else chunks.push(chunk); if (err || final) end(); });
    const pad = String(N).length;
    for (let i = 0; i < N; i++) {
      step(i);
      await draw((i * 1000) / fps);
      const b = new Uint8Array(await (await canvasBlob(cv, 'image/png')).arrayBuffer());
      const f = new ff.ZipPassThrough(`frame_${String(i + 1).padStart(Math.max(4, pad), '0')}.png`);
      zip.add(f); f.push(b, true);
    }
    zip.end(); await finished;
    if (fail) throw fail;
    return { blob: new Blob(chunks, { type: 'application/zip' }), ext: 'zip', frames: N };
  }
  throw new Error('format');
}
