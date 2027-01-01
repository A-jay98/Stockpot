# Stockpot public API

Use a household's List and Kitchen from your own apps and scripts.

- Base address: `https://stockpot.example.com/api/public/v1`. Settings → Connected apps shows the real addresses.
- Every request needs `Authorization: Bearer <token>`. The app's own cookies don't work here.
- Requests and answers are JSON, with names in `snake_case`. Amounts are decimal strings, such as `"1.5"`.
- The contract is [`api/public.yaml`](../api/public.yaml), also served without a token at `/api/public/v1/openapi.yaml`.

An admin has to switch the API on first (Admin → Connected apps). Until then every request gets 503 `api_off`.

An app acts as the person who connected it, in one household. That person can change an app's household, rename it or disconnect it in Connected apps. Admin actions, members, invites and settings are never in this API.

## Sign in with Pocket ID (recommended)

Pocket ID is the sign-in server; the app calls it J ID. It is a standard OAuth 2.0 server, and its addresses are at `https://id.example.com/.well-known/openid-configuration`.

Every sign-in asks for:

- `resource=https://stockpot.example.com/api/public`, so the token is issued for Stockpot. No trailing slash.
- the [scopes](#scopes) you need, and no others.
- `offline_access`, to stay signed in.

The access token lasts an hour. Use the refresh token to get the next one. **Each renewal returns a new refresh token that must replace the old one.** The old one works for one more minute, in case the answer got lost. Using it after that ends the sign-in, and the person has to approve the app again. A sign-in also ends when it isn't renewed for about 30 days.

The person must have signed in to Stockpot once before. Tokens that an app gets for itself (client credentials) are refused, because there is no person behind them.

### Apps: authorization code with PKCE

An admin adds your app in Pocket ID and gives it access to the Stockpot API. That gives you a client ID.

1. Open this in the person's browser:

   ```text
   https://id.example.com/authorize
     ?client_id=<client ID>
     &response_type=code
     &redirect_uri=https://app.example.com/callback
     &scope=list:read kitchen:read offline_access
     &resource=https://stockpot.example.com/api/public
     &code_challenge=<S256 challenge>
     &code_challenge_method=S256
     &state=<random>
   ```

2. Exchange the code that comes back:

   ```sh
   curl https://id.example.com/api/oidc/token \
     -d grant_type=authorization_code \
     -d client_id="$CLIENT" \
     -d redirect_uri=https://app.example.com/callback \
     -d code_verifier="$VERIFIER" \
     -d code="$CODE"
   ```

3. Renew it when it runs out:

   ```sh
   curl https://id.example.com/api/oidc/token \
     -d grant_type=refresh_token \
     -d client_id="$CLIENT" \
     -d refresh_token="$REFRESH_TOKEN"
   ```

### Scripts: device code

Scripts share one ready-made app, so once an admin has set that up you don't need one. Connected apps → Connect an app → A script shows its client ID, and this script with your own addresses filled in:

```sh
#!/bin/sh
# Shows the Stockpot List. Needs curl and jq.
ID='https://id.example.com'
API='https://stockpot.example.com/api/public'
CLIENT='your-client-id'
KEEP="$HOME/.stockpot-sign-in"  # one file per script

get() { printf '%s' "$1" | jq -r "$2" 2>/dev/null; }

# Each answer has a new refresh token. It must replace the old one.
keep() {
  new=$(get "$1" '.refresh_token // empty')
  [ -z "$new" ] || (
    umask 077; rm -f "$KEEP.new"
    printf '%s' "$new" > "$KEEP.new" && mv "$KEEP.new" "$KEEP"
  )
}

if [ ! -s "$KEEP" ]; then
  ask=$(curl -s "$ID/api/oidc/device/authorize" \
    -d "client_id=$CLIENT" -d "resource=$API" \
    --data-urlencode "scope=list:read offline_access")
  code=$(get "$ask" '.device_code // empty')
  [ "$code" ] || { echo "J ID said no: $ask"; exit 1; }
  echo "Open $(get "$ask" .verification_uri)"
  echo "and enter $(get "$ask" .user_code)"

  wait=$(get "$ask" '.interval // 5')
  left=$(get "$ask" '.expires_in // 900')
  while [ "$left" -gt 0 ]; do
    sleep "$wait"
    left=$((left - wait))
    # Secrets go through stdin or a file, so they don't show in the process list.
    answer=$(printf '%s' "$code" | curl -s "$ID/api/oidc/token" \
      -d grant_type=urn:ietf:params:oauth:grant-type:device_code \
      -d "client_id=$CLIENT" --data-urlencode device_code@-)
    case $(get "$answer" '.error // "none"') in
      none) break ;;
      "" | authorization_pending) ;;
      slow_down) wait=$((wait + 5)) ;;
      *) echo "Not connected: $(get "$answer" .error)"; exit 1 ;;
    esac
  done
  keep "$answer"
  [ -s "$KEEP" ] || { echo "Not connected: no approval in time."; exit 1; }
fi

answer=$(curl -s "$ID/api/oidc/token" \
  -d grant_type=refresh_token -d "client_id=$CLIENT" \
  --data-urlencode "refresh_token@$KEEP")
token=$(get "$answer" '.access_token // empty')
[ "$token" ] || { echo "Couldn't renew: $answer. On invalid_grant, delete $KEEP and run this again."; exit 1; }
keep "$answer"

printf 'Authorization: Bearer %s' "$token" | curl -s -H @- "$API/v1/list"
```

Only enter a code that your own script just showed you: whoever started the sign-in gets the access.

Give each script its own file for the refresh token. Two scripts that share one would replace each other's. All of a person's scripts are one line in Connected apps, so disconnecting it stops them all.

## Scopes

| scope | allows |
| --- | --- |
| `list:read` | See the List: items, amounts, stores and who added them |
| `list:add` | Add to the List, without seeing, changing or removing anything |
| `list:write` | Change the List: add, tick off, edit and remove items |
| `kitchen:read` | See the Kitchen: what there is, where it is and when it expires |
| `kitchen:write` | Change the Kitchen: add food, mark it low or used up |

A write scope doesn't include reading. Ask for both if you need both.

## Endpoints

The examples use curl 7.82 or newer, for `--json`:

```sh
API=https://stockpot.example.com/api/public/v1
TOKEN=<access token>
```

### `GET /me`

Any token. Who it acts for, the household, the app's name and the scopes.

```sh
curl "$API/me" -H "Authorization: Bearer $TOKEN"
```

### `GET /list`

`list:read`. What's on the List and not ticked. `?ticked=true` adds the ticked items that are still there.

```sh
curl "$API/list" -H "Authorization: Bearer $TOKEN"
```

Each item has `id`, `name`, `amount`, `unit`, `category`, `stores`, `note`, `added_by`, `added_via`, `added_at` and `ticked`.

### `POST /list/items`

`list:add` or `list:write`. Send text, or separate items, not both. At most 50 items and 4,000 characters.

```sh
curl "$API/list/items" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Idempotency-Key: $(uuidgen)" \
  --json '{"text": "milk, eggs and bread"}'
```

```json
{
  "added": ["Eggs", "Bread"],
  "already_on_list": ["Milk"],
  "items": [{ "id": "…", "name": "Eggs" }, { "id": "…", "name": "Bread" }],
  "say": "Added eggs and bread. Milk was already on the list."
}
```

`already_on_list` has what you sent that was there already, in your words. That isn't added twice, and the answer is still 200. `say` is one sentence for a voice assistant to speak.

Put commas, new lines or "and" between items. Words dictated without them ("milk eggs") are told apart when Stockpot can, and otherwise stay one item.

An item the household knows gets its usual amount and store unless you give others.

Separate items can say more. Only `name` is required:

```sh
curl "$API/list/items" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Idempotency-Key: $(uuidgen)" \
  --json '{"items": [{"name": "Milk", "amount": "2", "unit": "l", "store": "Corner shop", "note": "the blue one"}]}'
```

The store must be one the household has; an unknown name is refused with `unknown_store`, not created. Units are codes such as `g`, `kg`, `ml`, `l`, `ea`, `pack`, `can` and `tub` (all of them are in the contract), or words such as "litres".

### `PATCH /list/items/{id}`

`list:write`. Change any of `name`, `amount`, `unit`, `stores`, `note` and `ticked`. Ticking puts the item in the Kitchen, exactly as in the app, and unticking takes it back out. Only what you send changes: an empty text, or an empty list for `stores`, clears a field (not `name`). All of it applies or none. The answer is 204, without a body.

```sh
curl -X PATCH "$API/list/items/$ITEM" \
  -H "Authorization: Bearer $TOKEN" \
  --json '{"ticked": true}'
```

### `DELETE /list/items/{id}`

`list:write`. Deleting something twice is fine. The answer is 204, without a body.

```sh
curl -X DELETE "$API/list/items/$ITEM" -H "Authorization: Bearer $TOKEN"
```

### `GET /kitchen`

`kitchen:read`. Filters, all optional:

| parameter | meaning |
| --- | --- |
| `q` | part of the name, brand or ingredient |
| `place` | `fridge`, `freezer`, `pantry` or `other` |
| `expires_within` | days from today; includes what has expired |
| `low` | `true` for what is running low, `false` for the rest |
| `limit` | 100 unless you say otherwise, at most 500 |
| `cursor` | `next_cursor` from the previous answer, with the same filters, for the next page |

```sh
curl "$API/kitchen?place=fridge&expires_within=3" -H "Authorization: Bearer $TOKEN"
```

Each item has `id`, `name`, `amount_kind`, `amount`, `unit`, `portions`, `level`, `low`, `place`, `location`, `expires_on`, `expiry_kind` and `opened_on`. In the List and here, a field that isn't set is left out. Items come sorted by expiry date, then the ones without a date. There is a `next_cursor` only when there are more.

### `POST /kitchen/items`

`kitchen:write`. Text or items, as for the List. An item can have `amount`, `unit`, `place` and `expires_on`. Without a place it goes where it usually goes, and without a date its expiry is estimated.

```sh
curl "$API/kitchen/items" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Idempotency-Key: $(uuidgen)" \
  --json '{"items": [{"name": "Yogurt", "amount": "1", "unit": "tub", "place": "fridge", "expires_on": "2027-02-01"}]}'
```

### `PATCH /kitchen/items/{id}`

`kitchen:write`. Exactly one of `amount` (with a `unit` to change that too), `portions`, `level` (`full`, `most`, `half`, `low` or `almost_out`), `low`, or `used_up: true`. The answer is 204, without a body. Marking something low doesn't put it on the List.

```sh
curl -X PATCH "$API/kitchen/items/$ITEM" \
  -H "Authorization: Bearer $TOKEN" \
  --json '{"used_up": true}'
```

## Errors

Errors are problem documents (RFC 9457, `application/problem+json`). `code` is stable, so check that and not the text. `detail` is for a person to read and `say` for a voice assistant to speak.

```json
{
  "type": "about:blank",
  "title": "Forbidden",
  "status": 403,
  "code": "insufficient_scope",
  "required_scopes": ["list:add", "list:write"]
}
```

| status | `code` | what to do |
| --- | --- | --- |
| 400 | `bad_request` | The request isn't valid JSON or doesn't match the contract. |
| 401 | `invalid_token` | Renew the token. If that fails, ask the person to sign in again. A key that gets this is wrong, expired or revoked. |
| 403 | `insufficient_scope` | Ask for one of `required_scopes`. |
| 403 | `app_disconnected` | The person or an admin disconnected the app. Signing in again doesn't undo that; they can allow it again in Connected apps. |
| 403 | `no_account` | The person has to sign in to Stockpot once first. |
| 403 | `account_disabled` | An admin disabled the person's account. |
| 403 | `household_unavailable` | The person left the household, or it is paused. They can pick another for the app. |
| 403 | `person_required` | The token is for the app itself. Sign a person in. |
| 403 | `static_keys_off` | An admin turned static keys off. |
| 404 | `not_found` | It doesn't exist in this household, or was removed. |
| 409 | `already_used` | It was ticked, put away and used since, so it can't be unticked. |
| 413 | `payload_too_large` | Send at most 50 items, 4,000 characters and 64 KB. |
| 422 | `invalid_value` | `detail` says which value is wrong. |
| 422 | `nothing_to_add` | There was nothing readable in the text. |
| 422 | `unknown_store` | The household has no store of that name. |
| 422 | `no_place` | The household's Kitchen has no such place. |
| 422 | `no_list` | The household has no List. |
| 422 | `idempotency_key_reused` | That key was used for a different request. Make a new one. |
| 429 | `rate_limited` | Wait for `Retry-After` seconds. |
| 503 | `api_off` | An admin turned the API off. |
| 503 | `sign_in_unavailable` | The sign-in server can't be reached. Try again in a minute. |

## Limits

Each app or key may make 60 requests a minute, unless the admin set another limit. Past it you get 429 with `Retry-After`. All of a person's scripts share one connection, so they also share the limit.

## Retries

Send an `Idempotency-Key` (1 to 200 characters, such as a UUID) with every write. If you don't get an answer, send the same request with the same key: it is applied once, and you get the first answer again. Use a new key for each new request.

Retry on a lost connection, 429 and 5xx, and wait longer each time. Other errors won't fix themselves.

## Static keys (not recommended)

Use a static key only for something that can't sign in, such as a [Siri Shortcut](siri-shortcut.md). Everything else should [sign in with Pocket ID](#sign-in-with-pocket-id-recommended).

- Anyone who copies the key can use it. There is no sign-in behind it.
- It works until it expires or you revoke it, where an access token is useless after an hour.
- It's easy to leave in a script, a screenshot or a shared Shortcut.

Make one in Settings → Connected apps → Create a static key. Tick only what it needs, and keep it as short-lived as you can: it lasts at most a year. Stockpot shows it once and keeps only a hash. It goes in the same header:

```sh
curl "$API/list/items" \
  -H "Authorization: Bearer $STOCKPOT_KEY" \
  --json '{"text": "milk"}'
```

Never put a key in a web page, a repository or anything you share. Keys start with `stockpot_key_`, so secret scanners can find them. If one leaks, revoke it in Connected apps; it stops working on the next request. Nothing but a key's name can change, so to change what it can do, make a new one and revoke the old one.

Two weeks before a key expires, its owner gets a reminder on the bell.
