import { z } from "zod";
import type { HostTool, HostToolCall } from "../agent/session.ts";
import { errorOutput, type ToolOutput } from "../agent/tools.ts";
import { CdpError, CdpGone } from "./cdp.ts";
import { describe, describeChange, siteNoteName } from "./changes.ts";
import { type BrowserKey, ENGINES, PageRefused, type Snapshot } from "./page.ts";
import type { BrowserRegistry } from "./registry.ts";

const control = z.number().int().min(1).max(10_000);

const SCHEMAS = {
  browser_open: z
    .object({
      url: z.string().min(1).max(4096),
      engine: z.enum(ENGINES).optional(),
    })
    .strict(),
  browser_snapshot: z.object({}).strict(),
  browser_click: z.object({ control }).strict(),
  browser_type: z
    .object({
      control,
      text: z.string().max(10_000),
      replace: z.boolean().optional(),
      enter: z.boolean().optional(),
    })
    .strict(),
};

type Name = keyof typeof SCHEMAS;

export const BROWSER_TOOL_NAMES: ReadonlySet<string> = new Set(Object.keys(SCHEMAS));

const NO_SECRETS =
  " Never type a password, card number, one-time code or other secret: ask the person to " +
  "enter it themselves through the live view of this run.";

/** The browser tools; `writes` false leaves out the two that act on a page. */
export function browserTools(writes = true): HostTool[] {
  const reads: HostTool[] = [
    {
      name: "browser_open",
      description:
        "Load a web address in your own browser for this run, then describe what loaded. The " +
        "engine is kitesurf unless you choose chromium; pick chromium only when a page does " +
        "not work in kitesurf or the person wants to watch and take over. Changing engine " +
        "starts an empty browser, so sign-ins and open pages are lost. When you work out how " +
        "a site goes (where to sign in, which steps a task takes), save it briefly with " +
        "write_note under site- and the host with dots as hyphens, such as site-github-com; " +
        "that note is shown here whenever you open a page on the site again.",
      input: SCHEMAS.browser_open,
      readOnly: true,
    },
    {
      name: "browser_snapshot",
      description:
        "Read the page your browser shows now: its title, address, text (cut short on long " +
        "pages) and a numbered list of links, buttons and fields. Numbers change with every " +
        "snapshot, so take a new one after the page changes.",
      input: SCHEMAS.browser_snapshot,
      readOnly: true,
    },
  ];
  if (!writes) return reads;
  return [
    ...reads,
    {
      name: "browser_click",
      description:
        "Click a numbered control from your latest snapshot. The answer lists only what " +
        "changed on the page since your last look, or the whole page when the address " +
        "changed." +
        NO_SECRETS,
      input: SCHEMAS.browser_click,
      readOnly: false,
    },
    {
      name: "browser_type",
      description:
        "Put text into a numbered field from your latest snapshot. By default it replaces what " +
        "the field held; set replace to false to add to the end. For a dropdown, give the " +
        "option's shown text or value. Set enter to true to press Enter afterwards, which " +
        "usually sends a form. Like a click, the answer lists only what changed." +
        NO_SECRETS,
      input: SCHEMAS.browser_type,
      readOnly: false,
    },
  ];
}

export { describe };

/** The most of a site note shown when a page on that site is opened. */
const SITE_NOTE_SHOWN = 2000;

/** What a browser call may read from the bot's own notes. */
export interface BrowserCallOptions {
  /** The bot's note of this name, or null when it has none. */
  note?: (name: string) => string | null;
}

/** The bot's note on the site of `page`, ready to put above its description, or "". */
function siteNote(page: Snapshot, opts: BrowserCallOptions): string {
  const name = siteNoteName(page.url);
  if (!name || !opts.note) return "";
  let text: string | null;
  try {
    text = opts.note(name);
  } catch {
    return "";
  }
  if (!text?.trim()) return "";
  const shown =
    text.length > SITE_NOTE_SHOWN ? `${text.slice(0, SITE_NOTE_SHOWN)}\n[note cut short]` : text;
  return `Your note on this site (notes/${name}.md):\n${shown.trim()}\n\n`;
}

export const LIVE_MODES = ["tab", "devtools", "full"] as const;
export type LiveMode = (typeof LIVE_MODES)[number];
/** How long a Live View link may wait before someone opens it. */
const LIVE_LINK_MS = 300_000;

export type LiveView =
  | { engine: "kitesurf"; image: { type: "image/jpeg"; data: string } }
  | { engine: "chromium"; mode: LiveMode; url: string; expiresInMs: number };

const say = (text: string): ToolOutput => ({ content: [{ type: "text", text }] });

/** Only web pages; a browser on Cloudflare cannot see this server's files anyway. */
function webAddress(raw: string): string | null {
  const text = /^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`;
  try {
    const url = new URL(text);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * One account's bots and their browsers. The tools are offered only while the account has a
 * Browser Run key saved; each run's browser lives in the shared registry.
 */
export class BotBrowser {
  /** The page each bot last read in each run, keyed by run then bot, to tell what changed. */
  private readonly lastSeen = new Map<string, Snapshot>();

  constructor(
    private readonly registry: BrowserRegistry,
    readonly account: string,
    private readonly key: () => Promise<BrowserKey | null>,
  ) {}

  /** Whether the account has a key, so the tools can be offered. */
  async available(): Promise<boolean> {
    return (await this.key().catch(() => null)) !== null;
  }

  owns(name: string): boolean {
    return BROWSER_TOOL_NAMES.has(name);
  }

  /** Answers one browser tool for the bot in the run; failures come back as words for the bot. */
  async call(
    bot: string,
    run: string,
    call: HostToolCall,
    signal?: AbortSignal,
    opts: BrowserCallOptions = {},
  ): Promise<ToolOutput> {
    if (!this.owns(call.name)) return errorOutput("Unknown tool");
    const name = call.name as Name;
    const parsed = SCHEMAS[name].safeParse(call.input);
    if (!parsed.success) return errorOutput(`Invalid arguments for ${name}.`);
    if (signal?.aborted) return errorOutput("The run was stopped.");
    const owner = { account: this.account, bot, run };
    const seen = `${run}\n${bot}`;
    try {
      if (name === "browser_open") {
        const args = parsed.data as z.infer<typeof SCHEMAS.browser_open>;
        const url = webAddress(args.url);
        if (!url) return errorOutput("Only http and https addresses can be opened.");
        const key = await this.key();
        if (!key) return errorOutput("No Browser Run key is saved for this account.");
        const session = await this.registry.use(owner, key, args.engine);
        await session.navigate(url);
        const page = await session.snapshot();
        this.lastSeen.set(seen, page);
        return say(`Engine: ${session.engine}\n${siteNote(page, opts)}${describe(page)}`);
      }
      const session = await this.registry.current(owner);
      if (!session) return errorOutput("No page is open yet; use browser_open first.");
      if (name === "browser_snapshot") {
        const page = await session.snapshot();
        this.lastSeen.set(seen, page);
        return say(describe(page));
      }
      if (name === "browser_click") {
        const args = parsed.data as z.infer<typeof SCHEMAS.browser_click>;
        await session.click(args.control);
      } else if (name === "browser_type") {
        const args = parsed.data as z.infer<typeof SCHEMAS.browser_type>;
        await session.type(args.control, args.text, {
          replace: args.replace ?? true,
          enter: args.enter ?? false,
        });
      }
      const page = await session.snapshot();
      const before = this.lastSeen.get(seen);
      this.lastSeen.set(seen, page);
      return say(describeChange(before, page));
    } catch (error) {
      if (error instanceof PageRefused) return errorOutput(error.message);
      if (error instanceof CdpGone) {
        return errorOutput(
          "The browser did not answer. An action may already have happened; take a snapshot " +
            "before trying again.",
        );
      }
      if (error instanceof CdpError) return errorOutput("The browser refused that command.");
      return errorOutput("The browser could not do that.");
    }
  }

  /**
   * What the person can see of the run's browser: a screenshot of a Kitesurf page, or a Live
   * View link for Chromium that lets them watch, take over or open DevTools. Null when the run
   * has no browser open in this process.
   */
  async view(run: string, mode: LiveMode = "tab"): Promise<LiveView | null> {
    const session = await this.registry.forRun(this.account, run);
    if (!session) return null;
    if (session.engine === "chromium") {
      return {
        engine: "chromium",
        mode,
        url: await session.liveView(mode, LIVE_LINK_MS),
        expiresInMs: LIVE_LINK_MS,
      };
    }
    return { engine: "kitesurf", image: { type: "image/jpeg", data: await session.screenshot() } };
  }

  /** Closes the run's browsers and forgets the pages its bots last read. */
  end(run: string): Promise<void> {
    for (const key of this.lastSeen.keys()) {
      if (key.startsWith(`${run}\n`)) this.lastSeen.delete(key);
    }
    return this.registry.endRun(this.account, run);
  }
}
