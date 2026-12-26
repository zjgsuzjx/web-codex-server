import { closeSync, constants, fstatSync, lstatSync, openSync, statSync, watch } from 'node:fs';
import type { FSWatcher, Stats } from 'node:fs';
import { setImmediate as yieldToIO } from 'node:timers/promises';
import type { FileEntry } from '../../shared/contracts/domain.ts';

export function version(st: Stats) {
  return [st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs, st.mode].join(':');
}

// Watches only accelerate intermediate updates. Never assume "no event" means
// "unchanged": events may be coalesced, lost or unavailable on a mounted volume.
export function watchTurn(onChange: () => void) {
  const handles: FSWatcher[] = [];
  let stopped = false;
  function close() {
    stopped = true;
    for (const handle of handles.splice(0)) handle.close();
  }
  function add(dir: string) {
    if (stopped || handles.length >= 2048 || process.platform !== 'linux') return;
    try {
      const handle = watch(dir, { persistent: false }, onChange);
      handle.on('error', close);
      handles.push(handle);
    } catch {
      close();
    }
  }
  return { add, close };
}

type Folder = { version: string; children: Map<string, Folder>; files: FileEntry[] };
const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

// Reuse a plain directory tree only while every pinned directory still has
// the same identity and timestamps. Git/ignore policies always get a fresh walk.
export class SnapshotIndex {
  root: string;
  folders = new Map<string, Folder>();
  valid = process.platform === 'linux';
  count = 0;
  constructor(root: string) {
    this.root = root;
  }
  enter(rel: string, dir: string) {
    if (!this.valid) return;
    if (this.folders.size >= 4096) {
      this.valid = false;
      return;
    }
    const folder: Folder = { version: version(statSync(dir)), children: new Map(), files: [] };
    this.folders.set(rel, folder);
    if (rel) {
      const index = rel.lastIndexOf('/');
      this.folders.get(rel.substring(0, index))!.children.set(rel.slice(index + 1), folder);
    }
  }
  finish(entries: FileEntry[]) {
    if (!this.valid || entries.length > 30000) return;
    this.count = entries.length;
    for (const entry of entries)
      if (entry.type === 'file') {
        const parent = entry.path.substring(0, entry.path.lastIndexOf('/'));
        this.folders.get(parent)!.files.push(entry);
      }
    return this;
  }

  async check(
    root: string,
    limit: number | null,
    versions: Map<string, string>,
    observe?: (dir: string) => void,
  ) {
    if (root !== this.root || !this.valid || (limit != null && this.count > limit)) return null;
    const entries: FileEntry[] = [];
    // Only metadata is read synchronously, in short slices. Keep parents
    // pinned across yields and refuse symlinks at every level.
    let until = performance.now() + 4;
    async function visit(target: string, folder: Folder): Promise<boolean> {
      const fd = openSync(target, flags);
      try {
        if (version(fstatSync(fd)) !== folder.version) return false;
        const dir = `/proc/self/fd/${fd}`;
        observe?.(dir);
        for (const file of folder.files) {
          const st = lstatSync(dir + '/' + file.name);
          if (!st.isFile()) return false;
          versions.set(file.path, version(st));
          entries.push(
            st.size === file.size && st.mtimeMs === file.modified
              ? file
              : { ...file, size: st.size, modified: st.mtimeMs },
          );
          if (performance.now() >= until) {
            await yieldToIO();
            until = performance.now() + 4;
          }
        }
        for (const [name, child] of folder.children) {
          if (performance.now() >= until) {
            await yieldToIO();
            until = performance.now() + 4;
          }
          if (!(await visit(dir + '/' + name, child))) return false;
        }
        return version(fstatSync(fd)) === folder.version;
      } finally {
        closeSync(fd);
      }
    }
    try {
      if (await visit(root, this.folders.get('')!)) return entries;
    } catch {
      /* A missing or replaced entry requires a safe re-enumeration. */
    }
    versions.clear();
    return null;
  }
}
