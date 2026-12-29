// 專案資料夾／專案檔（ZIP）：跟 Agent 工具（agent\，CLI／MCP）同一份 project.json 格式，人和 Agent 可以輪流改同一個專案。
//   資料夾：Chrome／Edge 用 showDirectoryPicker（使用者自己選、自己按允許）；Firefox／Safari 用 ZIP 專案檔交換。
//   格式欄位見 agent\AGENT_GUIDE.md 第 6 節。網站內部仍然存在 IndexedDB（縮圖、預覽圖），資料夾只放 project.json＋原圖。
export const FORMAT = 'wujie-motion-project', FORMAT_VERSION = 1;
const EXT = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif', 'image/bmp': '.bmp', 'image/avif': '.avif' };
export const extOf = (a) => { const m = /\.[a-z0-9]{2,5}$/i.exec(a.name || ''); return (m ? m[0].toLowerCase() : EXT[a.type] || '.png').replace('.jpeg', '.jpg'); };
export const assetPath = (a) => a.file || `assets/${String(a.hash || a.id).replace(/[^a-z0-9_-]/gi, '').slice(0, 20) || a.id}${extOf(a)}`;
const num = (v) => (typeof v === 'number' ? v : Date.parse(v) || Date.now());

export class Conflict extends Error { constructor(disk) { super('conflict'); this.name = 'Conflict'; this.disk = disk; } }

// 磁碟上的 project.json → 網站專案（時間改成數字、補欄位）；未來版本照樣讀
const safeRel = (r) => typeof r === 'string' && /^[\w.-]+(\/[\w.-]+)*$/.test(r) && !r.split('/').some((s) => s === '..' || s === '.');
export function fromDisk(d) {
  if (d.format && d.format !== FORMAT) throw Object.assign(new Error('E_FORMAT'), { code: 'E_FORMAT' });
  for (const a of Object.values(d.assets || {})) if (a.file != null && !safeRel(a.file)) delete a.file;   // 路徑有 .. 或怪字元的不認（之後會照雜湊重新命名）
  return { ...d, v: 1, format: FORMAT, formatVersion: d.formatVersion || 1, created: num(d.created), updated: num(d.updated), frames: d.frames || [], assets: d.assets || {}, scenes: d.scenes || [], layers: d.layers || [], tasks: d.tasks || {}, rev: d.rev || 0 };
}
// 網站專案 → 要寫到磁碟的 project.json（素材補上 file 路徑；網站內部用的欄位拿掉）
export function toDisk(p, rev) {
  const assets = {};
  for (const [k, a] of Object.entries(p.assets)) assets[k] = { ...a, file: assetPath(a) };
  const { v, link, linkName, synced, ...rest } = p;
  const t = new Date().toISOString();
  // rawMode 一定寫明（Agent 讀到沒寫的會當成開著）
  return { ...rest, format: FORMAT, formatVersion: p.formatVersion || FORMAT_VERSION, app: 'wujie-motion web', created: new Date(num(p.created)).toISOString(), updated: t, savedAt: t, rev, st: { ...p.st, rawMode: !!p.st.rawMode }, assets, scenes: p.scenes || [], layers: p.layers || [], tasks: p.tasks || {} };
}

// ---------- 資料夾（FileSystemDirectoryHandle；OPFS 的 handle 也能用，測試靠這個）----------
async function sub(dir, rel, create) {
  const parts = rel.split(/[\\/]/).filter(Boolean), name = parts.pop();
  let d = dir; for (const s of parts) d = await d.getDirectoryHandle(s, { create });
  return { d, name };
}
export async function readText(dir, rel) { const { d, name } = await sub(dir, rel, false); return (await (await d.getFileHandle(name)).getFile()).text(); }
export async function readFile(dir, rel) { const { d, name } = await sub(dir, rel, false); return (await d.getFileHandle(name)).getFile(); }
async function exists(dir, rel) { try { const { d, name } = await sub(dir, rel, false); await d.getFileHandle(name); return true; } catch (e) { return false; } }
async function write(dir, rel, data, append) {
  const { d, name } = await sub(dir, rel, true);
  const fh = await d.getFileHandle(name, { create: true });
  const w = await fh.createWritable({ keepExistingData: !!append });   // 寫到暫存、close 才換上去（中途失敗不會寫壞原檔）
  if (append) await w.seek((await fh.getFile()).size);
  await w.write(data); await w.close();
}
export async function permission(dir, ask) {
  if (!dir.queryPermission) return true;   // OPFS 沒有權限這回事
  const o = { mode: 'readwrite' };
  if ((await dir.queryPermission(o)) === 'granted') return true;
  return ask ? (await dir.requestPermission(o)) === 'granted' : false;
}
export async function readFolder(dir) { return fromDisk(JSON.parse(await readText(dir, 'project.json'))); }
export async function diskRev(dir) { try { return JSON.parse(await readText(dir, 'project.json')).rev || 0; } catch (e) { return -1; } }

// 存回資料夾：磁碟上的版本比 baseRev 新（Agent 或別的程式改過）就丟 Conflict，不覆蓋；force＝使用者確認要覆蓋
export async function writeFolder(dir, p, getBlob, { baseRev, force, onProgress } = {}) {
  let old = null;
  try { old = await readText(dir, 'project.json'); } catch (e) {}
  const oldRev = old ? JSON.parse(old).rev || 0 : 0;
  if (old && !force && baseRev != null && oldRev > baseRev) throw new Conflict(JSON.parse(old));
  const out = toDisk(p, Math.max(oldRev, p.rev || 0) + 1);
  const list = Object.values(out.assets);
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (!(await exists(dir, a.file))) { const b = await getBlob(a.id); if (b) await write(dir, a.file, b); }   // 原圖只寫一次（檔名＝內容雜湊）
    onProgress && onProgress((i + 1) / list.length);
  }
  if (old) await write(dir, 'project.json.bak', old);
  await write(dir, 'project.json', JSON.stringify(out, null, 1));
  await write(dir, 'journal.jsonl', JSON.stringify({ t: out.savedAt, op: 'web_save', args: { frames: out.frames.length }, ok: true, rev: out.rev }) + '\n', true);
  return out;
}

// ---------- ZIP 專案檔 ----------
export async function zipProject(p, getBlob, fflate) {
  const out = toDisk(p, (p.rev || 0) + 1);
  for (const a of Object.values(out.assets)) delete a.src;   // 原始檔在這台電腦的完整路徑不帶出去
  const files = { 'project.json': [new TextEncoder().encode(JSON.stringify(out, null, 1)), { level: 6 }] };
  for (const a of Object.values(out.assets)) { if (files[a.file]) continue; const b = await getBlob(a.id); if (b) files[a.file] = [new Uint8Array(await b.arrayBuffer()), { level: 0 }]; }   // 圖片已經壓縮過，不再壓
  return { blob: new Blob([fflate.zipSync(files)], { type: 'application/zip' }), rev: out.rev };
}
export async function unzipProject(blob, fflate) {
  const z = fflate.unzipSync(new Uint8Array(await blob.arrayBuffer()));
  const key = Object.keys(z).find((k) => k === 'project.json' || k.endsWith('/project.json'));
  if (!key) throw Object.assign(new Error('E_NO_PROJECT_JSON'), { code: 'E_NO_PROJECT_JSON' });
  const pre = key.slice(0, -'project.json'.length);
  const p = fromDisk(JSON.parse(new TextDecoder().decode(z[key])));
  const file = (rel) => { const u = z[pre + rel]; if (!u) return null; const ext = (/\.([a-z0-9]+)$/i.exec(rel) || [])[1] || 'png'; return new File([u], rel.split('/').pop(), { type: 'image/' + ext.toLowerCase().replace('jpg', 'jpeg') }); };
  return { p, file };
}
