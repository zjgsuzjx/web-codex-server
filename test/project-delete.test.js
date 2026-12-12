import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createApp } from '../server/app.ts';

test('pinning persists and password-confirmed removal includes archived threads and their attachments', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sv-project-'));
  const inviteCode = randomUUID(),
    password = ' ' + randomUUID() + ' ';
  const deleted = [];
  const app = await createApp({
    dataDir,
    inviteCode,
    codexFactory: () => ({
      instances: new Map(),
      async stopIdle() {},
      async shutdown() {},
      async call(_, method, params) {
        if (method === 'thread/start') return { thread: { id: randomUUID() } };
        if (method === 'thread/delete') deleted.push(params.threadId);
        return {};
      },
    }),
  });
  t.after(async () => {
    await app.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = (app.config.publicUrl = 'http://127.0.0.1:' + app.server.address().port);
  const request = (url, headers, method = 'GET', body) =>
    fetch(base + '/api' + url, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  async function register(username) {
    const r = await request('/register', {}, 'POST', { username, password, inviteCode });
    const { user } = await r.json();
    return { Cookie: r.headers.get('set-cookie').split(';')[0], 'X-CSRF-Token': user.csrf };
  }
  const owner = await register('project_owner'),
    other = await register('project_other');
  const create = async (url, body) => (await request(url, owner, 'POST', body)).json();
  const project = await create('/projects', { name: 'Remove' });
  const keep = await create('/projects', { name: 'Keep' });
  const first = await create('/threads', { projectId: project.id });
  const archived = await create('/threads', { projectId: project.id });
  const retained = await create('/threads', { projectId: keep.id });
  const pin = '/threads/' + first.id + '/pinned';
  assert.equal((await request(pin, other, 'PUT', { pinned: true })).status, 404);
  assert.equal((await request(pin, owner, 'PUT', { pinned: true })).status, 200);
  const list = async () => (await request('/threads', owner)).json();
  assert.equal((await list())[0].id, first.id);
  assert.equal((await list())[0].pinned, true);
  await create('/threads/' + archived.id + '/archive', {});
  const userDir = path.join(dataDir, 'users', 'project_owner');
  const root = path.join(userDir, 'projects', project.id);
  const attachment = randomUUID();
  const dir = path.join(userDir, 'codex', 'chat-attachments', attachment);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'a'), 'a');
  await fs.writeFile(path.join(root, 'a'), 'a');
  app.store.run(
    'INSERT INTO attachments(id,user_id,thread_id,name,size,mime,created) VALUES(?,?,?,?,?,?,?)',
    attachment,
    first.user_id,
    archived.id,
    'a',
    1,
    'text/plain',
    Date.now(),
  );
  app.store.run(
    'INSERT INTO turn_messages VALUES(?,?,?,?,?)',
    archived.id,
    'turn',
    'text',
    '[]',
    Date.now(),
  );
  const url = '/projects/' + project.id;
  assert.equal((await request(url, other, 'DELETE', { password })).status, 404);
  assert.equal((await request(url, owner, 'DELETE', { password: password.trim() })).status, 403);
  assert.deepEqual(deleted, []);
  assert.ok(await fs.stat(dir));
  assert.equal((await request(url, owner, 'DELETE', { password })).status, 200);
  assert.deepEqual(new Set(deleted), new Set([first.id, archived.id]));
  assert.deepEqual(
    (await list()).map((t) => t.id),
    [retained.id],
  );
  assert.ok(await fs.stat(path.join(userDir, 'projects', keep.id)));
  for (const target of [root, dir]) await assert.rejects(fs.stat(target), { code: 'ENOENT' });
  for (const table of ['attachments', 'turn_messages'])
    assert.equal(app.store.all('SELECT * FROM ' + table).length, 0);
});
