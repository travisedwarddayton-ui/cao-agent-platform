// Mint OAuth credentials for an MCP client (claude.ai).
//
// Deliberately a script and not an HTTP endpoint: this is the Dynamic Client
// Registration replacement, and DCR over the internet means an unauthenticated
// route that mints credentials on a server holding a client's books. Running it
// requires shell access to the box, which is a stronger boundary than anything
// the endpoint could check.
//
//   npm run build && node dist/scripts/register-mcp-client.js
//
// The secret prints ONCE. Paste it into claude.ai's connector Advanced settings
// alongside the client id; only its hash is stored here.

import { upsertClient } from '../src/mcp/oauth-store.js';

const CLIENT_ID = process.env.MCP_CLIENT_ID || 'claude-ai';
const NAME = process.env.MCP_CLIENT_NAME || 'Claude.ai';
/**
 * claude.ai's callback. Matched EXACTLY at /oauth/authorize — a mismatch is
 * rejected rather than redirected to, because redirecting to an unregistered
 * URI to report the error is itself the open redirect.
 */
const REDIRECTS = (process.env.MCP_REDIRECT_URIS || 'https://claude.ai/api/mcp/auth_callback')
  .split(',').map(s => s.trim()).filter(Boolean);

async function main(): Promise<void> {
  const { clientId, clientSecret } = await upsertClient({
    clientId: CLIENT_ID, name: NAME, redirectUris: REDIRECTS,
  });
  console.log('\nMCP client registered (any previous secret for this id is now void).\n');
  console.log(`  client_id      ${clientId}`);
  console.log(`  client_secret  ${clientSecret}`);
  console.log(`  redirect_uris  ${REDIRECTS.join(', ')}`);
  console.log('\nPaste these into the connector\'s Advanced settings on claude.ai.');
  console.log('The secret is not recoverable — re-run this to issue a new one.\n');
  process.exit(0);
}

main().catch(err => { console.error(err); process.exit(1); });
