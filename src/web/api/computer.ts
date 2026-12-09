/**
 * The signed-in account's own Daytona key, which gives its bots computers of their own.
 *
 * - GET    /api/account/computer  -> { saved: boolean }
 * - PUT    /api/account/computer  { key } -> same shape; the key is checked with Daytona first.
 *     400 malformed or turned down, 401 signed out meanwhile, 429 too many checks, 502 Daytona
 *     unreachable or failing.
 * - DELETE /api/account/computer  -> { saved: false }
 * Without a key, bots on Daytona computers get no file or command tools.
 */

import type { Account } from "../../accounts/store.ts";
import type { ComputerKeys } from "../../computers/keys.ts";
import type { ApiRouter, Ctx } from "../context.ts";
import { fresh, readJson } from "../router.ts";

export function computerKeyRoutes(router: ApiRouter, keys: ComputerKeys): void {
  const who = (ctx: Ctx) => (ctx.account as Account).id;
  router
    .add("GET", "/api/account/computer", async (ctx) => fresh(await keys.settings(who(ctx))))
    .add("PUT", "/api/account/computer", async (ctx, request) =>
      fresh(await keys.save(who(ctx), await readJson(request), () => ctx.alive())),
    )
    .add("DELETE", "/api/account/computer", async (ctx) => fresh(await keys.remove(who(ctx))));
}
