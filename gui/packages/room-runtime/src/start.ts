// Runs the whole app: the server, then the host daemon, restarting either one if it crashes.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import {
  APP_SURFACE_ENV_NAME,
  APP_SURFACE_WEB,
  parseAppSurface,
} from "@cloudroom/config/app-surface";
import {
  BROWSER_AUTH_PATH,
  DEFAULT_CALLER_AUTH_MODE,
  redactCallerCredentials,
  startLocalCallerProof,
  type CallerAuthMode,
  type StartedCallerProof,
} from "@cloudroom/config/caller-proof";
import {
  parseCallerAuthMode,
  parseServerBindHost,
} from "@cloudroom/config/server";
import { ROOM_LOOPBACK_HOST } from "@cloudroom/config/runtime";
import {
  assertArtifacts,
  createDaemonEnv,
  createServerEnv,
  createSharedEnv,
  parseLauncherArgs,
  resolveRuntime,
  serverListenerUrl,
  type AppContext,
  type WorktreeRuntimePolicy,
} from "./context.js";
import { runHostDaemon } from "./host.js";
import {
  beginStep,
  bold,
  cyan,
  dim,
  endStep,
  green,
  log,
  red,
  yellow,
} from "./launcher-output.js";
import {
  acquireRoomRuntimeOwnership,
  channelFromVersion,
  formatOwnershipBlockedError,
  formatPortInUseError,
  formatStopResult,
  probeServerPort,
  readLiveRoomRuntime,
  stopRoomRuntime,
  type LiveRoomRuntimeResult,
  type RoomRuntimeRecord,
} from "./ownership.js";
import {
  daemonLogSize,
  delay,
  describeExit,
  expectedHostId,
  forwardTerminationSignals,
  isHealthyServerAnswering,
  logStartupFailure,
  noteDaemonExit,
  processLabel,
  spawnManaged,
  stopProcess,
  waitForHostDaemonStatus,
  waitForServerHealth,
  withAutoJoin,
  type ManagedProcessName,
  type ManagedProcessRun,
} from "./processes.js";

const RESTART_DELAY_MS = 1_000;
const BLOCKED_SPAWN_LIMIT = 5;

export type OpenExternal = (url: string) => Promise<void> | void;

export interface RunAppOptions {
  dryRun?: boolean;
  beforeServerStart?: () => Promise<void> | void;
  openExternal?: OpenExternal;
  worktreePolicy?: WorktreeRuntimePolicy | null;
}

export interface Processes {
  server: ManagedProcessRun | null;
  daemon: ManagedProcessRun | null;
}

type Start = () => Promise<ManagedProcessRun>;

const HELP = `Cloudroom launcher

Usage:
  room-runtime [--data-dir <path>] [--server-bind-host <host>] [--server-port <port>] [--host-daemon-port <port>]
  room-runtime url [--data-dir <path>]
  room-runtime open [--data-dir <path>]
  room-runtime stop [--data-dir <path>]
  room-runtime host-daemon [--server-url <url>] [--host-daemon-port <port>] [--host-id <id>] [--enroll-key <key>] [--auto-update]
  room-runtime host-daemon join --server-url <url> [--host-daemon-port <port>] [--join-code <code> --host-id <id>] [--auto-update]
`;

/** Starts the server and waits for /health to echo this launch's ID. */
export async function startServerProcess(args: {
  context: AppContext;
  env: NodeJS.ProcessEnv;
  processes: Processes;
  beforeStart?: () => Promise<void> | void;
  launchId?: string;
}): Promise<ManagedProcessRun> {
  await args.beforeStart?.();
  const launchId = args.launchId ?? randomUUID();
  const run = spawnManaged({
    processName: "server",
    entry: args.context.serverEntry,
    env: { ...args.env, ROOM_SERVER_LAUNCH_ID: launchId },
    logDir: args.context.logDir,
  });
  args.processes.server = run;
  try {
    await waitForServerHealth({
      childProcess: run.childProcess,
      expectedLaunchId: launchId,
      url: `${args.context.serverUrl}/health`,
    });
    return run;
  } catch (error) {
    await stopProcess(run.childProcess, "server", "SIGTERM");
    if (args.processes.server === run) args.processes.server = null;
    throw new Error(
      `Server failed to become healthy: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function startDaemonProcess(
  context: AppContext,
  env: NodeJS.ProcessEnv,
  processes: Processes,
): Promise<ManagedProcessRun> {
  const run = spawnManaged({
    processName: "daemon",
    entry: context.daemonEntry,
    env: createDaemonEnv(context, env, context.serverUrl),
    logDir: context.logDir,
  });
  const startedAt = Date.now();
  const logOffset = daemonLogSize(context.logDir);
  processes.daemon = run;
  try {
    const hostId = await expectedHostId(context.dataDir, env);
    await waitForHostDaemonStatus({
      childProcess: run.childProcess,
      expectedHostId: hostId,
      expectedServerUrl: context.serverUrl,
      port: context.daemonPort,
    });
    run.noteUnexpectedExit = (result) =>
      noteDaemonExit({
        logDir: context.logDir,
        hostId,
        pid: run.childProcess.pid,
        startedAt,
        logOffset,
        result,
      });
    return run;
  } catch (error) {
    await stopProcess(run.childProcess, "daemon", "SIGTERM");
    if (processes.daemon === run) processes.daemon = null;
    throw new Error(
      `Host daemon failed to become healthy: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export async function stopAll(
  processes: Processes,
  signal: NodeJS.Signals,
): Promise<void> {
  await Promise.all([
    processes.server?.terminate(signal),
    processes.daemon?.terminate(signal),
  ]);
}

/** Retries a crashed process every second until it is back or we are shutting down. */
async function restart(args: {
  context: AppContext;
  name: ManagedProcessName;
  start: Start;
  isShuttingDown: () => boolean;
  wait: (ms: number) => Promise<void>;
}): Promise<boolean> {
  let blockedSpawns = 0;
  while (!args.isShuttingDown()) {
    beginStep(`Restarting ${processLabel(args.name)}`);
    try {
      await args.start();
      endStep(
        green("✓"),
        `${args.name === "server" ? "Server" : "Host daemon"} restarted`,
      );
      return true;
    } catch (error) {
      if (args.isShuttingDown()) return false;
      endStep(
        red("✗"),
        `${args.name === "server" ? "Server" : "Host daemon"} failed to restart`,
      );
      // Windows refused to start Cloudroom.exe (spawn UNKNOWN or EPERM). A virus scan or an update
      // can do that once, so stop only after 5 in a row: then it's a policy block (#1583).
      const { code, syscall } = error as NodeJS.ErrnoException;
      const blocked =
        process.platform === "win32" &&
        syscall?.startsWith("spawn") === true &&
        (code === "UNKNOWN" || code === "EPERM");
      blockedSpawns = blocked ? blockedSpawns + 1 : 0;
      if (blockedSpawns >= BLOCKED_SPAWN_LIMIT) {
        throw new Error(
          `Windows blocked Cloudroom from restarting the ${processLabel(args.name)} (spawn ${code}). Smart App Control or an IT policy can block Cloudroom.exe. Reopen Cloudroom once Windows allows it.`,
        );
      }
      logStartupFailure(args.context, args.name);
      await args.wait(RESTART_DELAY_MS);
    }
  }
  return false;
}

/**
 * Keeps both processes up. If our server exits but a healthy server already answers on its port
 * (a newer copy of the app took over), this copy stops its daemon and steps aside.
 */
export async function supervise(args: {
  context: AppContext;
  processes: Processes;
  startServer: Start;
  startDaemon: Start;
  isShuttingDown: () => boolean;
  wait?: (ms: number) => Promise<void>;
  isServerAnswering?: (url: string) => Promise<boolean>;
  onProcessExit?: (name: ManagedProcessName) => Promise<void> | void;
  onRestart?: (name: ManagedProcessName) => Promise<void> | void;
}): Promise<"shutdown" | "stopped"> {
  const wait = args.wait ?? delay;
  while (!args.isShuttingDown()) {
    const { server, daemon } = args.processes;
    if (server === null || daemon === null) return "stopped";
    const exited = await Promise.race([server.exit, daemon.exit]);
    if (args.isShuttingDown()) return "shutdown";
    const name = exited.processName;
    await args.onProcessExit?.(name);
    if (name === "server") {
      if (args.processes.server === server) args.processes.server = null;
      if (
        await (args.isServerAnswering ?? isHealthyServerAnswering)(
          `${args.context.serverUrl}/health`,
        )
      ) {
        log(
          yellow("!"),
          `server exited with ${describeExit(exited.result)} - another server is healthy; stopping host daemon`,
        );
        await stopAll(args.processes, "SIGTERM");
        return "stopped";
      }
    } else {
      if (args.processes.daemon === daemon) args.processes.daemon = null;
      daemon.noteUnexpectedExit?.(exited.result);
    }
    log(
      yellow("!"),
      `${processLabel(name)} exited with ${describeExit(exited.result)} - restarting ${processLabel(name)}`,
    );
    await wait(RESTART_DELAY_MS);
    if (args.isShuttingDown()) return "shutdown";
    const restarted = await restart({
      context: args.context,
      name,
      start: name === "server" ? args.startServer : args.startDaemon,
      isShuttingDown: args.isShuttingDown,
      wait,
    });
    if (!restarted) return "shutdown";
    await args.onRestart?.(name);
  }
  return "shutdown";
}

export function browserAuthUrl(
  listenerUrl: string,
  proof: StartedCallerProof,
): string {
  const url = new URL(BROWSER_AUTH_PATH, listenerUrl);
  url.searchParams.set("id", proof.id);
  url.searchParams.set("claim", proof.claim);
  return url.href;
}

/** Local trust is the launcher default; explicit settings still win. */
export function callerAuthModeFromEnv(
  env: NodeJS.ProcessEnv,
): ReturnType<typeof parseCallerAuthMode> {
  return parseCallerAuthMode(
    env.ROOM_CALLER_AUTH ?? env.BB_CALLER_AUTH ?? DEFAULT_CALLER_AUTH_MODE,
  );
}

export interface ReadyOutputArgs {
  callerAuthMode?: CallerAuthMode;
  context: AppContext;
  launchId?: string;
  listenerUrl: string;
  openUrl?: string;
  version?: string;
}

/** The ready block as text, so the launcher test can check it without starting processes. */
export function formatReadyOutput(args: ReadyOutputArgs): string {
  const row = (label: string, value: string): string =>
    `    ${dim(label.padEnd(9))} ${value}`;
  const version = args.version ?? args.context.appVersion;
  const channel = channelFromVersion(version);
  const authMode = args.callerAuthMode ?? callerAuthModeFromEnv(process.env);
  const lines = [
    "",
    `  ${green("●")}  ${bold("Cloudroom is ready")}`,
    "",
    row("app", cyan(args.listenerUrl)),
  ];
  if (args.openUrl !== undefined) lines.push(row("open", cyan(args.openUrl)));
  lines.push(
    row("daemon", String(args.context.daemonPort)),
    row("data", args.context.dataDir),
    row("db", args.context.dbPath),
    row("logs", `${args.context.logDir}/`),
    row("lock", args.context.daemonLockFile),
    row("version", version),
    row("channel", channel),
    row("auth mode", authMode),
  );
  if (args.launchId !== undefined) {
    lines.push(row("launchId", args.launchId));
  }
  lines.push("", `     ${dim("Press Ctrl+C to stop")}`);
  return `${lines.join("\n")}\n`;
}

async function freshOpenUrl(args: {
  callerAuthMode: CallerAuthMode;
  context: AppContext;
  listenerUrl: string;
}): Promise<string | undefined> {
  // Local trust needs no browser credential: the app loads the bare URL.
  // Required mode keeps the one-time proof URL that sets the caller cookie.
  if (args.callerAuthMode !== "required") return undefined;
  // It must not hold up the ready block if the local fetch gets stuck.
  const callerProof = await startLocalCallerProof({
    baseUrl: args.context.serverUrl,
    signal: AbortSignal.timeout(5_000),
  });
  if (callerProof === null) {
    log(
      yellow("!"),
      "Browser sign-in URL unavailable; run the 'url' command to get a fresh one",
    );
    return undefined;
  }
  return browserAuthUrl(args.listenerUrl, callerProof);
}

async function printReady(args: {
  callerAuthMode: CallerAuthMode;
  context: AppContext;
  launchId: string;
  listenerUrl: string;
}): Promise<void> {
  const openUrl = await freshOpenUrl(args);
  process.stdout.write(formatReadyOutput({ ...args, openUrl }));
}

function formatRuntimeUnavailable(
  result: Exclude<LiveRoomRuntimeResult, { kind: "running" }>,
): string {
  switch (result.kind) {
    case "not-running":
      return [
        "Cloudroom is not running on this data folder.",
        `  record: ${result.recordPath}`,
        "",
      ].join("\n");
    case "stale":
      return [
        result.reason === "process"
          ? `Cloudroom is not running: the recorded process (pid ${result.pid}) is gone or is not Cloudroom.`
          : "Cloudroom is not running: the recorded server is not answering with its launch id.",
        `  record: ${result.recordPath}`,
        "",
      ].join("\n");
    case "unreadable":
      return [
        "Cloudroom is not running: its runtime record is unreadable.",
        `  record: ${result.recordPath}`,
        "",
      ].join("\n");
  }
}

async function currentRuntimeUrl(args: {
  callerAuthMode: CallerAuthMode;
  record: RoomRuntimeRecord;
}): Promise<string | null> {
  if (args.callerAuthMode !== "required") return args.record.serverUrl;
  const callerProof = await startLocalCallerProof({
    baseUrl: args.record.serverUrl,
    signal: AbortSignal.timeout(5_000),
  });
  return callerProof === null
    ? null
    : browserAuthUrl(args.record.serverUrl, callerProof);
}

function defaultOpenExternal(url: string): Promise<void> {
  return new Promise<void>((resolvePromise, reject) => {
    const [command, args] =
      process.platform === "darwin"
        ? ["open", [url]]
        : process.platform === "win32"
          ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
          : ["xdg-open", [url]];
    const child = spawn(command, args, {
      detached: process.platform !== "win32",
      stdio: "ignore",
      windowsHide: true,
    });
    child.once("error", reject);
    child.once("spawn", () => {
      if (process.platform !== "win32") child.unref();
      resolvePromise();
    });
  });
}

/** `room-runtime`: the desktop app and `pnpm start` run this. `room-runtime host-daemon` runs a joined machine. */
export async function runApp(
  cliArgs: string[] = process.argv.slice(2),
  options: RunAppOptions = {},
): Promise<void> {
  const { options: flags, positionals } = parseLauncherArgs(cliArgs);
  const [command = "start", ...rest] = positionals;
  if (flags.help || command === "help") {
    process.stdout.write(HELP);
    return;
  }
  if (command === "host-daemon") {
    if (options.dryRun || options.worktreePolicy) {
      throw new Error(
        "--dryrun and --worktree work only when starting the whole app, not host-daemon.",
      );
    }
    await runHostDaemon(rest, flags, import.meta.url);
    return;
  }
  if (
    command !== "start" &&
    command !== "stop" &&
    command !== "url" &&
    command !== "open"
  ) {
    process.stderr.write(
      `Unknown room-runtime command: ${positionals.join(" ")}\n\n${HELP}`,
    );
    process.exitCode = 1;
    return;
  }
  if (rest.length > 0) {
    process.stderr.write(
      `Unknown room-runtime command: ${positionals.join(" ")}\n\n${HELP}`,
    );
    process.exitCode = 1;
    return;
  }

  const runtime = await resolveRuntime({
    entrypointUrl: import.meta.url,
    env: process.env,
    homeDir: homedir(),
    options: flags,
    mode: "local",
    worktreePolicy: options.worktreePolicy ?? null,
  });
  const { context } = runtime;
  if (command === "url" || command === "open") {
    const live = await readLiveRoomRuntime({ dataDir: context.dataDir });
    if (live.kind !== "running") {
      process.stderr.write(formatRuntimeUnavailable(live));
      process.exitCode = 1;
      return;
    }
    // Records written before the auth mode was stored defaulted to local trust.
    const callerAuthMode = live.record.callerAuthMode ?? "local";
    const url = await currentRuntimeUrl({
      callerAuthMode,
      record: live.record,
    });
    if (url === null) {
      process.stderr.write(
        "Cloudroom is running, but could not create a fresh browser sign-in URL. Try again.\n",
      );
      process.exitCode = 1;
      return;
    }
    process.stdout.write(`${url}\n`);
    if (command === "open") {
      try {
        await (options.openExternal ?? defaultOpenExternal)(url);
      } catch (error) {
        process.stderr.write(
          `Could not open the browser: ${error instanceof Error ? error.message : String(error)}\n`,
        );
        process.exitCode = 1;
      }
    }
    return;
  }
  if (command === "stop") {
    const result = await stopRoomRuntime({ dataDir: context.dataDir });
    const { exitCode, message } = formatStopResult(result);
    (exitCode === 0 ? process.stdout : process.stderr).write(message);
    process.exitCode = exitCode;
    return;
  }
  const bindHost = runtime.serverEnv.ROOM_SERVER_BIND_HOST;
  if (bindHost !== undefined) parseServerBindHost(bindHost);
  if (options.dryRun) {
    process.stdout.write(
      `${JSON.stringify({ dryRun: true, ...context, serverBindHost: bindHost ?? ROOM_LOOPBACK_HOST }, null, 2)}\n`,
    );
    return;
  }

  const listenerUrl = serverListenerUrl(bindHost, context.serverPort);
  const serverEnv = createServerEnv(context, runtime.serverEnv);
  const sharedEnv = createSharedEnv(context, runtime.env);
  const callerAuthMode = callerAuthModeFromEnv(serverEnv);
  const startedAt = new Date().toISOString();
  const runtimeRecord: RoomRuntimeRecord = {
    callerAuthMode,
    channel: channelFromVersion(context.appVersion),
    entryPath: process.argv[1] ?? fileURLToPath(import.meta.url),
    launchId: randomUUID(),
    pid: process.pid,
    serverUrl: context.serverUrl,
    startedAt,
    surface:
      parseAppSurface(runtime.env[APP_SURFACE_ENV_NAME]) ?? APP_SURFACE_WEB,
    updatedAt: startedAt,
    version: context.appVersion,
  };
  let currentLaunchId = runtimeRecord.launchId ?? randomUUID();
  const acquired = await acquireRoomRuntimeOwnership({
    dataDir: context.dataDir,
    record: runtimeRecord,
  });
  if (acquired.kind === "blocked") {
    process.stderr.write(
      formatOwnershipBlockedError(acquired, { channel: runtimeRecord.channel }),
    );
    process.exitCode = 1;
    return;
  }
  const ownership = acquired.ownership;
  // A second data folder may choose the same port. Detect that before spawning anything.
  const portProbe = await probeServerPort(context.serverUrl).catch(
    async (error: unknown) => {
      await ownership.release();
      throw error;
    },
  );
  if (portProbe.kind !== "free") {
    await ownership.release();
    process.stderr.write(
      `${formatPortInUseError({ probe: portProbe, serverUrl: context.serverUrl })}\n`,
    );
    process.exitCode = 1;
    return;
  }
  try {
    assertArtifacts(context, "app");
  } catch (error) {
    await ownership.release();
    throw error;
  }

  process.stdout.write(`\n  ${bold("Cloudroom")}\n\n`);
  if (existsSync(context.daemonLockDir)) {
    log(yellow("!"), "Daemon lock exists - waiting or reclaiming if stale");
    log(" ", dim(`lock: ${context.daemonLockDir}`));
  }

  const processes: Processes = { server: null, daemon: null };
  let shutdownPromise: Promise<void> | null = null;
  const isShuttingDown = (): boolean => shutdownPromise !== null;
  const shutdown = (signal: NodeJS.Signals): Promise<void> => {
    shutdownPromise ??= (async () => {
      process.stdout.write("\n");
      log(dim("●"), "Shutting down");
      await stopAll(processes, signal);
    })();
    return shutdownPromise;
  };
  const failStartup = async (
    name: ManagedProcessName,
    title: string,
    error: unknown,
  ): Promise<void> => {
    endStep(red("✗"), title);
    log(
      " ",
      dim(
        redactCallerCredentials(
          error instanceof Error ? error.message : String(error),
        ),
      ),
    );
    logStartupFailure(context, name);
    process.exitCode = 1;
    await shutdown("SIGTERM");
  };
  const startServer: Start = () => {
    const launchId = randomUUID();
    currentLaunchId = launchId;
    return startServerProcess({
      context,
      env: serverEnv,
      processes,
      launchId,
      beforeStart: async () => {
        await options.beforeServerStart?.();
        // A supervisor restart gets a new launch id; the record must follow it.
        await ownership.refresh({ launchId });
      },
    });
  };
  const stopForwarding = forwardTerminationSignals(
    (signal) => void shutdown(signal),
  );

  try {
    beginStep("Starting server");
    try {
      await startServer();
    } catch (error) {
      return await failStartup("server", "Server failed to start", error);
    }
    endStep(green("✓"), `Server listening on ${cyan(listenerUrl)}`);

    beginStep("Starting host daemon");
    const daemonEnv = await withAutoJoin(
      context.dataDir,
      context.serverUrl,
      sharedEnv,
    );
    const startDaemon: Start = () =>
      startDaemonProcess(context, daemonEnv, processes);
    try {
      await startDaemon();
    } catch (error) {
      return await failStartup("daemon", "Host daemon failed to start", error);
    }
    endStep(green("✓"), "Host daemon running");
    await printReady({
      callerAuthMode,
      context,
      launchId: currentLaunchId,
      listenerUrl,
    });

    const result = await supervise({
      context,
      processes,
      startServer,
      startDaemon,
      isShuttingDown,
      onProcessExit: async (name) => {
        // Keep the record fresh during the restart gap so another start cannot steal the lock.
        if (name === "server") await ownership.touch();
      },
      onRestart: async () => {
        // The record already carries the new launch id; print a fresh URL so the old
        // one is never the only recovery path (H4).
        await printReady({
          callerAuthMode,
          context,
          launchId: currentLaunchId,
          listenerUrl,
        });
      },
    });
    if (shutdownPromise !== null) await shutdownPromise;
    if (result === "shutdown") process.exitCode = 0;
  } catch (error) {
    await shutdown("SIGTERM");
    throw error;
  } finally {
    stopForwarding();
    await ownership.release();
  }
}

export function runLauncherEntry(entry: () => Promise<void>): void {
  void entry().catch((error: unknown) => {
    const message =
      error instanceof Error ? (error.stack ?? error.message) : String(error);
    process.stderr.write(`${redactCallerCredentials(message)}\n`);
    process.exitCode = 1;
  });
}
