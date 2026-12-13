import { fileLinkInfo } from '../../../../shared/chat/file-links.ts';
export { fileLinkInfo, downloadLinkInfo } from '../../../../shared/chat/file-links.ts';
import { getDomain } from 'tldts';

// Markdown otherwise interprets bare "file.js:12" as a URL scheme.
export function isFileLineLink(href: any) {
  return Boolean(fileLinkInfo(href)?.line);
}

// Keep trailing punctuation outside the pill, but on the same line as its file.
export function rehypeFileReferences() {
  return (tree: any) => {
    function visit(node: { children: any[] }) {
      if (!node.children) return;
      node.children.forEach(visit);
      const children = [];
      for (let i = 0; i < node.children.length; i++) {
        const child = node.children[i],
          next = node.children[i + 1];
        const punctuation =
          next?.type === 'text' && next.value.match(/^[。，、；：！？,.!?;:）)\]】》」』]+/)?.[0];
        if (
          child.tagName === 'a' &&
          fileLinkInfo(child.properties?.href) &&
          punctuation &&
          !child.children?.some((part: any) => part.tagName === 'img')
        ) {
          children.push({
            type: 'element',
            tagName: 'span',
            properties: { className: ['file-reference'] },
            children: [
              child,
              {
                type: 'element',
                tagName: 'span',
                properties: { className: ['file-reference-punctuation'] },
                children: [{ type: 'text', value: punctuation }],
              },
            ],
          });
          const rest = next.value.slice(punctuation.length);
          if (rest) children.push({ ...next, value: rest });
          i++;
        } else children.push(child);
      }
      node.children = children;
    }
    visit(tree);
  };
}

export function websiteInfo(href: string | URL) {
  if (typeof href !== 'string' || !/^(?:https?:\/\/|\/\/)/i.test(href)) return null;
  try {
    const url = new URL(href, 'https://localhost');
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    return {
      hostname: url.hostname,
      domain: getDomain(url.hostname, { allowPrivateDomains: true }) || url.hostname,
    };
  } catch {
    return null;
  }
}
