# cloudroom-npx

Run Cloudroom locally with one command.

## Quick start

Stable channel (recommended):

```bash
npx cloudroom-npx@latest
```

Nightly channel, built from the latest synced `npx` branch:

```bash
npx cloudroom-npx@nightly
```

Wait for the ready block, then open the `app` URL it prints, for example:

```text
app    http://127.0.0.1:41886
```

By default, npx trusts browsers and local processes on this machine's loopback
connection, so the bare URL opens the app with no login, cookie, or caller
token. A request from another machine is still refused. Set
`ROOM_CALLER_AUTH=required` (or the legacy `BB_CALLER_AUTH=required`) to restore
the one-time caller-proof flow; the ready block then prints an `open` URL such
as `http://127.0.0.1:41886/auth/browser?id=...&claim=...`. That URL sets the
`cloudroom_caller` cookie and expires about 30 seconds after it is printed;
restart the launcher for a fresh one.

## Print or open the current URL

While Cloudroom runs, ask the same channel for its current URL without
restarting it:

```bash
npx cloudroom-npx@nightly url
npx cloudroom-npx@nightly open
```

`url` prints the URL; `open` also hands it to your browser. In local-trust mode
that is the bare app URL. In required mode both print a fresh proof URL you can
paste into a browser. If Cloudroom is not running, they say so and exit
non-zero. The ready block also includes the app URL, data folder, database,
logs, lock, version, channel, auth mode, and launch id, and it prints again
after a supervised restart.

## Channels

[![npm latest](https://img.shields.io/npm/v/cloudroom-npx/latest?label=npm%20latest)](https://www.npmjs.com/package/cloudroom-npx)
[![npm nightly](https://img.shields.io/npm/v/cloudroom-npx/nightly?label=npm%20nightly)](https://www.npmjs.com/package/cloudroom-npx)

| Channel                 | Command                     | Description                                                                                                                                                                |
| ----------------------- | --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Stable (`latest`)**   | `npx cloudroom-npx@latest`  | Stable release, currently `0.1.0`. Recommended for everyday use.                                                                                                           |
| **Nightly (`nightly`)** | `npx cloudroom-npx@nightly` | Built from the fork's `npx` branch, published automatically after each upstream sync (daily check via a 24-hour self-dispatch chain); 03:00 UTC fallback; may be unstable. |

Nightly releases move independently and never move `latest`.

To update, run the same command again. npx resolves the tag at run time, so it
fetches the version the tag points to now. If that version is already in the
local npm cache, startup is faster.

## First five minutes

1. Open the `app` URL from the ready block. With `ROOM_CALLER_AUTH=required`,
   open the `open` URL instead; if it expired, restart the launcher and use the
   new one.
2. Choose an existing project or add a project folder.
3. Pick a provider and model. If that provider's CLI is not installed yet,
   install and authenticate it first.
4. Ask anything. Type `@` to mention files in the project, or start from a
   starter prompt if the home screen offers one.
5. Press `Ctrl+C` in the terminal. The launcher stops the server, the host
   daemon, and their provider children.

## Requirements

- Node.js `^22.19.0 || ^24.0.0 || ^26.0.0`.
- Git.
- Linux x64, or WSL2 on Windows. Run the commands inside the WSL2 distribution.
- At least one provider CLI to run an agent. The app starts without one.

## Install and run

`npx` downloads and runs the package in one step; a global install is not
needed. Choose the stable channel:

```bash
npx cloudroom-npx@latest
```

Or the nightly channel:

```bash
npx cloudroom-npx@nightly
```

On npm 12, the explicit native-script variants are:

```bash
npx --allow-scripts=better-sqlite3,node-pty,@parcel/watcher cloudroom-npx@latest
npx --allow-scripts=better-sqlite3,node-pty,@parcel/watcher cloudroom-npx@nightly
```

## Data folder and logs

Each channel keeps its own data folder: the database, runtime record, lock,
plugins, thread storage, logs, and (in `required` mode) caller proofs all live
there.

| Channel           | Default data folder        |
| ----------------- | -------------------------- |
| Stable (`latest`) | `~/.cloudroom-npx`         |
| Nightly           | `~/.cloudroom-npx-nightly` |

Override the folder with `--data-dir <path>` or `BB_DATA_DIR`. Stable and
nightly refuse to share the other channel's default folder or default ports.

The collision check is deterministic from this install alone: it can see the
other channel's defaults, not its custom overrides. If you point both channels
at the same non-default folder or port, this check cannot detect it. Do not
reuse a custom folder across channels; the second start then has to share the
folder or reclaim the same port.

If an older nightly install already used `~/.cloudroom-npx`, startup prints a
notice and keeps using that folder. Nothing is copied automatically. To move
the data, stop Cloudroom, move or copy the folder yourself, then start nightly
again.

Logs are under `<data-dir>/logs/`. Startup failures and crashes that bypass the
logger also go to `<data-dir>/logs/*-stdio.log`.

## Ports

| Channel           | Web app | Host daemon |
| ----------------- | ------- | ----------- |
| Stable (`latest`) | `41886` | `41887`     |
| Nightly           | `42886` | `42887`     |

Override them with `--server-port <port>` and `--host-daemon-port <port>`, or
with `BB_SERVER_PORT` and `BB_HOST_DAEMON_PORT`.

The channel is read from the installed package version: a version containing
`-nightly.` is nightly; everything else is stable. This needs no network call
and does not depend on the current directory.

## Loopback only

The npx launcher binds the server to `127.0.0.1` by default and the host daemon
to `127.0.0.1`. A bind host must be a loopback address: `127.0.0.0/8` or
`::1`. Values such as `0.0.0.0`, `::`, a LAN IP, or a hostname are rejected at
startup.

Remote access is your own workflow. Use your own tunnel if you need it; there
is no public-bind flag, and the Host/Origin guard still applies to every
request.

## Caller authentication

`ROOM_CALLER_AUTH` selects how API and WebSocket callers are authenticated:

- `local` (npx default): trust a request only when both ends of its socket are
  loopback addresses. Reads, mutations, and WebSocket upgrades need no proof,
  cookie, or browser token. A localhost reverse proxy from another machine does
  not qualify because its remote address is not loopback.
- `required`: keep the one-time caller-proof flow. The launcher prints an
  `open` URL that sets the `cloudroom_caller` cookie; the agent/SDK proof routes
  stay available.

The Host/Origin guard runs in both modes. Set `ROOM_CALLER_AUTH=required`
before starting npx to opt in; the older `BB_CALLER_AUTH` name is still read.

## npm 12

npm 12 blocks dependency install scripts by default. On Linux x64 the native
modules ship prebuilt binaries, so the bare `npx cloudroom-npx@latest` and
`npx cloudroom-npx@nightly` commands still start; npm 12 may print
blocked-script warnings, and they do not stop the app. The verified explicit
commands are:

```bash
npx --allow-scripts=better-sqlite3,node-pty,@parcel/watcher cloudroom-npx@latest
npx --allow-scripts=better-sqlite3,node-pty,@parcel/watcher cloudroom-npx@nightly
```

Do not use `npm install --allow-scripts=...` for a project install; npm 12.2.3
rejects it with `EALLOWSCRIPTS`. For a project install, put `allowScripts` in
`package.json` or `.npmrc`.

## Providers

Cloudroom lists seven providers:

- Claude Code
- Codex
- Antigravity
- Cursor
- Pi
- OpenCode
- Kilo Code

OpenCode is the tested day-one provider. The Pi provider integration is built
in. Hermes Agent is installable through ACP. Provider CLIs are not bundled;
install and authenticate the ones you use.

## Git panel

The Git panel uses the bundled Rust core binary. v1 ships that binary for Linux
x64 only.

## Cloud and mobile

Cloud and mobile controls are present in the UI but inactive in v1. They are
not part of this release. Clicking a hosted feature may ask you to sign in at
that point; local startup does not. Local startup needs no Cloudroom account or
signup.

## Memory

Measured on commit `e661037d` with the Linux x64 tarball, using PSS for the
process tree:

- Cloudroom-only idle: **451.34-474.61 MiB**.
- Cloudroom-only web-open: **566.83-582.22 MiB**. The separate 512 MiB
  Cloudroom-only target is **not met** at web-open.
- Single-agent full-tree peak: OpenCode **1,521.78 MiB**, Kilo Code
  **1,508.00 MiB**, Antigravity **1,121.15 MiB**. The maximum is
  **1,521.78 MiB**.
- Two-agent concurrent peak: **1,907.21 MiB** (informational).

The first web-open can be higher while provider catalogs load. The numbers
above are the measured idle, settled web-open, and turn peaks.

## Troubleshooting

- **The app does not open.** Open the `app` URL from the ready block. With
  `ROOM_CALLER_AUTH=required`, use the `open` URL instead; if it expired,
  restart the launcher and use the new one.
- **A port is already in use.** Set both `--server-port` and
  `--host-daemon-port` (or `BB_SERVER_PORT` and `BB_HOST_DAEMON_PORT`) to free
  ports.
- **`Could not locate the bindings file`.** npm 12 blocked the native install
  scripts. Run the `--allow-scripts` command above.
- **Another Cloudroom already runs on this data folder.** Stop it, or start this
  one with a different `--data-dir`.
- **Something failed at startup.** Read `<data-dir>/logs/*-stdio.log`.

## Limitations

- Linux x64 only. There is no macOS or arm64 package in v1.
- WSL2 is supported through its Linux environment.
- Hosted cloud and mobile are inactive in v1.
- Provider CLIs are external and need their own credentials.
- The separate 512 MiB Cloudroom-only web-open target is not met.
