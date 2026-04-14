// Email embedding service — generates vector embeddings for semantic search
// Uses Voyage AI voyage-3-lite (512 dimensions) via REST API
// Anthropic's recommended embedding partner — no OpenAI dependency
// Embeddings are stored directly on Email nodes in Neo4j

import { write, query } from './driver.js';
import { EMAIL_QUERIES } from './schemas/email.js';

const VOYAGE_API_URL = 'https://api.voyageai.com/v1/embeddings';
const EMBEDDING_MODEL = 'voyage-3-lite';
const EMBEDDING_DIMENSIONS = 512;

function getApiKey(): string {
  const key = process.env.VOYAGE_API_KEY;
  if (!key) throw new Error('VOYAGE_API_KEY must be set for email embeddings');
  return key;
}

interface VoyageResponse {
  data: Array<{ embedding: number[] }>;
  usage: { total_tokens: number };
}

/**
 * Call Voyage AI embedding API directly.
 */
async function callVoyageAPI(
  input: string[],
  inputType: 'document' | 'query',
): Promise<number[][]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 60000); // 60s timeout

  let resp: Response;
  try {
    resp = await fetch(VOYAGE_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${getApiKey()}`,
      },
      body: JSON.stringify({
        model: EMBEDDING_MODEL,
        input,
        input_type: inputType,
      }),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeout);
  }

  if (!resp.ok) {
    const error = await resp.text();
    throw new Error(`Voyage AI API error (${resp.status}): ${error}`);
  }

  const data: VoyageResponse = await resp.json();
  return data.data.map(d => d.embedding);
}

/**
 * Build the text representation of an email for embedding.
 * Combines subject, sender, summary, category, and tags into a single string
 * optimized for semantic similarity.
 */
export function buildEmbeddingText(email: {
  subject: string;
  from?: string;
  fromName?: string;
  summary?: string;
  category?: string;
  businessLine?: string;
  actionRequired?: string;
  tags?: string[];
  attachmentTexts?: string[];
}): string {
  const parts: string[] = [];

  if (email.businessLine) parts.push(`[${email.businessLine}]`);
  if (email.category) parts.push(`[${email.category}]`);
  parts.push(`Subject: ${email.subject}`);
  if (email.fromName || email.from) parts.push(`From: ${email.fromName || email.from}`);
  if (email.summary) parts.push(`Summary: ${email.summary}`);
  if (email.actionRequired) parts.push(`Action: ${email.actionRequired}`);
  if (email.tags?.length) parts.push(`Tags: ${email.tags.join(', ')}`);
  if (email.attachmentTexts?.length) {
    // Include attachment content — truncate total to keep embedding input reasonable
    const attachmentContent = email.attachmentTexts.join('\n').slice(0, 3000);
    parts.push(`Attachments: ${attachmentContent}`);
  }

  return parts.join(' | ');
}

/**
 * Generate an embedding vector for a single document text.
 */
export async function generateEmbedding(text: string): Promise<number[]> {
  const results = await callVoyageAPI([text], 'document');
  return results[0];
}

/**
 * Generate a query embedding (uses input_type 'query' for asymmetric retrieval).
 */
export async function generateQueryEmbedding(text: string): Promise<number[]> {
  const results = await callVoyageAPI([text], 'query');
  return results[0];
}

/**
 * Generate embeddings for multiple texts in a single batch API call.
 */
export async function generateEmbeddingsBatch(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];

  const BATCH_SIZE = 128; // Voyage AI batch limit
  const allEmbeddings: number[][] = [];

  for (let i = 0; i < texts.length; i += BATCH_SIZE) {
    const batch = texts.slice(i, i + BATCH_SIZE);
    const results = await callVoyageAPI(batch, 'document');
    allEmbeddings.push(...results);
  }

  return allEmbeddings;
}

/**
 * Embed a single email and store the vector on the Email node.
 * Call this after recording/triaging an email.
 */
export async function embedEmail(uid: string, emailData: {
  subject: string;
  from?: string;
  fromName?: string;
  summary?: string;
  category?: string;
  businessLine?: string;
  actionRequired?: string;
  tags?: string[];
  attachmentTexts?: string[];
}): Promise<void> {
  const text = buildEmbeddingText(emailData);
  const embedding = await generateEmbedding(text);

  await write(EMAIL_QUERIES.setEmbedding, { uid, embedding });
}

/**
 * Embed multiple emails in batch and store vectors.
 * Efficient for initial ingestion or re-embedding.
 */
export async function embedEmailsBatch(emails: Array<{
  uid: string;
  subject: string;
  from?: string;
  fromName?: string;
  summary?: string;
  category?: string;
  businessLine?: string;
  actionRequired?: string;
  tags?: string[];
  attachmentTexts?: string[];
}>): Promise<number> {
  if (emails.length === 0) return 0;

  const texts = emails.map(e => buildEmbeddingText(e));
  const embeddings = await generateEmbeddingsBatch(texts);

  let stored = 0;
  for (let i = 0; i < emails.length; i++) {
    await write(EMAIL_QUERIES.setEmbedding, {
      uid: emails[i].uid,
      embedding: embeddings[i],
    });
    stored++;
  }

  console.log(`[embeddings] Stored ${stored} email embeddings`);
  return stored;
}

/**
 * Semantic search: find emails similar to a natural-language query.
 * Uses input_type 'query' for the search text (asymmetric retrieval).
 * Returns the top-K most similar emails.
 */
export async function searchSimilarEmails(
  queryText: string,
  topK = 10,
  lobName?: string,
): Promise<Array<{ account: string; email: Record<string, any>; score: number }>> {
  const queryVector = await generateQueryEmbedding(queryText);

  const cypher = lobName
    ? EMAIL_QUERIES.semanticSearchByLOB
    : EMAIL_QUERIES.semanticSearch;

  const params: Record<string, any> = { topK, queryVector };
  if (lobName) params.lobName = lobName;

  return query(cypher, params);
}

/**
 * Backfill embeddings for all emails that don't have one yet.
 */
export async function backfillEmbeddings(batchSize = 100): Promise<number> {
  const unembedded = await query<{ uid: string; subject: string; summary: string; category: string; businessLine: string; from: string; fromName: string }>(
    `MATCH (e:Email)
     WHERE e.embedding IS NULL
     RETURN e.uid AS uid, e.subject AS subject, e.summary AS summary,
            e.category AS category, e.businessLine AS businessLine,
            e.from AS from, e.fromName AS fromName
     LIMIT $batchSize`,
    { batchSize },
  );

  if (unembedded.length === 0) {
    console.log('[embeddings] All emails already have embeddings');
    return 0;
  }

  return embedEmailsBatch(unembedded);
}

/** Embedding dimensions — used by the vector index */
export { EMBEDDING_DIMENSIONS };
