import { sendDenial } from './send-denial.ts';

// Same message boundaries as WebSocket. Reads and writes have independent
// lifetimes so a long-running RPC never blocks e.g. an interrupt request.
export class HttpSocket {
  readyState = 0;
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onclose?: (event: { code: number; failure?: Error }) => void;
  private url =
    '/api/live/' +
    Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
      b.toString(16).padStart(2, '0'),
    ).join('');
  private headers: Record<string, string>;
  private controller = new AbortController();
  private timer?: ReturnType<typeof setTimeout>;
  private writes = Promise.resolve();
  private sequence = 0;
  private queued = 0;

  private observe?: (action: string, status: number, ms: number) => void;
  constructor(
    csrf: string,
    stream: boolean,
    diagnostic?: { id?: string; observe: (action: string, status: number, ms: number) => void },
  ) {
    this.headers = { 'x-csrf-token': csrf };
    if (diagnostic?.id) this.headers['x-diagnostic-id'] = diagnostic.id;
    this.observe = diagnostic?.observe;
    this.watch(8000);
    queueMicrotask(() => this.read(stream).catch(() => this.close(1006)));
  }
  private watch(ms: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.close(1006), ms);
  }
  private async request(action: string, body?: BodyInit, headers?: Record<string, string>) {
    const start = performance.now();
    const response = await fetch(this.url + '/' + action, {
      method: 'POST',
      credentials: 'same-origin',
      mode: 'same-origin',
      redirect: 'error',
      headers: { ...this.headers, ...headers },
      body,
      signal: this.controller.signal,
    });
    this.observe?.(action, response.status, Math.round(performance.now() - start));
    if (!response.ok) {
      const expired =
        response.status === 401 ||
        (response.status === 403 && response.headers.get('x-workspace-denial') === 'csrf');
      if (response.status === 403 && action === 'send') {
        const failure = sendDenial(
          response.headers,
          headers?.['x-live-binary'] === '1',
          !this.observe,
        );
        this.close(expired ? 4001 : 4003, failure);
      } else if (expired) this.close(4001);
      throw Error('连接失败');
    }
    return response;
  }
  private opened() {
    if (this.readyState !== 0) return;
    this.readyState = 1;
    this.onopen?.();
  }
  private async read(stream: boolean) {
    if (!stream) {
      let action = 'open';
      while (!this.controller.signal.aborted) {
        const messages = await (await this.request(action)).json();
        if (!Array.isArray(messages)) throw Error('响应格式无效');
        if (this.controller.signal.aborted) return;
        this.watch(30000);
        this.opened();
        for (const message of messages) this.onmessage?.({ data: JSON.stringify(message) });
        action = 'poll';
      }
      return;
    }
    const response = await this.request('stream');
    if (!response.headers.get('content-type')?.startsWith('text/event-stream'))
      throw Error('响应格式无效');
    const reader = response.body!.getReader(),
      decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (this.controller.signal.aborted) return;
      if (done) throw Error('连接已断开');
      buffer += decoder.decode(value, { stream: true });
      let end;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (frame.startsWith('event: expired\n')) return this.close(4001);
        if (frame === ': heartbeat') this.observe?.('heartbeat', 200, 0);
        this.watch(35000);
        this.opened();
        if (frame.startsWith('data: ')) this.onmessage?.({ data: frame.slice(6) });
      }
    }
  }
  send(data: Parameters<WebSocket['send']>[0]) {
    if (++this.queued > 64) return this.close(1013);
    const binary = typeof data !== 'string';
    const body = binary
      ? data instanceof Blob
        ? data
        : ArrayBuffer.isView(data)
          ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice()
          : new Uint8Array(data).slice()
      : new TextEncoder().encode(data);
    this.writes = this.writes
      .then(async () => {
        if (this.readyState !== 1) return;
        const timeout = setTimeout(() => this.close(1006), 30000);
        try {
          await this.request('send', body, {
            'Content-Type': 'application/octet-stream',
            'x-live-binary': binary ? '1' : '0',
            'x-live-sequence': String(this.sequence++),
          });
        } finally {
          this.queued--;
          clearTimeout(timeout);
        }
      })
      .catch(() => this.close(1006));
  }
  close(code = 1000, failure?: Error) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    clearTimeout(this.timer);
    this.controller.abort();
    if (code !== 4001)
      void fetch(this.url + '/close', {
        method: 'POST',
        headers: this.headers,
        mode: 'same-origin',
        redirect: 'error',
        keepalive: true,
      }).catch(() => {});
    this.onclose?.({ code, failure });
  }
}
