/**
 * Keyword search over what a bot has already said and done: its saved chat lines (`bot_chat`)
 * and the results of its background tasks, delegations and scheduled jobs. Plain LIKE matching,
 * so it runs the same on SQLite and D1 without a search index. Only the bot's own rows are read.
 */

import type { Param } from "../db/database.ts";
import type { StoreContext } from "../store/context.ts";

/** The most matches a search reaches, across all its pages. */
export const HISTORY_CAP = 200;
/** The most matches one page holds. */
export const PAGE_LIMIT = 20;
const DEFAULT_LIMIT = 10;
const MAX_TERMS = 8;
const TERM_LENGTH = 64;
/** How much text a match shows, in characters, around its first keyword. */
const WINDOW = 400;

/** A search that cannot run as asked, said in plain words. */
export class HistoryError extends Error {}

export type HistoryPlace = "all" | "conversations" | "runs";

export interface HistoryQuery {
  query: string;
  in?: HistoryPlace | undefined;
  offset?: number | undefined;
  limit?: number | undefined;
}

export interface HistoryHit {
  source: "conversation" | "task" | "delegation" | "job";
  id: number;
  /** Who spoke, for a chat line; how the run ended, for a run. */
  kind: string;
  /** When the run ended, in seconds; chat lines carry no time. */
  at: number | null;
  text: string;
}

export interface HistoryPage {
  results: HistoryHit[];
  /** The offset of the next page, or null when there is none. */
  next: number | null;
  /** Whether more matches may exist past the cap; narrow the words to reach them. */
  capped: boolean;
}

/** The query's distinct keywords, lower-cased. */
function terms(query: string): string[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const kept = [...new Set(words.map((word) => word.slice(0, TERM_LENGTH)))].slice(0, MAX_TERMS);
  if (kept.length === 0) throw new HistoryError("Give at least one word to search for");
  return kept;
}

const pattern = (term: string) => `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** Every keyword appears somewhere in `column`, ignoring case. */
function matching(column: string, words: string[]): [string, Param[]] {
  const sql = words.map(() => `lower(${column}) LIKE ? ESCAPE '\\'`).join(" AND ");
  return [sql, words.map(pattern)];
}

/** A window of `text` around the first keyword found in it. */
function around(text: string, words: string[]): string {
  if (text.length <= WINDOW) return text;
  const lower = text.toLowerCase();
  const hits = words.map((word) => lower.indexOf(word)).filter((at) => at >= 0);
  const first = hits.length > 0 ? Math.min(...hits) : 0;
  const start = Math.max(0, Math.min(first - WINDOW / 4, text.length - WINDOW));
  const end = start + WINDOW;
  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}

const NAMES = ["source", "id", "kind", "said", "answer", "at", "grp", "rank"];

const clamp = (value: number | undefined, low: number, high: number, fallback: number) =>
  value === undefined || !Number.isFinite(value)
    ? fallback
    : Math.max(low, Math.min(high, Math.floor(value)));

/** One page of the bot's history that holds every keyword, newest chat lines then newest runs. */
export async function searchHistory(
  ctx: StoreContext,
  bot: string,
  wanted: HistoryQuery,
): Promise<HistoryPage> {
  const words = terms(wanted.query);
  const place = wanted.in ?? "all";
  const limit = clamp(wanted.limit, 1, PAGE_LIMIT, DEFAULT_LIMIT);
  const offset = clamp(wanted.offset, 0, HISTORY_CAP - 1, 0);
  const room = Math.min(limit, HISTORY_CAP - offset);
  const parts: string[] = [];
  const params: Param[] = [];
  // Each part names its columns, so whichever part comes first names the union's.
  const add = (columns: string[], from: string, searched: string, extra = "") => {
    const [where, values] = matching(searched, words);
    const select = columns.map((column, at) => `${column} AS ${NAMES[at]}`).join(",");
    parts.push(`SELECT ${select} FROM ${from} WHERE instance=? AND bot=?${extra} AND ${where}`);
    params.push(ctx.instance, bot, ...values);
  };
  if (place !== "runs") {
    add(["'conversation'", "id", "role", "text", "NULL", "NULL", "0", "id"], "bot_chat", "text");
  }
  if (place !== "conversations") {
    const both = (said: string, answer: string) => `${said}||' '||coalesce(${answer},'')`;
    add(
      ["'task'", "id", "status", "goal", "answer", "finished", "1", "coalesce(finished,created)"],
      "tasks",
      both("goal", "answer"),
    );
    add(
      [
        "'delegation'",
        "id",
        "status",
        "task",
        "answer",
        "finished",
        "1",
        "coalesce(finished,created)",
      ],
      "delegations",
      both("task", "answer"),
    );
    add(
      [
        "'job'",
        "id",
        "coalesce(last_status,status)",
        "task",
        "last_answer",
        "last_run",
        "1",
        "last_run",
      ],
      "jobs",
      both("task", "last_answer"),
      " AND last_answer IS NOT NULL",
    );
  }
  const rows = await ctx.db.query(
    `SELECT source,id,kind,said,answer,at FROM (${parts.join(" UNION ALL ")}) ` +
      "ORDER BY grp,rank DESC,source,id DESC LIMIT ? OFFSET ?",
    [...params, room + 1, offset],
  );
  const results = rows.slice(0, room).map((row): HistoryHit => {
    const answer = row.answer === null || row.answer === undefined ? null : String(row.answer);
    const said = String(row.said ?? "");
    return {
      source: String(row.source) as HistoryHit["source"],
      id: Number(row.id),
      kind: String(row.kind ?? ""),
      at: row.at === null || row.at === undefined ? null : Number(row.at),
      text: around(answer === null ? said : `${said}\nAnswer: ${answer}`, words),
    };
  });
  const more = rows.length > room;
  const end = offset + results.length;
  return {
    results,
    next: more && end < HISTORY_CAP ? end : null,
    capped: more && end >= HISTORY_CAP,
  };
}
