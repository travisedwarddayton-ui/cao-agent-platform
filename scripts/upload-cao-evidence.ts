// One-shot evidence upload for CAO into the Hivemind bucket.
//
// Layout under gs://hivemind-travis-memory-eu/evidence/cao/:
//   docs/          design notes from this repo (design.md, vision-approve-plan.md, requirements-index.md)
//   memory/        the four project_cao_*.md memory files (flat-file copies for grep-style discovery)
//   screenshots/   vision-agent PNG trails, one subdir per (date, location) run
//   audit/         JSON exports of every Mongo collection that touches reconciliation
//   manifest.json  artifact → derived-requirement index, populated as we upload
//
// Written 2026-05-09 right after the LangGraph commit refactor + strict-zero
// correction, so the screenshots include this session's three Bird Road
// 2026-05-07 attempts (failed pre-approve check, failed strict-zero, failed
// strict-zero with auto-unapprove). Run from the repo root.
//
// Usage:
//   MONGO_URI=...  npx tsx scripts/upload-cao-evidence.ts
import 'dotenv/config';
import { execSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { getDb, closeMongo } from '../src/db/mongo.js';

const BUCKET    = 'gs://hivemind-travis-memory-eu/evidence/cao';
const STAGING   = '/tmp/cao-evidence-staging';
const SCREENSHOT_SRC = '/tmp/vision-approve';
const REPO_ROOT      = process.cwd();
const HOME           = process.env.HOME!;
const MEMORY_DIR     = path.join(HOME, '.claude/projects/-Users-travisdayton/memory');

// ─── Manifest schema ───────────────────────────────────────────────────────
//
// Each entry maps an artifact path (relative to the bucket) to the
// requirements / lessons it informed. Future Claude sessions can scan this
// to figure out WHY a particular rule (e.g. strict-zero) exists.
interface ManifestEntry {
  path:                    string;       // bucket-relative
  category:                 'docs' | 'memory' | 'screenshots' | 'audit';
  derivedRequirements:      string[];
  description:              string;
  bytes?:                   number;
  recordedAt?:              string;
}

const manifest: ManifestEntry[] = [];

// ─── Helpers ───────────────────────────────────────────────────────────────

async function rmrf(p: string): Promise<void> {
  await fs.rm(p, { recursive: true, force: true });
}

async function copyFile(src: string, destRel: string, entry: Omit<ManifestEntry, 'path' | 'bytes'>): Promise<void> {
  const dest = path.join(STAGING, destRel);
  await fs.mkdir(path.dirname(dest), { recursive: true });
  await fs.copyFile(src, dest);
  const stat = await fs.stat(dest);
  manifest.push({ ...entry, path: destRel, bytes: stat.size });
}

async function writeJson(destRel: string, data: unknown, entry: Omit<ManifestEntry, 'path' | 'bytes'>): Promise<void> {
  const dest = path.join(STAGING, destRel);
  await fs.mkdir(path.dirname(dest), { recursive: true });
  const json = JSON.stringify(data, null, 2);
  await fs.writeFile(dest, json);
  manifest.push({ ...entry, path: destRel, bytes: Buffer.byteLength(json) });
}

// ─── 1. docs/ ──────────────────────────────────────────────────────────────

async function stageDocs(): Promise<void> {
  const docs = [
    {
      src: 'docs/reconciliation/design.md',
      dest: 'docs/reconciliation-design.md',
      derived: [
        'strict-zero accounting rule',
        'two-pass integrity contract (preview snapshot → commit fresh + diff)',
        'API-direct SaveTransaction is forbidden (vision-agent click only)',
        'four production damage incidents on record',
      ],
      desc: 'DSS reconciliation pipeline design + bug-history of the production damage incidents that shaped each layer.',
    },
    {
      src: 'docs/reconciliation/vision-approve-plan.md',
      dest: 'docs/vision-approve-plan.md',
      derived: ['vision agent (NOT API-direct) approval architecture'],
      desc: 'Earlier design notes for the vision-driven approve flow — preceded design.md.',
    },
    {
      src: 'docs/requirements-index.md',
      dest: 'docs/requirements-index.md',
      derived: ['top-level requirement traceability'],
      desc: 'Index of derived requirements across the CAO platform.',
    },
  ];
  for (const d of docs) {
    const full = path.join(REPO_ROOT, d.src);
    try {
      await fs.access(full);
      await copyFile(full, d.dest, {
        category: 'docs',
        derivedRequirements: d.derived,
        description:         d.desc,
        recordedAt:          new Date().toISOString(),
      });
    } catch {
      console.warn(`  skip (missing): ${d.src}`);
    }
  }
}

// ─── 2. memory/ ────────────────────────────────────────────────────────────

async function stageMemoryFiles(): Promise<void> {
  const candidates = (await fs.readdir(MEMORY_DIR)).filter(
    n => n.startsWith('project_cao_') || n === 'feedback_cao_strict_zero_accounting.md',
  );
  for (const name of candidates) {
    const src  = path.join(MEMORY_DIR, name);
    const dest = `memory/${name}`;
    await copyFile(src, dest, {
      category: 'memory',
      derivedRequirements: ['captured directly in the file frontmatter (description) and How-to-apply section'],
      description:         `flat-file copy of ${name} (also in Hivemind lance store via 'sync')`,
      recordedAt:          new Date().toISOString(),
    });
  }
}

// ─── 3. screenshots/ ───────────────────────────────────────────────────────

async function stageScreenshots(): Promise<void> {
  let entries: string[];
  try {
    entries = await fs.readdir(SCREENSHOT_SRC);
  } catch {
    console.warn(`  skip: ${SCREENSHOT_SRC} does not exist`);
    return;
  }
  // Group filenames by (date, location). Filename shapes:
  //   2026-04-17-Islamorada-step1.png
  //   2026-05-07-Bird_Road-approve-step1.png   (LangGraph approve sub-run)
  //   2026-05-07-Bird_Road-type-deposit-step1.png  (LangGraph typing sub-run)
  for (const name of entries) {
    if (!name.endsWith('.png')) continue;
    const m = /^(\d{4}-\d{2}-\d{2})-([^-]+(?:_[^-]+)*)-(.+)$/.exec(name);
    if (!m) {
      // Fallback: dump under a misc/ subdir so nothing is silently dropped.
      await copyFile(path.join(SCREENSHOT_SRC, name), `screenshots/_misc/${name}`, {
        category: 'screenshots', derivedRequirements: [],
        description: 'unparseable filename; preserved verbatim',
      });
      continue;
    }
    const [, date, location, suffix] = m;
    const subdir = `${date}-${location}`;
    await copyFile(
      path.join(SCREENSHOT_SRC, name),
      `screenshots/${subdir}/${suffix}`,
      {
        category: 'screenshots',
        derivedRequirements: [
          'visual evidence of how the vision agent navigates R365',
          ...(suffix.startsWith('type-deposit') ? ['restored-typing pattern (Deposit #1 input)'] : []),
          ...(suffix.startsWith('approve')      ? ['approve-dropdown two-click pattern'] : []),
        ],
        description: `vision-agent screenshot — ${date} ${location.replace(/_/g, ' ')} (${suffix})`,
      },
    );
  }
}

// ─── 4. audit/ — Mongo dump ────────────────────────────────────────────────

async function stageAudit(): Promise<void> {
  const db = await getDb();

  // Collections that hold reconciliation evidence.
  const targets = [
    { name: 'dss_approval_events',  desc: 'every approval attempt — pending / saved / failed — with deposit amount, attempt number, error message.', req: ['audit-trail completeness', 'repeat-approval detection'] },
    { name: 'dss_preview_bundles',  desc: 'preview accounting snapshots persisted between preview() and commit() — proves the two-pass integrity contract was honoured.', req: ['two-pass integrity contract'] },
  ];

  // bakery_*_r365 collections — one per location.
  const colls = await db.listCollections({ name: { $regex: /^bakery_.*_r365$/ } }).toArray();
  for (const c of colls) {
    targets.push({
      name: c.name,
      desc: `R365 daily-sales-summary rows for ${c.name.replace(/^bakery_|_r365$/g, '').replace(/_/g, ' ')} (status, netSales, totalDeposit, overShort, etc.).`,
      req:  ['per-location DSS state', 'In-Progress vs Approved tracking', 'overShort = real cash-handling variance'],
    });
  }

  for (const t of targets) {
    const docs = await db.collection(t.name).find({}).toArray();
    await writeJson(`audit/${t.name}.json`, {
      collection:   t.name,
      exportedAt:   new Date().toISOString(),
      documentCount: docs.length,
      documents:    docs,
    }, {
      category:            'audit',
      derivedRequirements: t.req,
      description:         t.desc,
      recordedAt:          new Date().toISOString(),
    });
  }
}

// ─── 5. manifest.json ──────────────────────────────────────────────────────

async function writeManifest(): Promise<void> {
  manifest.sort((a, b) => a.path.localeCompare(b.path));
  const totalBytes = manifest.reduce((s, e) => s + (e.bytes ?? 0), 0);
  await fs.writeFile(
    path.join(STAGING, 'manifest.json'),
    JSON.stringify({
      bucket:           BUCKET,
      generatedAt:      new Date().toISOString(),
      generatorScript:  'scripts/upload-cao-evidence.ts',
      totalArtifacts:   manifest.length,
      totalBytes,
      categories: {
        docs:        manifest.filter(e => e.category === 'docs').length,
        memory:      manifest.filter(e => e.category === 'memory').length,
        screenshots: manifest.filter(e => e.category === 'screenshots').length,
        audit:       manifest.filter(e => e.category === 'audit').length,
      },
      artifacts: manifest,
    }, null, 2),
  );
  console.log(`  manifest.json: ${manifest.length} artifacts, ${(totalBytes / 1024 / 1024).toFixed(2)} MB`);
}

// ─── 6. gsutil rsync to GCS ────────────────────────────────────────────────

function uploadToGcs(): void {
  console.log(`\n[upload] gsutil -m rsync -r ${STAGING} ${BUCKET}`);
  execSync(`gsutil -m rsync -r ${STAGING} ${BUCKET}`, { stdio: 'inherit' });
}

// ─── Main ──────────────────────────────────────────────────────────────────

async function main() {
  console.log(`[stage] clearing ${STAGING}`);
  await rmrf(STAGING);
  await fs.mkdir(STAGING, { recursive: true });

  console.log('[stage] docs/');
  await stageDocs();
  console.log(`  ${manifest.filter(e => e.category === 'docs').length} doc(s)`);

  console.log('[stage] memory/');
  await stageMemoryFiles();
  console.log(`  ${manifest.filter(e => e.category === 'memory').length} memory file(s)`);

  console.log('[stage] screenshots/');
  await stageScreenshots();
  console.log(`  ${manifest.filter(e => e.category === 'screenshots').length} screenshot(s)`);

  console.log('[stage] audit/ (Mongo export)');
  await stageAudit();
  console.log(`  ${manifest.filter(e => e.category === 'audit').length} audit file(s)`);

  console.log('[stage] manifest.json');
  await writeManifest();

  uploadToGcs();
  console.log('\n[done] all artifacts uploaded under', BUCKET);
}

main()
  .catch(e => { console.error('FAILED:', e?.message ?? e); console.error(e?.stack); process.exitCode = 1; })
  .finally(async () => { await closeMongo().catch(() => {}); });
