import { randomUUID } from 'node:crypto';
import type { Express } from 'express';
import type { ClientSocket } from './types.ts';

interface Trace {
  session: string;
  started: number;
  events: { ms: number; stage: string; status: number }[];
  uploadStarted?: boolean;
}

// One short-lived, bounded trace per run. Neither request bodies nor identifiers
// from the workspace go into the event list.
export function connectionDiagnostics(app: Express, count: (uid: string) => number) {
  const traces = new Map<string, Trace>();
  function get(id: string | null | undefined) {
    const trace = id && traces.get(id);
    if (trace && Date.now() - trace.started < 600000) return trace;
  }
  function record(trace: Trace, stage: string, status = 0) {
    if (trace.events.length < 100)
      trace.events.push({ ms: Date.now() - trace.started, stage, status });
  }
  function prune() {
    for (const [id] of traces) if (!get(id)) traces.delete(id);
  }
  app.post('/api/diagnostics/start', (req, res) => {
    prune();
    if (
      traces.size >= 256 ||
      [...traces.values()].filter((t) => t.session === req.user.session_hash).length >= 8
    )
      return res.sendStatus(429);
    const id = randomUUID();
    traces.set(id, { session: req.user.session_hash!, started: Date.now(), events: [] });
    res.json({ id, connections: count(req.user.id), serverTime: Date.now() });
  });
  app.get('/ws', (req, res, next) => {
    const id = req.query.diagnostic;
    if (typeof id !== 'string') return next();
    const trace = get(id);
    if (trace) record(trace, 'ws/plain-http', 426);
    res.status(426).set('Upgrade', 'websocket').end();
  });
  app.post('/api/diagnostics/result', (req, res) => {
    const id = req.get('X-Diagnostic-Id');
    const trace = get(id);
    if (!id || !trace || trace.session !== req.user.session_hash) return res.sendStatus(404);
    res.json({ events: trace.events, serverTime: Date.now() });
    traces.delete(id);
  });
  app.post('/api/live/:id/:action', (req, res, next) => {
    const trace = get(req.get('X-Diagnostic-Id'));
    const action = req.params.action;
    if (
      trace &&
      trace.session === req.user.session_hash &&
      ['stream', 'open', 'poll', 'send', 'close'].includes(action)
    ) {
      const stage = action === 'send' && req.get('x-live-binary') === '1' ? 'binary' : action;
      record(trace, 'http/' + stage);
      res.once('finish', () => record(trace, 'http/' + stage + '/finish', res.statusCode));
    }
    next();
  });
  return {
    prune,
    beginUpload(id: unknown, session: string) {
      const trace = typeof id === 'string' ? get(id) : undefined;
      if (!trace || trace.session !== session || trace.uploadStarted) return;
      trace.uploadStarted = true;
      record(trace, 'upload/begin');
      return (stage: 'received' | 'ack' | 'verified' | 'invalid') =>
        record(trace, 'upload/' + stage);
    },
    upgrade(
      id: string | null | undefined,
      session: string | undefined,
      origin: boolean,
      csrf: boolean,
    ) {
      const trace = get(id);
      if (!trace) return;
      if (session && trace.session !== session) return;
      if (!session) record(trace, 'ws/session', 401);
      else if (!origin) record(trace, 'ws/origin', 401);
      else if (!csrf) record(trace, 'ws/csrf', 401);
      else {
        record(trace, 'ws/received');
        return (peer: ClientSocket) => {
          record(trace, 'ws/upgraded', 101);
          peer.on('message', () => record(trace, 'ws/message'));
          peer.on('close', (code: number) => record(trace, 'ws/closed', code));
        };
      }
    },
  };
}
