# IWCS UI Atlas — deterministic coordinate census

**Purpose.** A read-only census of the IGT PlaySports Integrated Wallet (IWCS) web UI as
rendered inside the Citrix HDX published Chrome on Xvfb `:99` at **1920×1080**. Every field
and button is recorded with its screen, label, type, and click/select coordinate so the
production RPA can drive the app **deterministically with no OCR and no vision at runtime**
(coords resolved here at calibration time; prod reads via `WININ_READ_BACKEND=rpa_clipboard`).

**Capture context**
- App: `http://10.101.114.34:8080/iwcs/` — version **23.21.2.1**
- Rendered surface: published Chrome, maximized, viewport 1920×1080 on `:99`
- Login account: `c.devarona` (Customer Services role; also Admin / AML View tabs present)
- Coordinate origin: top-left `(0,0)`; all `(x,y)` are **click centers** at the page's
  **default (unscrolled) load position** unless a row says `scroll:`.
- Calibrated: 2026-07-05 session (fresh `.ica` → wfica → single credentialed login).

> RULE: read-only atlas. NEVER click mutating controls (Adjust account, Save, Delete,
> Suspend, Confirm deposit). `Search` and `Clear` on the search page are non-mutating.

---

## Chrome/session chrome (constant across screens)
| element | type | click (x,y) | notes |
|---|---|---|---|
| Address/URL bar | text | (490, 62) | shows current `.faces` URL — used to assert screen identity |
| Reload | button | (95, 62) | |
| Tab title | label | (150, 20) | `Integrated Wallet :: <screen>` — screen-identity anchor |

## Global top-right context tabs (role switchers) — y≈106
| element | type | click (x,y) | notes |
|---|---|---|---|
| Customer Services | tab (active) | (1667, 106) | default landing context |
| Admin | tab | (1755, 106) | admin context |
| AML View | tab | (1818, 106) | anti-money-laundering context |
| Logout | tab | (1881, 106) | **navigation, safe** (ends session) |
| "Logged in: c.devarona" | label | (1846, 125) | session-identity assertion |

## Global main nav bar (blue) — y≈128
| element | type | click (x,y) | reachable screen |
|---|---|---|---|
| Search | nav | (48, 128) | Customer search (this page) |
| Profile | nav | (113, 128) | customer Profile (needs selected customer) |
| Wallet | nav | (174, 128) | **Wallet — deposit lives here** (needs selected customer) |
| Products | nav | (243, 128) | Products |
| Logs | nav | (308, 128) | Logs |

## Global footer links — y≈713 (unscrolled) / bottom of page
| element | type | click (x,y) | notes |
|---|---|---|---|
| Customer Services | link | (875, 713) | same as top-right context |
| Admin | link | (964, 713) | |
| AML View | link | (1022, 713) | |
| Logout | link | (1081, 713) | |

---

## Screen: `login` — `/iwcs/login.faces`
Title: `Integrated Wallet :: Login`. Login form is a fixed panel top-left (~x307–485).
| element | type | click (x,y) | select-region (x,y,w,h) | notes |
|---|---|---|---|---|
| Language | dropdown | (128, 130) | | default "English" |
| Username | text | (396, 248) | | |
| Password | password | (396, 283) | | **use Tab from Username** to focus (direct click unreliable) |
| Login | button | (442, 311) | | **single submit only — shared account, lockout after 2** |

> Entry procedure (validated): click Username → `ctrl+a`+Delete → type user → **Tab** →
> wait ≥1.2s for JSF focus settle → `ctrl+a`+Delete → type password (delay ≥60ms) →
> verify mask length by crop → click Login **once**.

---

## Screen: `customer_search` (LANDING after login) — `/iwcs/jsps/cs/search/search.faces`
Title: `Integrated Wallet :: Customer search`. This is the RPA's **customer-lookup entry**.

### Primary (always visible, unscrolled)
| element | type | click (x,y) | notes |
|---|---|---|---|
| Account number or username (quick box) | text | (168, 317) | left panel; **primary RPA lookup by phone/account** |
| Username | text | (525, 195) | |
| First name | text | (525, 218) | |
| Last name | text | (525, 241) | |
| Email | text | (525, 264) | |
| Date of birth | date | (462, 289) | format `MM/dd/yyyy`; calendar icon (519, 289) |
| Home phone | text | (525, 313) | |
| Mobile phone | text | (525, 336) | |
| DUPI | text | (560, 359) | |
| Hash | text | (560, 382) | |
| Display IP addresses | checkbox | (395, 405) | default off |
| Include terminal accounts | checkbox | (395, 428) | default off |
| Search | button | (433, 453) | **non-mutating** (runs query) |
| Clear | button | (479, 453) | **non-mutating** (resets form) |

### Collapsible groups (`+`/`−` toggle at x≈37) — coords at default load y
| group | toggle (x,y) |
|---|---|
| Advanced search options | (37, 492) |
| Search by partner or location | (37, 521) |
| Search by customer's join/closing/suspension/verification | (37, 549) |
| Search by transaction, period or currency | (37, 581) |
| Search by credit card or bank account | (37, 609) |
| Search by tax or passport number | (37, 637) |
| Search by IP address | (37, 665) |
> A "Collapse all" / "Expand all" toggle appears at (85, 519) once expanded.

### Advanced fields (visible only when expanded; y-values are **post-expand, unscrolled**)
**Partner or location**
| field | type | click (x,y) |
|---|---|---|
| Partner | dropdown | (415, 549) |
| Country | dropdown | (485, 576) |
| Address | text | (437, 602) |
| City/Town | text | (437, 627) |
| Post/ZIP code | text | (437, 652) |

**Join / closing / suspension / verification**
| field | type | click (x,y) |
|---|---|---|
| Join from | date | (378, 710) + cal (450,710) |
| Join to | date | (378, 738) |
| Closed from | date | (378, 766) |
| Closed to | date | (378, 794) |
| Account suspension | dropdown | (460, 821) |
| Customer state | dropdown | (397, 848) |
| Verification state | dropdown | (465, 875) |

**Transaction / period / currency**
| field | type | click (x,y) |
|---|---|---|
| Transaction type | dropdown | (447, 937) |
| From | date | (378, 965) |
| To | date | (378, 993) |
| Currency | dropdown | (400, 1020) |

**Credit card / bank account** (requires scroll; coords are *relative to fully-expanded page*, seen after wheel-scroll)
| field | type | notes |
|---|---|---|
| Bank account | text | below fold |
| Credit card number | text | below fold |
| Whole number | checkbox | default **checked** |

**Tax / passport**
| field | type | notes |
|---|---|---|
| Type | dropdown | below fold |
| Number | text | below fold |

**IP address**
| field | type | notes |
|---|---|---|
| IP address | text | below fold |
| (bottom) Search / Clear | buttons | duplicate of top Search/Clear |

---

---

## Screen: `search_results` — `/iwcs/jsps/cs/search/results.faces`
Title: `Integrated Wallet :: Customer search results`. Reached by clicking **Search**.
Header: "Found N records". Sortable columns; each row opens the customer.
| element | type | click (x,y) | notes |
|---|---|---|---|
| Row open icon (col 0) | link | (13, ROW_Y) | **opens customer profile**; row 1 Y≈231, row pitch ≈19px |
| (row is also clickable on Account number) | link | (83, ROW_Y) | |
| Pagination `\|<  <<  <  1..9  >  >>  >\|` | nav | y≈620 | page 1 at (79,620); next-page arrows around (203,620)/(223,620) |
| Refine search | button | (1862, 643) | returns to search form (non-mutating) |

Columns (header x-centers, y≈207): Account number (83) · Username (221) · Email (411) ·
Full name (645) · Balance (790) · Secret question (1049) · Secret answer (1335) ·
Join date (1449) · Last login (1583) · Home phone (1729) · Date of birth (1851).
> The RPA searches by unique account/phone → expects **1 row** → opens row 1 at (13,231).

---

## Screen: `customer_profile` — `/iwcs/jsps/cs/profile/details.faces`
Title: `Integrated Wallet :: Customer details`. Reached by opening a result row.
Header summary band (y≈174–235) shows account #, username, balances, email, secret Q/A,
account status. **Quick find** box top-right: input (1770,153), search icon (1884,153).

### Action button row (y≈269) — non-mutating unless noted
| button | click (x,y) | notes |
|---|---|---|
| Back to search page | (272, 269) | |
| Back to results page | (398, 269) | |
| ▶ (next customer) | (459, 269) | |
| Balance history | (819, 269) | read-only |
| Bet history | (903, 269) | read-only |
| Manage vouchers | (994, 269) | **voucher flow entry** (voucher_subgraph) |
| Reset password | (1097, 269) | **MUTATING — do not click** |

Sections (each with an **Edit** button = MUTATING, do not click):
- Left: Account data, Personal data (Customer, Mobile phone, DOB, address…), Security
- Right: Suspensions (Edit/History), Registration (Edit), Terminal reputation
  (Search/Add evidence), Customer verification (Verify identity/Reissue card),
  Customer identifiers (Manage identifiers), Terms & Conditions (version table)

---

## Global top-nav dropdown menus (CSS **hover** menus — do NOT click the parent)
> Navigation idiom: `mousemove` onto the nav label to OPEN the menu (a click TOGGLES/closes
> it), then glide down onto the item and click. Verified for Wallet.

### `Wallet` menu (hover (174,128) → items at x≈215)
| item | click (x,y) | target |
|---|---|---|
| Transactions search | (231, 152) | |
| Balance history | (217, 178) | |
| **Adjust balance** | (215, 204) | **DEPOSIT/withdrawal form** ← RPA core |
| Payments history | (222, 230) | |
| Locked funds | (211, 256) | |
| Manage payments ▶ | (225, 281) | submenu |
| Promotions ▶ | (206, 308) | submenu |
| Workflows | (203, 334) | |
| IGT Pay | (196, 360) | |
| W2G Forms | (207, 386) | |

(Profile / Products / Logs menus: TODO — same hover idiom.)

---

## Screen: `adjust_balance` (DEPOSIT) — `/iwcs/jsps/cs/wallet/adjustaccount.faces`  ★RPA CORE★
Title: `Integrated Wallet :: Adjust balance`. Reached: Wallet menu → Adjust balance.
Right side shows read-only balances (Current/Trading/Promo/Unused deposits/Withdrawal/Locked).

### Form fields (labels change with Transaction class/type)
| field | type | click (x,y) | notes |
|---|---|---|---|
| Transaction class | dropdown | (405, 275) | options below; AJAX-reloads type on change |
| Transaction type | dropdown | (422, 300) | options depend on class |
| Bank account | dropdown | (403, 325) | only for **Payment** class; e.g. "1/USD (IGT's bank)" |
| Amount (Cheque amount / Amount written off / …) | text | (433, 349) | label varies by type; **the deposit amount** |
| Value date | date | (383, 374) | + calendar (446, 374); default = today `MM/dd/yyyy` |
| External reference | textarea | (463, 405) | free text (e.g. ATH-Móvil ref) |
| Reason | textarea | (463, 473) | free text note |
| **Adjust account** | button | (382, 541) | **★MUTATING — moves money — NEVER click in atlas★** |
| Clear | button | (450, 541) | non-mutating |

### Transaction **class** options (dropdown at 405,275)
1. `Payment` (default)
2. `Financial adjustment`

### Transaction **type** options
- Under **Payment**: `MPCM: Cheque withdrawal` (only option for this Credit Account)
- Under **Financial adjustment**:
  1. `MDCB: Failed clawback write-off`
  2. **`MFCM: Top up of credit account - manual`**  ← **DEPOSIT (adds funds)** ★
  3. `MFDM: Down of credit account - manual`  (debit/withdrawal)

> **RPA DEPOSIT recipe** (Credit Account): class=`Financial adjustment` →
> type=`MFCM: Top up of credit account - manual` → Amount=<deposit> → Value date=today →
> External reference=<ATH ref> → Reason=<note> → **Adjust account** (confirm; likely a
> follow-on confirmation dialog — census separately, never on a real customer).
> Selecting Financial adjustment removes the Bank account row and renames the amount field
> ("Amount written off" for the write-off type); confirm the live label per selected type.

---

## Screen: `manage_vouchers` — `/iwcs/jsps/cs/wallet/vouchers.faces`  ★voucher_subgraph★
Title: `Integrated Wallet :: Manage vouchers`. Reached: profile → **Manage vouchers** (994,269).

### List filter (top)
| field | type | click (x,y) | notes |
|---|---|---|---|
| Date from | date | (383, 274) | + cal (445,274); default = today−6d |
| Date to | date | (383, 300) | + cal (445,300); default = today |
| Show active only | checkbox | (343, 324) | default checked |
| Search | button | (358, 349) | non-mutating (lists vouchers) |
| Add new | button | (413, 349) | reveals inline **issue voucher** form below |

### Add-new (issue voucher) form — appears inline after "Add new"
| field | type | click (x,y) | notes |
|---|---|---|---|
| Voucher type | dropdown | (556, 388) | options below; auto-fills Description |
| Original amount | text | (414, 412) | voucher face value |
| Description | text | (623, 435) | pre-filled from type; editable |
| Expiry date | date | (383, 460) | + cal (445,460); optional |
| Reason | textarea | (585, 516) | free text |
| **Save** | button | (352, 574) | **★MUTATING — issues the voucher — NEVER click in atlas★** |
| Cancel | button | (397, 574) | non-mutating (discards form) |

### Voucher **type** options (dropdown at 556,388)
1. `$100.00 No-Sweat Welcome Free-Be` (default)
2. `$15 Birthday Bonus Bet`
3. `Bet & Get Bonus Bet` (Bet & Get – $10 Bonus Bet)
4. `Customer Service Voucher`  ← generic CS-issued voucher
5. `First Time Deposit Match - $350` (FTDM - $350)
6. `First Time Deposit Match 2026` (FTDM 2026)
7. `First Time Deposit Match - $250`
8. `Gana Con tus Panas $50 Bonus Bet`

> **RPA VOUCHER recipe**: profile → Manage vouchers → Add new → Voucher type=<template> →
> Original amount=<value> → (Description auto/edit) → Expiry date=<opt> → Reason=<note> →
> **Save** (confirm). Map winin voucher_type → IWCS template above; never Save in atlas.

---

## TODO (remaining census — read-only, no mutating clicks)
- [ ] `Adjust account` confirmation dialog shape (from requirement videos, NOT live on a real customer)
- [ ] Voucher `Save` confirmation dialog shape (from requirement videos)
- [ ] Live-confirm the amount-field label when type = `MFCM: Top up of credit account - manual`
- [ ] `Products`, `Logs`, Profile/Products/Logs menus
- [ ] `Admin`, `AML View` contexts (top-right tabs)
- [ ] Emit `/etc/winin-worker/iwcs-coords.json` from this atlas
