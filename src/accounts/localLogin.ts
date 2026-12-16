import { timingSafeEqual } from "node:crypto";
import { cookie, SESSION_COOKIE } from "./google.ts";
import { HttpError, noStoreJson } from "./http.ts";
import { type Account, type AccountStore, SESSION_SECONDS } from "./store.ts";

/** The one account a local install keeps; its subject can never be a Google one. */
export const LOCAL_SUBJECT = "local:this-computer";
export const LOCAL_NAME = "this computer";
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

export interface LocalLoginOptions {
  /** The page's origin; it has to be on this machine. */
  origin: string;
  /** The key that opens a session, which only the desktop app or the person running bott has. */
  key: string;
}

/**
 * Sign-in for bott installed on someone's own computer: one account, opened by visiting
 * /auth/login with the install's key. The desktop app does that when it starts, so the person
 * never sees a sign-in page, while other programs on the machine cannot open a session.
 */
export class LocalLogin {
  readonly kind = "local";
  private readonly host: string;

  constructor(
    private readonly store: AccountStore,
    private readonly opts: LocalLoginOptions,
  ) {
    const url = new URL(opts.origin);
    if (!LOOPBACK.has(url.hostname)) {
      throw new Error("Local sign-in only serves a page on this computer");
    }
    if (opts.key.length < 16) throw new Error("The local sign-in key is too short");
    this.host = url.host;
  }

  requestAllowed(request: Request, opts: { trustedProxy?: boolean } = {}): boolean {
    if (!opts.trustedProxy && (request.headers.get("host") ?? "").toLowerCase() !== this.host) {
      return false;
    }
    const origin = request.headers.get("origin");
    return (
      origin === this.opts.origin || (origin === null && ["GET", "HEAD"].includes(request.method))
    );
  }

  /** Only the install's own account may run here, never one left by an earlier Google setup. */
  permitted(email: string, domain: string | null | undefined): boolean {
    return email === LOCAL_NAME && !domain;
  }

  async identity(token: string | null | undefined): Promise<Account | null> {
    const account = await this.store.session(token);
    return account?.subject === LOCAL_SUBJECT ? account : null;
  }

  private keyMatches(given: string): boolean {
    const a = Buffer.from(given, "utf8");
    const b = Buffer.from(this.opts.key, "utf8");
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /** Opens a session when the request carries the install's key, then shows the page. */
  async start(request: Request): Promise<Response> {
    const given = new URL(request.url).searchParams.get("key") ?? "";
    if (!this.keyMatches(given)) {
      throw new HttpError(403, "Open bott from its desktop app to sign in");
    }
    await this.store.signOut(cookie(request, SESSION_COOKIE));
    const token = await this.store.signIn(LOCAL_SUBJECT, LOCAL_NAME, null);
    const secure = this.opts.origin.startsWith("https:") ? "; Secure" : "";
    return new Response(null, {
      status: 302,
      headers: {
        Location: "/",
        "Cache-Control": "no-store",
        "Set-Cookie": `${SESSION_COOKIE}=${token}; Max-Age=${SESSION_SECONDS}; Path=/; HttpOnly; SameSite=Lax${secure}`,
      },
    });
  }

  async callback(): Promise<Response> {
    throw new HttpError(404, "Not found");
  }

  async logout(request: Request): Promise<Response> {
    await this.store.signOut(cookie(request, SESSION_COOKIE));
    const response = noStoreJson({ signedOut: true });
    response.headers.append(
      "Set-Cookie",
      `${SESSION_COOKIE}=""; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0; Path=/`,
    );
    return response;
  }
}
