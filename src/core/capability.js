// CapabilityDetector：啟動時看這台裝置能做什麼，決定「輕量／標準／高效能」模式。
export async function detect() {
  const c = {
    webgpu: false, gpuName: '', wasm: typeof WebAssembly === 'object', webgl: false,
    webcodecs: typeof VideoEncoder !== 'undefined', offscreen: typeof OffscreenCanvas !== 'undefined',
    worker: typeof Worker !== 'undefined', idb: typeof indexedDB !== 'undefined',
    cores: navigator.hardwareConcurrency || 0, mem: navigator.deviceMemory || 0,
    mobile: /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && innerWidth < 900),
  };
  try { const g = document.createElement('canvas').getContext('webgl2') || document.createElement('canvas').getContext('webgl'); c.webgl = !!g; } catch (e) {}
  try {
    if (navigator.gpu) {
      const ad = await navigator.gpu.requestAdapter();
      if (ad) { c.webgpu = true; const i = ad.info || {}; c.gpuName = [i.vendor, i.architecture].filter(Boolean).join(' '); }
    }
  } catch (e) {}
  c.mode = c.webgpu ? 'high' : c.wasm && c.worker ? 'standard' : 'lite';
  return c;
}
