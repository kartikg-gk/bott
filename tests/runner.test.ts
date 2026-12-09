import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelProvider, StreamEvent } from "../src/agent/providers/types.ts";
import { emptyUsage } from "../src/agent/transcript.ts";
import type { Bot } from "../src/bots/bots.ts";
import type { Database } from "../src/db/database.ts";
import { Lease } from "../src/db/leases.ts";
import { runRunner, runRunners } from "../src/runner.ts";
import { Dispatcher } from "../src/runtime/dispatcher.ts";
import { type RuntimeConfig, SessionManager } from "../src/runtime/sessions.ts";
import { receiveWakeup, wakeupHistory } from "../src/schedule/wakeups.ts";
import { PEOPLE_WAIT_SECONDS } from "../src/store/inbox.ts";
import { MISSED_GRACE, Store } from "../src/store/store.ts";
import { type Backend, backends, database } from "./support/fakeD1.ts";
import { MemorySink } from "./support/memorySink.ts";

const NOW = 1_800_000_000;
const HOUR = 3600;
/** A scripted reply that waits until the run is stopped. */
const HANG = "\u0000hang";
/** A scripted reply that fails the model call. */
const FAIL = "\u0000fail";
/** A scripted reply that answers "held" once the test lets it, or fails when stopped first. */
const HOLD = "\u0000hold";
/** A scripted reply that asks to write a file. */
const WRITE = "\u0000write";
const POLL = 0.005;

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

async function until(check: () => Promise<boolean> | boolean): Promise<void> {
  for (let i = 0; i < 2000; i++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("timed out waiting");
}

describe.each(backends)("%s backend", (kind: Backend) => {
  const open: Database[] = [];
  const folders: string[] = [];
  const managers: SessionManager[] = [];
  const stops: AbortController[] = [];
  afterEach(async () => {
    for (const stop of stops.splice(0)) stop.abort();
    await Promise.all(managers.splice(0).map((m) => m.close()));
    await Promise.all(open.splice(0).map((db) => db.close()));
    for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
  });

  /** A store and session manager on `db` whose clock reads `clock`. */
  async function side(
    db: Database,
    clock: () => number,
    texts: string[],
    settings: Partial<RuntimeConfig> = {},
  ) {
    const store = await Store.open(db, "main", { clock });
    const root = mkdtempSync(join(tmpdir(), "runner-"));
    folders.push(root);
    const config: RuntimeConfig = {
      stateDir: join(root, "state"),
      projectDir: join(root, "project"),
      sessionsDir: join(root, "sessions"),
      policy: "auto",
      model: "m",
      idleSeconds: 60,
      ...settings,
    };
    const prompts: string[] = [];
    let started: () => void = () => {};
    let letGo: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    const factory = (): ModelProvider => ({
      id: "fake",
      async *stream(req) {
        const last = req.messages.at(-1);
        prompts.push(JSON.stringify(last?.content ?? ""));
        const next = texts.shift();
        if (next === undefined) throw new Error("no scripted reply left");
        if (next === FAIL) throw new Error("the model is down");
        if (next === HANG) {
          started();
          await new Promise<void>((resolve) => {
            if (req.signal.aborted) resolve();
            req.signal.addEventListener("abort", () => resolve(), { once: true });
          });
          yield { type: "error", message: "aborted" };
          return;
        }
        if (next === HOLD) {
          started();
          const stopped = new Promise<boolean>((resolve) => {
            if (req.signal.aborted) resolve(true);
            req.signal.addEventListener("abort", () => resolve(true), { once: true });
          });
          if (await Promise.race([stopped, held.then(() => false)])) {
            yield { type: "error", message: "aborted" };
            return;
          }
          yield* reply("held");
          return;
        }
        if (next === WRITE) {
          yield { type: "start", model: "m" };
          yield {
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
          };
          return;
        }
        yield* reply(next);
      },
    });
    const sessions = new SessionManager(config, store, factory);
    managers.push(sessions);
    const sink = new MemorySink();
    const hung = () =>
      new Promise<void>((resolve) => {
        started = resolve;
      });
    return { store, sessions, sink, prompts, hung, letGo: () => letGo() };
  }

  async function setup(texts: string[] = [], settings: Partial<RuntimeConfig> = {}) {
    const { db } = database(kind);
    open.push(db);
    let now = NOW;
    const parts = await side(db, () => now, texts, settings);
    const chief = await parts.store.chief();
    const addJob = (over: Partial<Parameters<Store["addJob"]>[0]> = {}) =>
      parts.store.addJob({
        chat: 1,
        user: 1,
        actor: 1,
        thread: 0,
        bot: chief.id,
        task: "check the build",
        spec: `every:${HOUR}`,
        first: now - 1,
        ...over,
      });
    const once = () =>
      runRunner({ ...parts, instance: "main", once: true, poll: POLL, owner: "runner-a" });
    const loop = (graceMs?: number) => {
      const stop = new AbortController();
      stops.push(stop);
      const done = runRunner({
        ...parts,
        instance: "main",
        poll: POLL,
        owner: "runner-a",
        signal: stop.signal,
        ...(graceMs === undefined ? {} : { graceMs }),
      });
      return { stop, done };
    };
    return {
      db,
      ...parts,
      chief,
      addJob,
      once,
      loop,
      clock: { set: (t: number) => (now = t), get: () => now },
    };
  }

  it("second runner refused", async () => {
    const { db, store, once, loop } = await setup();
    const first = loop();
    await until(async () => (await db.query("SELECT 1 FROM scheduler_leases")).length > 0);
    await expect(once()).rejects.toThrow(
      "Another runner holds this instance; stop it or wait for its hold to run out",
    );
    first.stop.abort();
    await first.done;
    expect(await db.query("SELECT * FROM leases")).toEqual([]);
    expect(await db.query("SELECT * FROM scheduler_leases")).toEqual([]);
    // With the first one gone, another may start.
    await once();
    expect((await store.jobs()).length).toBe(0);
  });

  it("runner takes over after the lease expires and interrupts the dead runner's job", async () => {
    const { db, store, sink, addJob, loop, hung } = await setup([HANG]);
    const id = await addJob();
    const waiting = hung();
    const dead = loop();
    await waiting;
    expect(await store.job(id)).toMatchObject({ running: true, nextRun: NOW + HOUR });

    // A second process whose clock has moved past the first runner's lease.
    let later = NOW + 30;
    const other = await side(db, () => later, []);
    const run = () =>
      runRunner({ ...other, instance: "main", once: true, poll: POLL, owner: "runner-b" });
    await expect(run()).rejects.toThrow(
      "Another runner holds this instance; stop it or wait for its hold to run out",
    );
    later = NOW + 61;
    await run();
    expect(await store.job(id)).toMatchObject({
      running: false,
      lastStatus: "interrupted",
      status: "active",
      nextRun: NOW + HOUR,
    });

    // The first runner finds its lease gone, stops its run and changes nothing.
    await expect(dead.done).rejects.toThrow(
      "Another runner took this instance over after this one's hold ran out",
    );
    expect(await store.job(id)).toMatchObject({ running: false, lastStatus: "interrupted" });
    expect(sink.texts()).toEqual([]);
    expect(other.sink.texts()).toEqual([]);
  });

  it("a due job runs once, is delivered and moves to its next run", async () => {
    const { db, store, sink, chief, addJob, once, prompts } = await setup(["all green"]);
    const id = await addJob();
    await once();
    expect(sink.texts()).toEqual([`Job #${id} (${chief.name}), completed:\nall green`]);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("check the build");
    expect(await store.job(id)).toMatchObject({
      status: "active",
      running: false,
      lastStatus: "completed",
      lastAnswer: "all green",
      lastRun: NOW,
      nextRun: NOW + HOUR,
    });
    const logged = await db.query("SELECT text,direction FROM messages");
    expect(logged).toContainEqual({
      text: `Job #${id} (${chief.name}), completed:\nall green`,
      direction: "outbound",
    });
    // Not due again yet.
    await once();
    expect(sink.texts()).toHaveLength(1);
    expect(prompts).toHaveLength(1);
  });

  it("a person's message waiting for the bot goes before its due job", async () => {
    const { db, store, addJob, once, prompts } = await setup(["checked"]);
    const id = await addJob();
    // The same conversation the job reports to, on the same bot.
    const message = await store.admitWeb(1, 1, "are you there?");
    await once();
    expect(await store.job(id)).toMatchObject({ running: false, lastRun: null, nextRun: NOW - 1 });
    expect(prompts).toEqual([]);

    // Once the message has run, the job goes.
    await db.run("UPDATE inbox SET status='completed' WHERE id=?", [message.id]);
    await once();
    expect(await store.job(id)).toMatchObject({ lastStatus: "completed", lastRun: NOW });
  });

  it("a message nobody has started for a long time does not hold a job back", async () => {
    const { store, addJob, once, clock } = await setup(["checked"]);
    const id = await addJob();
    await store.admitWeb(1, 1, "are you there?");
    clock.set(NOW + PEOPLE_WAIT_SECONDS + 1);
    await once();
    expect(await store.job(id)).toMatchObject({ lastStatus: "completed" });
  });

  it("a report or a message to another bot does not hold a job back", async () => {
    const { store, chief, addJob, once } = await setup(["checked"]);
    const id = await addJob();
    const writer = await store.createBot({ name: "Writer", role: "Writes." });
    await store.switchBot(await store.conversation(1, 2), writer.id);
    await store.admitWeb(1, 2, "write something");
    const task = await store.addTask({
      chat: 1,
      user: 1,
      actor: 1,
      thread: 0,
      bot: chief.id,
      goal: "look",
      policy: "auto",
      followUp: false,
    });
    await store.addReport(task, "looked");
    await once();
    expect(await store.job(id)).toMatchObject({ lastStatus: "completed" });
  });

  it("a running job does not hold back a person's message to its bot", async () => {
    const { store, sessions, sink, addJob, loop, hung, letGo, prompts } = await setup([
      HOLD,
      "here I am",
    ]);
    const id = await addJob();
    const waiting = hung();
    const runner = loop();
    await waiting;

    const dispatcher = new Dispatcher(store, sessions, sink);
    const message = await store.admitWeb(1, 1, "are you there?");
    expect(await dispatcher.tick()).toBe(1);
    await dispatcher.idle();
    const status = await store.inboxStatuses([message.id]);
    expect(status.get(message.id)).toBe("completed");
    expect(sink.texts()).toEqual(["here I am"]);
    // The job keeps a conversation of its own: the person's run never saw its task.
    expect(prompts[1]).toContain("are you there?");
    expect(await store.job(id)).toMatchObject({ running: true });

    letGo();
    await until(async () => (await store.job(id))?.running === false);
    expect(await store.job(id)).toMatchObject({ lastStatus: "completed", lastAnswer: "held" });
    runner.stop.abort();
    await runner.done;
  });

  it("drops messages older than the retention period when it looks for work", async () => {
    const { db, store, sessions, sink, clock } = await setup();
    const route = await store.conversation(1, 1);
    clock.set(NOW - 10 * 24 * HOUR);
    await store.logMessage(route, "old", "in");
    clock.set(NOW);
    await store.logMessage(route, "new", "in");
    const texts = async () =>
      (await db.query("SELECT text FROM messages ORDER BY created")).map((row) => row.text);
    const run = (retentionDays?: number) =>
      runRunner({
        store,
        sessions,
        sink,
        instance: "main",
        once: true,
        poll: POLL,
        owner: "runner-a",
        ...(retentionDays === undefined ? {} : { retentionDays }),
      });
    await run();
    expect(await texts()).toEqual(["old", "new"]);
    await run(30);
    expect(await texts()).toEqual(["old", "new"]);
    await run(7);
    expect(await texts()).toEqual(["new"]);
  });

  it("runs the notes tidy-up pass under the run limits and waits for it", async () => {
    const { store, sessions, sink } = await setup();
    const calls: { wrapped: boolean }[] = [];
    let finished = false;
    const tidy = {
      async pass(opts: { signal?: AbortSignal; wrap?: <T>(work: () => Promise<T>) => Promise<T> }) {
        calls.push({ wrapped: opts.wrap !== undefined });
        await new Promise((resolve) => setTimeout(resolve, 20));
        finished = true;
      },
    };
    await runRunner({
      store,
      sessions,
      sink,
      instance: "main",
      once: true,
      poll: POLL,
      owner: "runner-a",
      tidy,
      wrap: (work) => work(),
    });
    expect(calls).toEqual([{ wrapped: true }]);
    expect(finished).toBe(true);
  });

  it("looks for due tidy-ups now and then, and stops a pass when it stops", async () => {
    const { store, sessions, sink } = await setup();
    const seen: AbortSignal[] = [];
    const tidy = {
      pass: (opts: { signal?: AbortSignal }) =>
        new Promise<void>((resolve) => {
          seen.push(opts.signal as AbortSignal);
          opts.signal?.addEventListener("abort", () => resolve(), { once: true });
        }),
    };
    const stop = new AbortController();
    const done = runRunner({
      store,
      sessions,
      sink,
      instance: "main",
      poll: POLL,
      owner: "runner-a",
      tidy,
      signal: stop.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, POLL * 1000 * 4));
    // A pass still running is not started again.
    expect(seen).toHaveLength(1);
    stop.abort();
    await done;
    expect(seen[0]?.aborted).toBe(true);
  });

  it("runs no more jobs at once than its workers allow", async () => {
    const { store, addJob, prompts, sessions, sink } = await setup(["one", "two"]);
    const other = await store.createBot({ name: "Ada", role: "helper" });
    await addJob();
    const second = await addJob({ bot: other.id });
    const run = () =>
      runRunner({
        store,
        sessions,
        sink,
        instance: "main",
        once: true,
        poll: POLL,
        owner: "runner-a",
        workers: 1,
      });
    await run();
    expect(prompts).toHaveLength(1);
    expect((await store.job(second))?.lastRun).toBeNull();
    await run();
    expect(prompts).toHaveLength(2);
    expect((await store.job(second))?.lastStatus).toBe("completed");
  });

  it("a one-off job finishes as completed and is not run again", async () => {
    const { store, sink, addJob, once, clock, prompts } = await setup(["sent the note"]);
    const id = await addJob({ spec: "once" });
    await once();
    expect(await store.job(id)).toMatchObject({
      status: "done",
      running: false,
      lastStatus: "completed",
      lastAnswer: "sent the note",
      nextRun: null,
    });
    clock.set(NOW + 10 * HOUR);
    await once();
    expect(prompts).toHaveLength(1);
    expect(sink.texts()).toHaveLength(1);
  });

  it("a failing job records its failure and stays scheduled", async () => {
    const { store, sink, chief, addJob, once } = await setup([FAIL]);
    const id = await addJob();
    await once();
    const after = await store.job(id);
    expect(after).toMatchObject({
      status: "active",
      running: false,
      lastStatus: "failed",
      nextRun: NOW + HOUR,
    });
    expect(after?.lastAnswer).toContain("the model is down");
    expect(sink.texts()).toHaveLength(1);
    expect(sink.texts()[0]).toMatch(new RegExp(`^Job #${id} \\(${chief.name}\\), failed:\\n`));
  });

  it("a job run refuses a call that needs approval at once, since nobody can answer", async () => {
    const { store, sessions, sink, chief, addJob, once, prompts } = await setup(
      [WRITE, "could not write"],
      // A deadline far off: waiting for it would outlast the test.
      { policy: "ask", approvalSeconds: 3600 },
    );
    const id = await addJob({ spec: "once" });
    await once();
    expect(prompts[1]).toContain("needs approval, and nobody can give it during a scheduled run");
    const bot = (await store.bot(chief.id)) as Bot;
    expect(existsSync(join(sessions.workspaceFor(bot).root, "a.txt"))).toBe(false);
    expect(await store.job(id)).toMatchObject({ running: false, lastStatus: "completed" });
    expect(sink.texts()).toEqual([`Job #${id} (${chief.name}), completed:\ncould not write`]);
    expect(sessions.isBusy(chief.id)).toBe(false);
  });

  it("a job whose conversation cannot be read finishes failed instead of staying claimed", async () => {
    const { store, sink, addJob, once, prompts } = await setup(["never used"]);
    const id = await addJob();
    const lookup = vi
      .spyOn(store, "conversation")
      .mockRejectedValueOnce(new Error("the database is unreachable"));
    try {
      await once();
    } finally {
      lookup.mockRestore();
    }
    expect(await store.job(id)).toMatchObject({
      status: "active",
      running: false,
      lastStatus: "failed",
      nextRun: NOW + HOUR,
    });
    expect(prompts).toEqual([]);
    expect(sink.texts()).toEqual([]);
  });

  it("a job whose bot is busy elsewhere waits for a later tick and is not marked failed", async () => {
    const { db, store, sink, addJob, once, prompts } = await setup(["drafted"]);
    const writer = await store.createBot({ name: "Writer", role: "Writes." });
    const id = await addJob({ bot: writer.id, spec: "once" });
    // Another process is running the bot.
    const elsewhere = new Lease(db, `bot-${writer.id}`, { clock: () => NOW * 1000 });
    expect(await elsewhere.acquire()).toBe(true);
    await once();
    expect(await store.job(id)).toMatchObject({
      status: "active",
      running: false,
      lastStatus: null,
      lastAnswer: null,
      lastRun: null,
      nextRun: NOW - 1,
    });
    expect(await db.query("SELECT * FROM delegations")).toEqual([]);
    expect(prompts).toEqual([]);
    expect(sink.texts()).toEqual([]);

    await elsewhere.release();
    await once();
    expect(await store.job(id)).toMatchObject({ status: "done", lastStatus: "completed" });
    expect(sink.texts()).toEqual([`Job #${id} (Writer), completed:\ndrafted`]);
    expect(await db.query("SELECT bot,task,status,answer FROM delegations")).toEqual([
      { bot: writer.id, task: "check the build", status: "completed", answer: "drafted" },
    ]);
  });

  it("a busy job handed back keeps its original due time", async () => {
    const { db, store, chief, addJob, once, clock, prompts } = await setup(["done late"]);
    const id = await addJob({ first: NOW - 100 });
    const elsewhere = new Lease(db, `bot-${chief.id}`, { clock: () => clock.get() * 1000 });
    expect(await elsewhere.acquire()).toBe(true);
    await once();
    const waiting = { running: false, lastRun: null, lastStatus: null, nextRun: NOW - 100 };
    expect(await store.job(id)).toMatchObject(waiting);
    clock.set(NOW + 50);
    await once();
    expect(await store.job(id)).toMatchObject(waiting);
    expect(prompts).toEqual([]);

    await elsewhere.release();
    await once();
    expect(await store.job(id)).toMatchObject({
      lastStatus: "completed",
      lastRun: NOW + 50,
      nextRun: NOW + 50 + HOUR,
    });
  });

  it("a skip job busy past the grace is recorded as missed", async () => {
    const { db, store, sink, chief, addJob, once, clock, prompts } = await setup([]);
    const id = await addJob({ missed: "skip" });
    const elsewhere = new Lease(db, `bot-${chief.id}`, {
      ttlSeconds: 3 * HOUR,
      clock: () => clock.get() * 1000,
    });
    expect(await elsewhere.acquire()).toBe(true);
    await once();
    expect(await store.job(id)).toMatchObject({
      running: false,
      lastStatus: null,
      nextRun: NOW - 1,
    });
    clock.set(NOW + MISSED_GRACE + 10);
    await once();
    expect(await store.job(id)).toMatchObject({
      status: "active",
      running: false,
      lastStatus: "missed",
      lastRun: null,
      nextRun: NOW + MISSED_GRACE + 10 + HOUR,
    });
    expect(prompts).toEqual([]);
    expect(sink.texts()).toEqual([]);
  });

  it("a busy event job keeps its wake-up queued, and a cancelled one ends it", async () => {
    const { db, store, chief, addJob, once } = await setup([]);
    const id = await addJob({ spec: "event:deploy", first: null });
    const elsewhere = new Lease(db, `bot-${chief.id}`, { clock: () => NOW * 1000 });
    expect(await elsewhere.acquire()).toBe(true);
    expect(await receiveWakeup(db, "main", 1, "deploy", "d-1", NOW)).toBe("queued");
    await once();
    expect(await store.job(id)).toMatchObject({ running: false, lastRun: null, nextRun: null });
    expect((await wakeupHistory(db, "main", id))[0]).toMatchObject({
      status: "queued",
      claimed: null,
    });
    // Cancelled between the claim and the hand-back.
    await store.holdScheduler("runner-x", 60);
    const [job] = await store.claimDue(NOW, { owner: "runner-x", next: () => null });
    expect(job?.id).toBe(id);
    await store.cancelJob(id);
    expect(await store.releaseJob(job as NonNullable<typeof job>)).toBe(true);
    expect(await store.job(id)).toMatchObject({ status: "cancelled", running: false });
    expect((await wakeupHistory(db, "main", id))[0]).toMatchObject({ status: "cancelled" });
  });

  it("cancelling a running job stops its run", async () => {
    const { store, sink, addJob, loop, hung } = await setup([HANG]);
    const id = await addJob();
    const waiting = hung();
    const runner = loop();
    await waiting;
    expect(await store.cancelJob(id, 1)).toBe(true);
    await until(async () => (await store.job(id))?.running === false);
    expect(await store.job(id)).toMatchObject({
      status: "cancelled",
      lastStatus: "cancelled",
      nextRun: null,
    });
    expect(sink.texts()).toEqual([]);
    runner.stop.abort();
    await runner.done;
  });

  it("a woken event job runs and its wake-up finishes", async () => {
    const { db, store, sink, chief, addJob, once } = await setup(["deployed fine"]);
    const id = await addJob({ spec: "event:deploy", first: null });
    await once();
    expect(sink.texts()).toEqual([]);
    expect(await receiveWakeup(db, "main", 1, "deploy", "d-1", NOW)).toBe("queued");
    await once();
    expect(sink.texts()).toEqual([`Job #${id} (${chief.name}), completed:\ndeployed fine`]);
    expect(await store.job(id)).toMatchObject({
      status: "active",
      running: false,
      lastStatus: "completed",
      nextRun: null,
    });
    const [wakeup] = await wakeupHistory(db, "main", id);
    expect(wakeup).toMatchObject({ status: "completed", claimed: NOW, finished: NOW });
  });

  it("a woken job is told which event woke it, with the watcher's note", async () => {
    const { db, sessions, store, sink, prompts, addJob } = await setup(["read it"]);
    await addJob({ spec: "event:mail", first: null });
    await receiveWakeup(db, "main", 1, "mail", "m-7", NOW);
    const polls: number[] = [];
    await runRunner({
      store,
      sessions,
      sink,
      instance: "main",
      once: true,
      poll: POLL,
      owner: "runner-a",
      watch: {
        poll: async () => {
          polls.push(1);
        },
        note: async (event, delivery) =>
          event === "mail" && delivery === "m-7" ? "New mail from ann@example.com" : null,
      },
    });
    expect(polls).toEqual([1]);
    const prompt = prompts.at(-1) ?? "";
    expect(prompt).toContain("check the build");
    expect(prompt).toContain('event \\"mail\\"');
    expect(prompt).toContain("m-7");
    expect(prompt).toContain("New mail from ann@example.com");
  });

  it("a failing watcher poll does not stop the runner", async () => {
    const { store, sessions, sink, addJob } = await setup(["done"]);
    const id = await addJob();
    await runRunner({
      store,
      sessions,
      sink,
      instance: "main",
      once: true,
      poll: POLL,
      owner: "runner-a",
      watch: {
        poll: async () => {
          throw new Error("provider down");
        },
        note: async () => null,
      },
    });
    expect((await store.job(id))?.lastStatus).toBe("completed");
  });

  it("stopping the runner interrupts its running job and releases its hold", async () => {
    const { db, store, sink, addJob, loop, hung } = await setup([HANG]);
    const id = await addJob();
    const waiting = hung();
    const runner = loop();
    await waiting;
    runner.stop.abort();
    await runner.done;
    expect(await store.job(id)).toMatchObject({ running: false, lastStatus: "interrupted" });
    expect(sink.texts()).toEqual([]);
    expect(await db.query("SELECT * FROM leases")).toEqual([]);
    expect(await db.query("SELECT * FROM scheduler_leases")).toEqual([]);
  });

  it("a stopped runner lets a running job finish within its grace and claims nothing more", async () => {
    const { db, store, sink, addJob, loop, hung, letGo, clock } = await setup([HOLD, "later"]);
    const id = await addJob();
    const waiting = hung();
    const runner = loop(60_000);
    await waiting;
    runner.stop.abort();
    // Due while stopping, so only a runner that still claimed work would start it.
    const other = await addJob({ task: "another", first: clock.get() - 1 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await store.job(id)).toMatchObject({ running: true });
    letGo();
    await runner.done;
    expect(await store.job(id)).toMatchObject({ running: false, lastStatus: "completed" });
    expect(sink.texts()).toEqual([expect.stringContaining("held")]);
    expect(await store.job(other)).toMatchObject({ running: false, lastStatus: null });
    expect(await db.query("SELECT * FROM leases")).toEqual([]);
  });

  it("a stopped runner interrupts a job that outlasts its grace", async () => {
    const { store, sink, addJob, loop, hung } = await setup([HOLD]);
    const id = await addJob();
    const waiting = hung();
    const runner = loop(30);
    await waiting;
    runner.stop.abort();
    await runner.done;
    expect(await store.job(id)).toMatchObject({ running: false, lastStatus: "interrupted" });
    expect(sink.texts()).toEqual([]);
  });
});

describe("covering several instances", () => {
  const open: Database[] = [];
  const folders: string[] = [];
  const managers: SessionManager[] = [];
  afterEach(async () => {
    await Promise.all(managers.splice(0).map((m) => m.close()));
    await Promise.all(open.splice(0).map((db) => db.close()));
    for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
  });

  /** One instance with its own database, a due job, and a model that answers `text`. */
  async function instance(name: string, text: string, onCall: () => void = () => {}) {
    const { db } = database("sqlite");
    open.push(db);
    const store = await Store.open(db, name, { clock: () => NOW });
    const root = mkdtempSync(join(tmpdir(), "runners-"));
    folders.push(root);
    const sessions = new SessionManager(
      {
        stateDir: join(root, "state"),
        projectDir: join(root, "project"),
        sessionsDir: join(root, "sessions"),
        policy: "auto",
        model: "m",
        idleSeconds: 60,
      },
      store,
      (): ModelProvider => ({
        id: "fake",
        async *stream() {
          onCall();
          yield* reply(text);
        },
      }),
    );
    managers.push(sessions);
    const chief = await store.chief();
    const job = await store.addJob({
      chat: 1,
      user: 1,
      actor: 1,
      thread: 0,
      bot: chief.id,
      task: "check",
      spec: "once",
      first: NOW - 1,
    });
    const sink = new MemorySink();
    return { db, store, sessions, sink, instance: name, job };
  }

  it("starts runners for instances that appear and stops those that go", async () => {
    const first = await instance("first", "first done");
    const second = await instance("second", "second done");
    let listed = [first];
    const stop = new AbortController();
    const done = runRunners({
      targets: async () => listed,
      poll: POLL,
      refresh: POLL,
      signal: stop.signal,
    });
    await until(async () => (await first.store.job(first.job))?.lastStatus === "completed");
    expect(await first.db.query("SELECT * FROM leases")).toHaveLength(1);

    // An account made after the start is picked up without a restart.
    listed = [first, second];
    await until(async () => (await second.store.job(second.job))?.lastStatus === "completed");
    expect(second.sink.texts()[0]).toContain("second done");

    // A removed one is no longer covered: its runner lets go of its hold.
    listed = [second];
    await until(async () => (await first.db.query("SELECT * FROM leases")).length === 0);
    expect(await second.db.query("SELECT * FROM leases")).toHaveLength(1);

    stop.abort();
    await done;
    expect(await second.db.query("SELECT * FROM leases")).toEqual([]);
  });

  it("runs each job inside the instance's wrapper, where per-run limits are kept", async () => {
    let inside = 0;
    const seen: number[] = [];
    const first = await instance("first", "first done", () => seen.push(inside));
    const wrap = async <T>(work: () => Promise<T>): Promise<T> => {
      inside++;
      try {
        return await work();
      } finally {
        inside--;
      }
    };
    await runRunners({ targets: async () => [{ ...first, wrap }], once: true, poll: POLL });
    expect(seen).toEqual([1]);
    expect(inside).toBe(0);
  });

  it("runs once over every instance listed at the start", async () => {
    const first = await instance("first", "first done");
    const second = await instance("second", "second done");
    await runRunners({ targets: async () => [first, second], once: true, poll: POLL });
    expect(first.sink.texts()[0]).toContain("first done");
    expect(second.sink.texts()[0]).toContain("second done");
  });

  it("keeps running the others while one instance is held elsewhere, and takes it once free", async () => {
    const first = await instance("first", "first done");
    const taken = await instance("taken", "taken done");
    const other = new Lease(taken.db, "runner-taken", {
      ttlSeconds: 600,
      clock: () => NOW * 1000,
    });
    await other.acquire();
    const refused: string[] = [];
    const stop = new AbortController();
    const done = runRunners({
      targets: async () => [first, taken],
      poll: POLL,
      refresh: POLL,
      signal: stop.signal,
      onRefused: (instance) => refused.push(instance),
    });
    await until(async () => (await first.store.job(first.job))?.lastStatus === "completed");
    await until(async () => refused.length > 0);
    expect(refused[0]).toBe("taken");
    expect((await taken.store.job(taken.job))?.lastStatus).not.toBe("completed");

    // The other holder lets go: the instance is taken at the next refresh.
    await other.release();
    await until(async () => (await taken.store.job(taken.job))?.lastStatus === "completed");
    stop.abort();
    await done;
  });
});
