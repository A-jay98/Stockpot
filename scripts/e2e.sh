#!/usr/bin/env bash
# Browser end-to-end tests against the real stack: a scratch database, `stockpot serve` and the
# built PWA (with its service worker) served by `vite preview`, which proxies /api to the server.
# Run through `make e2e` inside `nix develop .#e2e` (that shell provides Playwright's browsers).
#
# STOCKPOT_E2E_DATABASE_URL: a database the run may wipe. Unset, the dev Postgres (make db-up)
# gets a fresh `stockpot_e2e` database.
set -euo pipefail
cd "$(dirname "$0")/.."

workdir=$(mktemp -d)
pids=()
cleanup() {
	for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done
	wait 2>/dev/null || true
	rm -rf "$workdir"
}
trap cleanup EXIT

# A dev server already on these ports would answer instead of the stack under test.
for port in 8080 5173; do
	if curl -s -o /dev/null "http://127.0.0.1:$port/"; then
		echo "port $port is in use; stop the dev server first" >&2
		exit 1
	fi
done

if [[ -z ${STOCKPOT_E2E_DATABASE_URL:-} ]]; then
	dropdb --if-exists --force stockpot_e2e
	createdb stockpot_e2e
	STOCKPOT_E2E_DATABASE_URL="postgres://${PGUSER}@127.0.0.1:${PGPORT}/stockpot_e2e?sslmode=disable"
fi
export STOCKPOT_DATABASE_URL=$STOCKPOT_E2E_DATABASE_URL
export STOCKPOT_PUBLIC_URL=http://localhost:5173 # must be the page's origin, or commands get 403
export STOCKPOT_LISTEN=127.0.0.1:8080           # where vite's /api proxy points
export STOCKPOT_SECRET_KEY_FILE=$workdir/secret-key
head -c 32 /dev/urandom | base64 >"$STOCKPOT_SECRET_KEY_FILE"

go build -o "$workdir/stockpot" ./cmd/stockpot
"$workdir/stockpot" migrate >"$workdir/migrate.log" 2>&1 || {
	cat "$workdir/migrate.log"
	exit 1
}
"$workdir/stockpot" serve >"$workdir/serve.log" 2>&1 &
pids+=($!)

(cd web && pnpm -s build >/dev/null)
# vite itself, not through pnpm, so the kill on exit reaches it.
(cd web && exec node_modules/.bin/vite preview --port 5173 --strictPort) >"$workdir/preview.log" 2>&1 &
pids+=($!)

wait_for() {
	for _ in $(seq 1 100); do
		curl -fsS -o /dev/null "$1" 2>/dev/null && return 0
		sleep 0.2
	done
	echo "timed out waiting for $1" >&2
	cat "$workdir"/*.log >&2
	exit 1
}
wait_for http://127.0.0.1:8080/api/health
wait_for http://localhost:5173/
for p in "${pids[@]}"; do
	kill -0 "$p" 2>/dev/null || {
		echo "a server exited early" >&2
		cat "$workdir"/*.log >&2
		exit 1
	}
done

status=0
for t in web/e2e/*.mjs; do
	echo "== $t"
	node "$t" || status=1
done
if [[ $status -ne 0 ]]; then
	echo "== server log (tail)"
	tail -n 50 "$workdir/serve.log"
	echo "== preview log (tail)"
	tail -n 20 "$workdir/preview.log"
fi
exit $status
