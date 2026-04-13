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
import { handleEmailQuery } from './email/agent.js';
import { getInbox, getUserAccounts, searchInbox, invalidateCache } from './email/inbox.js';
import { emailToAccountId } from './email/accounts.js';
import { getAuthUrl, handleCallback, hasToken } from './email/oauth.js';
import { initAllSchemas, AGENT_LOB_MAP } from './graph/index.js';
import { write } from './graph/driver.js';
import { EMAIL_QUERIES } from './graph/schemas/email.js';
import { getLoginUrl, handleLoginCallback } from './auth.js';
import type { UserSession } from './auth.js';
import { ingestAllLocations, todayBusinessDate, dateToBusinessDate } from './toast/ingest.js';
import { getLocationRanking, getTopItems, getDailyRevenue, getRevenueTrend } from './toast/schema.js';
import { searchOrders } from './toast/embeddings.js';
import { canRunCommunityDetection, detectCommunities, getCachedCommunities } from './graph/communities.js';
import type { CommunityTopic } from './graph/communities.js';
import { getLatestSales, runScrapeAndStore, runLevel0Sync, buildR365ContextString } from './r365/scraper.js';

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

    // Background warmup — kick off all agent data ingestion immediately on login
    Promise.all([
      ingestAllLocations(todayBusinessDate(), true).catch(e => console.warn('[warmup] Toast ingest:', e.message)),
      runScrapeAndStore().catch(e => console.warn('[warmup] R365 scrape:', e.message)),
    ]).then(() => console.log('[warmup] Login background sync complete'))
      .catch(() => {});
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

// ─── Chat endpoint ───────────────────────────────────────────────────────────

app.post('/api/chat', async (req, res) => {
  try {
    const { message, agent, conversation_id } = req.body as ChatRequest;
    if (!message || !agent) {
      res.status(400).json({ detail: 'message and agent are required' });
      return;
    }

    // Inject real data context for the Operations agent
    let enrichedMessage = message;
    if (agent === 'operations' || agent === 'reports') {
      try {
        const user = req.session.user!;
        const inbox = await getInbox(user.userId, user.name);
        const allEmails = [...inbox.urgent, ...inbox.high, ...inbox.normal, ...inbox.low, ...inbox.junk];

        const priorityBreakdown = { urgent: inbox.urgent.length, high: inbox.high.length, normal: inbox.normal.length, low: inbox.low.length, junk: inbox.junk.length };
        const categoryMap: Record<string, number> = {};
        const businessLineMap: Record<string, number> = {};
        const hourMap: Record<number, number> = {};
        for (const e of allEmails) {
          categoryMap[e.category] = (categoryMap[e.category] || 0) + 1;
          businessLineMap[e.businessLine] = (businessLineMap[e.businessLine] || 0) + 1;
          hourMap[new Date(e.receivedAt).getHours()] = (hourMap[new Date(e.receivedAt).getHours()] || 0) + 1;
        }
        const actionRequired = allEmails.filter(e => e.actionNeeded && e.actionNeeded !== 'None' && e.actionNeeded !== 'none').length;

        const dataContext = `
AVAILABLE DATA (use this to answer the user's question and generate charts):
- Total emails: ${allEmails.length}
- Unread: ${inbox.totalUnread}
- Action required: ${actionRequired}
- Priority breakdown: ${JSON.stringify(priorityBreakdown)}
- Category breakdown: ${JSON.stringify(categoryMap)}
- Business line breakdown: ${JSON.stringify(businessLineMap)}
- Activity by hour: ${JSON.stringify(hourMap)}
- Top urgent emails: ${inbox.urgent.slice(0, 5).map(e => `"${e.subject}" from ${e.fromName || e.from} — ${e.actionNeeded}`).join('; ')}
- Top high-priority emails: ${inbox.high.slice(0, 5).map(e => `"${e.subject}" from ${e.fromName || e.from}`).join('; ')}

Use this data to create charts and answer the question. Do NOT ask the user where data is stored — you already have it above.`;

        enrichedMessage = `${dataContext}\n\nUser request: ${message}`;
      } catch (err: any) {
        console.warn('[chat] Could not enrich operations context:', err.message);
      }
    }

    // Inject Toast POS data for finance agent
    if (agent === 'finance') {
      try {
        const today = todayBusinessDate();
        const d7 = dateToBusinessDate(new Date(Date.now() - 7 * 24 * 60 * 60 * 1000));

        let ranking: any[] = [], topItems: any[] = [], trend: any[] = [];

        // Try Neo4j first (fast, pre-ingested)
        [ranking, topItems, trend] = await Promise.all([
          getLocationRanking(d7, today).catch(() => []),
          getTopItems(d7, today, 15).catch(() => []),
          getRevenueTrend(d7, today).catch(() => []),
        ]);

        // Neo4j empty — fetch directly from Toast API and trigger background sync
        if (ranking.length === 0) {
          console.log('[finance] Neo4j empty, fetching live from Toast API...');
          const { fetchOrders, RESTAURANTS } = await import('./toast/client.js');
          const locationData: any[] = [];
          const allItems: Record<string, number> = {};

          await Promise.all(
            Object.entries(RESTAURANTS).map(async ([name, guid]) => {
              try {
                const orders = await fetchOrders(guid, String(today));
                let rev = 0, tips = 0, orderCount = 0;
                for (const o of orders) {
                  if (o.voided || o.deleted) continue;
                  orderCount++;
                  for (const c of o.checks) {
                    rev += c.totalAmount || 0;
                    for (const p of c.payments) tips += p.tipAmount || 0;
                    for (const s of c.selections) {
                      if (!s.voided) allItems[s.displayName] = (allItems[s.displayName] || 0) + (s.quantity || 1);
                    }
                  }
                }
                locationData.push({ location: name, totalOrders: orderCount, totalRevenue: Math.round(rev * 100) / 100, totalTips: Math.round(tips * 100) / 100, avgCheck: orderCount > 0 ? Math.round(rev / orderCount * 100) / 100 : 0 });
              } catch { /* skip failed locations */ }
            })
          );

          ranking = locationData.sort((a, b) => b.totalRevenue - a.totalRevenue);
          topItems = Object.entries(allItems).sort((a, b) => b[1] - a[1]).slice(0, 15).map(([item, qty]) => ({ item, totalQty: qty }));
          trend = [{ date: today, orders: ranking.reduce((s, r) => s + r.totalOrders, 0), revenue: ranking.reduce((s, r) => s + r.totalRevenue, 0) }];

          // Kick off background sync so Neo4j is populated for next time
          ingestAllLocations(today, true).catch(e => console.warn('[finance] background sync failed:', e.message));
        }

        const totalRevenue = ranking.reduce((s: number, r: any) => s + (r.totalRevenue || 0), 0);
        const totalOrders  = ranking.reduce((s: number, r: any) => s + (r.totalOrders || 0), 0);

        // Read R365 from MongoDB — instant, no browser
        // Convert Toast YYYYMMDD bounds to R365 MM/DD/YYYY for date-aligned join
        const toR365Str = (n: number) => { const s = String(n); return `${s.slice(4,6)}/${s.slice(6,8)}/${s.slice(0,4)}`; };
        const r365Result = await getLatestSales().catch(e => {
          console.warn('[finance] R365 read failed:', e.message);
          return null;
        });
        const r365Context = r365Result
          ? buildR365ContextString(r365Result, toR365Str(d7), toR365Str(today))
          : 'R365 data unavailable.';

        const toastContext = `
LIVE TOAST POS DATA — CAO Bakery & Cafe (15 locations):

Last 7 days (${d7}–${today}):
- Total revenue: $${totalRevenue.toFixed(2)}
- Total orders:  ${totalOrders}
- Avg check:     $${totalOrders > 0 ? (totalRevenue / totalOrders).toFixed(2) : '0.00'}

Location ranking:
${ranking.map((r: any) => `  ${r.location}: ${r.totalOrders} orders  $${r.totalRevenue?.toFixed(2)}  avg $${r.avgCheck?.toFixed(2)}`).join('\n')}

Daily trend:
${trend.map((t: any) => `  ${t.date}: ${t.orders} orders  $${Number(t.revenue).toFixed(2)}`).join('\n')}

Top 15 items:
${topItems.map((i: any, n: number) => `  ${n + 1}. ${i.item}: ${i.totalQty} sold${i.totalRevenue ? `  $${i.totalRevenue?.toFixed(2)}` : ''}`).join('\n')}

---
${r365Context}
---

Use this data to answer the question. Generate charts where helpful.`;

        enrichedMessage = `${toastContext}\n\nUser request: ${message}`;
      } catch (err: any) {
        console.warn('[chat] Could not enrich finance context:', err.message);
      }
    }

    const result = await handleChat({
      message: enrichedMessage,
      agent,
      conversation_id: conversation_id || null,
      user: req.session.user!.name,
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
  try {
    const today = todayBusinessDate();
    const d7  = dateToBusinessDate(new Date(Date.now() - 7  * 24 * 60 * 60 * 1000));
    const d30 = dateToBusinessDate(new Date(Date.now() - 30 * 24 * 60 * 60 * 1000));

    const [ranking7, topItems7, trend7, ranking30, r365] = await Promise.all([
      getLocationRanking(d7, today).catch(() => []),
      getTopItems(d7, today, 10).catch(() => []),
      getRevenueTrend(d7, today).catch(() => []),
      getLocationRanking(d30, today).catch(() => []),
      getLatestSales().catch(() => null),
    ]);

    // If Neo4j empty, fall back to live Toast API
    let ranking = ranking7, topItems = topItems7, trend = trend7;
    if (ranking.length === 0) {
      const { fetchOrders, RESTAURANTS } = await import('./toast/client.js');
      const locationData: any[] = [];
      const allItems: Record<string, number> = {};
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
                for (const s of c.selections) {
                  if (!s.voided) allItems[s.displayName] = (allItems[s.displayName] || 0) + (s.quantity || 1);
                }
              }
            }
            locationData.push({ location: name, totalOrders: count, totalRevenue: Math.round(rev * 100) / 100, totalTips: Math.round(tips * 100) / 100, avgCheck: count > 0 ? Math.round(rev / count * 100) / 100 : 0 });
          } catch { /* skip */ }
        })
      );
      ranking = locationData.sort((a, b) => b.totalRevenue - a.totalRevenue);
      topItems = Object.entries(allItems).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([item, totalQty]) => ({ item, totalQty }));
      trend = [{ date: today, orders: ranking.reduce((s: number, r: any) => s + r.totalOrders, 0), revenue: ranking.reduce((s: number, r: any) => s + r.totalRevenue, 0) }];
      // Kick off background ingest
      ingestAllLocations(today, true).catch(() => {});
    }

    const totalRevenue = ranking.reduce((s: number, r: any) => s + (r.totalRevenue || 0), 0);
    const totalOrders  = ranking.reduce((s: number, r: any) => s + (r.totalOrders || 0), 0);
    const totalTips    = ranking.reduce((s: number, r: any) => s + (r.totalTips || 0), 0);

    // Aggregate R365 rows over the same 7-day window as Toast, keyed by location.
    // R365 dates are MM/DD/YYYY; Toast window bounds are YYYYMMDD integers.
    // Convert once so we can compare strings directly.
    const toR365DateStr = (yyyymmdd: number): string => {
      const s = String(yyyymmdd);
      return `${s.slice(4, 6)}/${s.slice(6, 8)}/${s.slice(0, 4)}`;
    };
    const windowStart = toR365DateStr(d7);
    const windowEnd   = toR365DateStr(today);

    const r365ByLocation: Record<string, { laborCost: number; netSales: number; guestCount: number; laborHours: number; days: number }> = {};
    if (r365?.rows) {
      for (const row of r365.rows) {
        // Only include rows whose date falls within the Toast query window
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
    }

    const enrichedRanking = ranking.map((r: any) => {
      const agg = r365ByLocation[r.location];
      // Derive labor % from period totals — never average daily %s
      const laborPct = agg && agg.netSales > 0 ? Math.round((agg.laborCost / agg.netSales) * 10000) / 100 : null;
      return {
        ...r,
        laborPct,
        laborCost:   agg?.laborCost   ?? null,
        laborHours:  agg?.laborHours  ?? null,
        netSales:    agg?.netSales    ?? null,
        guestCount:  agg?.guestCount  ?? null,
        r365Days:    agg?.days        ?? 0,
      };
    });

    // avgLaborPct = chain-wide labor cost / chain-wide net sales (not average of per-location %s)
    const chainLaborCost = enrichedRanking.reduce((s: number, r: any) => s + (r.laborCost || 0), 0);
    const chainNetSales  = enrichedRanking.reduce((s: number, r: any) => s + (r.netSales  || 0), 0);
    const avgLaborPct    = chainNetSales > 0 ? Math.round((chainLaborCost / chainNetSales) * 10000) / 100 : null;

    res.json({
      summary: {
        totalRevenue,
        totalOrders,
        avgCheck:    totalOrders > 0 ? Math.round(totalRevenue / totalOrders * 100) / 100 : 0,
        totalTips,
        avgLaborPct,
        locations:   ranking.length,
        dateRange:   { from: d7, to: today },
      },
      ranking: enrichedRanking,
      trend,
      topItems,
      r365: r365 ? { fetchedAt: r365.fetchedAt, reportDate: r365.reportDate, rows: r365.rows } : null,
      fetchedAt: new Date().toISOString(),
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Toast POS routes ────────────────────────────────────────────────────────

app.use('/api/toast', requireAuth);

// Sync today (or specific date) across all locations
app.post('/api/toast/sync', async (req, res) => {
  try {
    const { businessDate } = req.body;
    const date = businessDate || todayBusinessDate();
    const results = await ingestAllLocations(date, true);
    const total = Object.values(results).reduce((s: any, r: any) => ({
      orders: s.orders + (r.orders || 0),
      embedded: s.embedded + (r.embedded || 0),
    }), { orders: 0, embedded: 0 });
    res.json({ success: true, date, locations: Object.keys(results).length, ...total, results });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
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
