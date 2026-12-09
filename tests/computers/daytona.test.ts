import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { fileTools } from "../../src/agent/tools/files.ts";
import type { RunOptions, Workspace } from "../../src/agent/tools/workspace.ts";
import { textOf } from "../../src/agent/transcript.ts";
import {
  daytonaComputer,
  IDLE_MINUTES,
  SANDBOX_MEMORY,
  SANDBOX_ROOT,
} from "../../src/computers/daytona.ts";
import { SCRIPTS } from "../../src/computers/posix.ts";
import { FakeDaytona } from "../support/fakeDaytona.ts";

let fake: FakeDaytona;
let base: string;
const made: Workspace[] = [];

// The SDK loads on first use and takes seconds on a busy machine; load it once here, so each
// test measures only what it checks.
beforeAll(async () => {
  await import("@daytonaio/sdk");
}, 60_000);

beforeEach(async () => {
  fake = new FakeDaytona();
  await fake.start();
  base = mkdtempSync(join(tmpdir(), "daytona-"));
  mkdirSync(join(base, "memory"));
  writeFileSync(join(base, "memory", "FACTS.md"), "# Knowledge\nfact\n");
  writeFileSync(join(base, "memory", "notes.txt"), "not a note file");
});
afterEach(async () => {
  // Stopping lets go of each client's connections.
  await Promise.allSettled(made.splice(0).map((ws) => ws.stop()));
  await fake.close();
  rmSync(base, { recursive: true, force: true });
});

function computer(
  overrides: { apiKey?: string | (() => Promise<string | null>); network?: "open" | "closed" } = {},
) {
  const ws = daytonaComputer({
    name: "bott-bot-main-abc",
    instance: "main",
    memoryDir: join(base, "memory"),
    snapshot: "bott-snapshot",
    target: "us",
    archiveMinutes: 60,
    network: "open",
    apiKey: "test-key",
    apiUrl: fake.url,
    ...overrides,
  });
  made.push(ws);
  return ws;
}

const opts = (signal = new AbortController().signal): RunOptions => ({
  timeoutMs: 30_000,
  signal,
  env: {},
});

describe("daytona computer", () => {
  it("needs an API key before it contacts anyone", async () => {
    const saved = process.env.DAYTONA_API_KEY;
    delete process.env.DAYTONA_API_KEY;
    try {
      const ws = computer({ apiKey: "" });
      await expect(ws.run("x", opts())).rejects.toThrow(
        "DAYTONA_API_KEY is not set, so the bot's sandbox cannot be reached",
      );
      await expect(ws.remove()).rejects.toThrow(
        "DAYTONA_API_KEY is not set, so the sandbox cannot be deleted and the bot is kept",
      );
      expect(fake.seen).toEqual([]);
    } finally {
      if (saved !== undefined) process.env.DAYTONA_API_KEY = saved;
    }
  });

  it("asks the account for its own key, and says where to add one when there is none", async () => {
    const ws = computer({ apiKey: async () => null });
    await expect(ws.run("x", opts())).rejects.toThrow(
      "No Daytona key is saved for this account; add one under Settings › Bot computer, so the bot's sandbox cannot be reached",
    );
    expect(fake.seen).toEqual([]);
    let asked = 0;
    const keyed = computer({
      apiKey: async () => {
        asked += 1;
        return "account-key";
      },
    });
    await keyed.run("true", opts()).catch(() => {});
    expect(asked).toBe(1);
    expect(fake.seen.length).toBeGreaterThan(0);
  });

  it("creates a sandbox on first use, copies the notes up and runs there", async () => {
    const commands: { command: string; cwd: string | undefined }[] = [];
    fake.executor = (command, cwd) => {
      commands.push({ command, cwd });
      return { exitCode: 0, result: command.startsWith("echo") ? "hi\n" : "" };
    };
    const ws = computer();
    expect(ws.root).toBe(SANDBOX_ROOT);
    expect(ws.memoryPath).toBe(SANDBOX_MEMORY);

    expect(await ws.run("echo hi", opts())).toEqual({
      code: 0,
      stdout: "hi\n",
      stderr: "",
      timedOut: false,
    });
    const sandbox = fake.sandboxes.get("bott-bot-main-abc");
    expect(sandbox).toMatchObject({
      snapshot: "bott-snapshot",
      networkBlockAll: false,
      autoStopInterval: IDLE_MINUTES,
      autoArchiveInterval: 60,
    });
    expect(sandbox?.labels.bott).toBe("main");
    expect(commands[0]?.command).toBe(`mkdir -p '${SANDBOX_ROOT}' '${SANDBOX_MEMORY}'`);
    expect(commands.at(-1)).toEqual({ command: "echo hi", cwd: SANDBOX_ROOT });
    const files = fake.files.get(sandbox?.id as string);
    expect(files?.get(`${SANDBOX_MEMORY}/FACTS.md`)?.toString()).toBe("# Knowledge\nfact\n");
    expect(files?.has(`${SANDBOX_MEMORY}/notes.txt`)).toBe(false);
  });

  it("sends the bot's secrets as the command's environment", async () => {
    const ws = computer();
    await ws.run("env", { ...opts(), secrets: { SERVICE_TOKEN: "tok-value" } });
    const sent = fake.seen.filter((s) => s.path.endsWith("/process/execute")).at(-1);
    expect(JSON.parse(sent?.body ?? "{}")).toMatchObject({ envs: { SERVICE_TOKEN: "tok-value" } });
    expect(JSON.parse(sent?.body ?? "{}").command).not.toContain("tok-value");
  });

  it("makes a closed sandbox when the network setting is closed", async () => {
    await computer({ network: "closed" }).run("true", opts());
    expect(fake.sandboxes.get("bott-bot-main-abc")?.networkBlockAll).toBe(true);
  });

  it("opens the network of an existing sandbox when the setting is open", async () => {
    fake.add({ name: "bott-bot-main-abc", state: "started", networkBlockAll: true });
    await computer().run("true", opts());
    expect(fake.sandboxes.get("bott-bot-main-abc")?.networkBlockAll).toBe(false);
  });

  it("starts an existing sandbox instead of making another, and closes its network", async () => {
    fake.add({ name: "bott-bot-main-abc", state: "stopped", networkBlockAll: false });
    await computer({ network: "closed" }).run("true", opts());
    expect(fake.calls()).not.toContain("POST /sandbox");
    expect(fake.calls()).toContain("POST /sandbox/sb-1/start");
    expect(fake.sandboxes.get("bott-bot-main-abc")).toMatchObject({
      state: "started",
      networkBlockAll: true,
      autoArchiveInterval: 60,
    });
  });

  it("sets an existing sandbox to stop itself when idle, like a new one", async () => {
    fake.add({
      name: "bott-bot-main-abc",
      state: "started",
      networkBlockAll: false,
      autoStopInterval: 0,
    });
    await computer().run("true", opts());
    expect(fake.sandboxes.get("bott-bot-main-abc")?.autoStopInterval).toBe(IDLE_MINUTES);
  });

  it("starts again after the sandbox stopped itself while idle", async () => {
    const ws = computer();
    await ws.run("true", opts());
    (fake.sandboxes.get("bott-bot-main-abc") as { state: string }).state = "stopped";
    await ws.run("true", opts());
    expect(fake.sandboxes.get("bott-bot-main-abc")?.state).toBe("started");
    expect(fake.calls().filter((c) => c === "POST /sandbox")).toHaveLength(1);
  });

  it("gives up waiting on a command when the run is stopped", async () => {
    fake.executor = (command) =>
      command.startsWith("sleep") ? new Promise(() => {}) : { exitCode: 0, result: "" };
    const ws = computer();
    const stop = new AbortController();
    const running = ws.run("sleep 100", opts(stop.signal));
    setTimeout(() => stop.abort(), 50);
    expect(await running).toMatchObject({ code: null, timedOut: false });
  });

  it("stops keeping files, and removes the sandbox", async () => {
    const ws = computer();
    await ws.stop();
    expect(fake.seen).toEqual([]);
    await ws.run("true", opts());
    await ws.stop();
    expect(fake.sandboxes.get("bott-bot-main-abc")?.state).toBe("stopped");
    await ws.remove();
    expect(fake.sandboxes.has("bott-bot-main-abc")).toBe(false);
    await expect(ws.remove()).resolves.toBeUndefined();
  });
});

/** Splits `sh -c 'script' sh 'a' 'b'` back into the script and its arguments. */
function words(command: string): string[] {
  const quoted = String.raw`'((?:[^']|'\\'')*)'`;
  return [...command.matchAll(new RegExp(quoted, "g"))].map((m) =>
    (m[1] as string).replaceAll(String.raw`'\''`, "'"),
  );
}

describe("daytona files", () => {
  it("are confined to the workspace and travel through the file service", async () => {
    fake.executor = (command, _cwd, sandbox) => {
      if (!command.startsWith("sh -c")) return { exitCode: 0, result: "" };
      const [script, ...args] = words(command);
      const stored = fake.files.get(sandbox.id) as Map<string, Buffer>;
      if (script === SCRIPTS.tools) return { exitCode: 0, result: "" };
      if (script === SCRIPTS.probe) {
        const answer = (path: string) => {
          if (stored.has(path)) return "f";
          const folder =
            SANDBOX_ROOT.startsWith(`${path}/`) ||
            path === SANDBOX_ROOT ||
            [...stored.keys()].some((k) => k.startsWith(`${path}/`));
          return folder ? "d" : "n";
        };
        return { exitCode: 0, result: args.map((a) => `${answer(a)}\0`).join("") };
      }
      if (script === SCRIPTS.folder) return { exitCode: 0, result: "" };
      if (script === SCRIPTS.size) {
        // One stored file claims to be larger than the service is asked to hand over.
        const path = args[0] as string;
        const size = path.endsWith("big.bin") ? 70_000_000 : (stored.get(path)?.length ?? 0);
        return { exitCode: 0, result: `${size} 1800000000\n` };
      }
      return { exitCode: 1, result: "unexpected script" };
    };
    const tools = fileTools(computer());
    const run = (name: string, input: unknown) =>
      (tools.find((t) => t.name === name) as (typeof tools)[number]).run(input, {
        signal: new AbortController().signal,
      });

    const wrote = await run("Write", { path: "notes/a.txt", content: "hello\nthere\n" });
    expect(wrote.isError).toBeUndefined();
    const sandbox = fake.sandboxes.get("bott-bot-main-abc") as { id: string };
    const stored = fake.files.get(sandbox.id);
    expect(stored?.get(`${SANDBOX_ROOT}/notes/a.txt`)?.toString()).toBe("hello\nthere\n");

    expect(textOf((await run("Read", { path: "notes/a.txt" })).content)).toBe("1\thello\n2\tthere");
    const outside = await run("Read", { path: "../../../etc/passwd" });
    expect(textOf(outside.content)).toBe("Path is outside the workspace: ../../../etc/passwd");
    const missing = await run("Read", { path: "nope.txt" });
    expect(textOf(missing.content)).toBe(
      `Cannot read nope.txt: ${SANDBOX_ROOT}/nope.txt does not exist`,
    );
    const folder = await run("Read", { path: "notes" });
    expect(textOf(folder.content)).toBe(`Cannot read notes: ${SANDBOX_ROOT}/notes is not a file`);

    stored?.set(`${SANDBOX_ROOT}/big.bin`, Buffer.from("x"));
    const seen = fake.calls().length;
    const big = await run("Read", { path: "big.bin" });
    expect(textOf(big.content)).toBe(
      `Cannot read big.bin: ${SANDBOX_ROOT}/big.bin is over 64 MB, more than a file read takes`,
    );
    expect(
      fake
        .calls()
        .slice(seen)
        .some((c) => c.includes("/files/bulk-download")),
    ).toBe(false);
  });
});
