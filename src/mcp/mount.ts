// The remote MCP surface: discovery, OAuth, and the /mcp endpoint itself.
//
// MOUNTING ORDER IS LOAD-BEARING
//   server.ts ends with `app.get('*')` serving the SPA shell. Express matches in
//   order, so anything registered after that returns index.html with a 200 —
//   which is exactly what https://cao.realtimedata.ai/mcp does today. mountMcp()
//   must be called BEFORE the catch-all or every route here silently becomes the
//   dashboard.
//
// THIS PATH DOES NOT USE THE SESSION
//   The dashboard authenticates with a signed cookie. claude.ai authenticates
//   with an OAuth bearer token, arriving from Anthropic's servers with no cookie
//   and no browser. So /mcp sits outside requireAuth and does its own check.
//   /oauth/authorize is the one exception: it is opened in the operator's
//   browser, so it uses the existing session to identify who is consenting.
//
// WHY IT IS OFF BY DEFAULT
//   Enabling it puts a data endpoint on a public hostname. MCP_REMOTE_ENABLED
//   must be set deliberately; until then every route here 404s, so deploying
//   this code changes nothing until someone decides otherwise.

import express from 'express';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { exposedTools, toMcpTool, toolResultContent, callMcpTool } from './server.js';
import { mayCall } from './allowlist.js';
import {
  protectedResourceMetadata, authorizationServerMetadata, wwwAuthenticate,
  canonicalResourceUri, parseBearer, checkToken, redirectUriAllowed,
  verifyPkceS256, originAllowed,
} from './oauth-core.js';
import {
  getClient, verifyClientSecret, issueAuthCode, redeemAuthCode,
  issueTokens, findAccessToken, rotateRefreshToken, revokeToken,
} from './oauth-store.js';

const ENABLED = process.env.MCP_REMOTE_ENABLED === 'true';
/** Public origin this server is reachable at. Must match what claude.ai calls. */
const BASE_URL = process.env.MCP_PUBLIC_URL || 'https://cao.realtimedata.ai';
const SCOPE = 'cao:read';
/**
 * Tenant every remote session reads. One customer per deployment today; when a
 * second arrives this comes from the user record rather than the environment.
 */
const TENANT = process.env.MCP_TENANT_ID || 'cao';

function resourceUri(): string { return canonicalResourceUri(BASE_URL); }

/** Origins permitted on the transport. Non-browser callers send none. */
function allowedOrigins(): string[] {
  return (process.env.MCP_ALLOWED_ORIGINS || `${BASE_URL},https://claude.ai`)
    .split(',').map(s => s.trim()).filter(Boolean);
}

interface Authed { userId: string; userEmail: string; tenantId: string }

/**
 * Authenticate an MCP request. Returns null and writes the response on failure,
 * always with the WWW-Authenticate header a client needs to start the OAuth
 * flow — a bare 401 leaves it with nowhere to go.
 */
async function authenticate(req: express.Request, res: express.Response): Promise<Authed | null> {
  const raw = parseBearer(req.headers.authorization);
  if (!raw) {
    res.setHeader('WWW-Authenticate', wwwAuthenticate(BASE_URL));
    res.status(401).json({ error: 'unauthorized', error_description: 'bearer token required' });
    return null;
  }
  const doc = await findAccessToken(raw);
  const verdict = checkToken(
    doc && {
      userId: doc.userId, userEmail: doc.userEmail, clientId: doc.clientId,
      audience: doc.audience, scope: doc.scope, expiresAt: new Date(doc.expiresAt),
    },
    resourceUri(), new Date(), SCOPE,
  );
  if (!verdict.ok) {
    res.setHeader('WWW-Authenticate', wwwAuthenticate(BASE_URL, verdict.error, verdict.description));
    res.status(verdict.status).json({ error: verdict.error, error_description: verdict.description });
    return null;
  }
  return { userId: doc!.userId, userEmail: doc!.userEmail, tenantId: doc!.tenantId };
}

/**
 * A fresh MCP server per request.
 *
 * The transport is stateless (sessionIdGenerator undefined), so nothing is held
 * between calls — which is what makes this safe behind Cloudflare, where
 * consecutive requests need not reach the same process, and correct across a
 * container restart. The cost is rebuilding a small object per call.
 */
function serverForUser(user: Authed): Server {
  const server = new Server({ name: 'cao', version: '1.0.0' }, { capabilities: { tools: {} } });

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const tools = exposedTools();
    // Logged because "the connector does not have that data" is indistinguishable,
    // from the outside, between a stale client-side tool list and a connector the
    // client never attached. This line settles it: if it does not appear, the
    // client never asked us.
    console.log(`[mcp-remote] ${user.userEmail} tools/list -> ${tools.length} tools (${tools.map(t => t.name).filter(n => n.includes('cao')).join(', ') || 'no warehouse tools'})`);
    return { tools: tools.map(toMcpTool) };
  });

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const name = req.params.name;
    const args = (req.params.arguments ?? {}) as Record<string, any>;
    const decision = mayCall(name);
    if (!decision.allowed) {
      console.warn(`[mcp-remote] DENIED ${name} for ${user.userEmail}: ${decision.reason}`);
      return { isError: true, content: [{ type: 'text' as const, text: `Not available: ${decision.reason}` }] };
    }
    const t0 = Date.now();
    try {
      // Runs as the authenticated CAO user, so the per-user tools resolve to
      // their own accounts exactly as they do in the dashboard.
      const result = await callMcpTool(name, args, user.userId, user.userEmail, user.tenantId);
      console.log(`[mcp-remote] ${user.userEmail} ${name} ok in ${Date.now() - t0}ms`);
      return { content: toolResultContent(result) };
    } catch (err: any) {
      console.error(`[mcp-remote] ${user.userEmail} ${name} failed: ${err.message}`);
      return { isError: true, content: [{ type: 'text' as const, text: `${name} failed: ${err.message}` }] };
    }
  });

  return server;
}

export function mountMcp(app: express.Express): void {
  if (!ENABLED) {
    console.log('[mcp-remote] disabled (set MCP_REMOTE_ENABLED=true to expose /mcp)');
    return;
  }

  // ── discovery ───────────────────────────────────────────────────────────────
  // Both documents are unauthenticated by design: a client cannot authenticate
  // until it has read them.
  app.get('/.well-known/oauth-protected-resource', (_req, res) => {
    res.json(protectedResourceMetadata(BASE_URL));
  });
  app.get('/.well-known/oauth-protected-resource/mcp', (_req, res) => {
    res.json(protectedResourceMetadata(BASE_URL));
  });
  app.get('/.well-known/oauth-authorization-server', (_req, res) => {
    res.json(authorizationServerMetadata(BASE_URL));
  });

  // ── authorize ───────────────────────────────────────────────────────────────
  // Opened in the operator's browser, so the existing Google-backed session is
  // what proves who is consenting. No password is handled here.
  app.get('/oauth/authorize', async (req, res) => {
    const q = req.query as Record<string, string>;
    const client = await getClient(q.client_id || '');
    if (!client) return res.status(400).send('Unknown client_id.');
    if (!redirectUriAllowed(client.redirectUris, q.redirect_uri || '')) {
      // Log what was actually attempted. This is the failure that bites during
      // first setup — the client's real callback URL is not something we can
      // know in advance, and without this the operator sees a flat rejection
      // with nothing to register.
      console.warn(
        `[mcp-remote] redirect_uri rejected for ${client._id}: got "${q.redirect_uri}", registered ${JSON.stringify(client.redirectUris)}`,
      );
      // Never redirect to an unregistered URI, not even to report the error —
      // that is the open-redirect the spec warns about.
      return res.status(400).send('redirect_uri does not match a registered value.');
    }
    if (q.response_type !== 'code') return res.status(400).send('response_type must be "code".');
    if (q.code_challenge_method !== 'S256' || !q.code_challenge) {
      return res.status(400).send('PKCE with code_challenge_method=S256 is required.');
    }

    const user = (req as any).session?.user;
    if (!user?.userId) {
      // Sign in first, then come back to this exact URL.
      return res.redirect(`/?next=${encodeURIComponent(req.originalUrl)}`);
    }

    const resource = q.resource || resourceUri();
    const code = await issueAuthCode({
      clientId: client._id, userId: user.userId, userEmail: user.email ?? user.userId,
      redirectUri: q.redirect_uri, codeChallenge: q.code_challenge,
      resource, scope: SCOPE,
    });
    const to = new URL(q.redirect_uri);
    to.searchParams.set('code', code);
    if (q.state) to.searchParams.set('state', q.state);
    console.log(`[mcp-remote] authorized ${user.email} for ${client.name}`);
    res.redirect(to.toString());
  });

  // ── token ───────────────────────────────────────────────────────────────────
  app.post('/oauth/token', express.urlencoded({ extended: false }), async (req, res) => {
    const b = { ...(req.body ?? {}) } as Record<string, string>;
    // client_secret_basic as well as client_secret_post — the spec lists both
    // and clients differ.
    const basic = /^Basic\s+(.+)$/i.exec(req.headers.authorization ?? '');
    if (basic) {
      const [id, secret] = Buffer.from(basic[1], 'base64').toString().split(':');
      b.client_id ||= id; b.client_secret ||= secret;
    }
    if (!(await verifyClientSecret(b.client_id, b.client_secret))) {
      return res.status(401).json({ error: 'invalid_client' });
    }

    if (b.grant_type === 'refresh_token') {
      const rotated = await rotateRefreshToken(b.refresh_token);
      if (!rotated) return res.status(400).json({ error: 'invalid_grant' });
      return res.json({
        access_token: rotated.issued.accessToken, refresh_token: rotated.issued.refreshToken,
        token_type: 'Bearer', expires_in: rotated.issued.expiresIn, scope: SCOPE,
      });
    }

    if (b.grant_type !== 'authorization_code') {
      return res.status(400).json({ error: 'unsupported_grant_type' });
    }

    const code = await redeemAuthCode(b.code);
    if (!code) return res.status(400).json({ error: 'invalid_grant', error_description: 'code unknown, expired or already used' });
    if (code.clientId !== b.client_id) return res.status(400).json({ error: 'invalid_grant', error_description: 'code was issued to another client' });
    if (code.redirectUri !== b.redirect_uri) return res.status(400).json({ error: 'invalid_grant', error_description: 'redirect_uri mismatch' });
    if (!verifyPkceS256(b.code_verifier ?? '', code.codeChallenge)) {
      return res.status(400).json({ error: 'invalid_grant', error_description: 'PKCE verification failed' });
    }

    const issued = await issueTokens({
      clientId: code.clientId, userId: code.userId, userEmail: code.userEmail,
      tenantId: TENANT,
      // The audience comes from the code, which carried the client's `resource`
      // parameter. Binding it here is what makes the check on every later
      // request meaningful.
      audience: code.resource, scope: code.scope,
    });
    console.log(`[mcp-remote] issued tokens to ${code.userEmail} (aud=${code.resource})`);
    res.json({
      access_token: issued.accessToken, refresh_token: issued.refreshToken,
      token_type: 'Bearer', expires_in: issued.expiresIn, scope: code.scope,
    });
  });

  app.post('/oauth/revoke', express.urlencoded({ extended: false }), async (req, res) => {
    await revokeToken((req.body ?? {}).token ?? '');
    res.status(200).json({});          // RFC 7009: always 200, even if unknown
  });

  // ── the MCP endpoint ────────────────────────────────────────────────────────
  const handle: express.RequestHandler = async (req, res) => {
    if (!originAllowed(req.headers.origin as string | undefined, allowedOrigins())) {
      // Transport spec MUST: without this, a page in a browser could drive the
      // endpoint if a credential were ever ambient.
      res.status(403).json({ error: 'origin not allowed' });
      return;
    }
    const user = await authenticate(req, res);
    if (!user) return;

    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => { transport.close().catch(() => {}); });
    try {
      await serverForUser(user).connect(transport);
      await transport.handleRequest(req, res, (req as any).body);
    } catch (err: any) {
      console.error(`[mcp-remote] transport error: ${err.message}`);
      if (!res.headersSent) res.status(500).json({ error: 'internal error' });
    }
  };

  app.post('/mcp', handle);
  app.get('/mcp', handle);
  app.delete('/mcp', handle);

  console.log(`[mcp-remote] ENABLED at ${resourceUri()} (tenant=${TENANT}, ${exposedTools().length} tools)`);
  console.log(`[mcp-remote] discovery: ${BASE_URL}/.well-known/oauth-protected-resource`);
}

/** Mint credentials for claude.ai. Exposed as a script, not an HTTP endpoint. */
export { upsertClient as registerMcpClient } from './oauth-store.js';
