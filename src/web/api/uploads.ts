/**
 * Files sent with a message.
 *
 * - POST /api/uploads  multipart/form-data with:
 *     file          one to 10 parts; each at most BOTT_UPLOAD_MB (4 MB hosted, 10 MB otherwise)
 *                   and all together at most BOTT_UPLOAD_REQUEST_MB (4 MB hosted, 25 MB otherwise);
 *                   text (txt, md, csv, tsv, json, xml, yaml, html, log), PDF, image
 *                   (png, jpg, gif, webp) or office (docx, xlsx, pptx) files
 *     text?         the message, as POST /api/runs takes it; a note naming the files follows it
 *     bot?          a kept bot's id; the main conversation when left out
 *     conversation? the earlier messages a hosted run starts from, as a JSON string
 *   -> 202 Run & { files: [{ name, path, size, type }] } with `Location: /api/runs/<id>`.
 *     Each file is saved in the bot's workspace under uploads/, with a name made safe (and
 *     numbered when taken); `path` is relative to the workspace folder. A hosted server whose
 *     bots have no sandbox computer also keeps each file in its database (1.4 MB each at most)
 *     and lays it into the folder again before later runs.
 *     400 bad form, unknown field, kind of file not taken, too many files or a control name;
 *     404 unknown or temporary bot; 409 no model; 413 a file or the request is too large.
 */

import { HttpError } from "../../accounts/http.ts";
import type { Bot } from "../../bots/bots.ts";
import type { ApiRouter, Ctx } from "../context.ts";
import { fresh } from "../router.ts";
import { attachmentNote, readUpload, saveUploads } from "../uploads.ts";
import { isPrompt, MAX_TEXT } from "./chat.ts";

const FIELDS = new Set(["text", "bot", "conversation"]);

function earlier(raw: string | undefined): unknown {
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpError(400, "The conversation field must be JSON");
  }
}

async function upload(ctx: Ctx, request: Request): Promise<Response> {
  const { gateway } = ctx;
  const { fields, files } = await readUpload(request, FIELDS, gateway.uploads);
  const text = (fields.text ?? "").trim();
  if (text.length > MAX_TEXT) throw new HttpError(400, `Send at most ${MAX_TEXT} characters`);
  if (text && !isPrompt(text)) throw new HttpError(400, "Send control names to /api/messages");
  const conversation = earlier(fields.conversation);
  let chosen: Bot | null = null;
  if (fields.bot !== undefined) {
    chosen = await gateway.store.bot(fields.bot);
    if (!chosen || chosen.temporary) throw new HttpError(404, "No such bot");
  }
  await gateway.requireModel(ctx.account);
  const route = await gateway.journal.route(ctx.actor, chosen);
  const bot = await gateway.store.bot(route.bot ?? (await gateway.store.chief()).id);
  if (!bot) throw new HttpError(404, "No such bot");
  const shelf = gateway.sessions.uploads;
  const ws = await gateway.sessions.preparedWorkspace(bot);
  const saved = await saveUploads(ws, files, shelf ? { shelf, bot: bot.id } : undefined);
  const message = [text, attachmentNote(saved)].filter(Boolean).join("\n\n");
  const { run } = await gateway.queueRun(route, message, conversation);
  await gateway.dispatch();
  const view = await gateway.journal.get(run, ctx.actor);
  return fresh({ ...view, files: saved }, 202, { Location: `/api/runs/${run}` });
}

export function uploadRoutes(router: ApiRouter): void {
  router.add("POST", "/api/uploads", upload);
}
