import { ArrowLeft, Check, ChevronRight, Info, Plus, Terminal, Trash2, Undo2 } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import IconButton from '../../../components/ui/IconButton.tsx';
import Tooltip from '../../../components/ui/Tooltip.tsx';
import { loadShortcuts, saveShortcuts } from '../../../lib/shortcuts.ts';
import {
  shortcutName,
  type Shortcut,
  type ShortcutDocument,
} from '../../../../shared/workspace/shortcuts.ts';
export default function ShortcutSettings({ userId }: { userId: string }) {
  const [doc, setDoc] = useState<ShortcutDocument | null>(null);
  const items = doc?.items ?? [];
  const [saving, setSaving] = useState(false);
  const [attempt, retry] = useState(0);
  const [warning, setWarning] = useState('');
  const [editing, setEditing] = useState<number | null>(null);
  const [draft, setDraft] = useState<Shortcut>({ name: '', text: '' });
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [removed, setRemoved] = useState<Shortcut[] | null>(null);
  const add = useRef<HTMLButtonElement>(null);
  const id = useId();
  useEffect(() => {
    let cancelled = false;
    setError('');
    loadShortcuts(userId)
      .then(({ doc, warning }) => {
        if (cancelled) return;
        setDoc(doc);
        setWarning(warning);
      })
      .catch(() => {
        if (!cancelled) setError('快捷指令加载失败，请重试。');
      });
    return () => {
      cancelled = true;
    };
  }, [userId, attempt]);
  function open(index: number) {
    setEditing(index);
    setDraft(items[index] || { name: '', text: '' });
    setError('');
    setNotice('');
  }
  function close() {
    setEditing(null);
    setError('');
    requestAnimationFrame(() => add.current?.focus());
  }
  async function persist(next: Shortcut[], message: string) {
    if (!doc || saving) return false;
    setSaving(true);
    try {
      setDoc(await saveShortcuts(doc, next));
      setNotice(message);
      setError('');
      return true;
    } catch (e) {
      setError(e instanceof Error && 'status' in e ? e.message : '保存失败，请检查网络后重试。');
      return false;
    } finally {
      setSaving(false);
    }
  }
  async function save() {
    const item = { name: draft.name.trim().replace(/^\//, ''), text: draft.text.trim() };
    if (!shortcutName.test(item.name)) {
      setError('请输入指令名，只使用文字、数字、下划线或连字符。');
      return;
    }
    if (items.some((x, i) => i !== editing && x.name === item.name)) {
      setError('这个指令名已存在，请换一个名称。');
      return;
    }
    if (!item.text) {
      setError('请填写选择指令后要插入的内容。');
      return;
    }
    const next = [...items];
    next[editing!] = item;
    if (await persist(next, '指令已保存到当前账号')) {
      setRemoved(null);
      close();
    }
  }
  return (
    <section className="shortcut-settings">
      <div className="shortcut-heading">
        <div className="shortcut-title">
          <h4>快捷指令</h4>
          <IconButton
            title="快捷指令"
            description="输入 / 调用常用提示词。指令保存在当前账号，登录同一账号即可跨设备使用。"
          >
            <Info size={14} />
          </IconButton>
        </div>
        {doc && editing === null && (
          <button
            ref={add}
            type="button"
            className="secondary shortcut-add"
            onClick={() => open(items.length)}
          >
            <Plus size={14} />
            新建指令
          </button>
        )}
      </div>
      {warning && (
        <p role="alert" className="shortcut-error">
          {warning}
        </p>
      )}
      {!doc ? (
        error ? (
          <button type="button" className="secondary" onClick={() => retry(attempt + 1)}>
            重试
          </button>
        ) : (
          <p role="status">正在读取快捷指令…</p>
        )
      ) : editing === null ? (
        <>
          <div className="shortcut-list">
            {items.length ? (
              items.map((item, index) => (
                <Tooltip
                  key={item.name}
                  title={`/${item.name}`}
                  description={item.text.slice(0, 400)}
                >
                  <button
                    type="button"
                    disabled={saving}
                    className="shortcut-row"
                    onClick={() => open(index)}
                  >
                    <Terminal size={17} strokeWidth={1.65} />
                    <span>
                      <strong>
                        <span>/</span>
                        {item.name}
                      </strong>
                      <span className="shortcut-preview">{item.text}</span>
                    </span>
                    <ChevronRight size={15} />
                  </button>
                </Tooltip>
              ))
            ) : (
              <div className="shortcut-empty">
                <Terminal size={24} strokeWidth={1.5} />
                <strong>暂无快捷指令</strong>
              </div>
            )}
          </div>
          {(notice || removed) && (
            <div className="shortcut-status">
              <span role="status">
                {notice ? (
                  <>
                    <Check size={13} />
                    {notice}
                  </>
                ) : null}
              </span>
              {removed && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={async () => {
                    if (await persist(removed, '已恢复删除的指令')) setRemoved(null);
                  }}
                >
                  <Undo2 size={13} />
                  撤销删除
                </button>
              )}
            </div>
          )}
        </>
      ) : (
        <div
          className="shortcut-editor"
          onKeyDown={(e) => {
            if (saving || e.nativeEvent.isComposing) return;
            if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              close();
            }
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              save();
            }
          }}
        >
          <button type="button" disabled={saving} className="shortcut-back" onClick={close}>
            <ArrowLeft size={13} />
            {editing === items.length ? '新建指令' : '编辑指令'}
          </button>
          <label htmlFor={`${id}-name`}>指令名称</label>
          <div className="shortcut-name">
            <span aria-hidden="true">/</span>
            <input
              id={`${id}-name`}
              autoFocus
              disabled={saving}
              placeholder="例如 review"
              value={draft.name}
              aria-invalid={!!error}
              aria-describedby={error ? `${id}-error` : undefined}
              onChange={(e) => {
                setDraft({ ...draft, name: e.target.value });
                setError('');
              }}
            />
          </div>
          <label htmlFor={`${id}-text`}>填充内容</label>
          <textarea
            id={`${id}-text`}
            disabled={saving}
            placeholder="例如：审查当前改动，重点检查潜在错误、安全风险和缺失的测试。"
            value={draft.text}
            onChange={(e) => {
              setDraft({ ...draft, text: e.target.value });
              setError('');
            }}
          />
          <div className="shortcut-editor-actions">
            {editing < items.length && (
              <button
                type="button"
                className="shortcut-delete"
                disabled={saving}
                onClick={async () => {
                  if (
                    await persist(
                      items.filter((_, i) => i !== editing),
                      '指令已删除',
                    )
                  ) {
                    setRemoved(items);
                    close();
                  }
                }}
              >
                <Trash2 size={14} />
                删除
              </button>
            )}
            <span className="shortcut-action-spacer" />
            <button type="button" disabled={saving} className="secondary" onClick={close}>
              取消
            </button>
            <Tooltip title="保存指令" description="Ctrl / ⌘ + Enter">
              <button type="button" disabled={saving} className="primary" onClick={save}>
                {saving ? '保存中…' : '保存'}
              </button>
            </Tooltip>
          </div>
        </div>
      )}
      {error && (
        <p id={`${id}-error`} role="alert" className="shortcut-error">
          {error}
        </p>
      )}
    </section>
  );
}
