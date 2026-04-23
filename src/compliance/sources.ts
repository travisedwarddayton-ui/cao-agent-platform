// Bounded source list for the Sportsbook Compliance crawler.
//
// Why bounded: a curated list keeps signal high and the LLM extraction
// bill predictable. Adding a source is a one-line append. Removing or
// re-pointing is just as cheap.
//
// All sources are public regulatory or industry-news pages — no
// credentialed scraping, no robots.txt violations.

import type { ComplianceSourceConfig } from './types.js';

export const COMPLIANCE_SOURCES: ComplianceSourceConfig[] = [
  // ─── Puerto Rico (primary jurisdiction) ────────────────────────────────────
  {
    id:           'prgc',
    name:         'Comisión de Juegos de Puerto Rico',
    url:          'https://www.juegosdeazarpr.com/',
    homeUrl:      'https://www.juegosdeazarpr.com/',
    fetchType:    'html',
    jurisdiction: 'PR',
    pillLabel:    'PRGC',
    htmlSelectors: {
      // PRGC's site doesn't expose RSS; we look for any anchor under a
      // "noticias" / "press" container. The fetcher tolerates 0 results
      // and logs a warning rather than failing.
      item: 'a[href*="noticia"], a[href*="news"], a[href*="boletin"]',
    },
    maxItemsPerFetch: 15,
  },
  {
    id:           'hacienda-pr',
    name:         'Departamento de Hacienda PR — Boletines',
    url:          'https://hacienda.pr.gov/publicaciones',
    homeUrl:      'https://hacienda.pr.gov/publicaciones',
    fetchType:    'html',
    jurisdiction: 'PR',
    pillLabel:    'Hacienda PR',
    htmlSelectors: {
      item: 'a[href*="publicacion"], a[href*="boletin"], a[href*=".pdf"]',
    },
    maxItemsPerFetch: 15,
  },

  // ─── US Federal ────────────────────────────────────────────────────────────
  {
    id:           'fincen-news',
    name:         'FinCEN News Releases',
    url:          'https://www.fincen.gov/news/news-releases',
    homeUrl:      'https://www.fincen.gov/news-room',
    fetchType:    'html',
    jurisdiction: 'US',
    pillLabel:    'FinCEN',
    htmlSelectors: {
      // FinCEN lists news releases as <article> blocks each containing a heading link.
      item:  'article h2 a, article h3 a, .views-row a',
      title: undefined,
    },
    maxItemsPerFetch: 15,
  },
  {
    id:           'irs-news',
    name:         'IRS Newsroom',
    url:          'https://www.irs.gov/newsroom',
    homeUrl:      'https://www.irs.gov/newsroom',
    fetchType:    'html',
    jurisdiction: 'US',
    pillLabel:    'IRS',
    htmlSelectors: {
      // The newsroom page lists releases in a table; pull anchor titles from .views-row blocks.
      item: '.views-row a, .news-item a',
    },
    maxItemsPerFetch: 15,
  },

  // ─── Industry / trade body ─────────────────────────────────────────────────
  {
    id:           'aga-news',
    name:         'American Gaming Association — News',
    url:          'https://www.americangaming.org/feed/',
    homeUrl:      'https://www.americangaming.org/news/',
    fetchType:    'rss',
    jurisdiction: 'INDUSTRY',
    pillLabel:    'AGA',
    maxItemsPerFetch: 20,
  },
  {
    id:           'sbc-americas',
    name:         'SBC Americas',
    url:          'https://sbcamericas.com/feed/',
    homeUrl:      'https://sbcamericas.com/',
    fetchType:    'rss',
    jurisdiction: 'INDUSTRY',
    pillLabel:    'SBC',
    maxItemsPerFetch: 20,
  },
];

export function getSourceById(id: string): ComplianceSourceConfig | undefined {
  return COMPLIANCE_SOURCES.find(s => s.id === id);
}
