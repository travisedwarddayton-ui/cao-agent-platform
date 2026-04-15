// Agent Platform Server
// Express server: serves Teams-style UI + /api/chat backed by open-multi-agent

import express from 'express';
import session from 'express-session';
import MongoStore from 'connect-mongo';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import dotenv from 'dotenv';

dotenv.config({ override: true }); // override shell env — .env values take precedence

import { handleChat, handleTeamTask } from './orchestrator.js';
import type { ChatRequest } from './orchestrator.js';
import { runAgentWithTools } from './agents/loop.js';
import { ALL_AGENTS } from './agents/index.js';
import { AGENT_TOOLS } from './agents/tools.js';
import { handleEmailQuery } from './email/agent.js';
import { getInbox, getUserAccounts, searchInbox, invalidateCache } from './email/inbox.js';
import { emailToAccountId } from './email/accounts.js';
import { getAuthUrl, handleCallback, hasToken } from './email/oauth.js';
import { initAllSchemas, AGENT_LOB_MAP } from './graph/index.js';
import { write } from './graph/driver.js';
import { EMAIL_QUERIES } from './graph/schemas/email.js';
import { getLoginUrl, handleLoginCallback } from './auth.js';
import type { UserSession } from './auth.js';
import { ingestAllLocations, backfillHistory, todayBusinessDate, dateToBusinessDate } from './toast/ingest.js';
import { getLocationRanking, getTopItems, getDailyRevenue, getRevenueTrend, getOrderSourceBreakdown, getDiningOptionBreakdown } from './toast/schema.js';
import { searchOrders, backfillAllOrderEmbeddings } from './toast/embeddings.js';
import { searchR365 } from './r365/embeddings.js';
import { canRunCommunityDetection, detectCommunities, getCachedCommunities } from './graph/communities.js';
import type { CommunityTopic } from './graph/communities.js';
import { getLatestSales, runScrapeAndStore, runLevel0Sync, buildR365ContextString, toastDateToIso } from './r365/scraper.js';
import { getRecentR365Rows, getR365RowsInRange } from './r365/store.js';
import { runReconciliation } from './reconciliation/engine.js';

// Extend express-session with our user data
declare module 'express-session' {
  interface SessionData {
    user?: UserSession;
  }
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const app = express();
const PORT = parseInt(process.env.PORT || '3100', 10);

// Middleware
app.use(express.json());
const MONGO_URI = process.env.MONGO_URI || 'mongodb://cao:REDACTED_NEO4J_PASSWORD@localhost:27018/cao_platform?authSource=admin';

app.use(session({
  secret: process.env.SESSION_SECRET || 'cao-platform-secret-change-me',
  resave: false,
  saveUninitialized: false,
  store: MongoStore.create({
    mongoUrl: MONGO_URI,
    dbName: 'cao_platform',
    collectionName: 'sessions',
    ttl: 7 * 24 * 60 * 60, // 7 days in seconds
    autoRemove: 'native',
  }),
  cookie: {
    secure: false,
    httpOnly: true,
    maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
  },
}));
app.use(express.static(join(__dirname, '..', 'public')));

// Initialize databases on startup
import { getDb, ensureIndexes } from './db/mongo.js';

Promise.all([
  initAllSchemas().catch(err => {
    console.error('[startup] Neo4j schema init failed (will retry on first query):', err.message);
  }),
  getDb().then(() => ensureIndexes()).catch(err => {
    console.error('[startup] MongoDB init failed:', err.message);
  }),
]);

// ─── Simple in-process TTL cache ─────────────────────────────────────────────
// Used to avoid recomputing expensive finance endpoints on every hit.
const _cache = new Map<string, { data: any; expires: number }>();
function cacheGet(key: string): any | null {
  const e = _cache.get(key);
  return e && Date.now() < e.expires ? e.data : null;
}
function cacheSet(key: string, data: any, ttlMs: number): void {
  _cache.set(key, { data, expires: Date.now() + ttlMs });
}

// Health check (public)
app.get('/api/health', (_req, res) => {
  res.json({
    status: 'ok',
    platform: 'cao-agent-platform',
    agents: ['operations', 'sportsbook', 'finance', 'reports', 'assistant', 'email'],
    emailSystem: 'dynamic',
    agentLOBMap: Object.fromEntries(
      Object.entries(AGENT_LOB_MAP).map(([agent, client]) => [agent, 'lobs' in client ? client.lobs : ['GLOBAL']]),
    ),
  });
});

// ─── Google Login ────────────────────────────────────────────────────────────

app.get('/auth/login', (_req, res) => {
  try {
    const url = getLoginUrl();
    res.redirect(url);
  } catch (err: any) {
    res.status(500).send(`
      <body style="font-family:sans-serif;background:#1e1e2e;color:white;padding:2rem">
        <h2>Login unavailable</h2>
        <p>${err.message}</p>
      </body>`);
  }
});

app.get('/auth/login/callback', async (req, res) => {
  const code = String(req.query.code || '');
  if (!code) { res.status(400).send('Missing authorization code'); return; }

  try {
    const user = await handleLoginCallback(code);
    req.session.user = user;
    res.redirect('/dashboard.html');

    // Background warmup — fire and forget all data ingestion on login
    Promise.all([
      // R365: level-0 backfill on first login, incremental otherwise
      getRecentR365Rows(1)
        .then(rows => { return rows.length > 0 ? runScrapeAndStore().then(() => {}) : runLevel0Sync().then(() => {}); })
        .catch(e => console.warn('[warmup] R365:', e.message)),

      // Toast: backfill last 7 days if Neo4j is empty, otherwise just ingest today
      getLocationRanking(todayBusinessDate(), todayBusinessDate())
        .then(rows => { return rows.length > 0 ? ingestAllLocations(todayBusinessDate(), true).then(() => {}) : backfillHistory(7); })
        .catch(e => console.warn('[warmup] Toast:', e.message)),
    ]).then(() => console.log('[warmup] Login background sync complete')).catch(() => {});
  } catch (err: any) {
    res.status(500).send(`
      <body style="font-family:Nunito,sans-serif;background:#1e1e2e;color:white;display:flex;align-items:center;justify-content:center;min-height:100vh;flex-direction:column;gap:1rem">
        <div style="background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.1);border-radius:16px;padding:2rem 2.5rem;text-align:center;max-width:440px">
          <div style="font-size:2.5rem;margin-bottom:1rem">&#10060;</div>
          <h2 style="font-size:1.3rem;margin-bottom:0.5rem">Sign-in failed</h2>
          <p style="color:rgba(255,255,255,0.5);font-size:0.9rem">${err.message}</p>
          <a href="/" style="display:inline-block;margin-top:1.5rem;background:#dd3333;color:white;padding:8px 20px;border-radius:8px;text-decoration:none;font-weight:600">Try again</a>
        </div>
      </body>`);
  }
});

app.get('/auth/logout', (req, res) => {
  req.session.destroy(() => { res.redirect('/'); });
});

app.get('/api/me', (req, res) => {
  if (req.session.user) {
    res.json({ authenticated: true, user: req.session.user });
  } else {
    res.status(401).json({ authenticated: false });
  }
});

// ─── Auth guard ──────────────────────────────────────────────────────────────

function requireAuth(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (req.session.user) return next();
  // Always return 401 JSON for API routes (req.originalUrl has the full path)
  if (req.originalUrl.startsWith('/api/')) {
    res.status(401).json({ detail: 'Not authenticated. Sign in at /' });
    return;
  }
  res.redirect('/');
}

app.use('/api/chat', requireAuth);
app.use('/api/email', requireAuth);
app.use('/api/ops', requireAuth);
app.use('/api/team', requireAuth);

app.get('/dashboard.html', (req, res, next) => {
  if (!req.session.user) { res.redirect('/'); return; }
  next();
});

// ─── Conversation history for tool-use loop ──────────────────────────────────
// Keyed by userId:agent:conversationId
const toolConversations = new Map<string, Array<{ role: string; content: string }>>();

// ─── Chat endpoint ───────────────────────────────────────────────────────────

app.post('/api/chat', async (req, res) => {
  try {
    const { message, agent, conversation_id } = req.body as ChatRequest;
    if (!message || !agent) {
      res.status(400).json({ detail: 'message and agent are required' });
      return;
    }

    const user = req.session.user!;
    const agentConfig = ALL_AGENTS[agent];
    const agentTools  = AGENT_TOOLS[agent] || [];

    // ── Agents with real tools: use Anthropic tool-use loop ──────────────────
    if (agentConfig && agentTools.length > 0) {
      const convId  = conversation_id || crypto.randomUUID();
      const convKey = `${user.userId}:${agent}:${convId}`;
      let history   = toolConversations.get(convKey) || [];

      // Inject a brief orientation context so the LLM knows today's date & data availability
      const today = todayBusinessDate();
      const d7    = dateToBusinessDate(new Date(Date.now() - 7  * 24 * 60 * 60 * 1000));
      const d28   = dateToBusinessDate(new Date(Date.now() - 28 * 24 * 60 * 60 * 1000));
      const dataAvailability =
        `R365 data spans May 2020 to today (26,000+ daily records across all 15 locations — labor, net sales, paidout, over/short). ` +
        `Toast POS data in Neo4j covers recent months. ` +
        `get_r365_window and get_reconciliation accept any YYYY-MM-DD date range with no cap. ` +
        `get_location_ranking, get_revenue_trend, and get_top_items accept any YYYYMMDD range within Toast history. ` +
        `Always use explicit date ranges in tool calls — never assume a short window is the limit.`;
      const orientCtx = agent === 'finance'
        ? `Today: ${today} (YYYYMMDD). Last 7 days for reference: ${d7}–${today}. ${dataAvailability} ` +
          `Use tools to fetch precise data rather than guessing. Generate charts where helpful.`
        : agent === 'operations'
        ? `Today: ${today} (YYYYMMDD). Last 7 days for reference: ${d7}–${today}. ${dataAvailability} ` +
          `Start by calling get_location_ranking and get_r365_window to get revenue + labor data together, ` +
          `then generate your Observations → Anomalies → Recommendations → Charts response.`
        : agent === 'reports'
        ? `Today: ${today} (YYYYMMDD). Last 28 days for reference: ${d28}–${today}. ${dataAvailability} ` +
          `Default to 28-day windows for recent operational views, but use longer ranges — quarterly, ` +
          `year-over-year, or full history — when the user asks about trends, seasonality, or historical patterns. ` +
          `Show week-over-week deltas. Connect patterns across sources.`
        : `Today: ${new Date().toISOString().slice(0, 10)}. ${dataAvailability}`;

      const enriched = `${orientCtx}\n\nUser: ${message}`;

      try {
        const response = await runAgentWithTools(agentConfig, enriched, history, user.userId);

        // Update history
        history = [...history,
          { role: 'user',      content: enriched  },
          { role: 'assistant', content: response  },
        ];
        if (history.length > 20) history = history.slice(-20);
        toolConversations.set(convKey, history);

        res.json({ response, conversation_id: convId, agent });
      } catch (err: any) {
        console.error(`[chat:tools] ${agent} error:`, err.message);
        res.status(500).json({ detail: err.message });
      }
      return;
    }

    // ── Agents without tools: fall back to orchestrator ──────────────────────
    const result = await handleChat({
      message,
      agent,
      conversation_id: conversation_id || null,
      user: user.name,
    });
    res.json(result);

  } catch (err: any) {
    console.error('[/api/chat] Error:', err.message);
    res.status(500).json({ detail: err.message });
  }
});

// ─── Operations data endpoint ────────────────────────────────────────────────

app.get('/api/ops/stats', async (req, res) => {
  try {
    const user = req.session.user!;
    const inbox = await getInbox(user.userId, user.name);

    // Build stats from triaged emails
    const allEmails = [
      ...inbox.urgent,
      ...inbox.high,
      ...inbox.normal,
      ...inbox.low,
      ...inbox.junk,
    ];

    // Priority breakdown
    const priorityBreakdown = {
      urgent: inbox.urgent.length,
      high: inbox.high.length,
      normal: inbox.normal.length,
      low: inbox.low.length,
      junk: inbox.junk.length,
    };

    // Category breakdown
    const categoryMap: Record<string, number> = {};
    for (const e of allEmails) {
      categoryMap[e.category] = (categoryMap[e.category] || 0) + 1;
    }

    // By account
    const accountBreakdown: Record<string, number> = {};
    for (const e of allEmails) {
      accountBreakdown[e.accountLabel] = (accountBreakdown[e.accountLabel] || 0) + 1;
    }

    // By business line
    const businessLineMap: Record<string, number> = {};
    for (const e of allEmails) {
      businessLineMap[e.businessLine] = (businessLineMap[e.businessLine] || 0) + 1;
    }

    // Emails by hour (for activity timeline)
    const hourMap: Record<number, number> = {};
    for (const e of allEmails) {
      const hour = new Date(e.receivedAt).getHours();
      hourMap[hour] = (hourMap[hour] || 0) + 1;
    }

    // Action required count
    const actionRequired = allEmails.filter(e =>
      e.actionNeeded && e.actionNeeded !== 'None' && e.actionNeeded !== 'none',
    ).length;

    res.json({
      totalEmails: allEmails.length,
      totalUnread: inbox.totalUnread,
      actionRequired,
      priorityBreakdown,
      categoryBreakdown: categoryMap,
      accountBreakdown,
      businessLineBreakdown: businessLineMap,
      activityByHour: hourMap,
      fetchedAt: inbox.fetchedAt,
    });
  } catch (err: any) {
    console.error('[/api/ops/stats] Error:', err.message);
    res.status(500).json({ detail: err.message });
  }
});

// Combined ops dashboard: email + Toast 7-day snapshot + R365 labor
app.get('/api/ops/dashboard', async (req, res) => {
  const cached = cacheGet('ops:dashboard');
  if (cached) { res.json(cached); return; }

  try {
    const user = req.session.user!;
    const today = todayBusinessDate();
    const yesterday = dateToBusinessDate(new Date(Date.now() - 1 * 24 * 60 * 60 * 1000));
    const d7 = dateToBusinessDate(new Date(Date.now() - 7 * 24 * 60 * 60 * 1000));

    const d7Iso = toastDateToIso(d7);
    const todayIso = toastDateToIso(today);
    const [inbox, ranking7, trend7, r365Rows, topItems7, sourceSplit, diningOpt] = await Promise.all([
      getInbox(user.userId, user.name).catch(() => null),
      getLocationRanking(d7, today).catch(() => []),
      getRevenueTrend(d7, today).catch(() => []),
      getR365RowsInRange(d7Iso, todayIso).catch(() => []),
      getTopItems(d7, today, 8).catch(() => []),
      getOrderSourceBreakdown(d7, today).catch(() => []),
      getDiningOptionBreakdown(d7, today).catch(() => []),
    ]);

    // Email stats
    const emailStats = inbox ? (() => {
      const all = [...inbox.urgent, ...inbox.high, ...inbox.normal, ...inbox.low, ...inbox.junk];
      const actionItems = all.filter(e => e.actionNeeded && e.actionNeeded !== 'None' && e.actionNeeded !== 'none');
      return {
        total: all.length,
        urgent: inbox.urgent.length,
        actionRequired: actionItems.length,
        actionItems: actionItems.slice(0, 5).map(e => ({
          subject: e.subject || '',
          category: e.category || '',
          priority: e.priority || 'normal',
          from: e.fromName || e.from || '',
        })),
        priorityBreakdown: { urgent: inbox.urgent.length, high: inbox.high.length, normal: inbox.normal.length, low: inbox.low.length },
        categoryBreakdown: all.reduce((m: Record<string, number>, e) => { m[e.category] = (m[e.category] || 0) + 1; return m; }, {}),
      };
    })() : null;

    // Toast revenue totals (convert BigInt → number)
    const toRevenue = (v: any) => v != null ? Number(v) : null;
    const enrichedRanking = ranking7.map((r: any) => ({
      location:     r.location,
      totalRevenue: toRevenue(r.totalRevenue),
      totalOrders:  toRevenue(r.totalOrders),
      avgCheck:     toRevenue(r.avgCheck),
    }));

    const trendPoints = trend7.map((t: any) => ({
      date:    t.date,
      revenue: toRevenue(t.revenue),
      orders:  toRevenue(t.orders),
    }));

    // Today vs yesterday revenue
    const todayRevenue = trendPoints.find((t: any) => t.date === today)?.revenue ?? null;
    const yesterdayRevenue = trendPoints.find((t: any) => t.date === yesterday)?.revenue ?? null;

    // R365 labor by location
    const windowStart = toastDateToIso(d7);
    const windowEnd   = toastDateToIso(today);
    const r365ByLocation: Record<string, { laborCost: number; netSales: number; guestCount: number }> = {};
    for (const row of r365Rows) {
      if (row.date < windowStart || row.date > windowEnd) continue;
      if (!r365ByLocation[row.location]) r365ByLocation[row.location] = { laborCost: 0, netSales: 0, guestCount: 0 };
      r365ByLocation[row.location].laborCost  += row.laborCost  || 0;
      r365ByLocation[row.location].netSales   += row.netSales   || 0;
      r365ByLocation[row.location].guestCount += row.guestCount || 0;
    }
    const laborByLocation = Object.entries(r365ByLocation).map(([location, d]) => ({
      location,
      laborPct: d.netSales > 0 ? Math.round((d.laborCost / d.netSales) * 10000) / 100 : null,
      netSales: Math.round(d.netSales * 100) / 100,
      guestCount: d.guestCount,
    })).sort((a, b) => (b.laborPct ?? 0) - (a.laborPct ?? 0));

    // Order source + dining option (convert BigInt counts)
    const toN = (v: any) => v != null ? Number(v) : 0;
    const sourceBreakdown = (sourceSplit as any[]).map(r => ({
      source:  r.source  || 'Unknown',
      orders:  toN(r.orders),
      revenue: toN(r.revenue),
    }));
    const diningBreakdown = (diningOpt as any[]).map(r => ({
      diningOption: r.diningOption || 'Unknown',
      orders:  toN(r.orders),
      revenue: toN(r.revenue),
    }));
    const topItemsList = (topItems7 as any[]).map(r => ({
      item:     r.item,
      category: r.category || '',
      totalQty: toN(r.totalQty),
      totalRevenue: toN(r.totalRevenue),
    }));

    const result = {
      email: emailStats,
      toast: {
        ranking: enrichedRanking,
        trend: trendPoints,
        todayRevenue,
        yesterdayRevenue,
        totalRevenue7d: enrichedRanking.reduce((s: number, r: any) => s + (r.totalRevenue || 0), 0),
        sourceBreakdown,
        diningBreakdown,
        topItems: topItemsList,
      },
      r365: {
        available: laborByLocation.length > 0,
        laborByLocation,
      },
      fetchedAt: new Date().toISOString(),
    };

    cacheSet('ops:dashboard', result, 5 * 60 * 1000); // 5-min cache
    res.json(result);
  } catch (err: any) {
    console.error('[/api/ops/dashboard] Error:', err.message);
    res.status(500).json({ detail: err.message });
  }
});


// Toast ↔ R365 reconciliation — matches daily revenue per location per day
app.get('/api/ops/reconciliation', async (req, res) => {
  const days = Math.min(Number(req.query.days) || 7, 30);
  const cacheKey = `ops:recon:${days}`;
  const cached = cacheGet(cacheKey);
  if (cached) { res.json(cached); return; }

  try {
    const result = await runReconciliation(days);
    cacheSet(cacheKey, result, 2 * 60 * 1000); // 2-min cache
    res.json(result);
  } catch (err: any) {
    console.error('[/api/ops/reconciliation] Error:', err.message);
    res.status(500).json({ detail: err.message });
  }
});

// ─── Reports / Topics endpoint ───────────────────────────────────────────────

app.use('/api/reports', requireAuth);

app.get('/api/reports/topics', async (req, res) => {
  try {
    const user = req.session.user!;
    const inbox = await getInbox(user.userId, user.name);
    const allEmails = [...inbox.urgent, ...inbox.high, ...inbox.normal, ...inbox.low, ...inbox.junk];

    // ── Role detection: analyze email patterns ──
    const categories = new Set(allEmails.map(e => e.category));
    const businessLines = new Set(allEmails.map(e => e.businessLine));
    const hasFinancial = allEmails.some(e => e.category === 'financial');
    const hasLegal = allEmails.some(e => e.category === 'legal_compliance');
    const hasHR = allEmails.some(e => e.category === 'hr_staffing');
    const hasVendor = allEmails.some(e => e.category === 'vendor_supplier');
    const actionCount = allEmails.filter(e => e.actionNeeded && e.actionNeeded !== 'None').length;
    const accountCount = Object.keys(inbox.byAccount).length;

    const ceoScore =
      (businessLines.size > 1 ? 2 : 0) +
      (accountCount > 2 ? 2 : 0) +
      (hasFinancial ? 1 : 0) +
      (hasLegal ? 2 : 0) +
      (hasHR ? 1 : 0) +
      (hasVendor ? 1 : 0) +
      (categories.size > 4 ? 2 : 0) +
      (actionCount > allEmails.length * 0.3 ? 1 : 0);

    const userRole = ceoScore >= 5 ? 'executive' : ceoScore >= 3 ? 'manager' : 'individual';

    // ── Topic clustering: try graph communities, fall back to category grouping ──
    let topics: Array<{
      id: string; name: string; count: number; unread: number;
      urgency: string; topSenders: string[]; tags: string[];
      actionRequired: number; latestSubject: string;
    }>;
    let clusteringMethod = 'category'; // track which method was used

    const gdsCheck = await canRunCommunityDetection(user.userId);
    if (gdsCheck.available) {
      // Try cached communities first, run detection if stale or missing
      const forceRefresh = req.query.refresh === '1';
      let communityTopics = forceRefresh ? null : await getCachedCommunities(user.userId);
      if (!communityTopics) {
        const result = await detectCommunities(user.userId);
        communityTopics = result.topics;
      }

      if (communityTopics && communityTopics.length > 0) {
        clusteringMethod = 'gds-louvain';
        // Build an inbox email lookup by uid for enrichment
        const emailLookup = new Map(allEmails.map(e => [e.uid, e]));

        topics = communityTopics.map(ct => {
          const senders = new Set<string>();
          const tags = new Set<string>();
          let urgency = 'low';
          let unread = 0;
          let actionRequired = 0;
          let latestSubject = '';

          for (const ge of ct.emails) {
            // Try to match back to inbox email for live priority/read state
            const inboxEmail = emailLookup.get(ge.uid);
            const sender = ge.fromName || ge.from;
            if (sender) senders.add(sender);

            const emailTags = ge.tags || (inboxEmail as any)?.tags || [];
            for (const tag of emailTags) tags.add(tag);

            const emailUrgency = ge.urgency || (inboxEmail as any)?.priority;
            if (emailUrgency === 'urgent') urgency = 'urgent';
            else if (emailUrgency === 'high' && urgency !== 'urgent') urgency = 'high';
            else if (emailUrgency === 'normal' && urgency === 'low') urgency = 'normal';

            if (ge.isRead === false || (inboxEmail && !(inboxEmail as any).isRead)) unread++;

            const action = ge.actionRequired || (inboxEmail as any)?.actionNeeded;
            if (action && action !== 'None') actionRequired++;

            if (!latestSubject) latestSubject = ge.subject || '';
          }

          return {
            id: `community-${ct.communityId}`,
            name: ct.label,
            count: ct.emails.length,
            unread,
            urgency,
            topSenders: [...senders].slice(0, 3),
            tags: [...tags].slice(0, 5),
            actionRequired,
            latestSubject,
          };
        })
        .filter(t => t.count > 0)
        .sort((a, b) => {
          const urgencyOrder: Record<string, number> = { urgent: 0, high: 1, normal: 2, low: 3 };
          return (urgencyOrder[a.urgency] || 3) - (urgencyOrder[b.urgency] || 3) || b.count - a.count;
        });
      } else {
        // GDS ran but produced no communities — fall through to category grouping
        topics = buildCategoryTopics(allEmails);
      }
    } else {
      // GDS not available — use category grouping
      topics = buildCategoryTopics(allEmails);
    }

    // ── Sender analysis ──
    const senderMap: Record<string, { count: number; urgent: number; categories: Set<string> }> = {};
    for (const e of allEmails) {
      const sender = e.fromName || e.from;
      if (!senderMap[sender]) senderMap[sender] = { count: 0, urgent: 0, categories: new Set() };
      senderMap[sender].count++;
      if (e.priority === 'urgent' || e.priority === 'high') senderMap[sender].urgent++;
      senderMap[sender].categories.add(e.category);
    }

    const topSenders = Object.entries(senderMap)
      .map(([name, s]) => ({ name, count: s.count, urgent: s.urgent, categories: [...s.categories] }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 5);

    // ── Trend detection ──
    const trends: Array<{ type: string; label: string; detail: string }> = [];
    if (inbox.urgent.length > 0) {
      trends.push({ type: 'alert', label: 'Urgent Items', detail: `${inbox.urgent.length} email(s) need immediate action` });
    }
    const pendingActions = allEmails.filter(e => e.actionNeeded && e.actionNeeded !== 'None');
    if (pendingActions.length > 2) {
      trends.push({ type: 'warning', label: 'Action Backlog', detail: `${pendingActions.length} emails awaiting your response` });
    }
    if (inbox.junk.length > allEmails.length * 0.3) {
      trends.push({ type: 'info', label: 'High Noise Ratio', detail: `${Math.round(inbox.junk.length / allEmails.length * 100)}% of inbox is junk/promo` });
    }

    // ── Per-inbox breakdown ──
    const inboxMap: Record<string, { label: string; emails: typeof allEmails }> = {};
    for (const e of allEmails) {
      const key = e.accountLabel || e.businessLine || 'Unknown';
      if (!inboxMap[key]) inboxMap[key] = { label: key, emails: [] };
      inboxMap[key].emails.push(e);
    }

    const inboxes = Object.entries(inboxMap).map(([key, data]) => {
      const emails = data.emails;
      const unread = emails.filter(e => !e.isRead).length;
      const urgent = emails.filter(e => e.priority === 'urgent').length;
      const high = emails.filter(e => e.priority === 'high').length;
      const actions = emails.filter(e => e.actionNeeded && e.actionNeeded !== 'None').length;

      // Category breakdown within this inbox
      const cats: Record<string, number> = {};
      for (const e of emails) {
        const cat = e.category || 'other';
        cats[cat] = (cats[cat] || 0) + 1;
      }

      // Top senders within this inbox
      const senders: Record<string, number> = {};
      for (const e of emails) {
        const s = e.fromName || e.from;
        if (s) senders[s] = (senders[s] || 0) + 1;
      }
      const inboxTopSenders = Object.entries(senders)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([name, count]) => ({ name, count }));

      // Topics for this inbox (filter from global topics by matching emails)
      const inboxUids = new Set(emails.map(e => e.uid));
      const inboxTopics = topics
        .map(t => {
          // For community-based topics, we don't have uid lists — use businessLine match
          // For category topics, filter by the emails in this inbox
          return t;
        })
        .filter(t => t.count > 0);

      return {
        id: key,
        label: data.label,
        businessLine: emails[0]?.businessLine || key,
        count: emails.length,
        unread,
        urgent,
        high,
        actionRequired: actions,
        categories: cats,
        topSenders: inboxTopSenders,
        latestSubject: emails[0]?.subject || '',
        latestFrom: emails[0]?.fromName || emails[0]?.from || '',
      };
    }).sort((a, b) => {
      // Sort by urgency first, then count
      if (a.urgent !== b.urgent) return b.urgent - a.urgent;
      return b.count - a.count;
    });

    res.json({
      userRole,
      ceoScore,
      totalEmails: allEmails.length,
      totalUnread: inbox.totalUnread,
      inboxes,
      topics,
      topSenders,
      trends,
      clusteringMethod,
      fetchedAt: inbox.fetchedAt,
    });
  } catch (err: any) {
    console.error('[/api/reports/topics] Error:', err.message);
    res.status(500).json({ detail: err.message });
  }
});

// ─── Reports: 4-week business intelligence endpoint ──────────────────────────

app.get('/api/reports/insights', async (req, res) => {
  const cached = cacheGet('reports:insights');
  if (cached) { res.json(cached); return; }

  try {
    const user = req.session.user!;
    const now  = new Date();
    const today = todayBusinessDate();

    // Week boundaries: w4 = most recent 7 days, w1 = oldest (21-28 days ago)
    const day = (offset: number) => dateToBusinessDate(new Date(now.getTime() - offset * 86400000));
    const w1s = day(27), w1e = day(21);
    const w2s = day(20), w2e = day(14);
    const w3s = day(13), w3e = day(7);
    const w4s = day(6),  w4e = day(0);
    const d28 = day(27);

    // Current month for pace calculation
    const monthStart = dateToBusinessDate(new Date(now.getFullYear(), now.getMonth(), 1));

    const isoFromBd = (bd: number) => { const s = String(bd); return `${s.slice(0,4)}-${s.slice(4,6)}-${s.slice(6,8)}`; };
    const d28Iso   = isoFromBd(d28);
    const todayIso = isoFromBd(today);
    const [trend30, dailyByLoc, r365Rows, topItems30, inbox] = await Promise.all([
      getRevenueTrend(d28, today).catch(() => []),
      getDailyRevenue(d28, today).catch(() => []),
      getR365RowsInRange(d28Iso, todayIso).catch(() => []),
      getTopItems(d28, today, 10).catch(() => []),
      getInbox(user.userId, user.name).catch(() => null),
    ]);

    const toN = (v: any) => v != null ? Number(v) : 0;

    // Chain-level daily trend
    const trendPoints = (trend30 as any[]).map(t => ({
      date: toN(t.date), revenue: toN(t.revenue), orders: toN(t.orders),
    }));

    const sumRev = (s: number, e: number) =>
      trendPoints.filter(t => t.date >= s && t.date <= e).reduce((acc, t) => acc + t.revenue, 0);
    const sumOrd = (s: number, e: number) =>
      trendPoints.filter(t => t.date >= s && t.date <= e).reduce((acc, t) => acc + t.orders, 0);

    const w1rev = sumRev(w1s, w1e), w2rev = sumRev(w2s, w2e);
    const w3rev = sumRev(w3s, w3e), w4rev = sumRev(w4s, w4e);

    // Toast WoW is reliable only when the prior week has ≥20% of current week revenue.
    // If Toast history is sparse (e.g. Neo4j backfill is recent), fall back to R365 net sales.
    // R365 WoW is computed after laborWeeks is built below — placeholder here, filled after.
    const toastWowReliable = w3rev > 0 && w3rev >= w4rev * 0.2;

    // Monthly pace
    const monthRevenue = trendPoints
      .filter(t => t.date >= monthStart && t.date <= today)
      .reduce((s, t) => s + t.revenue, 0);
    const daysElapsed  = now.getDate();
    const daysInMonth  = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
    const projectedRev = daysElapsed > 0 ? (monthRevenue / daysElapsed) * daysInMonth : 0;

    // Per-location weekly revenue from daily data
    const locDailyMap: Record<string, Record<number, number>> = {};
    for (const row of dailyByLoc as any[]) {
      const loc  = row.location as string;
      const date = toN(row.date);
      if (!locDailyMap[loc]) locDailyMap[loc] = {};
      locDailyMap[loc][date] = (locDailyMap[loc][date] || 0) + toN(row.revenue);
    }

    const locWeekRev = (loc: string, s: number, e: number) =>
      Object.entries(locDailyMap[loc] || {})
        .filter(([d]) => Number(d) >= s && Number(d) <= e)
        .reduce((acc, [, r]) => acc + r, 0);

    const locationTrajectory = Object.keys(locDailyMap).map(location => {
      const w = [w1s,w1e,w2s,w2e,w3s,w3e,w4s,w4e];
      const weeks = [
        Math.round(locWeekRev(location, w[0], w[1]) * 100) / 100,
        Math.round(locWeekRev(location, w[2], w[3]) * 100) / 100,
        Math.round(locWeekRev(location, w[4], w[5]) * 100) / 100,
        Math.round(locWeekRev(location, w[6], w[7]) * 100) / 100,
      ];
      const [, , prev, curr] = weeks;
      const delta = prev > 0 ? Math.round(((curr - prev) / prev) * 1000) / 10 : 0;
      return {
        location,
        weeks,
        current: weeks[3],
        trend: delta > 5 ? 'up' : delta < -5 ? 'down' : 'flat',
        delta,
      };
    }).sort((a, b) => b.current - a.current);

    // R365 labor by week
    const bdToIso = (bd: number) => {
      const s = String(bd);
      return `${s.slice(0,4)}-${s.slice(4,6)}-${s.slice(6,8)}`;
    };
    const [w1si, w1ei, w2si, w2ei, w3si, w3ei, w4si, w4ei] =
      [w1s,w1e,w2s,w2e,w3s,w3e,w4s,w4e].map(bdToIso);
    const laborWeeks = [
      { label: '3 weeks ago', lc: 0, ns: 0 }, { label: '2 weeks ago', lc: 0, ns: 0 },
      { label: 'Last week',   lc: 0, ns: 0 }, { label: 'This week',   lc: 0, ns: 0 },
    ];
    const wRanges = [[w1si,w1ei],[w2si,w2ei],[w3si,w3ei],[w4si,w4ei]];
    for (const row of r365Rows as any[]) {
      for (let i = 0; i < 4; i++) {
        if (row.date >= wRanges[i][0] && row.date <= wRanges[i][1]) {
          laborWeeks[i].lc += row.laborCost || 0;
          laborWeeks[i].ns += row.netSales  || 0;
        }
      }
    }
    // R365 weekly net sales (full history — always reliable)
    const r365w3 = laborWeeks[2].ns, r365w4 = laborWeeks[3].ns;
    const r365WowDelta = r365w3 > 0 ? Math.round(((r365w4 - r365w3) / r365w3) * 1000) / 10 : null;

    const wowDelta    = toastWowReliable ? (w3rev > 0 ? Math.round(((w4rev - w3rev) / w3rev) * 1000) / 10 : 0) : (r365WowDelta ?? 0);
    const wowSource   = toastWowReliable ? 'toast' : 'r365';
    const trajectory  = wowDelta > 5 ? 'growing' : wowDelta < -5 ? 'declining' : 'stable';

    // When Toast history is sparse, substitute R365 net sales as the weekly revenue bars
    const weeklyRevenueSource = toastWowReliable ? [
      { label: '3 weeks ago', revenue: Math.round(w1rev*100)/100 },
      { label: '2 weeks ago', revenue: Math.round(w2rev*100)/100 },
      { label: 'Last week',   revenue: Math.round(w3rev*100)/100 },
      { label: 'This week',   revenue: Math.round(w4rev*100)/100 },
    ] : laborWeeks.map(w => ({ label: w.label, revenue: Math.round(w.ns*100)/100 }));

    const laborByWeek = laborWeeks.map(w => ({
      label:    w.label,
      laborPct: w.ns > 0 ? Math.round((w.lc / w.ns) * 10000) / 100 : null,
    }));

    // Email intelligence
    const emailStats = inbox ? (() => {
      const all = [...inbox.urgent, ...inbox.high, ...inbox.normal, ...inbox.low, ...inbox.junk];
      const actionItems = all.filter(e => e.actionNeeded && e.actionNeeded !== 'None');
      const catBreak = all.reduce((m: Record<string, number>, e: any) => {
        m[e.category] = (m[e.category] || 0) + 1; return m;
      }, {});
      return {
        total: all.length,
        urgent: inbox.urgent.length,
        actionRequired: actionItems.length,
        topCategories: Object.entries(catBreak)
          .sort((a, b) => (b[1] as number) - (a[1] as number))
          .slice(0, 5)
          .map(([cat, count]) => ({ cat: cat.replace(/_/g, ' '), count })),
        urgentItems: inbox.urgent.slice(0, 3).map((e: any) => ({
          subject: e.subject || '',
          from:    e.fromName || e.from || '',
        })),
      };
    })() : null;

    const result = {
      trajectory,
      wowDelta,
      wowSource,
      weeklyRevenue: weeklyRevenueSource,
      trend30: trendPoints,
      monthlyPace: {
        current:    Math.round(monthRevenue * 100) / 100,
        projected:  Math.round(projectedRev  * 100) / 100,
        daysElapsed,
        daysInMonth,
        pctComplete: Math.round((daysElapsed / daysInMonth) * 100),
      },
      locationTrajectory,
      laborByWeek,
      topItems: (topItems30 as any[]).map(r => ({
        item: r.item, totalQty: toN(r.totalQty), totalRevenue: toN(r.totalRevenue),
      })),
      email: emailStats,
      fetchedAt: new Date().toISOString(),
    };

    cacheSet('reports:insights', result, 10 * 60 * 1000); // 10-min cache
    res.json(result);
  } catch (err: any) {
    console.error('[/api/reports/insights] Error:', err.message);
    res.status(500).json({ detail: err.message });
  }
});

// ─── Category-based topic fallback (used when GDS is not available) ──────────

function buildCategoryTopics(allEmails: Array<any>) {
  const topicMap: Record<string, { emails: typeof allEmails; urgency: string; senders: Set<string>; tags: Set<string> }> = {};

  for (const e of allEmails) {
    const topicKey = e.category || 'other';
    if (!topicMap[topicKey]) {
      topicMap[topicKey] = { emails: [], urgency: 'low', senders: new Set(), tags: new Set() };
    }
    topicMap[topicKey].emails.push(e);

    const senderName = e.fromName || e.from;
    if (senderName) topicMap[topicKey].senders.add(senderName);
    for (const tag of e.tags || []) topicMap[topicKey].tags.add(tag);

    if (e.priority === 'urgent') topicMap[topicKey].urgency = 'urgent';
    else if (e.priority === 'high' && topicMap[topicKey].urgency !== 'urgent') topicMap[topicKey].urgency = 'high';
    else if (e.priority === 'normal' && topicMap[topicKey].urgency === 'low') topicMap[topicKey].urgency = 'normal';
  }

  const topicNames: Record<string, string> = {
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
    other: 'Other',
  };

  return Object.entries(topicMap)
    .map(([key, t]) => ({
      id: key,
      name: topicNames[key] || key.replace(/_/g, ' '),
      count: t.emails.length,
      unread: t.emails.filter(e => !e.isRead).length,
      urgency: t.urgency,
      topSenders: [...t.senders].slice(0, 3),
      tags: [...t.tags].slice(0, 5),
      actionRequired: t.emails.filter(e => e.actionNeeded && e.actionNeeded !== 'None').length,
      latestSubject: t.emails[0]?.subject || '',
    }))
    .filter(t => t.count > 0)
    .sort((a, b) => {
      const urgencyOrder: Record<string, number> = { urgent: 0, high: 1, normal: 2, low: 3 };
      return (urgencyOrder[a.urgency] || 3) - (urgencyOrder[b.urgency] || 3) || b.count - a.count;
    });
}

// ─── Add additional Gmail account ────────────────────────────────────────────

app.get('/auth/setup', async (req, res) => {
  if (!req.session.user) { res.redirect('/'); return; }

  const user = req.session.user;
  const accounts = await getUserAccounts(user.userId);

  const rows = accounts.map(a => {
    const authorized = hasToken(user.userId, a.id);
    const icon = authorized ? '\u2705' : '\u274C';
    const status = authorized
      ? `<span style="color:#00b894">Connected</span>`
      : `<span style="color:#f47a7a">No token</span>`;
    return `<tr style="border-bottom:1px solid rgba(255,255,255,0.06)">
      <td style="padding:12px 16px">${icon}</td>
      <td style="padding:12px 16px;font-weight:600">${a.label}</td>
      <td style="padding:12px 16px;color:rgba(255,255,255,0.5);font-size:0.85rem">${a.email}</td>
      <td style="padding:12px 16px">${status}</td>
    </tr>`;
  }).join('');

  const addUrl = getAuthUrl(user.userId);

  res.send(`<!DOCTYPE html>
<html>
<head>
  <title>Email Setup</title>
  <link href="https://fonts.googleapis.com/css2?family=Nunito:wght@400;600;700;900&display=swap" rel="stylesheet">
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: Nunito, sans-serif; background: #1e1e2e; color: white; min-height: 100vh; padding: 2rem; }
    h1 { font-size: 1.4rem; margin-bottom: 0.5rem; }
    p { color: rgba(255,255,255,0.5); margin-bottom: 2rem; font-size: 0.9rem; }
    table { width: 100%; border-collapse: collapse; background: rgba(255,255,255,0.04); border-radius: 12px; overflow: hidden; }
    th { text-align: left; padding: 10px 16px; font-size: 0.7rem; text-transform: uppercase; letter-spacing: 1px; color: rgba(255,255,255,0.3); background: rgba(255,255,255,0.06); }
    a { color: #f47a7a; }
    .back { display:inline-block; margin-bottom:1.5rem; color: rgba(255,255,255,0.4); text-decoration:none; font-size:0.85rem; }
    .back:hover { color: white; }
    .btn-add { display:inline-block; margin-top:1.5rem; background:#dd3333; color:white; padding:10px 20px; border-radius:8px; text-decoration:none; font-weight:600; }
  </style>
</head>
<body>
  <a href="/dashboard.html" class="back">&larr; Back to Command Center</a>
  <h1>&#9993; Your Email Accounts</h1>
  <p>Your connected Gmail accounts. Add more accounts to expand the Email agent's access.</p>
  ${accounts.length > 0 ? `<table>
    <thead><tr><th></th><th>Account</th><th>Email</th><th>Status</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>` : '<p>No accounts connected yet.</p>'}
  <a href="${addUrl}" class="btn-add">+ Add Gmail Account</a>
</body>
</html>`);
});

// Google OAuth callback — for adding additional accounts
app.get('/auth/google/callback', async (req, res) => {
  const code = String(req.query.code || '');
  const state = String(req.query.state || '');

  if (!code || !state) {
    res.status(400).send('Missing code or state parameter');
    return;
  }

  // Parse state: "add:<userId>"
  const userId = state.replace('add:', '');
  if (!userId || !req.session.user || req.session.user.userId !== userId) {
    res.status(403).send('Invalid session. Please sign in again.');
    return;
  }

  try {
    // We need a temporary accountId — the callback will give us the actual email
    const tempAccountId = 'pending';
    const token = await handleCallback(code, userId, tempAccountId);
    const actualEmail = token.email || '';
    const accountId = emailToAccountId(actualEmail);

    // Re-save token under the correct accountId
    const { saveToken } = await import('./email/oauth.js');
    saveToken(userId, accountId, token);

    // Register the account in MongoDB (source of truth) + Neo4j (graph ref)
    // Use the email as the business line so each inbox is grouped separately
    const { upsertEmailAccount } = await import('./db/mongo.js');
    await upsertEmailAccount({
      _id: accountId,
      userId,
      address: actualEmail,
      provider: 'gmail',
      label: actualEmail.split('@')[0],
      businessLine: actualEmail,
    });
    await write(EMAIL_QUERIES.registerEmailAccount, {
      userId,
      accountId,
      address: actualEmail,
      label: actualEmail.split('@')[0],
      businessLine: actualEmail,
    });

    invalidateCache(userId);

    res.send(`<!DOCTYPE html>
<html>
<head>
  <title>Connected!</title>
  <link href="https://fonts.googleapis.com/css2?family=Nunito:wght@400;600;700;900&display=swap" rel="stylesheet">
  <style>body{font-family:Nunito,sans-serif;background:#1e1e2e;color:white;display:flex;align-items:center;justify-content:center;min-height:100vh;flex-direction:column;gap:1rem;}
  .card{background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.1);border-radius:16px;padding:2rem 2.5rem;text-align:center;max-width:440px;}
  h2{font-size:1.3rem;margin-bottom:0.5rem;} p{color:rgba(255,255,255,0.5);font-size:0.9rem;}
  a{display:inline-block;margin-top:1.5rem;background:#dd3333;color:white;padding:8px 20px;border-radius:8px;text-decoration:none;font-weight:600;}</style>
</head>
<body>
  <div class="card">
    <div style="font-size:2.5rem;margin-bottom:1rem">&#9989;</div>
    <h2>Account connected!</h2>
    <p>Authorized as <strong>${actualEmail}</strong>.<br>The Email agent can now access this inbox.</p>
    <a href="/auth/setup">Back to Setup</a>
    &nbsp;
    <a href="/dashboard.html" style="background:rgba(255,255,255,0.08);border:1px solid rgba(255,255,255,0.12)">Open Command Center</a>
  </div>
</body>
</html>`);
  } catch (err: any) {
    res.status(500).send(`
      <body style="font-family:sans-serif;background:#1e1e2e;color:white;padding:2rem">
        <h2>&#10060; Authorization failed</h2>
        <p>${err.message}</p>
        <a href="/auth/setup" style="color:#f47a7a">Back to Setup</a>
      </body>`);
  }
});

// ─── Email agent routes ───────────────────────────────────────────────────────

app.post('/api/email/chat', async (req, res) => {
  try {
    const { message, history } = req.body;
    if (!message) { res.status(400).json({ detail: 'message is required' }); return; }
    const user = req.session.user!;
    const result = await handleEmailQuery(user.userId, user.name, message, history || []);
    res.json(result);
  } catch (err: any) {
    console.error('[/api/email/chat] Error:', err.message);
    res.status(500).json({ detail: err.message });
  }
});

app.get('/api/email/inbox', async (req, res) => {
  try {
    const user = req.session.user!;
    const force = req.query.refresh === 'true';
    const inbox = await getInbox(user.userId, user.name, { force });
    res.json({
      fetchedAt: inbox.fetchedAt,
      totalUnread: inbox.totalUnread,
      byAccount: inbox.byAccount,
      urgentCount: inbox.urgent.length,
      highCount: inbox.high.length,
      normalCount: inbox.normal.length,
      urgent: inbox.urgent.map(toSummaryItem),
      high: inbox.high.slice(0, 10).map(toSummaryItem),
    });
  } catch (err: any) {
    console.error('[/api/email/inbox] Error:', err.message);
    res.status(500).json({ detail: err.message });
  }
});

app.get('/api/email/search', async (req, res) => {
  try {
    const q = String(req.query.q || '');
    if (!q) { res.status(400).json({ detail: 'q param required' }); return; }
    const results = searchInbox(req.session.user!.userId, q);
    res.json({ query: q, count: results.length, results: results.map(toSummaryItem) });
  } catch (err: any) {
    res.status(500).json({ detail: err.message });
  }
});

app.post('/api/email/refresh', (req, res) => {
  invalidateCache(req.session.user!.userId);
  res.json({ ok: true });
});

// User's registered email accounts
app.get('/api/email/accounts', async (req, res) => {
  try {
    const user = req.session.user!;
    const accounts = await getUserAccounts(user.userId);
    const enriched = accounts.map(a => ({
      ...a,
      hasToken: hasToken(user.userId, a.id),
    }));
    res.json({
      accounts: enriched,
      addAccountUrl: getAuthUrl(user.userId),
    });
  } catch (err: any) {
    res.status(500).json({ detail: err.message });
  }
});

// Update account label or business line
app.patch('/api/email/accounts/:accountId', async (req, res) => {
  try {
    const user = req.session.user!;
    const { accountId } = req.params;
    const { label, businessLine } = req.body;

    // Verify the account belongs to this user
    const accounts = await getUserAccounts(user.userId);
    const account = accounts.find(a => a.id === accountId);
    if (!account) { res.status(404).json({ detail: 'Account not found' }); return; }

    const updates: Record<string, any> = {};
    if (label) updates.label = label;
    if (businessLine) updates.businessLine = businessLine;

    if (Object.keys(updates).length === 0) {
      res.status(400).json({ detail: 'Nothing to update' });
      return;
    }

    // Update MongoDB
    const { accountsCol } = await import('./db/mongo.js');
    const col = await accountsCol();
    await col.updateOne({ _id: accountId }, { $set: updates });

    // Update Neo4j ref
    const setClauses = Object.entries(updates).map(([k, v]) => `ea.${k} = $${k}`).join(', ');
    await write(`MATCH (ea:EmailAccount {accountId: $accountId}) SET ${setClauses}`, { accountId, ...updates });

    // Invalidate inbox cache so next fetch uses new labels
    invalidateCache(user.userId);

    res.json({ ok: true, updated: updates });
  } catch (err: any) {
    res.status(500).json({ detail: err.message });
  }
});

function toSummaryItem(e: import('./email/types.js').TriagedEmail) {
  return {
    uid: e.uid,
    accountId: e.accountId,
    accountLabel: e.accountLabel,
    businessLine: e.businessLine,
    from: e.from,
    fromName: e.fromName,
    subject: e.subject,
    snippet: e.snippet,
    receivedAt: e.receivedAt,
    isRead: e.isRead,
    hasAttachments: e.hasAttachments,
    priority: e.priority,
    category: e.category,
    summary: e.summary,
    actionNeeded: e.actionNeeded,
    suggestedReply: e.suggestedReply,
    tags: e.tags,
    notifyWhatsApp: e.notifyWhatsApp,
  };
}

// Team task endpoint
app.post('/api/team', async (req, res) => {
  try {
    const { goal } = req.body;
    if (!goal) { res.status(400).json({ detail: 'goal is required' }); return; }
    const result = await handleTeamTask(goal, req.session.user!.name);
    res.json({ result });
  } catch (err: any) {
    console.error('[/api/team] Error:', err.message);
    res.status(500).json({ detail: err.message });
  }
});

// ─── Finance Dashboard API ───────────────────────────────────────────────────

app.use('/api/finance', requireAuth);

app.get('/api/finance/dashboard', async (req, res) => {
  const cached = cacheGet('finance:dashboard');
  if (cached) { res.json(cached); return; }

  try {
    const today = todayBusinessDate();
    const d7  = dateToBusinessDate(new Date(Date.now() - 7 * 24 * 60 * 60 * 1000));

    const d7Iso    = toastDateToIso(d7);
    const todayIso = toastDateToIso(today);
    const [ranking7, topItems7, trend7, r365Rows] = await Promise.all([
      getLocationRanking(d7, today).catch(() => []),
      getTopItems(d7, today, 10).catch(() => []),
      getRevenueTrend(d7, today).catch(() => []),
      getR365RowsInRange(d7Iso, todayIso).catch(() => []),
    ]);

    // Aggregate R365 rows by location (always available from MongoDB)
    const windowStart = toastDateToIso(d7);
    const windowEnd   = toastDateToIso(today);

    const r365ByLocation: Record<string, { laborCost: number; netSales: number; guestCount: number; laborHours: number; days: number }> = {};
    for (const row of r365Rows) {
      if (row.date < windowStart || row.date > windowEnd) continue;
      if (!r365ByLocation[row.location]) {
        r365ByLocation[row.location] = { laborCost: 0, netSales: 0, guestCount: 0, laborHours: 0, days: 0 };
      }
      const agg = r365ByLocation[row.location];
      agg.laborCost  += row.laborCost  || 0;
      agg.netSales   += row.netSales   || 0;
      agg.guestCount += row.guestCount || 0;
      agg.laborHours += row.laborHours || 0;
      agg.days       += 1;
    }

    let dataSource: 'toast' | 'r365' = 'toast';
    let enrichedRanking: any[];
    let topItems = topItems7;
    let trend = trend7;

    if (ranking7.length > 0) {
      // Toast data in Neo4j — use it as primary, enrich with R365 labor
      enrichedRanking = ranking7.map((r: any) => {
        const agg = r365ByLocation[r.location];
        const laborPct = agg && agg.netSales > 0 ? Math.round((agg.laborCost / agg.netSales) * 10000) / 100 : null;
        // Neo4j count() returns BigInt — convert all numeric fields to Number
        return {
          location:     r.location,
          city:         r.city,
          totalOrders:  r.totalOrders  != null ? Number(r.totalOrders)  : null,
          totalRevenue: r.totalRevenue != null ? Number(r.totalRevenue) : null,
          avgCheck:     r.avgCheck     != null ? Number(r.avgCheck)     : null,
          totalTips:    r.totalTips    != null ? Number(r.totalTips)    : null,
          laborPct,
          laborCost:  agg?.laborCost  ?? null,
          laborHours: agg?.laborHours ?? null,
          netSales:   agg?.netSales   ?? null,
          guestCount: agg?.guestCount ?? null,
          r365Days:   agg?.days       ?? 0,
        };
      });
    } else if (Object.keys(r365ByLocation).length > 0) {
      // Toast Neo4j not yet populated (backfill still running) — derive ranking from R365
      // The CEO sees real net sales and labor % immediately; Toast order detail fills in on re-render
      dataSource = 'r365';
      enrichedRanking = Object.entries(r365ByLocation).map(([location, d]) => ({
        location,
        totalRevenue: Math.round(d.netSales * 100) / 100,   // net sales as revenue proxy
        totalOrders:  null,
        avgCheck:     null,
        totalTips:    null,
        laborPct:     d.netSales > 0 ? Math.round((d.laborCost / d.netSales) * 10000) / 100 : null,
        laborCost:    Math.round(d.laborCost * 100) / 100,
        laborHours:   Math.round(d.laborHours * 100) / 100,
        netSales:     Math.round(d.netSales * 100) / 100,
        guestCount:   d.guestCount,
        r365Days:     d.days,
      })).sort((a, b) => b.totalRevenue - a.totalRevenue);
    } else {
      // Both Neo4j and R365 empty — fetch today's live data directly from Toast API.
      // getToken() deduplicates the auth request across all 15 concurrent fetches.
      const { fetchOrders, RESTAURANTS } = await import('./toast/client.js');
      const locationData: any[] = [];
      await Promise.all(
        Object.entries(RESTAURANTS).map(async ([name, guid]) => {
          try {
            const orders = await fetchOrders(guid, String(today));
            let rev = 0, tips = 0, count = 0;
            for (const o of orders) {
              if (o.voided || o.deleted) continue;
              count++;
              for (const c of o.checks) {
                rev += c.totalAmount || 0;
                for (const p of c.payments) tips += p.tipAmount || 0;
              }
            }
            if (count > 0) {
              locationData.push({
                location:     name,
                totalRevenue: Math.round(rev * 100) / 100,
                totalOrders:  count,
                avgCheck:     Math.round(rev / count * 100) / 100,
                totalTips:    Math.round(tips * 100) / 100,
                laborPct:     null,
                laborCost:    null,
                laborHours:   null,
                netSales:     null,
                guestCount:   null,
                r365Days:     0,
              });
            }
          } catch { /* skip location on error */ }
        })
      );
      if (locationData.length > 0) {
        enrichedRanking = locationData.sort((a, b) => b.totalRevenue - a.totalRevenue);
        dataSource = 'live-toast' as any;
      } else {
        enrichedRanking = [];
      }
    }

    // Neo4j count() returns BigInt — convert all numeric fields to Number before arithmetic
    const totalRevenue = enrichedRanking.reduce((s, r) => s + Number(r.totalRevenue || 0), 0);
    const totalOrders  = enrichedRanking.reduce((s, r) => s + Number(r.totalOrders  || 0), 0);
    const totalTips    = enrichedRanking.reduce((s, r) => s + Number(r.totalTips    || 0), 0);
    const chainLaborCost = enrichedRanking.reduce((s, r) => s + Number(r.laborCost  || 0), 0);
    const chainNetSales  = enrichedRanking.reduce((s, r) => s + Number(r.netSales   || 0), 0);
    const avgLaborPct    = chainNetSales > 0 ? Math.round((chainLaborCost / chainNetSales) * 10000) / 100 : null;

    const payload = {
      summary: {
        totalRevenue,
        totalOrders:  totalOrders  || null,
        avgCheck:     totalOrders > 0 ? Math.round(totalRevenue / totalOrders * 100) / 100 : null,
        totalTips:    totalTips    || null,
        avgLaborPct,
        locations:    enrichedRanking.length,
        dateRange:    { from: d7, to: today },
      },
      ranking: enrichedRanking,
      trend,
      topItems,
      r365RowCount: r365Rows.length,
      dataSource,   // 'toast' = full data, 'r365' = partial (Toast still loading)
      fetchedAt: new Date().toISOString(),
    };

    // Cache durations: Toast Neo4j = 60s, R365-only = 20s (Toast backfill coming soon), live-Toast = 15s (trigger background ingest)
    if (enrichedRanking.length > 0) {
      const ttl = dataSource === 'toast' ? 60_000 : dataSource === 'r365' ? 20_000 : 15_000;
      cacheSet('finance:dashboard', payload, ttl);
    }
    res.json(payload);
  } catch (err: any) {
    console.error('[/api/finance/dashboard] Error:', err.message, err.stack?.split('\n')[1]);
    res.status(500).json({ error: err.message });
  }
});

// AI semantic insights — pre-canned VoyageAI vector queries for the finance dashboard
app.get('/api/finance/insights', async (req, res) => {
  const cached = cacheGet('finance:insights');
  if (cached) { res.json(cached); return; }

  try {
    const [laborAlerts, bestDays, revenuePatterns, topOrderPatterns] = await Promise.all([
      searchR365('high labor cost over 35 percent inefficient day', 5).catch(() => []),
      searchR365('high guest count busy weekend peak day', 5).catch(() => []),
      searchOrders('high revenue large order busy weekend morning', 5).catch(() => []),
      searchOrders('high tip dine-in large group premium order', 5).catch(() => []),
    ]);
    const payload = { laborAlerts, bestDays, revenuePatterns, topOrderPatterns };
    cacheSet('finance:insights', payload, 300_000); // 5min — only changes when new embeddings written
    res.json(payload);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Internal admin routes (no session auth, secret header required) ─────────

const INTERNAL_SECRET = process.env.INTERNAL_SECRET || '';

app.post('/api/admin/reembed', async (req, res) => {
  if (!INTERNAL_SECRET || req.headers['x-internal-secret'] !== INTERNAL_SECRET) {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }
  res.json({ status: 'reembed started' });
  backfillAllOrderEmbeddings()
    .then(total => console.log(`[toast-reembed] Complete: ${total} orders embedded`))
    .catch(e => console.error('[toast-reembed] error:', e.message));
});

app.post('/api/admin/backfill', async (req, res) => {
  if (!INTERNAL_SECRET || req.headers['x-internal-secret'] !== INTERNAL_SECRET) {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }
  const days = Number(req.body?.days) || 30;
  res.json({ status: 'backfill started', days });
  backfillHistory(days)
    .then(() => {
      _cache.delete('finance:dashboard');
      _cache.delete('ops:dashboard');
      _cache.delete('reports:insights');
      console.log(`[admin-backfill] Complete (${days} days), caches cleared`);
    })
    .catch(e => console.error('[admin-backfill] error:', e.message));
});

// Import R365 rows from external CSV merge — accepts batches of pre-merged rows
app.post('/api/admin/import-r365', async (req, res) => {
  if (!INTERNAL_SECRET || req.headers['x-internal-secret'] !== INTERNAL_SECRET) {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }
  const rows = req.body?.rows;
  if (!Array.isArray(rows) || rows.length === 0) {
    res.status(400).json({ error: 'rows array required' });
    return;
  }
  const { appendR365Rows } = await import('./r365/store.js');
  try {
    await appendR365Rows(rows);
    res.json({ status: 'ok', imported: rows.length });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// Diagnostic: count records in MongoDB vs Neo4j for each data source
app.get('/api/admin/db-counts', async (req, res) => {
  if (!INTERNAL_SECRET || req.headers['x-internal-secret'] !== INTERNAL_SECRET) {
    res.status(403).json({ error: 'Forbidden' }); return;
  }
  try {
    const { getDb }   = await import('./db/mongo.js');
    const { query: neo4jQuery } = await import('./graph/driver.js');
    const db = await getDb();
    const [
      r365Mongo, r365Neo4j, r365Embedded,
      toastNeo4j, toastEmbedded, toastVoided, toastUnembeddedNonVoided,
      r365DateRange, toastDateRange, toastLocationCounts,
    ] = await Promise.all([
      db.collection('r365_rows').countDocuments(),
      neo4jQuery<{ c: number }>('MATCH (n:R365DaySummary) RETURN count(n) AS c', {}).then(r => Number(r[0]?.c ?? 0)),
      neo4jQuery<{ c: number }>('MATCH (n:R365DaySummary) WHERE n.embedding IS NOT NULL RETURN count(n) AS c', {}).then(r => Number(r[0]?.c ?? 0)),
      neo4jQuery<{ c: number }>('MATCH (n:ToastOrder) RETURN count(n) AS c', {}).then(r => Number(r[0]?.c ?? 0)),
      neo4jQuery<{ c: number }>('MATCH (n:ToastOrder) WHERE n.embedding IS NOT NULL RETURN count(n) AS c', {}).then(r => Number(r[0]?.c ?? 0)),
      neo4jQuery<{ c: number }>('MATCH (n:ToastOrder) WHERE n.voided = true RETURN count(n) AS c', {}).then(r => Number(r[0]?.c ?? 0)),
      neo4jQuery<{ c: number }>('MATCH (n:ToastOrder) WHERE n.embedding IS NULL AND NOT n.voided RETURN count(n) AS c', {}).then(r => Number(r[0]?.c ?? 0)),
      // R365 date coverage from MongoDB
      db.collection('r365_rows').aggregate([
        { $group: { _id: null, minDate: { $min: '$date' }, maxDate: { $max: '$date' }, locations: { $addToSet: '$location' } } },
      ]).toArray().then(r => r[0] ? { min: r[0].minDate, max: r[0].maxDate, locations: r[0].locations.length } : null),
      // Toast date coverage from Neo4j
      neo4jQuery<{ minDate: number; maxDate: number; locations: number }>(
        `MATCH (o:ToastOrder) WHERE NOT o.voided
         RETURN min(o.businessDate) AS minDate, max(o.businessDate) AS maxDate,
                count(DISTINCT o.locationName) AS locations`,
        {},
      ).then(r => r[0] ? { min: r[0].minDate, max: r[0].maxDate, locations: Number(r[0].locations) } : null),
      // Toast orders per location + firstBusinessDate from location node
      neo4jQuery<{ location: string; orders: number; minDate: number; maxDate: number; firstBusinessDate: number | null }>(
        `MATCH (o:ToastOrder) WHERE NOT o.voided
         OPTIONAL MATCH (l:ToastLocation {guid: o.locationGuid})
         RETURN o.locationName AS location, count(o) AS orders,
                min(o.businessDate) AS minDate, max(o.businessDate) AS maxDate,
                l.firstBusinessDate AS firstBusinessDate
         ORDER BY orders DESC`,
        {},
      ).then(r => r.map(row => ({
        location: row.location,
        orders: Number(row.orders),
        from: row.minDate,
        to: row.maxDate,
        firstBusinessDate: row.firstBusinessDate ?? null,
      }))),
    ]);
    res.json({
      r365: {
        mongo: r365Mongo, neo4jNodes: r365Neo4j, neo4jEmbedded: r365Embedded,
        gap: r365Mongo - r365Embedded,
        coverage: r365DateRange,
      },
      toast: {
        neo4jOrders: toastNeo4j, neo4jEmbedded: toastEmbedded,
        voided: toastVoided, unembeddedNonVoided: toastUnembeddedNonVoided,
        gap: toastNeo4j - toastEmbedded,
        coverage: toastDateRange,
        byLocation: toastLocationCounts,
      },
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ─── Toast POS routes ────────────────────────────────────────────────────────

app.use('/api/toast', requireAuth);

// Backfill last N days across all locations — runs in background, clears dashboard cache when done
app.post('/api/toast/backfill', async (req, res) => {
  const days = Number(req.body?.days) || 7;
  res.json({ status: 'backfill started', days });
  backfillHistory(days)
    .then(() => {
      _cache.delete('finance:dashboard'); // bust cache so next load gets fresh data
      console.log(`[toast-backfill] Complete (${days} days), dashboard cache cleared`);
    })
    .catch(e => console.error('[toast-backfill] error:', e.message));
});

// Sync today (or specific date) across all locations — responds immediately, runs in background
app.post('/api/toast/sync', async (req, res) => {
  const { businessDate } = req.body;
  const date = businessDate || todayBusinessDate();
  res.json({ status: 'sync started', date });
  ingestAllLocations(date, true)
    .catch(e => console.error('[toast-sync] error:', e.message));
});

// Backfill embeddings for all ToastOrder nodes that are missing them — runs in background
app.post('/api/toast/reembed', async (req, res) => {
  res.json({ status: 'reembed started' });
  backfillAllOrderEmbeddings()
    .then(total => console.log(`[toast-reembed] Complete: ${total} orders embedded`))
    .catch(e => console.error('[toast-reembed] error:', e.message));
});

// Revenue summary
app.get('/api/toast/revenue', async (req, res) => {
  try {
    const today = todayBusinessDate();
    const d7 = dateToBusinessDate(new Date(Date.now() - 7 * 24 * 60 * 60 * 1000));
    const startDate = Number(req.query.startDate) || d7;
    const endDate = Number(req.query.endDate) || today;
    const [ranking, trend, topItems] = await Promise.all([
      getLocationRanking(startDate, endDate),
      getRevenueTrend(startDate, endDate),
      getTopItems(startDate, endDate, 20),
    ]);
    res.json({ startDate, endDate, ranking, trend, topItems });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Semantic search
app.get('/api/toast/search', async (req, res) => {
  try {
    const q = String(req.query.q || '');
    if (!q) { res.status(400).json({ error: 'q is required' }); return; }
    const results = await searchOrders(q, 20);
    res.json({ query: q, results });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── R365 routes ─────────────────────────────────────────────────────────────

// Incremental sync — called by Cloud Scheduler hourly (no auth — scheduler has no session)
app.post('/api/r365/sync', async (req, res) => {
  res.json({ status: 'sync started' });
  runScrapeAndStore().catch(e => console.error('[r365] sync error:', e.message));
});

app.use('/api/r365', requireAuth);

// Read latest R365 data from MongoDB
app.get('/api/r365/data', async (req, res) => {
  try {
    const result = await getLatestSales();
    if (!result) { res.status(404).json({ error: 'No R365 data yet — trigger /api/r365/sync first' }); return; }
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Level-0 sync — scrape ALL 26k+ historical rows into MongoDB once
// Hit this once manually to seed; agents always read from DB after that
app.post('/api/r365/level0', requireAuth, async (req, res) => {
  res.json({ status: 'level-0 sync started — this takes several minutes' });
  runLevel0Sync().catch(e => console.error('[r365-l0] error:', e.message));
});

// Catch-all
app.get('*', (req, res) => {
  if (req.path.startsWith('/auth/')) { res.status(404).send('Not found'); return; }
  if (req.path === '/' && req.session.user) { res.redirect('/dashboard.html'); return; }
  res.sendFile(join(__dirname, '..', 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`\n  Agent Platform`);
  console.log(`  Running at http://localhost:${PORT}`);
  console.log(`  Agents: operations, sportsbook, finance, workflows, reports, assistant, email`);
  console.log(`  Email system: dynamic (accounts registered on login)\n`);
});
