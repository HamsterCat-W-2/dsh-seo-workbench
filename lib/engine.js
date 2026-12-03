/**
 * SEO audit engine: fetch → parse → checks → score.
 *
 * Pure Node — no DSH services needed. index.js wires these into the Host
 * process via webServer routes; scripts/smoke.mjs exercises them standalone.
 */

import { fetchPage, fetchText, isHttpUrl } from './fetch.js';
import { parsePage, parseRobots } from './parse.js';
import { runChecks } from './checks.js';
import { scoreGroups } from './score.js';
import { runPageSpeed } from './psi.js';

export { runPageSpeed };

const DEFAULTS = { timeoutMs: 15000, maxRedirects: 5, userAgent: undefined };

/** Parse a Link response header (rel=alternate + hreflang, rel=canonical). */
function parseLinkHeader(value) {
  const out = [];
  if (!value) return out;
  for (const segment of String(value).split(',')) {
    const m = segment.trim().match(/<([^>]+)>\s*([\s\S]*)/);
    if (!m) continue;
    const href = m[1];
    const rest = m[2] || '';
    const rel = (rest.match(/rel\s*=\s*"?([^";,]+)"?/i) || [])[1] || '';
    const hreflang = (rest.match(/hreflang\s*=\s*"?([^";,]+)"?/i) || [])[1] || null;
    out.push({ href, rel: rel.toLowerCase().trim(), hreflang });
  }
  return out;
}

/**
 * Check the http:// variant of an https page. fetchText follows redirects, so a
 * 200 over https means the HTTP version is redirected — and a 200 over http
 * means the insecure variant is served directly.
 */
async function checkHttpRedirect(finalUrl, opts) {
  let u;
  try {
    u = new URL(finalUrl);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:') return null;
  const httpUrl = `http://${u.host}${u.pathname}${u.search}`;
  try {
    const res = await fetchText(httpUrl, {
      timeoutMs: Math.min(opts.timeoutMs ?? 15000, 8000),
      userAgent: opts.userAgent,
    });
    const finalScheme = String(res.url || '').startsWith('https://') ? 'https' : 'http';
    return { status: res.status, finalUrl: res.url, toHttps: finalScheme === 'https' && res.status >= 200 && res.status < 400 };
  } catch {
    return null;
  }
}

const emptyReport = (url, error, durationMs) => ({
  status: 'error',
  error,
  url,
  finalUrl: null,
  fetchedAt: null,
  durationMs,
  page: null,
  robots: null,
  sitemap: null,
  groups: [],
  issues: [],
  notes: [],
  score: null,
  deep: null,
});

export async function runAudit(rawUrl, options = {}) {
  const url = String(rawUrl || '').trim();
  if (!isHttpUrl(url)) {
    return emptyReport(url, { code: 'unsupported-protocol', message: '只支持 http/https 地址' }, 0);
  }
  const opts = { ...DEFAULTS, ...options };
  const started = Date.now();

  let page;
  try {
    page = await fetchPage(url, opts);
  } catch (err) {
    return emptyReport(url, { code: err.code || 'fetch-failed', message: err.message || String(err) }, Date.now() - started);
  }

  const contentType = page.contentType || '';
  if (contentType && !contentType.includes('html') && !contentType.includes('xml') && !contentType.includes('text')) {
    return emptyReport(
      url,
      { code: 'unsupported-content', message: `页面内容类型不是 HTML（${contentType}）` },
      Date.now() - started,
    );
  }

  const notes = [];
  const headers = page.headers || {};
  const linkEntries = parseLinkHeader(headers.link);
  const headerHreflangs = linkEntries
    .filter((e) => e.hreflang)
    .map((e) => ({ href: e.href, hreflang: e.hreflang, source: 'header' }));
  const headerCanonical = (linkEntries.find((e) => /canonical/.test(e.rel)) || {}).href || null;
  const parsed = parsePage(page.html, page.finalUrl);
  if (headerHreflangs.length) {
    parsed.hreflangs = [...(parsed.hreflangs || []).map((e) => ({ ...e, source: 'html' })), ...headerHreflangs];
    notes.push('hreflang 同时存在 HTML <link> 与 HTTP Link 头声明（混合放置方式），已合并校验。');
  }
  if (!parsed.canonical && headerCanonical) {
    parsed.canonical = headerCanonical;
    notes.push(`canonical 来自 HTTP Link 头：${headerCanonical}`);
  }
  const headerInfo = {
    xRobotsTag: headers['x-robots-tag'] || null,
    hsts: headers['strict-transport-security'] || null,
    cacheControl: headers['cache-control'] || null,
    linkCanonical: headerCanonical,
  };
  const httpCheck = await checkHttpRedirect(page.finalUrl, opts);
  const robots = await fetchRobots(page.finalUrl, opts);
  const sitemapRes = await fetchSitemap(page.finalUrl, robots, opts);
  const sitemap = sitemapRes;

  const { groups, issues } = runChecks({
    url,
    finalUrl: page.finalUrl,
    page,
    parsed,
    robots,
    sitemap,
    notes,
    headers: headerInfo,
    httpCheck,
  });
  const score = scoreGroups(groups);

  return {
    status: 'ok',
    url,
    finalUrl: page.finalUrl,
    fetchedAt: new Date().toISOString(),
    durationMs: Date.now() - started,
    page: {
      httpStatus: page.status,
      redirectChain: page.redirectChain,
      contentType,
      bytes: page.bytes,
      title: parsed.title,
      titleWidth: parsed.titleWidth,
      description: parsed.description,
      descWidth: parsed.descWidth,
      lang: parsed.lang,
      viewport: parsed.viewport,
      canonical: parsed.canonical,
      robotsMeta: parsed.robotsMeta,
      xRobotsTag: headerInfo.xRobotsTag,
      hsts: headerInfo.hsts,
      cacheControl: headerInfo.cacheControl,
      hreflangs: parsed.hreflangs,
      internalLinks: parsed.internalLinks,
      externalLinks: parsed.externalLinks,
      nofollowLinks: parsed.nofollowLinks,
      imageCount: parsed.imageCount,
      imagesNoAlt: parsed.imagesNoAlt,
      imagesBadAlt: parsed.imagesBadAlt,
      imagesModern: parsed.imagesModern,
      imagesSrcset: parsed.imagesSrcset,
      lazyCount: parsed.lazyCount,
      h1s: parsed.h1s,
      h2s: parsed.h2Count,
      h3s: parsed.h3Count,
      jsonldTypes: parsed.jsonldTypes,
      jsonld: parsed.jsonld,
      microdata: parsed.microdata,
      signals: parsed.signals,
      words: parsed.words,
      wordEq: parsed.wordEq,
      mixedContent: parsed.mixedContent,
      httpCheck,
    },
    robots,
    sitemap,
    groups,
    issues,
    notes,
    score,
    deep: null,
  };
}

async function fetchRobots(finalUrl, opts) {
  try {
    const origin = new URL(finalUrl).origin;
    const res = await fetchText(`${origin}/robots.txt`, { timeoutMs: opts.timeoutMs, userAgent: opts.userAgent });
    const parsed = parseRobots(res.text);
    return {
      status: res.status,
      disallowAll: parsed.disallowAll,
      sitemaps: parsed.sitemaps,
      disallows: parsed.disallows,
    };
  } catch {
    return { status: 0, disallowAll: false, sitemaps: [] };
  }
}

async function fetchSitemap(finalUrl, robots, opts) {
  const origin = new URL(finalUrl).origin;
  const candidates = [...robots.sitemaps, `${origin}/sitemap.xml`];
  let last = null;
  for (const candidate of candidates) {
    try {
      const res = await fetchText(candidate, { timeoutMs: opts.timeoutMs, userAgent: opts.userAgent });
      last = { status: res.status, url: candidate, urls: 0, absolute: 0, lastmod: 0, isIndex: false };
      if (res.status >= 200 && res.status < 300) {
        const urlCount = (res.text.match(/<url\b/gi) || []).length;
        const locCount = (res.text.match(/<loc\b/gi) || []).length;
        last.urls = urlCount || locCount;
        last.absolute = (res.text.match(/<loc>\s*https?:\/\//gi) || []).length;
        last.lastmod = (res.text.match(/<lastmod>/gi) || []).length;
        last.isIndex = /<sitemapindex/i.test(res.text);
        return last;
      }
    } catch {
      // try next candidate
    }
  }
  return last || { status: 0, url: null, urls: 0 };
}