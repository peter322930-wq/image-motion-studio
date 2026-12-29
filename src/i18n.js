// 工具內文多語：key＝繁中原文，{0}{1}＝參數。字典 lang/<語言>.js 由 Claude 自己翻（不給 DeepSeek）。
// 頁面外框（標題、說明、頁尾）走創意廣場的 i18n.js；工具本體放在 translate="no" 裡，由這裡負責。
export const LANG = (typeof window !== 'undefined' && window.WJ_LANG) || 'zh-Hant';
let D = {};

export async function loadLang() {
  if (LANG === 'zh-Hant') return;
  try { D = (await import(`./lang/${LANG}.js`)).default || {}; } catch (e) { console.warn('[motion] 沒有字典', LANG, e); }
}

export function t(k, ...a) {
  const s = D[k] !== undefined ? D[k] : k;
  return a.length ? s.replace(/\{(\d+)\}/g, (_, i) => (a[i] === undefined ? '' : String(a[i]))) : s;
}

// HTML 裡的固定文字：<b data-i>文字</b>、data-i-title="…"、data-i-ph="…"（placeholder）、data-i-aria="…"
export function applyDom(root) {
  root.querySelectorAll('[data-i]').forEach((el) => {
    if (!el.dataset.iKey) el.dataset.iKey = el.textContent.replace(/\s+/g, ' ').trim();
    el.textContent = t(el.dataset.iKey);
  });
  for (const [attr, name] of [['iTitle', 'title'], ['iPh', 'placeholder'], ['iAria', 'aria-label']]) {
    root.querySelectorAll(`[data-${attr.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase())}]`).forEach((el) => el.setAttribute(name, t(el.dataset[attr])));
  }
}
