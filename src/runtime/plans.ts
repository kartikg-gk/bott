/**
 * A person's own subscription as a bot's model: the whole turn goes to a coding CLI on the bot's
 * computer: Claude Code for a Claude plan, and `codex exec` for a ChatGPT plan.
 *
 * The CLI signs in on that computer under the person's own login, which they do themselves in a
 * terminal (`docker exec -it <container> claude`, then /login; or `codex login --device-auth`).
 * The sign-in stays in the computer's own volume: bott never sees, stores or passes it.
 *
 * Inside the CLI, bott's own approvals, app tools, notes and schedules do not apply; the CLI uses
 * its own tools on the bot's workspace. Nobody can sign the CLI in during a scheduled run, and a
 * plan is for the person's own use, so runs nobody is watching do not use a plan.
 */

import { scrubbedEnv } from "../agent/policy.ts";
import type { Workspace } from "../agent/tools/workspace.ts";

export const PLANS = {
  "claude-plan": {
    label: "My Claude plan (Claude Code)",
    program: "claude",
    short: "Claude Code",
  },
  // biome-ignore format: one line per plan
  "codex-plan": { label: "My ChatGPT plan (Codex)", program: "codex", short: "Codex" },
} as const;

export type PlanName = keyof typeof PLANS;

export const isPlan = (name: unknown): name is PlanName =>
  typeof name === "string" && Object.hasOwn(PLANS, name);

/** The model a plan uses when the person names none: whatever the CLI picks. */
export const PLAN_DEFAULT_MODEL = "default";

/** Where the CLIs keep their sign-in on the bot's container (see computers/docker.ts). */
const CLI_HOME = "/claude";
const TASK_FILE = ".bott/plan-task.md";
/** Which conversation of the CLI each of the bot's sessions continues, one file per session. */
const THREAD_DIR = ".bott/plan-threads";
const MISSING = "__bott_no_cli__";
const ANSWER_LIMIT = 40_000;
const MOST_STEPS = 60;
/** Claude Code may use these without asking; the person chose to hand it the whole turn. */
const CLAUDE_TOOLS =
  "Bash,Edit,MultiEdit,Write,Read,Glob,Grep,LS,WebFetch,WebSearch,TodoWrite,NotebookEdit";
export const PLAN_SECONDS = 1800;

export interface PlanStep {
  /** The tool as the page names it, such as "Claude Code: Bash". */
  tool: string;
  /** The file, command or address it used, cut short. */
  detail: string;
  failed: boolean;
}

export interface PlanReport {
  steps: PlanStep[];
  answer: string | null;
  failed: boolean;
  /** The CLI's own conversation id, so the next turn continues it. */
  thread: string | null;
  /** What the CLI said went wrong, when it said anything. */
  error: string | null;
}

const short = (text: unknown, size = 100): string =>
  typeof text === "string" ? text.replace(/\s+/g, " ").trim().slice(0, size) : "";

function keep(report: PlanReport, step: PlanStep): void {
  report.steps.push(step);
  if (report.steps.length > MOST_STEPS) report.steps.shift();
}

function lines(stdout: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const line of stdout.split("\n")) {
    const text = line.trim();
    if (!text.startsWith("{")) continue;
    try {
      const item: unknown = JSON.parse(text);
      if (item && typeof item === "object" && !Array.isArray(item)) {
        out.push(item as Record<string, unknown>);
      }
    } catch {
      // Lines that are not JSON are the CLI's own chatter.
    }
  }
  return out;
}

/** Reads Claude Code's `stream-json` report. */
export function readClaude(stdout: string): PlanReport {
  const report: PlanReport = { steps: [], answer: null, failed: false, thread: null, error: null };
  const byId = new Map<string, PlanStep>();
  for (const item of lines(stdout)) {
    if (typeof item.session_id === "string" && !report.thread) report.thread = item.session_id;
    const content = (item.message as { content?: unknown } | undefined)?.content;
    const blocks = Array.isArray(content) ? (content as Record<string, unknown>[]) : [];
    if (item.type === "assistant") {
      for (const b of blocks) {
        if (b.type !== "tool_use" || typeof b.name !== "string") continue;
        const given = (b.input ?? {}) as Record<string, unknown>;
        const detail = short(
          [given.file_path, given.path, given.command, given.pattern, given.url, given.query].find(
            (v) => typeof v === "string" && v.length > 0,
          ),
        );
        const step = { tool: `${PLANS["claude-plan"].short}: ${b.name}`, detail, failed: false };
        keep(report, step);
        if (typeof b.id === "string") byId.set(b.id, step);
      }
    } else if (item.type === "user") {
      for (const b of blocks) {
        if (b.type === "tool_result" && b.is_error === true && typeof b.tool_use_id === "string") {
          const step = byId.get(b.tool_use_id);
          if (step) step.failed = true;
        }
      }
    } else if (item.type === "result") {
      if (typeof item.session_id === "string") report.thread = item.session_id;
      report.answer = typeof item.result === "string" ? item.result : null;
      report.failed = item.is_error === true || item.subtype !== "success";
      if (report.failed) report.error = report.answer;
    }
  }
  return report;
}

/** Reads the ChatGPT plan's `codex exec --json` events. */
export function readCodex(stdout: string): PlanReport {
  const report: PlanReport = { steps: [], answer: null, failed: false, thread: null, error: null };
  const said: string[] = [];
  const name = PLANS["codex-plan"].short;
  for (const event of lines(stdout)) {
    if (event.type === "thread.started" && typeof event.thread_id === "string") {
      report.thread = event.thread_id;
    } else if (event.type === "item.completed") {
      const item = (event.item ?? {}) as Record<string, unknown>;
      const kind = typeof item.type === "string" ? item.type : "";
      if (kind === "agent_message") {
        if (typeof item.text === "string" && item.text.trim()) said.push(item.text.trim());
      } else if (kind === "command_execution") {
        const code = item.exit_code;
        keep(report, {
          tool: `${name}: command`,
          detail: short(item.command),
          failed: item.status === "failed" || (typeof code === "number" && code !== 0),
        });
      } else if (kind === "file_change") {
        const changes = Array.isArray(item.changes) ? (item.changes as { path?: unknown }[]) : [];
        keep(report, {
          tool: `${name}: file change`,
          detail: short(
            changes
              .map((c) => c.path)
              .filter(Boolean)
              .join(", "),
          ),
          failed: item.status === "failed",
        });
      } else if (kind === "web_search") {
        keep(report, { tool: `${name}: web search`, detail: short(item.query), failed: false });
      } else if (kind === "mcp_tool_call") {
        keep(report, {
          tool: `${name}: ${short(item.tool, 40) || "tool"}`,
          detail: short(item.server, 60),
          failed: item.status === "failed",
        });
      }
      // Reasoning, plans and the CLI's own warnings are not steps.
    } else if (event.type === "turn.failed" || event.type === "error") {
      report.failed = true;
      const error = (event.error ?? {}) as { message?: unknown };
      const message = typeof error.message === "string" ? error.message : event.message;
      if (typeof message === "string") report.error = message;
    }
  }
  // The CLI speaks before and while it works; the last thing it said is the answer.
  report.answer = said.at(-1) ?? null;
  return report;
}

/** True when what the CLI said means nobody has signed it in on this computer yet. */
export function signedOut(text: string): boolean {
  return /\/login|not logged in|log ?in required|please (log|sign) in|invalid api key|authenticat|oauth|unauthori[sz]ed|401|credit balance/i.test(
    text,
  );
}

/** The help shown when the CLI cannot work yet. */
export function planSignInHelp(plan: PlanName, container: string): string {
  if (plan === "codex-plan") {
    return (
      "Codex is not signed in on this bot's computer yet. Sign in once with your ChatGPT plan, " +
      "yourself, in a terminal on the machine running bott:\n" +
      `  docker exec -it ${container} codex login --device-auth\n` +
      "and follow the steps. The sign-in stays on that computer; bott never sees it."
    );
  }
  return (
    "Claude Code is not signed in on this bot's computer yet. Sign in once with your Claude plan, " +
    "yourself, in a terminal on the machine running bott:\n" +
    `  docker exec -it ${container} claude\n` +
    "then type /login and follow the steps. The sign-in stays on that computer; bott never sees it."
  );
}

/** A conversation id is only ever put on a command line when it looks like one. */
const THREAD_ID = /^[A-Za-z0-9-]{8,80}$/;

/** The shell command that runs one turn, reading the person's message from the task file. */
export function planCommand(plan: PlanName, thread: string | null, model: string | null): string {
  const resume = thread && THREAD_ID.test(thread) ? thread : null;
  const chosen =
    model && model !== PLAN_DEFAULT_MODEL && /^[\w.:/-]{1,80}$/.test(model) ? model : "";
  const { program } = PLANS[plan];
  const run =
    plan === "claude-plan"
      ? [
          "claude -p --output-format stream-json --verbose",
          "--permission-mode acceptEdits",
          `--allowedTools ${CLAUDE_TOOLS}`,
          chosen ? `--model ${chosen}` : "",
          resume ? `--resume ${resume}` : "",
          `< ${TASK_FILE}`,
        ]
      : [
          // The container is the sandbox; the CLI's own one needs kernel features it may not have.
          "codex exec",
          resume ? `resume ${resume}` : "",
          "--json --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox",
          chosen ? `-m ${chosen}` : "",
          `- < ${TASK_FILE}`,
        ];
  return [
    `command -v ${program} >/dev/null 2>&1 || { echo ${MISSING}; exit 127; }`,
    // Containers made before the sign-in volume existed have no such variables set.
    `export CLAUDE_CONFIG_DIR="$${"{"}CLAUDE_CONFIG_DIR:-${CLI_HOME}}"`,
    `export CODEX_HOME="$${"{"}CODEX_HOME:-${CLI_HOME}/codex}"`,
    'mkdir -p "$CLAUDE_CONFIG_DIR" "$CODEX_HOME"',
    run.filter(Boolean).join(" "),
    "code=$?",
    `rm -f ${TASK_FILE}`,
    "exit $code",
  ].join("\n");
}

export interface PlanTurn {
  text: string;
  outcome: "completed" | "cancelled" | "failed";
  steps: PlanStep[];
}

export interface PlanTurnOptions {
  /** The bot's session, which decides which of the CLI's conversations goes on. */
  session: string;
  container: string;
  model: string | null;
  signal: AbortSignal;
  seconds?: number;
}

const threadFile = (session: string) =>
  `${THREAD_DIR}/${session.replace(/[^A-Za-z0-9-]/g, "").slice(0, 80) || "default"}`;

async function readThread(ws: Workspace, session: string): Promise<string | null> {
  const path = await ws.realpath(threadFile(session));
  if (!path) return null;
  try {
    const text = (await ws.readFile(path)).toString("utf8").trim();
    return THREAD_ID.test(text) ? text : null;
  } catch {
    return null;
  }
}

/** Hands one message to the plan's CLI on the bot's computer and reads what it did. */
export async function runPlanTurn(
  ws: Workspace,
  plan: PlanName,
  message: string,
  opts: PlanTurnOptions,
): Promise<PlanTurn> {
  const { short: who } = PLANS[plan];
  const task = await ws.realpath(TASK_FILE);
  if (!task)
    return { text: "The workspace could not take the message.", outcome: "failed", steps: [] };
  await ws.writeFile(task, message);
  const thread = await readThread(ws, opts.session);
  const seconds = opts.seconds ?? PLAN_SECONDS;
  const result = await ws.run(planCommand(plan, thread, opts.model), {
    timeoutMs: seconds * 1000,
    signal: opts.signal,
    env: scrubbedEnv(process.env),
  });
  if (opts.signal.aborted) return { text: "", outcome: "cancelled", steps: [] };
  if (result.stdout.includes(MISSING)) {
    return {
      text:
        `${who} is not installed on this bot's computer. Build the computer image again ` +
        "(docker build -t bott-computer docker/computer), set BOTT_DOCKER_IMAGE=bott-computer, " +
        "and delete this bot's old container so it is made again.",
      outcome: "failed",
      steps: [],
    };
  }
  const report = plan === "claude-plan" ? readClaude(result.stdout) : readCodex(result.stdout);
  if (report.thread) {
    const path = await ws.realpath(threadFile(opts.session));
    if (path) await ws.writeFile(path, report.thread).catch(() => {});
  }
  if (result.timedOut) {
    return {
      text: `${who} did not finish within ${Math.round(seconds / 60)} minutes.`,
      outcome: "failed",
      steps: report.steps,
    };
  }
  if (report.failed || result.code !== 0) {
    const said = report.error ?? report.answer ?? (result.stderr.trim() || result.stdout.trim());
    if (signedOut(`${said}\n${result.stderr}`)) {
      return { text: planSignInHelp(plan, opts.container), outcome: "failed", steps: report.steps };
    }
    return {
      text: `${who} stopped with a problem:\n${said.slice(0, ANSWER_LIMIT) || "(no output)"}`,
      outcome: "failed",
      steps: report.steps,
    };
  }
  return {
    text: (report.answer ?? "").slice(0, ANSWER_LIMIT) || `${who} finished without a summary.`,
    outcome: "completed",
    steps: report.steps,
  };
}
