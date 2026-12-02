import { afterEach, describe, expect, it } from "vitest";
import { BotApps } from "../../src/apps/access.ts";
import type { Fetch } from "../../src/apps/http.ts";
import { AppRunner } from "../../src/apps/registry.ts";
import type { Database } from "../../src/db/database.ts";
import { setAutomation, wakeupHistory } from "../../src/schedule/wakeups.ts";
import { Store } from "../../src/store/store.ts";
import { line } from "../../src/watch/kinds.ts";
import { AppWatch, deliveryFor, watchFor } from "../../src/watch/poller.ts";
import { EventTaken, WatchStore } from "../../src/watch/store.ts";
import { type Backend, backends, database } from "../support/fakeD1.ts";
import { fakeFetch, type Handler, json, status } from "../support/fakeFetch.ts";

const NOW = 1_800_000_000;
const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me/messages";
const EVENTS = "https://www.googleapis.com/calendar/v3/calendars/primary/events";

describe("watch notes and deliveries", () => {
  it("keeps notes to one short line", () => {
    expect(line("a\nb\u0007c   d")).toBe("a b c d");
    expect(line("x".repeat(400))).toHaveLength(300);
  });

  it("uses the provider's ID as the delivery when the queue takes it", () => {
    expect(deliveryFor("18c2f0a9")).toBe("18c2f0a9");
    expect(deliveryFor("iss-1:1700000000000")).toBe("iss-1:1700000000000");
    const hashed = deliveryFor("items/ev 1");
    expect(hashed).toMatch(/^h[0-9a-f]{40}$/);
    expect(deliveryFor("items/ev 1")).toBe(hashed);
  });
});

describe.each(backends)("%s backend", (kind: Backend) => {
  const open: Database[] = [];
  afterEach(async () => {
    await Promise.all(open.splice(0).map((db) => db.close()));
  });

  async function setup(routes: Record<string, Handler> = {}, opts: { perMinute?: number } = {}) {
    const { db } = database(kind);
    open.push(db);
    let now = NOW;
    const store = await Store.open(db, "main", { clock: () => now });
    const bot = await store.createBot({ name: "Mailer", role: "Reads mail" });
    const other = await store.createBot({ name: "Other", role: "Something else" });
    for (const app of ["gmail", "github", "linear", "calendar"]) {
      await store.setPlugin(bot.id, app, true);
    }
    const service = fakeFetch(routes);
    const fetcher: Fetch = (input, init) => service(input, init);
    const connected = new Set(["gmail", "github", "linear", "calendar"]);
    const runner = new AppRunner({
      fetch: fetcher,
      accessToken: async (app) => `token-${app}`,
      available: async (app) => connected.has(app),
    });
    const apps = new BotApps(store, runner);
    const watchers = await WatchStore.open(store.ctx);
    const watch = () =>
      new AppWatch({ store, apps, lookSeconds: 0, ...(opts.perMinute ? opts : {}) });
    const addJob = (event: string, botId = bot.id) =>
      store.addJob({
        chat: 1,
        user: 1,
        actor: 1,
        thread: 0,
        bot: botId,
        task: "look at it",
        spec: `event:${event}`,
        first: null,
      });
    const add = (kindName: string, config: Record<string, unknown>, event = kindName) =>
      watchers.add({ bot: bot.id, actor: 1, kind: kindName, event, config, every: 60 });
    const clock = { set: (t: number) => (now = t), get: () => now };
    return { db, store, bot, other, service, watchers, watch, addJob, add, clock, connected };
  }

  const signal = () => new AbortController().signal;

  it("gives a runner a watch hook only when the account's bots have apps", async () => {
    const { store } = await setup();
    const runner = new AppRunner({ accessToken: async () => "t" });
    expect(watchFor({ store, sessions: { apps: undefined } })).toBeUndefined();
    expect(watchFor({ store, sessions: { apps: new BotApps(store, runner) } })).toBeInstanceOf(
      AppWatch,
    );
  });

  describe("watcher records", () => {
    it("adds, lists, finds and removes a bot's watchers", async () => {
      const { watchers, bot, other } = await setup();
      const made = await watchers.add({
        bot: bot.id,
        actor: 1,
        kind: "github.issue",
        event: "issues",
        config: { repo: "acme/app" },
        every: 300,
      });
      expect(made).toMatchObject({
        bot: bot.id,
        kind: "github.issue",
        event: "issues",
        config: { repo: "acme/app" },
        every: 300,
        cursor: null,
        failures: 0,
        lastError: null,
        nextPoll: NOW,
      });
      expect((await watchers.list(bot.id)).map((w) => w.id)).toEqual([made.id]);
      expect(await watchers.list(other.id)).toEqual([]);
      expect(await watchers.remove(made.id, other.id)).toBe(false);
      expect(await watchers.remove(made.id, bot.id)).toBe(true);
      expect(await watchers.get(made.id)).toBeNull();
    });

    it("refuses a second watcher on an event name already in use", async () => {
      const { add } = await setup();
      await add("gmail.message", {}, "mail");
      await expect(add("github.issue", { repo: "a/b" }, "mail")).rejects.toBeInstanceOf(EventTaken);
    });

    it("moves the cursor only from the one it was read with", async () => {
      const { add, watchers } = await setup();
      const w = await add("gmail.message", {});
      expect(await watchers.advance(w, { since: 1 }, NOW + 60, NOW)).toBe(true);
      expect(await watchers.advance(w, { since: 2 }, NOW + 60, NOW)).toBe(false);
      expect((await watchers.get(w.id))?.cursor).toEqual({ since: 1 });
    });

    it("keeps one note per event and delivery", async () => {
      const { watchers } = await setup();
      await watchers.saveNote("mail", "m1", "first", NOW);
      await watchers.saveNote("mail", "m1", "second", NOW);
      expect(await watchers.note("mail", "m1")).toBe("first");
      expect(await watchers.note("mail", "m2")).toBeNull();
      await watchers.dropNotes(NOW + 1);
      expect(await watchers.note("mail", "m1")).toBeNull();
    });
  });

  describe("polling", () => {
    const githubIssues = (items: Record<string, unknown>[]) => ({
      "GET https://api.github.com/repos/acme/app/issues": () => json(items),
    });
    const issue = (number: number, extra: Record<string, unknown> = {}) => ({
      id: 9000 + number,
      number,
      title: `Issue ${number}`,
      user: { login: "ann" },
      html_url: `https://github.com/acme/app/issues/${number}`,
      ...extra,
    });

    it("raises one event per new GitHub issue, and none for those there at the start", async () => {
      let items = [issue(1)];
      const { db, store, bot, addJob, add, watch, clock } = await setup({
        "GET https://api.github.com/repos/acme/app/issues": () => json(items),
      });
      const job = await addJob("issues");
      await add("github.issue", { repo: "acme/app" }, "issues");
      await watch().poll(signal());
      expect(await wakeupHistory(db, "main", job)).toEqual([]);
      items = [issue(3), issue(2, { pull_request: {} }), issue(1)];
      clock.set(NOW + 61);
      const poller = watch();
      await poller.poll(signal());
      const woken = await wakeupHistory(db, "main", job);
      expect(woken.map((w) => w.delivery)).toEqual(["9003"]);
      expect(await poller.note("issues", "9003")).toContain("Issue 3");
      // Polling again, even from a fresh process, raises nothing new.
      clock.set(NOW + 122);
      await watch().poll(signal());
      expect(await wakeupHistory(db, "main", job)).toHaveLength(1);
      expect(bot.id).toBeTruthy();
      expect(await store.job(job)).toBeTruthy();
    });

    it("wakes only the watcher's own bot", async () => {
      let items = [issue(1)];
      const { db, other, addJob, add, watch, clock } = await setup({
        "GET https://api.github.com/repos/acme/app/issues": () => json(items),
      });
      const theirs = await addJob("issues", other.id);
      const mine = await addJob("issues");
      await add("github.issue", { repo: "acme/app" }, "issues");
      await watch().poll(signal());
      items = [issue(2), issue(1)];
      clock.set(NOW + 61);
      await watch().poll(signal());
      expect(await wakeupHistory(db, "main", mine)).toHaveLength(1);
      expect(await wakeupHistory(db, "main", theirs)).toEqual([]);
    });

    it("raises new pull requests on a repository", async () => {
      let pulls = [{ id: 501, number: 5, title: "Fix", user: { login: "bo" } }];
      const { db, addJob, add, watch, clock, service } = await setup({
        "GET https://api.github.com/repos/acme/app/pulls": () => json(pulls),
      });
      const job = await addJob("prs");
      await add("github.pull-request", { repo: "acme/app" }, "prs");
      await watch().poll(signal());
      pulls = [{ id: 502, number: 6, title: "Add", user: { login: "cy" } }, ...pulls];
      clock.set(NOW + 61);
      await watch().poll(signal());
      expect((await wakeupHistory(db, "main", job)).map((w) => w.delivery)).toEqual(["502"]);
      const asked = service.seen.at(-1);
      expect(asked?.headers.get("authorization")).toBe("Bearer token-github");
      expect(asked?.method).toBe("GET");
    });

    it("raises new Gmail messages that match the sender", async () => {
      let ids = ["old"];
      const { db, addJob, add, watch, clock, service } = await setup({
        [`GET ${GMAIL}`]: () => json({ messages: ids.map((id) => ({ id })) }),
        [`GET ${GMAIL}/new1`]: () =>
          json({
            id: "new1",
            internalDate: String((NOW + 30) * 1000),
            payload: {
              headers: [
                { name: "From", value: "Ann <ann@example.com>" },
                { name: "Subject", value: "Invoice" },
              ],
            },
          }),
      });
      const job = await addJob("mail");
      await add("gmail.message", { from: "ann@example.com", query: "has:attachment" }, "mail");
      const poller = watch();
      await poller.poll(signal());
      expect(await wakeupHistory(db, "main", job)).toEqual([]);
      ids = ["new1", "old"];
      clock.set(NOW + 61);
      await poller.poll(signal());
      expect((await wakeupHistory(db, "main", job)).map((w) => w.delivery)).toEqual(["new1"]);
      expect(await poller.note("mail", "new1")).toMatch(/ann@example\.com.*Invoice/);
      const search = service.seen.filter((r) => r.url.pathname.endsWith("/messages")).at(-1);
      const q = search?.url.searchParams.get("q") ?? "";
      expect(q).toContain("from:ann@example.com");
      expect(q).toContain("has:attachment");
      expect(q).toMatch(/after:\d+/);
      expect(service.seen.every((r) => r.method === "GET")).toBe(true);
    });

    it("raises Linear issues assigned to the person each time they change", async () => {
      let nodes = [
        { id: "iss-1", identifier: "ENG-1", title: "Bug", updatedAt: "2027-01-15T08:00:00.000Z" },
      ];
      const { db, addJob, add, watch, clock, service } = await setup({
        "POST https://api.linear.app/graphql": () => json({ data: { issues: { nodes } } }),
      });
      const job = await addJob("linear");
      await add("linear.issue", {}, "linear");
      await watch().poll(signal());
      clock.set(NOW + 61);
      nodes = [{ ...nodes[0], updatedAt: "2027-01-15T09:00:00.000Z" } as (typeof nodes)[0]];
      await watch().poll(signal());
      const sent = service.seen.at(-1)?.json;
      expect(sent.query).toMatch(/^query/);
      expect(sent.variables.filter.assignee).toEqual({ isMe: { eq: true } });
      expect(sent.variables.filter.updatedAt.gt).toBeTruthy();
      const deliveries = (await wakeupHistory(db, "main", job)).map((w) => w.delivery);
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]).toMatch(/^iss-1/);
    });

    it("raises a Calendar event once as it comes within the minutes asked", async () => {
      const start = new Date((NOW + 300) * 1000).toISOString();
      const items = [
        { id: "ev_1", status: "confirmed", summary: "Standup", start: { dateTime: start } },
        { id: "ev2", status: "cancelled", summary: "Gone", start: { dateTime: start } },
        { id: "ev3", status: "confirmed", summary: "Holiday", start: { date: "2027-01-15" } },
      ];
      const { db, addJob, add, watch, clock, service } = await setup({
        [`GET ${EVENTS}`]: () => json({ items }),
      });
      const job = await addJob("soon");
      await add("calendar.starting", { minutes: 10 }, "soon");
      const poller = watch();
      await poller.poll(signal());
      clock.set(NOW + 61);
      await poller.poll(signal());
      const woken = await wakeupHistory(db, "main", job);
      expect(woken).toHaveLength(1);
      expect(await poller.note("soon", woken[0]?.delivery as string)).toContain("Standup");
      const asked = service.seen.at(-1)?.url;
      expect(asked?.searchParams.get("singleEvents")).toBe("true");
      const span =
        Date.parse(asked?.searchParams.get("timeMax") ?? "") -
        Date.parse(asked?.searchParams.get("timeMin") ?? "");
      expect(span).toBe(600_000);
    });

    it("reads nothing for an app the bot is not granted", async () => {
      const { store, bot, add, watch, service, watchers } = await setup(githubIssues([issue(1)]));
      await store.setPlugin(bot.id, "github", false);
      const w = await add("github.issue", { repo: "acme/app" }, "issues");
      // A grant the account never connected counts as missing too.
      await watch().poll(signal());
      expect(service.seen).toEqual([]);
      expect((await watchers.get(w.id))?.lastError).toMatch(/github/);
    });

    it("reads nothing while automation is off", async () => {
      const { db, add, watch, service } = await setup(githubIssues([issue(1)]));
      await add("github.issue", { repo: "acme/app" }, "issues");
      await setAutomation(db, "main", false);
      await watch().poll(signal());
      expect(service.seen).toEqual([]);
    });

    it("backs off after a provider error and starts over after a success", async () => {
      let broken = true;
      const { add, watch, watchers, clock } = await setup({
        "GET https://api.github.com/repos/acme/app/issues": () =>
          broken ? status(502) : json([issue(1)]),
      });
      const w = await add("github.issue", { repo: "acme/app" }, "issues");
      await watch().poll(signal());
      const first = await watchers.get(w.id);
      expect(first?.failures).toBe(1);
      expect(first?.lastError).toMatch(/502/);
      expect(first?.nextPoll).toBe(NOW + 120);
      clock.set(NOW + 120);
      await watch().poll(signal());
      expect((await watchers.get(w.id))?.nextPoll).toBe(NOW + 120 + 240);
      broken = false;
      clock.set(NOW + 400);
      await watch().poll(signal());
      const after = await watchers.get(w.id);
      expect(after).toMatchObject({ failures: 0, lastError: null, nextPoll: NOW + 460 });
    });

    it("polls at most the account's share each minute", async () => {
      const { add, watch, service, clock, store, bot } = await setup(
        {
          "GET https://api.github.com/repos/acme/a/issues": () => json([]),
          "GET https://api.github.com/repos/acme/b/issues": () => json([]),
          "GET https://api.github.com/repos/acme/c/issues": () => json([]),
        },
        { perMinute: 2 },
      );
      for (const repo of ["a", "b", "c"]) {
        await add("github.issue", { repo: `acme/${repo}` }, `issues-${repo}`);
      }
      const poller = watch();
      await poller.poll(signal());
      expect(service.seen).toHaveLength(2);
      clock.set(NOW + 30);
      await poller.poll(signal());
      expect(service.seen).toHaveLength(2);
      clock.set(NOW + 61);
      await poller.poll(signal());
      expect(service.seen).toHaveLength(4);
      expect(await store.pluginsFor(bot.id)).toContain("github");
    });

    it("drops the watchers of a bot that was removed", async () => {
      const { store, add, watch, watchers, service } = await setup(githubIssues([]));
      const gone = await store.createBot({ name: "Gone", role: "x", temporary: true });
      const w = await watchers.add({
        bot: gone.id,
        actor: 1,
        kind: "github.issue",
        event: "gone-issues",
        config: { repo: "acme/app" },
        every: 60,
      });
      await store.removeBot(gone.id);
      await add("gmail.message", {}, "mail");
      await watch().poll(signal());
      expect(await watchers.get(w.id)).toBeNull();
      expect(service.seen.some((r) => r.url.host === "api.github.com")).toBe(false);
    });
  });
});
