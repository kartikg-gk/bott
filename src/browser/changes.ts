/**
 * How a bot reads a page: the whole of it, or only what changed since its last look. After a
 * click or a keystroke most of a page is as it was, so sending all of it again costs tokens on
 * every step of a long task for nothing new.
 */

import type { Control, Snapshot } from "./page.ts";

/** The whole page as the bot reads it. */
export function describe(page: Snapshot): string {
  const lines = [`Title: ${page.title || "(none)"}`, `Address: ${page.url}`, "", "Text:"];
  lines.push(page.text || "(no text)");
  if (page.textCut) lines.push("[text cut short]");
  lines.push("", "Controls:");
  if (page.controls.length === 0) lines.push("(none)");
  for (const c of page.controls) lines.push(controlLine(c));
  if (page.controlsCut) lines.push("[more controls not listed]");
  return lines.join("\n");
}

function controlLine(c: Control): string {
  return `[${c.n}] ${c.kind} "${c.label}"${c.detail ? ` (${c.detail})` : ""}`;
}

const identity = (c: Control) => `${c.kind}\u0000${c.label}\u0000${c.detail ?? ""}`;

/** The items of `from` that `against` does not hold, counting repeats, in their order. */
function missing(from: string[], against: string[]): string[] {
  const left = new Map<string, number>();
  for (const item of against) left.set(item, (left.get(item) ?? 0) + 1);
  const out: string[] = [];
  for (const item of from) {
    const n = left.get(item) ?? 0;
    if (n > 0) left.set(item, n - 1);
    else out.push(item);
  }
  return out;
}

const textLines = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

/**
 * What changed from `before` to `after`. A different address, or no earlier look, gives the
 * whole page; so does a change list that would be no shorter than the page itself.
 */
export function describeChange(before: Snapshot | undefined, after: Snapshot): string {
  if (!before || before.url !== after.url) return describe(after);
  const oldText = textLines(before.text);
  const newText = textLines(after.text);
  const added = missing(newText, oldText);
  const gone = missing(oldText, newText);

  const earlier = new Map<string, Set<number>>();
  for (const c of before.controls) {
    const seen = earlier.get(identity(c)) ?? new Set<number>();
    seen.add(c.n);
    earlier.set(identity(c), seen);
  }
  const fresh = after.controls.filter((c) => !earlier.has(identity(c)));
  const moved = after.controls.some((c) => {
    const seen = earlier.get(identity(c));
    return seen !== undefined && !seen.has(c.n);
  });
  const left = new Set(after.controls.map(identity));
  const dropped = before.controls.filter((c) => !left.has(identity(c)));

  const titleChanged = before.title !== after.title;
  if (!titleChanged && added.length === 0 && gone.length === 0 && !moved) {
    if (fresh.length === 0 && dropped.length === 0) {
      return "Nothing on the page changed: its title, address, text and controls are as before.";
    }
  }

  const lines = [
    `Same page: ${after.title || "(no title)"} (${after.url}). Only what changed since your last ` +
      "look is listed; browser_snapshot shows the whole page.",
  ];
  if (titleChanged) lines.push(`Title is now: ${after.title || "(none)"}`);
  if (added.length > 0) lines.push("", "Text added:", ...added.map((line) => `+ ${line}`));
  if (gone.length > 0) lines.push("", "Text gone:", ...gone.map((line) => `- ${line}`));
  if (after.textCut) lines.push("[the page has more text than a snapshot holds]");
  if (moved) {
    lines.push("", "Control numbers changed, so here are all the controls:");
    for (const c of after.controls) lines.push(controlLine(c));
  } else {
    if (fresh.length > 0) lines.push("", "New or changed controls:", ...fresh.map(controlLine));
    if (dropped.length > 0) {
      lines.push(
        "",
        "Controls gone:",
        ...dropped.map((c) => `- ${c.kind} "${c.label}"${c.detail ? ` (${c.detail})` : ""}`),
      );
    }
  }
  if (after.controlsCut) lines.push("[more controls not listed]");
  const said = lines.join("\n");
  const whole = describe(after);
  return said.length < whole.length ? said : whole;
}

/** The longest a note name may be (see NOTE_NAME in bots/notes.ts). */
const NAME_LIMIT = 64;

/**
 * The name of a bot's note about the site at `address`: `site-` and the host in lower case with
 * dots as hyphens, `www.` left off. Null when the address has no host.
 */
export function siteNoteName(address: string): string | null {
  let host: string;
  try {
    host = new URL(address).hostname.toLowerCase();
  } catch {
    return null;
  }
  const words = host
    .replace(/^www\./, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!words) return null;
  return `site-${words}`.slice(0, NAME_LIMIT).replace(/-+$/, "");
}
