import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Daytona, Sandbox } from "@daytonaio/sdk";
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

/** Where the bot works inside its sandbox. */
export const SANDBOX_ROOT = "/home/daytona/workspace";
/** Where a copy of the bot's memory notes is placed inside its sandbox. */
export const SANDBOX_MEMORY = "/home/daytona/memory";
/** Minutes without use before the service puts a sandbox to sleep, files intact. */
export const IDLE_MINUTES = 15;
/** Extra time the gateway waits beyond a command's own deadline. */
const EXEC_GRACE_MS = 10_000;
const PREPARE_SECONDS = 60;
const FILE_SECONDS = 30;
/** The most a file read hands over, the same as on Docker. */
const READ_LIMIT = 64_000_000;

export interface DaytonaOptions {
  name: string;
  /** Labels the sandbox, so an account's sandboxes can be told apart by gateway. */
  instance: string;
  /** The bot's memory notes on this machine, copied up when the sandbox starts. */
  memoryDir: string;
  snapshot: string | null;
  target: string | null;
  archiveMinutes: number;
  /** Whether the sandbox may reach the network. */
  network: "open" | "closed";
  /**
   * The key, or how to get the account's own when the sandbox is first needed. Defaults to
   * DAYTONA_API_KEY.
   */
  apiKey?: string | (() => Promise<string | null>);
  /** Defaults to the service's own address, or DAYTONA_API_URL. */
  apiUrl?: string;
}

type Sdk = typeof import("@daytonaio/sdk");

let loaded: Promise<Sdk> | undefined;
/** The SDK is heavy, so it is loaded only when a sandbox is first needed. */
function sdk(): Promise<Sdk> {
  loaded ??= import("@daytonaio/sdk");
  return loaded;
}

const started = (sandbox: Sandbox) => String(sandbox.state ?? "").toLowerCase() === "started";

/**
 * Gives a bot a Daytona sandbox of its own, found by name and made when missing. The sandbox
 * outlives each run and goes to sleep after a quarter hour of no use; the next call wakes it.
 * No variable from the gateway's environment is sent to it.
 */
export function daytonaComputer(opts: DaytonaOptions): Workspace {
  let client: Daytona | undefined;
  let sandbox: Sandbox | undefined;
  const turns = new TurnLock();

  /** Runs `step` after every earlier one, so starts and stops never overlap. */
  function locked<T>(step: () => Promise<T>): Promise<T> {
    return turns.with(step);
  }

  async function connect(withoutKey: string): Promise<{ api: Sdk; daytona: Daytona }> {
    let apiKey: string | null | undefined;
    if (typeof opts.apiKey === "function") {
      apiKey = await opts.apiKey();
      if (!apiKey) {
        throw new ComputerError(
          `No Daytona key is saved for this account; add one under Settings › Bot computer, so ${withoutKey}`,
        );
      }
    } else {
      apiKey = opts.apiKey ?? process.env.DAYTONA_API_KEY;
    }
    if (!apiKey) throw new ComputerError(`DAYTONA_API_KEY is not set, so ${withoutKey}`);
    const api = await sdk();
    client ??= new api.Daytona({
      apiKey,
      ...(opts.apiUrl ? { apiUrl: opts.apiUrl } : {}),
      ...(opts.target ? { target: opts.target } : {}),
    });
    return { api, daytona: client };
  }

  async function disconnect(): Promise<void> {
    const current = client;
    client = sandbox = undefined;
    await current?.[Symbol.asyncDispose]().catch(() => {});
  }

  async function exec(
    box: Sandbox,
    command: string,
    seconds: number,
    secrets?: Record<string, string>,
  ) {
    return box.process.executeCommand(command, SANDBOX_ROOT, secrets, seconds);
  }

  async function start(): Promise<Sandbox> {
    const { api, daytona } = await connect("the bot's sandbox cannot be reached");
    let box: Sandbox;
    try {
      box = await daytona.get(opts.name);
      // A sandbox's network can change in place, so it follows the setting.
      const blocked = opts.network === "closed";
      if (box.networkBlockAll !== undefined && box.networkBlockAll !== blocked) {
        await box.updateNetworkSettings({ networkBlockAll: blocked });
      }
      if (!started(box)) await box.start();
    } catch (err) {
      if (!(err instanceof api.DaytonaNotFoundError)) throw err;
      box = await daytona.create({
        name: opts.name,
        ...(opts.snapshot ? { snapshot: opts.snapshot } : {}),
        networkBlockAll: opts.network === "closed",
        autoStopInterval: IDLE_MINUTES,
        autoArchiveInterval: opts.archiveMinutes,
        labels: { bott: opts.instance },
      });
    }
    // A sandbox made earlier, or changed by hand, gets the same idle and archive times as a new one.
    await box.setAutostopInterval(IDLE_MINUTES);
    await box.setAutoArchiveInterval(opts.archiveMinutes);
    const made = await exec(
      box,
      `mkdir -p ${quote(SANDBOX_ROOT)} ${quote(SANDBOX_MEMORY)}`,
      PREPARE_SECONDS,
    );
    if (made.exitCode !== 0) {
      throw new ComputerError(`The sandbox ${opts.name} would not create its working folders`);
    }
    const names = await readdir(opts.memoryDir).catch(() => [] as string[]);
    for (const file of names.filter((n) => n.endsWith(".md"))) {
      const data = await readFile(join(opts.memoryDir, file));
      await box.fs.uploadFile(data, `${SANDBOX_MEMORY}/${file}`);
    }
    sandbox = box;
    return box;
  }

  /** Hands back a running sandbox, waking it if the service put it to sleep. */
  function ready(): Promise<Sandbox> {
    return locked(async () => {
      if (!sandbox) return start();
      await sandbox.refreshData();
      if (!started(sandbox)) await sandbox.start();
      return sandbox;
    });
  }

  const sh: Shell = async (script, args) => {
    const box = await ready();
    const line = `sh -c ${quote(script)} sh ${args.map(quote).join(" ")}`;
    const result = await exec(box, line, FILE_SECONDS);
    return { code: result.exitCode, stdout: Buffer.from(result.result ?? "", "utf8") };
  };
  const files = posixFiles(sh, SANDBOX_ROOT);

  return {
    root: SANDBOX_ROOT,
    memoryPath: SANDBOX_MEMORY,
    realpath: files.realpath,
    stat: files.stat,
    list: files.list,
    // Contents travel through the file service, so bytes arrive as they are.
    async readFile(path) {
      await files.mustBeFile(path);
      // The file service hands over a whole file at once, so its size is asked first.
      const found = await files.stat(path);
      if (found && found.size > READ_LIMIT) {
        throw new FileProblem("failed", `${path} is over 64 MB, more than a file read takes`);
      }
      return (await ready()).fs.downloadFile(path);
    },
    async writeFile(path, data) {
      await files.makeParent(path);
      await (await ready()).fs.uploadFile(Buffer.from(data), path);
    },
    async run(command: string, run: RunOptions): Promise<RunResult> {
      const box = await ready();
      const seconds = Math.max(1, Math.ceil(run.timeoutMs / 1000));
      let timer: NodeJS.Timeout | undefined;
      let onAbort = () => {};
      const late = new Promise<RunResult>((resolve) => {
        const give = (timedOut: boolean) =>
          resolve({ code: null, stdout: "", stderr: "", timedOut });
        timer = setTimeout(() => give(true), run.timeoutMs + EXEC_GRACE_MS);
        onAbort = () => give(false);
        run.signal.addEventListener("abort", onAbort, { once: true });
        if (run.signal.aborted) onAbort();
      });
      const done = exec(box, command, seconds, run.secrets).then(
        (r): RunResult => ({
          code: r.exitCode,
          stdout: r.result ?? "",
          stderr: "",
          timedOut: false,
        }),
        async (err: unknown): Promise<RunResult> => {
          const api = await sdk();
          if (err instanceof api.DaytonaTimeoutError) {
            return { code: null, stdout: "", stderr: "", timedOut: true };
          }
          throw err;
        },
      );
      // A command that settles after its deadline is no longer anyone's concern.
      done.catch(() => {});
      try {
        return await Promise.race([done, late]);
      } finally {
        clearTimeout(timer);
        run.signal.removeEventListener("abort", onAbort);
      }
    },
    stop() {
      return locked(async () => {
        if (!sandbox) return;
        try {
          await sandbox.refreshData();
          if (started(sandbox)) await sandbox.stop();
        } finally {
          await disconnect();
        }
      });
    },
    remove() {
      return locked(async () => {
        const { api, daytona } = await connect("the sandbox cannot be deleted and the bot is kept");
        try {
          await daytona.delete(await daytona.get(opts.name));
        } catch (err) {
          if (!(err instanceof api.DaytonaNotFoundError)) throw err;
        } finally {
          await disconnect();
        }
      });
    },
  };
}
