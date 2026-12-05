import {
  BROWSER_AUTH_PATH,
  CALLER_PROOF_REQUIRED_CODE,
  CALLER_PROOF_REQUIRED_MESSAGE,
  CALLER_PROOF_STATUS_HEADER,
  CALLER_PROOF_TIMED_OUT_MESSAGE,
  CALLER_TOKEN_COOKIE,
  CALLER_TOKEN_HEADER,
  type CallerAuthMode,
  type CallerPeer,
  type CallerProofIssuer,
} from "@cloudroom/config/caller-proof";
import { isLoopbackAddress } from "@cloudroom/config/loopback";
import type { Context, Hono } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import { ApiError } from "./errors.js";

export { checkOpenWithoutCallerProof } from "@cloudroom/config/caller-proof";

const CALLER_TRUSTED_CONTEXT_KEY = "cloudroomCallerTrusted";
const CALLER_TOKEN_REJECTED_CONTEXT_KEY = "cloudroomCallerTokenRejected";

declare module "hono" {
  interface ContextVariableMap {
    [CALLER_TRUSTED_CONTEXT_KEY]: boolean | undefined;
    [CALLER_TOKEN_REJECTED_CONTEXT_KEY]: boolean | undefined;
  }
}

export const PLUGIN_WIRE_HTTP_PATH =
  /^\/api\/v1\/plugins\/[^/]+\/http(?:\/|$)/u;

const PREVIEW_READS = [
  /^\/api\/v1\/threads\/[^/]+\/worktree\/files\/.+$/u,
  /^\/api\/v1\/threads\/[^/]+\/thread-storage\/files\/.+$/u,
  /^\/api\/v1\/threads\/[^/]+\/files\/raw$/u,
];

export interface CallerTrustReader {
  get(
    key:
      | typeof CALLER_TRUSTED_CONTEXT_KEY
      | typeof CALLER_TOKEN_REJECTED_CONTEXT_KEY,
  ): boolean | undefined;
}

function isRead(method: string): boolean {
  const verb = method.toUpperCase();
  return verb === "GET" || verb === "HEAD";
}

function isPreviewRead(method: string, path: string): boolean {
  return isRead(method) && PREVIEW_READS.some((pattern) => pattern.test(path));
}

export function captureCallerTrust(
  context: Context,
  issuer: CallerProofIssuer,
): void {
  // A plain browser cannot set the desktop app's header, so it may present the
  // same caller token as a cookie. The header stays first when both are sent.
  const token =
    context.req.header(CALLER_TOKEN_HEADER) ??
    getCookie(context, CALLER_TOKEN_COOKIE);
  const ignored =
    context.req.header("sec-fetch-site")?.toLowerCase() === "cross-site" &&
    !isPreviewRead(context.req.method, context.req.path);
  const trusted = !ignored && issuer.verify(token);
  context.set(CALLER_TRUSTED_CONTEXT_KEY, trusted);
  context.set(
    CALLER_TOKEN_REJECTED_CONTEXT_KEY,
    token !== undefined && !ignored && !trusted,
  );
}

export function callerProofStatus(context: CallerTrustReader): string {
  return context.get(CALLER_TOKEN_REJECTED_CONTEXT_KEY) === true
    ? "invalid"
    : "required";
}

interface IncomingSocketBindings {
  incoming?: { socket?: CallerPeer };
}

function incomingSocket(context: Pick<Context, "env">): CallerPeer | undefined {
  const env = context.env as
    | (IncomingSocketBindings & { server?: IncomingSocketBindings })
    | undefined;
  return (env?.server ?? env)?.incoming?.socket;
}

export function arrivedOverLoopback(context: Pick<Context, "env">): boolean {
  const localAddress = incomingSocket(context)?.localAddress;
  return localAddress === undefined || isLoopbackAddress(localAddress);
}

// The connection whose OS user an open read must match. Null for a request
// without a socket (in process) or one from another computer: binding beyond
// loopback is only for trusted networks (start-server.ts).
export function loopbackPeer(context: Pick<Context, "env">): CallerPeer | null {
  const socket = incomingSocket(context);
  return socket !== undefined && arrivedOverLoopback(context) ? socket : null;
}

export function isTrustedCaller(context: CallerTrustReader): boolean {
  return context.get(CALLER_TRUSTED_CONTEXT_KEY) === true;
}

// Local mode trusts a caller only when the request crossed a loopback socket
// on both ends. Checking remoteAddress too keeps a localhost reverse proxy from
// turning into remote access. Requests without a socket are in-process calls,
// which cannot arrive from another machine.
export function isLocalTrustedCaller(
  context: Pick<Context, "env">,
  mode: CallerAuthMode,
): boolean {
  if (mode !== "local") return false;
  const socket = incomingSocket(context);
  if (socket === undefined) return true;
  return (
    socket.localAddress !== undefined &&
    isLoopbackAddress(socket.localAddress) &&
    socket.remoteAddress !== undefined &&
    isLoopbackAddress(socket.remoteAddress)
  );
}

// `busy`: an open read whose OS user check got no answer, so the caller is
// told to retry instead of being blamed on its sandbox (#2435).
export function callerProofRequiredResponse(
  context: CallerTrustReader,
  busy = false,
): Response {
  return new Response(
    JSON.stringify({
      code: CALLER_PROOF_REQUIRED_CODE,
      message: busy
        ? CALLER_PROOF_TIMED_OUT_MESSAGE
        : CALLER_PROOF_REQUIRED_MESSAGE,
    }),
    {
      headers: {
        "content-type": "application/json",
        [CALLER_PROOF_STATUS_HEADER]: callerProofStatus(context),
      },
      status: 401,
    },
  );
}

export function assertTrustedCaller(context: CallerTrustReader): void {
  if (!isTrustedCaller(context)) {
    throw new ApiError(
      401,
      CALLER_PROOF_REQUIRED_CODE,
      CALLER_PROOF_REQUIRED_MESSAGE,
    );
  }
}

const finishProofSchema = z
  .object({ claim: z.string().min(1).max(256) })
  .strict();

export function registerCallerProofRoutes(
  app: Hono,
  issuer: CallerProofIssuer,
): void {
  app.post("/caller-proofs", (context) => context.json(issuer.start()));
  app.post("/caller-proofs/:id", async (context) => {
    const body = finishProofSchema.safeParse(
      await context.req.json().catch(() => null),
    );
    const token = body.success
      ? await issuer.finish(context.req.param("id"), body.data.claim)
      : null;
    if (token === null) {
      throw new ApiError(403, "caller_proof_failed", "Caller proof failed");
    }
    return context.json({ token });
  });
}

// A one-time browser sign-in: redeem the proof the launcher printed, store the
// caller token in an HttpOnly cookie, and send the browser to the app. The
// cookie has no Secure flag because the npx app is served over loopback HTTP.
export function registerBrowserAuthRoute(
  app: Hono,
  issuer: CallerProofIssuer,
): void {
  app.get(BROWSER_AUTH_PATH, async (context) => {
    const id = context.req.query("id");
    const claim = context.req.query("claim");
    const token =
      id !== undefined && claim !== undefined
        ? await issuer.finish(id, claim)
        : null;
    if (token === null) return context.text("Caller proof failed", 403);
    setCookie(context, CALLER_TOKEN_COOKIE, token, {
      httpOnly: true,
      sameSite: "Strict",
      path: "/",
      maxAge: 24 * 60 * 60,
    });
    context.header("cache-control", "no-store");
    return context.redirect("/");
  });
}
