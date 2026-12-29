// OpticalFlowEngine（主執行緒這邊）：管理背景執行緒、第一次用時下載 OpenCV.js（約 10 MB，之後瀏覽器快取）。
// 補幀和 ORB 對齊共用同一個背景執行緒。
import { register } from './interp.js';

export const CV_URL = new URL('../../vendor/opencv/opencv-4.10.0.js?v=1', import.meta.url).href;
export const CV_MB = 10.4;
let worker = null, readyP = null, seq = 0;
const jobs = new Map();
let loaded = false;

function boot() {
  if (readyP) return readyP;
  worker = new Worker(new URL('./flow_worker.js?v=1', import.meta.url));
  readyP = new Promise((res, rej) => {
    worker.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'ready') { loaded = true; res(m); return; }
      const j = jobs.get(m.id);
      if (m.type === 'error' && !j) { rej(new Error(m.msg)); return; }
      if (j) j.on(m);
    };
    worker.onerror = (e) => { const err = new Error(e.message || 'worker error'); rej(err); for (const j of jobs.values()) j.fail(err); jobs.clear(); reset(); };
  });
  worker.postMessage({ type: 'init', cvUrl: CV_URL });
  return readyP;
}
function reset() { try { worker && worker.terminate(); } catch (e) {} worker = null; readyP = null; loaded = false; }
const abortErr = () => Object.assign(new Error('cancelled'), { name: 'AbortError' });

function call(msg, transfer, signal, on) {
  return boot().then(() => new Promise((res, rej) => {
    const id = ++seq;
    const j = { on: (m) => on(m, res, rej, () => jobs.delete(id)), fail: rej };
    jobs.set(id, j);
    if (signal) signal.addEventListener('abort', () => { jobs.delete(id); reset(); rej(abortErr()); }, { once: true });   // 取消＝直接停掉背景執行緒
    worker.postMessage({ ...msg, id }, transfer);
  }));
}

export const flowEngine = {
  id: 'flow', kind: 'flow', sizeMB: CV_MB,
  get loaded() { return loaded; },
  async available() { return typeof Worker !== 'undefined' && typeof WebAssembly !== 'undefined' ? { ok: true } : { ok: false, why: 'noworker' }; },
  load: () => boot(),
  // a、b＝ImageData（同尺寸）；times＝[0～1]；回傳 { frames:ImageData[], stats }
  generate(a, b, times, { signal, onProgress, opts } = {}) {
    if (signal && signal.aborted) return Promise.reject(abortErr());
    const W = a.width, H = a.height, out = [];
    const A = a.data.slice().buffer, B = b.data.slice().buffer;
    return call({ type: 'interp', W, H, a: A, b: B, times, opts }, [A, B], signal, (m, res, rej, end) => {
      if (m.type === 'stats') onProgress && onProgress({ stage: 'stats', stats: m.stats });
      else if (m.type === 'stage') onProgress && onProgress({ stage: m.stage });
      else if (m.type === 'frame') { out[m.n] = new ImageData(new Uint8ClampedArray(m.data), W, H); onProgress && onProgress({ stage: 'frame', n: m.n + 1, of: times.length }); }
      else if (m.type === 'done') { end(); res({ frames: out, stats: m.stats }); }
      else if (m.type === 'error') { end(); rej(new Error(m.msg)); }
    });
  },
  // 灰階小圖 a（參考）、b（要對齊的）→ 把 b 對到 a 的相似變換
  align(a, b, w, h, signal) {
    const A = a.buffer.slice(0), B = b.buffer.slice(0);
    return call({ type: 'align', a: A, b: B, w, h }, [A, B], signal, (m, res, rej, end) => {
      if (m.type === 'aligned') { end(); res(m.r); }
      else if (m.type === 'error') { end(); rej(new Error(m.msg)); }
    });
  },
};
register(flowEngine);
