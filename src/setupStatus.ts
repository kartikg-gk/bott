/**
 * The server's setup as the page can show it: the same checks `bott doctor` prints, one entry
 * each. Doctor runs programs and asks outside services whether keys work, so an answer is kept
 * for a while and callers that ask together share one look.
 */

export type SetupLevel = "ok" | "fix" | "note";

export interface SetupCheck {
  level: SetupLevel;
  text: string;
}

export interface SetupStatus {
  /** True when nothing needs fixing. */
  ready: boolean;
  checks: SetupCheck[];
}

/** Runs the checks, writing doctor's lines to `out`; resolves to 0 when nothing needs fixing. */
export type RunChecks = (out: (line: string) => void) => Promise<number>;

const LINE = /^(ok|fix|note)\s+(.*)$/;
/** Doctor's closing lines sum up the checks; the entries already say it. */
const SUMMARY = /^(Everything needed is in place\.|\d+ to fix\.)$/;

/** How long one look is kept, in milliseconds. */
export const SETUP_KEEP_MS = 60_000;

export function setupStatus(
  run: RunChecks,
  opts: { keepMs?: number; clock?: () => number } = {},
): () => Promise<SetupStatus> {
  const keepMs = opts.keepMs ?? SETUP_KEEP_MS;
  const clock = opts.clock ?? Date.now;
  let kept: { at: number; status: SetupStatus } | null = null;
  let going: Promise<SetupStatus> | null = null;

  const look = async (): Promise<SetupStatus> => {
    const checks: SetupCheck[] = [];
    const code = await run((line) => {
      const match = LINE.exec(line);
      if (match) checks.push({ level: match[1] as SetupLevel, text: (match[2] as string).trim() });
      else if (line.trim() && !SUMMARY.test(line.trim())) {
        checks.push({ level: "note", text: line.trim() });
      }
    });
    return { ready: code === 0, checks };
  };

  return () => {
    if (kept && clock() - kept.at < keepMs) return Promise.resolve(kept.status);
    if (going) return going;
    going = look()
      .then((status) => {
        kept = { at: clock(), status };
        return status;
      })
      .finally(() => {
        going = null;
      });
    return going;
  };
}
