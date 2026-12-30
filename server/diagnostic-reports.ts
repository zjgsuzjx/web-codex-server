import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const reportHash = /^[0-9a-f]{32}$/;
const lifetime = 7 * 86400000;
const checks = [
  'browser',
  'health',
  'assets',
  'session',
  'trace',
  'ws',
  'sse',
  'poll',
  'upload',
  'result',
];
const fields = new Set(
  (
    'title state detail duration evidence ms stage status navigation protocol transferBytes dnsMs connectMs tlsMs ttfbMs ' +
    'browser online cookies https secureContext ws streams worker visible headersMs cfRay json approxClockDeltaMs revision ' +
    'homeStatus entry scriptStatus bytes connections latencies http openMs readyMs closeCode error transport beginMs ackMs ' +
    'rpcStatus denial time binary kind ray at'
  ).split(' '),
);

// Only diagnostic fields are accepted. Never persist arbitrary headers, bodies or session objects.
function safeFields(value: unknown, depth = 0): boolean {
  if (depth > 6) return false;
  if (value === null || typeof value === 'boolean' || Number.isSafeInteger(value)) return true;
  if (typeof value === 'string')
    return (
      value.length <= 512 &&
      !/[\u0000-\u001f]|sv_session=|bearer\s|[?&]csrf=|[a-f0-9]{48,}/i.test(value)
    );
  if (Array.isArray(value))
    return value.length <= 100 && value.every((v) => safeFields(v, depth + 1));
  return (
    typeof value === 'object' &&
    Object.entries(value).every(([key, v]) => fields.has(key) && safeFields(v, depth + 1))
  );
}
function object(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
function timestamp(v: unknown) {
  return (
    typeof v === 'string' &&
    v.length === 24 &&
    Number.isFinite(Date.parse(v)) &&
    new Date(v).toISOString() === v
  );
}
export function serializeReport(input: unknown, site: string) {
  if (
    !object(input) ||
    input.format !== 'starvalley-connection-v1' ||
    typeof input.hash !== 'string' ||
    !reportHash.test(input.hash) ||
    !timestamp(input.started) ||
    !timestamp(input.completed) ||
    typeof input.extended !== 'boolean' ||
    typeof input.stopped !== 'boolean' ||
    !object(input.checks) ||
    !object(input.navigation) ||
    !safeFields(input.navigation) ||
    (input.recentSendDenial !== undefined && !safeFields(input.recentSendDenial))
  )
    return;
  for (const key of checks) {
    const row = input.checks[key];
    if (
      !object(row) ||
      !object(row.evidence) ||
      typeof row.state !== 'string' ||
      !['通过', '注意', '失败', '跳过'].includes(row.state) ||
      !safeFields(row)
    )
      return;
  }
  for (const list of [input.observations, input.serverEvents, input.findings])
    if (!Array.isArray(list) || !safeFields(list)) return;
  if (typeof input.limits !== 'string' || !safeFields(input.limits)) return;
  return JSON.stringify({
    format: input.format,
    hash: input.hash,
    started: input.started,
    site,
    extended: input.extended,
    navigation: input.navigation,
    recentSendDenial: input.recentSendDenial,
    checks: Object.fromEntries(
      checks.map((key) => [key, (input.checks as Record<string, unknown>)[key]]),
    ),
    serverEvents: input.serverEvents,
    findings: input.findings,
    observations: input.observations,
    completed: input.completed,
    stopped: input.stopped,
    limits: input.limits,
  });
}

// No public report lookup. Operators can retrieve one report locally by its exact hash.
export function readDiagnostic(db: DatabaseSync, hash: string) {
  if (!reportHash.test(hash)) return;
  return db
    .prepare('SELECT report FROM diagnostic_reports WHERE hash=? AND created>?')
    .get(hash, Date.now() - lifetime)?.report;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const db = new DatabaseSync(path.join(process.env.DATA_DIR || './data', 'app.sqlite'), {
    readOnly: true,
  });
  try {
    const result = readDiagnostic(db, (process.argv[2] || '').toLowerCase());
    if (typeof result === 'string') console.log(result);
    else {
      console.error('诊断报告不存在或已过期');
      process.exitCode = 1;
    }
  } finally {
    db.close();
  }
}
