// Read-only re-verification of the 4 Islamorada rows from the
// 2026-05-13 remediation run. Re-reads R365 live grid + journal.

import 'dotenv/config';
import { chromium } from 'playwright';
import {
  fetchDSSStatusMap,
  getDSSFormUrls,
  r365Login,
  checkJournalEntryDirect,
} from '../src/reconciliation/dss-workflow.js';
import { closeMongo } from '../src/db/mongo.js';

const ROWS = ['2026-04-28', '2026-04-30', '2026-05-02', '2026-05-04'];
const LOCATION = 'Islamorada';

const fmt = (n: number | null | undefined) => n == null ? '(null)' : `$${n.toFixed(2)}`;

async function main() {
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-blink-features=AutomationControlled'],
  });
  const context = await browser.newContext({
    viewport:  { width: 1440, height: 900 },
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  });
  const page = await context.newPage();

  try {
    await r365Login(page);
    console.log('[verify] R365 login OK\n');

    for (const date of ROWS) {
      const map = await fetchDSSStatusMap(page, date);
      const row = map.get(LOCATION);
      const formUrls = await getDSSFormUrls(page, date);
      const formUrl  = formUrls.get(LOCATION);

      let journal: { debit: number; credit: number } | null = null;
      let journalErr: string | null = null;
      if (formUrl) {
        try {
          const j = await checkJournalEntryDirect(page, formUrl);
          journal = { debit: j.debit, credit: j.credit };
        } catch (err: any) {
          journalErr = err?.message ?? String(err);
        }
      }

      console.log(`── ${date}  Islamorada ──`);
      console.log(`   status:        ${row?.approvalStatus ?? '(no row)'}`);
      console.log(`   totalDeposit:  ${fmt(row?.totalDeposit ?? null)}`);
      console.log(`   overShort:     ${fmt(row?.overShort ?? null)}`);
      console.log(`   netSales:      ${fmt(row?.netSales ?? null)}`);
      if (journal) {
        const balanced = Math.abs(journal.debit - journal.credit) <= 0.005;
        console.log(`   journal:       debit=${fmt(journal.debit)}  credit=${fmt(journal.credit)}  ${balanced ? '✓ balanced' : '✗ UNBALANCED'}`);
      } else if (journalErr) {
        console.log(`   journal:       could not fetch (${journalErr.slice(0, 80)})`);
      }
      console.log('');
    }
  } finally {
    await browser.close();
    await closeMongo();
  }
}

main().catch((err) => { console.error(err?.stack ?? err); process.exit(1); });
