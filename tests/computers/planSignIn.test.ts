import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { beforeEach, describe, expect, it } from "vitest";
import type { CliResult, DockerCli } from "../../src/computers/docker.ts";
import { signInVolume } from "../../src/computers/docker.ts";
import {
  BUILT_IMAGE,
  buildFolder,
  dockerDown,
  ensureImage,
  forgetImages,
  PUBLISHED_IMAGE,
} from "../../src/computers/image.ts";
import {
  PlanSignIn,
  readDeviceLogin,
  readSignedIn,
  readSignInLink,
  type Spawn,
} from "../../src/computers/planSignIn.ts";

const result = (code: number, stdout = "", stderr = ""): CliResult => ({
  code,
  stdout: Buffer.from(stdout),
  stderr,
  timedOut: false,
});

function fakeCli(answer: (args: string[]) => CliResult) {
  const calls: string[][] = [];
  const cli: DockerCli = async (args) => {
    calls.push(args);
    return answer(args);
  };
  return { cli, calls };
}

const DOWN = "failed to connect to the docker API at npipe:////./pipe/dockerDesktopLinuxEngine";

describe("the bots' computer image", () => {
  beforeEach(() => forgetImages());

  it("finds its Dockerfile from the source tree", () => {
    expect(buildFolder()).toMatch(/docker[\\/]computer$/);
  });

  it("pulls the published image once per server start and gives its ID", async () => {
    let pulled = 0;
    const { cli, calls } = fakeCli((args) => {
      if (args[0] === "image")
        return pulled ? result(0, `sha256:v${pulled}\n`) : result(1, "", "No such image");
      if (args[0] === "pull") pulled += 1;
      return result(0);
    });
    const [first, second] = await Promise.all([
      ensureImage(cli, PUBLISHED_IMAGE),
      ensureImage(cli, PUBLISHED_IMAGE),
    ]);
    expect(first).toBe("sha256:v1");
    expect(second).toBe("sha256:v1");
    expect(await ensureImage(cli, PUBLISHED_IMAGE)).toBe("sha256:v1");
    expect(calls.filter((c) => c[0] === "pull")).toEqual([["pull", "--quiet", PUBLISHED_IMAGE]]);
    expect(calls.some((c) => c[0] === "build")).toBe(false);
  });

  it("builds the image here when the registry cannot be reached, and keeps one it has", async () => {
    let built = false;
    const offline = fakeCli((args) => {
      if (args[0] === "image")
        return built ? result(0, "sha256:local") : result(1, "", "No such image");
      if (args[0] === "pull") return result(1, "", "denied: requires authentication");
      if (args[0] === "build") built = true;
      return result(0);
    });
    expect(await ensureImage(offline.cli, PUBLISHED_IMAGE, () => "/repo/docker/computer")).toBe(
      "sha256:local",
    );
    expect(offline.calls.find((c) => c[0] === "build")).toEqual([
      "build",
      "-t",
      PUBLISHED_IMAGE,
      "/repo/docker/computer",
    ]);

    forgetImages();
    const kept = fakeCli((args) =>
      args[0] === "pull" ? result(1, "", "network unreachable") : result(0, "sha256:old"),
    );
    expect(await ensureImage(kept.cli, PUBLISHED_IMAGE)).toBe("sha256:old");
    expect(kept.calls.some((c) => c[0] === "build")).toBe(false);
  });

  it("builds bott-computer here only when it is missing, and leaves other images to Docker", async () => {
    let built = false;
    const { cli, calls } = fakeCli((args) => {
      if (args[0] === "image")
        return built ? result(0, "sha256:b") : result(1, "", "No such image");
      if (args[0] === "build") built = true;
      return result(0);
    });
    await ensureImage(cli, BUILT_IMAGE, () => "/repo/docker/computer");
    expect(calls.some((c) => c[0] === "pull")).toBe(false);
    expect(calls.filter((c) => c[0] === "build")).toHaveLength(1);

    const other = fakeCli(() => result(1));
    expect(await ensureImage(other.cli, "debian:bookworm-slim")).toBeNull();
    expect(other.calls).toEqual([]);
  });

  it("says what is wrong when the image cannot be had", async () => {
    const down = fakeCli(() => result(1, "", DOWN));
    await expect(ensureImage(down.cli, PUBLISHED_IMAGE)).rejects.toThrow("Start Docker Desktop");
    forgetImages();
    const broken = fakeCli((args) =>
      args[0] === "build" ? result(1, "", "step 3 failed\nno network") : result(1, "", "missing"),
    );
    await expect(ensureImage(broken.cli, BUILT_IMAGE, () => "/x")).rejects.toThrow(
      "Docker could not build the bott-computer image:\nstep 3 failed\nno network",
    );
    expect(dockerDown({ stderr: "error during connect: is the docker daemon running?" })).toBe(
      true,
    );
    expect(dockerDown({ stderr: "No such container" })).toBe(false);
  });
});

describe("signing a plan in", () => {
  const instance = "0a1b2c3d4e5f60718293a4b5c6d7e8f9";

  it("reads a device sign-in's link and code through the CLI's colours", () => {
    const shown =
      "Follow these steps\n1. Open this link\n   \u001b[94mhttps://auth.example.test/device\u001b[0m\n" +
      "2. Enter this one-time code \u001b[90m(expires in 15 minutes)\u001b[0m\n   \u001b[94m4F5X-64QLG\u001b[0m\n";
    expect(readDeviceLogin(shown)).toEqual({
      url: "https://auth.example.test/device",
      code: "4F5X-64QLG",
    });
    expect(readDeviceLogin("Follow these steps\n1. Open this link")).toBeNull();
  });

  it("reads whether each CLI is signed in", () => {
    expect(readSignedIn("claude-plan", '{"loggedIn": true, "authMethod": "claude.ai"}')).toBe(true);
    expect(readSignedIn("claude-plan", '{"loggedIn": false}')).toBe(false);
    expect(readSignedIn("claude-plan", "garbage")).toBe(false);
    expect(readSignedIn("codex-plan", "Logged in using ChatGPT")).toBe(true);
    expect(readSignedIn("codex-plan", "Not logged in")).toBe(false);
  });

  it("checks the account's shared sign-in and gives the one command for a terminal", async () => {
    const { cli, calls } = fakeCli((args) =>
      args[0] === "run" ? result(1, '{"loggedIn": false}') : result(0, "sha"),
    );
    const plans = new PlanSignIn({ image: BUILT_IMAGE, cli });
    const status = await plans.status("claude-plan", instance);
    expect(status.signedIn).toBe(false);
    expect(status.command).toBe(
      `docker run --rm -it --mount type=volume,source=${signInVolume(instance)},target=/claude ` +
        "-e CLAUDE_CONFIG_DIR=/claude -e CODEX_HOME=/claude/chatgpt bott-computer claude auth login",
    );
    expect(signInVolume(instance)).toBe("bott-0a1b2c3d-sign-in");
    const run = calls.find((c) => c[0] === "run") as string[];
    expect(run).toContain(`type=volume,source=bott-0a1b2c3d-sign-in,target=/claude`);
    expect(run.at(-1)).toContain("claude auth status --json");
    await expect(plans.status("anthropic", instance)).rejects.toThrow("Unknown plan");
  });

  it("says Docker is down instead of guessing", async () => {
    const { cli } = fakeCli(() => result(1, "", DOWN));
    const status = await new PlanSignIn({ image: BUILT_IMAGE, cli }).status("codex-plan", instance);
    expect(status).toMatchObject({ signedIn: null, problem: expect.stringContaining("Docker") });
  });

  it("starts one device sign-in per account and hands back its link and code", async () => {
    const { cli } = fakeCli(() => result(0, "sha"));
    const started: string[][] = [];
    const spawn: Spawn = (_command, args) => {
      started.push(args);
      const child = new EventEmitter() as EventEmitter & {
        stdout: PassThrough;
        stderr: PassThrough;
        exitCode: number | null;
        kill: () => boolean;
      };
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.exitCode = null;
      child.kill = () => true;
      setTimeout(() => {
        child.stdout.write("1. Open this link\n https://auth.example.test/device\n");
        child.stdout.write("2. Enter this one-time code\n ABCD-12345\n");
      }, 5);
      return child as unknown as ReturnType<Spawn>;
    };
    const plans = new PlanSignIn({ image: BUILT_IMAGE, cli, spawn });
    const login = await plans.startDevice(instance);
    expect(login).toEqual({ url: "https://auth.example.test/device", code: "ABCD-12345" });
    expect(await plans.startDevice(instance)).toEqual(login);
    expect(started).toHaveLength(1);
    expect(started[0]?.at(-1)).toContain("codex login --device-auth");
    plans.close();
  });

  it("reads Claude Code's sign-in link once its line is complete", () => {
    expect(
      readSignInLink(
        "Browser didn't open? Use the URL below to sign in:\nhttps://claude.example.test/oauth?code=true&x=1",
      ),
    ).toBeNull();
    expect(
      readSignInLink(
        "Use the URL below to sign in:\nhttps://claude.example.test/oauth?code=true&x=1\n\nPaste code here if prompted > ",
      ),
    ).toBe("https://claude.example.test/oauth?code=true&x=1");
  });

  it("signs a Claude plan in with the code pasted into the page", async () => {
    let signedIn = false;
    const { cli } = fakeCli((args) =>
      args[0] === "run" ? result(0, `{"loggedIn": ${signedIn}}`) : result(0, "sha256:x"),
    );
    const typed: string[] = [];
    const spawn: Spawn = () => {
      const child = new EventEmitter() as EventEmitter & {
        stdout: PassThrough;
        stderr: PassThrough;
        stdin: PassThrough;
        exitCode: number | null;
        kill: () => boolean;
      };
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = new PassThrough();
      child.exitCode = null;
      child.kill = () => true;
      child.stdin.on("data", (chunk: Buffer) => {
        typed.push(chunk.toString("utf8"));
        signedIn = true;
        child.exitCode = 0;
        child.emit("exit", 0);
      });
      setTimeout(() => {
        child.stdout.write(
          "Use the URL below to sign in:\nhttps://claude.example.test/oauth?a=1\n",
        );
        child.stdout.write("Paste code here if prompted > ");
      }, 5);
      return child as unknown as ReturnType<Spawn>;
    };
    const plans = new PlanSignIn({ image: BUILT_IMAGE, cli, spawn });
    await expect(plans.finish(instance, "abcdefgh#12345678")).rejects.toThrow("press Sign in");
    const shown = await plans.start("claude-plan", instance);
    expect(shown).toEqual({ url: "https://claude.example.test/oauth?a=1", needsCode: true });
    await expect(plans.finish(instance, "bad code with spaces")).rejects.toThrow("whole code");
    const status = await plans.finish(instance, " abcdefgh#12345678 ");
    expect(typed).toEqual(["abcdefgh#12345678\n"]);
    expect(status.signedIn).toBe(true);
  });
});
