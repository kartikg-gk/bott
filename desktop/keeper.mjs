// Keeps the bott server running for the desktop app: uses one that already answers, otherwise
// starts it, and starts it again when it stops, unless it keeps stopping.

import { spawn as nodeSpawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { parseEnv } from "node:util";

/** Stops within this window that make the keeper give up instead of trying again. */
const QUICK_STOPS = 3;
const QUICK_WINDOW_MS = 60_000;
const RESTART_MS = 2_000;
const HEALTH_EVERY_MS = 500;
const HEALTH_FOR_MS = 90_000;

/** The settings in the folder's .env, or none. */
export function readSettings(root) {
  const file = join(root, ".env");
  if (!existsSync(file)) return {};
  try {
    return parseEnv(readFileSync(file, "utf8"));
  } catch {
    return {};
  }
}

/** The port the server listens on, as bott itself picks it. */
export function portOf(settings, env = process.env) {
  for (const value of [env.BOTT_PORT, settings.BOTT_PORT, env.PORT, settings.PORT]) {
    const port = Number(value);
    if (
      value !== undefined &&
      value !== "" &&
      Number.isInteger(port) &&
      port > 0 &&
      port < 65_536
    ) {
      return port;
    }
  }
  return 8765;
}

/**
 * The address to open bott at: the address the server trusts (BOTT_ORIGIN) when that is on this
 * machine, since sign-in comes back there, otherwise the port on this machine.
 */
export function addressOf(settings, port, env = process.env) {
  const origin = env.BOTT_ORIGIN ?? settings.BOTT_ORIGIN;
  if (origin) {
    try {
      const url = new URL(origin);
      if (["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return url.origin;
    } catch {
      // A broken origin is the server's to report.
    }
  }
  return `http://127.0.0.1:${port}`;
}

/** Whether nothing listens on this port on this machine. */
export function portFree(port) {
  return new Promise((done) => {
    const probe = createServer();
    probe.once("error", () => done(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => done(true)));
  });
}

/**
 * Makes the folder an installed bott keeps its data in, and its settings on first start: local
 * sign-in, fresh keys, and a free port. Settings already there are kept as they are.
 */
export async function prepareHome(home, opts = {}) {
  const free = opts.portFree ?? portFree;
  mkdirSync(home, { recursive: true });
  const file = join(home, ".env");
  const have = readSettings(home);
  const wanted = {
    BOTT_AUTH: "local",
    // Written down, so the bots and their data keep their name if the data folder moves. It is
    // the name bott gives this folder anyway, so writing it changes nothing for an earlier install.
    BOTT_INSTANCE: () =>
      createHash("sha256")
        .update(`bott-instance:${resolve(have.BOTT_STATE_DIR ?? join(home, "data"))}`)
        .digest("hex")
        .slice(0, 32),
    BOTT_WEB_TOKEN: () => randomBytes(32).toString("hex"),
    BOTT_MASTER_KEY: () => randomBytes(32).toString("base64"),
    BOTT_STATE_DIR: join(home, "data"),
    BOTT_PORT: async () => {
      for (let port = 8765; port < 8800; port += 1) if (await free(port)) return String(port);
      return "8765";
    },
  };
  const lines = [];
  for (const [name, make] of Object.entries(wanted)) {
    if (have[name]) continue;
    const value = typeof make === "function" ? await make() : make;
    lines.push(`${name}=${value}`);
    have[name] = value;
  }
  if (lines.length > 0) {
    const start = existsSync(file) ? "\n" : "# bott's settings on this computer\n";
    appendFileSync(file, `${start}${lines.join("\n")}\n`);
  }
  try {
    chmodSync(file, 0o600);
  } catch {
    // Windows keeps the file in the person's own profile folder anyway.
  }
  return have;
}

/** The page to open: with local sign-in, the address that signs this window in. */
export function entryOf(address, settings) {
  const key = settings.BOTT_WEB_TOKEN;
  if (settings.BOTT_AUTH === "local" && key) {
    return `${address}/auth/login?key=${encodeURIComponent(key)}`;
  }
  return address;
}

export class ServerKeeper {
  /**
   * @param {{ root: string, port: number, logFile: string, address?: string,
   *   program?: string, command?: string, cwd?: string, env?: object, spawn?: typeof nodeSpawn,
   *   fetch?: typeof fetch, now?: () => number, onState?: (state: object) => void }} opts
   *
   * `root` is the bott folder, whose dist/src/bin.js is run with `command` (node, or the app
   * itself acting as Node) in `cwd`, which holds the .env.
   */
  constructor(opts) {
    this.root = opts.root;
    this.program = opts.program ?? join(opts.root, "dist", "src", "bin.js");
    this.command = opts.command ?? "node";
    this.cwd = opts.cwd ?? opts.root;
    this.env = opts.env ?? {};
    this.port = opts.port;
    this.address = opts.address ?? `http://127.0.0.1:${opts.port}`;
    this.logFile = opts.logFile;
    this.spawn = opts.spawn ?? nodeSpawn;
    this.fetch = opts.fetch ?? globalThis.fetch;
    this.now = opts.now ?? Date.now;
    this.onState = opts.onState ?? (() => {});
    this.child = null;
    this.stopping = false;
    this.stops = [];
    this.state = { phase: "starting", message: "Starting bott…" };
  }

  get url() {
    return this.address;
  }

  set(state) {
    this.state = state;
    this.onState(state);
  }

  async healthy() {
    try {
      const response = await this.fetch(`${this.url}/health`, {
        signal: AbortSignal.timeout(2000),
      });
      const body = await response.json();
      return response.ok && body.status === "ok";
    } catch {
      return false;
    }
  }

  /** Waits until the server answers, or gives up after a while or when it stops. */
  async waitUp(child) {
    const until = this.now() + HEALTH_FOR_MS;
    while (this.now() < until) {
      if (await this.healthy()) return true;
      if (child && child.exitCode !== null) return false;
      await new Promise((resolve) => setTimeout(resolve, HEALTH_EVERY_MS));
    }
    return false;
  }

  /** Uses a server already answering on the port, or starts one. Resolves once it is up. */
  async start() {
    this.stopping = false;
    this.set({ phase: "starting", message: "Starting bott…" });
    if (await this.healthy()) {
      this.set({ phase: "up", message: "bott is running", attached: true });
      return true;
    }
    const program = this.program;
    if (!existsSync(program)) {
      this.set({
        phase: "failed",
        message: "bott is not built yet. Run npm run build in its folder, then try again.",
      });
      return false;
    }
    const log = createWriteStream(this.logFile, { flags: "a" });
    // A log that cannot be written must not stop bott.
    log.on("error", () => {});
    log.write(`\n--- started ${new Date(this.now()).toISOString()} ---\n`);
    const child = this.spawn(this.command, [program, "run", "--runner"], {
      cwd: this.cwd,
      env: { ...process.env, ...this.env, BOTT_PORT: String(this.port) },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    child.stdout?.pipe(log, { end: false });
    child.stderr?.pipe(log, { end: false });
    child.on("error", (error) => {
      if (!log.writableEnded) log.write(`bott failed to launch (${error.message})\n`);
    });
    child.on("exit", (code) => {
      child.stdout?.unpipe(log);
      child.stderr?.unpipe(log);
      if (!log.writableEnded) log.end(`--- stopped (${code}) ---\n`);
      if (this.child === child) this.child = null;
      if (!this.stopping) this.stoppedAlone();
    });
    if (await this.waitUp(child)) {
      this.set({ phase: "up", message: "bott is running" });
      return true;
    }
    if (child.exitCode === null && !this.stopping) {
      this.set({ phase: "failed", message: "bott did not answer in time. See the log for why." });
    }
    return false;
  }

  /** The server stopped without being asked: start it again, unless it keeps stopping. */
  stoppedAlone() {
    const now = this.now();
    this.stops = [...this.stops.filter((at) => now - at < QUICK_WINDOW_MS), now];
    if (this.stops.length >= QUICK_STOPS) {
      this.set({
        phase: "failed",
        message: "bott keeps stopping right after it starts. See the log for why.",
      });
      return;
    }
    this.set({ phase: "starting", message: "bott stopped; starting it again…" });
    setTimeout(() => {
      if (!this.stopping) void this.start();
    }, RESTART_MS);
  }

  /** Starts over after a failure, forgetting earlier stops. */
  retry() {
    this.stops = [];
    return this.start();
  }

  /** Stops the server this app started; a server it found running is left alone. */
  async stop() {
    this.stopping = true;
    const child = this.child;
    if (!child || child.exitCode !== null) return;
    await new Promise((resolve) => {
      const force = setTimeout(() => child.kill("SIGKILL"), 10_000);
      child.once("exit", () => {
        clearTimeout(force);
        resolve();
      });
      child.kill("SIGINT");
    });
  }
}
