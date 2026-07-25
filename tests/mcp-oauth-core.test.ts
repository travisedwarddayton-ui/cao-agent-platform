// OAuth 2.1 for the remote MCP endpoint.
//
// This is the layer that stands between the public internet and a client's
// books, so the tests are written against the attacks the MCP spec names rather
// than against the happy path: audience confusion, open redirect, PKCE
// downgrade, and expiry ordering.

import { describe, it, expect } from 'vitest';
import { createHash } from 'crypto';
import {
  canonicalResourceUri, issuerUri, verifyPkceS256,
  protectedResourceMetadata, authorizationServerMetadata, wwwAuthenticate,
  parseBearer, audienceMatches, redirectUriAllowed, checkToken, originAllowed,
} from '../src/mcp/oauth-core.js';

const BASE = 'https://cao.realtimedata.ai';
const RESOURCE = `${BASE}/mcp`;
const NOW = new Date('2026-07-25T12:00:00Z');

const claims = (over: Partial<Parameters<typeof checkToken>[0] & {}> = {}) => ({
  userId: 'u1', userEmail: 'a@b.com', clientId: 'claude-ai',
  audience: RESOURCE, scope: 'cao:read',
  expiresAt: new Date(NOW.getTime() + 60_000),
  ...over,
}) as any;

describe('canonical resource URI', () => {
  it('is the form RFC 8707 requires: no trailing slash, no fragment, no query', () => {
    expect(canonicalResourceUri(BASE)).toBe(RESOURCE);
    expect(canonicalResourceUri(`${BASE}/`)).toBe(RESOURCE);
    expect(canonicalResourceUri(`${BASE}/?x=1#frag`)).toBe(RESOURCE);
  });

  it('keeps a non-default port, which is part of the identity', () => {
    expect(canonicalResourceUri('https://cao.example.com:8443')).toBe('https://cao.example.com:8443/mcp');
  });

  it('issuer is the origin, not the resource path', () => {
    expect(issuerUri(`${BASE}/mcp`)).toBe(BASE);
  });
});

describe('PKCE', () => {
  const verifier = 'a'.repeat(64);
  const challenge = createHash('sha256').update(verifier).digest('base64url');

  it('accepts a correct S256 pair', () => {
    expect(verifyPkceS256(verifier, challenge)).toBe(true);
  });

  it('rejects a wrong verifier', () => {
    expect(verifyPkceS256('b'.repeat(64), challenge)).toBe(false);
  });

  it('rejects a PLAIN-style verifier passed as its own challenge', () => {
    // The downgrade that removes every protection PKCE provides: if the
    // challenge is just the verifier, anyone who intercepted the code has it.
    expect(verifyPkceS256(verifier, verifier)).toBe(false);
  });

  it('enforces the RFC 7636 length and character rules', () => {
    expect(verifyPkceS256('short', challenge)).toBe(false);
    expect(verifyPkceS256('a'.repeat(129), challenge)).toBe(false);
    expect(verifyPkceS256('has spaces and !!', challenge)).toBe(false);
  });

  it('rejects empty input rather than treating it as a match', () => {
    expect(verifyPkceS256('', '')).toBe(false);
    expect(verifyPkceS256(verifier, '')).toBe(false);
  });
});

describe('discovery documents', () => {
  it('protected-resource metadata names the resource and its auth server', () => {
    const m = protectedResourceMetadata(BASE);
    expect(m.resource).toBe(RESOURCE);
    expect(m.authorization_servers).toEqual([BASE]);
  });

  it('authorization-server metadata advertises S256 and no DCR endpoint', () => {
    const m = authorizationServerMetadata(BASE) as any;
    expect(m.code_challenge_methods_supported).toEqual(['S256']);
    expect(m.grant_types_supported).toContain('authorization_code');
    expect(m.grant_types_supported).toContain('refresh_token');
    // No registration_endpoint on purpose: an unauthenticated endpoint that
    // mints credentials does not belong on a server holding a client's books.
    expect(m.registration_endpoint).toBeUndefined();
  });

  it('WWW-Authenticate points a lost client at the resource metadata', () => {
    const h = wwwAuthenticate(BASE);
    expect(h).toContain('Bearer');
    expect(h).toContain(`resource_metadata="${BASE}/.well-known/oauth-protected-resource"`);
  });

  it('carries the error when there is one, without breaking the header quoting', () => {
    const h = wwwAuthenticate(BASE, 'invalid_token', 'token "expired"');
    expect(h).toContain('error="invalid_token"');
    expect(h).toContain('error_description="token expired"');   // inner quotes stripped
  });
});

describe('bearer parsing', () => {
  it('reads a well-formed header, case-insensitively', () => {
    expect(parseBearer('Bearer abc123')).toBe('abc123');
    expect(parseBearer('bearer abc123')).toBe('abc123');
  });

  it('returns null for anything else', () => {
    for (const h of [undefined, '', 'Basic abc', 'Bearer', 'abc']) {
      expect(parseBearer(h as any), String(h)).toBeNull();
    }
  });
});

describe('audience binding — the control the spec makes a MUST', () => {
  it('accepts the exact resource', () => {
    expect(audienceMatches(RESOURCE, RESOURCE)).toBe(true);
  });

  it('tolerates only a trailing-slash and case difference', () => {
    expect(audienceMatches(`${RESOURCE}/`, RESOURCE)).toBe(true);
    expect(audienceMatches(RESOURCE.toUpperCase(), RESOURCE)).toBe(true);
  });

  it('REJECTS a token minted for a sibling path', () => {
    // A prefix or startsWith check would admit this. It is the audience
    // confusion the spec singles out.
    expect(audienceMatches(`${BASE}/mcp-public`, RESOURCE)).toBe(false);
    expect(audienceMatches(`${BASE}/mcp/admin`, RESOURCE)).toBe(false);
  });

  it('rejects another host entirely, and a missing audience', () => {
    expect(audienceMatches('https://evil.example.com/mcp', RESOURCE)).toBe(false);
    expect(audienceMatches(undefined, RESOURCE)).toBe(false);
  });
});

describe('redirect URIs — exact match only', () => {
  const registered = ['https://claude.ai/api/mcp/auth_callback'];

  it('accepts the registered value', () => {
    expect(redirectUriAllowed(registered, registered[0])).toBe(true);
  });

  it('REJECTS a suffix-extended lookalike', () => {
    expect(redirectUriAllowed(registered, 'https://claude.ai/api/mcp/auth_callback.evil.com')).toBe(false);
    expect(redirectUriAllowed(registered, 'https://claude.ai/api/mcp/auth_callback/../x')).toBe(false);
  });

  it('rejects a different host and an unregistered path', () => {
    expect(redirectUriAllowed(registered, 'https://evil.example.com/cb')).toBe(false);
    expect(redirectUriAllowed(registered, 'https://claude.ai/other')).toBe(false);
  });

  it('requires HTTPS unless it is loopback', () => {
    expect(redirectUriAllowed(['http://example.com/cb'], 'http://example.com/cb')).toBe(false);
    expect(redirectUriAllowed(['http://localhost:3000/cb'], 'http://localhost:3000/cb')).toBe(true);
    expect(redirectUriAllowed(['http://127.0.0.1:3000/cb'], 'http://127.0.0.1:3000/cb')).toBe(true);
  });

  it('rejects junk rather than throwing', () => {
    expect(redirectUriAllowed(registered, 'not a url')).toBe(false);
    expect(redirectUriAllowed(registered, '')).toBe(false);
  });
});

describe('checkToken — order and status codes', () => {
  it('accepts a valid token', () => {
    expect(checkToken(claims(), RESOURCE, NOW).ok).toBe(true);
  });

  it('401s an absent token', () => {
    const v = checkToken(null, RESOURCE, NOW);
    expect(v).toMatchObject({ ok: false, status: 401, error: 'invalid_token' });
  });

  it('401s an expired token, and treats exactly-now as expired', () => {
    expect(checkToken(claims({ expiresAt: new Date(NOW.getTime() - 1) }), RESOURCE, NOW).status).toBe(401);
    expect(checkToken(claims({ expiresAt: NOW }), RESOURCE, NOW).ok).toBe(false);
  });

  it('401s a wrong audience even when everything else is valid', () => {
    const v = checkToken(claims({ audience: `${BASE}/other` }), RESOURCE, NOW);
    expect(v.status).toBe(401);
    expect(v.description).toMatch(/audience/);
  });

  it('403s — not 401 — a valid token missing the scope', () => {
    // 401 means "authenticate"; 403 means "you did, and it is not enough".
    // A client that gets 401 here would loop through OAuth forever.
    const v = checkToken(claims({ scope: 'something:else' }), RESOURCE, NOW);
    expect(v.status).toBe(403);
    expect(v.error).toBe('insufficient_scope');
  });

  it('checks expiry BEFORE audience', () => {
    // An expired token for the wrong audience should read as expired: the
    // client's correct next move is to refresh, not to re-authorize.
    const v = checkToken(
      claims({ expiresAt: new Date(NOW.getTime() - 1), audience: `${BASE}/other` }), RESOURCE, NOW);
    expect(v.description).toMatch(/expired/);
  });
});

describe('origin checking on the transport', () => {
  const allowed = [BASE, 'https://claude.ai'];

  it('allows a request with NO Origin — a non-browser client', () => {
    expect(originAllowed(undefined, allowed)).toBe(true);
  });

  it('allows the configured origins, ignoring a trailing slash', () => {
    expect(originAllowed('https://claude.ai', allowed)).toBe(true);
    expect(originAllowed('https://claude.ai/', allowed)).toBe(true);
  });

  it('rejects any other browser origin', () => {
    expect(originAllowed('https://evil.example.com', allowed)).toBe(false);
    expect(originAllowed('null', allowed)).toBe(false);
  });
});
