// The identifier is independent of report contents, login details and trace IDs.
export async function newHash() {
  const seed = crypto.getRandomValues(new Uint8Array(32));
  const bytes = crypto.subtle ? new Uint8Array(await crypto.subtle.digest('SHA-256', seed)) : seed;
  return Array.from(bytes.subarray(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function saveReport(hash: string, body: string) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 9000);
  try {
    const r = await fetch('/api/diagnostics/reports', {
      method: 'POST',
      mode: 'same-origin',
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json', 'X-Diagnostic-Report': 'save-confirmed' },
      body,
      signal: ctrl.signal,
      keepalive: true,
    });
    if (!r.ok) return 'HTTP ' + r.status;
    const result = await r.json();
    return result?.saved === true && result.hash === hash ? '' : '服务器未确认保存';
  } catch {
    return ctrl.signal.aborted ? '保存超时' : '未收到保存确认';
  } finally {
    clearTimeout(timer);
  }
}
