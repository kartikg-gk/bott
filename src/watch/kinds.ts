/**
 * What each kind of watcher looks for and how it reads the app. Every look is a read; nothing a
 * watcher does changes anything in the app. A kind's cursor is its own JSON, kept between looks.
 */

import { z } from "zod";
import type { AppContext } from "../apps/app.ts";
import { repository } from "../apps/github.ts";
import { GMAIL_API } from "../apps/gmail.ts";
import { googleApi, segment } from "../apps/google.ts";
import { AppError, bearer, request } from "../apps/http.ts";

/** One item a look found: its provider ID and a short line about it. */
export interface Found {
  id: string;
  note: string;
}

export interface Look {
  found: Found[];
  cursor: unknown;
}

/** What a look is given: the app's requests and token, and the time in seconds. */
export type LookContext = Pick<AppContext, "fetch" | "token"> & { now: number };

export interface WatchKind {
  name: string;
  /** The app the bot must be granted, and the account must have connected. */
  app: string;
  /** Seconds between looks unless the watcher asks for another pace. */
  every: number;
  config: z.ZodType<Record<string, unknown>>;
  /** Reads what is new since `cursor`; a null cursor is the first look. */
  look(ctx: LookContext, config: Record<string, unknown>, cursor: unknown): Promise<Look>;
}

// biome-ignore lint/suspicious/noExplicitAny: provider replies are loose JSON
type Item = Record<string, any>;

const MAX_NOTE = 300;

/** A single line of at most a few hundred characters, with control characters taken out. */
export function line(text: string): string {
  const flat = text
    .replace(/\p{Cc}+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > MAX_NOTE ? `${flat.slice(0, MAX_NOTE - 1)}…` : flat;
}

const object = (value: unknown): Item =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Item) : {};

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];

const iso = (seconds: number) => new Date(seconds * 1000).toISOString();

/** Seconds a Gmail search reaches back past the last look, for mail that lands late. */
const GMAIL_OVERLAP = 300;
const GMAIL_PAGE = 10;
const KEEP_SEEN = 200;

const gmailConfig = z
  .object({
    from: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .regex(/^[^\s()]+$/, "Give one sender address or domain")
      .optional(),
    query: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

const gmailMessage: WatchKind = {
  name: "gmail.message",
  app: "gmail",
  every: 120,
  config: gmailConfig,
  async look(ctx, config, cursor) {
    const before = object(cursor);
    const api = googleApi(ctx.fetch, await ctx.token());
    const since = typeof before.since === "number" ? before.since : ctx.now;
    const terms = [
      config.query as string | undefined,
      config.from ? `from:${config.from}` : undefined,
      `after:${Math.floor(since - GMAIL_OVERLAP)}`,
    ].filter(Boolean);
    const listed = await api.get<Item>(`${GMAIL_API}/messages`, {
      q: terms.join(" "),
      maxResults: GMAIL_PAGE,
    });
    const ids = (Array.isArray(listed?.messages) ? listed.messages : [])
      .map((m: Item) => m?.id)
      .filter((id: unknown): id is string => typeof id === "string");
    const seen = strings(before.seen);
    const found: Found[] = [];
    if (cursor !== null) {
      // The search gives the newest first; they are raised in the order they arrived.
      for (const id of ids.filter((id: string) => !seen.includes(id)).reverse()) {
        const message = await api.get<Item>(`${GMAIL_API}/messages/${segment(id)}`, {
          format: "metadata",
        });
        const headers: Item[] = Array.isArray(message?.payload?.headers)
          ? message.payload.headers
          : [];
        const header = (name: string) =>
          String(headers.find((h) => String(h?.name).toLowerCase() === name)?.value ?? "");
        found.push({
          id,
          note: line(
            `New email from ${header("from") || "an unknown sender"}: ${header("subject")}`,
          ),
        });
      }
    }
    const kept = [...new Set([...ids, ...seen])].slice(0, KEEP_SEEN);
    return { found, cursor: { since: ctx.now, seen: kept } };
  },
};

const GITHUB_API = "https://api.github.com";

const repoConfig = z
  .object({
    repo: z.string().refine((value) => {
      try {
        repository(value);
        return true;
      } catch {
        return false;
      }
    }, "Give the repository as owner/name"),
  })
  .strict();

/** New issues or pull requests on a repository, by their number rising past the last seen. */
function githubNew(name: string, route: "issues" | "pulls", label: string): WatchKind {
  return {
    name,
    app: "github",
    every: 300,
    config: repoConfig,
    async look(ctx, config, cursor) {
      const repo = repository(config.repo);
      const items = await request<Item[]>(
        ctx.fetch,
        "GET",
        `${GITHUB_API}/repos/${repo}/${route}`,
        {
          headers: { ...bearer(await ctx.token()), accept: "application/vnd.github+json" },
          params: { state: "all", sort: "created", direction: "desc", per_page: 30 },
        },
      );
      const list = (Array.isArray(items) ? items : []).filter(
        (item) => typeof item?.number === "number" && item?.id !== undefined,
      );
      const before = object(cursor);
      const last = typeof before.last === "number" ? before.last : null;
      const highest = Math.max(last ?? 0, ...list.map((item) => item.number as number));
      if (last === null) return { found: [], cursor: { last: highest } };
      const found = list
        // The issues list carries pull requests too; those belong to the other kind.
        .filter((item) => item.number > last && !(route === "issues" && item.pull_request))
        .sort((a, b) => a.number - b.number)
        .map((item) => ({
          id: String(item.id),
          note: line(
            `New ${label} #${item.number} on ${repo} by ${item.user?.login ?? "someone"}: ` +
              `${item.title ?? ""} ${item.html_url ?? ""}`,
          ),
        }));
      return { found, cursor: { last: highest } };
    },
  };
}

const LINEAR_API = "https://api.linear.app/graphql";
const LINEAR_QUERY =
  "query WatchIssues($filter: IssueFilter, $first: Int) { issues(filter: $filter, " +
  "first: $first, orderBy: updatedAt) { nodes { id identifier title url updatedAt " +
  "state { name } } } }";

const linearConfig = z
  .object({
    assigned: z.boolean().optional(),
    team: z.string().trim().min(1).max(100).optional(),
  })
  .strict();

const linearIssue: WatchKind = {
  name: "linear.issue",
  app: "linear",
  every: 120,
  config: linearConfig,
  async look(ctx, config, cursor) {
    const before = object(cursor);
    if (typeof before.since !== "string") return { found: [], cursor: { since: iso(ctx.now) } };
    const since = before.since;
    const filter: Item = { updatedAt: { gt: since } };
    if (config.assigned !== false) filter.assignee = { isMe: { eq: true } };
    if (config.team) filter.team = { id: { eq: config.team } };
    const reply = await request<Item>(ctx.fetch, "POST", LINEAR_API, {
      headers: bearer(await ctx.token()),
      json: { query: LINEAR_QUERY, variables: { filter, first: 50 } },
    });
    const nodes = reply?.data?.issues?.nodes;
    if (reply?.errors || !Array.isArray(nodes)) {
      throw new AppError("Linear did not answer the issue search");
    }
    let latest = Date.parse(since);
    const found: Found[] = [];
    const sorted = (nodes as Item[])
      .filter((n) => typeof n?.id === "string" && !Number.isNaN(Date.parse(n?.updatedAt)))
      .sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt));
    for (const node of sorted) {
      const at = Date.parse(node.updatedAt);
      if (at <= Date.parse(since)) continue;
      latest = Math.max(latest, at);
      // Each change of an issue is its own delivery, so a later change wakes the bot again.
      found.push({
        id: `${node.id}:${at}`,
        note: line(
          `Linear issue ${node.identifier ?? node.id} changed: ${node.title ?? ""}` +
            `${node.state?.name ? ` (${node.state.name})` : ""} ${node.url ?? ""}`,
        ),
      });
    }
    return { found, cursor: { since: new Date(latest).toISOString() } };
  },
};

const CALENDAR_API = "https://www.googleapis.com/calendar/v3";

const calendarConfig = z
  .object({
    minutes: z.number().int().min(1).max(1440).optional(),
    calendar: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

const calendarStarting: WatchKind = {
  name: "calendar.starting",
  app: "calendar",
  every: 60,
  config: calendarConfig,
  async look(ctx, config, cursor) {
    const minutes = typeof config.minutes === "number" ? config.minutes : 10;
    const calendarId = typeof config.calendar === "string" ? config.calendar : "primary";
    const api = googleApi(ctx.fetch, await ctx.token());
    const reply = await api.get<Item>(`${CALENDAR_API}/calendars/${segment(calendarId)}/events`, {
      timeMin: iso(ctx.now),
      timeMax: iso(ctx.now + minutes * 60),
      singleEvents: "true",
      orderBy: "startTime",
      maxResults: 25,
      fields: "items(id,status,summary,start,htmlLink)",
    });
    const seen = strings(object(cursor).seen);
    const found: Found[] = [];
    for (const event of Array.isArray(reply?.items) ? (reply.items as Item[]) : []) {
      const start = event?.start?.dateTime;
      // Cancelled and all-day events have no moment to wake for.
      if (typeof event?.id !== "string" || event.status === "cancelled") continue;
      if (typeof start !== "string" || seen.includes(event.id)) continue;
      found.push({
        id: event.id,
        note: line(`"${event.summary ?? "An event"}" starts at ${start} ${event.htmlLink ?? ""}`),
      });
    }
    const kept = [...found.map((f) => f.id), ...seen].slice(0, KEEP_SEEN);
    return { found, cursor: { seen: kept } };
  },
};

/** Every kind of watcher, by name. */
export const KINDS: Record<string, WatchKind> = Object.fromEntries(
  [
    gmailMessage,
    githubNew("github.issue", "issues", "issue"),
    githubNew("github.pull-request", "pulls", "pull request"),
    linearIssue,
    calendarStarting,
  ].map((kind) => [kind.name, kind]),
);
