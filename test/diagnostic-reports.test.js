import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApp } from '../server/app.ts';
import { readDiagnostic } from '../server/diagnostic-reports.ts';
import { newHash, saveReport } from '../src/diagnostics/save.ts';
import { blank } from '../src/diagnostics/checks.ts';
import { execFileSync } from 'node:child_process';

test('diagnostic codes are unique and only a matching server receipt confirms a save', async (t) => {
  const ids = await Promise.all(Array.from({ length: 64 }, () => newHash()));
  assert.equal(new Set(ids).size, ids.length);
  const hash = ids[0];
  assert.match(hash, /^[0-9a-f]{32}$/);
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  globalThis.fetch = async () => Response.json({ hash: ids[1], saved: true });
  assert.notEqual(await saveReport(hash, '{}'), '');
  globalThis.fetch = async () => Response.json({ hash, saved: true });
  assert.equal(await saveReport(hash, '{}'), '');
});

test('bounded write-only diagnostic reports survive restart and retries; reject foreign origin, overwrite and credentials', async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'sv-reports-'));
  let app, site;
  async function open() {
    app = await createApp({
      dataDir,
      inviteCode: '',
      codexFactory: () => ({ instances: new Map(), async stopIdle() {}, async shutdown() {} }),
    });
    await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    site = app.config.publicUrl = 'http://127.0.0.1:' + app.server.address().port;
  }
  await open();
  t.after(async () => {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const hash = await newHash();
  const checks = blank();
  for (const row of Object.values(checks)) row.state = '跳过';
  const report = {
    hash,
    checks,
    format: 'starvalley-connection-v1',
    navigation: {},
    started: new Date().toISOString(),
    completed: new Date().toISOString(),
    extended: false,
    stopped: true,
    serverEvents: [],
    observations: [],
    limits: 'test',
    findings: ['partial'],
  };
  const save = (v, extra = {}) =>
    fetch(site + '/api/diagnostics/reports', {
      method: 'POST',
      headers: {
        origin: site,
        'content-type': 'application/json',
        'x-diagnostic-report': 'save-confirmed',
        ...extra,
      },
      body: JSON.stringify(v),
    });
  assert.equal((await save(report, { origin: 'https://not-site.example' })).status, 403);
  assert.equal((await save(report, { 'x-diagnostic-report': '' })).status, 403);
  assert.equal((await save(report, { 'x-diagnostic-report': '1' })).status, 403);
  assert.equal(readDiagnostic(app.store.db, hash), undefined);
  assert.equal((await save({ ...report, hash: 'invalid' })).status, 400);
  assert.equal((await save({ ...report, findings: ['x'.repeat(50000)] })).status, 413);
  const bad = structuredClone(report);
  bad.checks.browser.evidence.cookie = 'private';
  assert.equal((await save(bad)).status, 400);
  const res = await save({ ...report, csrf: 'not-for-storage' });
  assert.equal(res.status, 201);
  assert.deepEqual(await res.json(), { hash, saved: true });
  assert.equal((await save(report)).status, 200);
  assert.equal((await save({ ...report, stopped: false })).status, 409);
  assert.equal((await fetch(site + '/api/diagnostics/reports/' + hash)).status, 401);
  const stored = readDiagnostic(app.store.db, hash);
  assert.deepEqual(JSON.parse(stored), { ...report, site });
  const cli = execFileSync(process.execPath, ['server/diagnostic-reports.ts', hash], {
    env: { ...process.env, DATA_DIR: dataDir },
    encoding: 'utf8',
  });
  assert.equal(cli.trim(), stored);
  await app.close();
  await open();
  assert.equal(readDiagnostic(app.store.db, hash), stored);
  app.store.run('UPDATE diagnostic_reports SET created=0');
  assert.equal(readDiagnostic(app.store.db, hash), undefined);
  app.store.prune();
  assert.equal(app.store.get('SELECT count(*) AS n FROM diagnostic_reports').n, 0);
});
