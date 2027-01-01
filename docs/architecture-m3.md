# Stockpot M3 architecture: fast capture and shopping mode

Status: decided by the M3 architect thread 2026-11-29. Extends `docs/architecture.md` (M0), `docs/architecture-m1.md` (M1) and `docs/architecture-m2.md` (M2). m3-1 commits this file as `docs/architecture-m3.md`. Design is final and approved: mockups https://claude.ai/artifact/92etCtPUKkamR5t6zDvn4s screens **Quick add** (tabs Type, Scan, Receipt) and **Shopping list** (Start shopping → shopping mode, scan to tick). Read db collections `reviews` and `reviews2` for AJ's comments (receipt split of a meat pack into freezer portions; shopping mode with current store, items in several stores, scan to tick + expiry, scan unlisted items to add). Design system https://claude.ai/artifact/HdzdTKRDEW71WXVL4u7mmF, exports in `/mnt/project-files/stockpot/design/`.

## 1. Scope

M3 = getting food **into** Stockpot fast, and shopping with it in the store:

- **Barcode scan** (Quick add → Scan): camera scan of EAN/UPC and GS1 QR/DataMatrix, household barcode memory first, Open Food Facts lookup, "Add & scan next".
- **Receipt photo** (Quick add → Receipt): photo(s) of a receipt → lines matched to products → review (fix, skip, move, **split into portions**) → "Add N items". Purchases teach `product_stat` with the store and date; matching items on the shopping list are ticked.
- **Free text and voice** (Quick add → Type): "2L milk, dozen eggs, 1kg chicken thighs use by friday, cilantro, bag of frozen dumplings" → parsed rows → "Add 5 items". Voice = record → Whisper.
- **Shopping mode** (Shopping → Start shopping): current store, store's items first in the order you walk the store, the rest folded, **scan to tick off** with an expiry pick, scanning something not on the list adds it to the cart, Finish → put away.
- M1 leftovers: split sheet with custom part amounts; regression check of offline free-text put-away.

Out of M3: prices UI and price history (prices are stored on receipt lines only), waste tracking, meal plan, MCP (M5), contributing data back to Open Food Facts.

## 2. Principles carried over

- Offline-first: capture review, barcode memory and shopping mode read the replica; writes are commands (M1 §2). Online-only pieces (OFF lookup, receipt reading, LLM text fallback, voice transcription) each have a manual path: "Name it", type the line, keyboard dictation.
- Deterministic first: household memory (barcode → product, receipt line → product), GS1 parsing, the M1 resolver, a receipt abbreviation dictionary, a TS text parser. LLM fills gaps through the gateway with low-cost models (Gemini Flash-Lite vision, Groq text and Whisper).
- Reuse, don't fork: M2 blobs (`savePhoto`, `pending_blob`, `media.Owned`), the M2 import pattern (River job + stage machine + `*_log` table + admin log dialog + `waiting_quota` snooze), M1 resolver and `catalog.EnsureProduct`, `catalog.FillBuyUnits`, M1 estimator, `inventory` shared functions (as cook does), `shopping.RecordPurchase`, `ProductPicker`.
- Quantity changes are deltas; created rows use client UUIDv7 ids; every household write takes `syncdb.LockHousehold`; every mutation calls `audit.Record`.
- Every implementation PR: lint + format + tests locally exactly as CI (`nix fmt`/treefmt, `nix flake check`, `make gen` clean, `make lint`, `make test`, `make web-check`), then open the PR, **wait for CI green, then merge** (public repo, Actions are free). Releases publish automatically on merge to main; `scripts/release.sh` is a fallback only.

## 3. Data model (m3-1 migration creates ALL synced parts)

As in M1/M2, one migration in m3-1 creates every synced table and column M3 needs, adds them to `syncdb.Tables`, and bumps Dexie to `version(4)` once. Wave-2 threads add only **non-synced** tables in their own migration (next free number at rebase).

New synced household tables (standard columns `id, household_id, created_at, updated_at, rev, deleted_at` + rev trigger):

- `capture`: `kind (receipt|text|voice|barcode)`, `status (queued|reading|matching|review|committed|failed|needs_input|waiting_quota|cancelled)`, `blob_refs text[]` (receipt photos, 1–3 for long receipts), `input_text` (typed/dictated text), `store_id` (nullable; detected or picked), `store_text` (as printed), `purchased_at timestamptz` (from the receipt, else created_at), `summary jsonb` (`{lines, matched, needs_you, skipped, total_cents?}`), `error jsonb` (problem), `attempts int`, `created_by`, `committed_at`, `committed_by`, `undone_at`.
- `capture_line`: `capture_id, n int` (order), `raw` (printed or typed text), `name` (expanded human name, e.g. "Black beans, canned"), `qty` (decimal string), `unit`, `count int` (multiples: "2 ×"), `price_cents int` (nullable, stored only), `kind (food|not_food|unclear)`, `product_id, ingredient_id` (nullable), `match_source (memory|barcode|rule|llm|user|none)`, `match_confidence real`, `location_id`, `expires_on, expiry_kind`, `amount_kind (exact|portions|level)`, `split jsonb` (`{parts int, location_id, amounts?: [decimal]}`), `state (proposed|needs_you|skipped|added)`, `stock_item_ids uuid[]` (set on commit), `shopping_item_id` (list item ticked by this line), `barcode` (nullable, for scan and GS1 lines).
- `shopping_trip`: `store_id, list_id, user_id, started_at, finished_at` (one open trip per user; a job finishes trips idle for 3 h).
- `store_category_order`: `store_id, category_id, position real` (learned walking order; §8).

Columns added to existing synced tables (same migration):
- `stock_item.capture_line_id`, `stock_event.capture_id` (nullable).
- `shopping_item.trip_id` (nullable; set by a check inside a trip) and `shopping_item.expires_on` (nullable; expiry picked while scanning, used by put-away).
- `product.off_code` already exists; add `product.image_blob` (nullable ref, OFF front image re-encoded into blobs, used as the item thumbnail when no food icon fits).

Non-synced tables (feature-owned, own migrations):
- m3-2: `barcode_info` (global OFF cache: `code pk, status (found|not_found|error), name, brand, quantity_text, qty, unit, categories text[], off_payload jsonb, image_ref, fetched_at`; not-found retried after 30 days), `barcode_lookup` (log: code, household, source, status, ms; 30-day retention).
- m3-3: `capture_log` (per step/attempt: step, provider, model, prompt, raw reply, OCR text, ms, error; like `recipe_import_log`), `receipt_alias` (`household_id, store_id nullable, key` (normalized raw line) `→ product_id, hits, last_used_at`; unique per household+store+key).

`syncdb.Tables` adds `capture, capture_line, shopping_trip, store_category_order`. Dexie `version(4)`: `capture: 'id, status, kind, createdAt'`, `capture_line: 'id, captureId, [captureId+n]'`, `shopping_trip: 'id, userId, finishedAt'`, `store_category_order: 'id, storeId'`.

## 4. Capture core (m3-1, `internal/capture`)

Every capture kind ends in the same review list and the same commit, so they behave the same and undo the same.

Commands (payload schemas `CmdCapture…`, reducers in `web/src/features/capture/commands.ts`):
- `capture.create {id, kind, blobRefs?, inputText?, storeId?, lines?}`: receipt kind queues the River job (m3-3; m3-1 registers the job kind with a no-op worker behind `flag.capture_receipt` so the table and UI flow are testable). Text/voice/barcode kinds carry `lines` (client-parsed, §6/§7) and land in `review` immediately. Refs are checked with `media.Owned`.
- `capture.line.update {id, …fields}`: LWW fix of one line (product pick, new product name, qty/unit/count, amount kind, location, expiry, split, state skip/unskip). A product pick sets `match_source=user, confidence 1`.
- `capture.line.add {id, captureId, raw}` (user adds a missed line) and `capture.cancel {id}`.
- `capture.commit {id, lines: [lineId], tickList: bool}`: one transaction: household lock → for each included line (`state proposed|needs_you` with a product or a new product name): ensure the product (`catalog.EnsureProduct`, then `FillBuyUnits`), create the stock item via the **shared** `inventory.AddStock` (estimator for missing expiry, `source=capture`, `capture_line_id`), and if `split.parts > 1` create the parts through the shared split function (equal shares or given `amounts`; parts are `amount_kind=portions` items of the same product with a "(portion)" suffix only in display) → `shopping.RecordPurchase` with the capture's store and `purchased_at` (updates `product_stat`) → if `tickList`, check the oldest unchecked list item with the same product (or same ingredient) and set `shopping_item.stock_item_id` so it leaves the list → learn memory (`receipt_alias` for receipt lines picked or confirmed by the user, `product_barcode` for lines with a barcode) → line `state=added`, `stock_item_ids` → capture `committed` → audit.
  A line whose product was deleted meanwhile is skipped and reported, not a whole-command reject (same rule as cook).
- `capture.receipt.save {id, lines: [{id, action, …}]}` (2026-12-29) replaces `capture.commit` for receipts, which now refuses them. A receipt is a price record first: `price` (the default) keeps the line's price and changes nothing (`state=recorded`), `tick` crosses an open list item off and adds it, `add` adds something that wasn't on the list, `amount` sets an already ticked item to the receipt's amount. Only a user pick leads to the last three (list matches are preselected in review). A line paired with an item that is already ticked never adds stock, and a pick that no longer holds falls back to `price`. `count`, `qty` and `unit` say how much is for this kitchen; the line keeps what the receipt says. `capture.receipt.read {id}` reads a receipt again that ended in `needs_input` or `failed` ("Read it again" in the app). `capture.receipt.match {id}` pairs a receipt in review again with what was ticked since it was read.
- `capture.price.fix {id: lineId, paidCents?, qty?, unit?, count?, productId?, state?}` (2026-12-30) corrects one price of a saved receipt. It writes only the line: `paid_cents` overrides the printed price and its discount (`price_cents` stays as printed), `price_state` is `ok` (an odd price confirmed) or `out` (left out), and `productId` moves the price to another item and teaches the receipt alias.
- `capture.undo {id}`: within 24 h, removes stock items created by the capture that have no later events (others are kept and listed), unticks list items it ticked, keeps learned memory, sets `undone_at`. Toast "Added 9 items · Undo".
  Undoing a **receipt** (2027-01-01) has no time limit, also restores amounts it changed, and puts it back in `review` instead of setting `undone_at`, so one wrong line is fixed and the receipt saved again. Its prices don't count until then. `summary.picks` keeps what was picked per line, and review starts from it. Each line is replaced by a copy with a derived id (`capture.ReopenedID`), so the next save adds fresh stock; a line whose stock was used or changed since stays `added` and is skipped by the next save. When that is every line, undo is refused. Receipts undone before this keep `undone_at`.

Web (m3-1):
- `features/capture/` with `AddPage.tsx` (replaces `features/add/AddPage.tsx`; tabs Type | Scan | Receipt as in the mockup, Manual add form kept as a "Type it in full" link) and **slot files** each wave-2 thread fills: `slots/TypeTab.tsx` (m3-4), `slots/ScanTab.tsx` (m3-2), `slots/ReceiptTab.tsx` (m3-3), `slots/CaptureAdmin.tsx` (m3-3).
- Shared `CaptureReview` (`features/capture/review/`): the line list from the mockup (check, food icon, name, raw text in mono, amount · location, expiry chip, "guessed by AI" tag, "Couldn't match this line. Name it", "Skipped: not food"), a line sheet to fix product (`ProductPicker`), amount (exact/portions/level), location, expiry quick picks, and the **split block** (portions stepper, location segmented, "About 500 g each", "Adds 4 items … to the Freezer, good for 4 months"). Sticky CTA "Add N items" (N counts split parts). Pure helper `commitPlan(lines)` with tests.
- Captures list: `/add/captures` shows recent captures with status (receipts being read show progress through SSE nudges, like imports).

## 5. Barcodes (m3-2, `internal/barcode` + `web/src/features/scan`)

Scanner (`<Scanner onCode formats>`, `web/src/features/scan/`):
- Native `BarcodeDetector` where present (Android Chrome); otherwise **`zxing-wasm`** (zxing-cpp compiled to WASM, lazy-loaded chunk, the `.wasm` file self-hosted and runtime-cached by the service worker so scanning works offline after first use). iOS Safari has no BarcodeDetector, so the fallback is the main path on iPhone.
- `getUserMedia` rear camera, continuous decode on a throttled frame loop (≤ 15 fps), torch toggle where supported, haptic + beep on a hit, the same code ignored for 2 s. Formats: EAN-13/8, UPC-A/E, Code 128 (GS1-128), QR, DataMatrix.
- Camera permission denied → manual code entry field.

Code parsing (`internal/barcode/gs1.go` + `web/src/lib/gs1.ts`, shared fixture `internal/barcode/testdata/gs1.json`):
- Normalize GTIN-8/12/13/14 to GTIN-14 for keys (check digit verified); keep the printed form for display.
- **GS1 Digital Link** URLs (`https://…/01/<gtin>/10/<lot>?17=<yymmdd>`) and GS1 element strings (FNC1 / `]C1`, `]d2`, `]Q3` prefixes): AI 01 GTIN, 17 use-by → `expires_on` with `expiry_kind=use_by`, 15/16 best-before → `best_before`, 310x net weight kg → qty/unit, 10 lot ignored.
- **Variable-measure codes** (UPC-A starting 2, EAN-13 prefixes 20–29: in-store meat/deli/produce labels in Canada): the embedded price/weight part is dropped for the product key (`store-local:<item part>`), and the weight (when the format carries it) prefills the amount. These keys only ever match household memory, never OFF.

Lookup chain (`GET /api/v1/barcodes/{code}` → `{code, gtin, household_product?, info?, suggestion?, parsed}`):
1. Household memory: `product_barcode` (the client also checks the replica first, so known codes work offline and instantly).
2. `barcode_info` cache.
3. **Open Food Facts** `GET https://world.openfoodfacts.org/api/v2/product/{gtin}.json?fields=code,product_name,product_name_en,product_name_fr,brands,quantity,product_quantity,product_quantity_unit,categories_tags,image_front_small_url` with a descriptive `User-Agent: Stockpot/<version> (+<public url>)` (no personal data), 5 s timeout, client-side rate limit well under OFF's read limit (≤ 30/min per instance via a token bucket), errors cached 1 h, not-found cached 30 days. Canadian products often carry French names: prefer `product_name_en`, else `product_name`, else `product_name_fr`.
4. Suggestion: OFF name + categories → M1 resolver → ingredient + category; `quantity` ("2 L", "540 mL") → product default qty/unit. Low confidence leaves the product `enrich_state=pending` so the existing `catalog.enrich` job finishes the match on spare quota (no new LLM feature).
5. Front image: downloaded through the M2 hardened fetcher (allow-list `images.openfoodfacts.org`), re-encoded, stored as a blob with `blob_owner` for the household, set as `product.image_blob`.
Flag `flag.barcode_lookup` (on), setting `barcode.off_base_url`.

Commands: `catalog.barcode.link {id, productId, code}` (unique per household code; relinking moves it), `catalog.barcode.unlink {id}`. Linking happens implicitly on capture commit for scanned lines.

Scan tab (Quick add → Scan, mockup): viewfinder; on a hit shows the product card (icon or OFF image, name, "From Open Food Facts" / "You've bought this before"), Where segmented (default from product/category), Best before quick picks (estimate, +3 days, +2 weeks, calendar; GS1 date preselected), CTA "Add & scan next" (keeps the camera open, accumulates into one `capture` of kind barcode, committed when leaving or on "Done") and "Add". Unknown code offline or not in OFF → "Name it" with `ProductPicker` (links the code on commit). Item detail and product sheet get "Link barcode" (scan or type).

## 6. Receipts (m3-3, `internal/capture/receipt`)

Client: Receipt tab → `PhotoPicker` (camera first, up to 3 photos for a long receipt, top to bottom) → `savePhoto` refs → `capture.create {kind: receipt, blobRefs}` (works offline; queued until online). The tab then shows the capture's live status and the review list when it reaches `review`. Receipts can be 4000 px tall: the client keeps the M2 2048 px long-side limit but receipt photos use **2560 px** long side (`savePhoto(file, {maxSide: 2560})`) so thermal text stays legible.

River job `capture.receipt` (queue `capture`, max 2 per household, 4 global; snooze on `ErrUnavailable`/`ErrDeferred` → `waiting_quota`; 3 attempts → `failed`). Stages update `status` and write `capture_log`:

1. **Read** (`reading`). Primary: one **vision** call, feature `capture_receipt` (Gemini Flash-Lite, strict JSON schema, Interactive, cache 30 days keyed by blob refs): `{store, purchased_at, currency, lines: [{raw, name, qty, unit (enum), count, price_cents, kind (food|not_food|unclear)}], total_cents}`. The prompt asks it to expand abbreviations into a plain product name, keep `raw` exactly as printed, mark bag fees, deposits, taxes, discounts, loyalty and payment lines `not_food`, and never output card numbers. Fallback when no vision provider has quota (Groq has no free vision model): **Tesseract OCR** on the server (`tesseract` exec with timeout, eng+fra, on a cleaned photo: cropped to the paper, light evened out, curved lines straightened (`photo.go`); read with `--psm 4` and `6`, the text with more priced lines wins; text without any item and price asks for a new photo; availability detected like yt-dlp) → text → deterministic receipt line splitter (`raw … price` columns) → text LLM feature `capture_receipt_text` (Groq) with the same schema. Neither available → `needs_input` ("Type the items instead" opens the Type tab with nothing lost).
2. **Match** (`matching`), deterministic first, per food line:
   a. `receipt_alias` for (household, store, normalized raw) then (household, any store, raw) → product (`match_source=memory`). After one confirmed receipt from a store, most lines match here.
   b. Expansion: `name` from the read step, plus a seeded **abbreviation dictionary** (`internal/capture/receipt/abbrev.json`: Canadian chain brand codes PC, NN, LN, GV, KS → President's Choice, No Name, …; GRND, BLK, YOG, CHKN, BNLS, SKNLS, WW, ORG, 2%, …; size tokens 540ML, 2KG) applied to `raw`.
   c. Household products by name/brand, then the M1 resolver on the expanded name → ingredient → household product with that ingredient (most bought first) or a **new product proposal** (`product_id` null, `name` = expanded name, ingredient set). Confidence < 0.85 → `state=needs_you`.
   d. Location default: product `default_location_kind`, else ingredient/category rule (frozen → freezer). Amounts: qty/unit from the line, else product default (`FillBuyUnits` chain). Big meat/fish packs (≥ 1 kg, category meat|seafood) get a **split suggestion** (`split.parts = round(kg / 0.5)`, freezer) shown but not enabled until the user taps it, per AJ's mockup.
   e. Store: printed store name → household store by the same brand aliases as `web/src/features/stores/brands.ts` (port a Go table in `internal/capture/receipt/stores.go`, shared fixture), else a store quick-create chip in the review header.
3. → `review`. Summary "14 lines read · 9 matched · 1 needs you · 1 skipped".

Saving is `capture.receipt.save` (§4; review UI in `web/src/features/receipts/`, with the list of all receipts at `/receipts` and an item's past purchases at `/products/:id/purchases`) (purchases are recorded with the receipt's store and time; list items ticked; aliases learned). Admin → Capture (slot `CaptureAdmin.tsx`): captures by status (24 h / 14 d), failures with retry, the capture log dialog (reuse `admin/ImportLog.tsx` pattern), Tesseract availability/version, OFF lookups and hit rate, flags `flag.capture_receipt` (on; off hands every receipt back to the user), `flag.receipt_llm` (vision/text LLM on; off = OCR + rules only), `flag.voice_input`, `flag.barcode_lookup`; setting `retention.receipt_photo_days` (default 0 = keep; backups include them, per AJ's backup ask).

Item prices (2026-12-30, `web/src/features/receipts/prices.ts`, page `/products/:id/purchases`): worked out on the device from saved receipts, so it is offline and covers old receipts. Products of one ingredient share a history unless `product.price_apart`. Prices compare per 100 g/kg, 100 ml/L, dozen or piece, big packs included; the usual price is the last one paid. A discount line comes off the nearest item above it that costs more. Review and saved receipts show the same: the price paid, the printed price struck through and the money off, on the item; only a discount without an item stays a line of its own. The reader also returns each line's `item_no` (not stored), and `placeDiscounts` (`discount.go`) moves a discount that names its item right under it, so the order a model returns doesn't matter. A line without a size takes the one that product had last time. A price over 3× or under ⅓ of the median waits for a check. Nothing shows on List rows, and there are no store suggestions, shelf prices or spending totals (AJ's scope).

Privacy: only the photo (or OCR text) goes to the LLM; the prompt forbids returning payment data and the parser drops any line that looks like a card number or loyalty ID before storing. See §11 for AJ's choice.

## 7. Free text and voice (m3-4, `web/src/features/capture/text/`)

Text parsing runs **client-side** (instant, offline), pure TS with a JSON fixture of ≥ 40 cases:
1. Split on newlines, commas, semicolons and " and " between items (not inside "salt and pepper" style known pairs from the ingredient seed aliases).
2. Per item: leading quantity/unit (`2L`, `1kg`, `500 g`, `dozen` → 12 ea, `half dozen`, `a bag of` → 1 bag, `2 cans of`, `x6`), reusing the unit synonym table already in `web/src/lib/units.ts`.
3. Expiry phrases → date: `use by friday`, `exp dec 3`, `best before 12/05` (Canadian day/month ambiguity: prefer the reading that is in the future and within 2 years, else ask), `tomorrow`, `in 5 days`, `good for a week`.
4. Location hints: `frozen`, `freezer`, `in the pantry`, `fridge` → location; "frozen X" keeps X as the name with the freezer hint (M1 resolver rule).
5. Amount kind hints: `some`, `a few`, `half a bottle`, `almost out` → level (AJ: never force counting).
6. Product match with the existing suggest engine (`features/catalog/suggest`, the shopping autocomplete scorer) over household products, then client ingredient lookup; no match → new product proposal.
Lines still unmatched (no product or ingredient) go, when online, to `POST /api/v1/capture/parse-text {lines}` → LLM feature `capture_text` (Groq, 7-day cache, strict schema `{name, ingredient_slug?, category_slug, location_kind, qty?, unit?}` restricted to registry slugs) → rows marked "guessed by AI". Offline they stay "Name it". The result builds `capture.create {kind: text, lines}` and the shared review list; "Add N items" commits.

Voice: mic button "Hold to dictate" records with `MediaRecorder` (webm/opus or mp4/aac on iOS, ≤ 60 s, ≤ 2 MB) → `POST /api/v1/capture/transcribe` (raw audio body, `x-max-body-bytes` 2 MB) → `llm.Router.Transcribe` (feature `capture_transcribe`, Groq Whisper, language hint en; Persian words come through) → text inserted into the textarea, then the same parser. Audio is never stored. Offline or flag off → the button hides and the hint says to use keyboard dictation. Capture kind `voice` when the text came from the mic. Flag `flag.voice_input` (on by default; mockup had it off pending Whisper, which M2 now provides).

## 8. Shopping mode (m3-5, `features/shopping/mode/`)

Commands: `shopping.trip.start {id, listId, storeId}` (finishes the user's other open trip), `shopping.trip.finish {id}`, `shopping.trip.set_store {id, storeId}`; `shopping.item.check` gets optional `tripId`. A daily-ish job (every 30 min) finishes trips idle (no check) for 3 h.

UI (mockup "Shopping list", Start shopping):
- "Start shopping" → store quick picks (household stores ordered by recent trips and `product_stat` frecency; last store preselected). The header card "Shopping now at No Frills · Finish" with store chips to switch.
- Items here = open items whose `store_ids` include the store, or that have no store, or whose product has a `product_stat` row for the store. Grouped by category in the store's **walking order**; "N items not usually at No Frills" folds the rest (tap to show). "In cart · N" section.
- **Walking order**: on `trip.finish` the server reads the order of the trip's checks (by `checked_at`), takes each category's median rank, and blends it into `store_category_order.position` (EMA, α 0.3). Until a store has 2 finished trips, the household default category sort applies.
- **Scan to tick** (button → `Scanner` sheet from m3-2): code → product via replica `product_barcode` (or the lookup API for unknown codes) → the open list item with that product, else same ingredient → ticked into the cart with `tripId`, card "On your list · Ticked off · goes to the Fridge" and a **Best before** quick pick (estimate, GS1 date if present, calendar) saved on the item (`shopping.item.update {expiresOn}`, synced, so another device or a reload keeps it) and used as the default by put-away. Not on the list → "Add to cart" = `shopping.item.add` + `check` in one go. Unknown → "Name it" (links the barcode).
- **Finish** → the existing `PutAwaySheet` preloaded with the cart, the trip's store, and the scanned expiry picks; one tap "Add to inventory". Purchases record with the trip's store.
- Swipe rows, store badges and 2× amounts from #23 stay as they are.

## 9. M1 leftovers

- **m3-6 split sheet custom amounts**: the split sheet (`ItemDetailPage.tsx` `SplitSheet`) gets "Equal parts | Set amounts". Set amounts shows one amount field per part (unit = item unit; portions items in portions), a running "Left in the pack: X" and blocks submit when parts exceed the item. Sends `inventory.stock.split` with explicit part amounts (the server path already exists; `all: false`). Server: concurrent consume after the client read → explicit amounts that no longer fit are rejected with a clear problem (keep it, M1 rule), so the sheet re-reads the live item before sending. Tests both paths. Also used by the receipt split block (`split.amounts`).
- **m3-7 offline free-text put-away**: #15 and #18 fixed the empty `productId` (client picks the product, items always get products on add). Verify with an offline end-to-end test (Playwright, network offline: add free text → tick → put away → reload → online → sync) that the stock row keeps a product, no ghost rows remain, and legacy items without `productId` (added before #18) still put away. Fix only what fails; if nothing fails, merge the test.

## 10. Web structure and shared-file rules

Routes (m3-1 adds them): `/add` (tabs Type | Scan | Receipt, `?tab=`), `/add/captures`, `/add/captures/:id` (review of one capture), `/shopping?mode=1` stays the shopping page (mode is state, not a route).
Ownership: m3-1 owns `features/capture/AddPage.tsx`, `review/*`, `commands.ts`; m3-2 owns `features/scan/*`, `lib/gs1.ts`, `slots/ScanTab.tsx`; m3-3 owns `slots/ReceiptTab.tsx`, `slots/CaptureAdmin.tsx`; m3-4 owns `features/capture/text/*`, `slots/TypeTab.tsx`; m3-5 owns `features/shopping/mode/*` and the minimum hooks in `ShoppingPage.tsx` (mount point only).
OpenAPI: tag sections `capture`, `barcodes`, `capture-receipt`, `shopping-trips`; schemas `CmdCapture…`, `CmdCatalogBarcode…`, `CmdShoppingTrip…`. One registration line per package in `app.go`. Migrations take the next free number at rebase; merge main instead of rebasing when generated files conflict; regenerate openapi by re-inserting own blocks.

## 11. LLM budget and AJ decisions

New features (lower_snake, listed in `web/src/admin/llm-features.ts` with their "without AI" text): `capture_receipt` (vision, 1 call per receipt, 30-day cache; without AI: "OCR + rules, unmatched lines left for you"), `capture_receipt_text` (text, Groq), `capture_text` (unmatched typed lines only, 7 days), `capture_transcribe` (audio). Barcode matching adds no LLM feature (uses `catalog_enrich` on spare quota). All Interactive except receipt retries after the first attempt (Background).

Decided by AJ 2026-11-29: **receipt photos go to the vision model** (Gemini free tier; Google may use free-tier prompts for training). Alternative: OCR on cardea and send only the text (dropping payment/loyalty lines) to Groq, lower accuracy on crumpled thermal receipts. Default = vision with OCR fallback, switchable by `flag.receipt_llm` and a setting `capture.receipt_mode (vision|ocr_text|ocr_only)`.

## 12. Task split

| Brief | Depends on | Wave |
|---|---|---|
| m3-1 capture core: schema + sync + Dexie v4, capture commands incl. commit/undo, shared AddStock/split, purchase + list tick + memory learning, Add page + slots, CaptureReview | M2 | 1 (now, thin, merge fast) |
| m3-2 barcodes: Scanner (BarcodeDetector + zxing-wasm), GS1/variable-measure parsing, OFF lookup + cache + image, link commands, Scan tab | — (Scan tab after m3-1) | 1 |
| m3-6 split sheet custom amounts | — | 1 |
| m3-7 offline put-away regression test | — | 1 |
| m3-3 receipts: job, vision read, Tesseract fallback, abbreviations, alias memory, store detection, Receipt tab, admin Capture | m3-1 | 2 |
| m3-4 free text + voice: TS parser + fixture, suggest match, LLM fallback, transcribe endpoint, Type tab | m3-1 | 2 |
| m3-5 shopping mode: trips, store view, walking order, scan to tick + expiry, add to cart, finish → put away | m3-1, m3-2 | 2 |

## 13. One-time steps for AJ

1. Add a free Google AI Studio (Gemini) key in Admin → LLM if not done yet: receipt reading needs a vision model.
2. Merge the nixConfig PR (opened by m3-3) adding `tesseract` (with eng + fra data) to `systemd.services.stockpot.path`.
3. No new secrets: Open Food Facts needs no key.
