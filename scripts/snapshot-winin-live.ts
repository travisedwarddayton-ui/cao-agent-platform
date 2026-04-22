// Screenshot what a freshly-authenticated user sees when clicking the
// Sportsbook → Finance tile against the currently-running server.
import { randomUUID } from 'node:crypto';
import dotenv from 'dotenv';
dotenv.config();
import cookieSignature from 'cookie-signature';
import { MongoClient } from 'mongodb';
import { chromium } from 'playwright';

const BASE   = 'http://127.0.0.1:3100';
const SECRET = process.env.SESSION_SECRET!;
const MONGO  = process.env.MONGO_URI
             || 'mongodb://cao:REDACTED_NEO4J_PASSWORD@localhost:27018/cao_platform?authSource=admin';

const client = new MongoClient(MONGO);
await client.connect();
const db  = client.db();
const sid = randomUUID();
await db.collection('sessions').insertOne({
  _id: sid as any,
  expires: new Date(Date.now() + 604_800_000),
  session: JSON.stringify({
    cookie: { originalMaxAge: 604_800_000, expires: new Date(Date.now() + 604_800_000).toISOString(), secure: false, httpOnly: true, path: '/' },
    user:   { userId: 'live-snapshot', email: 'snap@cao.local', name: 'Live Snapshot' },
  }),
});
const signed = 's:' + cookieSignature.sign(sid, SECRET);

const browser = await chromium.launch({ headless: true });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
await ctx.addCookies([{ name: 'connect.sid', value: signed, domain: '127.0.0.1', path: '/', httpOnly: true }]);
const page = await ctx.newPage();
page.on('pageerror', e => console.error('[pageerror]', e.message));
page.on('console',   m => { if (m.type() === 'error') console.error('[console]', m.text()); });
page.on('response',  r => { if (r.status() >= 400) console.error('[http]', r.status(), r.url()); });

await page.goto(`${BASE}/dashboard.html`, { waitUntil: 'networkidle' });
await page.click('button.agent-item[data-agent="sportsbook-finance"]');
await page.waitForTimeout(4000);
await page.screenshot({ path: '/tmp/winin-live.png', fullPage: true });

console.log('--- #winin-ledger present? ---');
console.log(await page.locator('#winin-ledger').count());
console.log('--- #winin-summary text ---');
console.log((await page.locator('#winin-summary').textContent())?.trim().slice(0, 400) || '(empty)');
console.log('--- row count in tbody ---');
console.log(await page.locator('#winin-table-inner tbody tr').count());

await browser.close();
await db.collection('sessions').deleteOne({ _id: sid as any });
await client.close();
console.log('screenshot: /tmp/winin-live.png');
