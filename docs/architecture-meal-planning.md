# Stockpot meal planning: architecture

Status: decided 2026-12-29. Extends `docs/architecture.md`, `-m1`, `-m2`, `-m3`. The first piece commits this file as `docs/architecture-meal-planning.md`.

## 1. What it does

- Plan breakfast, lunch and dinner for the next 7 days (the arrow shows the 7 after). One shared plan per household, offline-first, synced like the List.
- **A name is enough.** Typing "Mac and cheese" plans it. Optional next step: a few **key items** without amounts. Optional later: a full recipe. The planned day never changes when a meal gets more detail.
- A typed meal and its key items are remembered. Planning it again says which key items are missing.
- Or pick from My recipes or All recipes.
- **Plan cooks, not days.** A dinner covers 2 dinners by default. The next ones show as leftovers without being stored.
- "Plan it for me" fills empty slots by fixed rules. No AI, works offline.
- "Shop for this" compares the plan with the Kitchen and the List and shows a review sheet. The List never changes by itself.
- Out of scope: prices, nutrition, several plans, calendar export, a wish box for AI planning.

Settled choices: typed meal → saved, then key items are offered; the plan is a week strip on Cook plus `/cook/plan`; a rolling 7 days; auto planning uses own meals and recipes plus one new one from All recipes; ingredients reach the List only after review; an uncooked meal is asked about the next day.

**Rows ("quiet").** Dinner always has a row. Breakfast and lunch rows show once filled (planned or leftovers) and are added with the + under the date. The alternative (three rows every day) may be asked for later, so visibility lives in one function, `visibleSlots(day, derived, mode)`, with `const ROWS_MODE: 'quiet' | 'all' = 'quiet'`.

## 2. Rules for every piece

- UI reads only the replica. Writes are commands with client UUIDs. Online-only parts (AI, All recipes, imports) have a manual path.
- Server handlers follow `internal/cook` and `internal/shopping`: strict payloads, household from the session, references checked against the household, `commands.Gone/Invalid`. Creates are idempotent.
- Reducers set fields, so replaying them after a pull is harmless.
- Dates are local calendar days, `YYYY-MM-DD` (`features/inventory/dates.ts`).
- **Flag:** `flag.meal_planning` (default **on** since mp-9) is exposed as `Me.mealPlanning`, which is cached for offline use through `lastMe`. Every entry point and the thaw job check it, because each merge to main is released. An admin can switch it off again.
- With the flag off or an empty plan, Cook, List, Kitchen and the cook sheet behave exactly as today.

## 3. Data model (one migration, all in mp-1)

Next free number at rebase (00041 when written). Later pieces add no migration.

New synced tables, each with the standard columns, rev and notify triggers (copy the loop in `00010_recipes.sql`), a `syncdb.Tables` entry, a replica type and one new Dexie version:

**`meal`**: a remembered typed meal. Meals picked from recipes don't get a row.

| column | type | notes |
| --- | --- | --- |
| `name` | text, 1-120 chars | as typed, first letter capitalised |
| `recipe_id` | uuid null, FK recipe | the attached recipe |
| `key_items` | jsonb `[]` | `{id, name, ingredient_id?, product_id?}`, at most 30 |

`id = uuidv5(household_id, "meal:" + mealKey(name))`, computed by the client. `mealKey`: NFKC, lowercase, trim, collapse spaces. Two phones that type the same meal offline therefore create the same row. The server checks ownership only and does not recompute the id.

**`plan_entry`**: one thing in one slot.

| column | type | notes |
| --- | --- | --- |
| `date` | date | |
| `slot` | text | `breakfast`, `lunch`, `dinner` |
| `kind` | text | `cook`, `note` |
| `title` | text | name when planned; shown if the recipe is deleted later |
| `meal_id`, `recipe_id` | uuid null, FK | `cook`: exactly one is set |
| `note_kind` | text null | `eating_out`, `takeaway`, `freezer`, `leftovers_eaten` |
| `stock_item_id` | uuid null, FK, set null | `freezer`: the portions to eat |
| `span` | int 1-4 | meals one cook covers, itself included |
| `leftover_slot` | text null | `lunch` or `dinner`; null = same slot as the cook (breakfast stays breakfast) |
| `people` | int 1-12 | portions = people × span |
| `key_state` | jsonb `{}` | key item id → `have` or `need`, the tap that overrules the Kitchen |
| `declined_keys` | text[] | plan keys (§5) someone chose not to buy for this entry |
| `created_by` | uuid null | from the session, no FK (like `shopping_item.added_by`) |

Index `(household_id, date)`. **No unique constraint on the slot.** Two phones can plan the same slot offline; both entries are kept and both rows show. The UI itself replaces or swaps, so one device never makes a double.

**`plan_pref`**: one row per household, `id = household_id`: `people` (2), `dinner_span` (2), `weekday_max_minutes` (45, null = any). Missing row = these defaults.

Changed tables:

- `cook_session`: `recipe_id` becomes nullable; add `meal_id`, `plan_entry_id` (uuid null, FK); CHECK `recipe_id IS NOT NULL OR meal_id IS NOT NULL`.
- `product`: add `meal_id` (FK) with a partial unique index like `product_leftover`, for leftovers of a meal without a recipe.
- `shopping_item`: `origin` also allows `plan`; add `plan_key text`, `plan_entry_ids uuid[] DEFAULT '{}'`, `plan_managed boolean DEFAULT false`.
- `recipe_import`: add `meal_id` (FK).
- `notification_pref`: add `thaw_alerts boolean` (null = on).

"Cooked" is not stored on the entry. An entry is done when a live `cook_session` (not undone, not deleted) has its `plan_entry_id`. Undoing the cook therefore un-does the entry too.

**Resolving an entry:** recipe = `entry.recipe_id`, else `meal.recipe_id`. If that recipe exists, the entry is **full**: its current version is used. Otherwise it is **light**: key items only. A deleted recipe turns the entry back to light, titled `entry.title`. Attaching a recipe to a meal upgrades every planned day of it at once.

## 4. Commands

Payload names are camelCase; schemas go in `api/openapi.yaml`.

| command | payload | piece |
| --- | --- | --- |
| `meal.create` | id, name, keyItems? | mp-1 |
| `meal.item.add` | mealId, item {id, name, ingredientId?, productId?} | mp-1 |
| `meal.item.remove` | mealId, itemId | mp-1 |
| `meal.set_recipe` | mealId, recipeId or null | mp-1 |
| `plan.entry.add` | id, date, slot, kind, title, the kind's fields, span, people, leftoverSlot? | mp-1 |
| `plan.entry.update` | id + any of span, people, leftoverSlot, keyState (merge patch, null clears), or a new mealId/recipeId with title | mp-1 |
| `plan.entry.move` | id, date, slot, swapId? | mp-1 |
| `plan.entry.remove` | id | mp-1 |
| `plan.prefs.set` | people?, dinnerSpan?, weekdayMaxMinutes? | mp-1 |
| `plan.list.apply` | listId, adds, changes, removes, declines | mp-4 |
| `meal.cook` | see §6 | mp-5 |

- `meal.create` on an existing id is a no-op. `meal.item.*` change only the named item, so edits from two phones merge.
- `plan.entry.add` on this household's own **deleted** id revives it with the new fields. That is how Undo of a removal works. On a live id it is a no-op.
- `plan.entry.update` with a new meal or recipe (Swap) clears `key_state` and `declined_keys`.
- `plan.entry.move` with `swapId` puts that entry in the vacated slot in the same command. If the swap target is gone, the move still applies.
- `plan.entry.remove` of a missing row is a no-op.
- Dates are accepted from 60 days back to 60 days ahead.

Extended commands: `recipe.cook` + `planEntryId` (mp-5), `recipe.import.create` + `mealId` (mp-6), `shopping.item.add` + `planKey`, `planEntryIds`, `planManaged` (mp-4).

## 5. The pure logic (`web/src/features/plan/logic/`, mp-2)

No Dexie or React in here; table-tested. Hooks load the replica and call it.

**Order.** Slots sort by date, then breakfast < lunch < dinner, then `created_at`.

**When a slot is over.** Today's breakfast ends at 11:00 and lunch at 15:00 local time; dinner at midnight. Over = not offered for adding, not filled by auto planning, needs no shopping. `now` is a parameter.

**`derive(entries, sessions, stock, now, horizonDays)`** → what each slot shows: `entry`, `leftover` (of which cook) or `empty`. Walk the slots in order with one leftover pool:

1. A cook with span > 1 starts a new pool: `span - 1` meals, for its `leftover_slot`. If the old pool still had meals, that older cook is marked with that many **spare** meals.
2. A cook with span 1 leaves a running pool alone (pancakes on Saturday don't end Friday's curry). It starts its own only when none is running, which matters if it was cooked in a bigger batch.
3. An empty slot of the pool's kind, today or later and at most **4 days** after the cook, becomes a leftover and uses one meal.
4. Notes occupy their slot, so leftovers skip nights you eat out.
5. For a **cooked** entry the pool uses real food: live, non-freezer portions whose stock carries that cook session, divided by `people`, rounded, at least 1 while any portion is left. The 4 days count from `cooked_on`.
6. Meals left at the end of the horizon are spare too. Spare shows as "N spare" (× people) and suggests the freezer on the cook sheet.

**`demand(...)`** → per cook entry its lines, plus totals. Take a virtual copy of the live stock. Walk uncooked cook entries whose slot isn't over, in order, across the whole plan:

- Stock is usable for an entry only if it has no expiry or expires on or after the entry's date. If the only matching stock expires earlier, the line needs buying and is flagged `late` ("yours expires first").
- Ticked List items not put away yet count as stock.
- **Full:** scale the version's required lines (`scaleLines`, factor = people × span ÷ servings; 1 when servings is unknown). Skip optional and staple lines. Match with `matchingItems` in `features/cook/plan.ts`, soonest expiry first, across several items, converting units with `lib/units.ts`. Take what is used from the virtual stock, so a second cook can't count the same onions.
- **Light:** each key item is `have` if usable stock is left for its ingredient, else its product, else a product with the same name; otherwise `need`. `key_state` overrules that. Key items take nothing from the virtual stock.
- Line result: `have`, `buy` (missing amount, may be a part of the need), or `check`. `check` = can't be known: rough stock at `most` or lower, stock without an amount, or units that don't convert. `full` counts as have. `low`/`almost_out` is a `check` that starts ticked.
- A line with no amount and any usable stock is `have`.
- An existing swap (`match/rank.ts`) does not count as have here; planned food is bought as written.

**Plan key** (what one List row stands for): `i:<ingredient id>`, else `p:<product id>`, else `n:<mealKey(name)>`. Totals add up per key over all entries in a common unit. If amounts don't convert, keep the first unit's sum and mark the total `check`. Round up: g and ml to the next 50, counts and packages to whole ones, kg and l to one decimal.

**`listDiff(demand, items, entries)`**: only for the default list.

- `add`: a total to buy whose key isn't covered by an open List item (a satisfying product, or the same name: reuse `onListFor` from `match/missing.ts`) and isn't declined by every entry that needs it.
- `change`: an unticked item with `plan_managed` whose amount or entries differ.
- `remove`: an unticked `plan_managed` item whose key is no longer needed. Skip it while one of its entries is waiting for the "Did you cook it?" answer (§7).
- `covered`: needed and already on the List by someone's own hand. Shown, never changed.
- `check`: listed for the user to decide. Not counted as being behind.

Ticked items, and items a person added or edited, are never changed or removed.

**`suits(recipeOrMeal, slot, history)`**: which slots something fits, inferred, not stored:

1. Planned or cooked in that slot before → fits.
2. Else tags, title and source category: breakfast words (breakfast, pancake, oat, porridge, granola, omelette, waffle, smoothie, muesli, toast) → breakfast only; "brunch" → breakfast and lunch; dessert, side, starter, drink, sauce, snack words → none.
3. Else lunch and dinner.

It only steers suggestions. Search always finds everything.

**`rankFor(slot, …)`**, best first: `1 - missing/lines + 0.5 × (lines using food that expires within 3 days of that date) - 0.4 if cooked in the last 14 days - 0.15 if from All recipes - 2 if longer than the weekday limit on Monday to Thursday - 3 if it doesn't suit the slot`. Something already in the plan is left out, except at breakfast. Each result carries at most two reasons, in the mockup's words: "New from All recipes", "Uses up spinach", "Nothing to buy", "Needs feta and pasta", "Needs 4 things", "Not cooked for 5 weeks", "Just a name".

**`autoPlan(slots, prefs, skip, kept)`** → drafts. Go through the chosen empty slots in order; leftovers of a draft fill slots as they do in `derive`. Take candidate `skip % min(4, n)`; Reshuffle raises `skip` and keeps the kept ones. At most one recipe from All recipes per plan, dinners only, and only if online. The candidates are a shortlist of the 4 with most already in the Kitchen (`logic/shortlist.ts`), loaded when the sheet opens; ranking alone rarely reached one, so every other Reshuffle makes it the second dinner.

**`thawNeeded(entry, …)`**: an uncooked cook needs thawing when one of its lines or key items in category `meat` or `seafood` has live matching stock in a freezer and none usable outside it. A `freezer` note always does. Shared fixture `internal/plan/testdata/thaw.json` keeps Go and TypeScript the same. Frozen peas and bread never trigger it.

## 6. Cooking and leftovers (mp-5)

- **Full:** the existing cook page with `?plan=<entry id>`. Portions made = people × span; the fridge gets the rest after tonight's `people`. The payload carries `planEntryId`. Optional `&on=<date>` sets `cookedOn` (cooked yesterday, saved today).
- Opened without `?plan` while that recipe is planned: link by itself when the entry is for today. If it is planned for a later day within 7 days, show a switch "Counts as Thursday's dinner", default on. When on, also move the entry to today if today's same slot is free.
- **Light:** `/cook/plan/:entryId/cook`, "I cooked this": tap the key items you finished, portions made, how many go in the fridge or freezer. Command `meal.cook {id, mealId, planEntryId?, cookedOn, portionsMade, leftoverProductId?, finished: [{stockItemId, eventId, toShopping?}], store: [...]}` in `internal/cook`, sharing the helpers of `recipe.cook`. `recipe.cook.undo` undoes both kinds.
- Leftover product for a meal: `LeftoverName(meal.name)`, one per meal through `product.meal_id`. Every place that treats `product.recipeId` as "this is a leftover" must also check `mealId` (`cook/plan.ts` `matchingItems`, `match/missing.ts`, `cook/commands.ts`, `CookPage.tsx`).
- **Ate it** on a leftover night: takes min(people, what's left) portions, soonest expiry first (`inventory.stock.consume`, or `use_up` for an item it empties, so Undo can restore it), then `plan.entry.add` with note `leftovers_eaten` in that slot. Undo reverses both. A `freezer` note works the same way on its stock item.
- Recipe history, cooked counts and "Cooked lately" stay about recipes. Readers must accept a session without a recipe.

## 7. Screens

Match the prototype in light and dark; sheets, chips and wording are as drawn there. Existing components first: `Page`, `List`, `ListItem`, `Sheet`, `Segmented`, `Stepper`, `Badge`, `Button`, `RecipeCover`, `FoodIcon`, `Avatar`.

- **Cook:** strip of 7 dinners at the top, leftovers linked to their cook, small B or L marks when those are planned, "Open plan", and "Plan the other N dinners". Then the missed question or tonight's card, then today's sections unchanged. Tonight's card comes from the plan (cook, leftovers or note); without a dinner tonight it is today's suggestion with "Plan for tonight".
- **`/cook/plan`:** date column with +, one row per visible slot, drafts dashed with Keep / Swap / remove, and a bottom bar with one state at a time: drafts → "Use plan"; behind → "N things to buy: Shop for this" or "The List is N changes behind: Review"; else "Everything is on the List".
- **Add sheet:** breakfast / lunch / dinner switch, name field, "Eating out", "Takeaway" and one pill per freezer portion item, "Fits … best" (5 ranked). Typing searches own meals first, then My recipes, then All recipes (cached list, only when online), and ends with "New meal, just the name". Enter on an exact name picks that one. Choosing an All recipes result saves it to My recipes first (`saveDiscover`); if it can't be fetched, plan nothing and say so. Old names nobody used are hidden: no recipe, no key items, never cooked, not in the plan.
- **Meal sheet:** light = key items (tap flips have/need, × removes, add with `ItemAutocomplete`), Suggest key items, "Want a recipe for it?" with Find one / Describe it / Link or photo. Full = what is still needed. Both: Covers, Leftovers for (when it covers more than one), People, Move to (day and meal), Cook this (today) or Open recipe, Swap, Remove.
- **Recipe page:** "Plan" button → choose the day and meal; chip "Planned Thu".
- **List:** rows from the plan say "Shakshuka · Thu" or "For 2 meals, from Thu", read live from the entries so a moved meal is right at once. The summary row's "Tonight" comes from the plan; a thaw line comes first when something must come out today.
- **Kitchen:** chip "For Thu" on stock the demand walk gave to an entry (the first one).
- **Missed:** yesterday's lunch or dinner cook, not cooked, newest first, one at a time, on Cook only. Cooked it → cook page with `&on=yesterday`. Cook it tonight → move to tonight; a cook already there moves to the next free dinner. Skip → remove. Breakfasts are never asked about, and after one day the question goes away.

## 8. Shopping for the plan (mp-4)

- `plan.list.apply` does everything in one transaction, reusing `shopping.AddItem`: `adds [{item add fields, planKey, planEntryIds}]`, `changes [{id, qty, unit, planEntryIds}]`, `removes [id]`, `declines [{entryId, keys}]` (keys = the full new list for that entry). The server skips a change or removal of an item that is ticked, not `plan_managed` or gone; it does not reject the command.
- An add whose `planKey` already has an unticked item on that list updates that item's `plan_entry_ids` (and its amount, if `plan_managed`) instead of adding a second one. Two phones applying the same review therefore end up with one row.
- In the sheet, unticking a buy line declines it. Unticking a removal keeps the item and sets `plan_managed = false`. A ticked `check` line is added with `plan_managed = false`.
- `shopping.item.update` of product, text, qty or unit sets `plan_managed = false`. `shopping.item.delete` of an unticked `plan_managed` item adds its key to `declined_keys` of its entries, so the bar doesn't ask for it again. Adding an item with a plan key clears the decline (that is the Undo). Server and reducer do the same.
- Undo after applying sends the reverse command.
- `origin = 'plan'`. Old clients show such a row like a normal one.

## 9. AI help (mp-6)

Both are Interactive, need a tap and send only names and the text the person typed. Rows go in `web/src/admin/llm-features.ts`. When AI is unavailable, everything else keeps working.

- `POST /v1/meals/key-items {name}` → at most 6 `{name, ingredientId?}`, the main things to buy, no staples. Feature `meals_key_items`, cached 30 days. Names go through the resolver.
- `POST /v1/meals/recipes {name, keyItems[], description?}` → full recipe drafts (title, subtitle, servings, minutes, ingredients, steps), nothing saved. Without a description: 2 different versions. With one: 1 draft of what they said. Feature `meals_recipes`, cached 1 day.
- **Find one:** matching My recipes, then All recipes, then two AI suggestions behind a tap.
- An AI draft (found or described) opens the recipe editor prefilled. Saving creates the recipe and sends `meal.set_recipe`. Without AI, Describe it opens the editor with the name and the description in the notes.
- **Link or photo:** the import page with `?meal=<id>`; the command carries `mealId`. When the import finishes, the server attaches the recipe in the same transaction, only if the meal still has none.
- Attaching clears nothing on the List. The next review offers what changed.

## 10. Thaw reminder (mp-7)

- Runs in the existing 15-minute alerts job. For each recipient, from their digest time until midnight: tomorrow's entries that need thawing (§5) → one notification, kind `plan_thaw`, "Take the chicken out to thaw, for tomorrow". `dedupe_key = thaw:<entry id>:<date>`, so a meal planned in the afternoon still gets one and nobody gets two.
- Off switch per user in Settings → Notifications ("Thaw reminders"), stored in `thaw_alerts`.
- The List's summary line shows the same thing from the client logic, without the notification.

## 11. Tests that matter

- Pure logic: fixtures for leftovers around notes, breakfasts and lunch leftovers, real portions after a cook, a second cook without onions, food that expires first, partial amounts, unit mismatch, a hand-edited List row.
- Go: every command replayed, on another household's ids, and on deleted rows; revive; both phones creating the same meal; cook and undo for light meals; apply skipping ticked rows.
- E2E: plan offline → reload → sync; type a meal → key items → review → List → tick → put away → cook → leftovers tomorrow.

An item without an amount (put away from the List) can only be used up: finishing it works and undoes, a partial `consume` is rejected.

## 12. Pieces and order

| wave | piece | needs |
| --- | --- | --- |
| 1 | **mp-1** core: migration, sync, commands, reducers, flag, stubs | none |
| 1 | **mp-2** pure logic | types from mp-1; merges after it |
| 2 | **mp-3** plan screens | mp-1, mp-2 |
| 2 | **mp-4** shop for the plan, List and Kitchen chips | mp-1, mp-2 |
| 2 | **mp-5** cooking and leftovers | mp-1, mp-2 |
| 2 | **mp-6** key items by AI, find / describe / import | mp-1 |
| 2 | **mp-7** thaw reminder | mp-1, mp-2 |
| 3 | **mp-8** Plan it for me | mp-3 |
| 4 | **mp-9** finish: e2e, What's new, visual check, flag on | all |

Within a wave everything runs in parallel. mp-1 creates the stub files with fixed props, and each piece fills only its own:

| file under `web/src/features/plan/` | props | filled by |
| --- | --- | --- |
| `PlanPage.tsx`, `WeekStrip.tsx`, `TonightCard.tsx`, `MissedCard.tsx`, `MealSheet.tsx`, `PickSheet.tsx`, `PlanRecipeButton.tsx` | page-level | mp-3 |
| `slots/ShopBar.tsx` | `{ plan: PlanData }` | mp-4 |
| `slots/AteItButton.tsx` | `{ entryId?: string; cookEntryId?: string; date: string; slot: Slot }` | mp-5 |
| `slots/LightCookPage.tsx` | route | mp-5 |
| `slots/SuggestItems.tsx`, `slots/RecipeFinder.tsx` | `{ meal: Meal; entryId: string }` | mp-6 |
| `slots/ThawLine.tsx` | none | mp-7 |
| `slots/AutoPlan.tsx` | `{ plan: PlanData; children: (drafts: DraftControls) => ReactNode }` | mp-8 |

`usePlan(): PlanData | undefined` (mp-2) is the one hook that loads the replica and returns entries, derived slots, demand and diff. It returns quickly when there are no entries, because List and Kitchen use it too.
