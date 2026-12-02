/**
 * A kept bot's topic notes, read-only, and the switch for its nightly notes tidy-up. Notes are
 * written by the bot itself (write_note) and by the tidy-up; PREFERENCES.md and KNOWLEDGE.md stay
 * at /api/bots/:bot/memory.
 *
 * TidyView: { enabled: boolean, lastRun: seconds | null, lastStatus: "completed" | "nothing_new" |
 *             "over_budget" | "failed" | null }
 *
 * - GET /api/bots/:bot/tidy                    -> TidyView
 * - PUT /api/bots/:bot/tidy { enabled }        -> TidyView; off by default
 * - GET /api/bots/:bot/notes                   -> [{ name, summary, bytes }], by name
 * - GET /api/bots/:bot/notes/:name             -> { name, text }; 404 when there is none
 */

import { join } from "node:path";
import { HttpError } from "../../accounts/http.ts";
import { type Bot, botRoot } from "../../bots/bots.ts";
import { NOTE_NAME, NoteShelf } from "../../bots/notes.ts";
import { setTidy, tidyView } from "../../runtime/tidy.ts";
import type { ApiRouter, Ctx } from "../context.ts";
import { fresh, readObject } from "../router.ts";

/** The kept bot named in the path; temporary bots are not shown. */
async function kept(ctx: Ctx, params: Record<string, string>): Promise<Bot> {
  const bot = await ctx.gateway.store.bot(params.bot as string);
  if (!bot || bot.temporary) throw new HttpError(404, "No such bot");
  return bot;
}

/** The bot's notes, brought up to date with what a hosted server stored. */
async function shelf(ctx: Ctx, bot: Bot): Promise<NoteShelf> {
  await ctx.gateway.folders.fill(bot);
  return new NoteShelf(join(botRoot(ctx.gateway.runtime.stateDir, bot), "memory"));
}

export function noteRoutes(router: ApiRouter): void {
  router
    .add("GET", "/api/bots/:bot/tidy", async (ctx, _request, params) => {
      const bot = await kept(ctx, params);
      return fresh(await tidyView(ctx.gateway.store.ctx, bot.id));
    })
    .add("PUT", "/api/bots/:bot/tidy", async (ctx, request, params) => {
      const bot = await kept(ctx, params);
      const body = await readObject(request, "Send { enabled: true } or { enabled: false }");
      if (Object.keys(body).join(",") !== "enabled" || typeof body.enabled !== "boolean") {
        throw new HttpError(400, "Send { enabled: true } or { enabled: false }");
      }
      return fresh(await setTidy(ctx.gateway.store.ctx, bot.id, body.enabled));
    })
    .add("GET", "/api/bots/:bot/notes", async (ctx, _request, params) => {
      const bot = await kept(ctx, params);
      return fresh((await shelf(ctx, bot)).list());
    })
    .add("GET", "/api/bots/:bot/notes/:name", async (ctx, _request, params) => {
      const bot = await kept(ctx, params);
      const name = params.name as string;
      const text = NOTE_NAME.test(name) ? (await shelf(ctx, bot)).read(name) : null;
      if (text === null) throw new HttpError(404, "No such note");
      return fresh({ name, text });
    });
}
