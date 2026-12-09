import { HttpError } from "../accounts/http.ts";
import { SealError } from "../accounts/sealing.ts";
import type { AccountStore } from "../accounts/store.ts";

/** Where the key is sealed in `credentials`. */
const KIND = "computer";
const NAME = "daytona";

/** Daytona's API, which the SDK also talks to unless DAYTONA_API_URL says otherwise. */
export const DAYTONA_API = "https://app.daytona.io/api";
const KEY = /^[!-~]{20,512}$/;
const CHECK_TIMEOUT_MS = 10_000;

export interface ComputerKeySettings {
  /** Whether a key is saved; the key itself never leaves the server. */
  saved: boolean;
}

export interface ComputerKeysOptions {
  fetch?: typeof fetch;
  /** The API to check keys against, when not Daytona's own. */
  apiUrl?: string;
}

/**
 * Each account's own Daytona key, so the person pays for their bots' computers. It is checked
 * with Daytona before it is kept, then sealed like every other credential.
 */
export class ComputerKeys {
  private readonly fetch: typeof fetch;
  private readonly apiUrl: string;

  constructor(
    private readonly store: AccountStore,
    opts: ComputerKeysOptions = {},
  ) {
    this.fetch = opts.fetch ?? fetch;
    this.apiUrl = (opts.apiUrl ?? DAYTONA_API).replace(/\/+$/, "");
  }

  /** The saved key, or null when there is none or it no longer opens. */
  async load(account: string): Promise<string | null> {
    try {
      return await this.store.credential(account, KIND, NAME);
    } catch (error) {
      if (error instanceof SealError) return null;
      throw error;
    }
  }

  async settings(account: string): Promise<ComputerKeySettings> {
    return { saved: (await this.load(account)) !== null };
  }

  /** Asks Daytona whether the key works; listing one sandbox starts nothing and costs nothing. */
  async check(key: string): Promise<void> {
    let response: Response;
    try {
      response = await this.fetch(`${this.apiUrl}/sandbox?limit=1`, {
        headers: { authorization: `Bearer ${key}` },
        redirect: "manual",
        signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
      });
      await response.body?.cancel();
    } catch {
      throw new HttpError(502, "Daytona could not be reached to check this key");
    }
    if (response.status === 401 || response.status === 403) {
      throw new HttpError(400, "Daytona turned this key down");
    }
    if (response.status < 200 || response.status > 299) {
      throw new HttpError(502, "Daytona was unable to check this key");
    }
  }

  /**
   * Saves `{ key }` from a request body once Daytona accepts it. `stillSignedIn` is asked again
   * afterwards, since the session may have ended while Daytona answered.
   */
  async save(
    account: string,
    data: unknown,
    stillSignedIn: () => Promise<boolean>,
  ): Promise<ComputerKeySettings> {
    if (typeof data !== "object" || data === null || Array.isArray(data)) {
      throw new HttpError(400, "Send a Daytona key");
    }
    const body = data as Record<string, unknown>;
    if (Object.keys(body).some((field) => field !== "key")) {
      throw new HttpError(400, "Send only the key");
    }
    if (typeof body.key !== "string" || !KEY.test(body.key)) {
      throw new HttpError(400, "A Daytona key is 20 to 512 visible characters with no spaces");
    }
    if (!(await this.store.validationAttempt(account))) {
      throw new HttpError(429, "Too many key checks for now; wait five minutes and retry.");
    }
    await this.check(body.key);
    if (!(await stillSignedIn())) throw new HttpError(401, "Sign in again");
    await this.store.putCredential(account, KIND, NAME, body.key);
    return { saved: true };
  }

  async remove(account: string): Promise<ComputerKeySettings> {
    await this.store.deleteCredential(account, KIND, NAME);
    return { saved: false };
  }
}
