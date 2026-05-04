// Screenshot sinks for the vision-approve agent.
//
// Two implementations:
//   - LocalScreenshotSink: writes PNGs to /tmp (or any local dir). Survives
//     until the Cloud Run instance is recycled. Suitable for dev + dryRun
//     when the auditor is on the same machine.
//   - GcsScreenshotSink: writes to a GCS bucket via the JSON upload API
//     using Application Default Credentials. No new SDK dep — uses the
//     metadata server on Cloud Run, gcloud token locally.
//
// Selection: makeScreenshotSink() picks GCS if RECONCILIATION_VISION_LOGS_BUCKET
// is set, else local at /tmp/vision-approve.

import { promises as fs } from 'fs';
import path from 'path';
import getAdcAccessToken from './adc-token.js';
import type { ScreenshotSink } from './vision-approve-agent.js';

// ─── Local sink ─────────────────────────────────────────────────────────────

export class LocalScreenshotSink implements ScreenshotSink {
  constructor(private readonly baseDir: string) {}

  async save(filename: string, image: Buffer): Promise<string> {
    await fs.mkdir(this.baseDir, { recursive: true });
    const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, '_');
    const fullPath = path.join(this.baseDir, safeName);
    await fs.writeFile(fullPath, image);
    return `file://${fullPath}`;
  }
}

// ─── GCS sink (REST, no SDK) ────────────────────────────────────────────────

export class GcsScreenshotSink implements ScreenshotSink {
  constructor(
    private readonly bucket: string,
    private readonly prefix: string = '',
  ) {}

  async save(filename: string, image: Buffer): Promise<string> {
    const safeName  = filename.replace(/[^a-zA-Z0-9._/-]/g, '_');
    const objectKey = this.prefix ? `${this.prefix.replace(/\/$/, '')}/${safeName}` : safeName;
    const token     = await getAdcAccessToken();

    const url = `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(this.bucket)}/o?uploadType=media&name=${encodeURIComponent(objectKey)}`;
    const res = await fetch(url, {
      method:  'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'image/png',
      },
      body: image as any,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`GCS upload failed: ${res.status} ${body.slice(0, 300)}`);
    }

    return `gs://${this.bucket}/${objectKey}`;
  }
}

// ─── Factory ────────────────────────────────────────────────────────────────

export function makeScreenshotSink(): ScreenshotSink {
  const bucket = process.env.RECONCILIATION_VISION_LOGS_BUCKET;
  if (bucket) {
    const prefix = process.env.RECONCILIATION_VISION_LOGS_PREFIX || 'vision-approve';
    return new GcsScreenshotSink(bucket, prefix);
  }
  const baseDir = process.env.RECONCILIATION_VISION_LOGS_DIR || '/tmp/vision-approve';
  return new LocalScreenshotSink(baseDir);
}
