# Forensic: Islamorada deposit not recorded — 4/30, 5/2, 5/4 (2026)

**Date of analysis:** 2026-05-13
**Reporter quote:** "I reviewed 5/4 5/2 and 4/30 From Isla Morada and we still have the same issue. No deposit is being recorded"
**Status:** Code-and-memory grounded; **production evidence still required** to converge on a single root cause.

This is a structured forensic, not a guess. Each hypothesis is rated by prior probability + the specific evidence needed to confirm or eliminate it. The goal is to make the next investigation step deterministic instead of speculative.

---

## §1 What "no deposit is being recorded" can actually mean

The phrase is ambiguous and the disambiguation changes the whole hypothesis space. Three distinct failure modes, each with a different signature in the system:

| Symptom class | What the user sees | What it implies |
|---|---|---|
| **(A) Approval gate refuses** | DSS row stays "In Progress" / "Saved", `totalDeposit` either blank or unchanged | Pipeline ran, gate refused (strict-zero violation, expected-cash disagreement, coherence variance). Books unchanged. |
| **(B) Approved but deposit-line missing in journal** | DSS row = Approved, `totalDeposit` = $X, BUT R365 Journal Entries tab shows no `Deposit 1` line OR shows it at $0 | The 5/9 Bird Road regression — backend-PUT path. **Should not happen post-5/9 refactor**; if it does, regression. |
| **(C) Approved and journal-line present, but bank doesn't reconcile** | DSS approved, deposit typed, but the actual bank deposit (ATH Móvil / merchant credit) doesn't match the typed amount | Operational, not code. Store-level cash-handling problem. |

**This forensic cannot proceed without classifying which one** the reporter means. The most likely is (A) given Islamorada's chronic profile (project memory: `project_cao_islamorada_chronic.md`), but the reporter saying "still the same issue" after the 5/9 refactor is a yellow flag for (B).

---

## §2 Timeline context — why these three dates matter

| Date | Position relative to known fixes |
|---|---|
| **2026-04-30** | Pre-refactor. If the row was approved before 5/9, it ran through the **backend-PUT path** that produced phantom shortages on Bird Road 5/7, Hollywood/Quail Roost 4/22. High prior on symptom (B). |
| **2026-05-02** | Pre-refactor. Same. |
| **2026-05-04** | Pre-refactor. Same. |
| **(2026-05-09)** | DSS commit-path refactored onto LangGraph (`src/reconciliation/dss-commit-graph.ts`). Vision-typing restored as the only approval path. Backend-PUT functions deleted. Auto-unapprove on strict-zero violation. |

**Critical implication:** the refactor **does not retroactively re-process rows approved before 5/9**. If those Islamorada rows landed in R365 with the backend-PUT bug, they will still show the phantom-shortage / missing-deposit state today. They need explicit remediation.

---

## §3 Hypothesis space

Each hypothesis has: rough prior probability • evidence that would confirm • evidence that would eliminate.

### H1 — Rows ran pre-5/9 via backend-PUT; approved with $0 / wrong deposit; never re-processed since
**Prior: ~45%.** Highest. Matches the dates (all pre-refactor), matches the reporter's "still the same issue" (the 5/9 fix doesn't retroact), matches the Bird Road 5/7 / Quail Roost 4/22 pattern.
- **Confirms:** R365 grid shows Approved + `totalDeposit` either $0 or a value that doesn't match Toast `fullDayDeposit`. Journal Entries tab missing `Deposit 1` line OR line is $0.
- **Eliminates:** R365 shows Approved + `totalDeposit` matches Toast within 1¢ + journal line present + non-zero.

### H2 — Rows never got approved at all; stuck "In Progress" with backlog
**Prior: ~25%.** Matches Islamorada's documented chronic profile (`project_cao_islamorada_chronic.md` — "many DSS rows fail strict-zero coherence"). Reporter might be saying "no deposit recorded" because the row never closed.
- **Confirms:** R365 grid shows status ≠ Approved on these dates. `totalDeposit` blank.
- **Eliminates:** Status = Approved.

### H3 — Approved post-5/9, but `expected_cash_disagreement` gate refused to type
**Prior: ~10%.** Pre-typing predictor catches Islamorada-style Toast vs R365 implied-cash mismatch (documented in `approval-gates.ts:75` Carlos walkthrough 4/3/2026 — $4.24 disagreement on Islamorada Friday). Pipeline refused to type; row stays in pre-approval state.
- **Confirms:** Audit collection has `reasonCode='expected_cash_disagreement'` for the row + the predicted disagreement amount.
- **Eliminates:** No audit row exists with that reasonCode for these dates.

### H4 — Approved post-5/9, typing happened, but `verify_grid` post-state showed strict-zero violation → `auto_unapprove` walked it back
**Prior: ~10%.** The 5/9 refactor's safety rail: if typing didn't propagate to journal OR `overShort` ≠ 0 after click, the row gets unapproved. Net effect: row returns to "Not Approved" with no deposit, even though the agent did everything correctly.
- **Confirms:** Audit row with `reasonCode='phantom_shortage_unapproved'` and a `violationDetail` field.
- **Eliminates:** No such audit row.

### H5 — Rows missing from R365 entirely (broken_form / no_dss_row)
**Prior: ~5%.** Reporter implies they reviewed rows so this is low. But possible: the R365 row for those dates was never created by the morning sync.
- **Confirms:** `fetchDSSStatusMap` for that date returns no row matching "Islamorada".
- **Eliminates:** Row exists in the grid.

### H6 — Toast data missing → gate fired `no_toast_data`
**Prior: ~3%.** Pipeline aborts before any typing.
- **Confirms:** Audit row with `reasonCode='no_toast_data'`.
- **Eliminates:** Audit shows the Toast diagnostics populated.

### H7 — Coherence variance refused on Toast self-coherence
**Prior: ~2%.** `coherence_variance` gate refused because Toast's own books don't tie (collected ≠ billed > tolerance).
- **Confirms:** Audit row with `reasonCode='coherence_variance'`.
- **Eliminates:** Audit row passed coherence.

---

## §4 Evidence needed to converge (in priority order)

These five queries fully classify the symptom and pick a winning hypothesis. They MUST be run before any remediation:

### E1 — R365 grid state on each date
For each of `{2026-04-30, 2026-05-02, 2026-05-04}` × `Islamorada`, capture:
- `approvalStatus`
- `totalDeposit`
- `overShort`
- `transactionId` (null = R365 nulled it as defensive measure per memory `feedback_cao_no_backend_put_approve.md`)

Method: `scripts/dump-r365-form.ts` per date, or one-shot via `fetchDSSStatusMap`.

### E2 — Journal Entry state on each date
For each row above where `approvalStatus = Approved`:
- Does the Journal Entries tab contain a `Deposit 1` line?
- What's its debit amount?
- Does `debit = totalDeposit` to the cent?

If approved but no `Deposit 1` line OR line ≠ totalDeposit → **definitive H1 confirmation** (phantom shortage from backend-PUT).

Method: `checkJournalEntryDirect(page, formUrl)` from `dss-workflow.ts:1804`.

### E3 — Audit collection rows for each date
```javascript
db.dss_approval_attempts.find({
  date: { $in: ['2026-04-30', '2026-05-02', '2026-05-04'] },
  location: 'Islamorada',
}).sort({ startedAt: 1 });
```

Each result row has `reasonCode`, `errorMessage`, `startedAt`, `completedAt`. Read every attempt — including failures — to see what the pipeline tried.

### E4 — Toast vs R365 expected-cash on each date
For each row, compute:
- Toast `fullDayDeposit = fullDayCashPayments + entryAdjustments`
- R365 `r365OverShort` from the grid
- The pre-type predicted post-overShort

If Toast and R365 disagree on what cash should be there, that's the source signal — and if H3 holds, the gate correctly refused to type.

Method: pull both via the existing diagnostic in `approval-gates.ts`.

### E5 — Bank statement reconciliation (operational, only if H1-H7 all fail)
Did the ATH Móvil / merchant bank deposit actually land? If the cash never made it to the bank, no amount of typing fixes "no deposit recorded" — because operationally there was no deposit.

Method: store-level — bank statement review with whoever runs Islamorada deposits.

---

## §5 Most-supported hypothesis given priors

**H1 (pre-5/9 backend-PUT phantom shortage, never retroactively fixed)** wins on combined priors:

1. All three dates are pre-refactor → exposed to the bug
2. Islamorada has the chronic profile + Carlos already flagged Islamorada specifically in the 4/9 walkthrough
3. Reporter says "still the same issue" — the *same issue* implies same diagnosis as the original Bird Road 5/7 report, which was the backend-PUT phantom shortage
4. The 5/9 refactor explicitly didn't retroact

If E1 + E2 show `Approved + missing or wrong Deposit 1 line`, that's confirmation to ~95% confidence.

---

## §6 Remediation paths (only after evidence)

**Do NOT execute any of these before E1-E4 are run.** Per `feedback_cao_no_backend_put_approve.md` and `feedback_destructive_actions.md`.

### R1 — H1 confirmed: legacy phantom-shortage cleanup
For each row:
1. **Unapprove** the row in R365 via the existing `probeUnapprove(date, location)` path.
2. **Re-run** through the new `runDSSCommitGraph` — this will vision-type the deposit fresh, click Approve, verify grid, and either pass strict-zero or auto-unapprove cleanly.
3. **Verify** the journal `Deposit 1` line is now present and equal to `totalDeposit`.

Risk: Low. The new graph is the canonical path. Reversible — auto_unapprove returns the row to pre-commit state if anything's off.

### R2 — H2 confirmed: chronic backlog
The store-level cash-handling problem can't be fixed by code. Surface honestly to the reporter:
> "These rows never met the strict-zero gate (totalDeposit, paidouts, or overShort don't tie). This is the documented Islamorada operational pattern, not a pipeline bug. Per `project_cao_islamorada_chronic.md`, the path forward is per-row store-level review with the manager — not retry."

### R3 — H3 confirmed: expected-cash disagreement
Surface the Toast-vs-R365 cash discrepancy to the reporter with both numbers and the variance. The gate did its job — the row legitimately should not be auto-approved because the books don't tie. Operational follow-up at the store.

### R4 — H4 confirmed: strict-zero post-state violation
Same as R3 — the system correctly caught a variance and walked the approval back. Books are unchanged. Reporter needs to know the agent didn't fail; the cash handling did.

### R5 — H5/H6/H7
Re-run ingest for the date. Most likely a Toast or R365 sync window issue. Low risk.

---

## §7 What to tell the reporter (template — fill in after E1-E4)

> Hi [name], looking into Islamorada 4/30, 5/2, 5/4 now. Two things up front:
>
> 1. **All three dates are before our 2026-05-09 fix** for the phantom-shortage bug (the one Bird Road hit on 5/7). The fix doesn't automatically re-process older rows — so if these were approved via the old path, they may have the same problem the fix addressed.
>
> 2. **Islamorada has a known chronic profile** of cash-handling issues — many rows historically fail the strict-zero check independent of any code bug. So this could be either category and the diagnosis matters for what we do next.
>
> Pulling the R365 + audit data for each row now. I'll come back within [N] hours with: status of each row, whether the journal Deposit line is missing, and the concrete remediation path. **Important:** please don't manually approve these rows from R365 in the meantime — if it's the old phantom-shortage bug, an unapprove + re-run through the new pipeline is the safe path, and a manual approve makes that harder.

---

## §8 Open questions for Travis

Before I act:

1. **Want me to run E1-E4 now?** I'd need GCP / Cloud Run access to the audit Mongo + a Playwright session into R365. If you have a way to run the existing `scripts/islamorada-prod-bulk.ts` against just these three dates, that's the cleanest path.
2. **Who's the reporter?** That changes the tone of the response in §7 — if it's Carlos (the operator who's seen the prior fix), the framing is "you know exactly what this might be"; if it's a store-level person, it needs more context.
3. **Bulk recovery cadence:** if H1 is confirmed on these three, how many other pre-5/9 Islamorada rows are likely also stuck? Worth a backlog scan with `scripts/islamorada-backlog.ts`.
4. **Anything in the reporter's full message I'm missing?** You showed me one line. Were there screenshots, other dates, other locations?
