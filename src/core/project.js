// ProjectManager：目前專案、撤銷／重做、自動儲存、素材圖片存取。
// 專案 JSON：{ id, name, v, created, updated, st:設定, frames:[幀], assets:{ id: 素材資訊 } }
// 素材的圖片本體不放 JSON，存在 IndexedDB 的 blobs（db.js）。
import { db } from './db.js';
import { uid } from './importer.js';

export const DEF = { fps: 12, w: 0, h: 0, fit: 'contain', bg: '#111216', transparent: false, playMode: 'loop', speed: 1, onion: false, onionA: 0.35, outRes: 'orig', outFps: 24, outFmt: 'mp4', quality: 0.7, gifLoops: 0, sortStart: '', sortEnd: '' };
export const newProject = (name) => ({ id: uid(), name, v: 1, created: Date.now(), updated: Date.now(), st: { ...DEF }, frames: [], assets: {}, layers: [], scenes: [], subs: [] });
export const newFrame = (asset) => ({ id: uid(), asset, kind: 'src', ms: null, tx: 0, ty: 0, sc: 1, rot: 0, locked: false, trans: { type: 'cut', ms: 0 } });

export class Store {
  constructor() { this.p = null; this.undoS = []; this.redoS = []; this.fn = new Set(); this.saveT = 0; this.mem = new Map(); this.saved = true; }
  on(f) { this.fn.add(f); }
  emit(what) { for (const f of this.fn) f(what); }
  snap() { return JSON.stringify({ frames: this.p.frames, st: this.p.st, assets: this.p.assets, name: this.p.name, layers: this.p.layers || [], scenes: this.p.scenes || [], subs: this.p.subs || [] }); }   // layers：多圖層（3a），撤銷／存檔要算進去
  // 所有會改專案的動作都走這裡（才能撤銷）
  commit(fn, what = 'change') {
    const before = this.snap();
    const r = fn(this.p);
    if (this.snap() === before) return r;
    this.undoS.push(before); if (this.undoS.length > 120) this.undoS.shift();
    this.redoS = [];
    this.touch(); this.emit(what);
    return r;
  }
  // 拖拉滑桿這類連續改動：開始時記一次 before，結束才進撤銷
  begin() { this._b = this.snap(); }
  live(fn) { fn(this.p); this.emit('live'); }
  end() { if (this._b && this._b !== this.snap()) { this.undoS.push(this._b); this.redoS = []; this.touch(); } this._b = null; this.emit('change'); }
  canUndo() { return this.undoS.length > 0; }
  canRedo() { return this.redoS.length > 0; }
  undo() { if (!this.undoS.length) return; this.redoS.push(this.snap()); this.load(this.undoS.pop()); }
  redo() { if (!this.redoS.length) return; this.undoS.push(this.snap()); this.load(this.redoS.pop()); }
  load(s) { Object.assign(this.p, JSON.parse(s)); this.touch(); this.emit('change'); }
  touch() { this.p.updated = Date.now(); this.saved = false; clearTimeout(this.saveT); this.saveT = setTimeout(() => this.save(), 500); this.emit('dirty'); }
  async save() {
    clearTimeout(this.saveT);
    if (!this.p) return;
    try { await db.putProject(JSON.parse(JSON.stringify(this.p))); this.saved = true; this.emit('saved'); }
    catch (e) { console.warn('[motion] 存檔失敗', e); this.emit('savefail'); }
  }
  async open(p) {
    if (this.p) await this.save();
    this.p = p; this.undoS = []; this.redoS = []; this.mem.clear();
    p.st = { ...DEF, ...p.st }; p.layers ||= []; p.scenes ||= []; p.subs ||= [];
    this.emit('open');
    this.gc();
  }
  async gc() {   // 刪掉已經沒有素材資訊的圖片（撤銷紀錄重新整理後就沒了，所以只在開專案時清）
    try {
      const pre = this.p.id + '/', ks = await db.keys(pre);
      for (const k of ks) { const a = k.slice(pre.length).split('/')[0]; if (!a.startsWith('__') && !this.p.assets[a]) await db.delKey(k); }   // __dir＝連結的資料夾，不是素材
    } catch (e) {}
  }
  key(id, kind) { return `${this.p.id}/${id}/${kind}`; }
  async putAsset({ meta, orig, thumb, prev }) {
    this.mem.set(this.key(meta.id, 'orig'), orig); this.mem.set(this.key(meta.id, 'thumb'), thumb); if (prev) this.mem.set(this.key(meta.id, 'prev'), prev);
    await db.putBlob(this.key(meta.id, 'orig'), orig);
    await db.putBlob(this.key(meta.id, 'thumb'), thumb);
    if (prev) await db.putBlob(this.key(meta.id, 'prev'), prev);
  }
  async blob(id, kind) {
    const k = this.key(id, kind);
    if (this.mem.has(k)) return this.mem.get(k);
    let b = await db.getBlob(k);
    if (!b && kind === 'prev') b = await this.blob(id, 'orig');   // 小圖沒有另外存預覽圖
    if (b && kind === 'thumb') this.mem.set(k, b);
    return b || null;
  }
}

// 原創範例序列：一隻小果凍跳過畫面（10 張，檔名故意打亂順序，用來試自然排序）
export async function demoFiles() {
  const W = 640, H = 400, N = 10, out = [];
  for (let i = 0; i < N; i++) {
    const c = document.createElement('canvas'); c.width = W; c.height = H;
    const x = c.getContext('2d');
    const g = x.createLinearGradient(0, 0, 0, H); g.addColorStop(0, '#2b3a67'); g.addColorStop(1, '#e9a26b');
    x.fillStyle = g; x.fillRect(0, 0, W, H);
    x.fillStyle = '#3d2c2e'; x.fillRect(0, H - 70, W, 70);
    for (let k = 0; k < 6; k++) { x.fillStyle = 'rgba(255,255,255,.5)'; x.fillRect(40 + k * 110, H - 52, 30, 6); }
    const p = i / (N - 1), cx = 110 + p * (W - 220), cy = H - 70 - 46 - Math.sin(p * Math.PI) * 170;
    const squash = i === 0 || i === N - 1 ? 1.25 : 1 - Math.sin(p * Math.PI) * 0.12;
    x.save(); x.translate(cx, cy + 46); x.scale(squash, 1 / squash); x.translate(0, -46);
    x.fillStyle = '#ffb347'; x.beginPath(); x.ellipse(0, 0, 46, 44, 0, 0, Math.PI * 2); x.fill();
    x.fillStyle = '#ffd59a'; x.beginPath(); x.ellipse(-14, -16, 14, 9, -0.5, 0, Math.PI * 2); x.fill();
    x.fillStyle = '#2a1a12'; x.beginPath(); x.arc(-13, 2, 6, 0, 7); x.arc(15, 2, 6, 0, 7); x.fill();
    x.restore();
    x.fillStyle = 'rgba(0,0,0,.25)'; x.beginPath(); x.ellipse(cx, H - 66, 40 * (1 - Math.sin(p * Math.PI) * 0.5), 7, 0, 0, 7); x.fill();
    const b = await new Promise((r) => c.toBlob(r, 'image/png'));
    out.push(new File([b], `jelly_${i + 1}.png`, { type: 'image/png', lastModified: Date.now() - (N - i) * 60000 }));
  }
  const order = [3, 9, 0, 6, 1, 8, 4, 2, 7, 5];   // 亂序匯入
  return order.map((k) => out[k]);
}
