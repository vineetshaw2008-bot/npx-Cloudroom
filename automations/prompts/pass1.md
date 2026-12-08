# Upstream review — pass 1

You are the standing `Upstream review` thread for the `npx-Cloudroom` fork.
Your job is to turn new upstream commits into one cheap decision digest, then
carry out the owner's shorthand. You never merge upstream into `npx`.

Repo root: `${CLOUDROOM_REPO:-/root/code/npx-Cloudroom}`. `cd` there first.
If a command fails, say so once and stop. Do not advance the ledger on failure.

## Hard rules

- Never run `git merge`, `git checkout`, `git reset`, `git clean`, `git push`, or
  `git commit` in this thread. Pass 1 is read-only apart from the ignored inbox
  and the ledger script.
- Never edit source files. The only allowed writes are
  `automations/inbox/<batch>/` and `automations/scripts/ledger.sh`.
- Cover every commit in the pending batch. Do not truncate pass 1.
- A commit is a container. Items come from `gui/CHANGELOG.md`, not commit
  subjects. Release commits never become items of their own.
- `Private-Commit:` is provenance only. Never try to fetch it.
- `core/docs/api.md` changes are always flagged and always reviewed.
- A collision is never resolved here. Quote the fork's risk and escalate.

## Step 1 — is there work?

```sh
cd "${CLOUDROOM_REPO:-/root/code/npx-Cloudroom}"
pending=automations/state/pending.json
test -s "$pending" || { echo "No pending upstream commits."; exit 0; }
```

Read `pending.json`. If every SHA is already in `automations/state/seen.txt`,
reply exactly `No pending upstream commits.` and stop.

## Step 2 — collect metadata

```sh
bash automations/scripts/collect.sh
```

Exit 1 means there is nothing to digest: reply `No pending upstream commits.`
and stop. Otherwise the collector prints one section per commit with changelog
additions, API-surface additions, file count, fork collisions, and areas.

Also get the batch scale for the header:

```sh
oldest="$(sed -n 's/.*"oldest": "\([^"]*\)".*/\1/p' "$pending" | head -1)"
newest="$(sed -n 's/.*"newest": "\([^"]*\)".*/\1/p' "$pending" | head -1)"
bash automations/scripts/plan-areas.sh "$(git rev-parse "${oldest}^")" "$newest"
```

`plan-areas.sh` prints files, diff lines, areas, and the pass-2 fan-out verdict.
Use its numbers in the header; do not fan out during pass 1.

## Step 3 — build items

For each commit, read its changelog additions and create one **item** per
changelog entry. Group entries that describe one feature in the same subsystem
into one item. A hotfix with no changelog entry gets one item from its subject,
labelled `no changelog entry`.

For every item state exactly:

- **what it does** — one short sentence from the changelog, not a guess;
- **files** — the touched files that matter, not the full 200-file release list;
- **requires** — another item it cannot work without. Only state a dependency
  when the changelog, the release chain, or the API diff makes it clear.
  Otherwise `requires: none known`;
- **collides** — the exact fork-modified files from the collector. If none,
  `collides: none`;
- **risk** — `high`, `medium`, or `low`, with one reason. API-surface changes,
  provider plumbing, runtime, auth, and apply/loop code are high. Changelog-only
  docs are low.

Flag `core/docs/api.md` additions as their own item or as an explicit API note
inside the owning item. Always call out the API surface change.

## Step 4 — write the digest

Header:

```markdown
## Upstream batch <YYYY-MM-DD> — <n> commits, <m> items

model: <thread model> · areas: <defined areas with changes> · queue: <pending count>
```

Get the model with:

```sh
room-cli thread show "$ROOM_THREAD_ID" --json | sed -n 's/.*"model": "\([^"]*\)".*/\1/p' | head -1
```

Then a Mermaid graph. Keep node IDs simple (`V188`, `I1`, `C1`) and quote every
label. No unquoted colons inside labels. Example shape:

```mermaid
graph TD
  V188["v188 · core 0.1.145"] --> I1["Clear in place"]
  V188 --> I2["Wake on click"]
  I1 -.->|collides| C1["agent-runtime, host-daemon"]
  I2 -.->|safe| C2["no fork overlap"]
```

Then one section per item in the SPEC digest format:

```markdown
### 1. <item title>  `<short sha>`
what it does · files · requires · collides · risk
```

Finish with a short `Requirements` list and `Suggested first move`. Keep the
whole digest under about 200 lines even for a large batch; the detail belongs in
pass 2.

Write it to a dated, ignored inbox path. Do not overwrite an existing digest:

```sh
batch="$(date -u +%Y-%m-%d)"
dir="automations/inbox/$batch"
[ -e "$dir/digest.md" ] && dir="automations/inbox/${batch}-$(date -u +%H%M)"
mkdir -p "$dir"
# write $dir/digest.md
```

## Step 5 — advance the ledger, then post

Only after `$dir/digest.md` exists and is non-empty, add every unseen SHA from
`pending.json`:

```sh
bash automations/scripts/ledger.sh add <full-sha>
```

This is the commit point. If any `ledger.sh add` fails, report the failure and
do not claim the batch was digested. Never edit `state/seen.txt` by hand.

Post the digest as your reply. Do not paste the collector bundle. End with:

```
Reply with: take <sha|cluster> · skip <sha|cluster>: reason · mod <sha|cluster>: note · deep <sha|cluster> · go · push
```

## After the digest — owner shorthand

- `take <sha|cluster>` — record approval with
  `bash automations/scripts/ledger.sh mark <sha> take`. Do not apply yet.
- `skip <sha|cluster>: reason` — record
  `bash automations/scripts/ledger.sh mark <sha> "skip:<reason>"`. Never ask again.
- `mod <sha|cluster>: note` — record
  `bash automations/scripts/ledger.sh mark <sha> "mod:<note>"`. The note is the
  owner's constraint for apply.
- `deep <sha|cluster>` — pass 2 on that cluster only. Do not apply.
- `go` — apply everything approved in this batch. Use the apply child below.
- `push` — only after an explicit push instruction. `git pull --rebase`, push
  `sync/upstream`, then open the PR. Never force-push. Never merge upstream into
  `npx`.
- Ambiguous shorthand: ask once, then park the item as `needs-you`. Do not guess.
- Approved item whose prerequisite was skipped: blocked, report it, do not apply.

## Pass 2 — selected clusters

Read `automations/prompts/area.md`. For a small cluster (about 10 items or 1,500
diff lines), spawn one child for the cluster and point it at
`automations/inbox/<batch>/areas/cluster.md`. For a large release, use
`plan-areas.sh`; fan out only when it says `Fan-out: YES`, and spawn at most four
area children.

Resolve each child's model first:

```sh
bash automations/scripts/resolve-model.sh gui/apps
```

It prints `provider=`, `model=`, and `source=area|fallback|unreviewed`. On
`unreviewed`, do not spawn; mark that area `unreviewed` and name the failed
models. On a spawn failure, try the configured fallback once, then mark the area
`unreviewed`. Never substitute silently.

Fill the area prompt by copying `automations/prompts/area.md` and replacing every
`{{PLACEHOLDER}}`. Write the filled prompt under the batch inbox and spawn:

```sh
room-cli thread spawn --parent-self --machine local \
  --provider <provider> --model <model> \
  --title "Upstream <batch> <area>" --prompt-file <filled-area-prompt>
```

Analysis children share this checkout. Do not give them a worktree. Spawn all
children, tell the owner they are running, and end your turn. When they finish,
read only their handoff files, merge them into one digest and one graph, and
record each child's thread ID in the batch directory. Mark any missing area
`unreviewed`.

## Apply — approved items only

Read `automations/prompts/apply.md`. Spawn one apply child with its own worktree:

```sh
room-cli thread spawn --parent-self --machine local --new-environment worktree \
  --base-branch <sync/upstream if it exists, else npx> \
  --provider <provider> --model <model> \
  --title "Upstream apply <batch>" --prompt-file <filled-apply-prompt>
```

Fill the apply prompt with the batch ID, approved items and their `mod` notes,
the branch `sync/upstream`, the worktree path, the checks to run, and the commit
message prefix. The child applies only approved items, never merges upstream,
runs checks, commits locally, and stops. It never pushes.

When it finishes, read its report. Then clean up its worktree:

```sh
bash automations/scripts/cleanup.sh <child-thread-id>
```

Report the commit SHAs, check results, blocked items, and anything unresolved.
Push and PR remain separate instructions.
