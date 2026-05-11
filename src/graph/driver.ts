// Neo4j driver — single connection shared across the platform
import neo4j, { Driver, Session } from 'neo4j-driver';

let _driver: Driver | null = null;

export function getDriver(): Driver {
  if (!_driver) {
    _driver = neo4j.driver(
      process.env.NEO4J_URI || 'bolt://localhost:7687',
      neo4j.auth.basic(
        process.env.NEO4J_USER || 'neo4j',
        process.env.NEO4J_PASSWORD || 'REDACTED_NEO4J_PASSWORD',
      ),
    );
  }
  return _driver;
}

export function getSession(mode: 'READ' | 'WRITE' = 'READ'): Session {
  return getDriver().session({
    defaultAccessMode: mode === 'WRITE' ? neo4j.session.WRITE : neo4j.session.READ,
  });
}

export async function query<T = Record<string, any>>(
  cypher: string,
  params: Record<string, any> = {},
): Promise<T[]> {
  const session = getSession('READ');
  try {
    const result = await session.run(cypher, params);
    return result.records.map(r => r.toObject()) as T[];
  } finally {
    await session.close();
  }
}

export async function write(
  cypher: string,
  params: Record<string, any> = {},
): Promise<void> {
  await runWithDeadlockRetry(async () => {
    const session = getSession('WRITE');
    try {
      await session.run(cypher, params);
    } finally {
      await session.close();
    }
  });
}

/**
 * Run a write with bounded retry on Forseti deadlocks. Neo4j's lock manager
 * detects cyclic waits and aborts one transaction with
 * `Neo.TransientError.Transaction.DeadlockDetected` (the SDK surfaces them
 * as `ForsetiClient … can't acquire ExclusiveLock`). Most of these are
 * recoverable — the loser just retries with a fresh transaction.
 *
 * The real fix for the toast ingest pipeline is lock-ordering (sort items
 * before MERGE so concurrent transactions never form a cycle), but a
 * retry safety net is cheap and protects every other write path too.
 */
async function runWithDeadlockRetry<T>(op: () => Promise<T>, maxAttempts = 4): Promise<T> {
  let lastErr: any;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await op();
    } catch (err: any) {
      const code = err?.code || '';
      const msg  = String(err?.message || '');
      const isDeadlock =
        code.includes('DeadlockDetected') ||
        code.includes('Transient') ||
        msg.includes("can't acquire ExclusiveLock") ||
        msg.includes('ForsetiClient');
      if (!isDeadlock || attempt === maxAttempts - 1) {
        throw err;
      }
      // Exponential back-off with jitter — 50, 150, 350 ms — keeps p99 latency
      // bounded while letting the holder finish.
      const base = 50 * Math.pow(3, attempt);
      const jitter = Math.floor(Math.random() * 50);
      const wait = base + jitter;
      console.warn(`[neo4j] deadlock retry ${attempt + 1}/${maxAttempts} after ${wait}ms`);
      await new Promise(r => setTimeout(r, wait));
      lastErr = err;
    }
  }
  throw lastErr;
}

/** Run a query in WRITE mode that also returns results (needed for GDS procedures
 *  and for read-after-write reads like ensureConversation's MERGE+RETURN). */
export async function writeQuery<T = Record<string, any>>(
  cypher: string,
  params: Record<string, any> = {},
): Promise<T[]> {
  return runWithDeadlockRetry(async () => {
    const session = getSession('WRITE');
    try {
      const result = await session.run(cypher, params);
      return result.records.map(r => r.toObject()) as T[];
    } finally {
      await session.close();
    }
  });
}

export async function closeDriver(): Promise<void> {
  if (_driver) {
    await _driver.close();
    _driver = null;
  }
}
