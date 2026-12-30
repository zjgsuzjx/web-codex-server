import type { Project, Thread } from '../../shared/contracts/domain.ts';
import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import type { IncomingMessage } from 'node:http';
import path from 'node:path';
import type { SQLInputValue } from 'node:sqlite';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import type { StoredUser } from '../../shared/contracts/domain.ts';
import type { AppError } from '../../shared/contracts/errors.ts';
import type { ProtocolRecord } from '../../shared/contracts/protocol.ts';
import { fail } from '../files/files.ts';
const scrypt = promisify(scryptCallback) as (
  password: string,
  salt: string,
  length: number,
) => Promise<Buffer>;
export const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export async function passwordHash(password: string) {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${(await scrypt(password, salt, 64)).toString('hex')}`;
}
export async function passwordMatches(password: string, hash: string) {
  const [salt, hex] = hash.split(':');
  const actual = await scrypt(password, salt, 64);
  return timingSafeEqual(actual, Buffer.from(hex, 'hex'));
}
export function createStore(dataDir: string) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(dataDir, 'app.sqlite'));
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, password TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'user', settings TEXT NOT NULL DEFAULT '{}', created INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), csrf TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), name TEXT NOT NULL, created INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS threads(id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), project_id TEXT NOT NULL REFERENCES projects(id), title TEXT NOT NULL, created INTEGER NOT NULL, archived INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL REFERENCES users(id), thread_id TEXT, payload TEXT NOT NULL, created INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS events_user ON events(user_id,seq);
    CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT, action TEXT, created INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS diagnostic_reports(hash TEXT PRIMARY KEY, created INTEGER NOT NULL, report TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS diagnostic_reports_created ON diagnostic_reports(created);
    CREATE TABLE IF NOT EXISTS migrations(name TEXT PRIMARY KEY, created INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS invites(id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, label TEXT NOT NULL, created_by TEXT NOT NULL REFERENCES users(id), created INTEGER NOT NULL, expires INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, used_by TEXT REFERENCES users(id), used_at INTEGER);
    CREATE TABLE IF NOT EXISTS attachments(id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), thread_id TEXT NOT NULL REFERENCES threads(id), turn_id TEXT, name TEXT NOT NULL, size INTEGER NOT NULL, mime TEXT NOT NULL, created INTEGER NOT NULL);`);
  db.exec(`CREATE TABLE IF NOT EXISTS user_memos(
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    content TEXT NOT NULL, version INTEGER NOT NULL, updated INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS user_shortcuts(
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    content TEXT NOT NULL, version INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS site_notifications(
    id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, body TEXT NOT NULL,
    author_id TEXT NOT NULL REFERENCES users(id), created INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS notification_reads(
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    notification_id INTEGER NOT NULL REFERENCES site_notifications(id) ON DELETE CASCADE,
    PRIMARY KEY(user_id,notification_id));`);
  const columns = new Set(
    db
      .prepare('PRAGMA table_info(threads)')
      .all()
      .map((x) => x.name),
  );
  if (!columns.has('title_state'))
    db.exec("ALTER TABLE threads ADD COLUMN title_state TEXT NOT NULL DEFAULT 'manual'");
  if (!columns.has('token_usage')) db.exec('ALTER TABLE threads ADD COLUMN token_usage TEXT');
  if (!columns.has('pinned'))
    db.exec('ALTER TABLE threads ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0');
  if (!columns.has('favorite'))
    db.exec('ALTER TABLE threads ADD COLUMN favorite INTEGER NOT NULL DEFAULT 0');
  if (
    !db
      .prepare('PRAGMA table_info(attachments)')
      .all()
      .some((column) => column.name === 'message_text')
  )
    db.exec('ALTER TABLE attachments ADD COLUMN message_text TEXT');
  db.exec(`CREATE TABLE IF NOT EXISTS turn_changes(
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL, revision INTEGER NOT NULL, summary TEXT NOT NULL, details TEXT NOT NULL,
    PRIMARY KEY(thread_id,turn_id));`);
  db.exec(`CREATE TABLE IF NOT EXISTS turn_activity(
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL, status TEXT NOT NULL, started_at INTEGER NOT NULL,
    completed_at INTEGER, PRIMARY KEY(thread_id,turn_id));`);
  db.exec('CREATE INDEX IF NOT EXISTS turn_activity_time ON turn_activity(thread_id, started_at)');
  db.exec(`CREATE TABLE IF NOT EXISTS turn_messages(
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL, text TEXT NOT NULL, attachment_ids TEXT NOT NULL,
    sent_at INTEGER NOT NULL, PRIMARY KEY(thread_id,turn_id));`);
  db.exec(`CREATE TABLE IF NOT EXISTS user_avatars(
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    image BLOB NOT NULL CHECK(length(image)<=262144), version TEXT NOT NULL);`);
  db.exec(`CREATE TABLE IF NOT EXISTS wallpapers(
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device TEXT NOT NULL CHECK(device IN ('desktop','mobile')), created INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS skin_presets(
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device TEXT NOT NULL CHECK(device IN ('desktop','mobile')), wallpaper_id TEXT NOT NULL REFERENCES wallpapers(id),
    config TEXT NOT NULL, created INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS user_skins(
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device TEXT NOT NULL CHECK(device IN ('desktop','mobile')), preset_id TEXT REFERENCES skin_presets(id) ON DELETE SET NULL,
    PRIMARY KEY(user_id,device));`);
  // Upgrade the original installation owner once; never upgrade invited admins.
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!db.prepare("SELECT name FROM migrations WHERE name='superadmin-v1'").get()) {
      if (!db.prepare("SELECT id FROM users WHERE role='superadmin'").get()) {
        const owner = db.prepare('SELECT id,role FROM users ORDER BY created,rowid LIMIT 1').get();
        if (owner?.role === 'admin')
          db.prepare("UPDATE users SET role='superadmin' WHERE id=?").run(owner.id);
      }
      db.prepare('INSERT INTO migrations(name,created) VALUES(?,?)').run(
        'superadmin-v1',
        Date.now(),
      );
    }
    db.exec('COMMIT');
  } catch (caughtError) {
    const e = caughtError as AppError;
    db.exec('ROLLBACK');
    throw e;
  }
  const get = <T = ProtocolRecord>(sql: string, ...args: SQLInputValue[]): T =>
    db.prepare(sql).get(...args) as T;
  const all = <T = ProtocolRecord>(sql: string, ...args: SQLInputValue[]): T[] =>
    db.prepare(sql).all(...args) as T[];
  const run = (sql: string, ...args: SQLInputValue[]) => db.prepare(sql).run(...args);
  db.exec('BEGIN IMMEDIATE');
  const shareColumns = all('PRAGMA table_info(thread_shares)');
  const legacy = shareColumns.length > 0 && !shareColumns.some((c) => c.name === 'turn_id');
  const bundles =
    legacy && get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='share_bundles'");
  if (legacy) {
    db.exec(`DROP TRIGGER IF EXISTS revoke_archived_share;
      DROP TRIGGER IF EXISTS discard_share_files;
      ALTER TABLE thread_shares RENAME TO legacy_shares;`);
    if (bundles) db.exec('ALTER TABLE share_bundles RENAME TO legacy_bundles');
  }
  db.exec(`CREATE TABLE IF NOT EXISTS thread_shares(
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL DEFAULT '',
    token TEXT UNIQUE NOT NULL, updated INTEGER NOT NULL, snapshot TEXT NOT NULL,
    PRIMARY KEY(thread_id,turn_id));
    CREATE TABLE IF NOT EXISTS share_bundles(
      token TEXT PRIMARY KEY REFERENCES thread_shares(token) ON DELETE CASCADE,
      folder TEXT UNIQUE NOT NULL, username TEXT NOT NULL, manifest TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS share_cleanup(folder TEXT PRIMARY KEY, username TEXT NOT NULL);
    CREATE TRIGGER IF NOT EXISTS discard_share_files AFTER DELETE ON share_bundles
    BEGIN INSERT OR IGNORE INTO share_cleanup VALUES(OLD.folder, OLD.username); END;
    CREATE TRIGGER IF NOT EXISTS revoke_archived_share AFTER UPDATE OF archived ON threads
    WHEN NEW.archived=1 BEGIN DELETE FROM thread_shares WHERE thread_id=NEW.id; END;`);
  if (legacy) {
    db.exec(`INSERT INTO thread_shares(thread_id,token,updated,snapshot)
      SELECT thread_id,token,updated,snapshot FROM legacy_shares;`);
    if (bundles)
      db.exec(`INSERT INTO share_bundles SELECT s.token,b.folder,b.username,b.manifest
      FROM legacy_bundles b JOIN legacy_shares s USING(thread_id);
      DROP TABLE legacy_bundles;`);
    db.exec('DROP TABLE legacy_shares');
  }
  db.exec('COMMIT');
  const user = (id: string) => get<StoredUser | undefined>('SELECT * FROM users WHERE id=?', id);
  const auth = (req: IncomingMessage) => {
    const cookie = req.headers.cookie
      ?.split(';')
      .map((s) => s.trim())
      .find((s) => s.startsWith('sv_session='))
      ?.slice(11);
    if (!cookie || cookie.length !== 64) return null;
    return get<StoredUser | undefined>(
      'SELECT u.*,s.csrf,s.hash AS session_hash,s.expires FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.hash=? AND s.expires>?',
      digest(cookie),
      Date.now(),
    );
  };
  const project = (u: { id: string }, id: string) => {
    const p = get<Project>('SELECT * FROM projects WHERE id=? AND user_id=?', id, u.id);
    if (!p) fail(404, '项目不存在');
    return p;
  };
  const thread = (u: { id: string }, id: string) => {
    const t = get<Thread & ProtocolRecord>(
      'SELECT * FROM threads WHERE id=? AND user_id=?',
      id,
      u.id,
    );
    if (!t) fail(404, '对话不存在');
    return t;
  };
  const audit = (uid: string, action: string) =>
    run('INSERT INTO audit(user_id,action,created) VALUES(?,?,?)', uid, action, Date.now());
  const prune = () => {
    run('DELETE FROM sessions WHERE expires<?', Date.now());
    run('DELETE FROM events WHERE created<?', Date.now() - 7 * 86400000);
    run('DELETE FROM audit WHERE created<?', Date.now() - 90 * 86400000);
    run('DELETE FROM diagnostic_reports WHERE created<=?', Date.now() - 7 * 86400000);
  };
  prune();
  return { db, get, all, run, user, auth, project, thread, audit, prune };
}
