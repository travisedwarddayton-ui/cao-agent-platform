// Full E2E test: seeds proposals, starts a real session in MongoDB, navigates
// Playwright to the Sportsbook Finance tile, verifies the ledger renders,
// clicks the Approve button, and confirms the backend transitioned to
// approved. Screenshots each stage.
//
// Assumptions:
//   - docker-compose mongodb up
//   - server already running on PORT (or start it separately before this)
//   - SESSION_SECRET set in env (or the default fallback)
//   - WININ_WORKER_TOKEN set in env (so the seed step can POST proposals)

import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import dotenv from 'dotenv';
import cookieSignature from 'cookie-signature';
import { chromium } from 'playwright';
dotenv.config();

import { getDb, closeMongo } from '../src/db/mongo.js';
import { submitProposal, getProposal, wininDepositsCol, WININ_DEPOSITS_COLLECTION } from '../src/winin/store.js';

const PORT = process.env.PORT || '3100';
const BASE = `http://127.0.0.1:${PORT}`;
const SESSION_SECRET = process.env.SESSION_SECRET || 'cao-platform-secret-change-me';

const SCREEN_DIR = 'screenshots';
try { (await import('node:fs')).mkdirSync(SCREEN_DIR, { recursive: true }); } catch {}

const log = (m: string) => console.log(`[e2e] ${m}`);

async function forgeSession(user: { userId: string; email: string; name: string }) {
    const db  = await getDb();
    const sid = randomUUID();
    const sessionDoc = {
        cookie: {
            originalMaxAge: 7 * 24 * 60 * 60 * 1000,
            expires: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
            secure:  false,
            httpOnly: true,
            path: '/',
        },
        user,
    };
    await db.collection('sessions').insertOne({
        _id: sid as any,
        expires: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        session: JSON.stringify(sessionDoc),
    });
    const signed = 's:' + cookieSignature.sign(sid, SESSION_SECRET);
    return { sid, signedCookie: signed };
}

async function cleanupSession(sid: string) {
    const db = await getDb();
    await db.collection('sessions').deleteOne({ _id: sid as any });
}

async function wait(ms: number) { return new Promise(r => setTimeout(r, ms)); }

async function main() {
    log('0. pre-flight: server must already be up and MongoDB reachable');
    // Sanity: ping health endpoint
    const health = await fetch(`${BASE}/api/health`).then(r => r.status).catch(() => 0);
    assert.equal(health, 200, `server not responding at ${BASE}/api/health (got ${health})`);

    log('1. clearing winin_deposits collection');
    const col = await wininDepositsCol();
    await col.deleteMany({});

    log('2. seeding 3 proposals via store API');
    const now = new Date().toISOString();
    const p1 = await submitProposal({
        emailId: 'e2e-0001', emailFrom: 'deposits@winpr', emailSubject: 'Deposit #e2e-1',
        receivedAt: now,
        extracted: { customerName: 'Yamil Moreli', phone: '7875551234', amount: 130, promoCode: null, isFirstDeposit: false, rawMessage: 'please credit' },
        wallet:    { phone: '7875551234', customer: 'Yamil Moreli', balance: 45 },
    });
    const p2 = await submitProposal({
        emailId: 'e2e-0002', emailFrom: 'deposits@winpr', emailSubject: 'Deposit #e2e-2',
        receivedAt: now,
        extracted: { customerName: 'Ana Rivera', phone: '7875559999', amount: 200, promoCode: 'WELCOME250', isFirstDeposit: true, rawMessage: 'PRIMERA' },
        wallet:    { phone: '7875559999', customer: 'Ana Rivera', balance: 0 },
    });
    const p3 = await submitProposal({
        emailId: 'e2e-0003', emailFrom: 'deposits@winpr', emailSubject: 'Deposit #e2e-3',
        receivedAt: now,
        extracted: { customerName: 'Carlos Unknown', phone: '7875550000', amount: 75, promoCode: null, isFirstDeposit: false, rawMessage: 'regular deposit' },
        wallet:    { phone: '7875550000', customer: null, balance: null },
    });
    log(`   seeded: ${p1._id} (match), ${p2._id} (match+first), ${p3._id} (mismatch)`);

    log('3. forging a valid session cookie for a test user');
    const testUser = { userId: 'e2e-test-user', email: 'e2e@cao.local', name: 'E2E Tester' };
    const { sid, signedCookie } = await forgeSession(testUser);

    const browser = await chromium.launch({ headless: true });
    try {
        const ctx = await browser.newContext({
            viewport: { width: 1440, height: 900 },
        });
        // Set the signed session cookie so requireAuth will let us through
        await ctx.addCookies([{
            name:     'connect.sid',
            value:    signedCookie,
            domain:   '127.0.0.1',
            path:     '/',
            httpOnly: true,
        }]);

        const page = await ctx.newPage();
        page.on('pageerror', err => console.error('[e2e:pageerror]', err.message));
        page.on('console', msg => {
            if (msg.type() === 'error') console.error('[e2e:console-error]', msg.text());
        });
        page.on('response', resp => {
            if (resp.status() >= 400) console.error('[e2e:http]', resp.status(), resp.url());
        });

        log('4. verify session by hitting /api/me');
        const me = await page.request.get(`${BASE}/api/me`);
        assert.equal(me.status(), 200, `session cookie not recognized (status=${me.status()})`);
        log(`   authenticated as ${testUser.name}`);

        log('5. loading dashboard.html');
        await page.goto(`${BASE}/dashboard.html`, { waitUntil: 'networkidle' });

        log('6. clicking Sportsbook → Finance tile');
        await page.click('button.agent-item[data-agent="sportsbook-finance"]');

        log('7. waiting for ledger table to render with seeded data');
        await page.waitForSelector('#winin-ledger', { timeout: 5000 });
        // Direct API call with session cookie as sanity
        const apiCheck = await page.request.get(`${BASE}/api/winin/deposits?limit=10`);
        const apiJson  = await apiCheck.json().catch(() => null);
        console.error('[e2e:debug] direct API status:', apiCheck.status(), 'count:', apiJson?.count);
        // Wait for the 3 rows to appear (pending badges visible)
        try {
            await page.waitForFunction(() => {
                const badges = document.querySelectorAll('#winin-table-inner tbody tr');
                return badges.length >= 3;
            }, { timeout: 10000 });
        } catch (e) {
            const raw = await page.locator('#winin-table-inner').innerHTML().catch(() => '(no el)');
            console.error('[e2e:debug] table innerHTML full length:', raw.length);
            console.error('[e2e:debug] full HTML:', raw);
            const tbodyRows = await page.locator('#winin-table-inner tbody tr').count();
            console.error('[e2e:debug] tbody tr count:', tbodyRows);
            // Also check what loadWininLedger is seeing via an eval
            const probe = await page.evaluate(async () => {
                const r = await fetch('/api/winin/deposits?limit=10');
                const j = await r.json();
                return { status: r.status, count: j?.count, sample: (j?.deposits || [])[0] };
            });
            console.error('[e2e:debug] in-page fetch:', JSON.stringify(probe));
            throw e;
        }

        // Sanity-check the UI content
        const summaryText = (await page.locator('#winin-summary').textContent()) || '';
        const tableText = (await page.locator('#winin-table-inner').textContent()) || '';
        if (!tableText.includes('Yamil Moreli')) {
            const html = await page.locator('#winin-table-inner').innerHTML().catch(() => '(no el)');
            console.error('[e2e:debug] table HTML full:', html);
            console.error('[e2e:debug] table textContent:', tableText);
            console.error('[e2e:debug] summary textContent:', summaryText);
        }
        assert.match(summaryText, /3/, 'summary should show 3 total');
        assert.ok(tableText.includes('Yamil Moreli'), 'table shows Yamil');
        assert.ok(tableText.includes('Ana Rivera'),   'table shows Ana');
        assert.ok(tableText.includes('Carlos Unknown'),'table shows Carlos');
        assert.ok(tableText.includes('phone not in IWCS'), 'mismatch indicator visible');
        assert.ok(tableText.includes('FIRST_DEP'), 'first-deposit flag visible');
        log('   ✓ ledger rendered with 3 rows, all expected indicators present');

        log('8. screenshot — pending state');
        await page.screenshot({ path: `${SCREEN_DIR}/winin_1_pending.png`, fullPage: true });

        log('9. verify Approve button is DISABLED on the mismatch row');
        const mismatchRow = page.locator('tr', { hasText: 'Carlos Unknown' });
        const approveBtn  = mismatchRow.locator('button', { hasText: 'Approve' });
        assert.equal(await approveBtn.isDisabled(), true, 'approve should be disabled for mismatch');
        log('   ✓ mismatch row cannot be approved');

        log('10. clicking Approve on Yamil\'s row');
        const yamilRow = page.locator('tr', { hasText: 'Yamil Moreli' });
        await yamilRow.locator('button', { hasText: 'Approve' }).click();
        // Wait for the POST to complete + refresh: status badge flips to "approved"
        await page.waitForFunction(() => {
            const rows = Array.from(document.querySelectorAll('#winin-table-inner tbody tr'));
            const yamil = rows.find(r => (r.textContent || '').includes('Yamil'));
            return yamil && (yamil.textContent || '').toLowerCase().includes('approved');
        }, { timeout: 8000 });
        const p1After = await getProposal(p1._id);
        assert.equal(p1After!.status, 'approved');
        assert.equal(p1After!.approvedBy, testUser.userId, 'approvedBy captured from session user');
        log(`   ✓ Yamil approved by ${p1After!.approvedBy}`);

        log('11. screenshot — approved state');
        await page.screenshot({ path: `${SCREEN_DIR}/winin_2_approved.png`, fullPage: true });

        log('12. simulate worker executing the approved deposit via the API');
        // Use the worker token (we POST externally, no UI action)
        const token = process.env.WININ_WORKER_TOKEN;
        assert.ok(token, 'WININ_WORKER_TOKEN must be set for worker endpoints');
        const execResp = await fetch(`${BASE}/api/winin/deposits/${encodeURIComponent(p1._id)}/executed`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Winin-Worker-Token': token! },
            body: JSON.stringify({
                txId: 'tx-e2e-0001', balanceBefore: 45, balanceAfter: 175,
                voucherApplied: null, evidenceScreenshot: null, error: null,
            }),
        });
        assert.equal(execResp.status, 200, `executed endpoint returned ${execResp.status}`);
        // Wait for ledger to show executed
        await page.waitForFunction(() => {
            const rows = Array.from(document.querySelectorAll('#winin-table-inner tbody tr'));
            const yamil = rows.find(r => (r.textContent || '').includes('Yamil'));
            return yamil && (yamil.textContent || '').toLowerCase().includes('executed');
        }, { timeout: 8000 });
        log('   ✓ executed state reflected in UI');

        log('13. screenshot — executed state (balance $45 → $175, tx shown)');
        await page.screenshot({ path: `${SCREEN_DIR}/winin_3_executed.png`, fullPage: true });

        log('14. clicking Reject on Carlos Unknown row (mismatch — legitimate reject)');
        // Handle the prompt for reason
        page.once('dialog', d => d.accept('phone not in IWCS — rejected via e2e'));
        const carlosRow = page.locator('tr', { hasText: 'Carlos Unknown' });
        await carlosRow.locator('button', { hasText: 'Reject' }).click();
        await page.waitForFunction(() => {
            const rows = Array.from(document.querySelectorAll('#winin-table-inner tbody tr'));
            const c = rows.find(r => (r.textContent || '').includes('Carlos'));
            return c && (c.textContent || '').toLowerCase().includes('rejected');
        }, { timeout: 8000 });
        const p3After = await getProposal(p3._id);
        assert.equal(p3After!.status, 'rejected');
        assert.match(p3After!.rejectionReason ?? '', /rejected via e2e/);
        log(`   ✓ Carlos rejected, reason captured: "${p3After!.rejectionReason}"`);

        log('15. screenshot — final state');
        await page.screenshot({ path: `${SCREEN_DIR}/winin_4_final.png`, fullPage: true });

        // Auth-negative path: hit approve endpoint without session → 401
        log('16. auth-negative: POST /api/winin/deposits/:id/approve without cookie → 401');
        const noAuth = await fetch(`${BASE}/api/winin/deposits/${encodeURIComponent(p2._id)}/approve`, { method: 'POST' });
        assert.equal(noAuth.status, 401, `expected 401, got ${noAuth.status}`);
        log('   ✓ approve endpoint rejects requests without a session');
    } finally {
        await browser.close();
        await cleanupSession(sid);
        // Wipe seeded rows
        const db = await getDb();
        await db.collection(WININ_DEPOSITS_COLLECTION).deleteMany({ _id: { $in: [p1._id, p2._id, p3._id] } as any });
        await closeMongo();
    }

    log('ALL 16 E2E CHECKS PASSED ✓');
    log(`Screenshots in ${SCREEN_DIR}/: winin_{1_pending,2_approved,3_executed,4_final}.png`);
}

main().catch(err => { console.error('[e2e] FAILED:', err); process.exit(1); });
