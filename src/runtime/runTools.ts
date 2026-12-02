import { z } from "zod";
import type { HostTool } from "../agent/session.ts";

/** The tool a bot posts a short progress note with while it works. */
export const NOTIFY = "notify";
/** Most notes one run may post. */
export const MAX_NOTICES = 10;
/** Least time between two notes of one run, in seconds. */
export const NOTICE_GAP_SECONDS = 2;
/** Longest note. */
export const MAX_NOTICE_TEXT = 500;

export const notifyInput = z
  .object({ text: z.string().trim().min(1).max(MAX_NOTICE_TEXT) })
  .strict();

export function notifyTool(): HostTool {
  return {
    name: NOTIFY,
    description:
      "Posts a one-line progress note to the person while you keep working, such as a step " +
      `finished on a long task. It does not wait for an answer and is not a way to ask. At most ` +
      `${MAX_NOTICES} notes per run, a few seconds apart; save them for news worth hearing.`,
    input: notifyInput,
    // A note changes nothing, so it never waits for the person's yes.
    readOnly: true,
  };
}

/** Counts each run's notes, so a bot cannot flood the page or the person's phone. */
export class NoticeLimit {
  private readonly runs = new Map<string, { count: number; last: number }>();

  /** Counts a note the run wants to post at `now`; null when it may, otherwise why not. */
  take(run: string, now: number): string | null {
    const seen = this.runs.get(run) ?? { count: 0, last: Number.NEGATIVE_INFINITY };
    if (seen.count >= MAX_NOTICES) {
      return `This run has posted ${MAX_NOTICES} notes; no more can go out until it ends.`;
    }
    if (now - seen.last < NOTICE_GAP_SECONDS) {
      return `Wait a few seconds after the last note before posting another.`;
    }
    this.runs.set(run, { count: seen.count + 1, last: now });
    return null;
  }

  /** Forgets a run that ended. */
  end(run: string): void {
    this.runs.delete(run);
  }
}

/** The tool a bot asks the person for a named secret with, such as a service token. */
export const REQUEST_SECRET = "request_secret";

export const secretRequestInput = z
  .object({ name: z.string().min(1).max(64), reason: z.string().trim().min(1).max(300) })
  .strict();

export function requestSecretTool(): HostTool {
  return {
    name: REQUEST_SECRET,
    description:
      "Asks the person for a secret your commands need, such as an API token, and waits for " +
      "them to add it. Name it as an environment variable (upper case, digits, underscores) " +
      "and say in a sentence why it is needed. Once given, every command you run has it in " +
      "that variable. You never see the value, so never ask for it in chat instead.",
    input: secretRequestInput,
    // The person decides by giving the value or not; nothing changes before that.
    readOnly: true,
  };
}
