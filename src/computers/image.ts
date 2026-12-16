/**
 * The bots' own computer image. bott publishes it from docker/computer to GitHub's registry, and
 * Docker pulls it the first time a bot needs it, so nobody builds anything by hand. When the
 * registry cannot be reached, the same Dockerfile is built on this machine instead.
 */

import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { CliResult, DockerCli } from "./docker.ts";

/** The published image, pulled on first use and refreshed once each time the server starts. */
export const PUBLISHED_IMAGE = "ghcr.io/kartikg-gk/bott-computer:latest";
/** The same image built on this machine only, for people who name it themselves. */
export const BUILT_IMAGE = "bott-computer";
/** Building pulls node and installs both CLIs, which takes a few minutes the first time. */
const BUILD_TIMEOUT_MS = 20 * 60_000;
const PULL_TIMEOUT_MS = 15 * 60_000;

/** The folder holding the image's Dockerfile, found by walking up from this file. */
export function buildFolder(from = dirname(fileURLToPath(import.meta.url))): string | null {
  let dir = resolve(from);
  for (let i = 0; i < 6; i += 1) {
    const found = join(dir, "docker", "computer");
    if (existsSync(join(found, "Dockerfile"))) return found;
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}

/** True when Docker's answer means its engine is not running at all. */
export function dockerDown(result: Pick<CliResult, "stderr">): boolean {
  return /cannot connect to the docker daemon|failed to connect to the docker api|docker daemon is not running|error during connect|dockerDesktopLinuxEngine/i.test(
    result.stderr,
  );
}

export const DOCKER_DOWN = "Docker isn't running. Start Docker Desktop, then try again.";

export class ImageError extends Error {}

/** One fetch at a time per image, shared by every bot that asks while it runs. */
const fetching = new Map<string, Promise<string>>();
/** Images already checked against the registry since this server started. */
const fresh = new Set<string>();

/** Forgets what this process learned about images; for tests. */
export function forgetImages(): void {
  fetching.clear();
  fresh.clear();
}

async function imageId(cli: DockerCli, image: string): Promise<string | null> {
  const found = await cli(["image", "inspect", "--format", "{{.Id}}", image]);
  if (found.code === 0) return found.stdout.toString("utf8").trim();
  if (dockerDown(found)) throw new ImageError(DOCKER_DOWN);
  return null;
}

async function build(
  cli: DockerCli,
  image: string,
  folder: () => string | null,
  pulled: CliResult | null,
): Promise<void> {
  const dir = folder();
  if (!dir) {
    const why = pulled ? `: ${pulled.stderr.trim().split("\n").at(-1)}` : "";
    throw new ImageError(`Docker could not get the ${image} image${why}`);
  }
  const built = await cli(["build", "-t", image, dir], { timeoutMs: BUILD_TIMEOUT_MS });
  if (built.code !== 0) {
    if (dockerDown(built)) throw new ImageError(DOCKER_DOWN);
    const why = built.stderr.trim().split("\n").slice(-3).join("\n");
    throw new ImageError(`Docker could not build the ${image} image:\n${why}`);
  }
}

/**
 * Makes sure `image` is on this machine and returns its ID. bott's own image is pulled from the
 * registry (once per server start, so updates arrive) or, failing that, built from its
 * Dockerfile; other images are left to Docker, which pulls them when a container is made, and
 * give null. Throws an `ImageError` that says what to do.
 */
export async function ensureImage(
  cli: DockerCli,
  image: string,
  folder: () => string | null = buildFolder,
): Promise<string | null> {
  const ours = image === PUBLISHED_IMAGE || image === BUILT_IMAGE;
  if (!ours) return null;
  let pending = fetching.get(image);
  if (!pending) {
    pending = (async () => {
      const had = await imageId(cli, image);
      if (had && (fresh.has(image) || image === BUILT_IMAGE)) return had;
      let pulled: CliResult | null = null;
      if (image === PUBLISHED_IMAGE) {
        pulled = await cli(["pull", "--quiet", image], { timeoutMs: PULL_TIMEOUT_MS });
        if (pulled.code !== 0 && dockerDown(pulled)) throw new ImageError(DOCKER_DOWN);
      }
      // An image already here keeps working when the registry cannot be reached.
      if (!had && (pulled === null || pulled.code !== 0)) await build(cli, image, folder, pulled);
      fresh.add(image);
      const now = await imageId(cli, image);
      if (!now) throw new ImageError(`Docker could not get the ${image} image`);
      return now;
    })().finally(() => fetching.delete(image));
    fetching.set(image, pending);
  }
  return pending;
}
