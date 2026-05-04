// Verify the CURRENT R365 ApprovalStatus for Islamorada across the
// candidate dates that Mongo flagged as "In Progress" 30 min ago.
//
// Mongo can lag — operators approve in R365 between syncs. Before running
// the vision agent on these rows, confirm from R365 LIVE which are still
// truly Unapproved.

import 'dotenv/config';
import { chromium } from 'playwright';
import { r365Login, fetchDSSStatusMap } from '../src/reconciliation/dss-workflow.js';

const CANDIDATES: Array<{ date: string; expectedFromMongo: string }> = [
  { date: '2026-04-29', expectedFromMongo: 'In Progress' },
  { date: '2026-04-27', expectedFromMongo: 'In Progress' },
  { date: '2026-04-22', expectedFromMongo: 'In Progress' },
];
const TARGET_LOCATION = 'Islamorada';

async function main(): Promise<void> {
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-blink-features=AutomationControlled'],
  });
  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  });
  const page = await ctx.newPage();

  try {
    await r365Login(page);
    console.log('[verify] logged in\n');

    console.log('date         expected (Mongo)   live R365 ApprovalStatus   match?');
    console.log('-----------  -----------------  ------------------------   ------');
    const trulyUnapproved: string[] = [];

    for (const c of CANDIDATES) {
      try {
        const map  = await fetchDSSStatusMap(page, c.date);
        const row  = map.get(TARGET_LOCATION);
        const live = row?.approvalStatus ?? '<no row found>';
        const isUnapproved = live.toLowerCase() === 'unapproved';
        if (isUnapproved) trulyUnapproved.push(c.date);
        console.log(
          `${c.date}   ${c.expectedFromMongo.padEnd(17)}  ${live.padEnd(24)}   ${isUnapproved ? '✓ candidate' : '✗ skip'}`,
        );
      } catch (err: any) {
        console.log(`${c.date}   ${c.expectedFromMongo.padEnd(17)}  ERROR: ${err.message.slice(0, 60)}`);
      }
    }

    console.log(`\n${trulyUnapproved.length} of ${CANDIDATES.length} candidates are still Unapproved in R365.`);
    if (trulyUnapproved.length > 0) {
      console.log(`\nValid Phase A targets:`);
      for (const d of trulyUnapproved) console.log(`  ${TARGET_LOCATION} on ${d}`);
    }
  } finally {
    await browser.close().catch(() => {});
  }
}

main().catch(e => { console.error('FATAL:', e.message ?? e); process.exit(1); });
