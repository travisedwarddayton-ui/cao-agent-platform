// Agent Platform Server
// Express server: serves Teams-style UI + /api/chat backed by open-multi-agent

import express from 'express';
import session from 'express-session';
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
import { getLocationRanking, getTopItems, getDailyRevenue, getRevenueTrend } from './toast/schema.js';
import { searchOrders, backfillAllOrderEmbeddings } from './toast/embeddings.js';
import { searchR365 } from './r365/embeddings.js';
import { canRunCommunityDetection, detectCommunities, getCachedCommunities } from './graph/communities.js';
import type { CommunityTopic } from './graph/communities.js';
import { getLatestSales, runScrapeAndStore, runLevel0Sync, buildR365ContextString, toastDateToIso } from './r365/scraper.js';
import { getRecentR365Rows } from './r365/store.js';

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
app.use(session({
  secret: process.env.SESSION_SECRET || 'cao-platform-secret-change-me',
  resave: false,
  saveUninitialized: false,
  cookie: {
    secure: false, // set to true behind HTTPS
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
      const d7    = dateToBusinessDate(new Date(Date.now() - 7 * 24 * 60 * 60 * 1000));
      const orientCtx = agent === 'finance'
        ? `Today: ${today} (YYYYMMDD). Last 7 days: ${d7}–${today}. ` +
          `You have tools for Toast POS (revenue, rankings, items, trend, semantic order search) ` +
          `and R365 (labor, net sales, guest counts, semantic day-summary search). ` +
          `Use tools to fetch precise data rather than guessing. Generate charts where helpful.`
        : agent === 'operations'
        ? `Today: ${today} (YYYYMMDD). Last 7 days: ${d7}–${today}. ` +
          `You have Toast POS tools (revenue, rankings, trend) and email search. ` +
          `Start by calling toast_location_ranking and toast_trend to get current performance data, ` +
          `then generate your Observations → Recommendations → Charts response.`
        : agent === 'reports'
        ? `Today: ${new Date().toISOString().slice(0, 10)}. ` +
          `You have semantic email search available. Use search_emails to find relevant emails before answering.`
        : `Today: ${new Date().toISOString().slice(0, 10)}.`;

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

    const [inbox, ranking7, trend7, r365Rows] = await Promise.all([
      getInbox(user.userId, user.name).catch(() => null),
      getLocationRanking(d7, today).catch(() => []),
      getRevenueTrend(d7, today).catch(() => []),
      getRecentR365Rows(7).catch(() => []),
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

    const result = {
      email: emailStats,
      toast: {
        ranking: enrichedRanking,
        trend: trendPoints,
        todayRevenue,
        yesterdayRevenue,
        totalRevenue7d: enrichedRanking.reduce((s: number, r: any) => s + (r.totalRevenue || 0), 0),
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

    const [ranking7, topItems7, trend7, r365Rows] = await Promise.all([
      getLocationRanking(d7, today).catch(() => []),
      getTopItems(d7, today, 10).catch(() => []),
      getRevenueTrend(d7, today).catch(() => []),
      getRecentR365Rows(7).catch(() => []),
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
    .then(results => {
      const total = Object.values(results).reduce((s: any, r: any) => ({
        orders: s.orders + (r.orders || 0),
        embedded: s.embedded + (r.embedded || 0),
      }), { orders: 0, embedded: 0 });
      console.log(`[toast-sync] Complete: ${total.orders} orders, ${total.embedded} embedded`);
    })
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

// Incremental sync — called by Cloud Scheduler hourly
app.post('/api/r365/sync', async (req, res) => {
  res.json({ status: 'sync started' });
  runScrapeAndStore().catch(e => console.error('[r365] sync error:', e.message));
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
