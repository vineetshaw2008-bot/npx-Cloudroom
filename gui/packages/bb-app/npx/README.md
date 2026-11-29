# cloudroom-npx

Run Cloudroom locally with one command.

## What this is

`cloudroom-npx` is the npm distribution of Cloudroom, a local workspace for
coding agents. One command starts the web app, the server, and the host daemon
on your machine. It uses the same launcher as Cloudroom's app package; it is not
a hosted service.

## Requirements

- Node.js `^22.19.0 || ^24.0.0 || ^26.0.0`.
- Git.
- Linux x64, or WSL2 on Windows. Run the commands inside the WSL2 distribution.
- At least one provider CLI to run an agent. The app starts without one.

## Install and run

```bash
npx cloudroom-npx@latest
```

Wait for the `Cloudroom is ready` block and open the `open` URL it prints, for
example:

```text
open   http://127.0.0.1:41886/auth/browser?id=...&claim=...
```

That one-time URL sets the local `cloudroom_caller` cookie and opens the app.
The bare `http://127.0.0.1:41886` URL is refused without the cookie. The link
expires about 30 seconds after it is printed; restart the launcher for a fresh
one.

## Nightly channel

```bash
npx cloudroom-npx@nightly
```

Nightly builds come from the `npx` branch and may be unstable. The `nightly`
tag moves independently of `latest`.

## No Cloudroom account

Local startup needs no Cloudroom login or signup. Provider CLIs may need their
own credentials, such as an OpenCode login or an API key.

## Stop

Press `Ctrl+C` in the terminal. The launcher stops the server and the host
daemon. Do not start those processes separately; the launcher owns the tree.

## Data folder

The default data folder is `~/.cloudroom-npx`. Override it with
`--data-dir <path>` or `BB_DATA_DIR`.

Logs are under `<data-dir>/logs/`. Startup errors and crashes that bypass the
logger go to `*-stdio.log` in that folder.

## Ports

- Web app: `41886`
- Host daemon: `41887`

Override them with `--server-port <port>` and `--host-daemon-port <port>`, or
with `BB_SERVER_PORT` and `BB_HOST_DAEMON_PORT`. The server listens on
`127.0.0.1` by default.

## npm 12

npm 12 blocks dependency install scripts by default. On Linux x64 the native
modules ship prebuilt binaries, so the bare `npx cloudroom-npx@latest` command
also works; npm 12 may print blocked-script warnings, but they do not stop the
app. The verified explicit command is:

```bash
npx --allow-scripts=better-sqlite3,node-pty,@parcel/watcher cloudroom-npx@latest
```

Do not use `npm install --allow-scripts=...` for a project install; npm 12.2.3
rejects it with `EALLOWSCRIPTS`. For a project install, put `allowScripts` in
`package.json` or `.npmrc`. To allow the scripts once for all npx runs:

```bash
npm config set allow-scripts=better-sqlite3,node-pty,@parcel/watcher --location=user
```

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

Cloud and mobile controls are present in the UI but inactive in v1. They are not
part of this release. Clicking a hosted feature may ask you to sign in at that
point; local startup does not.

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

The first web-open can be higher while provider catalogs load. The numbers above
are the measured idle, settled web-open, and turn peaks.

## Troubleshooting

- **The app does not open.** Use the `open` URL, not the bare app URL. If the
  link expired, restart the launcher and use the new one.
- **A port is already in use.** Set both `--server-port` and
  `--host-daemon-port` (or `BB_SERVER_PORT` and `BB_HOST_DAEMON_PORT`) to free
  ports.
- **`Could not locate the bindings file`.** npm 12 blocked the native install
  scripts. Run the `--allow-scripts` command above, or set the persistent npm
  config.
- **Another Cloudroom already runs on this data folder.** Stop it, or start this
  one with a different `--data-dir`.
- **Something failed at startup.** Read `<data-dir>/logs/*-stdio.log`.

## Limitations

- Linux x64 only. There is no macOS or arm64 package in v1.
- WSL2 is supported through its Linux environment.
- Hosted cloud and mobile are inactive in v1.
- Provider CLIs are external and need their own credentials.
- The separate 512 MiB Cloudroom-only web-open target is not met.
