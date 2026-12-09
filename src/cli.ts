/**
 * The `bott` command: set up a local server, serve it, own its scheduled work, check the
 * settings, and look after the database. `main` takes everything it touches as arguments, so it
 * runs the same from the shell and from tests.
 */

import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs, parseEnv } from "node:util";
import { TOKEN_VARIABLE } from "./accounts/localToken.ts";
import { MASTER_KEY_VARIABLE } from "./accounts/sealing.ts";
import { bots, ExtraError, jobs, skills, task } from "./cliExtra.ts";
import { type Config, ConfigError, type Env, readConfig } from "./config.ts";
import { createDatabase, D1_VARIABLES, type Database } from "./db/database.ts";
import { checkDatabase, ImportError, importAccounts, importLocal } from "./db/transfer.ts";
import { type DoctorIo, doctor, type Probe } from "./doctor.ts";
import type { ModelLimits } from "./limits/limits.ts";
import { runRunners } from "./runner.ts";
import { githubBackupFor, inTurn } from "./runtime/nightly.ts";
import type { ProviderFactory } from "./runtime/sessions.ts";
import { NightlyTidy } from "./runtime/tidy.ts";
import { type Listening, serveNode } from "./server.ts";
import { type Server, startServer } from "./startup.ts";
import { Store } from "./store/store.ts";
import { watchFor } from "./watch/poller.ts";
import { lockedHandler } from "./web/locked.ts";

export interface Io {
  env: Env;
  /** Where `init` keeps the settings file. */
  cwd: string;
  out: (line: string) => void;
  /**
   * Stops `run` and `runner`: no new work starts, running work gets BOTT_STOP_SECONDS to end,
   * and what is left is stopped. The process wires it to Ctrl+C and SIGTERM.
   */
  signal?: AbortSignal;
  /** One provider for every bot, as in tests. */
  providers?: ProviderFactory;
  /** Reads what was piped in, for a task given as `-`. */
  stdin?: () => Promise<string>;
  /** How `doctor` runs programs such as docker and pdftotext; tests stand one in. */
  probe?: Probe;
  /** The database `doctor` checks, in place of the configured one. */
  database?: DoctorIo["database"];
  /** How `doctor` reaches outside services; tests stand a fake in. */
  fetch?: DoctorIo["fetch"];
}

const USAGE = [
  "Usage: bott <command>",
  "",
  "  init                 Write a local .env with a fresh token and key, and make the database",
  "  run [--runner]       Serve the page and API on BOTT_HOST:BOTT_PORT; --runner also runs",
  "                       scheduled work in the same process, for one machine",
  "  runner [--once]      Run scheduled jobs and wake-ups under a database lease",
  "  doctor               Check the settings and the database without changing them",
  "  task TEXT [--bot NAME] [--deadline S] [--json]  Run one task with a bot; - reads it piped in",
  "  skills [list|add FOLDER|remove NAME] [--bot NAME]  Look after shared or one bot's skills",
  '  bots [list|add NAME --role "..."] [--json]  List the bots or add one',
  "  jobs [list [--all]|cancel ID] [--json]  List scheduled jobs or cancel one",
  "  db check             Show the database backend, that it answers, and its schema",
  "  db import [--from PATH]  Copy a local SQLite instance into D1",
  "  db import --accounts     Copy every local account, its sealed keys and its bots into D1",
].join("\n");

/** A failure the person can act on; its message is all they see. */
class CommandError extends Error {}

function hasD1(env: Env): boolean {
  return Boolean(env.CLOUDFLARE_D1_DATABASE_ID?.trim());
}

/** The configured database, or null when it is a SQLite file that does not exist yet. */
function existingDatabase(config: Config, env: Env): Database | null {
  if (!hasD1(env) && !existsSync(config.databasePath)) return null;
  return createDatabase(config, env);
}

/** Resolves when the signal fires; never, without one. */
function stopped(signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (!signal) return;
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

async function init(io: Io, config: Config, args: string[]): Promise<number> {
  parseArgs({ args, options: {} });
  if (config.hosted) {
    throw new CommandError(
      "init sets up a server on this machine; a hosted one is configured in its host's settings",
    );
  }
  const file = join(io.cwd, ".env");
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const saved = parseEnv(text);
  const added: string[] = [];
  if (!saved[TOKEN_VARIABLE] && !io.env[TOKEN_VARIABLE]) {
    added.push(`${TOKEN_VARIABLE}=${randomBytes(32).toString("base64url")}`);
  }
  if (!saved[MASTER_KEY_VARIABLE] && !io.env[MASTER_KEY_VARIABLE]) {
    added.push(`${MASTER_KEY_VARIABLE}=${randomBytes(32).toString("base64url")}=`);
  }
  if (added.length > 0) {
    const glue = text === "" || text.endsWith("\n") ? "" : "\n";
    writeFileSync(file, `${text}${glue}${added.join("\n")}\n`, "utf8");
    chmodSync(file, 0o600);
    io.out(`Saved ${added.map((line) => line.split("=")[0]).join(" and ")} in ${file}`);
  } else {
    io.out(`${file} already holds a token and a key; left as it is`);
  }
  const db = createDatabase(config, io.env);
  try {
    await Store.open(db, config.instance);
  } finally {
    await db.close();
  }
  io.out(`Instance ${config.instance}, state in ${config.stateDir}`);
  io.out("Start the server with: bott run");
  return 0;
}

/** Says that a stop has begun and how long running work has. */
function stopping(io: Io, config: Config): void {
  io.out(
    `Stopping: no new work starts; running work has ${config.stopSeconds} s to finish ` +
      "(press Ctrl+C again to quit at once)",
  );
}

/** What a request that arrives while the server is stopping is told. */
const STOPPING = () =>
  Response.json(
    { error: "The server is stopping" },
    { status: 503, headers: { "Cache-Control": "no-store", Connection: "close" } },
  );

async function run(io: Io, config: Config, args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: { runner: { type: "boolean" } } });
  let server: Server;
  try {
    server = await startServer(config, {
      env: io.env,
      ...(io.providers ? { providers: io.providers } : {}),
    });
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return await serveLocked(io, config, error);
  }
  let listening: Listening | undefined;
  let graceMs = 0;
  let closing = false;
  let jobs: Promise<void> | undefined;
  const handler = async (request: Request) => (closing ? STOPPING() : server.handler(request));
  try {
    listening = await serveNode(handler, { host: config.host, port: config.port });
    const shown = config.host.includes(":") ? `[${config.host}]` : config.host;
    io.out(`Serving on http://${shown}:${listening.port}`);
    if (values.runner) {
      // One machine: scheduled work shares this process and its server, as a lease holder.
      jobs = scheduled(io, config, server, { once: false, announce: false });
    } else {
      io.out("Scheduled jobs run in a separate process: bott runner (or bott run --runner)");
    }
    if (config.auth === "token") {
      // Messages queued before a restart start now instead of waiting for the next one.
      for (const gateway of await server.gateways()) await gateway.dispatch();
    }
    await stopped(io.signal);
    stopping(io, config);
    closing = true;
    listening.stop();
    graceMs = config.stopSeconds * 1000;
  } finally {
    // Scheduled runs and page runs finish or end interrupted, and are written down, before
    // the database closes.
    await jobs?.catch((error: unknown) => io.out(`Scheduled work stopped: ${String(error)}`));
    await server.close(graceMs);
    await listening?.close();
  }
  io.out("Stopped");
  return 0;
}

/**
 * Serves the "not set up yet" page while a setting is missing, so a visitor sees why rather
 * than nothing at all; the terminal says which setting it is.
 */
async function serveLocked(io: Io, config: Config, error: ConfigError): Promise<number> {
  io.out(error.message);
  const listening = await serveNode(lockedHandler(), { host: config.host, port: config.port });
  io.out(`Serving a "not set up yet" page on port ${listening.port} until that is fixed`);
  try {
    await stopped(io.signal);
  } finally {
    listening.stop();
    await listening.close();
  }
  return 1;
}

/** Runs work as one operation under the limits, so it gets one run's budget. */
const limitedBy =
  (limits: ModelLimits) =>
  <T>(work: () => Promise<T>): Promise<T> =>
    limits.operation(() => work());

async function runner(io: Io, config: Config, args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: { once: { type: "boolean" } } });
  const server = await startServer(config, {
    env: io.env,
    ...(io.providers ? { providers: io.providers } : {}),
  });
  try {
    await scheduled(io, config, server, { once: values.once ?? false, announce: true });
  } finally {
    await server.close();
  }
  if (io.signal?.aborted) io.out("Stopped");
  return 0;
}

/**
 * Runs every instance's jobs, wake-ups, app watchers and nightly passes on `server`, once or
 * until `io.signal` stops it. `bott runner` and `bott run --runner` both use it; `announce`
 * says the stop in the terminal when no server loop already does.
 */
async function scheduled(
  io: Io,
  config: Config,
  server: Server,
  opts: { once: boolean; announce: boolean },
): Promise<void> {
  {
    let told = false;
    // Asked again while running, so accounts made later are covered without a restart.
    const targets = async () => {
      const gateways = await server.gateways();
      if (!told) io.out(`Running scheduled work for ${gateways.length} instance(s)`);
      told = true;
      return gateways.map((gateway) => {
        const watch = watchFor(gateway);
        return {
          store: gateway.store,
          sessions: gateway.sessions,
          sink: gateway.channel,
          instance: gateway.store.ctx.instance,
          // Bots with the notes tidy-up or the GitHub backup switched on get them each night.
          tidy: inTurn([
            {
              label: "notes tidy-up",
              pass: new NightlyTidy({
                store: gateway.store,
                sessions: gateway.sessions,
                stateDir: gateway.runtime.stateDir,
                folders: gateway.folders,
              }),
            },
            { label: "GitHub backup", pass: githubBackupFor(gateway) },
          ]),
          // Signed-in accounts also have their connected apps watched.
          ...(watch ? { watch } : {}),
          // Each job is one run for the per-run limits, as a web run is.
          ...(gateway.limits ? { wrap: limitedBy(gateway.limits) } : {}),
        };
      });
    };
    const sayStopping = () => stopping(io, config);
    if (opts.announce) io.signal?.addEventListener("abort", sayStopping, { once: true });
    const heldElsewhere = new Set<string>();
    try {
      await runRunners({
        targets,
        once: opts.once,
        onRefused: (instance) => {
          if (heldElsewhere.has(instance)) return;
          heldElsewhere.add(instance);
          io.out(`Instance ${instance} is held by another runner; trying again every 30 s`);
        },
        graceMs: config.stopSeconds * 1000,
        retentionDays: config.retentionDays,
        ...(config.workers === undefined ? {} : { workers: config.workers }),
        ...(io.signal ? { signal: io.signal } : {}),
      });
    } finally {
      io.signal?.removeEventListener("abort", sayStopping);
    }
  }
}

async function db(io: Io, config: Config, args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { from: { type: "string" }, accounts: { type: "boolean" } },
  });
  const [action, ...extra] = positionals;
  if (extra.length > 0 || (action !== "check" && action !== "import")) {
    io.out(USAGE);
    return 2;
  }
  if (action === "check") {
    if (values.from !== undefined || values.accounts) {
      throw new CommandError("db check takes no --from or --accounts");
    }
    const target = existingDatabase(config, io.env);
    if (!target) throw new CommandError(`SQLite: no database at ${config.databasePath}`);
    try {
      await checkDatabase(target, io.out);
    } finally {
      await target.close();
    }
    return 0;
  }
  if (!hasD1(io.env)) {
    throw new CommandError(`db import copies into D1; set ${D1_VARIABLES.join(", ")} first`);
  }
  if (values.accounts && values.from !== undefined) {
    throw new CommandError(
      "db import --accounts reads the whole state folder (BOTT_STATE_DIR); leave out --from",
    );
  }
  const target = createDatabase(config, io.env);
  try {
    if (values.accounts) {
      await importAccounts({
        stateDir: config.stateDir,
        sharedFile: config.databasePath,
        realm: config.instance,
        key: io.env[MASTER_KEY_VARIABLE],
        target,
        out: io.out,
      });
      return 0;
    }
    await importLocal({
      source: values.from === undefined ? config.databasePath : resolve(io.cwd, values.from),
      instance: config.instance,
      stateDir: config.stateDir,
      target,
      out: io.out,
    });
  } finally {
    await target.close();
  }
  return 0;
}

type Command = (io: Io, config: Config, args: string[]) => Promise<number>;

const COMMANDS: Record<string, Command> = {
  init,
  run,
  runner,
  // Never called with a config: main hands the doctor the raw settings (see below).
  doctor: (io) => doctor(io),
  db,
  task,
  skills,
  bots,
  jobs,
};

/** Runs one command and returns the exit code: 0 done, 1 failed, 2 not understood. */
export async function main(argv: string[], io: Io): Promise<number> {
  const [name, ...rest] = argv;
  const command = name === undefined ? undefined : COMMANDS[name];
  if (!command) {
    if (name !== undefined && !["-h", "--help", "help"].includes(name)) {
      io.out(`Unknown command: ${name}`);
    }
    io.out(USAGE);
    return name === undefined || !["-h", "--help", "help"].includes(name) ? 2 : 0;
  }
  try {
    // The doctor reads the settings itself, so it can list every bad one rather than the first.
    if (name === "doctor") {
      parseArgs({ args: rest, options: {} });
      return await doctor(io);
    }
    return await command(io, readConfig(io.env), rest);
  } catch (error) {
    if (
      error instanceof ConfigError ||
      error instanceof CommandError ||
      error instanceof ExtraError ||
      error instanceof ImportError
    ) {
      io.out(error.message);
      return 1;
    }
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && code.startsWith("ERR_PARSE_ARGS")) {
      io.out((error as Error).message);
      io.out(USAGE);
      return 2;
    }
    io.out(`${name} failed: ${(error as Error).message}`);
    return 1;
  }
}
