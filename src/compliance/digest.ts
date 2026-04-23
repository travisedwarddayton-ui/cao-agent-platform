// Digest builder — assembles the daily briefing the Compliance tile shows
// at the top, plus persists it to `compliance_digests` so the agent can
// reason over yesterday's view as well as today's.
//
// Keep this synchronous-shaped — no LLM call. The tile + agent already do
// the LLM work on individual items; the digest is a deterministic roll-up.

import {
  listItems,
  listUpcomingDeadlines,
  saveDigest,
} from './store.js';
import type { ComplianceDigestDoc, ComplianceItemDoc, DeadlineEntry } from './types.js';

const ONE_DAY_MS = 86_400_000;

function startOfDay(d: Date): Date {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
}

function buildBriefing(args: {
  newCount: number;
  criticalCount: number;
  highCount: number;
  thisWeekDeadlines: number;
  overdue: number;
  topItems: ComplianceItemDoc[];
}): string {
  const parts: string[] = [];

  if (args.overdue > 0) {
    parts.push(`${args.overdue} deadline${args.overdue === 1 ? ' is' : 's are'} **overdue** — review the top of the deadline list immediately.`);
  }
  if (args.thisWeekDeadlines > 0) {
    parts.push(`${args.thisWeekDeadlines} deadline${args.thisWeekDeadlines === 1 ? ' falls' : 's fall'} within the next 7 days.`);
  }
  if (args.criticalCount + args.highCount > 0) {
    parts.push(`${args.criticalCount + args.highCount} new high-priority item${args.criticalCount + args.highCount === 1 ? '' : 's'} surfaced (${args.criticalCount} critical, ${args.highCount} high).`);
  }
  if (args.newCount === 0 && args.thisWeekDeadlines === 0 && args.overdue === 0) {
    parts.push('No new regulatory items, no deadlines this week, nothing overdue. Quiet day.');
  } else if (args.newCount > 0 && args.criticalCount + args.highCount === 0) {
    parts.push(`${args.newCount} new item${args.newCount === 1 ? '' : 's'} since the last refresh — all medium/low/info, nothing requiring same-day action.`);
  }

  if (args.topItems.length > 0) {
    const lead = args.topItems[0];
    parts.push(`Top item: *${lead.title}* (${lead.sourceName}).`);
  }

  return parts.join(' ');
}

/**
 * Build (and persist) the digest covering items first-seen in the last 24h
 * and deadlines falling in the next 30 days.
 *
 * The "day" is a UTC calendar day; one digest per day, idempotent on rebuild.
 */
export async function buildDailyDigest(): Promise<ComplianceDigestDoc> {
  const now = new Date();
  const windowStart = new Date(now.getTime() - ONE_DAY_MS);
  const todayKey = startOfDay(now).toISOString().slice(0, 10);

  // Pull what we need
  const [newItems, allUpcoming] = await Promise.all([
    listItems({ sinceDate: windowStart, isRegulatory: true, limit: 200 }),
    listUpcomingDeadlines({ withinDays: 90, includeOverdue: true }),
  ]);

  const sevRank: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
  const topItems = [...newItems].sort((a, b) => {
    const s = (sevRank[a.severity] ?? 9) - (sevRank[b.severity] ?? 9);
    if (s !== 0) return s;
    return b.publishedAt.getTime() - a.publishedAt.getTime();
  }).slice(0, 8);

  const sevenDays = new Date(now.getTime() + 7 * ONE_DAY_MS);
  const thirtyDays = new Date(now.getTime() + 30 * ONE_DAY_MS);

  const upcomingForDigest = allUpcoming.slice(0, 25);

  const counts = {
    totalItems:        await countTotalRegulatoryItems(),
    newItems:          newItems.length,
    deadlinesThisWeek: allUpcoming.filter(d => d.dueDate >= now && d.dueDate <= sevenDays).length,
    deadlinesThisMonth: allUpcoming.filter(d => d.dueDate >= now && d.dueDate <= thirtyDays).length,
    overdue:           allUpcoming.filter(d => d.dueDate < now).length,
  };

  const briefing = buildBriefing({
    newCount:          newItems.length,
    criticalCount:     newItems.filter(i => i.severity === 'critical').length,
    highCount:         newItems.filter(i => i.severity === 'high').length,
    thisWeekDeadlines: counts.deadlinesThisWeek,
    overdue:           counts.overdue,
    topItems,
  });

  const digest: ComplianceDigestDoc = {
    _id:                todayKey,
    generatedAt:        now,
    windowStart,
    windowEnd:          now,
    upcomingDeadlines:  upcomingForDigest.map(d => ({
      dueDate:    d.dueDate,
      type:       d.type as DeadlineEntry['type'],
      label:      d.label,
      severity:   d.severity,
      itemId:     d.itemId,
      itemTitle:  d.itemTitle,
      itemUrl:    d.itemUrl,
    })),
    newItems:           topItems,
    briefing,
    counts,
  };

  await saveDigest(digest);
  return digest;
}

async function countTotalRegulatoryItems(): Promise<number> {
  const all = await listItems({ isRegulatory: true, limit: 10_000 });
  return all.length;
}
