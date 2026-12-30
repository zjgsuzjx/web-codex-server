import { recentDenial } from '../lib/send-denial.ts';
import {
  blank,
  conclusions,
  elapsed,
  probe,
  type Check,
  type EventPoint,
  type Key,
} from './checks.ts';

function timing() {
  const n = performance.getEntriesByType('navigation')[0] as
    | PerformanceNavigationTiming
    | undefined;
  if (!n) return {};
  return {
    protocol: n.nextHopProtocol,
    transferBytes: n.transferSize,
    dnsMs: Math.round(n.domainLookupEnd - n.domainLookupStart),
    connectMs: Math.round(n.connectEnd - n.connectStart),
    tlsMs: n.secureConnectionStart ? Math.round(n.connectEnd - n.secureConnectionStart) : null,
    ttfbMs: Math.round(n.responseStart - n.requestStart),
    navigation: n.type,
  };
}
export function report(extended: boolean, hash = '') {
  return {
    hash,
    format: 'starvalley-connection-v1',
    started: new Date().toISOString(),
    site: location.origin,
    extended,
    navigation: timing(),
    recentSendDenial: recentDenial(),
    checks: blank(),
    serverEvents: [] as EventPoint[],
    findings: [] as string[],
    observations: [] as EventPoint[],
    completed: '',
    stopped: false,
    limits:
      '仅反映本次同源测试。DNS、连接或 TLS 耗时为零可能表示连接复用。浏览器无法读取中间设备日志、证书链或 WebSocket 失败握手的 HTTP 状态。',
  };
}
type Report = ReturnType<typeof report>;
class Problem extends Error {}
async function json(path: string, row: Check, signal: AbortSignal, csrf?: string, id?: string) {
  const ctrl = new AbortController(),
    start = performance.now();
  const abort = () => ctrl.abort();
  signal.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, 8000);
  try {
    const r = await fetch('/api/' + path, {
      method: csrf ? 'POST' : 'GET',
      headers: csrf ? { 'x-csrf-token': csrf, ...(id ? { 'x-diagnostic-id': id } : {}) } : {},
      cache: 'no-store',
      mode: 'same-origin',
      redirect: 'error',
      signal: ctrl.signal,
    });
    const ev = row.evidence;
    ev.status = r.status;
    ev.headersMs = elapsed(start);
    const ray = r.headers.get('cf-ray');
    if (ray && /^[a-f0-9]{12,24}-[A-Z]{3}$/i.test(ray)) ev.cfRay = ray;
    ev.json = !!r.headers.get('content-type')?.includes('application/json');
    const date = Date.parse(r.headers.get('date') || '');
    if (Number.isFinite(date)) ev.approxClockDeltaMs = Date.now() - date;
    if (!r.ok) {
      const labels: Record<number, string> = {
        401: '会话失效',
        403: '请求被拒绝',
        404: '接口不存在',
        429: '请求或连接过多',
        502: '上游异常',
        504: '网关超时',
      };
      throw new Problem('HTTP ' + r.status + ' · ' + (labels[r.status] || '请求失败'));
    }
    if (!ev.json) throw new Problem('返回内容不是 JSON，可能是验证页或代理提示页');
    return await r.json();
  } catch (e) {
    if (e instanceof Problem) throw e;
    throw new Problem(
      ctrl.signal.aborted
        ? '等待超过 8 秒'
        : e instanceof SyntaxError
          ? 'JSON 格式异常'
          : '请求未完成，未获得有效响应',
    );
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
}
export async function run(data: Report, signal: AbortSignal, update: () => void) {
  const start = performance.now();
  const rows = data.checks;
  const observe = (e: Event) => {
    if (data.observations.length < 50)
      data.observations.push({
        ms: elapsed(start),
        stage: e.type === 'visibilitychange' ? document.visibilityState : e.type,
        status: 0,
      });
  };
  const events = ['online', 'offline', 'securitypolicyviolation', 'visibilitychange'];
  for (const e of events) window.addEventListener(e, observe);
  async function step(k: Key, test: (row: Check) => Promise<string | void> | string | void) {
    const row = rows[k];
    if (signal.aborted) {
      row.state = '跳过';
      row.detail = '已停止';
      return;
    }
    const t = performance.now();
    row.state = '检测中';
    update();
    try {
      const detail = await test(row);
      if (detail) row.detail = detail;
      if (row.state === '检测中') row.state = '通过';
    } catch (e) {
      row.state = '失败';
      row.detail = e instanceof Problem ? e.message : '检测异常，未获得有效结果';
    } finally {
      if (signal.aborted) {
        row.state = '跳过';
        row.detail = '已停止';
      }
      row.duration = elapsed(t);
      update();
    }
  }
  let csrf = '',
    id: string | undefined;
  try {
    await step('browser', (row) => {
      const browser =
        navigator.userAgent.match(/(?:Edg|Firefox|Chrome|Version)\/[\d]+/g)?.slice(-1)[0] || '其他';
      const agent = {
        browser,
        online: navigator.onLine,
        cookies: navigator.cookieEnabled,
        https: location.protocol === 'https:',
        secureContext: isSecureContext,
        ws: typeof WebSocket !== 'undefined',
        streams: typeof ReadableStream !== 'undefined',
        worker: !!navigator.serviceWorker?.controller,
        visible: document.visibilityState,
      };
      row.evidence = agent;
      if (!agent.online || !agent.cookies || !agent.ws || !agent.streams || !agent.secureContext)
        row.state = '注意';
      return [
        browser,
        agent.online ? '在线' : '离线',
        agent.https ? 'HTTPS' : 'HTTP',
        agent.cookies ? '允许 Cookie' : 'Cookie 受限',
      ].join(' · ');
    });
    await step('health', async (row) => {
      const v = await json('health', row, signal);
      if (v?.status !== 'ok') throw new Problem('服务未返回预期健康状态');
      const rev =
        typeof v.revision === 'string' && /^[a-f0-9]{7,64}$/i.test(v.revision)
          ? v.revision.slice(0, 12)
          : '未标记';
      row.evidence.revision = rev;
      return 'HTTP 200 · 服务正常 · 版本 ' + rev;
    });
    await step('assets', async (row) => {
      const ctrl = new AbortController();
      const abort = () => ctrl.abort();
      signal.addEventListener('abort', abort, { once: true });
      const timer = setTimeout(abort, 12000);
      const options: RequestInit = {
        cache: 'no-store',
        mode: 'same-origin',
        redirect: 'error',
        signal: ctrl.signal,
      };
      try {
        const home = await fetch('/', options);
        row.evidence.homeStatus = home.status;
        if (!home.ok) throw new Problem('首页 HTTP ' + home.status);
        const html = await home.text();
        const file = html.match(
          /<script\b[^>]*\bsrc=["'](\/assets\/index-[\w-]{5,24}\.js|\/src\/main\.tsx)["']/i,
        )?.[1];
        if (!file) throw new Problem('首页缺少预期脚本，可能被替换或重定向');
        row.evidence.entry = file;
        const asset = await fetch(file, options);
        row.evidence.scriptStatus = asset.status;
        if (!asset.ok) throw new Problem('主脚本 HTTP ' + asset.status);
        if (!/javascript|ecmascript/i.test(asset.headers.get('content-type') || ''))
          throw new Problem('脚本类型异常');
        const bytes = (await asset.arrayBuffer()).byteLength;
        if (!bytes) throw new Problem('脚本内容为空');
        row.evidence.bytes = bytes;
        return file.split('/').pop() + ' · ' + Math.ceil(bytes / 1024) + ' KiB';
      } catch (e) {
        if (e instanceof Problem) throw e;
        throw new Problem(ctrl.signal.aborted ? '入口资源加载超过 12 秒' : '入口资源加载失败');
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
      }
    });
    await step('session', async (row) => {
      const v = await json('session', row, signal);
      if (v?.user === null) {
        row.state = '注意';
        return '未登录或会话已过期';
      }
      if (typeof v?.user?.csrf !== 'string' || !v.user.csrf) throw new Problem('缺少会话校验信息');
      csrf = v.user.csrf;
      return '已登录 · 已获得会话校验信息';
    });
    const skip = (row: Check, detail = '需有效登录会话') => {
      row.state = '跳过';
      row.detail = detail;
    };
    await step('trace', async (row) => {
      if (!csrf) return skip(row);
      const v = await json('diagnostics/start', row, signal, csrf);
      if (
        typeof v?.id !== 'string' ||
        !/^[0-9a-f-]{36}$/.test(v.id) ||
        !Number.isSafeInteger(v.connections)
      )
        throw new Problem('无法关联服务端记录');
      id = v.id;
      row.evidence.connections = v.connections;
      if (v.connections >= 5) row.state = '注意';
      return '同源 POST 校验通过 · 已有连接 ' + v.connections + ' / 5';
    });
    for (const mode of ['ws', 'sse', 'poll'] as const)
      await step(mode, (row) =>
        csrf ? probe(mode, csrf, id, data.extended, signal, row, update) : skip(row),
      );
    await step('upload', (row) => {
      if (!csrf || !id) return skip(row, '需要有效会话和服务端诊断记录');
      const mode = (['ws', 'sse', 'poll'] as const).find((k) =>
        ['通过', '注意'].includes(rows[k].state),
      );
      if (!mode) return skip(row, '没有可用的双向通道');
      return probe(mode, csrf, id, false, signal, row, update, true);
    });
    await step('result', async (row) => {
      if (!id) return skip(row, '未获得服务端记录编号');
      const v = await json('diagnostics/result', row, signal, csrf, id);
      if (!Array.isArray(v?.events)) throw new Problem('服务端记录格式异常');
      for (const e of v.events.slice(0, 100)) {
        if (
          typeof e?.stage === 'string' &&
          /^(ws\/(session|csrf|origin|plain-http|received|upgraded|message|closed)|http\/(stream|open|send|binary|poll|close)(\/finish)?|upload\/(begin|received|ack|verified|invalid))$/.test(
            e.stage,
          ) &&
          Number.isSafeInteger(e.ms) &&
          Number.isSafeInteger(e.status)
        )
          data.serverEvents.push({ ms: e.ms, stage: e.stage, status: e.status });
      }
      if (!data.serverEvents.length) row.state = '注意';
      return '应用记录 ' + data.serverEvents.length + ' 条事件 · 时间相对服务端检测开始';
    });
  } finally {
    for (const e of events) window.removeEventListener(e, observe);
    data.stopped = signal.aborted;
    data.completed = new Date().toISOString();
    data.findings = conclusions(rows, data.serverEvents);
    const denial = data.recentSendDenial;
    if (denial) {
      const reason =
        denial.kind === 'csrf'
          ? '应用报告令牌失效，请刷新登录状态。'
          : denial.kind === 'origin'
            ? '应用报告请求来源无效，请核对站点配置。'
            : '未收到应用鉴权标记，需结合网关日志核对来源。';
      data.findings.unshift(
        '本浏览器近 30 分钟有' +
          (denial.binary ? '文件分块' : '普通通信请求') +
          '收到 HTTP 403。' +
          reason,
      );
    }
    if (data.stopped) data.findings.unshift('检测已停止，以下为部分结果。');
    if (data.observations.some((e) => e.stage === 'securitypolicyviolation'))
      data.findings.push('检测期间浏览器报告内容安全策略违规，请结合控制台核对被阻止的资源。');
    update();
  }
}
