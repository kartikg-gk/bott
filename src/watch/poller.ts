/**
 * Looks at an account's connected apps for its watchers and raises their events. Each item
 * raises one event: its provider ID is the delivery, and the wake-up receipt keeps a second
 * look, or a look from a restarted process, from raising it again. The cursor only saves
 * reading the same items over and over. Looks are paced per account and put off after errors.
 */

import { createHash } from "node:crypto";
import type { BotApps } from "../apps/access.ts";
import { AppError, HttpError, NetworkError } from "../apps/http.ts";
import type { WatchHook } from "../runner.ts";
import { automationEnabled, DELIVERY_ID, receiveWakeup } from "../schedule/wakeups.ts";
import type { Store } from "../store/store.ts";
import { KINDS, type WatchKind } from "./kinds.ts";
import { type Watcher, WatchStore } from "./store.ts";

/** Looks one account may make in a minute, unless told otherwise. */
const PER_MINUTE = 10;
/** Seconds between looks for due watchers. */
const LOOK_SECONDS = 15;
/** The longest a failing watcher is put off, in seconds. */
const MAX_BACKOFF = 6 * 3600;
/** Days a note about a raised item is kept. */
const NOTE_DAYS = 30;

export interface AppWatchOptions {
  store: Store;
  /** The account's apps: their tokens and requests. */
  apps: BotApps;
  perMinute?: number;
  lookSeconds?: number;
  kinds?: Record<string, WatchKind>;
}

/**
 * The watch hook for one account's runner: present when the account's bots have apps, which is
 * only for signed-in accounts.
 */
export function watchFor(gateway: {
  store: Store;
  sessions: { apps: BotApps | undefined };
}): AppWatch | undefined {
  const apps = gateway.sessions.apps;
  return apps ? new AppWatch({ store: gateway.store, apps }) : undefined;
}

/** A delivery ID the wake-up queue takes: the provider's own ID when it fits, else its hash. */
export function deliveryFor(id: string): string {
  if (DELIVERY_ID.test(id)) return id;
  return `h${createHash("sha256").update(id).digest("hex").slice(0, 40)}`;
}

/** Why a look failed, in words safe to show: never the provider's own reply. */
function reason(app: string, error: unknown): string {
  if (error instanceof HttpError) return `${app} answered with status ${error.status}`;
  if (error instanceof NetworkError || error instanceof AppError) return error.message;
  return `${app} could not be read`;
}

export class AppWatch implements WatchHook {
  private readonly kinds: Record<string, WatchKind>;
  private readonly perMinute: number;
  private readonly lookSeconds: number;
  private table: Promise<WatchStore> | undefined;
  /** When this account's recent looks were made, by the store clock. */
  private recent: number[] = [];
  private looked = Number.NEGATIVE_INFINITY;
  private tidied = Number.NEGATIVE_INFINITY;

  constructor(private readonly opts: AppWatchOptions) {
    this.kinds = opts.kinds ?? KINDS;
    this.perMinute = opts.perMinute ?? PER_MINUTE;
    this.lookSeconds = opts.lookSeconds ?? LOOK_SECONDS;
  }

  private watchers(): Promise<WatchStore> {
    this.table ??= WatchStore.open(this.opts.store.ctx).catch((error: unknown) => {
      this.table = undefined;
      throw error;
    });
    return this.table;
  }

  async note(event: string, delivery: string): Promise<string | null> {
    return (await this.watchers()).note(event, delivery);
  }

  /** Looks at the watchers that are due, as many as this minute's share allows. */
  async poll(signal: AbortSignal): Promise<void> {
    const { store } = this.opts;
    const { db, instance, clock } = store.ctx;
    const now = clock();
    if (now - this.looked < this.lookSeconds) return;
    this.looked = now;
    const watchers = await this.watchers();
    if (now - this.tidied >= 3600) {
      this.tidied = now;
      await watchers.dropNotes(now - NOTE_DAYS * 86400);
    }
    if (!(await automationEnabled(db, instance))) return;
    this.recent = this.recent.filter((at) => at > now - 60);
    const due = await watchers.due(now, this.perMinute - this.recent.length);
    for (const watcher of due) {
      if (signal.aborted) return;
      await this.look(watchers, watcher, now, signal);
    }
  }

  private async look(
    watchers: WatchStore,
    watcher: Watcher,
    now: number,
    signal: AbortSignal,
  ): Promise<void> {
    const { store, apps } = this.opts;
    const { db, instance } = store.ctx;
    const bot = await store.bot(watcher.bot);
    if (!bot) {
      await watchers.remove(watcher.id);
      return;
    }
    const later = now + watcher.every;
    const kind = this.kinds[watcher.kind];
    if (!kind) {
      await watchers.hold(watcher, "This kind of watcher is no longer offered", later);
      return;
    }
    const granted = (await store.pluginsFor(bot.id)).includes(kind.app);
    if (!granted || !(await apps.runner.configured(kind.app))) {
      await watchers.hold(
        watcher,
        `${bot.name} is not granted ${kind.app}, or the account has not connected it`,
        later,
      );
      return;
    }
    this.recent.push(now);
    const setback = (why: string) => {
      const wait = Math.min(watcher.every * 2 ** (watcher.failures + 1), MAX_BACKOFF);
      return watchers.setback(watcher, why, now + wait, now);
    };
    let found: Awaited<ReturnType<WatchKind["look"]>>;
    try {
      found = await apps.runner.read(
        kind.app,
        (ctx) =>
          kind.look({ fetch: ctx.fetch, token: ctx.token, now }, watcher.config, watcher.cursor),
        signal,
      );
    } catch (error) {
      if (signal.aborted) return;
      await setback(reason(kind.app, error));
      return;
    }
    for (const item of found.found) {
      const delivery = deliveryFor(item.id);
      try {
        await watchers.saveNote(watcher.event, delivery, item.note, now);
        await receiveWakeup(db, instance, watcher.actor, watcher.event, delivery, now, {
          bot: watcher.bot,
        });
      } catch (error) {
        // The cursor stays where it was, so the next look raises what is left.
        await setback(error instanceof Error ? error.message : "The event could not be raised");
        return;
      }
    }
    await watchers.advance(watcher, found.cursor, later, now);
  }
}
