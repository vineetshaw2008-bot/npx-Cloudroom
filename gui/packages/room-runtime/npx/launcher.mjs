#!/usr/bin/env node
import { homedir } from "node:os";
import {
  applyLauncherConfig,
  readLauncherVersion,
  resolveLauncherConfig,
} from "./channel.mjs";

const env = process.env;
let config;
try {
  config = resolveLauncherConfig({
    argv: process.argv.slice(2),
    env,
    homeDir: homedir(),
    version: readLauncherVersion(import.meta.url),
  });
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`cloudroom-npx: ${message}\n`);
  process.exitCode = 1;
}

if (config !== undefined) {
  for (const notice of config.notices) process.stderr.write(`${notice}\n`);
  applyLauncherConfig(env, config);
  // Saved env.json values must not bypass the launcher's loopback hard-lock.
  env.ROOM_NPX_LAUNCHER = "1";
  env.BB_TELEMETRY ??= "false";
  // Skip the startup catalog prewarm; catalogs still refresh on demand.
  env.BB_PROVIDER_CATALOG_PREWARM ??= "off";
  // Low-memory npx defaults: serialize provider probes, release idle maintenance
  // bridges promptly, park plugin workers quickly, and default keep-awake off.
  // Set BB_CLOUDROOM_LOW_MEMORY=off to restore the upstream behavior.
  env.BB_CLOUDROOM_LOW_MEMORY ??= "on";

  await import("./dist/room-runtime.js");
}
