# CAO as an MCP server

Lets Claude call the CAO warehouse directly, so you can follow a thread instead
of asking one question at a time.

The agent graph answers in one shot — plan, gather, answer — which is right for
WhatsApp, where the operator wants a number and a chart. It is wrong for
exploration, where the next question depends on the last answer. MCP inverts the
loop: Claude drives CAO's tools and decides what to ask next.

This is a second front door onto `executeTool`, not a second implementation.
Same tools, same grounding, same deterministic layer.

## Transport

**stdio** — the client runs this as a subprocess, so it is reachable only by
whoever can already run processes on this box. Nothing is exposed to the
internet and no OAuth is needed.

A remote transport for claude.ai is a swap on this same surface. Worth doing
once the tool surface has proven itself in real use; it additionally needs
OAuth (claude.ai connects from **Anthropic's servers**, not your browser, so the
endpoint must be publicly reachable) and an audit trail.

## What it exposes

An **allowlist by group**, never a denylist. A tool added to `tools.ts` next
month is unreachable from MCP until someone classifies it on purpose — and a
test fails until they do.

| Group | Default | Contents |
|-------|---------|----------|
| `business` | **on** | Toast, R365, reconciliation, cash rules, data quality — 18 tools |
| `compliance` | off | Regulatory calendar and sources |
| `uber` | off | Uber Eats reconciliation ledger |
| `staff` | off | **Named employees**: shifts, wages, who is on the clock |
| `sportsbook` | off | **Named customers** and deposits (PII, different client) |
| `email` | off | The operator's own mailbox |
| `memory` | off | Past chat transcripts |

All 39 tools are read-shaped, so "read-only" would admit everything and protect
nothing. The distinction that matters is what the rows **contain**: business
aggregates are numbers about a company; employee shifts, sportsbook deposits and
a mailbox are personal data about named people, and none of it is needed to
answer "how did Coral Way do last week".

Enable a group with `MCP_ENABLE_<GROUP>=true`. Only the literal string `true`
counts — `1`, `yes` and `TRUE` are all off, deliberately.

The allowlist is enforced on the **call**, not just the listing, so a client that
never listed (or remembers a tool from a wider configuration) still cannot reach
it.

## Run it

```bash
npm run build
npm run mcp          # speaks MCP on stdin/stdout; logs go to stderr
```

### Claude Code

```bash
claude mcp add cao -- node /mnt/projects/dev/cao-agent-platform/dist/mcp/server.js
```

### Claude Desktop

`claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "cao": {
      "command": "node",
      "args": ["/mnt/projects/dev/cao-agent-platform/dist/mcp/server.js"],
      "env": {
        "NEO4J_URI": "bolt://localhost:7688",
        "NEO4J_USER": "neo4j",
        "NEO4J_PASSWORD": "…",
        "MONGO_URI": "mongodb://cao:…@localhost:27018/cao_platform?authSource=admin",
        "MCP_USER_ID": "…"
      }
    }
  }
}
```

The database ports are the **host-published** ones (27018, 7688), not the
in-container ones — this process runs on the host, not in the compose network.

`MCP_USER_ID` is the CAO user these calls run as; `executeTool` scopes the
per-user tools on it. stdio has no session to derive it from. Leave it unset and
those tools fail on their own rather than being handed a default that reads
someone else's data.

## Notes

Results go back as JSON, not prose: the client is a model that will do its own
reading, and summarising here would discard the detail it asked for. Neo4j
64-bit integers are flattened first — passed through raw, a count of 3,417
arrives as `{"low":3417,"high":0}` and gets read as a range, which is exactly
what happened on the WhatsApp path before it was fixed there.

Logging goes to **stderr only**. stdout carries the protocol and anything else
written there corrupts the stream.
