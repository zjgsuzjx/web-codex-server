const key = 'starvalley.live.last-denial';
const kinds = ['origin', 'csrf', 'html', 'json', 'other'] as const;
const rayPattern = /^[a-f0-9]{12,24}-[a-z]{3}$/i;

export function sendDenial(headers: Headers, binary: boolean, remember = true) {
  const source = headers.get('x-workspace-denial');
  const type = headers.get('content-type') || '';
  const kind =
    source === 'origin' || source === 'csrf'
      ? source
      : type.includes('text/html')
        ? 'html'
        : type.includes('json')
          ? 'json'
          : 'other';
  const ray = headers.get('cf-ray') || '';
  const event = { time: Date.now(), binary, kind, ray: rayPattern.test(ray) ? ray : null };
  try {
    if (remember) localStorage.setItem(key, JSON.stringify(event));
  } catch {
    /* Storage is optional. */
  }
  const reason =
    kind === 'csrf'
      ? '安全令牌已失效，请刷新页面'
      : kind === 'origin'
        ? '应用拒绝了请求来源'
        : '请查看连接诊断报告';
  return Object.assign(
    new Error((binary ? '文件分块' : '通信请求') + '被拒绝（HTTP 403），' + reason),
    { status: 403, denial: event },
  );
}

// Rebuild from an allowlist. Never copy arbitrary browser storage into a report.
export function recentDenial() {
  try {
    const v = JSON.parse(localStorage.getItem(key) || 'null');
    if (!v) return;
    if (!Number.isSafeInteger(v.time) || v.time > Date.now() || Date.now() - v.time > 30 * 60000) {
      localStorage.removeItem(key);
      return;
    }
    if (typeof v.binary !== 'boolean' || !kinds.includes(v.kind)) return;
    return {
      at: new Date(v.time).toISOString(),
      status: 403,
      binary: v.binary,
      kind: v.kind as (typeof kinds)[number],
      cfRay: typeof v.ray === 'string' && rayPattern.test(v.ray) ? v.ray : null,
    };
  } catch {
    return;
  }
}
