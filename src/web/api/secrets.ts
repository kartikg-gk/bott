/**
 * Secrets the person gives a bot, such as a service token, in Google mode only (404 otherwise).
 * Values are sealed per account and bot and never come back out: not here, not to the model and
 * not in a run's journal. The bot's commands get each one as an environment variable.
 *
 * - GET    /api/bots/:bot/secrets        -> { names: string[] }
 * - PUT    /api/bots/:bot/secrets/:name  { value } -> { names: string[] }
 *     The name is 1 to 64 upper-case letters, digits and underscores, starting with a letter,
 *     and not one the computer itself relies on (PATH, HOME, LD_*, BOTT_* and the like). The
 *     value is 1 to 8192 characters. A bot waiting on request_secret for that name goes on.
 *     400 bad name or value, 401 signed out meanwhile, 404 unknown or temporary bot.
 * - DELETE /api/bots/:bot/secrets/:name  -> { names: string[] }; 404 when it has none by that name
 *
 * A run's journal and the live stream show a bot's request and how it ended:
 *   secret_requested { id, bot, name, reason }   secret_resolved { id, bot, name, given }
 */

import { HttpError } from "../../accounts/http.ts";
import type { Bot } from "../../bots/bots.ts";
import { type BotSecrets, SecretProblem } from "../../bots/secrets.ts";
import type { ApiRouter, Ctx } from "../context.ts";
import { fresh, readObject } from "../router.ts";

function vault(ctx: Ctx): BotSecrets {
  const secrets = ctx.gateway.sessions.secrets;
  if (!secrets || ctx.account === null) throw new HttpError(404, "Not found");
  return secrets;
}

async function kept(ctx: Ctx, id: string): Promise<Bot> {
  const bot = await ctx.gateway.store.bot(id);
  if (!bot || bot.temporary) throw new HttpError(404, "No such bot");
  return bot;
}

async function list(ctx: Ctx, _request: Request, params: Record<string, string>) {
  const secrets = vault(ctx);
  const bot = await kept(ctx, params.bot as string);
  return fresh({ names: await secrets.names(bot.id) });
}

async function put(ctx: Ctx, request: Request, params: Record<string, string>) {
  const secrets = vault(ctx);
  const bot = await kept(ctx, params.bot as string);
  const body = await readObject(request, "Send the secret as { value }");
  if (Object.keys(body).length !== 1 || typeof body.value !== "string") {
    throw new HttpError(400, "Send only the secret's value, as text");
  }
  if (!(await ctx.alive()))
    throw new HttpError(401, "Your session ended. Sign in, then try again.");
  try {
    await secrets.put(bot.id, params.name as string, body.value);
  } catch (error) {
    if (error instanceof SecretProblem) throw new HttpError(400, error.message);
    throw error;
  }
  return fresh({ names: await secrets.names(bot.id) });
}

async function remove(ctx: Ctx, _request: Request, params: Record<string, string>) {
  const secrets = vault(ctx);
  const bot = await kept(ctx, params.bot as string);
  if (!(await secrets.remove(bot.id, params.name as string))) {
    throw new HttpError(404, "This bot has no secret by that name");
  }
  return fresh({ names: await secrets.names(bot.id) });
}

export function secretRoutes(router: ApiRouter): void {
  router
    .add("GET", "/api/bots/:bot/secrets", list)
    .add("PUT", "/api/bots/:bot/secrets/:name", put)
    .add("DELETE", "/api/bots/:bot/secrets/:name", remove);
}
