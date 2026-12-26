import type { FileEntry } from '../../shared/contracts/domain.ts';
interface WalkOptions {
  shallow?: boolean;
  inspectDirectory?: (path: string, dir: string) => void;
  enterDirectory?: (path: string, items: import('node:fs').Dirent[]) => Promise<void>;
  inspectFile?: (path: string, stat: import('node:fs').Stats) => void;
  skipNames?: Set<string>;
  pruneNames?: Set<string>;
  filter?: (path: string, directory: boolean) => boolean | Promise<boolean>;
}
import type { PathLike } from 'fs';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { SQLOutputValue } from 'node:sqlite';
import type { AppError } from '../../shared/contracts/errors.ts';
import { USER_FILE_ENTRY_LIMIT, fileEntryLimitMessage } from '../../shared/files/file-limits.ts';

export class HttpError extends Error {
  declare status: number;
  constructor(status: number, message: string | undefined) {
    super(message);
    this.status = status;
  }
}
export function fail(status: number, message: string): never {
  throw new HttpError(status, message);
}
export function relativePath(value: string, allowEmpty = true) {
  if (typeof value !== 'string' || value.length > 1000 || /[\x00-\x1f\\:]/.test(value))
    fail(400, '文件路径无效');
  if (!value && allowEmpty) return '';
  if (
    !value ||
    value.startsWith('/') ||
    value.split('/').some((p) => !p || p === '.' || p === '..' || p.length > 200)
  )
    fail(400, '文件路径无效');
  return value;
}
// Refuse every symlink component, even when the symlink currently points inside the project.
export async function safePath(root: string, value: string = '', { missing = false } = {}) {
  relativePath(value);
  let current = path.resolve(root);
  const base = await fs.lstat(current);
  if (base.isSymbolicLink() || !base.isDirectory()) fail(403, '项目目录无效');
  const parts = value ? value.split('/') : [];
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]);
    try {
      const st = await fs.lstat(current);
      if (st.isSymbolicLink()) fail(403, '不允许访问符号链接');
      if (i < parts.length - 1 && !st.isDirectory()) fail(400, '父路径不是文件夹');
    } catch (caughtError) {
      const e = caughtError as AppError;
      if (e.code === 'ENOENT' && missing) continue;
      if (e.code === 'ENOENT') fail(404, '文件不存在');
      throw e;
    }
  }
  return current;
}
export async function makeParents(root: string, value: string) {
  const parts = relativePath(value, false).split('/').slice(0, -1);
  if (process.platform !== 'linux') {
    let rel = '';
    for (const part of parts) {
      rel = rel ? `${rel}/${part}` : part;
      const target = await safePath(root, rel, { missing: true });
      try {
        await fs.mkdir(target);
      } catch (caughtError) {
        const e = caughtError as AppError;
        if (e.code !== 'EEXIST') throw e;
      }
      await safePath(root, rel);
    }
    return;
  }
  let dir = await openDirectory(root);
  try {
    for (const part of parts) {
      const target = `/proc/self/fd/${dir.fd}/${part}`;
      try {
        await fs.mkdir(target);
      } catch (caughtError) {
        const e = caughtError as AppError;
        if (e.code !== 'EEXIST') throw e;
      }
      const next = await openDirectory(target);
      await dir.close();
      dir = next;
    }
  } finally {
    await dir.close();
  }
}
async function openDirectory(target: PathLike) {
  try {
    return await fs.open(
      target,
      constants.O_RDONLY | constants.O_DIRECTORY | (constants.O_NOFOLLOW || 0),
    );
  } catch (caughtError) {
    const e = caughtError as AppError;
    if (['ELOOP', 'ENOTDIR'].includes(e.code!)) fail(403, '不允许访问符号链接或非目录路径');
    if (e.code === 'ENOENT') fail(404, '文件不存在');
    throw e;
  }
}
// On production Linux, pin each directory with an fd. /proc/self/fd anchors every
// operation even if a concurrent terminal command renames/replaces its ancestors.
export async function anchored(root: string, rel: string) {
  relativePath(rel, false);
  if (process.platform !== 'linux') {
    const target = await safePath(root, rel, { missing: true });
    return { target, close: async () => {} };
  }
  const parts = rel!.split('/');
  const name = parts.pop();
  let dir = await openDirectory(root);
  try {
    for (const part of parts) {
      const next = await openDirectory(`/proc/self/fd/${dir.fd}/${part}`);
      await dir.close();
      dir = next;
    }
    return { target: `/proc/self/fd/${dir.fd}/${name}`, close: () => dir.close() };
  } catch (caughtError) {
    const e = caughtError as AppError;
    await dir.close();
    throw e;
  }
}
export async function walk(
  root: string,
  max: number | null = USER_FILE_ENTRY_LIMIT,
  start: string = '',
  {
    shallow,
    skipNames,
    pruneNames,
    filter,
    enterDirectory,
    inspectFile,
    inspectDirectory,
  }: WalkOptions = {},
) {
  const entries: FileEntry[] = [];
  async function visit(rel: string, dir: string) {
    inspectDirectory?.(rel, dir);
    const items = await fs.readdir(dir, { withFileTypes: true });
    await enterDirectory?.(rel, items);
    for (const item of items) {
      if (item.isSymbolicLink()) continue;
      if (item.isDirectory() && skipNames?.has(item.name)) continue;
      const name = rel ? `${rel}/${item.name}` : item.name;
      try {
        relativePath(name, false);
      } catch {
        continue;
      }
      if (filter && !(await filter(name, item.isDirectory()))) continue;
      const target = path.join(dir, item.name);
      let st;
      try {
        st = await fs.lstat(target);
      } catch (caughtError) {
        const e = caughtError as AppError;
        if (e.code === 'ENOENT') continue;
        throw e;
      }
      if (st.isSymbolicLink()) continue;
      if (!st.isDirectory() && !st.isFile()) continue;
      if (st.isFile()) inspectFile?.(name, st);
      entries.push({
        path: name,
        name: item.name,
        type: st.isDirectory() ? 'directory' : 'file',
        size: st.size,
        modified: st.mtimeMs,
        created: Number.isFinite(st.birthtimeMs) && st.birthtimeMs > 0 ? st.birthtimeMs : null,
      });
      if (max != null && entries.length > max) fail(413, fileEntryLimitMessage(max));
      if (!shallow && st.isDirectory() && !pruneNames?.has(item.name)) {
        if (process.platform === 'linux') {
          const handle = await openDirectory(target);
          try {
            await visit(name, `/proc/self/fd/${handle.fd}`);
          } finally {
            await handle.close();
          }
        } else await visit(name, await safePath(root, start ? `${start}/${name}` : name));
      }
    }
  }
  if (process.platform === 'linux') {
    let anchor;
    try {
      anchor = start ? await anchored(root, start) : null;
      const handle = await openDirectory(anchor?.target || root);
      try {
        await visit('', `/proc/self/fd/${handle.fd}`);
      } finally {
        await handle.close();
      }
    } finally {
      await anchor?.close();
    }
  } else await visit('', await safePath(root, start));
  return entries.sort((a, b) => a.path.localeCompare(b.path));
}
export async function openSafe(root: string, rel: string, flags = 'r') {
  const anchor = await anchored(root, rel);
  try {
    return await openTarget(anchor.target, flags);
  } finally {
    await anchor.close();
  }
}

// A serial reader can keep one Linux parent pinned across adjacent siblings.
export function snapshotReader(root: string) {
  let anchor: Awaited<ReturnType<typeof anchored>> | undefined;
  let parent = '';
  return {
    async open(rel: string) {
      if (process.platform !== 'linux') return openSafe(root, rel);
      relativePath(rel, false);
      const dir = path.dirname(rel);
      if (!anchor || dir !== parent) {
        await anchor?.close();
        anchor = undefined;
        anchor = await anchored(root, rel);
        parent = dir;
      }
      return openTarget(path.join(path.dirname(anchor.target), path.basename(rel)), 'r');
    },
    close: () => anchor?.close(),
  };
}

async function openTarget(target: string, flags: string) {
  let handle;
  try {
    handle = await fs.open(
      target,
      flags === 'r'
        ? constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0)
        : flags,
    );
  } catch (caughtError) {
    const e = caughtError as AppError;
    if (e.code === 'ELOOP') fail(403, '不允许访问符号链接');
    if (e.code === 'ENOENT') fail(404, '文件不存在');
    throw e;
  }
  const st = await handle.stat();
  if (!st.isFile()) {
    await handle.close();
    fail(400, '只能读取普通文件');
  }
  return { handle, stat: st };
}
// The caller keeps the parent anchor open. Bound reads to the observed size
// even if a concurrent tool keeps appending to the destination.
export async function matchesUpload(target: string, size: number, digest: string) {
  const { handle, stat } = await openTarget(target, 'r');
  try {
    if (stat.size !== size) return false;
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(Math.min(size, 128 * 1024));
    for (let offset = 0; offset < size; ) {
      const { bytesRead } = await handle.read(
        buffer,
        0,
        Math.min(buffer.length, size - offset),
        offset,
      );
      if (!bytesRead) return false;
      hash.update(buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
    if (hash.digest('hex') !== digest) return false;
    const current = await fs.lstat(target);
    return (
      current.isFile() &&
      current.dev === stat.dev &&
      current.ino === stat.ino &&
      current.size === size &&
      current.ctimeMs === stat.ctimeMs &&
      current.mtimeMs === stat.mtimeMs
    );
  } finally {
    await handle.close();
  }
}
export async function etag(root: string, rel: string) {
  const { handle } = await openSafe(root, rel);
  try {
    return createHash('sha256')
      .update(await handle.readFile())
      .digest('hex');
  } finally {
    await handle.close();
  }
}
export async function atomicWrite(
  root: string,
  rel: string,
  content:
    | string
    | Buffer<ArrayBuffer>
    | NodeJS.ArrayBufferView<ArrayBufferLike>
    | Iterable<string | NodeJS.ArrayBufferView<ArrayBufferLike>>
    | AsyncIterable<string | NodeJS.ArrayBufferView<ArrayBufferLike>>,
  uploadsDir: string,
) {
  await makeParents(root, rel);
  const anchor = await anchored(root, rel);
  const temp = path.join(uploadsDir, randomUUID());
  try {
    await fs.writeFile(temp, content, { mode: 0o600, flag: 'wx' });
    await fs.rename(temp, anchor.target);
  } finally {
    await anchor.close();
    await fs.rm(temp, { force: true });
  }
}
export async function safeRename(root: string, from: string, to: string) {
  await safePath(root, from);
  await makeParents(root, to);
  const source = await anchored(root, from),
    dest = await anchored(root, to);
  try {
    try {
      await fs.lstat(dest.target);
      fail(409, '目标路径已存在');
    } catch (caughtError) {
      const e = caughtError as AppError;
      if (e.code !== 'ENOENT') throw e;
    }
    await fs.rename(source.target, dest.target);
  } finally {
    await source.close();
    await dest.close();
  }
}
export async function safeRemove(root: string, rel: string) {
  await safePath(root, rel);
  const anchor = await anchored(root, rel);
  async function remove(target: PathLike) {
    const st = await fs.lstat(target);
    if (st.isDirectory() && !st.isSymbolicLink()) {
      if (process.platform === 'linux') {
        const dir = await openDirectory(target);
        try {
          for (const name of await fs.readdir(`/proc/self/fd/${dir.fd}`))
            await remove(`/proc/self/fd/${dir.fd}/${name}`);
        } finally {
          await dir.close();
        }
        await fs.rmdir(target);
      } else await fs.rm(target, { recursive: true });
    } else await fs.unlink(target);
  }
  try {
    await remove(anchor.target);
  } finally {
    await anchor.close();
  }
}
