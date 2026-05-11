// Conversation store — Neo4j-backed semantic memory
//
// Each chat exchange is persisted as an ordered chain of :ConversationTurn
// nodes hung off a :Conversation root. Assistant turns are embedded with
// Voyage 512-dim and joined into the vector index `conversation_embedding`
// so any agent can run hybrid RAG over past dialogue. Tool-call results
// from the turn are converted into CITES_* edges (CITES_EMAIL, CITES_ORDER,
// CITES_R365) so the conversation graph hooks directly into the operational
// nouns of the business — Travis's "semantic memory attached to the nouns"
// model. Location mentions and employee mentions are extracted by name
// match against the canonical RESTAURANTS list and the bakery employees
// collection respectively.
//
// Sliding window for the LLM history: ORDER BY turn DESC LIMIT 20 across
// the conversation; replaces the previous in-memory map.

import neo4j from 'neo4j-driver';
import crypto from 'crypto';
import { write, query, writeQuery } from '../graph/driver.js';
import { generateEmbedding, generateQueryEmbedding } from '../graph/embeddings.js';
import { RESTAURANTS } from '../toast/client.js';

// ─── Schema ───────────────────────────────────────────────────────────────────

export async function initConversationSchema(): Promise<void> {
  const stmts = [
    `CREATE CONSTRAINT conversation_id   IF NOT EXISTS FOR (c:Conversation)     REQUIRE c.id IS UNIQUE`,
    `CREATE CONSTRAINT conversation_turn IF NOT EXISTS FOR (t:ConversationTurn) REQUIRE t.id IS UNIQUE`,
    `CREATE INDEX conversation_user_agent IF NOT EXISTS FOR (c:Conversation) ON (c.userId, c.agent, c.lastTurnAt)`,
    `CREATE INDEX conversation_lastturn   IF NOT EXISTS FOR (c:Conversation) ON (c.lastTurnAt)`,
    `CREATE INDEX conversation_turn_order IF NOT EXISTS FOR (t:ConversationTurn) ON (t.conversationId, t.turn)`,
    // 512-dim cosine vector index on assistant-turn embeddings, mirroring
    // r365_embedding / email_embedding so the query path is identical.
    `CREATE VECTOR INDEX conversation_embedding IF NOT EXISTS FOR (t:ConversationTurn) ON t.embedding OPTIONS {indexConfig: {\`vector.dimensions\`: 512, \`vector.similarity_function\`: 'cosine'}}`,
  ];
  for (const s of stmts) {
    await write(s, {}).catch(() => {}); // idempotent — ignore "already exists"
  }
  console.log('[conversation-schema] initialized');
}

// ─── Types ────────────────────────────────────────────────────────────────────

export interface ToolCallRecord {
  name:        string;
  input:       Record<string, any>;
  result?:     any;
  error?:      string;
  durationMs?: number;
}

export interface PersistedTurn {
  id:             string;
  conversationId: string;
  turn:           number;
  role:           'user' | 'assistant';
  text:           string;
  thinking?:      string;
  toolCalls?:     ToolCallRecord[];
  createdAt:      string; // ISO
}

export interface ConversationHeader {
  id:          string;
  userId:      string;
  agent:       string;
  createdAt:   string;
  lastTurnAt:  string;
  turnCount:   number;
}

// ─── Conversation lifecycle ───────────────────────────────────────────────────

/**
 * Create the :Conversation root if it doesn't exist. Idempotent.
 * Returns the conversation header.
 */
export async function ensureConversation(
  conversationId: string,
  userId:         string,
  agent:          string,
): Promise<ConversationHeader> {
  // MERGE + RETURN must run in a WRITE session — `query()` opens READ which
  // Neo4j refuses for any mutating clause ("Writing in read access mode not
  // allowed"). writeQuery() is the read-after-write helper for that case.
  const rows = await writeQuery<any>(`
    MERGE (c:Conversation {id: $conversationId})
    ON CREATE SET c.userId      = $userId,
                  c.agent       = $agent,
                  c.createdAt   = datetime(),
                  c.lastTurnAt  = datetime(),
                  c.turnCount   = 0
    RETURN c.id         AS id,
           c.userId     AS userId,
           c.agent      AS agent,
           toString(c.createdAt)  AS createdAt,
           toString(c.lastTurnAt) AS lastTurnAt,
           coalesce(c.turnCount, 0) AS turnCount
  `, { conversationId, userId, agent });
  const r = rows[0];
  return {
    id:         r.id,
    userId:     r.userId,
    agent:      r.agent,
    createdAt:  r.createdAt,
    lastTurnAt: r.lastTurnAt,
    turnCount:  Number(r.turnCount?.toNumber?.() ?? r.turnCount ?? 0),
  };
}

/**
 * Append a single turn (user or assistant) to a conversation. Embeds
 * assistant turns with Voyage. Wires CITES_* edges from tool-call results
 * and :MENTIONS edges from location-name matches in the text.
 *
 * Returns the persisted turn id + ordinal.
 */
export async function appendTurn(opts: {
  conversationId: string;
  userId:         string;
  agent:          string;
  role:           'user' | 'assistant';
  text:           string;
  thinking?:      string;
  toolCalls?:     ToolCallRecord[];
}): Promise<{ id: string; turn: number }> {
  const turnId    = crypto.randomUUID();
  const createdAt = new Date().toISOString();

  // Embed assistant turns only — user turns are short and we already capture
  // the same intent in the assistant turn that follows. One embedding per
  // exchange keeps the vector store small and the recall focused on answers.
  let embedding: number[] | null = null;
  if (opts.role === 'assistant' && opts.text.trim().length > 0) {
    try {
      embedding = await generateEmbedding(buildTurnEmbeddingText({
        agent: opts.agent,
        text:  opts.text,
      }));
    } catch (err: any) {
      console.warn(`[conversation] embed failed for turn ${turnId}: ${err.message}`);
    }
  }

  // Atomic write: bump turnCount + lastTurnAt, then create the turn node and
  // hang it off the conversation. We compute the next turn ordinal inside
  // Cypher so concurrent appends from different requests on the same
  // conversation can't collide on the ordinal value. Uses writeQuery (WRITE
  // session) — query() opens READ which refuses SET/CREATE.
  const rows = await writeQuery<any>(`
    MATCH (c:Conversation {id: $conversationId})
    SET c.turnCount  = coalesce(c.turnCount, 0) + 1,
        c.lastTurnAt = datetime($createdAt)
    WITH c, c.turnCount AS nextTurn
    CREATE (t:ConversationTurn {
      id:             $turnId,
      conversationId: $conversationId,
      turn:           nextTurn,
      role:           $role,
      text:           $text,
      thinking:       $thinking,
      toolCalls:      $toolCallsJson,
      createdAt:      datetime($createdAt),
      embedding:      $embedding
    })
    CREATE (c)-[:HAS_TURN]->(t)
    RETURN t.id AS id, t.turn AS turn
  `, {
    conversationId: opts.conversationId,
    turnId,
    role:           opts.role,
    text:           opts.text,
    thinking:       opts.thinking ?? null,
    toolCallsJson:  opts.toolCalls && opts.toolCalls.length > 0
                       ? JSON.stringify(opts.toolCalls)
                       : null,
    createdAt,
    embedding,
  });

  if (rows.length === 0) {
    throw new Error(`appendTurn: conversation ${opts.conversationId} not found — call ensureConversation first`);
  }

  const turnNumber = Number(rows[0].turn?.toNumber?.() ?? rows[0].turn);

  // Wire entity edges from the tool-call results. Skip in the user-message
  // path — only assistant turns cite data. Errors here must not break the
  // chat; log and continue. The text is on the turn already, so a failed
  // citation just means weaker graph traversal, not data loss.
  if (opts.role === 'assistant') {
    try {
      await wireCitations(turnId, opts.text, opts.toolCalls ?? []);
    } catch (err: any) {
      console.warn(`[conversation] citation wiring failed for ${turnId}: ${err.message}`);
    }
  }

  return { id: turnId, turn: turnNumber };
}

/** Build the document text we embed for an assistant turn. */
function buildTurnEmbeddingText(opts: { agent: string; text: string }): string {
  return `[Conversation/${opts.agent}] ${opts.text.slice(0, 4000)}`;
}

// ─── Citation edges ───────────────────────────────────────────────────────────

/**
 * Inspect tool-call results and the turn text to write entity edges from
 * the :ConversationTurn into the operational graph. This is what makes
 * the conversation searchable by *noun*, not just by similarity.
 *
 * Sources, in order of trust:
 *   - tool-call results (deterministic — we know exactly what was retrieved)
 *   - location-name regex over the turn text (catches "Bird Road" prose)
 */
async function wireCitations(
  turnId:    string,
  text:      string,
  toolCalls: ToolCallRecord[],
): Promise<void> {
  const emailUids:    Set<string> = new Set();
  const orderGuids:   Set<string> = new Set();
  const r365Keys:     Array<{ location: string; date: string }> = [];
  const locations:    Set<string> = new Set();

  // ── From tool-call results ──────────────────────────────────────────────
  for (const tc of toolCalls) {
    const r = tc.result;
    if (!r || typeof r !== 'object') continue;

    if (tc.name === 'search_emails' && Array.isArray(r.results)) {
      for (const hit of r.results) {
        const uid = hit?.email?.uid ?? hit?.uid;
        if (typeof uid === 'string') emailUids.add(uid);
      }
    }
    if ((tc.name === 'get_inbox' || tc.name === 'get_account_emails') && Array.isArray(r.urgent || r.high || r.normal || r.emails)) {
      const buckets: any[] = [
        ...(r.urgent  || []),
        ...(r.high    || []),
        ...(r.normal  || []),
        ...(r.low     || []),
        ...(r.emails  || []),
      ];
      for (const e of buckets) {
        if (typeof e?.uid === 'string') emailUids.add(e.uid);
      }
    }
    if (tc.name === 'search_toast_orders' && Array.isArray(r.results)) {
      for (const hit of r.results) {
        const guid = hit?.guid ?? hit?.orderGuid ?? hit?.order?.guid;
        if (typeof guid === 'string') orderGuids.add(guid);
        if (typeof hit?.location === 'string') locations.add(hit.location);
      }
    }
    if (tc.name === 'search_r365' && Array.isArray(r.results || r)) {
      const arr: any[] = Array.isArray(r) ? r : r.results;
      for (const hit of arr) {
        if (typeof hit?.location === 'string' && typeof hit?.date === 'string') {
          r365Keys.push({ location: hit.location, date: hit.date });
          locations.add(hit.location);
        }
      }
    }
    // Tools that explicitly take a location argument also count as a mention,
    // even if the result didn't echo it back.
    if (typeof tc.input?.location === 'string') locations.add(tc.input.location);
  }

  // ── From the turn text (regex against canonical location names) ─────────
  const lowerText = text.toLowerCase();
  for (const name of Object.keys(RESTAURANTS)) {
    if (lowerText.includes(name.toLowerCase())) locations.add(name);
  }

  // ── Write edges in three small batches (only if we have anything) ───────
  if (emailUids.size > 0) {
    await write(`
      MATCH (t:ConversationTurn {id: $turnId})
      UNWIND $uids AS uid
      MATCH (e:Email {uid: uid})
      MERGE (t)-[:CITES_EMAIL]->(e)
    `, { turnId, uids: [...emailUids] });
  }

  if (orderGuids.size > 0) {
    await write(`
      MATCH (t:ConversationTurn {id: $turnId})
      UNWIND $guids AS g
      MATCH (o:ToastOrder {guid: g})
      MERGE (t)-[:CITES_ORDER]->(o)
    `, { turnId, guids: [...orderGuids] }).catch(() => {
      // ToastOrder.guid is the canonical key — but if a tool returned an
      // unknown guid the MATCH simply finds nothing and the MERGE no-ops.
    });
  }

  if (r365Keys.length > 0) {
    await write(`
      MATCH (t:ConversationTurn {id: $turnId})
      UNWIND $keys AS k
      MATCH (r:R365DaySummary {location: k.location, date: k.date})
      MERGE (t)-[:CITES_R365]->(r)
    `, { turnId, keys: r365Keys }).catch(() => {});
  }

  if (locations.size > 0) {
    // Locations live as :Store nodes (storeNumber-keyed) for the bakery
    // schema; for now we just write a property-only :Conversation_Location
    // breadcrumb since the bakery Store nodes use storeNumber, not name.
    // We use a lightweight :LocationMention property edge keyed on name
    // so traversal "every conversation about Bird Road" stays one Cypher
    // step away.
    await write(`
      MATCH (t:ConversationTurn {id: $turnId})
      UNWIND $names AS n
      MERGE (l:LocationMention {name: n})
      MERGE (t)-[:MENTIONS_LOCATION]->(l)
    `, { turnId, names: [...locations] }).catch(() => {});
  }
}

// ─── Read paths ───────────────────────────────────────────────────────────────

/**
 * Load the most recent N turns of a conversation, oldest-first — used as
 * the LLM history seed inside the agent loop.
 */
export async function loadSlidingWindow(
  conversationId: string,
  windowSize = 20,
): Promise<PersistedTurn[]> {
  const rows = await query<any>(`
    MATCH (c:Conversation {id: $conversationId})-[:HAS_TURN]->(t:ConversationTurn)
    WITH t ORDER BY t.turn DESC LIMIT $windowSize
    WITH t ORDER BY t.turn ASC
    RETURN t.id             AS id,
           t.conversationId AS conversationId,
           t.turn           AS turn,
           t.role           AS role,
           t.text           AS text,
           t.thinking       AS thinking,
           t.toolCalls      AS toolCallsJson,
           toString(t.createdAt) AS createdAt
  `, { conversationId, windowSize: neo4j.int(windowSize) });
  return rows.map(deserializeTurn);
}

/**
 * Most recent conversation for (user, agent). Used by the frontend to
 * restore the thread when the user clicks the agent's tab.
 */
export async function loadLatestConversation(
  userId: string,
  agent:  string,
): Promise<{ header: ConversationHeader; turns: PersistedTurn[] } | null> {
  const headerRows = await query<any>(`
    MATCH (c:Conversation {userId: $userId, agent: $agent})
    RETURN c.id AS id, c.userId AS userId, c.agent AS agent,
           toString(c.createdAt) AS createdAt,
           toString(c.lastTurnAt) AS lastTurnAt,
           coalesce(c.turnCount, 0) AS turnCount
    ORDER BY c.lastTurnAt DESC
    LIMIT 1
  `, { userId, agent });

  if (headerRows.length === 0) return null;

  const h = headerRows[0];
  const header: ConversationHeader = {
    id:         h.id,
    userId:     h.userId,
    agent:      h.agent,
    createdAt:  h.createdAt,
    lastTurnAt: h.lastTurnAt,
    turnCount:  Number(h.turnCount?.toNumber?.() ?? h.turnCount ?? 0),
  };

  const turns = await loadFullConversation(header.id);
  return { header, turns };
}

/** Return the owning userId of a conversation, or null if unknown. */
export async function getConversationOwner(conversationId: string): Promise<string | null> {
  const rows = await query<{ userId: string }>(`
    MATCH (c:Conversation {id: $conversationId})
    RETURN c.userId AS userId LIMIT 1
  `, { conversationId });
  return rows[0]?.userId ?? null;
}

/** All turns in a conversation, oldest-first. Used for full-thread restore. */
export async function loadFullConversation(
  conversationId: string,
): Promise<PersistedTurn[]> {
  const rows = await query<any>(`
    MATCH (c:Conversation {id: $conversationId})-[:HAS_TURN]->(t:ConversationTurn)
    RETURN t.id             AS id,
           t.conversationId AS conversationId,
           t.turn           AS turn,
           t.role           AS role,
           t.text           AS text,
           t.thinking       AS thinking,
           t.toolCalls      AS toolCallsJson,
           toString(t.createdAt) AS createdAt
    ORDER BY t.turn ASC
  `, { conversationId });
  return rows.map(deserializeTurn);
}

/**
 * List recent conversations for (user, agent) — for an optional history
 * sidebar. `limit` defaults to 20 so the dropdown stays bounded.
 */
export async function listConversations(
  userId: string,
  agent:  string,
  limit = 20,
): Promise<Array<ConversationHeader & { firstUserText: string | null }>> {
  const rows = await query<any>(`
    MATCH (c:Conversation {userId: $userId, agent: $agent})
    OPTIONAL MATCH (c)-[:HAS_TURN]->(t:ConversationTurn {role: 'user', turn: 1})
    RETURN c.id AS id, c.userId AS userId, c.agent AS agent,
           toString(c.createdAt)  AS createdAt,
           toString(c.lastTurnAt) AS lastTurnAt,
           coalesce(c.turnCount, 0) AS turnCount,
           t.text AS firstUserText
    ORDER BY c.lastTurnAt DESC
    LIMIT $limit
  `, { userId, agent, limit: neo4j.int(limit) });

  return rows.map(r => ({
    id:            r.id,
    userId:        r.userId,
    agent:         r.agent,
    createdAt:     r.createdAt,
    lastTurnAt:    r.lastTurnAt,
    turnCount:     Number(r.turnCount?.toNumber?.() ?? r.turnCount ?? 0),
    firstUserText: r.firstUserText ?? null,
  }));
}

function deserializeTurn(r: any): PersistedTurn {
  let toolCalls: ToolCallRecord[] | undefined = undefined;
  if (typeof r.toolCallsJson === 'string' && r.toolCallsJson.length > 0) {
    try { toolCalls = JSON.parse(r.toolCallsJson); } catch { /* leave undefined */ }
  }
  return {
    id:             r.id,
    conversationId: r.conversationId,
    turn:           Number(r.turn?.toNumber?.() ?? r.turn),
    role:           r.role,
    text:           r.text ?? '',
    thinking:       r.thinking ?? undefined,
    toolCalls,
    createdAt:      r.createdAt,
  };
}

// ─── Semantic search across past conversations ───────────────────────────────

export interface ConversationSearchHit {
  turnId:         string;
  conversationId: string;
  agent:          string;
  role:           'user' | 'assistant';
  text:           string;
  createdAt:      string;
  turn:           number;
  score:          number;
}

export interface SearchPastConversationsOptions {
  topK?:     number;       // default 10, max 50
  agent?:    string;       // restrict to one agent (defaults to cross-agent)
  dateFrom?: string;       // ISO datetime inclusive
  dateTo?:   string;       // ISO datetime inclusive
  location?: string;       // canonical location name (filters via MENTIONS_LOCATION)
}

/**
 * Hybrid RAG over the user's past conversations. Vector pool over-fetches,
 * then Cypher post-filters by agent / date / mentioned location. Returns
 * matching ASSISTANT turns (only assistants are embedded) with enough
 * surrounding context to ground the next answer.
 *
 * Always scoped to userId — users never see each other's conversations.
 */
export async function searchPastConversations(
  userId:    string,
  queryText: string,
  opts:      SearchPastConversationsOptions = {},
): Promise<ConversationSearchHit[]> {
  const topK     = Math.max(1, Math.min(opts.topK ?? 10, 50));
  const poolSize = Math.min(Math.max(topK * 5, 100), 1_000);

  const queryVector = await generateQueryEmbedding(queryText);

  // Optional location filter: pre-resolve the LocationMention id so the
  // pattern can be expressed inline. Skipped when not requested.
  const locationClause = opts.location
    ? `AND EXISTS { MATCH (t)-[:MENTIONS_LOCATION]->(:LocationMention {name: $location}) }`
    : '';

  return query<ConversationSearchHit>(`
    CALL db.index.vector.queryNodes('conversation_embedding', $poolSize, $queryVector)
    YIELD node AS t, score
    MATCH (c:Conversation {id: t.conversationId})
    WHERE c.userId = $userId
      AND ($agent    IS NULL OR c.agent = $agent)
      AND ($dateFrom IS NULL OR t.createdAt >= datetime($dateFrom))
      AND ($dateTo   IS NULL OR t.createdAt <= datetime($dateTo))
      ${locationClause}
    RETURN t.id             AS turnId,
           t.conversationId AS conversationId,
           c.agent          AS agent,
           t.role           AS role,
           t.text           AS text,
           toString(t.createdAt) AS createdAt,
           t.turn           AS turn,
           score
    ORDER BY score DESC
    LIMIT $topK
  `, {
    poolSize:  neo4j.int(poolSize),
    topK:      neo4j.int(topK),
    queryVector,
    userId,
    agent:     opts.agent    ?? null,
    dateFrom:  opts.dateFrom ?? null,
    dateTo:    opts.dateTo   ?? null,
    location:  opts.location ?? null,
  }).then(rows => rows.map((r: any) => ({
    ...r,
    turn:  Number(r.turn?.toNumber?.() ?? r.turn),
    score: typeof r.score === 'number' ? r.score : Number(r.score),
  })));
}
