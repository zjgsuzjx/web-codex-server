export type Shortcut = { name: string; text: string };
export type ShortcutDocument = { userId: string; items: Shortcut[]; version: number };

export const shortcutName = /^[\p{L}\p{N}_-]+$/u;

export function validateShortcuts(value: unknown): Shortcut[] {
  if (!Array.isArray(value)) throw new Error('指令列表无效');
  const names = new Set<string>();
  return value.map((item) => {
    if (
      typeof item?.name !== 'string' ||
      !shortcutName.test(item.name) ||
      typeof item.text !== 'string' ||
      !item.text.trim() ||
      names.has(item.name)
    )
      throw new Error('请检查指令名称是否有效、唯一，内容是否为空。');
    names.add(item.name);
    return { name: item.name, text: item.text };
  });
}
