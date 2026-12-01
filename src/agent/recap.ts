import { SUMMARY_PREFIX } from "./budget.ts";
import { emptyUsage, type TranscriptEntry, textOf } from "./transcript.ts";

/** How many of the latest exchanges a recap keeps. */
export const RECAP_TURNS = 3;
/** The most characters a whole recap holds, its opening note included. */
export const RECAP_CHARS = 6000;

/** Opens a recap, so the bot knows the words below are all that is left of the earlier talk. */
export const RECAP_NOTE =
  "(The conversation so far, shortened: only the latest messages are kept, without tool calls or their output.)\n";

const CUT = "…";

interface Turn {
  asked: string;
  answered: string;
}

/** The person's messages, each with the last thing the bot said in reply, oldest first. */
function turnsOf(entries: TranscriptEntry[]): Turn[] {
  const turns: Turn[] = [];
  for (const entry of entries) {
    if (entry.role === "user") {
      const text = textOf(entry.content);
      if (!text.trim() || text.startsWith(SUMMARY_PREFIX)) continue;
      const asked = text.startsWith(RECAP_NOTE) ? text.slice(RECAP_NOTE.length) : text;
      turns.push({ asked, answered: "" });
    } else if (entry.role === "assistant") {
      const text = textOf(entry.content);
      const turn = turns.at(-1);
      if (turn && text.trim()) turn.answered = text;
    }
  }
  return turns;
}

/** The end of `text`, at most `room` characters long, marked where it was cut. */
function tail(text: string, room: number): string {
  if (text.length <= room) return text;
  if (room <= CUT.length) return text.slice(text.length - room);
  return CUT + text.slice(text.length - room + CUT.length);
}

/**
 * A short, text-only copy of the latest exchanges, to start a new session on. Tool calls,
 * their output, interim remarks and summaries are left out, and the whole recap stays under
 * RECAP_CHARS: older exchanges go first, and what is still too long keeps only its end.
 * It always starts with the person, as model APIs expect.
 */
export function recap(entries: TranscriptEntry[]): TranscriptEntry[] {
  const turns = turnsOf(entries).slice(-RECAP_TURNS);
  const size = (t: Turn) => t.asked.length + t.answered.length;
  let room = RECAP_CHARS - RECAP_NOTE.length;
  const kept: Turn[] = [];
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i] as Turn;
    if (size(turn) <= room) {
      kept.unshift(turn);
      room -= size(turn);
      continue;
    }
    // The newest exchange is always kept, cut to fit; an older one that does not fit ends it.
    if (kept.length === 0) {
      const askedRoom = Math.min(turn.asked.length, Math.floor(room / 2));
      const answered = tail(turn.answered, room - askedRoom);
      kept.unshift({ asked: tail(turn.asked, room - answered.length), answered });
    }
    break;
  }
  const out: TranscriptEntry[] = [];
  kept.forEach((turn, i) => {
    const asked = i === 0 ? RECAP_NOTE + turn.asked : turn.asked;
    out.push({ role: "user", content: [{ type: "text", text: asked }] });
    if (turn.answered) {
      out.push({
        role: "assistant",
        content: [{ type: "text", text: turn.answered }],
        model: "",
        usage: emptyUsage(),
        stop: "end",
      });
    }
  });
  return out;
}
