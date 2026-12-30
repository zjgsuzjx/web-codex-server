import TOML from '@iarna/toml';
import archiver from 'archiver';
import { cleanShares, prepareShare, saveBundle, sendSharedFile } from './chat/share-files.ts';
import type { ShareLink } from '../shared/contracts/share.ts';
import type { ChatItem } from '../shared/contracts/protocol.ts';
import express from 'express';
import type { ParamsDictionary, Request, Response } from 'express-serve-static-core';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import type { SQLOutputValue } from 'node:sqlite';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { ParsedQs } from 'qs';
import { WebSocket, WebSocketServer } from 'ws';
import { recentTurnLimit } from '../shared/chat/history.ts';
import type { Settings, StoredUser, Thread } from '../shared/contracts/domain.ts';
import type { AppError } from '../shared/contracts/errors.ts';
import type { CodexEvent, ProtocolRecord } from '../shared/contracts/protocol.ts';
import { ARCHIVE_FORMAT_LABEL, isArchive } from '../shared/files/archive-formats.ts';
import { changesSummary, historicalChanges } from '../shared/files/file-changes.ts';
import { fileEntryLimit, fileEntryLimitMessage } from '../shared/files/file-limits.ts';
import { AVATAR_MAX_BYTES } from '../shared/platform/avatar.ts';
import { storageLimit, topPaths } from '../shared/resources/storage.ts';
import { WALLPAPER_MAX_BYTES, skinDevice } from '../shared/settings/skins.ts';
import { validateAvatar } from './appearance/avatar.ts';
import { createSkins } from './appearance/skins.ts';
import { AsyncUserInputs } from './chat/async-user-input.ts';
import { editableTurn } from './chat/edit-turn.ts';
import {
  attachmentInputs,
  attachmentName,
  attachmentPublic,
  attachmentRel,
  attachmentRoot,
  imageMime,
} from './chat/attachments.ts';
import { imageResult, mediaLocation, readMedia } from './chat/chat-media.ts';
import { createTurnActivity } from './chat/turn-activity.ts';
import { createTurnChanges } from './chat/turn-changes.ts';
import { CodexManager } from './codex/codex.ts';
import { ROLES, executionTarget, isAdministrator, projectCwd } from './codex/execution.ts';
import { createStore, digest, passwordHash, passwordMatches } from './db/store.ts';
import { publishZip, stageArchive, uploadPlan } from './files/archives.ts';
import { generatedChangePath } from './files/change-files.ts';
import { attachmentHeader, downloadFile, downloadSelected } from './files/downloads.ts';
import { fileImageMime, serveFileImage } from './files/file-images.ts';
import {
  anchored,
  atomicWrite,
  etag,
  fail,
  makeParents,
  openSafe,
  relativePath,
  safePath,
  safeRemove,
  safeRename,
  walk,
} from './files/files.ts';
import { createResources } from './resources/resources.ts';
import { createCleanup, measure } from './resources/storage.ts';
import type { AppOptions, ClientSocket, ServerConfig } from './types.ts';
import { httpConnections } from './http-connections.ts';
import { connectionDiagnostics } from './connection-diagnostics.ts';
import { serializeReport } from './diagnostic-reports.ts';
import { workspaceRoutes } from './workspace/routes.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const MB = 1024 * 1024;
const defaultSettings: Settings = {
  model: '',
  effort: 'medium',
  approvalPolicy: 'on-request',
  sandbox: 'dangerFullAccess',
  networkAccess: true,
  mode: 'default',
  executionTarget: 'workspace',
};
function settings(value: Partial<Settings>): Settings {
  const s = { ...defaultSettings, ...value };
  if (!['workspace', 'server'].includes(s.executionTarget)) fail(400, '执行环境无效');
  if (
    typeof s.model !== 'string' ||
    s.model.length > 100 ||
    typeof s.effort !== 'string' ||
    !/^[a-z]{1,20}$/.test(s.effort) ||
    !['untrusted', 'on-request', 'never'].includes(s.approvalPolicy) ||
    !['readOnly', 'workspaceWrite', 'dangerFullAccess'].includes(s.sandbox) ||
    typeof s.networkAccess !== 'boolean' ||
    !['default', 'plan'].includes(s.mode)
  )
    fail(400, 'Codex 设置无效');
  return Object.fromEntries(
    Object.keys(defaultSettings).map((k) => [k, s[k as keyof Settings]]),
  ) as unknown as Settings;
}
const threadSettings = (s: Settings) => ({
  ...(s.model ? { model: s.model } : {}),
  approvalPolicy: s.approvalPolicy,
  sandbox: {
    readOnly: 'read-only',
    workspaceWrite: 'workspace-write',
    dangerFullAccess: 'danger-full-access',
  }[s.sandbox],
});
export async function createApp(options: AppOptions = {}) {
  const config: ServerConfig = {
    dataDir: path.resolve(process.env.DATA_DIR || './data'),
    hostDataDir: process.env.HOST_DATA_DIR || path.resolve('./data'),
    publicUrl: process.env.PUBLIC_URL || 'http://localhost:3100',
    secure: process.env.COOKIE_SECURE === 'true',
    inviteCode: process.env.INVITE_CODE || '',
    workerImage: process.env.WORKER_IMAGE || 'starvalley-codex-worker:local',
    workerMemory: Number(process.env.WORKER_MEMORY_MB || 384),
    maxWorkers: Number(process.env.MAX_ACTIVE_WORKERS || 2),
    enableHostExecution: process.env.ENABLE_HOST_EXECUTION === 'true',
    hostCodexScript: process.env.HOST_CODEX_SCRIPT || '',
    hostCodexBin: process.env.HOST_CODEX_BIN || '/usr/local/bin',
    changingUsers: new Set<string>(),
    nestedSandbox: process.env.ENABLE_NESTED_SANDBOX === 'true',
    maxUsers: Number(process.env.MAX_USERS || 10),
    maxFile: Number(process.env.MAX_FILE_MB || 256) * MB,
    ...options,
  };
  config.templateDir ||= path.join(config.dataDir, 'template');
  const store = createStore(config.dataDir),
    app = express(),
    server = createServer(app),
    wss = new WebSocketServer({ noServer: true, maxPayload: MB + 4096 });
  config.resolveUser = (id) => store.user(id);
  await cleanShares(config, store);
  const clients = new Map<string, Set<ClientSocket>>(),
    uploads = new Map(),
    uploadLocks = new Set<string>(),
    rates = new Map(),
    deletingProjects = new Set<string>(),
    mutationLocks = new Map(),
    eventCounters = new Map();
  let resources: { observe: any; invalidateStorage: any; read: any; readCodex: any },
    turnChanges: {
      warm: ReturnType<typeof createTurnChanges>['warm'];
      forget: ReturnType<typeof createTurnChanges>['forget'];
      observe: any;
      summary: any;
      busy: any;
      details: any;
      begin: any;
      bind: any;
      cancel: any;
      fork: any;
      close: any;
    },
    cleanup;
  const turnActivity = createTurnActivity(store);
  const titleJobs = new Map(),
    attachmentSends = new Map(),
    asyncInputs = new Map<string, AsyncUserInputs>();
  const userDir = (u: StoredUser) => path.join(config.dataDir, 'users', u.username);
  const root = (u: StoredUser, p: ProtocolRecord) => path.join(userDir(u), 'projects', p.id);
  const uploadsDir = (u: StoredUser) => path.join(config.dataDir, 'uploads', u.id);
  const send = (ws: ClientSocket, value: ProtocolRecord) => {
    if (ws.readyState === WebSocket.OPEN) {
      if (ws.bufferedAmount > 8 * MB) ws.close(1013, '客户端处理过慢，请重连');
      else ws.send(JSON.stringify(value));
    }
  };
  const emit = (uid: string, msg: CodexEvent) => {
    if (!store.user(uid)) return;
    if (
      !asyncInputs.has(uid) &&
      msg.method === 'item/completed' &&
      msg.params?.item?.delivery === 'async' &&
      msg.params.item.questions?.length
    ) {
      asyncInputs.set(
        uid,
        new AsyncUserInputs(
          async (request: ProtocolRecord, text: any) => {
            const u = store.user(uid);
            if (!u) fail(403, '账号已失效');
            // Reuse the authenticated turn path: app-server adds input to an active
            // turn, or starts the next turn when the asynchronous work has finished.
            if (
              store.get(
                'SELECT id FROM threads WHERE id=? AND user_id=?',
                request.params.threadId,
                uid,
              )
            )
              await rpc(null, u, 'turn/start', {
                threadId: request.params.threadId,
                text,
                asyncRequestId: request.id,
              });
            // Child-thread events are authenticated by the owning CLI connection,
            // even when that child is absent from the web conversation list.
            else
              await codex.call(u, 'turn/start', {
                threadId: request.params.threadId,
                input: [{ type: 'text', text }],
              });
          },
          (params: any) => emit(uid, { method: 'serverRequest/resolved', params }),
        ),
      );
    }
    const question = asyncInputs.get(uid)?.observe(msg);
    if (msg.method === 'connection/lost') asyncInputs.delete(uid);
    if (question) emit(uid, question);
    resources?.observe(uid, msg);
    turnChanges?.observe(uid, msg);
    const tid = msg.params?.threadId || msg.params?.thread?.id || null;
    const t = tid && store.get('SELECT * FROM threads WHERE id=? AND user_id=?', tid, uid);
    if (msg.method === 'connection/lost')
      msg = { ...msg, params: { ...msg.params, stoppedTurns: turnActivity.disconnect(uid) } };
    if (t && ['turn/started', 'turn/completed'].includes(msg.method))
      turnActivity.observe(t, msg.params.turn);
    if (t && msg.method === 'thread/tokenUsage/updated')
      store.run(
        'UPDATE threads SET token_usage=? WHERE id=?',
        JSON.stringify(msg.params.tokenUsage),
        tid,
      );
    if (t && msg.method === 'turn/started') bindAttachments(uid, tid, msg.params.turn.id);
    if (t && msg.params?.item)
      msg = {
        ...msg,
        params: { ...msg.params, item: decorateItem(uid, tid, msg.params.turnId, msg.params.item) },
      };
    if (t && msg.params?.turn)
      msg = { ...msg, params: { ...msg.params, turn: decorateTurn(uid, tid, msg.params.turn) } };
    if (
      t &&
      msg.method === 'thread/name/updated' &&
      msg.params.threadName &&
      t.title_state !== 'manual'
    )
      setTitle(uid, tid, msg.params.threadName);
    // Codex owns durable conversation history; reconnect pages it from app-server.
    // Keeping output deltas out of SQLite avoids duplicate unbounded history storage.
    const seq = (eventCounters.get(uid) || 0) + 1;
    eventCounters.set(uid, seq);
    if (msg.method === 'thread/archived' && tid) {
      store.run('UPDATE threads SET archived=1 WHERE id=? AND user_id=?', tid, uid);
      const owner = store.user(uid);
      if (owner)
        void mutation(owner, () => cleanShares(config, store, owner.username)).catch(() => {});
    }
    for (const ws of clients.get(uid) || [])
      send(ws!, { type: 'codex/event', seq, serverTime: Date.now(), event: msg });
    if (t && msg.method === 'turn/completed' && msg.params.turn.status === 'completed')
      void autoTitle(uid, tid);
  };
  const codex: CodexManager = options.codexFactory
    ? options.codexFactory(config, emit)
    : new CodexManager(config, emit);
  const skins = createSkins({
    store,
    config,
    codex,
    broadcast: (uid: any, msg: any) => {
      for (const ws of clients.get(uid) || []) send(ws!, msg);
    },
  });
  const changeRoots = (u: StoredUser, t: ProtocolRecord | undefined) => [
    `/workspace/${t!.project_id}`,
    path.posix.join(
      config.hostDataDir.replaceAll('\\', '/'),
      'users',
      u.username,
      'projects',
      t!.project_id,
    ),
  ];
  turnChanges = createTurnChanges({
    store,
    emit,
    root: (u: StoredUser, t: Thread & ProtocolRecord) => root(u, { id: t.project_id }),
    cwd: changeRoots,
  });
  function bindAttachments(uid: string, tid: string, turnId: string) {
    const pending = attachmentSends.get(`${uid}:${tid}`);
    if (pending)
      store.run(
        'INSERT OR IGNORE INTO turn_messages(thread_id,turn_id,text,attachment_ids,sent_at) VALUES(?,?,?,?,?)',
        tid,
        turnId,
        pending.ids.length ? pending.text : '',
        JSON.stringify(pending.ids),
        pending.sentAt,
      );
    for (const [index, id] of (pending?.ids || []).entries())
      store.run(
        'UPDATE attachments SET turn_id=?,message_text=? WHERE id=? AND user_id=? AND thread_id=? AND turn_id IS NULL',
        turnId,
        index === 0 ? pending.text : null,
        id,
        uid,
        tid,
      );
  }
  function decorateItem(uid: string, tid: string, turnId: string, item: ProtocolRecord) {
    if (item.type === 'imageGeneration') {
      const { result, ...metadata } = item;
      // Keep multi-megabyte image payloads out of WebSocket events and history
      // JSON. Fetch bytes through the authenticated, thread-scoped endpoint.
      return {
        ...metadata,
        imageUrl:
          result || item.savedPath
            ? `/api/threads/${encodeURIComponent(tid)}/turns/${encodeURIComponent(turnId)}/images/${encodeURIComponent(item.id)}`
            : null,
      };
    }
    if (item.type !== 'userMessage') return item;
    // Forked turns retain their IDs and attachment references in Codex history.
    const message = store.get(
      'SELECT * FROM turn_messages WHERE thread_id=? AND turn_id=?',
      tid,
      turnId,
    );
    const attachments = message
      ? JSON.parse(message.attachment_ids)
          .map((id: string) =>
            store.get('SELECT * FROM attachments WHERE id=? AND user_id=?', id, uid),
          )
          .filter(Boolean)
      : store.all('SELECT * FROM attachments WHERE user_id=? AND turn_id=?', uid, turnId);
    const original =
      message?.text ||
      attachments.find((attachment: ProtocolRecord) => attachment.message_text != null)
        ?.message_text;
    // CLI history includes model-only attachment context. Keep the user's
    // original question and attachment chips in the browser, including forks.
    return {
      ...item,
      ...(message ? { sentAt: message.sent_at } : {}),
      ...(original != null
        ? {
            text: original,
            content: [
              { type: 'text', text: original },
              ...(item.content || []).filter((content: any) => content.type !== 'text'),
            ],
          }
        : {}),
      attachments: attachments.map(attachmentPublic),
    };
  }
  function decorateTurn(uid: string, tid: string, turn: ProtocolRecord) {
    const thread = store.thread({ id: uid }, tid);
    return {
      ...turnActivity.decorate(thread, turn),
      changes: turnChanges.summary(thread, turn),
      items: (turn.items || []).map((i: any) => decorateItem(uid, tid, turn.id, i)),
    };
  }
  function editDraft(uid: string, tid: string): AppError['editDraft'] {
    const row = store.get("SELECT * FROM turn_messages WHERE thread_id=? AND turn_id='retry'", tid);
    if (!row) return undefined;
    return {
      text: row.text,
      attachments: JSON.parse(row.attachment_ids)
        .map((id: string) =>
          store.get('SELECT * FROM attachments WHERE id=? AND user_id=?', id, uid),
        )
        .filter(Boolean)
        .map(attachmentPublic),
    };
  }
  function setTitle(uid: string, tid: string, title: string) {
    title = title.trim().slice(0, 100);
    if (!title) return;
    const changed = store.run(
      "UPDATE threads SET title=?,title_state='generated' WHERE id=? AND user_id=? AND title_state!='manual'",
      title,
      tid,
      uid,
    );
    if (changed.changes)
      emit(uid, { method: 'thread/title/updated', params: { threadId: tid, title } });
  }
  async function autoTitle(uid: string, tid: string) {
    if (titleJobs.has(tid) || store.thread({ id: uid }, tid).title_state !== 'pending') return;
    const job = (async () => {
      try {
        const user = store.user(uid)!,
          r = await codex.call(user, 'thread/read', { threadId: tid, includeTurns: false });
        if (r.thread.name) {
          setTitle(uid, tid, r.thread.name);
          return;
        }
        let first, cursor;
        do {
          const page = await codex.call(user, 'thread/turns/list', {
            threadId: tid,
            limit: recentTurnLimit,
            sortDirection: 'asc',
            itemsView: 'full',
            ...(cursor ? { cursor } : {}),
          });
          first = page.data.find(
            (turn: any) =>
              turn.status === 'completed' && turn.items?.some((i: any) => i.type === 'userMessage'),
          );
          if (!page.nextCursor || page.nextCursor === cursor) break;
          cursor = page.nextCursor;
        } while (!first);
        if (!first || !codex.generateTitle) return;
        const exchange = decorateTurn(uid, tid, first)
          .items.filter((i: any) => ['userMessage', 'agentMessage'].includes(i.type))
          .map((i: any) =>
            i.type === 'userMessage'
              ? `User: ${
                  i.content
                    ?.filter((c: any) => c.type === 'text')
                    .map((c: any) => c.text)
                    .join('\n') ||
                  i.text ||
                  ''
                }`
              : `Assistant: ${i.text || ''}`,
          )
          .join('\n')
          .slice(0, 12000);
        const title = await codex.generateTitle(user, exchange);
        // Manual edits and native names that arrived during generation win.
        if (store.thread(user, tid).title_state === 'pending') {
          setTitle(uid, tid, title);
          await codex.call(user, 'thread/name/set', { threadId: tid, name: title }).catch(() => {});
        }
      } catch {
        /* Keep the provisional title; retry when history is opened. */
      }
    })();
    titleJobs.set(tid, job);
    await job;
    titleJobs.delete(tid);
  }
  const allowedOrigin = (req: Request<ParamsDictionary, any, any, ParsedQs, Record<string, any>>) =>
    !req.headers.origin || req.headers.origin === new URL(config.publicUrl).origin;
  const avatarUrl = (u: StoredUser) => {
    const avatar = store.get('SELECT version FROM user_avatars WHERE user_id=?', u.id);
    return avatar ? `/api/avatar?v=${avatar.version}` : null;
  };
  const publicUser = (u: StoredUser) => ({
    id: u.id,
    username: u.username,
    role: u.role,
    avatarUrl: avatarUrl(u),
    skins: skins.snapshot(u),
    settings: settings(JSON.parse(u.settings)),
    nestedSandbox: config.nestedSandbox,
    hostExecution: u.role === 'superadmin' && config.enableHostExecution,
    hostProjectBase:
      u.role === 'superadmin'
        ? path.posix.join(config.hostDataDir.replaceAll('\\', '/'), 'users', u.username, 'projects')
        : undefined,
    csrf: u.csrf,
  });
  function avatarUpdated(u: StoredUser) {
    const url = avatarUrl(u);
    for (const ws of clients.get(u.id) || []) send(ws!, { type: 'profile/avatar', avatarUrl: url });
    return { avatarUrl: url };
  }
  const cookie = (token: string) =>
    `sv_session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=604800${config.secure ? '; Secure' : ''}`;
  function rate(req: Request, category: string, limit: number) {
    const key = `${req.ip}:${category}`,
      now = Date.now();
    if (rates.size > 10000) for (const [k, v] of rates) if (v.until < now) rates.delete(k);
    const entry = rates.get(key);
    if (!entry || entry.until < now) rates.set(key, { count: 1, until: now + 15 * 60000 });
    else if (++entry.count > limit) fail(429, '请求过于频繁，请 15 分钟后重试');
  }
  async function mutation(u: StoredUser, fn: () => Promise<unknown>) {
    const before = mutationLocks.get(u.id) || Promise.resolve();
    const next = before.catch(() => {}).then(fn);
    mutationLocks.set(u.id, next);
    try {
      return await next;
    } finally {
      resources?.invalidateStorage(u.id);
      if (mutationLocks.get(u.id) === next) mutationLocks.delete(u.id);
    }
  }
  async function used(u: StoredUser) {
    return (await measure(userDir(u))).size;
  }
  resources = createResources(config, codex, used);
  const pruneNames = new Set(['node_modules', '.git', '.venv', 'venv', '__pycache__', '.cache']);
  function selectedPaths(value: any[]) {
    if (!Array.isArray(value) || !value.length || value.length > 200)
      fail(400, '请选择 1–200 个文件或文件夹');
    return topPaths(value.map((rel) => relativePath(rel, false)));
  }
  function checkUploads(u: StoredUser, projectId: SQLOutputValue, rel: string) {
    const prefix = `${u.id}:${projectId}:`;
    for (const key of uploadLocks)
      if (key === prefix + rel || key.startsWith(prefix + rel + '/'))
        fail(409, '该路径下存在上传任务，请先完成或取消上传');
  }
  async function deleteEntries(u: StoredUser, entries: ProtocolRecord[]) {
    const results = [];
    for (const entry of entries) {
      try {
        const p = store.project(u, entry.projectId);
        checkUploads(u, p.id, entry.rel);
        await safePath(root(u, p), entry.rel);
        const current = await measure(root(u, p), entry.rel, true);
        if (entry.fingerprint && current.fingerprint !== entry.fingerprint)
          fail(409, '文件在扫描后发生变化，请重新查看大小并确认');
        await safeRemove(root(u, p), entry.rel);
        results.push({
          path: entry.path || entry.rel,
          projectId: p.id,
          rel: entry.rel,
          deleted: true,
          size: current.size,
        });
      } catch (caughtError) {
        const e = caughtError as AppError;
        results.push({
          path: entry.path || entry.rel,
          projectId: entry.projectId,
          rel: entry.rel,
          deleted: false,
          error: e.status ? e.message : '无法删除，请检查文件权限后重试',
        });
      }
    }
    // Deletion must still report its result if a physically full SQLite cannot audit.
    try {
      store.audit(u.id, 'file/bulk-delete');
    } catch {}
    return results;
  }
  cleanup = createCleanup({
    codex,
    resources,
    mutation,
    currentUser: (id: any) => store.user(id),
    remove: deleteEntries,
    async inventory(u: StoredUser) {
      const entries = [];
      for (const p of store.all('SELECT id,name FROM projects WHERE user_id=?', u.id)) {
        const tree = await walk(root(u, p), fileEntryLimit(u), '', { pruneNames });
        // Include root items and nested cache/build directories or large files.
        const candidates = tree.filter(
          (e) =>
            !e.path.includes('/') ||
            (e.type === 'directory' &&
              /^(node_modules|\.cache|dist|build|\.next|\.nuxt|coverage|__pycache__|\.venv|venv|tmp|temp|logs)$/i.test(
                e.name,
              )) ||
            (e.type === 'file' && e.size! >= 10 * MB),
        );
        for (const e of candidates.slice(0, Math.max(0, 600 - entries.length))) {
          const stats = await measure(root(u, p), e.path, true);
          entries.push({
            id: randomUUID(),
            projectId: p.id,
            rel: e.path,
            path: `${p.name}/${e.path}`,
            type: e.type,
            size: stats.size,
            fingerprint: stats.fingerprint,
          });
        }
        if (entries.length >= 600) break;
      }
      return entries.sort((a, b) => b.size - a.size);
    },
  });
  async function quota(u: StoredUser, extra: number) {
    const reserved = [...uploads.values()]
      .filter((x) => x.uid === u.id && !x.avatar)
      .reduce((n, x) => n + x.size, 0);
    const limit = storageLimit(u, config.quota);
    // Shrinking existing files remains possible while over quota.
    if (limit != null && extra > 0 && (await used(u)) + reserved + extra > limit)
      fail(413, '用户存储配额不足，请在文件管理器中强制删除不需要的文件，或使用 Codex 智能清理');
  }
  async function userDirs(u: StoredUser) {
    await fs.mkdir(path.join(userDir(u), 'projects'), { recursive: true });
    await fs.mkdir(path.join(userDir(u), 'codex'), { recursive: true });
    await fs.mkdir(uploadsDir(u), { recursive: true, mode: 0o700 });
  }
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use((req, res, next) => {
    res.set({
      'X-Robots-Tag': 'noindex, nofollow, noarchive',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': req.path.startsWith('/share/') ? 'no-referrer' : 'same-origin',
      'X-Frame-Options': 'DENY',
      'Cache-Control': 'no-store',
      'Content-Security-Policy':
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; connect-src 'self'; worker-src 'self' blob:; frame-ancestors 'none'; object-src 'none'; base-uri 'self'",
    });
    if (!allowedOrigin(req))
      return res.set('X-Workspace-Denial', 'origin').status(403).json({ error: '请求来源无效' });
    next();
  });
  // A failed login is itself a diagnostic result. Accept only write-only,
  // same-origin submissions without relying on a working login session.
  app.post(
    '/api/diagnostics/reports',
    (req, res, next) => {
      if (
        req.headers.origin !== new URL(config.publicUrl).origin ||
        req.get('X-Diagnostic-Report') !== 'save-confirmed'
      )
        return res.sendStatus(403);
      rate(req, 'diagnostic-report', 60);
      next();
    },
    express.json({ limit: '48kb', inflate: false }),
    (req, res) => {
      const payload = serializeReport(req.body, new URL(config.publicUrl).origin);
      if (!payload) return res.sendStatus(400);
      const hash = req.body.hash;
      const prior = store.get('SELECT report FROM diagnostic_reports WHERE hash=?', hash);
      if (prior) {
        if (prior.report !== payload) return res.sendStatus(409);
        return res.json({ hash, saved: true });
      }
      store.run(
        'INSERT INTO diagnostic_reports(hash,created,report) VALUES(?,?,?)',
        hash,
        Date.now(),
        payload,
      );
      store.run(
        'DELETE FROM diagnostic_reports WHERE rowid IN (SELECT rowid FROM diagnostic_reports ORDER BY created DESC,rowid DESC LIMIT -1 OFFSET 500)',
      );
      res.status(201).json({ hash, saved: true });
    },
  );
  app.use(express.json({ limit: '3mb' }));
  app.get('/api/health', (req, res) => {
    const busy =
      uploads.size ||
      mutationLocks.size ||
      titleJobs.size ||
      skins.busy() ||
      cleanup?.busy() ||
      turnChanges.busy() ||
      codex.updates?.installing ||
      codex.starting?.size ||
      [...codex.instances.values()].some(
        (i) => i.active?.size || i.terminals?.size || i.requests?.size || i.pending?.size,
      );
    res.json({
      status: 'ok',
      version: '1.0.0',
      revision: process.env.APP_REVISION || null,
      deploymentReady: !busy,
    });
  });
  app.get('/api/session', (req, res) => {
    const u = store.auth(req);
    res.json({
      user: u ? publicUser(u) : null,
      inviteRequired: !!config.inviteCode || !!store.get('SELECT id FROM users LIMIT 1'),
    });
  });
  async function login(res: Response, u: StoredUser) {
    const token = randomBytes(32).toString('hex'),
      csrf = randomBytes(24).toString('hex');
    store.run(
      'INSERT INTO sessions(hash,user_id,csrf,expires) VALUES(?,?,?,?)',
      digest(token),
      u!.id,
      csrf,
      Date.now() + 7 * 86400000,
    );
    res.setHeader('Set-Cookie', cookie(token));
    res.json({ user: publicUser({ ...u, csrf }) });
  }
  app.post('/api/register', async (req, res) => {
    rate(req, 'auth', 20);
    const { username, password, inviteCode } = req.body;
    if (typeof username !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_-]{2,31}$/.test(username))
      fail(400, '用户名需 3–32 位，以字母开头，可包含数字、下划线和连字符');
    if (typeof password !== 'string' || password.length < 10 || password.length > 128)
      fail(400, '密码需 10–128 个字符');
    const existingUsers = store.get('SELECT COUNT(*) AS n FROM users').n;
    const legacyInvite =
      config.inviteCode &&
      typeof inviteCode === 'string' &&
      timingSafeEqual(Buffer.from(digest(inviteCode)), Buffer.from(digest(config.inviteCode)));
    const invite =
      typeof inviteCode === 'string' &&
      store.get(
        'SELECT * FROM invites WHERE hash=? AND revoked=0 AND used_by IS NULL AND expires>?',
        digest(inviteCode),
        Date.now(),
      );
    if ((config.inviteCode || existingUsers) && !legacyInvite && !invite)
      fail(403, '邀请码无效、已使用或已过期');
    const normalized = username.toLowerCase();
    if (store.get('SELECT id FROM users WHERE username=?', normalized)) fail(409, '用户名已存在');
    const hash = await passwordHash(password);
    if (store.get('SELECT COUNT(*) AS n FROM users').n >= config.maxUsers)
      fail(403, '用户数量已达上限，请联系管理员');
    const u: StoredUser = {
      id: randomUUID(),
      username: normalized,
      password: hash,
      role: store.get('SELECT COUNT(*) AS n FROM users').n ? 'user' : 'superadmin',
      settings: JSON.stringify(defaultSettings),
    };
    store.db.exec('BEGIN IMMEDIATE');
    try {
      store.run(
        'INSERT INTO users(id,username,password,role,settings,created) VALUES(?,?,?,?,?,?)',
        u.id,
        u.username,
        u.password,
        u.role,
        u.settings,
        Date.now(),
      );
      if (
        invite &&
        !store.run(
          'UPDATE invites SET used_by=?,used_at=? WHERE id=? AND used_by IS NULL AND revoked=0 AND expires>?',
          u.id,
          Date.now(),
          invite.id,
          Date.now(),
        ).changes
      )
        fail(403, '邀请码已使用或已过期');
      store.db.exec('COMMIT');
    } catch (caughtError) {
      const e = caughtError as AppError;
      store.db.exec('ROLLBACK');
      if (e.code?.includes('SQLITE')) fail(409, '用户名已存在');
      throw e;
    }
    await userDirs(u);
    store.audit(u.id, 'register');
    await login(res, u);
  });
  const dummyHash = await passwordHash(randomUUID());
  app.post('/api/login', async (req, res) => {
    rate(req, 'auth', 20);
    const { username, password } = req.body;
    if (
      typeof username !== 'string' ||
      typeof password !== 'string' ||
      password.length > 128 ||
      username.length > 100
    )
      fail(400, '登录信息无效');
    const u = store.get<StoredUser>('SELECT * FROM users WHERE username=?', username.toLowerCase());
    if (!(await passwordMatches(password, u?.password || dummyHash)) || !u)
      fail(401, '用户名或密码不正确');
    store.audit(u.id, 'login');
    await login(res, u);
  });
  app.get('/api/share/:token/files/:file', (req, res) =>
    sendSharedFile(
      config,
      store,
      res,
      req.params.token,
      req.params.file,
      req.query.download === '1',
    ),
  );
  app.get('/api/share/:token', (req, res) => {
    const row = store.get('SELECT snapshot FROM thread_shares WHERE token=?', req.params.token);
    if (!row) fail(404, '分享不存在或已取消');
    res.type('json').send(row.snapshot);
  });
  app.use('/api', (req, res, next) => {
    const authenticated = store.auth(req);
    if (!authenticated) return res.status(401).json({ error: '请先登录' });
    req.user = authenticated;
    if (config.changingUsers.has(req.user.id))
      return res.status(409).json({ error: '账号权限正在更新，请重新登录' });
    if (!['GET', 'HEAD'].includes(req.method) && req.headers['x-csrf-token'] !== req.user.csrf)
      return res
        .set('X-Workspace-Denial', 'csrf')
        .status(403)
        .json({ error: '安全令牌失效，请刷新页面' });
    next();
  });
  const notifications = workspaceRoutes(app, store, (uid) => {
    for (const id of uid ? [uid] : clients.keys()) {
      const snapshot = notifications.snapshot(id);
      for (const ws of clients.get(id) || []) send(ws, { type: 'site/notifications', snapshot });
    }
  });
  app.get('/api/codex/version', async (req, res) => res.json(await codex.updates.status()));
  app.post('/api/codex/version/check', async (req, res) => {
    if (req.user.role !== 'superadmin') fail(403, '只有超级管理员可以检查 Codex 更新');
    rate(req, 'codex-version-check', 30);
    res.json(await codex.updates.check());
  });
  app.post('/api/codex/version/install', async (req, res) => {
    if (req.user.role !== 'superadmin') fail(403, '只有超级管理员可以更新 Codex');
    const status = await codex.updates.install(req.body?.version);
    store.audit(req.user.id, `codex_update_requested:${status.latestVersion}`);
    res.status(202).json(status);
  });
  app.post('/api/logout', (req, res) => {
    store.run('DELETE FROM sessions WHERE hash=?', req.user.session_hash!);
    for (const ws of clients.get(req.user.id) || [])
      if (ws.sessionHash === req.user.session_hash) ws.close(4001, '已退出登录');
    res.setHeader('Set-Cookie', 'sv_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0');
    res.json({ ok: true });
  });
  app.get('/api/avatar', (req, res) => {
    const avatar = store.get('SELECT image FROM user_avatars WHERE user_id=?', req.user.id);
    if (!avatar) fail(404, '尚未设置头像');
    res.type('png').send(Buffer.from(avatar.image));
  });
  skins.routes(app, mutation);
  app.delete('/api/avatar', (req, res) => {
    store.run('DELETE FROM user_avatars WHERE user_id=?', req.user.id);
    res.json(avatarUpdated(req.user));
  });
  app.post('/api/password', async (req, res) => {
    rate(req, 'password', 10);
    const { oldPassword, newPassword } = req.body;
    if (
      typeof oldPassword !== 'string' ||
      oldPassword.length > 128 ||
      typeof newPassword !== 'string' ||
      newPassword.length < 10 ||
      newPassword.length > 128
    )
      fail(400, '密码无效');
    if (!(await passwordMatches(oldPassword, req.user.password))) fail(400, '原密码不正确');
    store.run(
      'UPDATE users SET password=? WHERE id=?',
      await passwordHash(newPassword),
      req.user.id,
    );
    store.run('DELETE FROM sessions WHERE user_id=?', req.user.id);
    for (const ws of clients.get(req.user.id) || []) ws.close(4001, '密码已修改');
    store.audit(req.user.id, 'password/change');
    await login(res, store.user(req.user.id)!);
  });
  app.use('/api/threads/:id', (req, _res, next) => {
    if (
      deletingProjects.size &&
      deletingProjects.has(store.thread(req.user, req.params.id).project_id)
    )
      fail(409, '项目正在删除');
    next();
  });
  app.get('/api/projects', (req, res) =>
    res.json(
      store.all(
        'SELECT id,name,created FROM projects WHERE user_id=? ORDER BY created DESC',
        req.user.id,
      ),
    ),
  );
  app.post('/api/projects', async (req, res) => {
    const name = req.body.name?.trim();
    if (!name || name.length > 80) fail(400, '项目名称需 1–80 个字符');
    if (store.get('SELECT COUNT(*) AS n FROM projects WHERE user_id=?', req.user.id).n >= 50)
      fail(400, '项目数已达上限');
    const p = { id: randomUUID(), name, created: Date.now() };
    await fs.mkdir(root(req.user, p), { recursive: true });
    store.run(
      'INSERT INTO projects(id,user_id,name,created) VALUES(?,?,?,?)',
      p.id,
      req.user.id,
      p.name,
      p.created,
    );
    store.audit(req.user.id, 'project/create');
    res.status(201).json(p);
  });
  app.patch('/api/projects/:id', (req, res) => {
    store.project(req.user, req.params.id);
    const name = req.body.name?.trim();
    if (!name || name.length > 80) fail(400, '项目名称无效');
    store.run(
      'UPDATE projects SET name=? WHERE id=? AND user_id=?',
      name,
      req.params.id,
      req.user.id,
    );
    res.json({ ok: true });
  });
  app.delete('/api/projects/:id', async (req, res) => {
    const u = req.user;
    rate(req, 'project-delete', 10);
    const p = store.project(u, req.params.id);
    const password = req.body?.password;
    if (
      typeof password !== 'string' ||
      !password ||
      password.length > 128 ||
      !(await passwordMatches(password, u.password))
    )
      fail(403, '账户密码不正确');
    await mutation(u, async () => {
      if (store.auth(req)?.password !== u.password) fail(403, '登录状态已变更，请重新登录');
      store.project(u, p.id);
      const threads = store.all<{ id: string }>(
        'SELECT id FROM threads WHERE user_id=? AND project_id=?',
        u.id,
        p.id,
      );
      const ids = new Set(threads.map((t) => t.id));
      if (
        [...uploads.values()].some(
          (item) =>
            item.uid === u.id && (item.project?.id === p.id || item.thread?.project_id === p.id),
        )
      )
        fail(409, '请先完成或取消该项目的上传任务');
      if (
        [...(clients.get(u.id) ?? [])].some(
          (ws) => ws.terminal?.projectId === p.id && !ws.terminal.stream.destroyed,
        )
      )
        fail(409, '请先关闭该项目的终端');
      if (
        turnActivity.active(u.id).some((t) => ids.has(t.threadId)) ||
        threads.some((t) => titleJobs.has(t.id)) ||
        turnChanges.busy(u.id, ids)
      )
        fail(409, '项目中有对话正在处理，请稍后重试');
      deletingProjects.add(p.id);
      try {
        const attachments = store.all<{ id: string }>(
          'SELECT a.id FROM attachments a JOIN threads t ON t.id=a.thread_id WHERE t.project_id=? AND t.user_id=? AND a.user_id=?',
          p.id,
          u.id,
          u.id,
        );
        if (threads.some(({ id }) => !/^[a-zA-Z0-9_-]+$/.test(id))) fail(400, '对话标识无效');
        // Keep the ownership records until all external cleanup succeeds so retries
        // can finish a partially completed deletion, including archived threads.
        for (const { id } of threads) {
          try {
            await codex.call(u, 'thread/delete', { threadId: id });
          } catch (error) {
            if (
              !(error instanceof Error && error.message === 'no rollout found for thread id ' + id)
            )
              fail(502, '未能清除全部 Codex 对话，请稍后重试');
          }
          codex.instances.get(u.id)?.loaded?.delete(id);
          asyncInputs.get(u.id)?.observe({ method: 'thread/deleted', params: { threadId: id } });
        }
        const remove = async (rel: string) => {
          try {
            await safeRemove(userDir(u), rel);
          } catch (error) {
            if ((error as AppError).status !== 404 && (error as AppError).code !== 'ENOENT')
              throw error;
          }
        };
        for (const { id } of attachments) await remove('codex/chat-attachments/' + id);
        for (const { id } of threads) {
          await remove('codex/generated_images/' + id);
        }
        turnChanges.forget(root(u, p));
        await remove('projects/' + p.id);
        store.db.exec('BEGIN IMMEDIATE');
        try {
          for (const { id } of threads) {
            store.run('DELETE FROM events WHERE user_id=? AND thread_id=?', u.id, id);
            store.run('DELETE FROM attachments WHERE user_id=? AND thread_id=?', u.id, id);
          }
          store.run('DELETE FROM threads WHERE user_id=? AND project_id=?', u.id, p.id);
          store.run('DELETE FROM projects WHERE user_id=? AND id=?', u.id, p.id);
          store.audit(u.id, 'project/delete');
          store.db.exec('COMMIT');
        } catch (error) {
          store.db.exec('ROLLBACK');
          throw error;
        }
        await cleanShares(config, store, u.username);
        const deleted = { projectId: p.id, threadIds: [...ids] };
        for (const ws of clients.get(u.id) || []) send(ws, { type: 'project/deleted', ...deleted });
        res.json(deleted);
      } finally {
        deletingProjects.delete(p.id);
      }
    });
  });
  app.post('/api/projects/:id/warm', (req, res) => {
    rate(req, 'snapshot-warm', 30);
    const p = store.project(req.user, req.params.id);
    turnChanges.warm(req.user, root(req.user, p));
    res.json({ ok: true });
  });
  app.get('/api/projects/:id/files', async (req, res) => {
    const p = store.project(req.user, req.params.id),
      start = relativePath((req.query.path as string) || ''),
      shallow = req.query.depth === '1',
      excludeHidden = req.query.excludeHidden === 'true';
    if (excludeHidden && start.split('/').some((part) => part.startsWith('.'))) return res.json([]);
    const entries = await walk(root(req.user, p), fileEntryLimit(req.user), start, {
      pruneNames,
      shallow,
      filter: excludeHidden
        ? (name: string, directory: any) => !directory || !path.basename(name).startsWith('.')
        : undefined,
    });
    res.json(
      entries.map((e) => ({
        ...e,
        path: start ? `${start}/${e.path}` : e.path,
        lazy: e.type === 'directory' && (shallow || pruneNames.has(e.name)),
      })),
    );
  });
  app.post('/api/projects/:id/size', async (req, res) => {
    const p = store.project(req.user, req.params.id),
      paths = selectedPaths(req.body.paths),
      entries = [];
    for (const rel of paths) {
      await safePath(root(req.user, p), rel);
      entries.push({ path: rel, ...(await measure(root(req.user, p), rel, true)) });
    }
    res.json({ entries, size: entries.reduce((total, entry) => total + entry.size, 0) });
  });
  app.post('/api/projects/:id/delete', async (req, res) =>
    mutation(req.user, async () => {
      const p = store.project(req.user, req.params.id),
        paths = selectedPaths(req.body.paths);
      const results = await deleteEntries(
        req.user,
        paths.map((rel) => ({ projectId: p.id, rel, fingerprint: req.body.fingerprints?.[rel] })),
      );
      res.json({ results });
    }),
  );
  app.get('/api/projects/:id/image', async (req, res) => {
    const p = store.project(req.user, req.params.id);
    await serveFileImage(res, root(req.user, p), relativePath(req.query.path as string, false));
  });
  app.get('/api/projects/:id/file', async (req, res) => {
    const p = store.project(req.user, req.params.id),
      rel = relativePath(req.query.path as string, false);
    const { handle, stat } = await openSafe(root(req.user, p), rel);
    try {
      const mime = await fileImageMime(handle, rel);
      if (mime)
        return res.json({
          kind: 'image',
          mime,
          size: stat.size,
          modified: stat.mtimeMs,
          url: `/api/projects/${p.id}/image?path=${encodeURIComponent(rel)}`,
        });
      if (stat.size > 2 * MB) fail(413, '编辑器支持 2 MB 以内的文本文件，请下载查看');
      const data = await handle.readFile();
      if (data.includes(0)) fail(415, '二进制文件，请使用下载功能');
      res.json({
        content: data.toString('utf8'),
        etag: createHash('sha256').update(data).digest('hex'),
      });
    } finally {
      await handle.close();
    }
  });
  app.put('/api/projects/:id/file', async (req, res) =>
    mutation(req.user, async () => {
      const p = store.project(req.user, req.params.id),
        rel = relativePath(req.body.path, false),
        content = req.body.content;
      if (typeof content !== 'string' || Buffer.byteLength(content) > 2 * MB)
        fail(413, '文本文件超过编辑器大小限制');
      let previous = 0;
      try {
        const target = await safePath(root(req.user, p), rel);
        previous = (await fs.stat(target)).size;
        if (!req.body.etag || (await etag(root(req.user, p), rel)) !== req.body.etag)
          fail(409, '文件已被 Codex 或其他窗口修改，请重新打开后保存');
      } catch (caughtError) {
        const e = caughtError as AppError;
        if (e.status !== 404) throw e;
        if (req.body.etag) fail(409, '文件已被删除，请重新打开');
      }
      if (uploadLocks.has(`${req.user.id}:${p.id}:${rel}`)) fail(409, '该文件正在上传');
      await quota(req.user, Buffer.byteLength(content) - previous);
      await userDirs(req.user);
      await atomicWrite(root(req.user, p), rel, content, uploadsDir(req.user));
      res.json({ etag: createHash('sha256').update(content).digest('hex') });
    }),
  );
  app.post('/api/projects/:id/directory', async (req, res) =>
    mutation(req.user, async () => {
      const p = store.project(req.user, req.params.id),
        rel = relativePath(req.body.path, false);
      await makeParents(root(req.user, p), `${rel}/placeholder`);
      res.status(201).json({ ok: true });
    }),
  );
  app.patch('/api/projects/:id/file', async (req, res) =>
    mutation(req.user, async () => {
      const p = store.project(req.user, req.params.id),
        from = relativePath(req.body.from, false),
        to = relativePath(req.body.to, false);
      const prefix = `${req.user.id}:${p.id}:`;
      for (const key of uploadLocks)
        if (key.startsWith(prefix + from) || key.startsWith(prefix + to))
          fail(409, '该路径下存在上传任务');
      const source = await safePath(root(req.user, p), from),
        target = await safePath(root(req.user, p), to, { missing: true });
      try {
        await fs.lstat(target);
        fail(409, '目标路径已存在');
      } catch (caughtError) {
        const e = caughtError as AppError;
        if (e.code !== 'ENOENT') throw e;
      }
      await safeRename(root(req.user, p), from, to);
      res.json({ ok: true });
    }),
  );
  app.delete('/api/projects/:id/file', async (req, res) =>
    mutation(req.user, async () => {
      const p = store.project(req.user, req.params.id),
        rel = relativePath(req.body.path, false),
        target = await safePath(root(req.user, p), rel);
      for (const key of uploadLocks)
        if (
          key === `${req.user.id}:${p.id}:${rel}` ||
          key.startsWith(`${req.user.id}:${p.id}:${rel}/`)
        )
          fail(409, '该路径下存在上传任务');
      await safeRemove(root(req.user, p), rel);
      try {
        store.audit(req.user.id, 'file/delete');
      } catch {}
      res.json({ ok: true });
    }),
  );
  app.get('/api/projects/:id/download', async (req, res) => {
    const p = store.project(req.user, req.params.id),
      rel = relativePath((req.query.path as string) || '');
    const projectRoot = root(req.user, p),
      target = await safePath(projectRoot, rel),
      st = await fs.lstat(target);
    if (st.isFile()) return downloadFile(res, projectRoot, rel);
    const entries = await walk(projectRoot, fileEntryLimit(req.user), rel);
    const filename = (rel ? path.basename(rel) : p.name).replace(/[\r\n"\\]/g, '_');
    res.setHeader('Content-Disposition', attachmentHeader(filename + '.zip'));
    {
      res.type('application/zip');
      const archive = archiver('zip', { zlib: { level: 3 } });
      archive.on('error', () => res.destroy());
      res.on('close', () => archive.abort());
      archive.pipe(res);
      for (const entry of entries) {
        const fullRel = entry.source || (rel ? `${rel}/${entry.path}` : entry.path);
        if (entry.type === 'directory') archive.append('', { name: `${entry.path}/` });
        else
          archive.append(
            Readable.from(
              (async function* () {
                const { handle } = await openSafe(projectRoot, fullRel);
                try {
                  for await (const chunk of handle.createReadStream()) yield chunk;
                } finally {
                  await handle.close().catch(() => {});
                }
              })(),
            ),
            { name: entry.path },
          );
      }
      await archive.finalize();
    }
  });
  app.post('/api/projects/:id/download', async (req, res) => {
    const p = store.project(req.user, req.params.id),
      paths = selectedPaths(req.body.paths);
    await downloadSelected(res, root(req.user, p), paths, `${p.name}-selected.zip`, {
      maxEntries: fileEntryLimit(req.user),
    });
  });
  app.get('/api/threads/:id/download', async (req, res) => {
    const thread = store.thread(req.user, req.params.id);
    const { root, rel } = mediaLocation(config, req.user, thread, req.query.path as string);
    return downloadFile(res, root, rel);
  });
  app.get('/api/threads', (req, res) => {
    const active = new Map(
      turnActivity.active(req.user.id).map((entry) => [entry.threadId, entry.turn]),
    );
    res.json(
      store
        .all(
          `SELECT t.*,
             (SELECT MIN(started_at) FROM turn_activity WHERE thread_id=t.id) AS firstTurnAt,
             (SELECT MAX(started_at) FROM turn_activity WHERE thread_id=t.id) AS lastTurnAt
           FROM threads t WHERE t.user_id=? AND t.archived=0 ORDER BY t.pinned DESC, t.created DESC`,
          req.user.id,
        )
        .map((thread) => ({
          ...thread,
          favorite: Boolean(thread.favorite),
          pinned: Boolean(thread.pinned),
          activeTurn: active.get(thread.id) || null,
        })),
    );
  });
  app.post('/api/threads', async (req, res) =>
    mutation(req.user, async () => {
      const p = store.project(req.user, req.body.projectId),
        s = settings(JSON.parse(req.user.settings));
      const result = await codex.call(req.user, 'thread/start', {
        cwd: projectCwd(config, req.user, p.id),
        ...threadSettings(s),
      });
      const t = {
        id: result.thread.id,
        user_id: req.user.id,
        project_id: p.id,
        title: req.body.title?.slice(0, 100) || '新对话',
        created: Date.now(),
        archived: 0,
        favorite: false,
        pinned: false,
      };
      store.run(
        "INSERT INTO threads(id,user_id,project_id,title,created,title_state) VALUES(?,?,?,?,?,'pending')",
        t.id,
        t.user_id,
        t.project_id,
        t.title,
        t.created,
      );
      codex.instances.get(req.user.id)?.loaded.add(t.id);
      res.status(201).json(t);
    }),
  );
  app.get('/api/threads/:id', async (req, res) => {
    const t = store.thread(req.user, req.params.id),
      s = settings(JSON.parse(req.user.settings));
    const limit = req.query.limit == null ? recentTurnLimit : Number(req.query.limit),
      cursor = req.query.cursor as string;
    if (!Number.isInteger(limit) || limit < 1 || limit > 32) fail(400, '对话分页大小无效');
    if (cursor != null && (typeof cursor !== 'string' || !cursor.length || cursor.length > 4096))
      fail(400, '对话分页游标无效');
    await codex.resume(req.user, t, threadSettings(s));
    const [result, page] = await Promise.all([
      cursor
        ? { thread: { id: t.id } }
        : codex.call(req.user, 'thread/read', { threadId: t.id, includeTurns: false }),
      codex.call(req.user, 'thread/turns/list', {
        threadId: t.id,
        limit,
        sortDirection: 'desc',
        itemsView: 'full',
        ...(cursor ? { cursor } : {}),
      }),
    ]);
    if (result.thread.name && t.title_state !== 'manual')
      setTitle(req.user.id, t.id, result.thread.name);
    const turns = [...page.data].reverse().map((turn) => decorateTurn(req.user.id, t.id, turn));
    res.json({
      ...result,
      editDraft: editDraft(req.user.id, t.id),
      nextCursor: page.nextCursor || null,
      thread: {
        ...result.thread,
        title: store.thread(req.user, t.id).title,
        tokenUsage: t.token_usage ? JSON.parse(t.token_usage) : result.thread.tokenUsage,
        turns,
      },
    });
    if (
      !cursor &&
      t.title_state === 'pending' &&
      turns.some((turn: ProtocolRecord) => turn.status === 'completed')
    )
      void autoTitle(req.user.id, t.id);
  });
  app.get('/api/threads/:id/turns/:turnId/changes', async (req, res) => {
    const thread = store.thread(req.user, req.params.id);
    let details = turnChanges.details(thread, req.params.turnId);
    if (!details) {
      await codex.resume(req.user, thread, threadSettings(settings(JSON.parse(req.user.settings))));
      const result = await codex.call(req.user, 'thread/read', {
        threadId: thread.id,
        includeTurns: true,
      });
      const turn = result.thread.turns?.find((turn: any) => turn.id === req.params.turnId);
      if (!turn) fail(404, '本轮变更不存在');
      const files = historicalChanges(turn, changeRoots(req.user, thread)).filter(
        (file) => !generatedChangePath(file.path),
      );
      details = {
        ...changesSummary(files, {
          status: turn.status,
          source: 'history',
          warning: '此历史轮次仅保留操作补丁，行数为已记录的修改操作总计。',
        }),
        files,
      };
    }
    if ((req.query.path as string) != null) {
      const selected = relativePath(req.query.path as string, false),
        files = details.files.filter((file: any) => file.path === selected);
      details = { ...details, ...changesSummary(files, details), files };
    }
    res.json(details);
  });
  const sendImage = (
    req: Request,
    res: Response<any, Record<string, any>, number>,
    image: ProtocolRecord,
  ) => {
    res.type(image.mime);
    if (req.query.download === '1') res.attachment(`generated-image.${image.mime.split('/')[1]}`);
    res.send(image.data);
  };
  app.get('/api/threads/:id/turns/:turnId/images/:itemId', async (req, res) => {
    const t = store.thread(req.user, req.params.id);
    const result = await codex.call(req.user, 'thread/read', {
      threadId: t.id,
      includeTurns: true,
    });
    const item = result.thread.turns
      ?.find((turn: any) => turn.id === req.params.turnId)
      ?.items?.find(
        (item: any) => item.id === req.params.itemId && item.type === 'imageGeneration',
      );
    if (!item) fail(404, '生成图片不存在');
    let image = imageResult(item.result);
    if (!image && item.savedPath) image = await readMedia(config, req.user, t, item.savedPath);
    if (!image) fail(404, 'Codex 没有返回可读取的图片');
    sendImage(req, res, image);
  });
  app.get('/api/threads/:id/media', async (req, res) => {
    const t = store.thread(req.user, req.params.id);
    sendImage(req, res, await readMedia(config, req.user, t, req.query.path as string));
  });
  // The empty key is reserved for whole conversations.
  const shareLink = (id: string, turnId: string) =>
    store.get<ShareLink | undefined>(
      'SELECT token,updated FROM thread_shares WHERE thread_id=? AND turn_id=?',
      id,
      turnId,
    );
  app.get('/api/threads/:id/share{/answers/:turnId}', (req, res) => {
    res.json(shareLink(store.thread(req.user, req.params.id).id, req.params.turnId ?? '') ?? null);
  });
  app.delete('/api/threads/:id/share{/answers/:turnId}', async (req, res) =>
    mutation(req.user, async () => {
      store.run(
        'DELETE FROM thread_shares WHERE thread_id=? AND turn_id=?',
        store.thread(req.user, req.params.id).id,
        req.params.turnId ?? '',
      );
      await cleanShares(config, store, req.user.username);
      res.json(null);
    }),
  );
  app.put('/api/threads/:id/share{/answers/:turnId}', async (req, res) =>
    mutation(req.user, async () => {
      const user = req.user,
        t = store.thread(user, req.params.id);
      if (t.archived) fail(409, '已归档的对话无法分享');
      const turnId = req.params.turnId ?? '';
      const previous = shareLink(t.id, turnId);
      await codex.resume(user, t, threadSettings(settings(JSON.parse(user.settings))));
      const result = await codex.call(user, 'thread/read', { threadId: t.id, includeTurns: true });
      const { messages, list, total, review } = await prepareShare(
        config,
        user,
        t,
        result.thread.turns,
        (turn, item) => decorateItem(user.id, t.id, turn.id, item) as ChatItem,
        turnId,
      );
      if ((list.length || review.missing.length) && req.body?.review !== review.review)
        return res.json(review);
      const link = {
        token: previous?.token ?? randomBytes(24).toString('base64url'),
        updated: Date.now(),
      };
      const snapshot = JSON.stringify({
        title: turnId ? 'Codex 的回答' : t.title,
        scope: turnId ? 'answer' : 'thread',
        updated: link.updated,
        messages,
      });
      if (Buffer.byteLength(snapshot) > 8 * MB) fail(413, '对话文本超过 8 MB，无法分享');
      const folder = randomUUID();
      try {
        if (list.length) {
          await quota(user, total);
          // Reserve cleanup before writing. A crash cannot leave an untracked public bundle.
          store.run('INSERT INTO share_cleanup VALUES(?,?)', folder, user.username);
          await saveBundle(config, user, list, folder);
        }
        if (store.thread(user, t.id).archived) fail(409, '对话已归档');
        store.db.exec('BEGIN IMMEDIATE');
        try {
          store.run('DELETE FROM thread_shares WHERE thread_id=? AND turn_id=?', t.id, turnId);
          store.run(
            'INSERT INTO thread_shares(thread_id,turn_id,token,updated,snapshot) VALUES(?,?,?,?,?)',
            t.id,
            turnId,
            link.token,
            link.updated,
            snapshot,
          );
          if (list.length) {
            const manifest = list.map(({ file, mime }) => ({ id: file.id, name: file.name, mime }));
            store.run(
              'INSERT INTO share_bundles VALUES(?,?,?,?)',
              link.token,
              folder,
              user.username,
              JSON.stringify(manifest),
            );
            store.run('DELETE FROM share_cleanup WHERE folder=?', folder);
          }
          store.db.exec('COMMIT');
        } catch (error) {
          store.db.exec('ROLLBACK');
          throw error;
        }
      } finally {
        await cleanShares(config, store, user.username);
      }
      res.json(link);
    }),
  );
  app.put('/api/threads/:id/pinned', (req, res) => {
    const t = store.thread(req.user, req.params.id);
    const pinned = req.body?.pinned;
    if (typeof pinned !== 'boolean') fail(400, '置顶状态无效');
    store.run(
      'UPDATE threads SET pinned=? WHERE id=? AND user_id=?',
      Number(pinned),
      t.id,
      req.user.id,
    );
    res.json({ pinned });
  });
  app.put('/api/threads/:id/favorite', (req, res) => {
    const t = store.thread(req.user, req.params.id);
    const favorite = req.body?.favorite;
    if (typeof favorite !== 'boolean') fail(400, '收藏状态无效');
    store.run(
      'UPDATE threads SET favorite=? WHERE id=? AND user_id=?',
      Number(favorite),
      t.id,
      req.user.id,
    );
    res.json({ favorite });
  });
  app.patch('/api/threads/:id', async (req, res) => {
    store.thread(req.user, req.params.id);
    const title = req.body.title?.trim();
    if (!title || title.length > 100) fail(400, '对话标题无效');
    store.run(
      "UPDATE threads SET title=?,title_state='manual' WHERE id=? AND user_id=?",
      title,
      req.params.id,
      req.user.id,
    );
    await codex
      .call(req.user, 'thread/name/set', { threadId: req.params.id, name: title })
      .catch(() => {});
    emit(req.user.id, {
      method: 'thread/title/updated',
      params: { threadId: req.params.id, title },
    });
    res.json({ ok: true });
  });
  function getAttachment(user: StoredUser, id: string) {
    const item = store.get('SELECT * FROM attachments WHERE id=? AND user_id=?', id, user.id);
    if (!item) fail(404, '附件不存在');
    store.thread(user, item.thread_id);
    return item;
  }
  app.get('/api/attachments/:id/preview', async (req, res) => {
    const item = getAttachment(req.user, req.params.id),
      { handle, stat } = await openSafe(attachmentRoot(config, req.user), attachmentRel(item));
    try {
      if (item.mime.startsWith('image/'))
        return res.json({ ...attachmentPublic(item), kind: 'image' });
      if (stat.size > 2 * MB) return res.json({ ...attachmentPublic(item), kind: 'download' });
      const data = await handle.readFile();
      let text;
      try {
        if (data.includes(0)) throw new Error();
        text = new TextDecoder('utf-8', { fatal: true }).decode(data);
      } catch {
        return res.json({ ...attachmentPublic(item), kind: 'download' });
      }
      res.json({ ...attachmentPublic(item), kind: 'text', text });
    } finally {
      await handle.close();
    }
  });
  app.get('/api/attachments/:id/content', async (req, res) => {
    const item = getAttachment(req.user, req.params.id),
      { handle } = await openSafe(attachmentRoot(config, req.user), attachmentRel(item));
    res.setHeader('Content-Type', item.mime);
    res.setHeader(
      'Content-Disposition',
      `${item.mime.startsWith('image/') && !req.query.download ? 'inline' : 'attachment'}; filename="attachment"; filename*=UTF-8''${encodeURIComponent(item.name)}`,
    );
    const stream = handle.createReadStream();
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  });
  app.delete('/api/attachments/:id', async (req, res) =>
    mutation(req.user, async () => {
      const item = getAttachment(req.user, req.params.id);
      if (item.turn_id || [...attachmentSends.values()].some((ids) => ids.includes(item.id)))
        fail(409, '已发送或正在发送的附件不能删除');
      await safeRemove(attachmentRoot(config, req.user), item.id);
      store.run('DELETE FROM attachments WHERE id=?', item.id);
      res.json({ ok: true });
    }),
  );
  app.post('/api/threads/:id/archive', async (req, res) => {
    const t = store.thread(req.user, req.params.id);
    await codex.call(req.user, 'thread/archive', { threadId: t.id });
    store.run('UPDATE threads SET archived=1 WHERE id=?', t.id);
    res.json({ ok: true });
  });
  app.put('/api/settings', async (req, res) =>
    mutation(req.user, async () => {
      const s = settings(req.body),
        previous = settings(JSON.parse(store.user(req.user.id)!.settings));
      executionTarget({ ...req.user, settings: JSON.stringify(s) });
      if (
        s.executionTarget === 'server' &&
        (!config.enableHostExecution || !s.networkAccess || s.sandbox !== 'dangerFullAccess')
      )
        fail(400, '服务器模式需要已配置服务器通道、允许网络和完整文件权限');
      if (!config.nestedSandbox && s.sandbox !== 'dangerFullAccess')
        fail(400, '本服务器使用独立 Docker 容器隔离，尚不支持 Codex 内层文件沙箱');
      if (
        s.networkAccess !== previous.networkAccess ||
        s.executionTarget !== previous.executionTarget
      ) {
        const inst = codex.instances.get(req.user.id);
        if (inst?.requests.size || inst?.pending.size || inst?.active.size || inst?.terminals.size)
          fail(409, '切换执行环境或网络权限前请先停止任务并关闭终端');
        config.changingUsers.add(req.user.id);
        try {
          await (codex.revoke ? codex.revoke(req.user) : codex.restart(req.user));
        } finally {
          config.changingUsers.delete(req.user.id);
        }
      }
      store.run('UPDATE users SET settings=? WHERE id=?', JSON.stringify(s), req.user.id);
      store.audit(req.user.id, `settings/execution/${s.executionTarget}`);
      res.json(s);
    }),
  );
  app.get('/api/config', async (req, res) => {
    await codex.ensure(req.user);
    await codex.prepareHome?.(req.user);
    res.json({
      toml: await fs.readFile(path.join(userDir(req.user), 'codex', 'config.toml'), 'utf8'),
    });
  });
  app.put('/api/config', async (req, res) => {
    if (typeof req.body.toml !== 'string' || req.body.toml.length > 128000)
      fail(400, '配置文件无效');
    try {
      TOML.parse(req.body.toml);
    } catch (caughtError) {
      const e = caughtError as AppError;
      fail(400, `TOML 格式错误：${e.message}`);
    }
    const inst = codex.instances.get(req.user.id);
    if (inst?.requests.size || inst?.pending.size || inst?.active.size || inst?.terminals.size)
      fail(409, '请先停止当前任务并关闭终端后修改配置');
    await userDirs(req.user);
    await codex.prepareHome?.(req.user);
    await atomicWrite(
      path.join(userDir(req.user), 'codex'),
      'config.toml',
      req.body.toml,
      uploadsDir(req.user),
    );
    await codex.restart(req.user);
    store.audit(req.user.id, 'codex/config');
    res.json({ ok: true });
  });
  app.get('/api/usage', async (req, res) =>
    res.json({
      used: await used(req.user),
      quota: storageLimit(req.user, config.quota),
      maxFile: config.maxFile,
    }),
  );
  app.post('/api/storage/scan', async (req, res) => res.json(await cleanup.scan(req.user)));
  app.get('/api/storage/jobs/:id', (req, res) => res.json(cleanup.read(req.user, req.params.id)));
  app.post('/api/storage/jobs/:id/confirm', (req, res) =>
    res.json(cleanup.confirm(req.user, req.params.id, req.body.ids)),
  );
  app.get('/api/dashboard', async (req, res) => res.json(await resources.read(req.user)));
  app.get('/api/codex-usage', async (req, res) => res.json(await resources.readCodex(req.user)));
  app.get('/api/admin/users', (req, res) => {
    if (!isAdministrator(req.user)) fail(403, '需要管理员权限');
    res.json(store.all('SELECT id,username,role,created FROM users ORDER BY created'));
  });
  app.get('/api/admin/audit', (req, res) => {
    if (!isAdministrator(req.user)) fail(403, '需要管理员权限');
    res.json(
      store.all(
        'SELECT a.action,a.created,u.username FROM audit a LEFT JOIN users u ON u.id=a.user_id ORDER BY a.id DESC LIMIT 100',
      ),
    );
  });
  const requireOwner = (u: StoredUser) => {
    if (store.user(u.id)?.role !== 'superadmin') fail(403, '只有超级管理员可以管理邀请码');
  };
  app.get('/api/admin/invites', (req, res) => {
    requireOwner(req.user);
    res.json(
      store.all(
        'SELECT i.id,i.label,i.created,i.expires,i.revoked,i.used_at,u.username AS usedBy,c.username AS createdBy FROM invites i LEFT JOIN users u ON u.id=i.used_by JOIN users c ON c.id=i.created_by ORDER BY i.created DESC LIMIT 200',
      ),
    );
  });
  app.post('/api/admin/invites', (req, res) => {
    requireOwner(req.user);
    rate(req, 'invite', 50);
    const label = typeof req.body.label === 'string' ? req.body.label.trim().slice(0, 80) : '',
      days = req.body.days ?? 7;
    if (!Number.isInteger(days) || days < 1 || days > 90) fail(400, '有效期需 1–90 天');
    const code = randomBytes(24).toString('base64url'),
      id = randomUUID(),
      created = Date.now(),
      expires = created + days * 86400000;
    store.run(
      'INSERT INTO invites(id,hash,label,created_by,created,expires) VALUES(?,?,?,?,?,?)',
      id,
      digest(code),
      label,
      req.user.id,
      created,
      expires,
    );
    store.audit(req.user.id, `invite/create/${id}`);
    res.status(201).json({ id, code, label, created, expires });
  });
  app.delete('/api/admin/invites/:id', (req, res) => {
    requireOwner(req.user);
    store.run('UPDATE invites SET revoked=1 WHERE id=? AND used_by IS NULL', req.params.id);
    store.audit(req.user.id, `invite/revoke/${req.params.id}`);
    res.json({ ok: true });
  });
  let roleChange = Promise.resolve();
  app.patch('/api/admin/users/:id/role', async (req, res) => {
    const previous = roleChange;
    let release;
    roleChange = new Promise((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      if (store.user(req.user.id)?.role !== 'superadmin') fail(403, '只有超级管理员可以修改角色');
      const target = store.user(req.params.id),
        role = req.body.role;
      if (!target) fail(404, '用户不存在');
      if (!ROLES.includes(role)) fail(400, '角色无效');
      if (target!.role === role) return res.json({ ok: true });
      if (
        target!.role === 'superadmin' &&
        role !== 'superadmin' &&
        store.get("SELECT COUNT(*) AS n FROM users WHERE role='superadmin'").n <= 1
      )
        fail(409, '必须保留至少一名超级管理员');
      config.changingUsers.add(target!.id);
      try {
        // Close sessions before stopping the old backend, including active terminals.
        store.run('DELETE FROM sessions WHERE user_id=?', target!.id);
        for (const ws of clients.get(target!.id) || []) {
          ws.terminal?.close();
          ws.close(4001, '角色已更新，请重新登录');
        }
        await (codex.revoke ? codex.revoke(target) : codex.restart(target));
        store.run(
          'UPDATE users SET role=?,settings=? WHERE id=?',
          role,
          JSON.stringify({
            ...settings(JSON.parse(target!.settings)),
            executionTarget: 'workspace',
          }),
          target!.id,
        );
        store.audit(req.user.id, `role/change/${target!.id}/${target!.role}/${role}`);
      } finally {
        config.changingUsers.delete(target!.id);
      }
      res.json({ ok: true });
    } finally {
      release!();
    }
  });

  async function uploadBegin(ws: ClientSocket, u: StoredUser, params: ProtocolRecord) {
    if (ws.activeUpload) fail(409, '请先完成当前文件');
    if (params.scope === 'diagnostic') {
      if (params.size !== MB) fail(400, '诊断数据长度无效');
      const diagnostic = diagnostics.beginUpload(params.diagnosticId, ws.sessionHash);
      if (!diagnostic) fail(403, '诊断已失效或已执行');
      // Connection-local only. Never register a resumable upload or touch user files.
      const id = randomUUID();
      ws.activeUpload = { id, size: MB, offset: 0, hash: createHash('sha256'), diagnostic };
      return { uploadId: id, offset: 0, chunkSize: MB };
    }
    if (params.scope === 'avatar') {
      if (!Number.isSafeInteger(params.size) || params.size <= 0 || params.size > AVATAR_MAX_BYTES)
        fail(413, '裁剪后的头像大小上限为 256 KB');
      for (const item of uploads.values())
        if (item.uid === u.id && item.avatar) {
          if (item.owner?.readyState === WebSocket.OPEN)
            fail(409, '已有头像正在上传，请先完成或取消');
          await removeUpload(item);
        }
      const item = {
        id: randomUUID(),
        uid: u.id,
        avatar: true,
        size: params.size,
        offset: 0,
        data: Buffer.alloc(params.size),
        hash: createHash('sha256'),
        touched: Date.now(),
        owner: ws,
      };
      uploads.set(item.id, item);
      ws.activeUpload = item;
      return { uploadId: item.id, offset: 0, chunkSize: AVATAR_MAX_BYTES };
    }
    const wallpaper = params.scope === 'wallpaper';
    if (wallpaper) {
      skins.begin(u, ws.device, params.device);
      if (
        !Number.isSafeInteger(params.size) ||
        params.size <= 0 ||
        params.size > WALLPAPER_MAX_BYTES
      )
        fail(413, '处理后的壁纸大小上限为 6 MB');
    }
    const attachment = params.scope === 'attachment';
    const thread = attachment ? store.thread(u, params.threadId) : null;
    const p = attachment || wallpaper ? null : store.project(u, params.projectId),
      rel = wallpaper
        ? 'wallpaper.png'
        : attachment
          ? attachmentName(params.path)
          : relativePath(params.path, false),
      size = params.size;
    if (!Number.isSafeInteger(size) || size < 0 || size > config.maxFile)
      fail(413, '文件大小超过上限');
    if (attachment && size > 20 * MB) fail(413, '聊天附件大小上限为 20 MB');
    if (
      attachment &&
      store.get(
        'SELECT COUNT(*) AS n FROM attachments WHERE user_id=? AND thread_id=? AND turn_id IS NULL',
        u.id,
        thread!.id,
      ).n >= 10
    )
      fail(413, '每轮最多 10 个附件');
    if (params.extract && (attachment || wallpaper || !isArchive(rel)))
      fail(400, `项目自动解压支持 ${ARCHIVE_FORMAT_LABEL}`);
    if ([...uploads.values()].filter((x) => x.uid === u.id).length >= 10)
      fail(429, '上传任务过多，请先完成或取消');
    const key = `${u.id}:${wallpaper ? `wallpaper:${params.device}` : attachment ? `attachment:${randomUUID()}` : p!.id}:${rel}`;
    if (uploadLocks.has(key)) fail(409, '该文件正在上传');
    if (!attachment && !wallpaper) await safePath(root(u, p!), rel, { missing: true });
    await quota(u, size);
    await userDirs(u);
    const id = randomUUID(),
      temp = path.join(uploadsDir(u), id),
      handle = await fs.open(temp, 'wx', 0o600);
    const item = {
      id,
      uid: u.id,
      username: u.username,
      project: p,
      thread,
      attachment,
      wallpaper,
      device: wallpaper ? params.device : undefined,
      extract: !!params.extract,
      path: rel,
      size,
      offset: 0,
      temp,
      handle,
      key,
      hash: createHash('sha256'),
      touched: Date.now(),
      owner: ws,
    };
    uploads.set(id, item);
    uploadLocks.add(key);
    ws.activeUpload = item;
    return { uploadId: id, offset: 0, chunkSize: MB };
  }
  async function removeUpload(item: ProtocolRecord) {
    uploads.delete(item.id);
    uploadLocks.delete(item.key);
    if (item.owner?.activeUpload === item) item.owner.activeUpload = null;
    if (item.avatar) {
      item.data = null;
      return;
    }
    await item.handle.close().catch(() => {});
    await fs.rm(item.temp, { force: true });
  }
  async function rpc(
    ws: ClientSocket | null,
    u: StoredUser,
    method: string,
    params: ProtocolRecord,
  ) {
    if (config.changingUsers.has(u.id)) fail(409, '账号权限正在更新，请重新登录');
    executionTarget(u);
    if (method === 'connection/ping') return { ok: true };
    if (
      deletingProjects.size &&
      (deletingProjects.has(params?.projectId) ||
        (params?.threadId && deletingProjects.has(store.thread(u, params.threadId).project_id)))
    )
      fail(409, '项目正在删除');
    if (method === 'terminal/start') {
      const p = store.project(u, params.projectId);
      if (ws!.terminal) ws!.terminal.close();
      const cols = Math.max(20, Math.min(300, Number(params.cols) || 80)),
        rows = Math.max(5, Math.min(100, Number(params.rows) || 24));
      ws!.terminal = await codex.terminal(
        u,
        p.id,
        cols,
        rows,
        (data) => send(ws!, { type: 'terminal/data', data: data.toString('base64') }),
        () => send(ws!, { type: 'terminal/closed' }),
      );
      ws!.terminal!.projectId = p.id;
      store.audit(u.id, 'terminal/start');
      return { ok: true };
    }
    if (method === 'terminal/input') {
      if (!ws!.terminal || typeof params.data !== 'string' || params.data.length > 16384)
        fail(400, '终端输入无效');
      ws!.terminal!.stream.write(params.data);
      return { ok: true };
    }
    if (method === 'terminal/resize') {
      if (ws!.terminal)
        await ws!.terminal.exec
          .resize({
            h: Math.max(5, Math.min(100, Number(params.rows) || 24)),
            w: Math.max(20, Math.min(300, Number(params.cols) || 80)),
          })
          .catch(() => {});
      return { ok: true };
    }
    if (method === 'terminal/stop') {
      ws!.terminal?.close();
      ws!.terminal = null;
      return { ok: true };
    }
    if (method === 'upload/check') {
      const p = store.project(u, params.projectId);
      if (!Array.isArray(params.paths) || !params.paths.length) fail(400, '上传文件列表无效');
      const limit = fileEntryLimit(u);
      if (limit != null && params.paths.length > limit) fail(413, fileEntryLimitMessage(limit));
      const entries = params.paths.map((value: any) => ({
        path: relativePath(value, false),
        size: 0,
      }));
      const { conflicts } = await uploadPlan(root(u, p), entries);
      return { conflicts: conflicts.slice(0, 100), conflictCount: conflicts.length };
    }
    if (method === 'upload/begin') return mutation(u, () => uploadBegin(ws!, u, params));
    if (method === 'upload/resume') {
      const item = uploads.get(params.uploadId);
      if (!item || item.uid !== u.id) fail(404, '上传任务已过期');
      if (ws!.activeUpload && ws!.activeUpload !== item) fail(409, '请先完成当前文件');
      if (item.owner && item.owner !== ws && item.owner.readyState === WebSocket.OPEN)
        fail(409, '上传仍在另一个连接中进行');
      if (item.owner && item.owner !== ws && item.owner.activeUpload === item)
        item.owner.activeUpload = null;
      item.owner = ws;
      item.touched = Date.now();
      ws!.activeUpload = item;
      return {
        uploadId: item.id,
        offset: item.offset,
        chunkSize: item.avatar ? AVATAR_MAX_BYTES : MB,
      };
    }
    if (method === 'upload/cancel') {
      if (ws?.activeUpload?.diagnostic && ws.activeUpload.id === params.uploadId)
        ws.activeUpload = null;
      const item = uploads.get(params.uploadId);
      if (item?.uid === u.id) await removeUpload(item);
      return { ok: true };
    }
    if (method === 'upload/finish')
      return mutation(u, async () => {
        const item = ws!.activeUpload;
        if (!item || item.id !== params.uploadId) fail(400, '上传任务无效');
        if (item!.offset !== item!.size) fail(400, '文件尚未完整上传');
        if (item!.diagnostic) {
          ws!.activeUpload = null;
          const checksum = item!.hash.digest('hex');
          // SHA-256 of the fixed 1 MiB zero-filled fixture.
          if (checksum !== '30e14955ebf1352266dc2ff8067e68104607e750abb9d3b36582b8af909fcb58') {
            item!.diagnostic('invalid');
            fail(400, '诊断数据校验失败');
          }
          item!.diagnostic('verified');
          return { ok: true, verified: true };
        }
        if (item!.avatar) {
          try {
            const checksum = item!.hash.digest('hex');
            if (params.sha256 && params.sha256 !== checksum) fail(400, '文件校验失败');
            const image = validateAvatar(item!.data),
              version = createHash('sha256').update(image).digest('hex');
            store.run(
              'INSERT INTO user_avatars(user_id,image,version) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET image=excluded.image,version=excluded.version',
              u.id,
              image,
              version,
            );
            return { ok: true, ...avatarUpdated(u), sha256: checksum };
          } finally {
            await removeUpload(item);
          }
        }
        const checksum = (item!.checksum ||= item!.hash.digest('hex'));
        if (params.sha256 && params.sha256 !== checksum) {
          await removeUpload(item);
          fail(400, '文件校验失败');
        }
        if (!item!.sealed) {
          await item!.handle.sync();
          await item!.handle.close();
          item!.sealed = true;
        }
        if (item!.wallpaper) {
          try {
            if (ws!.device !== item!.device) fail(403, '只能在对应设备上修改壁纸');
            return { ok: true, ...(await skins.finish(u, item)), sha256: checksum };
          } finally {
            await removeUpload(item);
          }
        }
        if (item!.extract) {
          const staging = await fs.mkdtemp(path.join(uploadsDir(u), 'extract-'));
          let conflict = false;
          try {
            const reserved = [...uploads.values()]
              .filter((x) => x.uid === u.id && x.id !== item!.id && !x.avatar)
              .reduce((sum, x) => sum + x.size, 0);
            const limit = storageLimit(u, config.quota);
            let lastProgress = 0;
            const { entries } = await stageArchive(item!.temp, staging, {
              name: item!.path,
              maxFile: config.maxFile,
              maxBytes: limit ?? Infinity,
              maxEntries: fileEntryLimit(u),
              onProgress: (done: any, total: any) => {
                if (done === total || Date.now() - lastProgress > 80) {
                  lastProgress = Date.now();
                  send(ws!, {
                    type: 'upload/progress',
                    uploadId: item!.id,
                    phase: 'extracting',
                    done,
                    total,
                  });
                }
              },
            });
            const result = await publishZip(root(u, item!.project), staging, entries, {
              policy: params.conflictPolicy || 'ask',
              beforePublish: async (plan: ProtocolRecord) => {
                if (
                  limit != null &&
                  plan.growth > 0 &&
                  (await used(u)) + reserved + plan.growth > limit
                )
                  fail(413, '解压后文件大小超过存储配额');
              },
            });
            store.audit(u.id, 'upload/extract');
            return { ok: true, ...result, sha256: checksum };
          } catch (caughtError) {
            const e = caughtError as AppError;
            conflict = e.code === 'UPLOAD_CONFLICT';
            if (conflict) item!.touched = Date.now();
            throw e;
          } finally {
            await fs.rm(staging, { recursive: true, force: true });
            if (!conflict) await removeUpload(item);
          }
        }
        if (item!.attachment) {
          const attachment = {
            id: item!.id,
            name: item!.path,
            size: item!.size,
            mime: 'application/octet-stream',
          };
          const probe = await fs.open(item!.temp, 'r');
          try {
            const data = Buffer.alloc(16);
            await probe.read(data, 0, 16, 0);
            attachment.mime = imageMime(data);
          } finally {
            await probe.close();
          }
          await fs.mkdir(attachmentRoot(config, u), { recursive: true });
          await makeParents(attachmentRoot(config, u), attachmentRel(attachment));
          const anchor = await anchored(attachmentRoot(config, u), attachmentRel(attachment));
          try {
            await fs.link(item!.temp, anchor.target);
            store.run(
              'INSERT INTO attachments(id,user_id,thread_id,name,size,mime,created) VALUES(?,?,?,?,?,?,?)',
              attachment.id,
              u.id,
              item!.thread.id,
              attachment.name,
              attachment.size,
              attachment.mime,
              Date.now(),
            );
          } finally {
            await anchor.close();
            await removeUpload(item);
          }
          return { ok: true, attachment: attachmentPublic(attachment), sha256: checksum };
        }
        const staging = await fs.mkdtemp(path.join(uploadsDir(u), 'publish-'));
        let conflict = false;
        try {
          const result = await publishZip(
            root(u, item!.project),
            staging,
            [{ path: item!.path, size: item!.size, source: item!.temp, sha256: checksum }],
            { policy: params.conflictPolicy || 'ask' },
          );
          store.audit(u.id, 'upload/finish');
          return { ok: true, path: item!.path, ...result, sha256: checksum };
        } catch (caughtError) {
          const e = caughtError as AppError;
          conflict = e.code === 'UPLOAD_CONFLICT';
          if (conflict) item!.touched = Date.now();
          throw e;
        } finally {
          await fs.rm(staging, { recursive: true, force: true });
          if (!conflict) await removeUpload(item);
        }
      });
    if (method === 'approval/reply') {
      if (typeof params.requestId === 'string' && params.requestId.startsWith('web:async:')) {
        const queue = asyncInputs.get(u.id);
        if (!queue) fail(404, '该请求已失效');
        await queue!.reply(params.requestId, params.result);
      } else await codex.reply(u, params.requestId, params.result);
      return { ok: true };
    }
    if (method === 'codex/start') {
      await codex.ensure(u);
      return { ok: true };
    }
    if (method === 'codex/restart') {
      await codex.restart(u);
      return { ok: true };
    }
    if (method === 'turn/start' || method === 'turn/edit')
      return mutation(u, async () => {
        const t = store.thread(u, params.threadId),
          s = settings(JSON.parse(store.user(u.id)!.settings));
        if (params.asyncRequestId && !asyncInputs.get(u.id)?.requests.has(params.asyncRequestId))
          fail(404, '该请求已失效');
        const editing = method === 'turn/edit';
        let originalTurn;
        if (editing) {
          if (turnActivity.active(u.id).some((entry) => entry.threadId === t.id))
            fail(409, '请等待当前回复结束后再编辑');
          await codex.resume(u, t, threadSettings(s));
          originalTurn = await editableTurn(
            (name, args) => codex.call(u, name, args),
            t.id,
            params,
          );
        }
        const originalItem = originalTurn?.items?.find((item) => item.id === params.itemId);
        const originalAttachments = originalItem
          ? decorateItem(u.id, t.id, originalTurn!.id, originalItem).attachments
          : [];
        const ids = editing
          ? originalAttachments.map((item: ProtocolRecord) => item.id)
          : params.attachments || [];
        if (
          !Array.isArray(ids) ||
          ids.length > 10 ||
          new Set(ids).size !== ids.length ||
          ids.some((id) => typeof id !== 'string')
        )
          fail(400, '附件列表无效');
        if (
          typeof params.text !== 'string' ||
          (!params.text.trim() && !ids.length) ||
          params.text.length > 100000
        )
          fail(400, '请输入消息或选择附件，消息上限 100000 个字符');
        const recovery = store.get(
          "SELECT * FROM turn_messages WHERE thread_id=? AND turn_id='retry'",
          t.id,
        );
        const recoveryIds: string[] = recovery ? JSON.parse(recovery.attachment_ids) : [];
        const attachments = ids.map((id: any) => {
          const a = getAttachment(u, id);
          if (!editing && !recoveryIds.includes(id) && (a.thread_id !== t.id || a.turn_id))
            fail(400, '附件不属于当前草稿');
          return a;
        });
        const account = await codex.call(u, 'account/read', { refreshToken: false });
        if (account.requiresOpenaiAuth && !account.account)
          fail(409, '请先在设置 → Codex 账号中完成登录');
        await codex.resume(u, t, threadSettings(s));
        const displayText = params.text.trim() || '请查看这些附件。';
        const input: ProtocolRecord[] = [
          { type: 'text', text: displayText },
          ...(await attachmentInputs(config, u, attachments)),
        ];
        // Native image inputs without web attachment metadata must survive edits.
        if (editing && !attachments.length)
          for (const block of originalItem?.content || []) {
            if (block.type === 'image') input.push({ type: 'image', url: block.url });
            else if (block.type === 'localImage')
              input.push({ type: 'localImage', path: block.path });
            else if (block.type !== 'text') fail(400, '此消息含暂不支持重新发送的输入类型');
          }
        const cwd = projectCwd(config, u, t.project_id),
          target = executionTarget(u);
        for (const image of editing ? [] : params.images || []) {
          if (typeof image !== 'string') fail(400, '图片路径无效');
          const rel = relativePath(image, false);
          await safePath(root(u, store.project(u, t.project_id)), rel);
          input.push({ type: 'localImage', path: `${cwd}/${rel}` });
        }
        const sandboxPolicy =
          s.sandbox === 'workspaceWrite'
            ? {
                type: 'workspaceWrite',
                writableRoots: [`/workspace/${t.project_id}`],
                networkAccess: s.networkAccess,
              }
            : s.sandbox === 'readOnly'
              ? { type: 'readOnly', networkAccess: s.networkAccess }
              : {
                  type: 'externalSandbox',
                  networkAccess: s.networkAccess ? 'enabled' : 'restricted',
                };
        const args: ProtocolRecord = {
          threadId: t.id,
          input,
          cwd,
          effort: s.effort,
          approvalPolicy: s.approvalPolicy,
          sandboxPolicy: target === 'server' ? { type: 'dangerFullAccess' } : sandboxPolicy,
          ...(s.model ? { model: s.model } : {}),
        };
        store.audit(u.id, `codex/turn/${target}`);
        if (s.mode === 'plan') {
          if (!s.model) fail(400, '计划模式需要先选择模型');
          args.collaborationMode = {
            mode: 'plan',
            settings: { model: s.model, reasoning_effort: s.effort, developer_instructions: null },
          };
        }
        const key = `${u.id}:${t.id}`;
        if (attachmentSends.has(key)) fail(409, '消息正在发送，请稍候');
        attachmentSends.set(key, { ids, text: displayText, sentAt: Date.now() });
        let reverted = false;
        try {
          await turnChanges.begin(u, t);
          if (editing) {
            await codex.call(u, 'thread/revert', { threadId: t.id, beforeTurnId: params.turnId });
            reverted = true;
            codex.instances.get(u.id)?.requestQueue?.clearThread(t.id);
            store.run(
              "INSERT OR REPLACE INTO turn_messages(thread_id,turn_id,text,attachment_ids,sent_at) VALUES(?,'retry',?,?,?)",
              t.id,
              displayText,
              JSON.stringify(ids),
              Date.now(),
            );
            store.run('UPDATE threads SET token_usage=NULL WHERE id=?', t.id);
            emit(u.id, {
              method: 'thread/history/reverted',
              params: { threadId: t.id, beforeTurnId: params.turnId },
            });
          }
          const result = await codex.call(u, 'turn/start', args);
          turnChanges.bind(u, t, result.turn.id);
          turnActivity.observe(t, result.turn);
          bindAttachments(u.id, t.id, result.turn.id);
          store.run("DELETE FROM turn_messages WHERE thread_id=? AND turn_id='retry'", t.id);
          return { ...result, turn: decorateTurn(u.id, t.id, result.turn) };
        } catch (caughtError) {
          const error = caughtError as AppError;
          if (reverted) {
            error.message = `对话已从原消息处重置，重新发送失败，内容及附件已保留为草稿：${error.message}`;
            error.editDraft = editDraft(u.id, t.id);
          }
          throw error;
        } finally {
          attachmentSends.delete(key);
          turnChanges.cancel(u, t);
        }
      });
    if (
      [
        'turn/interrupt',
        'turn/steer',
        'thread/compact/start',
        'thread/fork',
        'thread/shellCommand',
        'thread/goal/get',
        'thread/goal/set',
        'thread/goal/clear',
      ].includes(method)
    ) {
      const t = store.thread(u, params.threadId);
      await codex.resume(u, t, threadSettings(settings(JSON.parse(store.user(u.id)!.settings))));
      if (
        method === 'thread/shellCommand' &&
        (typeof params.command !== 'string' || params.command.length > 10000)
      )
        fail(400, '命令无效');
      if (method === 'thread/shellCommand') store.audit(u.id, `codex/shell/${executionTarget(u)}`);
      const result = await codex.call(u, method, params);
      if (method === 'thread/fork') {
        store.run(
          'INSERT INTO threads(id,user_id,project_id,title,created) VALUES(?,?,?,?,?)',
          result.thread.id,
          u.id,
          t.project_id,
          `${t.title} · 分支`,
          Date.now(),
        );
        turnChanges.fork(t.id, result.thread.id);
        turnActivity.fork(t.id, result.thread.id);
        store.run(
          "INSERT INTO turn_messages(thread_id,turn_id,text,attachment_ids,sent_at) SELECT ?,turn_id,text,attachment_ids,sent_at FROM turn_messages WHERE thread_id=? AND turn_id!='retry'",
          result.thread.id,
          t.id,
        );
      }
      return result;
    }
    const methods = new Set([
      'model/list',
      'account/read',
      'account/login/start',
      'account/login/cancel',
      'account/logout',
      'account/rateLimits/read',
      'config/read',
      'configRequirements/read',
      'skills/list',
      'skills/config/write',
      'mcpServerStatus/list',
      'mcpServer/oauth/login',
      'config/mcpServer/reload',
      'app/list',
      'app/installed',
      'permissionProfile/list',
      'experimentalFeature/list',
      'experimentalFeature/enablement/set',
    ]);
    if (!methods.has(method)) fail(400, '不支持的操作，请使用高级配置设置 CLI 功能');
    if (params.threadId) store.thread(u, params.threadId);
    if (method === 'skills/list')
      params = {
        ...params,
        cwds: store
          .all('SELECT id FROM projects WHERE user_id=?', u.id)
          .map((p) => `/workspace/${p.id}`),
      };
    if (method === 'account/login/start') {
      if (!['apiKey', 'chatgptDeviceCode'].includes(params.type))
        fail(400, '请选择 API Key 或 ChatGPT 设备登录');
      const inst = codex.instances.get(u.id);
      if (inst?.active?.size || inst?.requests?.size)
        fail(409, '请先停止当前任务再切换 Codex 账号');
      params =
        params.type === 'chatgptDeviceCode'
          ? { type: 'chatgptDeviceCode' }
          : { type: 'apiKey', apiKey: params.apiKey };
    }
    return codex.call(u, method, params);
  }
  const diagnostics = connectionDiagnostics(app, (uid) => clients.get(uid)?.size || 0);
  server.on('upgrade', (req, socket, head) => {
    let u, url;
    try {
      url = new URL(req.url!, config.publicUrl);
      u = store.auth(req);
    } catch {}
    const originOk = req.headers.origin === new URL(config.publicUrl).origin;
    const csrfOk = !!u && url?.searchParams.get('csrf') === u.csrf;
    const observe =
      url?.pathname === '/ws'
        ? diagnostics.upgrade(url.searchParams.get('diagnostic'), u?.session_hash, originOk, csrfOk)
        : undefined;
    if (url?.pathname !== '/ws' || !u || !originOk || !csrfOk) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (client) => {
      const ws = client as WebSocket & ClientSocket;
      ws.user = u!;
      ws.device = skinDevice(req.headers['user-agent']);
      ws.sessionHash = u!.session_hash!;
      observe?.(ws);
      wss.emit('connection', ws, req);
    });
  });
  wss.on('connection', (client) => attach(client as WebSocket & ClientSocket));
  const closeHttp = httpConnections(app, attach, MB + 4096);
  function attach(ws: ClientSocket) {
    const u = ws.user;
    let chain = Promise.resolve(),
      queued = 0;
    if ((clients.get(u.id)?.size || 0) >= 5) {
      ws.close(1013, '连接数已达上限');
      return;
    }
    if (!clients.has(u.id)) clients.set(u.id, new Set());
    clients.get(u.id)!.add(ws);
    ws.alive = true;
    ws.on('pong', () => {
      ws.alive = true;
    });
    const current = eventCounters.get(u.id) || 0;
    send(ws, { type: 'site/notifications', snapshot: notifications.snapshot(u.id) });
    send(ws!, {
      type: 'ready',
      seq: current,
      serverTime: Date.now(),
      avatarUrl: avatarUrl(u),
      skins: skins.snapshot(u),
      activeTurns: turnActivity.active(u.id),
      pending: [
        ...(codex.instances.get(u.id)?.requests.values() || []),
        ...(asyncInputs.get(u.id)?.requests.values() || []),
      ],
    });
    ws.on('message', (rawData, binary) => {
      const data = rawData as Buffer;
      if (++queued > 8) {
        ws.close(1008, '请等待服务器确认后发送');
        return;
      }
      chain = chain
        .then(async () => {
          if (
            !store.get(
              'SELECT hash FROM sessions WHERE hash=? AND expires>?',
              ws.sessionHash,
              Date.now(),
            )
          ) {
            ws.close(4001, '登录已过期');
            return;
          }
          if (binary) {
            const item = ws.activeUpload;
            if (!item || item.offset + data.length > item.size || data.length > MB)
              fail(400, '上传数据块无效');
            if (item.diagnostic) {
              item.diagnostic('received');
              if (data.length !== MB) fail(400, '诊断分块长度无效');
            } else if (item.avatar) data.copy(item.data, item.offset);
            else {
              const { bytesWritten } = await item.handle.write(data, 0, data.length, item.offset);
              if (bytesWritten !== data.length) fail(500, '磁盘写入不完整');
            }
            item.hash.update(data);
            item.offset += data.length;
            item.touched = Date.now();
            send(ws!, { type: 'upload/ack', uploadId: item.id, offset: item.offset });
            item.diagnostic?.('ack');
          } else {
            let msg;
            try {
              msg = JSON.parse(data.toString());
            } catch {
              fail(400, '消息格式无效');
            }
            if (
              !msg ||
              typeof msg.id !== 'number' ||
              typeof msg.method !== 'string' ||
              !msg.params ||
              typeof msg.params !== 'object' ||
              Array.isArray(msg.params)
            )
              fail(400, '请求格式无效');
            try {
              const invoke = () => rpc(ws, store.user(u.id)!, msg.method, msg.params);
              const result = await (['thread/fork', 'terminal/start'].includes(msg.method)
                ? mutation(u, invoke)
                : invoke());
              send(ws!, { id: msg.id, result });
            } catch (caughtError) {
              const e = caughtError as AppError;
              send(ws!, {
                id: msg.id,
                error: {
                  message: e.status ? e.message : `Codex 操作失败：${e.message}`,
                  status: e.status || 500,
                  ...(e.code === 'UPLOAD_CONFLICT'
                    ? { code: e.code, conflicts: e.conflicts, conflictCount: e.conflictCount }
                    : {}),
                  ...(e.editDraft ? { editDraft: e.editDraft } : {}),
                },
              });
            }
          }
        })
        .catch((e) =>
          send(ws!, { type: 'error', error: e.status ? e.message : '上传失败，请重试' }),
        )
        .finally(() => {
          queued--;
        });
    });
    ws.on('close', () => {
      clients.get(u.id)?.delete(ws);
      if (!clients.get(u.id)?.size) clients.delete(u.id);
      if (ws.activeUpload?.owner === ws) ws.activeUpload.owner = null;
      ws.activeUpload = null;
      ws.terminal?.close();
    });
    ws.on('error', () => {});
  }
  const maintenance = setInterval(async () => {
    diagnostics.prune();
    skins.prune();
    for (const ws of wss.clients as Set<WebSocket & ClientSocket>) {
      if (!ws.alive) {
        ws.terminate();
        continue;
      }
      ws.alive = false;
      ws.ping();
    }
    for (const item of uploads.values())
      if (!item.owner && Date.now() - item.touched > 30 * 60000)
        await removeUpload(item).catch(() => {});
    await codex.stopIdle(clients).catch(() => {});
    try {
      store.prune();
    } catch (caughtError) {
      const e = caughtError as AppError;
      console.error('Maintenance failed:', e.code || e.name);
    }
    for (const item of store.all(
      'SELECT * FROM attachments WHERE turn_id IS NULL AND created<?',
      Date.now() - 86400000,
    )) {
      const u = store.user(item.user_id);
      if (!u || [...attachmentSends.values()].some((ids) => ids.includes(item.id))) continue;
      await mutation(u, async () => {
        const current = store.get('SELECT turn_id FROM attachments WHERE id=?', item.id);
        if (
          !current ||
          current.turn_id ||
          [...attachmentSends.values()].some((ids) => ids.includes(item.id))
        )
          return;
        await safeRemove(attachmentRoot(config, u), item.id).catch(() => {});
        store.run('DELETE FROM attachments WHERE id=? AND turn_id IS NULL', item.id);
      });
    }
  }, 30000);
  maintenance.unref();
  // Interrupted uploads cannot survive process restarts; purge only our own spool directory.
  await fs.mkdir(path.join(config.dataDir, 'uploads'), { recursive: true });
  for (const dir of await fs.readdir(path.join(config.dataDir, 'uploads')))
    if (/^[0-9a-f-]{36}$/.test(dir))
      await fs.rm(path.join(config.dataDir, 'uploads', dir), { recursive: true, force: true });
  app.use('/api', (req, res) => res.status(404).json({ error: '接口不存在' }));
  app.use(
    '/assets',
    express.static(path.resolve(here, '../dist/assets'), {
      maxAge: '1y',
      immutable: true,
      fallthrough: false,
      setHeaders: (res) => res.setHeader('Cache-Control', 'public, max-age=31536000, immutable'),
    }),
  );
  app.use(express.static(path.resolve(here, '../dist'), { index: false, maxAge: 0 }));
  app.get('/diagnostics', (_req, res) =>
    res.sendFile(path.resolve(here, '../dist/diagnostics.html')),
  );
  app.get('/{*path}', (req, res) => res.sendFile(path.resolve(here, '../dist/index.html')));
  app.use((e: any, req: any, res: any, next: any) => {
    if (res.headersSent) return res.destroy();
    const full =
      ['ENOSPC', 'EDQUOT', 'SQLITE_FULL'].includes(e.code) ||
      /ENOSPC|EDQUOT|SQLITE_FULL|database or disk is full|no space left/i.test(e.message || '');
    res.status(full ? 507 : e.status || 500).json({
      error: full
        ? '存储空间已满，请在文件管理器中强制删除不需要的文件，腾出空间后重试'
        : e.status
          ? e.message
          : '服务器操作失败，请重试',
      ...(full ? { code: 'STORAGE_FULL' } : {}),
    });
    if (!e.status && !full) console.error('Request failed:', e.code || e.name);
  });
  return {
    app,
    server,
    store,
    codex,
    config,
    close: async () => {
      clearInterval(maintenance);
      closeHttp();
      for (const ws of wss.clients) ws.terminate();
      await turnChanges.close();
      await codex.shutdown();
      await skins.close();
      for (const item of uploads.values()) await removeUpload(item);
      await new Promise((resolve) => server.close(resolve));
      store.db.close();
    },
  };
}
