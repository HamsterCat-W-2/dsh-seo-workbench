/**
 * Standalone smoke test for the SEO engine — no DSH needed.
 *
 *   node scripts/smoke.mjs
 *
 * Serves a deliberately junk page on 127.0.0.1, runs runAudit against it and
 * asserts the report shape, redirect chain, robots/sitemap discovery, and the
 * expected issue set.
 */

import http from 'node:http';
import { runAudit } from '../lib/engine.js';
import { extractAnchors, hasMixedContent, parseRobots } from '../lib/parse.js';
import { crawlSite, robotsAllowsPath } from '../lib/crawl.js';
import { buildSiteReport } from '../lib/site.js';
import { runCrux } from '../lib/crux.js';
import { runBingSearch } from '../lib/bing.js';
import { buildAuthUrl, listSitemaps, inspectUrls } from '../lib/gsc.js';
import { analyzeKeywords, joinSearchData } from '../lib/keywords.js';
import { parseHreflangCode, validateHreflangs } from '../lib/hreflang.js';
import { summarizeSchemaResult, validateSchema } from '../lib/schema.js';

const PAGE = `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>这是一个用于测试 SEO 引擎标题长度检测的超长标题，它的长度明显超过了七十个字符，用来验证当标题过长时检测结果是否按预期标记为需要修复的问题，并且包含一些额外的说明文字来确保长度确实足够长</title>
</head>
<body>
  <h1>主标题一</h1><h1>主标题二</h1>
  <h2>二级标题</h2>
  <img src="/a.png"><img src="/b.png" alt=""><img src="/c.png" alt="说明">
  <a href="/internal">内链</a><a href="https://example.com/external" rel="nofollow">外链</a>
  <p>正文内容</p>
</body>
</html>`;

const GOOD_PAGE = (port) => `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>${'标'.repeat(28)}</title>
  <meta name="description" content="${'述'.repeat(78)}">
  <link rel="canonical" href="http://127.0.0.1:${port}/good">
  <link rel="alternate" hreflang="en" href="http://127.0.0.1:${port}/good?lang=en">
  <script type="application/ld+json">{"@context":"https://schema.org","@type":"WebSite","name":"Good","url":"http://127.0.0.1:${port}/good"}</script>
</head>
<body>
  <h1>主标题</h1>
  <h2>二级一</h2><h2>二级二</h2>
  <a href="/good">内链</a>
  <p>${'文'.repeat(700)}</p>
</body>
</html>`;

const NOINDEX_PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>禁索引测试页面标题用于验证检查器对 noindex 的识别是否准确可靠</title>
  <meta name="robots" content="noindex, nofollow">
</head>
<body><h1>标题</h1><p>${'文'.repeat(700)}</p></body>
</html>`;

// ---- site fixture: home links to dup-a/dup-b (same title+desc), thin,
// ---- orphan (sitemap-only), dead-404, and the robots-disallowed /admin.
const SITE_DUP = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>重复标题页面（完全相同的标题用于验证跨页重复检测是否按预期工作）</title>
  <meta name="description" content="重复描述内容完全相同的一段描述文字用于验证描述重复检测">
</head>
<body><h1>重复页标题</h1><p>${'文'.repeat(120)}</p><a href="/site/">首页</a></body>
</html>`;

const SITE_LANG_EN = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Multilingual page (identical title across languages — declared alternates)</title>
  <meta name="description" content="Identical description across language versions — declared alternates via hreflang">
  <link rel="alternate" hreflang="en" href="/lang-en">
  <link rel="alternate" hreflang="zh-CN" href="/lang-zh">
  <link rel="alternate" hreflang="x-default" href="/lang-en">
</head>
<body><h1>Multilingual page</h1><p>${'word '.repeat(200)}</p><a href="/site/">Home</a></body>
</html>`;

const SITE_LANG_ZH = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>Multilingual page (identical title across languages — declared alternates)</title>
  <meta name="description" content="Identical description across language versions — declared alternates via hreflang">
  <link rel="alternate" hreflang="en" href="/lang-en">
  <link rel="alternate" hreflang="zh-CN" href="/lang-zh">
  <link rel="alternate" hreflang="x-default" href="/lang-en">
</head>
<body><h1>Multilingual page</h1><p>${'文'.repeat(240)}</p><a href="/site/">首页</a></body>
</html>`;

const SITE_THIN = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>薄内容测试页面</title>
  <meta name="description" content="薄内容描述">
</head>
<body><h1>薄内容</h1><p>只有很少的正文。</p><a href="/site/">首页</a></body>
</html>`;

const SITE_ORPHAN = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>孤儿页测试页面（仅 sitemap 可达，无站内入链）</title>
  <meta name="description" content="孤儿页描述">
</head>
<body><h1>孤儿页</h1><p>${'文'.repeat(150)}</p></body>
</html>`;

const SITE_HOME = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>站点首页（测试站点体检模式的入口页面，标题长度在正常范围内）</title>
  <meta name="description" content="站点首页的描述文字，长度适中也完整清晰，用于站点体检的入口页检查">
  <link rel="alternate" hreflang="zh" href="/">
  <link rel="alternate" hreflang="en" href="/en">
  <link rel="alternate" hreflang="x-default" href="/">
</head>
<body>
  <h1>站点首页</h1>
  <p>${'文'.repeat(180)}</p>
  <a href="/lang-en">English version</a>
  <a href="/lang-zh">中文版本</a>
  <a href="/dup-a">重复页 A</a>
  <a href="/dup-b">重复页 B</a>
  <a href="/thin">薄内容页</a>
  <a href="/dead-404">死链</a>
  <script>const workflowCard = '<a href="'+L(t.link)+'">Workflow</a>';</script>
  <a href="/detail/1">详情页（用于路径过滤测试）</a>
  <a href="/detail/2">详情页二（用于路径配额测试）</a>
  <a href="/admin">管理后台</a>
</body>
</html>`;

const server = http.createServer((req, res) => {
  const url = req.url || '/';
  if (url === '/robots.txt') {
    const port = server.address().port;
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(
      `User-agent: *\nDisallow: /private\nDisallow: /admin\nSitemap: http://127.0.0.1:${port}/sitemap.xml\n`,
    );
    return;
  }
  if (url === '/sitemap.xml') {
    const port = server.address().port;
    res.writeHead(200, { 'content-type': 'application/xml' });
    res.end(
      `<?xml version="1.0"?><urlset><url><loc>http://127.0.0.1:${port}/</loc></url><url><loc>http://127.0.0.1:${port}/dup-a</loc></url><url><loc>http://127.0.0.1:${port}/dup-b</loc></url><url><loc>http://127.0.0.1:${port}/thin</loc></url><url><loc>http://127.0.0.1:${port}/orphan</loc></url></urlset>`,
    );
    return;
  }
  if (url === '/old') {
    res.writeHead(301, { location: '/' });
    res.end();
    return;
  }
  if (url === '/good') {
    const port = server.address().port;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(GOOD_PAGE(port));
    return;
  }
  if (url === '/noindex') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(NOINDEX_PAGE);
    return;
  }
  if (url === '/site/' || url === '/site') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(SITE_HOME);
    return;
  }
  if (url === '/lang-en' || url === '/lang-zh') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(url === '/lang-en' ? SITE_LANG_EN : SITE_LANG_ZH);
    return;
  }
  if (url === '/dup-a' || url === '/dup-b') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(SITE_DUP);
    return;
  }
  if (url === '/thin') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(SITE_THIN);
    return;
  }
  if (url === '/orphan') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(SITE_ORPHAN);
    return;
  }
  if (url === '/detail/1' || url === '/detail/2') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html lang="zh-CN"><head><title>详情页（用于路径过滤/配额测试的标题）</title><meta name="description" content="详情页的描述文字，用于验证路径过滤正则和路径配额不会把详情页全部抓进来，同时保留其他页面"></head><body><h1>详情页</h1><p>' + '文'.repeat(320) + '</p></body></html>');
    return;
  }
  if (url === '/admin') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><title>管理后台</title></head><body><h1>后台</h1></body></html>');
    return;
  }
  if (url === '/dead-404') {
    res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><title>404</title></head><body>Not Found</body></html>');
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(PAGE);
});

function assert(condition, message) {
  if (!condition) throw new Error(`断言失败：${message}`);
}

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;

try {
  const report = await runAudit(`${base}/`, { timeoutMs: 5000 });
  assert(report.status === 'ok', `status 应为 ok，实际 ${report.status}: ${JSON.stringify(report.error)}`);
  assert(report.page.httpStatus === 200, 'HTTP 状态应为 200');
  assert(report.groups.length === 4, `应返回 4 个分组，实际 ${report.groups.length}`);
  assert(typeof report.score.total === 'number', 'score.total 应为数字');
  assert(report.robots.status === 200 && !report.robots.disallowAll, 'robots.txt 应可访问且未禁止全站');
  assert(report.sitemap.urls === 5, `sitemap 应有 5 个 URL，实际 ${report.sitemap.urls}`);
  assert(report.page.h1s.length === 2, '应检测到 2 个 H1');
  assert(report.page.imagesNoAlt === 1, '应检测到 1 张缺失 alt 的图片');
  assert(report.page.internalLinks >= 1 && report.page.externalLinks === 1, '内链/外链计数不对');

  const issueIds = report.issues.map((issue) => issue.id);
  for (const expected of ['title-length', 'meta-description', 'h1', 'https', 'viewport', 'canonical', 'schema']) {
    assert(issueIds.includes(expected), `issues 应包含 ${expected}`);
  }
  assert(report.issues[0].priority === 1, 'issues 应按 priority 排序');

  const redirect = await runAudit(`${base}/old`, { timeoutMs: 5000 });
  assert(redirect.page.redirectChain.length === 1, '应记录 1 次重定向');
  assert(redirect.finalUrl === `${base}/`, `重定向后 finalUrl 应为 ${base}/`);

  const bad = await runAudit('ftp://example.com', { timeoutMs: 5000 });
  assert(bad.status === 'error' && bad.error.code === 'unsupported-protocol', '非 http/https 应返回 unsupported-protocol');

  // A page that should mostly pass: schema + canonical + hreflang + healthy title/desc/H1.
  const good = await runAudit(`${base}/good`, { timeoutMs: 5000 });
  const goodChecks = Object.fromEntries(
    good.groups.flatMap((g) => g.checks.map((c) => [c.id, c.status])),
  );
  assert(good.page.httpStatus === 200, 'good 页 HTTP 状态应为 200');
  for (const id of ['schema', 'title-length', 'meta-description', 'h1', 'heading-hierarchy', 'canonical']) {
    assert(goodChecks[id] === 'pass', `good 页 ${id} 检查应为 pass，实际 ${goodChecks[id]}`);
  }
  assert(good.page.hreflangs.length === 1, '应检测到 1 个 hreflang');
  assert(
    !good.issues.some((i) => ['title-length', 'meta-description', 'h1'].includes(i.id)),
    'good 页不应产生 title/meta/H1 问题',
  );

  // noindex must surface as a critical crawl issue.
  const noindex = await runAudit(`${base}/noindex`, { timeoutMs: 5000 });
  const mr = noindex.issues.find((i) => i.id === 'meta-robots');
  assert(mr, 'noindex 页应产生 meta-robots 问题');
  assert(mr.severity === 'critical', `meta-robots 严重度应为 critical，实际 ${mr.severity}`);

  // Mixed-content scope: subresources only, not plain external links.
  assert(hasMixedContent('<a href="http://plain.example">link</a>') === false, '普通外链不算混合内容');
  assert(hasMixedContent('<link rel="canonical" href="http://x/">') === false, 'canonical 链接不算混合内容');
  assert(hasMixedContent('<img src="http://x/a.png">') === true, 'img src=http 是混合内容');
  assert(hasMixedContent('<script src="http://x/a.js"></script>') === true, 'script src=http 是混合内容');
  assert(hasMixedContent('<link rel="stylesheet" href="http://x/a.css">') === true, 'stylesheet href=http 是混合内容');

  // ---- robots.txt prefix / '$' anchor / query matching (RFC 9309).
  const robotsRules = [
    'User-agent: *',
    'Disallow: /console$',
    'Disallow: /console?',
    'Disallow: /console/',
    'Allow: /console/public/',
  ].join('\n');
  assert(robotsAllowsPath('/console', robotsRules) === false, 'Disallow: /console$ 应禁止 /console');
  assert(robotsAllowsPath('/console?tab=1', robotsRules) === false, 'Disallow: /console? 应禁止带查询串的 /console');
  assert(robotsAllowsPath('/console/users', robotsRules) === false, 'Disallow: /console/ 应禁止 /console/ 下面的子路径');
  assert(robotsAllowsPath('/console/users/42?id=1', robotsRules) === false, '/console/ 子路径带查询串也应被禁止');
  assert(robotsAllowsPath('/console/public/a', robotsRules) === true, '更长的 Allow 规则应覆盖 Disallow');
  assert(robotsAllowsPath('/other', robotsRules) === true, '无关路径应允许');
  assert(robotsAllowsPath('/console', 'User-agent: *\nDisallow: /console') === false, '前缀规则应匹配自身路径');

  // ---- site crawl mode: cross-page aggregation report.
  const crawl = await crawlSite(`${base}/site/`, { maxPages: 30, maxDepth: 3, concurrency: 4, fetchTimeoutMs: 5000 });
  assert(crawl.status === 'ok', `站点抓取应为 ok，实际 ${crawl.status}: ${JSON.stringify(crawl.error)}`);
  assert(crawl.stats.pages >= 4, `站点应抓取 >= 4 页，实际 ${crawl.stats.pages}`);
  assert(crawl.stats.skippedDisallowed >= 1, '应跳过 robots 禁止的 /admin，实际 skippedDisallowed 为 ' + crawl.stats.skippedDisallowed);
  assert(crawl.robots.sitemaps.length === 1, 'robots.txt 的 Sitemap 行应被识别');
  assert(crawl.sitemap.urls.length === 5, `站点 sitemap 应有 5 个 URL，实际 ${crawl.sitemap.urls.length}`);

  const site = buildSiteReport(crawl);
  assert(site.status === 'ok' && site.mode === 'site', 'site 报告应 status ok / mode site');
  assert(typeof site.score.total === 'number', 'site score.total 应为数字');
  assert(site.groups.length === 4, `site 报告应有 4 个分组，实际 ${site.groups.length}`);
  const deadLinkIssue = site.issues.find((i) => i.id === 'dead-links');
  assert(deadLinkIssue && deadLinkIssue.pages.length >= 1, '站点体检 dead-links 问题应携带 >= 1 个页面');
  assert(deadLinkIssue.pages.some((p) => p.url.endsWith('/dead-404')), '应继续报告真实的 HTML 死链');
  assert(!crawl.pages.some((p) => p.url.includes('L(t.link)')) &&
    !deadLinkIssue.pages.some((p) => p.url.includes('L(t.link)')), '脚本里的模板字符串不能进入抓取或死链报告');

  // Source text that resembles a tag must not hide or create crawlable links.
  const anchors = extractAnchors(`
    <!-- <a href="/comment">Comment</a> -->
    <template><template><a href="/nested">Nested</a></template><a href="/template">Template</a></template>
    <textarea><a href="/text">Text</a></textarea>
    <div data-preview='<a href="/attribute">Preview</a>'></div>
    <A title="a > b" href="/visible" rel="NOFOLLOW">Link</A>
  `);
  assert(anchors.length === 1 && anchors[0].href === '/visible' && anchors[0].rel === 'nofollow',
    '注释、惰性模板和属性中的字符串应跳过，合法链接应保留');

  const siteIssueIds = site.issues.map((i) => i.id);
  for (const expected of ['duplicate-title', 'duplicate-description', 'thin-content', 'orphan-pages', 'dead-links']) {
    assert(siteIssueIds.includes(expected), `站点体检 issues 应包含 ${expected}，实际 ${siteIssueIds.join(',')}`);
  }
  assert(site.issues.every((i) => i.pages && i.pages.length >= 0), 'site 问题应携带 pages 明细');
  const orphanRows = site.pages.filter((p) => p.orphan);
  assert(orphanRows.length >= 1, '应标记出孤儿页');

  // A fast sitemap page can finish before the entry, even when the crawl cap is reached.
  // Its only inbound link is in the slow entry response and must count before scoring.
  const cappedServer = http.createServer((req, res) => {
    if (req.url === '/sitemap.xml') {
      res.end(`<urlset><url><loc>http://127.0.0.1:${cappedServer.address().port}/docs/topic</loc></url></urlset>`);
      return;
    }
    res.setHeader('Content-Type', 'text/html');
    if (req.url === '/docs') {
      setTimeout(() => res.end('<html><a href="/docs/topic">Topic</a></html>'), 80);
      return;
    }
    res.end('<html><h1>Topic</h1></html>');
  });
  await new Promise((resolve) => cappedServer.listen(0, '127.0.0.1', resolve));
  try {
    const entry = `http://127.0.0.1:${cappedServer.address().port}/docs`;
    const capped = await crawlSite(entry, { maxPages: 2, deadLinkSample: 0 });
    const cappedReport = buildSiteReport(capped);
    const topic = cappedReport.pages.find((p) => p.url === `${entry}/topic`);
    assert(capped.stats.attempted === 2 && cappedReport.pages.length === 2, '到达页数上限时，应等待两个已开始的请求完成');
    assert(topic?.inlinks === 1 && !topic.orphan, '较晚返回的文档入口应为 sitemap 页面贡献入链');
    assert(cappedReport.pages.find((p) => p.url === entry)?.orphan === false, '扫描入口应按输入 URL 排除');
  } finally {
    await new Promise((resolve) => cappedServer.close(resolve));
  }

  // ---- URL path filters: excludePattern / includePattern (regex over path+query).
  const excl = await crawlSite(`${base}/site/`, { maxPages: 30, maxDepth: 3, fetchTimeoutMs: 5000, excludePattern: '^/detail/' });
  assert(excl.status === 'ok', `exclude 抓取应 ok，实际 ${excl.status}: ${JSON.stringify(excl.error)}`);
  assert(!excl.pages.some((p) => p.url.includes('/detail/')), 'excludePattern ^/detail/ 不应抓取详情页');
  assert(excl.stats.filtered >= 1, `excludePattern 应记录 filtered>=1，实际 ${excl.stats.filtered}`);
  assert((excl.filters || {}).excludePattern === '^/detail/', 'filters 应回显 excludePattern');
  assert(excl.notes.some((n) => n.includes('过滤')), 'excludePattern 生效时应产生过滤说明');

  const incl = await crawlSite(`${base}/site/`, { maxPages: 30, maxDepth: 3, fetchTimeoutMs: 5000, includePattern: '^/dup-' });
  assert(incl.status === 'ok', `include 抓取应 ok，实际 ${incl.status}: ${JSON.stringify(incl.error)}`);
  assert(incl.pages.every((p) => new URL(p.url).pathname === '/site/' || p.url.includes('/dup-')), 'includePattern ^/dup- 只应抓入口页和 /dup-* 页面');

  const badPat = await crawlSite(`${base}/site/`, { maxPages: 30, maxDepth: 3, fetchTimeoutMs: 5000, excludePattern: '[' });
  assert(badPat.status === 'error' && badPat.error.code === 'bad-pattern', '非法正则应返回 bad-pattern');

  // ---- path quotas: sample high-volume paths instead of excluding them.
  const quota = await crawlSite(`${base}/site/`, { maxPages: 30, maxDepth: 3, fetchTimeoutMs: 5000, pathQuotas: '^/detail/=1' });
  assert(quota.status === 'ok', `配额抓取应 ok，实际 ${quota.status}: ${JSON.stringify(quota.error)}`);
  const detailCrawled = quota.pages.filter((p) => p.url.includes('/detail/'));
  assert(detailCrawled.length === 1, `^/detail/=1 应只抓 1 个详情页，实际 ${detailCrawled.length}`);
  assert(quota.stats.quotaLimited >= 1, `配额应记录 quotaLimited>=1，实际 ${quota.stats.quotaLimited}`);
  assert((quota.filters || {}).pathQuotas === '^/detail/=1', 'filters 应回显 pathQuotas');
  assert(quota.notes.some((n) => n.includes('配额')), '配额生效时应产生配额说明');
  const badQuota = await crawlSite(`${base}/site/`, { maxPages: 30, maxDepth: 3, fetchTimeoutMs: 5000, pathQuotas: '^/detail/=x' });
  assert(badQuota.status === 'error' && badQuota.error.code === 'bad-pattern', '非法配额格式应返回 bad-pattern');
  assert(orphanRows.some((p) => p.url.includes('/orphan')), `孤儿页应包含 /orphan，实际 ${orphanRows.map((p) => p.url).join(',')}`);
  const dupRows = site.pages.filter((p) => p.dupTitle);
  assert(dupRows.length >= 2, `应标记 >= 2 个重复标题页，实际 ${dupRows.length}`);
  assert(dupRows.some((p) => p.url.includes('/dup-a')) && dupRows.some((p) => p.url.includes('/dup-b')), `重复标题页应包含 /dup-a 与 /dup-b，实际 ${dupRows.map((p) => p.url).join(',')}`);
  // Multilingual handling: hreflang-declared alternates with identical text are NOT duplicates;
  // the report carries a language distribution and a note.
  assert(Array.isArray(site.languages) && site.languages.length >= 1, `site 报告应有语言分布，实际 ${JSON.stringify(site.languages)}`);
  assert(site.languages.some((l) => l.lang === 'en') && site.languages.some((l) => l.lang === 'zh-cn'), `语言分布应含 en 与 zh-cn，实际 ${JSON.stringify(site.languages)}`);
  const langRows = site.pages.filter((p) => p.url.includes('/lang-en') || p.url.includes('/lang-zh'));
  assert(langRows.length === 2, `应抓到 2 个多语言页，实际 ${langRows.length}`);
  assert(langRows.every((p) => !p.dupTitle && !p.dupDesc), 'hreflang 互链的多语言页不应报重复标题/描述');
  assert(site.notes.some((n) => n.includes('多种语言版本')), `应有多种语言版本提示，实际 ${JSON.stringify(site.notes)}`);
  const thinRow = site.pages.find((p) => p.thin && p.url.includes('/thin'));
  assert(thinRow, '应标记薄内容页 /thin');
  const deadRow = site.pages.find((p) => p.failed && p.url.includes('/dead-404'));
  assert(deadRow, '应标记死链页 /dead-404 为 failed');

  // ---- field data (CrUX): no key → offline no-key error (no network call).
  const cruxNoKey = await runCrux('https://example.com/');
  assert(cruxNoKey.status === 'error' && cruxNoKey.error.code === 'no-key', `CrUX 无 key 应返回 no-key，实际 ${JSON.stringify(cruxNoKey)}`);

  // ---- Bing: no key → offline no-key error.
  const bingNoKey = await runBingSearch('https://example.com/');
  assert(bingNoKey.status === 'error' && bingNoKey.error.code === 'no-key', `必应无 key 应返回 no-key，实际 ${JSON.stringify(bingNoKey)}`);

  // ---- GSC auth URL: missing client id → error; valid id → google accounts URL with readonly scope.
  const gscBad = buildAuthUrl({});
  assert(gscBad.status === 'error' && gscBad.error.code === 'no-client-id', `GSC 缺 clientId 应返回 no-client-id，实际 ${JSON.stringify(gscBad)}`);
  const gscUrl = buildAuthUrl({ clientId: 'abc.apps.googleusercontent.com' });
  assert(
    gscUrl.status === 'ok' && gscUrl.url.includes('accounts.google.com') && gscUrl.url.includes('webmasters.readonly'),
    `GSC 授权链接应包含 accounts.google.com 与只读 scope，实际 ${JSON.stringify(gscUrl)}`,
  );

  // ---- hreflang deep validation (pure unit tests + site fixture).
  {
    // Valid region subtags must survive normalization in both writing styles.
    for (const code of ['pt-BR', 'pt-br', 'en-GB']) {
      assert(parseHreflangCode(code).valid, `${code} 应通过地区码校验`);
    }
    const a = 'https://example.com';
    const good = validateHreflangs([
      { url: `${a}/a`, finalUrl: `${a}/a`, status: 200, canonical: `${a}/a`, noindex: false,
        hreflangs: [{ hreflang: 'en', href: `${a}/a` }, { hreflang: 'zh', href: `${a}/zh` }, { hreflang: 'x-default', href: `${a}/a` }] },
      { url: `${a}/zh`, finalUrl: `${a}/zh`, status: 200, canonical: `${a}/zh`, noindex: false,
        hreflangs: [{ hreflang: 'en', href: `${a}/a` }, { hreflang: 'zh', href: `${a}/zh` }, { hreflang: 'x-default', href: `${a}/a` }] },
    ]);
    assert(good.annotated === 2 && good.issues.length === 0, `互链+自引用+x-default 齐全应无问题，实际 ${JSON.stringify(good.issues)}`);
    const bad = validateHreflangs([
      { url: `${a}/bad`, finalUrl: `${a}/bad`, status: 200, noindex: false,
        hreflangs: [{ hreflang: 'en-UK', href: `${a}/en` }, { hreflang: 'zh', href: `${a}/zh2` }] },
    ]);
    assert(bad.issues.some((i) => i.id === 'hreflang-invalid-code'), 'en-UK 应报非法地区码');
    assert(bad.issues.some((i) => i.id === 'hreflang-no-self-reference'), '缺自引用应报错');
    assert(bad.issues.some((i) => i.id === 'hreflang-missing-x-default'), '缺 x-default 应报错');
    const broken = validateHreflangs([
      { url: `${a}/t1`, finalUrl: `${a}/t1`, status: 200, noindex: false,
        hreflangs: [{ hreflang: 'en', href: `${a}/t1` }, { hreflang: 'zh', href: `${a}/t2` }] },
      { url: `${a}/t2`, finalUrl: `${a}/t2`, status: 404, noindex: false,
        hreflangs: [{ hreflang: 'en', href: `${a}/t1` }, { hreflang: 'zh', href: `${a}/t2` }] },
    ]);
    assert(broken.issues.some((i) => i.id === 'hreflang-target-broken'), '目标 404 应报不可索引');
  }
  {
    const hf = await crawlSite(`${base}/`, { maxPages: 20, maxDepth: 3, deadLinkSample: 20 });
    const hfReport = buildSiteReport(hf);
    assert(hfReport.hreflang && hfReport.hreflang.annotated >= 1, '站点抓取应发现 hreflang 声明（/ 首页）');
    assert(hfReport.groups.find((g) => g.id === 'indexability').checks.some((c) => c.id === 'hreflang'), 'indexability 组应含 hreflang 检查');
  }

  // ---- GSC coverage: no token → no-token (offline, no network).
  {
    const noTokSm = await listSitemaps({ rawUrl: 'https://example.com/' });
    assert(noTokSm.status === 'error' && noTokSm.error.code === 'no-token', `listSitemaps 无令牌应返回 no-token，实际 ${JSON.stringify(noTokSm)}`);
    const noTokIn = await inspectUrls({ rawUrl: 'https://example.com/', urls: ['https://example.com/'] });
    assert(noTokIn.status === 'error' && noTokIn.error.code === 'no-token', `inspectUrls 无令牌应返回 no-token，实际 ${JSON.stringify(noTokIn)}`);
    const badUrl = await inspectUrls({ rawUrl: 'ftp://x', urls: ['https://example.com/'] });
    assert(badUrl.status === 'error' && badUrl.error.code === 'bad-url', `inspectUrls 非法网址应返回 bad-url，实际 ${JSON.stringify(badUrl)}`);
  }

  // ---- robots Crawl-delay parsing.
  const robotsCd = parseRobots('User-agent: *\nCrawl-delay: 2\nSitemap: https://example.com/sitemap.xml\n');
  assert(robotsCd.crawlDelay === 2 && robotsCd.sitemaps.length === 1 && !robotsCd.disallowAll, `robots Crawl-delay 解析错误：${JSON.stringify(robotsCd)}`);

  // ---- keyword analysis on the SITE fixture (Chinese + latin terms).
  const kw = await analyzeKeywords(`http://127.0.0.1:${port}/`, { maxPages: 12, maxDepth: 2 });
  assert(kw.status === 'ok', `关键词分析应成功，实际 ${JSON.stringify(kw)}`);
  assert((kw.keywords || []).length >= 5, `应提取至少 5 个关键词，实际 ${kw.keywords.length}`);
  const kwZh = kw.keywords.find((k) => k.lang === 'zh' && k.pages >= 2);
  assert(kwZh, '应存在覆盖 ≥2 页的中文关键词');
  const kwJoined = joinSearchData(JSON.parse(JSON.stringify(kw)), {
    status: 'ok',
    queries: [
      { query: kwZh.keyword, clicks: 5, impressions: 100, ctr: 5, position: 4 },
      { query: 'xyzqwe123', clicks: 0, impressions: 60, ctr: 0, position: 30 },
    ],
  });
  // The query may attach to the most specific keyword containing it (longest match),
  // so assert on ANY keyword that received the joined search data.
  const kwHit = kwJoined.keywords.find((k) => k.search && k.search.impressions === 100);
  assert(kwHit, `搜索数据应合并进某个关键词（点击 5/展示 100），实际 ${JSON.stringify(kwJoined.keywords.map((k) => ({ k: k.keyword, s: k.search })))}`);
  assert(kwJoined.unmatchedQueries.some((q) => q.query === 'xyzqwe123'), '应列出内容缺口查询');

  // Structured data: rich-result gate, value formats, and site-wide rollup.
  const ldPage = (obj) =>
    '<html><head><script type="application/ld+json">' + JSON.stringify(obj) + '</script></head><body></body></html>';
  const bareProduct = validateSchema(ldPage({ '@context': 'https://schema.org', '@type': 'Product', name: 'P' }));
  assert(bareProduct.blocks[0].rich.applicable === true && bareProduct.blocks[0].rich.satisfied === false, 'Product 缺 price/currency 不应满足富结果');
  assert(bareProduct.blocks[0].rich.missing.includes('offers.price'), 'Product 应提示缺 offers.price');

  const pricedProduct = validateSchema(
    ldPage({
      '@context': 'https://schema.org',
      '@type': 'Product',
      name: 'P',
      offers: { price: '$9', priceCurrency: 'USD' },
      datePublished: '2026/12/10',
    }),
  );
  assert(pricedProduct.blocks[0].rich.satisfied === true, '有 price/currency 的 Product 应满足富结果');
  const productWarnings = pricedProduct.blocks[0].nodes[0].valueWarnings || [];
  assert(productWarnings.some((w) => w.includes('数字')), '非数字 price 应触发格式警告');
  assert(productWarnings.some((w) => w.includes('ISO 8601')), '非 ISO 日期应触发格式警告');

  // Optional organization properties and retired FAQ rich results are
  // independent of syntax errors and must not affect the rich-result counts.
  const organization = summarizeSchemaResult(validateSchema(ldPage({
    '@context': 'https://schema.org', '@type': 'Organization', name: 'Example', url: base, logo: base + '/logo.png',
  })));
  assert(organization.problems[0].recommended.includes('contactPoint') &&
    organization.problems[0].missing.length === 0 && organization.rich.total === 0,
  'Organization.contactPoint 应为可选建议，不应计入富结果预检');
  const faq = summarizeSchemaResult(validateSchema(ldPage({
    '@context': 'https://schema.org', '@type': 'FAQPage',
    mainEntity: [{ '@type': 'Question', name: 'Question', acceptedAnswer: { '@type': 'Answer', text: 'Answer' } }],
  })));
  assert(faq.hasJsonLd && faq.rich.total === 0, 'FAQPage 应保留在覆盖率统计中，排除在富结果预检之外');
  const invalid = summarizeSchemaResult(validateSchema('<script type="application/ld+json">{</script>'));
  assert(invalid.syntaxErrors === 1 && invalid.syntaxMessages[0].includes('第 1 段'), '语法错误应保留块编号和详情');

  const crawler = await crawlSite(`${base}/good`, { maxPages: 10, maxDepth: 2, concurrency: 2, fetchTimeoutMs: 5000 });
  const homeRecord = crawler.pages.find((p) => new URL(p.url).pathname === '/good');
  assert(homeRecord && homeRecord.schema, '站点体检每页都应带 schema 摘要');
  assert(crawler.pages.some((p) => p.schema && p.schema.hasJsonLd), '抓取结果里应有页面检测到 JSON-LD');
  const siteSchema = buildSiteReport(crawler).schemaSummary;
  assert(siteSchema.pages >= 1 && siteSchema.withJsonLd >= 1, `schemaSummary 应统计抓取页，实际 ${JSON.stringify(siteSchema)}`);
  const schemaPages = siteSchema.pages;
  assert(siteSchema.withoutJsonLd === schemaPages - siteSchema.withJsonLd, '有/无 JSON-LD 页数与总数不一致');

  console.log('PASS smoke test');
  console.log(
    JSON.stringify(
      {
        score: report.score,
        issues: report.issues.map((i) => `${i.severity}:${i.id}`),
        groupChecks: report.groups.map((g) => `${g.id}:${g.checks.length}`),
        robots: report.robots,
        sitemap: report.sitemap,
      },
      null,
      2,
    ),
  );
} finally {
  server.close();
}
