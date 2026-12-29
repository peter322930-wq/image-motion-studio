// 圖片快取：只留最近用到的幾張解碼結果，舊的 close() 掉釋放記憶體（不把所有高解析幀同時放記憶體）。
//   預覽用預覽圖（長邊 1024）、輸出用原圖，各自一個快取。
export class SourceCache {
  constructor(max, load) { this.max = max; this.load = load; this.map = new Map(); this.pending = new Map(); this.onload = null; }
  get(id) {   // 同步：有就回傳，沒有就開始載、先回 null
    const b = this.map.get(id);
    if (b) { this.map.delete(id); this.map.set(id, b); return b; }
    this.ensure(id).then(() => this.onload && this.onload(id)).catch(() => {});
    return null;
  }
  ensure(id) {
    if (this.map.has(id)) return Promise.resolve(this.get(id));
    if (this.pending.has(id)) return this.pending.get(id);
    const p = (async () => {
      const bmp = await this.load(id);
      this.pending.delete(id);
      if (!bmp) return null;
      this.map.set(id, bmp);
      while (this.map.size > this.max) {
        const [k, v] = this.map.entries().next().value;
        this.map.delete(k); try { v.close && v.close(); } catch (e) {}
      }
      return bmp;
    })();
    p.catch(() => this.pending.delete(id));
    this.pending.set(id, p);
    return p;
  }
  drop(id) { const b = this.map.get(id); if (b) { try { b.close && b.close(); } catch (e) {} this.map.delete(id); } }
  clear() { for (const id of [...this.map.keys()]) this.drop(id); }
}
