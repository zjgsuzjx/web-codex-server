import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { createApp } from '../server/app.ts';
import { blank, conclusions } from '../src/diagnostics/checks.ts';

test('diagnosis distinguishes missing evidence, rejected sessions and upstream failures', () => {
  const rows = blank();
  rows.ws.state = '失败';
  rows.result.state = '失败';
  assert.match(conclusions(rows, []).join(''), /缺少握手/);
  rows.result.state = '通过';
  assert.match(conclusions(rows, []).join(''), /不能据此认定/);
  for (const [stage, expected] of [
    ['ws/session', /会话缺失/],
    ['ws/origin', /Origin/],
    ['ws/csrf', /CSRF/],
    ['ws/upgraded', /服务端已升级/],
  ]) {
    assert.match(conclusions(rows, [{ stage }]).join(''), expected);
  }
});

test('diagnostic evidence is bounded, one-use, session scoped and omits private fields', async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'sv-diag-'));
  const app = await createApp({
    dataDir,
    inviteCode: '',
    codexFactory: () => ({ instances: new Map(), async stopIdle() {}, async shutdown() {} }),
  });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const origin = (app.config.publicUrl = 'http://127.0.0.1:' + app.server.address().port);
  const post = (name, headers = {}) =>
    fetch(origin + '/api/diagnostics/' + name, { method: 'POST', headers: { ...headers, origin } });
  async function login(name) {
    const res = await fetch(origin + '/api/' + name, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'TestDiag', password: 'random-test-password-77' }),
    });
    return {
      cookie: res.headers.get('set-cookie').split(';')[0],
      'x-csrf-token': (await res.json()).user.csrf,
    };
  }
  assert.equal((await post('start')).status, 401);
  const me = await login('register'),
    other = await login('login');
  assert.equal((await post('start', { cookie: me.cookie })).status, 403);
  const { id } = await (await post('start', me)).json();
  const headers = { ...me, 'x-diagnostic-id': id };
  assert.equal((await post('result', { ...other, 'x-diagnostic-id': id })).status, 404);
  async function reject(cookie, source, csrf) {
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(
        origin.replace('http', 'ws') + '/ws?diagnostic=' + id + '&csrf=' + csrf,
        { headers: { cookie, origin: source } },
      );
      ws.on('open', () => {
        ws.close();
        reject(Error('accepted invalid session'));
      });
      ws.on('error', (e) => (/401/.test(e.message) ? resolve() : reject(e)));
    });
  }
  await reject('', origin, me['x-csrf-token']);
  await reject(me.cookie, 'https://example.org', me['x-csrf-token']);
  await reject(me.cookie, origin, 'invalid');
  assert.equal((await fetch(origin + '/ws?diagnostic=' + id)).status, 426);
  const result = await (await post('result', headers)).json();
  assert.deepEqual(
    result.events.map((e) => e.stage),
    ['ws/session', 'ws/origin', 'ws/csrf', 'ws/plain-http'],
  );
  for (const e of result.events) assert.deepEqual(Object.keys(e).sort(), ['ms', 'stage', 'status']);
  for (const secret of [me.cookie, me['x-csrf-token'], id, 'TestDiag'])
    assert.equal(JSON.stringify(result).includes(secret), false);
  assert.equal((await post('result', headers)).status, 404);
});
