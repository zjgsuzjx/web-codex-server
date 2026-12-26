import { api } from './api.ts';
import {
  validateShortcuts,
  type Shortcut,
  type ShortcutDocument,
} from '../../shared/workspace/shortcuts.ts';

export function saveShortcuts(doc: ShortcutDocument, items: Shortcut[]) {
  return api('/shortcuts', { method: 'PUT', body: { ...doc, items } });
}

function mergeLocal(items: Shortcut[], local: Shortcut[]) {
  const merged = new Map(items.map(({ name, text }) => [name, text]));
  const reserved = new Set(local.map((item) => item.name));
  for (const item of local) {
    let name = item.name;
    let i = 2;
    while (merged.has(name) && merged.get(name) !== item.text) {
      do {
        name = item.name + '-' + i++;
      } while (reserved.has(name));
    }
    merged.set(name, item.text);
  }
  return Array.from(merged, ([name, text]) => ({ name, text }));
}

export async function loadShortcuts(userId: string) {
  const key = 'composer:shortcuts:' + userId;
  let raw;
  try {
    raw = localStorage.getItem(key);
  } catch {
    // Browser storage may be disabled.
  }
  let doc = await api('/shortcuts');
  if (doc.userId !== userId) throw new Error('登录账号已更改，请刷新页面。');
  if (raw) {
    try {
      const items = mergeLocal(doc.items, validateShortcuts(JSON.parse(raw)));
      if (items.length !== doc.items.length) doc = await saveShortcuts(doc, items);
      if (localStorage.getItem(key) === raw) localStorage.removeItem(key);
    } catch (error) {
      if (error instanceof Error && 'status' in error && error.status === 409) {
        doc = await api('/shortcuts');
        if (doc.userId !== userId) throw new Error('登录账号已更改，请刷新页面。');
        if (!localStorage.getItem(key)) return { doc, warning: '' };
      }
      return { doc, warning: '浏览器中的旧指令未能完成迁移，已保留本地数据。请重新打开重试。' };
    }
  }
  return { doc, warning: '' };
}
