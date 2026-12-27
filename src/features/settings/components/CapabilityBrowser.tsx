import { BookOpen, ChevronDown, LoaderCircle, Plug, Search, Wrench, Zap } from 'lucide-react';
import { useRef, useState } from 'react';
import type { LiveSocket } from '../../../lib/socket.ts';
import { capabilities, matchesCapability, type Capability } from './capabilities.ts';

const categories = [
  { method: 'skills/list', title: '技能', icon: BookOpen, hint: '查看技能与使用范围' },
  { method: 'mcpServerStatus/list', title: 'MCP 工具', icon: Wrench, hint: '浏览服务与工具清单' },
  { method: 'app/list', title: '连接器', icon: Plug, hint: '查看应用的可用状态' },
  { method: 'experimentalFeature/list', title: '功能开关', icon: Zap, hint: '了解功能与默认设置' },
] as const;
type Section = (typeof categories)[number];

export default function CapabilityBrowser({ socket }: { socket: LiveSocket }) {
  const [section, setSection] = useState<Section>();
  const [items, setItems] = useState<Capability[]>([]);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [cursor, setCursor] = useState('');
  const request = useRef(0);
  async function load(next: Section, after = '') {
    const id = ++request.current;
    if (!after) {
      if (next !== section) setQuery('');
      setItems([]);
      setCursor('');
      setSection(next);
    }
    setLoading(true);
    setError('');
    try {
      const page = await socket.call(
        next.method,
        next.method === 'skills/list' ? {} : { limit: 100, ...(after ? { cursor: after } : {}) },
      );
      if (request.current !== id) return;
      if (!Array.isArray(page.data)) throw new Error('无法识别返回的列表');
      const batch = capabilities(next.method, page.data);
      setItems((old) =>
        after ? [...new Map([...old, ...batch].map((item) => [item.id, item])).values()] : batch,
      );
      setCursor(page.nextCursor || '');
    } catch (e) {
      if (request.current === id) setError(e instanceof Error ? e.message : '加载失败');
    } finally {
      if (request.current === id) setLoading(false);
    }
  }
  const visible = items.filter((item) => matchesCapability(item, query));
  return (
    <section className="capabilities" aria-label="工作区能力">
      <div className={'cap-nav' + (section ? ' compact' : '')}>
        {categories.map((category) => (
          <button
            type="button"
            key={category.method}
            aria-pressed={section === category}
            onClick={() => load(category)}
          >
            <category.icon size={17} />
            <span>
              {category.title}
              {!section && <small>{category.hint}</small>}
            </span>
          </button>
        ))}
      </div>
      {section && (
        <>
          <div className="cap-search">
            <Search size={15} />
            <input
              type="search"
              aria-label={'搜索' + section.title}
              placeholder={'搜索' + section.title + '名称或说明'}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <span aria-live="polite">
              {visible.length} / {items.length}
            </span>
          </div>
          <div className="cap-grid">
            {visible.map((item) => (
              <details key={section.method + item.id}>
                <summary>
                  <span className="cap-title">
                    <span className="cap-avatar" aria-hidden="true">
                      {Array.from(item.title.trim())[0]}
                    </span>
                    <b title={item.title}>{item.title}</b>
                    <small className={item.active ? 'positive' : ''}>{item.status}</small>
                  </span>
                  <span className="cap-copy">{item.description}</span>
                  <span className="cap-more">
                    <span>{item.caption || '详情'}</span>
                    <ChevronDown size={14} />
                  </span>
                </summary>
                <div className="cap-info">
                  {item.warning && <strong>{item.warning}</strong>}
                  {[...new Set(item.details)]
                    .filter((line) => line !== item.title && line !== item.description)
                    .map((line) => (
                      <div key={line}>{line}</div>
                    ))}
                  {item.tools?.map((tool) => (
                    <div key={tool.name}>
                      <b>{tool.name}</b> {tool.description}
                    </div>
                  ))}
                </div>
              </details>
            ))}
          </div>
          <div className="cap-footer" role="status">
            {loading ? (
              <>
                <LoaderCircle className="spin" size={15} />
                正在加载{section.title}…
              </>
            ) : error ? (
              <>
                {error}
                <button type="button" onClick={() => load(section, cursor)}>
                  重试
                </button>
              </>
            ) : (
              <>
                {!visible.length && (query.trim() ? '未找到匹配项' : '暂无' + section.title)}
                {cursor && (
                  <button type="button" onClick={() => load(section, cursor)}>
                    加载更多{section.title}
                  </button>
                )}
              </>
            )}
          </div>
        </>
      )}
    </section>
  );
}
