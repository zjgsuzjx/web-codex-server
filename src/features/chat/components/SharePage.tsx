import { useEffect, useState } from 'react';
import { ChevronRight, Orbit, BookOpen, Sparkles, ArrowUp } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { SharedChat, SharedMessage } from '../../../../shared/contracts/share.ts';
import '../../../styles/share.css';

function Prose({ text }: { text: string }) {
  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        skipHtml
        components={{
          img: () => null,
          input: () => null,
          a: ({ href, children }) =>
            href && /^https?:\/\//i.test(href) ? (
              <a href={href} target="_blank" rel="noreferrer">
                {children}
              </a>
            ) : (
              <span>{children}</span>
            ),
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}
function groupMessages(messages: SharedMessage[]) {
  const groups: SharedMessage[][] = [];
  for (const message of messages) {
    const last = groups.at(-1);
    if (message.role === 'process' && last?.[0]?.role === 'process') last.push(message);
    else groups.push([message]);
  }
  return groups;
}
export default function SharePage() {
  const [chat, setChat] = useState<SharedChat>(),
    [error, setError] = useState('');
  useEffect(() => {
    document.title = '分享对话 · Starvalley';
    const token = location.pathname.match(/^\/share\/([\w-]{32})\/?$/)?.[1];
    if (!token) {
      setError('分享链接无效');
      return;
    }
    fetch('/api/share/' + token, { credentials: 'omit' })
      .then(async (response) => {
        if (!response.ok) {
          setError(response.status === 404 ? '分享不存在或已取消' : '暂时无法读取对话，请刷新重试');
          return;
        }
        const data: SharedChat = await response.json();
        document.title = data.title + ' · Starvalley';
        setChat(data);
      })
      .catch(() => setError('暂时无法读取对话，请刷新重试'));
  }, []);
  return (
    <div className="share-page">
      <header>
        <span>
          <Orbit size={23} />
          Starvalley
        </span>
        <span>
          <BookOpen size={15} />
          只读分享
        </span>
      </header>
      <main>
        {!chat ? (
          <p role="status">{error || '正在读取对话…'}</p>
        ) : (
          <>
            <div className="share-intro">
              <div>
                CODEX <i /> 对话记录
              </div>
              <h1>{chat.title}</h1>
              <time>
                {new Date(chat.updated).toLocaleDateString('zh-CN', {
                  year: 'numeric',
                  month: 'long',
                  day: 'numeric',
                })}{' '}
                分享 · {chat.messages.filter((m) => m.role === 'user').length} 次提问
              </time>
            </div>
            {groupMessages(chat.messages).map((group, index) => {
              const message = group[0]!;
              if (message.role === 'user')
                return (
                  <section className="share-question" key={index}>
                    <b>提问者</b>
                    <p>{message.text}</p>
                  </section>
                );
              if (message.role === 'process')
                return (
                  <details key={index}>
                    <summary>
                      <ChevronRight size={16} />
                      思考与进展 · {group.length}
                    </summary>
                    {group.map((entry, i) => (
                      <Prose text={entry.text} key={i} />
                    ))}
                  </details>
                );
              return (
                <section className="share-answer" key={index}>
                  <b>
                    <Sparkles size={17} />
                    Codex
                  </b>
                  <Prose text={message.text} />
                </section>
              );
            })}
            <footer>
              对话结束
              <button onClick={(e) => e.currentTarget.closest('.share-page')?.scrollTo(0, 0)}>
                回到顶部 <ArrowUp size={14} />
              </button>
            </footer>
          </>
        )}
      </main>
    </div>
  );
}
