import { contentUrl } from './fenbi.mjs';

export const NON_CONTENT = /<!--[^]*?(?:-->|$)|<(script|style|iframe|object|svg|template|math)\b[^>]*>[^]*?(?:<\/\1\s*>|$)/gi;

export function contentImages(source, field, plain) {
  if (typeof source !== 'string') return [];
  const tags = source.slice(0, 64000).replace(NON_CONTENT, '').matchAll(/<[a-z](?:"[^"]*"|'[^']*'|[^'">])*>/gi);
  const images = [];
  for (const [tag] of tags) {
    if (!/^<img\b/i.test(tag)) continue;
    const attrs = new Map();
    for (const [, name, , quoted, bare] of tag.slice(4, -1).matchAll(/\s+([^\s=/>]+)(?:\s*=\s*(?:(["'])([\s\S]*?)\2|([^\s>]+)))?/g)) {
      const key = name.toLowerCase();
      if (!attrs.has(key)) attrs.set(key, quoted ?? bare);
    }
    try {
      images.push({ address: contentUrl(plain(attrs.get('src'))).href, alt: plain(attrs.get('alt')).slice(0, 100), field });
    } catch { /* unsupported image reference */ }
    if (images.length >= 8) break;
  }
  return images;
}

export function imageView(images) {
  return images.map(({ id, field, alt }) => ({ id, field, alt }));
}
