# Stockpot public API: architecture

Status: decided 2027-01-01. Extends `docs/architecture.md`.

## 1. What it does

- Apps, scripts and a Siri Shortcut can use the **List** and the **Kitchen**, each with only the scopes it was given.
- **Signing in with Pocket ID (shown as "J ID") is the recommended way.** Static keys exist for things that can't sign in, and every screen and document that mentions them says they aren't recommended.
- People see and cut off their own apps and keys in Settings → Connected apps. Admins see everyone's and have two switches.
- Out of scope: admin actions, invites, members, settings and sign-in (never in this API), webhooks, client registration, recipes and the meal plan (they come with the MCP server, §12).

Settled choices: List and Kitchen in the first version; `list:add` is its own scope; one ready-made "Stockpot scripts" client; everyone may create static keys; keys last at most a year, 90 days preselected; Siri uses a static key that can only add to the List.

## 2. Rules for every piece

- **Two separate APIs.** The app's API is `/api/v1` and takes only the session cookie. The public API is `/api/public/v1` and takes only `Authorization: Bearer`. Neither ever looks at the other's credential. Tests prove both directions.
- A public request acts as the person who connected the app, in the one household set for that app or key. The request can't name another household.
- Writes go through the same command handlers as the app (`internal/commands`), so sync, the ledger, learning and audit behave the same.
- Never log, audit or return a token or key. Only the create response contains the key.
- **Flags** (Admin): `flag.public_api`, default **off** until the last piece turns it on, and `flag.static_keys`, default on. Public API off stops every app and key, and hides the Settings row. Every merge to main is released, so nothing may show while it is off.
- JSON in the public API is snake_case; `/api/v1` stays camelCase.
- Text people see says "J ID". Code, env vars and docs say Pocket ID.

## 3. Parts

```
api/public.yaml                  the public contract (OpenAPI 3.1), own x-scopes on every operation
api/openapi.yaml                 + management endpoints for Settings and Admin (§8)
internal/access/                 connections and keys: verify a credential, store, limits, management
internal/access/accesstest/      fake issuer that signs at+jwt tokens, and a key helper
internal/publicapi/              generated server, middleware and handlers of /api/public/v1
internal/capture/text/           Go port of the quick-add parser (§6)
web/src/features/access/         Connected apps screens
web/src/admin/ApiPage.tsx        Admin → Connected apps
docs/public-api.md               the guide for developers
```

`internal/access` knows nothing about HTTP routes or the List, and takes the expected audience as a parameter, so the MCP server can reuse it. The functions behind the public handlers live in `publicapi.Service` and take a context and plain structs, so MCP tools can call them without HTTP.

## 4. Data model (one migration, all in pa-1)

Next free number at rebase (00048 when written). Later pieces add no migration. Additive only.

**`api_access`**: one row per connected app or key. Not synced.

| column | type | notes |
| --- | --- | --- |
| `id` | uuid PK | |
| `kind` | text | `oauth`, `key` |
| `user_id` | uuid, FK app_user, cascade | |
| `household_id` | uuid null, FK household, set null | the only household it can use |
| `name` | text, 1-60 | shown everywhere |
| `scopes` | text[] | key: what it may do. oauth: every scope seen so far in its tokens, for display only |
| `client_id` | text null | oauth only |
| `token_hash` | bytea null, unique | key only, SHA-256 |
| `expires_at` | timestamptz null | key only, required there |
| `created_at`, `last_used_at` | timestamptz | `last_used_at` is written at most once a minute |
| `ended_at`, `ended_by` | timestamptz, uuid, null | disconnected or revoked, and by whom |

Partial unique index `(user_id, client_id) WHERE kind = 'oauth'`. CHECK that each kind has exactly its own columns. Ended or expired keys are deleted by a sweeper after `retention.expired_auth_days`. Ended oauth rows stay, because they are what keeps the app out.

Changed tables:

- `applied_command`: `result jsonb` null (§7).
- `shopping_item`: `added_via text` null, the app's or key's name when it added the item. Synced, so add it to the replica type and a Dexie version as earlier columns did.
- `access_log` and `audit_event`: `api_access_id uuid` null, no FK.

## 5. Checking a request

`access.Verifier{Issuer, Audience}` and `access.Service.Authenticate(ctx, bearer) (*Grant, error)`, where `Grant` holds the access id, name, kind, scopes and the `identity.Principal`.

Audience = the resource URI = `<STOCKPOT_PUBLIC_URL>/api/public`, computed, no trailing slash, no new env var. The same value is registered in Pocket ID.

1. `flag.public_api` off → 503 `api_off`.
2. Bearer starts with `stockpot_key_` → **key**: look up its hash. Unknown, ended or expired → 401 `invalid_token`. `flag.static_keys` off → 403 `static_keys_off`.
3. Otherwise → **JWT**. Check it locally with go-oidc and the issuer's JWKS: header `typ` is `at+jwt`, signature (RS256, PS256, ES256, ES384), `iss`, `aud` contains the audience (a list or a string), `exp`. Anything wrong → 401 `invalid_token`. Keys can't be fetched → 503 `sign_in_unavailable`. Don't use introspection: Pocket ID only answers a client about its own tokens.
4. `sub` starts with `client-` → 403 `person_required` (the app acting as itself). Otherwise find the user through `identity_link (pocketid, sub)`. None → 403 `no_account`, "Sign in to Stockpot once first."
5. User disabled → 403 `account_disabled`. Read on every request, so disabling is immediate.
6. Find or create the `api_access` row for (user, `client_id`). First use sets the household as sign-in does (`defaultHousehold`) and writes audit `api.app.connect`. Two first requests at once make one row. `ended_at` set → 403 `app_disconnected`. This is how Disconnect works at once even though a token lives an hour.
7. The user must still be a member of `household_id`, and the household must not be paused → else 403 `household_unavailable`. Never fall back to another household silently.
8. Scope check from `x-scopes`, against the **token's** scopes (or the key's) → 403 `insufficient_scope` with `required_scopes` in the body and `WWW-Authenticate: Bearer error="insufficient_scope", scope="…"`. 401s carry `WWW-Authenticate: Bearer` too.
9. Rate limit: 60 a minute per `api_access` row, in memory (one process), from setting `api.requests_per_minute` → 429 `rate_limited` with `Retry-After`. It is taken as soon as the row is known, so refused apps count too. Failed credentials: 30 a minute per IP, then 429 instead of the refusal; good credentials from that IP keep working, because a home shares one. The signing keys are downloaded at most once per 10 seconds, so an unknown `kid` can't make the server hammer the JWKS URL.

The principal gets `SystemRole = user` even for an admin, and no session id. So admin services refuse it even if something is wired wrong. `reqctx.Info` gains `AccessID` and `AccessName`; the audit and access logs store the id, and `shopping.itemAdd` stores the name as `added_via`.

**Names.** A token carries only a client id, and Pocket ID has no public endpoint for client names. Default name: "Stockpot scripts" for `api.script_client_id`; the host when the client id is a URL; the name someone in the same household gave the same client; else "New app". The person can rename it.

**Pipeline.** Mount `internal/publicapi` beside `internal/httpapi` behind one top-level handler. Share request id, panic recovery, real IP and access log by exporting them. No session loader and no same-origin check. Bodies at most 64 KB. CORS: any origin, no credentials, headers `Authorization, Content-Type, Idempotency-Key`; preflights are answered before authentication. Errors are the same RFC 9457 problems with a stable `code`, plus `say`, one spoken sentence for voice clients ("Your Stockpot key no longer works. Make a new one in Stockpot."). Every operation must declare `x-scopes`, or the server refuses to start, as with `x-roles`. An empty list means any valid credential.

## 6. Endpoints

All under `/api/public/v1`.

| operation | scopes (any of) | notes |
| --- | --- | --- |
| `GET /openapi.yaml` | public | the contract itself |
| `GET /me` | any credential | person's display name, household name, app name, scopes, key expiry |
| `GET /list` | `list:read` | items not ticked; `?ticked=true` adds the last 100 ticked ones |
| `POST /list/items` | `list:add`, `list:write` | §7 |
| `PATCH /list/items/{id}` | `list:write` | `name`, `amount`, `unit`, `stores`, `note`, `ticked`; 204, because `list:write` may not read the List |
| `DELETE /list/items/{id}` | `list:write` | 204; deleting twice is fine |
| `GET /kitchen` | `kitchen:read` | `q`, `place` (fridge, freezer, pantry, other), `expires_within` (days, includes expired), `low`, `limit` (100, at most 500), `cursor` |
| `POST /kitchen/items` | `kitchen:write` | text or items, each with optional `amount`, `unit`, `place`, `expires_on` |
| `PATCH /kitchen/items/{id}` | `kitchen:write` | exactly one of `amount` (+ `unit`), `portions`, `level`, `low`, `used_up: true`; 204 |

- The List is the household's first list (`ORDER BY sort, id`, as in `cook.liveList`). Other lists can come later as an optional parameter.
- List item: `id, name, amount, unit, category, stores[], note, added_by, added_via, added_at, ticked`. Kitchen item: `id, name, amount_kind, amount, unit, portions, level, low, place, location, expires_on, expiry_kind, opened_on`. Amounts are decimal strings. Ids are the app's own ids. Store and location are names in, names out; an unknown store name is 422, never created.
- `ticked: true` does what a tick outside a trip does in the app: `shopping.item.check` with an inventory move and no location, so the server picks the usual spot. `ticked: false` is `take_back` when it was put away, else `uncheck`. An item that was used or moved since stays ticked: 409 `already_used`. So does one whose stock joined that of a later tick; untick the later one first.
- Fields without a value are left out of answers, never `null`: the contract uses OpenAPI 3.0 types. In a PATCH, `""` or `[]` clears a field and an absent one stays as it is.
- A new `name` links the item to the product with that name, or to a new one.
- Refusals of writes: `invalid_value`, `unknown_store`, `no_place` (the Kitchen has no location of that kind), `no_list`, `nothing_to_add`, `idempotency_key_reused` (all 422), `payload_too_large` (413), `already_used` (409). Each has a `say`.
- Marking something low here doesn't put it on the List, as the app's Low button does: that needs a list scope. Changing an item's unit or store doesn't change what is usual for it either.
- An edit and a tick in one PATCH both apply or neither does.
- `GET` answers carry `Cache-Control: no-store`.

## 7. Adding

Request: `{"text": "milk, eggs and bread"}` or `{"items": [{"name": "Milk", "amount": "2", "unit": "l", "store": "…", "note": "…"}]}`, not both. At most 50 items and 4,000 characters.

Response 200, also when everything was there already:

```json
{"added": ["Eggs", "Bread"], "already_on_list": ["Milk"],
 "items": [{"id": "…", "name": "Eggs"}, {"id": "…", "name": "Bread"}],
 "say": "Added eggs and bread. Milk was already on the list."}
```

- `already_on_list` uses the words the caller sent, and no id, because `list:add` may not read the List.
- `say`: names in a sentence are lower case unless they have another capital. More than 4 added: "Added eggs, bread, rice and 5 more." Nothing readable: 422 `nothing_to_add`, say "I didn’t catch anything to add."

**Reading text.** `internal/capture/text` is a Go port of `web/src/features/capture/text/parse.ts`. Move `parse.fixture.json` to the Go package's `testdata/` and test both against it, as `thaw.json` is shared. Go's `regexp` has no lookaround, so split by hand where the TypeScript uses it. Names with "and" in them come from the same pairs plus the ingredient names. Dates, places and rough levels are used for the Kitchen and dropped for the List, as Paste a list does.

**Matching an item**, the server's version of `useAddToList` and `productNamed`:

1. A household product with that name (exact ignoring case, brandless first; then `sameName`: accents and plural ignored).
2. Else a new product named as typed, linked by the resolver as `linkNewProduct` does. Typed words never become a learned name.
3. Amount and unit: as given, else the product's usual ones, else the unit it is bought in.
4. Stores: as given, else the product's usual ones.
5. Already there = an unticked item with the same product, the same text, or a product with the same ingredient. The same rule holds inside one request. An ingredient the matcher isn't sure of doesn't count: an add may not be dropped over a guess.

No AI is needed to add: unknown products are enriched by the existing background job.

For the Kitchen there are no duplicates, and a name whose ingredient the household already has without a brand ("rice" when there is "Basmati") is that product, as in the app.

**One write at a time** per household through this API. The others wait without a database connection, and names are matched to ingredients before the transaction, so a big add can't hold up the server.

**Once only.** New `commands.Service.Do(ctx, Action{ID, Type, Request, Audit}, func(ctx, tx) (result, error))`: the same transaction, household lock, `applied_command` row, savepoint and audit as a normal command, plus the JSON result saved in `applied_command.result` and returned on a replay. Inside it a handler can run registered commands through the registry on the same transaction. Every public write uses it, so matching and the duplicate check happen under the lock and a multi-item add is atomic.

- With `Idempotency-Key` (1-200 characters): id = uuidv5(api_access id, key). `Action.Request` is a hash of method, path and body, stored with the result; the same key with another request is `commands.ErrReused` → 422 `idempotency_key_reused`. Without the header: a random id.
- Audit types: `api.list.add`, `api.list.update`, `api.list.remove`, `api.kitchen.add`, `api.kitchen.update`. The nested commands aren't audited a second time.

**Dictation without commas** (pa-4). "milk eggs and bread" reads as "Milk eggs" and "Bread". When a segment from `text` has at least two words, no amount, no match as a whole, and its words can be covered completely by two or more known product or ingredient names, ask the LLM whether it is one thing or several (feature `api_split_text`, Interactive, cached 30 days, 3-second limit). It may only cut between words. An amount, rough level or date on the segment means it is kept whole too, and so is a list that cutting would push over 50 items. No answer → keep it whole. This runs before the transaction, never inside it, and counts toward the daily AI limit. A household gets 50 such questions a day, so one key can't use up everyone's AI. A name that only apps ever added doesn't count as known, so one that stayed whole during an outage is asked about again.

## 8. Managing access (`/api/v1`, session only)

| endpoint | roles | what |
| --- | --- | --- |
| `GET /v1/me/api-access` | user | the person's apps and keys, whether static keys are on, API address, sign-in server, device page, script client id, Shortcut link |
| `PATCH /v1/me/api-access/{id}` | user | `name`, and for an app `householdId` (one of theirs) |
| `POST /v1/me/api-access/{id}/end` | user | disconnect an app, or revoke a key |
| `POST /v1/me/api-access/{id}/allow` | user | let a disconnected app back in. Refused when someone else, an admin, ended it. Never for keys |
| `POST /v1/me/api-keys` | user | `name, scopes[], householdId, expiresInDays` (1-365) → the key, once, `no-store` |
| `GET /v1/admin/api-access` | admin | everyone's, never a key |
| `POST /v1/admin/api-access/{id}/end`, `…/allow` | admin | the same for anyone's |

- Key: `stockpot_key_` + 32 random bytes in base62. At most 20 live keys per person. At least one scope, no default. Nothing but the name can change later.
- `Me.publicApi` mirrors the flag, cached offline like `Me.mealPlanning`. These screens need a connection and say so.
- Settings (Admin → Settings): `api.script_client_id`, `api.siri_shortcut_url` (https, host `www.icloud.com`, path `/shortcuts/`), `api.requests_per_minute`. No env var or server config changes.
- Audit: `api.app.connect`, `api.app.end`, `api.app.allow`, `api.app.update`, `api.key.create`, `api.key.update`, `api.key.revoke`.
- Ending access is not undone by signing in again: a token from a new approval looks the same as an old one. The screen offers "Allow again".

## 9. Screens (pa-3)

Match the prototype in light and dark, with existing components (`Page`, `List`, `ListItem`, `Sheet`, `Segmented`, `Badge`, `Button`).

- `/settings/apps` Connected apps: J ID apps, "Connect an app", "Add with Siri" (pa-4), static keys with the "Not recommended" badge, API guide link.
- `/settings/apps/:id`: an app (scopes, household, last used, connected, rename, Disconnect) or a key (Revoke). Disconnected → "Allow again".
- `/settings/apps/connect`: App | Script, real addresses and client id with copy buttons. The script tab needs `api.script_client_id`; without it, say an admin has to set it up. The prototype's "See the J ID screen" button is not built: that screen belongs to J ID.
- `/settings/apps/new-key`: first the warning with "Connect with J ID instead" as the main button, then the form, then the key once. Leaving that page drops the key from memory. Never put it in the query cache, the URL or storage.
- `/settings/apps/guide`: the short API guide.
- Admin → Connected apps (`/admin/api`): both switches, everyone's apps and keys, and the resource URI, script client id and Shortcut link to set up.
- The List's origin line: "You, with Siri · 2h" or "Sam, with Hallway screen · 1h" when `added_via` is set.

## 10. Siri (pa-4)

`/settings/apps/siri`, in three steps as drawn: make and copy the key (name "Siri", `list:add`, 365 days, active household), open the Shortcut link, say "Hey Siri, Stockpot list". Hidden while static keys are off or `api.siri_shortcut_url` is empty. Making a second key doesn't revoke the first, because each phone has its own.

The Shortcut, built once by hand (`docs/siri-shortcut.md`):

1. **Text**: empty. It holds the key. An import question ("Paste your Stockpot key") fills it when someone adds the Shortcut.
2. **Ask for Input**, type Text, "What should I add?"
3. **Get Contents of URL**: POST to `/api/public/v1/list/items`, header `Authorization` = `Bearer ` + the Text, JSON body `text` = Provided Input.
4. **Get Dictionary Value** `say`.
5. **Show Content** of that value (called Show Result before iOS 26); Siri reads it aloud.

Errors also carry `say`, so the Shortcut needs no branches. The first run asks to allow the connection, so the page tells people to run it once by hand.

**Expiry reminder:** the existing alerts job tells a key's owner on the bell 14 days before it expires, once (`kind api_key_expiring`, `dedupe_key = api_key:<id>`), and links to the key. Skip ended keys, keys made for 14 days or less, and keys that don't work anyway: one of the switches is off, or the owner left the household. The sweeper keeps the reminder until the key has expired, so it can't come twice. It doesn't depend on digest settings. `notification.household_id` is the key's household.

## 11. Tests that matter

- Access: wrong `typ`, `iss`, `aud`, expired, tampered, an ID token, `client-` subject, unknown person, disabled person, disconnected app, left or paused household, key states, flags, limits. Two first requests at once.
- An admin's token can do nothing an ordinary person's can't. The cookie fails on the public API; tokens and keys fail on `/api/v1`.
- Every operation × every single scope: allowed or `insufficient_scope`.
- Another household's ids answer 404, never 403.
- Replays: same key and body; same key, other body; two at once; after a rejection.
- Ticking through the API leaves the same rows as ticking in the app.
- Logs, audit and access log contain no token or key.
- E2E: create a key, add by text through the API, see it on the List with its name, revoke, get 401.

## 12. Later: the MCP server

Not built now, but nothing here may block it:

- It gets its own resource URI (`<origin>/api/mcp`), its own API in Pocket ID and its own `access.Verifier` audience. It shares `api_access`, `Grant`, the scopes and the Connected apps page. One assistant = one row per person, whichever resource it uses.
- New scopes `recipes:read` and `plan:read` join the same list.
- It will need protected resource metadata (RFC 9728) under `/.well-known/`, which the web server doesn't send to the app today. That is a server config change for then.
- Assistants identify themselves with a metadata document URL, which is why a URL client id already gets a readable name.

## 13. Pieces and order

| wave | piece | needs |
| --- | --- | --- |
| 1 | **pa-1** access core: migration, token and key checks, `/me`, management endpoints, real token check | Pocket ID set up (only for the real check) |
| 2 | **pa-2** List and Kitchen endpoints | pa-1 |
| 2 | **pa-3** Connected apps, static keys, guide and Admin screens | pa-1 |
| 3 | **pa-4** Siri, expiry reminder, e2e, What's new, flag on | pa-2, pa-3 |

pa-2 and pa-3 run in parallel: pa-2 is Go only, pa-3 is web only.
