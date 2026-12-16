/**
 * Signing a subscription plan's CLI in from the page, once per account. Every bot of an account
 * mounts the same sign-in volume, so one sign-in serves them all.
 *
 * bott starts the CLI's own login in a throwaway container on that volume and passes along what
 * it asks for. For a ChatGPT plan that is a link and a one-time code the person enters on
 * OpenAI's site. For a Claude plan it is a link; the site then shows a code, which the person
 * pastes into the page and bott hands straight to the waiting CLI. The CLI saves the sign-in to
 * the volume; bott keeps nothing of it.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { isPlan, type PlanName } from "../runtime/plans.ts";
import { CLAUDE_HOME, type DockerCli, dockerCli, signInVolume } from "./docker.ts";
import { DOCKER_DOWN, dockerDown, ensureImage, ImageError } from "./image.ts";

export interface PlanStatus {
  plan: PlanName;
  /** Null when it could not be told, with `problem` saying why. */
  signedIn: boolean | null;
  problem?: string;
  /** The one command that signs the plan in from a terminal on this machine. */
  command: string;
}

export interface SignInStart {
  /** The page to open on the plan's own site. */
  url: string;
  /** For a ChatGPT plan, the code to enter there. */
  code?: string;
  /** For a Claude plan, the site shows a code the person pastes back into the page. */
  needsCode: boolean;
}

/** Kept for what a ChatGPT plan's device sign-in shows. */
export interface DeviceLogin {
  url: string;
  code: string;
}

/** A sign-in that went wrong in a way the person can act on. */
export class SignInError extends Error {}

export type Spawn = (command: string, args: string[]) => ChildProcess;

/** How long a started sign-in waits for the person; the codes expire about then too. */
const WAIT_MS = 15 * 60_000;
/** How long the CLI gets to finish once it has the pasted code. */
const FINISH_MS = 60_000;
/** How long the CLI gets to print its link and code. */
const SHOW_MS = 60_000;
const STATUS_MS = 120_000;

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

/** The link and one-time code in what a device login printed, once both are there. */
export function readDeviceLogin(output: string): DeviceLogin | null {
  const text = output.replace(ANSI, "");
  const url = text.match(/https:\/\/\S+/)?.[0];
  const code = text.match(/\b[A-Z0-9]{4}-[A-Z0-9]{4,6}\b/)?.[0];
  return url && code ? { url, code } : null;
}

/** The sign-in link in what Claude Code printed, once its line is complete. */
export function readSignInLink(output: string): string | null {
  const text = output.replace(ANSI, "");
  return text.match(/https:\/\/\S+(?=\s)/)?.[0] ?? null;
}

/** A code from the Claude sign-in page: one line of the characters it uses. */
const PASTED_CODE = /^[A-Za-z0-9#_.~-]{8,2000}$/;

/** Whether a CLI's status output says it is signed in. */
export function readSignedIn(plan: PlanName, output: string): boolean {
  if (plan === "claude-plan") {
    try {
      const found = JSON.parse(output.slice(output.indexOf("{"))) as { loggedIn?: unknown };
      return found.loggedIn === true;
    } catch {
      return false;
    }
  }
  return /logged in using/i.test(output) && !/not logged in/i.test(output);
}

export interface PlanSignInOptions {
  image: string;
  cli?: DockerCli;
  spawn?: Spawn;
}

export class PlanSignIn {
  private readonly cli: DockerCli;
  private readonly spawn: Spawn;
  /** Sign-ins under way, by plan and sign-in volume; one at a time of each per account. */
  private readonly waiting = new Map<string, { child: ChildProcess; login: SignInStart }>();

  constructor(private readonly opts: PlanSignInOptions) {
    this.cli = opts.cli ?? dockerCli;
    this.spawn = opts.spawn ?? ((command, args) => spawn(command, args, { stdio: "pipe" }));
  }

  /** `docker run` arguments for a throwaway container on the account's sign-in volume. */
  private runArgs(instance: string, interactive: boolean, program: string[]): string[] {
    return [
      "run",
      "--rm",
      ...(interactive ? ["-it"] : ["-i"]),
      "--mount",
      `type=volume,source=${signInVolume(instance)},target=${CLAUDE_HOME}`,
      "-e",
      `CLAUDE_CONFIG_DIR=${CLAUDE_HOME}`,
      "-e",
      `CODEX_HOME=${CLAUDE_HOME}/chatgpt`,
      this.opts.image,
      ...program,
    ];
  }

  /** The command a person runs in a terminal on this machine to sign the plan in. */
  command(plan: PlanName, instance: string): string {
    const login =
      plan === "claude-plan"
        ? "claude auth login".split(" ")
        : "codex login --device-auth".split(" ");
    return ["docker", ...this.runArgs(instance, true, login)].join(" ");
  }

  async status(plan: unknown, instance: string): Promise<PlanStatus> {
    if (!isPlan(plan)) throw new Error("Unknown plan");
    const command = this.command(plan, instance);
    try {
      await ensureImage(this.cli, this.opts.image);
    } catch (error) {
      const problem = error instanceof ImageError ? error.message : "The image could not be made";
      return { plan, signedIn: null, problem, command };
    }
    const program =
      plan === "claude-plan"
        ? ["sh", "-c", "mkdir -p $CODEX_HOME && claude auth status --json"]
        : ["sh", "-c", "mkdir -p $CODEX_HOME && codex login status"];
    const found = await this.cli(this.runArgs(instance, false, program), { timeoutMs: STATUS_MS });
    if (dockerDown(found)) return { plan, signedIn: null, problem: DOCKER_DOWN, command };
    const output = `${found.stdout.toString("utf8")}\n${found.stderr}`;
    return { plan, signedIn: readSignedIn(plan, output), command };
  }

  /**
   * Starts the plan's sign-in and returns what the person needs: a link, plus a code for a
   * ChatGPT plan. The CLI keeps waiting in the background until the person finishes (or, for a
   * Claude plan, until `finish` hands it the code), then saves the sign-in to the account's
   * volume. Asking again while one is waiting returns the same answer.
   */
  async start(plan: unknown, instance: string): Promise<SignInStart> {
    if (!isPlan(plan)) throw new Error("Unknown plan");
    const key = `${plan}:${signInVolume(instance)}`;
    const under = this.waiting.get(key);
    if (under && under.child.exitCode === null) return under.login;
    await ensureImage(this.cli, this.opts.image);
    const login =
      plan === "claude-plan"
        ? "claude auth login"
        : "mkdir -p $CODEX_HOME && codex login --device-auth";
    const child = this.spawn("docker", this.runArgs(instance, false, ["sh", "-c", login]));
    const ends = setTimeout(() => child.kill(), WAIT_MS);
    ends.unref?.();
    child.on("exit", () => {
      clearTimeout(ends);
      if (this.waiting.get(key)?.child === child) this.waiting.delete(key);
    });
    const shown = await new Promise<SignInStart>((resolve, reject) => {
      let output = "";
      const give = setTimeout(() => {
        child.kill();
        reject(new Error("The sign-in did not start in time; try again."));
      }, SHOW_MS);
      const read = (chunk: Buffer) => {
        output += chunk.toString("utf8");
        let found: SignInStart | null = null;
        if (plan === "codex-plan") {
          const device = readDeviceLogin(output);
          if (device) found = { ...device, needsCode: false };
        } else {
          const url = readSignInLink(output);
          if (url) found = { url, needsCode: true };
        }
        if (found) {
          clearTimeout(give);
          resolve(found);
        }
      };
      child.stdout?.on("data", read);
      child.stderr?.on("data", read);
      child.on("exit", () => {
        clearTimeout(give);
        reject(
          new Error(dockerDown({ stderr: output }) ? DOCKER_DOWN : "The sign-in ended early."),
        );
      });
    });
    this.waiting.set(key, { child, login: shown });
    return shown;
  }

  /** Kept for callers of the ChatGPT plan's sign-in. */
  async startDevice(instance: string): Promise<DeviceLogin> {
    const { url, code } = await this.start("codex-plan", instance);
    return { url, code: code ?? "" };
  }

  /**
   * Hands the code the Claude sign-in page showed to the waiting CLI, waits for it to finish,
   * and says whether the plan is signed in now. The code is passed on and not kept.
   */
  async finish(instance: string, code: unknown): Promise<PlanStatus> {
    const plan = "claude-plan";
    if (typeof code !== "string" || !PASTED_CODE.test(code.trim())) {
      throw new SignInError("Paste the whole code the sign-in page showed");
    }
    const under = this.waiting.get(`${plan}:${signInVolume(instance)}`);
    if (!under || under.child.exitCode !== null) {
      throw new SignInError("That sign-in has ended; press Sign in to start again");
    }
    const { child } = under;
    const ended = new Promise<number | null>((resolve) => {
      const give = setTimeout(() => {
        child.kill();
        resolve(null);
      }, FINISH_MS);
      child.on("exit", (exit) => {
        clearTimeout(give);
        resolve(exit);
      });
    });
    child.stdin?.write(`${code.trim()}\n`);
    const exit = await ended;
    const status = await this.status(plan, instance);
    if (!status.signedIn) {
      const why = exit === null ? "did not finish in time" : "did not accept that code";
      throw new SignInError(`The sign-in ${why}; press Sign in to start again`);
    }
    return status;
  }

  /** Ends any sign-in still waiting, as the server shuts down. */
  close(): void {
    for (const { child } of this.waiting.values()) child.kill();
    this.waiting.clear();
  }
}
