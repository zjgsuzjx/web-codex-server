import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Response } from 'express';
import { fromMarkdown } from 'mdast-util-from-markdown';
import type { RootContent, Root } from 'mdast';
import {
  contentImage,
  isProcessItem,
  textParts,
  toolContent,
} from '../../shared/chat/chat-content.ts';
import { downloadLinkInfo, fileLinkInfo } from '../../shared/chat/file-links.ts';
import { userMessageText } from '../../shared/chat/user-message.ts';
import type { StoredUser, Thread } from '../../shared/contracts/domain.ts';
import type { ChatItem, Turn } from '../../shared/contracts/protocol.ts';
import type { SharedFile, SharedMessage, ShareReview } from '../../shared/contracts/share.ts';
import { digest, type createStore } from '../db/store.ts';
import { attachmentHeader } from '../files/downloads.ts';
import { fail, openSafe, safeRemove } from '../files/files.ts';
import type { ServerConfig } from '../types.ts';
import { attachmentRel, attachmentRoot, imageMime } from './attachments.ts';
import { imageResult, mediaLocation } from './chat-media.ts';

type Store = ReturnType<typeof createStore>;
type Source = { root: string; rel: string } | { data: Buffer };
type Entry = { file: SharedFile; source: Source; stamp: string; mime: string; label: string };
const directory = (config: ServerConfig, username: string) =>
  path.join(config.dataDir, 'users', username, 'shares');
const maxBytes = 256 * 1024 * 1024;

// A database cascade revokes access immediately. Retry interrupted disk cleanup on startup.
export async function cleanShares(config: ServerConfig, store: Store, username?: string) {
  const rows = username
    ? store.all('SELECT * FROM share_cleanup WHERE username=?', username)
    : store.all('SELECT * FROM share_cleanup');
  for (const row of rows) {
    try {
      await safeRemove(directory(config, row.username), row.folder);
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== 'ENOENT' &&
        (error as { status?: number }).status !== 404
      )
        continue;
    }
    store.run('DELETE FROM share_cleanup WHERE folder=?', row.folder);
  }
}

export async function sendSharedFile(
  config: ServerConfig,
  store: Store,
  res: Response,
  token: string,
  id: string,
  download: boolean,
) {
  const row = store.get('SELECT * FROM share_bundles WHERE token=?', token);
  const file = row && JSON.parse(row.manifest).find((entry: SharedFile) => entry.id === id);
  if (!file) fail(404, '分享文件不存在或已取消');
  const { handle, stat } = await openSafe(
    directory(config, row.username),
    row.folder + '/' + file.id,
  );
  try {
    const inline = !download && file.mime.startsWith('image/');
    res.set({
      'Content-Disposition': inline ? 'inline' : attachmentHeader(file.name),
      'Content-Type': inline ? file.mime : 'application/octet-stream',
      'Content-Length': String(stat.size),
      'Content-Security-Policy': "default-src 'none'; sandbox",
    });
    await pipeline(handle.createReadStream({ autoClose: false }), res);
  } finally {
    await handle.close();
  }
}

// Parse real Markdown links only. Examples inside code fences never become downloads.
function references(text: string) {
  const tree = fromMarkdown(text);
  const definitions = new Map(
    tree.children.flatMap((n) => (n.type === 'definition' ? [[n.identifier, n.url] as const] : [])),
  );
  const refs: { url: string; image: boolean; label: string }[] = [];
  const plain = (n: RootContent): string =>
    'children' in n ? n.children.map(plain).join('') : 'value' in n ? n.value : '';
  function visit(n: Root | RootContent) {
    if (
      n.type === 'image' ||
      n.type === 'link' ||
      n.type === 'imageReference' ||
      n.type === 'linkReference'
    ) {
      const url = 'url' in n ? n.url : definitions.get(n.identifier);
      if (url) refs.push({ url, image: n.type.startsWith('image'), label: plain(n) });
    }
    if ('children' in n) n.children.forEach(visit);
  }
  visit(tree);
  return refs;
}

export async function prepareShare(
  config: ServerConfig,
  user: StoredUser,
  thread: Thread,
  turns: Turn[],
  decorate: (turn: Turn, item: ChatItem) => ChatItem,
  turnId = '',
) {
  const messages: SharedMessage[] = [],
    entries = new Map<string, Entry>(),
    missing = new Set<string>();
  let total = 0;
  async function add(
    message: SharedMessage,
    source: Source,
    name: string,
    label: string,
    href?: string,
    imageOnly = false,
  ) {
    const key =
      'data' in source
        ? createHash('sha256').update(source.data).digest('hex')
        : path.join(source.root, source.rel);
    let entry = entries.get(key);
    if (!entry) {
      let size: number, mime: string, stamp: string;
      if ('data' in source) {
        size = source.data.length;
        mime = imageMime(source.data);
        stamp = key;
      } else {
        try {
          const { handle, stat } = await openSafe(source.root, source.rel);
          try {
            size = stat.size;
            stamp = [stat.dev, stat.ino, stat.mtimeMs, stat.ctimeMs].join(':');
            const head = Buffer.alloc(12);
            await handle.read(head, 0, 12, 0);
            mime = imageMime(head);
          } finally {
            await handle.close();
          }
        } catch {
          missing.add(label);
          return;
        }
      }
      if (imageOnly && !mime.startsWith('image/')) {
        missing.add(label);
        return;
      }
      total += size;
      if (total > maxBytes || entries.size >= 500)
        fail(413, '每次分享最多包含 500 个文件，合计不超过 256 MB');
      const file = { id: randomUUID(), name, size, image: mime.startsWith('image/') };
      entry = { file, source, stamp, mime, label };
      entries.set(key, entry);
    }
    const files = (message.files ??= []);
    if (!files.some((f) => f.id === entry.file.id && f.href === href))
      files.push({ ...entry.file, href });
  }
  async function local(message: SharedMessage, value: string, href?: string, imageOnly = true) {
    if (/^data:image\//i.test(value)) {
      const image = imageResult(value);
      if (image) {
        const name = 'image-' + (entries.size + 1) + '.' + image.mime.split('/')[1];
        await add(message, { data: image.data }, name, name);
      }
      return;
    }
    if (!value || /^(?:https?:|\/\/|blob:)/i.test(value)) return;
    let location;
    try {
      location = mediaLocation(config, user, thread, value.replace(/^\.\//, ''));
    } catch {
      missing.add(path.posix.basename(value));
      return;
    }
    if (!location) return;
    const { rel, root } = location;
    if (
      rel.split('/').some((part) => part.startsWith('.')) ||
      (root.endsWith('generated_images') && !rel.startsWith(thread.id + '/'))
    ) {
      missing.add(path.posix.basename(rel));
      return;
    }
    await add(message, location, path.posix.basename(rel), rel, href, imageOnly);
  }
  if (turnId) {
    const answer = turns.find((turn) => turn.id === turnId);
    if (!answer) fail(404, '回答不存在');
    turns = [answer];
  }
  for (const turn of turns) {
    if (turn.status === 'inProgress') fail(409, '请等待当前回复完成后再分享');
    for (const item of turn.items ?? []) {
      if (turnId && (item.type === 'userMessage' || isProcessItem(item))) continue;
      if (item.type === 'userMessage') {
        const original = decorate(turn, item);
        const message: SharedMessage = { role: 'user', text: userMessageText(original) };
        for (const attachment of original.attachments ?? [])
          await add(
            message,
            { root: attachmentRoot(config, user), rel: attachmentRel(attachment) },
            attachment.name,
            attachment.name,
          );
        if (!original.attachments?.length)
          for (const block of original.content ?? []) {
            const value = block.type === 'localImage' ? block.path : contentImage(block);
            if (typeof value === 'string') await local(message, value);
          }
        if (!message.text && !message.files?.length) message.text = '（附件不可用）';
        messages.push(message);
      } else if (
        item.type === 'agentMessage' ||
        item.type === 'plan' ||
        item.type === 'reasoning'
      ) {
        const text = item.type === 'reasoning' ? textParts(item.summary) : item.text;
        if (typeof text !== 'string' || !text.trim()) continue;
        const message: SharedMessage = {
          role: item.type === 'agentMessage' && item.phase !== 'commentary' ? 'answer' : 'process',
          text,
        };
        if (item.type === 'agentMessage' && text.includes('[')) {
          for (const { url, image, label } of references(text)) {
            const link = image
              ? fileLinkInfo(url.replace(/^sandbox:/, ''))
              : downloadLinkInfo(url, label, thread.id);
            if (link) await local(message, link.path, url, image);
            else if (image && url.startsWith('data:image/')) await local(message, url);
          }
        }
        messages.push(message);
      } else {
        const message: SharedMessage = { role: 'answer', text: '' };
        if (item.type === 'imageGeneration') {
          const image = imageResult(item.result);
          if (image) {
            const name = 'generated-' + (entries.size + 1) + '.' + image.mime.split('/')[1];
            await add(message, { data: image.data }, name, name);
          } else if (item.savedPath) await local(message, item.savedPath);
        } else for (const block of toolContent(item)) await local(message, contentImage(block));
        if (message.files?.length) messages.push(message);
      }
    }
  }
  if (!messages.length) fail(409, '暂无可分享的内容');
  const list = [...entries.values()];
  const files = list.map((e) => ({ name: e.label, size: e.file.size }));
  const review: ShareReview = {
    files,
    missing: [...missing],
    review: digest(
      JSON.stringify([thread.id, turnId, files, [...missing], list.map((e) => e.stamp)]),
    ),
  };
  return { messages, list, total, review };
}

export async function saveBundle(
  config: ServerConfig,
  user: StoredUser,
  entries: Entry[],
  folder: string,
) {
  const root = directory(config, user.username);
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  await fs.mkdir(path.join(root, folder), { mode: 0o700 });
  for (const { source, file, stamp } of entries) {
    const dest = path.join(root, folder, file.id);
    if ('data' in source) {
      await fs.writeFile(dest, source.data, { flag: 'wx' });
      continue;
    }
    const { handle, stat } = await openSafe(source.root, source.rel);
    try {
      const matches = (s: typeof stat) =>
        s.size === file.size && [s.dev, s.ino, s.mtimeMs, s.ctimeMs].join(':') === stamp;
      if (!matches(stat)) fail(409, '文件已变化，请重新确认分享');
      const output = await fs.open(dest, 'wx');
      try {
        if (file.size)
          await pipeline(
            handle.createReadStream({ end: file.size - 1, autoClose: false }),
            output.createWriteStream(),
          );
        if (!matches(await handle.stat())) fail(409, '文件已变化，请重新确认分享');
      } finally {
        await output.close();
      }
    } finally {
      await handle.close();
    }
  }
}
