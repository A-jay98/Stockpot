#!/usr/bin/env bash
# Build, sign and publish a release of origin/main without GitHub Actions,
# exactly like .github/workflows/release.yml does. cardea's updater picks it
# up from the release webhook or within five minutes.
#
#   RELEASE_SIGNING_KEY_FILE=~/.ssh/stockpot-release scripts/release.sh
#
# Needs: nix, an authenticated `gh` with push access, and the private key that
# the RELEASE_SIGNING_KEY secret holds. Run CHECK=1 to run `make check` first.
set -euo pipefail

repo=A-jay98/stockpot
key=${RELEASE_SIGNING_KEY_FILE:?set RELEASE_SIGNING_KEY_FILE to the release signing key}
[ -r "$key" ] || {
	echo "cannot read $key" >&2
	exit 1
}

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

gh repo clone "$repo" "$work/src" -- --quiet --depth 1 --branch main
cd "$work/src"
sha=$(git rev-parse HEAD)

# Tags are r<number>; take the next one after the highest published.
latest=$(gh release list -R "$repo" --limit 100 --json tagName \
	--jq '[.[].tagName | select(test("^r[0-9]+$")) | ltrimstr("r") | tonumber] | max // 0')
body=$(gh release view "r$latest" -R "$repo" --json body --jq .body 2>/dev/null || true)
if [[ $body == *"$sha"* ]]; then
	echo "r$latest is already built from $sha; nothing to do."
	exit 0
fi
tag="r$((latest + 1))"
echo "Releasing $tag from $sha"

if [ "${CHECK:-0}" = 1 ]; then
	nix develop -c make web-install check
else
	nix develop -c make web-install
fi
nix develop -c make release RELEASE_TAG="$tag" RELEASE_COMMIT="$sha"

# cardea verifies with `ssh-keygen -Y verify -I stockpot-release -n stockpot-release`.
ssh-keygen -Y sign -q -f "$key" -n stockpot-release dist/stockpot.tar.gz
printf 'stockpot-release %s\n' "$(ssh-keygen -y -f "$key")" >"$work/allowed_signers"
ssh-keygen -Y verify -q -f "$work/allowed_signers" -I stockpot-release -n stockpot-release \
	-s dist/stockpot.tar.gz.sig <dist/stockpot.tar.gz

gh release create "$tag" -R "$repo" dist/stockpot.tar.gz dist/stockpot.tar.gz.sig \
	--target "$sha" --title "$tag" --notes "Built from $sha." --latest

# Keep the newest 10 releases (best effort: the release is already out).
gh release list -R "$repo" --limit 100 --json tagName,createdAt \
	--jq 'sort_by(.createdAt) | reverse | .[10:] | .[].tagName' |
	xargs -r -n1 gh release delete -R "$repo" --yes --cleanup-tag ||
	echo "warning: pruning old releases failed" >&2

echo "Published https://github.com/$repo/releases/tag/$tag"
