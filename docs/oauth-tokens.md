# OAuth Token Storage

## Where tokens live

Gmail and Outlook OAuth tokens (`access_token`, `refresh_token`, expiry, identity
metadata) are stored in MongoDB collection **`oauth_tokens`**. The collection is
shared by both providers; the `provider` field discriminates `'gmail'` vs
`'outlook'`.

| Field            | Type                  | Notes                                                      |
|------------------|-----------------------|------------------------------------------------------------|
| `_id`            | string                | Composite key: `${userId}:${accountId}`                    |
| `userId`         | string                | The platform user that owns the account                    |
| `accountId`      | string                | Stable id derived from the email address                   |
| `provider`       | `'gmail' \| 'outlook'` | Determines which expiry field is populated                |
| `access_token`   | string                | Refreshed automatically by the provider client             |
| `refresh_token`  | string                | Long-lived; rotated by Microsoft on each refresh           |
| `token_type`     | string                | Almost always `'Bearer'`                                   |
| `expiry_date`    | number                | Google only — epoch ms (matches `googleapis` field name)   |
| `expires_at`     | number                | Microsoft only — epoch ms (we convert from `expires_in`)   |
| `email`          | string                | Convenience copy of the authorized address                 |
| `display_name`   | string                | Microsoft only                                             |
| `updatedAt`      | Date                  | Set on every save (initial grant + every refresh round-trip) |

Index: `{ userId: 1 }`. The `_id` index is implicit and primary lookups go
through it directly.

## Why MongoDB and not the filesystem

Cloud Run filesystems are **ephemeral and per-instance**. Before this change,
tokens were written to `tokens/<userId>/<accountId>.json` in the container.
The result:

1. Login callback hit instance A → token file written to A's local disk.
2. Next API call landed on instance B (load-balancer fan-out, scale-up, or
   cold-start replacement) → `loadToken()` returned `null` → the request
   surfaced as `401 reauth_required` → frontend showed
   *"Email access expired for X. Please reconnect."*

The user-visible symptom: re-authorize, work for a few minutes, get kicked
back to the reauth banner. Repeat.

MongoDB is the platform's existing source of truth (sessions, R365 rows,
snapshots, email metadata, etc.), so moving tokens there aligns with the rest
of the system and removes the per-instance state entirely.

## Public API (provider modules)

The two provider modules expose the same shape they always did — only the
underlying implementation moved. **All four helpers are now `async`.**

### Gmail (`src/email/oauth.ts`)

```ts
loadToken(userId, accountId)   // Promise<StoredToken | null>
saveToken(userId, accountId, token)   // Promise<void>
hasToken(userId, accountId)    // Promise<boolean>
deleteToken(userId, accountId) // Promise<void>
getAuthenticatedClient(userId, accountId) // Promise<OAuth2Client>
```

`getAuthenticatedClient` registers a `'tokens'` event listener on the
`googleapis` client so any auto-refresh writes the rotated credentials back
to Mongo. The listener calls `saveToken` async with `.catch` logging — a
failed persist is logged, never thrown, since the in-memory client is still
usable for the current request.

### Outlook (`src/email/outlook-oauth.ts`)

```ts
loadOutlookToken(userId, accountId)   // Promise<OutlookToken | null>
saveOutlookToken(userId, accountId, token)   // Promise<void>
hasOutlookToken(userId, accountId)    // Promise<boolean>
deleteOutlookToken(userId, accountId) // Promise<void>
refreshOutlookToken(userId, accountId)   // Promise<OutlookToken>
getValidAccessToken(userId, accountId)   // Promise<string>
```

`getValidAccessToken` proactively refreshes the access token if it is within
5 minutes of expiry; the refreshed token is persisted to Mongo before being
returned.

## Storage layer (`src/db/mongo.ts`)

The two provider modules go through a shared low-level layer:

```ts
loadOAuthTokenDoc(userId, accountId)    // Promise<OAuthTokenDoc | null>
saveOAuthTokenDoc(userId, accountId, provider, fields)  // upsert; sets updatedAt
hasOAuthTokenDoc(userId, accountId)     // Promise<boolean>
deleteOAuthTokenDoc(userId, accountId)  // Promise<void>
```

`saveOAuthTokenDoc` uses `$set` upserts so a refresh round-trip can rewrite
only the fields it changed without clobbering identity metadata.

## Migration

There is no migration. The on-disk tokens that existed before this change
were already useless on Cloud Run (per-instance, gone on next cold start),
so the only thing affected is local development setups that had tokens
written to `./tokens/`. Those need to be re-authorized once after pulling
this change.

The frontend already handles this via the existing reauth banner:

```js
// public/app.js
if (resp.status === 401 && data.error === 'reauth_required') { ... }
```

The first request after deploy will return 401 → user clicks reconnect →
new token lands in `oauth_tokens` and survives every subsequent instance
change.

## What did not move

- **Session cookies** (`express-session` + `connect-mongo`) were already
  in MongoDB and are unchanged.
- **Account metadata** (`emailAccounts`, `users`) is unchanged.
- **Token health flags** (`needsReauth`, `lastRefreshAt`, `lastRefreshError`)
  remain on the `emailAccounts` document; they describe whether the *last
  refresh attempt* succeeded, which is orthogonal to whether a token row
  exists.
