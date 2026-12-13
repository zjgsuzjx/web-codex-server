// Explicit download labels and sandbox artifacts bypass the code viewer.
export function downloadLinkInfo(href: string, label: string, threadId: string | number | boolean) {
  if (!threadId || typeof href !== 'string') return null;
  const sandbox = href.startsWith('sandbox:');
  const file = fileLinkInfo(sandbox ? href.slice(8) : href);
  if (!file || (!sandbox && !/(?:下载|download\b|save\s+(?:file|as)\b)/i.test(label || '')))
    return null;
  return {
    ...file,
    url: `/api/threads/${encodeURIComponent(threadId)}/download?path=${encodeURIComponent(file.path)}`,
  };
}

export function fileLinkInfo(href: string) {
  if (typeof href !== 'string' || !href || /^(?:\/\/|#|\/api(?:\/|$))/i.test(href)) return null;
  const [encodedPath, fragment = ''] = href.split('#');
  let path;
  try {
    path = decodeURIComponent(encodedPath);
  } catch {
    return null;
  }
  if (/[\x00-\x1f\x7f?]/.test(path)) return null;
  const suffix = path.match(/:(\d+)(?::(\d+))?$/);
  if (suffix) {
    if (!/\.[a-z\d]+$/i.test(path.slice(0, suffix.index))) return null;
    path = path.slice(0, suffix.index);
  }
  // A colon must be a line suffix, never an encoded URL scheme.
  if (!path || path.includes(':') || /^(?:\/\/|\/api(?:\/|$))/.test(path)) return null;
  const anchor = fragment.match(/^L(\d+)(?:-L?\d+)?$/i);
  const line = Number(suffix?.[1] || anchor?.[1]) || null;
  return { path, line, column: Number(suffix?.[2]) || null };
}
