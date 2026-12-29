import { EventEmitter } from 'node:events';
import express, { type Express, type Response } from 'express';
import type { ClientSocket } from './types.ts';
import { skinDevice } from '../shared/settings/skins.ts';

// One authenticated browser tab owns one connection across its ordered POSTs.
class HttpConnection extends EventEmitter implements ClientSocket {
  user: ClientSocket['user'];
  sessionHash: string;
  device: ClientSocket['device'];
  alive = true;
  readyState: 1 | 3 = 1;
  stream: boolean;
  response?: Response;
  frames: string[] = [];
  bytes = 0;
  sequence = 0;
  deadline = Date.now() + 45000;
  timer?: NodeJS.Timeout;

  constructor(user: ClientSocket['user'], device: ClientSocket['device'], stream: boolean) {
    super();
    this.user = user;
    this.sessionHash = user.session_hash!;
    this.device = device;
    this.stream = stream;
  }
  get bufferedAmount() {
    return this.bytes + (this.response?.writableLength || 0);
  }
  send(data: string) {
    if (this.stream && this.response) this.response.write('data: ' + data + '\n\n');
    else {
      this.frames.push(data);
      this.bytes += Buffer.byteLength(data);
      if (this.response) this.flush();
    }
  }
  flush() {
    const res = this.response;
    if (!res) return;
    clearTimeout(this.timer);
    this.response = undefined;
    res.type('json').end('[' + this.frames.join(',') + ']');
    this.frames = [];
    this.bytes = 0;
  }
  receive(res: Response) {
    this.response = res;
    res.on('close', () => {
      if (this.response === res) this.close();
    });
    if (this.stream) {
      res.set({
        'Content-Type': 'text/event-stream; charset=utf-8',
        'X-Accel-Buffering': 'no',
        'Cache-Control': 'no-store, no-transform',
      });
      for (const frame of this.frames) res.write('data: ' + frame + '\n\n');
      this.frames = [];
      this.bytes = 0;
      this.timer = setInterval(() => {
        if (this.bufferedAmount > 8 * 1024 * 1024) this.close();
        else res.write(': heartbeat\n\n');
      }, 12000);
    } else if (this.frames.length) this.flush();
    else this.timer = setTimeout(() => this.flush(), 18000);
  }
  close(code = 1000) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    clearTimeout(this.timer);
    if (this.stream) this.response?.end(code === 4001 ? 'event: expired\ndata: {}\n\n' : undefined);
    else this.response?.sendStatus(code === 4001 ? 401 : 410);
    this.emit('close');
  }
}

export function httpConnections(app: Express, attach: (ws: ClientSocket) => void, limit: number) {
  const connections = new Map<string, HttpConnection>();
  const reap = setInterval(() => {
    for (const peer of connections.values()) {
      if (peer.user.expires && peer.user.expires <= Date.now()) peer.close(4001);
      else if (peer.deadline < Date.now()) peer.close();
    }
  }, 5000);
  // The /api session, origin and CSRF middleware runs before all these routes.
  app.post(
    '/api/live/:id/:action',
    express.raw({ type: 'application/octet-stream', limit, inflate: false }),
    (req, res) => {
      const { id, action } = req.params;
      if (!/^[a-f0-9]{32}$/.test(id)) return res.sendStatus(400);
      const peer = connections.get(id);
      // Aborting a streaming response can release the peer before the close POST arrives.
      if (!peer && action === 'close') return res.sendStatus(204);
      if (action === 'stream' || action === 'open') {
        if (peer) return res.sendStatus(409);
        const client = new HttpConnection(
          req.user,
          skinDevice(req.headers['user-agent']),
          action === 'stream',
        );
        connections.set(id, client);
        client.once('close', () => connections.delete(id));
        attach(client);
        if (client.readyState === 3) return res.sendStatus(429);
        client.receive(res);
        return;
      }
      if (!peer || peer.sessionHash !== req.user.session_hash || peer.user.id !== req.user.id)
        return res.sendStatus(410);
      if (action === 'close') {
        peer.close();
        return res.sendStatus(204);
      }
      if (action === 'poll' && !peer.stream && !peer.response) {
        peer.deadline = Date.now() + 45000;
        return peer.receive(res);
      }
      if (action === 'send' && Buffer.isBuffer(req.body)) {
        if (req.get('x-live-sequence') !== String(peer.sequence)) return res.sendStatus(409);
        peer.sequence++;
        peer.deadline = Date.now() + (peer.stream ? 120000 : 45000);
        peer.emit('message', req.body, req.get('x-live-binary') === '1');
        return res.sendStatus(204);
      }
      return res.sendStatus(400);
    },
  );
  return () => {
    clearInterval(reap);
    for (const peer of connections.values()) peer.close();
  };
}
