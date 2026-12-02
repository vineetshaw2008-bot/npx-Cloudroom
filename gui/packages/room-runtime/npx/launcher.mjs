#!/usr/bin/env node
import { homedir } from "node:os";
import { join } from "node:path";

const env = process.env;
env.BB_DATA_DIR ??= join(homedir(), ".cloudroom-npx");
env.BB_SERVER_PORT ??= "41886";
env.BB_HOST_DAEMON_PORT ??= "41887";
env.BB_SERVER_BIND_HOST ??= "127.0.0.1";
env.BB_TELEMETRY ??= "false";
// Skip the startup catalog prewarm; catalogs still refresh on demand.
env.BB_PROVIDER_CATALOG_PREWARM ??= "off";
// Low-memory npx defaults: serialize provider probes, release idle maintenance
// bridges promptly, park plugin workers quickly, and default keep-awake off.
// Set BB_CLOUDROOM_LOW_MEMORY=off to restore the upstream behavior.
env.BB_CLOUDROOM_LOW_MEMORY ??= "on";

await import("./dist/room-runtime.js");
