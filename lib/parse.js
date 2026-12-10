/**
 * Dependency-free HTML extraction for SEO checks.
 *
 * Regex based on purpose: the goal is fast single-page analysis, not a robust
 * HTML5 parser. Every extractor is tolerant of malformed markup.
 */

const ATTR_RE = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;

export function getAttr(tag, name) {
  ATTR_RE.lastIndex = 0;
  let m;
  const target = name.toLowerCase();
  while ((m = ATTR_RE.exec(tag)) !== null) {
    if (m[1].toLowerCase() === target) return m[2] ?? m[3] ?? m[4] ?? '';
  }
  return null;
}

export function decodeEntities(text) {
  return String(text)
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => {
      try {
        return String.fromCodePoint(Number(n));
      } catch {
        return ' ';
      }
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => {
      try {
        return String.fromCodePoint(parseInt(n, 16));
      } catch {
        return ' ';
      }
    });
}

export function stripTags(html) {
  return String(html)
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<[^>]+>/g, ' ');
}

export function countWords(text) {
  const source = String(text);
  const cjk = (source.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g) || []).length;
  const latin = (source.match(/[A-Za-z0-9]+(?:['-][A-Za-z0-9]+)*/g) || []).length;
  return { cjk, latin, total: cjk + latin };
}

/**
 * Approximate rendered width in "latin character units": CJK glyphs are about
 * twice as wide as latin letters, and Google truncates SERP snippets by pixel
 * width, not by character count. 50–60 units ≈ 50–60 latin chars ≈ 25–30 CJK chars.
 */
const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

export function displayWidth(text) {
  let width = 0;
  for (const ch of String(text || '')) width += CJK_CHAR_RE.test(ch) ? 2 : 1;
  return width;
}

/** Word-equivalent count: one CJK char ≈ half an English word. */
export function wordEquivalent(words) {
  return Math.round((words.cjk || 0) / 2 + (words.latin || 0));
}

export function extractTitle(html) {
  const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? decodeEntities(m[1]).replace(/\s+/g, ' ').trim() : null;
}

export function extractMetas(html) {
  const out = [];
  const re = /<meta\b[^>]*>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const tag = m[0];
    out.push({
      name: (getAttr(tag, 'name') || '').toLowerCase(),
      property: (getAttr(tag, 'property') || '').toLowerCase(),
      content: getAttr(tag, 'content') ?? '',
      httpEquiv: (getAttr(tag, 'http-equiv') || '').toLowerCase(),
      charset: getAttr(tag, 'charset'),
    });
  }
  return out;
}

export function extractLinks(html) {
  const out = [];
  const re = /<link\b[^>]*>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    out.push({
      rel: (getAttr(m[0], 'rel') || '').toLowerCase(),
      href: getAttr(m[0], 'href') || '',
      hreflang: getAttr(m[0], 'hreflang'),
    });
  }
  return out;
}

export function extractAnchors(html) {
  const out = [];
  // Consume complete tags so markup inside a quoted attribute stays text.
  // Comments, raw-text elements and inert templates do not contain page links.
  const tokens = /<!--[\s\S]*?(?:-->|$)|<(\/?)([a-z][\w:-]*)(?=[\s/>])(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi;
  let templateDepth = 0;
  let token;
  while ((token = tokens.exec(html)) !== null) {
    if (!token[2]) continue; // HTML comment
    const tag = token[2].toLowerCase();
    const closing = token[1] === '/';
    if (!closing && /^(?:script|style|title|textarea)$/.test(tag)) {
      // The HTML parser reads these bodies as text until their closing tag,
      // even if the contents contain what looks like an opening anchor.
      const endTag = new RegExp(`</${tag}\\s*>`, 'gi');
      endTag.lastIndex = tokens.lastIndex;
      if (!endTag.exec(html)) break;
      tokens.lastIndex = endTag.lastIndex;
      continue;
    }
    if (tag === 'template') {
      templateDepth = Math.max(0, templateDepth + (closing ? -1 : 1));
      continue;
    }
    if (closing || templateDepth || tag !== 'a') continue;
    const href = getAttr(token[0], 'href');
    if (!href) continue;
    out.push({ href, rel: (getAttr(token[0], 'rel') || '').toLowerCase() });
  }
  return out;
}

export function extractImages(html) {
  const out = [];
  const re = /<img\b[^>]*>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const tag = m[0];
    const alt = getAttr(tag, 'alt');
    out.push({
      src: getAttr(tag, 'src') || getAttr(tag, 'data-src') || '',
      alt: alt === null ? null : alt, // null = attribute absent (empty string is valid decorative)
      loading: (getAttr(tag, 'loading') || '').toLowerCase(),
      srcset: getAttr(tag, 'srcset') !== null,
    });
  }
  return out;
}

export function extractHeadings(html) {
  const out = [];
  const re = /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    out.push({
      level: Number(m[1]),
      text: decodeEntities(stripTags(m[2])).replace(/\s+/g, ' ').trim(),
    });
  }
  return out;
}

export function extractJsonLd(html) {
  const out = [];
  const re = /<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const raw = m[1].replace(/^\s*<!--/, '').replace(/-->\s*$/, '').trim();
    if (!raw) continue;
    try {
      const data = JSON.parse(raw);
      const types = [];
      const visit = (node) => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) {
          node.forEach(visit);
          return;
        }
        const type = node['@type'];
        if (Array.isArray(type)) {
          type.forEach((t) => typeof t === 'string' && types.push(t));
        } else if (typeof type === 'string') {
          types.push(type);
        }
        for (const value of Object.values(node)) {
          if (value && typeof value === 'object') visit(value);
        }
      };
      visit(data);
      if (types.length) out.push({ raw, types });
    } catch {
      // Malformed JSON-LD blocks are common in the wild; skip them.
    }
  }
  return out;
}

/** JSON-LD block stats: how many blocks, how many malformed, and discovered types. */
export function jsonldStats(html) {
  const re = /<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let blocks = 0;
  let invalid = 0;
  const types = [];
  let m;
  while ((m = re.exec(html)) !== null) {
    blocks += 1;
    const raw = m[1].replace(/^\s*<!--/, '').replace(/-->\s*$/, '').trim();
    if (!raw) {
      invalid += 1;
      continue;
    }
    try {
      const data = JSON.parse(raw);
      const visit = (node) => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) {
          node.forEach(visit);
          return;
        }
        const type = node['@type'];
        if (Array.isArray(type)) type.forEach((t) => typeof t === 'string' && types.push(t));
        else if (typeof type === 'string') types.push(type);
        for (const value of Object.values(node)) {
          if (value && typeof value === 'object') visit(value);
        }
      };
      visit(data);
    } catch {
      invalid += 1;
    }
  }
  return { blocks, invalid, types };
}

export function extractHtmlLang(html) {
  const m = html.match(/<html\b[^>]*>/i);
  if (!m) return null;
  return getAttr(m[0], 'lang') || null;
}

export function hasMixedContent(html) {
  // Only subresources the browser actually loads count as mixed content:
  // <a href="http://…"> is an ordinary external link, not a mixed resource.
  if (/<img\b[^>]*\bsrc\s*=\s*["']http:\/\//i.test(html)) return true;
  if (/<script\b[^>]*\bsrc\s*=\s*["']http:\/\//i.test(html)) return true;
  if (/<iframe\b[^>]*\bsrc\s*=\s*["']http:\/\//i.test(html)) return true;
  if (/<video\b[^>]*\b(?:src|poster)\s*=\s*["']http:\/\//i.test(html)) return true;
  if (/<(?:audio|source|track|embed)\b[^>]*\bsrc\s*=\s*["']http:\/\//i.test(html)) return true;
  if (/<object\b[^>]*\bdata\s*=\s*["']http:\/\//i.test(html)) return true;
  const RESOURCE_RELS = /(?:^|\s)(?:stylesheet|icon|apple-touch-icon|preload|prefetch|modulepreload|manifest|mask-icon|shortcut)(?:[\s"']|$)/i;
  const linkRe = /<link\b[^>]*>/gi;
  let m;
  while ((m = linkRe.exec(html))) {
    const tag = m[0];
    if (!RESOURCE_RELS.test(getAttr(tag, 'rel') || '')) continue;
    if (/href\s*=\s*["']http:\/\//i.test(tag)) return true;
  }
  return false;
}

/** Parse robots.txt: global disallow-all detection + Sitemap declarations. */
export function parseRobots(text) {
  let disallowAll = false;
  const sitemaps = [];
  const disallows = [];
  const crawlDelay = [];
  let inGlobal = false;
  for (const line of String(text).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf(':');
    if (idx < 0) continue;
    const key = trimmed.slice(0, idx).trim().toLowerCase();
    const value = trimmed.slice(idx + 1).trim();
    if (key === 'user-agent') {
      inGlobal = value === '*';
      continue;
    }
    if (key === 'sitemap') {
      sitemaps.push(value);
      continue;
    }
    if (key === 'crawl-delay') {
      crawlDelay.push(value);
      continue;
    }
    if (key === 'disallow') {
      if (value) disallows.push(value);
      if (inGlobal && (value === '/' || value === '/*')) disallowAll = true;
    }
  }
  // Numeric Crawl-delay (seconds); take the smallest positive value so we are
  // polite without being slower than the site asks.
  let delay = 0;
  for (const raw of crawlDelay) {
    const n = Number.parseFloat(raw);
    if (Number.isFinite(n) && n > 0 && (delay === 0 || n < delay)) delay = n;
  }
  return { disallowAll, sitemaps, disallows, crawlDelay: delay };
}

export function parsePage(html, baseUrl) {
  const base = new URL(baseUrl);
  const metas = extractMetas(html);
  const pick = (names) => metas.find((m) => names.includes(m.name) || names.includes(m.property));
  const links = extractLinks(html);
  const anchors = extractAnchors(html);
  const images = extractImages(html);
  const headings = extractHeadings(html);
  const visible = decodeEntities(stripTags(html));
  const words = countWords(visible);

  const canonical = (links.find((l) => l.rel.split(/\s+/).includes('canonical')) || {}).href || null;
  const hreflangs = links.filter((l) => l.hreflang);

  let internalLinks = 0;
  let externalLinks = 0;
  let nofollowLinks = 0;
  for (const anchor of anchors) {
    let u;
    try {
      u = new URL(anchor.href, baseUrl);
    } catch {
      continue;
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
    if (u.host === base.host) internalLinks += 1;
    else externalLinks += 1;
    if (anchor.rel.split(/\s+/).includes('nofollow')) nofollowLinks += 1;
  }

  const title = extractTitle(html);
  const description = (pick(['description']) || {}).content?.trim() || null;
  const ldStats = jsonldStats(html);
  const GENERIC_ALT = /^(?:image|photo|img|picture|banner|图片|照片|图像|图示)$/i;
  const badAlts = images.filter(
    (i) => i.alt !== null && i.alt.trim().length > 0 && (i.alt.trim().length < 3 || GENERIC_ALT.test(i.alt.trim())),
  ).length;
  const anchorHrefs = anchors.map((a) => a.href);
  const hasLink = (pattern) => anchorHrefs.some((h) => pattern.test(h));
  const authorMeta = metas.find((m) => m.name === 'author' && m.content);
  const dateMeta = metas.find(
    (m) => ['article:published_time', 'article:modified_time', 'og:updated_time'].includes(m.property) && m.content,
  );

  return {
    title,
    titleWidth: title ? displayWidth(title) : 0,
    description,
    descWidth: description ? displayWidth(description) : 0,
    viewport: (pick(['viewport']) || {}).content?.trim() || null,
    robotsMeta: (pick(['robots', 'googlebot']) || {}).content?.trim() || null,
    canonical,
    hreflangs,
    internalLinks,
    externalLinks,
    nofollowLinks,
    imageCount: images.length,
    imagesNoAlt: images.filter((i) => i.alt === null).length, // only missing attributes; empty alt="" is valid
    imagesBadAlt: badAlts,
    imagesModern: images.filter((i) => /\.(?:webp|avif)(?:[?#]|$)/i.test(i.src)).length,
    imagesSrcset: images.filter((i) => i.srcset).length,
    lazyCount: images.filter((i) => i.loading === 'lazy').length,
    h1s: headings.filter((h) => h.level === 1).map((h) => h.text),
    h2Count: headings.filter((h) => h.level === 2).length,
    h3Count: headings.filter((h) => h.level === 3).length,
    headingLevels: headings.map((h) => h.level),
    jsonldTypes: ldStats.types,
    jsonld: { blocks: ldStats.blocks, invalid: ldStats.invalid },
    microdata: /itemscope\b|itemtype\s*=/i.test(html),
    lang: extractHtmlLang(html),
    words,
    wordEq: wordEquivalent(words),
    signals: {
      author: !!authorMeta,
      date: !!dateMeta,
      contact: hasLink(/\/(?:contact|about)(?:[\/?#]|$)/i),
      privacy: hasLink(/\/privacy(?:[\/?#]|$)/i),
    },
    mixedContent: hasMixedContent(html),
  };
}
