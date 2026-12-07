/**
 * The claude_code tool: hands a coding task to Claude Code running on the bot's own computer.
 *
 * Claude Code signs in one of two ways, both on that computer and never through bott:
 * - an Anthropic API key the person gave the bot as its ANTHROPIC_API_KEY secret, which reaches
 *   the command like any other secret and is hidden in what comes back;
 * - the person's own Claude subscription, signed in once by the person themselves inside the
 *   computer (`docker exec -it <container> claude`, then /login). The sign-in stays in that
 *   computer's own volume. bott never sees, copies or moves it.
 *
 * It changes files and runs commands, so it is never read-only: under the "ask" policy every
 * call waits for the person's OK, and unattended runs (schedules, watchers) cannot use it.
 */

import { z } from "zod";
import { scrubbedEnv } from "../policy.ts";
import { errorOutput, type ToolOutput, type ToolSpec } from "../tools.ts";
import type { Workspace } from "./workspace.ts";

/** Where Claude Code keeps its sign-in on the bot's container (see computers/docker.ts). */
const CLAUDE_HOME = "/claude";

export const DEFAULT_SECONDS = 900;
export const MAX_SECONDS = 1800;
/** Where the task waits for Claude Code to read it, inside the workspace. */
const TASK_FILE = ".bott/claude-task.md";
const ANSWER_LIMIT = 20_000;
const SHOWN_STEPS = 40;
/** Printed when the computer has no `claude` program. */
const MISSING = "__bott_no_claude__";
/** Tools Claude Code may use without asking; the person already allowed this call. */
const ALLOWED = "Bash,Edit,MultiEdit,Write,Read,Glob,Grep,LS,WebFetch,WebSearch,TodoWrite";

const input = z.object({
  task: z.string().min(1).max(20_000),
  timeout: z.number().int().min(60).max(MAX_SECONDS).optional(),
});

export interface ClaudeCodeOptions {
  /** The container's name, for the sign-in command the person is shown. */
  container: string;
  /** The values the person gave the bot, ANTHROPIC_API_KEY among them when they chose a key. */
  secrets?: () => Promise<Record<string, string>>;
}

/** One line of Claude Code's `stream-json` output that matters here. */
interface Reported {
  steps: string[];
  answer: string | null;
  failed: boolean;
  cost: number | null;
  turns: number | null;
}

/** What a step did, in one short line: the tool and the file, command or address it used. */
function step(name: string, given: unknown): string {
  const fields = given && typeof given === "object" ? (given as Record<string, unknown>) : {};
  const detail = [fields.file_path, fields.path, fields.command, fields.pattern, fields.url].find(
    (value) => typeof value === "string" && value.length > 0,
  ) as string | undefined;
  const short = detail ? detail.replace(/\s+/g, " ").slice(0, 100) : "";
  return short ? `${name}: ${short}` : name;
}

/** Reads Claude Code's line-by-line JSON report; lines that are not JSON are skipped. */
export function readReport(stdout: string): Reported {
  const out: Reported = { steps: [], answer: null, failed: false, cost: null, turns: null };
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("{")) continue;
    let item: Record<string, unknown>;
    try {
      item = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (item.type === "assistant") {
      const content = (item.message as { content?: unknown } | undefined)?.content;
      for (const block of Array.isArray(content) ? content : []) {
        const b = block as { type?: unknown; name?: unknown; input?: unknown };
        if (b.type === "tool_use" && typeof b.name === "string")
          out.steps.push(step(b.name, b.input));
      }
    } else if (item.type === "result") {
      out.answer = typeof item.result === "string" ? item.result : null;
      out.failed = item.is_error === true || item.subtype !== "success";
      out.cost = typeof item.total_cost_usd === "number" ? item.total_cost_usd : null;
      out.turns = typeof item.num_turns === "number" ? item.num_turns : null;
    }
  }
  return out;
}

/** True when what Claude Code said means it has no way to sign in yet. */
export function signedOut(text: string): boolean {
  return /\/login|not logged in|invalid api key|api key|authenticat|oauth|credit balance/i.test(
    text,
  );
}

const hide = (text: string, secrets: Record<string, string>): string =>
  Object.entries(secrets)
    .filter(([, value]) => value.length >= 4)
    .sort((a, b) => b[1].length - a[1].length)
    .reduce((acc, [name, value]) => acc.split(value).join(`[${name} hidden]`), text);

/** The sign-in help shown when Claude Code cannot work yet. */
export function signInHelp(container: string): string {
  return (
    "Claude Code is not signed in on this bot's computer. Tell the person they can either:\n" +
    "- add an Anthropic API key to this bot as a secret named ANTHROPIC_API_KEY (the bot's Secrets tab), or\n" +
    "- sign in with their own Claude subscription once, themselves, in a terminal on the machine running bott:\n" +
    `  docker exec -it ${container} claude\n` +
    "  then type /login and follow the steps. The sign-in stays on that computer."
  );
}

export function claudeCodeTool(ws: Workspace, opts: ClaudeCodeOptions): ToolSpec {
  return {
    name: "claude_code",
    description:
      "Hand a coding task to Claude Code on your computer: it reads, writes and runs code in your " +
      "workspace on its own and reports what it did. Use it for real programming work (build, fix, " +
      "refactor, test); describe the goal, the files involved and how to check the result. It may " +
      "take several minutes (timeout in seconds, default 900, at most 1800). The person approves each call.",
    input,
    readOnly: false,
    async run(raw, ctx): Promise<ToolOutput> {
      const args = input.parse(raw);
      const seconds = Math.min(args.timeout ?? DEFAULT_SECONDS, MAX_SECONDS);
      const path = await ws.realpath(TASK_FILE);
      if (!path) return errorOutput("The workspace could not take the task file");
      await ws.writeFile(path, args.task);
      const granted = (await opts.secrets?.()) ?? {};
      const command = [
        `command -v claude >/dev/null 2>&1 || { echo ${MISSING}; exit 127; }`,
        // A container made before the Claude Code volume existed has no such variable set.
        `export CLAUDE_CONFIG_DIR="$${"{"}CLAUDE_CONFIG_DIR:-${CLAUDE_HOME}}"`,
        'mkdir -p "$CLAUDE_CONFIG_DIR"',
        `claude -p --output-format stream-json --verbose --permission-mode acceptEdits --allowedTools ${ALLOWED} < ${TASK_FILE}`,
        "code=$?",
        `rm -f ${TASK_FILE}`,
        "exit $code",
      ].join("\n");
      const result = await ws.run(command, {
        timeoutMs: seconds * 1000,
        signal: ctx.signal,
        env: scrubbedEnv(process.env),
        ...(Object.keys(granted).length > 0 ? { secrets: granted } : {}),
      });
      const stdout = hide(result.stdout, granted);
      const stderr = hide(result.stderr, granted);
      if (stdout.includes(MISSING)) {
        return errorOutput(
          "Claude Code is not installed on this computer. The person can build the computer image " +
            "with Claude Code (docker build -t bott-computer docker/computer), set " +
            "BOTT_DOCKER_IMAGE=bott-computer, and delete this bot's old container so it is made again.",
        );
      }
      const report = readReport(stdout);
      if (result.timedOut) {
        return errorOutput(
          `Claude Code did not finish within ${seconds} seconds. Steps so far:\n${report.steps.slice(-SHOWN_STEPS).join("\n") || "(none)"}`,
        );
      }
      const said = report.answer ?? (stdout.trim() || stderr.trim());
      if (report.failed || result.code !== 0) {
        if (signedOut(`${said}\n${stderr}`)) return errorOutput(signInHelp(opts.container));
        return errorOutput(
          `Claude Code stopped with a problem:\n${said.slice(0, ANSWER_LIMIT) || "(no output)"}`,
        );
      }
      const lines = [
        report.steps.length
          ? `Steps (${report.steps.length}${report.steps.length > SHOWN_STEPS ? `, last ${SHOWN_STEPS}` : ""}):\n${report.steps.slice(-SHOWN_STEPS).join("\n")}`
          : "Steps: none",
        `Result:\n${(report.answer ?? "").slice(0, ANSWER_LIMIT) || "(Claude Code gave no summary)"}`,
      ];
      const facts = [
        report.turns !== null ? `${report.turns} turns` : "",
        report.cost !== null && report.cost > 0
          ? // Claude Code reports a cost on a subscription too, but there it is only an estimate.
            `about $${report.cost.toFixed(2)} ${granted.ANTHROPIC_API_KEY ? "billed to the bot's API key" : "of use on the signed-in Claude account"}`
          : "",
      ].filter(Boolean);
      if (facts.length) lines.push(facts.join(", "));
      return { content: [{ type: "text", text: lines.join("\n\n") }] };
    },
  };
}
