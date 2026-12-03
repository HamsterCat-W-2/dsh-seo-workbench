/**
 * Check definitions for the SEO audit.
 *
 * Each check returns a record: { id, label, weight, status, detail, evidence?, impact?, fix?, severity? }.
 * Groups are weighted: 可抓取与索引 0.35 > 技术基础 0.25 > On-Page 0.30 > 内容质量 0.10.
 * status: 'pass' | 'warn' | 'fail' | 'info' (info is reported, not scored).
 */

import { parseHreflangCode } from './hreflang.js';
import { displayWidth } from './parse.js';

export const GROUP_WEIGHTS = { crawl: 0.35, technical: 0.25, onpage: 0.3, content: 0.1 };

const SEVERITY_RANK = { critical: 0, high: 1, medium: 2, low: 3 };

function mk(id, label, weight, status, detail, extra = {}) {
  return { id, label, weight, status, detail, ...extra };
}

function isAbsoluteUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function fmtKb(bytes) {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

export function runChecks(ctx) {
  const { finalUrl, page, parsed, robots, sitemap, notes, headers = {}, httpCheck = null } = ctx;
  const groups = [];

  // ---------- 可抓取与索引 ----------
  const crawl = [];
  {
    const ok = page.status >= 200 && page.status < 300;
    crawl.push(
      mk('http-status', 'HTTP 状态码', 0.2, ok ? 'pass' : 'fail', `${page.status} ${ok ? '正常' : '异常'}`, {
        evidence: `最终状态码 ${page.status}${page.redirectChain.length ? `，经过 ${page.redirectChain.length} 次跳转` : ''}`,
        ...(ok
          ? {}
          : {
              severity: 'critical',
              impact: '搜索引擎抓取不到该页面，收录会失败。',
              fix: '确认 URL 是否有效，服务端应返回 200。',
            }),
      }),
    );
  }
  {
    const status = robots.status;
    let check;
    if (status >= 200 && status < 300) {
      if (robots.disallowAll) {
        check = mk('robots-txt', 'robots.txt', 0.2, 'fail', 'robots.txt 禁止全站抓取', {
          evidence: 'Disallow: /',
          severity: 'critical',
          impact: '全站内容都不会被搜索引擎收录。',
          fix: '在 robots.txt 中放开需要被抓取的路径。',
        });
      } else {
        const sitemapLines = (robots.sitemaps || []).length;
        const blockedAssets = (robots.disallows || []).filter((d) =>
          /(?:^|\/)(?:static|assets|_next|_nuxt|css|js|fonts?|images?|img|media)\b/i.test(d),
        );
        if (blockedAssets.length) {
          check = mk('robots-txt', 'robots.txt', 0.2, 'warn', `robots.txt 屏蔽了疑似静态资源路径：${blockedAssets.slice(0, 3).join(', ')}`, {
            evidence: blockedAssets.join(', '),
            impact: '屏蔽 CSS/JS/图片等渲染资源会让搜索引擎无法完整渲染页面。',
            fix: '确认这些路径不含渲染所需资源；通常不应 Disallow /static/、/_next/、/assets/ 等。',
          });
        } else if (!sitemapLines) {
          check = mk('robots-txt', 'robots.txt', 0.2, 'warn', 'robots.txt 未声明 Sitemap 地址', {
            impact: '搜索引擎发现新页面与更新页面的速度会变慢。',
            fix: '在 robots.txt 末尾加一行：Sitemap: https://你的域名/sitemap.xml。',
          });
        } else {
          check = mk('robots-txt', 'robots.txt', 0.2, 'pass', `robots.txt 可访问，未禁止全站抓取（已声明 ${sitemapLines} 条 Sitemap）`);
        }
      }
    } else if (status === 404) {
      check = mk('robots-txt', 'robots.txt', 0.2, 'warn', '未找到 robots.txt', {
        evidence: 'HTTP 404',
        impact: '站点无法向搜索引擎声明抓取规则与 Sitemap 地址。',
        fix: '生成 robots.txt，声明 Disallow 规则与 Sitemap 地址。',
      });
    } else {
      check = mk('robots-txt', 'robots.txt', 0.2, 'fail', `robots.txt 不可访问（${status || '连接失败'}）`, {
        evidence: `HTTP ${status || '网络错误'}`,
        impact: '抓取规则无法被搜索引擎读取。',
        fix: '确认 robots.txt 可正常访问并返回 200。',
      });
    }
    crawl.push(check);
  }
  {
    const found = !!sitemap.url;
    let check;
    if (found && sitemap.status >= 200 && sitemap.status < 300 && sitemap.urls > 0) {
      const problems = [];
      if (sitemap.urls > 50000) problems.push(`URL 数 ${sitemap.urls} 超过单个 sitemap 50,000 上限`);
      if (sitemap.absolute === 0) problems.push('未使用绝对 URL（<loc> 应包含完整协议与域名）');
      if (problems.length) {
        check = mk('sitemap', 'XML Sitemap', 0.2, 'warn', `sitemap 存在但有问题：${problems.join('；')}`, {
          evidence: sitemap.url,
          impact: '不规范的 sitemap 可能被部分忽略，收录效率下降。',
          fix: '按规范生成 sitemap：绝对 URL、每个 sitemap ≤50,000 条、补 lastmod。',
        });
      } else {
        check = mk('sitemap', 'XML Sitemap', 0.2, 'pass', `发现 sitemap（${sitemap.urls} 个 URL${sitemap.lastmod ? `，${sitemap.lastmod} 条 lastmod` : '，未提供 lastmod'}）`, {
          evidence: sitemap.url,
        });
      }
    } else if (found && sitemap.status >= 200 && sitemap.status < 300) {
      check = mk('sitemap', 'XML Sitemap', 0.2, 'warn', '发现 sitemap 但未解析到 URL', {
        evidence: sitemap.url,
        impact: 'sitemap 可能为空或格式异常，收录发现速度变慢。',
        fix: '检查 sitemap.xml 是否包含 <url><loc> 条目。',
      });
    } else {
      check = mk('sitemap', 'XML Sitemap', 0.2, 'warn', '未发现 sitemap.xml', {
        impact: '新页面与更新页面的发现速度变慢。',
        fix: '生成 sitemap.xml，并在 robots.txt 中声明 Sitemap 地址。',
      });
    }
    crawl.push(check);
  }
  {
    const canonical = parsed.canonical;
    let check;
    if (!canonical) {
      check = mk('canonical', 'Canonical 标签', 0.2, 'warn', '缺少 canonical 标签', {
        impact: '可能出现重复内容导致收录被分散。',
        fix: '为每个页面添加 <link rel="canonical" href="绝对地址">。',
      });
    } else if (!isAbsoluteUrl(canonical)) {
      check = mk('canonical', 'Canonical 标签', 0.2, 'warn', `canonical 不是绝对地址：${canonical}`, {
        impact: '相对地址在不同路径下解析可能出错。',
        fix: 'canonical 使用完整绝对 URL。',
      });
    } else {
      let canon;
      let final;
      try {
        canon = new URL(canonical);
        final = new URL(finalUrl);
      } catch {
        canon = null;
        final = null;
      }
      if (!canon || !final) {
        check = mk('canonical', 'Canonical 标签', 0.2, 'warn', `canonical 无法解析：${canonical}`);
      } else {
        const normPath = (v) => String(v || '').replace(/\/+$/, '');
        const sameHost = canon.host === final.host;
        const sameScheme = canon.protocol === final.protocol;
        const pathMatch = normPath(canon.pathname) === normPath(final.pathname);
        const slashMismatch = pathMatch && String(canon.pathname).endsWith('/') !== String(final.pathname).endsWith('/');
        const hostVariant = (a, b) => a === `www.${b}` || b === `www.${a}`;
        if (sameHost && sameScheme && pathMatch && !slashMismatch && canon.search === final.search) {
          check = mk('canonical', 'Canonical 标签', 0.2, 'pass', '自引用 canonical（与页面地址一致）');
        } else if (sameHost && sameScheme && pathMatch && !slashMismatch && final.search && !canon.search) {
          check = mk('canonical', 'Canonical 标签', 0.2, 'pass', '自引用 canonical（忽略查询串）');
        } else if (slashMismatch) {
          check = mk('canonical', 'Canonical 标签', 0.2, 'warn', 'canonical 与页面地址的尾斜杠不一致', {
            evidence: `canonical=${canonical}，页面=${finalUrl}`,
            impact: '尾斜杠是 URL 的一部分，不一致会产生重复 URL。',
            fix: '统一全站尾斜杠风格，canonical 与页面地址保持一致。',
          });
        } else if (sameHost && !sameScheme) {
          check = mk('canonical', 'Canonical 标签', 0.2, 'warn', `canonical 指向 ${canon.protocol === 'http:' ? 'HTTP' : 'HTTPS'} 版本，与页面协议不一致`, {
            evidence: `canonical=${canonical}，页面=${finalUrl}`,
            severity: 'high',
            impact: '页面与 canonical 协议不一致，可能被当作两个版本处理。',
            fix: 'canonical 使用与页面一致的 https 绝对地址。',
          });
        } else if (!sameHost && hostVariant(canon.host, final.host)) {
          check = mk('canonical', 'Canonical 标签', 0.2, 'warn', `canonical 使用 ${canon.host}（页面是 ${final.host}），www 与非 www 不一致`, {
            evidence: `canonical=${canonical}，页面=${finalUrl}`,
            impact: 'www 与非 www 同时存在会分散收录。',
            fix: '统一 www 与非 www，并做 301 跳转。',
          });
        } else if (!sameHost) {
          check = mk('canonical', 'Canonical 标签', 0.2, 'warn', `canonical 指向其他域名：${canon.host}`, {
            evidence: `canonical=${canonical}，页面=${finalUrl}`,
            impact: '本页可能被视为重复内容，收录以 canonical 页面为准。',
            fix: '若本页是独立内容，canonical 应指向自己。',
          });
        } else {
          check = mk('canonical', 'Canonical 标签', 0.2, 'warn', `canonical 指向站内其他页面：${canon.pathname}`, {
            evidence: `canonical=${canonical}，页面=${finalUrl}`,
            severity: 'medium',
            impact: '本页被声明为其他页面的重复版本，搜索引擎将以 canonical 页面为准收录。',
            fix: '若本页是独立内容，改为自引用 canonical。',
          });
        }
      }
    }
    crawl.push(check);
  }
  {
    const robotsMeta = (parsed.robotsMeta || '').toLowerCase();
    const xRobots = (headers.xRobotsTag || '').toLowerCase();
    const combined = [robotsMeta, xRobots].filter(Boolean).join(', ');
    let check;
    if (!combined) {
      check = mk('meta-robots', 'Meta Robots', 0.2, 'pass', '未设置 robots meta，默认可收录');
    } else if (combined.includes('noindex')) {
      check = mk('meta-robots', 'Meta Robots', 0.2, 'fail', '页面设置了 noindex，不会被收录', {
        evidence: [robotsMeta ? `robots meta: ${parsed.robotsMeta}` : '', xRobots ? `X-Robots-Tag: ${headers.xRobotsTag}` : '']
          .filter(Boolean)
          .join('；'),
        severity: 'critical',
        impact: '该页面不会被搜索引擎收录。',
        fix: '若不是有意禁止收录，移除 noindex。',
      });
    } else if (combined.includes('nofollow')) {
      check = mk('meta-robots', 'Meta Robots', 0.2, 'warn', '页面设置了 nofollow，链接不会被跟踪', {
        evidence: [robotsMeta ? `robots meta: ${parsed.robotsMeta}` : '', xRobots ? `X-Robots-Tag: ${headers.xRobotsTag}` : '']
          .filter(Boolean)
          .join('；'),
        impact: '页面上的链接不会被搜索引擎跟踪。',
        fix: '确认是否需要 nofollow。',
      });
    } else {
      check = mk('meta-robots', 'Meta Robots', 0.2, 'pass', `robots meta：${parsed.robotsMeta || headers.xRobotsTag}`);
    }
    crawl.push(check);
  }
  groups.push({ id: 'crawl', label: '可抓取与索引', weight: GROUP_WEIGHTS.crawl, checks: crawl });

  // ---------- 技术基础 ----------
  const technical = [];
  {
    const isHttps = finalUrl.startsWith('https://');
    technical.push(
      mk('https', 'HTTPS', 0.2, isHttps ? 'pass' : 'fail', isHttps ? '页面使用 HTTPS' : '页面未使用 HTTPS', {
        evidence: finalUrl,
        ...(isHttps
          ? {}
          : {
              severity: 'high',
              impact: 'HTTP 站点会被浏览器标记不安全，也影响搜索排名。',
              fix: '启用 HTTPS 并做全站 301 跳转。',
            }),
      }),
    );
    if (!isHttps) {
      technical.push(mk('mixed-content', '混合内容（Mixed Content）', 0.1, 'info', '页面为 HTTP，无法评估混合内容'));
    } else if (parsed.mixedContent) {
      technical.push(
        mk('mixed-content', '混合内容（Mixed Content）', 0.1, 'fail', '发现 HTTP 资源引用', {
          evidence: '页面 src/href 中存在 http:// 引用',
          severity: 'high',
          impact: '浏览器会拦截 http:// 资源，影响渲染与体验。',
          fix: '将页面内所有资源改为 https:// 地址。',
        }),
      );
    } else {
      technical.push(mk('mixed-content', '混合内容（Mixed Content）', 0.1, 'pass', '未发现混合内容'));
    }
  }
  {
    let check;
    if (finalUrl.startsWith('https://')) {
      if (!httpCheck) {
        check = mk('https-redirect', 'HTTP→HTTPS 跳转', 0.1, 'info', '无法验证 HTTP 版本跳转（HTTP 地址不可访问）');
      } else if (httpCheck.toHttps) {
        check = mk('https-redirect', 'HTTP→HTTPS 跳转', 0.1, 'pass', `HTTP 版本会跳转到 HTTPS（状态 ${httpCheck.status}）`);
      } else if (httpCheck.status >= 200 && httpCheck.status < 300) {
        check = mk('https-redirect', 'HTTP→HTTPS 跳转', 0.1, 'warn', 'HTTP 版本可直接访问（200），未强制跳转 HTTPS', {
          evidence: `http://${new URL(finalUrl).host} → ${httpCheck.status}`,
          severity: 'high',
          impact: '同一内容同时通过 HTTP 与 HTTPS 可访问，存在重复内容与降级风险。',
          fix: '配置 301 把 HTTP 版本跳转到 HTTPS。',
        });
      } else {
        check = mk('https-redirect', 'HTTP→HTTPS 跳转', 0.1, 'info', `HTTP 版本返回 ${httpCheck.status}（未发现有效跳转）`);
      }
    } else {
      check = mk('https-redirect', 'HTTP→HTTPS 跳转', 0.1, 'info', '页面为 HTTP，无法验证 HTTPS 跳转');
    }
    technical.push(check);
  }
  {
    const hsts = headers.hsts;
    if (!hsts) {
      technical.push(mk('hsts', 'HSTS 响应头', 0, 'info', '未设置 Strict-Transport-Security 响应头', {
        impact: '浏览器此后就知道该站点只能通过 HTTPS 访问，可防止降级攻击。',
        fix: '在 HTTPS 响应中增加 Strict-Transport-Security: max-age=31536000。',
      }));
    } else {
      technical.push(mk('hsts', 'HSTS 响应头', 0, 'info', `已设置 HSTS：${hsts}`));
    }
  }
  {
    const viewport = parsed.viewport;
    let check;
    if (!viewport) {
      check = mk('viewport', '移动端 Viewport', 0.15, 'fail', '缺少 viewport meta 标签', {
        severity: 'high',
        impact: '移动端会按桌面宽度缩放，移动体验差。',
        fix: '添加 <meta name="viewport" content="width=device-width, initial-scale=1">。',
      });
    } else if (/width\s*=\s*device-width/i.test(viewport)) {
      const hasScale = /initial-scale\s*=\s*1/i.test(viewport);
      check = mk(
        'viewport',
        '移动端 Viewport',
        0.15,
        'pass',
        hasScale ? '已声明 width=device-width, initial-scale=1' : '已声明 width=device-width（缺少 initial-scale=1，建议补全）',
      );
    } else {
      check = mk('viewport', '移动端 Viewport', 0.15, 'warn', `viewport 内容：${viewport}`, {
        impact: '移动端适配可能不完整。',
        fix: '使用 width=device-width, initial-scale=1。',
      });
    }
    technical.push(check);
  }
  {
    const lang = parsed.lang;
    let check;
    if (!lang) {
      check = mk('html-lang', 'HTML lang 属性', 0.05, 'warn', '缺少 lang 属性', {
        impact: '搜索引擎与朗读工具判断页面语言会受影响。',
        fix: '在 <html> 上声明 lang，如 lang="zh-CN"。',
      });
    } else {
      const code = parseHreflangCode(lang);
      if (code.valid) {
        check = mk('html-lang', 'HTML lang 属性', 0.05, 'pass', `已声明 lang="${lang}"`);
      } else {
        check = mk('html-lang', 'HTML lang 属性', 0.05, 'warn', `lang 属性格式可能不合法：${lang}`, {
          evidence: `html lang="${lang}"`,
          impact: '格式不规范的 lang 可能被搜索引擎忽略。',
          fix: '使用 BCP-47 规范代码，例如 zh-CN、en、en-GB。',
        });
      }
    }
    technical.push(check);
  }
  {
    const entries = (parsed.hreflangs || []).filter((e) => e && e.hreflang);
    const count = entries.length;
    if (!count) {
      technical.push(
        mk('hreflang', 'Hreflang', 0.05, 'info', '未声明 hreflang（单语言站点可忽略）'),
      );
    } else {
      const problems = [];
      let hasXDefault = false;
      let selfRef = false;
      const pageUrl = String(finalUrl || page.url || '').trim();
      let headerCount = 0;
      const codeTargets = new Map();
      const targets = [];
      for (const e of entries) {
        if (e.source === 'header') headerCount += 1;
        const code = String(e.hreflang).toLowerCase();
        if (code === 'x-default') hasXDefault = true;
        const parsedCode = parseHreflangCode(e.hreflang);
        if (!parsedCode.valid) problems.push(parsedCode.reason);
        let target = null;
        try {
          target = new URL(e.href, pageUrl || undefined).toString();
        } catch {
          target = null;
        }
        if (target && pageUrl && target === pageUrl) selfRef = true;
        if (target) {
          targets.push(target);
          const seen = codeTargets.get(code) || new Set();
          seen.add(target);
          codeTargets.set(code, seen);
        }
      }
      if (!hasXDefault) problems.push('缺少 x-default');
      if (!selfRef) problems.push('缺少指向自身的条目（自引用）');
      for (const [code, set] of codeTargets) {
        if (set.size > 1) problems.push(`同一语言码 ${code} 指向多个地址（放置方式可能冲突）`);
      }
      const canonical = parsed.canonical || headers.linkCanonical;
      if (canonical && targets.length && !targets.includes(canonical)) {
        problems.push('canonical 不在 hreflang 集合内（hreflang 可能被忽略）');
      }
      technical.push(
        mk(
          'hreflang',
          'Hreflang',
          0.05,
          problems.length ? 'warn' : 'pass',
          problems.length
            ? `${count} 个 hreflang，但有 ${problems.length} 个问题：${problems.join('；')}`
            : `已声明 ${count} 个 hreflang（${headerCount ? `HTML ${count - headerCount} 条 + Link 头 ${headerCount} 条` : '全部在 HTML 中'}），码合法且含自引用与 x-default`,
          problems.length
            ? {
                severity: 'medium',
                impact: 'hreflang 声明不合规时整套标注可能被忽略，多语言站点难以正确互链。',
                fix: '使用合法语言码（en-GB 而非 en-UK），给每页加自引用条目和 x-default 回退。',
              }
            : {},
        ),
      );
    }
  }
  {
    const bytes = page.bytes;
    let check;
    if (bytes < 200 * 1024) {
      check = mk('page-weight', '页面体积', 0.15, 'pass', `HTML 体积 ${fmtKb(bytes)}`);
    } else if (bytes <= 1024 * 1024) {
      check = mk('page-weight', '页面体积', 0.15, 'warn', `HTML 体积 ${fmtKb(bytes)}（建议 <200KB）`, {
        impact: '体积偏大会拖慢首屏渲染。',
        fix: '精简内联脚本/样式，压缩 HTML，减少 DOM 数量。',
      });
    } else {
      check = mk('page-weight', '页面体积', 0.15, 'fail', `HTML 体积 ${fmtKb(bytes)}（建议 <200KB）`, {
        severity: 'high',
        impact: '体积过大明显拖慢加载速度。',
        fix: '精简内联资源，压缩 HTML，开启服务端压缩。',
      });
    }
    technical.push(check);
  }
  {
    let check;
    try {
      const u = new URL(finalUrl);
      const problems = [];
      if (/[A-Z]/.test(u.pathname)) problems.push('路径含大写字母');
      const query = u.search.slice(1);
      if (/(?:^|&)(?:phpsessid|jsessionid|sessionid|sid)=/i.test(query)) problems.push('URL 含会话 ID 参数');
      const paramCount = query ? query.split('&').length : 0;
      if (paramCount > 3) problems.push(`查询参数过多（${paramCount} 个）`);
      if (problems.length) {
        check = mk('url-structure', 'URL 结构', 0.05, 'warn', problems.join('；'), {
          evidence: finalUrl,
          impact: '不规范的 URL 会产生重复页面、浪费抓取预算。',
          fix: '使用小写、简短、语义化的 URL；会话 ID 与多余参数在服务器端 301 到规范地址。',
        });
      } else {
        check = mk('url-structure', 'URL 结构', 0.05, 'pass', 'URL 结构正常（小写、无会话参数、参数数量可控）');
      }
    } catch {
      check = mk('url-structure', 'URL 结构', 0.05, 'info', 'URL 无法解析，跳过结构检查');
    }
    technical.push(check);
  }
  {
    const cc = headers.cacheControl;
    if (cc) {
      technical.push(mk('cache-control', '缓存策略', 0, 'info', `Cache-Control: ${cc}`));
    } else {
      technical.push(mk('cache-control', '缓存策略', 0, 'info', '未设置 Cache-Control 响应头', {
        impact: '静态资源与页面的缓存策略由 CDN/服务器决定，合理缓存能加快重复访问。',
        fix: '为静态资源设置较长 max-age，为 HTML 设置较短的 s-maxage + revalidate。',
      }));
    }
  }
  {
    technical.push(
      mk(
        'links',
        '链接概况',
        0,
        'info',
        `内链 ${parsed.internalLinks} 个，外链 ${parsed.externalLinks} 个，nofollow ${parsed.nofollowLinks} 个`,
      ),
    );
  }
  groups.push({ id: 'technical', label: '技术基础', weight: GROUP_WEIGHTS.technical, checks: technical });

  // ---------- On-Page ----------
  const onpage = [];
  {
    const title = parsed.title;
    let check;
    if (!title) {
      check = mk('title-length', 'Title 标签', 0.2, 'fail', '缺少 <title>', {
        severity: 'critical',
        impact: '搜索引擎无法判断页面主题，几乎不可能获得有利排名。',
        fix: '为页面添加 50–60 字符（中文字符）的 <title>。',
      });
    } else {
      const width = parsed.titleWidth || displayWidth(title);
      const hint = `建议 50–60（西文字符宽度，约 25–30 个汉字）`;
      if (width >= 50 && width <= 60) {
        check = mk('title-length', 'Title 标签', 0.2, 'pass', `标题宽度 ${width}（${hint}）`, { evidence: title });
      } else if ((width >= 30 && width < 50) || (width > 60 && width <= 70)) {
        check = mk('title-length', 'Title 标签', 0.2, 'warn', `标题宽度 ${width}（${hint}）`, {
          evidence: title,
          impact: '标题过短浪费排名词机会，过长可能在结果页被截断。',
          fix: width < 50 ? '适当补充品牌词或核心关键词。' : '精简到 60 宽度以内。',
        });
      } else {
        check = mk('title-length', 'Title 标签', 0.2, 'fail', `标题宽度 ${width}（${hint}）`, {
          evidence: title,
          severity: 'high',
          impact: '标题长度严重偏离，影响相关性判断与点击率。',
          fix: width < 30 ? '增加描述性关键词，至少 30 宽度。' : '精简标题，控制在 60 宽度以内。',
        });
      }
    }
    onpage.push(check);
  }
  {
    const description = parsed.description;
    let check;
    if (!description) {
      check = mk('meta-description', 'Meta Description', 0.2, 'fail', '缺少 meta description', {
        severity: 'high',
        impact: '搜索结果摘要由引擎自行截取，点击率可能下降。',
        fix: '为页面添加 150–160 字符（中文字符）的 meta description。',
      });
    } else {
      const width = parsed.descWidth || displayWidth(description);
      const hint = `建议 150–160（西文字符宽度，约 75–80 个汉字）`;
      if (width >= 150 && width <= 160) {
        check = mk('meta-description', 'Meta Description', 0.2, 'pass', `描述宽度 ${width}（${hint}）`);
      } else if ((width >= 80 && width < 150) || (width > 160 && width <= 220)) {
        check = mk('meta-description', 'Meta Description', 0.2, 'warn', `描述宽度 ${width}（${hint}）`, {
          evidence: description,
          impact: '描述过短信息量不足，过长会被截断。',
          fix: width < 150 ? '补充卖点信息，接近 150 宽度。' : '精简到 160 宽度以内。',
        });
      } else {
        check = mk('meta-description', 'Meta Description', 0.2, 'fail', `描述宽度 ${width}（${hint}）`, {
          evidence: description,
          severity: 'high',
          impact: '描述长度严重偏离，影响摘要质量。',
          fix: width < 80 ? '补充内容，至少 80 宽度。' : '精简描述，控制在 220 宽度以内。',
        });
      }
    }
    onpage.push(check);
  }
  {
    const h1s = parsed.h1s;
    let check;
    if (h1s.length === 0) {
      check = mk('h1', 'H1 标题', 0.2, 'fail', '页面缺少 H1', {
        severity: 'high',
        impact: '无法向搜索引擎传达页面主主题。',
        fix: '添加包含核心关键词的 H1，且每页只保留一个。',
      });
    } else if (h1s.length === 1) {
      check = mk('h1', 'H1 标题', 0.2, 'pass', `H1：${h1s[0].slice(0, 120)}`);
    } else {
      check = mk('h1', 'H1 标题', 0.2, 'warn', `页面有 ${h1s.length} 个 H1`, {
        evidence: h1s.slice(0, 3).join(' | '),
        impact: '多个 H1 会稀释页面主主题。',
        fix: '保留一个 H1，其余改为 H2。',
      });
    }
    onpage.push(check);
  }
  {
    const levels = Array.isArray(parsed.headingLevels) ? parsed.headingLevels : [];
    let prev = 0;
    const skips = [];
    for (const level of levels) {
      if (level > 1 && prev > 0 && level > prev + 1) skips.push(`H${prev}→H${level}`);
      prev = level;
    }
    let check;
    if (skips.length) {
      check = mk('heading-hierarchy', '标题层级', 0.1, 'warn', `标题层级跳级：${skips.slice(0, 3).join('，')}`, {
        evidence: `标题顺序 ${levels.slice(0, 12).map((l) => `H${l}`).join(' ')}`,
        impact: '跳级会让大纲结构混乱，影响主题理解与可访问性。',
        fix: '按 H1→H2→H3 逐级使用，不要从 H1 直接跳到 H3。',
      });
    } else if (!levels.length) {
      check = mk('heading-hierarchy', '标题层级', 0.1, 'info', '页面没有标题结构（建议用 H2 组织内容）');
    } else if (parsed.h2Count === 0) {
      check = mk('heading-hierarchy', '标题层级', 0.1, 'warn', '缺少 H2 标题', {
        evidence: `H2 0 个，H3 ${parsed.h3Count} 个`,
        impact: '内容层级不清晰，影响可读性与主题归组。',
        fix: '用 H2 划分主要章节，H3 用于子章节。',
      });
    } else {
      check = mk('heading-hierarchy', '标题层级', 0.1, 'pass', `H2 ${parsed.h2Count} 个，H3 ${parsed.h3Count} 个`);
    }
    onpage.push(check);
  }
  {
    const total = parsed.imageCount;
    const missing = parsed.imagesNoAlt || 0;
    const bad = parsed.imagesBadAlt || 0;
    let check;
    if (total === 0) {
      check = mk('img-alt', '图片 Alt', 0.15, 'info', '页面没有图片');
    } else if (missing === 0 && bad === 0) {
      check = mk('img-alt', '图片 Alt', 0.15, 'pass', `全部 ${total} 张图片都有描述性 alt`);
    } else if (missing === 0 && bad > 0) {
      check = mk('img-alt', '图片 Alt', 0.15, 'warn', `${bad}/${total} 张图片的 alt 没有信息量（如 "image"、"图片"）`, {
        impact: '图片搜索与可访问性收益有限。',
        fix: '用描述性文字说明图片内容。',
      });
    } else if (missing < total * 0.5) {
      check = mk('img-alt', '图片 Alt', 0.15, 'warn', `${missing}/${total} 张图片缺少 alt${bad ? `，另 ${bad} 张的 alt 无信息量` : ''}`, {
        impact: '图片搜索流量与可访问性受损。',
        fix: '为所有内容图片补充描述性 alt 文本。',
      });
    } else {
      check = mk('img-alt', '图片 Alt', 0.15, 'fail', `${missing}/${total} 张图片缺少 alt${bad ? `，另 ${bad} 张的 alt 无信息量` : ''}`, {
        severity: 'high',
        impact: '图片搜索流量与可访问性受损。',
        fix: '为所有内容图片补充描述性 alt 文本。',
      });
    }
    onpage.push(check);
  }
  {
    const total = parsed.imageCount;
    const modern = parsed.imagesModern || 0;
    let check;
    if (total < 5) {
      check = mk('img-format', '图片格式', 0.05, 'info', `图片较少（${total} 张），未评估格式`);
    } else if (modern / total >= 0.5) {
      check = mk('img-format', '图片格式', 0.05, 'pass', `${modern}/${total} 张图片使用 WebP/AVIF 等现代格式`);
    } else if (modern === 0) {
      check = mk('img-format', '图片格式', 0.05, 'warn', '未使用 WebP/AVIF 等现代图片格式', {
        impact: '同等画质下体积更小、加载更快。',
        fix: '把 JPEG/PNG 转换为 WebP/AVIF（现代浏览器都支持）。',
      });
    } else {
      check = mk('img-format', '图片格式', 0.05, 'warn', `仅 ${modern}/${total} 张图片为 WebP/AVIF`, {
        impact: '其余图片体积偏大，影响加载速度。',
        fix: '逐步把图片转换为 WebP/AVIF。',
      });
    }
    onpage.push(check);
  }
  {
    const total = parsed.imageCount;
    const srcset = parsed.imagesSrcset || 0;
    if (total >= 5 && srcset === 0) {
      onpage.push(mk('img-responsive', '响应式图片', 0, 'info', '未使用 srcset 响应式图片', {
        impact: '移动端会下载与桌面相同尺寸的图片，浪费流量、拖慢加载。',
        fix: '用 <img srcset="..." sizes="..."> 提供多尺寸图片。',
      }));
    } else {
      onpage.push(mk('img-responsive', '响应式图片', 0, 'info', srcset ? `已对 ${srcset} 张图片使用 srcset` : '图片较少，未评估 srcset'));
    }
  }
  {
    const total = parsed.imageCount;
    let check;
    if (total > 5 && parsed.lazyCount === 0) {
      check = mk('lazy-loading', '图片懒加载', 0.05, 'warn', `页面有 ${total} 张图片但未启用 loading="lazy"`, {
        impact: '首屏无关图片会拖慢加载。',
        fix: '为首屏外图片添加 loading="lazy"。',
      });
    } else if (total > 5) {
      check = mk('lazy-loading', '图片懒加载', 0.05, 'pass', `已对 ${parsed.lazyCount} 张图片启用懒加载`);
    } else {
      check = mk('lazy-loading', '图片懒加载', 0.05, 'info', `图片数量较少（${total} 张），无需评估懒加载`);
    }
    onpage.push(check);
  }
  {
    const types = parsed.jsonldTypes;
    let check;
    if (types.length > 0) {
      const jl = parsed.jsonld || {};
      if (types.length > 0 && jl.invalid > 0) {
        check = mk('schema', '结构化数据（JSON-LD）', 0.1, 'warn', `检测到类型（${types.slice(0, 3).join(' / ')}），但有 ${jl.invalid} 个 JSON-LD 块解析失败`, {
          evidence: 'JSON-LD 块存在语法错误',
          impact: '解析失败的块不会产生富结果，可能被搜索引擎忽略。',
          fix: '用 Rich Results Test 校验 JSON-LD，修正 JSON 语法与 @context/@type。',
        });
      } else {
        check = mk('schema', '结构化数据（JSON-LD）', 0.1, 'pass', `检测到类型：${types.slice(0, 4).join(' / ')}`);
      }
    } else {
      const jl = parsed.jsonld || {};
      const micro = !!parsed.microdata;
      if (micro) {
        check = mk('schema', '结构化数据（JSON-LD）', 0.1, 'pass', '检测到 Microdata / RDFa 结构化数据（非 JSON-LD）');
      } else if (jl.invalid > 0) {
        check = mk('schema', '结构化数据（JSON-LD）', 0.1, 'warn', `JSON-LD 块全部解析失败（${jl.invalid} 个）`, {
          evidence: 'JSON-LD 块存在语法错误',
          impact: '结构化数据无效，无法获得富结果。',
          fix: '用 Rich Results Test 校验并修正 JSON。',
        });
      } else {
        check = mk('schema', '结构化数据（JSON-LD）', 0.1, 'warn', '未检测到 JSON-LD 结构化数据', {
          impact: '缺少富媒体搜索结果（评分、面包屑、FAQ 等）机会。',
          fix: '为内容添加合适的 JSON-LD（Article / Product / BreadcrumbList 等）。',
        });
        notes.push('结构化数据检测基于服务端输出的 HTML：纯前端 JS 注入的 JSON-LD 检测不到，可用「深度检测」走 PageSpeed 兜底。');
      }
    }
    onpage.push(check);
  }
  groups.push({ id: 'onpage', label: 'On-Page', weight: GROUP_WEIGHTS.onpage, checks: onpage });

  // ---------- 内容质量 ----------
  const content = [];
  {
    const words = parsed.words || { total: 0, cjk: 0, latin: 0 };
    const chars = words.total;
    const eq = typeof parsed.wordEq === 'number' ? parsed.wordEq : Math.round(words.cjk / 2 + words.latin);
    let check;
    if (eq >= 300) {
      check = mk('thin-content', '内容厚度', 0.7, 'pass', `正文约 ${chars} 字（≈${eq} 词）`);
    } else if (eq >= 100) {
      check = mk('thin-content', '内容厚度', 0.7, 'warn', `正文约 ${chars} 字（≈${eq} 词，建议 ≥300 词）`, {
        impact: '内容过少可能被判定为低质量页面。',
        fix: '补充对用户有价值的内容，使词当量达到 300 词以上（中文约 600 字）。',
      });
    } else {
      check = mk('thin-content', '内容厚度', 0.7, 'fail', `正文约 ${chars} 字（≈${eq} 词），内容过少`, {
        severity: 'high',
        impact: '可能被判定为低质量页或软 404。',
        fix: '补充真实内容至 300 词当量以上，或将该页设为 noindex。',
      });
    }
    content.push(check);
  }
  {
    const sig = parsed.signals || {};
    const bits = [
      sig.author ? '有作者署名' : '无作者署名',
      sig.date ? '有发布时间' : '无发布时间',
      sig.contact ? '有联系页链接' : '无联系页链接',
      sig.privacy ? '有隐私政策链接' : '无隐私政策链接',
    ];
    content.push(mk('content-signals', 'E-E-A-T 信号', 0, 'info', bits.join('，'), {
      impact: '作者署名、发布时间、联系与隐私页面是 E-E-A-T（经验/专业/权威/可信）的可验证信号。',
      fix: '为内容页补充作者署名与发布日期，并在站点底部链接到关于/联系/隐私页面。',
    }));
  }
  {
    const title = parsed.title;
    const description = parsed.description;
    let check;
    if (title && description && title === description) {
      check = mk('duplicate-meta', '标题与描述重复', 0.3, 'warn', '标题与描述完全相同', {
        impact: '描述未提供额外信息，浪费摘要位置。',
        fix: '让描述补充标题之外的信息。',
      });
    } else {
      check = mk('duplicate-meta', '标题与描述重复', 0.3, 'pass', '标题与描述不相同');
    }
    content.push(check);
    notes.push('跨页重复的标题/描述需要整站分析（Phase 2 爬虫）才能判断。');
  }
  groups.push({ id: 'content', label: '内容质量', weight: GROUP_WEIGHTS.content, checks: content });

  // ---------- issues（fail/warn → 修复清单） ----------
  const issues = [];
  for (const group of groups) {
    for (const check of group.checks) {
      if (check.status !== 'fail' && check.status !== 'warn') continue;
      const severity = check.status === 'fail' ? check.severity || 'high' : 'medium';
      issues.push({
        id: check.id,
        group: group.id,
        severity,
        title: check.label,
        impact: check.impact || '',
        evidence: check.evidence || check.detail || '',
        fix: check.fix || '',
        priority: 0,
      });
    }
  }
  issues.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || a.id.localeCompare(b.id));
  issues.forEach((issue, index) => {
    issue.priority = index + 1;
  });

  return { groups, issues };
}