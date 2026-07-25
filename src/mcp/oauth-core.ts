// OAuth 2.1 for the remote MCP endpoint — the pure half.
//
// WHY CAO IS ITS OWN AUTHORIZATION SERVER
//   Operators sign into CAO with Google, so it is tempting to hand claude.ai a
//   Google token and be done. The MCP spec forbids exactly that: a resource
//   server MUST reject tokens that were not issued for it, and MUST NOT pass a
//   client's token through to an upstream API. A Google token has Google's
//   audience, not ours.
//
//   So CAO issues its OWN tokens, bound to its own resource URI, after the
//   operator has proven who they are through the Google login that already
//   exists. The Google identity authenticates the person; the CAO token
//   authorises the MCP client.
//
// AUDIENCE BINDING IS THE LOAD-BEARING CONTROL
//   Every token records the resource it was minted for, and every request
//   re-checks it. Without that, a token issued for some other CAO surface would
//   open the warehouse. RFC 8707 calls this out and the MCP spec makes it a MUST;
//   audienceMatches() below is where it is enforced.
//
// Everything here is pure: no Mongo, no Express, no clock except what is passed
// in. The storage half is oauth-store.ts and the wiring is mount.ts.

import { createHash, timingSafeEqual } from 'crypto';

/**
 * The canonical URI of this MCP server, used as the OAuth resource indicator.
 *
 * RFC 8707 requires a canonical form: scheme and host lowercased, no fragment,
 * and — per the MCP spec's own guidance — no trailing slash. A client that
 * computes this differently to us produces a token whose audience will not
 * match, so the normalisation has to be exact rather than approximate.
 */
export function canonicalResourceUri(baseUrl: string, path = '/mcp'): string {
  const u = new URL(baseUrl);
  u.hash = '';
  u.search = '';
  u.pathname = path;
  const s = u.toString();
  return s.endsWith('/') ? s.slice(0, -1) : s;
}

/** Origin form of the base URL, which is what the metadata documents advertise. */
export function issuerUri(baseUrl: string): string {
  const u = new URL(baseUrl);
  return `${u.protocol}//${u.host}`;
}

// ─── PKCE ─────────────────────────────────────────────────────────────────────

/**
 * S256 only. OAuth 2.1 requires PKCE, and "plain" gives none of its protection:
 * an attacker who intercepts the authorization code has also intercepted the
 * verifier. Rejecting plain is a deliberate narrowing of the spec's options.
 */
export function verifyPkceS256(codeVerifier: string, codeChallenge: string): boolean {
  if (!codeVerifier || !codeChallenge) return false;
  // RFC 7636: 43-128 chars from the unreserved set.
  if (codeVerifier.length < 43 || codeVerifier.length > 128) return false;
  if (!/^[A-Za-z0-9\-._~]+$/.test(codeVerifier)) return false;
  const computed = createHash('sha256').update(codeVerifier).digest('base64url');
  const a = Buffer.from(computed);
  const b = Buffer.from(codeChallenge);
  return a.length === b.length && timingSafeEqual(a, b);
}

// ─── discovery documents ──────────────────────────────────────────────────────

/**
 * RFC 9728 Protected Resource Metadata. The MCP spec makes this a MUST for the
 * resource server, and it is how a client discovers which authorization server
 * to talk to. Served at /.well-known/oauth-protected-resource.
 */
export function protectedResourceMetadata(baseUrl: string) {
  return {
    resource: canonicalResourceUri(baseUrl),
    authorization_servers: [issuerUri(baseUrl)],
    bearer_methods_supported: ['header'],
    scopes_supported: ['cao:read'],
    resource_documentation: `${issuerUri(baseUrl)}/mcp/docs`,
  };
}

/**
 * RFC 8414 Authorization Server Metadata.
 *
 * registration_endpoint is deliberately absent: Dynamic Client Registration is
 * a SHOULD, not a MUST, and claude.ai lets an operator paste a client id and
 * secret directly. Omitting DCR means there is no unauthenticated endpoint that
 * mints credentials on a server holding a client's books — a worthwhile trade
 * for one field of manual setup.
 */
export function authorizationServerMetadata(baseUrl: string) {
  const issuer = issuerUri(baseUrl);
  return {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    revocation_endpoint: `${issuer}/oauth/revoke`,
    scopes_supported: ['cao:read'],
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
    service_documentation: `${issuer}/mcp/docs`,
  };
}

/**
 * The WWW-Authenticate header a 401 must carry, per RFC 9728 section 5.1. This
 * is what tells an unauthenticated client where to begin — without it a client
 * has no way to discover the authorization server and simply fails.
 */
export function wwwAuthenticate(baseUrl: string, error?: string, description?: string): string {
  const parts = [
    `Bearer realm="cao"`,
    `resource_metadata="${issuerUri(baseUrl)}/.well-known/oauth-protected-resource"`,
  ];
  if (error) parts.push(`error="${error}"`);
  if (description) parts.push(`error_description="${description.replace(/"/g, '')}"`);
  return parts.join(', ');
}

// ─── request-side validation ──────────────────────────────────────────────────

/** Pull a bearer token out of an Authorization header. Null when absent/malformed. */
export function parseBearer(header: string | undefined): string | null {
  if (!header) return null;
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  return m ? m[1].trim() : null;
}

/**
 * Does this token's audience permit use at this server?
 *
 * Compared exactly after canonicalisation. A prefix or "startsWith" check here
 * would let a token minted for https://cao.example.com/mcp-public be replayed
 * against /mcp, which is the audience-confusion attack the spec singles out.
 */
export function audienceMatches(tokenAudience: string | undefined, serverUri: string): boolean {
  if (!tokenAudience) return false;
  const norm = (s: string) => (s.endsWith('/') ? s.slice(0, -1) : s).toLowerCase();
  return norm(tokenAudience) === norm(serverUri);
}

/**
 * Exact redirect-URI matching against the registered set.
 *
 * Substring or prefix matching is how open-redirect bugs happen: a registered
 * https://claude.ai/callback would otherwise admit
 * https://claude.ai/callback.evil.com. Compared whole, after normalising away a
 * trailing slash difference only.
 */
export function redirectUriAllowed(registered: readonly string[], requested: string): boolean {
  if (!requested) return false;
  let parsed: URL;
  try { parsed = new URL(requested); } catch { return false; }
  // OAuth 2.1: redirect URIs must be HTTPS or loopback.
  const isLoopback = ['localhost', '127.0.0.1', '::1'].includes(parsed.hostname);
  if (parsed.protocol !== 'https:' && !isLoopback) return false;
  const norm = (s: string) => (s.endsWith('/') ? s.slice(0, -1) : s);
  return registered.some(r => norm(r) === norm(requested));
}

export interface TokenClaims {
  userId: string;
  userEmail: string;
  clientId: string;
  audience: string;
  scope: string;
  expiresAt: Date;
}

export interface TokenVerdict { ok: boolean; status: 401 | 403; error: string; description: string }

/**
 * The complete decision for a presented token, given what storage found.
 *
 * Pure and separate from the lookup so the ordering is testable: expiry before
 * audience before scope, each with the status code the spec requires — 401 for
 * "no valid token", 403 for "valid token, insufficient rights".
 */
export function checkToken(
  claims: TokenClaims | null,
  serverUri: string,
  now: Date,
  requiredScope = 'cao:read',
): TokenVerdict {
  if (!claims) {
    return { ok: false, status: 401, error: 'invalid_token', description: 'no such token' };
  }
  if (claims.expiresAt.getTime() <= now.getTime()) {
    return { ok: false, status: 401, error: 'invalid_token', description: 'token expired' };
  }
  if (!audienceMatches(claims.audience, serverUri)) {
    // The token is real but was minted for something else. Accepting it is the
    // privilege-escalation path the MCP spec calls out explicitly.
    return { ok: false, status: 401, error: 'invalid_token', description: 'token audience does not match this resource' };
  }
  if (requiredScope && !claims.scope.split(/\s+/).includes(requiredScope)) {
    return { ok: false, status: 403, error: 'insufficient_scope', description: `scope "${requiredScope}" is required` };
  }
  return { ok: true, status: 401, error: '', description: '' };
}

/**
 * Origin check for the Streamable HTTP transport.
 *
 * The transport spec makes this a MUST: without it a page in someone's browser
 * can POST to the endpoint and, if a session cookie ever applied, act as them.
 * A request with no Origin is a non-browser client (claude.ai's server, curl)
 * and is allowed; a browser always sends one.
 */
export function originAllowed(origin: string | undefined, allowed: readonly string[]): boolean {
  if (!origin) return true;
  const norm = (s: string) => s.replace(/\/$/, '').toLowerCase();
  return allowed.map(norm).includes(norm(origin));
}
