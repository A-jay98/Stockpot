type Addresses = { signInServer: string; resource: string; clientId: string }

/** One word for sh, whatever is in it. */
const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`

/**
 * A script that signs in with the device code flow and reads the List, in the steps a person
 * reads it in. Joined they are one file that runs; docs/public-api.md has the same script.
 */
export function deviceScript({ signInServer, resource, clientId }: Addresses) {
  const setup = `#!/bin/sh
# Shows the Stockpot List. Needs curl and jq.
ID=${quote(signInServer)}
API=${quote(resource)}
CLIENT=${quote(clientId)}
KEEP="$HOME/.stockpot-sign-in"  # one file per script

get() { printf '%s' "$1" | jq -r "$2" 2>/dev/null; }

# Each answer has a new refresh token. It must replace the old one.
keep() {
  new=$(get "$1" '.refresh_token // empty')
  [ -z "$new" ] || (
    umask 077; rm -f "$KEEP.new"
    printf '%s' "$new" > "$KEEP.new" && mv "$KEEP.new" "$KEEP"
  )
}`

  const signIn = `if [ ! -s "$KEEP" ]; then
  ask=$(curl -s "$ID/api/oidc/device/authorize" \\
    -d "client_id=$CLIENT" -d "resource=$API" \\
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
    answer=$(printf '%s' "$code" | curl -s "$ID/api/oidc/token" \\
      -d grant_type=urn:ietf:params:oauth:grant-type:device_code \\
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
fi`

  const use = `answer=$(curl -s "$ID/api/oidc/token" \\
  -d grant_type=refresh_token -d "client_id=$CLIENT" \\
  --data-urlencode "refresh_token@$KEEP")
token=$(get "$answer" '.access_token // empty')
[ "$token" ] || { echo "Couldn't renew: $answer. On invalid_grant, delete $KEEP and run this again."; exit 1; }
keep "$answer"

printf 'Authorization: Bearer %s' "$token" | curl -s -H @- "$API/v1/list"`

  return { setup, signIn, use, whole: `${setup}\n\n${signIn}\n\n${use}\n` }
}
