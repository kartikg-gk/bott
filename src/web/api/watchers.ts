/**
 * App watchers of one bot: each looks at a connected app and raises an event when something new
 * turns up there. A job made with `when: "on <event>"` for the same bot runs on each one. A
 * watcher only looks while the bot is granted its app and the account has the app connected.
 *
 * Watcher: { id, bot, kind, app, event, when, config, every, nextPoll, lastPoll, failures,
 *            lastError, created, ready }
 * Kinds: gmail.message { from?, query? }, github.issue { repo }, github.pull-request { repo },
 *        linear.issue { assigned?, team? }, calendar.starting { minutes?, calendar? }
 *
 * - GET    /api/bots/:bot/watchers   -> { kinds: [{ name, app, every }], watchers: Watcher[] }
 * - POST   /api/bots/:bot/watchers   { kind, config?, event?, every? } -> 201 Watcher;
 *          409 when the event is taken or the account has as many watchers as it may keep
 * - DELETE /api/bots/:bot/watchers/:id -> { deleted: id }
 * Without connected apps (a server behind the local token) every route answers 404.
 */

import { z } from "zod";
import { HttpError } from "../../accounts/http.ts";
import type { BotApps } from "../../apps/access.ts";
import type { Bot } from "../../bots/bots.ts";
import { EVENT_NAME } from "../../schedule/wakeups.ts";
import { KINDS } from "../../watch/kinds.ts";
import { EventTaken, MAX_WATCHERS, type Watcher, WatchStore } from "../../watch/store.ts";
import type { ApiRouter, Ctx } from "../context.ts";
import { fresh, readJson } from "../router.ts";

const body = z
  .object({
    kind: z.string().min(1).max(64),
    config: z.record(z.string(), z.unknown()).optional(),
    event: z.string().regex(EVENT_NAME).optional(),
    every: z.number().int().min(60).max(86_400).optional(),
  })
  .strict();

interface Setup {
  apps: BotApps;
  watchers: WatchStore;
  bot: Bot;
}

async function setup(ctx: Ctx, botId: string): Promise<Setup> {
  const apps = ctx.gateway.sessions.apps;
  if (!apps) throw new HttpError(404, "Watchers need an account with connected apps");
  const bot = await ctx.gateway.store.bot(botId);
  if (!bot || bot.temporary) throw new HttpError(404, "No such bot");
  return { apps, bot, watchers: await WatchStore.open(ctx.gateway.store.ctx) };
}

async function view(ctx: Ctx, apps: BotApps, w: Watcher): Promise<Record<string, unknown>> {
  const { cursor: _cursor, actor: _actor, ...rest } = w;
  const app = KINDS[w.kind]?.app ?? null;
  const ready =
    app !== null &&
    (await ctx.gateway.store.pluginsFor(w.bot)).includes(app) &&
    (await apps.runner.configured(app));
  return { ...rest, app, when: `on ${w.event}`, ready };
}

/** The kind's own name, or the first free numbered one after it. */
function freeEvent(kind: string, taken: Set<string>): string {
  if (!taken.has(kind)) return kind;
  for (let n = 2; ; n++) if (!taken.has(`${kind}-${n}`)) return `${kind}-${n}`;
}

async function create(ctx: Ctx, request: Request, params: Record<string, string>) {
  const { apps, bot, watchers } = await setup(ctx, params.bot as string);
  const parsed = body.safeParse(await readJson(request));
  if (!parsed.success) throw new HttpError(400, "Those watcher settings are not valid");
  const kind = KINDS[parsed.data.kind];
  if (!kind) throw new HttpError(400, `There is no watcher of kind "${parsed.data.kind}"`);
  const config = kind.config.safeParse(parsed.data.config ?? {});
  if (!config.success) {
    throw new HttpError(400, `Those settings do not fit a ${kind.name} watcher`);
  }
  const existing = await watchers.list();
  if (existing.length >= MAX_WATCHERS) {
    throw new HttpError(409, `An account may keep at most ${MAX_WATCHERS} watchers`);
  }
  const event = parsed.data.event ?? freeEvent(kind.name, new Set(existing.map((w) => w.event)));
  try {
    const made = await watchers.add({
      bot: bot.id,
      actor: ctx.actor,
      kind: kind.name,
      event,
      config: config.data,
      every: parsed.data.every ?? kind.every,
    });
    return fresh(await view(ctx, apps, made), 201);
  } catch (error) {
    if (error instanceof EventTaken) throw new HttpError(409, error.message);
    throw error;
  }
}

export function watcherRoutes(router: ApiRouter): void {
  const many = "/api/bots/:bot/watchers";
  router
    .add("GET", many, async (ctx, _r, params) => {
      const { apps, bot, watchers } = await setup(ctx, params.bot as string);
      const listed = await watchers.list(bot.id);
      return fresh({
        kinds: Object.values(KINDS).map((k) => ({ name: k.name, app: k.app, every: k.every })),
        watchers: await Promise.all(listed.map((w) => view(ctx, apps, w))),
      });
    })
    .add("POST", many, create)
    .add("DELETE", `${many}/:watcher(\\d+)`, async (ctx, _r, params) => {
      const { bot, watchers } = await setup(ctx, params.bot as string);
      const id = Number(params.watcher);
      if (!(await watchers.remove(id, bot.id))) throw new HttpError(404, "No such watcher");
      return fresh({ deleted: id });
    });
}
