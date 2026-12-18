/**
 * The web handler: sign-in, the placeholder page and every /api route.
 *
 * All API answers are JSON with `Cache-Control: no-store`; a refusal is `{ error: string }`
 * with its status (400 bad input, 401 not signed in, 403 untrusted host, origin or proxy,
 * 404 unknown or someone else's, 405 wrong method, 409 conflict, 413 body over 2 MiB,
 * 429 too many attempts, 500 with no detail).
 *
 * Token mode (one person on this machine): every /api call sends
 * `Authorization: Bearer <BOTT_WEB_TOKEN>`.
 *
 * Google mode: the session cookie set by sign-in is sent by the browser. Requests must name the
 * configured host, and anything but GET/HEAD must carry the configured Origin.
 * - GET  /auth/login              -> 302 to Google
 * - GET  /auth/callback           -> 302 to "/" with the session cookie set
 * - POST /auth/logout             -> { signedOut: true }
 * - GET  /auth/session            -> { mode: "google" | "local" | "bearer", email: string | null }
 * - GET  /api/account/model       -> { provider, model, keys: string[] }
 * - PUT  /api/account/model       { provider, model, key? } -> same shape as GET
 * - DELETE /api/account/keys/:provider -> same shape as GET
 * - /api/account/browser and /api/runs/:run/browser, see api/browser.ts
 * - /api/account/computer, the account's Daytona key, see api/computer.ts
 * - /api/bots/:bot/secrets, see api/secrets.ts
 * - /api/bots/:bot/backup, see api/backup.ts
 * - GET  /api/setup               -> { ready, checks: [{ level: "ok" | "fix" | "note", text }] },
 *                                    what `bott doctor` finds, looked at most once a minute
 *
 * Either mode, with no sign-in:
 * - GET  /health                  -> { status: "ok", database: "answers", schema: string | null }
 *                                    or 503 { status: "unavailable", database: "does not answer" }
 *
 * With BOTT_PROXY_SECRET set, every request must carry it in `X-Bott-Proxy`, /health included.
 */

import { timingSafeEqual } from "node:crypto";
import { cookie, type GoogleLogin, SESSION_COOKIE } from "../accounts/google.ts";
import { HttpError } from "../accounts/http.ts";
import type { LocalLogin } from "../accounts/localLogin.ts";
import { bearerAllowed } from "../accounts/localToken.ts";
import type { AccountModels } from "../accounts/models.ts";
import type { Account } from "../accounts/store.ts";
import type { BrowserKeys } from "../browser/keys.ts";
import type { ComputerKeys } from "../computers/keys.ts";
import { type PlanSignIn, SignInError } from "../computers/planSignIn.ts";
import { isPlan } from "../runtime/plans.ts";
import type { SetupStatus } from "../setupStatus.ts";
import { backupRoutes } from "./api/backup.ts";
import { botRoutes } from "./api/bots.ts";
import { browserKeyRoutes, browserViewRoutes } from "./api/browser.ts";
import { chatRoutes } from "./api/chat.ts";
import { computerKeyRoutes } from "./api/computer.ts";
import { jobRoutes } from "./api/jobs.ts";
import { memoryRoutes } from "./api/memory.ts";
import { noteRoutes } from "./api/notes.ts";
import { resourceRoutes } from "./api/resources.ts";
import { runRoutes } from "./api/runs.ts";
import { secretRoutes } from "./api/secrets.ts";
import { uploadRoutes } from "./api/uploads.ts";
import { watcherRoutes } from "./api/watchers.ts";
import { type AppsSeam, NO_APPS } from "./apps.ts";
import type { ApiRouter, Ctx } from "./context.ts";
import type { Gateway } from "./gateway.ts";
import type { Asset } from "./page.ts";
import { fresh, Router, readJson } from "./router.ts";

/** The environment variable holding the secret a trusted proxy sends with every request. */
export const PROXY_SECRET_VARIABLE = "BOTT_PROXY_SECRET";
/** The header that secret arrives in. */
export const PROXY_HEADER = "x-bott-proxy";
const PROXY_SECRET = /^[A-Za-z0-9_-]{43,128}$/;

/** Served at "/" until the interface is designed; the API under /api is complete without it. */
export const PLACEHOLDER_PAGE =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>bott</title></head>' +
  "<body><p>The interface for this server is on its way. The API is running.</p></body></html>";

/** Why a proxy secret is too weak to use, or null when it will do. */
export function proxySecretProblem(secret: string): string | null {
  return PROXY_SECRET.test(secret)
    ? null
    : `${PROXY_SECRET_VARIABLE} must be 43 to 128 URL-safe base64 characters`;
}

/** Asks the database to answer and names the schema it holds; throws when it cannot. */
export type HealthProbe = () => Promise<{ schema: string | null }>;

/** How long /health waits for the database before calling it down. */
const HEALTH_WAIT_MS = 5000;

/** One person on this machine, unlocked with a bearer token. */
export interface TokenAuth {
  mode: "token";
  token: string;
  gateway: Gateway;
}

/** Google sign-in, with a gateway of its own for each account. */
export interface GoogleAuth {
  mode: "google";
  /** Google sign-in, or the single account of bott installed on someone's own computer. */
  login: GoogleLogin | LocalLogin;
  models: AccountModels;
  /** The account's Browser Run key; bots get no browser when left out. */
  browser?: BrowserKeys;
  /** The account's Daytona key, for bots' Daytona computers. */
  computer?: ComputerKeys;
  /** Signs subscription plans in on this machine; only where bots have Docker computers. */
  plans?: PlanSignIn;
  gateway: (account: Account) => Promise<Gateway>;
}

export interface AppOptions {
  auth: TokenAuth | GoogleAuth;
  /** When set, every request must carry it in the proxy header; nothing reaches us directly. */
  proxySecret?: string | undefined;
  /** The page served at "/"; a short placeholder when the interface is not there. */
  page?: string;
  /** Files the page loads, by path ("/app.js"); served to anyone, they hold no data. */
  assets?: Map<string, Asset>;
  /** Connected apps; none until the apps layer is part of the build. */
  apps?: AppsSeam;
  /** Checks the database for /health; without it /health only says the server is up. */
  health?: HealthProbe;
  /** How long /health waits for the probe, in milliseconds. */
  healthWaitMs?: number;
  /** The server's setup checks, served at /api/setup to anyone signed in. */
  setup?: () => Promise<SetupStatus>;
}

/** Every API route, for whichever gateway a request is resolved to. */
export function apiRouter(): ApiRouter {
  const router: ApiRouter = new Router<Ctx>();
  chatRoutes(router);
  runRoutes(router);
  botRoutes(router);
  jobRoutes(router);
  watcherRoutes(router);
  resourceRoutes(router);
  memoryRoutes(router);
  noteRoutes(router);
  browserViewRoutes(router);
  uploadRoutes(router);
  secretRoutes(router);
  backupRoutes(router);
  return router;
}

/** Turns anything a handler throws into a JSON error; unexpected ones say nothing inside. */
export function failure(error: unknown): Response {
  if (error instanceof HttpError) return fresh({ error: error.message }, error.status);
  // The person sees nothing of it, so whoever runs the server must.
  console.error("A request failed:", error);
  return fresh({ error: "Something went wrong on the server" }, 500);
}

function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

/** The routes Google mode adds: the person's model choice and saved keys. */
function accountRoutes(router: ApiRouter, models: AccountModels, plans?: PlanSignIn): void {
  const who = (ctx: Ctx) => (ctx.account as Account).id;
  const instance = (ctx: Ctx) => who(ctx).replaceAll("-", "").toLowerCase();
  if (plans) {
    router
      .add("GET", "/api/account/plans/:plan", async (ctx, _r, params) => {
        if (!isPlan(params.plan)) throw new HttpError(404, "Unknown plan");
        return fresh(await plans.status(params.plan, instance(ctx)));
      })
      .add("POST", "/api/account/plans/:plan/sign-in", async (ctx, _r, params) => {
        if (!isPlan(params.plan)) throw new HttpError(404, "Unknown plan");
        try {
          return fresh(await plans.start(params.plan, instance(ctx)));
        } catch (error) {
          throw new HttpError(502, error instanceof Error ? error.message : "The sign-in failed");
        }
      })
      .add("POST", "/api/account/plans/claude-plan/code", async (ctx, request) => {
        const body = (await readJson(request)) as { code?: unknown } | null;
        try {
          return fresh(await plans.finish(instance(ctx), body?.code));
        } catch (error) {
          if (error instanceof SignInError) throw new HttpError(400, error.message);
          throw error;
        }
      });
  }
  router
    .add("GET", "/api/account/model", async (ctx) => fresh(await models.settings(who(ctx))))
    .add("PUT", "/api/account/model", async (ctx, request) =>
      fresh(await models.save(who(ctx), await readJson(request), () => ctx.alive())),
    )
    .add("DELETE", "/api/account/keys/:provider", async (ctx, _r, params) =>
      fresh(await models.remove(who(ctx), params.provider as string)),
    );
}

/** Where a provider sends the browser back after someone connects an app. */
/** Sent with the page and its files: nothing from elsewhere runs or frames it. */
const PAGE_HEADERS = {
  "Cache-Control": "no-cache",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "same-origin",
  "Content-Security-Policy":
    "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; " +
    "connect-src 'self'; " +
    "frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

const APP_CALLBACK = /^\/auth\/apps\/([a-z0-9_-]+)\/callback$/;

/** The request handler for the page and the API, in either sign-in mode. */
export function createApp(opts: AppOptions): (request: Request) => Promise<Response> {
  const { auth } = opts;
  const weak = opts.proxySecret === undefined ? null : proxySecretProblem(opts.proxySecret);
  if (weak) throw new Error(weak);
  const router = apiRouter();
  if (auth.mode === "google") accountRoutes(router, auth.models, auth.plans);
  if (auth.mode === "google" && auth.browser) browserKeyRoutes(router, auth.browser);
  if (auth.mode === "google" && auth.computer) computerKeyRoutes(router, auth.computer);
  (opts.apps ?? NO_APPS).routes(router);
  const setupChecks = opts.setup;
  if (setupChecks) router.add("GET", "/api/setup", async () => fresh(await setupChecks()));

  const page = () =>
    new Response(opts.page ?? PLACEHOLDER_PAGE, {
      headers: { ...PAGE_HEADERS, "Content-Type": "text/html; charset=utf-8" },
    });

  /** One of the page's own files, or null when `path` names none. */
  const asset = (request: Request, path: string): Response | null => {
    if (request.method !== "GET" && request.method !== "HEAD") return null;
    const found = opts.assets?.get(path);
    if (!found) return null;
    return new Response(request.method === "HEAD" ? null : found.body, {
      headers: { ...PAGE_HEADERS, "Content-Type": found.type },
    });
  };

  /** Up or not, and which schema; never a path, an error text or anything about an account. */
  async function health(request: Request): Promise<Response> {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return fresh({ error: "That method is not allowed here" }, 405);
    }
    if (!opts.health) return fresh({ status: "ok" });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("late")), opts.healthWaitMs ?? HEALTH_WAIT_MS);
    });
    try {
      const { schema } = await Promise.race([opts.health(), late]);
      return fresh({ status: "ok", database: "answers", schema });
    } catch {
      return fresh({ status: "unavailable", database: "does not answer" }, 503);
    } finally {
      clearTimeout(timer);
    }
  }

  async function api(request: Request, path: string, ctx: Ctx): Promise<Response> {
    const found = router.match(request.method, path);
    if (found === null) return fresh({ error: "Not found" }, 404);
    if (found === "method") return fresh({ error: "That method is not allowed here" }, 405);
    const response = await found.handler(ctx, request, found.params);
    response.headers.set("Cache-Control", "no-store");
    return response;
  }

  async function google(request: Request, path: string, setup: GoogleAuth): Promise<Response> {
    const { login } = setup;
    if (!login.requestAllowed(request, { trustedProxy: opts.proxySecret !== undefined })) {
      return fresh({ error: "This host or origin is not trusted" }, 403);
    }
    const get = request.method === "GET" || request.method === "HEAD";
    if (path === "/auth/login" && get) return login.start(request);
    if (path === "/auth/callback" && get) return login.callback(request);
    if (path === "/auth/logout" && request.method === "POST") return login.logout(request);
    const token = cookie(request, SESSION_COOKIE);
    const account = await login.identity(token);
    if (path === "/auth/session" && get) {
      return fresh({ mode: login.kind, email: account?.email ?? null });
    }
    if (path === "/" && get) return page();
    const returning = get ? APP_CALLBACK.exec(path) : null;
    if (!returning && !path.startsWith("/api/")) return fresh({ error: "Not found" }, 404);
    if (!account) {
      const how = login.kind === "local" ? "Open bott from its desktop app" : "Sign in with Google";
      return fresh({ error: `${how} first` }, 401);
    }
    const gateway = await setup.gateway(account);
    const ctx: Ctx = {
      gateway,
      actor: gateway.actor,
      account,
      session: token ?? "",
      alive: async () => (await login.identity(token)) !== null,
    };
    if (returning) {
      if (!opts.apps?.callback) return fresh({ error: "Not found" }, 404);
      return opts.apps.callback(ctx, returning[1] as string, new URL(request.url));
    }
    return api(request, path, ctx);
  }

  async function local(request: Request, path: string, setup: TokenAuth): Promise<Response> {
    const get = request.method === "GET" || request.method === "HEAD";
    if (path === "/" && get) return page();
    if (path === "/auth/session" && get) return fresh({ mode: "bearer", email: null });
    if (!path.startsWith("/api/")) return fresh({ error: "Not found" }, 404);
    if (!bearerAllowed(request.headers.get("authorization"), setup.token)) {
      return fresh({ error: "The token is missing or wrong" }, 401);
    }
    const { gateway } = setup;
    return api(request, path, {
      gateway,
      actor: gateway.actor,
      account: null,
      alive: async () => true,
    });
  }

  return async (request) => {
    try {
      if (opts.proxySecret !== undefined) {
        // Several copies of the header arrive joined by commas, which never match the secret.
        const sent = request.headers.get(PROXY_HEADER);
        if (sent === null || !sameText(sent, opts.proxySecret)) {
          return fresh({ error: "Requests must come through the trusted proxy" }, 403);
        }
      }
      const path = new URL(request.url).pathname;
      // Probes from a load balancer or uptime check name whatever host they like.
      if (path === "/health") return await health(request);
      const file = asset(request, path);
      if (file) return file;
      return auth.mode === "google"
        ? await google(request, path, auth)
        : await local(request, path, auth);
    } catch (error) {
      return failure(error);
    }
  };
}
