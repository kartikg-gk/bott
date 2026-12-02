import { HttpError } from "../accounts/http.ts";
import type { Workspace } from "../agent/tools/workspace.ts";
import { DATABASE_FILE_BYTES, type UploadShelf } from "../bots/uploads.ts";

/** The folder in a bot's workspace that files sent from the page are saved in. */
export const UPLOADS_FOLDER = "uploads";
/** Most files one request may carry. */
export const MAX_FILES = 10;
/** Room a request gets beyond its cap for the form around the files. */
const FORM_SLACK = 64 * 1024;

/** How big files sent from the page may be, in bytes. */
export interface UploadLimits {
  /** Largest single file. */
  fileBytes: number;
  /** Largest whole request, not counting the form around the files. */
  requestBytes: number;
}

/** Bytes in one MB as the upload settings count them. */
const MB = 1_000_000;

function megabytes(env: Record<string, string | undefined>, name: string, max: number) {
  const raw = env[name]?.trim();
  if (!raw) return undefined;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || value < 1 || value > max) {
    throw new Error(`${name} must be a whole number of MB from 1 to ${max}`);
  }
  return value;
}

/**
 * The upload caps. A hosted function takes request bodies of about 4.5 MB at most, so hosted
 * defaults stay under that; this machine allows more.
 */
export function uploadLimits(
  env: Record<string, string | undefined>,
  hosted: boolean,
): UploadLimits {
  const file = megabytes(env, "BOTT_UPLOAD_MB", 100) ?? (hosted ? 4 : 10);
  const request = megabytes(env, "BOTT_UPLOAD_REQUEST_MB", 500) ?? Math.max(file, hosted ? 4 : 25);
  if (request < file) throw new Error("BOTT_UPLOAD_REQUEST_MB must be at least BOTT_UPLOAD_MB");
  return { fileBytes: file * MB, requestBytes: request * MB };
}

/** A size in MB for people to read. */
const shown = (bytes: number) => `${Number((bytes / MB).toFixed(1))} MB`;
/** Longest saved name, extension included. */
const MAX_NAME = 100;

/**
 * The file kinds taken, by extension. The first type is the one recorded; the others are what
 * browsers are known to send for that extension. An empty or generic type is also taken.
 */
const KINDS: Record<string, string[]> = {
  txt: ["text/plain"],
  md: ["text/markdown", "text/x-markdown", "text/plain"],
  csv: ["text/csv", "text/plain", "application/vnd.ms-excel"],
  tsv: ["text/tab-separated-values", "text/plain"],
  json: ["application/json", "text/plain"],
  xml: ["application/xml", "text/xml"],
  yaml: ["application/yaml", "application/x-yaml", "text/yaml", "text/plain"],
  yml: ["application/yaml", "application/x-yaml", "text/yaml", "text/plain"],
  html: ["text/html"],
  htm: ["text/html"],
  log: ["text/plain"],
  pdf: ["application/pdf"],
  png: ["image/png"],
  jpg: ["image/jpeg"],
  jpeg: ["image/jpeg"],
  gif: ["image/gif"],
  webp: ["image/webp"],
  docx: ["application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  xlsx: ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  pptx: ["application/vnd.openxmlformats-officedocument.presentationml.presentation"],
};
const GENERIC = new Set(["", "application/octet-stream"]);

/** One file as it was saved. */
export interface SavedFile {
  name: string;
  /** Where it is, relative to the bot's workspace folder. */
  path: string;
  size: number;
  type: string;
}

/** One file checked and ready to save. */
interface Checked {
  name: string;
  type: string;
  data: Buffer;
}

function split(name: string): { stem: string; ext: string } {
  const dot = name.lastIndexOf(".");
  const ext = dot >= 0 ? name.slice(dot + 1) : "";
  if (dot < 0 || !/^[A-Za-z0-9]{1,10}$/.test(ext)) return { stem: name, ext: "" };
  return { stem: name.slice(0, dot), ext: ext.toLowerCase() };
}

/**
 * A name that is safe to save under: only its last path part, plain letters, digits, dash and
 * underscore, a lower-case extension, never hidden, and at most 100 characters.
 */
export function safeName(given: string): string {
  const last = given.split(/[/\\]/).pop() ?? "";
  const { stem, ext } = split(last);
  const tail = ext ? `.${ext}` : "";
  const plain =
    stem
      .replace(/[^A-Za-z0-9_-]+/g, "_")
      .replace(/^[_-]+|[_-]+$/g, "")
      .slice(0, MAX_NAME - tail.length) || "file";
  return `${plain}${tail}`;
}

/** The recorded type for a file, or a 400 when its kind is not taken. */
function kindOf(name: string, declared: string): string {
  const types = KINDS[split(name).ext];
  const sent = declared.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!types || (!GENERIC.has(sent) && !types.includes(sent))) {
    throw new HttpError(
      400,
      `${name} is not a kind of file this server takes; send text, data, PDF, image or office files`,
    );
  }
  return types[0] as string;
}

/** Reads the body up to the limit; a 413 past it. */
async function readCapped(
  request: Request,
  limits: UploadLimits,
): Promise<Uint8Array<ArrayBuffer>> {
  const cap = limits.requestBytes + FORM_SLACK;
  const refuse = () =>
    new HttpError(
      413,
      `The upload is larger than this server takes (${shown(limits.requestBytes)}, BOTT_UPLOAD_REQUEST_MB)`,
    );
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > cap) throw refuse();
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > cap) {
      await reader.cancel().catch(() => {});
      throw refuse();
    }
    parts.push(value);
  }
  return new Uint8Array(Buffer.concat(parts));
}

/** The form's plain fields and its checked files. Nothing is saved yet. */
export async function readUpload(
  request: Request,
  fields: ReadonlySet<string>,
  limits: UploadLimits,
): Promise<{ fields: Record<string, string>; files: Checked[] }> {
  const type = request.headers.get("content-type") ?? "";
  if (!type.toLowerCase().startsWith("multipart/form-data")) {
    throw new HttpError(400, "Send the files as multipart/form-data");
  }
  const bytes = await readCapped(request, limits);
  let form: FormData;
  try {
    form = await new Response(bytes, { headers: { "content-type": type } }).formData();
  } catch {
    throw new HttpError(400, "The form could not be read");
  }
  const values: Record<string, string> = {};
  const files: Checked[] = [];
  for (const [key, value] of form.entries()) {
    if (key === "file" && typeof value !== "string") {
      if (files.length === MAX_FILES) {
        throw new HttpError(400, `Send at most ${MAX_FILES} files at once`);
      }
      if (value.size > limits.fileBytes) {
        throw new HttpError(
          413,
          `Each file may be at most ${shown(limits.fileBytes)} on this server (BOTT_UPLOAD_MB)`,
        );
      }
      const name = safeName(value.name);
      files.push({
        name,
        type: kindOf(name, value.type),
        data: Buffer.from(await value.arrayBuffer()),
      });
    } else if (fields.has(key) && typeof value === "string" && !(key in values)) {
      values[key] = value;
    } else {
      throw new HttpError(400, `The form has a field it should not: ${key.slice(0, 40)}`);
    }
  }
  if (files.length === 0) throw new HttpError(400, "Attach at least one file");
  return { fields: values, files };
}

/**
 * Saves the files in the workspace's uploads folder, giving taken names a number. With a shelf,
 * the database keeps them too, since the workspace does not outlast the request; files too big
 * for a database row are refused before anything is saved.
 */
export async function saveUploads(
  ws: Workspace,
  files: Checked[],
  keep?: { shelf: UploadShelf; bot: string },
): Promise<SavedFile[]> {
  if (keep) {
    const large = files.find((f) => f.data.length > DATABASE_FILE_BYTES);
    if (large) {
      throw new HttpError(
        413,
        `${large.name} is ${shown(large.data.length)}; without a sandbox computer this server keeps ` +
          `files in its database, which holds at most ${shown(DATABASE_FILE_BYTES)} each`,
      );
    }
  }
  const stored = new Set(keep ? (await keep.shelf.list(keep.bot)).map((f) => f.name) : []);
  const saved: SavedFile[] = [];
  for (const file of files) {
    const { stem, ext } = split(file.name);
    const tail = ext ? `.${ext}` : "";
    let name = file.name;
    let target: string | null = null;
    for (let n = 2; ; n++) {
      target = await ws.realpath(`${UPLOADS_FOLDER}/${name}`);
      if (target === null)
        throw new HttpError(500, "The upload folder is not inside the workspace");
      const taken = stored.has(name) || saved.some((s) => s.name === name);
      if (!taken && (await ws.stat(target)) === null) break;
      if (n > 1000) throw new HttpError(409, `Too many files are already named ${file.name}`);
      name = `${stem.slice(0, MAX_NAME - tail.length - 5)}-${n}${tail}`;
    }
    await keep?.shelf.put(keep.bot, name, file.type, file.data);
    await ws.writeFile(target, file.data);
    saved.push({
      name,
      path: `${UPLOADS_FOLDER}/${name}`,
      size: file.data.length,
      type: file.type,
    });
  }
  return saved;
}

/** The note added to the person's message so the bot knows where the files are. */
export function attachmentNote(files: SavedFile[]): string {
  const lines = files.map((f) => `- ${f.path} (${f.type}, ${f.size} bytes)`);
  return [
    `The person attached ${files.length === 1 ? "a file" : `${files.length} files`}, saved in your workspace folder:`,
    ...lines,
    "Open them with your file tools or commands when the task needs them.",
  ].join("\n");
}
