// Community detection for email topic clustering — USER-SCOPED
// Uses Neo4j GDS: Cypher-projected kNN (from Voyage embeddings) → Louvain
// Each user gets their own GDS graph projection — no cross-user data leakage.
// Community results are written back to both Neo4j (for caching) and MongoDB (source of truth).

import { query, write, writeQuery } from './driver.js';
import { setCommunityOnEmails } from '../db/mongo.js';

// ─── User-scoped GDS projections (Cypher-based) ─────────────────────────────

function projectSimilarityGraph(userId: string) {
  const graphName = `email-sim-${userId}`;
  return {
    graphName,
    project: `
      CALL gds.graph.project.cypher(
        '${graphName}',
        'MATCH (u:User {userId: $userId})-[:OWNS_ACCOUNT]->(:EmailAccount)-[:HAS_EMAIL]->(e:Email)
         WHERE e.embedding IS NOT NULL
         RETURN id(e) AS id, e.embedding AS embedding',
        'MATCH (u:User {userId: $userId})-[:OWNS_ACCOUNT]->(:EmailAccount)-[:HAS_EMAIL]->(e1:Email)-[:SIMILAR_TO]->(e2:Email)
         RETURN id(e1) AS source, id(e2) AS target, r.score AS score',
        { parameters: { userId: $userId } }
      )
    `,
    // Simpler: project all Email nodes that belong to this user, with embeddings
    projectNodes: `
      CALL gds.graph.project.cypher(
        '${graphName}',
        'MATCH (u:User {userId: $userId})-[:OWNS_ACCOUNT]->(:EmailAccount)-[:HAS_EMAIL]->(e:Email)
         WHERE e.embedding IS NOT NULL
         RETURN id(e) AS id, e.embedding AS embedding',
        'RETURN null AS source, null AS target LIMIT 0',
        { parameters: { userId: $userId } }
      )
    `,
  };
}

function projectCommunityGraph(userId: string) {
  const graphName = `email-com-${userId}`;
  return {
    graphName,
    project: `
      CALL gds.graph.project.cypher(
        '${graphName}',
        'MATCH (u:User {userId: $userId})-[:OWNS_ACCOUNT]->(:EmailAccount)-[:HAS_EMAIL]->(e:Email)
         WHERE e.communityId IS NOT NULL OR EXISTS((e)-[:SIMILAR_TO]-())
         RETURN id(e) AS id',
        'MATCH (u:User {userId: $userId})-[:OWNS_ACCOUNT]->(:EmailAccount)-[:HAS_EMAIL]->(e1:Email)-[r:SIMILAR_TO]->(e2:Email)<-[:HAS_EMAIL]-(:EmailAccount)<-[:OWNS_ACCOUNT]-(u)
         RETURN id(e1) AS source, id(e2) AS target, r.score AS weight',
        { parameters: { userId: $userId } }
      )
    `,
  };
}

// ─── Community Label Generation ──────────────────────────────────────────────

// User-scoped: get community members for a specific user
const GET_USER_COMMUNITY_MEMBERS = `
  MATCH (u:User {userId: $userId})-[:OWNS_ACCOUNT]->(:EmailAccount)-[:HAS_EMAIL]->(e:Email)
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

const SET_COMMUNITY_LABEL = `
  MATCH (e:Email)
  WHERE e.communityId = $communityId
  SET e.topicLabel = $label,
      e.topicDescription = $description
`;

// User-scoped cleanup
const CLEAR_USER_SIMILAR_TO = `
  MATCH (u:User {userId: $userId})-[:OWNS_ACCOUNT]->(:EmailAccount)-[:HAS_EMAIL]->(e1:Email)-[r:SIMILAR_TO]->(e2:Email)
  DELETE r
`;

const CLEAR_USER_COMMUNITIES = `
  MATCH (u:User {userId: $userId})-[:OWNS_ACCOUNT]->(:EmailAccount)-[:HAS_EMAIL]->(e:Email)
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
 * Check if GDS is available and this user has enough embedded emails.
 */
export async function canRunCommunityDetection(userId: string): Promise<{ available: boolean; emailCount: number; reason?: string }> {
  try {
    await writeQuery(`RETURN gds.version() AS version`);
  } catch {
    return { available: false, emailCount: 0, reason: 'GDS plugin not loaded' };
  }

  const result = await query<{ count: number }>(
    `MATCH (u:User {userId: $userId})-[:OWNS_ACCOUNT]->(:EmailAccount)-[:HAS_EMAIL]->(e:Email)
     WHERE e.embedding IS NOT NULL
     RETURN count(e) AS count`,
    { userId },
  );
  const emailCount = result[0]?.count ?? 0;

  if (emailCount < 5) {
    return { available: false, emailCount, reason: `Only ${emailCount} embedded emails — need at least 5` };
  }

  return { available: true, emailCount };
}

/**
 * Full pipeline — USER-SCOPED: kNN similarity → Louvain communities → labels.
 * Each user gets isolated GDS graph projections. Results are written to both
 * Neo4j (for caching/fast reads) and MongoDB (source of truth).
 */
export async function detectCommunities(userId: string): Promise<{
  topics: CommunityTopic[];
  stats: { nodesCompared: number; edgesCreated: number; communityCount: number; modularity: number };
}> {
  console.log(`[communities] Starting community detection for user ${userId}...`);

  const simGraph = projectSimilarityGraph(userId);
  const comGraph = projectCommunityGraph(userId);

  // 1. Clean up previous run for THIS user only
  await write(CLEAR_USER_SIMILAR_TO, { userId });
  await write(CLEAR_USER_COMMUNITIES, { userId });
  try { await writeQuery(`CALL gds.graph.drop('${simGraph.graphName}', false)`); } catch { /* ok */ }
  try { await writeQuery(`CALL gds.graph.drop('${comGraph.graphName}', false)`); } catch { /* ok */ }

  // 2. Project this user's emails with embeddings into GDS
  console.log(`[communities] Projecting ${simGraph.graphName}...`);
  await writeQuery(simGraph.projectNodes, { userId });

  // 3. Run kNN to create SIMILAR_TO edges
  console.log('[communities] Running kNN...');
  const knnResult = await writeQuery<{ nodesCompared: number; relationshipsWritten: number; meanSimilarity: number }>(
    `CALL gds.knn.write('${simGraph.graphName}', {
      nodeProperties: ['embedding'],
      topK: 10,
      similarityCutoff: 0.5,
      writeRelationshipType: 'SIMILAR_TO',
      writeProperty: 'score',
      concurrency: 4
    })
    YIELD nodesCompared, relationshipsWritten, similarityDistribution
    RETURN nodesCompared, relationshipsWritten,
           similarityDistribution.mean AS meanSimilarity`,
  );
  const knn = knnResult[0];
  console.log(`[communities] kNN: ${knn.nodesCompared} nodes, ${knn.relationshipsWritten} edges (mean sim: ${knn.meanSimilarity.toFixed(3)})`);

  // Drop the embedding projection
  try { await writeQuery(`CALL gds.graph.drop('${simGraph.graphName}', false)`); } catch { /* ok */ }

  // 4. Project the similarity graph for Louvain
  console.log(`[communities] Projecting ${comGraph.graphName} for Louvain...`);
  await writeQuery(comGraph.project, { userId });

  // 5. Run Louvain
  console.log('[communities] Running Louvain...');
  const louvainResult = await writeQuery<{ communityCount: number; modularity: number }>(
    `CALL gds.louvain.write('${comGraph.graphName}', {
      writeProperty: 'communityId',
      relationshipWeightProperty: 'weight',
      includeIntermediateCommunities: false
    })
    YIELD communityCount, modularity
    RETURN communityCount, modularity`,
  );
  const louvain = louvainResult[0];
  console.log(`[communities] Louvain: ${louvain.communityCount} communities (modularity: ${louvain.modularity.toFixed(3)})`);

  // Clean up GDS projection
  try { await writeQuery(`CALL gds.graph.drop('${comGraph.graphName}', false)`); } catch { /* ok */ }

  // 6. Retrieve communities for THIS user
  const communities = await query<{ communityId: number; emails: CommunityTopic['emails'] }>(
    GET_USER_COMMUNITY_MEMBERS,
    { userId },
  );

  // 7. Generate topic labels and persist
  const topics: CommunityTopic[] = [];
  const mongoUpdates: Array<{ uid: string; communityId: number; topicLabel: string; topicDescription: string }> = [];

  for (const c of communities) {
    const { label, description } = generateTopicLabel(c.emails);

    // Persist label on Neo4j nodes
    await write(SET_COMMUNITY_LABEL, {
      communityId: c.communityId,
      label,
      description,
    });

    // Queue MongoDB updates
    for (const e of c.emails) {
      mongoUpdates.push({
        uid: e.uid,
        communityId: c.communityId,
        topicLabel: label,
        topicDescription: description,
      });
    }

    topics.push({
      communityId: c.communityId,
      label,
      description,
      emails: c.emails,
    });
  }

  // 8. Write community results back to MongoDB
  try {
    await setCommunityOnEmails(mongoUpdates);
    console.log(`[communities] MongoDB: updated ${mongoUpdates.length} email docs with community info`);
  } catch (err: any) {
    console.error(`[communities] MongoDB writeback failed:`, err.message);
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
 * Get cached communities for a specific user without re-running the pipeline.
 */
export async function getCachedCommunities(userId: string): Promise<CommunityTopic[] | null> {
  const result = await query<{ communityId: number; emails: CommunityTopic['emails'] }>(
    GET_USER_COMMUNITY_MEMBERS,
    { userId },
  );

  if (result.length === 0) return null;

  const firstEmail = result[0].emails[0];
  if (!firstEmail) return null;

  const labelCheck = await query<{ label: string; description: string }>(
    `MATCH (e:Email {uid: $uid}) RETURN e.topicLabel AS label, e.topicDescription AS description`,
    { uid: firstEmail.uid },
  );

  if (!labelCheck[0]?.label) return null;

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

// ─── Topic label generation (unchanged) ──────────────────────────────────────

function generateTopicLabel(emails: CommunityTopic['emails']): { label: string; description: string } {
  if (emails.length === 0) return { label: 'Unknown', description: '' };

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
    if (e.tags) {
      for (const tag of e.tags) tagCounts[tag] = (tagCounts[tag] || 0) + 1;
    }
    if (e.category) categoryCounts[e.category] = (categoryCounts[e.category] || 0) + 1;
    const sender = e.fromName || e.from;
    if (sender) senderCounts[sender] = (senderCounts[sender] || 0) + 1;
    if (e.subject) {
      for (const w of e.subject.toLowerCase().split(/\W+/)) {
        if (w.length > 2 && !stopWords.has(w)) words[w] = (words[w] || 0) + 1;
      }
    }
  }

  const topTags = Object.entries(tagCounts).sort((a, b) => b[1] - a[1]);
  const topCategories = Object.entries(categoryCounts).sort((a, b) => b[1] - a[1]);
  const topWords = Object.entries(words).sort((a, b) => b[1] - a[1]);
  const topSenders = Object.entries(senderCounts).sort((a, b) => b[1] - a[1]);

  const categoryNames: Record<string, string> = {
    action_required: 'Action Required', financial: 'Financial',
    legal_compliance: 'Legal & Compliance', operations: 'Operations',
    hr_staffing: 'HR & Staffing', vendor_supplier: 'Vendors & Suppliers',
    customer: 'Customer Communications', newsletter_promo: 'Newsletters & Promos',
    internal: 'Internal', notification: 'Notifications',
    spam_junk: 'Spam & Junk', authentication: 'Authentication & Security',
  };

  let label: string;
  const dominantTag = topTags[0];
  const dominantCategory = topCategories[0];

  if (dominantTag && dominantTag[1] >= emails.length * 0.5) {
    label = dominantTag[0].split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
  } else if (topWords.length >= 2) {
    label = topWords.slice(0, 3).map(([w]) => w.charAt(0).toUpperCase() + w.slice(1)).join(' & ');
  } else if (dominantCategory) {
    label = categoryNames[dominantCategory[0]] || dominantCategory[0].replace(/_/g, ' ');
  } else {
    label = `Topic ${emails.length} emails`;
  }

  const descParts: string[] = [];
  if (topSenders[0]) descParts.push(`From ${topSenders[0][0]}`);
  if (topCategories.length > 1) {
    descParts.push(`spans ${topCategories.map(([c]) => categoryNames[c] || c).join(', ')}`);
  } else if (dominantCategory) {
    descParts.push(categoryNames[dominantCategory[0]] || dominantCategory[0]);
  }

  return { label, description: descParts.join(' · ') };
}
