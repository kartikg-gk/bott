/**
 * The once-a-night work `bott runner` does for each instance beside its jobs: the notes tidy-up
 * and the GitHub backup. The runner knows one nightly hook; this puts both behind it.
 */

import type { BotApps } from "../apps/access.ts";
import type { FolderMirror } from "../bots/folders.ts";
import { NightlyBackup } from "../bots/githubBackup.ts";
import type { TidyPass } from "../runner.ts";
import type { Store } from "../store/store.ts";

/** Runs each pass in turn; one that fails is logged and the next still runs. */
export function inTurn(parts: { label: string; pass: TidyPass }[]): TidyPass {
  return {
    async pass(opts) {
      for (const part of parts) {
        if (opts.signal?.aborted) return;
        try {
          await part.pass.pass(opts);
        } catch (error) {
          console.warn(`The nightly ${part.label} stopped early:`, error);
        }
      }
    },
  };
}

/** The GitHub backup for one instance, writing through its account's GitHub connection. */
export function githubBackupFor(gateway: {
  store: Store;
  runtime: { stateDir: string };
  folders?: FolderMirror | undefined;
  sessions: { apps: BotApps | undefined };
}): NightlyBackup {
  const apps = gateway.sessions.apps;
  return new NightlyBackup({
    store: gateway.store,
    stateDir: gateway.runtime.stateDir,
    folders: gateway.folders,
    github: apps ? (work) => apps.runner.read("github", work) : undefined,
  });
}
