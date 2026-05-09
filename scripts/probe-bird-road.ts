// Independent live R365 grid scrape — confirm post-commit state of
// Bird Road 2026-05-07. probeGridStatus logs in, hits GridSourceRequest,
// and returns the row exactly as R365 sees it right now.
import 'dotenv/config';
import { probeGridStatus } from '../src/reconciliation/dss-workflow.js';

(async () => {
  const out = await probeGridStatus('2026-05-07', ['Bird Road']);
  console.log(JSON.stringify(out, null, 2));
})().catch(e => { console.error(e); process.exit(1); });
