import { HttpError } from "../accounts/http.ts";
import type { Workspace } from "../agent/tools/workspace.ts";

/** The folder in a bot's workspace that files sent from the page are saved in. */
export const UPLOADS_FOLDER = "uploads";
/** Most files one request may carry. */
export const MAX_FILES = 10;
/** Largest single file. */
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
/** Largest whole request, files and fields together. */
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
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
async function readCapped(request: Request): Promise<Uint8Array<ArrayBuffer>> {
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > MAX_UPLOAD_BYTES) throw new HttpError(413, "The upload is too large");
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_UPLOAD_BYTES) {
      await reader.cancel().catch(() => {});
      throw new HttpError(413, "The upload is too large");
    }
    parts.push(value);
  }
  return new Uint8Array(Buffer.concat(parts));
}

/** The form's plain fields and its checked files. Nothing is saved yet. */
export async function readUpload(
  request: Request,
  fields: ReadonlySet<string>,
): Promise<{ fields: Record<string, string>; files: Checked[] }> {
  const type = request.headers.get("content-type") ?? "";
  if (!type.toLowerCase().startsWith("multipart/form-data")) {
    throw new HttpError(400, "Send the files as multipart/form-data");
  }
  const bytes = await readCapped(request);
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
      if (value.size > MAX_FILE_BYTES) {
        throw new HttpError(413, `Each file may be at most ${MAX_FILE_BYTES / 1024 / 1024} MiB`);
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

/** Saves the files in the workspace's uploads folder, giving taken names a number. */
export async function saveUploads(ws: Workspace, files: Checked[]): Promise<SavedFile[]> {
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
      if ((await ws.stat(target)) === null && !saved.some((s) => s.name === name)) break;
      if (n > 1000) throw new HttpError(409, `Too many files are already named ${file.name}`);
      name = `${stem.slice(0, MAX_NAME - tail.length - 5)}-${n}${tail}`;
    }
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
