// 姿勢排序：MediaPipe Pose Landmarker（@mediapipe/tasks-vision 1.5.0 Apache-2.0；pose_landmarker_lite 模型，
// Google 模型卡 BlazePose GHUM 3D 寫 Apache-2.0）。檔案自己架在 vendor/mediapipe/，第一次用才下載（約 19.6 MB），
// 全部在本機算。只適合「畫面裡一個人、全身大致看得到」；模型卡寫多人、頭看不到、離太遠都不在適用範圍。
const BASE = new URL('../../vendor/mediapipe/', import.meta.url).href;
export const POSE_MB = 19.6;
let lm = null, loadP = null, delegate = '';

export const poseLoaded = () => !!lm;
export const poseDelegate = () => delegate;
export function loadPose() {
  if (loadP) return loadP;
  loadP = (async () => {
    const { FilesetResolver, PoseLandmarker } = await import(BASE + 'vision_bundle.mjs?v=1');
    const fs = await FilesetResolver.forVisionTasks(BASE + 'wasm');
    const mk = (d) => PoseLandmarker.createFromOptions(fs, { baseOptions: { modelAssetPath: BASE + 'pose_landmarker_lite.task?v=1', delegate: d }, runningMode: 'IMAGE', numPoses: 1 });
    try { lm = await mk('GPU'); delegate = 'GPU'; } catch (e) { lm = await mk('CPU'); delegate = 'CPU'; }
    return lm;
  })().catch((e) => { loadP = null; throw e; });
  return loadP;
}

// 13 個關節：鼻子、雙肩、雙肘、雙腕、雙髖、雙膝、雙踝（MediaPipe 33 點的編號）
const J = [0, 11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28];
// 左右對調用（MediaPipe 偶爾會把左右認反；比較時兩種都算、取小的）
const SWAP = [0, 2, 1, 4, 3, 6, 5, 8, 7, 10, 9, 12, 11];

// img＝ImageBitmap／canvas；回傳 { p: Float32Array(26)（以髖部中心為原點、軀幹長為單位）, v: Float32Array(13) } 或 null
export function poseOf(img, w, h) {
  const r = lm.detect(img), L = r && r.landmarks && r.landmarks[0];
  if (!L) return null;
  const P = (i) => [L[i].x * w, L[i].y * h];
  const hc = [(P(23)[0] + P(24)[0]) / 2, (P(23)[1] + P(24)[1]) / 2], sc = [(P(11)[0] + P(12)[0]) / 2, (P(11)[1] + P(12)[1]) / 2];
  const torso = Math.hypot(sc[0] - hc[0], sc[1] - hc[1]);
  if (torso < 4) return null;
  const p = new Float32Array(26), v = new Float32Array(13);
  J.forEach((j, k) => {
    const q = P(j); p[k * 2] = (q[0] - hc[0]) / torso; p[k * 2 + 1] = (q[1] - hc[1]) / torso;
    v[k] = L[j].visibility == null ? 1 : Math.max(0, Math.min(1, L[j].visibility));
  });
  const vis = (v[1] + v[2] + v[7] + v[8]) / 4;   // 肩膀和髖部都要看得到，不然原點和尺度不可靠
  return vis < 0.3 ? null : { p, v };
}

function d1(a, b, swap) {
  let s = 0, ws = 0;
  for (let k = 0; k < 13; k++) {
    const kb = swap ? SWAP[k] : k, w = Math.min(a.v[k], b.v[kb]);
    if (w < 0.2) continue;
    const dx = a.p[k * 2] - b.p[kb * 2], dy = a.p[k * 2 + 1] - b.p[kb * 2 + 1];
    s += w * (dx * dx + dy * dy); ws += w;
  }
  return ws < 1.5 ? NaN : Math.sqrt(s / ws);
}
export const poseDist = (a, b) => { const x = d1(a, b, false), y = d1(a, b, true); return isNaN(x) ? y : isNaN(y) ? x : Math.min(x, y); };

// 姿勢距離矩陣＋相似度矩陣混合：兩張都有骨架用 0.75 姿勢＋0.25 畫面相似度，否則只用相似度（各自除中位數）
export function poseMatrix(poses, Dsim, n) {
  const Dp = new Float32Array(n * n).fill(NaN);
  const vp = [], vs = [];
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
    vs.push(Dsim[i * n + j]);
    if (poses[i] && poses[j]) { const d = poseDist(poses[i], poses[j]); Dp[i * n + j] = Dp[j * n + i] = d; if (!isNaN(d)) vp.push(d); }
  }
  const med = (v) => { v.sort((x, y) => x - y); return v.length ? v[v.length >> 1] || 1e-6 : 1; };
  const mp = med(vp), ms = med(vs), D = new Float32Array(n * n);
  for (let i = 0; i < n * n; i++) {
    const s = Dsim[i] / ms, p = Dp[i];
    D[i] = isNaN(p) ? s : 0.75 * (p / mp) + 0.25 * s;
  }
  return D;
}
