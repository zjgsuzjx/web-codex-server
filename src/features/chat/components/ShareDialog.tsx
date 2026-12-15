import { useEffect, useState } from 'react';
import { Share2, Copy, Check, ExternalLink } from 'lucide-react';
import Modal from '../../../components/ui/Modal.tsx';
import { api } from '../../../lib/api.ts';
import type { ShareLink, ShareReview } from '../../../../shared/contracts/share.ts';
import { formatBytes } from '../../../../shared/resources/usage.ts';
import type { Thread } from '../../../../shared/contracts/domain.ts';

export default function ShareDialog({
  thread,
  turnId,
  onClose,
}: {
  thread: Thread;
  turnId?: string;
  onClose: () => void;
}) {
  const endpoint =
    '/threads/' +
    encodeURIComponent(thread.id) +
    '/share' +
    (turnId !== undefined ? '/answers/' + encodeURIComponent(turnId) : '');
  const [link, setLink] = useState<ShareLink | null>(),
    [review, setReview] = useState<ShareReview>(),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [copied, setCopied] = useState(false);
  const url = link ? location.origin + '/share/' + link.token : '';
  async function request(method: string) {
    setBusy(true);
    setError('');
    setCopied(false);
    try {
      const result = await api<ShareLink | ShareReview | null>(endpoint, {
        method,
        body: method === 'PUT' ? { review: review?.review } : undefined,
      });
      if (result && 'review' in result) {
        if (review) setError('文件清单已变化，请重新确认。');
        setReview(result);
        return;
      }
      setReview(undefined);
      setLink(result);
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
      title={turnId ? '分享回答' : '分享对话'}
      icon={Share2}
      onClose={onClose}
      dismissible={!busy || link === undefined}
    >
      <div className="share-controls">
        <strong>{thread.title}</strong>
        {turnId ? (
          <p>
            任何拿到链接的人都能查看这条回答及其文件。不会包含对话标题、提问、思考过程或其他轮次。请先检查回答中的敏感信息。
          </p>
        ) : (
          <p>
            任何拿到链接的人都能查看标题、提问、回复和已有的思考摘要与进度说明。请先检查文字中是否有敏感信息。
          </p>
        )}
        <p>访客可下载分享中的附件、图片和生成文件。后续消息和文件变动需手动更新才会公开。</p>
        {review && (
          <div className="share-review" role="status">
            <strong>确认公开以下文件（{review.files.length}）</strong>
            {review.files.map((file, index) => (
              <div key={index}>
                <span>{file.name}</span>
                <small>{formatBytes(file.size)}</small>
              </div>
            ))}
            {review.missing.length > 0 && (
              <p>以下文件不可用，将跳过：{review.missing.join('、')}</p>
            )}
          </div>
        )}
        {link && !review && (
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
          {review ? (
            <button
              className="secondary"
              disabled={busy}
              onClick={() => {
                setReview(undefined);
                setError('');
              }}
            >
              返回
            </button>
          ) : (
            link && (
              <button disabled={busy} onClick={() => request('DELETE')}>
                取消分享
              </button>
            )
          )}
          {link === undefined ? (
            <button className="secondary" disabled={busy} onClick={() => request('GET')}>
              {busy ? '正在读取…' : '重试'}
            </button>
          ) : (
            <button
              className={review ? 'primary' : link ? 'secondary' : 'primary full'}
              disabled={busy}
              onClick={() => request('PUT')}
            >
              {busy
                ? '处理中…'
                : review
                  ? link
                    ? '确认更新'
                    : '确认分享'
                  : link
                    ? '更新内容'
                    : '创建分享链接'}
            </button>
          )}
          {link && !review && (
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
