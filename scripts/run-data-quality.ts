// Run all 15 data-quality tests and emit a structured report.

import 'dotenv/config';
import { runDataQualitySuite } from '../src/data-quality/tests.js';

(async () => {
  const report = await runDataQualitySuite(30);

  const dimColor: Record<string, string> = {
    coherence:    '🔗',
    validity:     '✓',
    timeliness:   '⏱',
    centrality:   '📊',
    completeness: '🧩',
  };
  const stat: Record<string, string> = { pass: '✅', warn: '⚠️ ', fail: '❌' };

  console.log('\n══════════════════════════════════════════════════════════════════════');
  console.log('  CAO Bakery — Data Quality Report');
  console.log(`  ${report.runAt}  ·  window: last ${report.windowDays} days`);
  console.log('══════════════════════════════════════════════════════════════════════');

  console.log(`\n  HEADLINE: ${report.headline}\n`);

  console.log('  Summary:');
  console.log(`    pass: ${report.summary.pass}   warn: ${report.summary.warn}   fail: ${report.summary.fail}`);
  console.log(`    overall score: ${(report.summary.overallScore * 100).toFixed(0)} / 100`);
  for (const [d, s] of Object.entries(report.summary.byDimension)) {
    console.log(`    ${(dimColor[d] || ' ')} ${d.padEnd(13)} ${s.tests} tests · ${(s.passRate * 100).toFixed(0)}% pass · avg score ${(s.avgScore * 100).toFixed(0)}/100`);
  }

  for (const r of report.results) {
    console.log(`\n  ${stat[r.status]}  ${r.id} — ${r.name}  [${r.dimension}]   score=${(r.score * 100).toFixed(0)}/100`);
    for (const o of r.observations) console.log(`     · ${o}`);
    console.log(`     → ${r.recommendation}`);
    const aff = ['revenue','cash','labor','email'].filter(a => (r as any)[`affects${a[0].toUpperCase()+a.slice(1)}`]);
    if (aff.length) console.log(`     affects: ${aff.join(', ')}`);
  }

  console.log('\n══════════════════════════════════════════════════════════════════════');
  console.log('  ✓ Report complete');
  console.log('══════════════════════════════════════════════════════════════════════\n');
  process.exit(0);
})().catch(e => {
  console.error(e?.stack || e?.message || e);
  process.exit(1);
});
