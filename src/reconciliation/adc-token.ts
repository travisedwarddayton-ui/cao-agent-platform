// Application Default Credentials access token resolver.
//
// On Cloud Run / GCE, hits the metadata server. Locally, falls back to
// `gcloud auth print-access-token`. Caches the result until 30s before
// expiry so back-to-back GCS calls don't each pay a round-trip.

interface CachedToken {
  accessToken: string;
  expiresAt:   number;
}

let _cached: CachedToken | null = null;

export default async function getAdcAccessToken(): Promise<string> {
  if (_cached && _cached.expiresAt > Date.now() + 30_000) {
    return _cached.accessToken;
  }

  // Cloud Run / GCE metadata server.
  try {
    const res = await fetch(
      'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
      { headers: { 'Metadata-Flavor': 'Google' }, signal: AbortSignal.timeout(2_000) },
    );
    if (res.ok) {
      const body = (await res.json()) as { access_token: string; expires_in: number };
      _cached = { accessToken: body.access_token, expiresAt: Date.now() + body.expires_in * 1000 };
      return body.access_token;
    }
  } catch {
    // Not on GCE — fall through.
  }

  // Local dev — shell out to gcloud.
  const { execFile } = await import('child_process');
  const { promisify } = await import('util');
  const exec = promisify(execFile);
  const { stdout } = await exec('gcloud', ['auth', 'print-access-token'], { timeout: 10_000 });
  const token = stdout.trim();
  if (!token) throw new Error('Could not obtain ADC access token (metadata + gcloud both failed)');
  _cached = { accessToken: token, expiresAt: Date.now() + 50 * 60_000 };
  return token;
}
