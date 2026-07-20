# Decision Record

Architecture decisions with the reasoning behind them. Newest first. Each entry:
**what** changed, **why**, and **consequences / open items**.

---

## 2026-07-20 — Agent brain rebuilt as a LangGraph (`plan → gather → synthesize → verify`)

**What.** Replaced the hand-rolled Anthropic tool-loop (`src/agents/loop.ts`,
`while (turns < MAX_TOOL_TURNS)`) with a real `StateGraph`
(`src/agents/agent-graph.ts`), matching the pattern the rest of the repo already
uses. One planner call selects the **minimal** tools; one parallel gather; a
tool-free synthesis that always answers. `/api/chat` and `/api/chat/stream` route
through it for every data-bearing agent.

**Why.** The loop let the model pick tools freely; three prompt layers forced
"fire 6 tools in parallel on the first message," so a simple question (`what sells
best?`) called 9 tools, blew the local model's context window (20k+ tokens), and
sometimes ran out of turns before ever synthesizing → "tools ran, no answer."
The loop was also the only part of the app NOT on LangGraph.

**Consequences.** 1 tool instead of 9; ~2–4s instead of 30–90s; works the same on
local Qwen or Claude (planning is JSON, execution is code, synthesis is plain
text — it never depends on the model's native tool-calling). `loop.ts` is now
superseded (kept only for the `StreamEvent` type).

## 2026-07-20 — Universal anti-fabrication (grounding) layer

**What.** Added `src/agents/grounding.ts` + two graph nodes: `assess_coverage`
(the planner declares what no tool can answer → honest `decline` instead of
guessing) and `verify` (every `$`/`%`/count in the answer must trace to a tool
result or a permitted sum/diff/ratio derivation; ungrounded claims trigger a
constrained regenerate; an LLM faithfulness judge covers entities/RAG for the
semantic agents).

**Why.** A "drink + croqueta combos" question returned a fabricated **42%**
cross-sell rate (real: 14%). Root cause: grounding was *advisory* (prose) with a
crude `toolsCalledCount === 0` gate — the architecture assumed "a tool was called
⇒ grounded," which breaks when the retrieved data is orthogonal to the question.

**Consequences.** Fabrication is now caught **structurally**, content-agnostic, so
every agent inherits it. Defense-in-depth: coverage *prevents*, verify *catches*.
Deterministic numeric check proven (flags `42%`/`31,702`, passes grounded + real
derivations).

## 2026-07-20 — New grounded tools: `get_item_sales`, `get_item_copurchase`

**What.** `get_item_sales` — exact chain-wide total for one named item, **no
limit** (word-order + plural match, sums variants). `get_item_copurchase` — real
basket overlap from the order→item graph.

**Why.** "How many croquetas?" was using `get_top_items` with a top-N limit (could
drop the item); "combos" had no co-purchase tool at all → the model invented
rates. These make those questions *grounded capabilities*, not special cases.

## 2026-07-20 — CAO data → LanceDB tenant database in the Deathstar-Lakehouse

**What.** Built `/mnt/projects/Deathstar-Lakehouse/lance/CAO/` (`etl/cao_build.py`)
— 12 tables across analytical / memory / money-SoR zones, **`tenant_id`
non-nullable as the first column of every table** (enforced: a null-tenant insert
is rejected). Seeded tenant `cao` with `link = cao.realtimedata.ai`.

**Why.** Neo4j's graph was never traversed — orders are star-schema facts queried
by aggregation; R365 was duplicated across Neo4j+Mongo; community Mongo has no
`$vectorSearch` (which is why vectors were stuck in Neo4j). LanceDB is one
embedded columnar+vector store that does facts + vectors + memory, and — corrected
mid-session — **is transactional** (ACID/MVCC/optimistic-concurrency), so the
Winin deposit ledger maps onto it (CAS-on-status + idempotency-key + append-only
audit). Multi-tenant by construction: **the next customer is a new `tenant_id` +
their own login link, never a schema change.**

**Decisions within.** Use the lakehouse *pattern* but a **dedicated CAO namespace**
(not the personal hivemind lake) — client money/PII gets its own isolated store;
productionization graduates it to its own bucket/IAM. Keep an analytical zone vs a
transactional system-of-record zone. Migration is cheap because the agent graph
isolates data access behind tools — only tool internals change.

**Open.** ETL backfill from Neo4j/Mongo (stamp `tenant_id='cao'`) then point tools
at Lance. Phase-0 spike on the deposit-ledger concurrency before moving money.

## 2026-07-20 — OAuth: split login from Gmail scopes

**What.** Login now requests only `email`+`profile` (non-sensitive). Gmail
(`readonly/modify/send`, restricted) moved to a separate opt-in "Connect inbox".

**Why.** Bundling restricted Gmail scopes into login tripped Google's "Something
went wrong" wall on the unverified app — nobody could sign in. Restricted-scope
verification should never block *login*.

**Consequences.** Login works for anyone, no verification. Email features require
the inbox-connect (which still needs the restricted scopes → test-user or
verification). Also switched redirect URIs to `https://cao.realtimedata.ai/...`
and set `trust proxy` (behind the Cloudflare tunnel).

## 2026-07-20 — Clean chat on login (persist, don't display)

**What.** Removed the three `restoreConversation()` calls on agent open. Every
login starts with an empty chat; in-session agent-switching still keeps the
current chat via the in-memory cache.

**Why.** Users want a clean slate each session, not last time's thread.

**Consequences.** Turns are still persisted server-side (`appendConversationTurn` /
`appendTurn`) for later analysis — just not shown.

## 2026-07-20 — Light theme

**What.** Added a light theme (toggle in the topbar). Variable-ized the hardcoded
colors — `style.css` white/black overlays and ~141 inline colors in `app.js`
dashboards — into theme tokens; dark mode stays byte-identical.

**Why / consequence.** The app was dark-only with colors hardcoded inline (CSS
can't reach inline styles) and on the Chart.js `<canvas>` (which can't read CSS
variables at all). So: inline dashboard colors flip via variables; **chart cards
stay dark** in light mode (the one place CSS can't retheme the canvas text).

## 2026-07-20 — Local-LLM serving fixes (supporting the above)

vLLM `hermes` tool parser (systemd drop-in) + 24K context; a LiteLLM
Anthropic-compat proxy on `:8210` with a **dedup shim** in front (LiteLLM emits
`message_start` twice, breaking the SDK stream); all systemd-enabled for reboot.
Note: the LangGraph rebuild made the local model *viable* for the agents, but a
single 24 GB 4090 remains context-bound for the heaviest multi-tool queries —
Claude stays the fallback for those.
