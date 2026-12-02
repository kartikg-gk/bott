/**
 * Secrets a person gives one of their bots, such as a service token. Each is sealed in the
 * account store's credentials, bound to the account, the bot and its name. Only the names ever
 * leave the server; the values reach the bot's commands as environment variables and nothing
 * else, never the model or the run journal.
 */

import { createHash } from "node:crypto";
import { SealError } from "../accounts/sealing.ts";
import type { AccountStore } from "../accounts/store.ts";

/** Longest value a secret may hold. */
export const MAX_SECRET_VALUE = 8192;

const NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
/** Variables a shell or program reads to decide how it runs; a secret may not replace them. */
const RESERVED = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "ENV",
  "IFS",
  "PWD",
  "OLDPWD",
  "CDPATH",
  "TERM",
  "TMPDIR",
  "LANG",
  "HOSTNAME",
  "PS1",
  "PS2",
  "PS4",
  "PROMPT_COMMAND",
  "NODE_OPTIONS",
  "NODE_PATH",
]);
const RESERVED_PREFIXES = ["LD_", "DYLD_", "BASH_", "BOTT_", "LC_"];

/** Why a name cannot be a secret's, or null when it can. */
export function secretNameProblem(name: unknown): string | null {
  if (typeof name !== "string" || !NAME.test(name)) {
    return "A secret's name is 1 to 64 upper-case letters, digits or underscores, starting with a letter";
  }
  if (RESERVED.has(name) || RESERVED_PREFIXES.some((prefix) => name.startsWith(prefix))) {
    return `${name} is an environment variable the computer itself relies on; choose another name`;
  }
  return null;
}

/** A secret's name or value is not acceptable. */
export class SecretProblem extends Error {
  override name = "SecretProblem";
}

/** The parts of the account store secrets are kept in. */
export type SecretVault = Pick<
  AccountStore,
  "credential" | "putCredential" | "deleteCredential" | "names"
>;

const kind = (bot: string) => `bot-secret:${bot}`;
const fingerprint = (value: string | null) =>
  value === null ? null : createHash("sha256").update(value, "utf8").digest("hex");

/** One account's bot secrets. */
export class BotSecrets {
  private readonly waiters = new Set<() => void>();
  /** Values saved through this object so far, so a wait sees one that lands as it starts. */
  private saves = 0;
  private readonly pollMs: number;

  constructor(
    private readonly vault: SecretVault,
    readonly account: string,
    opts: { pollMs?: number } = {},
  ) {
    this.pollMs = opts.pollMs ?? 2000;
  }

  /** The bot's secret names, in order. */
  names(bot: string): Promise<string[]> {
    return this.vault.names(this.account, kind(bot));
  }

  async put(bot: string, name: string, value: string): Promise<void> {
    const problem = secretNameProblem(name);
    if (problem) throw new SecretProblem(problem);
    if (value.length === 0 || value.length > MAX_SECRET_VALUE || value.includes("\0")) {
      throw new SecretProblem(
        `A secret's value is 1 to ${MAX_SECRET_VALUE} characters, with no NUL character`,
      );
    }
    await this.vault.putCredential(this.account, kind(bot), name, value);
    this.saves += 1;
    for (const wake of [...this.waiters]) wake();
  }

  /** Removes one secret; false when the bot had none by that name. */
  async remove(bot: string, name: string): Promise<boolean> {
    if (!(await this.names(bot)).includes(name)) return false;
    await this.vault.deleteCredential(this.account, kind(bot), name);
    return true;
  }

  /** Removes every secret the bot has, as when the bot is deleted. */
  async clear(bot: string): Promise<void> {
    for (const name of await this.names(bot)) {
      await this.vault.deleteCredential(this.account, kind(bot), name);
    }
  }

  /** The value, or null when there is none or it no longer opens with this server's key. */
  private async value(bot: string, name: string): Promise<string | null> {
    try {
      return await this.vault.credential(this.account, kind(bot), name);
    } catch (error) {
      if (error instanceof SealError) return null;
      throw error;
    }
  }

  /** The bot's secrets as environment variables for its commands. */
  async env(bot: string): Promise<Record<string, string>> {
    const found: Record<string, string> = {};
    for (const name of await this.names(bot)) {
      if (secretNameProblem(name) !== null) continue;
      const value = await this.value(bot, name);
      if (value !== null) found[name] = value;
    }
    return found;
  }

  /**
   * Waits for the person to give the secret a value it does not hold now. Saves in this process
   * wake the wait at once; those another process makes are seen on the next look. True when a
   * value arrived, false when `ms` passed or `signal` aborted first.
   */
  async wait(
    bot: string,
    name: string,
    opts: { ms: number; signal?: AbortSignal | undefined },
  ): Promise<boolean> {
    const started = this.saves;
    const before = fingerprint(await this.value(bot, name));
    if (this.saves !== started && (await this.value(bot, name)) !== null) return true;
    const deadline = Date.now() + opts.ms;
    while (!opts.signal?.aborted) {
      const left = deadline - Date.now();
      if (left <= 0) return false;
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.waiters.delete(done);
          opts.signal?.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, Math.min(left, this.pollMs));
        this.waiters.add(done);
        opts.signal?.addEventListener("abort", done, { once: true });
      });
      if (opts.signal?.aborted) return false;
      const now = await this.value(bot, name);
      if (now !== null && fingerprint(now) !== before) return true;
    }
    return false;
  }
}
