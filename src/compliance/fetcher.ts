// Source crawler: poll each ComplianceSource, dedupe against Mongo, run the
// LLM extractor on new items, upsert results.
//
// Strategy per source.fetchType:
//  - 'rss':  parse the feed; description/content:encoded is the snippet.
//  - 'html': fetch the listing page; pull anchors via configured selectors.
//            Use the link text as title; we don't fetch the article body
//            individually (light footprint). The extractor judges from
//            title + URL when no snippet is available.
//
// All errors per-source are caught and logged — one bad source never breaks
// the run.

import Parser from 'rss-parser';
import * as cheerio from 'cheerio';
import { COMPLIANCE_SOURCES } from './sources.js';
import type { ComplianceItemDoc, ComplianceSourceConfig } from './types.js';
import { extractItem } from './extractor.js';
import {
  itemIdFromUrl,
  existingItemIds,
  upsertItem,
  recordFetchRun,
  upsertSourceNode,
} from './store.js';

const FETCH_TIMEOUT_MS = 25_000;
const USER_AGENT = 'cao-agent-platform/1.0 (+sportsbook-compliance crawler; contact: travisedwarddayton@gmail.com)';

const rssParser = new Parser({
  headers: { 'User-Agent': USER_AGENT },
  timeout: FETCH_TIMEOUT_MS,
});

// ─── Per-source raw fetch ────────────────────────────────────────────────────

interface RawItem {
  url:         string;
  title:       string;
  snippet:     string;
  publishedAt: Date;
}

async function fetchWithTimeout(url: string): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    return await fetch(url, {
      headers: { 'User-Agent': USER_AGENT, 'Accept': 'text/html, application/xhtml+xml, application/xml' },
      signal: ctrl.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchRss(source: ComplianceSourceConfig): Promise<RawItem[]> {
  const feed = await rssParser.parseURL(source.url);
  const items = (feed.items ?? []).slice(0, source.maxItemsPerFetch ?? 20);
  return items
    .filter(i => !!i.link)
    .map<RawItem>(i => {
      const snippet = stripHtml(
        (i as any)['content:encoded'] || i.content || i.contentSnippet || i.summary || '',
      );
      const date = i.isoDate ? new Date(i.isoDate) : (i.pubDate ? new Date(i.pubDate) : new Date());
      return {
        url:         i.link!,
        title:       (i.title ?? '').trim() || i.link!,
        snippet,
        publishedAt: Number.isNaN(date.getTime()) ? new Date() : date,
      };
    });
}

async function fetchHtml(source: ComplianceSourceConfig): Promise<RawItem[]> {
  const sel = source.htmlSelectors;
  if (!sel) throw new Error(`source ${source.id} has fetchType=html but no htmlSelectors`);
  const resp = await fetchWithTimeout(source.url);
  if (!resp.ok) throw new Error(`HTTP ${resp.status} ${resp.statusText}`);
  const html = await resp.text();
  const $ = cheerio.load(html);
  const base = new URL(source.url);
  const seen = new Set<string>();
  const out: RawItem[] = [];

  $(sel.item).each((_, el) => {
    const $el = $(el);
    const $link = sel.link ? $el.find(sel.link) : ($el.is('a') ? $el : $el.find('a').first());
    if ($link.length === 0) return;
    const href = $link.attr('href');
    if (!href) return;
    let absUrl: string;
    try { absUrl = new URL(href, base).toString(); } catch { return; }
    if (seen.has(absUrl)) return;
    seen.add(absUrl);

    const title = (sel.title ? $el.find(sel.title).text() : $link.text()).trim().replace(/\s+/g, ' ');
    if (!title) return;

    // Use the parent block's text as a weak snippet so the LLM has *some* context
    const parentText = $el.parent().text().trim().replace(/\s+/g, ' ').slice(0, 800);
    out.push({
      url:         absUrl,
      title:       title.slice(0, 240),
      snippet:     parentText,
      publishedAt: new Date(),
    });
  });

  return out.slice(0, source.maxItemsPerFetch ?? 15);
}

function stripHtml(s: string): string {
  return s.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

// ─── Per-source poll ─────────────────────────────────────────────────────────

export interface FetchSourceResult {
  sourceId:       string;
  ok:             boolean;
  error:          string | null;
  itemsFound:     number;
  itemsNew:       number;
  itemsExtracted: number;
}

export async function fetchSource(source: ComplianceSourceConfig): Promise<FetchSourceResult> {
  const startedAt = new Date();
  const runId = `${source.id}-${startedAt.toISOString()}`;
  let raw: RawItem[] = [];
  let itemsExtracted = 0;
  let itemsNew = 0;
  let error: string | null = null;

  try {
    raw = source.fetchType === 'rss' ? await fetchRss(source) : await fetchHtml(source);

    // Dedupe against existing items
    const ids = raw.map(r => itemIdFromUrl(r.url));
    const existing = await existingItemIds(ids);

    const candidates = raw
      .map((r, idx) => ({ r, id: ids[idx] }))
      .filter(({ id }) => !existing.has(id));

    itemsNew = candidates.length;

    for (const { r, id } of candidates) {
      try {
        const ext = await extractItem({
          sourceId:     source.id,
          sourceName:   source.name,
          jurisdiction: source.jurisdiction,
          url:          r.url,
          title:        r.title,
          snippet:      r.snippet,
          publishedAt:  r.publishedAt,
        });

        const now = new Date();
        const doc: ComplianceItemDoc = {
          _id:                id,
          sourceId:           source.id,
          sourceName:         source.name,
          jurisdiction:       ext.jurisdiction,
          url:                r.url,
          title:              r.title,
          rawSnippet:         r.snippet,
          publishedAt:        r.publishedAt,
          firstSeenAt:        now,
          lastRefreshedAt:    now,
          isRegulatory:       ext.isRegulatory,
          severity:           ext.severity,
          summary:            ext.summary,
          topics:             ext.topics,
          deadlines:          ext.deadlines,
          actionableForWinin: ext.actionableForWinin,
        };
        await upsertItem(doc);
        itemsExtracted++;
      } catch (extErr: any) {
        console.warn(`[compliance] extract failed for ${r.url}: ${extErr.message}`);
      }
    }
  } catch (err: any) {
    error = err.message ?? String(err);
    console.warn(`[compliance] fetch failed for ${source.id}: ${error}`);
  }

  const finishedAt = new Date();
  await recordFetchRun({
    _id:            runId,
    sourceId:       source.id,
    startedAt,
    finishedAt,
    ok:             error === null,
    error,
    itemsFound:     raw.length,
    itemsNew,
    itemsExtracted,
  }).catch(e => console.warn(`[compliance] failed to record fetch run: ${e.message}`));

  return {
    sourceId:       source.id,
    ok:             error === null,
    error,
    itemsFound:     raw.length,
    itemsNew,
    itemsExtracted,
  };
}

/** Run all sources sequentially. Sequential — not concurrent — keeps per-host load low. */
export async function fetchAllSources(): Promise<FetchSourceResult[]> {
  const results: FetchSourceResult[] = [];
  for (const source of COMPLIANCE_SOURCES) {
    const r = await fetchSource(source);
    results.push(r);
  }
  return results;
}

/** Idempotent — call on schema init so each source is represented in Neo4j. */
export async function ensureAllSourceNodes(): Promise<void> {
  for (const s of COMPLIANCE_SOURCES) {
    await upsertSourceNode(s).catch(err =>
      console.warn(`[compliance] upsertSourceNode failed for ${s.id}: ${err.message}`),
    );
  }
}
