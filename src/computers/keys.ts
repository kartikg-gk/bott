import { HttpError } from "../accounts/http.ts";
import { SealError } from "../accounts/sealing.ts";
import type { AccountStore } from "../accounts/store.ts";

/** Where keys are sealed in `credentials`; the name is the provider. */
const KIND = "computer";

/** The services an account can give its bots computers on. */
export const COMPUTER_PROVIDERS = ["daytona", "e2b"] as const;
export type ComputerProvider = (typeof COMPUTER_PROVIDERS)[number];

/** Daytona's API, which the SDK also talks to unless DAYTONA_API_URL says otherwise. */
export const DAYTONA_API = "https://app.daytona.io/api";
/** E2B's API, as its SDK reaches it. */
export const E2B_API = "https://api.e2b.app";
const KEY = /^[!-~]{20,512}$/;
const CHECK_TIMEOUT_MS = 10_000;

const LABELS: Record<ComputerProvider, string> = { daytona: "Daytona", e2b: "E2B" };

export interface ComputerKey {
  provider: ComputerProvider;
  key: string;
}

export interface ComputerKeySettings {
  /** Whether a key is saved; the key itself never leaves the server. */
  saved: boolean;
  provider: ComputerProvider | null;
}

export interface ComputerKeysOptions {
  fetch?: typeof fetch;
  /** Daytona's API, when not its usual address. */
  apiUrl?: string;
  /** E2B's API, when not its usual address. */
  e2bApiUrl?: string;
}

const known = (value: unknown): value is ComputerProvider =>
  typeof value === "string" && (COMPUTER_PROVIDERS as readonly string[]).includes(value);

/**
 * Each account's own key for its bots' computers, on Daytona or E2B, so the person pays for what
 * their bots use. A key is checked with its service before it is kept, then sealed like every
 * other credential. An account keeps one provider's key at a time.
 */
export class ComputerKeys {
  private readonly fetch: typeof fetch;
  private readonly urls: Record<ComputerProvider, string>;

  constructor(
    private readonly store: AccountStore,
    opts: ComputerKeysOptions = {},
  ) {
    this.fetch = opts.fetch ?? fetch;
    this.urls = {
      daytona: (opts.apiUrl ?? DAYTONA_API).replace(/\/+$/, ""),
      e2b: (opts.e2bApiUrl ?? E2B_API).replace(/\/+$/, ""),
    };
  }

  /** The saved key and its provider, or null when there is none or it no longer opens. */
  async load(account: string): Promise<ComputerKey | null> {
    for (const provider of COMPUTER_PROVIDERS) {
      let key: string | null;
      try {
        key = await this.store.credential(account, KIND, provider);
      } catch (error) {
        if (error instanceof SealError) continue;
        throw error;
      }
      if (key !== null) return { provider, key };
    }
    return null;
  }

  async settings(account: string): Promise<ComputerKeySettings> {
    const found = await this.load(account);
    return { saved: found !== null, provider: found?.provider ?? null };
  }

  /** Asks the service whether the key works; listing one sandbox starts nothing and costs nothing. */
  async check(provider: ComputerProvider, key: string): Promise<void> {
    const label = LABELS[provider];
    const [url, headers] =
      provider === "daytona"
        ? [`${this.urls.daytona}/sandbox?limit=1`, { authorization: `Bearer ${key}` }]
        : [`${this.urls.e2b}/v2/sandboxes?limit=1`, { "x-api-key": key }];
    let response: Response;
    try {
      response = await this.fetch(url, {
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
      });
      await response.body?.cancel();
    } catch {
      throw new HttpError(502, `${label} could not be reached to check this key`);
    }
    if (response.status === 401 || response.status === 403) {
      throw new HttpError(400, `${label} turned this key down`);
    }
    if (response.status < 200 || response.status > 299) {
      throw new HttpError(502, `${label} was unable to check this key`);
    }
  }

  /**
   * Saves `{ provider?, key }` from a request body once the service accepts it; the provider is
   * Daytona when left out. `stillSignedIn` is asked again afterwards, since the session may have
   * ended while the service answered.
   */
  async save(
    account: string,
    data: unknown,
    stillSignedIn: () => Promise<boolean>,
  ): Promise<ComputerKeySettings> {
    if (typeof data !== "object" || data === null || Array.isArray(data)) {
      throw new HttpError(400, "Send a key for the bots' computers");
    }
    const body = data as Record<string, unknown>;
    if (Object.keys(body).some((field) => field !== "key" && field !== "provider")) {
      throw new HttpError(400, "Send only the provider and the key");
    }
    const provider = body.provider ?? "daytona";
    if (!known(provider)) throw new HttpError(400, "Choose daytona or e2b");
    if (typeof body.key !== "string" || !KEY.test(body.key)) {
      throw new HttpError(400, "A key is 20 to 512 visible characters with no spaces");
    }
    if (!(await this.store.validationAttempt(account))) {
      throw new HttpError(429, "Too many key checks for now; wait five minutes and retry.");
    }
    await this.check(provider, body.key);
    if (!(await stillSignedIn())) throw new HttpError(401, "Sign in again");
    await this.store.putCredential(account, KIND, provider, body.key);
    for (const other of COMPUTER_PROVIDERS) {
      if (other !== provider) await this.store.deleteCredential(account, KIND, other);
    }
    return { saved: true, provider };
  }

  async remove(account: string): Promise<ComputerKeySettings> {
    for (const provider of COMPUTER_PROVIDERS) {
      await this.store.deleteCredential(account, KIND, provider);
    }
    return { saved: false, provider: null };
  }
}
