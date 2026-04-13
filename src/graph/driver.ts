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
  const session = getSession('WRITE');
  try {
    await session.run(cypher, params);
  } finally {
    await session.close();
  }
}

/** Run a query in WRITE mode that also returns results (needed for GDS procedures). */
export async function writeQuery<T = Record<string, any>>(
  cypher: string,
  params: Record<string, any> = {},
): Promise<T[]> {
  const session = getSession('WRITE');
  try {
    const result = await session.run(cypher, params);
    return result.records.map(r => r.toObject()) as T[];
  } finally {
    await session.close();
  }
}

export async function closeDriver(): Promise<void> {
  if (_driver) {
    await _driver.close();
    _driver = null;
  }
}
