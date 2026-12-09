/**
 * A bot's computer as an E2B sandbox, on the account's own E2B key. The sandbox is found again
 * by a metadata tag naming the bot, and it is made to pause, not die, when it goes idle, so
 * the bot's files outlive E2B's time limit; connecting again resumes it.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  FileProblem,
  type RunOptions,
  type RunResult,
  type Workspace,
} from "../agent/tools/workspace.ts";
import { TurnLock } from "../lock.ts";
import { ComputerError } from "./docker.ts";
import { posixFiles, type Shell } from "./posix.ts";
import { quote } from "./shell.ts";

/** Where the bot works inside its sandbox; E2B's own user is called "user". */
export const E2B_ROOT = "/home/user/workspace";
/** Where a copy of the bot's memory notes is placed inside its sandbox. */
export const E2B_MEMORY = "/home/user/memory";
/** How long a sandbox runs without use before E2B pauses it, files intact. */
export const E2B_IDLE_MS = 15 * 60_000;
/** Extra time the gateway waits beyond a command's own deadline. */
const EXEC_GRACE_MS = 10_000;
const PREPARE_MS = 60_000;
const FILE_MS = 30_000;
/** Largest file one read hands over. */
const READ_LIMIT = 64_000_000;

/** E2B said a command ran past its time. */
export class E2bTimeout extends Error {}

/** One running sandbox, as far as bott needs it. */
export interface E2bBox {
  readonly id: string;
  /** Runs a command; a non-zero exit is a result, not an error. */
  run(
    command: string,
    opts: { cwd: string; envs: Record<string, string>; timeoutMs: number },
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  readBytes(path: string): Promise<Buffer>;
  writeBytes(path: string, data: Buffer): Promise<void>;
  pause(): Promise<void>;
  kill(): Promise<void>;
}

/** The few E2B calls bott makes; the SDK stands behind it, tests stand a fake in. */
export interface E2bApi {
  /** The id of the bot's sandbox, running or paused, or null when there is none. */
  find(apiKey: string, name: string): Promise<string | null>;
  /** Connects to the sandbox, resuming it when paused, and sets how long it may idle. */
  connect(apiKey: string, id: string, timeoutMs: number): Promise<E2bBox>;
  create(
    apiKey: string,
    opts: { name: string; metadata: Record<string, string>; timeoutMs: number; internet: boolean },
  ): Promise<E2bBox>;
}

export interface E2bOptions {
  name: string;
  /** Tags the sandbox, so an account's sandboxes can be told apart by gateway. */
  instance: string;
  /** The bot's memory notes on this machine, copied up when the sandbox is made. */
  memoryDir: string;
  network: "open" | "closed";
  /** The key, or how to get the account's own when the sandbox is first needed. */
  apiKey?: string | (() => Promise<string | null>);
  /** How E2B is reached; the SDK unless a test says otherwise. */
  api?: () => Promise<E2bApi>;
}

/** The E2B SDK behind the small interface above. It is loaded only when a sandbox is needed. */
export async function sdkApi(): Promise<E2bApi> {
  const sdk = await import("e2b");
  type Live = InstanceType<typeof sdk.Sandbox>;
  const wrap = (box: Live): E2bBox => ({
    id: box.sandboxId,
    async run(command, opts) {
      try {
        const done = await box.commands.run(command, {
          cwd: opts.cwd,
          envs: opts.envs,
          timeoutMs: opts.timeoutMs,
        });
        return { exitCode: done.exitCode, stdout: done.stdout, stderr: done.stderr };
      } catch (err) {
        if (err instanceof sdk.CommandExitError) {
          return { exitCode: err.exitCode, stdout: err.stdout, stderr: err.stderr };
        }
        if (err instanceof sdk.TimeoutError) throw new E2bTimeout(err.message);
        throw err;
      }
    },
    async readBytes(path) {
      return Buffer.from(await box.files.read(path, { format: "bytes" }));
    },
    async writeBytes(path, data) {
      await box.files.write(path, new Uint8Array(data));
    },
    async pause() {
      await box.pause();
    },
    async kill() {
      await box.kill();
    },
  });
  return {
    async find(apiKey, name) {
      const listed = sdk.Sandbox.list({
        apiKey,
        query: { metadata: { bott: name }, state: ["running", "paused"] },
      });
      const items = await listed.nextItems();
      return items[0]?.sandboxId ?? null;
    },
    async connect(apiKey, id, timeoutMs) {
      return wrap(await sdk.Sandbox.connect(id, { apiKey, timeoutMs }));
    },
    async create(apiKey, opts) {
      return wrap(
        await sdk.Sandbox.create({
          apiKey,
          metadata: opts.metadata,
          timeoutMs: opts.timeoutMs,
          allowInternetAccess: opts.internet,
          lifecycle: { onTimeout: "pause" },
        }),
      );
    },
  };
}

/** Gives a bot an E2B sandbox of its own, found by its tag and made when missing. */
export function e2bComputer(opts: E2bOptions): Workspace {
  const api = opts.api ?? sdkApi;
  let box: E2bBox | undefined;
  const turns = new TurnLock();

  async function key(withoutKey: string): Promise<string> {
    if (typeof opts.apiKey === "function") {
      const found = await opts.apiKey();
      if (!found) {
        throw new ComputerError(
          `No E2B key is saved for this account; add one under Settings › Bot computer, so ${withoutKey}`,
        );
      }
      return found;
    }
    const given = opts.apiKey ?? process.env.E2B_API_KEY;
    if (!given) throw new ComputerError(`E2B_API_KEY is not set, so ${withoutKey}`);
    return given;
  }

  async function open(): Promise<E2bBox> {
    const apiKey = await key("the bot's sandbox cannot be reached");
    const e2b = await api();
    const id = await e2b.find(apiKey, opts.name);
    if (id) return e2b.connect(apiKey, id, E2B_IDLE_MS);
    const made = await e2b.create(apiKey, {
      name: opts.name,
      metadata: { bott: opts.name, instance: opts.instance },
      timeoutMs: E2B_IDLE_MS,
      internet: opts.network !== "closed",
    });
    const folders = await made.run(`mkdir -p ${quote(E2B_ROOT)} ${quote(E2B_MEMORY)}`, {
      cwd: "/",
      envs: {},
      timeoutMs: PREPARE_MS,
    });
    if (folders.exitCode !== 0) {
      throw new ComputerError(`The sandbox ${opts.name} would not create its working folders`);
    }
    const names = await readdir(opts.memoryDir).catch(() => [] as string[]);
    for (const file of names.filter((n) => n.endsWith(".md"))) {
      await made.writeBytes(`${E2B_MEMORY}/${file}`, await readFile(join(opts.memoryDir, file)));
    }
    return made;
  }

  /** The bot's sandbox, connected once and reused until it is stopped. */
  function ready(): Promise<E2bBox> {
    return turns.with(async () => {
      box ??= await open();
      return box;
    });
  }

  const sh: Shell = async (script, args) => {
    const live = await ready();
    const line = `sh -c ${quote(script)} sh ${args.map(quote).join(" ")}`;
    const result = await live.run(line, { cwd: E2B_ROOT, envs: {}, timeoutMs: FILE_MS });
    return { code: result.exitCode, stdout: Buffer.from(result.stdout, "utf8") };
  };
  const files = posixFiles(sh, E2B_ROOT);

  return {
    root: E2B_ROOT,
    memoryPath: E2B_MEMORY,
    realpath: files.realpath,
    stat: files.stat,
    list: files.list,
    async readFile(path) {
      await files.mustBeFile(path);
      const found = await files.stat(path);
      if (found && found.size > READ_LIMIT) {
        throw new FileProblem("failed", `${path} is over 64 MB, more than a file read takes`);
      }
      return (await ready()).readBytes(path);
    },
    async writeFile(path, data) {
      await files.makeParent(path);
      await (await ready()).writeBytes(path, Buffer.from(data));
    },
    async run(command: string, run: RunOptions): Promise<RunResult> {
      const live = await ready();
      let timer: NodeJS.Timeout | undefined;
      let onAbort = () => {};
      // A command that will not come back in time, or a stopped run, still gets an answer.
      const late = new Promise<RunResult>((resolve) => {
        const give = (timedOut: boolean) =>
          resolve({ code: null, stdout: "", stderr: "", timedOut });
        timer = setTimeout(() => give(true), run.timeoutMs + EXEC_GRACE_MS);
        onAbort = () => give(false);
        run.signal.addEventListener("abort", onAbort, { once: true });
        if (run.signal.aborted) onAbort();
      });
      const done = live
        .run(command, { cwd: E2B_ROOT, envs: run.secrets ?? {}, timeoutMs: run.timeoutMs })
        .then(
          (r): RunResult => ({
            code: r.exitCode,
            stdout: r.stdout,
            stderr: r.stderr,
            timedOut: false,
          }),
          (err: unknown): RunResult => {
            if (err instanceof E2bTimeout) {
              return { code: null, stdout: "", stderr: "", timedOut: true };
            }
            throw err;
          },
        );
      done.catch(() => {});
      try {
        return await Promise.race([done, late]);
      } finally {
        clearTimeout(timer);
        run.signal.removeEventListener("abort", onAbort);
      }
    },
    stop() {
      return turns.with(async () => {
        const live = box;
        box = undefined;
        if (live) await live.pause();
      });
    },
    remove() {
      return turns.with(async () => {
        const apiKey = await key("the sandbox cannot be deleted and the bot is kept");
        const e2b = await api();
        box = undefined;
        const id = await e2b.find(apiKey, opts.name);
        if (!id) return;
        await (await e2b.connect(apiKey, id, E2B_IDLE_MS)).kill();
      });
    },
  };
}
