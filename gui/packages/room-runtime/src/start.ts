// Runs the whole app: the server, then the host daemon, restarting either one if it crashes.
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
  startLocalCallerProof,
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
  stopRoomRuntime,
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

export interface RunAppOptions {
  dryRun?: boolean;
  beforeServerStart?: () => Promise<void> | void;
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
  context: AppContext;
  listenerUrl: string;
  openUrl?: string;
}

/** The ready block as text, so the launcher test can check it without starting processes. */
export function formatReadyOutput(args: ReadyOutputArgs): string {
  const row = (label: string, value: string): string =>
    `    ${dim(label.padEnd(6))} ${value}`;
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
    "",
    `     ${dim("Press Ctrl+C to stop")}`,
  );
  return `${lines.join("\n")}\n`;
}

function printReady(
  context: AppContext,
  listenerUrl: string,
  openUrl?: string,
): void {
  process.stdout.write(formatReadyOutput({ context, listenerUrl, openUrl }));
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
  if (command !== "start" && command !== "stop") {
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
  const startedAt = new Date().toISOString();
  const runtimeRecord: RoomRuntimeRecord = {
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
    log(" ", dim(error instanceof Error ? error.message : String(error)));
    logStartupFailure(context, name);
    process.exitCode = 1;
    await shutdown("SIGTERM");
  };
  const startServer: Start = () => {
    const launchId = randomUUID();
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
    // Local trust needs no browser credential: the app loads the bare URL.
    // Required mode keeps the one-time proof URL that sets the caller cookie.
    const callerAuthMode = callerAuthModeFromEnv(serverEnv);
    let openUrl: string | undefined;
    if (callerAuthMode === "required") {
      // It must not hold up the ready block if the local fetch gets stuck.
      const callerProof = await startLocalCallerProof({
        baseUrl: context.serverUrl,
        signal: AbortSignal.timeout(5_000),
      });
      openUrl =
        callerProof === null
          ? undefined
          : browserAuthUrl(listenerUrl, callerProof);
      if (callerProof === null) {
        log(
          yellow("!"),
          "Browser sign-in URL unavailable; restart to get a fresh one",
        );
      }
    }
    printReady(context, listenerUrl, openUrl);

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
    process.stderr.write(
      `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}
