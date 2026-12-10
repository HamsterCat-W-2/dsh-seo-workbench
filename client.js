/**
 * Client half of @local/seo-workbench — left-sidebar panel.
 *
 * Registers a row in the left navigation sidebar (`sidebar.panellist`) and the
 * matching central panel (`main`, keyed by the same id). The panel talks to the
 * Host routes under /seo-workbench/api/ with same-origin credentialed fetch.
 */
window.__ModuleLoader__.load({
  id: '@local/seo-workbench',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useRef } = React;

    // ---------------------------------------------------------------- utils

    const AUDIT_STAGES = ['抓取页面', '解析 HTML', '抓取 robots / sitemap', '运行检查', '计算得分'];
    const DEEP_STAGES = ['启动本地 Chrome', '渲染页面', '采集 CWV 指标'];
    const SITE_STAGES = ['抓取 robots / sitemap', '遍历站内链接', '抓取页面', '检测死链', '跨页聚合评分'];
    const SEVERITY_LABELS = { critical: '严重', high: '高', medium: '中', low: '低' };
    const LS_SETTINGS = 'seo-wb-settings';
    const LS_HISTORY = 'seo-wb-history';
    const LS_MODEL = 'seo-wb-model';
    const LS_GSC = 'seo-wb-gsc';

    const DEFAULT_SETTINGS = { defaultSite: '', psiKey: '', cruxKey: '', timeoutMs: 15000, maxRedirects: 5, maxPages: 100, maxDepth: 5, includePattern: '', excludePattern: '', pathQuotas: '', gscClientId: '', gscClientSecret: '', bingApiKey: '' };

    function lsGet(key, fallback) {
      try {
        const raw = localStorage.getItem(key);
        if (!raw) return fallback;
        return JSON.parse(raw);
      } catch {
        return fallback;
      }
    }
    function lsSet(key, value) {
      try {
        localStorage.setItem(key, JSON.stringify(value));
      } catch {
        /* ignore */
      }
    }

    // ---- workbench state that must survive a panel switch -------------------
    // The workbench lives in the `main` keyed slot: selecting a conversation
    // unmounts this component, so every piece of React state would die with it
    // (the open report, its extras, the URL, the active tab). The view is
    // mirrored into localStorage on change and restored on the next mount.
    const LS_VIEW = 'seo-wb-view';

    function readView() {
      const raw = lsGet(LS_VIEW, null);
      return raw && typeof raw === 'object' ? raw : {};
    }
    function sanitizeView(next) {
      // A snapshot may be taken mid-request; restoring "loading: true" would
      // show a spinner nobody will ever clear.
      if (next.advice) next.advice = { ...next.advice, loading: false };
      if (next.schema) next.schema = { ...next.schema, loading: false };
      if (next.fix) next.fix = { ...next.fix, loading: false };
      if (next.keywords) next.keywords = { ...next.keywords, loading: false };
      if (next.search) next.search = { ...next.search, loading: false };
      if (next.indexStatus) next.indexStatus = { ...next.indexStatus, loading: false };
      if (next.crux && next.crux.loading) next.crux = { ...next.crux, loading: false };
      return next;
    }
    function writeView(patch) {
      try {
        let next = sanitizeView({ ...readView(), ...patch });
        // localStorage is capped around 5 MB: keep the light state, drop the
        // heavy payloads rather than failing the whole write.
        let json = '';
        try {
          json = JSON.stringify(next);
        } catch {
          json = '';
        }
        if (!json || json.length > 4_000_000) {
          next = { ...next, report: null, deep: null, keywords: null, search: null, indexStatus: null };
        }
        lsSet(LS_VIEW, next);
      } catch {
        /* persistence is best-effort */
      }
    }

    // ---- history, written straight through to localStorage -----------------
    // pushHistory used to live only in React state; when the panel unmounts
    // mid-request the completion callback runs against the dead component and
    // the entry is silently dropped. These helpers write localStorage first,
    // so a result that lands after a panel switch still becomes a history entry.
    function histAll() {
      const raw = lsGet(LS_HISTORY, []);
      return Array.isArray(raw) ? raw : [];
    }
    function histUpsert(entry) {
      const next = [entry, ...histAll().filter((x) => x.id !== entry.id)];
      // History is grouped as projects (one per site): newest 10 runs per site,
      // 100 runs total as a safety cap.
      const perSite = new Map();
      const kept = [];
      for (const item of next) {
        const site = domainOf(item.url) || item.url;
        const seen = perSite.get(site) || 0;
        if (seen >= 10) continue;
        perSite.set(site, seen + 1);
        kept.push(item);
      }
      const capped = kept.slice(0, 100);
      lsSet(LS_HISTORY, capped);
      return capped;
    }
    function histPatch(id, patch) {
      const next = histAll().map((entry) => (entry.id === id ? { ...entry, ...patch } : entry));
      lsSet(LS_HISTORY, next);
      return next;
    }
    function histEntry(reportValue) {
      return {
        id: `${reportValue.fetchedAt}-${reportValue.url}`,
        url: reportValue.url,
        finalUrl: reportValue.finalUrl,
        fetchedAt: reportValue.fetchedAt,
        score: reportValue.score && reportValue.score.total,
        mode: reportValue.mode || 'page',
        report: reportValue,
        deep: null,
        advice: null,
        crux: null,
        search: null,
        keywords: null,
        index: null,
        schema: null,
        fix: null,
        chat: null,
        semrush: null,
        kwExpand: null,
      };
    }
    function currentEntryId() {
      const rep = readView().report;
      return rep && rep.fetchedAt ? `${rep.fetchedAt}-${rep.url}` : null;
    }

    // ---- in-flight host work -----------------------------------------------
    // Only one heavy request runs at a time (the panel shows a single progress
    // row), so one slot suffices. The promise lives in module scope: when the
    // panel unmounts mid-run the request keeps going, the settled result is
    // written to localStorage by the persist callback, and a remounted panel
    // picks the task up (running → busy + progress, settled → apply + finish).
    const RUNNING = {
      task: null,
      listeners: new Set(),
      subscribe(fn) {
        this.listeners.add(fn);
        return () => this.listeners.delete(fn);
      },
      emit() {
        // Always hand out a fresh object: React bails out of identical state.
        const snapshot = this.task ? { ...this.task } : null;
        for (const fn of [...this.listeners]) fn(snapshot);
      },
      begin(kind, promise, persist) {
        const task = { kind, startedAt: Date.now(), settled: false, result: null, error: null, applied: false };
        this.task = task;
        promise.then(
          (result) => {
            task.result = result;
            task.settled = true;
            if (persist) {
              try {
                persist(result);
              } catch {
                /* best-effort */
              }
            }
            this.emit();
          },
          (error) => {
            task.error = { message: (error && error.message) || String(error || '请求失败') };
            task.settled = true;
            this.emit();
          },
        );
        this.emit();
      },
      finish(kind) {
        if (this.task && this.task.kind === kind) {
          this.task = null;
          this.emit();
        }
      },
    };

    function persistReportResult(reportValue) {
      writeView({ report: reportValue, mode: reportValue.mode || 'page', tab: 'issues' });
      histUpsert(histEntry(reportValue));
    }
    function persistDeepResult(deepValue) {
      writeView({ deep: deepValue });
      const id = currentEntryId();
      if (id) histPatch(id, { deep: deepValue });
    }
    function persistAdviceResult(data, modelSelValue) {
      const text = (data && data.text) || '';
      writeView({ advice: { loading: false, text, error: null } });
      const id = currentEntryId();
      if (id) histPatch(id, { advice: { text, model: modelSelValue } });
    }
    function persistSchemaResult(data) {
      writeView({ schema: { loading: false, error: null, data } });
      const id = currentEntryId();
      if (id) histPatch(id, { schema: data });
    }
    function persistFixResult(data) {
      const pages = (data && data.pages) || [];
      const text = (data && data.text) || '';
      writeView({ fix: { loading: false, error: null, pages, text } });
      const id = currentEntryId();
      if (id) histPatch(id, { fix: { pages, text } });
    }

    function normalizeUrl(raw) {
      const value = (raw || '').trim();
      if (!value) return { url: '', error: '请输入网址' };
      const candidates = value.match(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//) ? [value] : [`https://${value}`, `http://${value}`];
      for (const candidate of candidates) {
        try {
          const u = new URL(candidate);
          if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
          return { url: u.href, error: '' };
        } catch {
          /* try next */
        }
      }
      return { url: '', error: '网址格式不正确（仅支持 http/https）' };
    }

    const ERROR_CODES = {
      'method-not-allowed': '宿主未加载，请重启 DSH 后重试',
      'bad-json': '请求格式错误',
      'missing-url': '缺少网址',
      'missing-input': '缺少必要参数',
      'bad-body': '请求体错误',
      internal: '服务内部错误',
      'no-model': '未选择模型，或 DSH 模型服务不可用',
      'llm-failed': '模型调用失败',
      'empty-output': '模型没有返回内容，请换个模型再试',
      'psi-failed': 'PageSpeed 请求失败',
      'chrome-unavailable': '本机没有可用的 Google Chrome，深度检测改用 PageSpeed',
      'chrome-start-failed': 'Chrome 启动失败（可能被安全策略拦截）',
      'measure-failed': '本地 Chrome 检测失败',
      'models-failed': '模型列表获取失败',
    };

    async function postJson(path, body) {
      let resp;
      try {
        resp = await fetch(path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          credentials: 'same-origin',
          cache: 'no-store',
        });
      } catch {
        throw new Error('无法连接审计服务（插件宿主未加载或已崩溃，请重启 DSH 后重试）');
      }
      let data = null;
      try {
        data = await resp.json();
      } catch {
        throw new Error('服务返回了无法解析的响应');
      }
      if (!resp.ok) {
        const code = data && typeof data.error === 'string' ? data.error : data && data.error && typeof data.error === 'object' ? data.error.code : '';
        const message = data && typeof data.error === 'object' ? data.error.message : '';
        throw new Error(message || ERROR_CODES[code] || `请求失败（${resp.status}）`);
      }
      return data;
    }

    function scoreColor(score) {
      if (score >= 80) return 'ok';
      if (score >= 60) return 'warn';
      return 'bad';
    }

    function fmtBytes(bytes) {
      if (!Number.isFinite(bytes)) return '-';
      if (bytes < 1024) return `${bytes} B`;
      if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
      return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
    }

    function fmtNum(n) {
      if (n === null || n === undefined) return '-';
      const v = Number(n);
      if (Number.isNaN(v)) return '-';
      if (v >= 10000) return `${(v / 10000).toFixed(1)}w`;
      return String(Math.round(v));
    }

    function fmtTime(iso) {
      if (!iso) return '';
      try {
        const d = new Date(iso);
        return `${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      } catch {
        return '';
      }
    }

    function domainOf(url) {
      try {
        return new URL(url).host;
      } catch {
        return url;
      }
    }

    function rowKeyProps(open) {
      return { role: 'button', tabIndex: 0, 'aria-expanded': !!open };
    }
    function onRowKeyDown(event, current, setter, id) {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        setter(current === id ? null : id);
      }
    }

    function downloadText(filename, text) {
      const anchor = document.createElement('a');
      anchor.href = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(anchor.href), 1000);
    }

    function copyText(text) {
      if (navigator.clipboard && window.isSecureContext) {
        navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
      } else {
        fallbackCopy(text);
      }
    }
    function fallbackCopy(text) {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      try {
        document.execCommand('copy');
      } catch {
        /* ignore */
      }
      textarea.remove();
    }

    function buildMarkdown(report, deep, adviceText, cruxOk, searchOk, keywordsOk, indexOk, extra) {
      const L = [];
      L.push(report.mode === 'site' ? `# SEO 站点体检报告 — ${domainOf(report.url)}` : `# SEO 分析报告 — ${report.url}`);
      L.push('');
      L.push(`> 最终地址：${report.finalUrl}　|　耗时：${Math.round(report.durationMs)}ms　|　生成时间：${report.fetchedAt}`);
      L.push('');
      L.push(`## 总分：${report.score.total}/100`);
      L.push('');
      L.push('| 分组 | 得分 | 权重 |');
      L.push('| --- | --- | --- |');
      for (const g of report.groups || []) {
        L.push(`| ${g.label || g.id} | ${g.score} | ${Math.round(g.weight * 100)}% |`);
      }
      L.push('');
      if ((report.issues || []).length) {
        L.push('## 问题清单');
        L.push('');
        for (const i of report.issues) {
          L.push(`### ${i.priority}. [${SEVERITY_LABELS[i.severity] || i.severity}] ${i.title}`);
          if (i.impact) L.push(`- **影响**：${i.impact}`);
          if (i.evidence) L.push(`- **证据**：${i.evidence}`);
          if (i.fix) L.push(`- **修复**：${i.fix}`);
          if (i.pages && i.pages.length) {
            L.push(`- **涉及页面（${i.pages.length}）**：`);
            for (const pg of i.pages) L.push(`  - \`${pg.url}\` — ${pg.detail || ''}`);
          }
          L.push('');
        }
      }
      L.push('## 检查明细');
      L.push('');
      for (const g of report.groups || []) {
        L.push(`### ${g.label || g.id}`);
        for (const c of g.checks || []) {
          const mark = c.status === 'pass' ? '✅' : c.status === 'warn' ? '⚠️' : c.status === 'fail' ? '❌' : 'ℹ️';
          L.push(`- ${mark} ${c.label}：${c.detail || ''}`);
        }
        L.push('');
      }
      const p = report.page;
      if (report.mode === 'site') {
        L.push('## 站点概况');
        L.push('');
        const st = report.stats || {};
        L.push(`- 抓取页面：${st.pages ?? (report.pages || []).length} 页（成功 ${st.ok ?? '-'} / 失败 ${st.failed ?? '-'} / 被 robots 跳过 ${st.skippedDisallowed ?? '-'}）`);
        L.push(`- sitemap：${(report.sitemap && report.sitemap.urls && report.sitemap.urls.length) || 0} 个 URL　|　死链：${st.deadLinksFound ?? 0} 个　|　深度上限：${st.maxDepth ?? '-'}`);
        L.push(`- robots.txt：${report.robots && report.robots.status ? report.robots.status : '?'}${report.robots && report.robots.disallowAll ? '（整站禁止抓取）' : ''}`);
        if (Array.isArray(report.languages) && report.languages.length > 1) {
          L.push(`- 语言分布：${report.languages.map((l) => `${l.lang === 'unknown' ? '未标注' : l.lang} ×${l.pages}`).join(' · ')}`);
        }
        L.push('');
        L.push('| 页面 | 状态 | 深度 | 字数 | 入链 | 标记 |');
        L.push('| --- | --- | --- | --- | --- | --- |');
        const flags = (row) => {
          const out = [];
          if (row.failed) out.push('抓取失败');
          if (row.noindex) out.push('noindex');
          if (row.thin) out.push('薄');
          if (row.dupTitle) out.push('重复标题');
          if (row.dupDesc) out.push('重复描述');
          if (row.orphan) out.push('孤儿');
          if (row.missingH1) out.push('缺H1');
          if (row.missingCanonical) out.push('缺canonical');
          return out.join('、') || '-';
        };
        for (const row of report.pages || []) {
          L.push(`| ${row.url} | ${row.httpStatus || row.error || '-'} | ${row.depth ?? '-'} | ${row.words ?? '-'} | ${row.inlinks ?? '-'} | ${flags(row)} |`);
        }
        L.push('');
      } else {
        L.push('## 页面概况');
        L.push('');
        L.push(`- HTTP 状态：${p.httpStatus}（重定向链 ${(p.redirectChain || []).length} 跳）`);
        L.push(`- 页面大小：${fmtBytes(p.bytes)}　|　内容类型：${p.contentType || '-'}`);
        L.push(`- 标题：${p.title ? `“${p.title}”（${[...(p.title || '')].length} 字符）` : '无'}`);
        L.push(`- 描述：${p.description ? `${[...(p.description || '')].length} 字符` : '无'}`);
        L.push(`- H1：${p.h1s.length} 个；H2：${p.h2s} 个；H3：${p.h3s} 个`);
        L.push(`- 图片：${p.imageCount} 张（${p.imagesNoAlt} 张缺 alt；lazy ${p.lazyCount} 张）`);
        L.push(`- 内链 ${p.internalLinks} / 外链 ${p.externalLinks} / nofollow ${p.nofollowLinks}`);
        L.push(`- 正文字数：${p.words ? p.words.total : '-'}（中文 ${p.words ? p.words.cjk : '-'} / 英文 ${p.words ? p.words.latin : '-'}）`);
        if (p.canonical) L.push(`- canonical：${p.canonical}`);
        if (p.jsonldTypes && p.jsonldTypes.length) L.push(`- JSON-LD：${p.jsonldTypes.join('、')}`);
        L.push('');
      }
      if (deep && deep.status === 'ok') {
        L.push(deep.source === 'local-chrome' ? '## 深度检测（本地 Chrome 实测 Lab）' : '## 深度检测（PageSpeed Insights）');
        L.push('');
        L.push(`- 策略：${deep.strategy || 'mobile'}`);
        const catVals = [deep.performance, deep.seo, deep.accessibility, deep.bestPractices];
        if (catVals.some((v) => typeof v === 'number')) {
          L.push(`- Performance ${Math.round((deep.performance || 0) * 100)} / SEO ${Math.round((deep.seo || 0) * 100)} / Accessibility ${Math.round((deep.accessibility || 0) * 100)} / Best Practices ${Math.round((deep.bestPractices || 0) * 100)}`);
        }
        if (deep.cwv) {
          const inp = typeof deep.cwv.inpMs === 'number' ? `${Math.round(deep.cwv.inpMs)}ms` : '—（Lab 无法测量交互延迟）';
          L.push(`- LCP ${Math.round(deep.cwv.lcpMs)}ms / CLS ${deep.cwv.cls} / INP ${inp} / TTFB ${Math.round(deep.cwv.ttfbMs)}ms / FCP ${Math.round(deep.cwv.fcpMs)}ms`);
          if (typeof deep.cwv.tbtMs === 'number') L.push(`- TBT ${Math.round(deep.cwv.tbtMs)}ms（Lab 近似）`);
        }
        if (deep.schemaFound !== undefined) L.push(`- Schema 检测：${deep.schemaFound ? `发现结构化数据${(deep.jsonldTypes || []).length ? `（${deep.jsonldTypes.join('、')}）` : ''}` : '未检测到'}`);
        if (deep.lighthouseIssues && deep.lighthouseIssues.length) {
          L.push(`- Lighthouse 失败项：${deep.lighthouseIssues.map((i) => (i && i.title) || String(i)).join('、')}`);
        }
        L.push('');
      }
      if (cruxOk && cruxOk.status === 'ok' && cruxOk.data && cruxOk.data.hasData) {
        L.push('## 字段数据（CrUX，真实用户 p75）');
        L.push('');
        const c = cruxOk.data.cwv || {};
        const period = cruxOk.data.collectionPeriod;
        L.push(`- 统计区间：${period && period.first ? `${period.first} ~ ${period.last}` : '过去 28 天'}　|　来源：${cruxOk.data.origin || ''}`);
        const parts = [];
        if (typeof c.lcpMs === 'number') parts.push(`LCP ${Math.round(c.lcpMs)}ms`);
        if (typeof c.cls === 'number') parts.push(`CLS ${c.cls}`);
        if (typeof c.inpMs === 'number') parts.push(`INP ${Math.round(c.inpMs)}ms`);
        if (typeof c.fcpMs === 'number') parts.push(`FCP ${Math.round(c.fcpMs)}ms`);
        if (typeof c.ttfbMs === 'number') parts.push(`TTFB ${Math.round(c.ttfbMs)}ms`);
        if (parts.length) L.push(`- ${parts.join(' / ')}`);
        L.push('');
      }
      if (searchOk && searchOk.result && searchOk.result.status === 'ok') {
        const sr = searchOk.result;
        L.push(`## 搜索数据（${sr.source === 'bing' ? '必应 Webmaster' : 'Google Search Console'}）`);
        L.push('');
        if (sr.period) L.push(`- 统计区间：${sr.period.start} ~ ${sr.period.end}`);
        if (sr.siteUrl) L.push(`- 站点：${sr.siteUrl}`);
        if (sr.totals) {
          const t = sr.totals;
          const parts = [];
          if (t.clicks != null) parts.push(`点击 ${t.clicks}`);
          if (t.impressions != null) parts.push(`展示 ${t.impressions}`);
          if (t.avgCtr != null) parts.push(`CTR ${t.avgCtr}%`);
          if (t.avgPosition != null) parts.push(`排名 ${t.avgPosition}`);
          if (parts.length) L.push(`- ${parts.join(' / ')}`);
        }
        if ((sr.queries || []).length) {
          L.push('');
          L.push('| 查询词 | 点击 | 展示 | 排名 |');
          L.push('| --- | --- | --- | --- |');
          for (const q of sr.queries.slice(0, 10)) {
            L.push(`| ${q.query || '-'} | ${q.clicks ?? '-'} | ${q.impressions ?? '-'} | ${q.position ?? q.rank ?? '-'} |`);
          }
        }
        L.push('');
      }
      if (indexOk && indexOk.data) {
        const idx = indexOk.data;
        L.push('## 索引状态（GSC Coverage）');
        L.push('');
        if (idx.siteUrl) L.push(`- 站点：${idx.siteUrl}`);
        if ((idx.sitemaps || []).length) {
          L.push('');
          L.push('| sitemap 路径 | 已提交 | 已索引 | 错误/警告 |');
          L.push('| --- | --- | --- | --- |');
          for (const m of idx.sitemaps) {
            L.push(`| ${m.path || '-'} | ${m.submitted ?? '-'} | ${m.indexed ?? '-'} | ${[m.errors, m.warnings].filter(Boolean).join(' / ') || '无'} |`);
          }
        }
        if ((idx.results || []).length) {
          L.push('');
          L.push('| URL | 判定 | 覆盖状态 | 抓取状态 |');
          L.push('| --- | --- | --- | --- |');
          for (const r of idx.results) {
            L.push(`| ${r.url || '-'} | ${r.error ? '✗' : r.verdict || '-'} | ${r.error ? '-' : r.coverageState || '-'} | ${r.error ? r.error : r.pageFetchState || '-'} |`);
          }
        }
        L.push('');
      }
      if (keywordsOk && keywordsOk.keywords && keywordsOk.keywords.length) {
        L.push('## 关键词分析（站内词频）');
        L.push('');
        L.push(`> 抓取 ${keywordsOk.stats.pages} 页 · 提取 ${keywordsOk.keywords.length} 个关键词 · 真实词频数据，非外部搜索量`);
        if (keywordsOk.multiLang && keywordsOk.langCounts) {
          L.push(
            `> 多语言站点：中文 ${keywordsOk.langCounts.zh} 个 / English ${keywordsOk.langCounts.en} 个 / 其他 ${keywordsOk.langCounts.other} 个关键词（表中语言列区分，密度按各自语言计算）`,
          );
        }
        L.push('');
        L.push('| 关键词 | 语言 | 频次 | 密度 | 覆盖页 | 标题 | H1 | 搜索点击 | 搜索展示 | 排名 |');
        L.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
        for (const k of keywordsOk.keywords.slice(0, 20)) {
          const s = k.search;
          L.push(`| ${k.keyword} | ${k.lang} | ${k.count} | ${k.density}% | ${k.pages} | ${k.titleHits} | ${k.h1Hits} | ${s ? s.clicks : '-'} | ${s ? s.impressions : '-'} | ${s ? s.position : '-'} |`);
        }
        L.push('');
      }
      if (keywordsOk && (keywordsOk.clusters || []).length) {
        L.push('## 关键词自相残杀');
        L.push('');
        for (const c of keywordsOk.clusters) {
          L.push(`- **${c.keyword}**：${c.pages.map((pg) => `${pg.url}（${pg.source}）`).join('、')}`);
        }
        L.push('');
      }
      if (keywordsOk && (keywordsOk.unmatchedQueries || []).length) {
        L.push('## 内容缺口（有展示未覆盖的查询）');
        L.push('');
        for (const q of keywordsOk.unmatchedQueries) {
          L.push(`- ${q.query}（展示 ${q.impressions}，点击 ${q.clicks}，排名 ${q.position}）`);
        }
        L.push('');
      }
      if (adviceText) {
        L.push('## AI 建议');
        L.push('');
        L.push(adviceText.trim());
        L.push('');
      }
      if (extra && extra.schema && extra.schema.data) {
        const sch = extra.schema.data;
        const blocks = sch.blocks || [];
        if (blocks.length) {
          L.push('## 结构化数据（JSON-LD）');
          L.push('');
          for (const blk of blocks) {
            L.push(`### 块（${(blk.types || []).join('、') || '未知类型'}）— ${blk.ok ? '语法正常' : '语法错误'}`);
            if (!blk.ok) {
              L.push(`- 语法错误：${blk.error || ''}`);
              continue;
            }
            for (const nd of blk.nodes || []) {
              const miss = (nd.missing || []).length ? `缺必需属性：${nd.missing.join('、')}` : '必需属性齐全';
              L.push(`- ${nd.type}：${miss}${(nd.warnings || []).length ? `；建议补充：${nd.warnings.join('、')}` : ''}`);
            }
          }
          L.push('');
        }
      }
      if (extra && extra.fix && (extra.fix.pages || []).length) {
        L.push('## AI 修复清单（建议标题 / 描述）');
        L.push('');
        L.push('| 页面 | 建议标题 | 建议描述 | 涉及问题 |');
        L.push('| --- | --- | --- | --- |');
        for (const p of extra.fix.pages) {
          L.push(`| ${p.url || ''} | ${p.title || ''} | ${p.description || ''} | ${(p.issues || []).join('；')} |`);
        }
        L.push('');
      }
      if ((report.notes || []).length) {
        L.push('## 备注');
        for (const n of report.notes) L.push(`- ${n}`);
        L.push('');
      }
      return L.join('\n');
    }

    // -------------------------------------------------------------- icon row

    function SeoWorkbenchIcon() {
      return h(
        'svg',
        { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true', style: { display: 'block' } },
        h('rect', { x: 2.5, y: 1.5, width: 9, height: 11, rx: 1.5, stroke: 'currentColor', strokeWidth: 1.4 }),
        h('path', { d: 'M5 4.5h4M5 6.5h4M5 8.5h2.5', stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round' }),
        h('circle', { cx: 11, cy: 10.8, r: 2.2, stroke: 'currentColor', strokeWidth: 1.4 }),
        h('path', { d: 'M12.6 12.4l1.6 1.6', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }),
      );
    }

    // ---------------------------------------------------------- small pieces

    function Spinner({ label }) {
      if (!label) return null;
      return h(
        'div',
        { className: 'seo-wb-spinner-row', role: 'status', 'aria-live': 'polite' },
        h('span', { className: 'seo-wb-spinner' }),
        h('span', null, label),
      );
    }

    function Progress({ progress }) {
      if (!progress) return null;
      return h(
        'div',
        { className: 'seo-wb-progress' },
        progress.stages.map((label, idx) => {
          const state = idx < progress.stage ? 'done' : idx === progress.stage ? 'active' : 'todo';
          return h(
            'span',
            { key: label, className: `seo-wb-step seo-wb-step-${state}` },
            state === 'done' ? '✓ ' : '',
            label,
          );
        }),
      );
    }

    function ScoreRing({ score, size }) {
      const r = 42;
      const c = 2 * Math.PI * r;
      const ratio = Math.max(0, Math.min(100, score || 0)) / 100;
      const cls = scoreColor(score || 0);
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 100 100', className: `seo-wb-ring seo-wb-ring-${cls}` },
        h('circle', { cx: 50, cy: 50, r, fill: 'none', stroke: 'var(--dsw-alias-border-l1)', strokeWidth: 10 }),
        h('circle', {
          cx: 50,
          cy: 50,
          r,
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 10,
          strokeLinecap: 'round',
          strokeDasharray: `${(c * ratio).toFixed(2)} ${c.toFixed(2)}`,
          transform: 'rotate(-90 50 50)',
        }),
        h('text', { x: 50, y: 55, textAnchor: 'middle', fontSize: 24, fontWeight: 700, fill: 'currentColor' }, String(Math.round(score || 0))),
      );
    }

    function GroupBars({ groups }) {
      return h(
        'div',
        { className: 'seo-wb-group-bars' },
        (groups || []).map((g) =>
          h(
            'div',
            { key: g.id, className: 'seo-wb-group-row' },
            h('span', { className: 'seo-wb-group-label' }, g.label || g.id),
            h('span', { className: 'seo-wb-group-track' },
              h('span', { className: `seo-wb-group-fill seo-wb-fill-${scoreColor(g.score)}`, style: { width: `${g.score || 0}%` } })),
            h('span', { className: 'seo-wb-group-value' }, String(Math.round(g.score || 0))),
          ),
        ),
      );
    }

    function SeverityChip({ severity }) {
      return h('span', { className: `seo-wb-sev seo-wb-sev-${severity}` }, SEVERITY_LABELS[severity] || severity);
    }

    // ------------------------------------------------------------ sections

    function IssuesSection({ issues, openIssue, setOpenIssue }) {
      const list = issues || [];
      if (!list.length) {
        return h('div', { className: 'seo-wb-empty' }, '没有发现问题 🎉');
      }
      return h(
        'div',
        { className: 'seo-wb-issues' },
        list.map((issue) => {
          const open = openIssue === issue.id;
          return h(
            'div',
            { key: issue.id, className: `seo-wb-issue${open ? ' seo-wb-open' : ''}` },
            h(
              'div',
              { ...rowKeyProps(open), onClick: () => setOpenIssue(open ? null : issue.id), onKeyDown: (e) => onRowKeyDown(e, openIssue, setOpenIssue, issue.id), className: 'seo-wb-issue-head' },
              h('span', { className: 'seo-wb-issue-title' }, `${issue.priority}. ${issue.title}`),
              h(SeverityChip, { severity: issue.severity }),
            ),
            open
              ? h(
                  'div',
                  { className: 'seo-wb-issue-body' },
                  issue.impact ? h('div', { className: 'seo-wb-kv' }, h('dt', null, '影响'), h('dd', null, issue.impact)) : null,
                  issue.evidence ? h('div', { className: 'seo-wb-kv' }, h('dt', null, '证据'), h('dd', { className: 'seo-wb-mono' }, issue.evidence)) : null,
                  issue.fix ? h('div', { className: 'seo-wb-kv' }, h('dt', null, '修复'), h('dd', null, issue.fix)) : null,
                  issue.pages && issue.pages.length
                    ? h(
                        'div',
                        { className: 'seo-wb-issue-pages' },
                        h('div', { className: 'seo-wb-issue-pages-title' }, `涉及页面（${issue.pages.length}）`),
                        issue.pages.map((p, i) =>
                          h(
                            'div',
                            { key: `${issue.id}-${i}`, className: 'seo-wb-issue-page' },
                            h('div', { className: 'seo-wb-issue-page-url', title: p.url }, p.url),
                            p.detail ? h('div', { className: 'seo-wb-issue-page-detail' }, p.detail) : null,
                          ),
                        ),
                      )
                    : null,
                )
              : null,
          );
        }),
      );
    }

    function DetailsSection({ groups, openGroup, setOpenGroup }) {
      const list = groups || [];
      if (!list.length) return h('div', { className: 'seo-wb-empty' }, '没有检查数据');
      return h(
        'div',
        { className: 'seo-wb-details' },
        list.map((g) => {
          const open = openGroup === g.id;
          const pass = (g.checks || []).filter((c) => c.status === 'pass').length;
          const warn = (g.checks || []).filter((c) => c.status === 'warn').length;
          const fail = (g.checks || []).filter((c) => c.status === 'fail').length;
          return h(
            'div',
            { key: g.id, className: `seo-wb-group${open ? ' seo-wb-open' : ''}` },
            h(
              'div',
              { ...rowKeyProps(open), onClick: () => setOpenGroup(open ? null : g.id), onKeyDown: (e) => onRowKeyDown(e, openGroup, setOpenGroup, g.id), className: 'seo-wb-group-head' },
              h('span', { className: 'seo-wb-group-title' }, `${g.label || g.id}（${g.score}/100）`),
              h(
                'span',
                { className: 'seo-wb-counts' },
                fail ? h('span', { className: 'seo-wb-count seo-wb-count-fail' }, `✗ ${fail}`) : null,
                warn ? h('span', { className: 'seo-wb-count seo-wb-count-warn' }, `⚠ ${warn}`) : null,
                pass ? h('span', { className: 'seo-wb-count seo-wb-count-pass' }, `✓ ${pass}`) : null,
              ),
            ),
            open
              ? h(
                  'div',
                  { className: 'seo-wb-check-list' },
                  (g.checks || []).map((c) =>
                    h(
                      'div',
                      { key: c.id, className: `seo-wb-check seo-wb-check-${c.status}` },
                      h('span', { className: 'seo-wb-check-mark' }, c.status === 'pass' ? '✓' : c.status === 'warn' ? '⚠' : c.status === 'fail' ? '✗' : 'ℹ'),
                      h('div', { className: 'seo-wb-check-text' },
                        h('div', { className: 'seo-wb-check-label' }, c.label),
                        c.detail ? h('div', { className: 'seo-wb-check-detail' }, c.detail) : null),
                    ),
                  ),
                )
              : null,
          );
        }),
      );
    }

    function OverviewSection({ report }) {
      const p = report.page || {};
      const rows = [
        ['HTTP 状态', String(p.httpStatus) + ((p.redirectChain || []).length ? `（${(p.redirectChain || []).length} 次跳转）` : '')],
        ['页面大小', fmtBytes(p.bytes)],
        ['内容类型', p.contentType || '-'],
        ['标题', p.title ? `“${p.title}”` : '无'],
        ['描述', p.description ? `“${p.description.slice(0, 60)}${p.description.length > 60 ? '…' : ''}”` : '无'],
        ['语言', p.lang || '-'],
        ['viewport', p.viewport || '未设置'],
        ['canonical', p.canonical || '未设置'],
        ['meta robots', p.robotsMeta || '未设置'],
        ['H1/H2/H3', `${p.h1s ? p.h1s.length : 0} / ${p.h2s} / ${p.h3s}`],
        ['图片', `${p.imageCount} 张（缺 alt ${p.imagesNoAlt}，lazy ${p.lazyCount}）`],
        ['链接', `内链 ${p.internalLinks} / 外链 ${p.externalLinks} / nofollow ${p.nofollowLinks}`],
        ['字数', p.words ? `${p.words.total}（中文 ${p.words.cjk} / 英文 ${p.words.latin}）` : '-'],
        ['hreflang', (p.hreflangs || []).join('、') || '无'],
        ['JSON-LD', (p.jsonldTypes || []).join('、') || '未发现'],
      ];
      return h(
        'dl',
        { className: 'seo-wb-overview' },
        rows.map(([k, v]) => h('div', { key: k, className: 'seo-wb-kv' }, h('dt', null, k), h('dd', { className: 'seo-wb-mono' }, v))),
      );
    }

    function SiteOverviewSection({ report }) {
      const st = report.stats || {};
      const pages = report.pages || [];
      const robots = report.robots || {};
      const sitemap = report.sitemap || {};
      const statCards = [
        ['抓取页面', `${st.pages ?? pages.length}/${st.maxPages ?? '-'}`],
        ['成功', String(st.ok ?? '-')],
        ['失败', String(st.failed ?? '-')],
        ['robots 跳过', String(st.skippedDisallowed ?? '-')],
        ['死链', String(st.deadLinksFound ?? '-')],
        ['sitemap URL', String((sitemap.urls || []).length)],
      ];
      const flagOf = (row) => {
        const out = [];
        if (row.noindex) out.push('noindex');
        if (row.thin) out.push(`薄(${row.words ?? 0}字)`);
        if (row.dupTitle) out.push('重复标题');
        if (row.dupDesc) out.push('重复描述');
        if (row.orphan) out.push('孤儿(0入链)');
        if (row.missingH1) out.push('缺H1');
        if (row.missingCanonical) out.push('缺canonical');
        if (row.missingTitle) out.push('缺标题');
        if (row.missingDesc) out.push('缺描述');
        if (row.imagesNoAlt > 0) out.push(`缺alt(${row.imagesNoAlt}/${row.imageCount ?? 0})`);
        if (row.redirectCount > 0) out.push(`重定向(${row.redirectCount})`);
        return out;
      };
      return h(
        'div',
        { className: 'seo-wb-site' },
        h(
          'div',
          { className: 'seo-wb-stats' },
          statCards.map(([k, v]) => h('div', { key: k, className: 'seo-wb-stat' }, h('div', { className: 'seo-wb-stat-label' }, k), h('div', { className: 'seo-wb-stat-value' }, v))),
        ),
        h(
          'dl',
          { className: 'seo-wb-overview' },
          h('div', { className: 'seo-wb-kv' }, h('dt', null, 'robots.txt'), h('dd', { className: 'seo-wb-mono' }, robots.status ? `HTTP ${robots.status}${robots.disallowAll ? '（整站禁止抓取）' : ''}` : '未读取')),
          h('div', { className: 'seo-wb-kv' }, h('dt', null, 'sitemap'), h('dd', { className: 'seo-wb-mono' }, sitemap.urls && sitemap.urls.length ? `${sitemap.urls.length} 个 URL（${(sitemap.fetchedFrom || []).join('、')}）` : '未发现')),
          h('div', { className: 'seo-wb-kv' }, h('dt', null, '抓取上限'), h('dd', { className: 'seo-wb-mono' }, `${st.maxPages ?? '-'} 页（⚙ 设置里可调到 200）`)),
          report.filters && (report.filters.includePattern || report.filters.excludePattern)
            ? h('div', { className: 'seo-wb-kv' }, h('dt', null, '路径过滤'), h('dd', { className: 'seo-wb-mono' }, [report.filters.includePattern ? `只抓 ${report.filters.includePattern}` : null, report.filters.excludePattern ? `排除 ${report.filters.excludePattern}` : null].filter(Boolean).join('；')))
            : null,
          report.filters && report.filters.pathQuotas
            ? h('div', { className: 'seo-wb-kv' }, h('dt', null, '路径配额'), h('dd', { className: 'seo-wb-mono' }, String(report.filters.pathQuotas).split(/\n+/).map((l) => l.trim()).filter(Boolean).join('；')))
            : null,
          Array.isArray(report.languages) && report.languages.length > 1
            ? h('div', { className: 'seo-wb-kv' }, h('dt', null, '语言分布'), h('dd', { className: 'seo-wb-mono' }, report.languages.map((l) => `${l.lang === 'unknown' ? '未标注' : l.lang} ×${l.pages}`).join(' · ')))
            : null,
          h('div', { className: 'seo-wb-kv' }, h('dt', null, '抓取深度'), h('dd', { className: 'seo-wb-mono' }, `上限 ${st.maxDepth ?? '-'} 层`)),
          h('div', { className: 'seo-wb-kv' }, h('dt', null, '耗时'), h('dd', { className: 'seo-wb-mono' }, `${Math.round(report.durationMs || 0)}ms`)),
        ),
        pages.length
          ? h(
              'div',
              { className: 'seo-wb-pages' },
              h('div', { className: 'seo-wb-pages-head' }, '抓取到的页面'),
              h(
                'div',
                { className: 'seo-wb-pages-rows' },
                pages.map((row) =>
                  h(
                    'div',
                    { key: row.url + row.depth, className: `seo-wb-page-row${row.failed ? ' seo-wb-page-failed' : ''}` },
                    h('div', { className: 'seo-wb-page-main' },
                      h('div', { className: 'seo-wb-page-url', title: row.url }, row.url),
                      h('div', { className: 'seo-wb-page-meta' },
                        h('span', { className: row.failed ? 'seo-wb-page-status seo-wb-page-bad' : 'seo-wb-page-status' }, row.failed ? (row.error || `HTTP ${row.httpStatus}`) : `HTTP ${row.httpStatus}`),
                        h('span', null, `深度 ${row.depth}`),
                        h('span', null, `${row.words} 字`),
                        h('span', null, `${row.inlinks} 入链`),
                      ),
                      flagOf(row).length
                        ? h('div', { className: 'seo-wb-page-flags' }, flagOf(row).map((f) => h('span', { key: f, className: 'seo-wb-chip' }, f)))
                        : null,
                    ),
                  ),
                ),
              ),
            )
          : null,
      );
    }

    function CompareSection({ report, deep, history }) {
      const [baseId, setBaseId] = useState(null);
      if (!report) return null;
      const mode = report.mode || 'page';
      const currentId = `${report.fetchedAt}-${report.url}`;
      const domain = domainOf(report.url);
      const currentTarget = String(report.finalUrl || report.url || '').replace(/\/$/, '');
      const candidates = (history || [])
        .filter((e) => e.report && (e.mode || 'page') === mode && domainOf(e.url) === domain && e.id !== currentId)
        .filter((e) => mode !== 'page' || String(e.report.finalUrl || e.report.url || '').replace(/\/$/, '') === currentTarget)
        .sort((a, b) => String(b.fetchedAt || '').localeCompare(String(a.fetchedAt || '')));
      const base = candidates.find((e) => e.id === baseId) || (candidates.length ? candidates[0] : null);
      if (!base || !base.report) {
        return h('div', { className: 'seo-wb-empty' }, mode === 'page' ? '还没有这个页面的历史记录。再分析一次同一页面后，这里会显示两次结果的变化。' : '还没有这个站点的历史记录。再体检一次同一站点后，这里会显示两次结果的变化。');
      }
      const curScore = (report.score && typeof report.score.total === 'number' ? report.score : { total: null, groups: {} });
      const oldScore = base.report.score && typeof base.report.score.total === 'number' ? base.report.score : { total: null, groups: {} };
      const curGroups = curScore.groups || {};
      const oldGroups = oldScore.groups || {};
      const groupIds = [...new Set([...Object.keys(oldGroups), ...Object.keys(curGroups)])];
      const labelOf = {};
      for (const g of report.groups || []) labelOf[g.id] = g.label;
      for (const g of base.report.groups || []) if (!labelOf[g.id]) labelOf[g.id] = g.label;
      const scoreText = (v) => (typeof v === 'number' ? `${v}` : '—');
      const deltaChip = (before, after) => {
        if (typeof before !== 'number' || typeof after !== 'number') return null;
        const d = after - before;
        return h('span', { className: d > 0 ? 'seo-wb-delta seo-wb-delta-good' : d < 0 ? 'seo-wb-delta seo-wb-delta-bad' : 'seo-wb-delta seo-wb-delta-flat' }, d > 0 ? `+${d} ↑` : d < 0 ? `${d} ↓` : '持平');
      };
      const issueKey = (i) => String((i && i.id) || (i && i.title) || '');
      const oldList = base.report.issues || [];
      const curList = report.issues || [];
      const oldKeys = new Set(oldList.map(issueKey));
      const curKeys = new Set(curList.map(issueKey));
      const newIssues = curList.filter((i) => !oldKeys.has(issueKey(i)));
      const fixedIssues = oldList.filter((i) => !curKeys.has(issueKey(i)));
      const CWVM = [
        ['LCP', 'lcpMs', 'ms', (v) => v <= 2500],
        ['FCP', 'fcpMs', 'ms', (v) => v <= 1800],
        ['TTFB', 'ttfbMs', 'ms', (v) => v <= 800],
        ['CLS', 'cls', '', (v) => v <= 0.1],
        ['TBT', 'tbtMs', 'ms', (v) => v <= 200],
        ['INP', 'inpMs', 'ms', (v) => v <= 200],
      ];
      const curM = (deep && deep.metrics) || {};
      const oldM = (base.deep && base.deep.metrics) || {};
      const cwvRows = CWVM.filter(([, k]) => typeof curM[k] === 'number' && typeof oldM[k] === 'number');
      const fmtV = (v, unit) => (unit === 'ms' ? `${Math.round(v)}ms` : String(v));
      const fmtDelta = (d, unit) => (unit === 'ms' ? `${d > 0 ? '+' : ''}${Math.round(d)}ms` : `${d > 0 ? '+' : ''}${d}`);
      const stOld = base.report.stats || {};
      const stCur = report.stats || {};
      const siteRows = mode === 'site' && (stOld.pages != null || stCur.pages != null)
        ? [
            ['页面数', stOld.pages, stCur.pages],
            ['成功', stOld.ok, stCur.ok],
            ['失败', stOld.failed, stCur.failed],
            ['死链', stOld.deadLinksFound, stCur.deadLinksFound],
            ['被 robots 跳过', stOld.skippedDisallowed, stCur.skippedDisallowed],
          ].filter(([, b, a]) => b != null || a != null)
        : [];
      return h(
        'div',
        { className: 'seo-wb-diff' },
        h(
          'div',
          { className: 'seo-wb-diff-head' },
          h('span', { className: 'seo-wb-diff-title' }, '与历史记录对比'),
          candidates.length
            ? h(
                'label',
                { className: 'seo-wb-diff-pick' },
                '基准：',
                h(
                  'select',
                  { value: base.id, onChange: (e) => setBaseId(e.target.value) },
                  candidates.map((e) => h('option', { key: e.id, value: e.id }, `${fmtTime(e.fetchedAt)}（${(e.report.score && e.report.score.total) || '—'} 分）`)),
                ),
              )
            : null,
        ),
        h(
          'div',
          { className: 'seo-wb-diff-score' },
          h(
            'div',
            { className: 'seo-wb-diff-score-row seo-wb-diff-score-total' },
            h('span', { className: 'seo-wb-diff-label' }, '总分'),
            h('span', { className: 'seo-wb-diff-before' }, scoreText(oldScore.total)),
            h('span', { className: 'seo-wb-diff-arrow' }, '→'),
            h('span', { className: 'seo-wb-diff-after' }, scoreText(curScore.total)),
            deltaChip(oldScore.total, curScore.total),
          ),
          groupIds.map((gid) =>
            h(
              'div',
              { key: gid, className: 'seo-wb-diff-score-row' },
              h('span', { className: 'seo-wb-diff-label' }, labelOf[gid] || gid),
              h('span', { className: 'seo-wb-diff-before' }, scoreText(oldGroups[gid])),
              h('span', { className: 'seo-wb-diff-arrow' }, '→'),
              h('span', { className: 'seo-wb-diff-after' }, scoreText(curGroups[gid])),
              deltaChip(oldGroups[gid], curGroups[gid]),
            ),
          ),
        ),
        h(
          'div',
          { className: 'seo-wb-diff-issues' },
          h(
            'div',
            { className: 'seo-wb-diff-col' },
            h('h4', null, `新增问题（${newIssues.length}）`),
            newIssues.length
              ? h('ul', { className: 'seo-wb-diff-list' }, newIssues.map((i) => h('li', { key: issueKey(i) }, h(SeverityChip, { severity: i.severity }), h('span', { className: 'seo-wb-diff-issue-title' }, i.title))))
              : h('div', { className: 'seo-wb-diff-empty' }, '没有新增问题'),
          ),
          h(
            'div',
            { className: 'seo-wb-diff-col' },
            h('h4', null, `已修复（${fixedIssues.length}）`),
            fixedIssues.length
              ? h('ul', { className: 'seo-wb-diff-list' }, fixedIssues.map((i) => h('li', { key: issueKey(i) }, h(SeverityChip, { severity: i.severity }), h('span', { className: 'seo-wb-diff-issue-title' }, i.title))))
              : h('div', { className: 'seo-wb-diff-empty' }, '没有已修复的问题'),
          ),
        ),
        cwvRows.length
          ? h(
              'div',
              { className: 'seo-wb-diff-cwv' },
              h('h4', null, `核心网页指标变化（${fmtTime(base.fetchedAt)} → ${fmtTime(report.fetchedAt)}）`),
              h(
                'table',
                { className: 'seo-wb-table' },
                h('thead', null, h('tr', null, h('th', null, '指标'), h('th', null, '之前'), h('th', null, '现在'), h('th', null, '变化'))),
                h(
                  'tbody',
                  null,
                  cwvRows.map(([label, k, unit, ok]) => {
                    const before = oldM[k];
                    const after = curM[k];
                    const d = after - before;
                    return h(
                      'tr',
                      { key: k },
                      h('td', null, label, h('span', { className: ok(after) ? 'seo-wb-badge seo-wb-badge-ok' : 'seo-wb-badge seo-wb-badge-warn' }, ok(after) ? '达标' : '未达标')),
                      h('td', null, fmtV(before, unit)),
                      h('td', null, fmtV(after, unit)),
                      h('td', { className: d > 0 ? 'seo-wb-delta-bad' : d < 0 ? 'seo-wb-delta-good' : 'seo-wb-delta-flat' }, fmtDelta(d, unit)),
                    );
                  }),
                ),
              ),
            )
          : null,
        siteRows.length
          ? h(
              'div',
              { className: 'seo-wb-diff-site' },
              h('h4', null, '站点规模变化'),
              h(
                'table',
                { className: 'seo-wb-table' },
                h('thead', null, h('tr', null, h('th', null, '指标'), h('th', null, '之前'), h('th', null, '现在'))),
                h(
                  'tbody',
                  null,
                  siteRows.map(([label, b, a]) =>
                    h('tr', { key: label }, h('td', null, label), h('td', null, b == null ? '—' : b), h('td', null, a == null ? '—' : a)),
                  ),
                ),
              ),
            )
          : null,
      );
    }

    /** Path + query for display; keeps long URLs readable inside rows. */
    function schemaPathOf(u) {
      try {
        const x = new URL(u);
        return x.pathname + (x.search || '');
      } catch {
        return String(u || '');
      }
    }

    // Site mode: the crawl already validated JSON-LD on every crawled page, so
    // this renders the whole-site picture instead of one URL's detail.
    function SiteSchemaView({ summary, pages }) {
      const [openUrl, setOpenUrl] = useState(null);
      if (!summary) {
        return h('div', { className: 'seo-wb-schema' }, h('div', { className: 'seo-wb-empty' }, '本次体检没有采集到结构化数据信息。点「重新体检」重跑一次，就能看到全站汇总。'));
      }
      const pagesTotal = summary.pages || 0;
      const pct = pagesTotal ? Math.round((summary.coverage || 0) * 100) + '%' : '—';
      const richMissing = (summary.rich && summary.rich.missing) || [];
      const richOk = summary.rich && summary.rich.total > 0 && richMissing.length === 0;
      const problemPages = summary.problemPages || [];
      const missingPages = summary.missingPages || [];
      const rows = (pages || []).filter((p) => p && p.schema);
      return h(
        'div',
        { className: 'seo-wb-schema' },
        h(
          'div',
          { className: 'seo-wb-schema-head' },
          h(
            'div',
            { className: 'seo-wb-schema-summary' },
            h('strong', null, `JSON-LD 覆盖：${summary.withJsonLd}/${pagesTotal} 页（${pct}）`),
            h('span', { className: 'seo-wb-schema-note' }, summary.withoutJsonLd ? `另有 ${summary.withoutJsonLd} 页没有 JSON-LD` : '所有已抓取页面都带 JSON-LD'),
          ),
          h('span', { className: 'seo-wb-chip seo-wb-chip-schema' }, '随站点体检采集'),
        ),
        summary.types && summary.types.length
          ? h('div', { className: 'seo-wb-schema-types' }, summary.types.map((t) => h('span', { key: t.type, className: 'seo-wb-chip seo-wb-chip-schema' }, `${t.type} ×${t.count}`)))
          : null,
        summary.rich && summary.rich.total
          ? h(
              'div',
              { className: 'seo-wb-schema-rich' + (richOk ? '' : ' is-bad') },
              h('strong', null, `富结果条件：${summary.rich.satisfied}/${summary.rich.total} 个 block 满足`),
              richOk ? null : h('span', null, ' · 仍缺：' + richMissing.slice(0, 6).join('、') + (richMissing.length > 6 ? ' 等' : '')),
            )
          : null,
        problemPages.length
          ? h(
              'div',
              { className: 'seo-wb-schema-block' },
              h('div', { className: 'seo-wb-schema-block-head' }, h('span', { className: 'seo-wb-schema-block-title' }, `需要修正的页面（${problemPages.length}）`)),
              problemPages.slice(0, 30).map((page) => {
                const open = openUrl === page.url;
                return h(
                  'div',
                  { key: page.url, className: 'seo-wb-schema-pagerow' },
                  h(
                    'button',
                    { type: 'button', className: 'seo-wb-schema-pagetoggle', 'aria-expanded': open, onClick: () => setOpenUrl(open ? null : page.url) },
                    h('span', { className: 'seo-wb-schema-pagepath' }, schemaPathOf(page.url)),
                    page.syntaxErrors ? h('span', { className: 'seo-wb-badge seo-wb-badge-bad' }, `语法错误 ${page.syntaxErrors}`) : null,
                    h('span', { className: 'seo-wb-badge seo-wb-badge-warn' }, `问题 ${page.problemCount || (page.problems || []).length}`),
                    h('span', { className: 'seo-wb-schema-pagetoggle-mark' }, open ? '收起' : '展开'),
                  ),
                  open
                    ? h(
                        'div',
                        { className: 'seo-wb-schema-pagedetail' },
                        (page.problems || []).map((prob, j) =>
                          h(
                            'div',
                            { key: j, className: 'seo-wb-schema-prob' },
                            h('strong', null, prob.type || '未识别类型'),
                            (prob.missing || []).length ? h('span', { className: 'seo-wb-badge seo-wb-badge-bad' }, '缺必填 ' + prob.missing.join('、')) : null,
                            (prob.recommended || []).length ? h('span', { className: 'seo-wb-badge seo-wb-badge-warn' }, '建议 ' + prob.recommended.join('、')) : null,
                            (prob.badValues || []).length
                              ? h('div', { className: 'seo-wb-schema-miss' }, prob.badValues.map((w) => h('span', { key: w, className: 'seo-wb-badge seo-wb-badge-warn' }, w)))
                              : null,
                          ),
                        ),
                        h('a', { className: 'seo-wb-schema-pagelink', href: page.url, target: '_blank', rel: 'noreferrer' }, '打开页面'),
                      )
                    : null,
                );
              }),
              problemPages.length > 30 ? h('div', { className: 'seo-wb-empty' }, `还有 ${problemPages.length - 30} 个页面未列出`) : null,
            )
          : null,
        missingPages.length
          ? h(
              'details',
              { className: 'seo-wb-schema-details' },
              h('summary', null, `未检测到 JSON-LD 的页面（${summary.withoutJsonLd}）`),
              h('div', { className: 'seo-wb-schema-pagelist' }, missingPages.slice(0, 60).map((u) => h('div', { key: u, className: 'seo-wb-schema-pagelist-item' }, schemaPathOf(u)))),
              summary.withoutJsonLd > 60 ? h('div', { className: 'seo-wb-empty' }, `还有 ${summary.withoutJsonLd - 60} 页`) : null,
            )
          : null,
        rows.length
          ? h(
              'details',
              { className: 'seo-wb-schema-details' },
              h('summary', null, `全部已抓取页面（${rows.length}）`),
              h(
                'div',
                { className: 'seo-wb-schema-pagelist' },
                rows.slice(0, 100).map((p) =>
                  h(
                    'div',
                    { key: p.url, className: 'seo-wb-schema-pagelist-item' },
                    h('span', { className: 'seo-wb-schema-pagepath' }, schemaPathOf(p.url)),
                    p.schema.hasJsonLd
                      ? h('span', { className: 'seo-wb-badge seo-wb-badge-ok' }, (p.schema.types || []).join(' / ') || '有 JSON-LD')
                      : h('span', { className: 'seo-wb-badge seo-wb-badge-warn' }, '无 JSON-LD'),
                  ),
                ),
              ),
              rows.length > 100 ? h('div', { className: 'seo-wb-empty' }, `只列出前 100 个页面，共 ${rows.length} 页`) : null,
            )
          : null,
        h('div', { className: 'seo-wb-schema-note-last' }, '数据来自本次站点体检的抓取结果，重新体检后更新。'),
      );
    }

    function SchemaPanel({ schema, onRun, modelReady, modelSel, report }) {
      const data = schema && schema.data;
      const loading = schema && schema.loading;
      const error = schema && schema.error;
      const [fixState, setFixState] = useState({});
      const [copiedKey, setCopiedKey] = useState(null);
      function flashFix(key) {
        setCopiedKey(key);
        window.setTimeout(() => setCopiedKey(null), 1500);
      }
      function runBlockFix(i, blk) {
        const [provider, model] = String(modelSel || '').split('|');
        if (!provider || !model) {
          setFixState((s2) => ({ ...s2, [i]: { loading: false, code: '', error: '请先在顶部选择模型' } }));
          return;
        }
        const missing = (blk.nodes || []).reduce((acc, n) => acc.concat((n.missing || []).map((m) => `${n.type}.${m}`)), []);
        setFixState((s2) => ({ ...s2, [i]: { loading: true, code: '', error: null } }));
        postJson('/seo-workbench/api/schema-fix', {
          url: (data && (data.finalUrl || data.url)) || '',
          raw: blk.raw || '',
          types: blk.types || [],
          missing,
          model: { provider, model },
        })
          .then((res) => {
            if (res.status !== 'ok') throw new Error((res.error && res.error.message) || 'AI 补全失败');
            setFixState((s2) => ({ ...s2, [i]: { loading: false, code: res.code || '', error: res.parseFailed ? '模型输出无法解析成 JSON，已保留原文' : null } }));
          })
          .catch((err) => {
            setFixState((s2) => ({ ...s2, [i]: { loading: false, code: '', error: err.message || String(err) } }));
          });
      }
      useEffect(() => {
        if (report && report.mode === 'site') return;
        if (!loading && !error && !data && typeof onRun === 'function') onRun();
      }, [loading, error, data]);

      // Site mode never fetches a single URL: the crawl already validated every
      // page, so the panel aggregates instead of re-checking the start page.
      if (report && report.mode === 'site') {
        return h(SiteSchemaView, { summary: report.schemaSummary || null, pages: report.pages || [] });
      }
      if (loading) {
        return h('div', { className: 'seo-wb-schema' }, h(Spinner, { label: '检测结构化数据…' }));
      }
      if (error) {
        return h('div', { className: 'seo-wb-schema' }, h('div', { className: 'seo-wb-error', role: 'alert' }, h('span', { className: 'seo-wb-error-mark' }, '!'), h('span', null, error)));
      }
      if (!data) {
        return h('div', { className: 'seo-wb-schema' }, h('div', { className: 'seo-wb-empty' }, '未检测。'));
      }
      const blocks = data.blocks || [];
      const types = data.types || [];
      return h(
        'div',
        { className: 'seo-wb-schema' },
        h(
          'div',
          { className: 'seo-wb-schema-head' },
          h(
            'div',
            { className: 'seo-wb-schema-summary' },
            h('strong', null, `JSON-LD 块：${blocks.length}`),
            types.length ? h('span', { className: 'seo-wb-schema-types' }, types.map((t) => h('span', { key: t, className: 'seo-wb-chip seo-wb-chip-schema' }, t))) : null,
          ),
          h('button', { type: 'button', className: 'seo-wb-btn seo-wb-btn-ghost', onClick: onRun, disabled: loading }, '重新检测'),
        ),
        !data.hasJsonLd
          ? h('div', { className: 'seo-wb-empty' }, '页面没有 JSON-LD 结构化数据。如果是前端 JS 注入的，用「深度检测」查看渲染后的 DOM 再判断。')
          : blocks.map((blk, i) =>
              h(
                'div',
                { key: i, className: 'seo-wb-schema-block' },
                h(
                  'div',
                  { className: 'seo-wb-schema-block-head' },
                  h('span', { className: 'seo-wb-schema-block-title' }, `块 #${i + 1}`),
                  blk.ok ? h('span', { className: 'seo-wb-badge seo-wb-badge-ok' }, '语法正常') : h('span', { className: 'seo-wb-badge seo-wb-badge-bad' }, '语法错误'),
                  (blk.types || []).map((t) => h('span', { key: t, className: 'seo-wb-chip seo-wb-chip-schema' }, t)),
                ),
                !blk.ok
                  ? h('div', { className: 'seo-wb-schema-syntax' }, blk.error || 'JSON 解析失败')
                  : (blk.nodes || []).map((nd, j) =>
                      h(
                        'div',
                        { key: j, className: 'seo-wb-schema-node' },
                        h(
                          'div',
                          { className: 'seo-wb-schema-node-head' },
                          h('strong', null, nd.type),
                          nd.missing && nd.missing.length
                            ? h('span', { className: 'seo-wb-badge seo-wb-badge-bad' }, `缺必需属性 ${nd.missing.length}`)
                            : h('span', { className: 'seo-wb-badge seo-wb-badge-ok' }, '必需属性齐全'),
                          nd.warnings && nd.warnings.length ? h('span', { className: 'seo-wb-badge seo-wb-badge-warn' }, `建议 ${nd.warnings.length}`) : null,
                          nd.valueWarnings && nd.valueWarnings.length ? h('span', { className: 'seo-wb-badge seo-wb-badge-bad' }, `值格式 ${nd.valueWarnings.length}`) : null,
                        ),
                        nd.present && nd.present.length ? h('div', { className: 'seo-wb-schema-props' }, nd.present.join('、')) : null,
                        nd.missing && nd.missing.length ? h('div', { className: 'seo-wb-schema-miss' }, nd.missing.map((m) => h('span', { key: m, className: 'seo-wb-badge seo-wb-badge-bad' }, m))) : null,
                        nd.valueWarnings && nd.valueWarnings.length
                          ? h('div', { className: 'seo-wb-schema-miss' }, nd.valueWarnings.map((w) => h('span', { key: w, className: 'seo-wb-badge seo-wb-badge-warn' }, w)))
                          : null,
                      ),
                    ),
                blk.rich && blk.rich.applicable
                  ? h(
                      'div',
                      { className: 'seo-wb-schema-rich' + (blk.rich.satisfied ? '' : ' is-bad') },
                      h('strong', null, blk.rich.satisfied ? '富结果条件：已满足' : '富结果条件：不满足'),
                      blk.rich.satisfied ? null : h('span', null, ' 缺 ' + blk.rich.missing.join('、')),
                      blk.rich.hints && blk.rich.hints.length ? h('div', { className: 'seo-wb-schema-rich-hint' }, blk.rich.hints.join('；')) : null,
                    )
                  : null,
                blk.warnings && blk.warnings.length ? h('div', { className: 'seo-wb-schema-warn' }, blk.warnings.join('；')) : null,
                h(
                  'div',
                  { className: 'seo-wb-schema-fix' },
                  h(
                    'div',
                    { className: 'seo-wb-schema-fix-head' },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'seo-wb-btn seo-wb-btn-mini',
                        onClick: () => runBlockFix(i, blk),
                        disabled: !modelReady || !!(fixState[i] && fixState[i].loading),
                      },
                      fixState[i] && fixState[i].loading ? 'AI 补全中…' : 'AI 补全结构化数据',
                    ),
                    !modelReady ? h('span', { className: 'seo-wb-schema-fix-hint' }, '先在顶部选择模型') : null,
                  ),
                  fixState[i] && fixState[i].loading ? h(Spinner, { label: '模型补全 JSON-LD 中…' }) : null,
                  fixState[i] && fixState[i].error ? h('div', { className: 'seo-wb-error', role: 'alert' }, fixState[i].error) : null,
                  fixState[i] && fixState[i].code
                    ? h(
                        'div',
                        { className: 'seo-wb-schema-fix-out' },
                        h(
                          'div',
                          { className: 'seo-wb-schema-fix-out-head' },
                          h('span', null, '补全后的 JSON-LD'),
                          h(
                            'button',
                            {
                              type: 'button',
                              className: 'seo-wb-btn seo-wb-btn-ghost seo-wb-fix-copy',
                              onClick: () => {
                                copyText(fixState[i].code);
                                flashFix('c' + i);
                              },
                            },
                            copiedKey === 'c' + i ? '已复制 ✓' : '复制',
                          ),
                        ),
                        h('pre', { className: 'seo-wb-md-pre' }, fixState[i].code),
                      )
                    : null,
                ),
              ),
            ),
        (data.notes || []).length ? h('div', { className: 'seo-wb-notes' }, data.notes.map((n, k) => h('div', { key: k }, '· ' + n))) : null,
      );
    }

    function FixPlanPanel({ fix, onRun, modelReady, report }) {
      const [copiedKey, setCopiedKey] = useState(null);
      const pages = (fix && fix.pages) || [];
      const text = (fix && fix.text) || '';
      const loading = fix && fix.loading;
      const error = fix && fix.error;
      function flash(key) {
        setCopiedKey(key);
        window.setTimeout(() => setCopiedKey(null), 1500);
      }
      function copyValue(key, value) {
        copyText(value);
        flash(key);
      }
      function exportCsv() {
        const esc = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
        const head = ['页面', '建议标题', '建议描述', '涉及问题', '备注'];
        const rows = pages.map((p) => [p.url || '', p.title || '', p.description || '', (p.issues || []).join('；'), p.note || '']);
        const csv = '\ufeff' + [head, ...rows].map((r) => r.map(esc).join(',')).join('\r\n');
        const date = String((report && report.fetchedAt) || '').slice(0, 10) || 'today';
        downloadText(`seo-fixplan-${domainOf((report && report.url) || '') || 'site'}-${date}.csv`, csv);
      }
      function copyTable() {
        const head = ['页面', '建议标题', '建议描述', '涉及问题'];
        const rows = pages.map((p) => [p.url || '', p.title || '', p.description || '', (p.issues || []).join('；')]);
        const body = rows.map((r) => '| ' + r.map((c) => String(c).replace(/\|/g, '\\|')).join(' | ') + ' |').join('\n');
        const md = '| ' + head.map((c) => String(c)).join(' | ') + ' |\n| ' + head.map(() => '---').join(' | ') + ' |\n' + body;
        copyText(md).then(() => flash('md'));
      }
      if (loading) {
        return h('div', { className: 'seo-wb-fix' }, h(Spinner, { label: '模型生成修复清单中…' }));
      }
      if (error) {
        return h('div', { className: 'seo-wb-fix' }, h('div', { className: 'seo-wb-error', role: 'alert' }, h('span', { className: 'seo-wb-error-mark' }, '!'), h('span', null, error)));
      }
      if (!pages.length && !text) {
        return h(
          'div',
          { className: 'seo-wb-fix' },
          h(
            'div',
            { className: 'seo-wb-fix-actions' },
            h('button', { type: 'button', className: 'seo-wb-btn seo-wb-btn-primary', onClick: onRun, disabled: !modelReady }, '生成修复清单'),
            h('span', { className: 'seo-wb-fix-hint' }, modelReady ? '为存在标题/描述问题的页面批量生成新 title 与 meta description，可导出 CSV 或复制 Markdown 表格。' : '先在顶部选择模型。'),
          ),
        );
      }
      const lenBadge = (v, max) => {
        const n = String(v || '').length;
        return h('span', { className: `seo-wb-len${n > max ? ' seo-wb-len-over' : n ? ' seo-wb-len-ok' : ''}`, title: `${n} 字符，上限 ${max}` }, `${n}/${max}`);
      };
      return h(
        'div',
        { className: 'seo-wb-fix' },
        h(
          'div',
          { className: 'seo-wb-fix-actions' },
          h('button', { type: 'button', className: 'seo-wb-btn', onClick: onRun, disabled: !modelReady }, '重新生成'),
          h('button', { type: 'button', className: 'seo-wb-btn seo-wb-btn-ghost', onClick: exportCsv }, '导出 CSV'),
          h('button', { type: 'button', className: 'seo-wb-btn seo-wb-btn-ghost', onClick: copyTable }, copiedKey === 'md' ? '已复制 ✓' : '复制 Markdown'),
        ),
        text && !pages.length
          ? h(
              'div',
              { className: 'seo-wb-fix-raw' },
              h('div', { className: 'seo-wb-fix-raw-note' }, '模型输出无法解析成表格，以下是原始文本：'),
              h('pre', { className: 'seo-wb-advice-pre' }, text),
            )
          : null,
        pages.length
          ? h(
              'table',
              { className: 'seo-wb-table seo-wb-fix-table' },
              h(
                'thead',
                null,
                h(
                  'tr',
                  null,
                  h('th', null, '页面'),
                  h('th', null, '建议标题'),
                  h('th', null, '建议描述'),
                  h('th', null, '涉及问题'),
                  h('th', null, '备注'),
                ),
              ),
              h(
                'tbody',
                null,
                pages.map((p, i) =>
                  h(
                    'tr',
                    { key: (p.url || '') + i },
                    h('td', { className: 'seo-wb-fix-url', title: p.url }, p.url || '—'),
                    h(
                      'td',
                      { className: 'seo-wb-fix-cell' },
                      h('div', { className: 'seo-wb-fix-val' }, p.title || '—'),
                      h('div', { className: 'seo-wb-fix-meta' }, lenBadge(p.title, 60), h('button', { type: 'button', className: 'seo-wb-btn seo-wb-btn-ghost seo-wb-fix-copy', onClick: () => copyValue('t' + i, p.title || '') }, copiedKey === 't' + i ? '已复制 ✓' : '复制')),
                    ),
                    h(
                      'td',
                      { className: 'seo-wb-fix-cell' },
                      h('div', { className: 'seo-wb-fix-val' }, p.description || '—'),
                      h('div', { className: 'seo-wb-fix-meta' }, lenBadge(p.description, 150), h('button', { type: 'button', className: 'seo-wb-btn seo-wb-btn-ghost seo-wb-fix-copy', onClick: () => copyValue('d' + i, p.description || '') }, copiedKey === 'd' + i ? '已复制 ✓' : '复制')),
                    ),
                    h('td', { className: 'seo-wb-fix-issues' }, (p.issues || []).map((x) => h('span', { key: x, className: 'seo-wb-chip' }, x))),
                    h('td', { className: 'seo-wb-fix-note' }, p.note || ''),
                  ),
                ),
              ),
            )
          : null,
      );
    }

    function LinkFixPanel({ report }) {
      const [copiedKey, setCopiedKey] = useState(null);
      const isSite = report && report.mode === 'site';
      const issues = (report && report.issues) || [];
      const pages = (report && report.pages) || [];
      const findIssue = (id) => issues.find((it) => it.id === id);
      const deadRows = ((findIssue('dead-links') || {}).pages || []);
      const redirectRows = ((findIssue('redirect-chains') || {}).pages || []);
      const orphanRows = ((findIssue('orphan-pages') || {}).pages || []);
      const liveUrls = pages.filter((p) => p.httpStatus === 200 && !p.failed).map((p) => p.url);
      function flash(key) {
        setCopiedKey(key);
        window.setTimeout(() => setCopiedKey(null), 1500);
      }
      function copyValue(key, value) {
        copyText(value);
        flash(key);
      }
      /** Heuristic 301 target: closest live page by longest shared path prefix, fallback origin. */
      function suggestTarget(url) {
        try {
          const origin = new URL(url).origin;
          const segs = new URL(url).pathname.split('/').filter(Boolean);
          let best = null;
          let bestScore = -1;
          for (const live of liveUrls) {
            try {
              const lsegs = new URL(live).pathname.split('/').filter(Boolean);
              let score = 0;
              const max = Math.min(segs.length, lsegs.length);
              for (let k = 0; k < max; k += 1) {
                if (segs[k] === lsegs[k]) score += 1;
                else break;
              }
              // Prefix match bonus: /pricing is a fine target for /pricing-v1.
              if (lsegs.length > 0 && segs.slice(0, lsegs.length).join('/') === lsegs.join('/')) score += 1;
              else if (segs.length > 0 && lsegs.slice(0, segs.length).join('/') === segs.join('/')) score += 1;
              // String-prefix bonus: /pricing is a sensible target for /pricing-v1.
              try {
                const dp = new URL(url).pathname.replace(/\/$/, '');
                const lp = new URL(live).pathname.replace(/\/$/, '');
                if (lp && dp !== lp && (dp.startsWith(lp) || lp.startsWith(dp))) score += 1;
              } catch {
                // ignore malformed live url
              }
              if (score > bestScore) {
                bestScore = score;
                best = live;
              }
            } catch {
              // ignore malformed live url
            }
          }
          if (best && bestScore > 0) return best;
          return `${origin}/`;
        } catch {
          return '/';
        }
      }
      function splitDeadDetail(detail) {
        const m = /^(.*?)\s*←\s*(.*)$/.exec(detail || '');
        return m ? { status: m[1].trim(), foundOn: m[2].trim() } : { status: '', foundOn: detail || '' };
      }
      const rows = [
        ...deadRows.map((r) => ({ kind: '死链', url: r.url, detail: r.detail || '', target: suggestTarget(r.url) })),
        ...redirectRows.map((r) => ({ kind: '重定向', url: r.url, detail: r.detail || '', target: '' })),
        ...orphanRows.map((r) => ({ kind: '孤儿页', url: r.url, detail: r.detail || '', target: '' })),
      ];
      function exportCsv() {
        const esc = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
        const head = ['类型', 'URL', '详情', '建议处理'];
        const data = {
          死链: '301 重定向到建议目标',
          重定向: '更新站内链接指向最终地址',
          孤儿页: '补充至少 1 条来自已收录页面的站内入链',
        };
        const body = rows.map((r) => [r.kind, r.url, r.detail, r.target ? `301 → ${r.target}` : data[r.kind] || '']);
        const csv = '\ufeff' + [head, ...body].map((r) => r.map(esc).join(',')).join('\r\n');
        const date = String((report && report.fetchedAt) || '').slice(0, 10) || 'today';
        downloadText(`seo-links-${domainOf((report && report.url) || '') || 'site'}-${date}.csv`, csv);
      }
      function copyTable() {
        const head = ['类型', 'URL', '详情', '建议处理'];
        const body = rows.map((r) => [r.kind, r.url, r.detail, r.target ? `301 → ${r.target}` : '']);
        const md =
          '| ' + head.join(' | ') + ' |\n| ' + head.map(() => '---').join(' | ') + ' |\n' +
          body.map((r) => '| ' + r.map((c) => String(c).replace(/\|/g, '\\|')).join(' | ') + ' |').join('\n');
        copyText(md);
        flash('md');
      }
      const pageChain = !isSite && report && report.page && Array.isArray(report.page.redirectChain) ? report.page.redirectChain : [];
      const table = (kind, list, opts) =>
        h(
          'div',
          { className: 'seo-wb-links-block' },
          h('div', { className: 'seo-wb-links-block-title' }, `${kind}（${list.length}）`),
          h(
            'div',
            { className: 'seo-wb-se-table seo-wb-links-table' },
            h('div', { className: 'seo-wb-se-row seo-wb-se-head' }, h('span', null, 'URL'), h('span', null, '详情'), h('span', null, '建议')),
            list.map((r, i) =>
              h(
                'div',
                { key: i, className: 'seo-wb-se-row' },
                h('span', { className: 'seo-wb-se-page', title: r.url }, r.url || '—'),
                h('span', { className: 'seo-wb-links-detail' }, r.detail || '—'),
                h(
                  'span',
                  { className: 'seo-wb-links-suggest' },
                  opts && opts.suggest ? opts.suggest(r) : (r.target ? h('span', { className: 'seo-wb-links-target' }, `301 → ${r.target}`) : '—'),
                ),
              ),
            ),
          ),
        );
      const hint = isSite
        ? '死链给 301 目标建议、重定向链与孤儿页清单，可直接导出 CSV 交给开发批量处理。'
        : '单页分析只包含当前页的重定向链；全站死链 / 孤儿页清单请先做「站点体检」。';
      if (!rows.length && !pageChain.length) {
        return h('div', { className: 'seo-wb-links' }, h('div', { className: 'seo-wb-empty' }, `没有发现死链、重定向或孤儿页。${hint}`));
      }
      return h(
        'div',
        { className: 'seo-wb-links' },
        h(
          'div',
          { className: 'seo-wb-links-head' },
          h('div', { className: 'seo-wb-links-summary' }, `${rows.length ? `共 ${rows.length} 条链接问题 · ` : ''}死链 ${deadRows.length} · 重定向 ${redirectRows.length} · 孤儿页 ${orphanRows.length}`),
          h(
            'div',
            { className: 'seo-wb-links-actions' },
            h('button', { type: 'button', className: 'seo-wb-btn seo-wb-btn-ghost', onClick: exportCsv }, '导出 CSV'),
            h('button', { type: 'button', className: 'seo-wb-btn seo-wb-btn-ghost', onClick: copyTable }, copiedKey === 'md' ? '已复制 ✓' : '复制 Markdown'),
          ),
        ),
        pageChain.length
          ? h(
              'div',
              { className: 'seo-wb-links-block' },
              h('div', { className: 'seo-wb-links-block-title' }, `页面重定向链（${pageChain.length} 跳）`),
              h(
                'div',
                { className: 'seo-wb-se-table seo-wb-links-table' },
                h('div', { className: 'seo-wb-se-row seo-wb-se-head' }, h('span', null, '从'), h('span', null, '到'), h('span', null, '状态码')),
                pageChain.map((hop, i) =>
                  h(
                    'div',
                    { key: i, className: 'seo-wb-se-row' },
                    h('span', { className: 'seo-wb-se-page', title: hop.from }, hop.from || '—'),
                    h('span', { className: 'seo-wb-se-page', title: hop.to }, hop.to || '—'),
                    h('span', null, hop.status != null ? String(hop.status) : '—'),
                  ),
                ),
              ),
              h('div', { className: 'seo-wb-links-note' }, '每多一跳都会损失抓取预算与权重，建议把站内链接直接指向最终地址。'),
            )
          : null,
        deadRows.length
          ? h(
              'div',
              { className: 'seo-wb-links-block' },
              h('div', { className: 'seo-wb-links-block-title' }, `死链（${deadRows.length}）`),
              h(
                'div',
                { className: 'seo-wb-se-table seo-wb-links-table' },
                h('div', { className: 'seo-wb-se-row seo-wb-se-head' }, h('span', null, '死链 URL'), h('span', null, '状态 / 来源页'), h('span', null, '301 建议')),
                deadRows.map((r, i) => {
                  const d = splitDeadDetail(r.detail);
                  return h(
                    'div',
                    { key: i, className: 'seo-wb-se-row' },
                    h('span', { className: 'seo-wb-se-page', title: r.url }, r.url || '—'),
                    h('span', { className: 'seo-wb-links-detail' }, d.status ? `${d.status} ← ${d.foundOn}` : d.foundOn || '—'),
                    h('span', { className: 'seo-wb-links-suggest' }, h('span', { className: 'seo-wb-links-target', title: suggestTarget(r.url) }, `301 → ${suggestTarget(r.url)}`), h('button', { type: 'button', className: 'seo-wb-btn seo-wb-btn-ghost seo-wb-links-copy', onClick: () => copyValue('t' + i, `301 到 ${suggestTarget(r.url)}`) }, copiedKey === 't' + i ? '已复制 ✓' : '复制')),
                  );
                }),
              ),
            )
          : null,
        redirectRows.length ? table('重定向到最终地址', redirectRows, { suggest: (r) => h('span', { className: 'seo-wb-links-note-inline' }, r.detail || '更新站内链接') }) : null,
        orphanRows.length ? table('孤儿页（无站内入链）', orphanRows, { suggest: () => h('span', { className: 'seo-wb-links-note-inline' }, '补充至少 1 条站内入链') }) : null,
        h('div', { className: 'seo-wb-links-note-full' }, hint),
      );
    }

    // Semrush: read a Semrush page through the host's local debug Chrome and
    // (optionally) let the model turn the page text into structured tables.
    // Everything shown here comes from the page itself or from that model
    // pass; nothing is invented by the plugin.
    function SemrushPanel({ report, modelReady, modelSel }) {
      const svBox = (() => {
        const box = readView().semrush;
        return box && typeof box === 'object' ? box : {};
      })();
      const [kind, setKind] = useState(svBox.kind || 'overview');
      const [pull, setPull] = useState({ loading: false, error: svBox.pullError || null, data: svBox.pull || null });
      const [parse, setParse] = useState({ loading: false, error: svBox.parseError || null, data: svBox.parse || null, text: svBox.parseText || '', parseFailed: !!svBox.parseFailed });
      const [copied, setCopied] = useState(null);
      const [link, setLink] = useState(() => String(svBox.link || (lsGet(LS_SETTINGS, {}) || {}).semrushUrl || ''));
      const [keyword, setKeyword] = useState(() => String(svBox.keyword || (lsGet(LS_SETTINGS, {}) || {}).semrushKeyword || ''));
      const [competitor, setCompetitor] = useState(() => String(svBox.competitor || (lsGet(LS_SETTINGS, {}) || {}).semrushCompetitor || ''));
      // 拉取结果与面板一起镜像：换页签 / 换对话 / 重新挂载都能接着看。
      useEffect(() => {
        writeView({ semrush: { kind, link, keyword, competitor, pull: pull.data, pullError: pull.error, parse: parse.data, parseError: parse.error, parseText: parse.text, parseFailed: parse.parseFailed } });
      }, [kind, link, keyword, competitor, pull, parse]);
      useEffect(() => {
        if (!pull.data && !parse.data) return;
        const id = currentEntryId();
        if (!id) return;
        histPatch(id, { semrush: { kind, pull: pull.data, parse: parse.data, parseText: parse.text, parseFailed: parse.parseFailed, link, keyword, competitor } });
      }, [pull.data, parse.data]);
      const target = (report && (report.finalUrl || report.url)) || '';
      const saveLink = (value) => {
        const saved = lsGet(LS_SETTINGS, {}) || {};
        lsSet(LS_SETTINGS, { ...saved, semrushUrl: value });
      };
      const saveField = (field, value) => {
        const saved = lsGet(LS_SETTINGS, {}) || {};
        lsSet(LS_SETTINGS, { ...saved, [field]: value });
      };
      const useActiveTab = () => {
        postJson('/seo-workbench/api/semrush-active-tab', {})
          .then((res) => {
            if (res.status !== 'ok' || !res.url) throw new Error((res.error && res.error.message) || '读取当前标签失败');
            setLink(res.url);
            saveLink(res.url);
          })
          .catch((err) => setPull({ loading: false, error: (err && err.message) || '读取当前标签失败', data: null }));
      };

      const flash = (key) => {
        setCopied(key);
        setTimeout(() => setCopied(null), 1500);
      };
      const fmtVal = (value) => (value === null || value === undefined ? '—' : String(value));

      const MIRROR_KINDS = { keyword: '关键词', compare: '竞品', gap: '竞品' };
      const runPull = (nextKind, channel, mode) => {
        const k = nextKind || kind;
        const pullMode = mode === 'auto' ? 'auto' : 'active';
        const useOwn = channel !== 'user-chrome';
        const mirrorKind = !useOwn && MIRROR_KINDS[k] ? k : '';
        const targetURL = useOwn ? target : String(link || '').trim();
        if (!useOwn && !mirrorKind && !targetURL) {
          setPull({ loading: false, error: '先粘贴当前打开的 Semrush / 镜像工具链接（或点「用当前标签」）。', data: null });
          return;
        }
        if (mirrorKind === 'keyword' && !String(keyword || '').trim()) {
          setPull({ loading: false, error: '先在「关键词」里填一个词（如 llm api）。', data: null });
          return;
        }
        if (mirrorKind && mirrorKind !== 'keyword' && !String(competitor || '').trim()) {
          setPull({ loading: false, error: '先在「竞品域名」里填一个域名（如 openrouter.ai）。', data: null });
          return;
        }
        if (mirrorKind && mirrorKind !== 'keyword' && !target) {
          setPull({ loading: false, error: '还没有分析目标，先做一次页面分析或站点体检。', data: null });
          return;
        }
        if (!useOwn && !mirrorKind) saveLink(targetURL || target);
        setPull({ loading: true, error: null, data: null });
        setParse({ loading: false, error: null, data: null, text: '', parseFailed: false });
        const payload = { url: targetURL || target, kind: k };
        if (!useOwn) { payload.channel = 'user-chrome'; payload.mode = pullMode; }
        if (mirrorKind) {
          payload.own = target;
          payload.competitor = String(competitor || '').trim();
          payload.keyword = String(keyword || '').trim();
          payload.base = targetURL;
        }
        postJson('/seo-workbench/api/semrush-pull', payload)
          .then((data) => {
            if (data.status === 'error') throw new Error((data.error && data.error.message) || '拉取 Semrush 页面失败');
            setPull({ loading: false, error: null, data });
          })
          .catch((err) => setPull({ loading: false, error: (err && err.message) || '拉取 Semrush 页面失败', data: null }));
      };

      const runParse = () => {
        const data = pull.data;
        if (!data) return;
        const parts = typeof modelSel === 'string' ? modelSel.split('|') : [];
        const provider = parts[0];
        const model = parts[1];
        if (!provider || !model) {
          setParse({ loading: false, error: '请先在顶部选择模型', data: null, text: '', parseFailed: false });
          return;
        }
        setParse({ loading: true, error: null, data: null, text: '', parseFailed: false });
        postJson('/seo-workbench/api/semrush-parse', {
          url: data.href || data.url || target,
          text: data.text || '',
          tables: data.tables || [],
          kind: data.kind || kind,
          own: target,
          competitor: String(competitor || '').trim(),
          keyword: String(keyword || '').trim(),
          model: { provider, model },
        })
          .then((res) => {
            if (res.status !== 'ok') throw new Error((res.error && res.error.message) || '模型整理失败');
            setParse({
              loading: false,
              error: null,
              data: res.data || null,
              text: res.text || '',
              parseFailed: Boolean(res.parseFailed),
            });
          })
          .catch((err) => setParse({ loading: false, error: (err && err.message) || '模型整理失败', data: null, text: '', parseFailed: false }));
      };

      const parseMarkdown = () => {
        const data = parse.data;
        if (!data) return '';
        const lines = [];
        lines.push('## Semrush 数据（' + target + '）');
        if (data.overview) {
          lines.push('', '| 指标 | 数值 |', '| --- | --- |');
          for (const [key, label] of [
            ['authorityScore', 'Authority Score'],
            ['organicKeywords', '自然关键词数'],
            ['organicTraffic', '自然流量'],
            ['organicTrafficCost', '流量价值'],
            ['backlinks', '外链数'],
            ['referringDomains', '引用域名'],
          ]) lines.push('| ' + label + ' | ' + fmtVal(data.overview[key]) + ' |');
        }
        if (data.competitor && data.competitor.domain) {
          lines.push('', '| 竞品 ' + data.competitor.domain + ' | 数值 |', '| --- | --- |');
          for (const [key, label] of [
            ['authorityScore', 'Authority Score'],
            ['organicKeywords', '自然关键词数'],
            ['organicTraffic', '自然流量'],
            ['backlinks', '外链数'],
            ['referringDomains', '引用域名'],
          ]) lines.push('| ' + label + ' | ' + fmtVal(data.competitor[key]) + ' |');
        }
        if (data.keywords && data.keywords.length) {
          lines.push('', '| 关键词 | 排名 | 月搜索量 | 流量 | KD | 落地页 |', '| --- | --- | --- | --- | --- | --- |');
          for (const kw of data.keywords) {
            lines.push('| ' + kw.keyword + ' | ' + fmtVal(kw.position) + ' | ' + fmtVal(kw.volume) + ' | ' + fmtVal(kw.traffic) + ' | ' + fmtVal(kw.kd) + ' | ' + (kw.url || '') + ' |');
          }
        }
        if (data.competitors && data.competitors.length) {
          lines.push('', '| 竞品域名 | 共同关键词 | 竞争度 | 自然关键词 | 自然流量 |', '| --- | --- | --- | --- | --- |');
          for (const c of data.competitors) {
            lines.push('| ' + c.domain + ' | ' + fmtVal(c.commonKeywords) + ' | ' + (c.competition || '') + ' | ' + fmtVal(c.organicKeywords) + ' | ' + fmtVal(c.organicTraffic) + ' |');
          }
        }
        if (data.notes && data.notes.length) {
          lines.push('', '备注：');
          for (const note of data.notes) lines.push('- ' + note);
        }
        return lines.join('\n');
      };

      const exportCsv = () => {
        const data = parse.data;
        if (!data || !data.keywords || !data.keywords.length) return;
        const esc = (value) => {
          const text = value === null || value === undefined ? '' : String(value);
          return /[",\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
        };
        const rows = [['关键词', '排名', '月搜索量', '流量', 'KD', '落地页']];
        for (const kw of data.keywords) rows.push([kw.keyword, kw.position, kw.volume, kw.traffic, kw.kd, kw.url || '']);
        const date = new Date().toISOString().slice(0, 10);
        downloadText('seo-semrush-' + domainOf(target) + '-' + date + '.csv', '\ufeff' + rows.map((row) => row.map(esc).join(',')).join('\n'));
      };

      const p = pull.data;
      const d = parse.data;
      const tables = p && Array.isArray(p.tables) ? p.tables.slice(0, 2) : [];

      return h('div', { className: 'seo-wb-semrush' },
        h('div', { className: 'seo-wb-semrush-head' },
          h('span', { className: 'seo-wb-semrush-title' }, 'Semrush 数据'),
          h('span', { className: 'seo-wb-semrush-note' }, '从你已登录的浏览器读取数据：默认只读前台标签页（不动你的浏览器）；工具链接会变，可从地址栏复制或点「用当前标签」'),
        ),
        h('div', { className: 'seo-wb-semrush-kinds' },
          h('button', { type: 'button', className: 'seo-wb-btn seo-wb-btn-ghost' + (kind === 'overview' ? ' seo-wb-semrush-kind-active' : ''), onClick: () => setKind('overview'), disabled: pull.loading }, '域名概览'),
          h('button', { type: 'button', className: 'seo-wb-btn seo-wb-btn-ghost' + (kind === 'keywords' ? ' seo-wb-semrush-kind-active' : ''), onClick: () => setKind('keywords'), disabled: pull.loading }, '自然搜索词'),
          h('button', { type: 'button', className: 'seo-wb-btn seo-wb-btn-ghost' + (kind === 'keyword' ? ' seo-wb-semrush-kind-active' : ''), onClick: () => setKind('keyword'), disabled: pull.loading }, '关键词概览'),
          h('button', { type: 'button', className: 'seo-wb-btn seo-wb-btn-ghost' + (kind === 'compare' ? ' seo-wb-semrush-kind-active' : ''), onClick: () => setKind('compare'), disabled: pull.loading }, '竞品对比'),
          h('button', { type: 'button', className: 'seo-wb-btn seo-wb-btn-ghost' + (kind === 'gap' ? ' seo-wb-semrush-kind-active' : ''), onClick: () => setKind('gap'), disabled: pull.loading }, '关键词差异'),
          h('span', { className: 'seo-wb-semrush-target' }, target ? '分析目标：' + target : '先完成一次分析'),
        ),
        h('div', { className: 'seo-wb-semrush-linkrow' },
          h('input', {
            className: 'seo-wb-input seo-wb-semrush-link',
            type: 'text',
            placeholder: '粘贴浏览器里打开的工具链接（链接会变，随时更新；留空则用最近一次）',
            value: link,
            spellCheck: false,
            onChange: (e) => setLink(e.target.value),
          }),
          h('input', {
            className: 'seo-wb-input seo-wb-semrush-keyword',
            type: 'text',
            placeholder: '关键词（用于「关键词概览」，如 llm api）',
            value: keyword,
            spellCheck: false,
            onChange: (e) => setKeyword(e.target.value),
            onBlur: () => saveField('semrushKeyword', String(keyword || '').trim()),
          }),
          h('input', {
            className: 'seo-wb-input seo-wb-semrush-competitor',
            type: 'text',
            placeholder: '竞品域名（用于「竞品对比 / 关键词差异」，如 openrouter.ai）',
            value: competitor,
            spellCheck: false,
            onChange: (e) => setCompetitor(e.target.value),
            onBlur: () => saveField('semrushCompetitor', String(competitor || '').trim()),
          }),
          h('button', { type: 'button', className: 'seo-wb-btn seo-wb-btn-ghost', onClick: useActiveTab, disabled: pull.loading, title: '只读取前台标签页的地址，不切换、不导航' }, '用当前标签'),
          h('button', { type: 'button', className: 'seo-wb-btn seo-wb-btn-ghost', onClick: () => runPull(kind, 'user-chrome', 'auto'), disabled: pull.loading, title: '临时开一个后台标签页读取目标页，读完自动关闭' }, '自动打开'),
          h('button', { type: 'button', className: 'seo-wb-btn seo-wb-btn-primary', onClick: () => runPull(kind, 'user-chrome', 'active'), disabled: pull.loading }, pull.loading ? '读取中…' : (p ? '重新读取' : '读取当前页面')),
        ),
        h('div', { className: 'seo-wb-semrush-note' }, '默认只读你当前前台标签页，不切换、不打开页面；目标页没在前台时用「自动打开」'),
        pull.loading ? h(Spinner, { label: '读取浏览器当前页面…' }) : null,
        pull.error ? h('div', { className: 'seo-wb-error', role: 'alert' }, pull.error) : null,
        p && p.status === 'not-active'
          ? h('div', { className: 'seo-wb-semrush-hint' },
              (p.hint || '当前前台标签页不是这一页。') + ' 期望页面：' + String(p.expectedUrl || '') + '；当前：' + String(p.activeUrl || p.url || ''),
            )
          : null,
        p && p.status === 'login-required'
          ? h('div', { className: 'seo-wb-semrush-hint' },
              '需要登录 / 登录已过期：在浏览器里从【个人中心】重新打开工具，把新链接粘到上面（或点「用当前标签」），再点「读取当前页面 / 自动打开」。',
            )
          : null,
        p && p.status === 'ok'
          ? h('div', { className: 'seo-wb-semrush-body' },
              h('div', { className: 'seo-wb-semrush-page' },
                h('a', { className: 'seo-wb-link', href: p.href, target: '_blank', rel: 'noreferrer' }, p.title || p.href || '（页面）'),
                h('button', { className: 'seo-wb-btn seo-wb-btn-ghost seo-wb-semrush-copy', type: 'button', onClick: () => { copyText(p.text || ''); flash('text'); } }, copied === 'text' ? '已复制 ✓' : '复制页面文本'),
              ),
              p.browserStarted ? h('div', { className: 'seo-wb-semrush-note' }, '已打开 Semrush 窗口（调试用，用完可关闭）。') : null,
              p.shot ? h('img', { className: 'seo-wb-semrush-shot', alt: 'Semrush 页面截图', src: 'data:image/png;base64,' + p.shot }) : null,
              tables.length
                ? h('div', { className: 'seo-wb-semrush-tables' },
                    tables.map((rows, index) =>
                      h('div', { className: 'seo-wb-semrush-table-block', key: 'table-' + index },
                        h('div', { className: 'seo-wb-semrush-block-title' }, '页面表格 ' + (index + 1)),
                        h('div', { className: 'seo-wb-se-table' },
                          rows.slice(0, 12).map((row, rowIndex) =>
                            h('div', { className: 'seo-wb-se-row', key: 'r' + rowIndex },
                              (Array.isArray(row) ? row : String(row).split(' | ')).map((cell, cellIndex) => h('span', { key: 'c' + cellIndex }, String(cell))),
                            ),
                          ),
                        ),
                      ),
                    ),
                  )
                : null,
              h('details', { className: 'seo-wb-semrush-textbox' },
                h('summary', null, '页面文本（' + String((p.text || '').length) + ' 字）'),
                h('pre', { className: 'seo-wb-md-pre' }, (p.text || '').slice(0, 4000)),
              ),
              h('div', { className: 'seo-wb-semrush-ai' },
                h('div', { className: 'seo-wb-semrush-ai-head' },
                  h('span', { className: 'seo-wb-semrush-block-title' }, 'AI 整理成表格'),
                  !modelReady ? h('span', { className: 'seo-wb-semrush-hint-inline' }, '先在顶部选择模型') : null,
                ),
                h('div', { className: 'seo-wb-semrush-ai-actions' },
                  h('button', { type: 'button', className: 'seo-wb-btn seo-wb-btn-ghost', onClick: runParse, disabled: parse.loading || !modelReady }, parse.loading ? '整理中…' : (d ? '重新整理' : '整理成表格')),
                  d ? h('button', { type: 'button', className: 'seo-wb-btn seo-wb-btn-ghost', onClick: () => { copyText(parseMarkdown()); flash('md'); } }, copied === 'md' ? '已复制 ✓' : '复制 Markdown') : null,
                  d && d.keywords && d.keywords.length ? h('button', { type: 'button', className: 'seo-wb-btn seo-wb-btn-ghost', onClick: exportCsv }, '导出 CSV') : null,
                ),
                parse.loading ? h(Spinner, { label: '模型整理页面数据中…' }) : null,
                parse.error ? h('div', { className: 'seo-wb-error', role: 'alert' }, parse.error) : null,
                parse.parseFailed ? h('div', { className: 'seo-wb-semrush-note' }, '模型输出没有解析成功，下面是原始返回，可换个模型再试。') : null,
                d && d.competitor && d.competitor.domain
                  ? h('div', { className: 'seo-wb-semrush-cmpgrid' },
                      h('div', { className: 'seo-wb-semrush-block-title' }, '竞品 ' + d.competitor.domain),
                      h('div', { className: 'seo-wb-semrush-ovgrid' },
                        [['自然关键词数', 'organicKeywords'], ['自然流量', 'organicTraffic'], ['Authority Score', 'authorityScore'], ['外链数', 'backlinks'], ['引用域名', 'referringDomains']].map(([label, key]) =>
                          h('div', { className: 'seo-wb-semrush-card', key: 'c-' + key },
                            h('div', { className: 'seo-wb-semrush-card-label' }, label),
                            h('div', { className: 'seo-wb-semrush-card-value' }, fmtVal(d.competitor[key])),
                          ),
                        ),
                      ),
                    )
                  : null,
                d && d.overview
                  ? h('div', { className: 'seo-wb-semrush-ovgrid' },
                      [['自然关键词数', 'organicKeywords'], ['自然流量', 'organicTraffic'], ['流量价值', 'organicTrafficCost'], ['Authority Score', 'authorityScore'], ['外链数', 'backlinks'], ['引用域名', 'referringDomains']].map(([label, key]) =>
                        h('div', { className: 'seo-wb-semrush-card', key: key },
                          h('div', { className: 'seo-wb-semrush-card-label' }, label),
                          h('div', { className: 'seo-wb-semrush-card-value' }, fmtVal(d.overview[key])),
                        ),
                      ),
                    )
                  : null,
                d && d.keywords && d.keywords.length
                  ? h('div', { className: 'seo-wb-semrush-table-block' },
                      h('div', { className: 'seo-wb-semrush-block-title' }, '自然搜索关键词（' + d.keywords.length + '）'),
                      h('div', { className: 'seo-wb-se-table seo-wb-semrush-kw-table' },
                        h('div', { className: 'seo-wb-se-row seo-wb-se-head' }, ['关键词', '排名', '月搜索量', '流量', 'KD'].map((label, i) => h('span', { key: 'h' + i }, label))),
                        d.keywords.map((kw, index) =>
                          h('div', { className: 'seo-wb-se-row', key: 'kw' + index },
                            h('span', { className: 'seo-wb-semrush-kw' }, kw.keyword),
                            h('span', null, fmtVal(kw.position)),
                            h('span', null, fmtVal(kw.volume)),
                            h('span', null, fmtVal(kw.traffic)),
                            h('span', null, fmtVal(kw.kd)),
                          ),
                        ),
                      ),
                    )
                  : null,
                d && d.competitors && d.competitors.length
                  ? h('div', { className: 'seo-wb-semrush-table-block' },
                      h('div', { className: 'seo-wb-semrush-block-title' }, '竞品（' + d.competitors.length + '）'),
                      h('div', { className: 'seo-wb-se-table seo-wb-semrush-comp-table' },
                        h('div', { className: 'seo-wb-se-row seo-wb-se-head' }, ['域名', '共同关键词', '竞争度', '自然关键词', '自然流量'].map((label, i) => h('span', { key: 'h' + i }, label))),
                        d.competitors.map((c, index) =>
                          h('div', { className: 'seo-wb-se-row', key: 'c' + index },
                            h('span', { className: 'mono' }, c.domain),
                            h('span', null, fmtVal(c.commonKeywords)),
                            h('span', null, c.competition || '—'),
                            h('span', null, fmtVal(c.organicKeywords)),
                            h('span', null, fmtVal(c.organicTraffic)),
                          ),
                        ),
                      ),
                    )
                  : null,
                d && d.notes && d.notes.length
                  ? h('ul', { className: 'seo-wb-semrush-notes' }, d.notes.map((note, index) => h('li', { key: 'n' + index }, note)))
                  : null,
                parse.text && !d
                  ? h('pre', { className: 'seo-wb-md-pre' }, parse.text.slice(0, 4000))
                  : null,
              ),
            )
          : null,
        !target
          ? h('div', { className: 'seo-wb-semrush-note' }, '还没有分析目标：先在上面输入网址做一次页面分析或站点体检，再回来拉 Semrush 数据。')
          : null,
      );
    }

    function KeywordsSection({ keywords, onRun, report, modelReady, modelSel }) {
      const data = keywords && keywords.data;
      const loading = keywords && keywords.loading;
      const err = keywords && keywords.error;
      const rows = (data && data.keywords) || [];
      const clusters = (data && data.clusters) || [];
      const unmatched = (data && data.unmatchedQueries) || [];
      const langCounts = (data && data.langCounts) || null;
      const langGroups = (data && data.langGroups) || null;
      const multiLang = !!(data && data.multiLang);
      const [langFilter, setLangFilter] = useState(null);
      useEffect(() => {
        setLangFilter(null);
      }, [data]);
      const effectiveLang = langFilter || (data && data.dominantLang) || 'all';
      const kwRows = !langGroups || effectiveLang === 'all' ? rows : langGroups[effectiveLang] || [];
      const kwSet = new Set(kwRows.map((k) => k.keyword));
      const shownClusters = effectiveLang === 'all' ? clusters : clusters.filter((c) => kwSet.has(c.keyword));
      const se = (k) => {
        const s = k.search;
        return s ? `${s.clicks} 点 / ${s.impressions} 展 / 排名 ${s.position}` : null;
      };
      const INTENT_LABELS = { informational: '信息型', commercial: '商业调研', transactional: '交易型', navigational: '导航型' };
      const svKw = (() => {
        const box = readView().kwExpand;
        return box && typeof box === 'object' ? box : {};
      })();
      const [seedText, setSeedText] = useState(svKw.seeds || '');
      const [expand, setExpand] = useState({ loading: false, error: svKw.error || null, data: svKw.data || null, done: !!svKw.done });
      useEffect(() => {
        writeView({ kwExpand: { seeds: seedText, data: expand.data, done: expand.done, error: expand.error } });
        if (expand.done) {
          const id = currentEntryId();
          if (id) histPatch(id, { kwExpand: { seeds: seedText, data: expand.data, done: true } });
        }
      }, [seedText, expand]);
      const [copiedKey, setCopiedKey] = useState(null);
      const flash = (key) => {
        setCopiedKey(key);
        setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1500);
      };
      const expandRows = (expand.data && expand.data.keywords) || [];
      const runExpand = () => {
        if (!report) return;
        const model = (modelSel || '').split('|');
        if (!model[0] || !model[1]) {
          setExpand({ loading: false, error: '请先在顶部选择模型', data: null, done: false });
          return;
        }
        const seeds = seedText
          .split(/[,，、\s]+/)
          .map((x) => x.trim())
          .filter(Boolean);
        const kw = (keywords && keywords.data) || null;
        setExpand({ loading: true, error: null, data: null, done: false });
        postJson('/seo-workbench/api/keywords-expand', {
          url: report.finalUrl || report.url || '',
          seeds,
          topKeywords: kw ? (kw.keywords || []).slice(0, 20) : [],
          clusters: kw ? (kw.clusters || []).slice(0, 8) : [],
          gaps: kw ? (kw.unmatchedQueries || []).slice(0, 12) : [],
          model: { provider: model[0], model: model[1] },
        })
          .then((res) => {
            if (res.status !== 'ok') throw new Error((res.error && res.error.message) || '生成失败');
            const list = res.keywords || [];
            setExpand({ loading: false, error: res.parseFailed ? '模型输出无法解析成 JSON，换一个模型再试' : null, data: list.length ? { keywords: list } : null, done: true });
          })
          .catch((e) => setExpand({ loading: false, error: (e && e.message) || '生成失败', data: null, done: true }));
      };
      const copyExpand = () => {
        copyText(expandRows.map((k) => `${k.keyword}\t${INTENT_LABELS[k.intent] || k.intent}\t${k.target || ''}\t${k.note || ''}`).join('\n'));
        flash('copy');
      };
      const exportKwCsv = () => {
        const esc = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
        const head = ['关键词', '意图', '建议落点', '说明'].map(esc).join(',');
        const body = expandRows.map((k) => [k.keyword, INTENT_LABELS[k.intent] || k.intent, k.target || '', k.note || ''].map(esc).join(','));
        const csv = '\ufeff' + [head].concat(body).join('\r\n');
        downloadText(`seo-keywords-${domainOf(report && (report.finalUrl || report.url)) || 'site'}-${new Date().toISOString().slice(0, 10)}.csv`, csv);
      };
      return h(
        'div',
        { className: 'seo-wb-panel seo-wb-kw-panel' },
        h(
          'div',
          { className: 'seo-wb-panel-head' },
          h('div', { className: 'seo-wb-section-title' }, '关键词分析'),
          h('span', { className: 'seo-wb-chip' }, '站内真实词频 · 非外部搜索量'),
          h('button', { type: 'button', className: 'seo-wb-btn seo-wb-btn-mini', onClick: onRun, disabled: !!loading || !report }, loading ? '分析中…' : '分析关键词'),
        ),
        h(
          'div',
          { className: 'seo-wb-kw-expand' },
          h(
            'div',
            { className: 'seo-wb-kw-expand-head' },
            h('div', { className: 'seo-wb-pages-head' }, 'AI 关键词扩展（模型生成候选词 · 不含搜索量）'),
            modelReady ? null : h('span', { className: 'seo-wb-kw-expand-hint' }, '先在顶部选择模型'),
          ),
          h(
            'div',
            { className: 'seo-wb-kw-expand-row' },
            h('input', {
              className: 'seo-wb-input',
              placeholder: '种子词（可选，逗号分隔，如：SEO 工具, 页面速度）',
              value: seedText,
              onChange: (e) => setSeedText(e.target.value),
              onKeyDown: (e) => {
                if (e.key === 'Enter' && !e.isComposing) runExpand();
              },
            }),
            h('button', { type: 'button', className: 'seo-wb-btn seo-wb-btn-mini', onClick: runExpand, disabled: !modelReady || !report || expand.loading }, expand.loading ? '生成中…' : '生成候选词'),
          ),
          expand.loading ? h(Spinner, { label: '模型生成关键词候选…' }) : null,
          expand.error ? h('div', { className: 'seo-wb-error', role: 'alert' }, expand.error) : null,
          expandRows.length
            ? h(
                'div',
                { className: 'seo-wb-kw-expand-body' },
                h(
                  'div',
                  { className: 'seo-wb-kw-expand-actions' },
                  h('button', { type: 'button', className: 'seo-wb-btn seo-wb-btn-ghost seo-wb-btn-mini', onClick: copyExpand }, copiedKey === 'copy' ? '已复制 ✓' : '复制列表'),
                  h('button', { type: 'button', className: 'seo-wb-btn seo-wb-btn-ghost seo-wb-btn-mini', onClick: exportKwCsv }, '导出 CSV'),
                ),
                h(
                  'div',
                  { className: 'seo-wb-kw-expand-table' },
                  h(
                    'div',
                    { className: 'seo-wb-kw-expand-item seo-wb-kw-expand-itemhead' },
                    h('span', null, '关键词'),
                    h('span', null, '意图'),
                    h('span', null, '建议落点'),
                    h('span', null, '说明'),
                  ),
                  expandRows.map((k, i) =>
                    h(
                      'div',
                      { key: `${k.keyword}-${i}`, className: 'seo-wb-kw-expand-item' },
                      h('span', { className: 'seo-wb-kw-word' }, k.keyword),
                      h('span', { className: `seo-wb-kw-intent seo-wb-kw-intent-${k.intent}` }, INTENT_LABELS[k.intent] || k.intent),
                      h('span', { className: k.target === '新页面' ? 'seo-wb-kw-expand-new' : 'seo-wb-kw-expand-target' }, k.target || '—'),
                      h('span', { className: 'seo-wb-kw-expand-note' }, k.note || '—'),
                    ),
                  ),
                ),
              )
            : expand.done && !expand.loading && !expand.error
              ? h('div', { className: 'seo-wb-empty' }, '模型没有给出可解析的候选词，换一个模型或补种子词再试。')
              : null,
        ),
        loading ? h(Spinner, { label: '抓取页面并提取关键词…' }) : null,
        err ? h('div', { className: 'seo-wb-error', role: 'alert' }, err) : null,
        data
          ? h(
              'div',
              { className: 'seo-wb-kw-body' },
              h(
                'div',
                { className: 'seo-wb-kw-stats' },
                h('div', { className: 'seo-wb-kw-stat' }, `${(data.stats && data.stats.pages) || 0} 页`),
                h('div', { className: 'seo-wb-kw-stat' }, `${rows.length} 个关键词`),
                h('div', { className: 'seo-wb-kw-stat' }, `${clusters.length} 组自相残杀`),
                h('div', { className: 'seo-wb-kw-stat' }, `${unmatched.length} 条内容缺口`),
              ),
              (data.notes || []).length
                ? h(
                    'div',
                    { className: 'seo-wb-notes' },
                    (data.notes || []).map((n, idx) => h('div', { key: idx, className: 'seo-wb-note' }, `· ${n}`)),
                  )
                : null,
              multiLang && langCounts
                ? h(
                    'div',
                    { className: 'seo-wb-kw-lang' },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: `seo-wb-kw-lang-btn${effectiveLang === 'all' ? ' seo-wb-kw-lang-active' : ''}`,
                        onClick: () => setLangFilter('all'),
                      },
                      `全部 ${langCounts.zh + langCounts.en + langCounts.other}`,
                    ),
                    langCounts.zh
                      ? h(
                          'button',
                          {
                            type: 'button',
                            className: `seo-wb-kw-lang-btn${effectiveLang === 'zh' ? ' seo-wb-kw-lang-active' : ''}`,
                            onClick: () => setLangFilter('zh'),
                          },
                          `中文 ${langCounts.zh}`,
                        )
                      : null,
                    langCounts.en
                      ? h(
                          'button',
                          {
                            type: 'button',
                            className: `seo-wb-kw-lang-btn${effectiveLang === 'en' ? ' seo-wb-kw-lang-active' : ''}`,
                            onClick: () => setLangFilter('en'),
                          },
                          `English ${langCounts.en}`,
                        )
                      : null,
                    langCounts.other
                      ? h(
                          'button',
                          {
                            type: 'button',
                            className: `seo-wb-kw-lang-btn${effectiveLang === 'other' ? ' seo-wb-kw-lang-active' : ''}`,
                            onClick: () => setLangFilter('other'),
                          },
                          `其他 ${langCounts.other}`,
                        )
                      : null,
                  )
                : null,
              kwRows.length
                ? h(
                    'div',
                    { className: 'seo-wb-kw-block' },
                    h(
                      'div',
                      { className: 'seo-wb-pages-head' },
                      multiLang
                        ? `Top 关键词${effectiveLang === 'zh' ? '（中文）' : effectiveLang === 'en' ? '（English）' : effectiveLang === 'other' ? '（其他语言）' : '（全部语言）'}`
                        : 'Top 关键词',
                    ),
                    h(
                      'div',
                      { className: 'seo-wb-kw-table' },
                      h(
                        'div',
                        { className: 'seo-wb-kw-row seo-wb-kw-head' },
                        h('span', null, '关键词'),
                        h('span', null, '频次'),
                        h('span', null, '密度'),
                        h('span', null, '覆盖页'),
                        h('span', null, '标题'),
                        h('span', null, 'H1'),
                        h('span', null, '搜索数据'),
                      ),
                      kwRows.slice(0, 30).map((k) =>
                        h(
                          'div',
                          { key: k.keyword, className: 'seo-wb-kw-row' },
                          h('span', { className: 'seo-wb-kw-word' }, k.keyword),
                          h('span', null, String(k.count)),
                          h('span', null, `${k.density}%`),
                          h('span', null, String(k.pages)),
                          h('span', null, String(k.titleHits)),
                          h('span', null, String(k.h1Hits)),
                          h('span', { className: k.search ? 'seo-wb-kw-search' : 'seo-wb-muted' }, se(k) || '—'),
                        ),
                      ),
                    ),
                  )
                : null,
              data && !kwRows.length
                ? h('div', { className: 'seo-wb-empty' }, '该语言下没有频次足够的关键词（换个语言分组看看）')
                : null,
              shownClusters.length
                ? h(
                    'div',
                    { className: 'seo-wb-kw-block' },
                    h('div', { className: 'seo-wb-pages-head' }, '关键词自相残杀（多页抢同一词）'),
                    shownClusters.map((c) =>
                      h(
                        'div',
                        { key: c.keyword, className: 'seo-wb-kw-cluster' },
                        h('div', { className: 'seo-wb-kw-word' }, c.keyword),
                        c.pages.map((pg) => h('div', { key: pg.url, className: 'seo-wb-kw-cluster-page' }, `${pg.url}（${pg.source}）`)),
                      ),
                    ),
                  )
                : null,
              unmatched.length
                ? h(
                    'div',
                    { className: 'seo-wb-kw-block' },
                    h('div', { className: 'seo-wb-pages-head' }, '内容缺口（有展示但内容未覆盖的查询）'),
                    unmatched.map((q) =>
                      h(
                        'div',
                        { key: q.query, className: 'seo-wb-kw-gap' },
                        h('span', { className: 'seo-wb-kw-word' }, q.query),
                        h('span', { className: 'seo-wb-muted' }, `展示 ${q.impressions} · 点击 ${q.clicks} · 排名 ${q.position}`),
                      ),
                    ),
                  )
                : null,
            )
          : !loading && !err
            ? h('div', { className: 'seo-wb-empty' }, '点「分析关键词」抓取页面并提取关键词（建议先做一次站点体检）')
            : null,
      );
    }

    function cwvCard(label, value, ok, warn) {
      let state = 'ok';
      if (value === null || value === undefined) state = 'na';
      else if (value > warn) state = 'bad';
      else if (value > ok) state = 'warn';
      const shown = state === 'na' ? '—' : `${typeof value === 'number' && value < 100 ? value.toFixed(2) : Math.round(value)}${typeof value === 'number' && value >= 100 ? 'ms' : ''}`;
      return h(
        'div',
        { className: `seo-wb-cwv seo-wb-cwv-${state}` },
        h('div', { className: 'seo-wb-cwv-label' }, label),
        h('div', { className: 'seo-wb-cwv-value' }, shown),
      );
    }

    function mapDeepError(err) {
      const code = err && err.code;
      const message = err && err.message;
      if (/quota\s+exceeded/i.test(message || '')) {
        return 'PageSpeed 免费匿名配额已用尽。在设置里填入你自己的 API Key，或在 profile cordis.patch.yml 的 seo-workbench 行加 config.psiKey / 环境变量 PSI_API_KEY 后重试。';
      }
      if (code === 'chrome-unavailable' || code === 'chrome-start-failed') {
        return message || '本地 Chrome 不可用，深度检测无法进行';
      }
      if (message) return message;
      return ERROR_CODES[code] || '深度检测失败';
    }

    function mapCruxError(err) {
      const code = err && err.code;
      const message = err && err.message;
      if (code === 'no-key') return message || '未配置 CrUX API Key';
      if (code === 'bad-key') return 'CrUX API Key 无效，请检查（⚙ 设置 → 深度检测 → CrUX API Key）。';
      if (code === 'quota') return 'CrUX 配额已用尽，换个项目或明天再试。';
      if (code === 'no-data') return '这个站点在 CrUX 数据库里没有足够样本（访问量太低不会出现），或该协议/域名不在统计中。';
      if (code === 'forbidden') return 'CrUX 拒绝了请求（Permission denied on the service）：API Key 的应用限制挡住了，去 Google Cloud → 凭据 → 该 Key → 应用限制改成「无」（HTTP 引用网址/服务器 IP 限制对插件这种服务器端请求不适用），改完等 1–5 分钟再试。';
      if (code === 'api-disabled') return '该项目还没启用 Chrome UX Report API，去 https://console.cloud.google.com/apis/library/chromeuxreport.googleapis.com 启用后 1–2 分钟再试。';
      if (code === 'referer-restricted') return '这个 Key 限制了请求来源（HTTP 引用网址），插件从服务器端调用没有 referer，去凭据页把应用限制改成「无」。';
      if (code === 'timeout') return 'CrUX 请求超时，请重试。';
      return message || '获取字段数据失败';
    }

    function mapSearchError(err) {
      const code = err && err.code;
      if (code === 'no-key') return (err && err.message) || '未配置 API Key（⚙ 设置 → 搜索数据）';
      if (code === 'no-token') return '需要先完成 Google 授权（点「获取授权链接」）。';
      if (code === 'no-client') return '请先在 ⚙ 设置 → 搜索数据 填 Google OAuth Client ID / Secret。';
      if (code === 'no-code') return '请先粘贴授权码。';
      if (code === 'invalid-grant') return '授权码已失效或客户端配置不匹配，请重新获取授权链接。';
      if (code === 'invalid-client') return 'Client ID / Secret 不正确，或 Google Cloud 里没启用 Search Console API。';
      if (code === 'no-property') return (err && err.message) || '该网址不在你的 Search Console 已验证站点里';
      if (code === 'unauthorized') return 'Google 授权已过期或无权限，已清掉本地旧令牌：点「① 获取授权链接」重新授权一次即可。';
      if (code === 'reauth-required') return (err && err.message) || 'Google 授权已失效（Token has been expired or revoked）：旧令牌已清掉，点「① 获取授权链接」重新授权一次即可。';
      if (code === 'api-failed') return (err && err.message) || '查询 API 失败';
      return (err && err.message) || '查询失败';
    }

    function DeepSection({ deep }) {
      if (!deep) return null;
      if (deep.status === 'error') {
        const msg = mapDeepError(deep.error);
        const hint = deep.error && deep.error.hint ? deep.error.hint : '';
        return h(
          'div',
          { className: 'seo-wb-deep-error' },
          msg,
          hint ? h('div', { className: 'seo-wb-deep-hint' }, hint) : null,
        );
      }
      const cats = [['Performance', deep.performance], ['SEO', deep.seo], ['Accessibility', deep.accessibility], ['Best Practices', deep.bestPractices]];
      const hasCats = cats.some(([, v]) => typeof v === 'number');
      const isLocal = deep.source === 'local-chrome';
      return h(
        'div',
        { className: 'seo-wb-deep' },
        h(
          'div',
          { className: 'seo-wb-section-title' },
          `深度检测 · ${deep.strategy === 'desktop' ? '桌面端' : '移动端'}`,
          h('span', { className: 'seo-wb-chip' }, isLocal ? '本地 Chrome 实测（Lab）' : 'PageSpeed Insights'),
        ),
        deep.cwv
          ? h(
              'div',
              { className: 'seo-wb-cwv-grid' },
              cwvCard('LCP', deep.cwv.lcpMs, 2500, 4000),
              cwvCard('CLS', deep.cwv.cls, 0.1, 0.25),
              cwvCard('INP', deep.cwv.inpMs, 200, 500),
              cwvCard('TTFB', deep.cwv.ttfbMs, 800, 1800),
              cwvCard('FCP', deep.cwv.fcpMs, 1800, 3000),
              typeof deep.cwv.tbtMs === 'number' ? cwvCard('TBT', deep.cwv.tbtMs, 200, 600) : null,
            )
          : null,
        hasCats
          ? h(
              'div',
              { className: 'seo-wb-cat-bars' },
              cats.map(([label, v]) => {
                const pct = Math.round((v || 0) * 100);
                return h(
                  'div',
                  { key: label, className: 'seo-wb-cat-row' },
                  h('span', { className: 'seo-wb-group-label' }, label),
                  h('span', { className: 'seo-wb-group-track' }, h('span', { className: `seo-wb-group-fill seo-wb-fill-${scoreColor(pct)}`, style: { width: `${pct}%` } })),
                  h('span', { className: 'seo-wb-group-value' }, String(pct)),
                );
              }),
            )
          : null,
        h(
          'div',
          { className: 'seo-wb-kv' },
          h('dt', null, 'Schema 检测'),
          h('dd', null, deep.schemaFound ? `发现结构化数据${(deep.jsonldTypes || []).length ? `（${deep.jsonldTypes.join('、')}）` : ''}` : '未检测到（纯 JS 渲染或站点无 schema）'),
        ),
        deep.title
          ? h(
              'div',
              { className: 'seo-wb-kv' },
              h('dt', null, '渲染后标题'),
              h('dd', null, deep.title),
            )
          : null,
        deep.lighthouseIssues && deep.lighthouseIssues.length
          ? h(
              'div',
              { className: 'seo-wb-lh' },
              h('div', { className: 'seo-wb-lh-title' }, 'Lighthouse 失败项'),
              h(
                'div',
                { className: 'seo-wb-lh-chips' },
                deep.lighthouseIssues.map((i, idx) => h('span', { key: (i && i.id) || idx, className: 'seo-wb-chip' }, (i && i.title) || String(i))),
              ),
            )
          : null,
      );
    }

    function CruxCard({ crux, onRun }) {
      const loading = crux && crux.loading;
      const data = crux && crux.status === 'ok' ? crux.data : null;
      const err = crux && crux.status === 'error' ? crux.error : null;
      return h(
        'div',
        { className: 'seo-wb-panel seo-wb-crux-panel' },
        h(
          'div',
          { className: 'seo-wb-panel-head' },
          h('div', { className: 'seo-wb-section-title' }, '字段数据（CrUX）'),
          h('span', { className: 'seo-wb-chip' }, '真实用户 p75 · 28 天'),
          h('button', { type: 'button', className: 'seo-wb-btn seo-wb-btn-mini', onClick: onRun, disabled: !!loading }, loading ? '获取中…' : '获取字段数据'),
        ),
        loading ? h(Spinner, { label: '请求 CrUX…' }) : null,
        err ? h('div', { className: 'seo-wb-error', role: 'alert' }, mapCruxError(err)) : null,
        data
          ? data.hasData
            ? h(
                'div',
                { className: 'seo-wb-crux-body' },
                h(
                  'div',
                  { className: 'seo-wb-cwv-grid' },
                  cwvCard('LCP', data.cwv.lcpMs, 2500, 4000),
                  cwvCard('CLS', data.cwv.cls, 0.1, 0.25),
                  cwvCard('INP', data.cwv.inpMs, 200, 500),
                  cwvCard('FCP', data.cwv.fcpMs, 1800, 3000),
                  data.cwv.ttfbMs != null ? cwvCard('TTFB', data.cwv.ttfbMs, 800, 1800) : null,
                ),
                data.collectionPeriod && data.collectionPeriod.first
                  ? h('div', { className: 'seo-wb-crux-note' }, `统计区间：${data.collectionPeriod.first} ~ ${data.collectionPeriod.last} · ${data.origin}`)
                  : null,
              )
            : h('div', { className: 'seo-wb-empty' }, '这个站点在 CrUX 里样本不足（访问量太低的站点不会出现在 Chrome UX Report 中）')
          : null,
      );
    }

    function SearchResult({ provider, result, prev }) {
      if (!result || result.status === 'error') {
        return h('div', { className: 'seo-wb-error', role: 'alert' }, mapSearchError(result && result.error));
      }
      const totals = result.totals;
      const queries = result.queries || [];
      const pages = result.pages || [];
      const period = result.period ? `${result.period.start} ~ ${result.period.end}` : null;
      const posOf = (q) => (typeof q.position === 'number' ? q.position : typeof q.rank === 'number' ? q.rank : null);
      let rankRows = [];
      let rankSummary = null;
      if (prev && prev.status === 'ok' && Array.isArray(prev.queries) && prev.queries.length && queries.length) {
        const prevMap = new Map();
        for (const q of prev.queries) {
          if (q.query) prevMap.set(q.query, q);
        }
        let up = 0;
        let down = 0;
        let flat = 0;
        for (const q of queries) {
          const p = q.query ? prevMap.get(q.query) : null;
          const pp = p ? posOf(p) : null;
          const cp = posOf(q);
          if (pp == null || cp == null) continue;
          const dPos = pp - cp; // positive = position number dropped = rank improved
          const kinds = dPos > 0 ? 'up' : dPos < 0 ? 'down' : 'flat';
          if (kinds === 'up') up += 1;
          else if (kinds === 'down') down += 1;
          else flat += 1;
          rankRows.push({ query: q.query, prevPos: pp, curPos: cp, dPos, dClicks: (Number(q.clicks) || 0) - (Number(p.clicks) || 0) });
        }
        rankRows.sort((a, b) => Math.abs(b.dPos) - Math.abs(a.dPos));
        rankRows = rankRows.slice(0, 10);
        if (rankRows.length) rankSummary = { up, down, flat, total: up + down + flat };
      }
      return h(
        'div',
        { className: 'seo-wb-search-result' },
        h('div', { className: 'seo-wb-search-site' }, `${provider === 'gsc' ? 'Google Search Console' : '必应 Webmaster'} · ${result.siteUrl || result.origin || ''}${period ? ` · ${period}` : ''}`),
        totals
          ? h(
              'div',
              { className: 'seo-wb-se-totals' },
              totals.clicks != null ? h('div', { className: 'seo-wb-se-total' }, h('div', { className: 'seo-wb-se-total-v' }, fmtNum(totals.clicks)), h('div', { className: 'seo-wb-se-total-l' }, '点击')) : null,
              totals.impressions != null ? h('div', { className: 'seo-wb-se-total' }, h('div', { className: 'seo-wb-se-total-v' }, fmtNum(totals.impressions)), h('div', { className: 'seo-wb-se-total-l' }, '展示')) : null,
              totals.avgCtr != null ? h('div', { className: 'seo-wb-se-total' }, h('div', { className: 'seo-wb-se-total-v' }, `${totals.avgCtr}%`), h('div', { className: 'seo-wb-se-total-l' }, '平均 CTR')) : null,
              totals.avgPosition != null ? h('div', { className: 'seo-wb-se-total' }, h('div', { className: 'seo-wb-se-total-v' }, fmtNum(totals.avgPosition)), h('div', { className: 'seo-wb-se-total-l' }, '平均排名')) : null,
              totals.queries != null ? h('div', { className: 'seo-wb-se-total' }, h('div', { className: 'seo-wb-se-total-v' }, fmtNum(totals.queries)), h('div', { className: 'seo-wb-se-total-l' }, '查询数')) : null,
            )
          : null,
        rankSummary
          ? h(
              'div',
              { className: 'seo-wb-se-block' },
              h(
                'div',
                { className: 'seo-wb-se-block-title' },
                '排名变化（对比上一次查询）',
                h(
                  'span',
                  { className: 'seo-wb-rank-summary' },
                  h('span', { className: 'seo-wb-delta-good' }, `上升 ${rankSummary.up}`),
                  h('span', { className: 'seo-wb-delta-bad' }, `下降 ${rankSummary.down}`),
                  h('span', { className: 'seo-wb-delta-flat' }, `持平 ${rankSummary.flat}`),
                ),
              ),
              h(
                'div',
                { className: 'seo-wb-se-table seo-wb-rank-table' },
                h(
                  'div',
                  { className: 'seo-wb-se-row seo-wb-se-head' },
                  h('span', null, '查询词'),
                  h('span', null, '上次排名'),
                  h('span', null, '本次排名'),
                  h('span', null, '变化'),
                  h('span', null, '点击变化'),
                ),
                rankRows.map((r, i) =>
                  h(
                    'div',
                    { key: i, className: 'seo-wb-se-row' },
                    h('span', { className: 'seo-wb-se-query' }, r.query),
                    h('span', null, fmtNum(r.prevPos)),
                    h('span', null, fmtNum(r.curPos)),
                    h(
                      'span',
                      { className: r.dPos > 0 ? 'seo-wb-delta-good' : r.dPos < 0 ? 'seo-wb-delta-bad' : 'seo-wb-delta-flat' },
                      r.dPos > 0 ? `↑ ${r.dPos}` : r.dPos < 0 ? `↓ ${Math.abs(r.dPos)}` : '持平',
                    ),
                    h('span', { className: r.dClicks > 0 ? 'seo-wb-delta-good' : r.dClicks < 0 ? 'seo-wb-delta-bad' : '' }, r.dClicks > 0 ? `+${fmtNum(r.dClicks)}` : fmtNum(r.dClicks)),
                  ),
                ),
              ),
            )
          : null,
        queries.length
          ? h(
              'div',
              { className: 'seo-wb-se-block' },
              h('div', { className: 'seo-wb-se-block-title' }, 'Top 查询词'),
              h(
                'div',
                { className: 'seo-wb-se-table' },
                h('div', { className: 'seo-wb-se-row seo-wb-se-head' }, h('span', null, '查询词'), h('span', null, '点击'), h('span', null, '展示'), h('span', null, 'CTR'), h('span', null, '排名')),
                queries.map((q, i) =>
                  h(
                    'div',
                    { key: i, className: 'seo-wb-se-row' },
                    h('span', { className: 'seo-wb-se-query' }, q.query || '-'),
                    h('span', null, fmtNum(q.clicks)),
                    h('span', null, fmtNum(q.impressions)),
                    h('span', null, typeof q.ctr === 'number' ? `${q.ctr}%` : '-'),
                    h('span', null, typeof q.position === 'number' ? fmtNum(q.position) : typeof q.rank === 'number' ? fmtNum(q.rank) : '-'),
                  ),
                ),
              ),
            )
          : null,
        pages.length
          ? h(
              'div',
              { className: 'seo-wb-se-block' },
              h('div', { className: 'seo-wb-se-block-title' }, 'Top 页面'),
              h(
                'div',
                { className: 'seo-wb-se-table' },
                h('div', { className: 'seo-wb-se-row seo-wb-se-head' }, h('span', null, '页面'), h('span', null, '点击'), h('span', null, '展示'), h('span', null, '排名')),
                pages.map((p, i) =>
                  h(
                    'div',
                    { key: i, className: 'seo-wb-se-row' },
                    h('span', { className: 'seo-wb-se-page' }, p.page || p.url || '-'),
                    h('span', null, fmtNum(p.clicks)),
                    h('span', null, fmtNum(p.impressions)),
                    h('span', null, typeof p.position === 'number' ? fmtNum(p.position) : typeof p.rank === 'number' ? fmtNum(p.rank) : '-'),
                  ),
                ),
              ),
            )
          : null,
        (result.notes || []).length ? h('div', { className: 'seo-wb-notes' }, (result.notes || []).map((n, i) => h('div', { key: i, className: 'seo-wb-note' }, `· ${n}`))) : null,
      );
    }

    function SearchPanel({ provider, url, onProvider, onUrl, loading, result, prev, error, code, onCode, status, gscAuthorized, onAuth, onExchange, onSearch, needReauth, onReauth }) {
      return h(
        'div',
        { className: 'seo-wb-panel seo-wb-search-panel' },
        h(
          'div',
          { className: 'seo-wb-panel-head' },
          h('div', { className: 'seo-wb-section-title' }, '搜索数据'),
          h('span', { className: 'seo-wb-chip' }, '真实排名 · 点击 · 流量'),
        ),
        h(
          'div',
          { className: 'seo-wb-search-body' },
          h(
            'div',
            { className: 'seo-wb-mode', role: 'tablist' },
            ['gsc', 'bing'].map((p) =>
              h(
                'button',
                {
                  key: p,
                  type: 'button',
                  role: 'tab',
                  'aria-selected': provider === p,
                  className: `seo-wb-mode-btn${provider === p ? ' seo-wb-mode-active' : ''}`,
                  onClick: () => onProvider(p),
                },
                p === 'gsc' ? 'Google Search Console' : '必应 Webmaster',
              ),
            ),
          ),
          h(
            'div',
            { className: 'seo-wb-search-row' },
            h('input', {
              className: 'seo-wb-input',
              value: url,
              onChange: (e) => onUrl(e.target.value),
              placeholder: '站点网址，如 https://example.com',
              'aria-label': '搜索数据站点网址',
            }),
            h('button', { type: 'button', className: 'seo-wb-btn seo-wb-btn-primary', onClick: onSearch, disabled: !!loading }, loading ? '查询中…' : '查询'),
          ),
          provider === 'gsc'
            ? h(
                'div',
                { className: 'seo-wb-search-auth' },
                gscAuthorized
                  ? h(
                      'div',
                      { className: 'seo-wb-search-auth-ok' },
                      '✓ 已授权 Google Search Console（令牌保存在本地）',
                      h(
                        'button',
                        { type: 'button', className: 'seo-wb-btn seo-wb-btn-mini seo-wb-search-reauth', onClick: onAuth },
                        '重新授权',
                      ),
                    )
                  : h(
                      'div',
                      { className: 'seo-wb-search-auth-cta' },
                      '先在 ⚙ 设置 → 搜索数据 填 Google OAuth Client ID / Secret，然后：',
                      h(
                        'div',
                        { className: 'seo-wb-search-auth-steps' },
                        h('button', { type: 'button', className: 'seo-wb-btn seo-wb-btn-mini', onClick: onAuth }, '① 获取授权链接（打开 Google 登录，授权完自动收码）'),
                        h('button', { type: 'button', className: 'seo-wb-btn seo-wb-btn-mini', onClick: onExchange }, '手动收码'),
                      ),
                      h(
                        'div',
                        { className: 'seo-wb-search-auth-code' },
                        h('input', { className: 'seo-wb-input', value: code, onChange: (e) => onCode(e.target.value), placeholder: '（兜底）授权页里粘贴不了就手动填授权码' }),
                      ),
                    ),
              )
            : null,
          status ? h('div', { className: 'seo-wb-search-auth-ok' }, status) : null,
          error
            ? h(
                'div',
                { className: 'seo-wb-error', role: 'alert' },
                error,
                needReauth
                  ? h(
                      'button',
                      { type: 'button', className: 'seo-wb-btn seo-wb-btn-primary seo-wb-search-reauth', onClick: onReauth, disabled: !!loading },
                      '重新授权（打开 Google 授权页，授权完自动收码）',
                    )
                  : null,
              )
            : null,
          loading ? h(Spinner, { label: provider === 'gsc' ? '查询 Search Console…' : '查询必应 Webmaster…' }) : null,
          result ? h(SearchResult, { provider, result, prev }) : null,
        ),
      );
    }

    function IndexStatusPanel({ status, onRun }) {
      if (!status || !status.data) {
        return h(
          'div',
          { className: 'seo-wb-panel seo-wb-search-panel' },
          h('div', { className: 'seo-wb-panel-head' }, h('div', { className: 'seo-wb-section-title' }, '索引状态（GSC Coverage）'), h('span', { className: 'seo-wb-chip' }, '已索引 vs 应索引 · URL 抽查')),
          h(
            'div',
            { className: 'seo-wb-search-body' },
            h('button', { type: 'button', className: 'seo-wb-btn seo-wb-btn-primary', onClick: onRun, disabled: !!status.loading }, status.loading ? '获取中…' : '获取索引状态'),
            status.loading ? h(Spinner, { label: '读取 Search Console 覆盖率…' }) : null,
            status.error ? h('div', { className: 'seo-wb-error', role: 'alert' }, status.error) : null,
          ),
        );
      }
      const data = status.data;
      const sitemaps = data.sitemaps || [];
      const results = data.results || [];
      const coverMap = {
        SUBMITTED_AND_INDEXED: '已提交并已索引',
        SUBMITTED_BUT_NOT_INDEXED: '已提交但未索引',
        NOT_SUBMITTED_AND_NOT_INDEXED: '未提交未索引',
        INDEXED: '已索引',
        NOT_INDEXED: '未索引',
        DUPLICATE: '重复内容',
        EXCLUDED: '已排除',
        PAGE_NOT_FETCHED: '未抓取',
        DISCOVERED_CRAWL: '发现未抓取',
      };
      const verdictMap = { PASS: '正常', PARTIAL: '部分问题', FAIL: '有问题', NEUTRAL: '中性' };
      return h(
        'div',
        { className: 'seo-wb-panel seo-wb-search-panel' },
        h('div', { className: 'seo-wb-panel-head' }, h('div', { className: 'seo-wb-section-title' }, '索引状态（GSC Coverage）'), h('span', { className: 'seo-wb-chip' }, data.siteUrl || '')),
        h(
          'div',
          { className: 'seo-wb-search-body' },
          h('button', { type: 'button', className: 'seo-wb-btn seo-wb-btn-primary', onClick: onRun, disabled: !!status.loading }, status.loading ? '刷新中…' : '刷新索引状态'),
          sitemaps.length
            ? h(
                'div',
                { className: 'seo-wb-se-block' },
                h('div', { className: 'seo-wb-se-block-title' }, `sitemap 提交状态（${sitemaps.length}）`),
                h(
                  'div',
                  { className: 'seo-wb-se-table' },
                  h('div', { className: 'seo-wb-se-row seo-wb-se-head' }, h('span', null, '路径'), h('span', null, '已提交'), h('span', null, '已索引'), h('span', null, '错误/警告')),
                  sitemaps.map((m, i) =>
                    h(
                      'div',
                      { key: i, className: 'seo-wb-se-row' },
                      h('span', { className: 'seo-wb-se-page' }, m.path || '-'),
                      h('span', null, fmtNum(m.submitted)),
                      h('span', null, fmtNum(m.indexed)),
                      h('span', null, [m.errors, m.warnings].filter(Boolean).join(' / ') || '无'),
                    ),
                  ),
                ),
              )
            : h('div', { className: 'seo-wb-note' }, '· Search Console 里没有 sitemap 记录'),
          results.length
            ? h(
                'div',
                { className: 'seo-wb-se-block' },
                h('div', { className: 'seo-wb-se-block-title' }, `URL 抽查（${results.length}）`),
                h(
                  'div',
                  { className: 'seo-wb-se-table' },
                  h('div', { className: 'seo-wb-se-row seo-wb-se-head' }, h('span', null, 'URL'), h('span', null, '判定'), h('span', null, '覆盖状态'), h('span', null, '抓取状态')),
                  results.map((r, i) =>
                    h(
                      'div',
                      { key: i, className: 'seo-wb-se-row' },
                      h('span', { className: 'seo-wb-se-page' }, r.url || '-'),
                      h('span', null, r.error ? '✗' : (verdictMap[r.verdict] || r.verdict || '-')),
                      h('span', null, r.error ? '-' : (coverMap[r.coverageState] || r.coverageState || '-')),
                      h('span', null, r.error ? r.error : (r.pageFetchState || '-')),
                    ),
                  ),
                ),
              )
            : null,
        ),
      );
    }

    // ------------------------------------------------------------ markdown
    // 极简自包含 Markdown 渲染器（无运行时依赖）：把 AI 回复从原始
    // markdown 源码渲染成真实格式，样式统一走 --dsw-alias-* 设计变量。

    function mdSafeHref(href) {
      if (!href) return undefined;
      const t = String(href).trim();
      return /^(https?:\/\/|mailto:|#)/i.test(t) ? t : undefined;
    }

    function renderMdInline(text, key) {
      const out = [];
      const re = /(`[^`]+`)|(\*\*[^*]+?\*\*)|(\*[^*]+?\*)|(~~[^~]+?~~)|(\[[^\]]*\]\([^()\s]*\))|(https?:\/\/[^\s<>"')\]，。；：、！？）（]+)/g;
      let last = 0;
      let m;
      let n = 0;
      while ((m = re.exec(text))) {
        if (m.index > last) out.push(text.slice(last, m.index));
        const k = `${key}-${n++}`;
        if (m[1]) out.push(h('code', { key: k, className: 'seo-wb-md-inline-code' }, m[1].slice(1, -1)));
        else if (m[2]) out.push(h('strong', { key: k }, renderMdInline(m[2].slice(2, -2), `${key}b`)));
        else if (m[3]) out.push(h('em', { key: k }, renderMdInline(m[3].slice(1, -1), `${key}e`)));
        else if (m[4]) out.push(h('s', { key: k }, renderMdInline(m[4].slice(2, -2), `${key}s`)));
        else if (m[5]) {
          const br = m[5].indexOf('](');
          const label = m[5].slice(1, br);
          const href = mdSafeHref(m[5].slice(br + 2, -1));
          out.push(href ? h('a', { key: k, href, target: '_blank', rel: 'noopener noreferrer' }, renderMdInline(label, `${key}a`)) : m[5]);
        } else if (m[6]) out.push(h('a', { key: k, href: m[6], target: '_blank', rel: 'noopener noreferrer' }, m[6]));
        last = m.index + m[0].length;
      }
      if (last < text.length) out.push(text.slice(last));
      return out;
    }

    function renderMdListItem(text, key) {
      const task = /^\[([ xX]?)\]\s+([\s\S]*)$/.exec(text) || /^［\s*([xX]?)\s*］\s*([\s\S]*)$/.exec(text);
      if (task) {
        const checked = /[xX]/.test(task[1]);
        return h(
          'span',
          { key: `${key}-t` },
          h('span', { className: 'seo-wb-md-task' + (checked ? ' seo-wb-md-task-on' : '') }, checked ? '☑' : '☐'),
          ' ',
          renderMdInline(task[2], `${key}-i`),
        );
      }
      return renderMdInline(text, `${key}-i`);
    }

    function matchMdList(line) {
      let m = /^(\s*)([-*+]|\d+\.)\s+(.*)$/.exec(line);
      if (m) return { indent: m[1].length, ordered: /\d+\./.test(m[2]), text: m[3] };
      m = /^(\s*)-([\[［].*)$/.exec(line);
      if (m) return { indent: m[1].length, ordered: false, text: m[2] };
      return null;
    }

    function isMdParaStop(line) {
      if (/^\s*$/.test(line)) return true;
      if (/^(#{1,6})\s+/.test(line)) return true;
      if (/^\s*```/.test(line)) return true;
      if (/^\s*>\s?/.test(line)) return true;
      if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) return true;
      if (matchMdList(line)) return true;
      if (/^\s*\|/.test(line)) return true;
      return false;
    }

    function Markdown({ text, className }) {
      const lines = String(text == null ? '' : text).replace(/\r\n?/g, '\n').split('\n');
      const blocks = [];
      let i = 0;
      let key = 0;
      const splitRow = (line) => line.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map((s) => s.trim());
      while (i < lines.length) {
        const line = lines[i];
        if (/^\s*```/.test(line)) {
          const buf = [];
          i += 1;
          while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
            buf.push(lines[i]);
            i += 1;
          }
          i += 1;
          blocks.push(h('pre', { key: key++ }, h('code', { className: 'seo-wb-md-pre' }, buf.join('\n'))));
          continue;
        }
        const hd = /^(#{1,6})\s+(.*)$/.exec(line);
        if (hd) {
          blocks.push(h('h' + hd[1].length, { key: key++ }, renderMdInline(hd[2], `${key}h`)));
          i += 1;
          continue;
        }
        if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
          blocks.push(h('hr', { key: key++ }));
          i += 1;
          continue;
        }
        if (/^\s*>\s?/.test(line)) {
          const buf = [];
          while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
            buf.push(lines[i].replace(/^\s*>\s?/, ''));
            i += 1;
          }
          blocks.push(h('blockquote', { key: key++ }, renderMdInline(buf.join(' '), `${key}q`)));
          continue;
        }
        if (/^\s*\|/.test(line) && i + 1 < lines.length && /^\s*\|?[\s:\-|]+\|?\s*$/.test(lines[i + 1]) && lines[i + 1].includes('-')) {
          const header = splitRow(line);
          const rows = [];
          i += 2;
          while (i < lines.length && /^\s*\|/.test(lines[i])) {
            rows.push(splitRow(lines[i]));
            i += 1;
          }
          blocks.push(
            h(
              'table',
              { key: key++, className: 'seo-wb-md-table' },
              h('thead', null, h('tr', null, header.map((c, j) => h('th', { key: j }, renderMdInline(c, `${key}th${j}`))))),
              h('tbody', null, rows.map((r, j) => h('tr', { key: j }, r.map((c, k2) => h('td', { key: k2 }, renderMdInline(c, `${key}td${j}-${k2}`)))))),
            ),
          );
          continue;
        }
        const li0 = matchMdList(line);
        if (li0) {
          const items = [];
          while (i < lines.length) {
            const lm = matchMdList(lines[i]);
            if (!lm) break;
            if (lm.indent > li0.indent + 1 && items.length) {
              items[items.length - 1].text += '\n' + lines[i].replace(/^\s+/, '');
              i += 1;
              continue;
            }
            items.push({ text: lm.text });
            i += 1;
          }
          blocks.push(
            h(
              li0.ordered ? 'ol' : 'ul',
              { key: key++ },
              items.map((it, j) => h('li', { key: j }, renderMdListItem(it.text, `${key}li${j}`))),
            ),
          );
          continue;
        }
        if (/^\s*$/.test(line)) {
          i += 1;
          continue;
        }
        const buf = [line];
        i += 1;
        while (i < lines.length && !isMdParaStop(lines[i])) {
          buf.push(lines[i]);
          i += 1;
        }
        blocks.push(h('p', { key: key++ }, renderMdInline(buf.join(' '), `${key}p`)));
      }
      return h('div', { className: 'seo-wb-md' + (className ? ' ' + className : '') }, ...blocks);
    }

    // ---------------------------------------------------------------- chat

    function ChatPanel({ chat, modelReady, onSend, onClear, compact }) {
      const [draft, setDraft] = useState('');
      const [copiedKey, setCopiedKey] = useState(null);
      const listRef = React.useRef(null);
      useEffect(() => {
        const el = listRef.current;
        if (el) el.scrollTop = el.scrollHeight;
      }, [chat.messages, chat.loading]);
      const submit = () => {
        const text = draft.trim();
        if (!text || chat.loading) return;
        setDraft('');
        onSend(text);
      };
      const copyChat = (index) => {
        const m = chat.messages[index];
        if (!m || !m.content) return;
        copyText(m.content);
        setCopiedKey(index);
        setTimeout(() => setCopiedKey(null), 1500);
      };
      const hints = chat.messages.length ? [] : ['这份报告最关键的问题是什么？', '按优先级给我一份修复清单', '怎么提升这个站点的排名？'];
      return h(
        'div',
        { className: `seo-wb-chat${compact ? ' seo-wb-chat-compact' : ''}` },
        h(
          'div',
          { className: 'seo-wb-panel-head' },
          h('div', { className: 'seo-wb-section-title' }, '对话'),
          h('span', { className: 'seo-wb-chip' }, '基于当前分析上下文'),
          chat.messages.length ? h('button', { type: 'button', className: 'seo-wb-btn seo-wb-btn-ghost seo-wb-chat-clear', onClick: onClear }, '清空') : null,
        ),
        h(
          'div',
          { className: 'seo-wb-chat-list', ref: listRef },
          chat.messages.length
            ? chat.messages.map((m, i) =>
                h(
                  'div',
                  { key: i, className: `seo-wb-chat-row ${m.role === 'user' ? 'seo-wb-chat-user' : 'seo-wb-chat-ai'}` },
                  m.role === 'user'
                    ? h('div', { className: 'seo-wb-chat-bubble' }, m.content || '')
                    : h(
                        'div',
                        { className: 'seo-wb-chat-ai-col' },
                        h(
                          'div',
                          { className: 'seo-wb-chat-bubble seo-wb-chat-md' },
                          h(Markdown, { text: m.content || (chat.loading && i === chat.messages.length - 1 ? '思考中…' : '') }),
                        ),
                        m.content
                          ? h(
                              'button',
                              {
                                type: 'button',
                                className: 'seo-wb-btn seo-wb-btn-ghost seo-wb-chat-copy',
                                onClick: () => copyChat(i),
                                'aria-label': '复制这条回复',
                              },
                              copiedKey === i ? '已复制 ✓' : '复制',
                            )
                          : null,
                      ),
                ),
              )
            : h('div', { className: 'seo-wb-chat-empty' }, modelReady ? '直接问我关于这个站点的问题 —— 当前的分析数据会自动作为上下文。' : '先在上方选择一个模型，然后就可以开始对话了。'),
        ),
        chat.error ? h('div', { className: 'seo-wb-error seo-wb-chat-error', role: 'alert' }, h('span', { className: 'seo-wb-error-mark' }, '!'), h('span', null, chat.error)) : null,
        h(
          'div',
          { className: 'seo-wb-chat-inputrow' },
          h('input', {
            className: 'seo-wb-input',
            value: draft,
            onChange: (e) => setDraft(e.target.value),
            onKeyDown: (e) => {
              if (e.key === 'Enter' && !(e.isComposing || (e.nativeEvent && e.nativeEvent.isComposing))) {
                e.preventDefault();
                submit();
              }
            },
            placeholder: modelReady ? '问一个关于这份报告的问题，回车发送…' : '先在上方选择模型',
            maxLength: 2000,
            'aria-label': '对话输入',
            disabled: chat.loading,
          }),
          h('button', { type: 'button', className: 'seo-wb-btn seo-wb-btn-primary', onClick: submit, disabled: chat.loading || !draft.trim() || !modelReady }, chat.loading ? '思考中…' : '发送'),
        ),
        hints.length
          ? h(
              'div',
              { className: 'seo-wb-chat-hints' },
              hints.map((text) => h('button', { key: text, type: 'button', className: 'seo-wb-chat-hint', onClick: () => onSend(text) }, text)),
            )
          : null,
      );
    }

    // ------------------------------------------------------------- settings

    const SETTINGS_SECTIONS = [
      {
        title: '通用',
        hint: '两种模式都用到的设置',
        fields: [
          ['defaultSite', '默认网址', 'text', '输入框自动预填的网址（单页分析和站点体检共用）', 'https://example.com'],
          ['timeoutMs', '抓取超时（毫秒）', 'text', '单页抓取和站点体检每个页面请求的超时，默认 15000', '15000'],
          ['maxRedirects', '最大重定向数', 'text', '单个页面最多跟随的重定向次数，默认 5', '5'],
        ],
      },
      {
        title: '单页分析 / 深度检测',
        hint: '只影响单页分析（含深度检测的 PageSpeed 回退）',
        fields: [
          ['psiKey', 'PageSpeed API Key', 'text', '可选；仅当本机没有 Chrome 时深度检测才回退到 PageSpeed', 'AIza…'],
          ['cruxKey', 'CrUX API Key', 'text', '可选；「字段数据」卡片用它拉真实用户 CWV（Chrome UX Report API）', 'AIza…'],
        ],
      },
      {
        title: '搜索数据',
        hint: '真实排名 / 点击 / 流量（GSC 走 OAuth 授权，必应走 API Key）',
        fields: [
          ['gscClientId', 'Google OAuth Client ID', 'text', 'Google Cloud → API 和服务 → 凭据 → 创建 OAuth 客户端（桌面应用）', ''],
          ['gscClientSecret', 'Google OAuth Client Secret', 'text', '与上面的 Client ID 配套', ''],
          ['bingApiKey', 'Bing API Key', 'text', 'bing.com/webmasters → API 访问 → 生成密钥', ''],
        ],
      },
      {
        title: '站点体检',
        hint: '只影响站点体检的爬虫行为',
        fields: [
          ['maxPages', '站点体检最大页数', 'text', '单次抓取上限，默认 100（2–200）', '100'],
          ['maxDepth', '最大抓取深度（1–10 层，默认 5）', 'text', '从起始页/sitemap 页出发最多跟几层站内链接；文档、帮助中心这类深层结构建议 5–7', '5'],
          ['includePattern', '只抓这些路径（正则，可空）', 'text', '作用于站内链接的「路径+查询串」；例 ^/blog/ 只抓博客区；留空 = 全部', '^/blog/'],
          ['excludePattern', '排除这些路径（正则，可空）', 'text', '跳过匹配的站内链接；例 ^/detail/ 跳过详情页（几万页也不会占满上限）；留空 = 不排除', '^/detail/'],
          ['pathQuotas', '路径配额（每行一条：正则=页数）', 'textarea', '例：^/detail/=10 — /detail/ 最多抓 10 页，其余跳过，不占其他页面的额度；留空 = 不限制', '^/detail/=10'],
        ],
      },
    ];

    function SettingsPanel({ open, saved, onClose, onSave }) {
      const [draft, setDraft] = useState(null);
      useEffect(() => {
        if (open) setDraft({ ...saved });
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [open]);
      if (!open) return null;
      const value = draft || saved;
      const set = (key) => (e) => {
        let raw = e.target.value;
        if (key === 'timeoutMs' || key === 'maxRedirects') raw = String(raw).replace(/[^\d]/g, '');
        setDraft({ ...value, [key]: raw });
      };
      return h(
        'div',
        { className: 'seo-wb-overlay', onClick: onClose },
        h(
          'div',
          { className: 'seo-wb-settings', onClick: (e) => e.stopPropagation(), role: 'dialog', 'aria-label': '设置' },
          h('div', { className: 'seo-wb-settings-title' }, '设置'),
          SETTINGS_SECTIONS.map((section) =>
            h(
              'div',
              { key: section.title, className: 'seo-wb-settings-section' },
              h('div', { className: 'seo-wb-settings-section-title' }, section.title),
              section.hint ? h('div', { className: 'seo-wb-settings-section-hint' }, section.hint) : null,
              section.fields.map(([key, label, type, hint, ph]) =>
                h(
                  'label',
                  { key, className: 'seo-wb-field' },
                  h('span', { className: 'seo-wb-field-label' }, label),
                  type === 'textarea'
                    ? h('textarea', {
                        rows: 3,
                        value: value[key] === undefined || value[key] === null ? '' : value[key],
                        placeholder: ph,
                        onChange: set(key),
                        'aria-label': label,
                      })
                    : h('input', {
                        type,
                        value: value[key] === undefined || value[key] === null ? '' : value[key],
                        placeholder: ph,
                        onChange: set(key),
                        'aria-label': label,
                      }),
                  h('span', { className: 'seo-wb-field-hint' }, hint),
                ),
              ),
            ),
          ),
          h(
            'div',
            { className: 'seo-wb-settings-actions' },
            h('button', { type: 'button', className: 'seo-wb-btn seo-wb-btn-primary', onClick: () => onSave(value) }, '保存'),
            h('button', { type: 'button', className: 'seo-wb-btn', onClick: onClose }, '取消'),
            h('button', { type: 'button', className: 'seo-wb-btn', onClick: () => setDraft({ ...DEFAULT_SETTINGS }) }, '恢复默认'),
          ),
        ),
      );
    }

    // ---------------------------------------------------------------- main

    function SeoWorkbenchBody() {
      // The panel is unmounted whenever the user switches to a conversation,
      // so the whole view is restored from localStorage on every mount.
      const savedViewRef = useRef(null);
      if (savedViewRef.current === null) savedViewRef.current = readView();
      const sv = savedViewRef.current || {};
      const svRecord = (value) => (value && typeof value === 'object' ? value : null);
      const svReport = svRecord(sv.report);
      const svDeep = svRecord(sv.deep);
      const svAdvice = svRecord(sv.advice);
      const svSchema = svRecord(sv.schema);
      const svFix = svRecord(sv.fix);
      const svKeywords = svRecord(sv.keywords);
      const svCrux = svRecord(sv.crux);
      const svSearch = svRecord(sv.search);
      const svIndex = svRecord(sv.indexStatus);
      const TAB_IDS = ['issues', 'chat', 'details', 'schema', 'overview', 'diff', 'links', 'keywords', 'search', 'index', 'semrush', 'perf', 'fix', 'advice'];
      const [input, setInput] = useState(sv.input || '');
      const [mode, setMode] = useState(sv.mode === 'site' ? 'site' : 'page'); // 'page' | 'site'
      const [busy, setBusy] = useState(null);
      const [progress, setProgress] = useState(null);
      const [report, setReport] = useState(() => svReport);
      const [deep, setDeep] = useState(() => svDeep);
      const [advice, setAdvice] = useState(() => (svAdvice ? { loading: false, text: svAdvice.text || '', error: null } : { loading: false, text: '', error: null }));
      const [schema, setSchema] = useState(() => (svSchema ? { loading: false, error: null, data: svSchema.data || null } : { loading: false, error: null, data: null }));
      const [fix, setFix] = useState(() => (svFix ? { loading: false, error: null, pages: svFix.pages || [], text: svFix.text || '' } : { loading: false, error: null, pages: [], text: '' }));
      const [keywords, setKeywords] = useState(() => (svKeywords ? { loading: false, error: null, data: svKeywords.data || null } : { loading: false, error: null, data: null }));
      const [crux, setCrux] = useState(() => svCrux); // {loading} | {status:'ok',data:{...}} | {status:'error',error}
      const [search, setSearch] = useState(() => ({ provider: (svSearch && svSearch.provider) || 'gsc', loading: false, result: (svSearch && svSearch.result) || null, prev: (svSearch && svSearch.prev) || null, error: null, code: (svSearch && svSearch.code) || '', status: (svSearch && svSearch.status) || '' }));
      const [gscToken, setGscToken] = useState(() => lsGet(LS_GSC, {}));
      const [searchUrl, setSearchUrl] = useState('');
      const [indexStatus, setIndexStatus] = useState(() => (svIndex ? { loading: false, error: null, data: svIndex.data || null } : { loading: false, error: null, data: null }));
      const [chat, setChat] = useState({ messages: [], loading: false, error: null }); // per analysis record, loaded below
      const [error, setError] = useState(null);
      const [tab, setTab] = useState(() => (TAB_IDS.indexOf(sv.tab) >= 0 ? sv.tab : 'issues'));
      const [openIssue, setOpenIssue] = useState(null);
      const [openGroup, setOpenGroup] = useState(null);
      const [copied, setCopied] = useState(null);
      const [settingsOpen, setSettingsOpen] = useState(false);
      const [settings, setSettings] = useState(() => ({ ...DEFAULT_SETTINGS, ...lsGet(LS_SETTINGS, {}) }));
      const [history, setHistory] = useState(() => lsGet(LS_HISTORY, []));
      const [historyOpen, setHistoryOpen] = useState(true);
      const [collapsedProjects, setCollapsedProjects] = useState(() => new Set());
      const toggleProject = (key) => {
        setCollapsedProjects((prev) => {
          const next = new Set(prev);
          if (next.has(key)) next.delete(key);
          else next.add(key);
          return next;
        });
      };
      const [models, setModels] = useState({ providers: [] });
      const [modelSel, setModelSel] = useState(() => lsGet(LS_MODEL, '') || '');

      useEffect(() => {
        if (settings.defaultSite && !input) setInput(settings.defaultSite);
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, []);

      // Each analysis record owns its conversation: the chat tab only ever
      // shows the messages saved on the open report's history entry, so
      // analysis #a's conversation never bleeds into analysis #b.
      const openEntryId = reportEntryId(report);
      useEffect(() => {
        if (!openEntryId) {
          setChat({ messages: [], loading: false, error: null });
          return;
        }
        const entry = histAll().find((item) => item.id === openEntryId);
        const saved = entry && entry.chat && Array.isArray(entry.chat.messages) ? entry.chat.messages : [];
        setChat({ messages: saved.slice(-40), loading: false, error: null });
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [openEntryId]);
      // Mirror the conversation onto the open record. Skip the streaming middle
      // (an assistant bubble that is still being filled token by token); the
      // question is saved as soon as it is sent and the answer when it lands.
      const chatSaveTimer = useRef(null);
      useEffect(() => {
        if (!openEntryId) return undefined;
        const last = chat.messages[chat.messages.length - 1];
        if (chat.loading && !(last && last.role === 'user')) return undefined;
        clearTimeout(chatSaveTimer.current);
        if (last && last.role === 'user') {
          // Persist the question immediately: switching records (or panels)
          // before the debounce fires must not lose it.
          patchHistory(openEntryId, { chat: { messages: chat.messages.slice(-40) } });
          return undefined;
        }
        chatSaveTimer.current = setTimeout(() => {
          patchHistory(openEntryId, { chat: { messages: chat.messages.slice(-40) } });
        }, 400);
        return () => clearTimeout(chatSaveTimer.current);
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [chat.messages, chat.loading, openEntryId]);// Panel open ⇔ seo_* agent tools visible to the chat agent; panel closed
      // ⇔ tools vanish (host `when` gate). Fire-and-forget POSTs.
      useEffect(() => {
        postJson('/seo-workbench/api/tools/scope', { enabled: true }).catch(() => {});
        return () => {
          postJson('/seo-workbench/api/tools/scope', { enabled: false }).catch(() => {});
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, []);

      useEffect(() => {
        fetch('/seo-workbench/api/models', { credentials: 'same-origin', cache: 'no-store' })
          .then((r) => r.json())
          .then((d) => {
            setModels(Array.isArray(d && d.providers) ? d : { providers: [] });
            if (!modelSel && d && Array.isArray(d.providers)) {
              const firstProvider = d.providers.find((p) => p.models && p.models.length);
              if (firstProvider) {
                setModelSel(`${firstProvider.id}|${firstProvider.models[0].id}`);
                lsSet(LS_MODEL, `${firstProvider.id}|${firstProvider.models[0].id}`);
              }
            }
          })
          .catch(() => setModels({ providers: [] }));
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, []);

      useEffect(() => {
        lsSet(LS_SETTINGS, settings);
      }, [settings]);
      useEffect(() => {
        lsSet(LS_HISTORY, history);
      }, [history]);
      useEffect(() => {
        lsSet(LS_MODEL, modelSel);
      }, [modelSel]);

      useEffect(() => {
        if (!busy || busy === 'advice' || busy === 'fix') {
          setProgress(null);
          return undefined;
        }
        const stages = busy === 'site' ? SITE_STAGES : busy === 'audit' ? AUDIT_STAGES : DEEP_STAGES;
        setProgress({ stage: 0, stages });
        const timer = setInterval(
          () => setProgress((p) => (p ? { ...p, stage: Math.min(p.stage + 1, p.stages.length - 1) } : p)),
          420,
        );
        return () => clearInterval(timer);
      }, [busy]);

      // Mirror the whole view into localStorage so a panel switch (which
      // unmounts this component) does not wipe the user's report and inputs.
      const viewSaveTimer = useRef(null);
      useEffect(() => {
        clearTimeout(viewSaveTimer.current);
        viewSaveTimer.current = setTimeout(() => {
          writeView({ input, mode, tab, report, deep, advice, schema, fix, crux, keywords, search, indexStatus });
        }, 300);
        return () => clearTimeout(viewSaveTimer.current);
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [input, mode, tab, report, deep, advice, schema, fix, crux, keywords, search, indexStatus]);

      // Follow the module-scope RUNNING registry: a task started here keeps
      // running across unmounts; on remount we resume busy/progress and apply
      // the settled result exactly once.
      const [task, setTask] = useState(() => (RUNNING.task ? { ...RUNNING.task } : null));
      useEffect(() => RUNNING.subscribe(setTask), []);
      useEffect(() => {
        if (!task) return;
        if (!task.settled) {
          // Give the tab's own panel a loading state the moment the task
          // starts, so a click never looks inert.
          if (task.kind === 'schema') setSchema({ loading: true, error: null, data: null });
          else if (task.kind === 'fix') setFix({ loading: true, error: null, pages: [], text: '' });
          else if (task.kind === 'advice') setAdvice({ loading: true, text: '', error: null });
          else setBusy(task.kind);
          return;
        }
        if (task.applied) return;
        task.applied = true;
        applyTask(task.kind, task.result, task.error);
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [task]);

      function pushHistory(entry) {
        // Module-scope helper: writes localStorage immediately, so an entry
        // created by a task that finishes after unmount is still recorded.
        setHistory(histUpsert(entry));
      }
      // Deep-check and AI advice complete AFTER the audit created the entry, so
      // they are merged into the stored entry by its id instead of creating a new one.
      function patchHistory(id, patch) {
        setHistory(histPatch(id, patch));
      }
      function reportEntryId(reportValue) {
        return reportValue ? `${reportValue.fetchedAt}-${reportValue.url}` : null;
      }

      // Result appliers run from the task sync effect: they fire whether the
      // request finished while this component was mounted or after a remount —
      // the RUNNING registry carries the result across unmounts.
      function applyReport(data) {
        setReport(data);
        setDeep(null);
        setCrux(null);
        setKeywords({ loading: false, error: null, data: null });
        setIndexStatus({ loading: false, error: null, data: null });
        setSearch((s) => ({ ...s, result: null, error: null, status: '', code: '' }));
        setAdvice({ loading: false, text: '', error: null });
        setSchema({ loading: false, error: null, data: null });
        setFix({ loading: false, error: null, pages: [], text: '' });
        setTab('issues');
        setOpenIssue(null);
        setOpenGroup(null);
        setBusy(null);
        setHistory(histUpsert(histEntry(data)));
        // 新的一次分析：Semrush 拉取与关键词扩展结果属于上一份报告，清掉。
        writeView({ semrush: null, kwExpand: null });
      }
      function applyDeepResult(data) {
        setBusy(null);
        if (data && data.status === 'error') {
          // Keep the structured error (hint included) so DeepSection can
          // render the precise guidance instead of a bare string.
          setDeep({ status: 'error', error: data.error || { message: '深度检测失败' } });
          setError(mapDeepError(data.error));
          return;
        }
        setDeep(data);
        const entryId = reportEntryId(report);
        if (entryId) patchHistory(entryId, { deep: data });
      }
      function applyAdviceResult(data) {
        setBusy(null);
        setAdvice({ loading: false, text: (data && data.text) || '', error: null });
        const entryId = reportEntryId(report);
        if (entryId) patchHistory(entryId, { advice: { text: (data && data.text) || '', model: modelSel } });
      }
      function applySchemaResult(data) {
        setSchema({ loading: false, error: null, data });
        const entryId = reportEntryId(report);
        if (entryId) patchHistory(entryId, { schema: data });
      }
      function applyFixResult(data) {
        setBusy(null);
        setFix({ loading: false, error: null, pages: (data && data.pages) || [], text: (data && data.text) || '' });
        const entryId = reportEntryId(report);
        if (entryId) patchHistory(entryId, { fix: { pages: (data && data.pages) || [], text: (data && data.text) || '' } });
      }
      function applyTask(kind, result, error) {
        if (error) {
          const message = (error && error.message) || String(error || '请求失败');
          if (kind === 'schema') setSchema({ loading: false, error: message, data: null });
          else if (kind === 'advice') setAdvice({ loading: false, text: '', error: message });
          else if (kind === 'fix') setFix({ loading: false, error: message, pages: [], text: '' });
          else if (kind === 'deep') {
            setDeep({ status: 'error', error: { message } });
            setError(message);
          } else setError(message);
          setBusy(null);
          RUNNING.finish(kind);
          return;
        }
        if (kind === 'audit' || kind === 'site') applyReport(result);
        else if (kind === 'deep') applyDeepResult(result);
        else if (kind === 'advice') applyAdviceResult(result);
        else if (kind === 'schema') applySchemaResult(result);
        else if (kind === 'fix') applyFixResult(result);
        RUNNING.finish(kind);
      }

      function runAudit(urlOverride) {
        if (RUNNING.task && !RUNNING.task.settled) return;
        const raw = typeof urlOverride === 'string' && urlOverride ? urlOverride : input;
        const { url, error: urlError } = normalizeUrl(raw);
        if (urlError) {
          setError(urlError);
          return;
        }
        setError(null);
        // The request lives in module scope (RUNNING): switching panels
        // unmounts this component but the audit keeps running, and the result
        // is applied when the panel comes back.
        RUNNING.begin(
          'audit',
          postJson('/seo-workbench/api/audit', {
            url,
            fetchTimeoutMs: Number(settings.timeoutMs) || 15000,
            maxRedirects: Number(settings.maxRedirects) || 5,
          }).then((data) => {
            if (data.status === 'error') throw new Error((data.error && data.error.message) || '审计失败');
            return data;
          }),
          persistReportResult,
        );
      }

      function runSiteAudit(urlOverride) {
        if (RUNNING.task && !RUNNING.task.settled) return;
        const raw = typeof urlOverride === 'string' && urlOverride ? urlOverride : input;
        const { url, error: urlError } = normalizeUrl(raw);
        if (urlError) {
          setError(urlError);
          return;
        }
        setError(null);
        RUNNING.begin(
          'site',
          postJson('/seo-workbench/api/site-audit', {
            url,
            fetchTimeoutMs: Number(settings.timeoutMs) || 15000,
            maxRedirects: Number(settings.maxRedirects) || 5,
            maxPages: Number(settings.maxPages) || 30,
            maxDepth: Number(settings.maxDepth) || 5,
            includePattern: String(settings.includePattern || '').trim(),
            excludePattern: String(settings.excludePattern || '').trim(),
            pathQuotas: String(settings.pathQuotas || '').trim(),
          }).then((data) => {
            if (data.status === 'error') throw new Error((data.error && data.error.message) || '站点体检失败');
            return data;
          }),
          persistReportResult,
        );
      }

      function startAnalyze() {
        if (busy) return;
        if (mode === 'site') runSiteAudit();
        else runAudit();
      }

      // Re-audit the page/site currently open in the detail view: same target,
      // same mode, no trip back to the list. The input box is synced so the
      // follow-up actions (deep / advice) target the same URL.
      function rerunAudit() {
        if (!report) return;
        if (RUNNING.task && !RUNNING.task.settled) return;
        const target = report.url;
        setInput(target);
        setError(null);
        if (report.mode === 'site') runSiteAudit(target);
        else runAudit(target);
      }

      function runDeep() {
        if (RUNNING.task && !RUNNING.task.settled) return;
        const { url, error: urlError } = normalizeUrl(input);
        if (urlError) {
          setError(urlError);
          return;
        }
        setError(null);
        // The deep check resolves with a status:'error' payload rather than
        // throwing; applyDeepResult keeps its structured hint.
        RUNNING.begin('deep', postJson('/seo-workbench/api/deep', { url, psiKey: settings.psiKey || undefined }), persistDeepResult);
      }

      function runAdvice() {
        if (RUNNING.task && !RUNNING.task.settled) return;
        if (!report) return;
        const [provider, model] = String(modelSel || '').split('|');
        if (!provider || !model) {
          setError('请先在顶部选择模型');
          return;
        }
        setError(null);
        const currentModel = modelSel;
        RUNNING.begin(
          'advice',
          postJson('/seo-workbench/api/advice', {
            url: report.url,
            report: {
              score: report.score,
              groups: report.groups,
              issues: report.issues,
              notes: report.notes,
              mode: report.mode,
              // Only flag-carrying pages are useful to the model; sending all rows
              // would blow past the 128KB body cap on big crawls.
              pages: (report.pages || []).filter((p) => p.failed || p.noindex || p.thin || p.dupTitle || p.dupDesc || p.orphan || p.missingH1 || p.missingTitle || p.missingDesc || p.missingCanonical).slice(0, 10),
            },
            deep: deep && deep.status === 'ok' ? deep : null,
            crux: crux && crux.status === 'ok' ? crux : null,
            search: search && search.result && search.result.status === 'ok' ? { result: search.result } : null,
            keywords: keywords && keywords.data && keywords.data.status === 'ok' ? keywords.data : null,
            model: { provider, model },
          }).then((data) => {
            if (data.status === 'error') throw new Error((data.error && data.error.message) || 'AI 建议失败');
            return data;
          }),
          (data) => persistAdviceResult(data, currentModel),
        );
      }

      function runSchema() {
        if (RUNNING.task && !RUNNING.task.settled) return;
        if (!report) return;
        RUNNING.begin(
          'schema',
          postJson('/seo-workbench/api/schema', {
            url: report.finalUrl || report.url,
            fetchTimeoutMs: Number(settings.timeoutMs) || 15000,
            maxRedirects: Number(settings.maxRedirects) || 5,
          }).then((data) => {
            if (data.status === 'error') throw new Error((data.error && data.error.message) || '结构化数据检测失败');
            return data;
          }),
          persistSchemaResult,
        );
      }

      function runFixPlan() {
        if (RUNNING.task && !RUNNING.task.settled) return;
        if (!report) return;
        const [provider, model] = String(modelSel || '').split('|');
        if (!provider || !model) {
          setError('请先在顶部选择模型');
          return;
        }
        setError(null);
        RUNNING.begin(
          'fix',
          postJson('/seo-workbench/api/fixplan', {
            url: report.finalUrl || report.url,
            report: {
              mode: report.mode,
              score: report.score,
              issues: report.issues,
              pages: (report.pages || []).filter((p) => p.failed || p.noindex || p.thin || p.dupTitle || p.dupDesc || p.orphan || p.missingH1 || p.missingTitle || p.missingDesc || p.missingCanonical).slice(0, 10),
              page: report.mode === 'site' ? undefined : report.page,
            },
            model: { provider, model },
          }).then((data) => {
            if (data.status === 'error') throw new Error((data.error && data.error.message) || 'AI 修复清单生成失败');
            return data;
          }),
          persistFixResult,
        );
      }

      async function runCruxField() {
        if (!report) return;
        const key = String(settings.cruxKey || '').trim();
        setCrux({ loading: true });
        try {
          const data = await postJson('/seo-workbench/api/crux', { url: report.url, key: key || undefined });
          if (data.status !== 'ok') {
            setCrux({ status: 'error', error: (data && data.error) || { message: 'CrUX 查询失败' } });
          } else {
            setCrux({ status: 'ok', data });
            const entryId = reportEntryId(report);
            if (entryId) patchHistory(entryId, { crux: { status: 'ok', data } });
          }
        } catch (err) {
          setCrux({ status: 'error', error: { message: err.message || String(err) } });
        }
      }

      async function requestGscAuth() {
        const clientId = String(settings.gscClientId || '').trim();
        const clientSecret = String(settings.gscClientSecret || '').trim();
        if (!clientId || !clientSecret) {
          setSearch((s) => ({ ...s, error: '请先在 ⚙ 设置 → 搜索数据 填 Google OAuth Client ID / Secret。' }));
          return;
        }
        try {
          const data = await postJson('/seo-workbench/api/gsc/auth-url', { clientId, clientSecret });
          if (data.status !== 'ok') {
            setSearch((s) => ({ ...s, error: mapSearchError(data.error) }));
            return;
          }
          window.open(data.url, '_blank', 'noopener');
          setSearch((s) => ({ ...s, status: '授权页已打开，登录并同意后会自动收码…', error: null }));
          // Poll the one-shot pull-token route until the callback lands (or timeout).
          for (let i = 0; i < 150; i += 1) {
            await new Promise((r) => setTimeout(r, 1500));
            try {
              const resp = await fetch('/seo-workbench/api/gsc/pull-token', { credentials: 'same-origin', cache: 'no-store' });
              const t = await resp.json();
              if (t && t.status === 'ok' && t.token && t.token.refreshToken) {
                setGscToken(t.token);
                lsSet(LS_GSC, t.token);
                setSearch((s) => ({ ...s, status: '✓ 授权成功，令牌已保存到本地', error: null, needReauth: false }));
                return;
              }
            } catch {
              // transient — keep polling
            }
          }
          setSearch((s) => ({ ...s, status: '没等到授权结果，点「手动收码」或重新点「获取授权链接」。', error: null }));
        } catch (err) {
          setSearch((s) => ({ ...s, status: '', error: err.message || String(err) }));
        }
      }

      async function finishGscAuth() {
        const code = String(search.code || '').trim();
        const clientId = String(settings.gscClientId || '').trim();
        const clientSecret = String(settings.gscClientSecret || '').trim();
        if (!code) {
          setSearch((s) => ({ ...s, error: '请先粘贴授权码。' }));
          return;
        }
        try {
          const data = await postJson('/seo-workbench/api/gsc/token', { clientId, clientSecret, code });
          if (data.status !== 'ok') {
            setSearch((s) => ({ ...s, error: mapSearchError(data.error) }));
            return;
          }
          const token = { accessToken: data.accessToken || '', refreshToken: data.refreshToken || '', expiresAt: Date.now() + (Number(data.expiresIn) || 3600) * 1000 };
          setGscToken(token);
          lsSet(LS_GSC, token);
          setSearch((s) => ({ ...s, error: null, code: '' }));
        } catch (err) {
          setSearch((s) => ({ ...s, error: err.message || String(err) }));
        }
      }

      // Google 拒绝旧令牌时清掉本地缓存，让「获取授权链接」按钮重新出现，而不是反复报同一个错。
      function dropGscTokenIfAuthError(data) {
        const code = data && data.status !== 'ok' && data.error && data.error.code;
        if (code === 'reauth-required' || code === 'unauthorized' || code === 'invalid-grant') {
          setGscToken({});
          lsSet(LS_GSC, {});
          return true;
        }
        return false;
      }

      async function runSearchData() {
        const raw = String(searchUrl || input || '').trim();
        const { url, error: urlError } = normalizeUrl(raw);
        if (urlError) {
          setSearch((s) => ({ ...s, error: urlError }));
          return;
        }
        if (search.provider === 'gsc') {
          const clientId = String(settings.gscClientId || '').trim();
          const clientSecret = String(settings.gscClientSecret || '').trim();
          const token = gscToken || {};
          if (!token.accessToken && !token.refreshToken) {
            setSearch((s) => ({ ...s, error: '需要先完成 Google 授权（点「获取授权链接」）。' }));
            return;
          }
          const prevSnap = search.result && search.result.status === 'ok' ? search.result : null;
          setSearch((s) => ({ ...s, loading: true, result: null, error: null, needReauth: false }));
          try {
            const data = await postJson('/seo-workbench/api/gsc/search', {
              url,
              clientId,
              clientSecret,
              accessToken: token.accessToken,
              refreshToken: token.refreshToken,
              expiresAt: token.expiresAt,
              days: 28,
            });
            if (data.refreshed) {
              const next = { accessToken: data.refreshed.accessToken, refreshToken: data.refreshed.refreshToken || token.refreshToken, expiresAt: data.refreshed.expiresAt };
              setGscToken(next);
              lsSet(LS_GSC, next);
            }
            if (data.status !== 'ok') {
              const needsAuth = dropGscTokenIfAuthError(data);
              setSearch((s) => ({ ...s, loading: false, result: null, needReauth: needsAuth, error: mapSearchError(data.error) }));
            } else {
              setSearch((s) => ({ ...s, loading: false, result: data, prev: prevSnap }));
              const entryId = reportEntryId(report);
              if (entryId) patchHistory(entryId, { search: { provider: 'gsc', result: data, prev: prevSnap } });
            }
          } catch (err) {
            setSearch((s) => ({ ...s, loading: false, result: null, error: err.message || String(err) }));
          }
          return;
        }
        const prevSnap = search.result && search.result.status === 'ok' ? search.result : null;
        setSearch((s) => ({ ...s, loading: true, result: null, error: null }));
        try {
          const data = await postJson('/seo-workbench/api/bing', { url, apiKey: String(settings.bingApiKey || '').trim() || undefined });
          if (data.status !== 'ok') {
            setSearch((s) => ({ ...s, loading: false, result: null, error: mapSearchError(data.error) }));
          } else {
            setSearch((s) => ({ ...s, loading: false, result: data, prev: prevSnap }));
            const entryId = reportEntryId(report);
            if (entryId) patchHistory(entryId, { search: { provider: 'bing', result: data, prev: prevSnap } });
          }
        } catch (err) {
          setSearch((s) => ({ ...s, loading: false, result: null, error: err.message || String(err) }));
        }
      }

      async function runIndexStatus() {
        const raw = String(report ? report.url : searchUrl || input || '').trim();
        const { url, error: urlError } = normalizeUrl(raw);
        if (urlError) {
          setIndexStatus({ loading: false, error: urlError, data: null });
          return;
        }
        const token = gscToken || {};
        if (!token.accessToken && !token.refreshToken) {
          setIndexStatus({ loading: false, error: '需要先完成 Google 授权（点「搜索数据」里的「获取授权链接」）。', data: null });
          return;
        }
        const clientId = String(settings.gscClientId || '').trim();
        const clientSecret = String(settings.gscClientSecret || '').trim();
        const sampleUrls = [];
        if (report && report.mode === 'site' && Array.isArray(report.pages)) {
          for (const row of report.pages.slice(0, 25)) {
            if (row.url && !row.failed) sampleUrls.push(row.url);
          }
        } else if (report && report.sitemap && Array.isArray(report.sitemap.urls)) {
          sampleUrls.push(...report.sitemap.urls.slice(0, 25));
        }
        if (!sampleUrls.length) sampleUrls.push(url);
        setIndexStatus({ loading: true, error: null, data: null });
        try {
          const [sm, ins] = await Promise.all([
            postJson('/seo-workbench/api/gsc/sitemaps', { url, clientId, clientSecret, accessToken: token.accessToken, refreshToken: token.refreshToken, expiresAt: token.expiresAt }),
            postJson('/seo-workbench/api/gsc/inspect', { url, urls: sampleUrls, clientId, clientSecret, accessToken: token.accessToken, refreshToken: token.refreshToken, expiresAt: token.expiresAt, limit: 25 }),
          ]);
          if (sm.refreshed) {
            const next = { accessToken: sm.refreshed.accessToken, refreshToken: sm.refreshed.refreshToken || token.refreshToken, expiresAt: sm.refreshed.expiresAt };
            setGscToken(next);
            lsSet(LS_GSC, next);
          }
          const firstErr = [sm, ins].find((r) => r.status !== 'ok');
          if (firstErr) {
            dropGscTokenIfAuthError(firstErr);
            setIndexStatus({ loading: false, error: mapSearchError(firstErr.error) + '（重新授权后点「刷新索引状态」）', data: null });
            return;
          }
          const data = { siteUrl: sm.siteUrl || ins.siteUrl, sitemaps: sm.sitemaps || [], results: ins.results || [] };
          setIndexStatus({ loading: false, error: null, data });
          const entryId = reportEntryId(report);
          if (entryId) patchHistory(entryId, { index: data });
        } catch (err) {
          setIndexStatus({ loading: false, error: err.message || String(err), data: null });
        }
      }

      async function runKeywords() {
        if (!report) return;
        setKeywords({ loading: true, error: null, data: null });
        try {
          const searchQueries = search && search.result && search.result.status === 'ok' ? search.result.queries || [] : [];
          const data = await postJson('/seo-workbench/api/keywords', {
            url: report.url,
            maxPages: Number(settings.maxPages) || 50,
            maxDepth: Number(settings.maxDepth) || 5,
            includePattern: (settings.includePattern || '').trim(),
            excludePattern: (settings.excludePattern || '').trim(),
            pathQuotas: settings.pathQuotas || '',
            searchQueries,
          });
          if (data.status !== 'ok') {
            setKeywords({ loading: false, error: (data.error && data.error.message) || '关键词分析失败', data: null });
          } else {
            setKeywords({ loading: false, error: null, data });
            const entryId = reportEntryId(report);
            if (entryId) patchHistory(entryId, { keywords: data });
          }
        } catch (err) {
          setKeywords({ loading: false, error: err.message || String(err), data: null });
        }
      }

      function chatSnapshot() {
        const reportValue = report || null;
        const keywordsOk = keywords && keywords.data && keywords.data.status === 'ok' ? keywords.data : null;
        const searchOk = search && search.result && search.result.status === 'ok' ? { provider: search.provider, result: search.result } : null;
        const pages = Array.isArray(reportValue.pages) ? reportValue.pages : [];
        return {
          report: reportValue
            ? {
                mode: reportValue.mode || 'page',
                score: reportValue.score || null,
                groups: Array.isArray(reportValue.groups) ? reportValue.groups : [],
                issues: (Array.isArray(reportValue.issues) ? reportValue.issues : []).slice(0, 12),
                pages: pages.slice(0, 40).map((p) => ({
                  url: p.url,
                  depth: p.depth,
                  httpStatus: p.httpStatus,
                  words: p.words,
                  error: p.error || null,
                  thin: !!p.thin,
                  missingTitle: !!p.missingTitle,
                  missingDesc: !!p.missingDesc,
                  missingH1: !!p.missingH1,
                  missingCanonical: !!p.missingCanonical,
                  dupTitle: !!p.dupTitle,
                  dupDesc: !!p.dupDesc,
                  orphan: !!p.orphan,
                  noindex: !!p.noindex,
                  failed: !!p.failed,
                })),
              }
            : null,
          deep: deep && deep.status === 'ok' ? deep : null,
          crux: crux && crux.status === 'ok' ? crux : null,
          search: searchOk,
          keywords: keywordsOk,
        };
      }

      async function sendChat(text) {
        const q = String(text || '').trim();
        if (!q || chat.loading) return;
        if (!modelSel) {
          setChat((c) => ({ ...c, error: '请先在上方选择模型' }));
          return;
        }
        const [provider, model] = String(modelSel).split('|');
        const nextMessages = [...chat.messages, { role: 'user', content: q }];
        setChat({ messages: [...nextMessages, { role: 'assistant', content: '' }], loading: true, error: null });
        try {
          const resp = await fetch('/seo-workbench/api/chat', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'same-origin',
            cache: 'no-store',
            body: JSON.stringify({
              model: { provider, model },
              messages: nextMessages.slice(-20),
              url: (report && report.url) || input || undefined,
              context: chatSnapshot(),
            }),
          });
          if (!resp.ok || !resp.body) {
            let data = null;
            try {
              data = await resp.json();
            } catch {
              /* ignore */
            }
            throw new Error((data && data.error && data.error.message) || `对话请求失败（HTTP ${resp.status}）`);
          }
          const reader = resp.body.getReader();
          const decoder = new TextDecoder();
          let buf = '';
          let full = '';
          let failure = null;
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            let idx;
            while ((idx = buf.indexOf('\n\n')) >= 0) {
              const raw = buf.slice(0, idx);
              buf = buf.slice(idx + 2);
              const line = raw.split('\n').find((l) => l.startsWith('data: '));
              if (!line) continue;
              let evt = null;
              try {
                evt = JSON.parse(line.slice(6));
              } catch {
                continue;
              }
              if (evt.type === 'delta' && typeof evt.text === 'string') {
                full += evt.text;
                setChat((c) => {
                  const messages = c.messages.slice();
                  const last = messages.length - 1;
                  if (last >= 0 && messages[last].role === 'assistant') messages[last] = { role: 'assistant', content: full };
                  return { ...c, messages };
                });
              } else if (evt.type === 'error') {
                failure = new Error(evt.message || evt.code || '模型调用失败');
              } else if (evt.type === 'done' && typeof evt.text === 'string' && !full) {
                full = evt.text;
              }
            }
          }
          if (failure) throw failure;
          if (!full.trim()) throw new Error('模型没有返回内容，请换个模型再试');
          setChat((c) => {
            const messages = c.messages.slice();
            const last = messages.length - 1;
            if (last >= 0 && messages[last].role === 'assistant') messages[last] = { role: 'assistant', content: full };
            return { ...c, messages, loading: false, error: null };
          });
        } catch (err) {
          const message = String((err && err.message) || err);
          setChat((c) => {
            const messages = c.messages.slice();
            if (messages.length && messages[messages.length - 1].role === 'assistant' && !messages[messages.length - 1].content) messages.pop();
            return { ...c, messages, loading: false, error: /fetch|network|load failed/i.test(message) ? '无法连接对话服务（可能是请求过大或插件宿主未加载，请刷新页面后重试）' : message };
          });
        }
      }

      function backToList() {
        setReport(null);
        setDeep(null);
        setAdvice({ loading: false, text: '', error: null });
        setCrux(null);
        setKeywords({ loading: false, error: null, data: null });
        setSearch({ provider: 'gsc', url: '', loading: false, result: null, prev: null, error: null, code: '', status: '' });
        setSearchUrl('');
        setIndexStatus({ loading: false, error: null, data: null });
        setTab('issues');
        setError(null);
      }

      function removeHistory(id) {
        setHistory((prev) => prev.filter((x) => x.id !== id));
      }
      function openHistory(entry) {
        setInput(entry.url);
        setMode(entry.mode || 'page');
        setReport(entry.report);
        setDeep(entry.deep || null);
        setCrux(entry.crux || null);
        setKeywords({ loading: false, error: null, data: entry.keywords || null });
        setSearch({
          provider: (entry.search && entry.search.provider) || 'gsc',
          loading: false,
          result: (entry.search && entry.search.result) || null,
          prev: (entry.search && entry.search.prev) || null,
          error: null,
          code: '',
          status: '',
        });
        setSearchUrl(entry.url);
        setIndexStatus({ loading: false, error: null, data: entry.index || null });
        setAdvice({ loading: false, text: (entry.advice && entry.advice.text) || '', error: null });
        setSchema({ loading: false, error: null, data: entry.schema || null });
        setFix({ loading: false, error: null, pages: (entry.fix && entry.fix.pages) || [], text: (entry.fix && entry.fix.text) || '' });
        setTab('issues');
        setOpenIssue(null);
        setOpenGroup(null);
        setError(null);
        writeView({ semrush: null, kwExpand: null });
      }
      function exportMd() {
        if (!report) return;
        downloadText(`seo-report-${domainOf(report.url)}-${new Date().toISOString().slice(0, 10)}.md`, buildMarkdown(report, deep, advice.text, cruxOk, searchOk, keywordsOk, indexStatus && indexStatus.data ? { data: indexStatus.data } : null, { schema: schema && schema.data ? { data: schema.data } : null, fix: fix && (fix.pages || []).length ? fix : null }));
      }
      function copyMd() {
        if (!report) return;
        copyText(buildMarkdown(report, deep, advice.text, cruxOk, searchOk, keywordsOk, indexStatus && indexStatus.data ? { data: indexStatus.data } : null, { schema: schema && schema.data ? { data: schema.data } : null, fix: fix && (fix.pages || []).length ? fix : null }));
        setCopied('md');
        setTimeout(() => setCopied(null), 1500);
      }
      function copyAdvice() {
        if (!advice.text) return;
        copyText(advice.text);
        setCopied('advice');
        setTimeout(() => setCopied(null), 1500);
      }
      const modelOptions = [];
      for (const p of models.providers || []) {
        for (const m of p.models || []) {
          modelOptions.push({ value: `${p.id}|${m.id}`, label: `${p.name} · ${m.name}` });
        }
      }

      const cruxOk = crux && crux.status === 'ok' && crux.data ? crux : null;
      const searchOk = search && search.result && search.result.status === 'ok' ? { result: search.result } : null;
      const keywordsOk = keywords && keywords.data && keywords.data.status === 'ok' ? keywords.data : null;
      const issueCount = report && report.issues ? report.issues.length : 0;
      const isSiteReport = report && report.mode === 'site';
      const historyGroups = (() => {
        const map = new Map();
        for (const entry of history) {
          const key = domainOf(entry.url) || entry.url;
          if (!map.has(key)) map.set(key, { key, entries: [] });
          map.get(key).entries.push(entry);
        }
        return [...map.values()];
      })();
      const tabLabel = (id) => (id === 'issues' ? `问题（${issueCount}）` : id === 'details' ? '检查明细' : id === 'overview' ? (isSiteReport ? '站点概览' : '页面概况') : id === 'diff' ? '对比' : id === 'links' ? '链接修复' : id === 'semrush' ? 'Semrush' : id === 'schema' ? '结构化数据' : id === 'keywords' ? '关键词' : id === 'search' ? '搜索数据' : id === 'index' ? '索引状态' : id === 'perf' ? '性能检测' : id === 'fix' ? 'AI 修复' : id === 'advice' ? 'AI 建议' : '对话');
      // Immediate per-tab feedback: the tab itself carries a spinner while its
      // own task runs, an error mark when it failed, and a check once data has
      // landed — so clicking a tab never leaves you guessing about state.
      const tabState = (id) => {
        if (id === 'schema') return schema.loading ? 'run' : schema.error ? 'err' : schema.data ? 'ok' : null;
        if (id === 'keywords') return keywords.loading ? 'run' : keywords.error ? 'err' : keywords.data ? 'ok' : null;
        if (id === 'search') return search.loading ? 'run' : search.error ? 'err' : search.result ? 'ok' : null;
        if (id === 'index') return indexStatus.loading ? 'run' : indexStatus.error ? 'err' : indexStatus.data ? 'ok' : null;
        if (id === 'perf') {
          if (busy === 'deep' || (crux && crux.loading)) return 'run';
          if ((deep && deep.status === 'error') || (crux && crux.status === 'error')) return 'err';
          if (deep || (crux && crux.status === 'ok')) return 'ok';
          return null;
        }
        if (id === 'fix') return fix.loading ? 'run' : fix.error ? 'err' : (fix.pages || []).length || fix.text ? 'ok' : null;
        if (id === 'advice') return advice.loading ? 'run' : advice.error ? 'err' : advice.text ? 'ok' : null;
        if (id === 'chat') return chat.loading ? 'run' : null;
        return null;
      };
      const runningLabel =
        busy === 'audit'
          ? '分析页面中…'
          : busy === 'site'
            ? '站点体检中…'
            : busy === 'deep'
              ? '深度检测中（本地 Chrome 实测）…'
              : schema.loading
                ? '检测结构化数据…'
                : fix.loading
                  ? '模型生成 AI 修复清单中…'
                  : advice.loading
                    ? '生成 AI 建议中…'
                    : keywords.loading
                      ? '抓取页面、提取关键词…'
                      : search.loading
                        ? '查询搜索数据…'
                        : indexStatus.loading
                          ? '读取索引状态…'
                          : crux && crux.loading
                            ? '获取 CrUX 字段数据…'
                            : null;

      return h(
        'div',
        { className: 'seo-wb-root' },
        h(SettingsPanel, {
          open: settingsOpen,
          saved: settings,
          onClose: () => setSettingsOpen(false),
          onSave: (next) => {
            setSettings({ ...DEFAULT_SETTINGS, ...next });
            setSettingsOpen(false);
            if (next.defaultSite && !input) setInput(next.defaultSite);
          },
        }),

        h(
          'div',
          { className: 'seo-wb-topbar' },
          h(
            'div',
            { className: 'seo-wb-brand' },
            h('div', { className: 'seo-wb-brand-title' }, 'SEO 分析'),
            h('div', { className: 'seo-wb-brand-sub' }, '技术 SEO 体检 · 可抓取性 / 技术基础 / On-Page / 内容质量'),
          ),
          h(
            'div',
            { className: 'seo-wb-top-actions' },
            h(
              'select',
              {
                className: 'seo-wb-select',
                value: modelSel,
                onChange: (e) => setModelSel(e.target.value),
                disabled: !modelOptions.length,
                'aria-label': '选择模型',
                title: '用于 AI 建议的模型',
              },
              h('option', { value: '' }, modelOptions.length ? '选择模型…' : '模型服务不可用'),
              modelOptions.map((o) => h('option', { key: o.value, value: o.value }, o.label)),
            ),
            h(
              'button',
              { type: 'button', className: 'seo-wb-btn seo-wb-btn-ghost', onClick: () => setSettingsOpen(true), 'aria-label': '设置' },
              '⚙ 设置',
            ),
          ),
        ),

        !report ? h(
          'div',
          { className: 'seo-wb-mode', role: 'tablist', 'aria-label': '分析模式' },
          [
            ['page', '单页分析'],
            ['site', '站点体检'],
          ].map(([id, label]) =>
            h(
              'button',
              {
                key: id,
                type: 'button',
                role: 'tab',
                'aria-selected': mode === id,
                className: `seo-wb-mode-btn${mode === id ? ' seo-wb-mode-active' : ''}`,
                onClick: () => setMode(id),
              },
              label,
            ),
          ),
        ) : null,

        !report ? h(
          'div',
          { className: 'seo-wb-analyze' },
          h('input', {
            className: 'seo-wb-input',
            value: input,
            onChange: (e) => setInput(e.target.value),
            onKeyDown: (e) => {
              if (e.key === 'Enter' && !(e.isComposing || (e.nativeEvent && e.nativeEvent.isComposing))) {
                e.preventDefault();
                startAnalyze();
              }
            },
            placeholder: mode === 'site' ? '输入站点域名，例如 example.com（会抓取站内页面）' : '输入域名，例如 example.com',
            maxLength: 2048,
            'aria-label': '要分析的网址',
            spellCheck: false,
          }),
          h(
            'button',
            { type: 'button', className: 'seo-wb-btn seo-wb-btn-primary seo-wb-analyze-btn', onClick: startAnalyze, disabled: !!busy },
            busy === 'audit' ? '分析中…' : busy === 'site' ? '体检中…' : mode === 'site' ? '站点体检' : '分析',
          ),
        ) : null,

        !report ? h(Progress, { progress }) : null,
        h(Spinner, {
          label: busy === 'deep' ? '深度检测中…' : busy === 'advice' ? '正在生成 AI 建议…' : busy === 'audit' ? '分析中…' : busy === 'site' ? '站点体检中…（最多抓取设置里的页数）' : null,
        }),

        error ? h('div', { className: 'seo-wb-error', role: 'alert' }, h('span', { className: 'seo-wb-error-mark' }, '!'), h('span', null, error)) : null,

        report
          ? h(
              'div',
              { className: 'seo-wb-detail' },
              h(
                'div',
                { className: 'seo-wb-detail-head' },
                h('button', { type: 'button', className: 'seo-wb-btn seo-wb-btn-ghost seo-wb-back', onClick: backToList, 'aria-label': '返回分析列表' }, '← 返回列表'),
                h('span', { className: 'seo-wb-detail-hint' }, report.fetchedAt ? '分析于 ' + fmtTime(report.fetchedAt) : '分析详情'),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'seo-wb-btn seo-wb-rerun',
                    onClick: rerunAudit,
                    disabled: busy === 'audit' || busy === 'site',
                    'aria-label': report.mode === 'site' ? '重新体检当前站点' : '重新分析当前页面',
                  },
                  busy === 'site' ? '体检中…' : busy === 'audit' ? '分析中…' : '重新体检',
                ),
              ),
              h(
              'div',
              { className: 'seo-wb-report' },
              h(
                'div',
                { className: 'seo-wb-score-card' },
                h(
                  'div',
                  { className: 'seo-wb-score-main' },
                  h(ScoreRing, { score: report.score ? report.score.total : 0, size: 96 }),
                  h(
                    'div',
                    { className: 'seo-wb-score-meta' },
                    h('div', { className: 'seo-wb-score-domain' }, domainOf(report.url)),
                    h('div', { className: 'seo-wb-score-sub' }, isSiteReport ? `${(report.pages || []).length} 页 · ${fmtTime(report.fetchedAt)} · ${Math.round(report.durationMs || 0)}ms` : `HTTP ${report.page ? report.page.httpStatus : '-'} · ${fmtTime(report.fetchedAt)} · ${Math.round(report.durationMs || 0)}ms`),
                  ),
                ),
                h(GroupBars, { groups: report.groups }),
                h(
                  'div',
                  { className: 'seo-wb-actions' },
                  isSiteReport
                    ? null
                    : h('button', { type: 'button', className: 'seo-wb-btn', onClick: runDeep, disabled: !!busy }, '深度检测（CWV）'),
                  h('button', { type: 'button', className: 'seo-wb-btn', onClick: runAdvice, disabled: !!busy || !modelSel }, 'AI 建议'),
                  h('button', { type: 'button', className: 'seo-wb-btn', onClick: exportMd }, '导出 .md'),
                  h('button', { type: 'button', className: 'seo-wb-btn', onClick: copyMd }, copied === 'md' ? '已复制 ✓' : '复制'),
                ),
              ),
              h(
                'div',
                { className: 'seo-wb-tabs', role: 'tablist' },
                (isSiteReport ? ['overview', 'diff', 'links', 'issues', 'chat', 'details', 'schema', 'keywords', 'search', 'index', 'semrush', 'perf', 'fix', 'advice'] : ['issues', 'chat', 'details', 'schema', 'overview', 'diff', 'links', 'search', 'index', 'semrush', 'perf', 'fix', 'advice']).map((id) => {
                  const st = tabState(id);
                  return h(
                    'button',
                    {
                      key: id,
                      type: 'button',
                      role: 'tab',
                      'aria-selected': tab === id,
                      className: `seo-wb-tab${tab === id ? ' seo-wb-tab-active' : ''}`,
                      onClick: (e) => {
                        setTab(id);
                        if (e.currentTarget && e.currentTarget.scrollIntoView) e.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' });
                      },
                      title: st === 'run' ? '任务进行中…' : st === 'err' ? '上次运行出错，见面板内提示' : undefined,
                    },
                    st ? h('span', { className: `seo-wb-tab-dot seo-wb-tab-dot-${st}`, 'aria-hidden': true }) : null,
                    h('span', { className: 'seo-wb-tab-text' }, tabLabel(id)),
                  );
                }),
              ),
              runningLabel
                ? h(
                    'div',
                    { className: 'seo-wb-taskline', role: 'status', 'aria-live': 'polite' },
                    h('span', { className: 'seo-wb-taskline-dot', 'aria-hidden': true }),
                    h('span', null, runningLabel),
                  )
                : null,
              tab === 'issues'
                ? h(IssuesSection, { issues: report.issues, openIssue, setOpenIssue })
                : tab === 'details'
                  ? h(DetailsSection, { groups: report.groups, openGroup, setOpenGroup })
                  : tab === 'schema'
                    ? h(SchemaPanel, { schema, onRun: runSchema, modelReady: !!modelSel, modelSel, report })
                    : tab === 'overview'
                      ? (isSiteReport ? h(SiteOverviewSection, { report }) : h(OverviewSection, { report }))
                      : tab === 'diff'
                        ? h(CompareSection, { report, deep, history })
                        : tab === 'links'
                          ? h(LinkFixPanel, { report })
                          : tab === 'semrush'
                            ? h(SemrushPanel, { report, modelReady: !!modelSel, modelSel })
                            : tab === 'keywords'
                      ? h(KeywordsSection, { keywords, onRun: runKeywords, report, modelReady: !!modelSel, modelSel })
                      : tab === 'search'
                        ? h(SearchPanel, {
                            provider: search.provider,
                            url: searchUrl,
                            onProvider: (p) => setSearch((s) => ({ ...s, provider: p, result: null, prev: null, error: null, needReauth: false })),
                            onUrl: setSearchUrl,
                            loading: search.loading,
                            result: search.result,
                            prev: search.prev,
                            error: search.error,
                            code: search.code,
                            onCode: (v) => setSearch((s) => ({ ...s, code: v })),
                            status: search.status,
                            gscAuthorized: !!(gscToken && gscToken.refreshToken),
                            onAuth: requestGscAuth,
                            onExchange: finishGscAuth,
                            onSearch: runSearchData,
                            needReauth: !!search.needReauth,
                            onReauth: requestGscAuth,
                          })
                        : tab === 'index'
                          ? h(IndexStatusPanel, { status: indexStatus, onRun: runIndexStatus })
                          : tab === 'chat'
                            ? h(ChatPanel, { chat, modelReady: !!modelSel, onSend: sendChat, onClear: () => setChat({ messages: [], loading: false, error: null }) })
                            : tab === 'perf'
                            ? h(
                                'div',
                                { className: 'seo-wb-perf' },
                                isSiteReport
                                  ? null
                                  : busy === 'deep'
                                    ? h(Spinner, { label: '深度检测中（本地 Chrome 实测）…' })
                                    : h(DeepSection, { deep }),
                                isSiteReport || busy === 'deep' || deep ? null : h('div', { className: 'seo-wb-empty' }, '还没有性能数据 · 点上方「深度检测（CWV）」'),
                                h(CruxCard, { crux, onRun: runCruxField }),
                              )
                            : tab === 'fix'
                            ? h(FixPlanPanel, { fix, onRun: runFixPlan, modelReady: !!modelSel, report })
                            : h(
                              'div',
                              { className: 'seo-wb-advice' },
                        advice.loading ? h(Spinner, { label: '模型思考中…' }) : null,
                        advice.error ? h('div', { className: 'seo-wb-error', role: 'alert' }, advice.error) : null,
                        advice.text
                          ? h(
                              'div',
                              { className: 'seo-wb-advice-text' },
                              h(
                                'div',
                                { className: 'seo-wb-advice-tools' },
                                h('button', { type: 'button', className: 'seo-wb-btn', onClick: copyAdvice }, copied === 'advice' ? '已复制 ✓' : '复制'),
                              ),
                              h(Markdown, { text: advice.text, className: 'seo-wb-advice-pre' }),
                            )
                          : !advice.loading && !advice.error
                            ? h('div', { className: 'seo-wb-empty' }, '点「AI 建议」用选中的模型生成修复清单')
                            : null,
                      ),
              (report.notes || []).length
                ? h(
                    'div',
                    { className: 'seo-wb-notes' },
                    h('div', { className: 'seo-wb-section-title' }, '备注'),
                    (report.notes || []).map((n, idx) => h('div', { key: idx, className: 'seo-wb-note' }, `· ${n}`)),
                  )
                : null,
              ),
            )
          : !busy
            ? h('div', { className: 'seo-wb-empty seo-wb-empty-hero' }, mode === 'site' ? '输入站点域名，点击「站点体检」：自动抓取站内页面，检查重复标题/描述、薄内容、孤儿页、死链，并给出整站评分' : '输入网址，点击「分析」，查看可抓取性、技术基础、On-Page 与内容质量评分')
            : null,

        !report ? h(
          'div',
          { className: 'seo-wb-panel seo-wb-history-panel' },
            h(
              'div',
              { className: 'seo-wb-panel-head' },
              h('div', { className: 'seo-wb-section-title' }, '分析历史'),
              history.length ? h('button', { type: 'button', className: 'seo-wb-btn seo-wb-btn-mini', onClick: () => setHistory([]) }, '清空') : null,
              h(
                'button',
                {
                  type: 'button',
                  className: 'seo-wb-btn seo-wb-btn-mini seo-wb-collapse',
                  onClick: () => setHistoryOpen((v) => !v),
                  'aria-expanded': historyOpen,
                  'aria-label': historyOpen ? '收起分析历史' : '展开分析历史',
                },
                historyOpen ? '收起 ▾' : '展开 ▸',
              ),
            ),
            historyOpen
              ? history.length
                ? h(
                    'div',
                    { className: 'seo-wb-history-list' },
                    historyGroups.map((group) =>
                      h(
                        'div',
                        { key: group.key, className: 'seo-wb-project' },
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'seo-wb-project-head',
                            onClick: () => toggleProject(group.key),
                            'aria-expanded': !collapsedProjects.has(group.key),
                          },
                          h('span', { className: 'seo-wb-project-chevron' }, collapsedProjects.has(group.key) ? '▸' : '▾'),
                          h('span', { className: 'seo-wb-project-name' }, group.key),
                          h('span', { className: 'seo-wb-project-count' }, `${group.entries.length} 条`),
                        ),
                        collapsedProjects.has(group.key)
                          ? null
                          : h(
                              'div',
                              { className: 'seo-wb-project-entries' },
                              group.entries.map((entry) =>
                                h(
                                  'div',
                                  { key: entry.id, className: 'seo-wb-history-row' },
                                  h(
                                    'button',
                                    { type: 'button', className: 'seo-wb-history-main', onClick: () => openHistory(entry) },
                                    h('span', { className: 'seo-wb-history-domain' }, domainOf(entry.url)),
                                    h('span', { className: 'seo-wb-history-time' }, fmtTime(entry.fetchedAt)),
                                    entry.mode === 'site'
                                      ? h('span', { className: 'seo-wb-history-badge seo-wb-badge-site', title: '站点体检报告' }, '站点')
                                      : null,
                                    entry.deep && entry.deep.status === 'ok'
                                      ? h('span', { className: 'seo-wb-history-badge seo-wb-badge-deep', title: '已保存深度检测（CWV）结果' }, '深度')
                                      : null,
                                    entry.advice && entry.advice.text
                                      ? h('span', { className: 'seo-wb-history-badge seo-wb-badge-advice', title: '已保存 AI 建议' }, 'AI')
                                      : null,
                                    entry.crux && entry.crux.status === 'ok' && entry.crux.data && entry.crux.data.hasData
                                      ? h('span', { className: 'seo-wb-history-badge seo-wb-badge-crux', title: '已保存字段数据（CrUX）' }, '字段')
                                      : null,
                                    entry.search && entry.search.result
                                      ? h('span', { className: 'seo-wb-history-badge seo-wb-badge-search', title: '已保存搜索数据' }, '搜索')
                                      : null,
                                    entry.keywords && entry.keywords.status === 'ok'
                                      ? h('span', { className: 'seo-wb-history-badge seo-wb-badge-keywords', title: '已保存关键词分析' }, '关键词')
                                      : null,
                                    entry.index
                                      ? h('span', { className: 'seo-wb-history-badge seo-wb-badge-index', title: '已保存索引状态（GSC）' }, '索引')
                                      : null,
                                  ),
                                  entry.score !== undefined && entry.score !== null
                                    ? h('span', { className: `seo-wb-score-chip seo-wb-score-chip-${scoreColor(entry.score)}` }, String(Math.round(entry.score)))
                                    : null,
                                  h(
                                    'button',
                                    { type: 'button', className: 'seo-wb-history-del', onClick: () => removeHistory(entry.id), 'aria-label': `删除 ${entry.url}` },
                                    '✕',
                                  ),
                                ),
                              ),
                            ),
                      ),
                    ),
                  )
                : h('div', { className: 'seo-wb-empty' }, '还没有分析记录 — 输入网址开始第一次分析')
              : null,
          ) : null,
      );
    }

    // ----------------------------------------------------------------- CSS

    const CSS = `
.seo-wb-root { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: calc(20px + var(--dsh-frame-top-clearance, 0px)) 24px 48px; max-width: 900px; width: 100%; margin: 0 auto; box-sizing: border-box; color: var(--dsw-alias-label-primary); font-family: inherit; }
.seo-wb-root * { box-sizing: border-box; }
.seo-wb-topbar { display: flex; align-items: center; gap: 12px; margin-bottom: 16px; }
.seo-wb-brand { min-width: 0; }
.seo-wb-brand-title { font-size: 18px; font-weight: 700; line-height: 1.3; }
.seo-wb-brand-sub { font-size: 12px; color: var(--dsw-alias-label-secondary); margin-top: 2px; }
.seo-wb-top-actions { margin-left: auto; display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
.seo-wb-select { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; padding: 6px 8px; font-size: 13px; max-width: 220px; }
.seo-wb-select:disabled { opacity: .6; }
.seo-wb-btn { border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); border-radius: 8px; padding: 7px 12px; font-size: 13px; font-weight: 500; cursor: pointer; font-family: inherit; transition: border-color .15s, background .15s; }
.seo-wb-btn:hover:not(:disabled) { border-color: var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); }
.seo-wb-btn:disabled { opacity: .55; cursor: not-allowed; }
.seo-wb-btn-primary { background: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); color: #fff; font-weight: 600; }
.seo-wb-btn-primary:hover:not(:disabled) { background: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); filter: brightness(1.08); }
.seo-wb-btn-ghost { background: transparent; }
.seo-wb-btn-mini { padding: 3px 8px; font-size: 12px; }
.seo-wb-btn:focus-visible, .seo-wb-tab:focus-visible, .seo-wb-history-main:focus-visible, .seo-wb-issue-head:focus-visible, .seo-wb-group-head:focus-visible, .seo-wb-input:focus-visible, .seo-wb-history-del:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.seo-wb-analyze { display: flex; gap: 10px; margin-top: 4px; }
.seo-wb-input { flex: 1; min-width: 0; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; padding: 10px 14px; font-size: 14px; font-family: inherit; }
.seo-wb-input::placeholder { color: var(--dsw-alias-label-secondary); }
.seo-wb-input:focus { border-color: var(--dsw-alias-brand-primary); outline: none; }
.seo-wb-analyze-btn { padding: 10px 22px; font-size: 14px; border-radius: 10px; }
.seo-wb-progress { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 14px; }
.seo-wb-step { font-size: 12px; padding: 4px 10px; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l1); color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-2); }
.seo-wb-step-active { color: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); background: transparent; }
.seo-wb-step-done { color: var(--dsw-alias-state-success-primary); border-color: var(--dsw-alias-state-success-primary); }
.seo-wb-spinner-row { display: flex; align-items: center; gap: 8px; margin-top: 10px; font-size: 13px; color: var(--dsw-alias-label-secondary); }
.seo-wb-spinner { width: 14px; height: 14px; border-radius: 50%; border: 2px solid var(--dsw-alias-border-l2); border-top-color: var(--dsw-alias-brand-primary); animation: seo-wb-spin .7s linear infinite; display: inline-block; }
@keyframes seo-wb-spin { to { transform: rotate(360deg); } }
.seo-wb-error { display: flex; align-items: flex-start; gap: 8px; margin-top: 14px; padding: 10px 14px; border-radius: 10px; background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-state-error-primary); color: var(--dsw-alias-state-error-primary); font-size: 13px; line-height: 1.5; }
.seo-wb-error-mark { font-weight: 800; }
.seo-wb-report { margin-top: 16px; }
.seo-wb-score-card { background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l1); border-radius: 14px; padding: 18px; }
.seo-wb-score-main { display: flex; align-items: center; gap: 16px; }
.seo-wb-ring { color: var(--dsw-alias-brand-primary); flex-shrink: 0; }
.seo-wb-ring-ok { color: var(--dsw-alias-state-success-primary); }
.seo-wb-ring-warn { color: var(--dsw-alias-state-warn-primary); }
.seo-wb-ring-bad { color: var(--dsw-alias-state-error-primary); }
.seo-wb-score-meta { min-width: 0; }
.seo-wb-score-domain { font-size: 16px; font-weight: 600; overflow-wrap: anywhere; }
.seo-wb-score-sub { font-size: 12px; color: var(--dsw-alias-label-secondary); margin-top: 4px; }
.seo-wb-group-bars { margin-top: 14px; display: flex; flex-direction: column; gap: 8px; }
.seo-wb-group-row { display: flex; align-items: center; gap: 10px; }
.seo-wb-group-label { min-width: 64px; flex-shrink: 0; font-size: 13px; color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.seo-wb-group-track { flex: 1; height: 8px; background: var(--dsw-alias-border-l1); border-radius: 999px; overflow: hidden; }
.seo-wb-group-fill { display: block; height: 100%; border-radius: 999px; transition: width .4s ease; }
.seo-wb-fill-ok { background: var(--dsw-alias-state-success-primary); }
.seo-wb-fill-warn { background: var(--dsw-alias-state-warn-primary); }
.seo-wb-fill-bad { background: var(--dsw-alias-state-error-primary); }
.seo-wb-group-value { min-width: 30px; text-align: right; font-size: 13px; font-weight: 600; }
.seo-wb-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 14px; padding-top: 14px; border-top: 1px solid var(--dsw-alias-border-l1); }
.seo-wb-tabs { display: flex; flex-wrap: nowrap; gap: 2px; margin-top: 16px; border-bottom: 1px solid var(--dsw-alias-border-l1); overflow-x: auto; overscroll-behavior-x: contain; scrollbar-width: thin; scrollbar-color: var(--dsw-alias-border-l1) transparent; -webkit-overflow-scrolling: touch; }
.seo-wb-tabs::-webkit-scrollbar { height: 5px; }
.seo-wb-tabs::-webkit-scrollbar-thumb { background: var(--dsw-alias-border-l1); border-radius: 3px; }
.seo-wb-tabs::-webkit-scrollbar-track { background: transparent; }
.seo-wb-tab { flex: 0 0 auto; display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; border: 0; background: none; font-family: inherit; font-size: 13px; color: var(--dsw-alias-label-secondary); padding: 8px 11px; border-radius: 8px 8px 0 0; cursor: pointer; border-bottom: 2px solid transparent; }
.seo-wb-tab:hover { background: var(--dsw-alias-bg-layer-2); }
.seo-wb-tab-active { color: var(--dsw-alias-label-primary); font-weight: 600; border-bottom-color: var(--dsw-alias-brand-primary); }
.seo-wb-tab-dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; }
.seo-wb-tab-dot-run { border: 2px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 30%, transparent); border-top-color: var(--dsw-alias-brand-primary); animation: seo-wb-spin .9s linear infinite; }
.seo-wb-tab-dot-err { background: var(--dsw-alias-state-error-primary); }
.seo-wb-tab-dot-ok { background: var(--dsw-alias-state-success-primary); opacity: .7; }
.seo-wb-taskline { display: flex; align-items: center; gap: 8px; margin-top: 10px; font-size: 12.5px; color: var(--dsw-alias-label-secondary); }
.seo-wb-taskline-dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; border: 2px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 30%, transparent); border-top-color: var(--dsw-alias-brand-primary); animation: seo-wb-spin .9s linear infinite; }
.seo-wb-project { border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; overflow: hidden; }
.seo-wb-project + .seo-wb-project { margin-top: 8px; }
.seo-wb-project-head { width: 100%; display: flex; align-items: center; gap: 8px; padding: 9px 12px; border: 0; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); font-family: inherit; font-size: 13px; font-weight: 600; cursor: pointer; text-align: left; }
.seo-wb-project-head:hover { background: var(--dsw-alias-bg-layer-1); }
.seo-wb-project-chevron { color: var(--dsw-alias-label-secondary); font-size: 11px; width: 12px; flex-shrink: 0; }
.seo-wb-project-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.seo-wb-project-count { color: var(--dsw-alias-label-secondary); font-weight: 400; font-size: 12px; }
.seo-wb-project-entries { border-top: 1px solid var(--dsw-alias-border-l1); }
.seo-wb-perf { display: flex; flex-direction: column; gap: 16px; margin-top: 16px; }
.seo-wb-detail-head { display: flex; align-items: center; gap: 10px; margin-bottom: 4px; }
.seo-wb-back { display: inline-flex; align-items: center; gap: 4px; }
.seo-wb-detail-hint { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.seo-wb-rerun { margin-left: auto; flex: 0 0 auto; }
.seo-wb-rerun[disabled] { opacity: .6; cursor: default; }
.seo-wb-detail-hint { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.seo-wb-issues, .seo-wb-details { display: flex; flex-direction: column; gap: 8px; margin-top: 12px; }
.seo-wb-issue, .seo-wb-group { background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; overflow: hidden; }
.seo-wb-issue-head, .seo-wb-group-head { display: flex; align-items: center; gap: 10px; padding: 11px 14px; cursor: pointer; user-select: none; }
.seo-wb-issue-head:hover, .seo-wb-group-head:hover { background: var(--dsw-alias-bg-layer-2); }
.seo-wb-issue-title { flex: 1; min-width: 0; font-size: 14px; font-weight: 500; overflow-wrap: anywhere; }
.seo-wb-group-title { flex: 1; min-width: 0; font-size: 14px; font-weight: 600; }
.seo-wb-sev { font-size: 11px; padding: 2px 8px; border-radius: 999px; border: 1px solid transparent; flex-shrink: 0; }
.seo-wb-sev-critical, .seo-wb-sev-high { color: var(--dsw-alias-state-error-primary); border-color: var(--dsw-alias-state-error-primary); }
.seo-wb-sev-medium { color: var(--dsw-alias-state-warn-primary); border-color: var(--dsw-alias-state-warn-primary); }
.seo-wb-sev-low { color: var(--dsw-alias-state-idle-primary); border-color: var(--dsw-alias-border-l2); }
.seo-wb-issue-body { padding: 0 14px 12px; display: flex; flex-direction: column; gap: 8px; }
.seo-wb-counts { display: flex; gap: 6px; flex-shrink: 0; }
.seo-wb-count { font-size: 12px; padding: 1px 8px; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l1); }
.seo-wb-count-fail { color: var(--dsw-alias-state-error-primary); border-color: var(--dsw-alias-state-error-primary); }
.seo-wb-count-warn { color: var(--dsw-alias-state-warn-primary); border-color: var(--dsw-alias-state-warn-primary); }
.seo-wb-count-pass { color: var(--dsw-alias-state-success-primary); border-color: var(--dsw-alias-state-success-primary); }
.seo-wb-check-list { display: flex; flex-direction: column; gap: 4px; padding: 0 14px 12px; }
.seo-wb-check { display: flex; gap: 8px; padding: 6px 0; }
.seo-wb-check-mark { width: 18px; text-align: center; flex-shrink: 0; font-weight: 700; }
.seo-wb-check-pass .seo-wb-check-mark { color: var(--dsw-alias-state-success-primary); }
.seo-wb-check-warn .seo-wb-check-mark { color: var(--dsw-alias-state-warn-primary); }
.seo-wb-check-fail .seo-wb-check-mark { color: var(--dsw-alias-state-error-primary); }
.seo-wb-check-info .seo-wb-check-mark { color: var(--dsw-alias-label-secondary); }
.seo-wb-check-text { min-width: 0; }
.seo-wb-check-label { font-size: 13px; font-weight: 500; }
.seo-wb-check-detail { font-size: 12px; color: var(--dsw-alias-label-secondary); margin-top: 2px; overflow-wrap: anywhere; }
.seo-wb-overview { display: grid; grid-template-columns: 1fr; gap: 0; margin-top: 12px; }
.seo-wb-kv { display: grid; grid-template-columns: 110px 1fr; gap: 8px; padding: 7px 4px; border-bottom: 1px solid var(--dsw-alias-border-l1); margin: 0; font-size: 13px; }
.seo-wb-kv dt { color: var(--dsw-alias-label-secondary); }
.seo-wb-kv dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
.seo-wb-mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
.seo-wb-deep { margin-top: 16px; background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l1); border-radius: 14px; padding: 16px 18px; display: flex; flex-direction: column; gap: 12px; }
.seo-wb-deep-error { margin-top: 16px; padding: 12px 14px; border-radius: 10px; border: 1px solid var(--dsw-alias-state-warn-primary); color: var(--dsw-alias-state-warn-primary); font-size: 13px; line-height: 1.6; background: var(--dsw-alias-bg-layer-1); }
.seo-wb-section-title { font-size: 14px; font-weight: 600; }
.seo-wb-cwv-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(110px, 1fr)); gap: 8px; }
.seo-wb-cwv { border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; padding: 10px 12px; background: var(--dsw-alias-bg-base); }
.seo-wb-cwv-label { font-size: 11px; color: var(--dsw-alias-label-secondary); }
.seo-wb-cwv-value { font-size: 18px; font-weight: 700; margin-top: 2px; }
.seo-wb-cwv-ok .seo-wb-cwv-value { color: var(--dsw-alias-state-success-primary); }
.seo-wb-cwv-warn .seo-wb-cwv-value { color: var(--dsw-alias-state-warn-primary); }
.seo-wb-cwv-bad .seo-wb-cwv-value { color: var(--dsw-alias-state-error-primary); }
.seo-wb-cat-bars { display: flex; flex-direction: column; gap: 8px; }
.seo-wb-cat-row { display: flex; align-items: center; gap: 10px; }
.seo-wb-lh { display: flex; flex-direction: column; gap: 8px; }
.seo-wb-lh-title { font-size: 13px; font-weight: 600; }
.seo-wb-lh-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.seo-wb-chip { font-size: 12px; padding: 3px 10px; border-radius: 999px; background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l1); color: var(--dsw-alias-label-primary); }
.seo-wb-advice { margin-top: 12px; }
.seo-wb-advice-text { display: flex; flex-direction: column; gap: 8px; }
.seo-wb-advice-tools { display: flex; justify-content: flex-end; }
.seo-wb-advice-pre { white-space: pre-wrap; overflow-wrap: anywhere; font-family: inherit; font-size: 13px; line-height: 1.7; background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; padding: 14px 16px; margin: 0; color: var(--dsw-alias-label-primary); }
.seo-wb-advice-loading { color: var(--dsw-alias-label-secondary); font-size: 13px; }
.seo-wb-notes { margin-top: 16px; background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; padding: 12px 14px; display: flex; flex-direction: column; gap: 6px; }
.seo-wb-note { font-size: 13px; color: var(--dsw-alias-label-secondary); line-height: 1.5; }
.seo-wb-empty { margin-top: 12px; padding: 18px; border: 1px dashed var(--dsw-alias-border-l1); border-radius: 10px; color: var(--dsw-alias-label-secondary); font-size: 13px; text-align: center; }
.seo-wb-empty-hero { padding: 32px 18px; font-size: 14px; }
.seo-wb-history-panel { margin-top: 24px; }
.seo-wb-search-panel + .seo-wb-search-panel { margin-top: 14px; }
.seo-wb-badge-index { color: var(--dsw-alias-state-warn-primary); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent); }
.seo-wb-panel { background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l1); border-radius: 12px; padding: 12px 14px; min-width: 0; }
.seo-wb-panel-head { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; }
.seo-wb-collapse { margin-left: auto; }
.seo-wb-deep-hint { margin-top: 8px; font-size: 12px; line-height: 1.6; color: var(--dsw-alias-label-secondary); }
.seo-wb-history-list { display: flex; flex-direction: column; gap: 6px; }
.seo-wb-history-row { display: flex; align-items: center; gap: 10px; background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; padding: 8px 12px; }
.seo-wb-history-row:hover { border-color: var(--dsw-alias-border-l2); }
.seo-wb-history-main { flex: 1; min-width: 0; display: flex; align-items: center; gap: 10px; border: 0; background: none; font-family: inherit; cursor: pointer; color: var(--dsw-alias-label-primary); padding: 2px 0; text-align: left; }
.seo-wb-history-domain { font-size: 14px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.seo-wb-history-time { font-size: 12px; color: var(--dsw-alias-label-secondary); flex-shrink: 0; }
.seo-wb-history-badge { font-size: 11px; line-height: 1; padding: 3px 6px; border-radius: 6px; flex-shrink: 0; }
.seo-wb-badge-deep { color: var(--dsw-alias-state-success-primary); background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 12%, transparent); }
.seo-wb-badge-advice { color: var(--dsw-alias-brand-primary); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent); }
.seo-wb-score-chip { font-size: 12px; font-weight: 700; padding: 2px 10px; border-radius: 999px; border: 1px solid; flex-shrink: 0; }
.seo-wb-score-chip-ok { color: var(--dsw-alias-state-success-primary); border-color: var(--dsw-alias-state-success-primary); }
.seo-wb-score-chip-warn { color: var(--dsw-alias-state-warn-primary); border-color: var(--dsw-alias-state-warn-primary); }
.seo-wb-score-chip-bad { color: var(--dsw-alias-state-error-primary); border-color: var(--dsw-alias-state-error-primary); }
.seo-wb-history-del { border: 0; background: none; color: var(--dsw-alias-label-secondary); cursor: pointer; font-size: 12px; padding: 4px 6px; border-radius: 6px; flex-shrink: 0; }
.seo-wb-history-del:hover { color: var(--dsw-alias-state-error-primary); background: var(--dsw-alias-bg-layer-2); }
.seo-wb-overlay { position: fixed; inset: 0; background: rgba(0, 0, 0, .45); z-index: 999; display: flex; align-items: center; justify-content: center; }
.seo-wb-settings { background: var(--dsw-alias-bg-base); border: 1px solid var(--dsw-alias-border-l1); border-radius: 14px; padding: 20px; width: 380px; max-width: 92vw; display: flex; flex-direction: column; gap: 12px; max-height: 78vh; overflow-y: auto; }
.seo-wb-settings-title { font-size: 16px; font-weight: 700; }
.seo-wb-field { display: flex; flex-direction: column; gap: 4px; }
.seo-wb-field-label { font-size: 13px; font-weight: 600; }
.seo-wb-field input { background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; padding: 8px 10px; font-size: 13px; font-family: inherit; }
.seo-wb-field input:focus { border-color: var(--dsw-alias-brand-primary); outline: none; }
.seo-wb-field textarea { background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; padding: 8px 10px; font-size: 13px; font-family: inherit; resize: vertical; min-height: 64px; }
.seo-wb-field textarea:focus { border-color: var(--dsw-alias-brand-primary); outline: none; }
.seo-wb-settings-section { margin-top: 6px; }
.seo-wb-settings-section-title { font-size: 13px; font-weight: 600; color: var(--dsw-alias-brand-primary); border-bottom: 1px solid var(--dsw-alias-border-l1); padding-bottom: 4px; margin: 14px 0 6px; }
.seo-wb-settings-section-hint { font-size: 11px; color: var(--dsw-alias-label-secondary); margin-bottom: 8px; }
.seo-wb-field-hint { font-size: 11px; color: var(--dsw-alias-label-secondary); }
.seo-wb-settings-actions { display: flex; gap: 8px; margin-top: 6px; }
.seo-wb-settings-actions .seo-wb-btn-primary { margin-right: auto; }
.seo-wb-issue-pages { margin-top: 10px; border-top: 1px dashed var(--dsw-alias-border-l1); padding-top: 8px; }
.seo-wb-issue-pages-title { font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-primary); margin-bottom: 6px; }
.seo-wb-issue-page { display: flex; flex-wrap: wrap; gap: 4px 10px; padding: 3px 0; font-size: 12px; line-height: 1.5; }
.seo-wb-issue-page-url { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--dsw-alias-label-primary); word-break: break-all; }
.seo-wb-issue-page-detail { color: var(--dsw-alias-label-secondary); flex: 1 1 auto; min-width: 120px; word-break: break-word; }
.seo-wb-mode { display: inline-flex; gap: 2px; margin-bottom: 10px; background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l1); border-radius: 9px; padding: 2px; }
.seo-wb-mode-btn { border: 0; background: none; font-family: inherit; font-size: 13px; color: var(--dsw-alias-label-secondary); padding: 5px 14px; border-radius: 7px; cursor: pointer; }
.seo-wb-mode-btn:hover { color: var(--dsw-alias-label-primary); }
.seo-wb-mode-active { background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font-weight: 600; box-shadow: 0 1px 2px rgba(0,0,0,.08); }
.seo-wb-mode-btn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.seo-wb-site { display: flex; flex-direction: column; gap: 14px; margin-top: 12px; }
.seo-wb-stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(92px, 1fr)); gap: 8px; }
.seo-wb-stat { border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; padding: 10px 12px; background: var(--dsw-alias-bg-layer-1); }
.seo-wb-stat-label { font-size: 11px; color: var(--dsw-alias-label-secondary); }
.seo-wb-stat-value { font-size: 20px; font-weight: 700; margin-top: 2px; }
.seo-wb-pages { border: 1px solid var(--dsw-alias-border-l1); border-radius: 12px; background: var(--dsw-alias-bg-layer-1); overflow: hidden; }
.seo-wb-pages-head { font-size: 13px; font-weight: 600; padding: 12px 14px 8px; }
.seo-wb-pages-rows { display: flex; flex-direction: column; max-height: 380px; overflow-y: auto; }
.seo-wb-page-row { padding: 8px 14px; border-top: 1px solid var(--dsw-alias-border-l1); }
.seo-wb-page-row:hover { background: var(--dsw-alias-bg-layer-2); }
.seo-wb-page-failed { border-left: 3px solid var(--dsw-alias-state-error-primary); }
.seo-wb-page-main { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.seo-wb-page-url { font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.seo-wb-page-failed .seo-wb-page-url { color: var(--dsw-alias-state-error-primary); }
.seo-wb-page-meta { display: flex; flex-wrap: wrap; gap: 10px; font-size: 11px; color: var(--dsw-alias-label-secondary); }
.seo-wb-page-bad { color: var(--dsw-alias-state-error-primary); font-weight: 600; }
.seo-wb-page-flags { display: flex; flex-wrap: wrap; gap: 4px; }
.seo-wb-badge-site { color: var(--dsw-alias-state-warn-primary); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent); }
.seo-wb-badge-crux { color: var(--dsw-alias-state-success-primary); background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 12%, transparent); }
.seo-wb-badge-search { color: var(--dsw-alias-brand-primary); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent); }
.seo-wb-badge-keywords { color: var(--dsw-alias-state-warn-primary); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent); }
.seo-wb-kw-panel { margin-top: 24px; }
.seo-wb-kw-body { display: flex; flex-direction: column; gap: 14px; }
.seo-wb-kw-stats { display: flex; flex-wrap: wrap; gap: 8px; }
.seo-wb-kw-stat { font-size: 12px; color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; padding: 6px 10px; }
.seo-wb-kw-block { display: flex; flex-direction: column; gap: 8px; }
.seo-wb-kw-lang { display: flex; gap: 8px; flex-wrap: wrap; margin: 4px 0 10px; }
.seo-wb-kw-lang-btn {
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-secondary);
  border-radius: 999px;
  padding: 3px 10px;
  font-size: 12px;
  cursor: pointer;
}
.seo-wb-kw-lang-btn:hover { color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-brand-primary); }
.seo-wb-kw-lang-active {
  color: var(--dsw-alias-brand-primary);
  border-color: var(--dsw-alias-brand-primary);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, transparent);
}
.seo-wb-kw-table { display: flex; flex-direction: column; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; overflow: hidden; }
.seo-wb-kw-row { display: grid; grid-template-columns: minmax(140px, 2fr) 48px 64px 56px 48px 44px minmax(120px, 1.4fr); gap: 8px; padding: 7px 10px; font-size: 12.5px; border-bottom: 1px solid var(--dsw-alias-border-l1); align-items: center; }
.seo-wb-kw-row:last-child { border-bottom: none; }
.seo-wb-kw-head { color: var(--dsw-alias-label-secondary); font-size: 11.5px; background: var(--dsw-alias-bg-layer-1); }
.seo-wb-kw-word { font-weight: 600; color: var(--dsw-alias-label-primary); word-break: break-all; }
.seo-wb-kw-search { color: var(--dsw-alias-state-success-primary); }
.seo-wb-muted { color: var(--dsw-alias-label-secondary); }
.seo-wb-kw-cluster { display: flex; flex-direction: column; gap: 4px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; padding: 8px 10px; }
.seo-wb-kw-cluster-page { font-size: 12px; color: var(--dsw-alias-label-secondary); word-break: break-all; }
.seo-wb-kw-gap { display: flex; gap: 8px; align-items: baseline; justify-content: space-between; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; padding: 6px 10px; }
.seo-wb-search-panel { margin-top: 24px; }
.seo-wb-search-body { display: flex; flex-direction: column; gap: 10px; }
.seo-wb-search-row { display: flex; gap: 8px; }
.seo-wb-input { flex: 1; min-width: 0; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; padding: 8px 10px; font-size: 13px; font-family: inherit; }
.seo-wb-input:focus { border-color: var(--dsw-alias-brand-primary); outline: none; }
.seo-wb-search-auth { display: flex; flex-direction: column; gap: 8px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.seo-wb-search-auth-steps, .seo-wb-search-auth-code { display: flex; gap: 8px; align-items: center; }
.seo-wb-search-auth-ok { font-size: 12px; color: var(--dsw-alias-state-success-primary); }
.seo-wb-search-result { display: flex; flex-direction: column; gap: 12px; }
.seo-wb-search-site { font-size: 12px; color: var(--dsw-alias-label-secondary); word-break: break-all; }
.seo-wb-se-totals { display: flex; gap: 10px; flex-wrap: wrap; }
.seo-wb-se-total { background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; padding: 10px 14px; min-width: 96px; }
.seo-wb-se-total-v { font-size: 18px; font-weight: 700; }
.seo-wb-se-total-l { font-size: 11px; color: var(--dsw-alias-label-secondary); margin-top: 2px; }
.seo-wb-se-block-title { font-size: 13px; font-weight: 600; margin-bottom: 6px; }
.seo-wb-se-table { border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; overflow: hidden; }
.seo-wb-se-row { display: grid; grid-template-columns: minmax(0, 1fr) repeat(4, 64px); gap: 8px; padding: 8px 10px; font-size: 12px; align-items: center; border-top: 1px solid var(--dsw-alias-border-l1); }
.seo-wb-se-row:first-child { border-top: none; }
.seo-wb-se-head { font-weight: 600; color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-2); }
.seo-wb-se-query, .seo-wb-se-page { word-break: break-all; min-width: 0; }
.seo-wb-crux-panel { margin-top: 16px; }
.seo-wb-crux-body { display: flex; flex-direction: column; gap: 8px; }
.seo-wb-crux-note { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.seo-wb-chat { margin-top: 20px; display: flex; flex-direction: column; gap: 10px; }
.seo-wb-chat-compact { margin-top: 24px; }
.seo-wb-chat .seo-wb-panel-head { display: flex; align-items: center; gap: 8px; }
.seo-wb-chat-list { display: flex; flex-direction: column; gap: 8px; max-height: 320px; overflow-y: auto; padding: 2px; }
.seo-wb-chat-row { display: flex; }
.seo-wb-chat-user { justify-content: flex-end; }
.seo-wb-chat-ai { justify-content: flex-start; }
.seo-wb-chat-bubble { max-width: 86%; padding: 8px 12px; border-radius: 10px; font-size: 13px; line-height: 1.55; white-space: pre-wrap; word-break: break-word; }
.seo-wb-chat-user .seo-wb-chat-bubble { background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l1); color: var(--dsw-alias-label-primary); }
.seo-wb-chat-ai .seo-wb-chat-bubble { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, var(--dsw-alias-bg-layer-1)); border: 1px solid var(--dsw-alias-border-l1); color: var(--dsw-alias-label-primary); }
.seo-wb-chat-empty { padding: 16px; color: var(--dsw-alias-label-secondary); font-size: 13px; text-align: center; border: 1px dashed var(--dsw-alias-border-l1); border-radius: 10px; }
.seo-wb-chat-inputrow { display: flex; gap: 8px; align-items: center; }
.seo-wb-chat-inputrow .seo-wb-input { flex: 1; min-width: 0; }
.seo-wb-chat-clear { font-size: 12px; padding: 4px 10px; margin-left: auto; }
.seo-wb-chat-hints { display: flex; flex-wrap: wrap; gap: 8px; }
.seo-wb-chat-hint { font-size: 12px; padding: 5px 10px; border-radius: 999px; background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l1); color: var(--dsw-alias-label-primary); cursor: pointer; }
.seo-wb-chat-hint:hover { border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-brand-primary); }
.seo-wb-chat-error { margin-top: 0; }
.seo-wb-chat-ai-col { display: flex; flex-direction: column; align-items: flex-start; gap: 4px; max-width: 86%; min-width: 0; }
.seo-wb-chat-ai-col .seo-wb-chat-bubble { max-width: 100%; }
.seo-wb-chat-copy { font-size: 11px; line-height: 1; padding: 3px 8px; border-radius: 6px; }
.seo-wb-md { white-space: normal; word-break: break-word; font-size: 13px; line-height: 1.7; color: var(--dsw-alias-label-primary); }
.seo-wb-md > :first-child { margin-top: 0; }
.seo-wb-md > :last-child { margin-bottom: 0; }
.seo-wb-md p { margin: 0 0 8px; }
.seo-wb-md h1, .seo-wb-md h2, .seo-wb-md h3, .seo-wb-md h4, .seo-wb-md h5, .seo-wb-md h6 { margin: 12px 0 6px; font-weight: 600; line-height: 1.35; }
.seo-wb-md h1 { font-size: 18px; }
.seo-wb-md h2 { font-size: 16px; }
.seo-wb-md h3 { font-size: 14.5px; }
.seo-wb-md h4 { font-size: 13.5px; }
.seo-wb-md h5, .seo-wb-md h6 { font-size: 13px; }
.seo-wb-md strong { font-weight: 600; }
.seo-wb-md ul, .seo-wb-md ol { margin: 4px 0 8px; padding-left: 20px; }
.seo-wb-md li { margin: 2px 0; }
.seo-wb-md-task { color: var(--dsw-alias-label-secondary); }
.seo-wb-md-task-on { color: var(--dsw-alias-state-success-primary); }
.seo-wb-md-inline-code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; padding: 1px 5px; border-radius: 4px; background: color-mix(in srgb, var(--dsw-alias-label-secondary) 14%, transparent); }
.seo-wb-md-pre { display: block; margin: 6px 0; padding: 10px 12px; border-radius: 8px; background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l1); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; line-height: 1.6; white-space: pre; overflow-x: auto; }
.seo-wb-md blockquote { margin: 6px 0; padding: 2px 10px; border-left: 3px solid var(--dsw-alias-border-l2); color: var(--dsw-alias-label-secondary); }
.seo-wb-md hr { border: 0; border-top: 1px solid var(--dsw-alias-border-l1); margin: 10px 0; }
.seo-wb-md-table { border-collapse: collapse; margin: 8px 0; font-size: 12.5px; }
.seo-wb-md-table th, .seo-wb-md-table td { border: 1px solid var(--dsw-alias-border-l1); padding: 4px 10px; text-align: left; vertical-align: top; }
.seo-wb-md-table th { background: color-mix(in srgb, var(--dsw-alias-label-secondary) 10%, transparent); font-weight: 600; }
.seo-wb-md a { color: var(--dsw-alias-brand-primary); text-decoration: underline; }
.seo-wb-chat-md, .seo-wb-advice-pre.seo-wb-md { white-space: normal; }
.seo-wb-diff { display: flex; flex-direction: column; gap: 14px; }
.seo-wb-diff-head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.seo-wb-diff-title { font-size: 14px; font-weight: 600; }
.seo-wb-diff-pick { font-size: 12.5px; color: var(--dsw-alias-label-secondary); display: inline-flex; align-items: center; gap: 4px; }
.seo-wb-diff-pick select { font: inherit; font-size: 12.5px; padding: 3px 8px; border-radius: 6px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); color: inherit; max-width: 220px; }
.seo-wb-diff-score { display: flex; flex-direction: column; gap: 4px; }
.seo-wb-diff-score-row { display: flex; align-items: center; gap: 8px; font-size: 13px; padding: 3px 8px; border-radius: 6px; }
.seo-wb-diff-score-total { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 8%, transparent); font-weight: 600; }
.seo-wb-diff-label { flex: 0 0 130px; }
.seo-wb-diff-before { width: 34px; color: var(--dsw-alias-label-secondary); }
.seo-wb-diff-arrow { width: 14px; color: var(--dsw-alias-label-secondary); }
.seo-wb-diff-after { width: 34px; font-weight: 600; }
.seo-wb-delta { font-size: 11.5px; padding: 1px 6px; border-radius: 999px; }
.seo-wb-delta-good { color: var(--dsw-alias-color-success, #2e9e5b); background: color-mix(in srgb, var(--dsw-alias-color-success, #2e9e5b) 12%, transparent); }
.seo-wb-delta-bad { color: var(--dsw-alias-color-danger, #d64545); background: color-mix(in srgb, var(--dsw-alias-color-danger, #d64545) 12%, transparent); }
.seo-wb-delta-flat { color: var(--dsw-alias-label-secondary); background: color-mix(in srgb, var(--dsw-alias-label-secondary) 12%, transparent); }
.seo-wb-diff-issues { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.seo-wb-diff-col { min-width: 0; }
.seo-wb-diff-col h4, .seo-wb-diff-cwv h4, .seo-wb-diff-site h4 { margin: 6px 0 8px; font-size: 13px; }
.seo-wb-diff-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }
.seo-wb-diff-list li { display: flex; align-items: flex-start; gap: 6px; font-size: 12.5px; line-height: 1.45; }
.seo-wb-diff-issue-title { min-width: 0; }
.seo-wb-diff-empty { font-size: 12.5px; color: var(--dsw-alias-label-secondary); }
.seo-wb-delta-good { color: #2e9e5b; background: color-mix(in srgb, #2e9e5b 12%, transparent); }
.seo-wb-delta-bad { color: #d64545; background: color-mix(in srgb, #d64545 12%, transparent); }
.seo-wb-diff-cwv, .seo-wb-diff-site { margin-top: 4px; }
.seo-wb-diff-cwv td, .seo-wb-diff-site td { font-size: 12.5px; }
.seo-wb-schema { display: flex; flex-direction: column; gap: 10px; }
.seo-wb-schema-head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.seo-wb-schema-summary { display: inline-flex; align-items: center; gap: 8px; font-size: 13.5px; }
.seo-wb-schema-types { display: inline-flex; gap: 6px; flex-wrap: wrap; }
.seo-wb-chip-schema { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent); color: var(--dsw-alias-brand-primary); }
.seo-wb-schema-block { border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; padding: 10px 12px; display: flex; flex-direction: column; gap: 8px; background: var(--dsw-alias-bg-layer-1); }
.seo-wb-schema-block-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.seo-wb-schema-block-title { font-weight: 600; font-size: 13px; }
.seo-wb-schema-syntax { font-size: 12.5px; color: var(--dsw-alias-color-danger, #d64545); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; white-space: pre-wrap; word-break: break-word; }
.seo-wb-schema-node { display: flex; flex-direction: column; gap: 4px; padding: 6px 0; border-top: 1px dashed var(--dsw-alias-border-l1); }
.seo-wb-schema-node-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 13px; }
.seo-wb-schema-node-head strong { color: var(--dsw-alias-brand-primary); }
.seo-wb-schema-props { font-size: 12px; color: var(--dsw-alias-label-secondary); word-break: break-all; }
.seo-wb-schema-miss { display: inline-flex; gap: 6px; flex-wrap: wrap; }
.seo-wb-schema-rich { font-size: 12.5px; color: var(--dsw-alias-brand-primary); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 8%, transparent); border-radius: 6px; padding: 5px 8px; }
.seo-wb-schema-warn { font-size: 12.5px; color: var(--dsw-alias-warning, #c98a1b); }
.seo-wb-schema-note { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.seo-wb-schema-note-last { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.seo-wb-schema-rich.is-bad { color: var(--dsw-alias-warning, #c98a1b); background: color-mix(in srgb, var(--dsw-alias-warning, #c98a1b) 10%, transparent); }
.seo-wb-schema-rich-hint { margin-top: 3px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.seo-wb-schema-details { border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; padding: 8px 12px; background: var(--dsw-alias-bg-layer-1); }
.seo-wb-schema-details > summary { cursor: pointer; font-size: 13px; font-weight: 600; }
.seo-wb-schema-pagelist { display: flex; flex-direction: column; gap: 4px; margin-top: 8px; max-height: 320px; overflow: auto; }
.seo-wb-schema-pagelist-item { display: flex; align-items: center; gap: 8px; font-size: 12.5px; }
.seo-wb-schema-pagepath { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; color: var(--dsw-alias-label-primary); word-break: break-all; }
.seo-wb-schema-pagerow { display: flex; flex-direction: column; gap: 4px; padding: 4px 0; border-top: 1px dashed var(--dsw-alias-border-l1); }
.seo-wb-schema-pagetoggle { display: flex; align-items: center; gap: 8px; width: 100%; padding: 4px 0; background: none; border: 0; cursor: pointer; text-align: left; color: inherit; font: inherit; }
.seo-wb-schema-pagetoggle:hover .seo-wb-schema-pagepath { color: var(--dsw-alias-brand-primary); }
.seo-wb-schema-pagetoggle-mark { margin-left: auto; font-size: 12px; color: var(--dsw-alias-label-secondary); flex: 0 0 auto; }
.seo-wb-schema-pagedetail { display: flex; flex-direction: column; gap: 6px; padding: 4px 0 6px 2px; }
.seo-wb-schema-prob { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 12.5px; }
.seo-wb-schema-pagelink { align-self: flex-start; font-size: 12px; color: var(--dsw-alias-brand-primary); text-decoration: none; }
.seo-wb-schema-pagelink:hover { text-decoration: underline; }
.seo-wb-badge { display: inline-block; font-size: 11px; line-height: 1; padding: 3px 7px; border-radius: 999px; }
.seo-wb-badge-ok { color: #2e9e5b; background: color-mix(in srgb, #2e9e5b 14%, transparent); }
.seo-wb-badge-warn { color: #c98a1b; background: color-mix(in srgb, #c98a1b 14%, transparent); }
.seo-wb-badge-bad { color: #d64545; background: color-mix(in srgb, #d64545 14%, transparent); }
.seo-wb-notes { font-size: 12px; color: var(--dsw-alias-label-secondary); display: flex; flex-direction: column; gap: 2px; }
.seo-wb-fix { display: flex; flex-direction: column; gap: 12px; }
.seo-wb-fix-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.seo-wb-fix-hint { font-size: 12.5px; color: var(--dsw-alias-label-secondary); }
.seo-wb-table { border-collapse: collapse; width: 100%; font-size: 12.5px; }
.seo-wb-table th, .seo-wb-table td { border: 1px solid var(--dsw-alias-border-l1); padding: 5px 9px; text-align: left; vertical-align: top; }
.seo-wb-table th { background: color-mix(in srgb, var(--dsw-alias-label-secondary) 10%, transparent); font-weight: 600; }
.seo-wb-fix-table { font-size: 12.5px; }
.seo-wb-fix-table th, .seo-wb-fix-table td { vertical-align: top; padding: 6px 8px; }
.seo-wb-fix-url { max-width: 240px; overflow-wrap: anywhere; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; }
.seo-wb-fix-cell { min-width: 190px; max-width: 260px; }
.seo-wb-fix-val { font-size: 12.5px; line-height: 1.5; word-break: break-word; }
.seo-wb-fix-meta { display: flex; align-items: center; gap: 6px; margin-top: 4px; }
.seo-wb-fix-copy { font-size: 11px; padding: 2px 8px; }
.seo-wb-len { display: inline-block; font-size: 11px; padding: 1px 6px; border-radius: 999px; color: var(--dsw-alias-label-secondary); background: color-mix(in srgb, var(--dsw-alias-label-secondary) 12%, transparent); }
.seo-wb-len-ok { color: #2e9e5b; background: color-mix(in srgb, #2e9e5b 12%, transparent); }
.seo-wb-len-over { color: #c98a1b; background: color-mix(in srgb, #c98a1b 12%, transparent); }
.seo-wb-fix-issues { display: inline-flex; gap: 4px; flex-wrap: wrap; max-width: 220px; }
.seo-wb-fix-note { max-width: 140px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.seo-wb-fix-raw { display: flex; flex-direction: column; gap: 6px; }
.seo-wb-fix-raw-note { font-size: 12.5px; color: var(--dsw-alias-label-secondary); }
.seo-wb-links { display: flex; flex-direction: column; gap: 10px; margin-top: 12px; }
.seo-wb-links-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.seo-wb-links-summary { font-size: 13.5px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.seo-wb-links-actions { display: inline-flex; gap: 6px; }
.seo-wb-links-block { display: flex; flex-direction: column; gap: 6px; }
.seo-wb-links-block-title { font-size: 13.5px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.seo-wb-links-table .seo-wb-se-row { grid-template-columns: minmax(180px, 1fr) minmax(120px, auto) minmax(140px, auto); }
.seo-wb-links-detail { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.seo-wb-links-suggest { display: inline-flex; align-items: center; gap: 6px; }
.seo-wb-links-target { font-size: 12px; color: #2e9e5b; word-break: break-all; }
.seo-wb-links-copy { font-size: 11px; padding: 2px 8px; }
.seo-wb-links-note { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.seo-wb-links-note-inline { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.seo-wb-links-note-full { font-size: 12px; color: var(--dsw-alias-label-secondary); line-height: 1.6; }
.seo-wb-rank-summary { display: inline-flex; gap: 8px; margin-left: 10px; font-size: 12px; font-weight: 500; }
.seo-wb-rank-table .seo-wb-se-row { grid-template-columns: minmax(160px, 1fr) 80px 80px 90px 90px; }
.seo-wb-schema-fix { display: flex; flex-direction: column; gap: 6px; margin-top: 8px; padding-top: 8px; border-top: 1px dashed var(--dsw-alias-border-l1); }
.seo-wb-schema-fix-head { display: flex; align-items: center; gap: 8px; }
.seo-wb-schema-fix-hint { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.seo-wb-schema-fix-out { display: flex; flex-direction: column; gap: 6px; }
.seo-wb-schema-fix-out-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12.5px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.seo-wb-schema-fix-out .seo-wb-md-pre { max-height: 260px; overflow: auto; font-size: 12px; line-height: 1.5; }
.seo-wb-kw-expand { display: flex; flex-direction: column; gap: 8px; margin-top: 14px; padding-top: 10px; border-top: 1px dashed var(--dsw-alias-border-l1); }
.seo-wb-kw-expand-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.seo-wb-kw-expand-hint { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.seo-wb-kw-expand-row { display: flex; gap: 8px; align-items: center; }
.seo-wb-kw-expand-row .seo-wb-input { flex: 1; min-width: 0; }
.seo-wb-kw-expand-actions { display: flex; gap: 8px; justify-content: flex-end; }
.seo-wb-kw-expand-table { display: flex; flex-direction: column; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; overflow: hidden; }
.seo-wb-kw-expand-item { display: grid; grid-template-columns: minmax(140px, 1.3fr) 84px minmax(110px, 1fr) minmax(160px, 1.6fr); gap: 8px; padding: 7px 10px; font-size: 12.5px; border-bottom: 1px solid var(--dsw-alias-border-l1); align-items: center; }
.seo-wb-kw-expand-item:last-child { border-bottom: none; }
.seo-wb-kw-expand-itemhead { color: var(--dsw-alias-label-secondary); font-size: 11.5px; background: var(--dsw-alias-bg-layer-1); }
.seo-wb-kw-intent { display: inline-block; font-size: 11px; padding: 1px 6px; border-radius: 6px; border: 1px solid var(--dsw-alias-border-l1); justify-self: start; white-space: nowrap; }
.seo-wb-kw-intent-informational { color: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); }
.seo-wb-kw-intent-commercial { color: #8b5cf6; border-color: #8b5cf6; }
.seo-wb-kw-intent-transactional { color: var(--dsw-alias-state-success-primary); border-color: var(--dsw-alias-state-success-primary); }
.seo-wb-kw-intent-navigational { color: var(--dsw-alias-label-secondary); }
.seo-wb-kw-expand-target { font-size: 12px; word-break: break-all; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
.seo-wb-kw-expand-new { font-size: 12px; color: var(--dsw-alias-brand-primary); font-weight: 600; }
.seo-wb-kw-expand-note { font-size: 12px; color: var(--dsw-alias-label-secondary); }
      .seo-wb-semrush { display: flex; flex-direction: column; gap: 10px; margin-top: 12px; }
      .seo-wb-semrush-head { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; }
      .seo-wb-semrush-title { font-size: 14px; font-weight: 600; color: var(--dsw-alias-label-primary); }
      .seo-wb-semrush-note { font-size: 12px; color: var(--dsw-alias-label-secondary); }
      .seo-wb-semrush-kinds { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
      .seo-wb-semrush-kind-active { border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-brand-primary); }
      .seo-wb-semrush-target { font-size: 12px; color: var(--dsw-alias-label-secondary); }
      .seo-wb-semrush-linkrow { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
      .seo-wb-semrush-link { flex: 1; min-width: 220px; font-size: 12.5px; }
      .seo-wb-semrush-keyword, .seo-wb-semrush-competitor { flex: 0 1 210px; min-width: 150px; font-size: 12.5px; }
      .seo-wb-semrush-cmpgrid { display: flex; flex-direction: column; gap: 6px; padding: 8px 10px; border-radius: 8px; background: color-mix(in srgb, var(--dsw-alias-brand-primary) 6%, var(--dsw-alias-bg-layer-1)); }
      .seo-wb-semrush-hint { font-size: 12.5px; line-height: 1.6; color: var(--dsw-alias-label-secondary); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 7%, transparent); border: 1px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 25%, transparent); border-radius: 8px; padding: 8px 10px; }
      .seo-wb-semrush-body { display: flex; flex-direction: column; gap: 12px; }
      .seo-wb-semrush-page { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
      .seo-wb-semrush-copy { font-size: 11px; }
      .seo-wb-semrush-shot { max-width: 100%; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l1); }
      .seo-wb-semrush-tables { display: flex; flex-direction: column; gap: 10px; }
      .seo-wb-semrush-table-block { display: flex; flex-direction: column; gap: 6px; }
      .seo-wb-semrush-block-title { font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-primary); }
      .seo-wb-semrush-textbox { font-size: 12px; color: var(--dsw-alias-label-secondary); }
      .seo-wb-semrush-ai { display: flex; flex-direction: column; gap: 8px; border-top: 1px dashed var(--dsw-alias-border-l1); padding-top: 10px; }
      .seo-wb-semrush-ai-head { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; }
      .seo-wb-semrush-ai-actions { display: flex; gap: 8px; flex-wrap: wrap; justify-content: flex-end; }
      .seo-wb-semrush-hint-inline { font-size: 12px; color: var(--dsw-alias-label-secondary); }
      .seo-wb-semrush-ovgrid { display: grid; grid-template-columns: repeat(auto-fill, minmax(132px, 1fr)); gap: 8px; }
      .seo-wb-semrush-card { border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; padding: 8px 10px; background: var(--dsw-alias-bg-layer-1); display: flex; flex-direction: column; gap: 4px; }
      .seo-wb-semrush-card-label { font-size: 12px; color: var(--dsw-alias-label-secondary); }
      .seo-wb-semrush-card-value { font-size: 16px; font-weight: 600; color: var(--dsw-alias-label-primary); }
      .seo-wb-semrush-kw-table .seo-wb-se-row { grid-template-columns: minmax(140px, 1fr) 70px 90px 90px 70px; }
      .seo-wb-semrush-comp-table .seo-wb-se-row { grid-template-columns: minmax(140px, 1fr) 90px 80px 100px 100px; }
      .seo-wb-semrush-notes { margin: 0; padding-left: 18px; font-size: 12.5px; line-height: 1.65; color: var(--dsw-alias-label-secondary); }

    .seo-wb-search-reauth {
      margin-top: 8px;
      font-size: 12px;
      white-space: normal;
    }

`;

    // ------------------------------------------------------------ register

    const leftEntry = { id: 'seo-workbench', order: 10, label: 'SEO 分析' };

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.effect(() => {
          const style = document.createElement('style');
          style.textContent = CSS;
          document.head.appendChild(style);
          const disposers = [
            ctx.slots.register({ name: 'sidebar.panellist', id: leftEntry.id, order: leftEntry.order, label: leftEntry.label }, SeoWorkbenchIcon),
            ctx.slots.register({ name: 'main', key: 'seo-workbench' }, SeoWorkbenchBody),
          ];
          return () => {
            for (const dispose of disposers) dispose();
            style.remove();
          };
        });
      },
    };
  },
});