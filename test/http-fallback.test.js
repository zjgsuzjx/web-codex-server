import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApp } from '../server/app.ts';
import { LiveSocket } from '../src/lib/socket.ts';
import { blank, probe, conclusions } from '../src/diagnostics/checks.ts';
import { recentDenial, sendDenial } from '../src/lib/send-denial.ts';

test('send denial records only short-lived allowlisted fields', (t) => {
  let value;
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: () => value,
      setItem: (_, text) => (value = text),
      removeItem: () => (value = null),
    },
  });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else delete globalThis.localStorage;
  });
  const error = sendDenial(
    new Headers({
      'content-type': 'text/html',
      'cf-ray': '0123456789abcdef-NRT',
      'set-cookie': 'private',
    }),
    true,
  );
  assert.equal(error.status, 403);
  assert.equal(recentDenial().kind, 'html');
  assert.equal(recentDenial().binary, true);
  assert.equal(recentDenial().cfRay, '0123456789abcdef-NRT');
  assert.ok(!value.includes('private'));
  value = JSON.stringify({ ...JSON.parse(value), secret: 'hidden', ray: 'unexpected' });
  assert.equal(recentDenial().cfRay, null);
  assert.ok(!('secret' in recentDenial()));
  value = JSON.stringify({ ...JSON.parse(value), time: Date.now() - 31 * 60000 });
  assert.equal(recentDenial(), undefined);
  assert.equal(value, null);
});

function browser(t, fetch, WebSocket) {
  const saved = {
    fetch: globalThis.fetch,
    WebSocket: globalThis.WebSocket,
    location: globalThis.location,
  };
  Object.assign(globalThis, {
    fetch,
    WebSocket,
    location: { protocol: 'https:', host: 'localhost' },
  });
  t.after(() => Object.assign(globalThis, saved));
}

test('pending upgrade and buffered SSE time out in order, stale callbacks cannot reconnect', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const requests = [];
  let ws;
  browser(
    t,
    async (url, options) => {
      requests.push(url.split('/').pop());
      if (url.endsWith('/close')) return new Response();
      return new Promise((_, reject) =>
        options.signal.addEventListener('abort', () => reject(Error('abort'))),
      );
    },
    class {
      readyState = 0;
      constructor(url) {
        assert.match(url, /^wss:/);
        ws = this;
      }
      close() {
        this.readyState = 3;
      }
    },
  );
  const client = new LiveSocket(
    { csrf: 'test' },
    () => {},
    () => {},
  );
  const late = ws.onclose;
  t.mock.timers.tick(7999);
  assert.deepEqual(requests, []);
  t.mock.timers.tick(1);
  await Promise.resolve();
  assert.deepEqual(requests, ['stream']);
  late({ code: 1006 });
  t.mock.timers.tick(8000);
  await Promise.resolve();
  assert.deepEqual(requests, ['stream', 'close', 'open']);
  client.close();
  t.mock.timers.tick(60000);
  assert.equal(requests.length, 4);
});

for (const mode of ['sse', 'poll'])
  test(mode + ' handles snapshots, RPC, ordered binary chunks, isolation and expiry', async (t) => {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'sv-http-'));
    const app = await createApp({
      dataDir,
      inviteCode: '',
      codexFactory: () => ({
        instances: new Map(),
        async shutdown() {},
        async stopIdle() {},
        async terminal(_user, _project, _cols, _rows, send, close) {
          return {
            stream: {
              write(text) {
                send(Buffer.from(text));
              },
            },
            close,
          };
        },
      }),
    });
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + app.server.address().port;
    app.config.publicUrl = base;
    const request = globalThis.fetch;
    let client;
    t.after(async () => {
      client?.close();
      app.server.closeAllConnections();
      await app.close();
      await rm(dataDir, { recursive: true, force: true });
    });
    async function login(action) {
      const res = await request(base + '/api/' + action, {
        method: 'POST',
        headers: { origin: base, 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'FallbackTest', password: 'temporary-test-only-45' }),
      });
      assert.equal(res.status, 200);
      const { user } = await res.json();
      return {
        user,
        headers: {
          origin: base,
          cookie: res.headers.get('set-cookie').split(';')[0],
          'x-csrf-token': user.csrf,
        },
      };
    }
    const { user, headers } = await login('register');
    const other = await login('login');
    const events = [],
      states = [];
    let root,
      deny = false,
      attempts = 0;
    browser(
      t,
      (url, options) => {
        if (deny && options.headers['x-live-binary'] === '1') {
          attempts++;
          return Promise.resolve(
            new Response('blocked', {
              status: 403,
              headers: { 'content-type': mode === 'sse' ? 'text/html' : 'application/json' },
            }),
          );
        }
        if (mode === 'poll' && url.endsWith('/stream'))
          return Promise.resolve(new Response(null, { status: 502 }));
        if (
          !options.headers['x-diagnostic-id'] &&
          (url.endsWith('/stream') || url.endsWith('/open'))
        )
          root = base + url.slice(0, url.lastIndexOf('/'));
        return request(base + url, {
          ...options,
          headers: { origin: base, cookie: headers.cookie, ...options.headers },
        });
      },
      class {
        readyState = 0;
        constructor() {
          queueMicrotask(() => {
            this.readyState = 3;
            this.onclose({ code: 1006 });
          });
        }
      },
    );
    client = new LiveSocket(
      user,
      (e) => events.push(e),
      (s) => states.push(s),
    );
    const wait = async (check) => {
      for (let i = 0; i < 250; i++) {
        if (check()) return;
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.fail(states.join(','));
    };
    await wait(() => events.some((e) => e.type === 'ready'));
    assert.equal(client.transport, mode);
    assert.equal(events[0].type, 'site/notifications');
    const startTrace = async () =>
      (await (await request(base + '/api/diagnostics/start', { method: 'POST', headers })).json())
        .id;
    const traceEvents = async (id) =>
      (
        await (
          await request(base + '/api/diagnostics/result', {
            method: 'POST',
            headers: { ...headers, 'x-diagnostic-id': id },
          })
        ).json()
      ).events;
    async function uploadCheck(blocked) {
      const id = await startTrace(),
        rows = blank();
      deny = blocked;
      await probe(
        mode,
        user.csrf,
        id,
        false,
        new AbortController().signal,
        rows.upload,
        () => {},
        true,
      );
      const history = await traceEvents(id);
      assert.equal(rows.upload.state, blocked ? '失败' : '通过');
      assert.equal(rows.upload.evidence.transport, mode);
      assert.deepEqual(
        history.filter((e) => e.stage.startsWith('upload/')).map((e) => e.stage),
        blocked
          ? ['upload/begin']
          : ['upload/begin', 'upload/received', 'upload/ack', 'upload/verified'],
      );
      if (blocked) {
        assert.equal(attempts, 1);
        assert.equal(rows.upload.evidence.stage, 'chunk');
        assert.equal(rows.upload.evidence.denial.kind, mode === 'sse' ? 'html' : 'json');
        assert.match(conclusions(rows, history).join(''), /没有对应分块/);
        assert.ok(!JSON.stringify(rows).includes(id));
      } else assert.ok(history.some((e) => e.stage === 'http/binary/finish' && e.status === 204));
      attempts = 0;
      deny = false;
    }
    await uploadCheck(false);
    await uploadCheck(true);
    const diagnosticId = await startTrace();
    const begin = (id) =>
      client.call('upload/begin', { scope: 'diagnostic', diagnosticId: id, size: 1048576 });
    await assert.rejects(begin('invalid'), (e) => e.status === 403);
    const task = await begin(diagnosticId);
    await client.chunk(new Uint8Array(1048576).fill(1));
    await assert.rejects(
      client.call('upload/finish', { uploadId: task.uploadId }),
      (e) => e.status === 400,
    );
    await assert.rejects(begin(diagnosticId), (e) => e.status === 403);
    assert.ok((await traceEvents(diagnosticId)).some((e) => e.stage === 'upload/invalid'));
    assert.equal(
      (await request(root + '/close', { method: 'POST', headers: other.headers })).status,
      410,
    );
    assert.equal(
      (
        await request(root + '/close', {
          method: 'POST',
          headers: { ...headers, 'x-csrf-token': 'invalid' },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await request(root + '/close', {
          method: 'POST',
          headers: { ...headers, origin: 'https://invalid.example' },
        })
      ).status,
      403,
    );
    const rpc = await Promise.all([client.call('connection/ping'), client.call('connection/ping')]);
    assert.deepEqual(rpc, [{ ok: true }, { ok: true }]);
    const { uploadId } = await client.call('upload/begin', { scope: 'avatar', size: 5 });
    assert.equal((await client.chunk(Uint8Array.of(1, 2))).offset, 2);
    assert.equal((await client.chunk(Uint8Array.of(0, 255, 1).buffer)).offset, 5);
    await client.call('upload/cancel', { uploadId });
    const project = await request(base + '/api/projects', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Terminal test' }),
    });
    assert.equal(project.status, 201);
    await client.call('terminal/start', { projectId: (await project.json()).id });
    const input = '测试\n🟢';
    await client.call('terminal/input', { data: input });
    assert.equal(
      Buffer.from(events.find((e) => e.type === 'terminal/data').data, 'base64').toString(),
      input,
    );
    await client.call('terminal/stop');
    assert.ok(events.some((e) => e.type === 'terminal/closed'));
    deny = true;
    await assert.rejects(
      client.upload({ scope: 'avatar' }, [new File(['abc'], 'sample.png')], () => {}),
      (e) => e.status === 403 && /文件分块/.test(e.message),
    );
    assert.equal(attempts, 1);
    assert.ok(!states.includes('expired'));
    assert.deepEqual(await client.call('connection/ping'), { ok: true });
    deny = false;
    if (mode === 'sse') {
      const oldRoot = root;
      const previous = events.filter((e) => e.type === 'ready').length;
      assert.equal((await request(oldRoot + '/close', { method: 'POST', headers })).status, 204);
      await wait(
        () =>
          client.transport === 'poll' && events.filter((e) => e.type === 'ready').length > previous,
      );
      assert.notEqual(root, oldRoot);
      assert.equal((await request(oldRoot + '/close', { method: 'POST', headers })).status, 204);
      assert.deepEqual(await client.call('connection/ping'), { ok: true });
    }
    assert.equal((await request(base + '/api/logout', { method: 'POST', headers })).ok, true);
    await wait(() => states.at(-1) === 'expired');
  });
