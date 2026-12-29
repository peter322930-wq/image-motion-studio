// AIInterpolationEngine（主執行緒這邊）：RIFE v4.9 ONNX（MIT）＋ onnxruntime-web 1.31.1（MIT），放在背景執行緒。
// 第一次用才下載：模型約 21.5 MB、執行引擎約 28.7 MB（之後瀏覽器快取）。圖片不會離開這台裝置。
import { register } from './interp.js';

const u = (p) => new URL(p, import.meta.url).href;
export const RIFE_FILES = {
  ortUrl: u('../../vendor/ort/ort.all.min.mjs?v=1'),
  mjsUrl: u('../../vendor/ort/ort-wasm-simd-threaded.jsep.mjs?v=1'),
  wasmUrl: u('../../vendor/ort/ort-wasm-simd-threaded.jsep.wasm?v=1'),
  modelUrl: u('../../vendor/rife/rife49.onnx?v=1'),
  ortMB: 28.2, modelMB: 21.5,
};
export const AI_MB = +(RIFE_FILES.ortMB + RIFE_FILES.modelMB).toFixed(1);

let worker = null, readyP = null, seq = 0, info = null, onDl = null;
const jobs = new Map();

function boot(prefer) {
  if (readyP) return readyP;
  worker = new Worker(u('./rife_worker.js?v=1'), { type: 'module' });
  readyP = new Promise((res, rej) => {
    worker.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'ready') { info = m; res(m); return; }
      if (m.type === 'dl' || (m.type === 'stage' && m.id == null)) { onDl && onDl(m); return; }
      const j = jobs.get(m.id);
      if (m.type === 'error' && !j) { const err = new Error(m.msg); reset(); rej(err); return; }
      if (j) j.on(m);
    };
    worker.onerror = (e) => { const err = new Error(e.message || 'worker error'); reset(); rej(err); for (const j of jobs.values()) j.fail(err); jobs.clear(); };
  });
  worker.postMessage({ type: 'init', ...RIFE_FILES, prefer });
  return readyP;
}
function reset() { try { worker && worker.terminate(); } catch (e) {} worker = null; readyP = null; info = null; }
const abortErr = () => Object.assign(new Error('cancelled'), { name: 'AbortError' });

export const rifeEngine = {
  id: 'ai', kind: 'ai', sizeMB: AI_MB,
  get loaded() { return !!info; },
  get backend() { return info ? info.backend : ''; },     // 'webgpu'｜'wasm'
  get gpuWhy() { return info ? info.gpuWhy : ''; },
  async available() { return typeof Worker !== 'undefined' && typeof WebAssembly !== 'undefined' ? { ok: true } : { ok: false, why: 'noworker' }; },
  // onProgress({type:'dl', what:'ort'|'model', got, total} | {type:'stage', stage:'compile'})；prefer 'wasm' 可以強制用 CPU（測試用）
  load(onProgress, prefer) { onDl = onProgress || null; return boot(prefer); },
  unload: reset,
  // a、b＝同尺寸 ImageData；times＝[0～1]；回傳 { frames, stats }（stats.motion＝位移佔長邊比例、stats.bad＝差異太大）
  generate(a, b, times, { signal, onProgress, opts } = {}) {
    if (signal && signal.aborted) return Promise.reject(abortErr());
    const W = a.width, H = a.height, out = [];
    const A = a.data.slice().buffer, B = b.data.slice().buffer;
    return boot().then(() => new Promise((res, rej) => {
      const id = ++seq;
      jobs.set(id, {
        fail: rej,
        on: (m) => {
          if (m.type === 'stats') onProgress && onProgress({ stage: 'stats', stats: m.stats });
          else if (m.type === 'frame') { out[m.n] = new ImageData(new Uint8ClampedArray(m.data), W, H); onProgress && onProgress({ stage: 'frame', n: m.n + 1, of: times.length }); }
          else if (m.type === 'done') { jobs.delete(id); res({ frames: out, stats: m.stats }); }
          else if (m.type === 'error') { jobs.delete(id); rej(new Error(m.msg)); }
        },
      });
      if (signal) signal.addEventListener('abort', () => { jobs.delete(id); reset(); rej(abortErr()); }, { once: true });   // 取消＝停掉背景執行緒（下次會重新載入，檔案已在快取）
      worker.postMessage({ type: 'interp', id, W, H, a: A, b: B, times, opts }, [A, B]);
    }));
  },
};
register(rifeEngine);
