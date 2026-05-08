// Smoke-test the Winin deposit-confirmation reply (D-006 + G-7).
//
// 1. Pure-function checks on buildConfirmationBody — exercises the
//    template's branches: with voucher / without voucher / overridden
//    amount / blank name fallback / language preference (G-7).
// 2. Optional live send: when invoked with a proposal id that's already
//    in `executed` state, calls sendDepositConfirmation against the
//    real Gmail account configured in WininDepositSource. Use only in
//    a dev environment with a test customer.
//
// Usage:
//   tsx scripts/smoke-winin-confirmation.ts                  # pure tests only
//   tsx scripts/smoke-winin-confirmation.ts <proposalId>     # live send

import 'dotenv/config';
import { buildConfirmationBody, sendDepositConfirmation } from '../src/winin/notify.js';
import { getProposal } from '../src/winin/store.js';
import { closeMongo } from '../src/db/mongo.js';
import type { WininDepositDoc } from '../src/winin/store.js';

const FIXTURE: WininDepositDoc = {
  _id:           'winin-fixture',
  emailId:       'gmail-msg-id-123',
  emailFrom:     'noreply@athmovil.example',
  emailSubject:  '¡Recibiste un pago exitosamente!',
  receivedAt:    new Date('2026-04-22T12:21:00Z'),
  extracted: {
    customerName: 'Yamil Moreira',
    phone:        '7873476976',
    amount:       130.00,
    promoCode:    null,
    isFirstDeposit: false,
    rawMessage:   'te pagó $130.00',
  } as any,
  wallet:  { phone: '7873476976', customer: 'Yamil Moreira', balance: 0.75, lookedUpAt: new Date() } as any,
  match:   { overall: 'match', nameMatch: true, phoneFound: true, notes: null } as any,
  status:  'executed',
  createdAt: new Date(), updatedAt: new Date(),
  approvedAt: new Date(), approvedBy: 'travis',
  approvedAmount: 130.00,
  approvedNote:   'ATH Movil 4/22/2026 821am Dev',
  rejectedAt: null, rejectedBy: null, rejectionReason: null,
  execution: {
    txId: 'tx-fixture-1',
    balanceBefore: 0.75,
    balanceAfter:  130.75,
    voucherApplied: null,
    executedAt:    new Date(),
    evidenceScreenshot: null,
    error: null,
  },
  evidenceScreenshots: [],
};

let exitCode = 0;
function check(label: string, ok: boolean, detail = ''): void {
  if (ok) console.log(`  ✓ ${label}`);
  else { console.log(`  ✗ ${label} ${detail}`); exitCode = 1; }
}

function pureTests(): void {
  console.log('Pure function tests — buildConfirmationBody:');

  // 1. Standard deposit, no voucher (Spanish — default)
  const standard = buildConfirmationBody(FIXTURE);
  check('greets the customer by name',           /Yamil Moreira/.test(standard));
  check('mentions the deposit amount',           /\$130\.00/.test(standard));
  check('mentions the txId',                     /tx-fixture-1/.test(standard));
  check('does NOT mention voucher when absent',  !/voucher/i.test(standard));
  check('Spanish greeting present (default)',    /Hola/.test(standard));
  check('Spanish closing present (default)',     /Saludos/.test(standard));

  // 2. With FTDM voucher
  const withVoucher: WininDepositDoc = {
    ...FIXTURE,
    execution: {
      ...FIXTURE.execution!,
      voucherApplied: { code: 'FTDM2026', amount: 130.00 },
    },
  };
  const voucherBody = buildConfirmationBody(withVoucher);
  check('mentions voucher amount when present',  /\$130\.00/.test(voucherBody) && /voucher/i.test(voucherBody));
  check('mentions voucher code',                 /FTDM2026/.test(voucherBody));

  // 3. Approved amount overrides email amount
  const overridden: WininDepositDoc = {
    ...FIXTURE,
    extracted: { ...FIXTURE.extracted, amount: 999.99 } as any,
    approvedAmount: 50.00,
    execution: {
      ...FIXTURE.execution!,
      balanceBefore: 0.0,
      balanceAfter:  50.00,
    },
  };
  const overriddenBody = buildConfirmationBody(overridden);
  check('uses balance delta over email amount',  /\$50\.00/.test(overriddenBody));
  check('does NOT mention overridden email amount', !/999\.99/.test(overriddenBody));

  // 4. Missing customer name → "cliente"
  const noName: WininDepositDoc = {
    ...FIXTURE,
    extracted: { ...FIXTURE.extracted, customerName: '   ' } as any,
  };
  const noNameBody = buildConfirmationBody(noName);
  check('falls back to "cliente" when name blank', /Hola cliente/.test(noNameBody));

  // 5. G-7 — explicit English language → English template
  const englishBody = buildConfirmationBody(FIXTURE, { language: 'USA English' });
  check('English template on language="USA English" (Hello/Hi greeting)',
        /^(Hello|Hi)\b/m.test(englishBody));
  check('English deposit verb',
        /processed|completed|posted|credited/i.test(englishBody));
  check('English closing',
        /Regards|Sincerely|Thanks|Thank you/i.test(englishBody));
  check('No Spanish greeting in English body',   !/^Hola\b/m.test(englishBody));

  // 6. G-7 — Spanish explicit
  const spanishBody = buildConfirmationBody(FIXTURE, { language: 'Spanish' });
  check('Spanish explicit returns Spanish',      /Hola/.test(spanishBody));
  check('Spanish explicit has Saludos',          /Saludos/.test(spanishBody));

  // 7. G-7 — language case-insensitive matching
  const englishLower = buildConfirmationBody(FIXTURE, { language: 'usa english' });
  check('case-insensitive match for English',    /^(Hello|Hi)\b/m.test(englishLower));

  // 8. G-7 — unknown language defaults to Spanish (matches inbound)
  const unknownLang = buildConfirmationBody(FIXTURE, { language: 'Klingon' });
  check('unknown language defaults to Spanish',  /Hola/.test(unknownLang));
}

(async () => {
  pureTests();

  const proposalId = process.argv[2];
  if (!proposalId) {
    console.log('\n(skip live send — pass a proposalId arg to test against the real Gmail account)');
    await closeMongo().catch(() => {});
    process.exit(exitCode);
  }

  console.log(`\nLive send test against proposal ${proposalId}…`);
  const doc = await getProposal(proposalId);
  if (!doc) { console.error('not found'); process.exit(1); }
  if (doc.status !== 'executed') { console.error(`status=${doc.status}, not executed`); process.exit(1); }

  const outcome = await sendDepositConfirmation(doc);
  console.log('outcome:', outcome);
  await closeMongo().catch(() => {});
  process.exit(outcome.sent ? 0 : 1);
})().catch(async err => {
  console.error('FATAL:', err?.message ?? err);
  await closeMongo().catch(() => {});
  process.exit(1);
});
