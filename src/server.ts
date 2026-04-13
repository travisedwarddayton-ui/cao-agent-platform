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

// Initialize Neo4j schemas on startup
initAllSchemas().catch(err => {
  console.error('[startup] Neo4j schema init failed (will retry on first query):', err.message);
});

// Health check (public)
app.get('/api/health', (_req, res) => {
  res.json({
    status: 'ok',
    platform: 'cao-agent-platform',
    agents: ['operations', 'sportsbook', 'finance', 'workflows', 'reports', 'assistant', 'email'],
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
    const result = await handleChat({
      message,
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

    // Register the account in Neo4j
    await write(EMAIL_QUERIES.registerEmailAccount, {
      userId,
      accountId,
      address: actualEmail,
      label: actualEmail.split('@')[0],
      businessLine: 'General',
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
    const accounts = await getUserAccounts(req.session.user!.userId);
    res.json({ accounts });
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
