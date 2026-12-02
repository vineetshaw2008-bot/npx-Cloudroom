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

await import("./dist/room-runtime.js");
