// 畫一個時間點的畫面（預覽和輸出共用）。
// 位置用「輸出畫面的比例」存（tx=0.1＝往右移 10% 寬），換輸出解析度不會跑掉；
// 縮放的基準用素材原圖尺寸算，所以拿預覽圖（較小）或原圖畫出來的位置一樣。
// k＝畫布相對輸出尺寸的倍率（預覽畫布比輸出小時，「原始大小」也要跟著縮）
export function fitScale(aw, ah, W, H, fit, k = 1) {
  if (fit === 'cover') return Math.max(W / aw, H / ah);
  if (fit === 'none') return k;
  return Math.min(W / aw, H / ah);   // contain
}

export function drawFrame(ctx, src, asset, f, W, H, fit, o = {}) {
  if (!src) return false;
  const base = fitScale(asset.w, asset.h, W, H, f.fit || fit, o.k) * (o.scale || 1);   // 補幀產生的幀固定「完整放進」
  const dw = asset.w * base * f.sc, dh = asset.h * base * f.sc;
  ctx.save();
  ctx.globalAlpha = o.alpha == null ? 1 : o.alpha;
  ctx.translate(W / 2 + f.tx * W + (o.dx || 0), H / 2 + f.ty * H + (o.dy || 0));
  if (f.rot) ctx.rotate((f.rot * Math.PI) / 180);
  ctx.drawImage(src, -dw / 2, -dh / 2, dw, dh);
  ctx.restore();
  return true;
}

export function clearBg(ctx, W, H, st) {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  if (st._keepBg) return;   // 多圖層：主序列畫在下層圖層上面，不能再清掉（layers.js）
  if (st.transparent) ctx.clearRect(0, 0, W, H);
  else { ctx.fillStyle = st.bg || '#000'; ctx.fillRect(0, 0, W, H); }
}

// s＝timeline.sampleAt 的結果；get(frame) 回傳 { src, asset }（src 沒載好回 null）
// 回傳 false＝有圖還沒載好（預覽會再畫一次）
export function renderSample(ctx, W, H, s, frames, get, st, k = 1) {
  { const f0 = s && frames[s.i]; if (f0 && f0._bg) st = { ...st, bg: f0._bg }; }   // 場景背景色（3b，core/scenes.js 烤進畫格副本）
  clearBg(ctx, W, H, st);
  if (!s) return true;
  const fa = frames[s.i], A = get(fa);
  if (s.j < 0 || s.mix <= 0) return drawFrame(ctx, A.src, A.asset, fa, W, H, st.fit, { k });
  const fb = frames[s.j], B = get(fb), m = s.mix;
  let ok = true;
  const d = (X, f, o) => { ok = drawFrame(ctx, X.src, X.asset, f, W, H, st.fit, { ...o, k }) && ok; };
  switch (s.type) {
    case 'fade': d(A, fa); d(B, fb, { alpha: m }); break;
    case 'dip':   // 先淡到背景色再淡入
      if (m < 0.5) d(A, fa, { alpha: 1 - m * 2 }); else d(B, fb, { alpha: m * 2 - 1 });
      break;
    case 'slide': d(A, fa); d(B, fb, { dx: (1 - m) * W }); break;
    case 'push': d(A, fa, { dx: -m * W }); d(B, fb, { dx: (1 - m) * W }); break;
    case 'zoom': d(A, fa, { scale: 1 + m * 0.25, alpha: 1 - m }); d(B, fb, { scale: 0.8 + 0.2 * m, alpha: m }); break;
    case 'wipe':
      d(A, fa);
      ctx.save(); ctx.beginPath(); ctx.rect(0, 0, W * m, H); ctx.clip(); clearBg(ctx, W, H, st); d(B, fb); ctx.restore();
      break;
    default: d(A, fa);
  }
  return ok;
}

// 輸出尺寸：設定 w/h＝0 時跟第一張圖一樣；preset 是短邊像素（480／720／1080…）
export function outputSize(st, firstAsset, preset) {
  let W = st.w, H = st.h;
  if (!W || !H) { W = firstAsset ? firstAsset.w : 1280; H = firstAsset ? firstAsset.h : 720; }
  if (preset && preset !== 'orig') {
    const k = (+preset) / Math.min(W, H);
    W = W * k; H = H * k;
  }
  return { W: Math.max(2, Math.round(W / 2) * 2), H: Math.max(2, Math.round(H / 2) * 2) };   // 影片編碼器要偶數
}
