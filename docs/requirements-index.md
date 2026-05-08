# Requirements index — source materials and what was extracted from each

This is the durable map of every source artefact we've used to derive
requirements for the CAO Agent Platform, what was extracted from each,
and where the resulting requirements / decisions / tests live in the
codebase. New source materials append to this index; nothing is ever
removed (older sources are evidence even when superseded).

## 1. Source materials catalogue

| Source | Type | Local path | Status | Notes |
|-|-|-|-|-|
| 2026-04-22 Zoom — Carlos Winin walkthrough | video+audio (18:28) | `~/Documents/Zoom/2026-04-22 15.19.31 Travis Dayton's Zoom Meeting/video1909740474.mp4` | ✅ fully processed | 233-line transcript, 37 frames at 1/30s, 14 decisions catalogued, 9 gaps closed |
| 2026-04-22 Zoom — separate audio export | audio (18:28) | `~/Documents/Zoom/.../audio1909740474.m4a` | duplicate of above | Same content as video's audio track — Zoom dual-exports |
| Bakery R365/Toast walkthrough | video+silent (4:00) | `~/Downloads/Recording r365 toast daily sales summary .mp4` | ✅ frames-only | Screen recording with no narration — whisper returns null. Frames yielded the bakery deposit-write workflow |
| Bookkeeper screenshot — DSS Deposit blank | image | `~/Desktop/Screenshot 2026-05-08 at 4.39.16 PM.png` | ✅ inline analysis | Source of the Deposit1=$0 / Over/Short=−$507 bug observation |

**Apple Voice Memos**: searched `~/Library/Application Support/com.apple.voicememos/`, `~/Library/Group Containers/group.com.apple.VoiceMemos.shared/`, and `~/Library/Mobile Documents/`. No `.m4a` files found in any standard Voice Memos location. macOS sandbox prevents reading the Voice Memos app's container without Full Disk Access. **Status: no voice memos available to me right now.**

**Apple Notes**: container at `~/Library/Group Containers/group.com.apple.notes/` is permission-denied for Terminal-launched processes. iCloud sync folder at `~/Library/Mobile Documents/com~apple~notes/Documents` is empty (notes are stored in CoreData SQLite under the protected container). **Status: no notes available to me right now.**

## 2. Extraction pipeline (reproducible)

```sh
# A. Frames from a video (1 every N seconds, 1280px width, JPEG q5)
ffmpeg -i "<video>" -vf "fps=1/30,scale=1280:-1" -q:v 5 /tmp/<topic>-frames/frame_%03d.jpg -y

# B. Audio extract for whisper
ffmpeg -i "<video>" -vn -ac 1 -ar 16000 -c:a pcm_s16le /tmp/<topic>-audio/audio.wav -y

# C. Transcribe (base.en is fast enough for 18-minute meetings; medium.en for accuracy)
whisper /tmp/<topic>-audio/audio.wav --model base.en --output_format all --language en --output_dir /tmp/<topic>-audio/

# Outputs:
#   audio.txt         — plain transcript (line per segment)
#   audio.srt / .vtt  — timestamped (use to map quotes → frames)
#   audio.json        — token-level timestamps
#   audio.tsv         — segment table
```

Memory entry `reference_zoom_recording_pipeline.md` documents this for future
sessions.

## 3. Requirements derived per source

### Source: 2026-04-22 Zoom (Carlos Winin walkthrough)

| Requirement / decision | Where captured | Status |
|-|-|-|
| Citrix-only access channel | D-001 in `docs/sportsbook/decisions-from-2026-04-22-zoom.md` | ✅ implemented |
| Three credential sets (gateway / IWCS / Gmail) | D-002 | ✅ implemented + G-1 separation added |
| Phone-as-key, name-verifies | D-003 | ✅ implemented |
| Adjust Balance dropdown literals | D-004 | ✅ pinned in `_build_deposit_goal` step (4b) |
| Reason field threading | D-005 | ✅ `deposit(note=...)` step (5b) |
| Post-deposit confirmation reply | D-006 | ✅ `src/winin/notify.ts` |
| FTDM voucher issuance | D-007 | ✅ `issue_voucher()` |
| Promo-code catalog | D-008 | ✅ structurally; entries pending production samples (G-3, deprioritised — refusal-on-unknown is the safe default) |
| Dedicated bot operator account | D-009 | ✅ config-driven |
| Bot Citrix gateway login | D-010 | ⏳ awaiting IT (operationally not blocking per user direction) |
| ATH-Móvil email format | D-013 | ✅ G-5 dual-format parser (Monto/Cantidad, Nombre/Desde) — 11 unit tests |

### Source: Bakery R365/Toast video (frames only)

| Requirement / decision | Where captured | Status |
|-|-|-|
| Manual workflow — DSS row → journal-line "Deposit 1 Amount" → Toast "Expected Deposit" → R365 Deposit tab → Save | `docs/reconciliation/design.md` | ✅ implemented as `writeDepositInPlace` |
| Strict-zero coherence as accounting policy | `docs/reconciliation/design.md` | ✅ `approval-gates.ts` |
| Two-pass integrity (preview snapshot + commit diff) | `docs/reconciliation/design.md` | ✅ `approve-via-vision.ts` |

### Source: bookkeeper screenshot (Deposit1=$0)

| Requirement / decision | Where captured | Status |
|-|-|-|
| Bot must populate Deposit1 BEFORE clicking Approve | `docs/reconciliation/design.md` "2026-05-08 deposit bug" | ✅ `writeDepositInPlace` wired in `approveViaVision` commit path |
| Two-journal accounting model captured | `docs/reconciliation/design.md` "Why coherence didn't catch it" | ✅ documented |
| `dm_OverShort = 0` is the trial-balance close signal | same | ✅ (companion gate criterion possible — see future work) |

## 4. Gaps surfaced post-implementation (gap-analysis-2026-05-08)

9 additional gaps not in the original design DB; all closed:

```
G-1 — Bot gateway credential separation        ✅ Config.gateway_user/pass
G-2 — Voucher Reason field                     ✅ issue_voucher(note=...)
G-3 — Promo catalog completeness               ✅ structural; deprioritised
G-4 — Operator-role startup guard              ✅ verify_operator_role + cache
G-5 — Email parser real-format handling        ✅ dual-format regex
G-6 — verify_customer compliance reads         ✅ wallet_compliance_block
G-7 — Bilingual confirmation reply             ✅ buildConfirmationBody({language})
G-8 — External reference field                 ✅ deposit(external_ref=...)
G-9 — Voucher Description fallback             ✅ goal text update
```

Plus an audit-found bug:

```
[voucher]-prefix status decision               ✅ src/winin/store.ts recordExecution
```

## 5. Test coverage map

| Source contract | Tests |
|-|-|
| Email parser (G-5 + legacy) | `tests/test_email_parser.py` (11) |
| Wallet compliance block (G-6) | `tests/test_compliance_check.py` (13) |
| Deposit goal (D-004 + D-005 + G-8) | `tests/test_deposit_goal.py` (17) |
| Voucher goal (D-007 + G-2 + G-9) | `tests/test_voucher_goal.py` (11) |
| Promo catalog (D-008 + G-3 helpers) | `tests/test_promo_catalog.py` (10) |
| Config credentials (G-1) | `tests/test_config_credentials.py` (3) |
| Operator role guard shape (G-4) | `tests/test_operator_role_guard.py` (3) |
| Deposit compliance integration (G-6) | `tests/test_deposit_compliance_integration.py` (9) |
| Orchestrator FTDM branch (D-007 + audit-B) | `tests/test_orchestrator_ftdm.py` (3) |
| Orchestrator role guard wiring + cache (G-4) | `tests/test_orchestrator_role_guard.py` (4) |
| Read-only safety e2e | `tests/test_e2e.py::test_execute_is_disabled_in_read_only` (1) |
| Confirmation reply pure functions (D-006 + G-7) | `scripts/smoke-winin-confirmation.ts` (19 checks) |
| Notify trigger contract (audit-C) | `scripts/audit-notify-trigger.ts` (21 source-level assertions) |

**Worker total**: 87 unit tests + 1 e2e safety. **TS smoke**: 19 checks + 21 audit assertions.

## 6. Source materials I could not access this session

If you want me to incorporate them, you'll need to make them readable.
None of them have ever appeared in the design DB or the test fixtures
because I haven't seen them.

| Source | Why blocked | Resolution path |
|-|-|-|
| Apple Voice Memos | macOS sandbox protects `~/Library/Group Containers/group.com.apple.VoiceMemos.shared/`; iCloud sync folder is empty | (a) System Settings → Privacy & Security → Full Disk Access → enable Terminal/iTerm. OR (b) Export specific memos via the Voice Memos app's share-sheet → "Save to Files" → drop into a directory you point me at |
| Apple Notes | Container at `~/Library/Group Containers/group.com.apple.notes/` is permission-denied | (a) Same Full Disk Access route. OR (b) For specific notes, share-sheet → Send a Copy → PDF/TXT into a directory I can read |
| Real ATH-Móvil emails (for G-5 verification) | Inside `accounting@wininpr.com` Gmail; not exported locally | Forward 5–10 to a folder, or use the existing Gmail OAuth integration to fetch them programmatically |
| Other Zoom recordings | Only one in `~/Documents/Zoom` | If more exist elsewhere, point me at the folder |

## 7. How to extend this index

When a new source arrives:

1. Run the extraction pipeline (Section 2) and dump artefacts to `/tmp/<topic>-{audio,frames}/`.
2. Read frames first (cheaper than transcription, faster orientation).
3. Transcribe audio → cross-reference quotes with frames using `audio.srt`.
4. Add a row to Section 1 (catalogue) and Section 3 (requirements derived).
5. For decisions, append to the appropriate `docs/<lob>/decisions-from-<date>-<source>.{md,json}` — never edit older decision files; create dated companions.
6. Memory entries go in `~/.claude/projects/-Users-travisdayton/memory/` and are pointer-indexed by `MEMORY.md`.

The repeating discipline: **immutable provenance, structured derivation, test-driven implementation.**
