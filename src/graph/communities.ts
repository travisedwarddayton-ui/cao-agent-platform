// Community detection for email topic clustering
// Uses Neo4j GDS: kNN (from Voyage embeddings) → Louvain community detection
// Replaces the flat category-based grouping with graph-discovered topics

import { query, write, writeQuery } from './driver.js';

// ─── GDS Graph Projection ────────────────────────────────────────────────────

const PROJECT_SIMILARITY_GRAPH = `
  CALL gds.graph.project(
    'email-similarity',
    {
      Email: {
        properties: ['embedding']
      }
    },
    '*'
  )
`;

const DROP_SIMILARITY_GRAPH = `
  CALL gds.graph.drop('email-similarity', false)
`;

// kNN: build similarity edges from embeddings
// topK=10 keeps it sparse; similarityCutoff filters noise
const RUN_KNN = `
  CALL gds.knn.write('email-similarity', {
    nodeProperties: ['embedding'],
    topK: 10,
    similarityCutoff: 0.5,
    writeRelationshipType: 'SIMILAR_TO',
    writeProperty: 'score',
    concurrency: 4
  })
  YIELD nodesCompared, relationshipsWritten, similarityDistribution
  RETURN nodesCompared, relationshipsWritten,
         similarityDistribution.mean AS meanSimilarity
`;

// ─── Community Detection ─────────────────────────────────────────────────────

const PROJECT_COMMUNITY_GRAPH = `
  CALL gds.graph.project(
    'email-communities',
    'Email',
    {
      SIMILAR_TO: {
        properties: ['score']
      }
    }
  )
`;

const DROP_COMMUNITY_GRAPH = `
  CALL gds.graph.drop('email-communities', false)
`;

// Louvain: detect communities from the similarity graph
const RUN_LOUVAIN = `
  CALL gds.louvain.write('email-communities', {
    writeProperty: 'communityId',
    relationshipWeightProperty: 'score',
    includeIntermediateCommunities: false
  })
  YIELD communityCount, modularity
  RETURN communityCount, modularity
`;

// ─── Community Label Generation ──────────────────────────────────────────────

// For each community, get representative emails to derive a topic label
const GET_COMMUNITY_MEMBERS = `
  MATCH (e:Email)
  WHERE e.communityId IS NOT NULL
  WITH e.communityId AS communityId,
       collect({
         uid: e.uid,
         subject: e.subject,
         from: e.from,
         fromName: e.fromName,
         category: e.category,
         businessLine: e.businessLine,
         urgency: e.urgency,
         summary: e.summary,
         isRead: e.isRead,
         actionRequired: e.actionRequired,
         receivedAt: toString(e.receivedAt),
         tags: e.tags
       }) AS emails
  RETURN communityId, emails
  ORDER BY size(emails) DESC
`;

// Store the generated topic label back on the community
const SET_COMMUNITY_LABEL = `
  MATCH (e:Email)
  WHERE e.communityId = $communityId
  SET e.topicLabel = $label,
      e.topicDescription = $description
`;

// ─── Clean up old similarity edges ──────────────────────────────────────────

const CLEAR_SIMILAR_TO = `
  MATCH ()-[r:SIMILAR_TO]->()
  DELETE r
`;

const CLEAR_COMMUNITIES = `
  MATCH (e:Email)
  WHERE e.communityId IS NOT NULL
  REMOVE e.communityId, e.topicLabel, e.topicDescription
`;

// ─── Public API ──────────────────────────────────────────────────────────────

export interface CommunityTopic {
  communityId: number;
  label: string;
  description: string;
  emails: Array<{
    uid: string;
    subject: string;
    from: string;
    fromName: string;
    category: string;
    businessLine: string;
    urgency: string;
    summary: string;
    isRead: boolean;
    actionRequired: string;
    receivedAt: string;
    tags: string[];
  }>;
}

/**
 * Check if GDS is available and there are enough embedded emails
 * to run community detection meaningfully.
 */
export async function canRunCommunityDetection(): Promise<{ available: boolean; emailCount: number; reason?: string }> {
  try {
    await writeQuery(`RETURN gds.version() AS version`);
  } catch {
    return { available: false, emailCount: 0, reason: 'GDS plugin not loaded' };
  }

  const result = await query<{ count: number }>(
    `MATCH (e:Email) WHERE e.embedding IS NOT NULL RETURN count(e) AS count`,
  );
  const emailCount = result[0]?.count ?? 0;

  if (emailCount < 5) {
    return { available: false, emailCount, reason: `Only ${emailCount} embedded emails — need at least 5` };
  }

  return { available: true, emailCount };
}

/**
 * Full pipeline: kNN similarity → Louvain communities → label generation.
 * Returns the discovered topics with their member emails.
 */
export async function detectCommunities(): Promise<{
  topics: CommunityTopic[];
  stats: { nodesCompared: number; edgesCreated: number; communityCount: number; modularity: number };
}> {
  console.log('[communities] Starting community detection pipeline...');

  // 1. Clean up previous run
  await write(CLEAR_SIMILAR_TO);
  await write(CLEAR_COMMUNITIES);
  try { await write(DROP_SIMILARITY_GRAPH); } catch { /* doesn't exist yet */ }
  try { await write(DROP_COMMUNITY_GRAPH); } catch { /* doesn't exist yet */ }

  // 2. Project emails with embeddings into GDS
  console.log('[communities] Projecting email graph...');
  await writeQuery(PROJECT_SIMILARITY_GRAPH);

  // 3. Run kNN to create SIMILAR_TO edges
  console.log('[communities] Running kNN...');
  const knnResult = await writeQuery<{ nodesCompared: number; relationshipsWritten: number; meanSimilarity: number }>(
    RUN_KNN,
  );
  const knn = knnResult[0];
  console.log(`[communities] kNN: ${knn.nodesCompared} nodes, ${knn.relationshipsWritten} edges (mean sim: ${knn.meanSimilarity.toFixed(3)})`);

  // Drop the embedding projection — we need a new one for SIMILAR_TO edges
  try { await writeQuery(DROP_SIMILARITY_GRAPH); } catch { /* ok */ }

  // 4. Project the similarity graph for Louvain
  console.log('[communities] Projecting similarity graph for Louvain...');
  await writeQuery(PROJECT_COMMUNITY_GRAPH);

  // 5. Run Louvain
  console.log('[communities] Running Louvain...');
  const louvainResult = await writeQuery<{ communityCount: number; modularity: number }>(
    RUN_LOUVAIN,
  );
  const louvain = louvainResult[0];
  console.log(`[communities] Louvain: ${louvain.communityCount} communities (modularity: ${louvain.modularity.toFixed(3)})`);

  // Clean up GDS projections
  try { await writeQuery(DROP_COMMUNITY_GRAPH); } catch { /* ok */ }

  // 6. Retrieve communities with their emails
  const communities = await query<{ communityId: number; emails: CommunityTopic['emails'] }>(
    GET_COMMUNITY_MEMBERS,
  );

  // 7. Generate topic labels from email content
  const topics: CommunityTopic[] = [];
  for (const c of communities) {
    const { label, description } = generateTopicLabel(c.emails);

    // Persist label on nodes
    await write(SET_COMMUNITY_LABEL, {
      communityId: c.communityId,
      label,
      description,
    });

    topics.push({
      communityId: c.communityId,
      label,
      description,
      emails: c.emails,
    });
  }

  console.log(`[communities] Done. ${topics.length} topics: ${topics.map(t => t.label).join(', ')}`);

  return {
    topics,
    stats: {
      nodesCompared: knn.nodesCompared,
      edgesCreated: knn.relationshipsWritten,
      communityCount: louvain.communityCount,
      modularity: louvain.modularity,
    },
  };
}

/**
 * Get cached communities (from last detection run) without re-running the pipeline.
 * Returns null if no communities have been detected yet.
 */
export async function getCachedCommunities(): Promise<CommunityTopic[] | null> {
  const result = await query<{ communityId: number; emails: CommunityTopic['emails'] }>(
    GET_COMMUNITY_MEMBERS,
  );

  if (result.length === 0) return null;

  // Check if labels exist
  const firstEmail = result[0].emails[0];
  if (!firstEmail) return null;

  const labelCheck = await query<{ label: string; description: string }>(
    `MATCH (e:Email {uid: $uid}) RETURN e.topicLabel AS label, e.topicDescription AS description`,
    { uid: firstEmail.uid },
  );

  if (!labelCheck[0]?.label) return null;

  // Rebuild topics from cached data
  const topics: CommunityTopic[] = [];
  for (const c of result) {
    const labelResult = await query<{ label: string; description: string }>(
      `MATCH (e:Email {communityId: $communityId})
       WHERE e.topicLabel IS NOT NULL
       RETURN e.topicLabel AS label, e.topicDescription AS description
       LIMIT 1`,
      { communityId: c.communityId },
    );

    topics.push({
      communityId: c.communityId,
      label: labelResult[0]?.label || `Topic ${c.communityId}`,
      description: labelResult[0]?.description || '',
      emails: c.emails,
    });
  }

  return topics;
}

/**
 * Derive a human-readable topic label from the emails in a community.
 * Uses tag frequency, categories, subjects, and sender patterns.
 */
function generateTopicLabel(emails: CommunityTopic['emails']): { label: string; description: string } {
  if (emails.length === 0) return { label: 'Unknown', description: '' };

  // Count tags, categories, senders, and subject words
  const tagCounts: Record<string, number> = {};
  const categoryCounts: Record<string, number> = {};
  const senderCounts: Record<string, number> = {};
  const words: Record<string, number> = {};

  const stopWords = new Set([
    'the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
    'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would', 'could',
    'should', 'may', 'might', 'shall', 'can', 'to', 'of', 'in', 'for',
    'on', 'with', 'at', 'by', 'from', 'as', 'into', 'through', 'during',
    'before', 'after', 'above', 'below', 'between', 'and', 'but', 'or',
    'nor', 'not', 'so', 'yet', 'both', 'either', 'neither', 'each',
    'every', 'all', 'any', 'few', 'more', 'most', 'other', 'some', 'such',
    'no', 'only', 'own', 'same', 'than', 'too', 'very', 'just', 'your',
    'you', 'we', 'our', 'my', 'me', 'his', 'her', 'its', 'their', 'this',
    'that', 'these', 'those', 'it', 'i', 're', 'new', 'fwd', 'fw',
  ]);

  for (const e of emails) {
    // Tags
    if (e.tags) {
      for (const tag of e.tags) {
        tagCounts[tag] = (tagCounts[tag] || 0) + 1;
      }
    }
    // Categories
    if (e.category) {
      categoryCounts[e.category] = (categoryCounts[e.category] || 0) + 1;
    }
    // Senders
    const sender = e.fromName || e.from;
    if (sender) {
      senderCounts[sender] = (senderCounts[sender] || 0) + 1;
    }
    // Subject words
    if (e.subject) {
      for (const w of e.subject.toLowerCase().split(/\W+/)) {
        if (w.length > 2 && !stopWords.has(w)) {
          words[w] = (words[w] || 0) + 1;
        }
      }
    }
  }

  // Pick the best label: most frequent tag, or top subject keyword
  const topTags = Object.entries(tagCounts).sort((a, b) => b[1] - a[1]);
  const topCategories = Object.entries(categoryCounts).sort((a, b) => b[1] - a[1]);
  const topWords = Object.entries(words).sort((a, b) => b[1] - a[1]);
  const topSenders = Object.entries(senderCounts).sort((a, b) => b[1] - a[1]);

  // Category display names
  const categoryNames: Record<string, string> = {
    action_required: 'Action Required',
    financial: 'Financial',
    legal_compliance: 'Legal & Compliance',
    operations: 'Operations',
    hr_staffing: 'HR & Staffing',
    vendor_supplier: 'Vendors & Suppliers',
    customer: 'Customer Communications',
    newsletter_promo: 'Newsletters & Promos',
    internal: 'Internal',
    notification: 'Notifications',
    spam_junk: 'Spam & Junk',
    authentication: 'Authentication & Security',
  };

  // Strategy: use top tag if dominant, else top subject keywords, else category
  let label: string;
  const dominantTag = topTags[0];
  const dominantCategory = topCategories[0];

  if (dominantTag && dominantTag[1] >= emails.length * 0.5) {
    // A tag covers 50%+ of emails — use it
    label = dominantTag[0].split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
  } else if (topWords.length >= 2) {
    // Use top 2-3 subject keywords
    label = topWords.slice(0, 3).map(([w]) => w.charAt(0).toUpperCase() + w.slice(1)).join(' & ');
  } else if (dominantCategory) {
    label = categoryNames[dominantCategory[0]] || dominantCategory[0].replace(/_/g, ' ');
  } else {
    label = `Topic ${emails.length} emails`;
  }

  // Build description from top sender + category
  const descParts: string[] = [];
  if (topSenders[0]) descParts.push(`From ${topSenders[0][0]}`);
  if (topCategories.length > 1) {
    descParts.push(`spans ${topCategories.map(([c]) => categoryNames[c] || c).join(', ')}`);
  } else if (dominantCategory) {
    descParts.push(categoryNames[dominantCategory[0]] || dominantCategory[0]);
  }
  const description = descParts.join(' · ');

  return { label, description };
}
