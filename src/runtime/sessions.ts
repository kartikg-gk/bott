import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readSync, writeFileSync } from "node:fs";
import { appendFile, mkdir, rm, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { ToolCall } from "../agent/engine.ts";
import { buildSystem } from "../agent/instructions.ts";
import { instructionGuard, type Policy } from "../agent/policy.ts";
import { WARM_SECONDS, warmSeconds } from "../agent/providers/caching.ts";
import type { ModelProvider } from "../agent/providers/types.ts";
import { recap } from "../agent/recap.ts";
import {
  AgentSession,
  APPROVAL_SECONDS,
  type HostTool,
  type HostToolCall,
  type Outcome,
  type SessionEvent,
  type SessionState,
} from "../agent/session.ts";
import { jsonlSessionStore, memorySessionStore, type SessionStore } from "../agent/sessionStore.ts";
import { loadSkills, type Skill } from "../agent/skills.ts";
import { claudeCodeTool } from "../agent/tools/claudeCode.ts";
import { fileTools } from "../agent/tools/files.ts";
import { shellTool } from "../agent/tools/shell.ts";
import type { Workspace } from "../agent/tools/workspace.ts";
import { errorOutput, type ToolOutput, type ToolSpec } from "../agent/tools.ts";
import { emptyUsage, type TranscriptEntry, textOf } from "../agent/transcript.ts";
import { type BotApps, LOAD_PLUGIN } from "../apps/access.ts";
import { type Bot, botRoot, MEMORY_FILES, systemAddition, workspaceDir } from "../bots/bots.ts";
import type { FolderMirror } from "../bots/folders.ts";
import { NoteShelf } from "../bots/notes.ts";
import {
  noteDetail,
  type Profile,
  profile,
  type ReplyDetails,
  recordChat,
  rememberSession,
  STYLES,
  savedSession,
} from "../bots/profiles.ts";
import { type BotSecrets, secretNameProblem } from "../bots/secrets.ts";
import { ensureStarters } from "../bots/starters.ts";
import type { UploadShelf } from "../bots/uploads.ts";
import { type BotBrowser, browserTools } from "../browser/tools.ts";
import { type ComputerFactory, makeComputer } from "../computers/index.ts";
import type { ComputerKey, ComputerProvider } from "../computers/keys.ts";
import { type ComputerSettings, computerName, computerSettings } from "../computers/settings.ts";
import { Lease } from "../db/leases.ts";
import { TurnLock } from "../lock.ts";
import type { Route } from "../store/routes.ts";
import type { Store } from "../store/store.ts";
import { observeEvent } from "../tracing.ts";
import { SetupError } from "./errors.ts";
import { answerOwnCall, OWN_TOOL_NAMES, ownTools } from "./ownTools.ts";
import { PLANS, type PlanName, runPlanTurn } from "./plans.ts";
import {
  MAX_NOTICE_TEXT,
  NOTIFY,
  NoticeLimit,
  notifyInput,
  notifyTool,
  REQUEST_SECRET,
  requestSecretTool,
  secretRequestInput,
} from "./runTools.ts";
import { type Agents, answerTeamCall, jobTools, teamTools } from "./team.ts";

export interface RuntimeConfig {
  stateDir: string;
  projectDir: string;
  /** Where session files go; null keeps transcripts in memory (hosted). */
  sessionsDir: string | null;
  policy: Policy;
  model: string;
  /**
   * Seconds a conversation keeps its session between messages. Left out, it lasts while the
   * provider's prompt cache is likely still warm; after that the next message starts a new
   * session that holds only a short recap.
   */
  idleSeconds?: number | undefined;
  /** How long an approval waits for an answer before it is denied; 300 when not given. */
  approvalSeconds?: number;
  /** Where bots' commands run; this machine when left out. */
  computer?: ComputerSettings;
  /** How hard models think when a conversation has not chosen; off when left out. */
  thinking?: string | undefined;
}

/** Makes the model provider a bot's session talks to. */
export type ProviderFactory = (bot: Bot, profile: Profile) => ModelProvider;

/** The session an event came from and the bot it runs, so an answer can reach it. */
export interface EventSource {
  session: AgentSession;
  bot: string;
}

export type EventObserver = (event: SessionEvent, source: EventSource) => void;

export interface PromptOptions {
  onEvent?: EventObserver | undefined;
  /** The web run this prompt answers; the bot's browser for it closes when the prompt ends. */
  run?: string | null | undefined;
}

/** Who started a piece of work: the conversation it belongs to and the person who asked. */
export interface Origin {
  route: Route;
  actor: number;
}

/** Takes the approval events of work started from a conversation, such as a delegation. */
export type ApprovalRelay = (origin: Origin, event: SessionEvent, source: EventSource) => void;

export interface Answer {
  text: string;
  outcome: Outcome;
  /** What the run did on the way, kept with the reply so the chat can show it later. */
  details?: ReplyDetails;
}

/** What a route's conversation looks like, whether or not its session is loaded. */
export interface RouteState {
  sessionId: string | null;
  sessionFile: string | null;
  model: { provider: string | null; id: string | null };
  isStreaming: boolean;
  messageCount?: number;
}

/** A delegated run that did not complete; the answer holds whatever it said or the error. */
export class RunFailed extends Error {
  constructor(
    readonly outcome: Outcome,
    readonly answer: string,
  ) {
    super(answer || `The run ended ${outcome}.`);
  }
}

/** The bot is running a prompt or delegation here or in another process. */
export class BotBusy extends Error {
  constructor() {
    super("This bot is busy; wait until it is done.");
  }
}

/** How long a bot's database hold lasts without renewal; it is renewed well before then. */
const BOT_LEASE_SECONDS = 60;

const BASE =
  "You are an assistant working for the person in this conversation. Use your tools to read " +
  "and change files and run commands in your workspace. Be accurate, and say what you did.";

const SWEEP_SECONDS = 60;

interface Built {
  system: string;
  tools: ToolSpec[];
  skills: Skill[];
  profile: Profile;
  /** The apps the bot may load: granted to it and ready to use. */
  apps: string[];
  /** Which browser tools the bot gets: none without a key, only reads in a read-only run. */
  browser: "none" | "read" | "all";
  /** Changes whenever anything the session was built from changes. */
  signature: string;
}

/** A loaded session and the one reader that takes its events. */
class Live {
  listener: ((event: SessionEvent) => void) | undefined;
  busy = false;
  /** Stops the turn a subscription plan's CLI is running for this session, if any. */
  stopPlan: AbortController | undefined;

  constructor(
    readonly session: AgentSession,
    readonly botId: string,
    readonly signature: string,
    readonly sessionFile: string | null,
    public touched: number,
    /** The provider and model it was opened with, which decide how long it is kept. */
    readonly provider: string,
    readonly model: string,
    /** Nobody is watching its runs: a schedule, watcher or background job. */
    readonly unattended = false,
  ) {
    void this.pump();
  }

  private async pump(): Promise<void> {
    for await (const event of this.session.events()) this.listener?.(event);
  }
}

const routeKey = (id: number) => `route:${id}`;
const sessionKey = (id: string) => `session:${id}`;
/** The lock a route runs under: its session, or its file's session when only the file is known. */
const keyOf = (route: Route) => {
  if (route.session) return sessionKey(route.session);
  if (route.sessionFile) return sessionKey(basename(route.sessionFile, ".jsonl"));
  return routeKey(route.id);
};

/** Keeps one agent session per conversation and runs its prompts one at a time. */
export class SessionManager {
  private readonly live = new Map<string, Live>();
  private readonly delegations = new Set<Live>();
  private readonly locks = new Map<string, TurnLock>();
  private readonly workspaces = new Map<string, Workspace>();
  private readonly creating = new TurnLock();
  /** Bots running a prompt or delegation in this process. */
  private readonly activeBots = new Set<string>();
  /** Bots running scheduled or event work in this process. */
  private readonly scheduledBots = new Set<string>();
  /** Hosted transcripts, kept for as long as this manager lives. */
  private readonly memory = memorySessionStore();
  private readonly timer: NodeJS.Timeout;
  /** Background work the chief's cancel_task can stop; set by whatever runs it. */
  agents: Agents | undefined;
  /** Where approvals asked by delegations and background agents go; set by whatever shows them. */
  approvals: ApprovalRelay | undefined;
  /** The apps bots may use; set by whatever composes the server. Without it bots get no apps. */
  apps: BotApps | undefined;
  /** Where a hosted server keeps bot notes and skills; filled into the folders before a build. */
  folders: FolderMirror | undefined;
  /** The account's web browsers for bots; without it bots get no browser tools. */
  browser: BotBrowser | undefined;
  /** The run each working bot's browser belongs to, by bot. */
  private readonly browserRuns = new Map<string, string>();
  /** Where a hosted server without sandboxes keeps files sent to bots; laid out before a build. */
  uploads: UploadShelf | undefined;
  /** The account's bot secrets; without it bots cannot ask for or use any. */
  secrets: BotSecrets | undefined;
  /**
   * The account's own key for its bots' remote computers, and which service it is for; set by
   * whatever composes the server. Without it the server's own key settings are used.
   */
  computerKey: (() => Promise<ComputerKey | null>) | undefined;
  /**
   * The account's subscription plan when it chose one as its bots' model; set by whatever
   * composes the server. A plan hands each whole turn to that plan's CLI on the bot's computer.
   */
  plan: (() => Promise<{ plan: PlanName; model: string | null } | null>) | undefined;
  /** The service the account's key was last seen for; it decides which sandbox bots get. */
  private chosen: ComputerProvider | null = null;
  /** How many progress notes each run has posted. */
  private readonly notices = new NoticeLimit();

  constructor(
    private readonly config: RuntimeConfig,
    private readonly store: Store,
    private readonly providers: ProviderFactory,
    private readonly computers: ComputerFactory = makeComputer,
  ) {
    const every = Math.max(1, Math.min(config.idleSeconds ?? WARM_SECONDS, SWEEP_SECONDS));
    this.timer = setInterval(() => this.sweep(), every * 1000);
    this.timer.unref();
  }

  /** The bot's computer, made the first time it is asked for and reused after that. */
  workspaceFor(bot: Pick<Bot, "id" | "chief">): Workspace {
    let found = this.workspaces.get(bot.id);
    if (!found) {
      const accountKey = this.computerKey;
      found = this.computers(this.computerSettingsNow, {
        instance: this.store.ctx.instance,
        bot,
        hostRoot: workspaceDir(this.config.stateDir, this.config.projectDir, bot),
        memoryDir: join(botRoot(this.config.stateDir, bot), "memory"),
        ...(accountKey ? { accountKey: async () => (await accountKey())?.key ?? null } : {}),
      });
      this.workspaces.set(bot.id, found);
    }
    return found;
  }

  /** The bot's computer, with its workspace folder made, so files can go in before a first run. */
  async preparedWorkspace(bot: Pick<Bot, "id" | "chief">): Promise<Workspace> {
    await this.hasComputer();
    await mkdir(workspaceDir(this.config.stateDir, this.config.projectDir, bot), {
      recursive: true,
    });
    return this.workspaceFor(bot);
  }

  /** Whether bots work on sandboxed computers: containers and sandboxes are, this machine is not. */
  get sandboxed(): boolean {
    return this.settings.executor !== "local";
  }

  private get settings(): ComputerSettings {
    return this.config.computer ?? computerSettings({});
  }

  /** Whether bots' computers are remote sandboxes, which an account's own key may choose. */
  private get remote(): boolean {
    const { executor } = this.settings;
    return executor === "daytona" || executor === "e2b";
  }

  /** The settings bots' computers are made from: the account's chosen service, when it has one. */
  private get computerSettingsNow(): ComputerSettings {
    return this.remote && this.chosen ? { ...this.settings, executor: this.chosen } : this.settings;
  }

  /** Which calls touch the bot's notes or skills, as its computer sees them. */
  private instructionsGuard(bot: Bot): (call: ToolCall) => boolean {
    const ws = this.workspaceFor(bot);
    const root = botRoot(this.config.stateDir, bot);
    const roots = this.sandboxed
      ? ws.memoryPath
        ? [ws.memoryPath]
        : []
      : [join(root, "memory"), join(root, "skills"), join(this.config.stateDir, "skills")];
    return instructionGuard({
      root: ws.root,
      roots,
      posix: this.sandboxed,
      windows: process.platform === "win32" && !this.sandboxed,
    });
  }

  /**
   * Whether bots can reach a computer: always, unless their computers are sandboxes on the
   * account's own key and no key is saved yet. Learns which service the key is for on the way;
   * when that changes, computers made for the other service are let go.
   */
  private async hasComputer(): Promise<boolean> {
    if (!this.remote || !this.computerKey) return true;
    const found = await this.computerKey();
    if (!found) return false;
    if (found.provider !== this.chosen) {
      const before = [...this.workspaces.values()];
      this.workspaces.clear();
      this.chosen = found.provider;
      await Promise.allSettled(before.map((ws) => ws.stop()));
    }
    return true;
  }

  /** Copies a saved note into a sandbox, which keeps its own copy of the notes. */
  private async mirrorNote(bot: Pick<Bot, "id">, file: string, text: string): Promise<void> {
    if (!this.remote || !(await this.hasComputer())) return;
    const ws = this.workspaces.get(bot.id);
    if (ws?.memoryPath) await ws.writeFile(`${ws.memoryPath}/${file}`, text);
  }

  /** Deletes the bot's computer, once nothing is running on the bot. */
  async removeComputer(bot: Pick<Bot, "id" | "chief">): Promise<void> {
    const release = await this.holdBot(bot.id, false);
    try {
      await this.dropComputer(bot);
    } finally {
      await release();
    }
  }

  /**
   * Removes a temporary bot with its computer, rows and folder. Kept bots and the chief are
   * refused before anything is touched. Returns false when the bot is already gone.
   */
  async removeBot(id: string): Promise<boolean> {
    const found = await this.store.bot(id);
    if (!found) return false;
    if (found.chief) throw new Error("The chief of staff cannot be removed");
    if (!found.temporary) throw new Error("Only a temporary bot can be removed");
    const release = await this.holdBot(id, false);
    try {
      await this.dropComputer(found);
      const removed = await this.store.removeBot(id);
      await rm(botRoot(this.config.stateDir, found), { recursive: true, force: true });
      return removed;
    } finally {
      await release();
    }
  }

  private async dropComputer(bot: Pick<Bot, "id" | "chief">): Promise<void> {
    this.restartIdle(bot.id);
    // Without the account's key there is no sandbox to remove.
    if (await this.hasComputer()) await this.workspaceFor(bot).remove();
    this.workspaces.delete(bot.id);
  }

  /** The route's session: the live one when it is current, otherwise loaded from where it was saved. */
  async sessionFor(route: Route): Promise<AgentSession> {
    return (await this.liveFor(route.id)).live.session;
  }

  /** Whether this process is running a prompt or delegation on the bot. */
  isBusy(botId: string): boolean {
    return this.activeBots.has(botId);
  }

  /**
   * Runs one prompt on the route. A prompt waits for its bot's other work in this process, and
   * throws `BotBusy` when another process is running the bot.
   */
  async prompt(route: Route, text: string, opts: PromptOptions = {}): Promise<Answer> {
    const releaseBot = await this.holdRouteBot(route.id);
    let release: (() => void) | undefined;
    let live: Live | undefined;
    let browsing: { bot: string; run: string } | undefined;
    try {
      release = await this.lockRoute(route.id);
      const found = await this.liveFor(route.id);
      live = found.live;
      live.busy = true;
      browsing = this.startBrowsing(found.bot.id, opts.run);
      await recordChat(this.store, found.bot.id, "user", text);
      const answer = await this.run(live, text, opts.onEvent);
      await this.persist(found.route, found.bot, live);
      await recordChat(this.store, found.bot.id, "assistant", answer.text, answer.details);
      return answer;
    } finally {
      if (live) {
        live.busy = false;
        live.touched = this.now();
      }
      await this.endBrowsing(browsing);
      release?.();
      await releaseBot();
    }
  }

  /** Stops the route's running prompt, if any. */
  async abort(route: Route): Promise<void> {
    const current = await this.current(route.id);
    const live = this.live.get(keyOf(current));
    live?.stopPlan?.abort();
    await live?.session.request("abort");
  }

  async state(route: Route): Promise<RouteState> {
    const current = await this.current(route.id);
    const live = this.live.get(keyOf(current));
    if (live) {
      const reply = await live.session.request("get_state");
      const state = reply.data as SessionState;
      return { ...state, sessionFile: live.sessionFile };
    }
    return {
      sessionId: current.session,
      sessionFile: current.sessionFile,
      model: { provider: current.provider, id: current.model },
      isStreaming: false,
    };
  }

  /** Forgets the route's session so its next prompt starts a new one. */
  async fresh(route: Route): Promise<Route> {
    const release = await this.lockRoute(route.id);
    try {
      const current = await this.current(route.id);
      this.drop(keyOf(current));
      // A transcript in another format is kept for reading; only our own files are removed.
      if (
        this.config.sessionsDir !== null &&
        current.sessionFile &&
        ownFormat(current.sessionFile)
      ) {
        await unlink(current.sessionFile).catch((err: NodeJS.ErrnoException) => {
          if (err.code !== "ENOENT") throw err;
        });
      }
      return await this.store.persistRoute(current, {
        session: null,
        sessionFile: null,
        title: null,
      });
    } finally {
      release();
    }
  }

  /**
   * Starts the route on a new session that already holds `entries`. Only transcripts kept in
   * memory (hosted) are seeded; with session files the route keeps its own session.
   */
  async seed(route: Route, entries: TranscriptEntry[]): Promise<Route> {
    if (this.config.sessionsDir !== null) return route;
    const earlier = (await this.current(route.id)).session;
    const cleared = await this.fresh(route);
    // The session this replaces is never resumed, so its transcript is let go.
    if (earlier) this.memory.forget(earlier);
    const id = randomUUID();
    await this.memory.replace(id, entries);
    return this.store.persistRoute(cleared, { session: id, sessionFile: null });
  }

  /** Points the route at another bot, resuming whatever that bot had on this route. */
  async switchBot(route: Route, bot: Pick<Bot, "id">): Promise<Route> {
    const release = await this.lockRoute(route.id);
    try {
      return await this.store.switchBot(await this.current(route.id), bot.id);
    } finally {
      release();
    }
  }

  /** Runs one task on another bot's saved session and returns its answer. */
  async delegate(
    route: Route,
    bot: Pick<Bot, "id">,
    task: string,
    opts: PromptOptions & { policy?: Policy; signal?: AbortSignal | undefined } = {},
  ): Promise<string> {
    const target = await this.store.bot(bot.id);
    if (!target) throw new Error("The bot was deleted");
    const from = await this.store.getRoute(route.id);
    if (from?.bot === target.id) {
      throw new Error("A bot cannot delegate back into a workspace that is still running");
    }
    const answer = await this.onSaved(route, target, task, { ...opts, readOnly: false });
    if (answer.outcome !== "completed") throw new RunFailed(answer.outcome, answer.text);
    return answer.text;
  }

  /**
   * Runs a background task on the bot's saved session and saves it afterwards, as a delegation
   * does. A read-only run is given only the tools that change nothing. Without a policy the
   * gateway's own applies. Aborting `signal` stops the run. Throws `BotBusy` when the bot is
   * already working. A detached run starts from an empty session and leaves neither a saved
   * session nor chat lines behind.
   */
  async background(
    route: Route,
    bot: Pick<Bot, "id">,
    task: string,
    opts: PromptOptions & {
      policy?: Policy | undefined;
      readOnly: boolean;
      signal: AbortSignal;
      detached?: boolean;
      /** Nobody can answer approvals during this run, so calls needing one are refused. */
      unattended?: boolean;
      /**
       * Scheduled or event work. It starts only while no person's work holds the bot, then runs
       * in a conversation of its own and holds the bot only against other scheduled work, so a
       * person's message to the bot never waits for it.
       */
      scheduled?: boolean;
    },
  ): Promise<Answer> {
    const target = await this.store.bot(bot.id);
    if (!target) throw new Error("The bot was deleted");
    return this.onSaved(route, target, task, opts);
  }

  /**
   * Runs one task on the bot's saved session, or a new one, and saves where it is. The bot is
   * held for the whole run, so the saved session is read and written by one run at a time. A
   * session with no file has nowhere to be resumed from, so its transcript is freed at the end.
   */
  private async onSaved(
    route: Route,
    target: Bot,
    task: string,
    opts: PromptOptions & {
      policy?: Policy | undefined;
      readOnly: boolean;
      signal?: AbortSignal;
      detached?: boolean;
      unattended?: boolean;
      scheduled?: boolean;
    },
  ): Promise<Answer> {
    const scheduled = opts.scheduled === true;
    const releaseBot = scheduled
      ? await this.holdScheduled(target.id)
      : await this.holdBot(target.id, false);
    let id: string | undefined;
    let sessionFile: string | null = null;
    let release: (() => void) | undefined;
    let live: Live | undefined;
    let browsing: { bot: string; run: string } | undefined;
    const stop = () => void live?.session.request("abort").catch(() => {});
    opts.signal?.addEventListener("abort", stop, { once: true });
    try {
      const detached = opts.detached === true;
      // Scheduled work never resumes the session people and delegations share.
      const own = detached || scheduled;
      const saved =
        this.config.sessionsDir === null || own ? null : await savedFile(this.store, target.id);
      id = saved ? basename(saved, ".jsonl") : randomUUID();
      sessionFile = saved ?? (own ? null : await this.newFile(id));
      if (!saved && sessionFile) await rememberSession(this.store, target.id, { sessionFile });
      release = await this.lockFor(sessionKey(id)).enter();
      // A cached copy would miss this run's messages; it reloads on its next use.
      this.drop(sessionKey(id));
      const built = await this.build(target);
      const tools = opts.readOnly ? built.tools.filter((t) => t.readOnly) : built.tools;
      const browser = opts.readOnly && built.browser === "all" ? "read" : built.browser;
      browsing = this.startBrowsing(target.id, null);
      live = await this.create(target, { ...built, tools, browser }, id, sessionFile, {
        model: this.config.model,
        policy: opts.policy,
        route,
        unattended: opts.unattended === true,
      });
      live.busy = true;
      this.delegations.add(live);
      if (!detached) await recordChat(this.store, target.id, "user", task);
      // Nothing awaits between this check and the prompt, so a stop cannot fall between them.
      if (opts.signal?.aborted) return { text: "", outcome: "cancelled" };
      const answer = await this.run(live, task, opts.onEvent);
      if (!own) await rememberSession(this.store, target.id, { sessionFile });
      if (!detached) {
        await recordChat(this.store, target.id, "assistant", answer.text, answer.details);
      }
      return answer;
    } finally {
      opts.signal?.removeEventListener("abort", stop);
      await this.endBrowsing(browsing);
      if (live) {
        live.busy = false;
        live.listener = undefined;
        this.delegations.delete(live);
      }
      if (id !== undefined) {
        // Anything loaded while this ran missed its messages.
        this.drop(sessionKey(id));
        if (sessionFile === null) {
          this.memory.forget(id);
          this.locks.delete(sessionKey(id));
        }
      }
      release?.();
      await releaseBot();
    }
  }

  /**
   * Runs work on a new session of the bot that has only `hostTools`: no files, shell, apps,
   * browser, skills or saved transcript, and nobody to approve anything. It uses the bot's
   * provider and the server's model, holds the bot like any other run (throwing `BotBusy` when it
   * works elsewhere), and leaves no chat lines. `work` gets `ask`, which sends one prompt and
   * waits for its answer, so a job can follow up on what the model did.
   */
  async confined<T>(
    bot: Bot,
    opts: {
      system: string;
      hostTools: HostTool[];
      answer: (call: HostToolCall, signal: AbortSignal) => Promise<ToolOutput>;
      signal?: AbortSignal | undefined;
    },
    work: (ask: (text: string) => Promise<Answer>) => Promise<T>,
  ): Promise<T> {
    const release = await this.holdBot(bot.id, false);
    let live: Live | undefined;
    const stop = () => void live?.session.request("abort").catch(() => {});
    opts.signal?.addEventListener("abort", stop, { once: true });
    try {
      const provider = this.providers(bot, await profile(this.store, bot.id));
      const session = await AgentSession.open({
        id: randomUUID(),
        providers: { [provider.id]: provider },
        provider: provider.id,
        model: this.config.model,
        system: opts.system,
        tools: [],
        hostTools: opts.hostTools,
        answerHostTool: opts.answer,
        policy: "auto",
        store: memorySessionStore(),
        clock: () => this.now(),
        unattended: true,
        thinking: this.config.thinking,
      });
      live = new Live(session, bot.id, "", null, this.now(), provider.id, this.config.model);
      live.busy = true;
      this.delegations.add(live);
      const current = live;
      return await work(async (text) => {
        if (opts.signal?.aborted) return { text: "", outcome: "cancelled" };
        return this.run(current, text);
      });
    } finally {
      opts.signal?.removeEventListener("abort", stop);
      if (live) {
        live.busy = false;
        live.listener = undefined;
        this.delegations.delete(live);
      }
      await release();
    }
  }

  /**
   * An observer that hands a run's approval events to `approvals` on behalf of the conversation
   * that started the run. Without a relay nobody answers them and their deadline denies them.
   */
  relayApprovals(route: Route, actor: number): EventObserver {
    return (event, source) => {
      if (event.type !== "approval_requested" && event.type !== "approval_resolved") return;
      this.approvals?.({ route, actor }, event, source);
    };
  }

  /** How many transcripts are held in memory, for conversations without session files. */
  transcriptsInMemory(): number {
    return this.memory.size();
  }

  /** Closes idle sessions (only the bot's, when given) so changed settings apply on next use. */
  restartIdle(botId?: string): void {
    for (const [key, live] of this.live) {
      if (live.busy || (botId !== undefined && live.botId !== botId)) continue;
      this.live.delete(key);
    }
  }

  /** Closes sessions nobody has used for as long as they keep (see `idleSeconds`). */
  sweep(now: number = this.now()): void {
    for (const [key, live] of this.live) {
      if (!live.busy && now - live.touched > this.keepsFor(live.provider, live.model)) {
        this.live.delete(key);
      }
    }
  }

  /** How long a session on this provider and model is kept between messages. */
  private keepsFor(provider: string | null, model: string | null): number {
    return this.config.idleSeconds ?? warmSeconds(provider, model);
  }

  /**
   * Moves a conversation whose session has gone unused for too long onto a new session that
   * starts with a recap of the latest exchanges. A session file stays where it is, so the
   * full conversation can still be resumed; a transcript held in memory is let go.
   */
  private async restartCold(route: Route, cached: Live | undefined): Promise<Route> {
    const id = route.session;
    if (id === null || cached?.busy) return route;
    const last = cached?.touched ?? route.updated;
    const provider = cached?.provider ?? route.provider;
    const model = cached?.model ?? route.model ?? this.config.model;
    if (this.now() - last <= this.keepsFor(provider, model)) return route;
    const before = await this.storeFor(route.sessionFile).load(id);
    if (before.length === 0) return route;
    const next = randomUUID();
    const sessionFile = await this.newFile(next);
    await this.storeFor(sessionFile).replace(next, recap(before));
    this.drop(sessionKey(id));
    if (sessionFile === null) this.memory.forget(id);
    // Whoever waits on the route's lock now shares it under the new session's name.
    if (!this.locks.has(sessionKey(next)))
      this.locks.set(sessionKey(next), this.lockFor(keyOf(route)));
    return this.store.persistRoute(route, { session: next, sessionFile });
  }

  /** Notes which run the bot's browser belongs to while it works. */
  private startBrowsing(bot: string, run: string | null | undefined): { bot: string; run: string } {
    const owned = { bot, run: run ?? `local-${randomUUID()}` };
    this.browserRuns.set(bot, owned.run);
    return owned;
  }

  /** Closes the browser the bot used in the run that just ended. */
  private async endBrowsing(owned: { bot: string; run: string } | undefined): Promise<void> {
    if (!owned) return;
    if (this.browserRuns.get(owned.bot) === owned.run) this.browserRuns.delete(owned.bot);
    this.notices.end(owned.run);
    await this.browser?.end(owned.run).catch(() => {});
  }

  async close(): Promise<void> {
    clearInterval(this.timer);
    const running = [...this.live.values(), ...this.delegations].filter((l) => l.busy);
    this.live.clear();
    await Promise.allSettled(running.map((l) => l.session.request("abort")));
    const runs = [...new Set(this.browserRuns.values())];
    this.browserRuns.clear();
    await Promise.allSettled(runs.map((run) => this.browser?.end(run)));
    // Stopping keeps each computer's files; it starts again on next use.
    await Promise.allSettled([...this.workspaces.values()].map((ws) => ws.stop()));
  }

  private now(): number {
    return this.store.ctx.clock();
  }

  private lockFor(key: string): TurnLock {
    let lock = this.locks.get(key);
    if (!lock) {
      lock = new TurnLock();
      this.locks.set(key, lock);
    }
    return lock;
  }

  /** Holds the bot the route is on, rechecking in case the route moved to another while waiting. */
  private async holdRouteBot(routeId: number): Promise<() => Promise<void>> {
    for (;;) {
      const botId = await this.botOf(await this.current(routeId));
      const release = await this.holdBot(botId, true);
      if ((await this.botOf(await this.current(routeId))) === botId) return release;
      await release();
    }
  }

  private async botOf(route: Route): Promise<string> {
    return route.bot ?? (await this.store.chief()).id;
  }

  /**
   * Holds a bot for one run: in this process by its lock, and across processes by a database
   * lease kept alive while the run lasts. Without `wait`, a bot busy here is refused at once.
   */
  private async holdBot(botId: string, wait: boolean): Promise<() => Promise<void>> {
    if (!wait && this.activeBots.has(botId)) throw new BotBusy();
    const unlock = await this.lockFor(`bot:${botId}`).enter();
    this.activeBots.add(botId);
    const lease = new Lease(this.store.ctx.db, `bot-${botId}`, {
      ttlSeconds: BOT_LEASE_SECONDS,
      clock: () => this.now() * 1000,
    });
    let held = false;
    try {
      held = await lease.acquire();
    } finally {
      if (!held) {
        this.activeBots.delete(botId);
        unlock();
      }
    }
    if (!held) throw new BotBusy();
    const renewal = setInterval(
      () => void lease.renew().catch(() => {}),
      (BOT_LEASE_SECONDS * 1000) / 3,
    );
    renewal.unref();
    return async () => {
      clearInterval(renewal);
      try {
        await lease.release();
      } catch (error) {
        // The run has ended either way; the hold runs out by itself once it is not renewed.
        console.warn(`Could not release the hold on bot ${botId}:`, error);
      } finally {
        this.activeBots.delete(botId);
        unlock();
      }
    };
  }

  /**
   * Holds a bot for scheduled work. The bot must be free of people's work when it starts, which
   * is checked by taking and giving back its usual hold. After that only other scheduled work is
   * kept out, in this process by a set and across processes by a lease of its own.
   */
  private async holdScheduled(botId: string): Promise<() => Promise<void>> {
    await (await this.holdBot(botId, false))();
    if (this.scheduledBots.has(botId)) throw new BotBusy();
    this.scheduledBots.add(botId);
    const lease = new Lease(this.store.ctx.db, `bot-scheduled-${botId}`, {
      ttlSeconds: BOT_LEASE_SECONDS,
      clock: () => this.now() * 1000,
    });
    let held = false;
    try {
      held = await lease.acquire();
    } finally {
      if (!held) this.scheduledBots.delete(botId);
    }
    if (!held) throw new BotBusy();
    const renewal = setInterval(
      () => void lease.renew().catch(() => {}),
      (BOT_LEASE_SECONDS * 1000) / 3,
    );
    renewal.unref();
    return async () => {
      clearInterval(renewal);
      await lease.release().catch(() => {});
      this.scheduledBots.delete(botId);
    };
  }

  /** Locks whatever session the route points at, rechecking in case it moved while waiting. */
  private async lockRoute(routeId: number): Promise<() => void> {
    for (;;) {
      const key = keyOf(await this.current(routeId));
      const release = await this.lockFor(key).enter();
      if (keyOf(await this.current(routeId)) === key) return release;
      release();
    }
  }

  private async current(routeId: number): Promise<Route> {
    const route = await this.store.getRoute(routeId);
    if (!route) throw new Error(`No route ${routeId}`);
    return route;
  }

  /** Gives the route a session id (and file) if it has none, then returns its live session. */
  private async liveFor(routeId: number): Promise<{ live: Live; route: Route; bot: Bot }> {
    const release = await this.creating.enter();
    try {
      let route = await this.current(routeId);
      const bot = await this.store.bot(route.bot ?? (await this.store.chief()).id);
      if (!bot) throw new SetupError("The bot was deleted");
      const local = this.config.sessionsDir !== null;
      if (local && route.sessionFile && !existsSync(route.sessionFile)) {
        throw new SetupError("The the saved session file is gone; start a fresh conversation.");
      }
      // A transcript in another format stays as it is; the route continues in a new session.
      const foreign = local && route.sessionFile !== null && !ownFormat(route.sessionFile);
      if (!route.session || foreign) {
        const earlier = foreign ? null : route.sessionFile;
        const id = earlier ? basename(earlier, ".jsonl") : randomUUID();
        const sessionFile = earlier ?? (await this.newFile(id));
        // Whoever waits on the route's lock now shares it under the session's name.
        if (!this.locks.has(sessionKey(id)))
          this.locks.set(sessionKey(id), this.lockFor(keyOf(route)));
        route = await this.store.persistRoute(route, { session: id, sessionFile });
      }
      route = await this.restartCold(route, this.live.get(sessionKey(route.session as string)));
      const id = route.session as string;
      const built = await this.build(bot);
      const cached = this.live.get(sessionKey(id));
      if (
        cached &&
        (cached.busy || (cached.botId === bot.id && cached.signature === built.signature))
      ) {
        cached.touched = this.now();
        return { live: cached, route, bot };
      }
      const live = await this.create(bot, built, id, route.sessionFile, {
        model: route.model ?? this.config.model,
        route,
        cacheKey: `conversation-${route.id}`,
      });
      this.live.set(sessionKey(id), live);
      return { live, route, bot };
    } finally {
      release();
    }
  }

  /** Creates the bot's folders and gathers its prompt, tools and skills. */
  private async build(bot: Bot): Promise<Built> {
    await this.folders?.fill(null);
    await this.folders?.fill(bot);
    const root = botRoot(this.config.stateDir, bot);
    const notesDir = join(root, "memory");
    mkdirSync(notesDir, { recursive: true });
    for (const file of MEMORY_FILES) {
      const path = join(notesDir, file);
      const title = file.replace(/\.md$/, "");
      if (!existsSync(path)) {
        writeFileSync(path, `# ${title[0]}${title.slice(1).toLowerCase()}\n`);
      }
    }
    mkdirSync(workspaceDir(this.config.stateDir, this.config.projectDir, bot), {
      recursive: true,
    });
    const settings = await profile(this.store, bot.id);
    const plugins = this.apps
      ? await this.apps.enabled(bot.id)
      : await this.store.pluginsFor(bot.id);
    // The bot's own skills come first, so one of its own wins over a shared one of that name;
    // the starters that ship with the server come last.
    const skills = loadSkills([
      join(root, "skills"),
      join(this.config.stateDir, "skills"),
      ensureStarters(this.config.stateDir),
    ]);
    // The account's key decides which service the computer is on, so it is read first.
    const computer = await this.hasComputer();
    const ws = this.workspaceFor(bot);
    if (computer) await this.uploads?.fill(bot.id, ws);
    const sections = [systemAddition(bot, notesDir, ws.memoryPath)];
    if (!computer) {
      sections.push(
        "# Computer\nThis account has no computer for you yet, so you cannot read or write " +
          "files or run commands. If a task needs one, tell the person they can add a Daytona or E2B " +
          "key under Settings › Bot computer.",
      );
    }
    const style = STYLES[settings.style as keyof typeof STYLES] ?? "";
    const voice = settings.style === "custom" ? settings.voice : "";
    sections.push(["# Speaking style", style, voice].filter(Boolean).join("\n"));
    if (plugins.length > 0) sections.push(`# Apps\nYou may use these apps: ${plugins.join(", ")}.`);
    const system = buildSystem({ base: BASE, instructions: sections.join("\n\n"), skills });
    const vault = this.secrets;
    const granted = vault ? () => vault.env(bot.id) : undefined;
    const tools = computer ? [...fileTools(ws), shellTool(ws, granted)] : [];
    // Claude Code runs only on a container of the bot's own, where the person can sign it in.
    if (this.settings.executor === "docker") {
      const container = computerName(this.store.ctx.instance, bot.id);
      tools.push(claudeCodeTool(ws, { container, ...(granted ? { secrets: granted } : {}) }));
    }
    const browser = (await this.browser?.available()) ? "all" : "none";
    const signature = JSON.stringify([
      system,
      skills.map((s) => [s.name, s.body]),
      tools.map((t) => t.name),
      browser,
    ]);
    return {
      system,
      tools,
      skills,
      profile: settings,
      apps: this.apps ? plugins : [],
      browser,
      signature,
    };
  }

  private async create(
    bot: Bot,
    built: Built,
    id: string,
    sessionFile: string | null,
    opts: {
      model: string;
      policy?: Policy | undefined;
      route: Route;
      unattended?: boolean;
      cacheKey?: string;
    },
  ): Promise<Live> {
    const provider = this.providers(bot, built.profile);
    const { route } = opts;
    // Every bot may schedule its own jobs; only the chief manages the team. The person who owns
    // the route is who it acts for.
    // App tools are run here on the server; a bot starts with only the loader and app names.
    const apps = built.apps.length > 0 ? this.apps : undefined;
    let session: AgentSession | undefined;
    let made: Live | undefined;
    const team = {
      hostTools: [
        ...(bot.chief ? [...teamTools(), ...jobTools()] : jobTools()),
        ...ownTools(),
        notifyTool(),
        // Nobody is there to answer during a scheduled run.
        ...(this.secrets && !opts.unattended ? [requestSecretTool()] : []),
        ...(apps ? [apps.loader(built.apps)] : []),
        ...(this.browser && built.browser !== "none" ? browserTools(built.browser === "all") : []),
      ],
      answerHostTool: async (call: HostToolCall, signal: AbortSignal) => {
        if (apps && call.name === LOAD_PLUGIN) {
          const loaded = await apps.load(bot.id, call.input);
          session?.addHostTools(loaded.tools);
          return loaded.output;
        }
        if (apps?.owns(call.name)) return apps.call(bot, call.name, call.input, signal);
        if (call.name === NOTIFY) return this.notice(bot, call.input, made);
        if (call.name === REQUEST_SECRET) {
          return this.askSecret(bot, call, made, signal, opts.unattended === true);
        }
        if (this.browser?.owns(call.name)) {
          const run = this.browserRuns.get(bot.id);
          if (built.browser === "none" || run === undefined) return errorOutput("Unknown tool");
          const shelf = new NoteShelf(join(botRoot(this.config.stateDir, bot), "memory"));
          return this.browser.call(bot.id, run, call, signal, { note: (name) => shelf.read(name) });
        }
        if (OWN_TOOL_NAMES.has(call.name)) {
          return answerOwnCall(
            {
              store: this.store,
              bot,
              stateDir: this.config.stateDir,
              folders: this.folders,
              mirror: (file, text) => this.mirrorNote(bot, file, text),
            },
            call,
          );
        }
        return answerTeamCall(
          {
            store: this.store,
            sessions: this,
            route,
            actor: route.user,
            agents: this.agents,
            bot,
            onEvent: this.relayApprovals(route, route.user),
            signal,
          },
          call,
        );
      },
    };
    session = await AgentSession.open({
      id,
      providers: { [provider.id]: provider },
      provider: provider.id,
      model: opts.model,
      system: built.system,
      tools: built.tools,
      skills: built.skills,
      ...team,
      policy: opts.policy ?? this.config.policy,
      // Containers and sandboxes run a POSIX shell whatever this machine is.
      windowsShell: process.platform === "win32" && !this.sandboxed,
      steers: this.instructionsGuard(bot),
      store: this.storeFor(sessionFile),
      clock: () => this.now(),
      ...(this.config.approvalSeconds === undefined
        ? {}
        : { approvalSeconds: this.config.approvalSeconds }),
      ...(opts.unattended ? { unattended: true } : {}),
      thinking: opts.route.thinking ?? this.config.thinking,
      cacheKey: opts.cacheKey,
    });
    made = new Live(
      session,
      bot.id,
      built.signature,
      sessionFile,
      this.now(),
      provider.id,
      opts.model,
      opts.unattended === true,
    );
    return made;
  }

  /**
   * Shows the person the bot's request for a secret and waits, as long as an approval would, for
   * a value to be saved. The value itself never comes back here; only whether one arrived.
   */
  private async askSecret(
    bot: Bot,
    call: HostToolCall,
    live: Live | undefined,
    signal: AbortSignal,
    unattended: boolean,
  ): Promise<ToolOutput> {
    const vault = this.secrets;
    if (!vault) return errorOutput("Unknown tool");
    if (unattended) {
      return errorOutput(
        "A scheduled run cannot ask for secrets. Ask the person in a conversation instead.",
      );
    }
    const parsed = secretRequestInput.safeParse(call.input);
    if (!parsed.success) {
      return errorOutput("Give the secret's name and a reason of at most 300 characters.");
    }
    const { name, reason } = parsed.data;
    const problem = secretNameProblem(name);
    if (problem) return errorOutput(problem);
    live?.listener?.({ type: "secret_requested", id: call.id, name, reason });
    const ms = (this.config.approvalSeconds ?? APPROVAL_SECONDS) * 1000;
    const given = await vault.wait(bot.id, name, { ms, signal }).catch(() => false);
    live?.listener?.({ type: "secret_resolved", id: call.id, name, given });
    const said = given
      ? `${name} is set. Every command you run now has it in the environment variable ${name}. ` +
        "You will not see the value; output that repeats it is hidden."
      : `No value for ${name} arrived. Carry on without it, or tell the person in your answer ` +
        "that they can add it under this bot's secrets.";
    return { content: [{ type: "text", text: said }] };
  }

  /** Posts a bot's progress note to its run and, when the account linked one, to Telegram. */
  private async notice(bot: Bot, input: unknown, live: Live | undefined): Promise<ToolOutput> {
    const parsed = notifyInput.safeParse(input);
    if (!parsed.success) {
      return errorOutput(`A note needs 1 to ${MAX_NOTICE_TEXT} characters of text.`);
    }
    const refused = this.notices.take(this.browserRuns.get(bot.id) ?? bot.id, this.now());
    if (refused) return errorOutput(refused);
    const { text } = parsed.data;
    live?.listener?.({ type: "notice", text });
    let said = "Your note is on the person's page.";
    const runner = this.apps?.runner;
    const send = runner?.services.telegramSend;
    if (runner && send && (await runner.configured("telegram").catch(() => false))) {
      try {
        await send(`${bot.name.slice(0, 100)}: ${text}`);
        said += " Also sent to their Telegram chat.";
      } catch {
        said += " Their Telegram chat could not be reached, so it is only on the page.";
      }
    }
    return { content: [{ type: "text", text: said }] };
  }

  private storeFor(sessionFile: string | null): SessionStore {
    return sessionFile && this.config.sessionsDir !== null
      ? jsonlSessionStore(dirname(sessionFile))
      : this.memory;
  }

  /** A new, empty session file, or null when transcripts stay in memory. */
  private async newFile(id: string): Promise<string | null> {
    const dir = this.config.sessionsDir;
    if (dir === null) return null;
    await mkdir(dir, { recursive: true });
    const file = join(dir, `${id}.jsonl`);
    await appendFile(file, "");
    return file;
  }

  /** Sends one prompt and waits for it to settle, passing each event on. */
  private async run(live: Live, text: string, onEvent?: EventObserver): Promise<Answer> {
    const chosen = await this.plan?.();
    if (chosen) return this.planRun(live, chosen.plan, chosen.model, text, onEvent);
    const source: EventSource = { session: live.session, bot: live.botId };
    const details: ReplyDetails = { steps: [], approvals: [] };
    const settled = new Promise<Answer>((resolve) => {
      let final = "";
      live.listener = (event) => {
        if (event.type === "response") return;
        noteDetail(details, event);
        observeEvent(live.session, event);
        try {
          onEvent?.(event, source);
        } catch {
          // A failing observer must not stop the run.
        }
        if (event.type === "message_end" && event.message.role === "assistant") {
          final = textOf(event.message.content) || final;
        }
        if (event.type === "agent_settled") {
          live.listener = undefined;
          const used = details.steps.length > 0 || details.approvals.length > 0;
          resolve({
            text: event.error ?? final,
            outcome: event.outcome,
            ...(used ? { details } : {}),
          });
        }
      };
    });
    const reply = await live.session.request("prompt", { message: text });
    if (!reply.success) {
      live.listener = undefined;
      throw new Error(reply.error ?? "The prompt was refused.");
    }
    return settled;
  }

  /**
   * Hands one message to the account's subscription plan: its CLI does the whole turn on the
   * bot's computer, and what it did comes back as the run's steps.
   */
  private async planRun(
    live: Live,
    plan: PlanName,
    model: string | null,
    text: string,
    onEvent?: EventObserver,
  ): Promise<Answer> {
    const source: EventSource = { session: live.session, bot: live.botId };
    const tell = (event: SessionEvent) => {
      try {
        onEvent?.(event, source);
      } catch {
        // A failing observer must not stop the run.
      }
    };
    const { label, short } = PLANS[plan];
    if (live.unattended) {
      return {
        text:
          `This bot's model is ${label}, which works only while you are in a conversation. ` +
          "Scheduled and background work needs a model with an API key; choose one under " +
          "Settings › Model.",
        outcome: "failed",
      };
    }
    if (this.settings.executor !== "docker") {
      return {
        text:
          `${label} runs only on Docker computers, on the machine running bott. Choose a model ` +
          "with an API key under Settings › Model.",
        outcome: "failed",
      };
    }
    const bot = await this.store.bot(live.botId);
    if (!bot) return { text: "The bot was deleted.", outcome: "failed" };
    const state = (await live.session.request("get_state")).data as SessionState;
    tell({
      type: "notice",
      text:
        `Working on ${label} through ${short} on this bot's computer. bott's approvals and app ` +
        "tools don't apply inside it; its steps show here when it finishes.",
    });
    const stop = new AbortController();
    live.stopPlan = stop;
    let turn: Awaited<ReturnType<typeof runPlanTurn>>;
    try {
      turn = await runPlanTurn(this.workspaceFor(bot), plan, text, {
        session: state.sessionId,
        container: computerName(this.store.ctx.instance, bot.id),
        model,
        signal: stop.signal,
      });
    } catch (error) {
      turn = {
        text: `${short} could not be started: ${error instanceof Error ? error.message : String(error)}`,
        outcome: "failed",
        steps: [],
      };
    } finally {
      live.stopPlan = undefined;
    }
    const details: ReplyDetails = { steps: [], approvals: [] };
    turn.steps.forEach((step, i) => {
      const callId = `plan-${i + 1}`;
      const input = step.detail ? { detail: step.detail } : {};
      tell({
        type: "tool_execution_start",
        callId,
        toolCallId: callId,
        name: step.tool,
        toolName: step.tool,
        input,
      });
      const end: SessionEvent = {
        type: "tool_execution_end",
        callId,
        toolCallId: callId,
        name: step.tool,
        toolName: step.tool,
        result: {
          role: "tool",
          callId,
          name: step.tool,
          content: [{ type: "text", text: step.detail }],
          isError: step.failed,
        },
        isError: step.failed,
      };
      noteDetail(details, end);
      tell(end);
    });
    if (turn.text) {
      tell({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: turn.text }],
          model: label,
          usage: emptyUsage(),
          stop: turn.outcome === "completed" ? "end" : "error",
        },
      });
    }
    return {
      text: turn.text,
      outcome: turn.outcome,
      ...(details.steps.length > 0 ? { details } : {}),
    };
  }

  /** Saves where the route's session is and which model it used. */
  private async persist(route: Route, bot: Bot, live: Live): Promise<void> {
    const state = (await live.session.request("get_state")).data as SessionState;
    await this.store.persistRoute(route, {
      session: state.sessionId,
      sessionFile: live.sessionFile,
      provider: state.model.provider,
      model: state.model.id,
    });
    await rememberSession(this.store, bot.id, { sessionFile: live.sessionFile });
  }

  private drop(key: string): void {
    const live = this.live.get(key);
    if (live && !live.busy) this.live.delete(key);
  }
}

/** The bot's last saved session file, if it is still there. */
async function savedFile(store: Store, botId: string): Promise<string | null> {
  const file = await savedSession(store, botId);
  return file && existsSync(file) && ownFormat(file) ? file : null;
}

/**
 * Whether a session file is empty or holds this store's lines. Only the first non-empty line is
 * read, so the check stays cheap on long transcripts.
 */
export function ownFormat(file: string): boolean {
  const fd = openSync(file, "r");
  let text = "";
  try {
    const chunk = Buffer.alloc(65536);
    for (;;) {
      const read = readSync(fd, chunk, 0, chunk.length, null);
      if (read === 0) break;
      text += chunk.toString("utf8", 0, read);
      // Stop once a complete non-empty line is in hand.
      if (/\S[^\n]*\n/.test(text)) break;
    }
  } finally {
    closeSync(fd);
  }
  const first = text.split("\n").find((l) => l.trim());
  if (first === undefined) return true;
  try {
    const line: unknown = JSON.parse(first);
    if (!line || typeof line !== "object") return false;
    if ("reset" in line) return Array.isArray(line.reset);
    if (!("entry" in line)) return false;
    const entry = line.entry as { role?: unknown; content?: unknown } | null;
    return (
      !!entry &&
      ["user", "assistant", "tool"].includes(String(entry.role)) &&
      Array.isArray(entry.content)
    );
  } catch {
    return false;
  }
}
