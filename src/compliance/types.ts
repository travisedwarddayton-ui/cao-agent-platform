// Types for Sportsbook Compliance — regulatory news + deadline tracking.
// Mirrors the patterns used in src/winin/store.ts: rich domain types,
// dates as Date objects on the server, ISO strings only at API boundary.

export type ComplianceJurisdiction =
  | 'PR'        // Puerto Rico (PRGC, Hacienda)
  | 'US'        // Federal (FinCEN, IRS, DOJ)
  | 'INDUSTRY'  // Trade bodies, industry news (AGA, SBC)
  | 'OTHER';

export type ComplianceSeverity =
  | 'critical'  // immediate action required (overdue, license at risk, enforcement action)
  | 'high'      // upcoming deadline <30d, new mandatory rule
  | 'medium'    // 30–90d deadline, proposed rule changes, comment periods
  | 'low'       // industry news, general guidance, >90d deadline
  | 'info';     // informational, no action

export type DeadlineType =
  | 'filing'           // periodic regulatory filing (CTR, SAR, monthly report)
  | 'renewal'          // license / permit renewal
  | 'rule_effective'   // new rule takes effect
  | 'comment_period'   // public comment window closes
  | 'tax_payment'      // tax return / payment due
  | 'other';

export type SourceFetchType = 'rss' | 'html';

export interface ComplianceSourceConfig {
  /** Stable identifier — used as Neo4j MERGE key. */
  id: string;
  /** Human-readable name shown in the UI. */
  name: string;
  /** Where to fetch from. */
  url: string;
  /** Optional separate landing URL to surface in the UI when `url` is an opaque feed. */
  homeUrl?: string;
  /** What kind of fetch strategy to use. */
  fetchType: SourceFetchType;
  /** Which regulatory jurisdiction this source covers. */
  jurisdiction: ComplianceJurisdiction;
  /** Short label shown as a pill next to articles in the UI. */
  pillLabel: string;
  /** When fetchType='html', selectors used to extract article links from the landing page. */
  htmlSelectors?: {
    /** CSS selector for each article's anchor or container. */
    item: string;
    /** Selector for the link inside the item (relative to item). Defaults to 'a'. */
    link?: string;
    /** Selector for the title text inside the item (relative to item). Defaults to the link's text. */
    title?: string;
    /** Selector for an inline date string inside the item (relative to item). Optional. */
    date?: string;
  };
  /** Hard cap on items per fetch — keeps the LLM bill predictable. */
  maxItemsPerFetch?: number;
}

export interface ComplianceItemDoc {
  /** Stable id: sha256(url) hex prefix — content-addressable, dedup-friendly. */
  _id: string;
  sourceId: string;
  sourceName: string;
  jurisdiction: ComplianceJurisdiction;

  url: string;
  title: string;
  /** Raw text snippet pulled from the article. May be empty for sources we only see headlines for. */
  rawSnippet: string;

  /** When the source published it. Falls back to firstSeenAt when the source omits a date. */
  publishedAt: Date;
  /** When our fetcher first saw it (used for "new since last visit" highlighting). */
  firstSeenAt: Date;
  /** When we last refreshed metadata for this item. */
  lastRefreshedAt: Date;

  // Set by the LLM extractor:
  isRegulatory: boolean;
  severity: ComplianceSeverity;
  /** One-paragraph plain-language summary written for Carlos. */
  summary: string;
  /** Inline list of impacted entities or topics — used as filter chips in the UI. */
  topics: string[];
  /** Extracted deadlines (often empty; sometimes one; rarely several). */
  deadlines: DeadlineEntry[];
  /** True if the extractor is confident this is actionable for a PR sportsbook operator. */
  actionableForWinin: boolean;
}

export interface DeadlineEntry {
  /** Calendar date the deadline falls on (UTC midnight is fine — display uses dueDate.toDateString()). */
  dueDate: Date;
  type: DeadlineType;
  /** Human-readable description shown next to the date in the UI. */
  label: string;
  /** Per-deadline severity — usually inherits from the parent item but can be sharper. */
  severity: ComplianceSeverity;
}

export interface ComplianceDigestDoc {
  /** YYYY-MM-DD of the digest's coverage day (server local time). */
  _id: string;
  generatedAt: Date;
  windowStart: Date;
  windowEnd: Date;
  upcomingDeadlines: Array<DeadlineEntry & { itemId: string; itemTitle: string; itemUrl: string }>;
  newItems: ComplianceItemDoc[];
  /** Top-line one-paragraph briefing written by the digest builder. */
  briefing: string;
  /** Counts surfaced in the tile header. */
  counts: {
    totalItems: number;
    newItems: number;
    deadlinesThisWeek: number;
    deadlinesThisMonth: number;
    overdue: number;
  };
}
