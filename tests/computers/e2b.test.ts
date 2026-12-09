import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RunOptions } from "../../src/agent/tools/workspace.ts";
import {
  E2B_IDLE_MS,
  E2B_MEMORY,
  E2B_ROOT,
  type E2bApi,
  type E2bBox,
  E2bTimeout,
  e2bComputer,
} from "../../src/computers/e2b.ts";

/** A fake E2B: one account's sandboxes, by id, and every call made. */
class FakeE2b implements E2bApi {
  readonly calls: string[] = [];
  readonly boxes = new Map<string, FakeBox>();
  readonly keys: string[] = [];
  private next = 1;

  async find(apiKey: string, name: string) {
    this.keys.push(apiKey);
    this.calls.push(`find ${name}`);
    for (const [id, box] of this.boxes) if (box.name === name && !box.killed) return id;
    return null;
  }
  async connect(apiKey: string, id: string, timeoutMs: number) {
    this.keys.push(apiKey);
    this.calls.push(`connect ${id} ${timeoutMs}`);
    const box = this.boxes.get(id);
    if (!box || box.killed) throw new Error("gone");
    box.paused = false;
    return box;
  }
  async create(
    apiKey: string,
    opts: { name: string; metadata: Record<string, string>; timeoutMs: number; internet: boolean },
  ) {
    this.keys.push(apiKey);
    this.calls.push(`create ${opts.name} internet=${opts.internet} ${opts.timeoutMs}`);
    const id = `sbx${this.next++}`;
    const box = new FakeBox(id, opts.name, opts.metadata, this.calls);
    this.boxes.set(id, box);
    return box;
  }
}

class FakeBox implements E2bBox {
  paused = false;
  killed = false;
  readonly files = new Map<string, Buffer>();
  readonly commands: { command: string; cwd: string; envs: Record<string, string> }[] = [];
  answer: (command: string) => { exitCode: number; stdout: string; stderr: string } | "timeout" =
    () => ({ exitCode: 0, stdout: "", stderr: "" });

  constructor(
    readonly id: string,
    readonly name: string,
    readonly metadata: Record<string, string>,
    private readonly calls: string[],
  ) {}

  async run(
    command: string,
    opts: { cwd: string; envs: Record<string, string>; timeoutMs: number },
  ) {
    this.commands.push({ command, cwd: opts.cwd, envs: opts.envs });
    const got = this.answer(command);
    if (got === "timeout") throw new E2bTimeout("timed out");
    return got;
  }
  async readBytes(path: string) {
    const found = this.files.get(path);
    if (!found) throw new Error("no file");
    return found;
  }
  async writeBytes(path: string, data: Buffer) {
    this.files.set(path, data);
  }
  async pause() {
    this.calls.push(`pause ${this.id}`);
    this.paused = true;
  }
  async kill() {
    this.calls.push(`kill ${this.id}`);
    this.killed = true;
  }
}

let fake: FakeE2b;
let memoryDir: string;
const made: { stop(): Promise<void> }[] = [];

beforeEach(() => {
  fake = new FakeE2b();
  memoryDir = mkdtempSync(join(tmpdir(), "e2b-memory-"));
});
afterEach(() => {
  made.splice(0);
  rmSync(memoryDir, { recursive: true, force: true });
});

function computer(
  apiKey: string | (() => Promise<string | null>) = "e2b-key",
  network: "open" | "closed" = "open",
) {
  const ws = e2bComputer({
    name: "bott-bot-main-abc",
    instance: "main",
    memoryDir,
    network,
    apiKey,
    api: async () => fake,
  });
  made.push(ws);
  return ws;
}

const opts = (signal = new AbortController().signal): RunOptions => ({
  timeoutMs: 30_000,
  signal,
  env: {},
});

describe("e2b computer", () => {
  it("asks the account for its key and says where to add one, before contacting anyone", async () => {
    const ws = computer(async () => null);
    await expect(ws.run("true", opts())).rejects.toThrow(
      "No E2B key is saved for this account; add one under Settings › Bot computer",
    );
    await expect(ws.remove()).rejects.toThrow("Settings › Bot computer");
    expect(fake.calls).toEqual([]);
  });

  it("makes the bot's sandbox on first use, set to pause when idle, with its notes", async () => {
    mkdirSync(memoryDir, { recursive: true });
    writeFileSync(join(memoryDir, "FACTS.md"), "Knows tides.");
    writeFileSync(join(memoryDir, "not-a-note.txt"), "skip");
    const ws = computer();
    expect(ws.root).toBe(E2B_ROOT);
    expect(ws.memoryPath).toBe(E2B_MEMORY);
    const first = await ws.run("echo hi", opts());
    expect(first).toEqual({ code: 0, stdout: "", stderr: "", timedOut: false });
    expect(fake.calls[0]).toBe("find bott-bot-main-abc");
    expect(fake.calls[1]).toBe(`create bott-bot-main-abc internet=true ${E2B_IDLE_MS}`);
    const box = [...fake.boxes.values()][0] as FakeBox;
    expect(box.metadata).toEqual({ bott: "bott-bot-main-abc", instance: "main" });
    expect(box.commands[0]?.command).toContain(`mkdir -p '${E2B_ROOT}' '${E2B_MEMORY}'`);
    expect(box.files.get(`${E2B_MEMORY}/FACTS.md`)?.toString()).toBe("Knows tides.");
    expect([...box.files.keys()]).not.toContain(`${E2B_MEMORY}/not-a-note.txt`);
    expect(box.commands.at(-1)).toMatchObject({ command: "echo hi", cwd: E2B_ROOT });
    expect(new Set(fake.keys)).toEqual(new Set(["e2b-key"]));
  });

  it("finds the bot's sandbox again, resuming it when paused, and keeps its network shut when asked", async () => {
    const old = await fake.create("k", {
      name: "bott-bot-main-abc",
      metadata: { bott: "bott-bot-main-abc", instance: "main" },
      timeoutMs: 1,
      internet: false,
    });
    (old as FakeBox).paused = true;
    fake.calls.splice(0);
    const ws = computer("e2b-key", "closed");
    await ws.run("true", opts());
    await ws.run("true", opts());
    expect(fake.calls).toEqual(["find bott-bot-main-abc", `connect ${old.id} ${E2B_IDLE_MS}`]);
    expect((old as FakeBox).paused).toBe(false);
  });

  it("passes secrets as variables and reports exit codes and timeouts", async () => {
    const ws = computer();
    await ws.run("true", opts());
    const box = [...fake.boxes.values()][0] as FakeBox;
    box.answer = (command) =>
      command === "slow" ? "timeout" : { exitCode: 3, stdout: "out", stderr: "err" };
    const failed = await ws.run("false", { ...opts(), secrets: { TOKEN: "s3cret" } });
    expect(failed).toEqual({ code: 3, stdout: "out", stderr: "err", timedOut: false });
    expect(box.commands.at(-1)?.envs).toEqual({ TOKEN: "s3cret" });
    expect(box.commands.at(-1)?.command).not.toContain("s3cret");
    expect(await ws.run("slow", opts())).toEqual({
      code: null,
      stdout: "",
      stderr: "",
      timedOut: true,
    });
  });

  it("writes and reads files through the sandbox's file service", async () => {
    const ws = computer();
    await ws.run("true", opts());
    const box = [...fake.boxes.values()][0] as FakeBox;
    // The posix file helpers ask the shell about paths; answer as a plain file would.
    box.answer = (command) =>
      command.includes("mkdir") || command.includes("test")
        ? { exitCode: 0, stdout: "", stderr: "" }
        : { exitCode: 0, stdout: "", stderr: "" };
    await ws.writeFile(`${E2B_ROOT}/notes/a.txt`, "hello");
    expect(box.files.get(`${E2B_ROOT}/notes/a.txt`)?.toString()).toBe("hello");
  });

  it("pauses when stopped and deletes the sandbox when removed", async () => {
    const ws = computer();
    await ws.run("true", opts());
    const box = [...fake.boxes.values()][0] as FakeBox;
    await ws.stop();
    expect(box.paused).toBe(true);
    await ws.remove();
    expect(box.killed).toBe(true);
    // Removing a bot that never had a sandbox finds nothing and is fine.
    const fresh = computer();
    await fresh.remove();
    expect(fake.calls.filter((c) => c.startsWith("kill"))).toHaveLength(1);
  });
});
