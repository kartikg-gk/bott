/**
 * The interface: a page and the few files it loads, kept in the `web` folder at the top of the
 * project and read once at start. They are served to anyone, signed in or not, because they
 * hold no data: everything the page shows comes from /api after sign-in.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface Asset {
  type: string;
  body: string;
}

export interface Interface {
  page: string;
  /** Served at "/<name>", for example "/app.js". */
  assets: Map<string, Asset>;
}

const FILES: Record<string, string> = {
  "app.js": "text/javascript;charset=utf-8",
  "app.css": "text/css;charset=utf-8",
  "icon.svg": "image/svg+xml",
};

/** The `web` folder: beside `src` when run from source, two levels above `dist/src/web`. */
function webFolder(): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [
    join(here, "..", "..", "web"),
    join(here, "..", "..", "..", "web"),
    join(process.cwd(), "web"),
  ]) {
    if (existsSync(join(candidate, "index.html"))) return candidate;
  }
  return null;
}

/** Reads the interface, or null when the `web` folder is not there (the API still runs). */
export function loadInterface(folder: string | null = webFolder()): Interface | null {
  if (!folder || !existsSync(join(folder, "index.html"))) return null;
  const assets = new Map<string, Asset>();
  let page = readFileSync(join(folder, "index.html"), "utf8");
  for (const [name, type] of Object.entries(FILES)) {
    const path = join(folder, name);
    if (!existsSync(path)) continue;
    const body = readFileSync(path, "utf8");
    assets.set(`/${name}`, { type, body });
    page = page.split(`"/${name}"`).join(`"/${name}?v=${version(body)}"`);
  }
  return { page, assets };
}

/**
 * A short digest of a file's text. The page names each file with it, so a browser that kept an
 * older copy fetches the new one as soon as the file changes.
 */
export function version(body: string): string {
  return createHash("sha256").update(body).digest("hex").slice(0, 12);
}
