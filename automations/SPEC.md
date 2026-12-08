# Upstream tracking automation — spec

Status: locked 2026-12-08. Design settled. Implementation in `IMPLEMENTATION.md`.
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
- **Item** — one changelog entry, or a group of entries in the same subsystem.
- **Cluster** — items that share commits, files, or a dependency edge.
- **Area** — one of `gui/apps`, `gui/packages`, `gui/plugins`, `core`.
- **Fan-out** — pass 2 splitting one large release across up to four area children.
- **Handoff** — the per-area document a child writes for the review thread.
- **Apply** — turning approved items into commits on `sync/upstream`.

## Locked decisions

1. **No blind merge.** The scheduled `sync-upstream.yml` merge is disabled. See ADR 0001.
2. **Two passes, not one.** Pass 1 summarises *every* new commit cheaply and builds the
   dependency graph. Pass 2 deep-reads only the clusters the owner selects.
3. **Local first.** Upstream is mirrored locally; the fork is pushed only when the
   owner says so.
4. **Manual agent runs.** A zero-token script watcher detects new commits. The agent
   runs only on Run now.
5. **One rolling branch.** Approved items accumulate on `sync/upstream`. One PR per
   batch, opened only on instruction.
6. **Owner approves in the review thread** using shorthand. Ambiguity is asked back
   once, then parked as `needs-you`.
7. **Fail closed.** Any failure leaves the ledger untouched and says so once.
8. **Durable docs are committed, runtime state is ignored.** See "Data layout".
9. **The review loop runs in a visible thread.** `--target-thread` re-prompts a
   dedicated `Upstream review` thread, so the owner can watch it, stop it, and change
   its model. Never a background fresh-thread loop.
10. **The thread's model is the loop's model.** Re-prompt loops use the target thread's
    agent. The owner changes it with the thread's model picker or
    `room-cli thread update --model`, and the next run uses it. No loop edit needed.
11. **Fan-out belongs to pass 2 and is per area, never per commit.** One release over
    **120 files or 4,000 diff lines** splits across at most **4** area children.
    A batch of 30–50 commits is pass-1 work; deep-dive its clusters.
12. **Analysis children share the checkout, read-only.** Only apply children get a
    worktree, and the parent removes it (archive thread → delete environment).
13. **Models are configurable.** The review thread's model is chosen in Cloudroom. Area
    children read `automations/config.json`, fall back in order, and report the model
    they actually used.

## What upstream history actually is

Verified 2026-12-06, and it changes the unit of review:

- Public `main` is **release snapshots**, not feature commits. A release commit can be
  226 files and +13.7k lines. There is no per-feature history to read.
- Each release carries `Private-Commit: <sha>`. Development happens in a private repo;
  that SHA is a provenance pointer, not something we can fetch.
- `gui/CHANGELOG.md` is the only human-written feature list upstream publishes. It is
  the primary input for items.
- `core/docs/api.md` is the API surface. Its diff is the highest-risk signal for the fork.

So an **item** is a changelog entry, not a commit. A commit is a container. Release
commits never become items of their own.

## Pipeline

```
watcher (script, 0 tokens, every 5 min while Cloudroom runs)
  └─ new SHAs? write automations/state/pending.json, desktop notice, exit
       └─ owner presses Run now
            └─ pass 1 in the Upstream review thread: ALL commits, metadata only, graph
                 └─ owner replies: take / skip / mod / deep / go
                      └─ pass 2: selected clusters
                           ├─ small: one agent reads the diff
                           └─ large (>120 files / >4k lines): up to 4 area children
                                └─ each child writes a handoff, parent merges + graph
                                     └─ apply: worktree child, sync/upstream, checks
                                          └─ owner says push → PR
```

### Pass 1 — full coverage, cheap

Every new upstream commit is covered. Cost is bounded by metadata, not diffs:

- `git log --format` (SHA, author, date, subject, body) for the range.
- `--name-status` per commit (file list only, no hunks).
- `gui/CHANGELOG.md` additions: one item per entry, grouped by subsystem.
- `core/docs/api.md` additions: flagged separately, always reviewed.
- `Private-Commit:` recorded as provenance only.
- Collision count against the fork's divergence set, per commit.

Output per item: one line, files touched, `requires:`, `collides:`, `risk:`.
Output per batch: a Mermaid graph. No diff bodies in pass 1.

### Pass 2 — selected clusters

Small cluster: one agent, 10 items / ~1,500 diff lines. Over the cap, say `N queued`.

Large release: fan out by area, max 4 children. Each child:

- gets one area and the exact file list for it;
- reads the diff and the fork's current version of each touched file;
- writes `automations/inbox/<batch>/areas/<area>.md`;
- returns a 15-line summary, never its transcript;
- reports the model it used and any fallback.

The parent reads the area files only, then merges them into one digest and one graph.

### Fan-out trigger

Fan out only when all are true:

1. this is pass 2, not pass 1;
2. the release exceeds 120 files **or** 4,000 diff lines;
3. at least two areas have real changes (a single-area release gets one agent).

### Dependency and collision rules

- `requires:` — the item does not build or make sense without the other one.
- `collides:` — the item touches a file the fork has modified.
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

model: <thread model> · areas: <n> · queue: <n>

<Mermaid graph: release → items → fork impact>

### 1. <item title>  `<sha>`
what it does · files · requires · collides · risk
```

Mermaid renders in Cloudroom and on GitHub and adds no dependency.

## Model control

- **Review thread** — choose the model in the thread UI or with
  `room-cli thread update --model`. `--provider` plus `--model` switches harness in
  place. The next loop run uses it.
- **Area children** — `automations/config.json`:

```json
{
  "areas": {
    "gui/apps":     { "provider": "acp-opencode", "model": "opencode/deepseek-v4.1-flash-free" },
    "gui/packages": { "provider": "acp-opencode", "model": "opencode/deepseek-v4.1-flash-free" },
    "gui/plugins":  { "provider": "acp-opencode", "model": "opencode/deepseek-v4.1-flash-free" },
    "core":         { "provider": "acp-opencode", "model": "opencode/deepseek-v4.1-flash-free" }
  },
  "fallback": [
    { "provider": "acp-kilo", "model": "kilo/kilo-auto/free" }
  ]
}
```

- Before a deep run the digest lists the current model and the available models for the
  configured provider (`room-cli provider models <id>`), so the owner can switch.
- Antigravity has no models on this machine (`agy acp --login` missing). Kilo free is
  the working fallback.
- On spawn failure: next fallback, then mark the area `unreviewed` and name the model
  that failed. Never substitute silently.

## Child lifecycle

1. Parent spawns: `room-cli thread spawn --parent-self --machine local
   --provider <p> --model <m> --prompt-file <area prompt>`.
2. Child writes its handoff to the shared checkout path, not its worktree.
3. Parent waits, reads the handoff, records the child thread ID.
4. Apply child runs in a worktree, edits, runs checks, commits to `sync/upstream`.
5. When an apply child is done: `room-cli thread archive <id>`, then
   `room-cli environment delete <envId>`. Archive first; delete refuses while live.

Analysis children do not get worktrees. Four checkouts of a large repo for read-only
work buys nothing and costs disk and time.

## Data layout

Committed:

```
automations/SPEC.md
automations/IMPLEMENTATION.md
automations/config.json
automations/decisions/
automations/scripts/watch-upstream.sh
automations/scripts/collect.sh
automations/inbox/.gitkeep
```

Ignored:

```
automations/state/seen.txt       SHAs already digested or decided
automations/state/pending.json   watcher output for the next run
automations/inbox/<batch>/       collector output, area handoffs, digest
```

## Loop snapshot rule

`room-cli loop create --script-file` copies the script into the loop. Editing
`automations/scripts/*.sh` does not change what runs until:

```
room-cli loop update <loopId> --project proj_ht6svf2z25 \
  --script-file /root/code/npx-Cloudroom/automations/scripts/watch-upstream.sh \
  --host host_fg2tyrdvwf --interpreter bash
```

The scripts resolve the checkout from `CLOUDROOM_REPO`, defaulting to
`/root/code/npx-Cloudroom`, never from `$BASH_SOURCE`.

## Triggers

- **Watcher** — local script-only loop, `--every 5m`, no agent, 0 tokens. Runs only
  while Cloudroom runs, so starting the app is the "start tracking" trigger.
- **Run now** — the Loops panel button or `room-cli loop run <id>`. Starts pass 1 in
  the review thread.
- No cron, no daily schedule, no cloud runs.

## Git topology

- `upstream/main` — local mirror, fetched read-only. Never checked out.
- `npx` — the fork's default branch. The automation never commits to it directly.
- `sync/upstream` — rolling branch for approved items.
- Push happens only on the owner's `push` instruction, after `git pull --rebase`.

## Failure handling

- Network, `gh` auth, or rate limit failure: no state advance, one short note, retry.
- Upstream force-push or deleted SHA: mark `upstream-rewritten`, re-digest.
- Backlog: oldest first, no truncation of pass 1 coverage.
- Dirty working tree: analysis only, never checkout/reset. Apply refuses and says why.
- One area child fails: digest still ships, that area marked `unreviewed`.

## Built

- `automations/scripts/watch-upstream.sh` — zero-token watcher, tested.
- `automations/scripts/collect.sh` — pass 1 collector, tested.
- `automations/config.json` — per-area models and the Kilo fallback.
- `automations/scripts/ledger.sh` — append-only `seen.txt` and `decisions.md`.
- `automations/scripts/plan-areas.sh` — per-area scale and fan-out verdict.
- `automations/scripts/resolve-model.sh` — config → fallback → unreviewed.
- `automations/prompts/{pass1,area,apply}.md` — review, area, and apply contracts.
- `automations/scripts/cleanup.sh` — archive, delete, verify (parked or destroyed).
- `automations/test/collect.test.sh` — 77 fixture assertions, no new dependencies.
- Watcher loop `auto_7jb4-woiag4`, every 5 minutes.
- Review thread `thr_qhsegwu8ze` (`Upstream review`).
- Review loop `auto_zzrdmsxj1am`, paused for manual Run now, targets the thread.
- First full pass-1 digest: `automations/inbox/2026-12-08/digest.md` (ignored).

## Not built yet

Nothing in `IMPLEMENTATION.md` remains. Push and PR stay manual by design.
