import { describe, expect, it } from "vitest";
import {
  claudeCodeTool,
  readReport,
  signedOut,
  signInHelp,
} from "../../src/agent/tools/claudeCode.ts";
import type { RunOptions, RunResult, Workspace } from "../../src/agent/tools/workspace.ts";

/** A computer whose `claude` answers with what the test gives it. */
function computer(answer: Partial<RunResult>) {
  const files = new Map<string, string>();
  const runs: { command: string; opts: RunOptions }[] = [];
  const ws = {
    root: "/workspace",
    realpath: async (given: string) => `/workspace/${given}`,
    writeFile: async (path: string, data: string | Buffer) => {
      files.set(path, String(data));
    },
    run: async (command: string, opts: RunOptions): Promise<RunResult> => {
      runs.push({ command, opts });
      return { code: 0, stdout: "", stderr: "", timedOut: false, ...answer };
    },
  } as unknown as Workspace;
  return { ws, files, runs };
}

const ctx = () => ({ signal: new AbortController().signal });
const text = (out: { content: { type: string; text?: string }[] }) =>
  out.content.map((block) => block.text ?? "").join("");

const line = (value: unknown) => JSON.stringify(value);
const REPORT = [
  line({ type: "system", subtype: "init" }),
  line({
    type: "assistant",
    message: {
      content: [
        { type: "text", text: "Looking" },
        { type: "tool_use", name: "Read", input: { file_path: "src/app.ts" } },
        { type: "tool_use", name: "Bash", input: { command: "npm   test" } },
      ],
    },
  }),
  "not json",
  line({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "Fixed the failing test.",
    total_cost_usd: 0.42,
    num_turns: 5,
  }),
].join("\n");

describe("the claude_code tool", () => {
  it("is never read-only, so the person approves each call", () => {
    expect(claudeCodeTool(computer({}).ws, { container: "c" }).readOnly).toBe(false);
  });

  it("hands the task over in a file and reports the steps and the result", async () => {
    const { ws, files, runs } = computer({ stdout: REPORT });
    const out = await claudeCodeTool(ws, { container: "c" }).run({ task: "Fix the test" }, ctx());
    expect(files.get("/workspace/.bott/claude-task.md")).toBe("Fix the test");
    const { command, opts } = runs[0] as { command: string; opts: RunOptions };
    expect(command).toContain("claude -p --output-format stream-json --verbose");
    expect(command).toContain("--permission-mode acceptEdits");
    expect(command).toContain("< .bott/claude-task.md");
    expect(command).toContain('export CLAUDE_CONFIG_DIR="${CLAUDE_CONFIG_DIR:-/claude}"');
    // The task never appears in the command line itself.
    expect(command).not.toContain("Fix the test");
    expect(opts.timeoutMs).toBe(900_000);
    expect(out.isError).toBeUndefined();
    const said = text(out);
    expect(said).toContain("Read: src/app.ts");
    expect(said).toContain("Bash: npm test");
    expect(said).toContain("Fixed the failing test.");
    // No key was given, so the run used the person's own sign-in and the figure is only an estimate.
    expect(said).toContain("5 turns, about $0.42 of use on the signed-in Claude account");
    expect(said).not.toContain("API key");
  });

  it("says the cost went to the API key only when the bot gave one", async () => {
    const { ws } = computer({ stdout: REPORT });
    const tool = claudeCodeTool(ws, {
      container: "c",
      secrets: async () => ({ ANTHROPIC_API_KEY: "sk-test-0123456789" }),
    });
    const said = text(await tool.run({ task: "x" }, ctx()));
    expect(said).toContain("5 turns, about $0.42 billed to the bot's API key");
  });

  it("passes the bot's secrets along and hides their values in what comes back", async () => {
    const key = "sk-test-0123456789";
    const { ws, runs } = computer({
      stdout: line({ type: "result", subtype: "success", result: `used ${key}` }),
    });
    const tool = claudeCodeTool(ws, {
      container: "c",
      secrets: async () => ({ ANTHROPIC_API_KEY: key }),
    });
    const out = await tool.run({ task: "x", timeout: 120 }, ctx());
    expect(runs[0]?.opts.secrets).toEqual({ ANTHROPIC_API_KEY: key });
    expect(runs[0]?.opts.timeoutMs).toBe(120_000);
    expect(text(out)).toContain("[ANTHROPIC_API_KEY hidden]");
    expect(text(out)).not.toContain(key);
  });

  it("says how to sign in when Claude Code has no way to yet", async () => {
    const { ws } = computer({
      code: 1,
      stdout: line({
        type: "result",
        subtype: "success",
        is_error: true,
        result: "Invalid API key · Please run /login",
      }),
    });
    const out = await claudeCodeTool(ws, { container: "bott-bot-a-b" }).run({ task: "x" }, ctx());
    expect(out.isError).toBe(true);
    expect(text(out)).toBe(signInHelp("bott-bot-a-b"));
    expect(text(out)).toContain("docker exec -it bott-bot-a-b claude");
    expect(text(out)).toContain("ANTHROPIC_API_KEY");
  });

  it("says how to get Claude Code when the computer has none", async () => {
    const { ws } = computer({ code: 127, stdout: "__bott_no_claude__\n" });
    const out = await claudeCodeTool(ws, { container: "c" }).run({ task: "x" }, ctx());
    expect(out.isError).toBe(true);
    expect(text(out)).toContain("docker build -t bott-computer docker/computer");
  });

  it("reports the steps so far when it runs out of time", async () => {
    const { ws } = computer({ code: 137, timedOut: true, stdout: REPORT.split("\n")[1] });
    const out = await claudeCodeTool(ws, { container: "c" }).run({ task: "x" }, ctx());
    expect(out.isError).toBe(true);
    expect(text(out)).toContain("did not finish within 900 seconds");
    expect(text(out)).toContain("Read: src/app.ts");
  });

  it("passes on any other failure in its own words", async () => {
    const { ws } = computer({
      code: 1,
      stdout: line({ type: "result", subtype: "error_max_turns", result: "Ran out of turns" }),
    });
    const out = await claudeCodeTool(ws, { container: "c" }).run({ task: "x" }, ctx());
    expect(out.isError).toBe(true);
    expect(text(out)).toContain("Ran out of turns");
  });

  it("refuses tasks and timeouts outside its limits", async () => {
    const tool = claudeCodeTool(computer({}).ws, { container: "c" });
    await expect(tool.run({ task: "" }, ctx())).rejects.toThrow();
    await expect(tool.run({ task: "x", timeout: 5000 }, ctx())).rejects.toThrow();
  });
});

describe("reading Claude Code's report", () => {
  it("finds nothing in output that is not its report", () => {
    expect(readReport("hello\nworld")).toEqual({
      steps: [],
      answer: null,
      failed: false,
      cost: null,
      turns: null,
    });
  });

  it("tells a missing sign-in from other problems", () => {
    expect(signedOut("Not logged in · Please run /login")).toBe(true);
    expect(signedOut("Credit balance is too low")).toBe(true);
    expect(signedOut("TypeError: cannot read x")).toBe(false);
  });
});
