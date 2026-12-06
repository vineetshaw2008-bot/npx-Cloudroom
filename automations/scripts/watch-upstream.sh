#!/usr/bin/env bash
# Zero-token upstream watcher. Exits silently when there is nothing new.
# Never advances the ledger: that happens only after a digest is posted.
set -euo pipefail

# The loop runner copies this file out of the repo, so do not derive the root
# from $BASH_SOURCE. Override with CLOUDROOM_REPO when the checkout moves.
repo_root="${CLOUDROOM_REPO:-/root/code/npx-Cloudroom}"
if [ ! -d "$repo_root/.git" ]; then
  echo "watcher: $repo_root is not a git checkout" >&2
  exit 1
fi
cd "$repo_root"

state_dir="$repo_root/automations/state"
mkdir -p "$state_dir"
seen="$state_dir/seen.txt"
pending="$state_dir/pending.json"
touch "$seen"

upstream_url="https://github.com/davidondrej/cloudroom.git"
if ! git remote get-url upstream >/dev/null 2>&1; then
  git remote add upstream "$upstream_url"
fi

# Offline, rate-limited, or upstream down: say nothing, try again next tick.
if ! git fetch --quiet upstream main 2>/dev/null; then
  exit 0
fi

upstream_sha="$(git rev-parse upstream/main)"

# Newest upstream commits the fork does not contain, oldest first, then drop
# the ones already recorded in the ledger.
mapfile -t recent < <(git rev-list --reverse --max-count=200 upstream/main --not HEAD)

declare -a unseen=()
for sha in "${recent[@]}"; do
  if ! grep -qx "$sha" "$seen"; then
    unseen+=("$sha")
  fi
done

if [ "${#unseen[@]}" -eq 0 ]; then
  rm -f "$pending"
  exit 0
fi

count="${#unseen[@]}"
oldest="$(git show -s --format=%h "${unseen[0]}")"
newest="$(git show -s --format=%h "${unseen[count-1]}")"

{
  printf '{\n'
  printf '  "checked_at": "%s",\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf '  "upstream_head": "%s",\n' "$upstream_sha"
  printf '  "count": %s,\n' "$count"
  printf '  "oldest": "%s",\n' "$oldest"
  printf '  "newest": "%s",\n' "$newest"
  printf '  "commits": [\n'
  first=1
  for sha in "${unseen[@]}"; do
    [ "$first" -eq 1 ] || printf ',\n'
    first=0
    printf '    {"sha": "%s", "subject": "%s"}' \
      "$sha" "$(git show -s --format=%s "$sha" | sed 's/\\/\\\\/g; s/"/\\"/g')"
  done
  printf '\n  ]\n'
  printf '}\n'
} > "$pending.tmp"
mv "$pending.tmp" "$pending"

# Desktop notice where the platform supports it. No output: the loop stays quiet.
if command -v notify-send >/dev/null 2>&1; then
  notify-send -a Cloudroom "Upstream: ${count} new commit(s)" "${oldest}..${newest} — open Loops and press Run now." 2>/dev/null || true
fi

exit 0
