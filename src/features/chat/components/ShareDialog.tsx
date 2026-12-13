import { useEffect, useState } from 'react';
import { Share2, Copy, Check, ExternalLink } from 'lucide-react';
import Modal from '../../../components/ui/Modal.tsx';
import { api } from '../../../lib/api.ts';
import type { ShareLink } from '../../../../shared/contracts/share.ts';
import type { Thread } from '../../../../shared/contracts/domain.ts';

export default function ShareDialog({ thread, onClose }: { thread: Thread; onClose: () => void }) {
  const endpoint = '/threads/' + encodeURIComponent(thread.id) + '/share';
  const [link, setLink] = useState<ShareLink | null>(),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [copied, setCopied] = useState(false);
  const url = link ? location.origin + '/share/' + link.token : '';
  async function request(method: string) {
    setBusy(true);
    setError('');
    setCopied(false);
    try {
      setLink(await api<ShareLink | null>(endpoint, { method }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    void request('GET');
  }, [endpoint]);
  return (
    <Modal
      title="分享对话"
      icon={Share2}
      onClose={onClose}
      dismissible={!busy || link === undefined}
    >
      <div className="share-controls">
        <strong>{thread.title}</strong>
        <p>
          任何拿到链接的人都能查看标题、提问、回复和已有的思考摘要与进度说明。请先检查文字中是否有敏感信息。
        </p>
        <p>不含附件、图片或工具日志。后续消息需手动更新才会公开。</p>
        {link && (
          <>
            <div className="share-url">
              <input
                aria-label="分享链接"
                readOnly
                value={url}
                onFocus={(e) => e.target.select()}
              />
              <a href={url} target="_blank" rel="noreferrer" aria-label="打开分享页">
                <ExternalLink size={17} />
              </a>
            </div>
            <small>上次分享于 {new Date(link.updated).toLocaleString('zh-CN')}</small>
          </>
        )}
        {error && <p role="alert">{error}</p>}
        <div className="share-actions">
          {link && (
            <button disabled={busy} onClick={() => request('DELETE')}>
              取消分享
            </button>
          )}
          {link === undefined ? (
            <button className="secondary" disabled={busy} onClick={() => request('GET')}>
              {busy ? '正在读取…' : '重试'}
            </button>
          ) : (
            <button
              className={link ? 'secondary' : 'primary full'}
              disabled={busy}
              onClick={() => request('PUT')}
            >
              {busy ? '处理中…' : link ? '更新内容' : '创建分享链接'}
            </button>
          )}
          {link && (
            <button
              className="primary"
              disabled={busy}
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(url);
                  setCopied(true);
                  setError('');
                } catch {
                  setError('无法自动复制，请选中上方链接手动复制。');
                }
              }}
            >
              {copied ? <Check size={15} /> : <Copy size={15} />}
              {copied ? '已复制' : '复制链接'}
            </button>
          )}
        </div>
      </div>
    </Modal>
  );
}
