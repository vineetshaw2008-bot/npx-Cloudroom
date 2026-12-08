# Cloudroom

- `core/`: the Rust core. Keep one Rust package and one service; apps call its API. From `core/`, run `cargo fmt --check`, `cargo clippy --locked --all-targets -- -D warnings`, and `cargo test --locked --all-targets`.
- `gui/`: the desktop app, built on BB. Build and checks: [gui/README.md](gui/README.md).
- `skills/`: built-in skills the app gives every agent.
- Keep credentials and internal notes in ignored files. Keep upstream license notices.

## Memory budget

Cloudroom must fit a 4 GB box: the whole app stays under ~1 GB RSS, leaving ~3 GB for agents. That is the product, not a later optimization pass. Reference: <https://github.com/get-bb/bb>.

- Measure before shipping. Report RSS of core, server, host-daemon, and the app after any change that adds code to a long-running process. A feature that raises the steady-state floor is a regression.
- No new always-on processes. Fold work into the existing core, server, or host-daemon. No extra runtimes, no second bundled Node, no Electron-style shell.
- Load on demand. Models, plugin catalogs, skill listings, and UI panels load lazily; caches stay bounded and release on idle.
- Judge dependencies by their install and memory cost, not only their API. No heavy transitive trees without approval.
- Features are cheap to add and expensive to run. Ship the smaller design: fewer files, fewer timers, fewer background watchers.
- Agents: apply this rule to every ticket. If a task cannot be done without breaking the budget, say so before coding.
