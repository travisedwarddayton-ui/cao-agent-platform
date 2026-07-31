// Component: login → deposit-source binding decision.
//
// Pure function. No I/O. No state. Fully testable in isolation, in the same
// shape as ./source-router.ts, and for the same reason: this decides what the
// money path reads, so it must be readable and testable without a database.
//
// WHY THIS EXISTS (2026-07-31)
// ───────────────────────────
// Since the one-step login (src/auth/login-graph.ts) a successful sign-in
// already carries the full Gmail scopes and persists a real refresh token. So
// the credential the deposit poller needs can arrive through the front door,
// and until now nothing noticed. The consequence, measured:
//
//   • 2026-07-28 20:49Z the deposit mailbox grant died (invalid_grant) and was
//     never restored. oauth_tokens for accounting@wininpr.com was last written
//     at 20:48:06Z and not once since.
//   • 2026-07-31 12:44Z a reconnect bound `winin_deposit_source` to a personal
//     Gmail instead, because the connect flow binds whatever account the
//     session happens to be on.
//   • The poller then read the wrong inbox and logged `sweep ok` with
//     quarantined=25 of fetched=25 every 180s. Three days, zero ingest.
//
// So: when someone signs into the app AS the deposit mailbox, connect it.
//
// WHAT THIS MUST NEVER DO
// ───────────────────────
// Bind the money path to whatever address happened to log in. That is the exact
// failure above, and doing it automatically would make it faster rather than
// rarer. Every path here is fail-closed: the default answer is "do not touch
// the deposit source", and a bind requires a positive, configured reason.

/** Reasons we WILL rebind. Both name the mailbox, never the person. */
export type BindReason =
  | 'designated_mailbox'    // the address that signed in is a configured deposit mailbox
  | 'heal_current_mailbox'  // no designation configured; the address that signed in IS the bound one
  | 'operator_intent';      // explicit "connect this as the deposit mailbox", nothing designated to contradict it

/** Reasons we WILL NOT rebind. Refusals are values, not silence. */
export type RefusalReason =
  | 'no_gmail_grant'        // login did not persist a full-scope Gmail token — nothing to bind
  | 'not_designated'        // a designation exists and this address is not in it
  | 'no_designation';       // nothing configured and this is not the bound mailbox — refuse to guess

export interface BindDecision {
  bind:   boolean;
  reason: BindReason | RefusalReason;
  /** Operator-facing sentence. Goes to the log line either way, so a refusal
   *  explains itself without a code read. */
  detail: string;
}

export interface BindInputs {
  /** The address that just completed login, as Google reported it. */
  loginEmail: string;
  /** Did the login actually write a full-scope Gmail token? (login-graph's
   *  persist_gmail_token branch.) An identity-only grant can never bind. */
  persisted: boolean;
  /** Address currently on `winin_deposit_source`, or null when unbound. */
  currentAddress: string | null;
  /** Configured deposit mailboxes, already normalized. */
  designated: string[];
  /** True when the operator explicitly asked for THIS mailbox to become the
   *  deposit source — the winin connect flow (`state=add:<userId>:winin`),
   *  where choosing the mailbox IS the point of the click.
   *
   *  A login is incidental: someone signs in to use the app and the deposit
   *  binding is a side effect, so it must be earned. A connect is deliberate,
   *  so with nothing designated we honour it rather than deadlocking first-time
   *  setup. A designation, where one exists, still overrules the click — that is
   *  the half that stops a mis-picked Google account from taking the money path,
   *  which is exactly what happened on 2026-07-31 12:44Z through this very flow. */
  explicitIntent?: boolean;
}

/** Lowercase + trim. Deliberately nothing cleverer: no Gmail dot-folding, no
 *  plus-address stripping. Two addresses that differ by a dot are two addresses
 *  as far as the money path is concerned. */
export function normalizeAddress(address: string | null | undefined): string {
  return String(address ?? '').trim().toLowerCase();
}

/** Read the configured deposit mailboxes from the environment.
 *
 *  `WININ_DEPOSIT_MAILBOX` is a comma-separated allowlist of addresses that are
 *  permitted to become the deposit source by signing in. Empty or unset means
 *  no address can claim the money path through login, which is the safe default
 *  for every deployment that has not thought about it yet.
 *
 *  Generalisation note: this is config, not a Winin literal. Any tenant sets
 *  their own mailbox; nothing here knows what wininpr.com is. */
export function readDesignatedMailboxes(env: NodeJS.ProcessEnv = process.env): string[] {
  return String(env.WININ_DEPOSIT_MAILBOX ?? '')
    .split(',')
    .map(normalizeAddress)
    .filter(Boolean);
}

/** Pure decision. Never throws. Always returns a verdict with a reason. */
export function decideDepositSourceBinding(input: BindInputs): BindDecision {
  const login      = normalizeAddress(input.loginEmail);
  const current    = normalizeAddress(input.currentAddress);
  const designated = input.designated.map(normalizeAddress).filter(Boolean);

  // Gate 1 — a binding is only as good as the token behind it. login-graph
  // routes identity-only grants to skip_gmail_persist and writes nothing to
  // oauth_tokens; binding the source to an account with no readable token would
  // produce a green UI over a dead poller, which is the failure mode this whole
  // incident is about.
  if (!input.persisted) {
    return {
      bind: false,
      reason: 'no_gmail_grant',
      detail: `login as ${login || '(unknown)'} carried no full-scope Gmail token — deposit source untouched`,
    };
  }

  // Gate 2 — when a designation exists it is authoritative, in BOTH directions.
  // It permits the designated mailbox to take over a wrong binding, and it
  // forbids anyone else from taking over a right one. The second half is the
  // half that matters: on 2026-07-31 the address that grabbed the money path
  // was a legitimate, fully-authorised user of this app. Authorisation to use
  // the platform is not authorisation to become the deposit mailbox.
  if (designated.length > 0) {
    if (designated.includes(login)) {
      return {
        bind: true,
        reason: 'designated_mailbox',
        detail: `${login} is a designated deposit mailbox — connecting it as the deposit source`,
      };
    }
    return {
      bind: false,
      reason: 'not_designated',
      detail: `${login} is not a designated deposit mailbox (WININ_DEPOSIT_MAILBOX) — deposit source untouched`,
    };
  }

  // Gate 3 — nothing configured. We will still self-heal a reauth, because
  // re-stamping the SAME address cannot change which inbox the money path
  // reads; it only refreshes which user/account owns the token after a
  // re-consent. That is the case where the grant died and the operator signed
  // back in as the same mailbox.
  if (current && login === current) {
    return {
      bind: true,
      reason: 'heal_current_mailbox',
      detail: `${login} is already the deposit source — refreshing the binding after re-consent`,
    };
  }

  // Gate 4 — an explicit connect, with nothing designated to contradict it, is
  // the operator naming the mailbox by hand. Honour it; refusing here would
  // leave a fresh deployment with no way to ever set a deposit source.
  if (input.explicitIntent) {
    return {
      bind: true,
      reason: 'operator_intent',
      detail: `${login} was connected explicitly as the deposit mailbox and nothing is designated to override that`,
    };
  }

  // Anything else with no designation is a guess, and this is not a thing to
  // guess at.
  return {
    bind: false,
    reason: 'no_designation',
    detail: current
      ? `${login} is not the bound deposit source (${current}) and WININ_DEPOSIT_MAILBOX is unset — deposit source untouched`
      : `no deposit source is bound and WININ_DEPOSIT_MAILBOX is unset — refusing to adopt ${login} automatically`,
  };
}

/** True when the stored binding already names this exact user+account+address.
 *  Used to keep the bind idempotent: repeat logins by the deposit mailbox must
 *  not churn `setAt` or emit a "rebound" line every time someone signs in. */
export function bindingIsCurrent(
  current: { userId: string; accountId: string; address: string } | null,
  next:    { userId: string; accountId: string; address: string },
): boolean {
  if (!current) return false;
  return current.userId === next.userId
      && current.accountId === next.accountId
      && normalizeAddress(current.address) === normalizeAddress(next.address);
}
