import type { FileChange } from '../../shared/contracts/protocol.ts';
import { createHash } from 'node:crypto';
import type { FileEntry, StoredUser, Thread } from '../../shared/contracts/domain.ts';
import type { ProtocolRecord, Turn } from '../../shared/contracts/protocol.ts';
import {
  changesSummary,
  historicalChanges,
  projectFilePath,
  textFileChange,
  unifiedChanges,
} from '../../shared/files/file-changes.ts';
import { USER_FILE_ENTRY_LIMIT, fileEntryLimit } from '../../shared/files/file-limits.ts';
import { changeFileFilter, generatedChangePath } from '../files/change-files.ts';
import { snapshotReader, walk } from '../files/files.ts';

import { SnapshotIndex, version, watchTurn } from './snapshot-index.ts';

const skipNames = new Set(['.git', 'node_modules', '.venv']);
const sourcePriority = (name: string) =>
  /\.(?:[cm]?[jt]sx?|cs|py|rs|go|java|kt|swift|c|cc|cpp|h|hpp|vue|svelte|html|css|scss|sh|ps1)$/i.test(
    name,
  )
    ? 0
    : 1;
async function readSnapshotFile(
  reader: ReturnType<typeof snapshotReader> & { buffer: Buffer },
  entry: FileEntry,
  maxFile: number,
): Promise<ProtocolRecord> {
  const metadata: ProtocolRecord = {
    size: entry.size,
    modified: entry.modified,
    content: null,
  };

  if (entry.size! > maxFile) {
    metadata.reason = '文件超过单文件逐行预览大小限制。';
    return metadata;
  }
  let opened;
  try {
    opened = await reader.open(entry.path);
    metadata.version = version(opened.stat);
    metadata.size = opened.stat.size;
    metadata.modified = opened.stat.mtimeMs;
    if (opened.stat.size > maxFile) {
      metadata.reason = '文件超过单文件逐行预览大小限制。';
      return metadata;
    }
    // A file can grow during a tool operation. Never use unbounded readFile.
    if (reader.buffer.length < opened.stat.size) reader.buffer = Buffer.alloc(opened.stat.size);
    const buffer = reader.buffer.subarray(0, opened.stat.size);
    let length = 0;
    while (length < opened.stat.size) {
      const { bytesRead } = await opened.handle.read(
        buffer,
        length,
        buffer.length - length,
        length,
      );
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== opened.stat.size || version(await opened.handle.stat()) !== metadata.version) {
      metadata.reason = '文件仍在写入，暂不提供逐行预览。';
      return metadata;
    }
    const bytes = buffer.subarray(0, length);
    metadata.hash = createHash('sha256').update(bytes).digest('hex');
    if (bytes.includes(0)) metadata.binary = true;
    else {
      try {
        metadata.content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        metadata.binary = true;
      }
    }
    if (metadata.binary) metadata.reason = '二进制或非 UTF-8 文件，不提供逐行预览。';
  } catch {
    metadata.reason = '文件无法安全读取。';
  } finally {
    await opened?.handle.close().catch(() => {});
  }
  return metadata;
}

export async function projectSnapshot(
  root: string,
  {
    maxFile = 4 * 1024 * 1024,
    maxBytes = 32 * 1024 * 1024,
    maxEntries = USER_FILE_ENTRY_LIMIT,
    baseline,
    cache,
    observe,
  }: {
    maxFile?: number;
    maxBytes?: number;
    maxEntries?: number | null;
    baseline?: ProtocolRecord;
    cache?: ProtocolRecord;
    observe?: (dir: string) => void;
  } = {},
) {
  const files = new Map();
  const readers = Array.from({ length: 4 }, () => ({
    ...snapshotReader(root),
    buffer: Buffer.alloc(0),
  }));
  let used = 0;
  try {
    const versions = new Map<string, string>();
    const prior = cache ?? baseline;
    let index: SnapshotIndex | undefined = prior?.index;
    let entries = await index?.check(root, maxEntries, versions, observe);
    if (!entries) {
      const building = new SnapshotIndex(root);
      const policy = await changeFileFilter(root, baseline);
      entries = await walk(root, maxEntries, '', {
        skipNames,
        filter: policy.filter,
        inspectDirectory: (rel, dir) => {
          building.enter(rel, dir);
          observe?.(dir);
        },
        enterDirectory: (rel, items) => {
          if (items.some((item) => item.name === '.git' || item.name === '.gitignore'))
            building.valid = false;
          return policy.enterDirectory(rel, items);
        },
        inspectFile: (name, stat) => versions.set(name, version(stat)),
      });
      index = building.finish(entries);
    } else if (
      prior &&
      prior.maxFile === maxFile &&
      prior.maxBytes === maxBytes &&
      prior.files.size === entries.length &&
      entries.every((entry) => prior.files.get(entry.path)?.version === versions.get(entry.path))
    ) {
      return { files: prior.files, index, maxFile, maxBytes };
    }
    // Source baselines come before large assets; unchanged files share their
    // immutable baseline instead of consuming a second snapshot's text budget.
    entries.sort(
      (a, b) => sourcePriority(a.path) - sourcePriority(b.path) || a.path.localeCompare(b.path),
    );

    // Bound in-flight reads. Commit results in source order, independent of I/O timing.
    for (let offset = 0; offset < entries.length; offset += readers.length) {
      const batch = entries.slice(offset, offset + readers.length);
      const results = await Promise.all(
        batch.map((entry, index) => {
          if (entry.type !== 'file') return null;
          if (entry.size! > maxFile)
            return {
              size: entry.size,
              modified: entry.modified,
              version: versions.get(entry.path),
              content: null,
              reason: '文件超过单文件逐行预览大小限制。',
            };
          const previous = baseline?.files.get(entry.path);
          const latest = cache?.files.get(entry.path);
          const cached = latest?.version === versions.get(entry.path) ? latest : previous;
          // A cached path alone is insufficient. Recheck identity, timestamps and size.
          if (
            cached?.hash &&
            entry.size! <= maxFile &&
            cached.version === versions.get(entry.path) &&
            (previous || cached.binary || cached.content != null || used + entry.size! > maxBytes)
          )
            return cached;
          return readSnapshotFile(readers[index], entry, maxFile);
        }),
      );
      for (const [index, metadata] of results.entries()) {
        if (!metadata) continue;
        const name = batch[index].path;
        const previous = baseline?.files.get(name);
        if (previous?.content != null && previous.hash === metadata.hash) {
          files.set(
            name,
            metadata === previous ? previous : { ...metadata, content: previous.content },
          );
        } else if (metadata.content != null && used + metadata.size > maxBytes) {
          files.set(name, {
            ...metadata,
            content: null,
            reason: '本轮文本快照已达到容量限制，未保留此文件的逐行预览。',
          });
        } else {
          files.set(name, metadata);
          if (metadata.content != null) used += metadata.size;
        }
      }
    }
    return { files, index, maxFile, maxBytes };
  } catch {
    return { files, warning: '项目快照读取不完整，无法计算完整的本轮净变更。' };
  } finally {
    await Promise.all(readers.map((reader) => reader.close()));
  }
}

export function compareSnapshots(
  before: ProtocolRecord,
  after: ProtocolRecord,
  moves = new Map(),
): FileChange[] {
  if (before.warning || after.warning || before.files === after.files) return [];
  const renamed = [],
    consumed = new Set(),
    candidates = new Map(moves);
  const addedByHash = new Map();
  for (const [newPath, current] of after.files)
    if (!before.files.has(newPath) && current.hash) {
      const matches = addedByHash.get(current.hash) || [];
      matches.push(newPath);
      addedByHash.set(current.hash, matches);
    }
  for (const [oldPath, old] of before.files) {
    if (after.files.has(oldPath) || !old.hash || candidates.has(oldPath)) continue;
    const matching = addedByHash.get(old.hash);
    if (matching?.length === 1) candidates.set(oldPath, matching[0]);
  }
  for (const [oldPath, newPath] of candidates) {
    const old = before.files.get(oldPath),
      current = after.files.get(newPath);
    if (
      !old ||
      !current ||
      after.files.has(oldPath) ||
      before.files.has(newPath) ||
      consumed.has(newPath)
    )
      continue;
    const file =
      old.content != null && current.content != null
        ? textFileChange(newPath, old.content, current.content, 'rename')
        : {
            path: newPath,
            kind: 'rename',
            added: null,
            removed: null,
            reason: current.reason || old.reason,
          };
    renamed.push({ ...file, previousPath: oldPath });
    consumed.add(oldPath);
    consumed.add(newPath);
  }
  const changed = [...new Set([...before.files.keys(), ...after.files.keys()])]
    .sort()
    .flatMap((path) => {
      if (consumed.has(path)) return [];
      const old = before.files.get(path),
        current = after.files.get(path);
      if (
        old &&
        current &&
        (old.hash && current.hash
          ? old.hash === current.hash
          : old.size === current.size && old.modified === current.modified)
      )
        return [];
      const kind = !old ? 'add' : !current ? 'delete' : 'update';
      if ((!old || old.content != null) && (!current || current.content != null))
        return [textFileChange(path, old?.content || '', current?.content || '', kind)];
      return [
        {
          path,
          kind,
          added: null,
          removed: null,
          reason: current?.reason || old?.reason || '暂不提供逐行预览。',
        },
      ];
    });
  return [...renamed, ...changed].sort((a, b) => a.path.localeCompare(b.path));
}

export function createTurnChanges({
  store,
  root,
  cwd,
  emit,
  snapshot = projectSnapshot,
  delay = 600,
}: {
  store: ReturnType<typeof import('../db/store.ts').createStore>;
  root: (user: StoredUser, thread: Thread) => string;
  cwd: (user: StoredUser, thread: Thread) => string[];
  emit: (uid: string, event: import('../../shared/contracts/protocol.ts').CodexEvent) => void;
  snapshot?: typeof projectSnapshot;
  delay?: number;
}) {
  const states = new Map<string, ProtocolRecord>();
  // LRU shared across projects, bounded independently of active turn baselines.
  const recent = new Map<string, { snapshot: ProtocolRecord; bytes: number }>();
  let warming: { root: string; done: Promise<void>; discard: boolean } | undefined;
  function remember(project: string, value: ProtocolRecord) {
    if (closed || value.warning || value.files.size > 20000) return;
    let bytes = 0;
    for (const [name, file] of value.files)
      bytes += 512 + 2 * (name.length + (file.content?.length || 0));
    recent.delete(project);
    recent.set(project, { snapshot: value, bytes });
    let total = 0;
    for (const item of recent.values()) total += item.bytes;
    while (recent.size > 4 || total > 80 * 1024 * 1024) {
      const oldest = recent.keys().next().value!;
      total -= recent.get(oldest)!.bytes;
      recent.delete(oldest);
    }
  }
  let closed = false;
  const key = (uid: any, tid: any) => `${uid}:${tid}`;
  const row = (tid: any, turnId: any) =>
    store.get('SELECT * FROM turn_changes WHERE thread_id=? AND turn_id=?', tid, turnId);
  function stored(saved: ProtocolRecord, details = false) {
    const summary = JSON.parse(saved.summary),
      files = details ? JSON.parse(saved.details) : summary.files;
    // Existing histories may contain scratch files captured before project filtering.
    const visible =
      summary.scope === 'project'
        ? files
        : files.filter((file: any) => !generatedChangePath(file.path));
    return {
      ...summary,
      ...changesSummary(visible, summary),
      ...(details ? { files: visible } : {}),
    };
  }
  function save(state: ProtocolRecord, files: any[], source: string, warning = '') {
    let detailBytes = 0;
    files = files.map((file: ProtocolRecord) => {
      if (!file.patches) return file;
      const size = Buffer.byteLength(JSON.stringify(file.patches), 'utf8');
      if (detailBytes + size > 4 * 1024 * 1024)
        return { ...file, patches: undefined, reason: '本轮差异预览超过大小限制。' };
      detailBytes += size;
      return file;
    });
    const revision = (row(state.thread.id, state.turnId)?.revision || 0) + 1;
    const summary = {
      ...changesSummary(files, { revision, status: state.status, source, warning }),
      scope: 'project',
    };
    store.run(
      'INSERT INTO turn_changes(thread_id,turn_id,revision,summary,details) VALUES(?,?,?,?,?) ON CONFLICT(thread_id,turn_id) DO UPDATE SET revision=excluded.revision,summary=excluded.summary,details=excluded.details',
      state.thread.id,
      state.turnId,
      revision,
      JSON.stringify(summary),
      JSON.stringify(files),
    );
    emit(state.user.id, {
      method: 'turn/changes/updated',
      params: { threadId: state.thread.id, turnId: state.turnId, changes: summary },
    });
  }
  function refresh(state: ProtocolRecord) {
    if (state.running) {
      state.again = true;
      return state.running;
    }
    state.running = (async () => {
      do {
        state.again = false;
        const after = await snapshot(state.root, {
          maxEntries: fileEntryLimit(store.user(state.user.id) || state.user),
          baseline: state.before,
          cache: state.latest,
        });
        if (!after.warning) state.latest = after;
        if (closed || state.again || !state.turnId) continue;
        const warning = state.before.warning || after.warning;
        const native = unifiedChanges(state.nativeDiff, state.cwd).filter(
          (file) =>
            after.files.has(file.path) ||
            state.before.files.has(file.path) ||
            !generatedChangePath(file.path),
        );
        const files = warning
          ? native
          : compareSnapshots(state.before, after, state.moves).map((file) => {
              const fallback =
                !file.patches &&
                native.find(
                  (candidate) => candidate.path === file.path && candidate.kind === file.kind,
                );
              return fallback
                ? {
                    ...fallback,
                    previousPath: file.previousPath,
                    previewWarning: '快照未保留完整文本，以下为 Codex 记录的本轮修改补丁。',
                  }
                : file;
            });
        save(state, files, warning ? 'native' : 'snapshot', warning || '');
      } while (!closed && state.again);
    })()
      .catch(() => {})
      .finally(() => {
        state.running = null;
        if (state.status !== 'inProgress') states.delete(key(state.user.id, state.thread.id));
      });
    return state.running;
  }
  function schedule(state: ProtocolRecord) {
    if (closed || !state.turnId || state.status !== 'inProgress' || state.timer) return;
    state.timer = setTimeout(() => {
      state.timer = null;
      if (closed || state.status !== 'inProgress') return;
      if (state.running) {
        schedule(state);
        return;
      }
      void refresh(state);
    }, delay);
    state.timer.unref?.();
  }
  return {
    warm(user: StoredUser, project: string) {
      if (
        closed ||
        warming ||
        recent.has(project) ||
        [...states.values()].some((state) => state.root === project)
      )
        return;
      const task = { root: project, done: Promise.resolve(), discard: false };
      warming = task;
      task.done = snapshot(project, { maxEntries: fileEntryLimit(user) })
        .then((result) => {
          if (!task.discard && !result.warning) remember(project, result);
        })
        .catch(() => {})
        .finally(() => {
          warming = undefined;
        });
    },
    forget(project: string) {
      recent.delete(project);
      if (warming?.root === project) warming.discard = true;
    },
    cachedHash(project: string, name: string, stat: import('node:fs').Stats): string | undefined {
      const file = recent.get(project)?.snapshot.files.get(name);
      return file?.version === version(stat) ? file.hash : undefined;
    },
    busy(uid?: string, ids?: Set<string>) {
      return [...states.values()].some(
        (state) => state.running && (!uid || (state.user.id === uid && ids?.has(state.thread.id))),
      );
    },
    async begin(user: StoredUser, thread: Thread & ProtocolRecord) {
      const id = key(user.id, thread.id);
      const previous = states.get(id);
      if (previous?.running) await previous.running;
      if (previous?.status === 'inProgress') return; // CLI rejects overlapping turns.
      const state: ProtocolRecord = {
        user,
        thread,
        root: root(user, thread),
        cwd: cwd(user, thread),
        status: 'inProgress',
        turnId: null,
        moves: new Map(),
      };
      if (warming && warming.root === state.root) await warming.done;
      const watcher = watchTurn(() => schedule(state));
      state.stopWatching = watcher.close;
      try {
        state.before = await snapshot(state.root, {
          maxEntries: fileEntryLimit(user),
          cache: recent.get(state.root)?.snapshot,
          observe: watcher.add,
        });
      } catch (error) {
        watcher.close();
        throw error;
      }
      remember(state.root, state.before);
      states.set(id, state);
    },
    bind(user: StoredUser, thread: Thread & ProtocolRecord, turnId: any) {
      const state = states.get(key(user.id, thread.id));
      if (state && !state.turnId) state.turnId = turnId;
    },
    cancel(user: StoredUser, thread: Thread & ProtocolRecord) {
      const state = states.get(key(user.id, thread.id));
      if (state && !state.turnId) {
        state.stopWatching();
        states.delete(key(user.id, thread.id));
      }
    },
    observe(uid: any, event: ProtocolRecord) {
      if (closed) return;
      if (event.method === 'connection/lost') {
        for (const state of states.values())
          if (state.user.id === uid) {
            state.stopWatching();
            state.status = 'failed';
            clearTimeout(state.timer);
            if (state.turnId) void refresh(state);
            else states.delete(key(uid, state.thread.id));
          }
        return;
      }
      const p = event.params || {},
        tid = p.threadId || p.thread?.id;
      const state = states.get(key(uid, tid!));
      if (!state) {
        const thread = tid && store.get('SELECT * FROM threads WHERE id=? AND user_id=?', tid, uid);
        if (!thread) return;
        if (event.method === 'turn/diff/updated' && p.turnId) {
          const saved = row(tid, p.turnId);
          if (saved && JSON.parse(saved.summary).status !== 'inProgress') return;
          const user = store.user(uid)!;
          save(
            { user, thread, turnId: p.turnId, status: 'inProgress' },
            unifiedChanges(p.diff, cwd(user, thread)).filter(
              (file) => !generatedChangePath(file.path),
            ),
            'native',
            '此轮没有开始快照，显示 Codex 提供的修改补丁。',
          );
        } else if (event.method === 'turn/completed' && p.turn?.id) {
          const saved = row(tid, p.turn.id),
            summary = saved && JSON.parse(saved.summary);
          if (summary?.status === 'inProgress')
            save(
              { user: store.user(uid)!, thread, turnId: p.turn.id, status: p.turn.status },
              stored(saved, true).files,
              summary.source,
              '跟踪曾中断，显示最后一次捕获的变更。',
            );
        }
        return;
      }
      if (event.method === 'turn/started') state.turnId ||= p.turn?.id;
      if (
        (p.turnId && state.turnId && p.turnId !== state.turnId) ||
        (p.turn?.id && state.turnId && p.turn.id !== state.turnId)
      )
        return;
      if (event.method === 'turn/diff/updated')
        state.nativeDiff =
          typeof p.diff === 'string' && p.diff.length <= 4 * 1024 * 1024 ? p.diff : '';
      if (
        event.method === 'item/completed' &&
        p.item?.type === 'fileChange' &&
        p.item.status === 'completed'
      ) {
        for (const change of p.item.changes || []) {
          const from = projectFilePath(change.path, state.cwd),
            to = projectFilePath(change.kind?.move_path, state.cwd);
          if (!from || !to) continue;
          const first = [...state.moves].find(([, target]) => target === from)?.[0] || from;
          state.moves.delete(from);
          state.moves.set(first, to);
        }
      }
      if (event.method === 'turn/completed' || event.method === 'connection/lost') {
        state.stopWatching();
        state.status = p.turn?.status || 'failed';
        clearTimeout(state.timer);
        if (state.turnId) void refresh(state);
        else states.delete(key(uid, tid));
      } else if (
        event.method === 'turn/diff/updated' ||
        (event.method === 'item/completed' &&
          ['fileChange', 'commandExecution'].includes(p.item?.type))
      ) {
        schedule(state);
      }
    },
    summary(thread: Thread & ProtocolRecord, turn: Turn) {
      const saved = row(thread.id, turn.id);
      if (saved) return stored(saved);
      const user = store.user(thread.user_id!)!,
        files = historicalChanges(turn, cwd(user, thread)).filter(
          (file) => !generatedChangePath(file.path),
        );
      return files.length
        ? changesSummary(files, {
            status: turn.status,
            source: 'history',
            warning: '此历史轮次仅保留操作补丁，行数为已记录的修改操作总计。',
          })
        : null;
    },
    details(thread: ProtocolRecord | undefined, turnId: string) {
      const saved = row(thread!.id, turnId);
      return saved ? stored(saved, true) : null;
    },
    fork(from: any, to: any) {
      store.run(
        'INSERT OR IGNORE INTO turn_changes SELECT ?,turn_id,revision,summary,details FROM turn_changes WHERE thread_id=?',
        to,
        from,
      );
    },
    async close() {
      closed = true;
      for (const state of states.values()) {
        state.stopWatching();
        clearTimeout(state.timer);
      }
      await warming?.done;
      await Promise.all([...states.values()].map((state) => state.running));
      states.clear();
      recent.clear();
    },
  };
}
