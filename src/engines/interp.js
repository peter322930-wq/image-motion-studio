// 補幀引擎登記處（OpticalFlowEngine、AIInterpolationEngine 之後都接在這裡，介面一樣）。
//   engine = { id, name, kind:'flow'|'ai', available():Promise<{ok, why}>, sizeMB,
//              generate(imgA:ImageData, imgB:ImageData, times:number[0～1], { signal, onProgress }) → Promise<ImageData[]> }
// 產生的中間幀存成新素材（kind 'gen'），插在兩張原始幀中間；原始幀永遠不改，刪掉中間幀就回到原狀。
// 第一階段只有「基礎過渡」（timeline.js 的 trans），它不是補幀，所以不登記在這裡。
export const engines = new Map();
export function register(e) { engines.set(e.id, e); }
