import type { AgentSession, SessionEvent } from "../agent/session.ts";
import type { InboxItem, InboxStatus } from "../store/inbox.ts";
import type { Route } from "../store/routes.ts";
import { REPORT_IDS, type Store, WEB_CHAT } from "../store/store.ts";
import { traced } from "../tracing.ts";
import { SetupError } from "./errors.ts";
import { BotBusy, type EventSource, type Origin, type SessionManager } from "./sessions.ts";
import type { ApprovalCard, Sink } from "./sink.ts";

type ApprovalRequest = Extract<SessionEvent, { type: "approval_requested" }>;

/**
 * Control names that once arrived as typed commands. The page offers them as controls, so a
 * message that starts with one never becomes a prompt; other text starting with "/" does.
 */
const CONTROLS = new Set([
  "/start",
  "/help",
  "/stop",
  "/status",
  "/sessions",
  "/queue",
  "/steer",
  "/tasks",
  "/cancel",
  "/keep",
  "/discard",
  "/memory",
  "/bot",
  "/plugin",
  "/plugins",
  "/jobs",
  "/schedule",
  "/unschedule",
  "/pausejob",
  "/resumejob",
  "/new",
  "/clone",
  "/name",
  "/compact",
  "/export",
  "/last",
  "/model",
  "/models",
  "/thinking",
  "/think",
  "/switch",
]);

const CONTROL_NOTICE = "That command is not taken as a message here; use the controls on the page.";
const QUEUE_FULL = "The prompt queue is full right now; retry later.";
/** The longest delay a timer takes, in milliseconds. */
const MAX_TIMER = 2 ** 31 - 1;
const INTERRUPTED = "Task interrupted. It was not replayed.";
/** What the person reads when a run fails to start for a reason that is not theirs to fix. */
export const COULD_NOT_START = "The task could not start, and nothing was run. Try again later.";

/** Run approvals are not tied to a run of their own, so they all carry this run name. */
const SESSION_RUN = "native";
/** How often, in milliseconds, runs here look for answers and stops given in other processes. */
const WATCH_MS = 1000;
/** Statuses another process gives a run it stopped. */
const STOPPED_ELSEWHERE = new Set(["cancelling", "cancelled"]);

/** Statuses of messages waiting for a run. */
const WAITING = new Set<InboxStatus>(["pending", "prompt"]);
/** How the texts of messages that run together are joined into one prompt. */
const JOINER = "\n\n";

/**
 * Whether the message was sent by a person. Reports of background work take the IDs above
 * `REPORT_IDS`; they wait their turn and never join a run already going.
 */
function fromPerson(item: InboxItem): boolean {
  return item.id <= REPORT_IDS;
}

/** Whether a waiting message names a control rather than asking something. */
function isControl(item: InboxItem): boolean {
  if (item.status !== "pending") return false;
  const verb = item.text.trim().split(/\s+/, 1)[0] ?? "";
  return CONTROLS.has(verb.split("@")[0] ?? "");
}

/** A message that runs as part of another's run, started with it or added while it went. */
interface Member {
  item: InboxItem;
  /** The status it waited in, given back when the run cannot take it after all. */
  waiting: InboxStatus;
  /** Added while the run was going; known by this key to the session. */
  steered: boolean;
}

/** One prompt being run on a route. */
interface Active {
  route: Route;
  /** The message that started the run; its run name is the one the run's events go to. */
  item: InboxItem;
  /** Other messages run with it, oldest first. */
  members: Member[];
  /** The bot the route is on; one run per bot at a time. */
  bot: string;
  /** The status the item waited in, restored when the bot turns out to be busy elsewhere. */
  waiting: InboxStatus;
  /** The route's session, once it has sent an event; messages are added to it. */
  session: AgentSession | undefined;
  /** Set once the run's answer is in; no message joins after that. */
  closing: boolean;
  /** Messages being handed to the session; the run settles them all before closing. */
  joining: Set<Promise<void>>;
  /** Keys of added messages the session gave back unread when the run ended. */
  unread: Set<string>;
  /** The route's queue was cleared by `stop`; messages given back are cancelled with it. */
  cleared: boolean;
  /** A message went back to waiting, so the dispatcher looks again once the run is over. */
  requeued: boolean;
  /** Set by `stop`; a run that has not reached the session yet is aborted when it does. */
  stopped: boolean;
  /** Whether the session has sent any event, meaning the prompt reached it. */
  started: boolean;
  /** Approval work started from events, settled before the run is closed. */
  chores: Set<Promise<void>>;
  done: Promise<void>;
}

interface OpenCard {
  card: ApprovalCard;
  /** The conversation the card is shown on and the person who may answer it. */
  route: Route;
  actor: number;
  /** The session that asked; the answer goes back to it. */
  asker: EventSource;
  /** The run on the route the card belongs to; none for work that outlives the run. */
  active: Active | undefined;
  deciding: boolean;
  timer: NodeJS.Timeout | undefined;
}

/** Lets another part add context above a prompt and hear about each completed exchange. */
export interface ExchangeHooks {
  /** Text placed above the message; empty for none. */
  before(route: Route, item: InboxItem): Promise<string>;
  /** Called once the answer to a completed run has been delivered or failed to be. */
  after(route: Route, item: InboxItem, answer: string): void;
}

/** Told how each run the page started goes; only items that carry a run name are reported. */
export interface RunObserver {
  /** The run reached its session, on this bot. */
  started(item: InboxItem, bot: string): Promise<void>;
  /** The answer about to be delivered. */
  answered(item: InboxItem, text: string): Promise<void>;
  /** The run's work is over, however it ended. */
  closed(item: InboxItem): Promise<void>;
  /**
   * A message became part of the run `into` started: either it waited with it and both
   * started together, or it was sent while the run went and was handed to its session, which
   * takes it before its next model request.
   */
  joined?(item: InboxItem, into: InboxItem, bot: string): Promise<void>;
}

/** Turns waiting inbox messages into runs, one at a time per route, and delivers each answer. */
export class Dispatcher {
  private readonly active = new Map<number, Active>();
  private readonly cards = new Map<string, OpenCard>();
  /** Approval work for cards no run is waiting on. */
  private readonly loose = new Set<Promise<void>>();
  private readonly workers: number;
  private readonly exchange: ExchangeHooks | undefined;
  private readonly observer: RunObserver | undefined;
  private readonly wrap: (<T>(work: () => Promise<T>) => Promise<T>) | undefined;
  private ticking: Promise<unknown> = Promise.resolve();
  private readonly watchMs: number;
  private watcher: NodeJS.Timeout | undefined;
  private watching = false;
  private closed = false;

  constructor(
    private readonly store: Store,
    private readonly sessions: SessionManager,
    private readonly sink: Sink,
    opts: {
      workers?: number | undefined;
      exchange?: ExchangeHooks | undefined;
      observer?: RunObserver | undefined;
      /** Runs each prompt's whole run inside it, such as an account's per-run limits. */
      wrap?: (<T>(work: () => Promise<T>) => Promise<T>) | undefined;
      /** How often runs here look for answers and stops from other processes; 1 s by default. */
      watchMs?: number | undefined;
    } = {},
  ) {
    this.wrap = opts.wrap;
    this.watchMs = opts.watchMs ?? WATCH_MS;
    this.exchange = opts.exchange;
    this.observer = opts.observer;
    const workers = opts.workers ?? Number.POSITIVE_INFINITY;
    if (!(workers >= 1)) throw new Error("workers must be at least 1");
    this.workers = workers;
    sessions.approvals = (origin, e, source) => this.relayed(origin, e, source);
  }

  /**
   * Starts a run for each waiting message whose route is free, while workers are free, and
   * settles the messages that are not prompts. Returns how many runs it started.
   */
  tick(): Promise<number> {
    const next = this.ticking.then(() => this.dispatch());
    this.ticking = next.catch(() => {});
    return next;
  }

  /** Starts no more runs; those already going carry on until they end or are stopped. */
  close(): void {
    this.closed = true;
  }

  /** How many runs are in progress. */
  running(): number {
    return this.active.size;
  }

  /** Resolves once no run is in progress, counting those a finished run's look started. */
  async idle(): Promise<void> {
    for (;;) {
      await this.ticking;
      if (this.active.size === 0 && this.loose.size === 0) return;
      await Promise.all([...this.active.values()].map((a) => a.done));
      await Promise.allSettled([...this.loose]);
    }
  }

  /** Approvals still waiting for this person, optionally for one run of the page. */
  approvals(actor: number, run?: string): ApprovalCard[] {
    const now = this.store.ctx.clock();
    return [...this.cards.values()]
      .filter(
        (open) =>
          open.actor === actor &&
          !open.deciding &&
          (run === undefined || open.card.run === run) &&
          open.card.expiresAt > now,
      )
      .map((open) => open.card);
  }

  /** Whether the approval was asked for here and is still open here, even while being decided. */
  holds(approvalId: string): boolean {
    return this.cards.has(approvalId);
  }

  /**
   * Answers an approval for the person who was asked. Returns false, changing nothing, when the
   * approval is unknown, someone else's, already being decided or its run is stopping. An
   * expired approval is denied whatever the answer.
   *
   * An approval another process asked for is answered in the database; that process picks the
   * answer up within a second and passes it to its run. There a late answer returns false, and
   * the asking process denies the approval when its time runs out.
   */
  async decide(approvalId: string, allow: boolean, actor: number): Promise<boolean> {
    const open = this.cards.get(approvalId);
    if (!open) return (await this.store.decide(approvalId, allow, "user", actor)) === "decided";
    if (open.deciding || open.actor !== actor || open.active?.stopped) {
      return false;
    }
    open.deciding = true;
    let allowed = allow && this.store.ctx.clock() < open.card.expiresAt;
    if (!(await this.respond(open, allowed))) allowed = false;
    await this.resolve(approvalId, allowed, "user");
    return true;
  }

  /** Stops the route's run, if any, and cancels its queued prompts. */
  async stop(route: Route): Promise<{ stopped: boolean; cleared: number }> {
    const cleared = await this.store.clearRouteQueue(route);
    const active = this.active.get(route.id);
    if (active) active.cleared = true;
    await this.halt(route, active);
    return { stopped: active !== undefined, cleared };
  }

  /**
   * Stops the run the page named, leaving the rest of its route's queue. A message that joined
   * another's run stops that run. False when not running here.
   */
  async stopRun(run: string): Promise<boolean> {
    const active = [...this.active.values()].find((a) =>
      everyItem(a).some((item) => item.run === run),
    );
    if (!active) return false;
    await this.halt(active.route, active);
    return true;
  }

  private async halt(route: Route, active: Active | undefined): Promise<void> {
    if (active?.stopped) {
      // Already stopping, here or because another process asked; wait for it to end.
      await active.done;
      return;
    }
    if (active) active.stopped = true;
    // Cards of the stopped run, its delegations' among them. Background agents carry on.
    const closing = [...this.cards].filter(
      ([, open]) => open.active !== undefined && open.active === active,
    );
    // The sessions deny these as they abort; the record should say the stop did it.
    for (const [, open] of closing) open.deciding = true;
    await this.sessions.abort(route).catch(() => {});
    for (const [id, open] of closing) {
      // A session that is not stopping with the run is told no directly.
      await this.respond(open, false);
      await this.resolve(id, false, "stopped");
    }
    if (active) await active.done;
  }

  /** Adds a message to the route's running prompt. False when nothing is running. */
  steer(route: Route, text: string): Promise<boolean> {
    return this.forward(route, "steer", text);
  }

  /** Queues a message to run after the route's running prompt. False when nothing is running. */
  followUp(route: Route, text: string): Promise<boolean> {
    return this.forward(route, "follow_up", text);
  }

  /** Tells each conversation about its interrupted tasks, once. Returns how many were told. */
  async reportInterrupted(): Promise<number> {
    // Only web conversations can be told; tasks from other chats stay for whatever serves them.
    const notices = await this.store.takeUnreported({ chat: WEB_CHAT });
    for (const notice of notices) {
      const route = await this.store.conversation(notice.chat, notice.user, notice.thread);
      await this.deliver(route, notice.text).catch(() => {});
    }
    return notices.length;
  }

  /**
   * Goes through the waiting messages. A person's message for a conversation whose run is going
   * here joins that run; on an idle conversation, the oldest message starts a run that takes
   * every person's message waiting behind it. With `joinOnly`, nothing else is done.
   */
  private async dispatch(joinOnly = false): Promise<number> {
    if (this.closed || (joinOnly && this.active.size === 0)) return 0;
    let started = 0;
    const chief = (await this.store.chief()).id;
    const waiting: { item: InboxItem; route: Route }[] = [];
    for (const item of await this.store.pending()) {
      const route = await this.store.conversation(item.chat, item.user, item.thread);
      waiting.push({ item, route });
    }
    // People's messages go first; reports keep their order behind them.
    waiting.sort((a, b) => Number(fromPerson(b.item)) - Number(fromPerson(a.item)));
    for (const [index, { item, route }] of waiting.entries()) {
      const bot = route.bot ?? chief;
      const active = this.active.get(route.id);
      if (item.status === "rejected") {
        if (!joinOnly) await this.answerOnly(item, route, QUEUE_FULL);
      } else if (isControl(item)) {
        if (!joinOnly) await this.answerOnly(item, route, CONTROL_NOTICE);
      } else if (!WAITING.has(item.status)) {
        // Taken into a run started earlier in this pass.
      } else if (active) {
        if (fromPerson(item)) await this.join(active, item);
      } else if (!joinOnly && this.active.size < this.workers && !this.botBusy(bot)) {
        const first = item.status;
        if (!(await this.store.mark(item, "dispatching"))) continue;
        const members: Member[] = [];
        if (fromPerson(item)) {
          for (const later of waiting.slice(index + 1)) {
            const next = later.item;
            if (later.route.id !== route.id || !fromPerson(next) || isControl(next)) continue;
            if (!WAITING.has(next.status)) continue;
            const status = next.status;
            if (await this.store.mark(next, "dispatching")) {
              members.push({ item: next, waiting: status, steered: false });
            }
          }
        }
        this.launch(item, route, bot, first, members);
        started++;
      }
    }
    return started;
  }

  /** Looks for messages to add to the runs going here; another process may have taken them in. */
  private joinWaiting(): Promise<unknown> {
    const next = this.ticking.then(() => this.dispatch(true));
    this.ticking = next.catch(() => {});
    return next;
  }

  /**
   * Hands a person's message to the run going on its conversation. The session takes it once
   * the tool calls under way have finished, before the next model request. A message the run
   * cannot take stays waiting.
   */
  private join(active: Active, item: InboxItem): Promise<void> {
    const session = active.session;
    if (!session || active.closing || active.stopped) return Promise.resolve();
    const work = this.handOver(active, session, item).catch(() => {});
    active.joining.add(work);
    void work.finally(() => active.joining.delete(work));
    return work;
  }

  private async handOver(active: Active, session: AgentSession, item: InboxItem): Promise<void> {
    const waiting = item.status;
    if (!(await this.store.mark(item, "running"))) return;
    const member: Member = { item, waiting, steered: true };
    active.members.push(member);
    let taken = false;
    if (!active.stopped) {
      try {
        const reply = await session.request("steer", {
          message: item.text,
          key: keyOf(item),
          requireActive: true,
        });
        taken = reply.success;
      } catch {
        taken = false;
      }
    }
    if (taken) {
      await this.observer?.joined?.(item, active.item, active.bot).catch(() => {});
      return;
    }
    active.members.splice(active.members.indexOf(member), 1);
    await this.store.mark(item, waiting);
    active.requeued = true;
  }

  /** Whether the bot is running something here; other processes are found when the run starts. */
  private botBusy(bot: string): boolean {
    if (this.sessions.isBusy(bot)) return true;
    for (const active of this.active.values()) if (active.bot === bot) return true;
    return false;
  }

  /** Settles a message that gets a reply but no run. */
  private async answerOnly(item: InboxItem, route: Route, text: string): Promise<void> {
    if (!(await this.store.mark(item, "dispatching"))) return;
    try {
      await this.deliver(route, text);
      await this.store.mark(item, "completed");
    } catch {
      await this.store.mark(item, "delivery_failed");
    }
  }

  private launch(
    item: InboxItem,
    route: Route,
    bot: string,
    waiting: InboxStatus,
    members: Member[],
  ): void {
    const active: Active = {
      route,
      item,
      members,
      bot,
      waiting,
      session: undefined,
      closing: false,
      joining: new Set(),
      unread: new Set(),
      cleared: false,
      requeued: false,
      stopped: false,
      started: false,
      chores: new Set(),
      done: Promise.resolve(),
    };
    this.active.set(route.id, active);
    this.watch();
    const work = () => traced("prompt", () => this.run(active));
    active.done = (this.wrap ? this.wrap(work) : work()).finally(() => {
      this.active.delete(route.id);
      // Messages given back by the run wait on an idle conversation now.
      if (active.requeued && !this.closed) void this.tick().catch(() => {});
    });
  }

  /** Lets no more messages join, and waits for those being handed over. */
  private async closeJoining(active: Active): Promise<void> {
    active.closing = true;
    while (active.joining.size > 0) await Promise.allSettled([...active.joining]);
  }

  /**
   * Gives back the added messages the session never took: they wait for the next run, unless
   * the route's queue was cleared, which cancels them.
   */
  private async giveBack(active: Active): Promise<void> {
    const kept: Member[] = [];
    for (const member of active.members) {
      if (!member.steered || !active.unread.has(keyOf(member.item))) {
        kept.push(member);
        continue;
      }
      const back = active.cleared ? "cancelled" : member.waiting;
      if ((await this.store.mark(member.item, back)) && back !== "cancelled") {
        active.requeued = true;
      }
    }
    active.members = kept;
  }

  /** Moves every member still in `from` to `to`. */
  private async markMembers(active: Active, from: InboxStatus, to: InboxStatus): Promise<void> {
    for (const { item } of active.members) {
      if (item.status === from) await this.store.mark(item, to);
    }
  }

  private async run(active: Active): Promise<void> {
    const { item, route } = active;
    try {
      if (!(await this.store.mark(item, "running"))) {
        await this.markMembers(active, "dispatching", active.waiting);
        active.members = [];
        return;
      }
      if (item.run) await this.observer?.started(item, active.bot).catch(() => {});
      const batch: Member[] = [];
      for (const member of active.members) {
        if (await this.store.mark(member.item, "running")) batch.push(member);
      }
      active.members = batch;
      if (active.stopped) {
        await this.store.mark(item, "cancelled");
        await this.markMembers(active, "running", "cancelled");
        return;
      }
      // Hooks see the whole prompt as if one message had carried it.
      const asked = {
        ...item,
        text: everyItem(active)
          .map((m) => m.text)
          .join(JOINER),
      };
      const above = (await this.exchange?.before(route, asked).catch(() => "")) ?? "";
      if (active.stopped) {
        await this.store.mark(item, "cancelled");
        await this.markMembers(active, "running", "cancelled");
        return;
      }
      const answer = await this.sessions.prompt(route, above + asked.text, {
        onEvent: (e, source) => this.observe(active, e, source),
        run: item.run,
      });
      await this.closeJoining(active);
      await this.settleChores(active);
      await this.giveBack(active);
      // A run stopped from the page has moved on; its answer is not delivered. Stopping any of
      // the run's messages stops all of them.
      const ending: InboxItem[] = [];
      let stopped = false;
      for (const each of everyItem(active)) {
        if (await this.store.mark(each, "delivering")) ending.push(each);
        else stopped = true;
      }
      if (stopped) {
        for (const each of ending) await this.store.mark(each, "cancelled");
        return;
      }
      let text = answer.text || `Run ${answer.outcome}; no assistant text returned.`;
      if (answer.outcome !== "completed") text += `\n[Run ${answer.outcome}]`;
      for (const each of ending) {
        if (each.run) await this.observer?.answered(each, text).catch(() => {});
      }
      try {
        await this.deliver(route, text);
        for (const each of ending)
          await this.store.mark(each, answer.outcome satisfies InboxStatus);
      } catch {
        for (const each of ending) await this.store.mark(each, "delivery_failed");
      }
      if (answer.outcome === "completed") {
        const all = {
          ...item,
          text: everyItem(active)
            .map((m) => m.text)
            .join(JOINER),
        };
        try {
          this.exchange?.after(route, all, text);
        } catch {
          // Whatever listens must not change how the run ends.
        }
      }
    } catch (err) {
      await this.closeJoining(active);
      if (err instanceof BotBusy) {
        // Another process is running the bot: the messages wait for a later tick.
        await this.store.mark(item, active.waiting).catch(() => {});
        for (const member of active.members) {
          await this.store.mark(member.item, member.waiting).catch(() => {});
        }
        active.members = [];
        return;
      }
      // Once the session has the prompt, what it did is unknown; before that, nothing ran.
      const ended = active.started ? "uncertain" : "failed";
      for (const each of everyItem(active)) await this.store.mark(each, ended).catch(() => {});
      await this.sessions.abort(route).catch(() => {});
      let reason = COULD_NOT_START;
      if (err instanceof SetupError) reason = err.message;
      else if (!active.started) console.warn("A task could not start:", err);
      else console.warn("A task stopped partway:", err);
      await this.deliver(route, active.started ? INTERRUPTED : reason).catch(() => {});
    } finally {
      await this.closeJoining(active);
      await this.settleChores(active);
      for (const [id, open] of this.cards) {
        if (open.active !== active) continue;
        // A delegated session may still be waiting on it.
        await this.respond(open, false);
        await this.resolve(id, false, "run_closed");
      }
      for (const each of everyItem(active)) {
        if (each.run) await this.observer?.closed(each).catch(() => {});
      }
    }
  }

  private async settleChores(active: Active): Promise<void> {
    while (active.chores.size > 0) await Promise.allSettled([...active.chores]);
  }

  /** Passes a session event on and acts on approval requests and answers. */
  private observe(active: Active, e: SessionEvent, source: EventSource): void {
    if (!active.started) {
      active.started = true;
      active.session = source.session;
      // The messages that started with the run are in it now.
      for (const member of active.members) {
        const told = this.observer?.joined?.(member.item, active.item, active.bot);
        if (told) this.chore(active, told);
      }
      // A stop that came before the prompt reached the session could not abort it then.
      if (active.stopped) this.chore(active, this.sessions.abort(active.route));
    }
    if (e.type === "agent_settled") {
      for (const key of e.unread ?? []) active.unread.add(key);
    }
    const origin = { route: active.route, actor: active.item.actor };
    this.approvalEvent(origin, active, e, source);
  }

  /**
   * Takes an approval event from work a conversation started, such as a delegation or a
   * background agent. While the conversation's run is going, the card joins that run.
   */
  private relayed(origin: Origin, e: SessionEvent, source: EventSource): void {
    const active = this.active.get(origin.route.id);
    const joined = active && !active.stopped ? active : undefined;
    const from = joined ? { route: joined.route, actor: joined.item.actor } : origin;
    this.approvalEvent(from, joined, e, source);
  }

  private approvalEvent(
    origin: Origin,
    active: Active | undefined,
    e: SessionEvent,
    source: EventSource,
  ): void {
    try {
      this.sink.event(origin.route, e, { run: active?.item.run ?? null, bot: source.bot });
    } catch {
      // A failing page must not stop the run.
    }
    if (e.type === "approval_requested") {
      this.chore(active, this.ask(origin, active, source, e));
    } else if (e.type === "approval_resolved") {
      const open = this.cards.get(e.approvalId);
      if (open && !open.deciding) {
        this.chore(open.active, this.resolve(e.approvalId, e.allow, "worker"));
      }
    }
  }

  /** Tracks approval work, with the run when there is one so it settles before the run closes. */
  private chore(active: Active | undefined, work: Promise<unknown>): void {
    const tracked = work.then(
      () => {},
      () => {},
    );
    const set = active ? active.chores : this.loose;
    set.add(tracked);
    void tracked.finally(() => set.delete(tracked));
  }

  /** Records an approval request and shows it; one that cannot be shown is denied. */
  private async ask(
    origin: Origin,
    active: Active | undefined,
    asker: EventSource,
    e: ApprovalRequest,
  ): Promise<void> {
    const { route, actor } = origin;
    await this.store.addApproval({
      id: e.approvalId,
      chat: route.chat,
      user: actor,
      thread: route.thread,
      run: SESSION_RUN,
      tool: e.tool,
      digest: e.digest,
      expires: e.expiresAt,
    });
    const card: ApprovalCard = {
      id: e.approvalId,
      tool: e.tool,
      preview: e.preview,
      digest: e.digest,
      expiresAt: e.expiresAt,
      run: active?.item.run ?? null,
      bot: asker.bot,
    };
    const open: OpenCard = {
      card,
      route,
      actor,
      asker,
      active,
      deciding: false,
      timer: undefined,
    };
    this.cards.set(card.id, open);
    this.arm(open);
    this.watch();
    try {
      await this.sink.approval(route, card);
    } catch {
      open.deciding = true;
      await this.respond(open, false);
      await this.resolve(card.id, false, "delivery_failed");
    }
  }

  /**
   * While runs or cards are open here, looks in the database now and then for what other
   * processes did to them: a hosted page's next request may reach any process, so an answer or a
   * stop can be recorded somewhere else than where the run is.
   */
  private watch(): void {
    if (this.watcher) return;
    this.watcher = setInterval(() => void this.look(), this.watchMs);
    this.watcher.unref();
  }

  private async look(): Promise<void> {
    if (this.watching) return;
    if (this.active.size === 0 && this.cards.size === 0) {
      clearInterval(this.watcher);
      this.watcher = undefined;
      return;
    }
    this.watching = true;
    try {
      await this.answeredElsewhere();
      await this.stoppedElsewhere();
      await this.joinWaiting();
    } catch {
      // The database may be briefly out of reach; the next look tries again.
    } finally {
      this.watching = false;
    }
  }

  /** Passes on decisions written by other processes to the sessions waiting here. */
  private async answeredElsewhere(): Promise<void> {
    const waiting = [...this.cards].filter(([, open]) => !open.deciding).map(([id]) => id);
    for (const [id, allowed] of await this.store.approvalDecisions(waiting)) {
      const open = this.cards.get(id);
      if (!open || open.deciding) continue;
      open.deciding = true;
      const settle = async () => {
        await this.respond(open, allowed);
        // The record already holds the decision; this closes the card and tells the page.
        await this.resolve(id, allowed, "user");
      };
      this.chore(open.active, settle());
    }
  }

  /** Stops runs here that a request in another process stopped. */
  private async stoppedElsewhere(): Promise<void> {
    const going = [...this.active.values()].filter((active) => !active.stopped);
    const found = await this.store.inboxStatuses(
      going.flatMap((active) => everyItem(active).map((item) => item.id)),
    );
    for (const active of going) {
      const stopped = everyItem(active).some((item) => {
        const status = found.get(item.id);
        return status !== undefined && STOPPED_ELSEWHERE.has(status);
      });
      if (stopped && !active.stopped) {
        void this.halt(active.route, active).catch(() => {});
      }
    }
  }

  /** Sets the card's timer for its deadline, by the store clock. */
  private arm(open: OpenCard): void {
    const left = (open.card.expiresAt - this.store.ctx.clock()) * 1000;
    // A longer delay would overflow the timer; the timer then fires early and sets itself again.
    open.timer = setTimeout(
      () => void this.expire(open.card.id),
      Math.min(MAX_TIMER, Math.max(0, left)),
    );
    open.timer.unref();
  }

  /** Denies an approval nobody answered in time. */
  private async expire(id: string): Promise<void> {
    const open = this.cards.get(id);
    if (!open || open.deciding) return;
    if (this.store.ctx.clock() < open.card.expiresAt) {
      this.arm(open);
      return;
    }
    open.deciding = true;
    await this.respond(open, false);
    await this.resolve(id, false, "expired");
  }

  /** Gives the session that asked the answer; false when it could not take it. */
  private async respond(open: OpenCard, allow: boolean): Promise<boolean> {
    try {
      const reply = await open.asker.session.request("respond_to_approval", {
        approvalId: open.card.id,
        allow,
      });
      return reply.success;
    } catch {
      return false;
    }
  }

  /** Closes the card and records the decision. */
  private async resolve(id: string, allow: boolean, source: string): Promise<void> {
    const open = this.cards.get(id);
    if (!open) return;
    this.cards.delete(id);
    clearTimeout(open.timer);
    await this.store.decide(id, allow, source).catch(() => {});
    await this.sink.resolved?.(open.route, open.card, allow).catch(() => {});
  }

  private async forward(
    route: Route,
    command: "steer" | "follow_up",
    text: string,
  ): Promise<boolean> {
    const active = this.active.get(route.id);
    if (!active || active.stopped) return false;
    const session = await this.sessions.sessionFor(route);
    const reply = await session.request(command, { message: text, requireActive: true });
    return reply.success;
  }

  /** Logs the answer on the route and sends it. */
  private async deliver(route: Route, text: string): Promise<void> {
    await this.store.logMessage(route, text, "out");
    await this.sink.send(route, text);
  }
}

/** The message that started the run, then the others run with it. */
function everyItem(active: Active): InboxItem[] {
  return [active.item, ...active.members.map((member) => member.item)];
}

/** The name a message added to a running session goes by there. */
function keyOf(item: InboxItem): string {
  return item.id.toString();
}
