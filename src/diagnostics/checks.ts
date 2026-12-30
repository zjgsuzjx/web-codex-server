import { HttpSocket } from '../lib/http-socket.ts';

export type State = '等待' | '检测中' | '通过' | '注意' | '失败' | '跳过';
export type EventPoint = { ms: number; stage: string; status: number; duration?: number };
export interface Check {
  title: string;
  state: State;
  detail: string;
  duration?: number;
  evidence: Record<string, unknown>;
}
export const names = {
  browser: '浏览器与网络环境',
  health: '站点响应与版本',
  assets: '工作区首页与主脚本',
  session: '登录会话',
  trace: '身份验证与服务端记录',
  ws: 'WebSocket',
  sse: 'SSE 事件流',
  poll: 'HTTPS 长轮询',
  upload: '文件上传与完整性校验',
  result: '服务端交叉验证',
};
export type Key = keyof typeof names;
export type Checks = Record<Key, Check>;
export function blank() {
  return Object.fromEntries(
    Object.entries(names).map(([id, title]) => [
      id,
      { title, state: '等待', detail: '', evidence: {} },
    ]),
  ) as Checks;
}
export const elapsed = (start: number) => Math.round(performance.now() - start);

export function probe(
  mode: 'ws' | 'sse' | 'poll',
  csrf: string,
  id: string | undefined,
  extended: boolean,
  signal: AbortSignal,
  row: Check,
  update: () => void,
  upload = false,
) {
  return new Promise<void>((resolve) => {
    const started = performance.now(),
      latencies: number[] = [],
      http: EventPoint[] = [];
    const evidence = (row.evidence = { latencies, http } as Record<string, unknown>);
    const bytes = 1024 * 1024;
    let uploadId = '';
    if (upload) Object.assign(evidence, { transport: mode, bytes, stage: 'connect' });
    let channel: WebSocket | HttpSocket,
      finished = false,
      ready = false,
      opened = false,
      heartbeat = false,
      emptyPoll = false;
    let timer: ReturnType<typeof setTimeout>,
      next: ReturnType<typeof setTimeout>,
      sent = 0,
      waiting = 0;
    function finish(state: State, detail: string) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(next);
      signal.removeEventListener('abort', cancel);
      row.state = state;
      row.detail = detail;
      channel?.close();
      resolve();
    }
    const cancel = () => finish('跳过', '已停止');
    signal.addEventListener('abort', cancel, { once: true });
    function watch(ms: number, stage: string) {
      clearTimeout(timer);
      row.detail = stage;
      update();
      timer = setTimeout(() => finish('失败', stage + '超时（' + ms / 1000 + ' 秒）'), ms);
    }
    function ping() {
      if (finished) return;
      waiting = latencies.length + 1;
      watch(10000, '等待第 ' + waiting + ' 次往返响应');
      sent = performance.now();
      channel.send(JSON.stringify({ id: waiting, method: 'connection/ping', params: {} }));
    }
    watch(8000, mode === 'ws' ? '等待握手' : '等待首帧');
    try {
      channel =
        mode === 'ws'
          ? new WebSocket(
              (location.protocol === 'https:' ? 'wss' : 'ws') +
                '://' +
                location.host +
                '/ws?csrf=' +
                encodeURIComponent(csrf) +
                (id ? '&diagnostic=' + id : ''),
            )
          : new HttpSocket(csrf, mode === 'sse', {
              id,
              observe(stage, status, ms) {
                if (finished) return;
                if (stage === 'heartbeat') heartbeat = true;
                if (stage === 'poll' && ms >= 16000) emptyPoll = true;
                if (http.length < 64)
                  http.push({ stage, status, ms: elapsed(started), duration: ms });
              },
            });
    } catch (error) {
      evidence.error =
        error instanceof DOMException && error.name === 'SecurityError'
          ? 'SecurityError'
          : 'constructor';
      return finish('失败', '浏览器无法创建连接');
    }
    channel.onopen = () => {
      if (finished) return;
      opened = true;
      evidence.openMs = elapsed(started);
      watch(8000, '等待工作区就绪事件');
    };
    channel.onclose = (event: { code: number; failure?: Error }) => {
      if (finished) return;
      evidence.closeCode = event.code;
      if (event.failure && 'denial' in event.failure) evidence.denial = event.failure.denial;
      const failed = http.find((e) => e.status >= 400);
      finish(
        '失败',
        (upload ? row.detail + ' · ' : '') +
          (failed ? 'HTTP ' + failed.status + ' · ' : '') +
          (opened ? '连接中断' : '未建立连接') +
          '（关闭码 ' +
          event.code +
          '）',
      );
    };
    channel.onmessage = (event: { data: string }) => {
      if (finished) return;
      // Never retain application events or RPC payloads.
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return finish('失败', '返回了无法解析的消息');
      }
      if (!ready && msg?.type === 'ready') {
        ready = true;
        evidence.readyMs = elapsed(started);
        if (upload) {
          evidence.stage = 'begin';
          watch(10000, '等待上传初始化');
          channel.send(
            JSON.stringify({
              id: 1,
              method: 'upload/begin',
              params: { scope: 'diagnostic', diagnosticId: id, size: bytes },
            }),
          );
          return;
        }
        ping();
        return;
      }
      if (upload && ready) {
        if (msg?.type === 'error' || (msg?.id != null && msg.error)) {
          if (Number.isInteger(msg.error?.status)) evidence.rpcStatus = msg.error.status;
          return finish('失败', row.detail + '时应用返回错误');
        }
        if (evidence.stage === 'begin' && msg?.id === 1) {
          if (
            typeof msg.result?.uploadId !== 'string' ||
            msg.result.chunkSize !== bytes ||
            msg.result.offset !== 0
          )
            return finish('失败', '上传初始化结果异常');
          uploadId = msg.result.uploadId;
          evidence.beginMs = elapsed(started);
          evidence.stage = 'chunk';
          watch(30000, '等待 1 MiB 分块回执');
          channel.send(new Uint8Array(bytes));
        } else if (evidence.stage === 'chunk' && msg?.type === 'upload/ack') {
          if (msg.uploadId !== uploadId || msg.offset !== bytes)
            return finish('失败', '上传回执与测试分块不一致');
          evidence.ackMs = elapsed(started);
          evidence.stage = 'finish';
          watch(10000, '等待完整性校验');
          channel.send(JSON.stringify({ id: 2, method: 'upload/finish', params: { uploadId } }));
        } else if (evidence.stage === 'finish' && msg?.id === 2) {
          if (msg.result?.verified !== true) return finish('失败', '未确认测试数据完整性');
          evidence.stage = 'verified';
          return finish('通过', names[mode] + ' · 1 MiB 回执与 SHA-256 校验通过');
        }
        return;
      }
      if (!waiting || msg?.id !== waiting) return;
      if (msg.result?.ok !== true) return finish('失败', '往返请求被拒绝');
      waiting = 0;
      latencies.push(elapsed(sent));
      clearTimeout(timer);
      if (latencies.length === 3) {
        const summary = '就绪 ' + evidence.readyMs + ' ms · 往返 ' + latencies.join(' / ') + ' ms';
        if (mode === 'sse' && !heartbeat) return finish('注意', summary + ' · 未观察到心跳');
        if (mode === 'poll' && !emptyPoll)
          return finish('注意', summary + ' · 未观察到完整空闲轮询');
        if (Math.max(...latencies) > 2000) return finish('注意', summary + ' · 延迟较高');
        return finish('通过', summary);
      }
      const delay =
        latencies.length === 1
          ? 350
          : extended
            ? 65000
            : mode === 'ws'
              ? 1800
              : mode === 'sse'
                ? 14000
                : 20000;
      row.detail = '已收到 ' + latencies.length + ' 次响应，' + delay / 1000 + ' 秒后复测';
      update();
      next = setTimeout(ping, delay);
    };
  });
}

export function conclusions(rows: Checks, events: EventPoint[]) {
  const out: string[] = [];
  const failed = (k: Key) => rows[k].state === '失败';
  const usable = (k: Key) => ['通过', '注意'].includes(rows[k].state);
  const seen = (stage: string) => events.some((e) => e.stage === stage);
  if (failed('upload')) {
    const e = rows.upload.evidence;
    const status = (e.http as EventPoint[] | undefined)?.find(
      (point) => point.status >= 400,
    )?.status;
    const denial = e.denial as { kind?: string } | undefined;
    if (status === 403 && denial?.kind === 'csrf') out.push('应用拒绝了安全令牌，请刷新登录状态。');
    else if (status === 403 && denial?.kind === 'origin')
      out.push('应用拒绝了请求来源，请核对站点地址和 PUBLIC_URL。');
    else if (status === 413) out.push('请求体过大，请核对网关与应用的上传大小限制。');
    else if (seen('upload/invalid'))
      out.push('应用收到的数据与固定测试内容不一致，完整性校验失败。');
    else if (seen('upload/verified'))
      out.push('应用已完成校验，但浏览器没有确认结果，请核对返回链路。');
    else if (seen('upload/ack') && e.stage === 'chunk')
      out.push('应用已处理分块并生成回执，浏览器未确认收到。');
    else if (seen('upload/begin') && e.stage === 'chunk' && !seen('upload/received'))
      out.push(
        seen('http/binary')
          ? '应用接到分块请求，但未完成分块读取或校验。'
          : '上传已初始化，但应用没有对应分块记录。请按时间和请求编号核对网关日志，无法仅据此判定拦截方。',
      );
    else out.push('上传未完成，展开上传项查看失败阶段、状态和时序。');
  }
  if (rows.upload.state === '通过')
    out.push('合成分块传输正常。此测试不涉及实际文件内容、项目权限、磁盘空间或解压。');
  if (rows.browser.evidence.online === false) out.push('浏览器报告离线。请先确认设备网络状态。');
  if (failed('health'))
    out.push('健康接口未通过。检查其 HTTP 状态、返回格式和耗时，无法仅凭此项判定服务器宕机。');
  if (failed('assets')) out.push('工作区入口资源异常。请核对站点发布版本、缓存和静态资源响应。');
  if (failed('session')) out.push('会话接口不可用，无法验证登录态。先排查普通 HTTPS 请求。');
  if (rows.session.state === '注意')
    out.push('当前没有有效登录会话。请在同一浏览器登录后重测，未执行的通道不能判定为被拦截。');
  if (failed('trace') || failed('result'))
    out.push(
      '缺少完整服务端记录。检查诊断接口状态、站点版本和会话，无法确认所有请求是否到达应用。',
    );
  if (Number(rows.trace.evidence.connections) >= 5 || rows.ws.evidence.closeCode === 1013)
    out.push('连接数可能已达上限或服务繁忙。关闭多余工作区标签后重测。');
  if (failed('ws')) {
    if (seen('ws/plain-http'))
      out.push(
        '应用收到普通 HTTP 请求，未进入 WebSocket 升级流程。请核对代理是否保留 Upgrade 和 Connection 请求头。',
      );
    else if (seen('ws/session'))
      out.push('应用拒绝了握手，登录会话缺失、失效或已切换。请重新登录后复测。');
    else if (seen('ws/origin'))
      out.push('应用拒绝了握手，Origin 与服务端配置不一致。请核对站点地址和 PUBLIC_URL。');
    else if (seen('ws/csrf')) out.push('应用拒绝了握手，CSRF 校验未通过。刷新登录状态后重测。');
    else if (seen('ws/upgraded'))
      out.push(
        rows.ws.evidence.openMs == null
          ? '服务端已升级，但浏览器未确认。重点核查代理回程及握手超时。'
          : '握手成功后通信失败。结合关闭码、就绪时间和服务端收包记录排查。',
      );
    else if (seen('ws/received'))
      out.push('应用收到升级请求，但没有记录成功升级。核对反向代理转发的握手头和服务日志。');
    else if (usable('result'))
      out.push(
        '本次记录未见 WebSocket 升级请求。可能在浏览器、网络、CDN 或反向代理处中断，也可能关联参数丢失，不能据此认定防火墙拦截。',
      );
    else out.push('WebSocket 测试失败，缺少握手到达应用的证据。');
  }
  for (const k of ['sse', 'poll'] as const) {
    if (!failed(k)) continue;
    const http = rows[k].evidence.http as EventPoint[] | undefined;
    const response = http?.find((e) => e.status >= 400);
    if (response) {
      const advice: Record<number, string> = {
        401: '登录态未通过',
        403: '请求被拒绝，核对会话校验和网关策略',
        404: '核对当前部署是否包含备用接口',
        410: '连接已释放或请求到达其他实例',
        429: '检查连接数限制',
        502: '检查网关到上游的连接',
        504: '网关等待上游超时',
      };
      out.push(
        names[k] +
          ' 的 ' +
          response.stage +
          ' 返回 HTTP ' +
          response.status +
          '，' +
          (advice[response.status] || '请核对该请求的服务端记录') +
          '。',
      );
    } else if (usable('result') && !seen(k === 'sse' ? 'http/stream' : 'http/open')) {
      out.push(names[k] + ' 没有对应的应用层连接记录，需核对鉴权中间件与上游代理。');
    }
  }
  if (failed('sse') && usable('poll'))
    out.push('长轮询可用，事件流失败。检查流式响应是否被缓冲、改写或提前关闭。');
  if (failed('poll'))
    out.push('长轮询未完成。核对 open、poll 和 send 状态码、代理超时与同实例路由。');
  if (failed('ws') && failed('sse') && failed('poll'))
    out.push('三条通道均不可用。优先核对共同的会话、连接数、站点服务和代理策略。');
  const working = (['ws', 'sse', 'poll'] as const).filter(usable);
  if (working.length)
    out.push('本次完成双向通信的通道有 ' + working.map((k) => names[k]).join('、') + '。');
  if (working.length === 3)
    out.push('本次未复现持续断连。间歇性故障请在发生时重测，必要时选择延长检测。');
  return out;
}
