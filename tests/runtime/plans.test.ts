import { describe, expect, it } from "vitest";
import type { RunOptions, RunResult, Workspace } from "../../src/agent/tools/workspace.ts";
import {
  isPlan,
  planCommand,
  planSignInHelp,
  readClaude,
  readCodex,
  runPlanTurn,
  signedOut,
} from "../../src/runtime/plans.ts";

const line = (value: unknown) => JSON.stringify(value);

const CLAUDE = [
  line({ type: "system", subtype: "init", session_id: "11111111-aaaa-bbbb-cccc-222222222222" }),
  line({
    type: "assistant",
    message: {
      content: [
        { type: "text", text: "Looking" },
        { type: "tool_use", id: "t1", name: "Read", input: { file_path: "src/app.ts" } },
        { type: "tool_use", id: "t2", name: "Bash", input: { command: "npm   test" } },
      ],
    },
  }),
  line({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: "t2", is_error: true }] },
  }),
  "not json at all",
  line({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "Fixed the test.",
    session_id: "11111111-aaaa-bbbb-cccc-222222222222",
  }),
].join("\n");

const CHATGPT_RUN = [
  line({ type: "thread.started", thread_id: "01a27aba-af1a-7dc2-a593-f228de501770" }),
  line({ type: "turn.started" }),
  line({ type: "item.completed", item: { type: "agent_message", text: "I'll look first." } }),
  line({ type: "item.completed", item: { type: "reasoning", text: "thinking" } }),
  line({
    type: "item.completed",
    item: { type: "command_execution", command: "ls -la", exit_code: 0, status: "completed" },
  }),
  line({
    type: "item.completed",
    item: { type: "command_execution", command: "npm test", exit_code: 1, status: "failed" },
  }),
  line({
    type: "item.completed",
    item: {
      type: "file_change",
      changes: [{ path: "a.ts" }, { path: "b.ts" }],
      status: "completed",
    },
  }),
  line({ type: "item.completed", item: { type: "web_search", query: "vitest docs" } }),
  line({ type: "item.completed", item: { type: "agent_message", text: "Done: tests pass." } }),
  line({ type: "turn.completed", usage: { input_tokens: 10 } }),
].join("\n");

/** A computer whose CLI answers with what the test gives it. */
function computer(answer: Partial<RunResult>, saved: Record<string, string> = {}) {
  const files = new Map<string, string>(Object.entries(saved));
  const runs: { command: string; opts: RunOptions }[] = [];
  const ws = {
    root: "/workspace",
    realpath: async (given: string) => `/workspace/${given}`,
    readFile: async (path: string) => {
      const found = files.get(path);
      if (found === undefined) throw new Error("missing");
      return Buffer.from(found);
    },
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

const options = (over: Partial<Parameters<typeof runPlanTurn>[3]> = {}) => ({
  session: "sess-1234",
  container: "bott-bot-abc",
  model: null,
  signal: new AbortController().signal,
  ...over,
});

describe("subscription plans", () => {
  it("knows its plans", () => {
    expect(isPlan("claude-plan")).toBe(true);
    expect(isPlan("codex-plan")).toBe(true);
    expect(isPlan("anthropic")).toBe(false);
    expect(isPlan("toString")).toBe(false);
  });

  it("reads Claude Code's steps, failures, answer and conversation", () => {
    const report = readClaude(CLAUDE);
    expect(report.steps).toEqual([
      { tool: "Claude Code: Read", detail: "src/app.ts", failed: false },
      { tool: "Claude Code: Bash", detail: "npm test", failed: true },
    ]);
    expect(report.answer).toBe("Fixed the test.");
    expect(report.failed).toBe(false);
    expect(report.thread).toBe("11111111-aaaa-bbbb-cccc-222222222222");
  });

  it("reads the ChatGPT plan's steps, its last message and its thread", () => {
    const report = readCodex(CHATGPT_RUN);
    expect(report.steps).toEqual([
      { tool: "Codex: command", detail: "ls -la", failed: false },
      { tool: "Codex: command", detail: "npm test", failed: true },
      { tool: "Codex: file change", detail: "a.ts, b.ts", failed: false },
      { tool: "Codex: web search", detail: "vitest docs", failed: false },
    ]);
    expect(report.answer).toBe("Done: tests pass.");
    expect(report.thread).toBe("01a27aba-af1a-7dc2-a593-f228de501770");
    expect(report.failed).toBe(false);
  });

  it("takes a failed ChatGPT plan turn's message as the error", () => {
    const report = readCodex(
      [
        line({ type: "thread.started", thread_id: "01a27aba-0000-0000-0000-000000000000" }),
        line({ type: "turn.failed", error: { message: "The model is not supported" } }),
      ].join("\n"),
    );
    expect(report.failed).toBe(true);
    expect(report.error).toBe("The model is not supported");
  });

  it("builds each CLI's command, resuming only a well-formed conversation", () => {
    const claude = planCommand("claude-plan", "11111111-aaaa-bbbb", "sonnet");
    expect(claude).toContain("claude -p --output-format stream-json");
    expect(claude).toContain("--resume 11111111-aaaa-bbbb");
    expect(claude).toContain("--model sonnet");
    const codex = planCommand("codex-plan", "01a27aba-af1a", null);
    expect(codex).toContain("codex exec resume 01a27aba-af1a --json");
    expect(codex).not.toContain(" -m ");
    expect(planCommand("claude-plan", "x; rm -rf /", "default")).not.toContain("--resume");
    expect(planCommand("codex-plan", null, "default")).not.toContain("-m default");
    expect(planCommand("codex-plan", null, "$(evil)")).not.toContain("evil");
  });

  it("hands the message over, keeps the conversation and answers", async () => {
    const { ws, files, runs } = computer({ stdout: CLAUDE });
    const turn = await runPlanTurn(ws, "claude-plan", "Fix the test", options());
    expect(files.get("/workspace/.bott/plan-task.md")).toBe("Fix the test");
    expect(turn).toMatchObject({ text: "Fixed the test.", outcome: "completed" });
    expect(turn.steps).toHaveLength(2);
    expect(files.get("/workspace/.bott/plan-threads/sess-1234")).toBe(
      "11111111-aaaa-bbbb-cccc-222222222222",
    );
    expect(runs[0]?.command).not.toContain("--resume");

    await runPlanTurn(ws, "claude-plan", "And again", options());
    expect(runs[1]?.command).toContain("--resume 11111111-aaaa-bbbb-cccc-222222222222");
  });

  it("tells the person how to sign in when the CLI is signed out", async () => {
    const { ws } = computer({
      code: 1,
      stdout: line({ type: "result", subtype: "error", is_error: true, result: "Not logged in" }),
    });
    const turn = await runPlanTurn(ws, "claude-plan", "hi", options());
    expect(turn.outcome).toBe("failed");
    expect(turn.text).toBe(planSignInHelp("claude-plan", "bott-bot-abc"));
    expect(planSignInHelp("codex-plan", "c1")).toContain(
      "docker exec -it c1 codex login --device-auth",
    );
    expect(signedOut("Please log in to continue")).toBe(true);
    expect(signedOut("tests failed")).toBe(false);
  });

  it("says when the CLI is missing or too slow", async () => {
    const missing = await runPlanTurn(
      computer({ code: 127, stdout: "__bott_no_cli__\n" }).ws,
      "codex-plan",
      "hi",
      options(),
    );
    expect(missing.text).toContain("Codex is not installed");
    const slow = await runPlanTurn(
      computer({ code: null, stdout: CHATGPT_RUN, timedOut: true }).ws,
      "codex-plan",
      "hi",
      options({ seconds: 120 }),
    );
    expect(slow).toMatchObject({
      outcome: "failed",
      text: "Codex did not finish within 2 minutes.",
    });
    expect(slow.steps).toHaveLength(4);
  });

  it("ends as cancelled when the person stops it", async () => {
    const stop = new AbortController();
    stop.abort();
    const turn = await runPlanTurn(computer({ code: 143 }).ws, "claude-plan", "hi", {
      ...options(),
      signal: stop.signal,
    });
    expect(turn.outcome).toBe("cancelled");
  });
});
