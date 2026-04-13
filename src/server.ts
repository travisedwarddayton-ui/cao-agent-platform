// Cao Holdings — Agent Platform Server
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
import { getInbox, searchInbox, invalidateCache } from './email/inbox.js';
import { ACTIVE_ACCOUNTS } from './email/accounts.js';
import { getAuthUrl, handleCallback, getTokenStatus } from './email/oauth.js';
import { initAllSchemas, AGENT_LOB_MAP } from './graph/index.js';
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
    agentLOBMap: Object.fromEntries(
      Object.entries(AGENT_LOB_MAP).map(([agent, client]) => [agent, 'lobs' in client ? client.lobs : ['GLOBAL']]),
    ),
    emailAccounts: ACTIVE_ACCOUNTS.map(a => ({ id: a.id, label: a.label, email: a.email, businessLine: a.businessLine })),
  });
});

// ─── Google Login ────────────────────────────────────────────────────────────

// Redirect to Google sign-in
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

// Google OAuth callback for user login
app.get('/auth/login/callback', async (req, res) => {
  const code = String(req.query.code || '');
  if (!code) {
    res.status(400).send('Missing authorization code');
    return;
  }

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

// Sign out
app.get('/auth/logout', (req, res) => {
  req.session.destroy(() => {
    res.redirect('/');
  });
});

// Session check endpoint — frontend calls this to verify auth
app.get('/api/me', (req, res) => {
  if (req.session.user) {
    res.json({ authenticated: true, user: req.session.user });
  } else {
    res.status(401).json({ authenticated: false });
  }
});

// ─── Auth guard — protects /api/* and /dashboard.html ────────────────────────

function requireAuth(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (req.session.user) return next();

  // API requests get 401 JSON
  if (req.path.startsWith('/api/')) {
    res.status(401).json({ detail: 'Not authenticated. Sign in at /' });
    return;
  }
  // Page requests redirect to login
  res.redirect('/');
}

// Apply auth guard to all /api routes except health and /api/me
app.use('/api/chat', requireAuth);
app.use('/api/email', requireAuth);
app.use('/api/team', requireAuth);

// Protect dashboard page
app.get('/dashboard.html', (req, res, next) => {
  if (!req.session.user) {
    res.redirect('/');
    return;
  }
  next();
});

// Chat endpoint — single agent interaction
app.post('/api/chat', async (req, res) => {
  try {
    const { message, agent, conversation_id, user } = req.body as ChatRequest;

    if (!message || !agent) {
      res.status(400).json({ detail: 'message and agent are required' });
      return;
    }

    const result = await handleChat({
      message,
      agent,
      conversation_id: conversation_id || null,
      user: user || 'Carlos',
    });

    res.json(result);
  } catch (err: any) {
    console.error('[/api/chat] Error:', err.message);
    res.status(500).json({ detail: err.message });
  }
});

// ─── Google OAuth routes ─────────────────────────────────────────────────────

// Setup page — shows auth status for all accounts + connect buttons
app.get('/auth/setup', (_req, res) => {
  const status = getTokenStatus(ACTIVE_ACCOUNTS);
  const rows = status.map(s => {
    const icon = s.authorized ? '\u2705' : '\u274C';
    const authUrl = getAuthUrl(s.id, s.email);
    const btn = s.authorized
      ? `<span style="color:#00b894">Connected (${s.tokenEmail || s.email})</span> &nbsp; <a href="${authUrl}" style="font-size:0.8rem;color:#f47a7a">Re-authorize</a>`
      : `<a href="${authUrl}" style="background:#dd3333;color:white;padding:6px 14px;border-radius:6px;text-decoration:none;font-weight:600">Connect with Google</a>`;
    return `<tr style="border-bottom:1px solid rgba(255,255,255,0.06)">
      <td style="padding:12px 16px">${icon}</td>
      <td style="padding:12px 16px;font-weight:600">${s.label}</td>
      <td style="padding:12px 16px;color:rgba(255,255,255,0.5);font-size:0.85rem">${s.email}</td>
      <td style="padding:12px 16px">${btn}</td>
    </tr>`;
  }).join('');

  res.send(`<!DOCTYPE html>
<html>
<head>
  <title>Cao Platform — Email Setup</title>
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
  </style>
</head>
<body>
  <a href="/" class="back">&larr; Back to Command Center</a>
  <h1>&#9993; Email Account Setup</h1>
  <p>Connect each Google account once. After authorization, the Email agent can read and triage all your inboxes automatically.</p>
  <table>
    <thead><tr><th></th><th>Account</th><th>Email</th><th>Action</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>
  <p style="margin-top:1.5rem;font-size:0.75rem">Tokens are stored locally in <code>tokens/</code> and never leave your server.</p>
</body>
</html>`);
});

// Redirect to Google OAuth for a specific account
app.get('/auth/google', (req, res) => {
  const accountId = String(req.query.account || '');
  const account = ACTIVE_ACCOUNTS.find(a => a.id === accountId);
  if (!account) {
    res.status(400).send('Unknown account. Visit <a href="/auth/setup">/auth/setup</a>');
    return;
  }
  const url = getAuthUrl(accountId, account.email);
  res.redirect(url);
});

// Google OAuth callback — exchange code for tokens
app.get('/auth/google/callback', async (req, res) => {
  const code = String(req.query.code || '');
  const accountId = String(req.query.state || '');

  if (!code || !accountId) {
    res.status(400).send('Missing code or state parameter');
    return;
  }

  try {
    const token = await handleCallback(code, accountId);
    const account = ACTIVE_ACCOUNTS.find(a => a.id === accountId);
    invalidateCache(); // clear inbox cache so next fetch uses new auth
    res.send(`<!DOCTYPE html>
<html>
<head>
  <title>Connected!</title>
  <link href="https://fonts.googleapis.com/css2?family=Nunito:wght@400;600;700;900&display=swap" rel="stylesheet">
  <style>body{font-family:Inter,sans-serif;background:#1e1e2e;color:white;display:flex;align-items:center;justify-content:center;min-height:100vh;flex-direction:column;gap:1rem;}
  .card{background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.1);border-radius:16px;padding:2rem 2.5rem;text-align:center;max-width:440px;}
  h2{font-size:1.3rem;margin-bottom:0.5rem;} p{color:rgba(255,255,255,0.5);font-size:0.9rem;}
  a{display:inline-block;margin-top:1.5rem;background:#dd3333;color:white;padding:8px 20px;border-radius:8px;text-decoration:none;font-weight:600;}</style>
</head>
<body>
  <div class="card">
    <div style="font-size:2.5rem;margin-bottom:1rem">&#9989;</div>
    <h2>${account?.label || accountId} connected!</h2>
    <p>Authorized as <strong>${token.email}</strong>.<br>The Email agent can now read this inbox.</p>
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

// Email agent chat endpoint
app.post('/api/email/chat', async (req, res) => {
  try {
    const { message, history } = req.body;
    if (!message) {
      res.status(400).json({ detail: 'message is required' });
      return;
    }
    const result = await handleEmailQuery(message, history || []);
    res.json(result);
  } catch (err: any) {
    console.error('[/api/email/chat] Error:', err.message);
    res.status(500).json({ detail: err.message });
  }
});

// Email inbox summary (for dashboard widgets)
app.get('/api/email/inbox', async (req, res) => {
  try {
    const force = req.query.refresh === 'true';
    const inbox = await getInbox({ force });
    // Strip full body/snippet for the summary endpoint — keep it light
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

// Email search
app.get('/api/email/search', async (req, res) => {
  try {
    const q = String(req.query.q || '');
    if (!q) { res.status(400).json({ detail: 'q param required' }); return; }
    const results = searchInbox(q);
    res.json({ query: q, count: results.length, results: results.map(toSummaryItem) });
  } catch (err: any) {
    res.status(500).json({ detail: err.message });
  }
});

// Invalidate inbox cache (call after sending a reply, marking read, etc.)
app.post('/api/email/refresh', (_req, res) => {
  invalidateCache();
  res.json({ ok: true });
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

// Team task endpoint — multi-agent orchestration for complex goals
app.post('/api/team', async (req, res) => {
  try {
    const { goal, user } = req.body;

    if (!goal) {
      res.status(400).json({ detail: 'goal is required' });
      return;
    }

    const result = await handleTeamTask(goal, user || 'Carlos');
    res.json({ result });
  } catch (err: any) {
    console.error('[/api/team] Error:', err.message);
    res.status(500).json({ detail: err.message });
  }
});

// Catch-all: serve login page for unauthenticated, or redirect to dashboard if already logged in
app.get('*', (req, res) => {
  if (req.path.startsWith('/auth/')) {
    res.status(404).send('Not found');
    return;
  }
  // If user is already authenticated and hits /, send them to dashboard
  if (req.path === '/' && req.session.user) {
    res.redirect('/dashboard.html');
    return;
  }
  res.sendFile(join(__dirname, '..', 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`\n  Cao Holdings — Agent Platform`);
  console.log(`  Running at http://localhost:${PORT}`);
  console.log(`  Agents: operations, sportsbook, finance, workflows, reports, assistant, email\n`);
  console.log(`  Email: /api/email/inbox | /api/email/chat | /api/email/search\n`);
});
