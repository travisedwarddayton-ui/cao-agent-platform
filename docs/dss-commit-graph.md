# DSS Commit Graph — visual

_Generated 2026-05-13T16:19:07.535Z from `buildGraphForInspection()` in src/reconciliation/dss-commit-graph-inspect.ts._

```mermaid
%%{init: {'flowchart': {'curve': 'linear'}}}%%
graph TD;
	__start__([<p>__start__</p>]):::first
	run_gate(run_gate)
	diff_against_preview(diff_against_preview)
	record_audit_pending(record_audit_pending)
	navigate_to_form(navigate_to_form)
	snapshot_pre(snapshot_pre)
	type_deposit(type_deposit)
	vision_approve(vision_approve)
	verify_grid(verify_grid)
	snapshot_post(snapshot_post)
	assert_invariants(assert_invariants)
	auto_unapprove(auto_unapprove)
	complete_audit(complete_audit)
	__end__([<p>__end__</p>]):::last
	__start__ --> run_gate;
	auto_unapprove --> complete_audit;
	complete_audit --> __end__;
	run_gate -.-> diff_against_preview;
	run_gate -.-> complete_audit;
	diff_against_preview -.-> record_audit_pending;
	diff_against_preview -.-> complete_audit;
	record_audit_pending -.-> navigate_to_form;
	record_audit_pending -.-> complete_audit;
	navigate_to_form -.-> snapshot_pre;
	navigate_to_form -.-> complete_audit;
	snapshot_pre -.-> type_deposit;
	snapshot_pre -.-> complete_audit;
	type_deposit -.-> vision_approve;
	type_deposit -.-> complete_audit;
	vision_approve -.-> verify_grid;
	vision_approve -.-> complete_audit;
	verify_grid -.-> complete_audit;
	verify_grid -.-> snapshot_post;
	verify_grid -.-> auto_unapprove;
	snapshot_post -.-> assert_invariants;
	snapshot_post -.-> complete_audit;
	assert_invariants -.-> complete_audit;
	assert_invariants -.-> auto_unapprove;
	classDef default fill:#f2f0ff,line-height:1.2;
	classDef first fill-opacity:0;
	classDef last fill:#bfb6fc;
```

## Node responsibilities

| Node | Kind | What it does | Sets `outcome` if… |
|---|---|---|---|
| `run_gate`              | Precondition | Pure-check: isApprovable? Toast↔R365 net match, journal balanced, expected-cash agreement, etc. | gate refuses |
| `diff_against_preview`  | Drift check  | When a preview bundle exists, diffs current commit-time diagnostics against the preview snapshot. | any field drifted |
| `record_audit_pending`  | Audit open   | Inserts the pending dss_approval_attempts row. | Mongo insert failed |
| `navigate_to_form`      | Page setup   | Playwright goto + iframe wait + dismiss blocking modals. | iframe absent |
| `snapshot_pre`          | **QUALITY GATE** | Captures grid row + full journal line list BEFORE any mutation. | snapshot fetch failed |
| `type_deposit`          | Mutate       | Vision agent types the expected deposit into the Deposit 1 Total field. | vision step failed |
| `vision_approve`        | Mutate       | Vision agent clicks Approve. Fires Kendo dirty-check → journal Save handler. | vision step failed |
| `verify_grid`           | Grid check   | Polls grid until Approved settles + checks strict-zero (totalDeposit ≈ typed; overShort ≈ 0). | status didn't flip |
| `snapshot_post`         | **QUALITY GATE** | Captures grid + journal AFTER the change. | snapshot fetch failed |
| `assert_invariants`     | **QUALITY GATE** | Pure: runs B1+B2+B3+C1+C2+C3+C4 over (pre, post, typedAmount). Routes to complete_audit on pass, auto_unapprove on any violation. | all invariants hold (saved) |
| `auto_unapprove`        | Recovery     | probeUnapprove walks the row back. Books restored to pre-commit state. | always sets failed |
| `complete_audit`        | Terminal     | Persists outcome to dss_approval_attempts with reasonCode + error message. | never (terminal) |

## Invariants enforced by `assert_invariants`

**Balance:**
- **B1** — `journal_before` balanced (`debit ≈ credit`, half-cent ε)
- **B2** — `journal_after` balanced
- **B3** — `Δdebit ≈ Δcredit` (the change itself was balanced — preserves double-entry)

**Consistency:**
- **C1** — `grid_after.status == "Approved"`
- **C2** — `grid_after.totalDeposit ≈ typedAmount`
- **C3** — `grid_after.overShort ≈ 0` (strict-zero, no tolerance band)
- **C4** — `journal_after` has a debit-side line `≈ typedAmount` on a **deposit-meaning** account (e.g. `14200 Undeposited Funds`), NOT on a shortage-meaning account (`47000 Tills Overage/Shortage`). The structural defense against phantom-shortage signatures.

## How to view

- VSCode/Cursor: open `dss-commit-graph.md` with a Markdown preview that supports Mermaid.
- Web: paste `dss-commit-graph.mmd` into <https://mermaid.live/>.
- Terminal: install `mermaid-cli` (`mmdc -i ... -o ...png`) or use the `.mmd` directly.