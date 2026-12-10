/**
 * Structured-data (JSON-LD) extraction and validation.
 *
 * Pure Node — no DSH services needed. Walks every
 * <script type="application/ld+json"> block, checks syntax, and validates the
 * detected schema.org types against a built-in requirement table (required vs
 * recommended properties) plus Google rich-result eligibility hints.
 */

/** schema.org requirement table: required + recommended properties. */
const REQUIREMENTS = {
  Article: { required: ['headline'], recommended: ['datePublished', 'author', 'image', 'publisher'] },
  Product: { required: ['name', 'offers'], recommended: ['image', 'brand', 'aggregateRating', 'sku'] },
  BreadcrumbList: { required: ['itemListElement'], recommended: ['itemListElement.item', 'itemListElement.name'] },
  FAQPage: { required: ['mainEntity'], recommended: ['mainEntity.acceptedAnswer', 'mainEntity.acceptedAnswer.text'] },
  // Google's Organization guidance lists relevant properties as recommendations.
  Organization: { required: [], recommended: ['name', 'url', 'logo', 'contactPoint'] },
  WebSite: { required: ['name', 'url'], recommended: ['potentialAction'] },
  WebPage: { required: ['name'], recommended: ['url', 'datePublished', 'author', 'description'] },
  LocalBusiness: { required: ['name', 'address'], recommended: ['telephone', 'openingHours', 'url', 'geo'] },
  Event: { required: ['name', 'startDate', 'location'], recommended: ['endDate', 'image', 'description', 'offers'] },
  Recipe: { required: ['name', 'recipeIngredient', 'recipeInstructions'], recommended: ['image', 'author', 'recipeYield', 'aggregateRating'] },
  VideoObject: { required: ['name', 'thumbnailUrl', 'uploadDate'], recommended: ['duration', 'description', 'contentUrl'] },
  JobPosting: { required: ['title', 'hiringOrganization', 'datePosted'], recommended: ['description', 'employmentType', 'validThrough'] },
  Course: { required: ['name', 'description', 'provider'], recommended: ['offers', 'hasCourseInstance'] },
  SoftwareApplication: { required: ['name'], recommended: ['offers', 'aggregateRating', 'applicationCategory'] },
  Dataset: { required: ['name', 'description'], recommended: ['url', 'distribution', 'creator'] },
  Person: { required: ['name'], recommended: ['url', 'jobTitle', 'image'] },
  Review: { required: ['itemReviewed', 'reviewRating'], recommended: ['author', 'reviewBody', 'datePublished'] },
  AggregateRating: { required: ['ratingValue'], recommended: ['ratingCount', 'bestRating', 'worstRating'] },
  CreativeWork: { required: ['name'], recommended: ['author', 'datePublished', 'publisher'] },
  HowTo: { required: ['name', 'step'], recommended: ['totalTime', 'image', 'tool'] },
  MedicalClinic: { required: ['name', 'address'], recommended: ['telephone', 'openingHours'] },
  Physician: { required: ['name', 'address'], recommended: ['telephone', 'openingHours'] },
};

/** Rich-result eligibility hints per type (Google guidance, non-exhaustive). */
const RICH_HINTS = {
  Product: '商品富结果：需 offers.price + offers.priceCurrency；提供 aggregateRating 可增强星级展示。',
  BreadcrumbList: '面包屑富结果：itemListElement 至少 2 项，每项含 name，URL 用 item（末项可省略）。',
  Article: '文章富结果：需 headline + datePublished + author.image（作者头像）。',
  Event: '活动富结果：需 name + startDate + location。',
  Recipe: '食谱富结果：需 name + image + recipeIngredient + recipeInstructions。',
  VideoObject: '视频富结果：需 name + thumbnailUrl + uploadDate，且视频文件需可公开访问。',
  JobPosting: '职位招聘富结果：需 title + hiringOrganization + datePosted。',
  Review: '评论富结果：需 itemReviewed + reviewRating.ratingValue。',
  SoftwareApplication: '软件应用富结果：name + offers 或 aggregateRating 齐全时可申请。',
  Course: '课程富结果：需 name + description + provider。',
  WebSite: '网站信息；加 potentialAction 可申请站点搜索框富结果。',
  LocalBusiness: '本地商家富结果/地图面板：需 name + address。',
  Person: '人物信息：需 name；补 url + image 更完整。',
  HowTo: '教程富结果：需 name + step。',
  MedicalClinic: '本地商家富结果：需 name + address。',
};

/**
 * Local field checks. They cannot establish what Google will display.
 * Retired FAQ rich results and Organization's all-optional properties do
 * not contribute to the count.
 */
const RICH_RULES = {
  Product: { require: ['offers.price', 'offers.priceCurrency'] },
  BreadcrumbList: { require: ['itemListElement.name', 'itemListElement.item'], minItems: { path: 'itemListElement', count: 2 } },
  Article: { require: ['headline', 'datePublished', 'author'] },
  Event: { require: ['name', 'startDate', 'location'] },
  Recipe: { require: ['name', 'image', 'recipeIngredient', 'recipeInstructions'] },
  VideoObject: { require: ['name', 'thumbnailUrl', 'uploadDate'] },
  JobPosting: { require: ['title', 'hiringOrganization', 'datePosted'] },
  Review: { require: ['itemReviewed', 'reviewRating.ratingValue'] },
  SoftwareApplication: { anyOf: ['offers', 'aggregateRating'] },
  Course: { require: ['name', 'description', 'provider'] },
  WebSite: { require: ['name', 'url'] },
  LocalBusiness: { require: ['name', 'address'] },
  Person: { require: ['name'] },
  HowTo: { require: ['name', 'step'] },
  MedicalClinic: { require: ['name', 'address'] },
  Physician: { require: ['name', 'address'] },
};

const LD_RE = /<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;

/** Extract every JSON-LD block: { raw, ok, error, data, types }. */
export function extractJsonLdBlocks(html) {
  const blocks = [];
  let m;
  const re = new RegExp(LD_RE.source, 'gi');
  while ((m = re.exec(html || '')) !== null) {
    let raw = m[1].replace(/^\s*<!--/, '').replace(/-->\s*$/, '').trim();
    if (!raw) continue;
    const block = { raw, ok: false, error: null, data: null, types: [] };
    try {
      const data = JSON.parse(raw);
      block.data = data;
      block.ok = true;
      const types = [];
      for (const node of iterNodes(data)) {
        const t = node['@type'];
        if (Array.isArray(t)) t.forEach((x) => typeof x === 'string' && types.push(x));
        else if (typeof t === 'string') types.push(t);
      }
      block.types = [...new Set(types)];
    } catch (err) {
      block.error = err && err.message ? String(err.message) : 'JSON 解析失败';
    }
    blocks.push(block);
  }
  return blocks;
}

/** Depth-first walk over JSON-LD data (arrays, @graph, nested nodes). */
function* iterNodes(node, seen = new Set()) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) yield* iterNodes(item, seen);
    return;
  }
  if (seen.has(node)) return;
  seen.add(node);
  yield node;
  for (const value of Object.values(node)) {
    if (value && typeof value === 'object') yield* iterNodes(value, seen);
  }
}

/** Resolve a dotted path ('offers.price') against a node; arrays are searched. */
function getPath(node, path) {
  const parts = path.split('.');
  let cur = node;
  for (let i = 0; i < parts.length; i++) {
    if (cur == null || typeof cur !== 'object') return undefined;
    if (Array.isArray(cur)) {
      // find the first array element that satisfies the remaining path
      for (const item of cur) {
        const value = getPath(item, parts.slice(i).join('.'));
        if (value !== undefined) return value;
      }
      return undefined;
    }
    cur = cur[parts[i]];
  }
  return cur;
}

/** True when the dotted path is present (value exists and is non-empty). */
function hasPath(node, path) {
  const value = getPath(node, path);
  if (value == null) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'string') return value.trim().length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return true;
}

/** Flatten a node into [dottedPath, scalarValue] pairs for format checks. */
function collectLeafValues(value, prefix, out) {
  if (value == null) return;
  if (Array.isArray(value)) {
    for (const item of value) collectLeafValues(item, prefix, out);
    return;
  }
  if (typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (key === '@context') continue;
      collectLeafValues(child, prefix ? `${prefix}.${key}` : key, out);
    }
    return;
  }
  out.push([prefix, value]);
}

/** Property names whose VALUE has a required surface format. */
const DATE_PROPS = new Set(['datePublished', 'datePosted', 'dateModified', 'uploadDate', 'startDate', 'endDate', 'validThrough', 'lastReviewed', 'availabilityStarts', 'priceValidUntil']);
const URL_PROPS = new Set(['url', 'image', 'logo', 'contentUrl', 'thumbnailUrl', 'embedUrl', 'item', '@id', 'sameAs', 'target']);
const NUMBER_PROPS = new Set(['price', 'lowPrice', 'highPrice', 'ratingValue', 'ratingCount', 'reviewCount', 'bestRating', 'worstRating']);

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const NUMERIC_RE = /^-?\d+(?:\.\d+)?$/;

function leafOf(path) {
  const i = path.lastIndexOf('.');
  return i === -1 ? path : path.slice(i + 1);
}

function shortValue(value) {
  const s = typeof value === 'string' ? value : JSON.stringify(value);
  const text = s == null ? String(value) : s;
  return text.length > 40 ? `${text.slice(0, 40)}…` : text;
}

/**
 * A property can exist and still be unusable: "yesterday" is not an ISO date,
 * "call us" is not a URL, "$9" is not a number. Returns a warning string.
 */
function valueFormatWarning(path, value) {
  const leaf = leafOf(path);
  const isDate = DATE_PROPS.has(leaf);
  const isUrl = URL_PROPS.has(leaf);
  const isNum = NUMBER_PROPS.has(leaf);
  if (!isDate && !isUrl && !isNum) return null;
  const expected = isDate ? '日期字符串' : isNum ? '数字' : 'URL 字符串';
  const check = (v) => {
    if (v == null || v === '') return null;
    if (typeof v === 'object') {
      // ImageObject / Link / nested node forms are legitimate for URLs.
      if (isUrl && typeof v.url === 'string') return null;
      return `${path} 应为${expected}，实际是对象`;
    }
    if (isDate) return ISO_DATE_RE.test(String(v).trim()) ? null : `${path} 不是 ISO 8601 日期（"${shortValue(v)}"）`;
    if (isNum) return NUMERIC_RE.test(String(v).trim()) ? null : `${path} 不是数字（"${shortValue(v)}"）`;
    const s = String(v).trim();
    if (!s || s === '#' || !/^(?:https?:\/\/|\/)/.test(s)) return `${path} 不是可用的 URL（"${shortValue(v)}"）`;
    return null;
  };
  if (Array.isArray(value)) {
    for (const item of value) {
      const warning = check(item);
      if (warning) return warning;
    }
    return null;
  }
  return check(value);
}

/**
 * Validate all JSON-LD blocks in the page.
 * Returns { status:'ok', url, finalUrl, fetchedAt, hasJsonLd, blocks, types, notes }.
 */
export function validateSchema(html, extra = {}) {
  const blocks = extractJsonLdBlocks(html).map((block) => {
    const out = {
      raw: block.raw,
      ok: block.ok,
      error: block.error,
      types: block.types,
      nodes: [],
      warnings: [],
      rich: { applicable: false, satisfied: false, missing: [], hints: [], eligible: false },
    };
    if (!block.ok) {
      out.warnings.push('JSON-LD 语法错误：浏览器和搜索引擎都会忽略整个 block。');
      return out;
    }
    if (block.data && !block.data['@context']) {
      out.warnings.push('缺少 @context（应为 "https://schema.org"）。');
    } else if (block.data && block.data['@context'] && String(block.data['@context']).indexOf('schema.org') === -1) {
      out.warnings.push(`@context 不是 schema.org（"${String(block.data['@context']).slice(0, 40)}"），可能无法被识别。`);
    }
    // Validate each typed node whose type is in the requirement table.
    const seen = new Set();
    for (const node of iterNodes(block.data)) {
      const types = Array.isArray(node['@type']) ? node['@type'] : node['@type'] ? [node['@type']] : [];
      for (const type of types) {
        if (typeof type !== 'string') continue;
        const req = REQUIREMENTS[type];
        if (!req) continue;
        const key = `${type}:${node['@id'] || ''}:${Object.keys(node).sort().join(',')}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const missing = req.required.filter((p) => !hasPath(node, p));
        const warnings = req.recommended.filter((p) => !hasPath(node, p)).map((p) => `推荐属性缺失：${p}`);
        // Every present value is format-checked, not just existence-checked —
        // including nested ones, so offers.price = "$9" is caught too.
        const leaves = [];
        collectLeafValues(node, '', leaves);
        const valueWarnings = [];
        for (const [path, value] of leaves) {
          if (!path) continue;
          const warning = valueFormatWarning(path, value);
          if (warning && !valueWarnings.includes(warning)) valueWarnings.push(warning);
        }
        // Rich-result gate: applicable but unsatisfied is the trap this check exists for.
        const rule = RICH_RULES[type];
        let richNode = null;
        if (rule) {
          const richMissing = [];
          for (const path of rule.require || []) if (!hasPath(node, path)) richMissing.push(path);
          if (rule.anyOf && !rule.anyOf.some((path) => hasPath(node, path))) richMissing.push(`任一：${rule.anyOf.join(' / ')}`);
          if (rule.minItems) {
            const value = getPath(node, rule.minItems.path);
            const length = Array.isArray(value) ? value.length : 0;
            if (length < rule.minItems.count) richMissing.push(`${rule.minItems.path} 至少 ${rule.minItems.count} 项（当前 ${length}）`);
          }
          richNode = { satisfied: richMissing.length === 0, missing: richMissing };
          const hints = RICH_HINTS[type] ? [RICH_HINTS[type]] : [];
          out.rich.applicable = true;
          out.rich.eligible = true;
          out.rich.missing = [...new Set([...out.rich.missing, ...richMissing])];
          out.rich.hints = [...new Set([...out.rich.hints, ...hints])];
        }
        out.nodes.push({ type, present: Object.keys(node).filter((k) => k !== '@context' && k !== '@id' && k !== '@type'), missing, warnings, valueWarnings, rich: richNode });
      }
    }
    if (!out.types.length) out.warnings.push('未检测到 @type（无法判定类型）。');
    out.rich.hints = [...new Set(out.rich.hints)];
    // A block is only rich-result eligible when every applicable node passes.
    out.rich.satisfied = out.rich.applicable && out.rich.missing.length === 0;
    return out;
  });

  const types = [...new Set(blocks.flatMap((b) => b.types))];
  const notes = [];
  if (blocks.length) {
    const okCount = blocks.filter((b) => b.ok).length;
    const badCount = blocks.length - okCount;
    if (badCount) notes.push(`${badCount} 个 block 存在语法错误，已被搜索引擎忽略。`);
    const missingTypes = types.filter((t) => !REQUIREMENTS[t]);
    if (missingTypes.length) notes.push(`未在规则表中的类型（不校验必填项）：${missingTypes.slice(0, 5).join('、')}${missingTypes.length > 5 ? ' 等' : ''}。`);
  }
  return {
    status: 'ok',
    url: extra.url || '',
    finalUrl: extra.finalUrl || extra.url || '',
    fetchedAt: extra.fetchedAt || new Date().toISOString(),
    hasJsonLd: blocks.length > 0,
    blocks,
    types,
    notes,
  };
}

/**
 * Compact per-page summary used by the crawl, so a site report can carry
 * structured-data findings for EVERY crawled page without blowing up the
 * report size stored in localStorage.
 */
export function summarizeSchemaResult(result) {
  const r = result || {};
  const blocks = Array.isArray(r.blocks) ? r.blocks : [];
  const problems = [];
  for (const block of blocks) {
    for (const node of block.nodes || []) {
      const recommended = (node.warnings || []).map((w) => String(w).replace(/^推荐属性缺失：/, ''));
      const missing = node.missing || [];
      const badValues = node.valueWarnings || [];
      // Preserve feature-specific missing fields that the generic rule did not report.
      const richMissing = (node.rich?.missing || []).filter((field) => !missing.includes(field));
      if (!missing.length && !recommended.length && !badValues.length && !richMissing.length) continue;
      problems.push({ type: node.type, missing, recommended, badValues, richMissing });
    }
  }
  const richApplicable = blocks.filter((b) => b.rich && b.rich.applicable);
  return {
    hasJsonLd: blocks.length > 0,
    types: r.types || [],
    blocks: blocks.length,
    syntaxErrors: blocks.filter((b) => !b.ok).length,
    syntaxMessages: blocks.flatMap((block, i) => block.ok ? [] : [
      `第 ${i + 1} 段 JSON-LD：${String(block.error || '无法解析').slice(0, 160)}`,
    ]),
    blockWarnings: [...new Set(blocks.flatMap((b) => b.warnings || []))],
    problems,
    rich: {
      applicable: richApplicable.length > 0,
      total: richApplicable.length,
      satisfied: richApplicable.filter((b) => b.rich.satisfied).length,
      missing: [...new Set(richApplicable.flatMap((b) => b.rich.missing || []))],
    },
  };
}
