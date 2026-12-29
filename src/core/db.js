// ProjectManager 的儲存層：IndexedDB（wj_motion）。
//   projects：專案 JSON（順序、變換、速度、過渡、輸出設定、素材資訊）
//   blobs：圖片檔，key＝`<專案id>/<素材id>/<orig|thumb|prev>`（原圖、縮圖、預覽圖分開存，編輯時不用解碼原圖）
// 瀏覽器不給用 IndexedDB（例如某些無痕模式）時退回記憶體，介面會提示「重新整理會不見」。
const NAME = 'wj_motion', VER = 1;
let dbp = null, mem = null;

function open() {
  if (dbp) return dbp;
  dbp = new Promise((res, rej) => {
    let r;
    try { r = indexedDB.open(NAME, VER); } catch (e) { rej(e); return; }
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains('projects')) d.createObjectStore('projects', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('blobs')) d.createObjectStore('blobs');
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
    r.onblocked = () => rej(new Error('blocked'));
  }).catch((e) => { console.warn('[motion] IndexedDB 不能用，改存記憶體', e); mem = { projects: new Map(), blobs: new Map() }; return null; });
  return dbp;
}

function run(store, mode, fn) {
  return open().then((d) => {
    if (!d) return fn(null);
    return new Promise((res, rej) => {
      const tr = d.transaction(store, mode), s = tr.objectStore(store);
      let out; const r = fn(s);
      if (r && 'onsuccess' in r) r.onsuccess = () => { out = r.result; };
      tr.oncomplete = () => res(out);
      tr.onerror = () => rej(tr.error);
      tr.onabort = () => rej(tr.error || new Error('abort'));
    });
  });
}

export const db = {
  get persistent() { return !mem; },
  ready: () => open().then((d) => !!d),
  putProject: (p) => run('projects', 'readwrite', (s) => (s ? s.put(p) : void mem.projects.set(p.id, structuredClone(p)))),
  getProject: (id) => run('projects', 'readonly', (s) => (s ? s.get(id) : mem.projects.get(id))),
  listProjects: () => run('projects', 'readonly', (s) => (s ? s.getAll() : [...mem.projects.values()])),
  delProject: async (id) => {
    await run('projects', 'readwrite', (s) => (s ? s.delete(id) : void mem.projects.delete(id)));
    await db.delPrefix(id + '/');
  },
  putBlob: (k, v) => run('blobs', 'readwrite', (s) => (s ? s.put(v, k) : void mem.blobs.set(k, v))),
  getBlob: (k) => run('blobs', 'readonly', (s) => (s ? s.get(k) : mem.blobs.get(k))),
  keys: (pre) => run('blobs', 'readonly', (s) => (s ? s.getAllKeys(IDBKeyRange.bound(pre, pre + '￿')) : [...mem.blobs.keys()].filter((k) => k.startsWith(pre)))),
  delKey: (k) => run('blobs', 'readwrite', (s) => (s ? s.delete(k) : void mem.blobs.delete(k))),
  delPrefix: (pre) => run('blobs', 'readwrite', (s) => {
    if (s) return s.delete(IDBKeyRange.bound(pre, pre + '￿'));
    for (const k of [...mem.blobs.keys()]) if (k.startsWith(pre)) mem.blobs.delete(k);
  }),
  async usage() {
    try { const e = await navigator.storage.estimate(); return { used: e.usage || 0, quota: e.quota || 0 }; } catch (e) { return null; }
  },
  async persist() {
    try { return navigator.storage && navigator.storage.persist ? await navigator.storage.persist() : false; } catch (e) { return false; }
  },
};
