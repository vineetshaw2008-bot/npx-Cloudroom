import { defaultAppSettings } from "@cloudroom/domain";
import { CALLER_PROOF_STATUS_HEADER } from "@cloudroom/config/caller-proof";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/server.js";
import {
  startTestServer,
  withTestHarness,
  type RunningTestServer,
} from "../helpers/test-app.js";

let server: RunningTestServer | null = null;

afterEach(async () => {
  await server?.close();
  server = null;
});

function send(
  baseUrl: string,
  path: string,
  init: {
    body?: unknown;
    headers?: Record<string, string>;
    method?: string;
  } = {},
): Promise<Response> {
  return fetch(new URL(path, baseUrl), {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json", ...init.headers },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
}

function socketRequest(
  app: ReturnType<typeof createApp>["app"],
  path: string,
  socket: { localAddress?: string; remoteAddress?: string },
): Promise<Response> {
  return app.fetch(new Request(`http://localhost${path}`), {
    incoming: { socket },
  });
}

describe("local-trust caller auth", () => {
  it("allows loopback reads and mutations without a caller proof or token", async () => {
    server = await startTestServer({ callerAuthMode: "local" });

    const read = await send(server.baseUrl, "/api/v1/projects");
    expect(read.status).toBe(200);

    const mutation = await send(server.baseUrl, "/api/v1/settings/general", {
      method: "PUT",
      body: defaultAppSettings,
    });
    expect(mutation.status).toBe(200);
  });

  it("does not issue a browser credential in local mode", async () => {
    server = await startTestServer({ callerAuthMode: "local" });

    const app = await send(server.baseUrl, "/");
    expect(app.status).toBe(200);
    expect(app.headers.get("set-cookie")).toBeNull();

    const api = await send(server.baseUrl, "/api/v1/projects");
    expect(api.status).toBe(200);
    expect(api.headers.get("set-cookie")).toBeNull();
    expect(api.headers.get(CALLER_PROOF_STATUS_HEADER)).toBeNull();

    const browserAuth = await send(server.baseUrl, "/auth/browser");
    expect(browserAuth.status).toBe(404);
    expect(browserAuth.headers.get("location")).toBeNull();

    const startProof = await send(server.baseUrl, "/api/v1/caller-proofs", {
      method: "POST",
    });
    expect(startProof.status).toBe(404);
  });

  it("still rejects unproven callers in required mode", async () => {
    server = await startTestServer({ callerAuthMode: "required" });

    const response = await send(server.baseUrl, "/api/v1/projects");
    expect(response.status).toBe(401);
    expect(response.headers.get(CALLER_PROOF_STATUS_HEADER)).toBe("required");
  });

  it("refuses a loopback listener reached from a non-loopback remote address", async () => {
    await withTestHarness({ callerAuthMode: "local" }, async (harness) => {
      const { app } = createApp(harness.deps);
      const response = await socketRequest(app, "/api/v1/projects", {
        localAddress: "127.0.0.1",
        remoteAddress: "203.0.113.10",
      });

      expect(response.status).toBe(401);
    });
  });

  it("refuses a non-loopback local address even when the remote is loopback", async () => {
    await withTestHarness({ callerAuthMode: "local" }, async (harness) => {
      const { app } = createApp(harness.deps);
      const response = await socketRequest(app, "/api/v1/projects", {
        localAddress: "203.0.113.10",
        remoteAddress: "127.0.0.1",
      });

      expect(response.status).toBe(401);
    });
  });

  it("trusts loopback sockets and requests without a socket", async () => {
    await withTestHarness({ callerAuthMode: "local" }, async (harness) => {
      const { app } = createApp(harness.deps);

      const loopback = await socketRequest(app, "/api/v1/projects", {
        localAddress: "::ffff:127.0.0.1",
        remoteAddress: "::1",
      });
      expect(loopback.status).toBe(200);

      const inProcess = await app.request("/api/v1/projects");
      expect(inProcess.status).toBe(200);
    });
  });

  it("does not trust loopback sockets in required mode", async () => {
    await withTestHarness({ callerAuthMode: "required" }, async (harness) => {
      const { app } = createApp(harness.deps);
      const response = await socketRequest(app, "/api/v1/projects", {
        localAddress: "127.0.0.1",
        remoteAddress: "127.0.0.1",
      });

      expect(response.status).toBe(401);
    });
  });
});
