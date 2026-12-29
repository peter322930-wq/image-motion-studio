// 下載第三方大檔到 vendor/（AI 補幀模型、執行引擎、OpenCV、MediaPipe，共約 80MB）。
// Download third-party large files into vendor/ (RIFE model, onnxruntime-web, OpenCV.js, MediaPipe; ~80 MB).
// 用法 / usage:  node tools/fetch_vendor.mjs        （Node 18 以上 / Node 18+）
// 每個檔都會核對 SHA-256，跟作者測試用的版本完全一樣才會留下。
// Every file is checked against the SHA-256 of the exact version this project was tested with.
import { createHash } from 'node:crypto';
import { mkdir, writeFile, readFile, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', 'vendor');
const ORT = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/';
const MP = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.5.0/';
const FILES = [
  ['rife/rife49.onnx', 'https://huggingface.co/edgetools/rife/resolve/main/rife49.onnx', '76e4cef9ab42fa7dd4e8f6e4aba47462051e3faa969e4bca6479784fbab0ac6f'],
  ['ort/ort.all.min.mjs', ORT + 'ort.all.min.mjs', 'd95eb420c46e4e2b72a83aa906ff9a06baa9223a7809c8ce1c905b4c1ddedfa5'],
  ['ort/ort-wasm-simd-threaded.jsep.mjs', ORT + 'ort-wasm-simd-threaded.jsep.mjs', '7838b4b2e77d6f1a739cd0de800e7f18a089328b365e6af4d416a88a94fd7fd3'],
  ['ort/ort-wasm-simd-threaded.jsep.wasm', ORT + 'ort-wasm-simd-threaded.jsep.wasm', '5ab8361783822d02a57d1e97cf2514bceb451a628f2b29ae0d7b6e618201ff8f'],
  ['opencv/opencv-4.10.0.js', 'https://docs.opencv.org/4.10.0/opencv.js', 'e9aa95159522347410aba2321a72b19a71764de737b29030a341439ab60ea724'],
  ['mediapipe/vision_bundle.mjs', MP + 'vision_bundle.mjs', '841243fae6e875aabc14ee1578edb8ca3eb718aaa2914685dedb9ad198a5e43e'],
  ['mediapipe/wasm/vision_wasm_internal.js', MP + 'wasm/vision_wasm_internal.js', '67b4ad679449712b3711f2979a580f893980e05e6ccec74c89149094387ed8b4'],
  ['mediapipe/wasm/vision_wasm_internal.wasm', MP + 'wasm/vision_wasm_internal.wasm', '19a52123f13011bc106556d5c40f5deda922e01220ebb9acca9b2c7292bd0122'],
  ['mediapipe/pose_landmarker_lite.task', 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task', '59929e1d1ee95287735ddd833b19cf4ac46d29bc7afddbbf6753c459690d574a'],
];
const sha = (b) => createHash('sha256').update(b).digest('hex');

let bad = 0;
for (const [rel, url, want] of FILES) {
  const dst = join(ROOT, rel);
  try { if (sha(await readFile(dst)) === want) { console.log('ok (already)', rel); continue; } } catch {}
  process.stdout.write(`get ${rel} … `);
  const r = await fetch(url, { headers: { 'User-Agent': 'image-motion-studio-fetch' } });
  if (!r.ok) { console.log('HTTP', r.status); bad++; continue; }
  const b = Buffer.from(await r.arrayBuffer());
  if (sha(b) !== want) { console.log(`SHA-256 mismatch (${(b.length / 1048576).toFixed(1)} MB) — not saved`); bad++; continue; }
  await mkdir(dirname(dst), { recursive: true });
  await writeFile(dst + '.part', b); await rename(dst + '.part', dst);
  console.log(`${(b.length / 1048576).toFixed(1)} MB ok`);
}
if (bad) { console.error(`\n${bad} file(s) failed. 有 ${bad} 個檔沒下載成功（網址或版本變了），AI 補幀／光流／姿勢排序對應的功能會不能用。`); process.exit(1); }
console.log('\nAll done. 全部完成。');
