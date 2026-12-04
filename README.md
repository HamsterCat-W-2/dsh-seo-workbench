# dsh-seo-workbench

A DeepSeek Harness plugin that runs technical SEO audits of websites from a dedicated workbench.

- **Entry point**: a **SEO 分析** row in the left navigation sidebar (same surface as Plugins/Settings) opens the workbench page in the central column

- Package: `@local/seo-workbench`
- Host half: audit engine (fetch → parse → 21 checks in 4 weighted groups → score → issues), runs in the DSH process
- Client half: left-sidebar row + central panel UI, calls the engine over the Host's local web server

## Usage

1. Click **SEO 分析** in the left navigation sidebar to open the workbench page.
2. Pick a mode above the input: **单页分析** (quick health check of one URL) or **站点体检**
   (crawl the site and aggregate cross-page findings). Enter a URL (scheme is optional,
   `https://` is assumed) and click **分析 / 站点体检**. While it runs, the analysis pipeline
   is shown as a step flow (fetch → parse → robots/sitemap → checks → score; site mode:
   robots/sitemap → crawl links → fetch pages → dead links → aggregate).
3. The workbench shows a 0–100 weighted total score, four group scores, a prioritized issue list
   (severity + impact → evidence → fix), the per-check detail, and a page overview.
4. **导出 .md** downloads a full Markdown report; **复制** copies it to the clipboard.
5. **深度检测（CWV）** measures real Core Web Vitals (LCP / CLS / TTFB / FCP + TBT)
   in a throwaway headless checkout of the local **Google Chrome**, right on this machine —
   no Google API key, no network quota, and it also sees JS-rendered JSON-LD schema.
   A Google PageSpeed Insights fallback (and its optional key) is used only when Chrome
   is unavailable; `<chrome path>` can be overridden with `SEO_WB_CHROME_PATH` or the plugin
   row `config.chromePath`.
6. **AI 建议** sends the report plus whatever extra data you already loaded (深度检测 lab CWV,
   CrUX 字段数据, GSC/Bing 搜索数据, 关键词分析) to the model selected in the top bar, so the
   prioritized advice is based on ALL collected evidence — not just the audit scores. Returns a prioritized
   fix plan. The model dropdown is fed by the Host's live provider/model catalog
   (`/seo-workbench/api/models`).
7. **站点体检** (`POST /seo-workbench/api/site-audit`) BFS-crawls the site: seeds from
   `robots.txt` Sitemap lines (or `/sitemap.xml`) plus the homepage's internal links, stays on
   the same host, respects `Disallow`, and is bounded by the page cap. It reports a 站点概览
   (pages fetched/failed/skipped, dead links, sitemap size), a per-page table with flags
   (thin content, missing title/description/H1/canonical, duplicate title/description, orphan,
   failed), and a 4-group site score (可索引性 / On-Page / 内容质量 / 站点结构). The 站点体检
   tab set adds a **关键词** tab: click 分析关键词 to crawl the site and compute REAL in-site
   keyword data (频次 / 密度 / 覆盖页数 / 标题·H1·描述命中) plus **自相残杀** (multiple pages
   fighting the same keyword) and **内容缺口** (queries with impressions but no covering
   content, from GSC/Bing when search data was fetched first). Multilingual sites get one
   ranked list **per language** (chips 全部 / 中文 / English / 其他, defaulting to the dominant
   language) so Chinese n-gram counts and English word counts are never mixed in one table;
   density is computed against each language's own token pool. Navigation/header/footer/
   aside blocks, anchor text and select/option labels are excluded from the frequency pass
   (language switchers and menus repeat on every page), and language names (中文 / English /
   日本語 / …) are stopwords — they must not show up as keywords. No external search-volume
   API is used — volume numbers are never fabricated.
8. **分析历史** keeps the last 20 audits (localStorage); click a row to restore its report,
   delete a single row, or clear all. 深度检测 / AI 建议 / 字段数据（CrUX）/ 搜索数据
   (GSC/Bing) results are saved into the same entry — badges `深度` / `AI` / `字段` / `搜索`
   / `站点` mark which ones the entry already has.
9. **⚙ 设置** configures a default site (prefills the input), a PageSpeed API Key, the fetch
   timeout, the max redirect count, the 站点体检 page cap (maxPages), two optional path
   filters for the crawl (**只抓这些路径** `includePattern` / **排除这些路径**
   `excludePattern`), and **路径配额** (`pathQuotas`): newline-separated `regex=pages`
   lines that sample a high-volume path instead of excluding it entirely — e.g.
   `^/detail/=10` crawls at most 10 `/detail/*` pages, leaving the page cap for the rest of
   the site. All regexes match each internal link's `pathname + search`. Settings persist in
   localStorage and override the row `config` per request. The crawl also respects
   `robots.txt` `Crawl-delay` (automatic slowdown) and adapts its concurrency to page
   availability (backs off on failures, ramps up on fast responses).
10. **字段数据（CrUX）** — under a single-page report, the CrUX card fetches real-user Core Web
   Vitals (LCP / CLS / INP / FCP / TTFB, p75 over ~28 days) from the Chrome UX Report API
   (`POST /seo-workbench/api/crux`). Needs an optional CrUX API Key (设置 → 深度检测 →
   CrUX API Key, or env `CRUX_API_KEY`); sites with too little traffic report 样本不足.
11. **搜索数据** — the search-data panel pulls real rankings/clicks/impressions for a site:
   - **Google Search Console** (`POST /seo-workbench/api/gsc/*`): OAuth-based. Fill
     `gscClientId` / `gscClientSecret` (Google Cloud → Credentials → OAuth client, Desktop
     app + enable the **Search Console API**), then ① 获取授权链接 opens Google login and
     redirects straight back to a loopback callback (`/api/gsc-callback`) that exchanges the
     code automatically — no manual code paste; the panel polls `/api/gsc/pull-token` and
     stores the tokens locally (`seo-wb-gsc`). A paste-code fallback remains. Then enter the
     site URL and 查询 → totals, Top 查询词 and Top 页面 for the last 28 days.
   - **必应 Webmaster** (`POST /seo-workbench/api/bing`): needs a Bing API Key
     (bing.com/webmasters → API 访问), then 查询 returns the same totals/query/page tables.
12. **索引状态（GSC Coverage）** — after any audit, the 索引状态 panel (`POST
   /seo-workbench/api/gsc/sitemaps` + `/api/gsc/inspect`) reads the Search Console
   sitemap submission status (已提交 vs 已索引, per sitemap) and samples up to 25 URLs
   through the URL Inspection API (判定 / 覆盖状态 / 抓取状态). Needs the same GSC OAuth
   as item 11; tokens are reused.
13. **hreflang 深度校验** — every site crawl now validates hreflang declarations:
   self-referencing entries, reciprocal pairs (A→B requires B→A), `x-default` presence,
   valid ISO 639-1 + ISO 3166-1 codes (`en-GB`, never `en-UK`), duplicate language codes
   pointing at different URLs, canonical-in-set agreement, and target reachability
   (200 + indexable). Issues are reported in 可抓取与索引 with 涉及页面 details; the
   single-page audit checks codes / x-default / self-reference too.
14. **Agent 工具（在对话里让 agent 直接分析）** — while the workbench panel is open, the
   plugin registers its analysis capabilities as DSH agent tools
   (`seo_audit_page` / `seo_audit_site` / `seo_keywords` / `seo_deep` / `seo_crux` /
   `seo_bing` / `seo_gsc_search`), so you can simply ask the chat agent
   “帮我分析 https://example.com 的 SEO” and it calls the tool and answers with a
   bounded summary. The tools are **`when`-gated**: they are only described to /
   callable by agents while this workbench panel is open (the client toggles a host-side
   scope on panel mount/unmount via `POST /seo-workbench/api/tools/scope`), so other
   conversations never see them. Tool data sources fall back to settings/env (PSI key,
   CrUX key, Bing key, GSC OAuth tokens cached in the workbench).
15. **对话（工作台内嵌）** — the workbench has a 对话 tab (also shown on the list page)
   where you chat directly with the model selected in the top bar. The current analysis
   data (score, groups, issues, deep CWV, CrUX, search data, keywords — whatever has been
   loaded) is attached as context automatically, and answers stream in live over SSE
   (`POST /seo-workbench/api/chat`). The conversation persists in localStorage
   (`seo-wb-chat`, last 40 messages) and survives panel switches; 清空 resets it. Quick
   question chips appear when the thread is empty.

## Configuration

This bundle intentionally does **not** export a `Config` schema: linked bundles cannot
resolve external `@deepseek-ai/*` packages (their real path never reaches the profile's
`node_modules`), and such an import aborts activation. Tunables are still read from the
row `config` object — add a `config:` block to the patch row in the profile's
`cordis.patch.yml`:

```yaml
- insert:
    - id: seo-workbench
      name: '@local/seo-workbench'
      config:
        fetchTimeoutMs: 15000   # per-request timeout
        maxRedirects: 5         # redirect hops followed per page
        userAgent: ''           # empty = built-in Chrome-like UA
        psiKey: ''              # PageSpeed Insights key (only used when local Chrome is unavailable)
        chromePath: ''          # optional override for the Chrome binary path (or env SEO_WB_CHROME_PATH)
        maxPages: 100           # 站点体检 page cap (2–200)
        includePattern: ''      # optional regex; only crawl internal links whose path+query matches
        excludePattern: ''      # optional regex; skip internal links whose path+query matches (e.g. ^/detail/)
        pathQuotas: ''          # optional, newline-separated "regex=pages" quotas, e.g. ^/detail/=10
        cruxKey: ''             # optional Chrome UX Report API key (or env CRUX_API_KEY)
        gscClientId: ''         # Google OAuth client id for Search Console data (or env GSC_CLIENT_ID)
        gscClientSecret: ''     # Google OAuth client secret (or env GSC_CLIENT_SECRET)
        bingApiKey: ''          # Bing Webmaster API key (or env BING_API_KEY)
```

The deep check (`lib/localdeep.js`) is a one-shot headless Chrome run, so it measures a lab
Core Web Vitals snapshot (LCP/CLS/TTFB/FCP + TBT). INP is interaction-driven and can't be
measured by a lab run; the card shows `—` locally. Chrome is launched with `--no-sandbox`
(a short-lived profiling instance, own throwaway profile dir, killed afterwards).

## Check inventory

| Group (weight) | Checks |
|---|---|
| 可抓取与索引 (0.35) | HTTP status & redirects, robots.txt (whole-site block, sitemap line, blocked asset paths), sitemap discovery (absolute URLs, 50k limit, lastmod), canonical (existence, self-reference, protocol, www, trailing slash, cross-domain), meta robots (incl. X-Robots-Tag) |
| 技术基础 (0.25) | HTTPS, HTTP→HTTPS redirect, HSTS header, mixed content, viewport (initial-scale), html lang (BCP-47 validity), hreflang (codes, self-reference, x-default, mixed HTML/Link header, canonical-in-set), page weight, URL structure, cache-control, link counts |
| On-Page (0.30) | title length (display width: 50–60 ≈ 25–30 CJK chars), meta description length (display width), H1 structure, heading hierarchy (level skips), image alt (missing or unhelpful), image format (WebP/AVIF), responsive images (srcset), lazy loading, JSON-LD schema (invalid blocks, Microdata fallback) |
| 内容质量 (0.10) | content thickness (word equivalent: CJK counts 2:1), duplicate title/description, E-E-A-T signals (author/date/contact/privacy) |

Site mode adds cross-page checks: sitemap quality (broken URLs, noindex URLs), duplicate
title/description (hreflang alternates excluded), thin pages, orphan pages, dead links,
redirect chains, language distribution.

## Development steps

1. Skeleton bundle + sidebar tab — done, installed & slot-verified
2. Host audit engine + Node smoke test (`node scripts/smoke.mjs`) — done, passing
3. Host → Client channel (webServer routes + same-origin fetch) — done
4. Client panel UI — done
5. Polish: locales, DETAIL.md, previews, icon — done
6. Formal install verification — done (live audit + deep routes verified)
7. Left-sidebar entry (`sidebar.panellist` row + `main` panel) — done
8. UI redesign: top bar (model select + settings), input + analyze, history, pipeline progress, AI 建议 — done
9. 站点体检 crawl mode (BFS crawler + cross-page aggregation + site UI) — done
10. Crawl politeness (adaptive concurrency + `Crawl-delay` + default cap 100) — done
11. Real search data: CrUX field CWV card + GSC OAuth data + Bing Webmaster data — done (Host restart needed for the new `/crux` `/bing` `/gsc/*` routes)
12. Agent tools: `seo_*` tools registered into the Host `tools` service, `when`-gated on the workbench panel being open — done (Host restart needed for the new `/tools/scope` route + tool registration)

## Notes & limitations

- Analysis reads the server-rendered HTML only (no JavaScript execution). JSON-LD injected by
  client-side JS is not detected by the basic audit; the deep check (local Chrome) runs the
  page and sees the rendered JSON-LD, and the result is shown in the deep-check section.
- The deep check is a local Chrome lab measurement (LCP/CLS/TTFB/FCP + TBT, mobile viewport);
  INP needs real user interaction and shows `—`. Google PageSpeed Insights is only used as a
  fallback when Chrome is unavailable.
- 站点体检 is bounded (default 100 pages, configurable up to 200), respects `robots.txt`
  `Disallow` and `Crawl-delay` (automatic slowdown), and only follows same-host internal
  links; its concurrency adapts to server responsiveness. Heuristic cross-page thresholds
  (e.g. thin content < 300 words) are not calibrated per site type; dead-link sampling and
  orphan detection are best-effort over the crawled subset.
- 多语言站点: every URL is a separate page (correct); pages that declare each other as
  hreflang alternates are excluded from duplicate-title/description detection (they are
  equivalents, not duplicates), keyword density is computed per language (zh/en), and the
  site overview + Markdown export show the language distribution.
- GSC data requires the site to be verified in Google Search Console, and Bing Webmaster
  data requires the site registered there. CrUX needs enough real traffic for samples.
- Replacing an installed bundle under the same package name requires restarting DSH so the
  fresh Host/Client modules load.

## Structure

| File | Purpose |
|---|---|
| `index.js` | Host half: webServer routes (`/seo-workbench/api/audit`, `/deep`, `/models`, `/advice`, `/site-audit`, `/crux`, `/bing`, `/gsc/auth-url`, `/gsc/token`, `/gsc/sites`, `/gsc/search`, `/gsc/sitemaps`, `/gsc/inspect`, `/tools/scope`) + panel-gated agent tools (`seo_audit_page`, `seo_audit_site`, `seo_keywords`, `seo_deep`, `seo_crux`, `seo_bing`, `seo_gsc_search`) |
| `lib/engine.js` | `runAudit()` orchestration |
| `lib/fetch.js` | HTTP fetch w/ redirect chain, timeout, size cap |
| `lib/parse.js` | Dependency-free HTML / robots.txt / sitemap parsing |
| `lib/checks.js` | The 21 checks + group weights |
| `lib/score.js` | Weighted scoring |
| `lib/crawl.js` | 站点体检 BFS crawler (robots-respecting, same-host, bounded) |
| `lib/site.js` | Cross-page aggregation → site report |
| `lib/keywords.js` | 关键词分析: in-site crawl + frequency/density/coverage + cannibalization + content gaps + GSC/Bing join |
| `lib/localdeep.js` | Local Chrome (CDP) CWV measurement for the deep check |
| `lib/crux.js` | Chrome UX Report field CWV (p75, 28 days) |
| `lib/bing.js` | Bing Webmaster search data (clicks/impressions/rank) |
| `lib/gsc.js` | Google Search Console OAuth + searchAnalytics (queries/pages) + sitemaps / URL Inspection coverage |
| `lib/hreflang.js` | hreflang deep validation (self-reference / reciprocal / x-default / codes / canonical agreement) |
| `lib/psi.js` | PageSpeed Insights deep check (fallback when Chrome is unavailable) |
| `client.js` | Client half: left-sidebar row + `main` panel UI |
| `locale/*.json` | Bundle metadata (`meta.title`, `meta.description`, `meta.detail`) |
| `docs/DETAIL.md` (+ zh) | Plugin detail page |
| `docs/preview.svg` (+ zh) | Detail preview illustration |
| `icon.svg` | Plugin icon |
| `PLAN.md` | Design and step plan |
