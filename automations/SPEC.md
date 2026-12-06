# Upstream tracking automation — spec

Status: locked 2026-12-06. No code, no loop, no scripts built yet.
Owner decisions are recorded here; changing them means editing this file first.

## Purpose

Track every commit that lands in `davidondrej/cloudroom` (`main`) and turn it into
a decision the owner can make without reading upstream's history.

Non-goals:

- Never merge upstream into `npx` automatically.
- Never push to the fork without an explicit instruction.
- Never decide what "the fork's style" is. That is the owner's call, per item.

## Glossary

- **Upstream** — `https://github.com/davidondrej/cloudroom`, branch `main`. Public.
- **Fork** — this repository. Distribution layer for `npx cloudroom-npx`.
- **Ledger** — append-only record of every upstream SHA seen and its decision.
- **Digest** — the review message for one batch of new upstream commits.
- **Item** — one reviewable unit in a digest. Usually a feature/PR, not a raw commit.
- **Cluster** — items that share commits, files, or a dependency edge.
- **Handoff** — the detailed per-cluster document an applying agent reads.
- **Apply** — turning approved items into commits on `sync/upstream`.

## Locked decisions

1. **No blind merge.** The daily `sync-upstream.yml` merge is disabled. See ADR 0001.
2. **Two passes, not one.** Pass 1 summarises *every* new commit cheaply and builds the
   dependency graph. Pass 2 deep-reads only the clusters the owner selects.
3. **Local first.** Upstream is mirrored locally; the fork is pushed only when the
   owner says so.
4. **Manual agent runs.** A zero-token script watcher detects new commits. The agent
   runs only on Run now.
5. **One rolling branch.** Approved items accumulate on `sync/upstream`. One PR per
   batch, opened only on instruction.
6. **Isolated apply.** Applying spawns a child thread with a fresh worktree.
7. **Owner approves in the review thread** using shorthand. Ambiguity is asked back
   once, then parked as `needs-you`.
8. **Fail closed.** Any failure leaves the ledger untouched and says so once.
9. **Durable docs are committed, runtime state is ignored.** See "Data layout".

## Pipeline

```
watcher (script, 0 tokens, every 5 min while Cloudroom runs)
  └─ new SHAs? write automations/state/pending.json, desktop notice, exit
       └─ owner presses Run now
            └─ pass 1: summarise ALL new commits + cluster + graph
                 └─ owner replies: take / skip / mod / deep / go
                      └─ pass 2: handoff for selected clusters
                           └─ apply: child thread, worktree, sync/upstream
                                └─ checks pass → wait for owner's push instruction
```

### Pass 1 — full coverage, cheap

Every new upstream commit is covered. Cost is bounded by metadata, not diffs:

- `git log --format` (SHA, author, date, subject, body) for the range.
- `--name-status` per commit (file list only, no hunks).
- PR association via `gh api repos/davidondrej/cloudroom/commits/<sha>/pulls`.
- Grouping: release commits (`Publish GUI vN and core x.y.z`) collapse into the
  feature commits they ship. They never become their own item.

Output per item: one line, files touched, `requires:`, `collides:`, `risk:`.
Output per batch: a Mermaid graph. No diff bodies in pass 1.

### Pass 2 — selected clusters only

Hard cap: **10 items and ~1,500 diff lines per run**. Over the cap, the run says
`N queued` and stops. Deep reads include the real diff, the fork's current version of
each touched file, and the conflict forecast.

### Dependency and collision rules

- `requires:` — the item does not build or make sense without the other one.
- `collides:` — the item touches a file the fork has modified. Computed against the
  fork's divergence set, not guessed.
- An approved item whose prerequisite was skipped is **blocked**, not applied.
- A collision is never auto-resolved. It escalates with both versions quoted.

### Approval syntax

```
take <sha|cluster>          apply as-is
skip <sha|cluster>: reason  record and never ask again
mod <sha|cluster>: note     apply with the owner's constraint
deep <sha|cluster>          pass 2 on this cluster only
go                          apply everything approved in this batch
push                        open the PR for sync/upstream
```

## Digest format

```
## Upstream batch <date> — <n> commits, <m> items

<Mermaid graph: feature → commits → fork impact>

### 1. <item title>  `<sha>`
what it does · files · requires · collides · risk
```

Mermaid is the graph format: it renders in Cloudroom and on GitHub, adds no dependency.

## Data layout

Committed (durable, reviewable):

```
automations/SPEC.md
automations/decisions/0001-local-first-no-blind-merge.md
automations/scripts/watch-upstream.sh
automations/scripts/collect.sh
automations/inbox/.gitkeep
```

Ignored (volatile):

```
automations/state/          ledger.json, pending.json, cursor
automations/inbox/<batch>/  raw logs, per-commit summaries, handoffs
```

## Triggers

- **Watcher** — local script-only loop, `--every 5m`, no agent, 0 tokens. Fetches
  upstream, compares to the ledger, writes `pending.json`, notifies. Runs only while
  Cloudroom runs, so starting the app is the "start tracking" trigger.
- **Run now** — the Loops panel button or `room-cli loop run <id>`. Starts pass 1.
- No cron, no daily schedule, no cloud runs.

## Git topology

- `upstream/main` — local mirror, fetched read-only. Never checked out.
- `npx` — the fork's default branch. The automation never commits to it directly.
- `sync/upstream` — rolling branch for approved items.
- Push happens only on the owner's `push` instruction, after `git pull --rebase`.

## Failure handling

- Network, `gh` auth, or rate limit failure: no state advance, one short note, retry
  on the next tick.
- Upstream force-push or deleted SHA: mark `upstream-rewritten`, re-digest the
  replacement.
- Backlog: oldest first, no truncation of pass 1 coverage.
- Dirty working tree: analysis only, never checkout/reset. Apply refuses and says why.

## Not built yet

- `automations/scripts/*.sh`
- the local watcher loop and the review loop
- the child-thread apply flow
- the first digest
