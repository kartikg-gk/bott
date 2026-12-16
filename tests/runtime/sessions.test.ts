import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WARM_SECONDS } from "../../src/agent/providers/caching.ts";
import type {
  ModelProvider,
  ProviderRequest,
  StreamEvent,
} from "../../src/agent/providers/types.ts";
import { RECAP_NOTE } from "../../src/agent/recap.ts";
import type { SessionEvent } from "../../src/agent/session.ts";
import { THINKING_BUDGETS } from "../../src/agent/thinking.ts";
import type { Workspace } from "../../src/agent/tools/workspace.ts";
import { emptyUsage, textOf } from "../../src/agent/transcript.ts";
import { type Bot, botRoot } from "../../src/bots/bots.ts";
import { rememberSession, savedSession } from "../../src/bots/profiles.ts";
import { SANDBOX_ROOT } from "../../src/computers/daytona.ts";
import { E2B_ROOT } from "../../src/computers/e2b.ts";
import { makeComputer } from "../../src/computers/index.ts";
import type { ComputerKey } from "../../src/computers/keys.ts";
import { computerSettings } from "../../src/computers/settings.ts";
import type { Database } from "../../src/db/database.ts";
import { Lease } from "../../src/db/leases.ts";
import { type RuntimeConfig, SessionManager } from "../../src/runtime/sessions.ts";
import { Store } from "../../src/store/store.ts";
import { type Backend, backends, database } from "../support/fakeD1.ts";

function reply(text: string): StreamEvent[] {
  return [
    { type: "start", model: "m" },
    { type: "text_delta", text },
    {
      type: "end",
      entry: {
        role: "assistant",
        content: [{ type: "text", text }],
        model: "m",
        usage: emptyUsage(),
        stop: "end",
      },
    },
  ];
}

/** Answers every call with the next scripted text and keeps who asked. */
function scripted(...texts: string[]) {
  const requests: { bot: string; req: ProviderRequest }[] = [];
  const factory = (bot: Bot): ModelProvider => ({
    id: "fake",
    async *stream(req) {
      requests.push({ bot: bot.name, req });
      const text = texts.shift();
      if (text === undefined) throw new Error("no scripted reply left");
      yield* reply(text);
    },
  });
  return { factory, requests };
}

const said = (req: ProviderRequest) => req.messages.map((m) => textOf(m.content));

describe.each(backends)("%s backend", (kind: Backend) => {
  const open: Database[] = [];
  const folders: string[] = [];
  const managers: SessionManager[] = [];
  let now = 1_800_000_000;
  afterEach(async () => {
    await Promise.all(managers.splice(0).map((m) => m.close()));
    await Promise.all(open.splice(0).map((db) => db.close()));
    for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
  });

  async function setup(hosted = false, extra: Partial<RuntimeConfig> = {}) {
    const { db } = database(kind);
    open.push(db);
    now = 1_800_000_000;
    const store = await Store.open(db, "main", { clock: () => now });
    const root = mkdtempSync(join(tmpdir(), "sessions-"));
    folders.push(root);
    const config: RuntimeConfig = {
      stateDir: join(root, "state"),
      projectDir: join(root, "project"),
      sessionsDir: hosted ? null : join(root, "sessions"),
      policy: "auto",
      model: "m",
      idleSeconds: 60,
      ...extra,
    };
    const manager = (factory: (bot: Bot) => ModelProvider) => {
      const made = new SessionManager(config, store, factory);
      managers.push(made);
      return made;
    };
    return { store, config, manager };
  }

  function writeNotes(stateDir: string, bot: Pick<Bot, "id">, note: string, skill: string) {
    const memory = join(botRoot(stateDir, bot), "memory");
    mkdirSync(memory, { recursive: true });
    writeFileSync(join(memory, "HOW-I-WORK.md"), `# Preferences\n${note}\n`);
    const folder = join(botRoot(stateDir, bot), "skills", skill);
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, "SKILL.md"),
      `---\nname: ${skill}\ndescription: How to ${skill}\n---\nSteps for ${skill}.\n`,
    );
  }

  it("a route gets one session and reuses it", async () => {
    const { store, config, manager } = await setup();
    const { factory, requests } = scripted("hello", "again");
    const sessions = manager(factory);
    const route = await store.conversation(1, 1);
    const first = await sessions.sessionFor(route);
    expect(await sessions.sessionFor(route)).toBe(first);

    const answer = await sessions.prompt(route, "hi");
    expect(answer).toEqual({ text: "hello", outcome: "completed" });
    const kept = await store.getRoute(route.id);
    expect(kept?.session).toBeTruthy();
    expect(kept?.sessionFile).toBe(join(config.sessionsDir as string, `${kept?.session}.jsonl`));
    expect(existsSync(kept?.sessionFile as string)).toBe(true);
    expect((await store.saved(kept?.session as string))?.sessionFile).toBe(kept?.sessionFile);

    expect(await sessions.sessionFor(route)).toBe(first);
    const events: string[] = [];
    await sessions.prompt(route, "more", { onEvent: (e) => events.push(e.type) });
    expect(events).toContain("message_update");
    expect(events.at(-1)).toBe("agent_settled");
    expect(said(requests[1]?.req as ProviderRequest)).toEqual(["hi", "hello", "more"]);
    expect((await sessions.state(route)).sessionId).toBe(kept?.session);
  });

  it("a session reloads its transcript after the manager restarts", async () => {
    const { store, manager } = await setup();
    const { factory, requests } = scripted("first answer", "second answer");
    const before = manager(factory);
    const route = await store.conversation(1, 1);
    await before.prompt(route, "remember this");
    const session = (await store.getRoute(route.id))?.session;
    await before.close();

    const after = manager(factory);
    expect(await after.prompt(route, "what did I say?")).toEqual({
      text: "second answer",
      outcome: "completed",
    });
    expect((await store.getRoute(route.id))?.session).toBe(session);
    expect(said(requests[1]?.req as ProviderRequest)).toEqual([
      "remember this",
      "first answer",
      "what did I say?",
    ]);
  });

  it("the chief and another bot see their own notes and skills", async () => {
    const { store, config, manager } = await setup();
    const chief = (await store.bot((await store.chief()).id)) as Bot;
    const writer = await store.createBot({ name: "Writer", role: "Drafts text" });
    writeNotes(config.stateDir, chief, "Likes tea", "brew");
    writeNotes(config.stateDir, writer, "Likes coffee", "draft");
    await store.setPlugin(writer.id, "gmail", true);
    const { factory, requests } = scripted("from chief", "from writer");
    const sessions = manager(factory);

    const mine = await store.conversation(1, 1);
    const theirs = await store.switchBot(await store.conversation(2, 2), writer.id);
    await sessions.prompt(mine, "hello chief");
    await sessions.prompt(theirs, "hello writer");

    const [asChief, asWriter] = requests.map((r) => r);
    expect(asChief?.bot).toBe(chief.name);
    expect(asChief?.req.system).toContain("You are Chief of Staff");
    expect(asChief?.req.system).toContain("Likes tea");
    expect(asChief?.req.system).toContain("- brew: How to brew");
    expect(asChief?.req.system).not.toContain("Likes coffee");
    expect(asChief?.req.system).not.toContain("- draft: How to draft");
    expect(asChief?.req.system).toContain("- skill-authoring: ");
    expect(asWriter?.bot).toBe("Writer");
    expect(asWriter?.req.system).toContain("You are Writer. Purpose: Drafts text");
    expect(asWriter?.req.system).toContain("Likes coffee");
    expect(asWriter?.req.system).toContain("- draft: How to draft");
    expect(asWriter?.req.system).toContain("gmail");
    expect(asWriter?.req.system).not.toContain("Likes tea");
    expect(asWriter?.req.tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(["Read", "Bash", "load_skill"]),
    );
    expect(existsSync(join(botRoot(config.stateDir, writer), "workspace"))).toBe(true);
  });

  it("gives a bot no computer tools until its account saves a Daytona key", async () => {
    const { store, manager } = await setup(true, {
      computer: computerSettings({ executor: "daytona" }),
    });
    const { factory, requests } = scripted("no computer yet", "now with one");
    const sessions = manager(factory);
    let key: ComputerKey | null = null;
    sessions.computerKey = async () => key;
    const route = await store.conversation(1, 1);
    await sessions.prompt(route, "list files");
    const before = requests[0]?.req;
    const names = before?.tools.map((t) => t.name) ?? [];
    expect(names).not.toContain("Bash");
    expect(names).not.toContain("Read");
    expect(before?.system).toContain("Settings › Bot computer");

    // A bot without a computer can still be deleted; there is no sandbox to remove.
    const helper = await store.createBot({ name: "Helper", role: "r", temporary: true });
    expect(await sessions.removeBot(helper.id)).toBe(true);

    key = { provider: "daytona", key: "account-daytona-key" };
    await sessions.prompt(route, "list files again");
    const after = requests[1]?.req;
    expect(after?.tools.map((t) => t.name)).toEqual(expect.arrayContaining(["Bash", "Read"]));
    expect(after?.system).not.toContain("Settings › Bot computer");
  });

  it("gives bots the computer service their account's key is for, and follows a change", async () => {
    const { store, config } = await setup(true, {
      computer: computerSettings({ executor: "daytona" }),
    });
    const { factory } = scripted("one", "two");
    const made: string[] = [];
    const sessions = new SessionManager(config, store, factory, (settings, place) => {
      made.push(settings.executor);
      return makeComputer(settings, place);
    });
    managers.push(sessions);
    let key: ComputerKey | null = { provider: "e2b", key: "account-e2b-key" };
    sessions.computerKey = async () => key;
    const route = await store.conversation(1, 1);
    await sessions.prompt(route, "first");
    expect(made).toEqual(["e2b"]);
    expect(sessions.workspaceFor({ ...(await store.chief()), chief: true }).root).toBe(E2B_ROOT);

    key = { provider: "daytona", key: "account-daytona-key" };
    await sessions.prompt(route, "second");
    expect(made.at(-1)).toBe("daytona");
    expect(sessions.workspaceFor({ ...(await store.chief()), chief: true }).root).toBe(
      SANDBOX_ROOT,
    );
  });

  it("hands each whole turn to the account's subscription plan on the bot's computer", async () => {
    const { store, config } = await setup(false, {
      computer: computerSettings({ executor: "docker" }),
    });
    const { factory, requests } = scripted();
    const commands: string[] = [];
    const files = new Map<string, string>();
    const report = [
      JSON.stringify({ type: "thread.started", thread_id: "01a27aba-af1a-7dc2-a593-f228de501770" }),
      JSON.stringify({
        type: "item.completed",
        item: { type: "command_execution", command: "npm test", exit_code: 0 },
      }),
      JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: "All green." },
      }),
    ].join("\n");
    const ws = {
      root: "/workspace",
      realpath: async (given: string) => `/workspace/${given}`,
      readFile: async (path: string) => Buffer.from(files.get(path) ?? ""),
      writeFile: async (path: string, data: string | Buffer) => {
        files.set(path, String(data));
      },
      run: async (command: string) => {
        commands.push(command);
        return { code: 0, stdout: report, stderr: "", timedOut: false };
      },
      stop: async () => {},
      remove: async () => {},
    } as unknown as Workspace;
    const sessions = new SessionManager(config, store, factory, () => ws);
    managers.push(sessions);
    sessions.plan = async () => ({ plan: "codex-plan", model: null });
    const route = await store.conversation(1, 1);
    const events: SessionEvent[] = [];
    const answer = await sessions.prompt(route, "run the tests", {
      onEvent: (e) => events.push(e),
    });
    expect(answer).toEqual({
      text: "All green.",
      outcome: "completed",
      details: { steps: [{ tool: "Codex: command", failed: false }], approvals: [] },
    });
    expect(requests).toHaveLength(0);
    expect(commands[0]).toContain("codex exec --json");
    expect(files.get("/workspace/.bott/plan-task.md")).toBe("run the tests");
    expect(events.map((e) => e.type)).toEqual([
      "notice",
      "tool_execution_start",
      "tool_execution_end",
      "message_end",
    ]);

    await sessions.prompt(route, "again");
    expect(commands[1]).toContain("codex exec resume 01a27aba-af1a-7dc2-a593-f228de501770");
  });

  it("keeps runs nobody watches and other computers off a subscription plan", async () => {
    const { store, config } = await setup();
    const { factory } = scripted();
    const sessions = new SessionManager(config, store, factory);
    managers.push(sessions);
    sessions.plan = async () => ({ plan: "claude-plan", model: null });
    const route = await store.conversation(1, 1);
    const answer = await sessions.prompt(route, "hi");
    expect(answer.outcome).toBe("failed");
    expect(answer.text).toContain("runs only on Docker computers");

    const scheduled = await sessions.background(route, await store.chief(), "nightly", {
      readOnly: false,
      signal: new AbortController().signal,
      unattended: true,
    });
    expect(scheduled.outcome).toBe("failed");
    expect(scheduled.text).toContain("works only while you are in a conversation");
  });

  it("switching bot gives the route that bot's session", async () => {
    const { store, manager } = await setup();
    const writer = await store.createBot({ name: "Writer", role: "Drafts text" });
    const { factory, requests } = scripted("chief one", "writer one", "chief two");
    const sessions = manager(factory);
    const route = await store.conversation(1, 1);
    await sessions.prompt(route, "to chief");
    const chiefSession = (await store.getRoute(route.id))?.session;

    const switched = await sessions.switchBot(route, writer);
    expect(switched.bot).toBe(writer.id);
    expect(switched.session).toBeNull();
    await sessions.prompt(route, "to writer");
    expect(requests[1]?.bot).toBe("Writer");
    expect(said(requests[1]?.req as ProviderRequest)).toEqual(["to writer"]);
    expect((await store.getRoute(route.id))?.session).not.toBe(chiefSession);

    await sessions.switchBot(route, await store.chief());
    expect((await store.getRoute(route.id))?.session).toBe(chiefSession);
    await sessions.prompt(route, "back again");
    expect(requests[2]?.bot).toBe("Chief of Staff");
    expect(said(requests[2]?.req as ProviderRequest)).toEqual([
      "to chief",
      "chief one",
      "back again",
    ]);
  });

  it("delegate runs on the other bot and returns its answer", async () => {
    const { store, manager } = await setup();
    const writer = await store.createBot({ name: "Writer", role: "Drafts text" });
    const { factory, requests } = scripted("draft ready", "second draft");
    const sessions = manager(factory);
    const route = await store.conversation(1, 1);

    expect(await sessions.delegate(route, writer, "draft a note")).toBe("draft ready");
    expect(requests[0]?.bot).toBe("Writer");
    expect(requests[0]?.req.system).toContain("You are Writer.");
    const file = await savedSession(store, writer.id);
    expect(file && existsSync(file)).toBe(true);
    expect((await store.getRoute(route.id))?.session).toBeNull();

    expect(await sessions.delegate(route, writer, "once more")).toBe("second draft");
    expect(said(requests[1]?.req as ProviderRequest)).toEqual([
      "draft a note",
      "draft ready",
      "once more",
    ]);
    await expect(sessions.delegate(route, await store.chief(), "loop")).rejects.toThrow(
      /cannot delegate back/,
    );
  });

  it("a bot hold that cannot be released keeps the run's outcome", async () => {
    const { store, manager } = await setup();
    const writer = await store.createBot({ name: "Writer", role: "Drafts text" });
    const sessions = manager(scripted("hello", "draft ready", "again").factory);
    const route = await store.conversation(1, 1);
    const release = vi
      .spyOn(Lease.prototype, "release")
      .mockRejectedValue(new Error("network went away"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await sessions.prompt(route, "hi")).toEqual({ text: "hello", outcome: "completed" });
      expect(await sessions.delegate(route, writer, "draft a note")).toBe("draft ready");
      expect(release).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledTimes(2);
      expect(sessions.isBusy(writer.id)).toBe(false);
      expect(sessions.isBusy((await store.chief()).id)).toBe(false);
    } finally {
      release.mockRestore();
      warn.mockRestore();
    }
    // The hold left in the database runs out by itself.
    now += 61;
    expect(await sessions.prompt(route, "more")).toEqual({ text: "again", outcome: "completed" });
  });

  it("the bot lock is released after an approval expires", async () => {
    const { store, config, manager } = await setup();
    config.policy = "ask";
    config.approvalSeconds = 1;
    const writer = await store.createBot({ name: "Writer", role: "Drafts text" });
    const write: StreamEvent[] = [
      { type: "start", model: "m" },
      {
        type: "end",
        entry: {
          role: "assistant",
          content: [
            { type: "call", id: "c1", name: "Write", input: { path: "a.txt", content: "x" } },
          ],
          model: "m",
          usage: emptyUsage(),
          stop: "end",
        },
      },
    ];
    const turns = [write, reply("could not write"), reply("second task done")];
    const sessions = manager(() => ({
      id: "fake",
      async *stream() {
        const next = turns.shift();
        if (!next) throw new Error("no scripted reply left");
        yield* next;
      },
    }));
    const route = await store.conversation(1, 1);
    // Nobody answers the approval while the store clock moves on.
    const ticking = setInterval(() => {
      now += 1;
    }, 50);
    try {
      expect(await sessions.delegate(route, writer, "write a note")).toBe("could not write");
    } finally {
      clearInterval(ticking);
    }
    expect(existsSync(join(sessions.workspaceFor(writer).root, "a.txt"))).toBe(false);
    expect(sessions.isBusy(writer.id)).toBe(false);
    expect(await sessions.delegate(route, writer, "something else")).toBe("second task done");
  });

  it("writing a skill or note file asks the person, even under auto", async () => {
    const { store, config, manager } = await setup();
    config.approvalSeconds = 1;
    const chief = (await store.bot((await store.chief()).id)) as Bot;
    const write: StreamEvent[] = [
      { type: "start", model: "m" },
      {
        type: "end",
        entry: {
          role: "assistant",
          content: [
            {
              type: "call",
              id: "c1",
              name: "Write",
              input: { path: "tools/SKILL.md", content: "x" },
            },
          ],
          model: "m",
          usage: emptyUsage(),
          stop: "end",
        },
      },
    ];
    const turns = [write, reply("left it")];
    const sessions = manager(() => ({
      id: "fake",
      async *stream() {
        const next = turns.shift();
        if (!next) throw new Error("no scripted reply left");
        yield* next;
      },
    }));
    const route = await store.conversation(1, 1);
    const asked: string[] = [];
    const ticking = setInterval(() => {
      now += 1;
    }, 50);
    try {
      await sessions.prompt(route, "save a skill", {
        onEvent: (e) => {
          if (e.type === "approval_requested") asked.push(e.tool);
        },
      });
    } finally {
      clearInterval(ticking);
    }
    expect(asked).toEqual(["Write"]);
    expect(existsSync(join(sessions.workspaceFor(chief).root, "tools", "SKILL.md"))).toBe(false);
  });

  it("a conversation's own thinking level wins over the server's", async () => {
    const { store, config, manager } = await setup();
    config.thinking = "low";
    const { factory, requests } = scripted("one", "two");
    const sessions = manager(factory);
    const first = await store.conversation(1, 1);
    await sessions.prompt(first, "hi");
    const second = await store.conversation(2, 2);
    await store.persistRoute(second, { thinking: "max" });
    await sessions.prompt(second, "hi");
    expect(requests.map((r) => r.req.thinking)).toEqual([
      { budgetTokens: THINKING_BUDGETS.low },
      { budgetTokens: THINKING_BUDGETS.max },
    ]);
  });

  it("BOTT_IDLE_SECONDS sets how long a conversation keeps its session", async () => {
    const { store, manager } = await setup(true);
    const { factory, requests } = scripted("noted", "still here", "again");
    const sessions = manager(factory);
    const route = await store.conversation(1, 1);
    await sessions.prompt(route, "keep this");
    const first = await sessions.sessionFor(route);
    const firstId = (await store.getRoute(route.id))?.session;
    expect((await store.getRoute(route.id))?.sessionFile).toBeNull();

    now += 30;
    sessions.sweep();
    expect(await sessions.sessionFor(route)).toBe(first);

    now += 61;
    sessions.sweep();
    const second = await sessions.sessionFor(route);
    expect(second).not.toBe(first);
    await sessions.prompt(route, "and now?");
    const kept = await store.getRoute(route.id);
    expect(kept?.session).not.toBe(firstId);
    expect(said(requests[1]?.req as ProviderRequest)).toEqual([
      `${RECAP_NOTE}keep this`,
      "noted",
      "and now?",
    ]);
    // The recapped session goes on as one session while it is in use.
    now += 30;
    await sessions.prompt(route, "more");
    expect((await store.getRoute(route.id))?.session).toBe(kept?.session);
  });

  it("without BOTT_IDLE_SECONDS a session lasts while the provider's cache is warm", async () => {
    const { store, manager } = await setup(true, { idleSeconds: undefined });
    const { factory, requests } = scripted("one", "two", "three");
    const sessions = manager(factory);
    const route = await store.conversation(1, 1);
    await sessions.prompt(route, "first");
    const id = (await store.getRoute(route.id))?.session;

    now += WARM_SECONDS - 10;
    sessions.sweep();
    await sessions.prompt(route, "second");
    expect((await store.getRoute(route.id))?.session).toBe(id);
    expect(said(requests[1]?.req as ProviderRequest)).toEqual(["first", "one", "second"]);

    now += WARM_SECONDS + 1;
    sessions.sweep();
    await sessions.prompt(route, "third");
    expect((await store.getRoute(route.id))?.session).not.toBe(id);
    expect(said(requests[2]?.req as ProviderRequest)).toEqual([
      `${RECAP_NOTE}first`,
      "one",
      "second",
      "two",
      "third",
    ]);
  });

  it("a cold conversation starts a recapped session file and keeps the old one", async () => {
    const { store, manager } = await setup(false, { idleSeconds: undefined });
    const { factory, requests } = scripted("noted", "back again");
    const route = await store.conversation(1, 1);
    await manager(factory).prompt(route, "remember the plan");
    const before = await store.getRoute(route.id);
    const oldText = readFileSync(before?.sessionFile as string, "utf8");

    // A restarted server has no session loaded; when the route was last used still counts.
    now += WARM_SECONDS + 5;
    const restarted = manager(factory);
    await restarted.prompt(route, "what was it?");
    const after = await store.getRoute(route.id);
    expect(after?.session).not.toBe(before?.session);
    expect(after?.sessionFile).not.toBe(before?.sessionFile);
    expect(readFileSync(before?.sessionFile as string, "utf8")).toBe(oldText);
    expect(readFileSync(after?.sessionFile as string, "utf8")).toContain("remember the plan");
    expect(said(requests[1]?.req as ProviderRequest)).toEqual([
      `${RECAP_NOTE}remember the plan`,
      "noted",
      "what was it?",
    ]);
    expect((await store.saved(after?.session as string))?.sessionFile).toBe(after?.sessionFile);
  });

  it("a restarted server picks up a warm conversation where it was", async () => {
    const { store, manager } = await setup(false, { idleSeconds: undefined });
    const { factory, requests } = scripted("noted", "still on it");
    const route = await store.conversation(1, 1);
    await manager(factory).prompt(route, "start");
    const before = await store.getRoute(route.id);
    now += 60;
    await manager(factory).prompt(route, "go on");
    expect((await store.getRoute(route.id))?.session).toBe(before?.session);
    expect(said(requests[1]?.req as ProviderRequest)).toEqual(["start", "noted", "go on"]);
  });

  it("turns of one conversation send the same system text, tools and cache key", async () => {
    const { store, manager } = await setup(false, { idleSeconds: undefined });
    const { factory, requests } = scripted("a", "b", "c");
    const sessions = manager(factory);
    const route = await store.conversation(1, 1);
    await sessions.prompt(route, "one");
    now += 10;
    await sessions.prompt(route, "two");
    now += WARM_SECONDS + 1;
    await sessions.prompt(route, "three");
    const [first, second, third] = requests.map((r) => r.req);
    expect(second?.system).toBe(first?.system);
    expect(second?.tools.map((t) => t.name)).toEqual(first?.tools.map((t) => t.name));
    expect(second?.messages.slice(0, first?.messages.length)).toEqual(first?.messages);
    // A new session for the same conversation keeps the key, so the provider can reuse
    // what it cached for the system text and tools.
    expect(first?.cacheKey).toBeTruthy();
    expect(second?.cacheKey).toBe(first?.cacheKey);
    expect(third?.cacheKey).toBe(first?.cacheKey);
    expect(third?.system).toBe(first?.system);
  });

  const EARLIER =
    '{"type":"session","version":3,"id":"old"}\n{"type":"message","message":{"role":"user","content":"hi"}}\n';

  function earlierFile(dir: string, id: string): string {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${id}.jsonl`);
    writeFileSync(file, EARLIER);
    return file;
  }

  it("an earlier-format session file is left untouched and a new session starts", async () => {
    const { store, config, manager } = await setup();
    const { factory, requests } = scripted("fresh start");
    const sessions = manager(factory);
    const old = earlierFile(config.sessionsDir as string, "old");
    const route = await store.persistRoute(await store.conversation(1, 1), {
      session: "old",
      sessionFile: old,
    });

    expect(await sessions.prompt(route, "hello")).toEqual({
      text: "fresh start",
      outcome: "completed",
    });
    expect(said(requests[0]?.req as ProviderRequest)).toEqual(["hello"]);
    expect(readFileSync(old, "utf8")).toBe(EARLIER);
    const now = await store.getRoute(route.id);
    expect(now?.session).not.toBe("old");
    expect(now?.sessionFile).toBe(join(config.sessionsDir as string, `${now?.session}.jsonl`));
    expect((await store.saved(now?.session as string))?.sessionFile).toBe(now?.sessionFile);
    expect((await store.saved("old"))?.sessionFile).toBe(old);
  });

  it("delegating to a bot with an earlier saved session starts a new one", async () => {
    const { store, config, manager } = await setup();
    const writer = await store.createBot({ name: "Writer", role: "Drafts text" });
    const old = earlierFile(config.sessionsDir as string, "writer-old");
    await rememberSession(store, writer.id, { sessionFile: old });
    const { factory, requests } = scripted("done");
    const sessions = manager(factory);
    const route = await store.conversation(1, 1);

    expect(await sessions.delegate(route, writer, "tidy up")).toBe("done");
    expect(said(requests[0]?.req as ProviderRequest)).toEqual(["tidy up"]);
    expect(readFileSync(old, "utf8")).toBe(EARLIER);
    const saved = await savedSession(store, writer.id);
    expect(saved).not.toBe(old);
    expect(saved && existsSync(saved)).toBe(true);
  });

  it("fresh keeps an earlier-format file", async () => {
    const { store, config, manager } = await setup();
    const sessions = manager(scripted().factory);
    const old = earlierFile(config.sessionsDir as string, "old");
    const route = await store.persistRoute(await store.conversation(1, 1), {
      session: "old",
      sessionFile: old,
    });

    const cleared = await sessions.fresh(route);
    expect(cleared).toMatchObject({ session: null, sessionFile: null });
    expect(readFileSync(old, "utf8")).toBe(EARLIER);
  });
});
