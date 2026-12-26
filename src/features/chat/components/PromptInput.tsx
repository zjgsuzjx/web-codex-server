import {
  BookOpen,
  CornerDownLeft,
  LoaderCircle,
  Search,
  SlidersHorizontal,
  Terminal,
  Wrench,
} from 'lucide-react';
import { useEffect, useId, useRef, useState, type TextareaHTMLAttributes } from 'react';
import type { LiveSocket } from '../../../lib/socket.ts';
import IconButton from '../../../components/ui/IconButton.tsx';
import Tooltip from '../../../components/ui/Tooltip.tsx';

import { loadShortcuts } from '../../../lib/shortcuts.ts';
interface Item {
  id: string;
  name: string;
  description: string;
  text: string;
  kind: string;
}
export default function PromptInput({
  socket,
  userId,
  value,
  onValue,
  onManage,
  ...props
}: Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'value' | 'onChange'> & {
  socket: LiveSocket;
  userId: string;
  value: string;
  onValue: (value: string) => void;
  onManage?: () => void;
}) {
  const input = useRef<HTMLTextAreaElement>(null);
  const id = useId();
  const [cursor, setCursor] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [active, setActive] = useState(0);
  const [items, setItems] = useState<Item[]>([]);
  const [loadError, setLoadError] = useState('');
  const [loading, setLoading] = useState(false);
  const token = /(?:^|\s)([/@])([^\s/@]*)$/.exec(value.slice(0, cursor));
  const mode = !dismissed && token ? token[1] : '';
  const query = token?.[2].toLocaleLowerCase() || '';
  useEffect(() => {
    setActive(0);
    if (!mode) return;
    let cancelled = false;
    setItems([]);
    setLoading(true);
    setLoadError('');
    if (mode === '/') {
      loadShortcuts(userId)
        .then(({ doc, warning }) => {
          if (cancelled) return;
          setLoading(false);
          setLoadError(warning);
          setItems(
            doc.items.map((x) => ({
              id: x.name,
              name: x.name,
              description: x.text,
              text: x.text,
              kind: '快捷指令',
            })),
          );
        })
        .catch(() => {
          if (cancelled) return;
          setLoading(false);
          setLoadError('关闭后重新输入 / 重试');
        });
      return () => {
        cancelled = true;
      };
    }
    Promise.allSettled([
      socket.call('skills/list', {}),
      socket.call('mcpServerStatus/list', { limit: 100 }),
    ]).then(([skills, mcp]) => {
      if (cancelled) return;
      setLoading(false);
      const result: Item[] = [];
      if (skills.status === 'fulfilled')
        for (const group of skills.value?.data || [])
          for (const skill of group.skills || []) {
            if (skill.enabled === false || !skill.name || !skill.path) continue;
            result.push({
              id: `skill:${skill.path}`,
              name: skill.name,
              description: skill.description || skill.shortDescription || '',
              text: `[$${skill.name}](${skill.path}) `,
              kind: 'Skill',
            });
          }
      if (mcp.status === 'fulfilled')
        for (const server of mcp.value?.data || []) {
          if (!server.name) continue;
          result.push({
            id: `mcp:${server.name}`,
            name: server.name,
            description: `${Object.keys(server.tools || {}).length} 个工具`,
            text: `@${server.name} `,
            kind: 'MCP',
          });
        }
      setItems([...new Map(result.map((x) => [x.id, x])).values()]);
      setLoadError(
        skills.status === 'rejected' || mcp.status === 'rejected'
          ? '部分列表加载失败，关闭后重新输入 @ 重试'
          : '',
      );
    });
    return () => {
      cancelled = true;
    };
  }, [mode, socket, userId]);
  const filtered = items.filter((x) =>
    `${x.name} ${x.description}`.toLocaleLowerCase().includes(query),
  );
  const selected = Math.min(active, Math.max(0, filtered.length - 1));
  function choose(item: Item) {
    const start = cursor - (token?.[2].length || 0) - 1;
    const next = value.slice(0, start) + item.text + value.slice(cursor);
    const caret = start + item.text.length;
    onValue(next);
    setDismissed(true);
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.setSelectionRange(caret, caret);
      setCursor(caret);
    });
  }
  useEffect(() => {
    const list = document.getElementById(id);
    const option = document.getElementById(`${id}-${selected}`);
    if (!mode || !list || !option) return;
    if (option.offsetTop < list.scrollTop) list.scrollTop = option.offsetTop;
    else if (option.offsetTop + option.offsetHeight > list.scrollTop + list.clientHeight)
      list.scrollTop = option.offsetTop + option.offsetHeight - list.clientHeight;
  }, [selected, mode, id]);
  return (
    <div
      className="prompt-input"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && e.target !== input.current) {
          e.preventDefault();
          e.stopPropagation();
          setDismissed(true);
          input.current?.focus();
        }
      }}
    >
      {mode && (
        <div className="prompt-menu">
          <header className="prompt-menu-heading">
            <span>{mode === '/' ? '快捷指令' : '工具与技能'}</span>
            {mode === '/' && onManage && (
              <IconButton
                title="管理快捷指令"
                description="输入 / 调用指令；↑ ↓ 选择，Enter 填入，Esc 关闭。"
                className="prompt-manage"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  setDismissed(true);
                  onManage();
                }}
              >
                <SlidersHorizontal size={15} />
              </IconButton>
            )}
          </header>
          <div
            className="prompt-options"
            role="listbox"
            id={id}
            aria-label={mode === '/' ? '快捷指令' : '工具与技能'}
            aria-busy={loading}
          >
            {filtered.map((item, index) => {
              const Icon = mode === '/' ? Terminal : item.kind === 'Skill' ? BookOpen : Wrench;
              return (
                <Tooltip
                  key={item.id}
                  title={mode === '/' ? `/${item.name}` : `${item.name} · ${item.kind}`}
                  description={
                    item.description.length > 320
                      ? `${item.description.slice(0, 320)}…`
                      : item.description || undefined
                  }
                >
                  <button
                    type="button"
                    tabIndex={-1}
                    role="option"
                    aria-selected={index === selected}
                    id={`${id}-${index}`}
                    aria-label={mode === '/' ? `/${item.name}` : `${item.name} · ${item.kind}`}
                    aria-description={item.description || undefined}
                    className={`prompt-option ${index === selected ? 'active' : ''}`}
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseMove={() => setActive(index)}
                    onClick={() => choose(item)}
                  >
                    <span className="prompt-option-icon">
                      <Icon size={17} strokeWidth={1.65} />
                    </span>
                    <span className="prompt-option-copy">
                      <span className="prompt-option-title">
                        <strong>
                          {mode === '/' && <span className="prompt-prefix">/</span>}
                          {item.name}
                        </strong>
                      </span>
                    </span>
                    <CornerDownLeft className="prompt-return" size={14} aria-hidden="true" />
                  </button>
                </Tooltip>
              );
            })}
            {mode === '/' && filtered.length > 0 && loadError && (
              <div className="prompt-empty" role="status">
                {loadError}
              </div>
            )}
            {!filtered.length && (
              <div className="prompt-empty" role="status">
                {loading ? <LoaderCircle size={19} className="spin" /> : <Search size={19} />}
                <strong>
                  {loading
                    ? mode === '/'
                      ? '正在读取快捷指令'
                      : '正在读取工具与技能'
                    : items.length
                      ? '没有找到匹配项'
                      : mode === '/'
                        ? loadError
                          ? '快捷指令加载异常'
                          : '暂无快捷指令'
                        : loadError
                          ? '工具与技能加载失败'
                          : '暂无可用工具与技能'}
                </strong>
                {!loading && loadError && <span>{loadError}</span>}
                {!loading && !loadError && !items.length && mode === '/' && onManage && (
                  <button
                    type="button"
                    className="secondary"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      setDismissed(true);
                      onManage();
                    }}
                  >
                    新建指令
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      )}
      <textarea
        {...props}
        ref={input}
        value={value}
        aria-autocomplete="list"
        aria-controls={mode ? id : undefined}
        aria-expanded={!!mode}
        aria-activedescendant={mode && filtered.length ? `${id}-${selected}` : undefined}
        onBlur={(e) => {
          if (!e.currentTarget.parentElement?.contains(e.relatedTarget as Node)) setDismissed(true);
          props.onBlur?.(e);
        }}
        onSelect={(e) => {
          if (e.currentTarget.selectionStart !== cursor) {
            setCursor(e.currentTarget.selectionStart);
            setDismissed(false);
            setActive(0);
          }
        }}
        onChange={(e) => {
          onValue(e.target.value);
          setCursor(e.target.selectionStart);
          setDismissed(false);
          setActive(0);
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (mode && e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            setDismissed(true);
            return;
          }
          if (mode && !filtered.length && e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            return;
          }
          if (
            mode &&
            filtered.length &&
            ['ArrowDown', 'ArrowUp', 'Enter', 'Tab'].includes(e.key) &&
            !e.shiftKey
          ) {
            e.preventDefault();
            if (e.key === 'Enter' || e.key === 'Tab') choose(filtered[selected]);
            else
              setActive(
                (selected + (e.key === 'ArrowDown' ? 1 : -1) + filtered.length) % filtered.length,
              );
            return;
          }
          props.onKeyDown?.(e);
        }}
      />
    </div>
  );
}
