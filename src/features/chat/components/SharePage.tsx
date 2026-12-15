import { useEffect, useState } from 'react';
import {
  ArrowUp,
  ChevronDown,
  Copy,
  Download,
  FileText,
  Image as ImageIcon,
  Paperclip,
  Sparkles,
  BookOpen,
} from 'lucide-react';
import { BrandMark } from '../../../components/brand/BrandMark.tsx';
import Modal from '../../../components/ui/Modal.tsx';
import chatgptLogo from '../../../assets/chatgpt-logo.svg';
import { formatBytes } from '../../../../shared/resources/usage.ts';
import type { SharedChat, SharedMessage, SharedFile } from '../../../../shared/contracts/share.ts';
import { Markdown } from './ChatOutput.tsx';
import ChatImage from './ChatImage.tsx';
import '../../../styles/share.css';

function normalized(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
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

  const [preview, setPreview] = useState<SharedFile>(),
    [showFiles, setShowFiles] = useState(false),
    [notice, setNotice] = useState('');
  const token = location.pathname.match(/^\/share\/([\w-]{32})\/?$/)?.[1];
  useEffect(() => {
    if (notice) {
      const timer = setTimeout(() => setNotice(''), 2200);
      return () => clearTimeout(timer);
    }
  }, [notice]);
  useEffect(() => {
    document.title = '分享对话 · Starvalley';
    if (!token) {
      setError('分享链接无效');
      return;
    }
    fetch('/api/share/' + token, { credentials: 'omit' })
      .then(async (response) => {
        if (!response.ok) {
          setError(
            response.status === 404 ? '分享不存在或已取消' : '暂时无法读取分享内容，请刷新重试',
          );
          return;
        }
        const data: SharedChat = await response.json();
        document.title = data.title + ' · Starvalley';
        setChat(data);
      })
      .catch(() => setError('暂时无法读取分享内容，请刷新重试'));
  }, [token]);
  const answer = chat?.scope === 'answer';
  const [scrolled, setScrolled] = useState(false);
  const files = [
    ...new Map(
      chat?.messages.flatMap((m) => m.files ?? []).map((file) => [file.id, file]),
    ).values(),
  ];
  const url = (file: SharedFile) => '/api/share/' + token + '/files/' + file.id;
  function download(file: SharedFile) {
    const Icon = file.image ? ImageIcon : FileText;
    return (
      <a
        key={file.id}
        className="shared-download"
        href={url(file) + '?download=1'}
        download={file.name}
        title={'下载 ' + file.name}
      >
        <Icon size={19} />
        <span>
          {file.name}
          <small>{formatBytes(file.size)}</small>
        </span>
        <Download size={16} />
      </a>
    );
  }
  function content(message: SharedMessage) {
    // Markdown downloads already have an inline link. Keep cards for uploads and image previews.
    const items = [...new Map(message.files?.map((file) => [file.id, file])).values()].filter(
      (file) => !file.href || file.image,
    );
    return (
      <>
        {message.text &&
          (message.role === 'user' ? (
            <div className="user-message-bubble">{message.text}</div>
          ) : (
            <div className="markdown">
              <Markdown
                text={message.text}
                threadId=""
                onFile={() => {}}
                notify={setNotice}
                sharedDownload={(href) => {
                  const file = message.files?.find(
                    (f) => f.href && normalized(f.href) === normalized(href),
                  );
                  return file ? url(file) + '?download=1' : undefined;
                }}
              />
            </div>
          ))}
        {!!items.length && (
          <div className="shared-assets">
            {items.map((file) => (
              <div key={file.id}>
                {file.image && (
                  <ChatImage src={url(file)} alt={file.name} onPreview={() => setPreview(file)} />
                )}
                {download(file)}
              </div>
            ))}
          </div>
        )}
      </>
    );
  }
  return (
    <div className="share-page" onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 64)}>
      <header>
        <div>
          <a href="/" className="share-brand">
            <BrandMark size={28} />
            Starvalley
          </a>
          <span>
            <BookOpen size={15} />
            只读分享
          </span>
          {!!files.length && (
            <button onClick={() => setShowFiles(true)}>
              <Paperclip size={15} />
              文件 · {files.length}
            </button>
          )}
        </div>
      </header>
      <main>
        {!chat ? (
          <p role="status">{error || '正在读取分享内容…'}</p>
        ) : (
          <>
            <div className="share-intro">
              <h1>{chat.title}</h1>
              <time>
                {new Date(chat.updated).toLocaleDateString('zh-CN', {
                  year: 'numeric',
                  month: 'long',
                  day: 'numeric',
                })}{' '}
                分享 ·{' '}
                {answer
                  ? '单条回答'
                  : chat.messages.filter((m) => m.role === 'user').length + ' 次提问'}
              </time>
            </div>
            {groupMessages(chat.messages).map((group, index) => {
              const message = group[0]!;
              if (message.role === 'user')
                return (
                  <section aria-label="提问者" className="user-message" key={index}>
                    <div className="user-message-content">{content(message)}</div>
                  </section>
                );
              if (message.role === 'process')
                return (
                  <details className="thought-group" key={index}>
                    <summary>
                      <Sparkles size={14} />
                      <span>思考与进展</span>
                      <small>{group.length} 项记录</small>
                      <ChevronDown size={14} />
                    </summary>
                    <div>
                      {group.map((entry, i) => (
                        <div key={i}>{content(entry)}</div>
                      ))}
                    </div>
                  </details>
                );
              return (
                <article className="agent-message" key={index}>
                  <div className="message-avatar">
                    <img src={chatgptLogo} alt="" width={24} height={24} />
                  </div>
                  <div className="message-body">
                    <div className="message-author">Codex</div>
                    {content(message)}
                    {message.text && (
                      <div className="message-actions">
                        <button
                          className="icon-button"
                          aria-label="复制消息"
                          title="复制消息"
                          onClick={async () => {
                            try {
                              await navigator.clipboard.writeText(message.text);
                              setNotice('已复制');
                            } catch {
                              setNotice('无法复制，请手动选择文字');
                            }
                          }}
                        >
                          <Copy size={14} />
                        </button>
                      </div>
                    )}
                  </div>
                </article>
              );
            })}
            <footer>{answer ? '回答结束' : '对话结束'}</footer>
          </>
        )}
      </main>
      {scrolled && (
        <button
          className="share-top"
          aria-label="回到开头"
          title="回到开头"
          onClick={(e) =>
            e.currentTarget
              .closest('.share-page')
              ?.scrollTo({
                top: 0,
                behavior: matchMedia('(prefers-reduced-motion: reduce)').matches
                  ? 'instant'
                  : 'smooth',
              })
          }
        >
          <ArrowUp size={18} />
        </button>
      )}
      {notice && (
        <div className="share-notice" role="status">
          {notice}
        </div>
      )}
      {showFiles && (
        <Modal title="分享文件" icon={Paperclip} onClose={() => setShowFiles(false)}>
          <div className="share-controls">{files.map(download)}</div>
        </Modal>
      )}
      {preview && (
        <Modal title="图片预览" wide icon={ImageIcon} onClose={() => setPreview(undefined)}>
          <div className="share-controls">
            <ChatImage src={url(preview)} alt={preview.name} preview />
            {download(preview)}
          </div>
        </Modal>
      )}
    </div>
  );
}
